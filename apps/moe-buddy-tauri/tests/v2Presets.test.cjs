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
const { loadPageRegistry } = require('./pageRegistry.cjs');

// 设置页与能力页回归。应用级连接接入（C1/C2）后：
// - 「设置 · API 预设」承载连接目录：空目录新建、编辑、测试、保存与删除，失败保留输入；
// - 「伙伴 · 能力」用连接用途表单（连接 + 模型 + 参数 + 人设 + 许可）绑定连接，
//   尚未改用连接的伙伴保留历史内联表单（configure_model 单次原子提交）；
// - 「对话」页把当前连接与连接测试结论放在消息流之外，测试不生成伙伴回复；
// - 三条不变量沿用：换目标许可失效、配置 Key 不等于允许外传、Key 不回显。
// 与既有源码契约测试同一口径：模板做契约断言，脚本级行为在真实 MainView 脚本中执行。

const appRoot = path.join(__dirname, '..');
const registry = loadPageRegistry();
const { credentialStatusText } = require('../.test-build/projection.js');
const { parseSnapshot } = require('../.test-build/snapshot.js');

function viewSource(rel) {
  return fs.readFileSync(path.join(appRoot, rel), 'utf8');
}

function viewTemplate(rel) {
  const source = viewSource(rel);
  const start = source.indexOf('<template>');
  const end = source.lastIndexOf('</template>');
  assert.ok(start >= 0 && end > start, `${rel} must keep a top-level template block`);
  return source.slice(start, end);
}

/** 截取 MainView 中某个页面组件的标签片段，用于校验编排层接线。 */
function pageTag(source, tagName) {
  const start = source.indexOf(`<${tagName}`);
  assert.ok(start >= 0, `MainView 必须挂载 ${tagName}`);
  const end = source.indexOf('/>', start);
  return source.slice(start, end);
}

/** 取出带指定 data-testid 的那个开始标签，用于校验同一元素上的角色与事件。 */
function elementTag(template, testId) {
  const at = template.indexOf(`data-testid="${testId}"`);
  assert.ok(at >= 0, `模板必须包含 data-testid="${testId}"`);
  const start = template.lastIndexOf('<', at);
  const end = template.indexOf('>', at);
  return template.slice(start, end + 1);
}

