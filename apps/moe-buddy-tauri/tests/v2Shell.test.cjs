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

// V2-1 新外壳回归：作用域切换、命令面板键盘、空态不含合成数据。
// 与既有源码契约测试同一口径：脚本级行为在 VM 内验证，模板做契约断言。

const appRoot = path.join(__dirname, '..');
const registry = loadPageRegistry();

function component() {
  const sourcePath = path.join(__dirname, '../src/app/MainView.vue');
  const script = transpiledMainViewScript(`
    module.exports.probe = {
      applyResponse, requestPage, cancelPanelLeave, confirmPanelLeave,
      activePage, activePanel, panelBusy, pendingPanelLeave,
      get pageNavigating() { return link.pageNavigating; },
    };
  `);
  const dispatches = [];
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
      requestSnapshot: async () => ({ snapshot: null, error: null }),
    },
  });
  scope.run(() => vm.runInNewContext(script, context, { filename: sourcePath }));
  let unmounted = false;
  return {
    api: exported.exports.probe,
    dispatches,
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
    presets: [], memories: [], diagnostics: [], notice: null,
    modelSettings: null, persistenceEnabled: true, connectionsRevision: 1, connections: [], chatUsage: null, connectionTest: null,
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

async function booted() {
  const instance = component();
  instance.api.applyResponse({ snapshot: makeSnapshot(1), error: null }, 'load');
  await instance.flush();
  assert.equal(instance.api.activePage.value, 'chat');
  return instance;
}

test('注册表契约：五个作用域十五页，作用域映射与默认页自洽', () => {
  const { PAGES, PAGE_PANELS, PAGE_SCOPE, SCOPE_PAGES, SCOPE_DEFAULT_PAGE } = registry;
  assert.equal(Object.keys(PAGES).length, 15, 'v2 信息架构共十五个页面');
  assert.deepEqual(Object.keys(SCOPE_PAGES).sort(), ['diag', 'library', 'pet', 'settings', 'studio']);
  let total = 0;
  for (const [scope, pages] of Object.entries(SCOPE_PAGES)) {
    assert.equal(pages.length, new Set(pages).size, `${scope} 作用域页面不得重复`);
    for (const page of pages) {
      assert.equal(PAGE_SCOPE[page], scope, `${page} 必须归属 ${scope}`);
      assert.equal(PAGE_PANELS[page] === null || ['memory', 'presets', 'diagnostics'].includes(PAGE_PANELS[page]),
        true, `${page} 的面板映射只能是既有三类或 null`);
      total += 1;
    }
    assert.ok(SCOPE_PAGES[scope].includes(SCOPE_DEFAULT_PAGE[scope]), '默认页必须在作用域页面内');
  }
  assert.equal(total, 15);
  // 面板对应关系（信息架构表）：记忆页→memory；能力页与设置·API 预设→presets；诊断→diagnostics。
  assert.equal(registry.PAGE_PANELS.memory, 'memory');
  assert.equal(registry.PAGE_PANELS.ability, 'presets');
  assert.equal(registry.PAGE_PANELS.presets, 'presets');
  assert.equal(registry.PAGE_PANELS.diagnostics, 'diagnostics');
});

test('作用域切换：同面板页间免 IPC，跨作用域走 Hide 回执，纯呈现页直达', async () => {
  const instance = await booted();
  try {
    // 设置 · API 预设：打开 presets 面板。
    instance.api.requestPage('presets');
    assert.equal(instance.api.activePage.value, 'chat', '回执前页面不提交');
    instance.reply(0, success(2));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'presets');
    assert.equal(instance.api.activePanel.value, 'presets');

    // 能力页与 API 预设共用 presets 面板：页间切换不派发任何命令。
    instance.api.requestPage('ability');
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'ability');
    assert.equal(instance.api.activePanel.value, 'presets');
    assert.equal(instance.dispatches.length, 1, '同面板页间切换不得重复 Hide/Open');

    // 切到资源库（纯呈现作用域）：先隐藏 presets 面板，成功后才提交。
    instance.api.requestPage('kb');
    assert.equal(instance.api.activePage.value, 'ability', 'Hide 成功前不得离开能力页');
    instance.reply(1, success(3));
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'kb');
    assert.equal(instance.api.activePanel.value, null);

    // 工作台 → 设置通用：两个纯呈现页之间往返零 IPC。
    instance.api.requestPage('studio');
    await instance.flush();
    instance.api.requestPage('general');
    await instance.flush();
    assert.equal(instance.api.activePage.value, 'general');
    assert.equal(instance.dispatches.length, 2, '纯呈现作用域之间不得派发命令');

    assert.deepEqual(
      instance.dispatches.map((entry) => ({ kind: entry.command.kind, panel: entry.command.panel })),
      [
        { kind: 'open_panel', panel: 'presets' },
        { kind: 'hide_panel', panel: 'presets' },
      ],
    );
  } finally {
    instance.unmount();
  }
});

