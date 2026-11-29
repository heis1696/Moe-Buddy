const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const vue = require('vue');
const {
  createModuleRequire,
  transpiledMainViewScript,
} = require('./mainViewHarness.cjs');
const { encodeUsageTransfer } = require('../.test-build/usageTransfer.js');
const { parseSnapshot } = require('../.test-build/snapshot.js');

// C2 连接用途与连接目录：用真实生产 MainView 脚本、组合式函数源码和受控 IPC 验证
// - 「设置 · API 预设」的空目录新建、编辑、删除、连接测试，以及失败保留输入；
// - 「伙伴 · 能力」的绑定携带用户选中时捕获的连接版本，选中后连接被更新则被拒绝
//   且草稿保留，重新选择必须由用户显式完成；选了别的连接又选回已绑定的连接
//   （表单与已保存用途完全相同）时同样保留捕获的版本；
// - 用途复制粘贴只含连接引用、模型与参数，第二位伙伴粘贴后可独立修改；
// - 连接测试由用户显式触发，结论与聊天回复分别呈现，不进入消息流；结论按派发时
//   记下的连接版本、模型与参数归属，草稿改过后只作为「上一次测试」。
// 不新增生产检查接口，也不替代 native smoke 的真实 WebView2 验收。

function instance() {
  const sourcePath = path.join(__dirname, '../src/app/MainView.vue');
  const script = transpiledMainViewScript(`
    module.exports.probe = {
      applyResponse, requestPage, snapshot, lastError, panelBusy, panelNotice,
      activePage, activePanel, commandUnconfirmed,
      connectionForm, connectionEditorOpen, connectionError, connectionDeleteArm,
      connections, connectionTestPending, connectionTest,
      openConnectionCreate, openConnectionEdit, cancelConnectionEdit, saveConnection,
      requestDeleteConnection, cancelDeleteConnection, confirmDeleteConnection,
      testSavedConnection,
      usageForm, usageEditorMode, usageNotice, usageError, usagePanelDirty,
      usageConnection, usageFormTest, boundUsageTest, boundUsageSummary, usageBound,
      selectUsageConnection, reselectUsageConnection, onUsageModelInput,
      toggleUsageTransmission, noteUsageInteraction, applyChatUsage, resetUsageForm,
      setUsageEditorMode,
      usagePasteOpen, usagePasteText, usagePasteError, usageCopyOpen, usageCopyText,
      usageCopyState, openUsagePaste, cancelUsagePaste, loadUsagePaste,
      openUsageCopy, cancelUsageCopy, copyUsageText,
      testUsageForm, testBoundUsage, switchToBuddy, buddyActionBlockReason,
      managementDraftIntent, modelForm, applyModelSettings, noteModelInteraction,
      get link() { return link; },
    };
  `);
  const dispatches = [];
  const managementAcks = [];
  const beforeUnmount = [];
  const scope = vue.effectScope();
  const exported = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    setTimeout,
    clearTimeout,
    document: { documentElement: { dataset: {} }, getElementById: () => null },
  };
  context.require = createModuleRequire({
    contextGlobals: context,
    vueModule: {
      ...vue,
      onMounted() {},
      onBeforeUnmount(callback) { beforeUnmount.push(callback); },
    },
    tauri: {
      dispatchPrototype: (command, expectation) =>
        new Promise((resolve, reject) => {
          dispatches.push({ command, expectation, resolve, reject });
        }),
      updateManagementDraftState: async (version, dirty, kind) => {
        managementAcks.push({ version, dirty, kind });
        return { version, dirty };
      },
      listenSnapshotEvents: async () => () => {},
      listenFrameEvents: async () => () => {},
      requestSnapshot: async () => ({ snapshot: null, error: null }),
    },
  });
  scope.run(() => vm.runInNewContext(script, context, { filename: sourcePath }));
  let unmounted = false;
  return {
    api: exported.exports.probe,
    dispatches,
    managementAcks,
    lastCall() { return dispatches[dispatches.length - 1]; },
    kinds() { return dispatches.map((entry) => entry.command.kind); },
    async flush() {
      for (let round = 0; round < 4; round += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
    async reply(payload) {
      const call = this.lastCall();
      call.resolve(payload);
      await this.flush();
      return call;
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      for (const callback of beforeUnmount) callback();
      scope.stop();
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function buddy(id, label) {
  return { id, label, profileRevision: 1, personaRevision: 1, modelRevision: 1 };
}

const CONNECTION = {
  id: 'conn-a',
  name: 'DeepSeek',
  protocol: 'openai-compatible',
  endpoint: 'https://api.deepseek.com',
  endpointKind: 'service_root',
  version: 2,
  hasApiKey: true,
  usedBy: [],
};

const SECOND_CONNECTION = {
  ...CONNECTION,
  id: 'conn-b',
  name: '本地回环',
  endpoint: 'http://127.0.0.1:11434',
  version: 7,
};

function boundUsage(overrides = {}) {
  return {
    source: 'connection',
    connectionId: 'conn-a',
    endpoint: 'https://api.deepseek.com/chat/completions',
    model: 'deepseek-chat',
    parameters: [
      { name: 'max_tokens', kind: 'integer', value: '512' },
      { name: 'temperature', kind: 'number', value: 0.3 },
    ],
    ...overrides,
  };
}

function snapshot(revision, overrides = {}) {
  const usage = overrides.chatUsage === undefined ? null : overrides.chatUsage;
  const connections = overrides.connections === undefined ? [] : overrides.connections;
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
    chatDraft: { revision: 1, discard: null, sessions: [] },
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
    activeBuddyId: 'b-a',
    buddiesRevision: 1,
    buddies: [buddy('b-a', '伙伴 A'), buddy('b-b', '伙伴 B')],
    activeBuddyPersona: '伙伴 A 的合成人设',
    buddyCommit: null,
    activeSessionId: 's-1',
    sessionsRevision: 1,
    sessions: [{ id: 's-1', label: '日常', archived: false, status: 'ready' }],
    sessionIsolationAllowed: false,
    ...overrides,
  };
  // 已绑定连接时同步给出解析后的完整请求路径（宿主 modelSettings 的既有语义）。
  if (usage !== null && overrides.modelSettings === undefined) {
    base.modelSettings = {
      endpoint: usage.endpoint,
      model: usage.model,
      persona: overrides.activeBuddyPersona ?? '伙伴 A 的合成人设',
      allowTransmission: overrides.externalTransmissionAllowed ?? false,
      hasApiKey: connections.find((connection) => connection.id === usage.connectionId)?.hasApiKey ?? false,
    };
  }
  return base;
}

const success = (value) => ({ snapshot: value, error: null });
const rejectWith = (code, message, current) => ({
  snapshot: current ?? null,
  error: { code, message, disposition: 'not_executed' },
});

async function boot(overrides = {}) {
  const started = instance();
  started.api.applyResponse(success(snapshot(1, overrides)), 'load');
  await started.flush();
  return started;
}

/** 进入需要 presets 面板的页面：先派发 open_panel，成功回执后页面生效。 */
async function openPage(started, page, revision = 2, overrides = {}) {
  started.api.requestPage(page);
  assert.equal(started.lastCall().command.kind, 'open_panel');
  await started.reply(success(snapshot(revision, overrides)));
  assert.equal(started.api.activePage.value, page);
  assert.equal(started.api.activePanel.value, 'presets');
}

// 命令对象在脚本上下文里创建，数组原型不同；比较前先回到本 realm 的纯数据。
const plain = (value) => JSON.parse(JSON.stringify(value));

function draftOf(form, name) {
  return form.parameters.find((draft) => draft.name === name);
}

/** 草稿在测试之后改过时保留的「上一次测试」：宿主结论加上测试时的模型与参数。 */
function previousTestOf(started) {
  return started.api.link.usagePreviousTest?.value ?? null;
}

function usageTestView(overrides = {}) {
  return {
    connectionId: 'conn-a',
    connectionVersion: 2,
    model: 'deepseek-chat',
    status: 'passed',
    httpStatus: 200,
    elapsedMs: 410,
    message: '模型与参数已被接受，服务返回成功。',
    ...overrides,
  };
}

/**
 * 后台把伙伴 A 正在引用的 conn-a 改址：宿主按当前地址重新绑定 A（模型修订推进）、
 * 推进目录修订并清除既有测试结论。
 */
function readdressedCatalog(revision, { connectionVersion, endpoint, buddiesRevision, connectionsRevision, ...overrides }) {
  const moved = {
    ...CONNECTION,
    version: connectionVersion,
    endpoint,
    usedBy: [{ kind: 'buddy_chat', buddyId: 'b-a', buddyLabel: '伙伴 A' }],
  };
  return snapshot(revision, {
    connectionsRevision,
    connections: [moved, SECOND_CONNECTION],
    chatUsage: boundUsage({ endpoint: `${endpoint}/chat/completions` }),
    buddiesRevision,
    buddies: [{ ...buddy('b-a', '伙伴 A'), modelRevision: buddiesRevision }, buddy('b-b', '伙伴 B')],
    buddyCommit: {
      kind: 'update_connection', fromBuddyId: 'b-a', fromRevision: buddiesRevision - 1,
      toBuddyId: 'b-a', toRevision: buddiesRevision, managementVersion: 0,
    },
    ...overrides,
  });
}

// ---- 设置 · API 预设：连接目录 ----

test('空目录新建连接：编辑器从目录修订起步，保存只发一条 create_connection，成功后密码框清空', async () => {
  const started = await boot({ connectionsRevision: 4 });
  try {
    assert.equal(started.api.connections.value.length, 0);
    await openPage(started, 'presets', 2, { connectionsRevision: 4 });
    started.api.openConnectionCreate();
    assert.equal(started.api.connectionEditorOpen.value, true);
    assert.equal(started.api.connectionForm.id, null, '标识由存储签发，前端不构造');
    assert.equal(started.api.connectionForm.expectedConnectionsRevision, 4);
    assert.equal(started.api.link.connectionPanelDirty.value, false, '空白表单不算未保存');

    // 本地校验先行：名称为空时不派发。
    await started.api.saveConnection();
    assert.equal(started.dispatches.length, 1);
    assert.match(started.api.connectionError.value, /连接名称/);

    Object.assign(started.api.connectionForm, {
      name: 'DeepSeek',
      endpoint: 'https://api.deepseek.com',
      apiKeyInput: 'synthetic-key',
    });
    assert.equal(started.api.link.connectionPanelDirty.value, true, '填写后属于受保护的管理草稿');
    assert.deepEqual({ ...started.api.managementDraftIntent.value }, { kind: 'general', dirty: true });
    const saving = started.api.saveConnection();
    await started.flush();
    assert.deepEqual(started.kinds().slice(1), ['create_connection']);
    const command = started.lastCall().command;
    assert.deepEqual(plain(command), {
      kind: 'create_connection',
      name: 'DeepSeek',
      protocol: 'openai-compatible',
      endpoint: 'https://api.deepseek.com',
      endpointKind: 'service_root',
      expectedConnectionsRevision: 4,
      apiKey: 'synthetic-key',
    });
    assert.equal(started.lastCall().expectation.expectedBuddyId, 'b-a');
    assert.equal(started.api.connectionForm.apiKeyInput, 'synthetic-key', '回执前密码框保留');
    assert.equal(started.api.panelBusy.value, true);

    const created = { ...CONNECTION, version: 5, name: 'DeepSeek', endpoint: 'https://api.deepseek.com' };
    await started.reply(success(snapshot(3, { connectionsRevision: 5, connections: [created] })));
    await saving;
    assert.equal(started.api.connectionEditorOpen.value, false);
    assert.equal(started.api.connectionForm.apiKeyInput, '', '保存成功后密码框清空');
    assert.equal(started.api.connectionForm.name, '', '草稿不残留');
    assert.equal(started.api.connectionError.value, null);
    assert.match(started.api.panelNotice.value ?? '', /连接已保存/);
    assert.equal(started.api.link.connectionPanelDirty.value, false);
    assert.equal(started.dispatches.filter((entry) => entry.command.kind === 'create_connection').length, 1);
  } finally {
    started.unmount();
  }
});

test('保存被拒绝时保留输入：表单、密码框与错误都留在原处，不自动重发', async () => {
  const started = await boot();
  try {
    await openPage(started, 'presets');
    started.api.openConnectionCreate();
    Object.assign(started.api.connectionForm, {
      name: 'Synthetic',
      endpoint: 'https://api.example.com',
      apiKeyInput: 'synthetic-key-kept',
    });
    const saving = started.api.saveConnection();
    await started.flush();
    assert.equal(started.lastCall().command.kind, 'create_connection');
    const current = snapshot(3);
    await started.reply(rejectWith('connection_context_stale', '连接目录已变化，请刷新后重试', current));
    await saving;
    assert.equal(started.api.connectionEditorOpen.value, true, '编辑器不关闭');
    assert.equal(started.api.connectionForm.name, 'Synthetic');
    assert.equal(started.api.connectionForm.endpoint, 'https://api.example.com');
    assert.equal(started.api.connectionForm.apiKeyInput, 'synthetic-key-kept', '失败不清密码框');
    assert.match(started.api.connectionError.value, /connection_context_stale/);
    assert.equal(started.dispatches.length, 2, '没有自动重发');
    assert.equal(started.api.commandUnconfirmed.value, false, '明确未执行不进入未知锁');
    // 回包丢失：属于副作用操作的未知，按既有规则保守锁定，输入仍保留。
    const retrying = started.api.saveConnection();
    await started.flush();
    started.lastCall().reject(new Error('synthetic ipc reply lost'));
    await retrying;
    assert.equal(started.api.commandUnconfirmed.value, true);
    assert.equal(started.api.connectionForm.apiKeyInput, 'synthetic-key-kept');
  } finally {
    started.unmount();
  }
});

test('编辑连接：只改名保留本次进程 Key，改地址必须重新输入或显式清除', async () => {
  const started = await boot({ connectionsRevision: 3, connections: [CONNECTION] });
  try {
    await openPage(started, 'presets', 2, { connectionsRevision: 3, connections: [CONNECTION] });
    started.api.openConnectionEdit(started.api.connections.value[0]);
    const form = started.api.connectionForm;
    assert.equal(form.id, 'conn-a');
    assert.equal(form.expectedVersion, 2);
    assert.equal(form.expectedConnectionsRevision, 3);
    assert.equal(form.apiKeyInput, '', '进入编辑不回显 Key');
    assert.equal(started.api.link.connectionPanelDirty.value, false);

    form.endpoint = 'https://moved.example.com';
    await started.api.saveConnection();
    assert.equal(started.dispatches.length, 1, '改地址却不处理 Key：本地拒绝，不派发');
    assert.match(started.api.connectionError.value, /旧 API Key 不会自动沿用/);
    assert.equal(form.endpoint, 'https://moved.example.com', '输入保留');

    // 以空串显式清除：宿主返回 update_connection，apiKey 为空串。
    form.clearApiKey = true;
    const clearing = started.api.saveConnection();
    await started.flush();
    assert.deepEqual(plain(started.lastCall().command), {
      kind: 'update_connection',
      id: 'conn-a',
      expectedVersion: 2,
      expectedConnectionsRevision: 3,
      name: 'DeepSeek',
      protocol: 'openai-compatible',
      endpoint: 'https://moved.example.com',
      endpointKind: 'service_root',
      apiKey: '',
    });
    await started.reply(success(snapshot(3, {
      connectionsRevision: 4,
      connections: [{ ...CONNECTION, version: 3, endpoint: 'https://moved.example.com', hasApiKey: false }],
    })));
    await clearing;
    assert.equal(started.api.connectionEditorOpen.value, false);
    assert.match(started.api.panelNotice.value ?? '', /连接已更新/);

    // 只改名称：地址、协议与种类都没变，apiKey=null 表示保留凭据。
    started.api.openConnectionEdit(started.api.connections.value[0]);
    started.api.connectionForm.name = 'DeepSeek 主力';
    const renaming = started.api.saveConnection();
    await started.flush();
    assert.equal(started.lastCall().command.kind, 'update_connection');
    assert.equal(started.lastCall().command.expectedVersion, 3);
    assert.equal(started.lastCall().command.apiKey, null);
    assert.equal(started.lastCall().command.expectedConnectionsRevision, 4);
  } finally {
    started.unmount();
  }
});

test('删除连接需二次确认并携带看到的版本；仍被引用时如实转述引用伙伴', async () => {
  const used = { ...CONNECTION, usedBy: [{ kind: 'buddy_chat', buddyId: 'b-a', buddyLabel: '伙伴 A' }] };
  const started = await boot({ connectionsRevision: 6, connections: [used] });
  try {
    await openPage(started, 'presets', 2, { connectionsRevision: 6, connections: [used] });
    const connection = started.api.connections.value[0];
    started.api.requestDeleteConnection(connection);
    assert.equal(started.api.connectionDeleteArm.value, 'conn-a', '首次点击只进入确认');
    assert.equal(started.dispatches.length, 1, '确认前不派发删除');
    started.api.cancelDeleteConnection();
    assert.equal(started.api.connectionDeleteArm.value, null);

    started.api.requestDeleteConnection(connection);
    const deleting = started.api.confirmDeleteConnection(connection);
    await started.flush();
    assert.deepEqual(plain(started.lastCall().command), {
      kind: 'delete_connection',
      id: 'conn-a',
      expectedVersion: 2,
      expectedConnectionsRevision: 6,
    });
    const current = snapshot(3, { connectionsRevision: 6, connections: [used] });
    await started.reply(rejectWith('connection_in_use', '连接仍被 1 个伙伴的聊天使用：伙伴 A；请先为这些伙伴选择其他连接', current));
    await deleting;
    assert.match(started.api.connectionError.value, /伙伴 A/);
    assert.equal(started.api.connectionDeleteArm.value, null);
    assert.equal(started.api.connections.value.length, 1, '目录不变');

    // 引用释放后可删除；目录与宿主凭据一并消失。
    const free = { ...CONNECTION, version: 3, usedBy: [] };
    started.api.applyResponse(success(snapshot(4, { connectionsRevision: 7, connections: [free] })), 'load');
    await started.flush();
    started.api.requestDeleteConnection(started.api.connections.value[0]);
    const removing = started.api.confirmDeleteConnection(started.api.connections.value[0]);
    await started.flush();
    assert.equal(started.lastCall().command.expectedVersion, 3);
    await started.reply(success(snapshot(5, { connectionsRevision: 8, connections: [] })));
    await removing;
    assert.equal(started.api.connections.value.length, 0);
    assert.match(started.api.panelNotice.value ?? '', /连接已删除/);
  } finally {
    started.unmount();
  }
});

test('连接测试由用户显式触发：只探测已保存的连接，单飞，结论来自宿主快照', async () => {
  const started = await boot({ connectionsRevision: 3, connections: [CONNECTION] });
  try {
    await openPage(started, 'presets', 2, { connectionsRevision: 3, connections: [CONNECTION] });
    assert.equal(started.api.connectionTestPending.value, false);
    const testing = started.api.testSavedConnection(started.api.connections.value[0]);
    await started.flush();
    assert.deepEqual(plain(started.lastCall().command), {
      kind: 'test_connection',
      id: 'conn-a',
      expectedVersion: 2,
      expectedConnectionsRevision: 3,
      model: null,
      parameters: [],
    });
    const pending = snapshot(3, {
      connectionsRevision: 3,
      connections: [CONNECTION],
      connectionTest: {
        connectionId: 'conn-a', connectionVersion: 2, model: null, status: 'pending',
        httpStatus: null, elapsedMs: 0, message: '正在测试连接…',
      },
    });
    assert.equal(parseSnapshot(pending).connectionTest.status, 'pending', '在途结论符合冻结契约');
    await started.reply(success(pending));
    await testing;
    assert.equal(started.api.connectionTestPending.value, true);
    // 在途期间再次点击：不派发第二条。
    await started.api.testSavedConnection(started.api.connections.value[0]);
    assert.equal(started.dispatches.length, 2);

    // 结论经宿主快照到达；命令里没有任何聊天或凭据内容。
    const failed = snapshot(4, {
      connectionsRevision: 3,
      connections: [CONNECTION],
      connectionTest: {
        connectionId: 'conn-a', connectionVersion: 2, model: null, status: 'unreachable',
        httpStatus: null, elapsedMs: 20003, message: '无法连接到服务或响应超时；请检查服务地址与网络。',
      },
    });
    started.api.applyResponse(success(failed), 'load', null, 'b-a', 'notification');
    await started.flush();
    assert.equal(started.api.connectionTestPending.value, false);
    assert.equal(started.api.connectionTest.value.status, 'unreachable');
    assert.deepEqual(started.kinds(), ['open_panel', 'test_connection']);

    // 探测的拒绝与回包丢失都只提示，不进入未知锁。
    const rejectedCall = started.api.testSavedConnection(started.api.connections.value[0]);
    await started.flush();
    await started.reply(rejectWith('connection_stale', '连接已被修改或删除，请刷新后重试', failed));
    await rejectedCall;
    assert.equal(started.api.commandUnconfirmed.value, false);
    assert.match(started.api.lastError.value, /connection_stale/);
    const lostCall = started.api.testSavedConnection(started.api.connections.value[0]);
    await started.flush();
    started.lastCall().reject(new Error('synthetic ipc reply lost'));
    await lostCall;
    assert.equal(started.api.commandUnconfirmed.value, false, '探测不改变业务状态，回包丢失不锁定');
    assert.equal(started.api.buddyActionBlockReason.value, null);
  } finally {
    started.unmount();
  }
});

test('切换编辑对象保留各自的未保存草稿；任何一份未保存草稿都受退出与切换保护', async () => {
  const catalog = { connectionsRevision: 3, connections: [CONNECTION, SECOND_CONNECTION] };
  const started = await boot(catalog);
  try {
    await openPage(started, 'presets', 2, catalog);
    const [first, second] = started.api.connections.value;
    started.api.openConnectionEdit(first);
    started.api.connectionForm.name = '改名未保存';
    started.api.connectionForm.apiKeyInput = 'typed-key-A';
    await started.flush();

    // 切到另一条连接：第一条的草稿（含密码框）留在暂存区，面板仍受保护。
    started.api.openConnectionEdit(second);
    assert.equal(started.api.connectionForm.id, 'conn-b');
    assert.equal(started.api.connectionForm.name, '本地回环');
    assert.equal(started.api.connectionForm.apiKeyInput, '', '暂存的密码框不出现在别的连接上');
    assert.equal(started.api.link.hasConnectionDraft('conn-a'), true);
    assert.equal(started.api.link.connectionPanelDirty.value, true);
    assert.match(started.api.buddyActionBlockReason.value ?? '', /未保存编辑|尚未确认的编辑状态/);

    // 目录在此之后推进：切回去时草稿原样恢复，目录修订取此刻的值，连接版本仍是打开时看到的。
    const moved = { connectionsRevision: 4, connections: [{ ...CONNECTION, version: 3 }, SECOND_CONNECTION] };
    started.api.applyResponse(success(snapshot(3, moved)), 'load', null, 'b-a', 'notification');
    await started.flush();
    started.api.openConnectionEdit(first);
    assert.equal(started.api.connectionForm.name, '改名未保存');
    assert.equal(started.api.connectionForm.apiKeyInput, 'typed-key-A');
    assert.equal(started.api.connectionForm.expectedVersion, 2, '连接版本仍是打开草稿时看到的');
    assert.equal(started.api.connectionForm.expectedConnectionsRevision, 4);
    assert.equal(started.api.link.hasConnectionDraft('conn-a'), false);
    // 对同一条重复点击「编辑」不改动草稿。
    started.api.connectionForm.name = '继续改';
    started.api.openConnectionEdit(first);
    assert.equal(started.api.connectionForm.name, '继续改');
    // 保存时按草稿里的连接版本提交：连接已被更新则以 connection_stale 拒绝，输入保留。
    const saving = started.api.saveConnection();
    await started.flush();
    assert.equal(started.lastCall().command.expectedVersion, 2);
    await started.reply(rejectWith('connection_stale', '连接已被修改或删除，请刷新后重试', snapshot(4, moved)));
    await saving;
    assert.equal(started.api.connectionForm.name, '继续改');
    assert.equal(started.api.connectionForm.apiKeyInput, 'typed-key-A');

    // 显式放弃当前表单：只丢这一份。
    started.api.cancelConnectionEdit();
    assert.equal(started.api.connectionEditorOpen.value, false);
    assert.equal(started.api.connectionForm.apiKeyInput, '');
    assert.equal(started.api.link.connectionPanelDirty.value, false);

    // 第二条与新建各自的草稿互不影响；放弃新建不丢第二条。
    started.api.openConnectionEdit(second);
    started.api.connectionForm.name = '第二条的草稿';
    started.api.openConnectionCreate();
    assert.equal(started.api.connectionForm.id, null);
    assert.equal(started.api.link.connectionPanelDirty.value, true);
    started.api.connectionForm.name = '新连接草稿';
    started.api.cancelConnectionEdit();
    assert.equal(started.api.link.connectionPanelDirty.value, true, '第二条的草稿仍在');
    assert.equal(started.api.link.hasConnectionDraft('conn-b'), true);
    started.api.openConnectionEdit(second);
    assert.equal(started.api.connectionForm.name, '第二条的草稿');

    // 离开面板、撤权或卸载统一清空全部草稿。
    started.api.link.discardConnectionDrafts();
    assert.equal(started.api.link.connectionPanelDirty.value, false);
    assert.equal(started.api.link.hasConnectionDraft('conn-b'), false);
  } finally {
    started.unmount();
  }
});

// ---- 伙伴 · 能力：绑定连接用途 ----

test('选中→连接被更新→提交：绑定携带选中时捕获的版本，被 connection_stale 拒绝且草稿保留', async () => {
  const started = await boot({ connectionsRevision: 3, connections: [CONNECTION] });
  try {
    assert.equal(started.api.usageBound.value, false);
    await openPage(started, 'ability', 2, { connectionsRevision: 3, connections: [CONNECTION] });
    assert.equal(started.api.usageEditorMode.value, 'connection', '未绑定连接的伙伴默认使用应用连接');
    assert.equal(started.api.usagePanelDirty.value, false);

    // 用户选中连接：版本在这一刻捕获。
    started.api.selectUsageConnection('conn-a');
    assert.equal(started.api.usageForm.connectionId, 'conn-a');
    assert.equal(started.api.usageForm.expectedConnectionVersion, 2);
    started.api.noteUsageInteraction();
    started.api.usageForm.model = 'deepseek-reasoner';
    draftOf(started.api.usageForm, 'max_tokens').enabled = true;
    draftOf(started.api.usageForm, 'max_tokens').text = '1024';
    started.api.noteUsageInteraction();
    started.api.usageForm.persona = '未保存的人设草稿';
    started.api.noteUsageInteraction();
    assert.equal(started.api.usagePanelDirty.value, true);
    assert.equal(started.api.link.panelDirty.value, true, '用途草稿同样受退出与切换保护');
    assert.deepEqual({ ...started.api.managementDraftIntent.value }, { kind: 'general', dirty: true });
    assert.match(started.api.buddyActionBlockReason.value ?? '', /未保存编辑/);

    // 连接在此之后被更新：它尚未被任何伙伴引用，伙伴修订不变，伙伴上下文的栅栏拦不住。
    const updated = { ...CONNECTION, version: 3, endpoint: 'https://api.deepseek.com/v1' };
    started.api.applyResponse(
      success(snapshot(3, { connectionsRevision: 4, connections: [updated] })),
      'load',
      null,
      'b-a',
      'notification',
    );
    await started.flush();
    assert.equal(started.api.usageForm.expectedConnectionVersion, 2, '捕获的版本不随目录推进');
    assert.equal(started.api.usageForm.model, 'deepseek-reasoner', '草稿保留');
    assert.equal(started.api.usageForm.persona, '未保存的人设草稿');
    assert.equal(started.api.usageConnection.value.kind, 'stale', '界面如实提示所选连接已过期');

    const saving = started.api.applyChatUsage();
    await started.flush();
    const command = started.lastCall().command;
    assert.equal(command.kind, 'bind_chat_usage');
    assert.equal(command.expectedConnectionVersion, 2, '提交携带选中时的版本，不是目录里的新版本');
    assert.equal(command.connectionId, 'conn-a');
    assert.equal(command.model, 'deepseek-reasoner');
    assert.deepEqual(plain(command.parameters), [{ name: 'max_tokens', kind: 'integer', value: '1024' }]);
    assert.equal(command.allowTransmission, false, '选中连接后许可从关闭开始');
    assert.equal(started.lastCall().expectation.expectedBuddyId, 'b-a');
    assert.equal(started.dispatches.filter((entry) => entry.command.kind === 'bind_chat_usage').length, 1, '只有一条原子命令');

    const current = snapshot(4, { connectionsRevision: 4, connections: [updated] });
    await started.reply(rejectWith('connection_stale', '连接已被修改或删除，请刷新后重试', current));
    await saving;
    assert.equal(started.api.usageForm.expectedConnectionVersion, 2);
    assert.equal(started.api.usageForm.model, 'deepseek-reasoner');
    assert.equal(draftOf(started.api.usageForm, 'max_tokens').text, '1024');
    assert.equal(started.api.usageForm.persona, '未保存的人设草稿', '未执行的提交不清人设草稿');
    assert.equal(started.api.usagePanelDirty.value, true);
    assert.match(started.api.usageError.value, /被修改/);
    assert.match(started.api.usageError.value, /重新选择/);
    assert.match(started.api.lastError.value ?? '', /connection_stale/);
    assert.equal(started.api.commandUnconfirmed.value, false);

    // 重新选择是显式动作：确认当前地址后才换成新版本。
    started.api.reselectUsageConnection();
    assert.equal(started.api.usageForm.expectedConnectionVersion, 3);
    assert.equal(started.api.usageForm.model, 'deepseek-reasoner', '其余草稿保留');
    assert.equal(started.api.usageError.value, null);
    assert.equal(started.api.usageConnection.value.kind, 'current');

    const retrying = started.api.applyChatUsage();
    await started.flush();
    assert.equal(started.lastCall().command.expectedConnectionVersion, 3);
    const managementVersion = started.api.link.managementDraftSync.version;
    const committed = snapshot(5, {
      connectionsRevision: 4,
      connections: [{ ...updated, usedBy: [{ kind: 'buddy_chat', buddyId: 'b-a', buddyLabel: '伙伴 A' }] }],
      chatUsage: boundUsage({
        endpoint: 'https://api.deepseek.com/v1/chat/completions',
        model: 'deepseek-reasoner',
        parameters: [{ name: 'max_tokens', kind: 'integer', value: '1024' }],
      }),
      activeBuddyPersona: '未保存的人设草稿',
      buddiesRevision: 2,
      buddyCommit: {
        kind: 'bind_chat_usage', fromBuddyId: 'b-a', fromRevision: 1, toBuddyId: 'b-a',
        toRevision: 2, managementVersion,
      },
      managementDraft: { version: managementVersion, dirty: false, kind: 'none' },
    });
    await started.reply(success(committed));
    await retrying;
    assert.equal(started.api.usageBound.value, true);
    assert.equal(started.api.usageForm.expectedConnectionVersion, 3);
    assert.equal(started.api.usageForm.model, 'deepseek-reasoner');
    assert.equal(started.api.usagePanelDirty.value, false, '成功后回到新基线');
    assert.equal(started.api.link.panelDirty.value, false);
    assert.match(started.api.usageNotice.value, /聊天用途已保存/);
    assert.equal(started.api.buddyActionBlockReason.value, null, '保存后恢复可切换');
  } finally {
    started.unmount();
  }
});

test('已绑定 A 且许可关闭：选 B 再选回 A 后 A 被改址，提交的仍是用户选中的 A/v2；被拒绝后草稿保留，显式重选才采用 v3', async () => {
  const bound = {
    connectionsRevision: 3,
    connections: [CONNECTION, SECOND_CONNECTION],
    chatUsage: boundUsage(),
  };
  const started = await boot(bound);
  try {
    await openPage(started, 'ability', 2, bound);
    assert.equal(started.api.usageForm.allowTransmission, false, '基线：发送许可关闭');
    assert.equal(started.api.usageForm.expectedConnectionVersion, 2);

    // 选 B 再选回 A：第二次选择同样在那一刻捕获版本。许可原本关闭，所以选回之后
    // 表单与已保存用途完全相同，不构成未保存编辑——这正是容易被目录推进覆写的形态。
    started.api.selectUsageConnection('conn-b');
    started.api.selectUsageConnection('conn-a');
    assert.equal(started.api.usageForm.expectedConnectionVersion, 2, '选回 A 时捕获 v2');
    assert.equal(started.api.usageForm.allowTransmission, false);
    assert.equal(started.api.usagePanelDirty.value, false);

    // 后台把 A 从 v2 改址到 v3。A 已被引用，宿主按当前地址重新绑定这位伙伴，
    // 伙伴修订随之推进，但用户没有重新选择过这条连接。
    const moved = {
      connectionVersion: 3,
      endpoint: 'https://moved.example.com',
      buddiesRevision: 2,
      connectionsRevision: 4,
    };
    started.api.applyResponse(
      success(readdressedCatalog(3, moved)),
      'load',
      null,
      'b-a',
      'notification',
    );
    await started.flush();
    assert.equal(started.api.connections.value[0].version, 3, '目录已是 v3');
    assert.equal(started.api.usageForm.expectedConnectionVersion, 2, '用户选中的是 A/v2：目录推进不改写表单捕获的版本');
    assert.equal(started.api.usageForm.connectionId, 'conn-a');
    assert.equal(started.api.usageConnection.value.kind, 'stale', '如实提示所选连接在选中之后被更新');
    assert.equal(started.api.usagePanelDirty.value, false, '表单内容与已保存用途相同，不算未保存编辑');
    assert.equal(started.api.link.panelDirty.value, false, '保留的选择不触发退出与切换保护');

    // 之后再来一份内容相同的快照：保留的选择不会被逐次同步悄悄换掉。
    started.api.applyResponse(
      success(readdressedCatalog(4, moved)),
      'load',
      null,
      'b-a',
      'notification',
    );
    await started.flush();
    assert.equal(started.api.usageForm.expectedConnectionVersion, 2);

    // 打开许可并保存：提交携带用户选中时的 v2，不是目录里的 v3。
    started.api.toggleUsageTransmission();
    assert.equal(started.api.usageForm.allowTransmission, true);
    const saving = started.api.applyChatUsage();
    await started.flush();
    const command = started.lastCall().command;
    assert.equal(command.kind, 'bind_chat_usage');
    assert.equal(command.connectionId, 'conn-a');
    assert.equal(command.expectedConnectionVersion, 2, '提交携带用户选中时的版本');
    assert.equal(command.allowTransmission, true);
    assert.equal(started.lastCall().expectation.expectedBuddyId, 'b-a');
    assert.equal(started.dispatches.filter((entry) => entry.command.kind === 'bind_chat_usage').length, 1, '只有一条原子命令');

    // 宿主以 connection_stale 拒绝且未执行：草稿（含刚打开的许可）原样保留，不自动重发。
    await started.reply(rejectWith('connection_stale', '连接已被修改或删除，请刷新后重试', readdressedCatalog(5, moved)));
    await saving;
    assert.equal(started.api.usageForm.expectedConnectionVersion, 2, '被拒绝：捕获的版本不变');
    assert.equal(started.api.usageForm.allowTransmission, true, '草稿里的许可保留');
    assert.equal(started.api.usageForm.model, 'deepseek-chat');
    assert.equal(draftOf(started.api.usageForm, 'max_tokens').text, '512');
    assert.equal(started.api.usagePanelDirty.value, true);
    assert.equal(started.api.usageConnection.value.kind, 'stale');
    assert.match(started.api.usageError.value, /被修改/);
    assert.match(started.api.usageError.value, /重新选择/);
    assert.match(started.api.lastError.value ?? '', /connection_stale/);
    assert.equal(started.api.commandUnconfirmed.value, false);
    assert.equal(started.dispatches.filter((entry) => entry.command.kind === 'bind_chat_usage').length, 1, '没有自动重发');

    // 显式重选是唯一的采用途径：确认当前地址后换成 v3；重选清掉许可，需重新确认。
    started.api.reselectUsageConnection();
    assert.equal(started.api.usageForm.expectedConnectionVersion, 3);
    assert.equal(started.api.usageForm.allowTransmission, false);
    assert.equal(started.api.usageForm.model, 'deepseek-chat', '其余草稿保留');
    assert.equal(started.api.usageError.value, null);
    assert.equal(started.api.usageConnection.value.kind, 'current');
    started.api.toggleUsageTransmission();
    const retrying = started.api.applyChatUsage();
    await started.flush();
    assert.equal(started.lastCall().command.kind, 'bind_chat_usage');
    assert.equal(started.lastCall().command.expectedConnectionVersion, 3, '重选后才提交当前版本');
    assert.equal(started.lastCall().command.allowTransmission, true);
    const managementVersion = started.api.link.managementDraftSync.version;
    await started.reply(success(readdressedCatalog(6, {
      ...moved,
      buddiesRevision: 3,
      externalTransmissionAllowed: true,
      buddies: [{ ...buddy('b-a', '伙伴 A'), modelRevision: 3 }, buddy('b-b', '伙伴 B')],
      buddyCommit: {
        kind: 'bind_chat_usage', fromBuddyId: 'b-a', fromRevision: 2, toBuddyId: 'b-a',
        toRevision: 3, managementVersion,
      },
      managementDraft: { version: managementVersion, dirty: false, kind: 'none' },
    })));
    await retrying;
    assert.equal(started.api.usageBound.value, true);
    assert.equal(started.api.usageForm.expectedConnectionVersion, 3);
    assert.equal(started.api.usageForm.allowTransmission, true);
    assert.equal(started.api.usagePanelDirty.value, false, '成功后回到新基线');
    assert.equal(started.api.link.panelDirty.value, false);
    assert.match(started.api.usageNotice.value, /聊天用途已保存/);
    assert.equal(started.api.buddyActionBlockReason.value, null);
  } finally {
    started.unmount();
  }
});

test('没有显式选择时表单跟随改址后的基线且面板干净；保留下来的旧选择在显式放弃与切伙伴时结束', async () => {
  const bound = {
    connectionsRevision: 3,
    connections: [CONNECTION, SECOND_CONNECTION],
    chatUsage: boundUsage(),
  };
  const started = await boot(bound);
  try {
    await openPage(started, 'ability', 2, bound);

    // 用户没有重新选择：表单与已保存用途一起跟随到 v3，不出现过期提示。
    const moved = readdressedCatalog(3, {
      connectionVersion: 3,
      endpoint: 'https://moved.example.com',
      buddiesRevision: 2,
      connectionsRevision: 4,
    });
    started.api.applyResponse(success(moved), 'load', null, 'b-a', 'notification');
    await started.flush();
    assert.equal(started.api.usageForm.expectedConnectionVersion, 3);
    assert.equal(started.api.usageConnection.value.kind, 'current');
    assert.equal(started.api.usagePanelDirty.value, false);
    // 已引用连接的伙伴没有内联表单：隐藏的内联草稿跟随新地址，面板不出现莫名的
    // 未保存编辑，否则连接一改址就不能切换伙伴、离开页面还要先「放弃」。
    assert.equal(started.api.link.modelForm.endpoint, 'https://moved.example.com/chat/completions');
    assert.equal(started.api.link.modelPanelDirty.value, false);
    assert.equal(started.api.link.panelDirty.value, false);
    assert.equal(started.api.buddyActionBlockReason.value, null);

    // 再次选 B、选回 A（捕获 v3），随后 A 又被改址：选择被保留在 v3。
    started.api.selectUsageConnection('conn-b');
    started.api.selectUsageConnection('conn-a');
    const movedAgain = readdressedCatalog(4, {
      connectionVersion: 4,
      endpoint: 'https://moved-again.example.com',
      buddiesRevision: 3,
      connectionsRevision: 5,
    });
    started.api.applyResponse(success(movedAgain), 'load', null, 'b-a', 'notification');
    await started.flush();
    assert.equal(started.api.usageForm.expectedConnectionVersion, 3);
    assert.equal(started.api.usageConnection.value.kind, 'stale');
    // 保留的选择不是未保存编辑：不触发退出与切换保护。
    assert.equal(started.api.usagePanelDirty.value, false);
    assert.equal(started.api.link.panelDirty.value, false);
    assert.equal(started.api.buddyActionBlockReason.value, null);

    // 切到伙伴 B 再切回：保留的选择随旧伙伴作用域一起结束，回来时是 A 的当前基线。
    const switchingToB = started.api.switchToBuddy('b-b');
    await started.flush();
    assert.equal(started.lastCall().command.kind, 'switch_buddy');
    const forBuddyB = {
      activeBuddyId: 'b-b',
      buddiesRevision: 4,
      activeBuddyPersona: '伙伴 B 的合成人设',
      connections: movedAgain.connections,
      connectionsRevision: 5,
      chatUsage: null,
    };
    await started.reply(success(readdressedCatalog(5, {
      connectionVersion: 4,
      endpoint: 'https://moved-again.example.com',
      buddiesRevision: 4,
      connectionsRevision: 5,
      ...forBuddyB,
      buddies: [{ ...buddy('b-a', '伙伴 A'), modelRevision: 3 }, buddy('b-b', '伙伴 B')],
      buddyCommit: {
        kind: 'switch_buddy', fromBuddyId: 'b-a', fromRevision: 3, toBuddyId: 'b-b',
        toRevision: 4, managementVersion: 0,
      },
    })));
    await switchingToB;
    assert.equal(started.api.link.activeBuddyId.value, 'b-b');
    assert.equal(started.api.usageForm.connectionId, '', '伙伴 B 尚未绑定连接');
    const switchingToA = started.api.switchToBuddy('b-a');
    await started.flush();
    await started.reply(success(readdressedCatalog(6, {
      connectionVersion: 4,
      endpoint: 'https://moved-again.example.com',
      buddiesRevision: 5,
      connectionsRevision: 5,
      buddies: [{ ...buddy('b-a', '伙伴 A'), modelRevision: 3 }, buddy('b-b', '伙伴 B')],
      buddyCommit: {
        kind: 'switch_buddy', fromBuddyId: 'b-b', fromRevision: 4, toBuddyId: 'b-a',
        toRevision: 5, managementVersion: 0,
      },
    })));
    await switchingToA;
    assert.equal(started.api.link.activeBuddyId.value, 'b-a');
    await openPage(started, 'ability', 7, {
      buddiesRevision: 5,
      connections: movedAgain.connections,
      connectionsRevision: 5,
      chatUsage: movedAgain.chatUsage,
    });
    assert.equal(started.api.usageForm.connectionId, 'conn-a');
    assert.equal(started.api.usageForm.expectedConnectionVersion, 4, '不是切走前保留的 v3');
    assert.equal(started.api.usageConnection.value.kind, 'current');

    // 再保留一次选择（捕获 v4，随后改到 v5）：它本身不是未保存编辑，
    // 「放弃修改」要等草稿确有改动后才可用；放弃后回到基线，选择标记一并清除。
    started.api.selectUsageConnection('conn-b');
    started.api.selectUsageConnection('conn-a');
    started.api.applyResponse(
      success(readdressedCatalog(8, {
        connectionVersion: 5,
        endpoint: 'https://moved-third.example.com',
        buddiesRevision: 6,
        connectionsRevision: 6,
        buddies: [{ ...buddy('b-a', '伙伴 A'), modelRevision: 6 }, buddy('b-b', '伙伴 B')],
      })),
      'load',
      null,
      'b-a',
      'notification',
    );
    await started.flush();
    assert.equal(started.api.usageForm.expectedConnectionVersion, 4, '保留下来的选择');
    assert.equal(started.api.usageConnection.value.kind, 'stale');
    assert.equal(started.api.usagePanelDirty.value, false);
    started.api.toggleUsageTransmission();
    assert.equal(started.api.usagePanelDirty.value, true);
    started.api.resetUsageForm();
    assert.equal(started.api.usageForm.expectedConnectionVersion, 5, '显式放弃：回到宿主基线');
    assert.equal(started.api.usageForm.allowTransmission, false);
    assert.equal(started.api.usageConnection.value.kind, 'current');
    assert.equal(started.api.usagePanelDirty.value, false);
    // 放弃之后不再保留旧选择：后续目录推进恢复为跟随基线。
    started.api.applyResponse(
      success(readdressedCatalog(9, {
        connectionVersion: 6,
        endpoint: 'https://moved-fourth.example.com',
        buddiesRevision: 7,
        connectionsRevision: 7,
        buddies: [{ ...buddy('b-a', '伙伴 A'), modelRevision: 7 }, buddy('b-b', '伙伴 B')],
      })),
      'load',
      null,
      'b-a',
      'notification',
    );
    await started.flush();
    assert.equal(started.api.usageForm.expectedConnectionVersion, 6);
  } finally {
    started.unmount();
  }
});

test('许可规则：选连接或改模型后旧许可取消，连接没有可用 Key 时不能允许外传', async () => {
  const bound = CONNECTION;
  const started = await boot({
    connectionsRevision: 3,
    connections: [bound, SECOND_CONNECTION],
    chatUsage: boundUsage(),
    externalTransmissionAllowed: true,
  });
  try {
    await openPage(started, 'ability', 2, {
      connectionsRevision: 3,
      connections: [bound, SECOND_CONNECTION],
      chatUsage: boundUsage(),
      externalTransmissionAllowed: true,
    });
    assert.equal(started.api.usageBound.value, true);
    assert.equal(started.api.usageForm.allowTransmission, true, '基线取本次进程的运行期许可');
    assert.equal(started.api.usagePanelDirty.value, false);
    assert.equal(started.api.boundUsageSummary.value.connectionName, 'DeepSeek');
    assert.equal(started.api.boundUsageSummary.value.parametersText, 'max_tokens=512，temperature=0.3');

    // 改模型：许可取消并提示；主动确认后不再反复取消。
    started.api.usageForm.model = 'deepseek-reasoner';
    started.api.onUsageModelInput();
    assert.equal(started.api.usageForm.allowTransmission, false);
    assert.match(started.api.usageNotice.value, /模型已变化，发送许可已取消/);
    started.api.toggleUsageTransmission();
    assert.equal(started.api.usageForm.allowTransmission, true);
    started.api.usageForm.model = 'deepseek-chat';
    started.api.onUsageModelInput();
    assert.equal(started.api.usageForm.allowTransmission, true, '用户主动确认过的许可保留');

    // 换到另一条连接：任何重新选择都清掉草稿里的许可。
    started.api.selectUsageConnection('conn-b');
    assert.equal(started.api.usageForm.expectedConnectionVersion, 7);
    assert.equal(started.api.usageForm.allowTransmission, false);
    assert.equal(started.api.usageForm.connectionId, 'conn-b');
    // 已引用连接的伙伴不能改回内联端点。
    started.api.setUsageEditorMode('inline');
    assert.equal(started.api.usageEditorMode.value, 'connection');
  } finally {
    started.unmount();
  }
});

test('用途表单的测试携带连接、模型与参数；结论只对应这份用途', async () => {
  const started = await boot({ connectionsRevision: 3, connections: [CONNECTION] });
  try {
    await openPage(started, 'ability', 2, { connectionsRevision: 3, connections: [CONNECTION] });
    started.api.selectUsageConnection('conn-a');
    started.api.usageForm.model = 'deepseek-chat';
    started.api.noteUsageInteraction();
    draftOf(started.api.usageForm, 'temperature').enabled = true;
    draftOf(started.api.usageForm, 'temperature').text = '0.7';
    started.api.noteUsageInteraction();
    assert.equal(started.api.usageFormTest.value, null);
    const testing = started.api.testUsageForm();
    await started.flush();
    assert.deepEqual(plain(started.lastCall().command), {
      kind: 'test_connection',
      id: 'conn-a',
      expectedVersion: 2,
      expectedConnectionsRevision: 3,
      model: 'deepseek-chat',
      parameters: [{ name: 'temperature', kind: 'number', value: 0.7 }],
    });
    assert.equal('persona' in started.lastCall().command, false, '探测不带人设');
    const passed = snapshot(3, {
      connectionsRevision: 3,
      connections: [CONNECTION],
      connectionTest: {
        connectionId: 'conn-a', connectionVersion: 2, model: 'deepseek-chat', status: 'passed',
        httpStatus: 200, elapsedMs: 410, message: '模型与参数已被接受，服务返回成功。',
      },
    });
    await started.reply(success(passed));
    await testing;
    assert.equal(started.api.usageFormTest.value.status, 'passed');
    assert.equal(started.api.boundUsageTest.value, null, '尚未保存的用途不冒充已绑定用途的结论');
    assert.equal(started.api.usagePanelDirty.value, true, '测试不改变草稿的未保存状态');
    assert.deepEqual(started.kinds(), ['open_panel', 'test_connection'], '测试不派发绑定');
  } finally {
    started.unmount();
  }
});

test('模型或参数改动后，旧探测回执只作为「上一次测试」并写明当时的模型与参数，不冒充当前草稿已通过', async () => {
  const catalog = { connectionsRevision: 3, connections: [CONNECTION, SECOND_CONNECTION] };
  const started = await boot(catalog);
  try {
    await openPage(started, 'ability', 2, catalog);
    started.api.selectUsageConnection('conn-a');
    started.api.usageForm.model = 'deepseek-chat';
    started.api.noteUsageInteraction();
    draftOf(started.api.usageForm, 'temperature').enabled = true;
    draftOf(started.api.usageForm, 'temperature').text = '0.3';
    started.api.noteUsageInteraction();
    assert.equal(started.api.usageFormTest.value, null);
    assert.equal(previousTestOf(started), null);

    const testing = started.api.testUsageForm();
    await started.flush();
    assert.deepEqual(plain(started.lastCall().command), {
      kind: 'test_connection',
      id: 'conn-a',
      expectedVersion: 2,
      expectedConnectionsRevision: 3,
      model: 'deepseek-chat',
      parameters: [{ name: 'temperature', kind: 'number', value: 0.3 }],
    });
    await started.reply(success(snapshot(3, { ...catalog, connectionTest: usageTestView() })));
    await testing;
    assert.equal(started.api.usageFormTest.value.status, 'passed', '回执对应当前草稿');
    assert.equal(previousTestOf(started), null, '草稿没改过就没有「上一次测试」');

    // 改模型：旧回执只属于测试时的那份用途。
    started.api.usageForm.model = 'deepseek-reasoner';
    started.api.onUsageModelInput();
    assert.equal(started.api.usageFormTest.value, null, '旧回执不是当前草稿的结论');
    const byModel = previousTestOf(started);
    assert.equal(byModel.view.status, 'passed');
    assert.equal(byModel.model, 'deepseek-chat', '标为上一次测试并写明当时的模型');
    assert.equal(byModel.connectionName, 'DeepSeek');
    assert.deepEqual(plain(byModel.parameters), [{ name: 'temperature', kind: 'number', value: 0.3 }]);

    // 改回被测试的模型：回执重新对应当前草稿。
    started.api.usageForm.model = 'deepseek-chat';
    started.api.onUsageModelInput();
    assert.equal(started.api.usageFormTest.value.status, 'passed');
    assert.equal(previousTestOf(started), null);

    // 只改参数：模型相同也不再对应当前草稿——宿主结论不带参数，只能按本地记录核对。
    draftOf(started.api.usageForm, 'temperature').text = '0.9';
    started.api.noteUsageInteraction();
    assert.equal(started.api.usageFormTest.value, null, '参数改过，旧回执不算数');
    const byParameters = previousTestOf(started);
    assert.equal(byParameters.model, 'deepseek-chat');
    assert.deepEqual(plain(byParameters.parameters), [{ name: 'temperature', kind: 'number', value: 0.3 }]);
    draftOf(started.api.usageForm, 'temperature').enabled = false;
    started.api.noteUsageInteraction();
    assert.equal(started.api.usageFormTest.value, null, '关掉参数同样不对应');

    // 换到另一条连接：上一条连接的回执与这份草稿无关，不再展示。
    started.api.selectUsageConnection('conn-b');
    assert.equal(started.api.usageFormTest.value, null);
    assert.equal(previousTestOf(started), null);

    // 宿主结论本身仍在快照里（设置页按连接展示）；归属判定不派发任何命令。
    assert.equal(started.api.connectionTest.value.status, 'passed');
    assert.deepEqual(started.kinds(), ['open_panel', 'test_connection']);
  } finally {
    started.unmount();
  }
});

test('迟到回执：探测在途时改了模型或参数，结论到达后只算上一次测试；在途时再次点击被跳过且不留记录', async () => {
  const catalog = { connectionsRevision: 3, connections: [CONNECTION] };
  const started = await boot(catalog);
  try {
    await openPage(started, 'ability', 2, catalog);
    started.api.selectUsageConnection('conn-a');
    started.api.usageForm.model = 'deepseek-chat';
    started.api.noteUsageInteraction();
    draftOf(started.api.usageForm, 'temperature').enabled = true;
    draftOf(started.api.usageForm, 'temperature').text = '0.3';
    started.api.noteUsageInteraction();
    const testing = started.api.testUsageForm();
    await started.flush();
    await started.reply(success(snapshot(3, {
      ...catalog,
      connectionTest: usageTestView({ status: 'pending', httpStatus: null, elapsedMs: 0, message: '正在测试连接…' }),
    })));
    await testing;
    assert.equal(started.api.connectionTestPending.value, true);
    assert.equal(started.api.usageFormTest.value.status, 'pending', '在途结论属于发起它的草稿');

    // 在途期间改参数，并再次点击测试：同一进程只有一个在途探测，第二次被跳过。
    draftOf(started.api.usageForm, 'temperature').text = '0.9';
    started.api.noteUsageInteraction();
    assert.equal(started.api.usageFormTest.value, null);
    await started.api.testUsageForm();
    assert.equal(started.dispatches.length, 2, '在途期间不派发第二条');
    const skipped = previousTestOf(started);
    assert.equal(skipped.view.status, 'pending');
    assert.deepEqual(plain(skipped.parameters), [{ name: 'temperature', kind: 'number', value: 0.3 }], '被跳过的点击不把在途探测记到新参数上');

    // 结论到达：只算上一次测试，写明当时的参数。
    started.api.applyResponse(
      success(snapshot(4, { ...catalog, connectionTest: usageTestView() })),
      'load',
      null,
      'b-a',
      'notification',
    );
    await started.flush();
    assert.equal(started.api.connectionTestPending.value, false);
    assert.equal(started.api.connectionTest.value.status, 'passed');
    assert.equal(started.api.usageFormTest.value, null, '迟到回执不冒充当前草稿已通过');
    const late = previousTestOf(started);
    assert.equal(late.view.status, 'passed');
    assert.deepEqual(plain(late.parameters), [{ name: 'temperature', kind: 'number', value: 0.3 }]);
    assert.equal(started.api.snapshot.value.chat.messages.length, 0, '测试不产生聊天消息');

    // 在途期间改模型：同理。
    draftOf(started.api.usageForm, 'temperature').text = '0.3';
    started.api.noteUsageInteraction();
    assert.equal(started.api.usageFormTest.value.status, 'passed', '改回被测试的内容后回执重新对应');
    const retesting = started.api.testUsageForm();
    await started.flush();
    await started.reply(success(snapshot(5, {
      ...catalog,
      connectionTest: usageTestView({ status: 'pending', httpStatus: null, elapsedMs: 0, message: '正在测试连接…' }),
    })));
    await retesting;
    started.api.usageForm.model = 'deepseek-reasoner';
    started.api.onUsageModelInput();
    started.api.applyResponse(
      success(snapshot(6, { ...catalog, connectionTest: usageTestView() })),
      'load',
      null,
      'b-a',
      'notification',
    );
    await started.flush();
    assert.equal(started.api.usageFormTest.value, null);
    assert.equal(previousTestOf(started).model, 'deepseek-chat', '标识当时的模型');
    assert.equal(previousTestOf(started).view.status, 'passed');
  } finally {
    started.unmount();
  }
});

test('被拒绝的探测不留下记录：旧的通过结论不会算到新参数上；只测连接的结论不进用途表单', async () => {
  const catalog = { connectionsRevision: 3, connections: [CONNECTION] };
  const started = await boot(catalog);
  try {
    await openPage(started, 'ability', 2, catalog);
    started.api.selectUsageConnection('conn-a');
    started.api.usageForm.model = 'deepseek-chat';
    started.api.noteUsageInteraction();
    draftOf(started.api.usageForm, 'temperature').enabled = true;
    draftOf(started.api.usageForm, 'temperature').text = '0.3';
    started.api.noteUsageInteraction();
    const testing = started.api.testUsageForm();
    await started.flush();
    const firstPassed = snapshot(3, { ...catalog, connectionTest: usageTestView() });
    await started.reply(success(firstPassed));
    await testing;
    assert.equal(started.api.usageFormTest.value.status, 'passed');

    // 改参数后再次测试：宿主以 request_pending 拒绝且未执行，快照里仍是上一次的通过结论。
    draftOf(started.api.usageForm, 'temperature').text = '0.9';
    started.api.noteUsageInteraction();
    assert.equal(started.api.usageFormTest.value, null);
    const retrying = started.api.testUsageForm();
    await started.flush();
    assert.equal(started.lastCall().command.parameters[0].value, 0.9);
    await started.reply(rejectWith('request_pending', '已有一个连接测试在进行', firstPassed));
    await retrying;
    assert.equal(started.api.connectionTest.value.status, 'passed');
    assert.equal(started.api.usageFormTest.value, null, '被拒绝的探测没有结论：旧通过不属于新参数');
    assert.deepEqual(plain(previousTestOf(started).parameters), [{ name: 'temperature', kind: 'number', value: 0.3 }]);
    assert.match(started.api.lastError.value ?? '', /request_pending/);
    assert.equal(started.api.commandUnconfirmed.value, false, '探测被拒不进入未知锁');
    assert.equal(started.dispatches.length, 3, '没有自动重发');

    // 设置页只探测连接本身（model 为 null）：结论属于那条连接，不属于任何一份用途草稿。
    started.api.applyResponse(
      success(snapshot(4, {
        ...catalog,
        connectionTest: usageTestView({ model: null, message: '服务可达，未拒绝凭据（服务要求提供模型）；完整验证请在绑定模型后再测试。' }),
      })),
      'load',
      null,
      'b-a',
      'notification',
    );
    await started.flush();
    assert.equal(started.api.connectionTest.value.model, null);
    assert.equal(started.api.usageFormTest.value, null, '只测连接的结论不冒充这份用途的结论');
    assert.equal(previousTestOf(started), null);
  } finally {
    started.unmount();
  }
});

test('显式放弃草稿时清掉它的探测记录：放弃之后到达的迟到回执不再出现', async () => {
  const bound = { connectionsRevision: 3, connections: [CONNECTION], chatUsage: boundUsage() };
  const started = await boot(bound);
  try {
    await openPage(started, 'ability', 2, bound);
    // 只改人设：草稿的连接、模型与参数与已保存用途相同，回执会显示为当前草稿的结论。
    started.api.usageForm.persona = '未保存的人设草稿';
    started.api.noteUsageInteraction();
    assert.equal(started.api.usagePanelDirty.value, true);
    const testing = started.api.testUsageForm();
    await started.flush();
    await started.reply(success(snapshot(3, { ...bound, connectionTest: usageTestView() })));
    await testing;
    assert.equal(started.api.usageFormTest.value.status, 'passed');

    started.api.resetUsageForm();
    assert.equal(started.api.usageForm.persona, '伙伴 A 的合成人设');
    assert.equal(started.api.usagePanelDirty.value, false);
    assert.equal(started.api.usageFormTest.value, null, '被放弃的草稿做过的测试不再属于任何用途');
    assert.equal(previousTestOf(started), null);

    // 迟到形态：探测在途时放弃草稿，回执到达后不出现——即使表单内容与被测内容相同。
    const lateTesting = started.api.testUsageForm();
    await started.flush();
    await started.reply(success(snapshot(4, {
      ...bound,
      connectionTest: usageTestView({ status: 'pending', httpStatus: null, elapsedMs: 0, message: '正在测试连接…' }),
    })));
    await lateTesting;
    assert.equal(started.api.usageFormTest.value.status, 'pending');
    started.api.usageForm.persona = '又一次未保存的人设';
    started.api.noteUsageInteraction();
    started.api.resetUsageForm();
    started.api.applyResponse(
      success(snapshot(5, { ...bound, connectionTest: usageTestView() })),
      'load',
      null,
      'b-a',
      'notification',
    );
    await started.flush();
    assert.equal(started.api.connectionTest.value.status, 'passed');
    assert.equal(started.api.usageFormTest.value, null, '迟到回执不落到已放弃的草稿上');
    assert.equal(previousTestOf(started), null);
    assert.equal(started.api.boundUsageTest.value, null, '对话页也不把这份回执算成已保存用途的结论');
  } finally {
    started.unmount();
  }
});

test('提交成功后清理探测记录：不对应已保存用途的上一次测试消失，与已保存用途一致的结论保留', async () => {
  const catalog = { connectionsRevision: 3, connections: [CONNECTION] };
  const started = await boot(catalog);
  try {
    await openPage(started, 'ability', 2, catalog);
    started.api.selectUsageConnection('conn-a');
    started.api.usageForm.model = 'deepseek-chat';
    started.api.noteUsageInteraction();
    draftOf(started.api.usageForm, 'temperature').enabled = true;
    draftOf(started.api.usageForm, 'temperature').text = '0.3';
    started.api.noteUsageInteraction();
    const testing = started.api.testUsageForm();
    await started.flush();
    await started.reply(success(snapshot(3, { ...catalog, connectionTest: usageTestView() })));
    await testing;

    // 改模型后保存：提交成功，这份上一次测试不再有归属对象（宿主结论仍在快照里）。
    started.api.usageForm.model = 'deepseek-reasoner';
    started.api.onUsageModelInput();
    assert.equal(started.api.usageFormTest.value, null);
    assert.equal(previousTestOf(started).model, 'deepseek-chat');
    const saving = started.api.applyChatUsage();
    await started.flush();
    const committedUsage = boundUsage({
      model: 'deepseek-reasoner',
      parameters: [{ name: 'temperature', kind: 'number', value: 0.3 }],
    });
    const managementVersion = started.api.link.managementDraftSync.version;
    const committed = snapshot(4, {
      ...catalog,
      connections: [{ ...CONNECTION, usedBy: [{ kind: 'buddy_chat', buddyId: 'b-a', buddyLabel: '伙伴 A' }] }],
      chatUsage: committedUsage,
      connectionTest: usageTestView(),
      buddiesRevision: 2,
      buddyCommit: {
        kind: 'bind_chat_usage', fromBuddyId: 'b-a', fromRevision: 1, toBuddyId: 'b-a',
        toRevision: 2, managementVersion,
      },
      managementDraft: { version: managementVersion, dirty: false, kind: 'none' },
    });
    await started.reply(success(committed));
    await saving;
    assert.equal(started.api.usagePanelDirty.value, false);
    assert.equal(started.api.connectionTest.value.status, 'passed', '宿主结论仍在快照里');
    assert.equal(previousTestOf(started), null, '提交成功清掉不对应已保存用途的记录');
    assert.equal(started.api.usageFormTest.value, null);
    assert.equal(started.api.boundUsageTest.value, null, '对话页不把 deepseek-chat 的结论算到 deepseek-reasoner 上');

    // 测试当前草稿后原样保存：结论与已保存用途一致，保留给这份用途。
    draftOf(started.api.usageForm, 'temperature').text = '0.7';
    started.api.noteUsageInteraction();
    const retesting = started.api.testUsageForm();
    await started.flush();
    const retestPassed = { ...catalog, connections: committed.connections, chatUsage: committedUsage };
    await started.reply(success(snapshot(5, {
      ...retestPassed,
      connectionTest: usageTestView({ model: 'deepseek-reasoner' }),
    })));
    await retesting;
    assert.equal(started.api.usageFormTest.value.status, 'passed');
    const savingAgain = started.api.applyChatUsage();
    await started.flush();
    assert.deepEqual(plain(started.lastCall().command.parameters), [{ name: 'temperature', kind: 'number', value: 0.7 }]);
    const nextManagementVersion = started.api.link.managementDraftSync.version;
    await started.reply(success(snapshot(6, {
      ...retestPassed,
      chatUsage: boundUsage({
        model: 'deepseek-reasoner',
        parameters: [{ name: 'temperature', kind: 'number', value: 0.7 }],
      }),
      connectionTest: usageTestView({ model: 'deepseek-reasoner' }),
      buddiesRevision: 3,
      buddyCommit: {
        kind: 'bind_chat_usage', fromBuddyId: 'b-a', fromRevision: 2, toBuddyId: 'b-a',
        toRevision: 3, managementVersion: nextManagementVersion,
      },
      managementDraft: { version: nextManagementVersion, dirty: false, kind: 'none' },
    })));
    await savingAgain;
    assert.equal(started.api.usagePanelDirty.value, false);
    assert.equal(started.api.usageFormTest.value.status, 'passed', '测试过的内容原样保存：结论仍属于它');
    assert.equal(previousTestOf(started), null);
    assert.equal(started.api.boundUsageTest.value.status, 'passed');
  } finally {
    started.unmount();
  }
});

test('切伙伴清掉探测记录：其他伙伴不继承上一位伙伴的测试结论，迟到的回执也不出现', async () => {
  // 两位伙伴绑定同一份用途：结论按内容无法区分，只能按发起探测的伙伴归属。
  const usedBy = [
    { kind: 'buddy_chat', buddyId: 'b-a', buddyLabel: '伙伴 A' },
    { kind: 'buddy_chat', buddyId: 'b-b', buddyLabel: '伙伴 B' },
  ];
  const shared = { connectionsRevision: 3, connections: [{ ...CONNECTION, usedBy }], chatUsage: boundUsage() };
  const forBuddyB = { ...shared, activeBuddyId: 'b-b', activeBuddyPersona: '伙伴 B 的合成人设' };
  const pendingView = { status: 'pending', httpStatus: null, elapsedMs: 0, message: '正在测试连接…' };
  const started = await boot(shared);
  try {
    // 伙伴 A 在对话页测试自己的已保存用途。
    const testing = started.api.testBoundUsage();
    await started.flush();
    await started.reply(success(snapshot(2, { ...shared, connectionTest: usageTestView(pendingView) })));
    await testing;
    started.api.applyResponse(
      success(snapshot(3, { ...shared, connectionTest: usageTestView() })),
      'load',
      null,
      'b-a',
      'notification',
    );
    await started.flush();
    assert.equal(started.api.boundUsageTest.value.status, 'passed');

    // 切到伙伴 B：同一条连接、同一模型与参数，但探测不是 B 发起的。宿主在切伙伴时
    // 不清除结论，快照里仍是那份通过记录，归属只能由前端按发起的伙伴判断。
    const switchingToB = started.api.switchToBuddy('b-b');
    await started.flush();
    assert.equal(started.lastCall().command.kind, 'switch_buddy');
    await started.reply(success(snapshot(4, {
      ...forBuddyB,
      buddiesRevision: 2,
      connectionTest: usageTestView(),
      buddyCommit: {
        kind: 'switch_buddy', fromBuddyId: 'b-a', fromRevision: 1, toBuddyId: 'b-b',
        toRevision: 2, managementVersion: 0,
      },
    })));
    await switchingToB;
    assert.equal(started.api.link.activeBuddyId.value, 'b-b');
    assert.equal(started.api.connectionTest.value.status, 'passed', '宿主结论仍在快照里');
    assert.equal(started.api.boundUsageTest.value, null, '伙伴 B 没有发起过这次探测');
    await openPage(started, 'ability', 5, { ...forBuddyB, buddiesRevision: 2, connectionTest: usageTestView() });
    assert.equal(started.api.usageFormTest.value, null);
    assert.equal(previousTestOf(started), null);

    // 切回伙伴 A：旧结论不恢复。
    const switchingToA = started.api.switchToBuddy('b-a');
    await started.flush();
    await started.reply(success(snapshot(6, {
      ...shared,
      buddiesRevision: 3,
      connectionTest: usageTestView(),
      buddyCommit: {
        kind: 'switch_buddy', fromBuddyId: 'b-b', fromRevision: 2, toBuddyId: 'b-a',
        toRevision: 3, managementVersion: 0,
      },
    })));
    await switchingToA;
    assert.equal(started.api.link.activeBuddyId.value, 'b-a');
    assert.equal(started.api.connectionTest.value.status, 'passed');
    assert.equal(started.api.boundUsageTest.value, null, '切回原伙伴也不恢复旧结论');

    // 迟到形态：A 的探测在途时切到 B，回执到达后 B 不显示，切回 A 也不显示。
    const lateTesting = started.api.testBoundUsage();
    await started.flush();
    await started.reply(success(snapshot(7, { ...shared, buddiesRevision: 3, connectionTest: usageTestView(pendingView) })));
    await lateTesting;
    assert.equal(started.api.boundUsageTest.value.status, 'pending');
    const leavingA = started.api.switchToBuddy('b-b');
    await started.flush();
    await started.reply(success(snapshot(8, {
      ...forBuddyB,
      buddiesRevision: 4,
      connectionTest: usageTestView(pendingView),
      buddyCommit: {
        kind: 'switch_buddy', fromBuddyId: 'b-a', fromRevision: 3, toBuddyId: 'b-b',
        toRevision: 4, managementVersion: 0,
      },
    })));
    await leavingA;
    started.api.applyResponse(
      success(snapshot(9, { ...forBuddyB, buddiesRevision: 4, connectionTest: usageTestView() })),
      'load',
      null,
      'b-b',
      'notification',
    );
    await started.flush();
    assert.equal(started.api.connectionTestPending.value, false);
    assert.equal(started.api.connectionTest.value.status, 'passed');
    assert.equal(started.api.boundUsageTest.value, null, '迟到的回执不落到伙伴 B 上');
    const returningToA = started.api.switchToBuddy('b-a');
    await started.flush();
    await started.reply(success(snapshot(10, {
      ...shared,
      buddiesRevision: 5,
      connectionTest: usageTestView(),
      buddyCommit: {
        kind: 'switch_buddy', fromBuddyId: 'b-b', fromRevision: 4, toBuddyId: 'b-a',
        toRevision: 5, managementVersion: 0,
      },
    })));
    await returningToA;
    assert.equal(started.api.link.activeBuddyId.value, 'b-a');
    assert.equal(started.api.boundUsageTest.value, null, '切回伙伴 A 也不恢复');
  } finally {
    started.unmount();
  }
});

test('探测记录跨页面保留：能力页的测试结论在对话页沿用，回到能力页仍在，沿用不派发命令', async () => {
  const bound = { connectionsRevision: 3, connections: [CONNECTION], chatUsage: boundUsage() };
  const started = await boot(bound);
  try {
    await openPage(started, 'ability', 2, bound);
    const testing = started.api.testUsageForm();
    await started.flush();
    await started.reply(success(snapshot(3, { ...bound, connectionTest: usageTestView() })));
    await testing;
    assert.equal(started.api.usageFormTest.value.status, 'passed');

    // 去对话页：关闭面板会清掉面板草稿，但这次探测与已保存用途逐项一致，结论沿用。
    started.api.requestPage('chat');
    await started.flush();
    assert.deepEqual(plain(started.lastCall().command), { kind: 'hide_panel', panel: 'presets' });
    await started.reply(success(snapshot(4, { ...bound, connectionTest: usageTestView() })));
    assert.equal(started.api.activePage.value, 'chat');
    assert.equal(started.api.activePanel.value, null);
    assert.equal(started.api.boundUsageTest.value.status, 'passed', '对话页沿用同一份用途的结论');

    // 回到能力页：结论仍属于这份内容未变的表单，不是「上一次测试」。
    await openPage(started, 'ability', 5, { ...bound, connectionTest: usageTestView() });
    assert.equal(started.api.usageFormTest.value.status, 'passed');
    assert.equal(previousTestOf(started), null);
    assert.deepEqual(
      started.kinds(),
      ['open_panel', 'test_connection', 'hide_panel', 'open_panel'],
      '沿用结论不派发任何命令',
    );
  } finally {
    started.unmount();
  }
});

// ---- 用途复制粘贴 ----

test('复制只含连接引用、模型与参数；第二位伙伴粘贴后独立修改，不带回 Key 或许可', async () => {
  const started = await boot({
    connectionsRevision: 3,
    connections: [CONNECTION],
    chatUsage: boundUsage(),
    externalTransmissionAllowed: true,
  });
  try {
    await openPage(started, 'ability', 2, {
      connectionsRevision: 3,
      connections: [CONNECTION],
      chatUsage: boundUsage(),
      externalTransmissionAllowed: true,
    });
    started.api.openUsageCopy();
    assert.equal(started.api.usageCopyOpen.value, true);
    const text = started.api.usageCopyText.value;
    assert.deepEqual(JSON.parse(text), {
      format: 'moe-buddy.chat-usage',
      version: 1,
      connectionId: 'conn-a',
      model: 'deepseek-chat',
      parameters: [
        { name: 'max_tokens', kind: 'integer', value: '512' },
        { name: 'temperature', kind: 'number', value: 0.3 },
      ],
    });
    for (const forbidden of ['apiKey', 'allowTransmission', 'persona', 'synthetic', 'sk-']) {
      assert.equal(text.includes(forbidden), false, `复制文本不得包含 ${forbidden}`);
    }
    // 测试环境没有剪贴板：如实报告需要手动复制，不假装成功。
    await started.api.copyUsageText();
    assert.equal(started.api.usageCopyState.value, 'manual');
    started.api.cancelUsageCopy();
    assert.equal(started.api.usageCopyText.value, '', '关闭后不残留用途文本');

    // 切到伙伴 B：它的用途表单从自己的空基线开始。
    const switchingToB = started.api.switchToBuddy('b-b');
    await started.flush();
    assert.deepEqual(started.kinds().slice(1), ['switch_buddy']);
    const forBuddyB = {
      activeBuddyId: 'b-b',
      buddiesRevision: 2,
      activeBuddyPersona: '伙伴 B 的合成人设',
      connections: [CONNECTION],
      connectionsRevision: 3,
      chatUsage: null,
    };
    await started.reply(success(snapshot(3, forBuddyB)));
    await switchingToB;
    assert.equal(started.api.link.activeBuddyId.value, 'b-b');
    await openPage(started, 'ability', 4, forBuddyB);
    assert.equal(started.api.usageBound.value, false, '伙伴 B 尚未绑定连接');
    assert.equal(started.api.usageForm.connectionId, '');
    assert.equal(started.api.usageForm.model, '');
    assert.equal(started.api.usageForm.persona, '伙伴 B 的合成人设', '不回填伙伴 A 的人设');
    assert.equal(started.api.usageForm.allowTransmission, false);

    // 夹带 Key 或许可的文本整体拒绝，草稿不变。
    started.api.openUsagePaste();
    started.api.usagePasteText.value = JSON.stringify({ ...JSON.parse(text), apiKey: 'stolen-key' });
    started.api.loadUsagePaste();
    assert.equal(started.api.usagePasteOpen.value, true);
    assert.match(started.api.usagePasteError.value, /只能包含连接、模型与参数/);
    assert.equal(started.api.usageForm.connectionId, '');

    started.api.usagePasteText.value = text;
    started.api.loadUsagePaste();
    assert.equal(started.api.usagePasteOpen.value, false);
    assert.equal(started.api.usagePasteText.value, '', '载入后清空粘贴框');
    assert.equal(started.api.usageForm.connectionId, 'conn-a');
    assert.equal(started.api.usageForm.expectedConnectionVersion, 2, '版本取粘贴时目录里的值');
    assert.equal(started.api.usageForm.model, 'deepseek-chat');
    assert.equal(draftOf(started.api.usageForm, 'max_tokens').text, '512');
    assert.equal(started.api.usageForm.persona, '伙伴 B 的合成人设', '人设保持伙伴 B 自己的');
    assert.equal(started.api.usageForm.allowTransmission, false, '粘贴不带来发送许可');
    assert.equal(started.api.usagePanelDirty.value, true);

    // 伙伴 B 独立修改模型与参数后保存：提交的是 B 自己的值与 B 的上下文。
    started.api.usageForm.model = 'deepseek-reasoner';
    started.api.onUsageModelInput();
    draftOf(started.api.usageForm, 'max_tokens').text = '4096';
    started.api.noteUsageInteraction();
    const saving = started.api.applyChatUsage();
    await started.flush();
    const command = started.lastCall().command;
    assert.equal(command.kind, 'bind_chat_usage');
    assert.equal(command.expectedConnectionVersion, 2);
    assert.equal(command.model, 'deepseek-reasoner', '不是复制来的模型');
    assert.deepEqual(plain(command.parameters), [
      { name: 'max_tokens', kind: 'integer', value: '4096' },
      { name: 'temperature', kind: 'number', value: 0.3 },
    ]);
    assert.equal(command.persona, '伙伴 B 的合成人设');
    assert.equal(started.lastCall().expectation.expectedBuddyId, 'b-b');
    const managementVersion = started.api.link.managementDraftSync.version;
    const committedB = snapshot(5, {
      activeBuddyId: 'b-b',
      buddiesRevision: 3,
      activeBuddyPersona: '伙伴 B 的合成人设',
      connectionsRevision: 3,
      connections: [{ ...CONNECTION, usedBy: [
        { kind: 'buddy_chat', buddyId: 'b-a', buddyLabel: '伙伴 A' },
        { kind: 'buddy_chat', buddyId: 'b-b', buddyLabel: '伙伴 B' },
      ] }],
      chatUsage: boundUsage({ model: 'deepseek-reasoner', parameters: [
        { name: 'max_tokens', kind: 'integer', value: '4096' },
        { name: 'temperature', kind: 'number', value: 0.3 },
      ] }),
      buddyCommit: {
        kind: 'bind_chat_usage', fromBuddyId: 'b-b', fromRevision: 2, toBuddyId: 'b-b',
        toRevision: 3, managementVersion,
      },
      managementDraft: { version: managementVersion, dirty: false, kind: 'none' },
    });
    await started.reply(success(committedB));
    await saving;
    assert.equal(started.api.usageForm.model, 'deepseek-reasoner');
    assert.equal(started.api.usagePanelDirty.value, false);

    // 切回伙伴 A：它的用途仍是原来的模型与参数，不受 B 的修改影响。
    const switchingToA = started.api.switchToBuddy('b-a');
    await started.flush();
    assert.equal(started.lastCall().command.kind, 'switch_buddy');
    await started.reply(success(snapshot(6, {
      activeBuddyId: 'b-a',
      buddiesRevision: 4,
      activeBuddyPersona: '伙伴 A 的合成人设',
      connectionsRevision: 3,
      connections: committedB.connections,
      chatUsage: boundUsage(),
    })));
    await switchingToA;
    assert.equal(started.api.link.activeBuddyId.value, 'b-a');
    await openPage(started, 'ability', 7, {
      buddiesRevision: 4,
      connectionsRevision: 3,
      connections: committedB.connections,
      chatUsage: boundUsage(),
    });
    assert.equal(started.api.usageForm.model, 'deepseek-chat', '伙伴 A 的模型未被伙伴 B 改动');
    assert.equal(draftOf(started.api.usageForm, 'max_tokens').text, '512', '伙伴 A 的参数未被改动');
  } finally {
    started.unmount();
  }
});

test('粘贴的用途引用了不在目录中的连接时拒绝载入', async () => {
  const started = await boot({ connectionsRevision: 3, connections: [CONNECTION] });
  try {
    await openPage(started, 'ability', 2, { connectionsRevision: 3, connections: [CONNECTION] });
    started.api.openUsagePaste();
    started.api.usagePasteText.value = encodeUsageTransfer({
      connectionId: 'conn-missing',
      model: 'deepseek-chat',
      parameters: [],
    });
    started.api.loadUsagePaste();
    assert.equal(started.api.usagePasteOpen.value, true);
    assert.match(started.api.usagePasteError.value, /不在当前连接目录中/);
    assert.equal(started.api.usageForm.connectionId, '');
    // 表单有未保存编辑时不打开粘贴，避免覆盖草稿。
    started.api.cancelUsagePaste();
    started.api.selectUsageConnection('conn-a');
    started.api.openUsagePaste();
    assert.equal(started.api.usagePasteOpen.value, false);
    assert.match(started.api.usageNotice.value, /请先保存或放弃/);
  } finally {
    started.unmount();
  }
});

// ---- 聊天页 ----

test('聊天页的连接测试结论与回复分别呈现：测试不生成伙伴回复，也不进入消息流', async () => {
  const started = await boot({
    connectionsRevision: 3,
    connections: [{ ...CONNECTION, usedBy: [{ kind: 'buddy_chat', buddyId: 'b-a', buddyLabel: '伙伴 A' }] }],
    chatUsage: boundUsage(),
  });
  try {
    assert.equal(started.api.activePage.value, 'chat');
    assert.equal(started.api.activePanel.value, null, '聊天页不需要管理面板');
    assert.equal(started.api.boundUsageTest.value, null);
    assert.equal(started.api.snapshot.value.chat.messages.length, 0);
    const testing = started.api.testBoundUsage();
    await started.flush();
    assert.deepEqual(plain(started.lastCall().command), {
      kind: 'test_connection',
      id: 'conn-a',
      expectedVersion: 2,
      expectedConnectionsRevision: 3,
      model: 'deepseek-chat',
      parameters: [
        { name: 'max_tokens', kind: 'integer', value: '512' },
        { name: 'temperature', kind: 'number', value: 0.3 },
      ],
    });
    const current = snapshot(2, {
      connectionsRevision: 3,
      connections: [CONNECTION],
      chatUsage: boundUsage(),
      connectionTest: {
        connectionId: 'conn-a', connectionVersion: 2, model: 'deepseek-chat', status: 'unauthorized',
        httpStatus: 401, elapsedMs: 180, message: '服务拒绝了凭据，请检查该连接的 API Key。',
      },
    });
    await started.reply(success(current));
    await testing;
    assert.equal(started.api.boundUsageTest.value.status, 'unauthorized');
    assert.equal(started.api.snapshot.value.chat.messages.length, 0, '测试不产生聊天消息');
    assert.equal(started.api.snapshot.value.chat.status, 'ready');
    assert.equal(started.api.snapshot.value.chatUsage.model, 'deepseek-chat', '测试不改变已绑定的用途');
    assert.equal(started.api.snapshot.value.externalTransmissionAllowed, false, '测试不授予发送许可');
    assert.deepEqual(started.kinds(), ['test_connection'], '没有派发 send');

    // 模型不同的结论不冒充当前用途的结果。
    started.api.applyResponse(
      success(snapshot(3, {
        connectionsRevision: 3,
        connections: [CONNECTION],
        chatUsage: boundUsage(),
        connectionTest: { ...current.connectionTest, model: 'other-model' },
      })),
      'load',
      null,
      'b-a',
      'notification',
    );
    await started.flush();
    assert.equal(started.api.boundUsageTest.value, null);
  } finally {
    started.unmount();
  }
});

// ---- 清场与隔离 ----

test('撤权与伙伴切换清场：连接编辑器的密码框、用途草稿与粘贴文本都不残留', async () => {
  const started = await boot({ connectionsRevision: 3, connections: [CONNECTION] });
  try {
    await openPage(started, 'presets', 2, { connectionsRevision: 3, connections: [CONNECTION] });
    started.api.openConnectionCreate();
    Object.assign(started.api.connectionForm, {
      name: '草稿连接',
      endpoint: 'https://draft.example.com',
      apiKeyInput: 'secret-draft-key',
    });
    started.api.openUsagePaste();
    started.api.usagePasteText.value = '{"format":"moe-buddy.chat-usage"}';
    assert.equal(started.api.usagePasteOpen.value, true);

    // 显式放弃编辑：丢弃连接草稿与密码框，并关掉粘贴框。
    started.api.link.discardPanelDrafts();
    assert.equal(started.api.connectionEditorOpen.value, false);
    assert.equal(started.api.connectionForm.apiKeyInput, '');
    assert.equal(started.api.connectionForm.name, '');
    assert.equal(started.api.usagePasteOpen.value, false);
    assert.equal(started.api.usagePasteText.value, '');
    assert.equal(started.api.link.connectionPanelDirty.value, false);

    // 撤权：同样清空，且不留下旧连接目录与测试结论。
    started.api.openConnectionCreate();
    Object.assign(started.api.connectionForm, {
      name: '草稿连接',
      endpoint: 'https://draft.example.com',
      apiKeyInput: 'secret-draft-key',
    });
    started.api.applyResponse(
      success(snapshot(3, { revoked: true })),
      'load',
      null,
      'b-a',
      'notification',
    );
    await started.flush();
    assert.equal(started.api.connectionEditorOpen.value, false);
    assert.equal(started.api.connectionForm.apiKeyInput, '');
    assert.equal(started.api.connections.value.length, 0);
    assert.equal(started.api.connectionTest.value, null);
    assert.equal(started.api.usageForm.connectionId, '');
    assert.deepEqual(started.dispatches.map((entry) => entry.command.kind), ['open_panel']);
  } finally {
    started.unmount();
  }
});

test('未绑定的伙伴可在应用连接与内联端点之间切换，有未保存编辑时不切换', async () => {
  const started = await boot({ connectionsRevision: 3, connections: [CONNECTION] });
  try {
    await openPage(started, 'ability', 2, { connectionsRevision: 3, connections: [CONNECTION] });
    started.api.setUsageEditorMode('inline');
    assert.equal(started.api.usageEditorMode.value, 'inline');
    started.api.setUsageEditorMode('connection');
    assert.equal(started.api.usageEditorMode.value, 'connection');
    started.api.selectUsageConnection('conn-a');
    started.api.setUsageEditorMode('inline');
    assert.equal(started.api.usageEditorMode.value, 'connection', '用途草稿未保存时不切换');
    started.api.resetUsageForm();
    started.api.setUsageEditorMode('inline');
    assert.equal(started.api.usageEditorMode.value, 'inline');
    // 历史内联表单仍走既有的 configure_model 原子提交。
    Object.assign(started.api.modelForm, {
      endpoint: 'http://127.0.0.1:9/v1/chat/completions',
      model: 'synthetic-model',
    });
    started.api.noteModelInteraction();
    const saving = started.api.applyModelSettings();
    await started.flush();
    assert.equal(started.lastCall().command.kind, 'configure_model');
    await started.reply(rejectWith('synthetic_rejected', 'synthetic rejection', snapshot(3)));
    await saving;
  } finally {
    started.unmount();
  }
});

test('内联配置提交修改人设后同步隐藏的用途基线，离开能力页不再误弹未保存确认', async () => {
  const started = await boot();
  try {
    // 复现 native-smoke：先打开 presets 再切到 ability，此时两页共用 presets 面板。
    await openPage(started, 'presets', 2);
    started.api.requestPage('ability');
    await started.flush();
    assert.equal(started.api.activePage.value, 'ability');
    started.api.setUsageEditorMode('inline');
    assert.equal(started.api.usageEditorMode.value, 'inline');

    Object.assign(started.api.modelForm, {
      endpoint: 'http://127.0.0.1:9/v1/chat/completions',
      model: 'synthetic-inline-model',
      persona: '修改后的内联人设',
      apiKeyInput: 'synthetic-inline-key',
    });
    started.api.noteModelInteraction();
    await started.flush();

    const saving = started.api.applyModelSettings();
    await started.flush();
    assert.equal(started.lastCall().command.kind, 'configure_model');
    const managementVersion = started.api.link.managementDraftSync.version;
    const committed = snapshot(3, {
      buddiesRevision: 2,
      activeBuddyPersona: '修改后的内联人设',
      chatUsage: {
        source: 'inline',
        connectionId: null,
        endpoint: 'http://127.0.0.1:9/v1/chat/completions',
        model: 'synthetic-inline-model',
        parameters: [],
      },
      modelSettings: {
        endpoint: 'http://127.0.0.1:9/v1/chat/completions',
        model: 'synthetic-inline-model',
        persona: '修改后的内联人设',
        allowTransmission: false,
        hasApiKey: true,
      },
      managementDraft: { version: managementVersion, dirty: true, kind: 'general' },
      buddyCommit: {
        kind: 'configure_model',
        fromBuddyId: 'b-a',
        fromRevision: 1,
        toBuddyId: 'b-a',
        toRevision: 2,
        managementVersion,
      },
    });
    await started.reply(success(committed));
    await saving;

    assert.equal(started.api.link.modelPanelDirty.value, false);
    assert.equal(started.api.usagePanelDirty.value, false, '隐藏的用途表单同步到新基线，不能误判为脏');
    assert.equal(started.api.link.panelDirty.value, false);
    assert.equal(started.api.usageForm.persona, '修改后的内联人设');
    assert.equal(started.api.managementDraftIntent.value.dirty, false);

    // 切回对话页直接派发 hide_panel，不能被未保存确认框挡住。
    started.api.requestPage('chat');
    await started.flush();
    assert.equal(started.api.link.pendingPanelLeave.value, null);
    assert.equal(started.lastCall().command.kind, 'hide_panel');
    await started.reply(success(snapshot(4, {
      buddiesRevision: 2,
      activeBuddyPersona: '修改后的内联人设',
      chatUsage: committed.chatUsage,
      modelSettings: committed.modelSettings,
    })));
    assert.equal(started.api.activePage.value, 'chat');
  } finally {
    started.unmount();
  }
});

test('内联提交回执到达前有新编辑时保留内联新稿，并同步隐藏用途基线', async () => {
  const started = await boot();
  try {
    await openPage(started, 'ability', 2);
    started.api.setUsageEditorMode('inline');
    Object.assign(started.api.modelForm, {
      endpoint: 'http://127.0.0.1:9/v1/chat/completions',
      model: 'synthetic-inline-model',
      persona: '已提交的内联人设',
      apiKeyInput: 'synthetic-inline-key',
    });
    started.api.noteModelInteraction();
    await started.flush();

    const saving = started.api.applyModelSettings();
    await started.flush();
    assert.equal(started.lastCall().command.kind, 'configure_model');
    const managementVersion = started.api.link.managementDraftSync.version;

    // 回执到达前用户继续修改内联人设：内联草稿保留，隐藏用途表单仍跟随已提交基线。
    started.api.modelForm.persona = '回执前继续编辑的人设';
    started.api.noteModelInteraction();
    await started.flush();

    const committed = snapshot(3, {
      buddiesRevision: 2,
      activeBuddyPersona: '已提交的内联人设',
      chatUsage: {
        source: 'inline',
        connectionId: null,
        endpoint: 'http://127.0.0.1:9/v1/chat/completions',
        model: 'synthetic-inline-model',
        parameters: [],
      },
      modelSettings: {
        endpoint: 'http://127.0.0.1:9/v1/chat/completions',
        model: 'synthetic-inline-model',
        persona: '已提交的内联人设',
        allowTransmission: false,
        hasApiKey: true,
      },
      managementDraft: { version: managementVersion, dirty: true, kind: 'general' },
      buddyCommit: {
        kind: 'configure_model',
        fromBuddyId: 'b-a',
        fromRevision: 1,
        toBuddyId: 'b-a',
        toRevision: 2,
        managementVersion,
      },
    });
    await started.reply(success(committed));
    await saving;

    assert.equal(started.api.modelForm.persona, '回执前继续编辑的人设');
    assert.equal(started.api.link.modelPanelDirty.value, true);
    assert.equal(started.api.usageForm.persona, '已提交的内联人设');
    assert.equal(started.api.usagePanelDirty.value, false);

    // 显式放弃内联新稿后，整个面板回到干净状态，可以直接离开。
    started.api.link.resetModelForm();
    await started.flush();
    assert.equal(started.api.link.modelPanelDirty.value, false);
    assert.equal(started.api.usagePanelDirty.value, false);
    assert.equal(started.api.link.panelDirty.value, false);
    started.api.requestPage('chat');
    await started.flush();
    assert.equal(started.api.link.pendingPanelLeave.value, null);
    assert.equal(started.lastCall().command.kind, 'hide_panel');
  } finally {
    started.unmount();
  }
});
