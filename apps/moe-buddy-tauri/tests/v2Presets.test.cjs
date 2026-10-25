const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const vue = require('vue');
const {
  createModuleRequire,
  transpiledMainViewScript,
} = require('./mainViewHarness.cjs');
const { loadPageRegistry } = require('./pageRegistry.cjs');

// V2-3 API 预设下沉（方案 b，设计门已批准）回归：
// - 「设置 › API 预设」只读展示端点/模型/Key 状态/类型/高级参数与伙伴绑定；
// - 编辑集中在「伙伴 › 能力」，仍走既有 configure_model 单次原子提交；
// - 人设留在能力页表单，档案页只读并附「在能力页修改」入口；
// - 三条不变式：换端点/模型（含换预设）许可失效、配置 Key 不等于允许外传、Key 不回显。
// 与既有源码契约测试同一口径：模板做契约断言，脚本级行为在真实 MainView 脚本中执行。

const appRoot = path.join(__dirname, '..');
const registry = loadPageRegistry();
const { PRESET_ADVANCED_PARAMS_TEXT } = require('../.test-build/presetCatalog.js');
const {
  buildPresetCatalog,
  presetCredentialState,
  presetCredentialText,
  recordPresetBinding,
} = require('../.test-build/presetCatalog.js');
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

function component() {
  const sourcePath = path.join(appRoot, 'src/app/MainView.vue');
  const script = transpiledMainViewScript(`
    module.exports.probe = {
      applyResponse, requestPage, selectPreset, applyModelSettings,
      activePage, activePanel, modelForm, modelSettings, activePreset,
      presetCatalog, modelApplyNotice, panelNotice, panelBusy,
      externalTransmissionAllowed,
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
        return { version, dirty, kind };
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

test('设置 › API 预设只读：列端点/模型/Key 状态/类型/高级参数与绑定伙伴，注明连接修改暂在伙伴能力页', () => {
  const template = viewTemplate('src/app/pages/SettingsPresetsPage.vue');
  const source = viewSource('src/app/pages/SettingsPresetsPage.vue');

  // 只读形态的必备内容：只读提示、五项预设字段与伙伴绑定区。
  assert.ok(
    template.includes('data-testid="presets-readonly-notice"') &&
      template.includes('连接修改暂在伙伴能力页'),
    '设置页必须注明「连接修改暂在伙伴能力页」',
  );
  for (const label of ['类型', '端点', '模型', 'API Key', '高级参数', '绑定此预设的伙伴']) {
    assert.ok(template.includes(label), `设置页只读目录必须展示「${label}」`);
  }
  assert.ok(
    template.includes('{{ row.credentialText }}') &&
      template.includes('{{ PRESET_ADVANCED_PARAMS_TEXT }}'),
    'Key 状态与高级参数必须走只读投影文案，不得回显凭据或编造参数',
  );
  assert.ok(
    template.includes('{{ row.preset.endpoint }}') && template.includes('{{ row.preset.model }}'),
    '端点与模型必须来自宿主预设目录',
  );
  assert.ok(template.includes('{{ row.typeText }}'), '类型必须来自宿主 provider 投影');
  assert.ok(
    template.includes('binding.source === \'observed\'') &&
      template.includes('本次进程观察到'),
    '非活动伙伴的绑定必须标注为本次进程观察到的来源',
  );

  // 反向断言：设置页不得再承载编辑或派发命令。
  for (const banned of [
    'v-model="modelForm.',
    'type="password"',
    '@submit.prevent="applyModelSettings"',
    '应用配置',
    '放弃修改',
    '允许本次请求向端点发送',
  ]) {
    assert.ok(!template.includes(banned), `设置页不得保留编辑入口「${banned}」`);
  }
  assert.ok(!source.includes('dispatchPrototype'), '设置页只读，不得直接派发 IPC');
  assert.ok(!source.includes("platform/tauri"), '设置页不得引入平台 IPC 模块');

  // 编排层接线：编辑 props 只接能力页，设置页只收只读目录。
  const main = viewSource('src/app/MainView.vue');
  const presetsTag = pageTag(main, 'SettingsPresetsPage');
  assert.ok(presetsTag.includes(':preset-catalog="presetCatalog"'), '设置页必须收到只读预设目录');
  for (const banned of [':model-form=', '@apply-model-settings=', ':model-change-hint=', ':model-apply-notice=']) {
    assert.ok(!presetsTag.includes(banned), `设置页不得再接收编辑绑定「${banned}」`);
  }
  const abilityTag = pageTag(main, 'AbilityPage');
  assert.ok(abilityTag.includes(':model-form="modelForm"'), '能力页必须持有原子表单');
  assert.ok(abilityTag.includes('@apply-model-settings="applyModelSettings"'), '能力页提交必须接回既有保存编排');
  assert.ok(abilityTag.includes('@select-preset="selectPreset"'), '能力页必须保留预设绑定选择');
});

test('伙伴 › 能力承载编辑：预设绑定 + 外传许可 + 端点/模型/Key/人设原子表单', () => {
  const template = viewTemplate('src/app/pages/AbilityPage.vue');
  assert.ok(template.includes('绑定的 API 预设') && template.includes('ability-preset-select'), '能力页必须保留预设绑定 select');
  assert.ok(template.includes('v-model="modelForm.endpoint"'), '端点必须在能力页编辑');
  assert.ok(template.includes('v-model="modelForm.model"'), '模型必须在能力页编辑');
  assert.ok(template.includes('v-model="modelForm.persona"'), '人设必须留在能力页表单');
  assert.ok(
    template.includes('v-model="modelForm.apiKeyInput"') && template.includes('type="password"'),
    'API Key 必须是能力页的密码框输入',
  );
  // V2-R 整改单 1：外传许可改为 .consent + button[role=switch] 开关，仍在能力页编辑。
  assert.ok(
    template.includes('data-testid="consent-transmission"') &&
      template.includes('role="switch"') &&
      template.includes(':aria-checked="modelForm.allowTransmission"') &&
      template.includes('toggleTransmission'),
    '外传许可必须在能力页以 consent 开关编辑',
  );
  assert.equal(
    (template.match(/@submit\.prevent="applyModelSettings"/g) ?? []).length,
    1,
    '同一张原子表单只允许一个提交入口',
  );
  assert.ok(template.includes('应用配置'), '必须保留既有「应用配置」提交按钮');
  // 类型与高级参数宿主命令不接收：只读说明，不提供伪编辑控件。
  assert.ok(
    template.includes('{{ PRESET_ADVANCED_PARAMS_TEXT }}') &&
      template.includes('类型与高级参数属于预设定义，本页只读展示、不提交'),
    '类型/高级参数必须如实标注为只读项',
  );
  assert.ok(!template.includes('v-model="modelForm.type"'), '不得为不存在的命令字段伪造编辑状态');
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
    assert.deepEqual(instance.dispatches[1].command, { kind: 'select_preset', id: 'preset-cloud' });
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
  // 1) 快照层拒绝任何夹带凭据正文的模型配置，Key 无法进入界面。
  const hostile = makeSnapshot(9, {
    modelSettings: { ...modelSettings(), apiKey: 'secret-must-not-render' },
  });
  assert.equal(parseSnapshot(hostile), null, '模型配置夹带 apiKey 的快照必须整份拒绝');

  // 2) 非凭据视图只能投影「是否已配置」，文案不含正文。
  const statusText = credentialStatusText(modelSettings({ hasApiKey: true }));
  assert.match(statusText, /已有 API Key/);
  assert.ok(!statusText.includes('secret'), '凭据状态文案不得包含 Key 正文');
  assert.equal(presetCredentialText('configured'), '已配置（本次进程，不回显）');
  assert.equal(presetCredentialText('missing'), '未配置');
  assert.equal(presetCredentialText('unknown'), '绑定后提供');
  // 活动预设没有模型配置时确实没有 Key；其他预设的 Key 状态宿主不返回。
  assert.equal(presetCredentialState('p1', 'p1', null), 'missing');
  assert.equal(presetCredentialState('p1', 'p1', modelSettings({ hasApiKey: false })), 'missing');
  assert.equal(presetCredentialState('p2', 'p1', modelSettings({ hasApiKey: true })), 'unknown');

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
    // 一次性伪事务防线：同一次保存里不得出现其他配置类命令。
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

test('多伙伴绑定展示：活动伙伴以宿主为准，其他伙伴只展示本次进程观察到的绑定', async () => {
  const buddies = makeSnapshot(1).buddies;
  const observation = recordPresetBinding({}, 'buddy-b', 'preset-cloud');
  assert.deepEqual(observation, { 'buddy-b': 'preset-cloud' });
  assert.equal(
    recordPresetBinding(observation, 'buddy-b', 'preset-cloud'),
    observation,
    '同一绑定重复观察返回原对象，不制造无谓更新',
  );
  assert.equal(recordPresetBinding(observation, 'buddy-b', '  '), observation, '空值不记录');

  const catalog = buildPresetCatalog(
    MODELS,
    buddies,
    'buddy-a',
    'preset-local',
    modelSettings({ hasApiKey: true }),
    observation,
  );
  const [local, cloud] = catalog.rows;
  assert.equal(local.isActive, true);
  assert.deepEqual(
    local.boundBuddies.map((entry) => [entry.buddy.id, entry.source]),
    [['buddy-a', 'host']],
    '活动伙伴的绑定来自宿主快照',
  );
  assert.deepEqual(
    cloud.boundBuddies.map((entry) => [entry.buddy.id, entry.source]),
    [['buddy-b', 'observed']],
    '其他伙伴的绑定只能标注为本次进程观察值',
  );
  assert.equal(local.credentialState, 'configured', '活动预设显示宿主返回的 Key 状态');
  assert.equal(cloud.credentialState, 'unknown', '其他预设的 Key 状态宿主未返回，不得猜测');
  assert.equal(catalog.unobservedBuddyCount, 0);
  assert.equal(PRESET_ADVANCED_PARAMS_TEXT, '暂未提供');

  // 真实脚本：切换伙伴后本次进程观察累积，预设目录同时展示两位伙伴的绑定。
  const instance = await booted();
  try {
    assert.equal(instance.api.presetCatalog.value.rows[0].isActive, true);
    instance.api.applyResponse(
      {
        snapshot: makeSnapshot(4, {
          activeBuddyId: 'buddy-b',
          buddiesRevision: 3,
          activePreset: 'preset-cloud',
          activeBuddyPersona: '伙伴 B 的人设',
          modelSettings: modelSettings({
            endpoint: MODELS[1].endpoint,
            model: MODELS[1].model,
            persona: '伙伴 B 的人设',
            allowTransmission: false,
          }),
          externalTransmissionAllowed: false,
        }),
        error: null,
      },
      'switch_buddy',
    );
    await instance.flush();
    const rows = instance.api.presetCatalog.value.rows;
    assert.deepEqual(
      rows.map((row) => ({
        id: row.preset.id,
        bound: row.boundBuddies.map((entry) => [entry.buddy.id, entry.source]),
      })),
      [
        { id: 'preset-local', bound: [['buddy-a', 'observed']] },
        { id: 'preset-cloud', bound: [['buddy-b', 'host']] },
      ],
      '预设目录必须展示多伙伴绑定，并区分宿主权威与本次进程观察值',
    );
  } finally {
    instance.unmount();
  }
});

test('能力页与设置页共用 presets 面板：往返零 IPC，原子表单草稿不丢', async () => {
  const instance = await booted();
  try {
    await openAbility(instance);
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
