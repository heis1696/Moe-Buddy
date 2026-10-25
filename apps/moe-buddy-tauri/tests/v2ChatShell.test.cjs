const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { loadPageRegistry } = require('./pageRegistry.cjs');

// V2-1 两项 P2 修复回归：顶栏只留「外传/在途」两个胶囊、聊天状态与宠物播放
// 状态移上下文侧栏伙伴状态行；对话页旧页头（聊聊今天/关闭聊天/伙伴下拉）与
// 页内会话栏移除，会话列表按 v2 预览住进上下文侧栏，关闭聊天收进窗口按钮。
// 与既有源码契约测试同一口径：模板做契约断言，脚本级行为在 VM 内执行。

const appRoot = path.join(__dirname, '..');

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

function viewScript(rel) {
  const source = viewSource(rel);
  return source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
}

test('顶栏胶囊契约：只保留在途与外传两个胶囊，状态归侧栏伙伴状态行', () => {
  const topbar = viewTemplate('src/app/shell/TopBar.vue');
  // 在途胶囊：命令在途期间提示等待宿主确认。
  assert.ok(
    topbar.includes('v-if="busy || panelBusy"') && topbar.includes('等待应用确认'),
    '顶栏必须保留在途胶囊（busy 或面板在途时提示）',
  );
  // 外传胶囊：仅本地/允许外传，点击进入能力页。
  assert.ok(
    topbar.includes('data-testid="trust-chip"') && topbar.includes('仅本地') && topbar.includes('允许外传'),
    '顶栏必须保留外传状态胶囊',
  );
  // 旧的聊天状态、撤权与宠物播放胶囊不得再出现在顶栏。
  for (const banned of ['status-pill', 'pet-pill', 'revoked-pill', '宠物播放中', '宠物已暂停', '状态：']) {
    assert.ok(!topbar.includes(banned), `顶栏不得再出现「${banned}」`);
  }
  // 状态迁移去向：上下文侧栏的伙伴状态行。
  const sidebar = viewSource('src/app/shell/ContextSidebar.vue');
  assert.ok(
    sidebar.includes('data-testid="buddy-status-line"') && sidebar.includes('状态：${props.statusLabel}'),
    '伙伴状态行必须展示聊天状态',
  );
  assert.match(
    sidebar,
    /props\.paused === true \? '宠物已暂停' : props\.paused === false \? '宠物播放中'/,
    '伙伴状态行必须展示宠物播放/暂停状态',
  );
  // 编排层不再向顶栏传状态/暂停 props，状态文案改绑上下文侧栏。
  const main = viewSource('src/app/MainView.vue');
  const topbarTag = main.slice(main.indexOf('<TopBar'), main.indexOf('/>', main.indexOf('<TopBar')));
  for (const banned of [':status-tone=', ':status-label=', ':paused=']) {
    assert.ok(!topbarTag.includes(banned), `顶栏绑定不得再携带「${banned}」`);
  }
  assert.ok(main.includes(':status-label="statusLabel"'), '状态文案必须改绑上下文侧栏');
});

test('关闭聊天收进窗口按钮：禁用语义与确认链路保持不变', () => {
  const topbar = viewTemplate('src/app/shell/TopBar.vue');
  assert.ok(
    topbar.includes('data-testid="close-chat"'),
    '窗口按钮区必须有关闭聊天入口',
  );
  assert.ok(
    /aria-label="关闭聊天"[\s\S]*?:disabled="busy \|\| revoked \|\| closeConfirmation"/.test(topbar),
    '关闭聊天禁用语义必须与原对话页头按钮一致（busy/撤权/关闭确认）',
  );
  assert.ok(
    topbar.includes('未提交的草稿会先经关闭确认'),
    '关闭聊天入口必须说明未提交草稿先确认',
  );
  const main = viewTemplate('src/app/MainView.vue');
  assert.ok(
    main.includes('@close-chat="requestClose"'),
    '关闭聊天必须走既有 requestClose 确认编排',
  );
  // 对话页自身不得再有关闭聊天按钮与伙伴下拉。
  const chat = viewTemplate('src/app/pages/ChatPage.vue');
  assert.ok(!chat.includes('关闭聊天'), '对话页不得再保留关闭聊天按钮');
  assert.ok(!chat.includes('选择伙伴'), '对话页不得再保留伙伴下拉');
});