function component() {
  const sourcePath = path.join(appRoot, 'src/app/MainView.vue');
  const script = transpiledMainViewScript(`
    module.exports.probe = {
      applyResponse, requestPage, selectPreset, applyModelSettings,
      activePage, activePanel, modelForm, modelSettings, activePreset,
      modelApplyNotice, panelNotice, panelBusy,
      externalTransmissionAllowed, usageEditorMode,
      get snapshotRevision() { return snapshot.value === null ? null : snapshot.value.revision; },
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

const MODELS = [
  {
    id: 'preset-local',
    label: '本地回环',
    provider: 'openai_compatible',
    model: 'local-model',
    endpoint: 'http://127.0.0.1:9/v1/chat/completions',
  },
  {
    id: 'preset-cloud',
    label: '云端主力',
    provider: 'openai_compatible',
    model: 'cloud-model',
    endpoint: 'https://example.invalid/v1/chat/completions',
  },
];

function modelSettings(overrides = {}) {
  return {
    endpoint: MODELS[0].endpoint,
    model: MODELS[0].model,
    persona: '伙伴 A 的合成人设',
    allowTransmission: true,
    hasApiKey: true,
    ...overrides,
  };
}

function makeSnapshot(revision, overrides = {}) {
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
    chatDraft: { revision: 1, discard: null, sessions: [] },
    activePreset: MODELS[0].id,
    externalTransmissionAllowed: true,
    presets: MODELS,
    memories: [],
    diagnostics: [],
    notice: null,
    modelSettings: modelSettings(),
    persistenceEnabled: true,
    connectionsRevision: 1,
    connections: [],
    chatUsage: null,
    connectionTest: null,
    activeBuddyId: 'buddy-a',
    buddiesRevision: 2,
    activeBuddyPersona: '伙伴 A 的合成人设',
    buddyCommit: null,
    buddies: [
      { id: 'buddy-a', label: '阿伴', profileRevision: 1, personaRevision: 1, modelRevision: 1 },
      { id: 'buddy-b', label: '小满', profileRevision: 1, personaRevision: 1, modelRevision: 1 },
    ],
    activeSessionId: 'sess-1',
    sessionsRevision: 3,
    sessions: [{ id: 'sess-1', label: '日常', archived: false, status: 'ready' }],
    sessionIsolationAllowed: false,
    ...overrides,
  };
}

const success = (revision, overrides = {}) => ({ snapshot: makeSnapshot(revision, overrides), error: null });

async function booted() {
  const instance = component();
  instance.api.applyResponse({ snapshot: makeSnapshot(1), error: null }, 'load');
  await instance.flush();
  assert.equal(instance.api.activePage.value, 'chat');
  return instance;
}

async function openAbility(instance) {
  instance.api.requestPage('ability');
  assert.equal(instance.dispatches.length, 1, '进入能力页必须先打开 presets 面板');
  assert.equal(instance.dispatches[0].command.kind, 'open_panel');
  instance.reply(0, success(2));
  await instance.flush();
  assert.equal(instance.api.activePage.value, 'ability');
  assert.equal(instance.api.activePanel.value, 'presets');
}

test('设置 › API 预设承载连接目录：空目录新建、编辑、测试与删除，失败保留输入', () => {
  const template = viewTemplate('src/app/pages/SettingsPresetsPage.vue');
  const source = viewSource('src/app/pages/SettingsPresetsPage.vue');

  // 空目录与新建入口：目录始终可见，切换编辑对象时各自的草稿保留。
  assert.ok(
    template.includes('data-testid="connections-empty"') && template.includes('还没有连接'),
    '空目录必须给出明确的空态，而不是示例数据',
  );
  assert.equal(
    (template.match(/data-testid="connection-create"/g) ?? []).length,
    1,
    '新建入口只有一个，工具栏常驻',
  );
  assert.ok(
    template.includes('data-testid="connection-draft-pill"') && template.includes('有未保存修改'),
    '切换编辑对象后，留有草稿的连接必须有可见标记',
  );
  assert.ok(
    elementTag(template, 'connection-affected').includes('data-testid="connection-affected"') &&
      template.includes('保存后受影响的伙伴'),
    '编辑共用连接时必须列出受影响的伙伴',
  );
  assert.ok(
    template.includes('连接测试只发送一条固定的短消息'),
    '必须说明连接测试发送的内容',
  );
  // 编辑器：一条表单一个提交入口，失败原因紧挨表单。
  assert.equal(
    (template.match(/@submit\.prevent="\$emit\('save'\)"/g) ?? []).length,
    1,
    '连接编辑器只允许一个提交入口',
  );
  for (const binding of [
    'v-model="connectionForm.name"',
    'v-model="connectionForm.protocol"',
    'v-model="connectionForm.endpoint"',
    'v-model="connectionForm.endpointKind"',
    'v-model="connectionForm.apiKeyInput"',
  ]) {
    assert.ok(template.includes(binding), `连接编辑器必须包含 ${binding}`);
  }
  assert.ok(
    /v-model="connectionForm\.apiKeyInput"[\s\S]{0,200}type="password"/.test(template),
    '连接的 API Key 必须是密码框输入',
  );
  assert.ok(template.includes('保存连接'), '必须提供「保存连接」提交按钮');
  assert.ok(
    elementTag(template, 'connection-error').includes('role="alert"'),
    '保存被拒绝的原因必须在表单处可见',
  );
  // 测试由用户显式触发；结论单独显示并带有状态文字。
  assert.ok(
    template.includes('@click="$emit(\'test\', row.connection)"') && template.includes('测试连接'),
    '每条连接都要有显式的测试入口',
  );
  assert.ok(
    elementTag(template, 'connection-test-result').includes('role="status"'),
    '测试结论必须以状态条呈现',
  );
  assert.ok(
    template.includes('{{ row.test.message }}') && template.includes('connectionTestLabel(row.test.status)'),
    '测试结论的文字来自宿主给出的说明与状态标签',
  );
  // 删除需二次确认；引用伙伴来自宿主目录的 usedBy。
  assert.ok(template.includes('data-testid="connection-delete-confirm"'), '删除必须经二次确认');
  assert.ok(
    template.includes('row.connection.usedBy') && template.includes('使用这条连接的伙伴'),
    '引用这条连接的伙伴必须来自宿主目录',
  );
  assert.ok(
    template.includes('{{ connectionCredentialText(row.connection.hasApiKey) }}'),
    'Key 状态只走只读投影文案，不得回显凭据',
  );

  // 反向断言：设置页不承载伙伴的模型配置编辑。
  for (const banned of ['v-model="modelForm.', '@submit.prevent="applyModelSettings"', '应用配置', '放弃修改']) {
    assert.ok(!template.includes(banned), `设置页不得出现伙伴配置编辑「${banned}」`);
  }
  assert.ok(!source.includes('dispatchPrototype'), '页面只做呈现与事件转发，不得直接派发 IPC');
  assert.ok(!source.includes('platform/tauri'), '页面不得引入平台 IPC 模块');

  // 编排层接线：编辑 props 只接能力页，设置页只收连接目录与连接草稿。
  const main = viewSource('src/app/MainView.vue');
  const presetsTag = pageTag(main, 'SettingsPresetsPage');
  assert.ok(presetsTag.includes(':connections="connections"'), '设置页必须收到连接目录');
  assert.ok(presetsTag.includes(':connection-form="connectionForm"'), '设置页必须收到连接编辑草稿');
  assert.ok(presetsTag.includes(':connection-test="connectionTest"'), '设置页必须收到连接测试结论');
  assert.ok(presetsTag.includes(':has-draft="hasConnectionDraft"'), '设置页必须能标出留有草稿的连接');
  assert.ok(presetsTag.includes('@save="saveConnection"'), '保存必须接回连接目录编排');
  assert.ok(presetsTag.includes('@test="testSavedConnection"'), '测试必须接回显式触发的连接测试');
  assert.ok(!presetsTag.includes(':model-form='), '设置页不得接收伙伴模型配置的编辑绑定');
});

test('伙伴 › 能力：连接用途表单绑定连接并独立保存模型与参数；历史内联表单保留', () => {
  const template = viewTemplate('src/app/pages/AbilityPage.vue');
  const main = viewSource('src/app/MainView.vue');

  // 连接用途表单：一条原子提交，连接版本在选中那一刻捕获。
  assert.ok(
    template.includes('data-testid="usage-form"') &&
      (template.match(/@submit\.prevent="\$emit\('applyUsage'\)"/g) ?? []).length === 1,
    '连接用途表单只允许一个提交入口',
  );
  assert.ok(
    template.includes('data-testid="usage-connection-select"') &&
      template.includes('@change="onUsageConnectionSelect"'),
    '连接选择必须在 change 时捕获版本，不能用 v-model 跟随目录',
  );
  assert.ok(!template.includes('v-model="usageForm.connectionId"'), '连接不得双向绑定，否则会悄悄跟随目录更新');
  assert.ok(!template.includes('expectedConnectionVersion'), '连接版本不在模板里读取或改写');
  assert.ok(template.includes('data-testid="usage-model"') && template.includes(':value="usageForm.model"'));
  assert.ok(
    template.includes('v-for="(draft, index) in usageForm.parameters"'),
    '参数逐项编辑，取值来自允许集合',
  );
  assert.ok(template.includes('保存用途'), '必须提供「保存用途」提交按钮');
  // 连接在选中之后被更新：如实提示并要求用户显式重新选择。
  assert.ok(
    template.includes('data-testid="usage-connection-stale"') &&
      template.includes('@click="$emit(\'reselectUsageConnection\')"') &&
      template.includes('按当前连接重新选择'),
    '所选连接过期时必须提示并给出显式的重新选择',
  );
  assert.ok(
    elementTag(template, 'usage-error').includes('role="alert"'),
    '绑定被拒绝的原因必须在表单处可见',
  );
  // 用途里不出现任何 Key 输入：凭据归连接所有。
  assert.ok(!template.includes('v-model="usageForm.apiKeyInput"'), '用途表单不得持有 Key 字段');
  // 复制粘贴与测试入口。
  for (const testId of ['usage-paste', 'usage-copy', 'usage-test', 'usage-test-result']) {
    assert.ok(template.includes(`data-testid="${testId}"`), `能力页必须提供 ${testId}`);
  }
  // 草稿在测试之后改过：旧结论另起一条「上一次测试」，写明测试时的模型与参数，
  // 并与当前草稿的结论互斥——不能让旧回执看起来像当前草稿已通过。
  assert.ok(template.includes('data-testid="usage-test-previous"'), '能力页必须提供 usage-test-previous');
  assert.ok(elementTag(template, 'usage-test-previous').includes('role="status"'));
  assert.ok(template.includes('v-else-if="usagePreviousTest !== null"'), '上一次测试与当前结论互斥');
  const previousBlock = template.slice(
    template.indexOf('data-testid="usage-test-previous"'),
    template.indexOf('data-testid="usage-paste"'),
  );
  assert.ok(previousBlock.includes('上一次测试'), '必须标明是上一次测试');
  assert.ok(
    previousBlock.includes('usagePreviousTest.model') && previousBlock.includes('previousParametersText'),
    '必须写明测试时的模型与参数',
  );
  assert.ok(previousBlock.includes('不代表当前草稿已通过'), '必须说明这份结论不代表当前草稿已通过');
  // 许可是 .consent 内的 switch；连接没有可用 Key 时不能启用。
  assert.ok(
    template.includes('data-testid="consent-transmission-usage"') &&
      template.includes(':disabled="!canMutate || !transmissionAvailable"'),
    '用途的发送许可以连接有可用 Key 为前提',
  );

  // 历史内联表单：V2-3 的既有形态原样保留。
  assert.ok(template.includes('data-testid="inline-form"'), '内联端点表单必须保留');
  assert.ok(
    template.includes('绑定的 API 预设') && template.includes('ability-preset-select'),
    '能力页必须保留预设绑定 select',
  );
  assert.ok(template.includes('v-model="modelForm.endpoint"'), '端点必须在内联表单编辑');
  assert.ok(template.includes('v-model="modelForm.model"'), '模型必须在内联表单编辑');
  assert.ok(template.includes('v-model="modelForm.persona"'), '人设必须留在能力页表单');
  assert.ok(
    template.includes('v-model="modelForm.apiKeyInput"') && template.includes('type="password"'),
    'API Key 必须是内联表单的密码框输入',
  );
  assert.equal(
    (template.match(/@submit\.prevent="applyModelSettings"/g) ?? []).length,
    1,
    '内联表单同样只允许一个提交入口',
  );
  assert.ok(template.includes('应用配置'), '必须保留既有「应用配置」提交按钮');
  assert.equal(
    (template.match(/data-testid="consent-transmission"/g) ?? []).length,
    1,
    '内联表单的外传许可开关 ID 保持唯一',
  );
  assert.ok(!template.includes('v-model="modelForm.type"'), '不得为不存在的命令字段伪造编辑状态');
  // 内联表单的保存提示与“Key 需重新确认”提示必须留在表单内，不能随页面重排丢失。
  const inlineForm = template.slice(template.indexOf('data-testid="inline-form"'));
  assert.ok(inlineForm.includes('{{ modelChangeHint }}'), '内联表单必须渲染连接变化提示');
  assert.ok(inlineForm.includes('{{ modelApplyNotice }}'), '内联表单必须渲染保存结果提示');

  // 编排层接线。
  const abilityTag = pageTag(main, 'AbilityPage');
  assert.ok(abilityTag.includes(':model-form="modelForm"'), '能力页必须持有内联原子表单');
  assert.ok(abilityTag.includes('@apply-model-settings="applyModelSettings"'), '内联提交必须接回既有保存编排');
  assert.ok(abilityTag.includes('@select-preset="selectPreset"'), '能力页必须保留预设绑定选择');
  assert.ok(abilityTag.includes(':usage-form="usageForm"'), '能力页必须收到连接用途草稿');
  assert.ok(abilityTag.includes(':usage-previous-test="usagePreviousTest"'), '能力页必须收到上一次测试');
  assert.ok(abilityTag.includes('@apply-usage="applyChatUsage"'), '用途提交必须接回绑定编排');
  assert.ok(abilityTag.includes('@select-usage-connection="selectUsageConnection"'), '连接选择必须接回版本捕获');
  assert.ok(abilityTag.includes('@reselect-usage-connection="reselectUsageConnection"'));
});

test('档案页人设只读并附「在能力页修改」入口，不迁移人设编辑', () => {
  const template = viewTemplate('src/app/pages/ProfilePage.vue');
  assert.ok(template.includes('profile-persona'), '档案页必须只读展示人设');
  assert.ok(template.includes('在能力页修改'), '档案页必须提供「在能力页修改」入口');
  assert.ok(
    template.includes('@click="requestPage(\'ability\')"'),
    '入口必须走前端页导航到能力页',
  );
  for (const banned of ['v-model="modelForm.persona"', 'type="password"', '应用配置']) {
    assert.ok(!template.includes(banned), `档案页不得保留编辑控件「${banned}」`);
  }
  const main = viewSource('src/app/MainView.vue');
  assert.ok(pageTag(main, 'ProfilePage').includes(':persona="activeBuddyPersona"'), '档案页人设来源不变');
});

test('对话页：当前连接与连接测试结论在消息流之外，测试不生成伙伴回复', () => {
  const template = viewTemplate('src/app/pages/ChatPage.vue');
  const marker = template.indexOf('<!-- 连接状态与测试结论独立于消息流');
  assert.ok(marker > 0, '消息流之后必须紧接独立的连接状态区');
  const messagesBlock = template.slice(0, marker);
  assert.ok(
    !messagesBlock.includes('boundUsageTest') && !messagesBlock.includes('boundUsage'),
    '连接状态与测试结论不得进入消息流',
  );
  const statusBlock = template.slice(marker);
  assert.ok(statusBlock.includes('data-testid="chat-usage"'), '必须展示当前已绑定的连接、模型与参数');
  assert.ok(statusBlock.includes('boundUsage.parametersText'), '参数摘要来自已保存的用途');
  assert.ok(
    statusBlock.includes('data-testid="chat-test-connection"') &&
      statusBlock.includes('@click="$emit(\'testConnection\')"'),
    '连接测试必须由用户显式触发',
  );
  assert.ok(
    elementTag(statusBlock, 'chat-connection-test').includes('role="status"'),
    '测试结论必须以独立状态条呈现，并带状态文字',
  );
  assert.ok(statusBlock.includes('boundUsageTest.message'), '结论文字来自宿主说明');

  const main = viewSource('src/app/MainView.vue');
  const chatTag = pageTag(main, 'ChatPage');
  assert.ok(chatTag.includes(':bound-usage="boundUsageSummary"'), '对话页必须收到当前用途摘要');
  assert.ok(chatTag.includes(':bound-usage-test="boundUsageTest"'), '对话页必须收到这份用途的测试结论');
  assert.ok(chatTag.includes('@test-connection="testBoundUsage"'), '测试必须接回显式触发的连接测试');
});

test('换预设后发送许可失效：select_preset 回执后许可与表单同步取消，不沿用旧许可', async () => {
  const instance = await booted();
  try {
    await openAbility(instance);
    assert.equal(instance.api.externalTransmissionAllowed.value, true);
    assert.equal(instance.api.modelForm.allowTransmission, true);
    // 未保存的人设编辑属于伙伴档案，换预设不应丢。
    instance.api.modelForm.persona = '未保存的人设草稿';

    // 切换到云端预设：只派发一条 select_preset，携带发起时捕获的伙伴上下文。
    instance.api.selectPreset(MODELS[1]);
    assert.equal(instance.dispatches.length, 2);
    assert.deepEqual({ ...instance.dispatches[1].command }, { kind: 'select_preset', id: 'preset-cloud' });
    assert.equal(instance.dispatches[1].expectation.expectedBuddyId, 'buddy-a');

    // 宿主按新预设重写连接并在目标变化时收回外传许可（src-tauri 既有语义）。
    instance.reply(
      1,
      success(3, {
        activePreset: 'preset-cloud',
        externalTransmissionAllowed: false,
        modelSettings: modelSettings({
          endpoint: MODELS[1].endpoint,
          model: MODELS[1].model,
          allowTransmission: false,
        }),
      }),
    );
    await instance.flush();
    assert.equal(instance.api.externalTransmissionAllowed.value, false, '换预设后许可必须失效');
    assert.equal(instance.api.modelForm.allowTransmission, false, '表单不得保留旧许可勾选');
    assert.equal(instance.api.modelForm.endpoint, MODELS[1].endpoint, '端点必须跟随新预设');
    assert.equal(instance.api.modelForm.model, MODELS[1].model, '模型必须跟随新预设');
    assert.equal(instance.api.modelForm.apiKeyInput, '', '密码框不得回填');
    assert.equal(instance.api.modelForm.persona, '未保存的人设草稿', '人设草稿不因换预设丢失');
    assert.match(instance.api.panelNotice.value ?? '', /已切换预设/);
    assert.match(instance.api.panelNotice.value ?? '', /发送许可已失效/);

    // 已是当前预设时重复点击不派发第二条命令。
    instance.api.selectPreset(MODELS[1]);
    assert.equal(instance.dispatches.length, 2, '当前预设不得重复派发 select_preset');
  } finally {
    instance.unmount();
  }
});

test('Key 字段不回显：状态只给布尔、快照夹带 apiKey 整份拒绝、表单提交保留既有 null 语义', async () => {
  // 1) 快照层拒绝任何夹带凭据正文的模型配置、连接或测试结论，Key 无法进入界面。
  const hostile = makeSnapshot(9, {
    modelSettings: { ...modelSettings(), apiKey: 'secret-must-not-render' },
  });
  assert.equal(parseSnapshot(hostile), null, '模型配置夹带 apiKey 的快照必须整份拒绝');
  const connection = {
    id: 'conn-a', name: 'Synthetic', protocol: 'openai-compatible', endpoint: 'https://api.example.com',
    endpointKind: 'service_root', version: 1, hasApiKey: true, usedBy: [],
  };
  assert.equal(
    parseSnapshot(makeSnapshot(9, { connections: [{ ...connection, apiKey: 'secret-must-not-render' }] })),
    null,
    '连接目录夹带 apiKey 的快照必须整份拒绝',
  );
  assert.equal(
    parseSnapshot(makeSnapshot(9, {
      connections: [connection],
      connectionTest: {
        connectionId: 'conn-a', connectionVersion: 1, model: null, status: 'passed', httpStatus: 200,
        elapsedMs: 5, message: 'ok', apiKey: 'secret-must-not-render',
      },
    })),
    null,
    '测试结论夹带 apiKey 的快照必须整份拒绝',
  );

  // 2) 非凭据视图只能投影「是否已配置」，文案不含正文。
  const statusText = credentialStatusText(modelSettings({ hasApiKey: true }));
  assert.match(statusText, /已有 API Key/);
  assert.ok(!statusText.includes('secret'), '凭据状态文案不得包含 Key 正文');

  // 3) 真实脚本：已配置 Key 时表单基线仍为空密码框，未改动配置提交 apiKey=null。
  const instance = await booted();
  try {
    assert.equal(instance.api.modelForm.apiKeyInput, '', '密码框不得回填已保存凭据');
    await openAbility(instance);
    // 端点/模型未变化时，提交不要求重新输入 Key，也不会把旧 Key 发回去。
    instance.api.modelForm.persona = '伙伴 A 的合成人设（改）';
    const applying = instance.api.applyModelSettings();
    await instance.flush();
    assert.equal(instance.dispatches.length, 2, '保存只允许一条 configure_model 原子命令');
    const command = instance.dispatches[1].command;
    assert.equal(command.kind, 'configure_model');
    assert.equal(command.apiKey, null, '未改动连接时以 null 保留既有凭据');
    assert.ok(!JSON.stringify(command).includes('secret'), '原子命令不得携带任何预制凭据');
    // 同一次保存里不得出现其他配置类命令。
    assert.deepEqual(
      instance.dispatches.slice(1).map((entry) => entry.command.kind),
      ['configure_model'],
    );
    // 收口在途保存，避免测试结束时留下悬挂的 IPC 承诺。
    instance.reply(1, {
      snapshot: null,
      error: { code: 'synthetic_rejected', message: 'synthetic rejection', disposition: 'not_executed' },
    });
    await applying;
    assert.equal(instance.api.modelForm.apiKeyInput, '', '失败也不得回填密码框');
  } finally {
    instance.unmount();
  }
});

test('能力页与设置页共用 presets 面板：往返零 IPC，原子表单草稿不丢', async () => {
  const instance = await booted();
  try {
    await openAbility(instance);
    // 尚未改用连接的伙伴默认看到应用连接表单；可显式切到内联端点。
    assert.equal(instance.api.usageEditorMode.value, 'connection');
    instance.api.modelForm.endpoint = 'https://draft.invalid/v1/chat/completions';
    instance.api.modelForm.persona = '未保存的人设草稿';

    instance.api.requestPage('presets');
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'presets');
    assert.equal(instance.dispatches.length, 1, '同面板页间切换不得 Hide/Open');
    assert.equal(instance.api.modelForm.endpoint, 'https://draft.invalid/v1/chat/completions');
    assert.equal(instance.api.modelForm.persona, '未保存的人设草稿');

    instance.api.requestPage('ability');
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'ability');
    assert.equal(instance.dispatches.length, 1, '返回能力页仍不得派发命令');
    assert.equal(instance.api.modelForm.persona, '未保存的人设草稿', '同一张原子表单草稿必须保留');

    // 页面注册表仍把两页映射到同一业务面板（信息架构不变）。
    assert.equal(registry.PAGE_PANELS.ability, 'presets');
    assert.equal(registry.PAGE_PANELS.presets, 'presets');
    assert.equal(registry.PAGE_PANELS.profile, null);
  } finally {
    instance.unmount();
  }
});
