import type { WebMcpDispatch } from './plugin';
import { WEBMCP_TIMEOUT_MS, type WebMcpCall, type WebMcpReply } from './contracts';

export interface BrowserReplyStore {
  create(sessionId: string, runId: string, callId: string, token: string): Promise<void>;
  read(callId: string): Promise<WebMcpReply | null>;
  remove(callId: string): Promise<void>;
}

export function createWebMcpDispatch(input: {
  store: BrowserReplyStore; sessionId: string; runId: string; pageId: string;
  emit: (event: WebMcpCall) => void; timeoutMs?: number;
}): WebMcpDispatch {
  return async (tool, params, operation, parentSignal) => {
    const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(input.timeoutMs ?? WEBMCP_TIMEOUT_MS)]);
    signal.throwIfAborted();
    const callId = crypto.randomUUID();
    const token = crypto.randomUUID();
    await input.store.create(input.sessionId, input.runId, callId, token);
    try {
      signal.throwIfAborted();
      input.emit({ type: 'browser_tool_request', sessionId: input.sessionId, runId: input.runId, pageId: input.pageId, callId, token, tool, input: params, operation });
      while (true) {
        signal.throwIfAborted();
        const reply = await input.store.read(callId);
        signal.throwIfAborted();
        if (reply) {
          if (!reply.ok) throw new Error(reply.error);
          return reply.value ?? null;
        }
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 250);
          const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(signal.reason); };
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) abort();
        });
      }
    } finally {
      await input.store.remove(callId);
    }
  };
}
