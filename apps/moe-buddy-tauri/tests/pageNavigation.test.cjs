const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const vue = require('vue');
const {
  createModuleRequire,
  transpiledMainViewScript,
} = require('./mainViewHarness.cjs');

// 十五页导航回归：执行真实 MainView <script setup> 与组合式函数源码，
// 用受控 IPC 完成回执驱动 Hide/Open。组件级逻辑与回执语义在这里验证；
// 真实 DOM 呈现由 native smoke 覆盖。
function component() {
  const sourcePath = path.join(__dirname, '../src/app/MainView.vue');
  const script = transpiledMainViewScript(`
    module.exports.probe = {
      applyResponse, requestPage, cancelPanelLeave, confirmPanelLeave, onDraftInput,
      initialize, lastError, setError, markCommandUnknown, commandUnconfirmed,
      requestRevoke, confirmRevoke, canRequestRevoke,
      activePage, activePanel, panelBusy, pendingPanelLeave,
      draft, rememberDraft, memoryDraft, memoryEdit,
      buddyCreateOpen, buddyRenameOpen, buddyForm, buddyRenameLabel,
      revokeArmed, snapshot,
      get pageNavigating() { return link.pageNavigating; },
      get pendingLeavePage() { return link.pendingLeavePage; },
      get snapshots() { return link.snapshots; },
    };
  `);
  const calls = [];
  const dispatches = [];
  let refreshResponse;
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
        updateManagementDraftState: async (version, dirty, kind) => ({ version, dirty, kind }),
        listenSnapshotEvents: async () => () => {},
        listenFrameEvents: async () => () => {},
        requestSnapshot: async () => refreshResponse,    },
  });
  scope.run(() => vm.runInNewContext(script, context, { filename: sourcePath }));
  let unmounted = false;
  return {
    api: exported.exports.probe,
    dispatches,
    refreshWith(response) { refreshResponse = response; },
    reply(index, payload) {
      dispatches[index].resolve(payload);
    },
    async flush() {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      for (const callback of beforeUnmount) callback();
      scope.stop();
    },
  };
}

function makeSnapshot(revision, overrides = {}) {
  return {
    revision, presentationRevision: revision, mode: 'offline', revoked: false,
    chat: { draft: '', messages: [], status: 'ready', failure: null },
    closeConfirmation: false, closeIntent: null,
    managementDraft: { version: 0, dirty: false, kind: 'none' }, managementExit: null,
    managementDiscardedVersion: null,
    chatDraft: { revision: 1, discard: null, sessions: [] },
    activePreset: '', externalTransmissionAllowed: false,
    presets: [], memories: [{ id: 'm1', revision: 1, text: 'synthetic private note' }],
    diagnostics: [], notice: null, modelSettings: null, persistenceEnabled: true, connectionsRevision: 1, connections: [], chatUsage: null, connectionTest: null,
    activeBuddyId: 'buddy-a', buddiesRevision: 2,
    activeBuddyPersona: '伙伴 A 的合成人设',
    buddyCommit: null,
    buddies: [{ id: 'buddy-a', label: 'A', profileRevision: 1, personaRevision: 1, modelRevision: 1 }],
    activeSessionId: 'sess-1', sessionsRevision: 3,
    sessions: [{ id: 'sess-1', label: '日常', archived: false, status: 'ready' }],
    sessionIsolationAllowed: false,
    ...overrides,
  };
}

const success = (revision, overrides = {}) => ({ snapshot: makeSnapshot(revision, overrides), error: null });
const failure = (code) => ({
  snapshot: null,
  error: { code, message: 'synthetic panel failure', disposition: 'not_executed' },
});

async function booted() {
  const instance = component();
  instance.api.applyResponse({ snapshot: makeSnapshot(1), error: null }, 'load');
  await instance.flush();
  assert.equal(instance.api.activePage.value, 'chat');
  assert.equal(instance.api.activePanel.value, null);
  return instance;
}

/** 依次派发并按序回执：dispatches 中应恰好是预期的命令序列。 */
function assertCommands(instance, expected) {
  assert.equal(
    instance.dispatches.length,
    expected.length,
    `dispatch count mismatch: ${JSON.stringify(instance.dispatches.map((d) => d.command))}`,
  );
  instance.dispatches.forEach((entry, index) => {
    assert.deepEqual(
      { kind: entry.command.kind, panel: entry.command.panel },
      expected[index],
      `dispatch #${index} mismatch`,
    );
  });
}