test('新建伙伴成功后进入该伙伴的档案页（左轨 ＋ 的既定去向）', async () => {
  const source = fs.readFileSync(path.join(appRoot, 'src/app/MainView.vue'), 'utf8');
  assert.match(
    source,
    /async function submitBuddyCreateThenProfile[\s\S]*?await submitBuddyCreate\(\);[\s\S]*?if \(ok\) requestPage\('profile'\);/,
    '创建成功后必须经既有导航编排进入档案页',
  );
  const rail = fs.readFileSync(path.join(appRoot, 'src/app/shell/CompanionRail.vue'), 'utf8');
  assert.ok(
    rail.includes('成功后进入档案'),
    '左轨新建入口必须说明成功后进入档案',
  );
});

test('命令面板键盘：上下键移动、Enter 执行、Esc 关闭、输入过滤', async () => {
  const source = fs.readFileSync(path.join(appRoot, 'src/app/shell/CommandPalette.vue'), 'utf8');
  const scriptSource = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
  const script = ts.transpileModule(
    scriptSource + "\nmodule.exports = { onKeydown, filtered, activeIndex, query };",
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;

  const emitted = [];
  const scope = vue.effectScope();
  const props = vue.reactive({
    open: false,
    commands: [
      { id: 'page:chat', group: '当前伙伴', label: '对话' },
      { id: 'page:presets', group: '设置', label: 'API 预设' },
      { id: 'page:general', group: '设置', label: '通用' },
      { id: 'buddy:b-a', group: '切换伙伴', label: '阿伴' },
    ],
  });
  const exported = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    require: (name) => {
      if (name === 'vue') return vue;
      throw new Error(`Unexpected dependency: ${name}`);
    },
    defineProps: () => props,
    defineEmits: () => (event, payload) => emitted.push([event, payload]),
  };
  scope.run(() => vm.runInNewContext(script, context, { filename: 'CommandPalette.vue' }));
  const api = exported.exports;
  assert.equal(typeof api.onKeydown, 'function', '键盘处理必须可执行');
  assert.ok(api.filtered !== undefined && api.activeIndex !== undefined, '过滤与选中态必须可观察');

  const key = async (k) => {
    let prevented = false;
    api.onKeydown({ key: k, preventDefault() { prevented = true; } });
    await vue.nextTick();
    return prevented;
  };

  // 打开面板：选中态归零。
  props.open = true;
  await vue.nextTick();
  await vue.nextTick();
  assert.equal(api.activeIndex.value, 0, '打开时默认选中第一项');

  // 上下键循环移动并阻止默认滚动。
  assert.equal(await key('ArrowDown'), true);
  assert.equal(api.activeIndex.value, 1);
  assert.equal(await key('ArrowUp'), true);
  assert.equal(api.activeIndex.value, 0);
  assert.equal(await key('ArrowUp'), true);
  assert.equal(api.activeIndex.value, 3, '上键从首项回绕到末项');

  // Enter 执行当前选中项并关闭面板。
  assert.equal(await key('Enter'), true);
  assert.deepEqual(emitted, [['close', undefined], ['run', 'buddy:b-a']]);

  // Esc 关闭。
  emitted.length = 0;
  assert.equal(await key('Escape'), true);
  assert.deepEqual(emitted, [['close', undefined]]);

  // 输入过滤：命中组名或标签；选中态收窄进新列表末项，上下键继续循环。
  api.query.value = '设置';
  await vue.nextTick();
  assert.deepEqual(
    api.filtered.value.map((command) => command.id),
    ['page:presets', 'page:general'],
  );
  assert.equal(api.activeIndex.value, 1, '列表收窄后选中态收敛到末项');
  emitted.length = 0;
  assert.equal(await key('ArrowDown'), true);
  assert.equal(api.activeIndex.value, 0);
  assert.equal(await key('Enter'), true);
  assert.deepEqual(emitted, [['close', undefined], ['run', 'page:presets']]);

  api.query.value = '不存在的命令';
  assert.equal(api.filtered.value.length, 0);
  emitted.length = 0;
  await key('Enter');
  assert.deepEqual(emitted, [], '无匹配项时 Enter 不得执行任何命令');

  scope.stop();
});

