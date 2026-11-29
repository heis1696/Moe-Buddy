const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WorkbenchMcpParentBridge } = require('../.test-build/workbenchMcpParentBridge.js');
const { MCP_CHANNEL } = require('../.test-build/workbenchMcpIpc.js');

const context = { projectId: 'wp-1', openGeneration: 2, graphVersion: 1 };
const endpoint = 'http://127.0.0.1:1234/mcp';
const token = '0123456789abcdef'.repeat(4);
const connection = { serverId: 'server-1', endpoint, token, protocolVersion: '2025-03-26' };
const makeState = (patch = {}) => ({
  revision: 2, controlRevision: 2, documentRevision: 5, documentSession: 'frame-1', context,
  enabled: false, serverId: null, endpoint: null, clientConnected: false,
  activeResources: 0, exitBlocked: false, ...patch,
});
const enabledState = (patch = {}) => makeState({ revision: 3, controlRevision: 3, enabled: true, serverId: 'server-1', endpoint, ...patch });
const success = (state, receipt = null, connectionValue = null) =>
  ({ ok: true, reply: { state, receipt, connection: connectionValue } });
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function fixture({ initialState = makeState() } = {}) {
  let currentSession = 'frame-1';
  let currentDocument = { documentRevision: 5, documentSession: 'frame-1' };
  let connected = true;
  let respond = async () => success(initialState);
  const calls = [], posted = [];
  let visible = 'unset';
  const frame = {};
  const bridge = new WorkbenchMcpParentBridge({
    post: message => posted.push(message),
    invoke: (doc, command) => { calls.push({ doc, command }); return respond(doc, command); },
    session: () => currentSession,
    connected: () => connected,
    document: () => currentDocument,
    onState: value => { visible = value; },
  });
  bridge.handleLoad(currentSession);
  await tick();
  const request = (id, command, extras = {}) => bridge.handleMessage(frame, frame, 'app://local', 'app://local',
    { channel: MCP_CHANNEL, type: 'request', session: currentSession, id, command, ...extras });
  return {
    bridge, calls, posted, frame, request,
    get visible() { return visible; },
    setRespond(fn) { respond = fn; },
    setSession(value) { currentSession = value; },
    setDocument(value) { currentDocument = value; },
    setConnected(value) { connected = value; },
    replies() { return posted.filter(message => message.type === 'reply'); },
    states() { return posted.filter(message => message.type === 'state'); },
  };
}

test('MCP bridge injects the attached document and never puts a token in state pushes', async () => {
  const f = await fixture();
  assert.deepEqual(f.calls[0], { doc: 5, command: { type: 'state' } });
  assert.equal(f.visible.documentRevision, 5);
  for (const message of f.states()) {
    assert.deepEqual(Object.keys(message).sort(), ['channel', 'session', 'state', 'type']);
    assert.equal(JSON.stringify(message).includes(token), false);
  }

  const before = f.calls.length;
  await f.bridge.handleMessage(f.frame, f.frame, 'app://local', 'app://local', {
    channel: MCP_CHANNEL, type: 'request', session: 'frame-1', id: 1, command: { type: 'state' }, documentRevision: 5,
  });
  assert.equal(f.calls.length, before, 'the child cannot supply documentRevision');
  await f.request(1, { type: 'state', revision: 1 });
  assert.equal(f.replies().at(-1).result.code, 'invalid_command');
  await f.request(1, { type: 'state' });
  assert.equal(f.calls.at(-1).doc, 5);
  f.bridge.dispose();
});

