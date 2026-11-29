const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WorkbenchAssistantParentBridge } = require('../.test-build/workbenchAssistantParentBridge.js');
const { ASSISTANT_CHANNEL } = require('../.test-build/workbenchAssistantIpc.js');

const context = { projectId: 'wp-1', openGeneration: 2, graphVersion: 1 };
const makeState = (patch = {}) => ({
  revision: 2, documentRevision: 5, documentSession: 'frame-1', context,
  catalogRevision: 1, presets: [], bindingRevision: 1, binding: null,
  runs: [], activeResources: 0, exitBlocked: false, ...patch,
});
const success = (state, receipt = null) => ({ ok: true, reply: { state, receipt } });
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function fixture({ session = 'frame-1', document = { documentRevision: 5, documentSession: 'frame-1' } } = {}) {
  let currentSession = session;
  let currentDocument = document;
  let connected = true;
  let state = makeState();
  let respond = async () => success(state);
  const calls = [], posted = [];
  let visible = 'unset';
  const frame = {};
  const bridge = new WorkbenchAssistantParentBridge({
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
    { channel: ASSISTANT_CHANNEL, type: 'request', session: currentSession, id, command, ...extras });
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

test('assistant bridge injects the attached W2b document and rejects child-supplied revisions', async () => {
  const f = await fixture();
  assert.deepEqual(f.calls[0], { doc: 5, command: { type: 'state' } });
  assert.equal(f.visible.documentRevision, 5);
  assert.equal(f.visible.documentSession, 'frame-1');
  assert.ok(f.posted.some(message => message.type === 'state' && message.state?.revision === 2));

  const before = f.calls.length;
  await f.bridge.handleMessage({}, f.frame, 'app://local', 'app://local', {
    channel: ASSISTANT_CHANNEL, type: 'request', session: 'frame-1', id: 1, command: { type: 'state' },
  });
  await f.bridge.handleMessage(f.frame, f.frame, 'https://evil.example', 'app://local', {
    channel: ASSISTANT_CHANNEL, type: 'request', session: 'frame-1', id: 1, command: { type: 'state' },
  });
  await f.request(1, { type: 'state' }, { documentRevision: 5 });
  assert.equal(f.calls.length, before, 'wrong source/origin and child document injection must not dispatch');
  assert.equal(f.replies().length, 0);

  await f.request(1, { type: 'state' });
  assert.equal(f.calls.at(-1).doc, 5, 'the parent, not the child, supplies documentRevision');
  await f.request(1, { type: 'state' });
  assert.equal(f.replies().at(-1).result.code, 'invalid_command', 'request ids must increase');
  f.bridge.dispose();
});

test('assistant bridge waits for the matching W2b document and refuses foreign sessions', async () => {
  const f = await fixture({ document: null });
  assert.equal(f.calls.length, 0, 'no state read before the W2b document exists');
  await f.request(1, { type: 'state' });
  assert.equal(f.replies().at(-1).result.code, 'stale_session');
  assert.equal(f.calls.length, 0);
  f.setDocument({ documentRevision: 5, documentSession: 'other-frame' });
  f.bridge.resume();
  await tick();
  assert.equal(f.calls.length, 0, 'a document for another session is not usable');
  f.bridge.dispose();
});

test('assistant bridge coalesces invalidations and reads once more after the trailing marker', async () => {
  const f = await fixture();
  const gate = deferred();
  let count = 0;
  f.setRespond(async () => {
    count += 1;
    if (count === 1) return gate.promise;
    return success(makeState({ revision: count + 2 }));
  });
  const before = f.calls.length;
  f.bridge.handleInvalidation({ revision: 3, extra: true });
  f.bridge.handleInvalidation({ revision: 0 });
  assert.equal(f.calls.length, before, 'malformed invalidations must not trigger a state read');
  f.bridge.handleInvalidation({ revision: 3 });
  f.bridge.handleInvalidation({ revision: 4 });
  f.bridge.handleInvalidation({ revision: 5 });
  assert.equal(f.calls.length, before + 1, 'only one read is in flight');
  gate.resolve(success(makeState({ revision: 3 })));
  await tick();
  assert.equal(f.calls.length, before + 2, 'the pending marker starts exactly one follow-up read');
  assert.equal(f.visible.revision, 4);
  f.bridge.handleInvalidation({ revision: 6 });
  await tick();
  assert.equal(f.calls.length, before + 3);
  f.bridge.dispose();
});

test('assistant bridge closes on equal-revision different content and recovers on a newer read', async () => {
  const f = await fixture();
  f.setRespond(async () => success(makeState({ catalogRevision: 2 })));
  f.bridge.handleInvalidation({ revision: 3 });
  await tick();
  assert.equal(f.visible, null, 'same revision with different content must fail closed');
  assert.equal(f.states().at(-1).state, null);
  assert.equal(f.replies().length, 0, 'an invalidation is never answered as a request');

  f.setRespond(async () => success(makeState()));
  await f.request(1, { type: 'state' });
  assert.equal(f.visible, null, 'the contradictory revision stays sealed even if the old content returns');
  assert.equal(f.replies().at(-1).result.code, 'invalid_reply');

  f.setRespond(async () => success(makeState({ revision: 3 })));
  await f.request(2, { type: 'state' });
  assert.equal(f.visible.revision, 3, 'a strictly newer read restores the bridge');
  assert.equal(f.replies().at(-1).result.ok, true);
  f.bridge.dispose();
});

test('assistant bridge recovers identical content at the same revision after a transport failure', async () => {
  const f = await fixture();
  f.setRespond(async () => { throw new Error('synthetic disconnect'); });
  f.bridge.handleInvalidation({ revision: 3 });
  await tick();
  assert.equal(f.visible, null);

  f.setRespond(async () => success(makeState()));
  await f.request(1, { type: 'state' });
  assert.equal(f.replies().at(-1).result.ok, true);
  assert.equal(f.visible.revision, 2, 'identical content is not a same-version contradiction');
  f.bridge.dispose();
});

test('assistant bridge ignores delayed reads from a previous load and keeps the new session isolated', async () => {
  const f = await fixture();
  const gate = deferred();
  f.setRespond(async doc => doc === 5 ? gate.promise : success(makeState({ revision: 4, documentRevision: 6, documentSession: 'frame-2' })));
  f.bridge.handleInvalidation({ revision: 3 });
  const oldCalls = f.calls.length;
  f.setSession('frame-2');
  f.setDocument({ documentRevision: 6, documentSession: 'frame-2' });
  f.bridge.handleLoad('frame-2');
  await tick();
  assert.equal(f.calls.length, oldCalls + 1, 'the new load reads its own document');
  const oldStatesBefore = f.states().filter(message => message.session === 'frame-1' && message.state !== null).length;
  gate.resolve(success(makeState({ revision: 99 })));
  await tick();
  assert.equal(f.visible.documentSession, 'frame-2');
  assert.equal(
    f.states().filter(message => message.session === 'frame-1' && message.state !== null).length,
    oldStatesBefore,
    'the old load cannot publish into the new session',
  );
  assert.equal(f.replies().length, 0, 'the old load receives no reply');
  f.bridge.dispose();
});

test('assistant bridge publishes state before the mutation reply and never resends unknown commands', async () => {
  const f = await fixture();
  f.posted.length = 0;
  const authorize = {
    type: 'authorize', context, catalogRevision: 1, expectedBindingRevision: 1, presetId: 'preset-1', model: 'model-1',
  };
  f.setRespond(async () => success(makeState({
    revision: 3,
    binding: { context, presetId: 'preset-1', model: 'model-1', endpoint: 'https://example.test', catalogRevision: 1, transmissionAllowed: true },
    bindingRevision: 2,
  }), { operation: 'authorize', requestId: null, runId: null }));
  await f.request(1, authorize);
  assert.deepEqual(f.posted.slice(-2).map(message => message.type), ['state', 'reply']);
  assert.equal(f.replies().at(-1).result.ok, true);

  f.setRespond(async () => { throw new Error('synthetic disconnect'); });
  await f.request(2, { type: 'cancel', runId: 'run-1', expectedRunRevision: 1 });
  assert.equal(f.replies().at(-1).result.code, 'unknown_result');
  assert.equal(f.calls.filter(call => call.command.type === 'cancel').length, 1, 'unknown results are not replayed');
  f.bridge.dispose();
});

test('assistant bridge dispose clears the visible state and drops late replies', async () => {
  const f = await fixture();
  f.posted.length = 0;
  const gate = deferred();
  f.setRespond(async () => gate.promise);
  const pending = f.request(1, { type: 'state' });
  f.bridge.dispose();
  gate.resolve(success(makeState({ revision: 7 })));
  await pending;
  assert.equal(f.visible, null);
  assert.equal(f.replies().length, 0);
  assert.equal(f.states().length, 0);
});

test('assistant bridge clears the previous generation and replaces an in-flight read', async () => {
  const f = await fixture();
  const gate = deferred();
  f.setRespond(async doc => (doc === 5
    ? gate.promise
    : success(makeState({ revision: 4, documentRevision: 6 }))));
  f.bridge.handleInvalidation({ revision: 3 });
  assert.equal(f.calls.at(-1).doc, 5, 'the old document read is in flight');
  const statesBefore = f.states().length;

  f.setDocument({ documentRevision: 6, documentSession: 'frame-1' });
  f.bridge.resume();
  assert.equal(f.visible, null, 'the previous generation is cleared before the new read resolves');
  assert.equal(f.states().length, statesBefore + 1, 'the child is told to drop the old state immediately');
  assert.equal(f.states().at(-1).state, null);

  gate.resolve(success(makeState({ revision: 3, documentRevision: 5 })));
  await tick();
  assert.equal(f.calls.at(-1).doc, 6, 'the stale read is replaced by a read for the new document');
  assert.equal(f.visible.documentRevision, 6);
  assert.equal(f.visible.revision, 4);
  f.bridge.dispose();
});

test('assistant bridge rejects a delayed mutation reply from the previous document generation', async () => {
  const f = await fixture();
  const gate = deferred();
  f.setRespond(async (_doc, command) => (command.type === 'state'
    ? success(makeState({ revision: 4, documentRevision: 6 }))
    : gate.promise));
  const sending = f.request(1, { type: 'cancel', runId: 'run-1', expectedRunRevision: 1 });
  await tick();
  assert.equal(f.calls.at(-1).command.type, 'cancel');

  f.setDocument({ documentRevision: 6, documentSession: 'frame-1' });
  f.bridge.resume();
  assert.equal(f.visible, null);
  gate.resolve(success(makeState({
    revision: 9,
    binding: { context, presetId: 'preset-1', model: 'model-1', endpoint: 'https://example.test', catalogRevision: 1, transmissionAllowed: true },
    bindingRevision: 2,
  }), { operation: 'cancel', requestId: null, runId: 'run-1' }));
  await sending;
  assert.deepEqual(f.replies().at(-1).result, { ok: false, code: 'stale_session' });
  assert.equal(f.visible.documentRevision, 6, 'the new document state is the only visible one');
  assert.equal(f.visible.revision, 4, 'the previous generation permission is never applied');
  f.bridge.dispose();
});

test('assistant bridge clears old permission when generation is unknown and rejects a late read', async () => {
  const f = await fixture();
  const gate = deferred();
  f.setRespond(async () => gate.promise);
  f.bridge.handleInvalidation({ revision: 3 });
  await tick();
  f.setDocument(null);
  f.bridge.resume();
  assert.equal(f.visible, null);
  assert.equal(f.states().at(-1).state, null);
  gate.resolve(success(makeState({ revision: 3 })));
  await tick();
  assert.equal(f.visible, null);
});
