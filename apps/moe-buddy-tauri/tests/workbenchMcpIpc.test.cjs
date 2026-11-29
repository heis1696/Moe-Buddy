const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMcpCommand, parseMcpResult, parseMcpIpcRequest, MCP_IPC, MCP_CHANNEL, MCP_STATE_EVENT } = require('../.test-build/workbenchMcpIpc.js');
const context = { projectId: 'project', openGeneration: 1, graphVersion: 2 };
const endpoint = 'http://127.0.0.1:1234/mcp';
const state = { revision: 2, controlRevision: 2, documentRevision: 1, documentSession: 'session', context, enabled: true, serverId: 'server', endpoint, clientConnected: false, activeResources: 0, exitBlocked: false };
const connection = { serverId: 'server', endpoint, token: '0123456789abcdef'.repeat(4), protocolVersion: '2025-03-26' };
const result = (receipt, connectionValue = null, stateValue = state) => ({ ok: true, reply: { state: stateValue, receipt, connection: connectionValue } });
const commands = [
  [{ type: 'state' }, null, null],
  [{ type: 'start', context, expectedControlRevision: 1 }, { operation: 'start', serverId: 'server' }, connection],
  [{ type: 'stop', expectedControlRevision: 1 }, { operation: 'stop', serverId: 'server' }, null],
  [{ type: 'connection' }, null, connection],
];
test('constants, commands and receipts', () => {
  assert.deepEqual([MCP_IPC, MCP_CHANNEL, MCP_STATE_EVENT], ['prototype_workbench_mcp', 'moe-workbench-mcp-v1', 'prototype://workbench-mcp']);
  for (const [command, receipt, info] of commands) {
    assert.deepEqual(parseMcpCommand(command), command);
    assert.deepEqual(parseMcpResult(result(receipt, info), command), result(receipt, info));
    assert.equal(parseMcpCommand({ ...command, extra: 1 }), null);
    if (receipt) assert.equal(parseMcpResult(result({ ...receipt, operation: receipt.operation === 'start' ? 'stop' : 'start' }, info), command), null);
    else assert.equal(parseMcpResult(result({ operation: 'stop', serverId: null }, info), command), null);
  }
  assert.equal(parseMcpResult(result({ operation: 'start', serverId: 'old' }, connection), commands[1][0]), null);
  assert.equal(parseMcpResult(result(null, { ...connection, serverId: 'old' }), commands[3][0]), null);
  assert.equal(parseMcpResult(result(null, connection), commands[0][0]), null);
  assert.equal(parseMcpResult(result({ operation: 'stop', serverId: 'server' }, connection), commands[2][0]), null);
});
test('nested fields, nulls, identity, codes and budgets', () => {
  for (const invalid of [
    { ...state, receipt: null }, { ...state, serverId: undefined }, { ...state, context: { ...context, extra: 1 } },
    { ...state, documentRevision: 0 }, { ...state, activeResources: 5 }, { ...state, endpoint: 'x'.repeat(2049) },
  ]) assert.equal(parseMcpResult(result(null, null, invalid), commands[0][0]), null);
  for (const invalid of [
    { ...connection, token: undefined }, { ...connection, token: 'x'.repeat(513) }, { ...connection, extra: 1 },
    { ...connection, endpoint: 'http://other' }, { ...connection, protocolVersion: 'old' },
  ]) assert.equal(parseMcpResult(result(null, invalid), commands[3][0]), null);
  assert.equal(parseMcpCommand({ ...commands[1][0], context: { ...context, graphVersion: 0 } }), null);
  assert.equal(parseMcpCommand({ type: 'stop', expectedControlRevision: Number.MAX_SAFE_INTEGER + 1 }), null);
  assert.deepEqual(parseMcpResult({ ok: false, code: 'stale_control' }, commands[0][0]), { ok: false, code: 'stale_control' });
  assert.equal(parseMcpResult({ ok: false, code: 'raw_error' }, commands[0][0]), null);
});
test('every DTO field is required and nested extras are rejected', () => {
  for (const path of [['state'], ['state', 'context'], ['connection']]) {
    const original = result(null, connection);
    const target = path.reduce ( (object, key) => object[key], original.reply);
    for (const key of Object.keys(target)) {
      const copy = structuredClone(original);
      delete path.reduce((object, part) => object[part], copy.reply)[key];
      assert.equal(parseMcpResult(copy, commands[3][0]), null, `${path.join('.')}.${key}`);
    }
    const copy = structuredClone(original);
    path.reduce((object, key) => object[key], copy.reply).extra = 1;
    assert.equal(parseMcpResult(copy, commands[3][0]), null);
  }
  for (const [item] of commands) for (const key of Object.keys(item)) {
    const copy = structuredClone(item);
    delete copy[key];
    assert.equal(parseMcpCommand(copy), null);
  }
});
test('IPC envelope requires a positive documentRevision except for state', () => {
  assert.deepEqual(parseMcpIpcRequest({ documentRevision: null, command: { type: 'state' } }), { documentRevision: null, command: { type: 'state' } });
  assert.deepEqual(parseMcpIpcRequest({ documentRevision: 3, command: commands[1][0] }), { documentRevision: 3, command: commands[1][0] });
  assert.equal(parseMcpIpcRequest({ documentRevision: null, command: commands[1][0] }), null);
  assert.equal(parseMcpIpcRequest({ documentRevision: null, command: { type: 'connection' } }), null);
  assert.equal(parseMcpIpcRequest({ documentRevision: -1, command: { type: 'state' } }), null);
  assert.equal(parseMcpIpcRequest({ documentRevision: 1, command: { type: 'state' }, extra: true }), null);
});