test('对话页旧页头与页内会话栏移除：会话列表移上下文侧栏，消息区恢复整宽', () => {
  const chat = viewTemplate('src/app/pages/ChatPage.vue');
  assert.ok(!chat.includes('聊聊今天'), '旧页头标题必须移除');
  assert.ok(!chat.includes('page-heading'), '对话页不得再保留页头骨架');
  assert.ok(!chat.includes('class="sessions"'), '页内会话栏必须移除');
  assert.ok(!chat.includes('conversation-head'), '页内会话头条必须移除');
  assert.ok(
    chat.includes('aria-labelledby="page-chat-title"') && chat.includes('id="page-chat-title"'),
    '对话页必须保留可寻址标题（sr-only）供切页聚焦与读屏',
  );
  assert.ok(chat.includes('sr-only'), '移除可见页头后标题必须以 sr-only 保留');
  // 消息区不再套两栏网格：chat-body 网格从样式与模板中一并退场。
  const styles = viewSource('src/app/main-view.css');
  assert.ok(!styles.includes('.chat-body'), '聊天页两栏网格样式必须移除');
  assert.ok(!chat.includes('chat-body'), '聊天页模板不得再引用 chat-body');
  const sidebar = viewTemplate('src/app/shell/ContextSidebar.vue');
  assert.ok(sidebar.includes('class="sessions"'), '会话列表必须出现在上下文侧栏');
});

test('侧栏会话列表契约：新建/切换/归档可达，当前会话高亮，目录与状态如实展示', () => {
  const sidebar = viewTemplate('src/app/shell/ContextSidebar.vue');
  // 仅伙伴作用域的对话页展示。
  assert.match(
    sidebar,
    /v-if="showSessions\(activeScope, activePage\)"/,
    '会话列表必须只在伙伴作用域的对话页展示',
  );
  // 新建入口：禁用语义来自既有 newSessionBlockReason。
  assert.ok(
    sidebar.includes('data-testid="sidebar-new-session"') &&
      sidebar.includes(':disabled="newSessionBlockReason !== null"'),
    '新建会话入口必须存在且沿用新建前置说明',
  );
  // 目录不可用与空目录都要如实说明。
  assert.ok(
    sidebar.includes('桌面应用尚未提供会话目录') && sidebar.includes('还没有任何会话'),
    '目录不可用与空目录必须有如实文案',
  );
  // 切换：当前会话以 aria-current 高亮，不再用 :disabled 表达选中（V2-R 整改单 3）；
  // 禁用语义只来自既有 switchSessionBlockReason。
  assert.ok(
    sidebar.includes(':aria-current="item.id === activeSessionId') &&
      sidebar.includes(':data-session-id="item.id"') &&
      sidebar.includes(':disabled="switchSessionBlockReason !== null"') &&
      !sidebar.includes('|| item.id === activeSessionId'),
    '会话条目必须用 aria-current 高亮当前会话并沿用切换前置说明',
  );
  // 归档会话的条目仍可见可点，且带归档标记。
  assert.ok(
    sidebar.includes('class="session-flag"') && sidebar.includes('已归档：可只读查看'),
    '已归档条目必须带归档标记与只读提示',
  );
  // 归档入口：沿用 archiveBlockReason，只对未归档的当前会话开放。
  assert.ok(
    sidebar.includes('data-testid="sidebar-archive-session"') &&
      sidebar.includes(':disabled="archiveBlockReason !== null"') &&
      sidebar.includes('v-if="activeSession !== null && !activeSessionArchived"'),
    '归档当前会话入口必须存在且沿用归档前置说明',
  );
  // 目录版本在列表上如实展示。
  assert.ok(
    sidebar.includes('sessionDirectoryRevision') && sidebar.includes('目录版本'),
    '会话列表必须展示目录版本',
  );
  // 事件全部接回 MainView 既有编排。
  const main = viewTemplate('src/app/MainView.vue');
  for (const wiring of [
    '@new-session="startNewSession"',
    '@switch-session="switchToSession"',
    '@request-archive="requestArchiveSession"',
  ]) {
    assert.ok(
      main.includes(wiring),
      `侧栏会话事件必须接回既有编排：${wiring}`,
    );
  }
});

