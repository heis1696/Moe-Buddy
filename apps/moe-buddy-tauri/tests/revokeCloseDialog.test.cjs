const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const vue = require('vue');
const {
  createModuleRequire,
  transpiledMainViewScript,
} = require('./mainViewHarness.cjs');

// 回归：撤权期间挂起的关闭/退出确认必须仍可确认或取消。
// 撤权清场（resetSensitiveForRevoke）在每次快照应用的收口清空 closeDialogBuddyId，
// 且晚于同一次应用里 syncCloseDialogScope 的补绑；撤权是永久终态，之后不再有
// 应用把绑定补回来。resolveClose 若把 null 绑定当成「伙伴已变化」，撤权期间的
// 确认对话框确认与取消都进不去，主窗永久卡死（native smoke 的 floatups 实例
// 曾因此挂在 exit.floatups-instance-quit，遗留活进程）。

function component() {
  const sourcePath = path.join(__dirname, '../src/app/MainView.vue');
  const script = transpiledMainViewScript(`
    module.exports.probe = {
      applyResponse,
      resolveClose,
      snapshot,
      lastError,
      closeDialogBuddyId,
    };
  `);
  const calls = [];
  const beforeUnmount = [];
  const scope = vue.effectScope();
  const exported = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    setTimeout,
    clearTimeout,
    document: { documentElement: { dataset: {} } },
  };
  context.require = createModuleRequire({
    contextGlobals: context,
    vueModule: {
      ...vue,
      onMounted() {},
      onBeforeUnmount(callback) { beforeUnmount.push(callback); },
    },
    tauri: {
      dispatchPrototype: (command, context) =>
        new Promise((resolve, reject) => { calls.push({ command, context, resolve, reject }); }),
      updateManagementDraftState: async (version, dirty) => ({ version, dirty }),
      invokeWindowCommand: async () => {},
      listenFrameEvents: async () => () => {},
      listenSnapshotEvents: async () => () => {},
      requestFrame: async () => ({ frameIndex: 0, paused: false, faulted: false }),
      requestSnapshot: async () => ({ snapshot: null, error: null }),
    },
  });
  scope.run(() => vm.runInNewContext(script, context, { filename: sourcePath }));
  return {
    api: exported.exports.probe,
    calls,
    unmount() {
      for (const callback of beforeUnmount) callback();
      scope.stop();
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function session(id) {
  return { id, label: `会话 ${id}`, archived: false, status: 'ready' };
}

function snapshot(revision, overrides = {}) {
  const base = {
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
    chatDraft: { revision: 1, discard: null },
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
    sessions: [session('s-a'), session('s-b')],
    sessionIsolationAllowed: false,
    activeBuddyId: 'buddy-a',
    buddiesRevision: 4,
    activeBuddyPersona: '伙伴 A 的合成人设',
    buddyCommit: null,
    buddies: [
      { id: 'buddy-a', label: '伙伴 A', profileRevision: 1, personaRevision: 1, modelRevision: 1 },
      { id: 'buddy-b', label: '伙伴 B', profileRevision: 1, personaRevision: 1, modelRevision: 1 },
    ],
  };
  const value = { ...base, ...overrides, chat: { ...base.chat, ...(overrides.chat ?? {}) } };
  if (value.revoked === true) {
    value.activeBuddyId = null;
    value.buddies = [];
    value.activeBuddyPersona = null;
  }
  if (value.chatDraft.sessions === undefined) {
    const state = value.chatDraft;
    value.chatDraft = {
      ...state,
      sessions: value.revoked ? [] : value.sessions.map(({ id }) => ({
        id,
        revision: state.revision,
        discardedRevision: null,
      })),
    };
  }
  return value;
}

function envelope(value) {
  return { snapshot: value, error: null };
}

async function load(instance, value) {
  instance.api.applyResponse(envelope(value), 'load');
  await tick();
}

const QUIT_DIALOG = { closeConfirmation: true, closeIntent: 'quit_application' };

test('撤权时挂起的退出确认仍可确认：null 绑定按当前快照补绑后派发 confirm_close', async () => {
  const instance = component();
  try {
    await load(instance, snapshot(5));
    // 退出请求被宿主挂起为确认：对话框绑定当前伙伴。
    await load(instance, snapshot(6, { ...QUIT_DIALOG }));
    assert.equal(instance.api.closeDialogBuddyId.value, 'buddy-a');
    // 撤权快照落地：确认尚未收口，但清场把绑定清成 null。
    await load(instance, snapshot(7, { revoked: true, sessions: [], ...QUIT_DIALOG }));
    assert.equal(instance.api.snapshot.value.revoked, true);
    assert.equal(instance.api.snapshot.value.closeConfirmation, true);
    assert.equal(instance.api.closeDialogBuddyId.value, null, '撤权清场会清空确认绑定');

    const confirming = instance.api.resolveClose(true);
    await tick();
    const call = instance.calls[instance.calls.length - 1];
    assert.deepEqual(call.command, { kind: 'confirm_close', discard: true, expectedIntent: 'quit_application' });
    assert.deepEqual(call.context, { expectedBuddyId: '', expectedBuddiesRevision: 4 });
    assert.equal(instance.api.lastError.value, null);
    call.resolve(envelope(snapshot(8, { revoked: true, sessions: [] })));
    await confirming;
  } finally {
    instance.unmount();
  }
});

test('撤权时挂起的退出确认仍可取消：取消路径不因 null 绑定被拒', async () => {
  const instance = component();
  try {
    await load(instance, snapshot(5));
    await load(instance, snapshot(6, { ...QUIT_DIALOG }));
    await load(instance, snapshot(7, { revoked: true, sessions: [], ...QUIT_DIALOG }));
    assert.equal(instance.api.closeDialogBuddyId.value, null);

    const cancelling = instance.api.resolveClose(false);
    await tick();
    const call = instance.calls[instance.calls.length - 1];
    assert.deepEqual(call.command, { kind: 'confirm_close', discard: false, expectedIntent: 'quit_application' });
    call.resolve(envelope(snapshot(8, { revoked: true, sessions: [] })));
    await cancelling;
    assert.equal(instance.api.lastError.value, null);
  } finally {
    instance.unmount();
  }
});

test('显式绑定了不同伙伴的旧确认仍被拒绝：护栏保持不变', async () => {
  const instance = component();
  try {
    await load(instance, snapshot(5));
    await load(instance, snapshot(6, { ...QUIT_DIALOG }));
    assert.equal(instance.api.closeDialogBuddyId.value, 'buddy-a');
    // 未撤权的伙伴切换：对话框仍显示，但所属伙伴已换成 buddy-b。
    await load(instance, snapshot(7, {
      activeBuddyId: 'buddy-b',
      activeBuddyPersona: '伙伴 B 的合成人设',
      buddiesRevision: 5,
      ...QUIT_DIALOG,
    }));
    assert.equal(instance.api.closeDialogBuddyId.value, 'buddy-a', '非 null 绑定不被覆盖');

    const callsBefore = instance.calls.length;
    const refused = instance.api.resolveClose(true);
    await tick();
    assert.equal(instance.calls.length, callsBefore, '护栏拒绝时不得派发任何命令');
    assert.match(instance.api.lastError.value, /所属伙伴已变化/);
    refused.catch(() => {});
  } finally {
    instance.unmount();
  }
});
