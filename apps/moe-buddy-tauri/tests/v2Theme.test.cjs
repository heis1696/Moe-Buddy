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

// V2-4 回归：伙伴主题作用域（.themed 容器跟随当前伙伴、撤权清场、不触碰
// :root）、主题代码校验门、伙伴提议 diff 卡片夹具与动作页片段网格/命令。
// 与既有组件回归同一口径：真实 <script setup> 在 VM 内执行，模板做契约断言。

const appRoot = path.join(__dirname, '..');

function sourceOf(rel) {
  return fs.readFileSync(path.join(appRoot, rel), 'utf8');
}

function scriptOf(rel) {
  const source = sourceOf(rel);
  return source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
}

function templateOf(rel) {
  const source = sourceOf(rel);
  const start = source.indexOf('<template>');
  const end = source.lastIndexOf('</template>');
  return source.slice(start, end);
}

function baseThemeOverrides(overrides = {}) {
  return {
    color: { mode: 'manual', hue: 280, chroma: 0.9 },
    ...overrides,
  };
}

function buddyTheme(overrides = {}) {
  return {
    $schema: 'moe-buddy/theme@1',
    name: '合成伙伴 的主题',
    color: { mode: 'auto', hue: 150, chroma: 1 },
    shape: { radius: 14, density: 'comfortable' },
    bubble: { tail: 'soft', maxRecent: 3 },
    osd: { header: ['name', 'preset', 'status', 'paused'] },
    ...overrides,
  };
}

/** 页面组件装载器：真实 <script setup> + 受控 props/emits；生命周期显式触发。 */
function mountPage(rel, props, options = {}) {
  const emits = [];
  const mounted = [];
  const beforeUnmount = [];
  const script = ts.transpileModule(scriptOf(rel) + `
    module.exports.probe = { ${options.probe} };
  `, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const documentElement = { dataset: {} };
  const scope = vue.effectScope();
  const exported = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    setTimeout,
    clearTimeout,
    document: {
      documentElement,
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => null,
      }),
    },
    Image: class {
      set src(value) {
        if (typeof options.imageLoader === 'function') options.imageLoader(value, this);
      }
      onload = null;
      onerror = null;
    },
    FileReader: class {
      onload = null;
      onerror = null;
      readAsDataURL() {
        if (typeof options.fileReader === 'function') this.result = options.fileReader();
      }
      text() {
        return Promise.reject(new Error('not used'));
      }
    },
    Blob: class {},
    URL: { createObjectURL: () => 'blob:synthetic', revokeObjectURL() {} },
  };
  context.defineProps = () => props;
  context.defineEmits = () => (event, payload) => emits.push({ event, payload });
  context.defineModel = () => vue.ref();
  context.require = createModuleRequire({
    contextGlobals: context,
    vueModule: {
      ...vue,
      onMounted: (callback) => mounted.push(callback),
      onBeforeUnmount: (callback) => beforeUnmount.push(callback),
    },
    tauri: options.tauri ?? {
      requestMaterialState: () => Promise.reject(new Error('not used')),
      dispatchMaterialCommand: () => Promise.reject(new Error('not used')),
      listenMaterialEvents: () => Promise.resolve(() => {}),
    },
  });
  scope.run(() => vm.runInNewContext(script, context, { filename: path.join(appRoot, rel) }));
  return {
    api: exported.exports.probe,
    emits,
    documentElement,
    async flush() {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
    mount() {
      for (const callback of mounted) callback();
    },
    unmount() {
      for (const callback of beforeUnmount) callback();
      scope.stop();
    },
  };
}