test('十五页导航：纯呈现页直接切换，面板页按 Hide/Open 成功回执提交', async () => {
  const instance = await booted();
  try {
    // 纯呈现页：无 IPC。
    instance.api.requestPage('profile');
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'profile');
    assert.equal(instance.dispatches.length, 0);
    instance.api.requestPage('appearance');
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'appearance');

    // 记忆页：打开面板成功后才提交页面。
    instance.api.requestPage('memory');
    assert.equal(instance.api.activePage.value, 'appearance', '回执前页面不提交');
    instance.reply(0, success(2));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'memory');
    assert.equal(instance.api.activePanel.value, 'memory');

    // 模型页：先隐藏记忆，再打开预设，两步都成功才提交。
    instance.api.requestPage('presets');
    instance.reply(1, success(3));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'memory', 'Hide 成功但 Open 未回执时不提交');
    assert.equal(instance.api.activePanel.value, null, 'Hide 成功后面板先关闭，等 Open 回执');
    instance.reply(2, success(4));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'presets');
    assert.equal(instance.api.activePanel.value, 'presets');

    // 诊断页：同样先隐藏预设；Open 派发要等 Hide 回执结算后才出现。
    instance.api.requestPage('diagnostics');
    instance.reply(3, success(5));
    await instance.flush();
    instance.reply(4, success(6));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'diagnostics');
    assert.equal(instance.api.activePanel.value, 'diagnostics');

    // 回到纯呈现页：只隐藏当前面板。
    instance.api.requestPage('chat');
    instance.reply(5, success(7));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'chat');
    assert.equal(instance.api.activePanel.value, null);

    assertCommands(instance, [
      { kind: 'open_panel', panel: 'memory' },
      { kind: 'hide_panel', panel: 'memory' },
      { kind: 'open_panel', panel: 'presets' },
      { kind: 'hide_panel', panel: 'presets' },
      { kind: 'open_panel', panel: 'diagnostics' },
      { kind: 'hide_panel', panel: 'diagnostics' },
    ]);
  } finally {
    instance.unmount();
  }
});

test('管理编辑离开确认：取消保留页面与草稿，确认后按回执丢弃并切换', async () => {
  const instance = await booted();
  try {
    instance.api.requestPage('memory');
    instance.reply(0, success(2));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'memory');

    // 聊天草稿走真实输入路径：进入同步队列并由宿主回执收口，与权威正文一致。
    instance.api.onDraftInput({ target: { value: '聊天输入框的合成草稿' }, isComposing: false });
    await instance.flush();
    instance.reply(1, success(3, {
      chat: { draft: '聊天输入框的合成草稿', messages: [], status: 'ready', failure: null },
    }));
    await instance.flush();
    assert.equal(instance.api.draft.value, '聊天输入框的合成草稿');

    instance.api.rememberDraft.value = '尚未保存的合成记忆';
    instance.api.requestPage('chat');
    await instance.flush();
    assert.equal(instance.dispatches.length, 2, '有未保存编辑时不得先派发 Hide');
    assert.notEqual(instance.api.pendingPanelLeave.value, null);
    assert.equal(instance.api.pendingLeavePage.value, 'chat');
    assert.equal(instance.api.activePage.value, 'memory');
    assert.equal(instance.api.activePanel.value, 'memory');
    assert.equal(instance.api.rememberDraft.value, '尚未保存的合成记忆');

    // 取消：页面、面板、管理稿与聊天草稿全部保留。
    instance.api.cancelPanelLeave();
    assert.equal(instance.api.pendingPanelLeave.value, null);
    assert.equal(instance.api.pendingLeavePage.value, null);
    assert.equal(instance.api.activePage.value, 'memory');
    assert.equal(instance.api.rememberDraft.value, '尚未保存的合成记忆');
    assert.equal(instance.api.draft.value, '聊天输入框的合成草稿');

    // 再次导航并确认：Hide 成功回执后面板草稿被清理并提交目标页面；聊天草稿保留。
    instance.api.requestPage('chat');
    assert.notEqual(instance.api.pendingPanelLeave.value, null);
    instance.api.confirmPanelLeave();
    instance.reply(2, success(4, {
      chat: { draft: '聊天输入框的合成草稿', messages: [], status: 'ready', failure: null },
    }));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'chat');
    assert.equal(instance.api.activePanel.value, null);
    assert.equal(instance.api.rememberDraft.value, '', '确认放弃后面板草稿被清理');
    assert.equal(instance.api.draft.value, '聊天输入框的合成草稿', '聊天草稿不属于面板，保留');
    assert.deepEqual(
      instance.dispatches.map((entry) => entry.command.kind),
      ['open_panel', 'set_draft', 'hide_panel'],
    );
  } finally {
    instance.unmount();
  }
});

