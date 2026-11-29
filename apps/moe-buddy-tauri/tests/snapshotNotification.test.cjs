const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

// 通知适配回归：宿主快照事件已改为只发 `{ revision }`，完整快照必须经
// `prototype_snapshot` 重读；浮窗重读允许同修订的合法变化，但通知爆发的
// 并发读取要合并，解绑后迟到的回包不得再进入界面。这里执行真实
// src/platform/tauri.ts，只替换 Tauri 通道与宿主回包。

const TAURI_PATH = path.join(__dirname, '../src/platform/tauri.ts');
const CORE_BUILD = path.join(__dirname, '../.test-build');
const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

function mainSnapshot(revision) {
  return {
    revision,
    presentationRevision: revision,
    mode: 'offline',
    revoked: false,
    chat: { draft: '', messages: [], status: 'ready', failure: null },
    closeConfirmation: false,
    closeIntent: null,
    managementDraft: { version: 0, dirty: false, kind: 'none' },
    managementExit: null,
    managementDiscardedVersion: null,
    chatDraft: {
      revision: 1,
      discard: null,
      sessions: [
        { id: 's-a', revision: 1, discardedRevision: null },
        { id: 's-b', revision: 1, discardedRevision: null },
      ],
    },
    activePreset: '',
    externalTransmissionAllowed: false,
    presets: [],
    memories: [],
    diagnostics: [],
    notice: null,
    modelSettings: null,
    persistenceEnabled: true,
    connectionsRevision: 1,
    connections: [],
    chatUsage: null,
    connectionTest: null,
    activeSessionId: 's-a',
    sessionsRevision: 3,
    sessions: [
      { id: 's-a', label: '会话 A', archived: false, status: 'ready' },
      { id: 's-b', label: '会话 B', archived: false, status: 'ready' },
    ],
    sessionIsolationAllowed: false,
    activeBuddyId: 'buddy-a',
    buddiesRevision: 4,
    activeBuddyPersona: '伙伴 A 的合成人设',
    buddyCommit: null,
    buddies: [
      { id: 'buddy-a', label: '伙伴 A', profileRevision: 1, personaRevision: 1, modelRevision: 1 },
    ],
  };
}

function bubbleSnapshot(revision, activePreset) {
  return {
    revision,
    presentationRevision: revision,
    presentationRevision: revision,
    mode: 'offline',
    revoked: false,
    notice: null,
    activeBuddyId: 'buddy-a',
    buddiesRevision: 2,
    activeSessionId: 'sess-1',
    sessionsRevision: 5,
    activePreset,
    externalTransmissionAllowed: false,
    closeConfirmation: false,
    chat: {
      draft: '',
      status: 'ready',
      failure: null,
      recentMessages: [],
      totalMessages: 0,
    },
  };
}

function menuSnapshot(revision, buddyLabel) {
  return {
    revision,
    presentationRevision: revision,
    presentationRevision: revision,
    revoked: false,
    notice: null,
    buddyLabel,
    activeBuddyId: 'buddy-a',
    buddiesRevision: 2,
    activePreset: '',
    externalTransmissionAllowed: false,
    closeConfirmation: false,
  };
}