/** ---- MainView 伙伴主题作用域 ---- */
function mainComponent() {
  const script = transpiledMainViewScript(`
    module.exports.probe = {
      applyResponse, requestPage,
      activePage, activePanel,
      activeBuddyTheme, themeVars, themeBlockReason, themeProposal, applyBuddyTheme,
      onRailSwitchBuddy,
      get pageNavigating() { return link.pageNavigating; },
      get documentTheme() { return document.documentElement.dataset.theme ?? null; },
      get documentStyle() { return document.documentElement.style ?? null; },
    };
  `);
  const dispatches = [];
  const beforeUnmount = [];
  const documentElement = { dataset: {}, style: {} };
  const scope = vue.effectScope();
  const exported = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    setTimeout,
    clearTimeout,
    document: { documentElement, getElementById: () => null },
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
      listenMainNavigateEvents: async () => () => {},
      listenBubbleOpeningEvents: async () => () => {},
      requestSnapshot: async () => ({ snapshot: null, error: null }),
    },
  });
  scope.run(() => vm.runInNewContext(script, context, { filename: path.join(appRoot, 'src/app/MainView.vue') }));
  return {
    api: exported.exports.probe,
    dispatches,
    documentElement,
    async flush() {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
    unmount() {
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
    presets: [], memories: [], diagnostics: [], notice: null,
    modelSettings: null, persistenceEnabled: true, connectionsRevision: 1, connections: [], chatUsage: null, connectionTest: null,
    activeBuddyId: 'buddy-a', buddiesRevision: 2,
    activeBuddyPersona: '伙伴 A 的合成人设',
    buddyCommit: null,
    buddies: [
      { id: 'buddy-a', label: '阿伴', profileRevision: 1, personaRevision: 1, modelRevision: 1 },
      { id: 'buddy-b', label: '小栗', profileRevision: 3, personaRevision: 2, modelRevision: 1 },
    ],
    activeSessionId: 'sess-1', sessionsRevision: 3,
    sessions: [{ id: 'sess-1', label: '日常', archived: false, status: 'ready' }],
    sessionIsolationAllowed: false,
    ...overrides,
  };
}

async function bootedMain() {
  const instance = mainComponent();
  instance.api.applyResponse({ snapshot: makeSnapshot(1), error: null }, 'load');
  await instance.flush();
  return instance;
}

test('主题作用域：主窗根节点跟随当前伙伴，--h/--cm 只注入 .themed 容器', async () => {
  const instance = await bootedMain();
  const custom = buddyTheme(baseThemeOverrides());
  instance.api.applyBuddyTheme(custom);
  assert.deepEqual(instance.api.themeVars.value, { '--h': '280', '--cm': '0.9' });
  assert.equal(instance.api.activeBuddyTheme.value.color.hue, 280);
  // 全局 :root 不被触碰：html 元素上没有 --h/--cm，只有深浅色 data-theme。
  assert.equal(instance.documentElement.style['--h'], undefined);
  assert.equal(instance.documentElement.style['--cm'], undefined);
  assert.ok(!('--h' in instance.documentElement.dataset));
  instance.unmount();
});

test('主题作用域：未编辑的伙伴拿到稳定的默认主题，编辑按伙伴隔离', async () => {
  const instance = await bootedMain();
  const custom = buddyTheme(baseThemeOverrides({ color: { mode: 'manual', hue: 42, chroma: 1.1 } }));
  instance.api.applyBuddyTheme(custom);
  assert.equal(instance.api.activeBuddyTheme.value.color.hue, 42);

  // 切到 buddy-b：没有编辑过的伙伴拿到派生默认主题，不继承 buddy-a 的编辑。
  instance.api.applyResponse({ snapshot: makeSnapshot(2, { activeBuddyId: 'buddy-b' }), error: null }, 'load');
  await instance.flush();
  assert.equal(instance.api.activeBuddyTheme.value.color.hue, instance.api.activeBuddyTheme.value.color.hue);
  assert.notEqual(instance.api.activeBuddyTheme.value.color.hue, 42);
  assert.equal(instance.api.activeBuddyTheme.value.color.mode, 'auto');

  // 切回 buddy-a：会话级主题仍在。
  instance.api.applyResponse({ snapshot: makeSnapshot(3, { activeBuddyId: 'buddy-a', buddiesRevision: 3 }), error: null }, 'load');
  await instance.flush();
  assert.equal(instance.api.activeBuddyTheme.value.color.hue, 42);
  assert.deepEqual(Object.keys(instance.api.themeVars.value).sort(), ['--cm', '--h']);
  instance.unmount();
});

test('主题作用域：撤权清空伙伴主题并退回中性缺省，不再提供编辑', async () => {
  const instance = await bootedMain();
  instance.api.applyBuddyTheme(buddyTheme(baseThemeOverrides()));
  assert.equal(instance.api.themeVars.value['--h'], '280');
  instance.api.applyResponse({ snapshot: makeSnapshot(4, { revoked: true }), error: null }, 'load');
  await instance.flush();
  assert.equal(instance.api.themeVars.value['--h'], undefined);
  assert.equal(instance.api.activeBuddyTheme.value, null);
  assert.match(instance.api.themeBlockReason.value, /撤回/);
  // 撤权后编辑请求被编排层拒绝。
  instance.api.applyBuddyTheme(buddyTheme(baseThemeOverrides()));
  assert.equal(instance.api.themeVars.value['--h'], undefined);
  instance.unmount();
});

test('主题作用域：左轨点击当前伙伴头像返回伙伴作用域，纯呈现页导航', async () => {
  const instance = await bootedMain();
  // 进入设置作用域（API 预设页）。
  instance.api.requestPage('presets');
  await instance.flush();
  const openIndex = instance.dispatches.findIndex((entry) => entry.command.kind === 'open_panel');
  assert.ok(openIndex >= 0, 'entering presets must open the panel through the existing receipt flow');
  instance.dispatches[openIndex].resolve({
    snapshot: makeSnapshot(5, { activeBuddyId: 'buddy-a' }),
    error: null,
  });
  await instance.flush();
  assert.equal(instance.api.activePage.value, 'presets');

  // 点击当前伙伴头像：返回伙伴作用域聊天页，而不是重复派发 switch_buddy。
  const dispatchesBefore = instance.dispatches.length;
  instance.api.onRailSwitchBuddy('buddy-a');
  await instance.flush();
  assert.ok(
    instance.dispatches.length > dispatchesBefore,
    'navigation reuses the panel receipt flow',
  );
  const closeIndex = instance.dispatches.findIndex((entry) => entry.command.kind === 'hide_panel');
  assert.ok(closeIndex >= 0, 'leaving presets hides the panel');
  instance.dispatches[closeIndex].resolve({
    snapshot: makeSnapshot(6, { activeBuddyId: 'buddy-a' }),
    error: null,
  });
  await instance.flush();
  assert.equal(instance.api.activePage.value, 'chat');
  assert.equal(
    instance.dispatches.every((entry) => entry.command.kind !== 'switch_buddy'),
    true,
    'clicking the active buddy must not re-dispatch switch_buddy',
  );
  // 点击其他伙伴仍是正常切换命令。
  instance.api.onRailSwitchBuddy('buddy-b');
  await instance.flush();
  assert.ok(
    instance.dispatches.some((entry) => entry.command.kind === 'switch_buddy'),
    'clicking another buddy dispatches switch_buddy',
  );
  instance.unmount();
});

test('主题作用域：模板契约——.themed 挂在主窗根节点，令牌过渡遵守 reduced-motion', () => {
  const mainTemplate = templateOf('src/app/MainView.vue');
  assert.match(mainTemplate, /class="main-view themed"/, '主窗根节点必须是 .themed 容器');
  assert.match(mainTemplate, /:style="themeVars"/, '主题自定义属性必须绑定在根节点');
  const tokens = sourceOf('src/styles/tokens.css');
  assert.match(tokens, /@property --h/, 'tokens 必须注册 --h 才能平滑过渡');
  assert.match(tokens, /transition: --h/, '切换伙伴时 --h 平滑过渡');
  const base = sourceOf('src/styles/base.css');
  assert.match(base, /prefers-reduced-motion: reduce/, '过渡必须遵守 reduced-motion');
});

/** ---- 外观与主题页 ---- */
const appearanceProps = (overrides = {}) => ({
  activePage: 'appearance',
  revoked: false,
  paused: false,
  materialContext: { expectedBuddyId: 'buddy-a', expectedBuddiesRevision: 7 },
  materialBlockReason: null,
  theme: buddyTheme(),
  themeBlockReason: null,
  buddyLabel: '阿伴',
  themeProposal: null,
  ...overrides,
});

function appearanceComponent(propsOverrides = {}, options = {}) {
  return mountPage('src/app/pages/AppearancePage.vue', appearanceProps(propsOverrides), {
    probe: `lookTab, setLookTab, themeNotice, themedImage, autoColorFromLook, sampleBuiltinLook,
      codeText, codeValidation, codeStatusText, canApplyCode, codeDirty,
      applyCode, resetCode, exportThemeFile, importThemeFile, onCodeInput, previewVars`,
    ...options,
  });
}

test('外观页：三个 Tab 切换是页面内呈现状态，形象面板在非形象 Tab 不接受拖放', () => {
  const instance = appearanceComponent();
  assert.equal(instance.api.lookTab.value, 'art');
  instance.api.setLookTab('theme');
  assert.equal(instance.api.lookTab.value, 'theme');
  instance.api.setLookTab('code');
  assert.equal(instance.api.lookTab.value, 'code');
  instance.unmount();

  const template = templateOf('src/app/pages/AppearancePage.vue');
  assert.match(template, /data-look-tab=/, '主题 Tab 需要可寻址的 Tab 控件');
  assert.match(
    template,
    /:page-hidden="activePage !== 'appearance' \|\| lookTab !== 'art'"/,
    'MaterialPanel 在页面隐藏或离开形象 Tab 时都不得接受拖放',
  );
  assert.match(template, /data-look-panel="art"/);
  assert.match(template, /data-look-panel="theme"/);
  assert.match(template, /data-look-panel="code"/);
});

test('外观页：自动取色使用内置形象的本地渲染像素，不经 IPC', async () => {
  const instance = appearanceComponent();
  instance.mount();
  assert.equal(instance.api.autoColorFromLook(), undefined);
  await instance.flush();
  // 内置测试猫主色为暖纸色+绿围巾；取样结果应落在合法色相范围内并切到 auto。
  const emit = instance.emits.find((entry) => entry.event === 'applyTheme');
  assert.ok(emit, 'auto sampling must push a theme');
  assert.equal(emit.payload.color.mode, 'auto');
  assert.ok(emit.payload.color.hue >= 0 && emit.payload.color.hue < 360);
  assert.ok(emit.payload.color.chroma >= 0.35 && emit.payload.color.chroma <= 1.2);
  instance.unmount();
});

test('外观页：主题代码每次输入都校验，不合法时指名具体字段并禁用应用', () => {
  const instance = appearanceComponent();
  instance.api.onCodeInput({ target: { value: JSON.stringify(buddyTheme(baseThemeOverrides())) } });
  assert.equal(instance.api.codeValidation.value.ok, true);
  assert.equal(instance.api.canApplyCode.value, true);
  assert.match(instance.api.codeStatusText.value, /moe-buddy\/theme@1/);

  instance.api.onCodeInput({ target: { value: '{"$schema":"moe-buddy/theme@1","name":"x","color":{"mode":"manual","hue":999,"chroma":1},"shape":{"radius":14,"density":"comfortable"},"bubble":{"tail":"soft","maxRecent":3},"osd":{"header":[]}}' } });
  assert.equal(instance.api.codeValidation.value.ok, false);
  assert.equal(instance.api.codeValidation.value.field, 'color.hue');
  assert.match(instance.api.codeStatusText.value, /color\.hue/);
  assert.equal(instance.api.canApplyCode.value, false, '不合法的文本必须禁用应用');

  // 未知字段同样被拒绝并指名。
  const smuggled = buddyTheme();
  smuggled.memory = '试图夹带';
  instance.api.onCodeInput({ target: { value: JSON.stringify(smuggled) } });
  assert.equal(instance.api.codeValidation.value.field, 'memory');
  assert.equal(instance.api.canApplyCode.value, false);
  instance.unmount();
});

test('外观页：应用走唯一校验器并回传主题，还原回到当前主题文档', () => {
  const instance = appearanceComponent();
  const next = buddyTheme(baseThemeOverrides({ color: { mode: 'manual', hue: 15, chroma: 0.6 } }));
  instance.api.onCodeInput({ target: { value: JSON.stringify(next) } });
  instance.api.applyCode();
  const emit = instance.emits.find((entry) => entry.event === 'applyTheme');
  assert.ok(emit, 'valid code must be applied');
  assert.equal(emit.payload.color.hue, 15);
  // 应用成功后代码框收敛为该主题的规范文本（两空格缩进）。
  assert.equal(instance.api.codeText.value, JSON.stringify(next, null, 2));

  instance.api.onCodeInput({ target: { value: 'not json' } });
  instance.api.applyCode();
  assert.equal(instance.emits.filter((entry) => entry.event === 'applyTheme').length, 1, 'invalid code never applies');
  instance.api.resetCode();
  assert.equal(instance.api.codeValidation.value.ok, true);
  instance.unmount();
});

test('外观页：导出用伙伴名命名 moetheme 文件，导入同样经唯一校验器', () => {
  // Blob/URL/anchor 在 VM 内是合成桩，文件名与内容契约由源码断言收口；
  // 导入/导出的解析行为由 theme.test.cjs 的往返回归覆盖。
  const script = scriptOf('src/app/pages/AppearancePage.vue');
  assert.match(script, /anchor\.download = `\$\{label\.length > 0 \? label : '伙伴'\}\.moetheme`/, '导出文件名必须是 <伙伴名>.moetheme');
  assert.match(script, /new Blob\(\[serializeTheme\(theme\)\]/, '导出内容是当前主题的规范文本');
  assert.match(script, /validateThemeText\(text\)/, '导入文本必须经唯一校验器');
  const template = templateOf('src/app/pages/AppearancePage.vue');
  assert.match(template, /accept="\.moetheme,\.json"/, '导入只接受主题文件');
});

test('外观页：被阻止或撤权时主题编辑整体禁用', () => {
  const blocked = appearanceComponent({ themeBlockReason: '授权已撤回，主题编辑不可用。', revoked: true });
  assert.equal(blocked.api.canApplyCode.value, false);
  const emitCount = blocked.emits.length;
  blocked.mount();
  blocked.api.autoColorFromLook();
  assert.equal(blocked.emits.length, emitCount, 'blocked appearance must not push themes');
  blocked.unmount();

  const noBuddy = appearanceComponent({ theme: null, themeBlockReason: '需要当前伙伴后才能调整主题。' });
  assert.equal(noBuddy.api.canApplyCode.value, false);
  assert.match(noBuddy.api.codeStatusText.value, /等待输入|moe-buddy/);
  noBuddy.unmount();
});

/** ---- 伙伴提议 diff 卡片（夹具） ---- */
function proposalComponent() {
  return mountPage('src/app/base/ThemeProposalCard.vue', {
    buddyLabel: '阿伴',
    current: buddyTheme(),
    proposal: {
      theme: buddyTheme(baseThemeOverrides({ color: { mode: 'manual', hue: 300, chroma: 0.5 } })),
      why: '换成你喜欢的紫色',
    },
  }, {
    probe: 'lines',
  });
}

test('提议卡片：夹具提议展示 diff 并只在确认后应用，生产不渲染该卡片', () => {
  const instance = proposalComponent();
  const added = instance.api.lines.value.filter((line) => line.kind === 'a');
  const removed = instance.api.lines.value.filter((line) => line.kind === 'b');
  assert.deepEqual(
    added.map((line) => line.path).sort(),
    ['color.chroma', 'color.hue', 'color.mode'],
  );
  assert.equal(removed.length, added.length);

  const template = templateOf('src/app/base/ThemeProposalCard.vue');
  assert.match(template, /data-testid="theme-proposal-accept"/);
  assert.match(template, /data-testid="theme-proposal-reject"/);
  assert.ok(!template.includes('改改'), '生产不得提供发起提议的按钮');

  const mainSource = sourceOf('src/app/MainView.vue');
  assert.match(mainSource, /const themeProposal = ref<ThemeProposalPayload \| null>\(null\)/, '生产恒不渲染提议');
  instance.unmount();
});

/** ---- 动作页 ---- */
function materialState(overrides = {}) {
  return {
    revision: 3,
    resourceGeneration: 1,
    playbackGeneration: 1,
    source: 'builtin',
    pack: null,
    actions: [
      { id: 'idle', label: '待机' },
      { id: 'happy', label: '开心' },
    ],
    actionId: 'idle',
    status: 'playing',
    loading: false,
    decodedBytes: 0,
    frameCount: 4,
    error: null,
    ...overrides,
  };
}

function motionComponent(stateReply = materialState(), overrides = {}) {
  const stateRequests = [];
  const commandCalls = [];
  let materialHandler = () => {};
  const instance = mountPage('src/app/pages/MotionPage.vue', {
    activePage: 'motion',
    materialContext: { expectedBuddyId: 'buddy-a', expectedBuddiesRevision: 7 },
    materialBlockReason: null,
    ...overrides,
  }, {
    probe: `material, selectedActionId, notice, commandBusy, actions, playingAction,
      canPlay, canPause, canStop, recoveryLocked, packLine, countLine,
      selectAction, playSelected, pausePlayback, stopPlayback, refreshState`,
    tauri: {
      requestMaterialState: () => new Promise((resolve, reject) => stateRequests.push({ resolve, reject })),
      dispatchMaterialCommand: (command, expectation) =>
        new Promise((resolve, reject) => commandCalls.push({ command, expectation, resolve, reject })),
      listenMaterialEvents: async (handler) => {
        materialHandler = handler;
        return () => {};
      },
    },
  });
  return { instance, stateRequests, commandCalls, pushEvent: (state) => materialHandler(state) };
}

test('动作页：片段卡片网格来自素材投影，播放命令复用冻结契约', async () => {
  const { instance, stateRequests, commandCalls } = motionComponent();
  assert.equal(instance.api.actions.value.length, 0, '挂载前不显示任何片段');
  instance.mount();
  await instance.flush();
  assert.equal(stateRequests.length, 1, '挂载后立即读取素材状态');
  stateRequests[0].resolve(materialState());
  await instance.flush();
  assert.deepEqual(instance.api.actions.value.map((action) => action.id), ['idle', 'happy']);
  assert.equal(instance.api.selectedActionId.value, 'idle', '默认选中当前播放片段');
  assert.match(instance.api.packLine.value, /内置测试猫/);
  assert.match(instance.api.countLine.value, /2 个片段 · 共 4 帧/);
  assert.equal(instance.api.playingAction.value?.id, 'idle');

  instance.api.selectAction('happy');
  instance.api.playSelected();
  assert.equal(commandCalls.length, 1);
  assert.equal(commandCalls[0].command.type, 'play');
  assert.equal(commandCalls[0].command.actionId, 'happy');
  assert.equal(commandCalls[0].command.expectedResourceGeneration, 1);
  assert.equal(commandCalls[0].command.expectedPlaybackGeneration, 1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(commandCalls[0].expectation)),
    { expectedBuddyId: 'buddy-a', expectedBuddiesRevision: 7 },
  );
  commandCalls[0].resolve({ ok: true, state: materialState({ revision: 4, actionId: 'happy', status: 'playing' }), error: null });
  await instance.flush();
  assert.equal(instance.api.playingAction.value?.id, 'happy');

  instance.api.pausePlayback();
  commandCalls[1].resolve({ ok: true, state: materialState({ revision: 5, actionId: 'happy', status: 'paused' }), error: null });
  await instance.flush();
  assert.equal(commandCalls[1].command.type, 'pause');
  assert.equal(instance.api.canPause.value, false, '暂停后按钮回到禁用');
  assert.equal(instance.api.canPlay.value, true);

  instance.api.stopPlayback();
  commandCalls[2].resolve({ ok: true, state: materialState({ revision: 6, actionId: null, status: 'stopped' }), error: null });
  await instance.flush();
  assert.equal(commandCalls[2].command.type, 'stop');
  assert.equal(instance.api.playingAction.value, null, '停止后状态绑定区进入空态');
  instance.unmount();
});

test('动作页：失败提示不自动重发，事件与只读刷新按修订收口', async () => {
  const { instance, stateRequests, commandCalls, pushEvent } = motionComponent();
  instance.mount();
  await instance.flush();
  stateRequests[0].resolve(materialState());
  await instance.flush();

  instance.api.playSelected();
  commandCalls[0].resolve({
    ok: false,
    state: materialState(),
    error: { code: 'material_command_rejected', message: '桌面宿主拒绝了本次素材命令。', disposition: 'settled' },
  });
  await instance.flush();
  assert.match(instance.api.notice.value, /拒绝/);
  assert.equal(commandCalls.length, 1, '失败不自动重发');

  // 事件投影按修订推进；旧修订被拒绝。
  pushEvent(materialState({ revision: 9, actionId: 'happy', status: 'playing' }));
  assert.equal(instance.api.playingAction.value?.id, 'happy');
  pushEvent(materialState({ revision: 4, actionId: 'idle' }));
  assert.equal(instance.api.playingAction.value?.id, 'happy', '旧修订不得回退展示');
  instance.unmount();
});

test('动作页：状态绑定区只读，空态提供打开动画工作台入口', () => {
  const template = templateOf('src/app/pages/MotionPage.vue');
  assert.match(template, /data-testid="motion-binding"/, '当前生效绑定必须可寻址');
  assert.match(template, /打开动画工作台/);
  assert.match(template, /只读/);
  assert.match(template, /data-motion-action=/, '片段卡片必须可寻址');
  assert.match(template, /片段分段与帧数暂未提供/, '不得虚构未提供的片段数据');
  const empty = motionComponent(materialState({ actions: [], actionId: null, status: 'stopped', source: 'empty', frameCount: 0 }));
  empty.instance.mount();
  return empty.instance.flush().then(async () => {
    empty.stateRequests[0].resolve(materialState({ actions: [], actionId: null, status: 'stopped', source: 'empty', frameCount: 0 }));
    await empty.instance.flush();
    assert.equal(empty.instance.api.playingAction.value, null);
    assert.equal(empty.instance.api.canPlay.value, false);
    empty.instance.unmount();
  });
});