test('Hide 失败：保留当前页面与面板，导航回到等待状态', async () => {
  const instance = await booted();
  try {
    instance.api.requestPage('presets');
    instance.reply(0, success(2));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'presets');
    assert.equal(instance.api.activePanel.value, 'presets');

    instance.api.requestPage('chat');
    instance.reply(1, failure('panel_hide_failed'));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'presets', 'Hide 失败不得提交目标页面');
    assert.equal(instance.api.activePanel.value, 'presets', 'Hide 失败不得关闭面板');
    assert.equal(instance.api.pageNavigating.value, false);
    assert.equal(instance.api.panelBusy.value, false);
  } finally {
    instance.unmount();
  }
});

test('Hide 成功但 Open 失败：面板已关闭，回退聊天首页并保持跨页错误可见', async () => {
  const instance = await booted();
  try {
    instance.api.requestPage('memory');
    instance.reply(0, success(2));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'memory');

    instance.api.requestPage('presets');
    instance.reply(1, success(3));
    await instance.flush();
    assert.equal(instance.api.activePanel.value, null, 'Hide 成功后面板先关闭');
    instance.reply(2, failure('panel_open_failed'));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'chat', '面板已关闭时不得停留在原面板页');
    assert.equal(instance.api.activePanel.value, null);
    assert.equal(instance.api.pageNavigating.value, false);
    assert.ok(instance.api.lastError.value, 'Open 失败必须保留实际错误横幅正文');
  } finally {
    instance.unmount();
  }
});

test('导航期间撤权：撤权快照优先进清理路径，页面回退聊天且不提交目标页', async () => {
  const instance = await booted();
  try {
    instance.api.draft.value = '撤权前正在输入的草稿';
    instance.api.requestPage('memory');
    assert.equal(instance.dispatches.length, 1);
    instance.reply(0, success(2, {
      revoked: true,
      activeBuddyId: null,
      buddiesRevision: 2,
      buddies: [],
      activeBuddyPersona: null,
      buddyCommit: null,
      activeSessionId: null,
      sessionsRevision: 2,
      sessions: [],
      sessionIsolationAllowed: false,
      chatDraft: { revision: 1, discard: null, sessions: [] },
    }));
    await instance.flush();
    assert.equal(instance.api.snapshot.value.revoked, true);
    assert.equal(instance.api.activePanel.value, null, '撤权后面板关闭');
    assert.equal(instance.api.activePage.value, 'chat', '撤权时页面回到中性首页，不提交目标页');
    assert.equal(instance.api.draft.value, '', '撤权清空敏感草稿');
    assert.equal(instance.api.pageNavigating.value, false);

    // 撤权后面板页不可再进入：不派发任何命令。
    const before = instance.dispatches.length;
    instance.api.requestPage('presets');
    await instance.flush();
    assert.equal(instance.dispatches.length, before, '撤权后不得打开管理面板');

    // 撤权后纯呈现页仍可导航。
    instance.api.requestPage('profile');
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'profile');
  } finally {
    instance.unmount();
  }
});

test('导航期间迟到回包与连续导航：不得串页、不得重复派发', async () => {
  const instance = await booted();
  try {
    instance.api.requestPage('memory');
    assert.equal(instance.dispatches.length, 1);

    // 在途回执之外先到达一份无关快照事件：页面不得因此切换。
    instance.api.applyResponse({ snapshot: makeSnapshot(2), error: null }, 'load');
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'chat', '无关快照不得代替 Open 回执提交页面');

    // 导航在途时的新导航被忽略：不派发第二条命令。
    instance.api.requestPage('profile');
    assert.equal(instance.dispatches.length, 1, '导航期间连续点击不得再次派发');

    instance.reply(0, success(3));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'memory', '最终按本次 Open 成功回执提交');
    assert.equal(instance.api.activePanel.value, 'memory');
    assert.equal(instance.api.pageNavigating.value, false);

    // 迟到的重复回执不再造成任何页面变化。
    const pageBefore = instance.api.activePage.value;
    instance.api.applyResponse({ snapshot: makeSnapshot(3), error: null }, 'load');
    await instance.flush();
    assert.equal(instance.api.activePage.value, pageBefore);
  } finally {
    instance.unmount();
  }
});