test('MCP bridge forwards a token only in start/connection replies, never in state', async () => {
  const f = await fixture();
  f.setRespond(async (_doc, command) => {
    if (command.type === 'start') return success(enabledState(), { operation: 'start', serverId: 'server-1' }, connection);
    if (command.type === 'connection') return success(enabledState(), null, connection);
    return success(enabledState());
  });
  await f.request(1, { type: 'start', context, expectedControlRevision: 2 });
  const started = f.replies().at(-1).result;
  assert.equal(started.ok, true);
  assert.deepEqual(started.reply.connection, connection);
  assert.equal(f.visible.enabled, true);
  assert.equal(JSON.stringify(f.states()).includes(token), false, 'state pushes never carry the token');

  await f.request(2, { type: 'connection' });
  const details = f.replies().at(-1).result;
  assert.equal(details.ok, true);
  assert.deepEqual(details.reply.connection, connection);

  await f.request(3, { type: 'state' });
  assert.equal(f.replies().at(-1).result.reply.connection, null);
  f.bridge.dispose();
});

test('MCP bridge accepts a start without connection details but never leaks a state token', async () => {
  const f = await fixture();
  f.setRespond(async () => success(enabledState(), { operation: 'start', serverId: 'server-1' }, null));
  await f.request(1, { type: 'start', context, expectedControlRevision: 2 });
  assert.equal(f.replies().at(-1).result.ok, true);
  assert.equal(f.replies().at(-1).result.reply.connection, null);
  assert.equal(f.visible.enabled, true);
  f.bridge.dispose();
});

test('MCP bridge requires the stop receipt to name the previously enabled server', async () => {
  const f = await fixture({ initialState: enabledState() });
  const disabled = makeState({ revision: 4, controlRevision: 4, enabled: false, serverId: null, endpoint: null });
  f.setRespond(async () => success(disabled, { operation: 'stop', serverId: 'server-1' }, null));
  await f.request(1, { type: 'stop', expectedControlRevision: 3 });
  assert.equal(f.replies().at(-1).result.ok, true);
  assert.equal(f.visible.enabled, false);
  assert.equal(JSON.stringify(f.states()).includes(token), false);

  // A fresh bridge with the same prior server id must reject a mismatched receipt.
  const g = await fixture({ initialState: enabledState() });
  g.setRespond(async () => success(disabled, { operation: 'stop', serverId: 'other-server' }, null));
  await g.request(1, { type: 'stop', expectedControlRevision: 3 });
  assert.equal(g.replies().at(-1).result.code, 'invalid_reply');
  assert.equal(g.visible, null, 'a mismatched stop receipt closes the bridge');
  g.bridge.dispose();

  const h = await fixture({ initialState: enabledState() });
  h.setRespond(async () => success(disabled, { operation: 'stop', serverId: null }, null));
  await h.request(1, { type: 'stop', expectedControlRevision: 3 });
  assert.equal(h.replies().at(-1).result.code, 'invalid_reply');
  h.bridge.dispose();
  f.bridge.dispose();
});

test('MCP bridge requires an explicit null stop receipt when no server was enabled', async () => {
  const f = await fixture();
  f.setRespond(async () => success(makeState({ revision: 3, controlRevision: 3 }), { operation: 'stop', serverId: null }, null));
  await f.request(1, { type: 'stop', expectedControlRevision: 2 });
  assert.equal(f.replies().at(-1).result.ok, true);
  assert.equal(f.visible.revision, 3);
  f.bridge.dispose();
});

test('MCP bridge coalesces invalidations and closes on equal-revision contradictions', async () => {
  const f = await fixture();
  const gate = deferred();
  let count = 0;
  f.setRespond(async () => { count += 1; return count === 1 ? gate.promise : success(makeState({ revision: count + 2 })); });
  const before = f.calls.length;
  f.bridge.handleInvalidation({ revision: 3 });
  f.bridge.handleInvalidation({ revision: 4 });
  f.bridge.handleInvalidation({ revision: 5 });
  assert.equal(f.calls.length, before + 1);
  gate.resolve(success(makeState({ revision: 3 })));
  await tick();
  assert.equal(f.calls.length, before + 2);
  assert.equal(f.visible.revision, 4);

  f.setRespond(async () => success(makeState({ revision: 4, clientConnected: true })));
  f.bridge.handleInvalidation({ revision: 7 });
  await tick();
  assert.equal(f.visible, null, 'same revision with different content closes the bridge');
  assert.equal(f.states().at(-1).state, null);
  f.setRespond(async () => success(makeState({ revision: 4 })));
  await f.request(1, { type: 'state' });
  assert.equal(f.visible, null, 'the contradictory revision stays sealed after the original content returns');
  assert.equal(f.replies().at(-1).result.code, 'invalid_reply');
  f.setRespond(async () => success(makeState({ revision: 5 })));
  await f.request(2, { type: 'state' });
  assert.equal(f.visible.revision, 5);
  f.bridge.dispose();
});

