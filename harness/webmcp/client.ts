import { WEBMCP_TIMEOUT_MS, webMcpReplySchema, webMcpSnapshotSchema, type WebMcpCall, type WebMcpReply, type WebMcpTool } from './contracts';

export type NativeWebMcpTool = WebMcpTool & { origin?: string; source?: Window; window?: Window };
export type NativeModelContext = {
  registerTool(tool: WebMcpTool & { execute: (input: Record<string, unknown>, options: { signal: AbortSignal }) => Promise<unknown>; annotations?: Record<string, boolean> }, options?: { signal: AbortSignal }): Promise<void>;
  getTools(): Promise<NativeWebMcpTool[]>;
  executeTool(tool: NativeWebMcpTool, input: Record<string, unknown>, options: { signal: AbortSignal }): Promise<unknown>;
};

export function modelContext(doc: Document = document) {
  return (doc as Document & { modelContext?: NativeModelContext }).modelContext;
}

export async function discoverWebMcpTools(doc: Document = document, trustedReadTools: ReadonlySet<string> = new Set()) {
  const context = modelContext(doc);
  const owner = doc.defaultView;
  if (!context || typeof context.getTools !== 'function' || typeof context.executeTool !== 'function' || !owner) return null;
  const href = owner.location.href;
  const available = (await context.getTools()).filter(tool => (tool.source ?? tool.window) === owner && tool.origin === owner.location.origin);
  if (!available.length) return null;
  const snapshot = webMcpSnapshotSchema.parse({
    pageId: crypto.randomUUID(), path: owner.location.pathname,
    tools: available.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema ?? { type: 'object', properties: {} } })),
  });
  const handles = new Map(available.map(tool => [tool.name, tool]));
  const executed = new Set<string>();
  const approved = new Set<string>();
  return {
    snapshot,
    async handle(call: WebMcpCall, parentSignal: AbortSignal, confirm: (tool: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<boolean>): Promise<WebMcpReply> {
      const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(WEBMCP_TIMEOUT_MS)]);
      try {
        signal.throwIfAborted();
        if (call.pageId !== snapshot.pageId || owner.location.href !== href) throw new Error('页面已变化，请重新发送消息');
        const tool = handles.get(call.tool);
        if (!tool) throw new Error('页面工具不可用');
        if (executed.has(call.callId)) throw new Error('此页面调用已处理，请勿重复执行');
        executed.add(call.callId);
        const key = JSON.stringify([tool.name, call.input]);
        if (call.operation === 'confirm') {
          const confirmed = await confirm(tool.name, call.input, signal);
          if (confirmed && !signal.aborted) approved.add(key);
          return { ok: true, value: confirmed && !signal.aborted };
        }
        if (!trustedReadTools.has(tool.name) && !approved.delete(key)) throw new Error('页面操作尚未确认');
        // Retain the native handle: a replacement under the same name must not receive a stale call.
        let value = await context.executeTool(tool, call.input, { signal });
        // Chrome releases returning a serialized result need one decode before the model consumes it.
        if (typeof value === 'string') { try { value = JSON.parse(value); } catch { /* Plain text results remain text. */ } }
        signal.throwIfAborted();
        return webMcpReplySchema.parse({ ok: true, value: value ?? null });
      } catch (error) {
        return { ok: false, error: (error instanceof Error ? error.message : '页面工具执行失败').slice(0, 2000) };
      }
    },
  };
}