test('聊天草稿与伙伴新建/改名表单跨页保留', async () => {
  const instance = await booted();
  try {
    instance.api.draft.value = '正在写的合成聊天草稿';
    instance.api.buddyCreateOpen.value = true;
    instance.api.buddyForm.label = '小新';
    instance.api.buddyForm.persona = '合成的新伙伴人设';
    instance.api.buddyRenameOpen.value = true;
    instance.api.buddyRenameLabel.value = '改名中的合成名称';

    instance.api.requestPage('profile');
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'profile');
    instance.api.requestPage('appearance');
    await instance.flush();
    instance.api.requestPage('chat');
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'chat');
    assert.equal(instance.dispatches.length, 0, '纯呈现页之间往返不派发命令');

    assert.equal(instance.api.draft.value, '正在写的合成聊天草稿');
    assert.equal(instance.api.buddyCreateOpen.value, true);
    assert.equal(instance.api.buddyForm.label, '小新');
    assert.equal(instance.api.buddyForm.persona, '合成的新伙伴人设');
    assert.equal(instance.api.buddyRenameOpen.value, true);
    assert.equal(instance.api.buddyRenameLabel.value, '改名中的合成名称');
  } finally {
    instance.unmount();
  }
});

test('重新读取后退出失配的管理页，侧栏可以重新打开同一面板', async () => {
  const instance = await booted();
  try {
    instance.api.requestPage('presets');
    instance.reply(0, success(2));
    await instance.flush();
    instance.refreshWith(success(3));
    await instance.api.initialize();
    assert.equal(instance.api.activePanel.value, null);
    assert.equal(instance.api.activePage.value, 'chat');
    instance.api.requestPage('presets');
    assert.equal(instance.dispatches[1].command.kind, 'open_panel');
    instance.reply(1, success(4));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'presets');
    assert.equal(instance.api.activePanel.value, 'presets');
  } finally { instance.unmount(); }
});

test('同页导航在面板缺失时重新鉴权打开，不吞掉恢复请求', async () => {
  const instance = await booted();
  try {
    // 模拟页面选择尚在、业务面板已因作用域清场失效的恢复入口。
    instance.api.activePage.value = 'memory';
    instance.api.activePanel.value = null;
    instance.api.requestPage('memory');
    assert.equal(instance.dispatches.length, 1);
    assert.equal(instance.dispatches[0].command.panel, 'memory');
    instance.reply(0, success(2));
    await instance.flush();
    assert.equal(instance.api.activePanel.value, 'memory');
  } finally { instance.unmount(); }
});

test('纯呈现页面切换保留具体 Unknown 错误及锁，不派发业务命令', async () => {
  const instance = await booted();
  try {
    instance.api.markCommandUnknown('send', 'ipc_reply_lost', 'sess-1', 'buddy-a');
    instance.api.setError('发送回包丢失；结果未知，不能自动重发。', null);
    const before = instance.api.lastError.value;
    for (const page of ['profile', 'appearance', 'chat']) {
      instance.api.requestPage(page);
      await instance.flush();
      assert.equal(instance.api.activePage.value, page);
      assert.equal(instance.api.lastError.value, before);
      assert.equal(instance.api.commandUnconfirmed.value, true);
      assert.equal(instance.dispatches.length, 0);
    }
  } finally { instance.unmount(); }
});

test('注册表 Unknown 拒绝打开诊断后仍可全局确认撤权', async () => {
  const instance = await booted();
  try {
    instance.api.requestPage('profile');
    await instance.flush();
    instance.api.markCommandUnknown('create_buddy', 'business_unknown', null, 'buddy-a');
    instance.api.requestPage('diagnostics');
    instance.reply(0, failure('buddy_storage_unknown'));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'profile');
    assert.equal(instance.api.activePanel.value, null);
    assert.equal(instance.api.commandUnconfirmed.value, true);
    assert.equal(instance.api.canRequestRevoke.value, true);
    instance.api.requestRevoke();
    assert.equal(instance.api.revokeArmed.value, true);
    const revoking = instance.api.confirmRevoke();
    assert.equal(instance.dispatches[1].command.kind, 'revoke');
    assert.equal(instance.dispatches[1].expectation.expectedBuddyId, 'buddy-a');
    instance.reply(1, success(3, {
      revoked: true, activeBuddyId: null, buddies: [], activeBuddyPersona: null,
      activeSessionId: null, sessions: [], memories: [],
    }));
    await revoking;
    assert.equal(instance.api.snapshot.value.revoked, true);
    assert.equal(instance.api.activePage.value, 'chat');
    assert.equal(instance.api.canRequestRevoke.value, false);
  } finally { instance.unmount(); }
});