test('空态不含合成数据：未开放分区统一 EmptyState，且不复制预览示例内容', () => {
  const EMPTY_STATE_VIEWS = [
    'src/app/pages/LibraryPage.vue',
    'src/app/pages/StudioPage.vue',
    'src/app/pages/MotionPage.vue',
    'src/app/pages/AbilityPage.vue',
    'src/app/pages/SettingsGeneralPage.vue',
    'src/app/pages/SettingsPrivacyPage.vue',
    'src/app/pages/SettingsHotkeysPage.vue',
  ];
  const templateOf = (rel) => {
    const source = fs.readFileSync(path.join(appRoot, rel), 'utf8');
    const start = source.indexOf('<template>');
    const end = source.lastIndexOf('</template>');
    return source.slice(start, end);
  };
  for (const rel of EMPTY_STATE_VIEWS) {
    const template = templateOf(rel);
    assert.ok(
      template.includes('EmptyState') || template.includes('尚未开放'),
      `${rel} 的未开放分区必须使用统一 EmptyState 说明`,
    );
  }
  // v2 预览中的合成内容一律不得进入生产模板（伙伴名、示例库、示例会话、心情精力等）。
  // V2-4 迁移说明：`moetheme` 自 V2-4 起是真实主题导出扩展名（见施工方案），
  // 不再是预览合成标记；改以「改改」守卫生产界面不得出现「让伙伴改改」按钮。
  const SYNTHETIC_MARKERS = [
    '团子', '小栗', '雾雾', '论文终于交了', '睡不着的晚上', '生活常识', '我的项目笔记',
    '天气与出行建议', '番茄专注陪伴', '代码审查助手', '读取剪贴板', '打开网址', '执行命令',
    '小鱼干', '毛线球', '喂食', '摸摸头', 'mood', 'energy', '改改',
  ];
  const ALL_VIEWS = [
    'src/app/MainView.vue',
    'src/app/MaterialPanel.vue',
    'src/app/base/ThemeProposalCard.vue',
    'src/app/shell/CompanionRail.vue',
    'src/app/shell/ContextSidebar.vue',
    'src/app/shell/TopBar.vue',
    'src/app/shell/CommandPalette.vue',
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
  ];
  for (const rel of ALL_VIEWS) {
    const source = fs.readFileSync(path.join(appRoot, rel), 'utf8');
    for (const marker of SYNTHETIC_MARKERS) {
      assert.ok(
        !source.includes(marker),
        `${rel} 不得包含预览合成内容「${marker}」`,
      );
    }
  }
  // “尚未开放”必须给出说明文字，不允许只给一个空壳标题。
  for (const rel of ['src/app/pages/LibraryPage.vue']) {
    const template = templateOf(rel);
    assert.match(template, /尚未开放[\s\S]*?<p>/, `${rel} 的空态必须带说明正文`);
  }
  // Studio 不再是“未开放”页：它已获得授权入口，必须准确说明独立工作台行为。
  // 只放宽 Studio 这一页，其他未开放页与全局审计保持原样。
  const studioTemplate = templateOf('src/app/pages/StudioPage.vue');
  assert.match(studioTemplate, /独立窗口/, 'Studio 必须说明工作台在独立窗口打开');
  assert.match(studioTemplate, /主窗只提供入口/, 'Studio 必须说明主窗不承载画布编辑');
  assert.match(studioTemplate, /打开独立工作台/, 'Studio 必须提供明确的独立入口按钮');
});

test('深浅色与侧栏折叠是前端呈现行为：挂 html、跟随系统、导航不受影响', () => {
  const source = fs.readFileSync(path.join(appRoot, 'src/app/MainView.vue'), 'utf8');
  assert.match(
    source,
    /documentElement\.dataset\.theme = dark \? 'dark' : 'light'/,
    'data-theme 必须挂在 html 上',
  );
  assert.match(source, /prefers-color-scheme: dark/, '默认必须跟随系统深浅色');
  assert.match(source, /matchMedia\('\(max-width: 900px\)'\)/, '窄窗自动收起上下文侧栏');
  assert.match(source, /key === 'k'/, 'Ctrl K 必须打开命令面板');
  assert.match(source, /key === 'b'/, 'Ctrl B 必须切换侧栏折叠');
  const css = fs.readFileSync(path.join(appRoot, 'src/app/main-view.css'), 'utf8');
  assert.match(css, /@media \(max-width: 900px\)/, '窄窗断点必须收起上下文侧栏');
  assert.match(css, /grid-template-columns: 64px minmax\(0, 1fr\)/, '窄窗下保留左轨');
  const base = fs.readFileSync(path.join(appRoot, 'src/styles/base.css'), 'utf8');
  assert.match(base, /html\[data-theme='dark'\]/, '深浅色选择器必须挂 html');
  assert.ok(!base.includes('#f8f9f5'), 'base.css 不得保留旧色值');
  assert.ok(!/#[0-9a-fA-F]{6}/.test(base.replace(/"},"section/g, '')), 'base.css 不得保留裸色值');
  // MaterialPanel 既有回归文件覆盖其行为；这里只确认外观页仍整块挂载素材面板。
  const appearance = fs.readFileSync(path.join(appRoot, 'src/app/pages/AppearancePage.vue'), 'utf8');
  assert.ok(appearance.includes('<MaterialPanel'), '素材面板必须整块保留在外观与主题页');
});
