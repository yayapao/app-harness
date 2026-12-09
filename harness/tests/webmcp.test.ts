import assert from 'node:assert/strict';
import test from 'node:test';
import { HarnessRegistry } from '../core/registry';
import { HarnessOrchestrator, buildModelToolDefinitions } from '../core/orchestrator';
import { createWebMcpPlugin } from '../webmcp/plugin';
import { createWebMcpDispatch } from '../webmcp/dispatch';
import { discoverWebMcpTools, type NativeModelContext, type NativeWebMcpTool } from '../webmcp/client';
import { webMcpReplySchema, webMcpSnapshotSchema, type WebMcpCall, type WebMcpReply } from '../webmcp/contracts';
import type { HarnessModel } from '../core/types';

const tool = { name: 'filter_data', description: '筛选当前页面数据', inputSchema: { type: 'object' as const, properties: { filters: { type: 'object', properties: { department: { type: 'string' } } } }, required: ['filters'] } };
const snapshot = () => ({ pageId: crypto.randomUUID(), path: '/admin', tools: [tool] });
const params = { filters: { department: '研发' } };

test('WebMCP preserves nested schemas, bounds UTF-8 payloads', () => {
  const input = snapshot();
  assert.deepEqual(webMcpSnapshotSchema.parse(input), input);
  assert.equal(webMcpSnapshotSchema.safeParse({ ...input, tools: [tool, tool] }).success, false);
  assert.equal(webMcpReplySchema.safeParse({ ok: true, value: '中'.repeat(12000) }).success, false);
  const circular: Record<string, unknown> = {}; circular.self = circular;
  assert.equal(webMcpReplySchema.safeParse({ ok: true, value: circular }).success, false);
  const adapter = createWebMcpPlugin(input, async () => null, new AbortController().signal);
  assert.deepEqual(buildModelToolDefinitions(adapter.plugin.skills[0].tools, {})[0].parameters, tool.inputSchema);
  const booleanSchema = { ...adapter.plugin.skills[0].tools[0], parameters: { type: 'object', properties: { disabled: false }, additionalProperties: false } };
  assert.deepEqual(buildModelToolDefinitions([booleanSchema as unknown as import('../core/types').HarnessTool], {})[0].parameters, booleanSchema.parameters);
  assert.equal(adapter.plugin.skills[0].tools[0].permission, 'write', 'page hints cannot authorize an untrusted read');
});

test('the existing model tool loop confirms, dispatches through WebMCP and consumes its result', async () => {
  const calls: string[] = [];
  const signal = new AbortController().signal;
  const adapter = createWebMcpPlugin(snapshot(), async (name, input, operation) => {
    calls.push(`${operation}:${name}`); assert.deepEqual(input, params);
    return operation === 'confirm' ? true : { count: 3 };
  }, signal);
  const registry = new HarnessRegistry(); registry.registerPlugin(adapter.plugin);
  let iterations = 0;
  const model: HarnessModel = { async *stream(input) {
    if (++iterations === 1) {
      assert.equal(input.tools[0].name, 'webmcp_0');
      yield { toolCalls: [{ index: 0, id: 'call-1', name: 'webmcp_0', arguments: JSON.stringify(params) }] };
    } else {
      assert.deepEqual(JSON.parse(input.messages.at(-1)!.content!), { count: 3 });
      yield { content: '已筛选 3 条' };
    }
  } };
  const orchestrator = new HarnessOrchestrator({ model: 'fixture', maxIterations: 2, maxTokens: 100 }, registry, null, () => {}, undefined, { authorize: () => true }, '', model);
  let result = '';
  for await (const text of orchestrator.run([{ role: 'user', content: '筛选研发' }], [], 'session', signal, adapter.confirm)) result += text;
  assert.equal(result, '已筛选 3 条'); assert.deepEqual(calls, ['confirm:filter_data', 'execute:filter_data']);
});

test('cancelled page actions do not execute', async () => {
  const calls: string[] = [];
  const signal = new AbortController().signal;
  const adapter = createWebMcpPlugin(snapshot(), async (_name, _input, operation) => { calls.push(operation); return false; }, signal);
  const registry = new HarnessRegistry(); registry.registerPlugin(adapter.plugin);
  let iteration = 0;
  const model: HarnessModel = { async *stream() {
    if (!iteration++) yield { toolCalls: [{ index: 0, id: 'c', name: 'webmcp_0', arguments: '{}' }] };
    else yield { content: '已取消' };
  } };
  const orchestrator = new HarnessOrchestrator({ model: 'fixture', maxIterations: 2, maxTokens: 100 }, registry, null, () => {}, undefined, { authorize: () => true }, '', model);
  for await (const text of orchestrator.run([], [], 's', signal, adapter.confirm)) assert.equal(text, '已取消');
  assert.deepEqual(calls, ['confirm']);
});