test('MCP bridge recovers identical content at the same revision after a transport failure', async () => {
  const f = await fixture();
  f.setRespond(async () => { throw new Error('synthetic disconnect'); });
  f.bridge.handleInvalidation({ revision: 3 });
  await tick();
  assert.equal(f.visible, null);
  f.setRespond(async () => success(makeState()));
  await f.request(1, { type: 'state' });
  assert.equal(f.replies().at(-1).result.ok, true);
  assert.equal(f.visible.revision, 2);
  f.bridge.dispose();
});

test('MCP bridge drops delayed replies from a previous load', async () => {
  const f = await fixture();
  const gate = deferred();
  f.setRespond(async doc => doc === 5 ? gate.promise : success(makeState({ revision: 4, documentRevision: 6, documentSession: 'frame-2' })));
  f.bridge.handleInvalidation({ revision: 3 });
  const oldCalls = f.calls.length;
  f.setSession('frame-2');
  f.setDocument({ documentRevision: 6, documentSession: 'frame-2' });
  f.bridge.handleLoad('frame-2');
  await tick();
  assert.equal(f.calls.length, oldCalls + 1);
  gate.resolve(success(makeState({ revision: 99 })));
  await tick();
  assert.equal(f.visible.documentSession, 'frame-2');
  assert.equal(f.replies().length, 0);
  f.bridge.dispose();
});

test('MCP bridge dispose drops a late connection reply and clears visible state', async () => {
  const f = await fixture({ initialState: enabledState() });
  f.posted.length = 0;
  const gate = deferred();
  f.setRespond(async () => gate.promise);
  const pending = f.request(1, { type: 'connection' });
  f.bridge.dispose();
  gate.resolve(success(enabledState({ revision: 4 }), null, connection));
  await pending;
  assert.equal(f.visible, null);
  assert.equal(f.replies().length, 0);
  assert.equal(JSON.stringify(f.posted).includes(token), false);
});

test('MCP bridge clears the visible connection synchronously on a generation switch', async () => {
  const f = await fixture({ initialState: enabledState() });
  f.setRespond(async () => success(enabledState(), null, connection));
  await f.request(1, { type: 'connection' });
  assert.equal(f.replies().at(-1).result.reply.connection.token, token, 'details are visible before the switch');

  const gate = deferred();
  f.setRespond(async doc => (doc === 5
    ? gate.promise
    : success(makeState({ revision: 5, documentRevision: 6 }))));
  f.bridge.handleInvalidation({ revision: 3 });
  assert.equal(f.calls.at(-1).doc, 5, 'the old document read is in flight');
  const statesBefore = f.states().length;

  f.setDocument({ documentRevision: 6, documentSession: 'frame-1' });
  f.bridge.resume();
  assert.equal(f.visible, null, 'the previous generation is cleared before the new read resolves');
  assert.equal(f.states().length, statesBefore + 1, 'the child is told to drop the old connection immediately');
  assert.equal(f.states().at(-1).state, null);
  assert.equal(JSON.stringify(f.states()).includes(token), false);

  // The old in-flight read cannot become the new document state.
  gate.resolve(success(makeState({ revision: 4, documentRevision: 5 })));
  await tick();
  assert.equal(f.calls.at(-1).doc, 6, 'the stale read is replaced by a read for the new document');
  assert.equal(f.visible.documentRevision, 6);
  assert.equal(f.visible.enabled, false);
  f.bridge.dispose();
});

