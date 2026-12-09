import { z } from 'zod';

export const WEBMCP_MAX_BYTES = 32_768;
export const WEBMCP_TIMEOUT_MS = 120_000;

function boundedJson(value: unknown) {
  const queue = [{ value, depth: 0 }];
  let nodes = 0;
  while (queue.length) {
    const item = queue.pop()!;
    if (item.depth > 16 || ++nodes > 8192) return false;
    if (item.value && typeof item.value === 'object') {
      for (const child of Object.values(item.value)) queue.push({ value: child, depth: item.depth + 1 });
    }
  }
  try { return new TextEncoder().encode(JSON.stringify(value)).byteLength <= WEBMCP_MAX_BYTES; }
  catch { return false; }
}

export const webMcpToolSchema = z.object({
  name: z.string().min(1).max(128),
  description: z.string().min(1).max(2000),
  inputSchema: z.object({ type: z.literal('object'), properties: z.record(z.string(), z.unknown()).default({}) }).catchall(z.unknown()),
}).strict();

export const webMcpSnapshotSchema = z.object({
  pageId: z.string().uuid(),
  path: z.string().startsWith('/').max(512),
  tools: z.array(webMcpToolSchema).min(1).max(20),
}).strict().refine(value => new Set(value.tools.map(tool => tool.name)).size === value.tools.length, '页面工具名称重复')
  .refine(boundedJson, '页面工具定义过大或嵌套过深');

export const webMcpReplySchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.unknown().optional() }).strict(),
  z.object({ ok: z.literal(false), error: z.string().min(1).max(2000) }).strict(),
]).refine(boundedJson, '页面工具结果过大或无法序列化');

export const webMcpResultSchema = z.object({
  sessionId: z.string().uuid(), runId: z.string().uuid(), callId: z.string().uuid(),
  token: z.string().uuid(), reply: webMcpReplySchema,
}).strict();

export type WebMcpTool = z.infer<typeof webMcpToolSchema>;
export type WebMcpSnapshot = z.infer<typeof webMcpSnapshotSchema>;
export type WebMcpReply = z.infer<typeof webMcpReplySchema>;
export type WebMcpResult = z.infer<typeof webMcpResultSchema>;
export type WebMcpCall = {
  type: 'browser_tool_request'; sessionId: string; runId: string; callId: string; token: string;
  pageId: string; tool: string; input: Record<string, unknown>; operation: 'confirm' | 'execute';
};

