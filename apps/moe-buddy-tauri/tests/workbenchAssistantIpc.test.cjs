const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAssistantCommand, parseAssistantResult, parseAssistantIpcRequest, ASSISTANT_IPC, ASSISTANT_CHANNEL, ASSISTANT_STATE_EVENT } = require('../.test-build/workbenchAssistantIpc.js');
const context = { projectId: 'project', openGeneration: 1, graphVersion: 2 };
const run = { id: 'run', requestId: 'request', revision: 2, source: context, presetId: 'preset', model: 'model', status: 'succeeded', delivery: 'response_received', resourceBusy: false, acknowledged: false, message: 'done', code: null };
const state = { revision: 2, documentRevision: 1, documentSession: 'session', context, catalogRevision: 1, presets: [{ id: 'preset', label: 'Preset', protocol: 'openai-compatible', endpoint: 'https://example.test', defaultModel: 'model', credentialAvailable: true, supported: true }], bindingRevision: 2, binding: { context, presetId: 'preset', model: 'model', endpoint: 'https://example.test', catalogRevision: 1, transmissionAllowed: true }, runs: [run], activeResources: 0, exitBlocked: false };
const commands = [
  [{ type: 'state' }, null],
  [{ type: 'authorize', context, catalogRevision: 1, expectedBindingRevision: 1, presetId: 'preset', model: 'model' }, { operation: 'authorize', requestId: null, runId: null }],
  [{ type: 'revoke', context, expectedBindingRevision: 1 }, { operation: 'revoke', requestId: null, runId: null }],
  [{ type: 'submit', context, catalogRevision: 1, bindingRevision: 2, requestId: 'request', prompt: 'line\nnext\titem' }, { operation: 'submit', requestId: 'request', runId: 'run' }],
  [{ type: 'cancel', runId: 'run', expectedRunRevision: 1 }, { operation: 'cancel', requestId: null, runId: 'run' }],
  [{ type: 'acknowledge', runId: 'run', expectedRunRevision: 1 }, { operation: 'acknowledge', requestId: null, runId: 'run' }],
];
const result = (receipt, stateValue = state) => ({ ok: true, reply: { state: stateValue, receipt } });
test('constants and all command receipts', () => {
  assert.deepEqual([ASSISTANT_IPC, ASSISTANT_CHANNEL, ASSISTANT_STATE_EVENT], ['prototype_workbench_assistant', 'moe-workbench-assistant-v1', 'prototype://workbench-assistant']);
  for (const [command, receipt] of commands) {
    assert.deepEqual(parseAssistantCommand(command), command);
    assert.deepEqual(parseAssistantResult(result(receipt), command), result(receipt));
    assert.equal(parseAssistantCommand({ ...command, extra: 1 }), null);
    if (receipt) {
      assert.equal(parseAssistantResult(result({ ...receipt, operation: 'revoke' === receipt.operation ? 'authorize' : 'revoke' }), command), null);
      assert.equal(parseAssistantResult(result({ ...receipt, extra: 1 }), command), null);
      assert.equal(parseAssistantResult(result({ ...receipt, runId: 'wrong' }), command), null);
    } else assert.equal(parseAssistantResult(result({ operation: 'revoke', requestId: null, runId: null }), command), null);
  }
  assert.equal(parseAssistantResult(result({ operation: 'submit', requestId: 'old', runId: 'run' }), commands[3][0]), null);
  assert.equal(parseAssistantResult(result({ operation: 'submit', requestId: 'request', runId: 'old' }), commands[3][0]), null);
  assert.equal(parseAssistantResult(result({ operation: 'cancel', requestId: 'request', runId: 'run' }), commands[4][0]), null);
});
test('nested shape, nulls, codes, text and budgets', () => {
  const command = commands[0][0];
  for (const invalid of [
    { ...state, receipt: null }, { ...state, binding: undefined }, { ...state, context: { ...context, extra: 1 } },
    { ...state, presets: [{ ...state.presets[0], extra: 1 }] }, { ...state, binding: { ...state.binding, context: null } },
    { ...state, runs: [{ ...run, message: undefined }] }, { ...state, runs: [{ ...run, code: 'raw_error' }] },
    { ...state, runs: [{ ...run, message: 'x'.repeat(8001) }] }, { ...state, runs: Array(65).fill(run) },
    { ...state, presets: Array(33).fill(state.presets[0]) }, { ...state, activeResources: 5 }, { ...state, revision: 0 },
  ]) assert.equal(parseAssistantResult(result(null, invalid), command), null);
  for (const prompt of ['', '  \n', 'x'.repeat(4097), 'bad\0']) assert.equal(parseAssistantCommand({ ...commands[3][0], prompt }), null);
  assert.ok(parseAssistantCommand({ ...commands[3][0], prompt: '🙂'.repeat(4096) }));
  assert.equal(parseAssistantCommand({ ...commands[3][0], requestId: 'wrong id' }), null);
  assert.deepEqual(parseAssistantResult({ ok: false, code: 'stale_binding' }, command), { ok: false, code: 'stale_binding' });
  assert.equal(parseAssistantResult({ ok: false, code: 'raw_error' }, command), null);
  assert.equal(parseAssistantResult({ ok: false, code: 'stale_binding', extra: 1 }, command), null);
});
test('every DTO field is required and nested extras are rejected', () => {
  const command = commands[0][0];
  for (const path of [[], ['context'], ['presets', 0], ['binding'], ['binding', 'context'], ['runs', 0], ['runs', 0, 'source']]) {
    const original = result(null);
    const target = path.reduce((object, key) => object[key], original.reply.state);
    for (const key of Object.keys(target)) {
      const copy = structuredClone(original);
      delete path.reduce((object, part) => object[part], copy.reply.state)[key];
      assert.equal(parseAssistantResult(copy, command), null, `${path.join('.')}.${key}`);
    }
    const copy = structuredClone(original);
    path.reduce((object, key) => object[key], copy.reply.state).extra = 1;
    assert.equal(parseAssistantResult(copy, command), null);
  }
  for (const [item] of commands) for (const key of Object.keys(item)) {
    const copy = structuredClone(item);
    delete copy[key];
    assert.equal(parseAssistantCommand(copy), null);
  }
});
test('IPC envelope injects null-or-positive documentRevision and requires it for mutations', () => {
  assert.deepEqual(parseAssistantIpcRequest({ documentRevision: null, command: { type: 'state' } }), { documentRevision: null, command: { type: 'state' } });
  assert.deepEqual(parseAssistantIpcRequest({ documentRevision: 3, command: commands[3][0] }), { documentRevision: 3, command: commands[3][0] });
  assert.equal(parseAssistantIpcRequest({ documentRevision: null, command: commands[3][0] }), null);
  assert.equal(parseAssistantIpcRequest({ documentRevision: 0, command: { type: 'state' } }), null);
  assert.equal(parseAssistantIpcRequest({ documentRevision: Number.MAX_SAFE_INTEGER + 1, command: { type: 'state' } }), null);
  assert.equal(parseAssistantIpcRequest({ documentRevision: 1, command: { type: 'state' }, extra: true }), null);
  assert.equal(parseAssistantIpcRequest({ documentRevision: 1, command: { type: 'state', extra: true } }), null);
});