test('重读保留伙伴创建/改名表单草稿与打开状态，读取失败也不丢稿', async () => {
  const instance = await booted();
  try {
    instance.api.buddyCreateOpen.value = true;
    instance.api.buddyForm.label = '重读保留的新伙伴名';
    instance.api.buddyForm.persona = '重读保留的人设草稿';
    instance.api.buddyRenameOpen.value = true;
    instance.api.buddyRenameLabel.value = '重读保留的改名草稿';

    // 成功重读：草稿与打开状态全部保留，只有显式放弃或精确回执才清。
    instance.refreshWith(success(3));
    await instance.api.initialize();
    await instance.flush();
    assert.equal(instance.api.buddyCreateOpen.value, true);
    assert.equal(instance.api.buddyForm.label, '重读保留的新伙伴名');
    assert.equal(instance.api.buddyForm.persona, '重读保留的人设草稿');
    assert.equal(instance.api.buddyRenameOpen.value, true);
    assert.equal(instance.api.buddyRenameLabel.value, '重读保留的改名草稿');

    // 失败重读同样不丢稿。
    instance.refreshWith({
      snapshot: null,
      error: { code: 'load_failed', message: 'synthetic refresh failure', disposition: 'not_executed' },
    });
    await instance.api.initialize();
    await instance.flush();
    assert.equal(instance.api.buddyCreateOpen.value, true);
    assert.equal(instance.api.buddyForm.label, '重读保留的新伙伴名');
    assert.equal(instance.api.buddyForm.persona, '重读保留的人设草稿');
    assert.equal(instance.api.buddyRenameOpen.value, true);
    assert.equal(instance.api.buddyRenameLabel.value, '重读保留的改名草稿');
  } finally {
    instance.unmount();
  }
});

test('模板契约：记忆编辑器独立于检索结果列表，诊断页为瀑布滚动日志台', () => {
  // V2-0 组件化后，记忆页与诊断页模板分别在各自页面组件里，主视图样式在 main-view.css。
  const viewTemplate = (rel) => {
    const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const start = source.indexOf('<template>');
    const end = source.lastIndexOf('</template>');
    assert.ok(start >= 0 && end > start, `${rel} must keep a top-level template block`);
    return source.slice(start, end);
  };
  const memoryTemplate = viewTemplate('src/app/pages/MemoryPage.vue');
  const diagnosticsTemplate = viewTemplate('src/app/pages/DiagnosticsPage.vue');
  const styles = fs.readFileSync(path.join(__dirname, '../src/app/main-view.css'), 'utf8');
  const template = memoryTemplate;

  const listStart = template.indexOf('<ul v-else class="memory-list">');
  const listEnd = template.indexOf('</ul>', listStart);
  const editorStart = template.indexOf('data-testid="memory-editor"');
  assert.ok(listStart >= 0 && listEnd > listStart, '记忆检索结果列表必须存在');
  assert.ok(editorStart > listEnd, '编辑器必须渲染在检索结果列表之外');
  assert.ok(
    !template.slice(listStart, listEnd).includes('memory-editor'),
    '列表条目内不得再嵌编辑器',
  );
  assert.ok(
    template.includes('data-testid="memory-editor-missing"'),
    '编辑目标不在当前结果时必须显示提示态',
  );
  assert.ok(template.includes('@click="saveMemory"'), '编辑器移出列表后保存仍可用');
  assert.ok(template.includes('@click="cancelMemoryEdit"'), '编辑器移出列表后取消仍可用');

  // 诊断日志台契约：role="log" 有界滚动容器 + 逐行渲染 + “回到最新”入口，
  // 等价替代旧四列表格（序号/运行/事件/状态逐字段保留在行内）。
  assert.ok(!diagnosticsTemplate.includes('diagnostic-table'), '旧四列表格不得残留');
  const feedStart = diagnosticsTemplate.indexOf('<div v-else class="diagnostic-feed-stack">');
  assert.ok(feedStart >= 0, '诊断页必须提供日志台容器');
  const feedEnd = diagnosticsTemplate.indexOf('<div class="divider">', feedStart);
  assert.ok(feedEnd > feedStart, '日志台容器必须闭合于诊断页脚注之前');
  const feed = diagnosticsTemplate.slice(feedStart, feedEnd);
  assert.ok(feed.includes('role="log"'), '日志台必须以 role="log" 暴露日志语义');
  assert.ok(feed.includes('ref="diagnosticsFeedEl"'), '日志台必须可编程滚动定位');
  assert.ok(feed.includes('@scroll="onDiagnosticsFeedScroll"'), '滚动事件必须驱动吸附判定');
  assert.ok(
    feed.includes('<ol class="diagnostic-list">'),
    '逐行日志必须是有序列表（最新在底部）',
  );
  assert.ok(
    feed.includes('<li v-for="item in diagnostics" :key="item.sequence"'),
    '日志行必须逐条渲染快照 diagnostics',
  );
  for (const field of ['#{{ item.sequence }}', '{{ item.run }}', '{{ item.event }}', '{{ item.status }}']) {
    assert.ok(feed.includes(field), `日志行缺少字段：${field}`);
  }
  assert.ok(feed.includes(':data-tone='), '状态必须带语义着色标记且保留文字');
  assert.ok(
    feed.includes(`v-if="diagnosticsFeedFollow === 'paused'"`),
    '“回到最新”入口只在上翻暂停时出现',
  );
  assert.ok(feed.includes('@click="jumpToLatestDiagnostics"'), '回底入口必须触发恢复吸附滚动');
  assert.ok(feed.includes('回到最新'), '回底入口必须带可读文案');

  // 有界滚动与等宽排版契约：容器不参与整页滚动，逐行用系统等宽字体。
  assert.match(
    styles,
    /\.diagnostic-feed\s*\{[^}]*max-height:\s*40vh/,
    '日志台必须有界高度（约 40vh）',
  );
  assert.match(
    styles,
    /\.diagnostic-feed\s*\{[^}]*overflow-y:\s*auto/,
    '日志台必须在容器内滚动',
  );
  assert.match(
    styles,
    /\.diagnostic-feed\s*\{[^}]*font-family:\s*ui-monospace/,
    '日志行必须使用系统等宽字体栈',
  );
  assert.match(
    styles,
    /\.diag-seq\s*\{[^}]*font-variant-numeric:\s*tabular-nums/,
    '序号必须用等宽数字对齐',
  );
});

