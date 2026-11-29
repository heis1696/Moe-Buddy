const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WorkbenchToolsParentBridge } = require('../.test-build/workbenchToolsParentBridge.js');
const { TOOLS_CHANNEL, parseToolsResult, parseToolsState } = require('../.test-build/workbenchToolsIpc.js');

const context = { projectId: 'wp-1', openGeneration: 2, graphVersion: 1 };
const makeState = (patch = {}) => ({ revision: 1, documentRevision: 2, documentSession: 'frame-1', context,
  policyRevision: 2, collaborationAllowed: false, pending: [], proposals: [], delivery: null, outputs: [], exitBlocked: false, ...patch });
const success = (state, receipt = null, project = null) => ({ ok: true, reply: { state, receipt, project } });
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function fixture() {
  let session = 'frame-1';
  let state = makeState();
  let respond = async (_doc, command) => {
    assert.equal(command.type, 'state');
    return success(state);
  };
  const posted = [], invoked = [], order = [];
  const frame = {};
  const bridge = new WorkbenchToolsParentBridge({
    post: message => { posted.push(message); order.push(message.type); },
    invoke: (doc, command) => { invoked.push({ doc, command }); return respond(doc, command); },
    session: () => session, connected: () => true,
    document: () => ({ documentRevision: state.documentRevision, documentSession: session }),
    readProjectState: async () => ({ revision: 10, dirty: false, busy: false, exitBlocked: false }),
    consumeProjectState: () => order.push('project'), onState: () => {},
  });
  bridge.handleLoad(session);
  await tick();
  const request = (id, command, extras = {}) => bridge.handleMessage(frame, frame, 'local', 'local',
    { channel: TOOLS_CHANNEL, type: 'request', session, id, command, ...extras });
  return { bridge, posted, invoked, order, frame, request,
    respond(fn) { respond = fn; }, state(next) { state = next; }, session(next) { session = next; },
    replies() { return posted.filter(message => message.type === 'reply'); } };
}

test('tools parent rejects wrong windows, extra fields, stale sessions and duplicate request IDs', async () => {
  const f = await fixture();
  const message = { channel: TOOLS_CHANNEL, type: 'request', session: 'frame-1', id: 1, command: { type: 'state' } };
  await f.bridge.handleMessage({}, f.frame, 'local', 'local', message);
  await f.bridge.handleMessage(f.frame, f.frame, 'remote', 'local', message);
  await f.request(1, { type: 'state' }, { session: 'old' });
  await f.request(1, { type: 'state' }, { extra: true });
  assert.equal(f.invoked.length, 1);
  await f.request(1, { type: 'state' });
  await f.request(1, { type: 'state' });
  assert.equal(f.replies().at(-1).result.code, 'invalid_command');
  assert.equal(f.invoked.length, 2);
  f.bridge.dispose();
});

test('tools parent validates commit ownership and publishes W2a state before the reply', async () => {
  const f = await fixture();
  const committed = { ...context, graphVersion: 2 };
  const output = { requestId: 'r', batchId: 'b', context: committed, status: 'committed', graph: null, nodeTypes: null,
    issues: [], proposalId: null, code: null };
  const result = success(makeState({ revision: 2, context: committed, delivery: { requestId: 'r', batchId: 'b', context: committed }, outputs: [output] }),
    { operation: 'service', requestId: 'r', context: committed }, { requestId: 'r', context: committed, projectJson: '{"after":1}', beforeProjectJson: '{"before":1}' });
  f.respond(async doc => { assert.equal(doc, 2); return result; });
  f.order.length = 0;
  await f.request(1, { type: 'service', requestId: 'r', expectedProjectRevision: 10, expectedContext: context, projectJson: '{"before":1}' });
  assert.equal(f.replies().at(-1).result.ok, true);
  assert.deepEqual(f.order, ['project', 'state', 'reply']);
  const malformed = JSON.parse(JSON.stringify(result));
  malformed.reply.project.context.graphVersion = 3;
  assert.equal(parseToolsResult(malformed, { type: 'service', requestId: 'r' }), null);
  f.bridge.dispose();
});

test('tools parent coalesces invalidations and preserves later continuous notifications', async () => {
  const f = await fixture();
  const first = deferred();
  let count = 0;
  f.respond(async () => ++count === 1 ? first.promise : success(makeState({ revision: count + 1 })));
  f.bridge.handleInvalidation({ revision: 2 });
  f.bridge.handleInvalidation({ revision: 3 });
  f.bridge.handleInvalidation({ revision: 4 });
  assert.equal(count, 1);
  first.resolve(success(makeState({ revision: 2 })));
  await tick();
  assert.equal(count, 2);
  f.bridge.handleInvalidation({ revision: 5 });
  await tick();
  assert.equal(count, 3);
  f.bridge.dispose();
});

test('tools parent discards delayed results from a previous actual load', async () => {
  const f = await fixture();
  const old = deferred();
  f.respond(async () => old.promise);
  const pending = f.request(1, { type: 'state' });
  f.session('frame-2');
  f.state(makeState({ revision: 3, documentRevision: 3, documentSession: 'frame-2' }));
  f.respond(async () => success(makeState({ revision: 3, documentRevision: 3, documentSession: 'frame-2' })));
  f.bridge.handleLoad('frame-2');
  await tick();
  old.resolve(success(makeState({ revision: 99 })));
  await pending;
  assert.equal(f.replies().length, 0);
  assert.equal(f.posted.filter(message => message.type === 'state' && message.state).at(-1).state.documentSession, 'frame-2');
  f.bridge.dispose();
});

test('tools parent retains unknown service outcomes and never resends mutations', async () => {
  const f = await fixture();
  f.respond(async () => { throw new Error('synthetic disconnect'); });
  await f.request(1, { type: 'service', requestId: 'r', expectedProjectRevision: 10, expectedContext: context, projectJson: '{}' });
  assert.equal(f.replies().at(-1).result.code, 'unknown_result');
  assert.equal(f.invoked.filter(call => call.command.type === 'service').length, 1);
  f.respond(async () => success(makeState({ revision: 3 })));
  await f.request(2, { type: 'state' });
  assert.equal(f.replies().at(-1).result.ok, true);
  f.bridge.dispose();
});

test('tools parent rejects equal-version contradictory state and malformed command receipts', async () => {
  const f = await fixture();
  f.respond(async () => success(makeState({ collaborationAllowed: true })));
  await f.request(1, { type: 'state' });
  assert.equal(f.replies().at(-1).result.code, 'invalid_reply');
  assert.equal(parseToolsResult(success(makeState(), { operation: 'dismiss', requestId: null, context }), { type: 'request' }), null);
  f.bridge.dispose();
});

test('tools wire validation accepts bounded long text but rejects incomplete nullable fields', () => {
  const state = makeState({ outputs: [{ requestId: 'r', batchId: 'b', context, status: 'read', graph: {
    nodes: [{ id: 'n', type: 'text', title: '', position: { x: 0, y: 0 }, width: 100, height: 100,
      text: { value: 'x'.repeat(4000), length: 200000, truncated: true }, media: null, rule: null }],
    connections: [], counts: { nodes: 1, connections: 0, media: 0, rules: 0 }, truncated: true,
  }, nodeTypes: null, issues: [], proposalId: null, code: null }] });
  assert.notEqual(parseToolsState(state), null);
  delete state.outputs[0].graph.nodes[0].rule;
  assert.equal(parseToolsState(state), null);
});