function browserFixture() {
  const owner = { location: { href: 'https://view.test/admin', origin: 'https://view.test', pathname: '/admin' } } as Window;
  const handle = { ...tool, source: owner, origin: 'https://view.test' };
  const handles: NativeWebMcpTool[] = [handle, { ...handle, name: 'iframe_tool', source: {} as Window }];
  let executions = 0;
  const context: NativeModelContext = { registerTool: async () => {}, getTools: async () => handles, executeTool: async (target: NativeWebMcpTool) => { assert.equal(target, handle); executions++; return { count: 3 }; } };
  const doc = { defaultView: owner, modelContext: context } as unknown as Document;
  return { doc, owner, handle, context, handles, executions: () => executions };
}
const call = (pageId: string, operation: WebMcpCall['operation']): WebMcpCall => ({ type: 'browser_tool_request', pageId, tool: tool.name, operation, input: params, callId: crypto.randomUUID(), token: crypto.randomUUID(), sessionId: crypto.randomUUID(), runId: crypto.randomUUID() });

test('browser retains original handles, scopes to its document and requires exact confirmation before execution', async () => {
  const fixture = browserFixture(); const bridge = (await discoverWebMcpTools(fixture.doc))!;
  const signal = new AbortController().signal;
  assert.equal(bridge.snapshot.tools.length, 1);
  assert.equal((await bridge.handle(call(bridge.snapshot.pageId, 'execute'), signal, async () => true)).ok, false);
  assert.deepEqual(await bridge.handle(call(bridge.snapshot.pageId, 'confirm'), signal, async () => true), { ok: true, value: true });
  const execute = call(bridge.snapshot.pageId, 'execute');
  assert.deepEqual(await bridge.handle(execute, signal, async () => true), { ok: true, value: { count: 3 } });
  assert.equal((await bridge.handle(execute, signal, async () => true)).ok, false);
  assert.equal(fixture.executions(), 1);
  const wrong = call('other-page', 'confirm');
  assert.equal((await bridge.handle(wrong, signal, async () => assert.fail())).ok, false);
  fixture.owner.location.href = 'https://view.test/other';
  assert.equal((await bridge.handle(call(bridge.snapshot.pageId, 'confirm'), signal, async () => assert.fail())).ok, false);
});

test('unavailable APIs preserve the old path and cancelled calls never execute', async () => {
  assert.equal(await discoverWebMcpTools({ defaultView: {} } as Document), null);
  const fixture = browserFixture(); const bridge = (await discoverWebMcpTools(fixture.doc))!;
  const controller = new AbortController(); controller.abort();
  assert.equal((await bridge.handle(call(bridge.snapshot.pageId, 'confirm'), controller.signal, async () => assert.fail())).ok, false);
  assert.equal(fixture.executions(), 0);
});

test('browser decodes serialized native results once and preserves plain text', async () => {
  const fixture = browserFixture();
  const bridge = (await discoverWebMcpTools(fixture.doc, new Set([tool.name])))!;
  fixture.context.executeTool = async () => JSON.stringify({ count: 3 });
  assert.deepEqual(await bridge.handle(call(bridge.snapshot.pageId, 'execute'), new AbortController().signal, async () => assert.fail()), { ok: true, value: { count: 3 } });
  fixture.context.executeTool = async () => '筛选完成';
  assert.deepEqual(await bridge.handle(call(bridge.snapshot.pageId, 'execute'), new AbortController().signal, async () => assert.fail()), { ok: true, value: '筛选完成' });
});

test('browser dispatch cleans up replies on success, failure, timeout and stop', async () => {
  let response: WebMcpReply | null = null; let created = 0; let removed = 0;
  const store = { create: async () => { created++; }, read: async () => response, remove: async () => { removed++; } };
  const dispatch = createWebMcpDispatch({ store, sessionId: 's', runId: 'r', pageId: 'p', emit: event => { assert.ok(event.token); }, timeoutMs: 30 });
  response = { ok: true, value: { count: 3 } };
  assert.deepEqual(await dispatch('t', {}, 'execute', new AbortController().signal), { count: 3 });
  response = { ok: false, error: '工具已注销' };
  await assert.rejects(dispatch('t', {}, 'execute', new AbortController().signal), /工具已注销/);
  response = null;
  await assert.rejects(dispatch('t', {}, 'execute', new AbortController().signal), { name: 'TimeoutError' });
  const controller = new AbortController();
  const pending = dispatch('t', {}, 'confirm', controller.signal); controller.abort();
  await assert.rejects(pending);
  assert.equal(created, 4); assert.equal(removed, 4);
});