test('MCP bridge refuses mutations while the new document state is still pending', async () => {
  const f = await fixture({ initialState: enabledState() });
  const gate = deferred();
  f.setRespond(async doc => (doc === 5
    ? gate.promise
    : success(makeState({ revision: 5, documentRevision: 6 }))));
  f.bridge.handleInvalidation({ revision: 3 });
  f.setDocument({ documentRevision: 6, documentSession: 'frame-1' });
  f.bridge.resume();
  await f.request(1, { type: 'stop', expectedControlRevision: 3 });
  assert.deepEqual(f.replies().at(-1).result, { ok: false, code: 'stale_session' });
  assert.equal(f.calls.filter(call => call.command.type === 'stop').length, 0, 'the old state is not permission');
  gate.resolve(success(makeState({ revision: 4, documentRevision: 5 })));
  await tick();
  assert.equal(f.visible.documentRevision, 6);
  f.bridge.dispose();
});

test('MCP bridge drops a delayed token reply that was in flight when the generation switched', async () => {
  const f = await fixture({ initialState: enabledState() });
  const gate = deferred();
  f.setRespond(async (_doc, command) => (command.type === 'connection'
    ? gate.promise
    : success(makeState({ revision: 5, documentRevision: 6 }))));
  const sending = f.request(1, { type: 'connection' });
  await tick();
  assert.equal(f.calls.at(-1).command.type, 'connection');

  f.setDocument({ documentRevision: 6, documentSession: 'frame-1' });
  f.posted.length = 0;
  f.bridge.resume();
  assert.equal(f.visible, null);
  gate.resolve(success(enabledState({ revision: 9 }), null, connection));
  await sending;
  assert.deepEqual(f.replies().at(-1).result, { ok: false, code: 'stale_session' });
  assert.equal(JSON.stringify(f.posted).includes(token), false, 'the old token never reaches the child');
  f.bridge.dispose();
});

test('MCP bridge clears details when generation is unknown and rejects an old token reply', async () => {
  const f = await fixture({ initialState: enabledState() });
  const gate = deferred();
  f.setRespond(async (_doc, command) => command.type === 'connection'
    ? gate.promise : success(enabledState({ revision: 4 })));
  const pending = f.request(1, { type: 'connection' });
  await tick();
  f.setDocument(null);
  f.bridge.resume();
  assert.equal(f.visible, null);
  assert.equal(f.states().at(-1).state, null);
  gate.resolve(success(enabledState({ revision: 4 }), null, connection));
  await pending;
  assert.deepEqual(f.replies().at(-1).result, { ok: false, code: 'stale_session' });
  assert.equal(JSON.stringify(f.posted).includes(token), false);
  assert.equal(f.visible, null);
});

test('MCP bridge rejects a pre-outage reply even when the same document revision returns', async () => {
  const f = await fixture({ initialState: enabledState() });
  const gate = deferred();
  f.setRespond(async (_doc, command) => command.type === 'connection'
    ? gate.promise : success(enabledState({ revision: 4 })));
  const pending = f.request(1, { type: 'connection' });
  await tick();
  f.setDocument(null);
  f.bridge.resume();
  f.setDocument({ documentRevision: 5, documentSession: 'frame-1' });
  f.bridge.resume();
  gate.resolve(success(enabledState({ revision: 4 }), null, connection));
  await pending;
  await tick();
  assert.deepEqual(f.replies().at(-1).result, { ok: false, code: 'stale_session' });
  assert.equal(JSON.stringify(f.posted).includes(token), false);
  assert.equal(f.visible.documentRevision, 5, 'only the fresh state read restores visibility');
});