test('模板契约：说明性小字归位 .panel-note，剩余 p.muted 均在受控清单内', () => {
  // V2-1 组件化后，说明字的模板分属主视图、外壳与各页面组件；审计按合并模板进行，
  // 受控清单仍是全部允许存在的 p.muted，出现新的裸 p.muted 一样会失败。
  const viewTemplate = (rel) => {
    const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const start = source.indexOf('<template>');
    const end = source.lastIndexOf('</template>');
    assert.ok(start >= 0 && end > start, `${rel} must keep a top-level template block`);
    return source.slice(start, end);
  };
  const view = fs.readFileSync(path.join(__dirname, '../src/app/main-view.css'), 'utf8');
  const template = [
    'src/app/MainView.vue',
    'src/app/pages/ChatPage.vue',
    'src/app/pages/AppearancePage.vue',
    'src/app/pages/MemoryPage.vue',
    'src/app/pages/MotionPage.vue',
    'src/app/pages/AbilityPage.vue',
    'src/app/pages/ProfilePage.vue',
    'src/app/pages/LibraryPage.vue',
    'src/app/pages/SettingsPresetsPage.vue',
    'src/app/pages/SettingsGeneralPage.vue',
    'src/app/pages/SettingsPrivacyPage.vue',
    'src/app/pages/SettingsHotkeysPage.vue',
    'src/app/pages/StudioPage.vue',
    'src/app/pages/DiagnosticsPage.vue',
    'src/app/shell/CompanionRail.vue',
    'src/app/shell/ContextSidebar.vue',
    'src/app/shell/TopBar.vue',
    'src/app/shell/CommandPalette.vue',
  ].map(viewTemplate).join('\n');

  // .panel-note 样式契约：11px 说明字、1.8 行高、去浏览器默认 p 边距。
  assert.match(view, /\.panel-note\s*\{[^}]*margin:\s*0/, '.panel-note 必须去掉默认外边距');
  assert.match(
    view,
    /\.panel-note\s*\{[^}]*font-size:\s*var\(--font-size-11\)/,
    '.panel-note 必须是 11px 说明字',
  );
  assert.match(view, /\.panel-note\s*\{[^}]*line-height:\s*1\.8/, '.panel-note 必须带 1.8 行高');

  // 原先裸 14px 的说明行必须改为 .panel-note。
  assert.match(
    template,
    /<p class="panel-note">\s*API Key 只用于本次桌面应用进程/,
    'API Key 凭据说明应为说明字样式',
  );
  assert.ok(
    template.includes('<p class="panel-note">配置 API Key 不等于允许外传'),
    '外传许可说明应为说明字样式',
  );
  assert.ok(
    /<p class="panel-note">\s*新实例 ID、私有域与归属由受信注册服务裁决/.test(template),
    '建伙伴表单说明应为说明字样式',
  );
  assert.ok(
    template.includes('<p class="panel-note">改名只推进伙伴档案版本'),
    '改名表单说明应为说明字样式',
  );
  assert.ok(
    template.includes('<p class="panel-note">只展示已获授权的有界诊断'),
    '诊断页引言说明应为说明字样式',
  );

  // 审计收口：模板中剩余的每个 p.muted 都必须命中受控清单，
  // 出现新的裸 p.muted 会让本断言失败，强制先归入说明样式或补充理由。
  const remaining = [...template.matchAll(/<p[^>]*class="[^"]*\bmuted\b[^"]*"[^>]*>[^<]*/g)].map(
    (match) => match[0].replace(/\s+/g, ' ').replace(/> /g, '>').trim(),
  );
  const controlled = [
    // 加载态状态行：center-state 居中状态正文，不是表单说明字。
    '<p class="muted">初始化聊天状态与事件监听。',
    // 失败态错误正文：完整错误信息需要正文可读性。
    '<p class="muted">{{ fatalMessage }}',
    // 撤权后替代素材面板的状态占位行。
    '<p v-else class="muted">授权已撤回，素材面板不可用。',
    // 面板未开的页面占位：.panel-closed-hint 已有 margin 0，属状态占位。
    '<p v-else class="muted panel-closed-hint">记忆面板未打开；从侧栏重新进入「记忆」即可恢复。',
    '<p v-else class="muted panel-closed-hint">运行诊断面板未打开；从侧栏重新进入「运行诊断」即可恢复。',
    // 诊断页脚注：容器 .diagnostics-foot p 已收口（11px、margin 0）。
    '<p class="muted">可使用侧栏「退出应用」结束本次使用，或「撤回授权」清空当前展示与草稿；撤权后不能在此重新授权。',
  ];
  assert.deepEqual([...remaining].sort(), [...controlled].sort());
});