test('侧栏会话行为：状态文案、状态着色与事件转发在真实脚本中执行', () => {
  const scriptSource = viewScript('src/app/shell/ContextSidebar.vue') +
    '\nmodule.exports = { scopeSub, showSessions, sessionLabel, sessionTone, requestPage, requestRevoke, requestNewSession, switchToSession, requestArchiveSession };';
  const script = ts.transpileModule(scriptSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const props = {
    activePage: 'chat',
    activeScope: 'pet',
    pageNavBlockReason: () => null,
    revoked: false,
    hasSnapshot: true,
    canRequestRevoke: true,
    activeBuddy: { id: 'b-a', label: '阿伴' },
    paused: false,
    statusLabel: '就绪',
    sessions: [],
    activeSessionId: null,
    sessionCatalogAvailable: true,
    sessionDirectoryRevision: 3,
    newSessionBlockReason: null,
    switchSessionBlockReason: null,
    archiveBlockReason: null,
    activeSession: null,
    activeSessionArchived: false,
  };
  const emitted = [];
  const exported = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    require: (name) => {
      if (name === 'vue') return require('vue');
      if (name.endsWith('/registry')) return loadPageRegistry();
      if (name.endsWith('core/projection')) return require('../.test-build/projection.js');
      throw new Error(`Unexpected dependency: ${name}`);
    },
    defineProps: () => props,
    defineEmits: () => (event, payload) => emitted.push([event, payload]),
  };
  vm.runInNewContext(script, context, { filename: 'ContextSidebar.vue' });
  const api = exported.exports;

  // 伙伴状态行：聊天状态 + 宠物播放状态；暂停与未取得状态不得虚构。
  assert.equal(api.scopeSub('pet'), '状态：就绪 · 宠物播放中');
  props.paused = true;
  assert.equal(api.scopeSub('pet'), '状态：就绪 · 宠物已暂停');
  props.paused = null;
  assert.equal(api.scopeSub('pet'), '状态：就绪 · 宠物状态待确认');
  props.statusLabel = '已撤回授权';
  assert.equal(api.scopeSub('pet'), '状态：已撤回授权 · 宠物状态待确认');
  assert.equal(api.scopeSub('library'), '所有伙伴共用的资源池');
  props.activeBuddy = null;
  assert.equal(api.scopeSub('pet'), '尚未连接伙伴');

  // 会话列表只在伙伴作用域的对话页出现。
  assert.equal(api.showSessions('pet', 'chat'), true);
  for (const [scope, page] of [['pet', 'memory'], ['library', 'chat'], ['settings', 'presets']]) {
    assert.equal(api.showSessions(scope, page), false, `${scope}/${page} 不得出现会话列表`);
  }

  // 会话条目文案与状态着色：Unknown 如实展示为警示色。
  assert.equal(api.sessionLabel({ id: 's-1', label: ' 日常 ', archived: false }), '日常');
  assert.equal(api.sessionLabel({ id: 's-1', label: '   ', archived: false }), 's-1');
  assert.deepEqual(
    [
      api.sessionTone({ id: 's', label: 'x', archived: true, status: 'ready' }),
      api.sessionTone({ id: 's', label: 'x', archived: false, status: 'unknown' }),
      api.sessionTone({ id: 's', label: 'x', archived: false, status: 'failed' }),
      api.sessionTone({ id: 's', label: 'x', archived: false, status: 'sending' }),
      api.sessionTone({ id: 's', label: 'x', archived: false, status: 'ready' }),
    ],
    ['tone-muted', 'tone-warn', 'tone-danger', 'tone-busy', 'tone-ok'],
  );

  // 事件转发到编排层，载荷原样。
  api.requestPage('memory');
  api.requestRevoke();
  api.requestNewSession();
  api.switchToSession('s-9');
  api.requestArchiveSession();
  assert.deepEqual(emitted, [
    ['navigate', 'memory'],
    ['revoke', undefined],
    ['newSession', undefined],
    ['switchSession', 's-9'],
    ['requestArchive', undefined],
  ]);
});