function loadPlatform() {
  const source = fs.readFileSync(TAURI_PATH, 'utf8');
  const script = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const handlers = new Map();
  const reads = [];
  let unlistenCount = 0;
  const eventApi = {
    listen(event, handler) {
      handlers.set(event, handler);
      return Promise.resolve(() => {
        unlistenCount += 1;
      });
    },
  };
  const coreApi = {
    isTauri: () => false,
    async invoke(command) {
      if (command !== 'prototype_snapshot') throw new Error(`unexpected command: ${command}`);
      const next = reads.shift();
      if (next === undefined) throw new Error('no queued snapshot read');
      return await next();
    },
  };
  const windowApi = {
    getCurrentWindow: () => ({ label: 'main' }),
  };

  const exported = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    setTimeout,
    clearTimeout,
    Promise,
    ArrayBuffer,
    Uint8Array,
    console,
    require(name) {
      if (name === '@tauri-apps/api/core') return coreApi;
      if (name === '@tauri-apps/api/event') return eventApi;
      if (name === '@tauri-apps/api/window') return windowApi;
      if (name.startsWith('../core/')) {
        return require(path.join(CORE_BUILD, name.slice('../core/'.length) + '.js'));
      }
      throw new Error(`Unexpected platform dependency: ${name}`);
    },
  };
  vm.runInNewContext(script, context, { filename: TAURI_PATH });
  return {
    platform: exported.exports,
    handlers,
    reads,
    get unlistenCount() {
      return unlistenCount;
    },
    emit(event, payload) {
      const handler = handlers.get(event);
      assert.ok(handler, `missing handler for ${event}`);
      handler({ payload });
    },
    queue(read) {
      reads.push(read);
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('主窗通知只带 revision：经 prototype_snapshot 重读后才交给 handler', async () => {
  const app = loadPlatform();
  const handled = [];
  const unlisten = await app.platform.listenSnapshotEvents((value) => handled.push(value));
  try {
    app.queue(async () => ({ snapshot: mainSnapshot(5), error: null }));
    app.emit('prototype://snapshot', { revision: 5 });
    await flush();
    assert.equal(handled.length, 1);
    assert.equal(handled[0].snapshot.revision, 5);
    assert.equal(handled[0].error, null);

    // 事件负载即使夹带正文也不被当成快照；非法失效信号不读取，直接交回未知。
    app.emit('prototype://snapshot', { revision: 6, snapshot: mainSnapshot(6) });
    await flush();
    assert.equal(app.reads.length, 0);
    assert.equal(handled.length, 2);
    assert.equal(handled[1], null);
  } finally {
    await unlisten();
  }
  assert.equal(app.unlistenCount, 1);
});

test('浮窗通知严格校验 { revision } 后触发统一刷新入口', async () => {
  const app = loadPlatform();
  let invalidations = 0;
  const unlisten = await app.platform.listenBubbleSnapshotInvalidations(() => invalidations++);
  app.emit('prototype://snapshot-bubble', { revision: 5 });
  app.emit('prototype://snapshot-bubble', { revision: 5, text: '禁止正文' });
  app.emit('prototype://snapshot-bubble', { revision: 0 });
  assert.equal(invalidations, 1);
  assert.equal(app.reads.length, 0, '浮窗查询由组件统一入口发起');
  await unlisten();
});

test('浮窗通知并发合并为一次在途加一次待读，并允许同修订的合法变化', async () => {
  const app = loadPlatform();
  const handled = [];
  const unlisten = await app.platform.listenBubbleSnapshotEvents((value) => handled.push(value));
  try {
    const first = deferred();
    const second = deferred();
    app.queue(() => first.promise);
    app.queue(() => second.promise);
    app.emit('prototype://snapshot-bubble', { revision: 7 });
    app.emit('prototype://snapshot-bubble', { revision: 7 });
    app.emit('prototype://snapshot-bubble', { revision: 7 });
    await flush();
    assert.equal(app.reads.length, 1, '第二个读取必须等首个在途读取结束');

    first.resolve({ snapshot: bubbleSnapshot(7, '第一次'), error: null });
    await flush();
    assert.equal(app.reads.length, 0);
    second.resolve({ snapshot: { ...bubbleSnapshot(7, '第二次'), presentationRevision: 8 }, error: null });
    await flush();
    assert.equal(handled.length, 2);
    assert.equal(handled[0].activePreset, '第一次');
    assert.equal(handled[1].activePreset, '第二次', '同修订的合法重读变化不得被去重丢弃');
    assert.equal(handled[1].revision, 7);
    assert.equal(handled[1].presentationRevision, 8);
  } finally {
    await unlisten();
  }
});

test('菜单通知同样重读本窗信封；解绑后迟到回包不再交给 handler', async () => {
  const app = loadPlatform();
  const menuHandled = [];
  const menuUnlisten = await app.platform.listenMenuSnapshotEvents((value) => menuHandled.push(value));
  app.queue(async () => ({ snapshot: menuSnapshot(9, '新伙伴'), error: null }));
  app.emit('prototype://snapshot-menu', { revision: 9 });
  await flush();
  assert.equal(menuHandled.length, 1);
  assert.equal(menuHandled[0].buddyLabel, '新伙伴');
  await menuUnlisten();

  const late = deferred();
  const bubbleHandled = [];
  const bubbleUnlisten = await app.platform.listenBubbleSnapshotEvents((value) =>
    bubbleHandled.push(value),
  );
  app.queue(() => late.promise);
  app.emit('prototype://snapshot-bubble', { revision: 10 });
  await flush();
  await bubbleUnlisten();
  late.resolve({ snapshot: bubbleSnapshot(10, '迟到'), error: null });
  await flush();
  assert.deepEqual(bubbleHandled, [], '解绑后迟到的重读回包不得写回');
  assert.equal(app.unlistenCount, 2);
});