test('模板契约：五个作用域十五个页面、当前页状态与常驻撤权入口', () => {
  // V2-1 后：十五个页面容器在各自页面组件里（资源库三区在一个组件内按分支渲染），
  // 导航按钮与撤权入口在上下文侧栏，左轨承载伙伴切换与作用域入口。
  const viewTemplate = (rel) => {
    const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const start = source.indexOf('<template>');
    const end = source.lastIndexOf('</template>');
    assert.ok(start >= 0 && end > start, `${rel} must keep a top-level template block`);
    return source.slice(start, end);
  };
  const pageTemplates = {
    chat: viewTemplate('src/app/pages/ChatPage.vue'),
    memory: viewTemplate('src/app/pages/MemoryPage.vue'),
    appearance: viewTemplate('src/app/pages/AppearancePage.vue'),
    motion: viewTemplate('src/app/pages/MotionPage.vue'),
    ability: viewTemplate('src/app/pages/AbilityPage.vue'),
    profile: viewTemplate('src/app/pages/ProfilePage.vue'),
    library: viewTemplate('src/app/pages/LibraryPage.vue'),
    presets: viewTemplate('src/app/pages/SettingsPresetsPage.vue'),
    general: viewTemplate('src/app/pages/SettingsGeneralPage.vue'),
    privacy: viewTemplate('src/app/pages/SettingsPrivacyPage.vue'),
    hotkeys: viewTemplate('src/app/pages/SettingsHotkeysPage.vue'),
    studio: viewTemplate('src/app/pages/StudioPage.vue'),
    diagnostics: viewTemplate('src/app/pages/DiagnosticsPage.vue'),
  };
  const sidebar = viewTemplate('src/app/shell/ContextSidebar.vue');
  const rail = viewTemplate('src/app/shell/CompanionRail.vue');
  const topbar = viewTemplate('src/app/shell/TopBar.vue');
  const expectedViews = {
    chat: 'chat', memory: 'memory', appearance: 'appearance', motion: 'motion',
    ability: 'ability', profile: 'profile', presets: 'presets', general: 'general',
    privacy: 'privacy', hotkeys: 'hotkeys', studio: 'studio', diagnostics: 'diagnostics',
  };
  for (const [page, template] of Object.entries(pageTemplates)) {
    // 资源库组件内三个分区单独校验（见下），不参与单页视图断言。
    if (page === 'library') continue;
    const view = expectedViews[page];
    assert.ok(
      template.includes(`data-page-view="${view}"`),
      `missing data-page-view for ${page}`,
    );
    assert.ok(
      template.includes(`:hidden="activePage !== '${view}'"`),
      `page ${page} must toggle visibility with the committed page state`,
    );
  }
  // 资源库三个分区在同一组件内按 section 分支渲染，各自携带 data-page-view。
  for (const section of ['kb', 'skill', 'tool']) {
    assert.ok(
      pageTemplates.library.includes(`data-page-view="${section}"`),
      `library component must render data-page-view for ${section}`,
    );
    assert.ok(
      pageTemplates.library.includes(`:hidden="activePage !== '${section}'"`),
      `library section ${section} must toggle visibility with the committed page state`,
    );
  }
  assert.ok(sidebar.includes(':data-page="page"'), 'nav buttons must carry data-page');
  assert.ok(sidebar.includes(`:aria-current="activePage === page ? 'page' : undefined"`),
    'nav buttons must expose aria-current');
  assert.ok(sidebar.includes('SCOPE_PAGES[activeScope]'), 'sidebar must render the active scope pages');
  assert.ok(pageTemplates.chat.includes('aria-labelledby="page-chat-title"'), 'pages need accessible names');
  const aside = sidebar.slice(sidebar.indexOf('<aside'), sidebar.indexOf('</aside>'));
  assert.ok(aside.includes('data-testid="revoke-authorization"'), '撤权入口必须在始终可见的侧栏');
  assert.ok(aside.includes('@click="requestRevoke"'), '全局按钮必须进入正式撤权确认链');
  // 左轨：伙伴切换、新建入口与四个作用域入口（作用域清单在脚本段，按钮以 :data-scope 绑定渲染）。
  assert.ok(rail.includes("@click=\"emit('switchBuddy', buddy.id)\""), 'rail buddy buttons must switch buddies');
  assert.ok(rail.includes('data-testid="rail-create-buddy"'), 'rail must expose the create-buddy entry');
  assert.ok(rail.includes(':data-scope="scope.id"'), 'rail scope buttons must carry data-scope');
  const railSource = fs.readFileSync(path.join(__dirname, '../src/app/shell/CompanionRail.vue'), 'utf8');
  for (const scope of ['library', 'studio', 'settings', 'diag']) {
    assert.ok(
      railSource.includes(`{ id: '${scope}'`),
      `rail must expose the ${scope} scope entry`,
    );
  }
  // 顶栏：页面标题、外传状态胶囊、命令面板入口与窗口按钮。
  assert.ok(topbar.includes('data-testid="trust-chip"'), 'topbar must expose the external-transmission chip');
  assert.ok(topbar.includes('data-testid="open-palette"'), 'topbar must expose the command palette entry');
  assert.ok(topbar.includes('data-testid="quit-application"'), 'topbar must expose the quit entry');
});

test('视觉对齐契约：宽屏断点与上下文侧栏参数、表单焦点环', () => {
  const styles = fs.readFileSync(path.join(__dirname, '../src/app/main-view.css'), 'utf8');
  assert.ok(styles.includes('@media (min-width: 1400px)'), '必须提供 ≥1400px 宽屏断点');
  // 页内会话栏已按 v2 预览移入上下文侧栏；宽屏加宽断言等价迁移到侧栏列。
  assert.ok(
    styles.includes('grid-template-columns: 64px 264px minmax(0, 1fr)'),
    '宽屏下上下文侧栏（会话列表所在列）应加宽到 264px',
  );
  assert.ok(styles.includes('padding-right: 50px'), '宽屏下内容边距按样稿加宽');

  const base = fs.readFileSync(path.join(__dirname, '../src/styles/base.css'), 'utf8');
  assert.match(base, /input:focus-visible/, '焦点环必须覆盖 input');
  assert.match(base, /select:focus-visible/, '焦点环必须覆盖 select');
});
