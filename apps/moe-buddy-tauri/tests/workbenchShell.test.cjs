const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const vue = require('vue');

/**
 * WorkbenchShellView 的脚本级接线回归：执行真实 <script setup>，用受控平台
 * 桩与假 iframe 验证监听先于 src、ready/load/init 顺序、跨 load 未结记录、
 * 查询合并、主题事件订阅与默认主题完整转发、状态修订单调呈现、双页退出
 * 处置与卸载清理。不渲染 DOM，也不把这里的合成桥验证当作真实窗口验收。
 */

const ORIGIN = 'http://tauri.localhost';
const THEME_DEFAULT = { hue: 150, chroma: 1, mode: 'light' };
const { ASSISTANT_CHANNEL } = require('../.test-build/workbenchAssistantIpc.js');
const { MCP_CHANNEL } = require('../.test-build/workbenchMcpIpc.js');

function transpile(source, filename) {
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: filename,
  }).outputText;
}

/** 受控平台桩：项目命令/两类状态事件/主题订阅与补拉均可程序化注入。 */
function makePlatformIpc() {
  const commands = [];
  const pending = [];
  const assistantCommands = [];
  const assistantPending = [];
  const mcpCommands = [];
  const mcpPending = [];
  let projectHandler = null;
  let generationHandler = null;
  let assistantHandler = null;
  let mcpHandler = null;
  let animationHandler = null;
  let themeHandler = null;
  let themeEventHandler = null;
  let themePulls = 0;
  let themeState = null;
  let receiverClosed = false;
  const unlistened = [];
  return {
    commands,
    unlistened,
    assistantCommands,
    mcpCommands,
    get receiverClosed() {
      return receiverClosed;
    },
    get themePulls() {
      return themePulls;
    },
    get themeListened() {
      return themeEventHandler !== null;
    },
    setThemeState(state) {
      themeState = state;
    },
    setProjectHandler(handler) {
      projectHandler = handler;
    },
    setAnimationHandler(handler) {
      animationHandler = handler;
    },
    emitProjectState(payload) {
      const parsed = require('../.test-build/workbenchProjectIpc.js').parseWorkbenchProjectState(payload);
      projectHandler?.(parsed);
    },
    emitAnimationState(payload) {
      const parsed = require('../.test-build/workbenchIpc.js').parseWorkbenchHostState(payload);
      animationHandler?.(parsed);
    },
    emitTheme(payload) {
      themeEventHandler?.(require('../.test-build/theme.js').parseThemeEvent(payload));
    },
    replyAt(index, payload) {
      pending.splice(index, 1)[0].resolve(payload);
    },
    failAt(index, failure) {
      pending.splice(index, 1)[0].reject(failure);
    },
    assistantReplyAt(index, payload) {
      assistantPending.splice(index, 1)[0].resolve(payload);
    },
    assistantFailAt(index, failure) {
      assistantPending.splice(index, 1)[0].reject(failure);
    },
    mcpReplyAt(index, payload) {
      mcpPending.splice(index, 1)[0].resolve(payload);
    },
    mcpFailAt(index, failure) {
      mcpPending.splice(index, 1)[0].reject(failure);
    },
    emitAssistantInvalidation(payload) {
      assistantHandler?.(payload);
    },
    emitMcpInvalidation(payload) {
      mcpHandler?.(payload);
    },
    get assistantPendingCount() {
      return assistantPending.length;
    },
    get mcpPendingCount() {
      return mcpPending.length;
    },
    get pendingCount() {
      return pending.length;
    },
    platform: {
      createThemeStateReceiver: (handler) => {
        themeHandler = handler;
        return {
          onEvent: handler,
          pull: () => {
            themePulls += 1;
            return Promise.resolve(themeState).then((payload) => {
              if (payload !== null) handler(payload);
              return payload;
            });
          },
          close() {
            receiverClosed = true;
          },
        };
      },
      dispatchWorkbenchProjectCommand: (command) => new Promise((resolve, reject) => {
        commands.push(JSON.parse(JSON.stringify(command)));
        pending.push({ resolve, reject });
      }),
      listenThemeEvents: (handler) => {
        themeEventHandler = handler;
        return Promise.resolve(() => {
          unlistened.push('theme');
        });
      },
      listenWorkbenchEvents: (handler) => {
        animationHandler = handler;
        return Promise.resolve(() => {
          unlistened.push('animation');
        });
      },
      listenWorkbenchProjectEvents: (handler) => {
        projectHandler = handler;
        return Promise.resolve(() => {
          unlistened.push('project');
        });
      },
      listenWorkbenchGenerationEvents: (handler) => {
        generationHandler = handler;
        return Promise.resolve(() => { unlistened.push('generation'); });
      },
      dispatchWorkbenchGenerationCommand: () => Promise.reject(new Error('synthetic IPC unavailable')),
      listenWorkbenchToolsEvents: () => Promise.resolve(() => { unlistened.push('tools'); }),
      dispatchWorkbenchToolsCommand: () => Promise.reject(new Error('synthetic IPC unavailable')),
      dispatchWorkbenchAssistantCommand: (documentRevision, command) => new Promise((resolve, reject) => {
        assistantCommands.push({ documentRevision, command: JSON.parse(JSON.stringify(command)) });
        assistantPending.push({ resolve, reject });
      }),
      listenWorkbenchAssistantEvents: (handler) => {
        assistantHandler = handler;
        return Promise.resolve(() => { unlistened.push('assistant'); });
      },
      dispatchWorkbenchMcpCommand: (documentRevision, command) => new Promise((resolve, reject) => {
        mcpCommands.push({ documentRevision, command: JSON.parse(JSON.stringify(command)) });
        mcpPending.push({ resolve, reject });
      }),
      listenWorkbenchMcpEvents: (handler) => {
        mcpHandler = handler;
        return Promise.resolve(() => { unlistened.push('mcp'); });
      },
    },
    // 供测试直接驱动（绕开组件内部转发包装时使用）。
    __handlers: () => ({ projectHandler, animationHandler, themeHandler, themeEventHandler }),
  };
}

/** 装载真实外壳脚本；返回探针与 mount/unmount 控制。 */
function component(ipc) {
  const viewPath = path.join(__dirname, '../src/app/WorkbenchShellView.vue');
  const source = fs.readFileSync(viewPath, 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
  const script = transpile(source + `
    module.exports.probe = {
      activePage, frameSrc, frameRef, bridge, bridgeVersion,
      mediaState, animationState, linkProblem,
      generationState, generationExitBlocked, toolsState, toolsExitBlocked, anyExitBlocked,
      assistantState, assistantExitBlocked, assistantExitLatch, mcpState, mcpExitBlocked,
      mcpExitLatch, mediaDisposalAction, exitBannerText,
      onFrameLoad, onMessage, showMedia, showAnimation,
      mediaStatusText, themeVars, mediaExitBlocked, animationExitBlocked,
    };
  `, viewPath);

  const mountedCallbacks = [];
  const beforeUnmount = [];
  const scope = vue.effectScope();
  const exported = { exports: {} };
  const windowLog = [];
  const windowStub = {
    location: { origin: ORIGIN },
    addEventListener(type) {
      windowLog.push(type);
    },
    removeEventListener(type) {
      windowLog.push(`remove:${type}`);
    },
  };
  const context = {
    module: exported,
    exports: exported.exports,
    window: windowStub,
    setTimeout,
    clearTimeout,
    console,
    require(name) {
      if (name === 'vue') {
        return {
          ...vue,
          onMounted(callback) {
            mountedCallbacks.push(callback);
          },
          onBeforeUnmount(callback) {
            beforeUnmount.push(callback);
          },
        };
      }
      if (name === './WorkbenchView.vue') return {};
      if (name === '../platform/tauri') return ipc.platform;
      if (name.startsWith('../core/')) {
        return require(path.join(__dirname, '../.test-build', name.slice('../core/'.length) + '.js'));
      }
      throw new Error(`Unexpected component dependency: ${name}`);
    },
  };
  scope.run(() => vm.runInNewContext(script, context, { filename: viewPath }));
  let unmounted = false;
  return {
    api: exported.exports.probe,
    windowLog,
    mount() {
      return Promise.all(mountedCallbacks.splice(0).map((callback) => callback()));
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      for (const callback of beforeUnmount.splice(0)) callback();
      scope.stop();
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 假 iframe：contentWindow 记录 postMessage 的目标 origin 与消息。
 * 用 markRaw 阻止 Vue 深响应式代理破坏对象同一性（真实 iframe 元素不会
 * 被代理，这里只为合成对象保持与 event.source 的恒等比较）。 */
function makeFrame() {
  const sent = [];
  const contentWindow = vue.markRaw({
    postMessage(message, origin) {
      sent.push({ message: JSON.parse(JSON.stringify(message)), origin });
    },
  });
  return { sent, contentWindow: vue.markRaw(contentWindow) };
}
function desktopSent(frame) { return frame.sent.filter((item) => item.message.channel === 'moe-workbench-desktop-v1'); }

function projectState(revision, dirty, exitBlocked = false, busy = false) {
  return { revision, dirty, exitBlocked, busy };
}

const assistantContext = { projectId: 'wp-1', openGeneration: 1, graphVersion: 1 };
function assistantState(documentRevision, documentSession, patch = {}) {
  return {
    revision: 1, documentRevision, documentSession, context: assistantContext,
    catalogRevision: 1, presets: [], bindingRevision: 1, binding: null,
    runs: [], activeResources: 0, exitBlocked: false, ...patch,
  };
}
function mcpState(documentRevision, documentSession, patch = {}) {
  return {
    revision: 1, controlRevision: 1, documentRevision, documentSession, context: assistantContext,
    enabled: false, serverId: null, endpoint: null, clientConnected: false,
    activeResources: 0, exitBlocked: false, ...patch,
  };
}
function generationState(documentRevision, documentSession, patch = {}) {
  return {
    revision: 1, context: assistantContext, catalogRevision: 1,
    documentRevision, documentSession, bindingEpochs: { image: 1, video: 1 },
    presets: [], bindings: [], tasks: [], exitBlocked: false, activeResources: 0, ...patch,
  };
}

function reply(state, receipt = null) {
  return { state, receipt };
}

function childEvent(source, data, origin = ORIGIN) {
  return { source, origin, data };
}

/** 挂载外壳并把假 iframe 接到 frameRef。 */
async function mountedShell() {
  const ipc = makePlatformIpc();
  const instance = component(ipc);
  const frame = makeFrame();
  instance.api.frameRef.value = vue.markRaw({ contentWindow: frame.contentWindow });
  const mounting = instance.mount();
  await mounting;
  await settle();
  return { ipc, instance, frame, api: instance.api, windowLog: instance.windowLog };
}

/** 走真实接线完成 ready → load → 初始状态查询 → init。 */
async function connect(shell, state = projectState(1, false)) {
  const { ipc, frame, api } = shell;
  api.onMessage(childEvent(frame.contentWindow, { channel: 'moe-workbench-desktop-v1', type: 'ready' }));
  api.onFrameLoad();
  await settle();
  assert.deepEqual(ipc.commands.at(-1), { type: 'state' });
  ipc.replyAt(ipc.pendingCount - 1, reply(state));
  await settle();
  return desktopSent(frame).at(-1).message;
}

test('监听先于 src：message 监听安装后才赋 iframe 路径，默认展示素材画布', async () => {
  const shell = await mountedShell();
  const viewSource = fs.readFileSync(path.join(__dirname, '../src/app/WorkbenchShellView.vue'), 'utf8');
  const listenerAt = viewSource.indexOf("window.addEventListener('message'");
  const srcAt = viewSource.indexOf("frameSrc.value = WORKBENCH_FRAME_PATH");
  assert.ok(listenerAt >= 0 && srcAt > listenerAt, 'src 赋值必须出现在 message 监听安装之后');
  assert.ok(shell.windowLog.includes('message'), '装载时必须安装 message 监听');
  assert.equal(shell.api.frameSrc.value, 'workbench/index.html?desktop=1');
  assert.equal(shell.api.activePage.value, 'media', '默认页是素材画布');
  shell.instance.unmount();
});

test('ready/load/init 顺序：早到 ready 缓存、真实状态读取、同源与来源门', async () => {
  const shell = await mountedShell();
  const { ipc, frame, api } = shell;
  const stranger = { postMessage() {} };

  // 来源与 origin 门：不匹配的 source/origin 不产生任何状态变化。
  api.onMessage(childEvent(stranger, { channel: 'moe-workbench-desktop-v1', type: 'ready' }));
  api.onMessage(childEvent(frame.contentWindow, { channel: 'moe-workbench-desktop-v1', type: 'ready' }, 'https://evil.example'));

  // load 先于 ready：装载即读取真实状态，但没有 ready 就不发送 init。
  api.onFrameLoad();
  await settle();
  assert.deepEqual(ipc.commands, [{ type: 'state' }], 'init 必须读取真实状态');
  assert.equal(desktopSent(frame).length, 0, 'ready 未到达前不发送 init');

  ipc.replyAt(ipc.pendingCount - 1, reply(projectState(1, false)));
  await settle();
  assert.equal(desktopSent(frame).length, 0, '状态就绪但无 ready 仍不发送 init');

  api.onMessage(childEvent(frame.contentWindow, { channel: 'moe-workbench-desktop-v1', type: 'ready' }));
  await settle();
  assert.equal(desktopSent(frame).length, 1, '来源正确的 ready 触发 init');
  const init = desktopSent(frame)[0];
  assert.equal(init.origin, ORIGIN, '发送必须使用精确 origin');
  assert.equal(init.message.type, 'init');
  assert.equal(init.message.recoveryRequired, false);
  assert.equal(init.message.theme, null, '取得初值前主题为 null，不冒充复位通知');
  shell.instance.unmount();
});

test('ready 先于 load：缓存后随 load 完成握手；重复 ready 重发同 session init', async () => {
  const shell = await mountedShell();
  const { ipc, frame, api } = shell;
  api.onMessage(childEvent(frame.contentWindow, { channel: 'moe-workbench-desktop-v1', type: 'ready' }));
  await settle();
  assert.equal(desktopSent(frame).length, 0, '没有 load 就没有 session，也就没有 init');

  api.onFrameLoad();
  await settle();
  assert.deepEqual(ipc.commands.at(-1), { type: 'state' });
  ipc.replyAt(ipc.pendingCount - 1, reply(projectState(2, false)));
  await settle();
  const init = desktopSent(frame).at(-1).message;
  assert.equal(init.type, 'init');
  assert.equal(init.session.length > 0, true);

  api.onMessage(childEvent(frame.contentWindow, { channel: 'moe-workbench-desktop-v1', type: 'ready' }));
  await settle();
  const resent = desktopSent(frame).at(-1).message;
  assert.equal(resent.type, 'init');
  assert.equal(resent.session, init.session, '重复 ready 不轮换 session');
  shell.instance.unmount();
});

test('跨 load 未结记录：保存未收口时新 init 要求恢复；收口后解除', async () => {
  const shell = await mountedShell();
  const { ipc, frame, api } = shell;
  await connect(shell);

  api.onMessage(childEvent(frame.contentWindow, {
    channel: 'moe-workbench-desktop-v1',
    type: 'request',
    session: desktopSent(frame).at(-1).message.session,
    id: 1,
    command: { type: 'save', expectedRevision: 1, projectJson: '{"formatVersion":1}' },
  }));
  await settle();
  assert.equal(ipc.commands.at(-1).type, 'save');
  const saveIndex = ipc.pendingCount - 1;

  api.onFrameLoad();
  await settle();
  ipc.replyAt(ipc.pendingCount - 1, reply(projectState(1, false)));
  await settle();
  const secondInit = desktopSent(frame).at(-1).message;
  assert.equal(secondInit.type, 'init');
  assert.equal(secondInit.recoveryRequired, true, '旧保存未收口必须要求恢复');

  ipc.replyAt(saveIndex, reply(projectState(5, false), {
    status: 'written',
    expectedRevision: 1,
    committedRevision: 5,
    fileName: 'a.moe-workbench',
  }));
  await settle();

  api.onFrameLoad();
  await settle();
  ipc.replyAt(ipc.pendingCount - 1, reply(projectState(5, false)));
  await settle();
  assert.equal(desktopSent(frame).at(-1).message.recoveryRequired, false, '记录收口后不再要求恢复');
  shell.instance.unmount();
});

test('查询合并与桥错误码经外壳原样呈现', async () => {
  const shell = await mountedShell();
  const { ipc, frame, api } = shell;
  await connect(shell);
  const session = desktopSent(frame).at(-1).message.session;
  const before = ipc.commands.length;

  api.onMessage(childEvent(frame.contentWindow, {
    channel: 'moe-workbench-desktop-v1', type: 'request', session, id: 1, command: { type: 'state' },
  }));
  api.onMessage(childEvent(frame.contentWindow, {
    channel: 'moe-workbench-desktop-v1', type: 'request', session, id: 2, command: { type: 'state' },
  }));
  await settle();
  assert.equal(ipc.commands.length, before + 1, '并发查询必须合并为一次调用');
  ipc.replyAt(ipc.pendingCount - 1, reply(projectState(3, true)));
  await settle();
  const replies = desktopSent(frame).filter((item) => item.message.type === 'reply');
  assert.equal(replies.length, 2);
  for (const item of replies) {
    assert.deepEqual(item.message.result, { ok: true, reply: reply(projectState(3, true)) });
    assert.equal(item.origin, ORIGIN);
  }

  // 同会话非单调 id：父桥按 invalid_command 拒绝且不派发。
  const commandsBefore = ipc.commands.length;
  api.onMessage(childEvent(frame.contentWindow, {
    channel: 'moe-workbench-desktop-v1', type: 'request', session, id: 1, command: { type: 'begin_edit', expectedRevision: 9 },
  }));
  await settle();
  assert.deepEqual(desktopSent(frame).at(-1).message.result, { ok: false, code: 'invalid_command' });
  assert.equal(ipc.commands.length, commandsBefore, '被拒请求不派发');
  shell.instance.unmount();
});

test('已派发异常按未知呈现给子页，原始错误不外泄', async () => {
  const shell = await mountedShell();
  const { ipc, frame, api } = shell;
  await connect(shell);
  const session = desktopSent(frame).at(-1).message.session;
  api.onMessage(childEvent(frame.contentWindow, {
    channel: 'moe-workbench-desktop-v1',
    type: 'request',
    session,
    id: 1,
    command: { type: 'discard', expectedRevision: 1 },
  }));
  await settle();
  ipc.failAt(ipc.pendingCount - 1, 'unavailable');
  await settle();
  assert.deepEqual(desktopSent(frame).at(-1).message.result, { ok: false, code: 'unknown_result' });
  shell.instance.unmount();
});

test('主题：事件订阅接入，启动补拉进入 init，默认主题转发完整三字段', async () => {
  const ipc = makePlatformIpc();
  ipc.setThemeState({ hue: 120, chroma: 0.8, mode: 'dark' });
  const instance = component(ipc);
  const frame = makeFrame();
  instance.api.frameRef.value = vue.markRaw({ contentWindow: frame.contentWindow });
  await instance.mount();
  await settle();
  assert.equal(ipc.themeListened, true, '装载后必须订阅后续主题事件');
  assert.equal(ipc.themePulls, 1, '装载后补拉一次主题');
  assert.deepEqual(instance.api.themeVars.value, { '--h': '120', '--cm': '0.8' });

  instance.api.onMessage(childEvent(frame.contentWindow, { channel: 'moe-workbench-desktop-v1', type: 'ready' }));
  instance.api.onFrameLoad();
  await settle();
  ipc.replyAt(ipc.pendingCount - 1, reply(projectState(1, false)));
  await settle();
  assert.deepEqual(desktopSent(frame).at(-1).message.theme, { hue: 120, chroma: 0.8, mode: 'dark' });

  ipc.emitTheme({ hue: 210, chroma: 0.7, mode: 'light' });
  await settle();
  assert.deepEqual(desktopSent(frame).at(-1).message, {
    channel: 'moe-workbench-desktop-v1',
    type: 'theme',
    session: desktopSent(frame).at(-1).message.session,
    theme: { hue: 210, chroma: 0.7, mode: 'light' },
  });

  // 撤权复位：默认主题必须按完整三字段转发，不能用 null 冒充复位通知；
  // 本窗变量同时清空，回到令牌基准外观。
  ipc.emitTheme(THEME_DEFAULT);
  await settle();
  assert.deepEqual(desktopSent(frame).at(-1).message.theme, THEME_DEFAULT);
  assert.deepEqual(instance.api.themeVars.value, {}, '复位值清空本窗主题变量');
  instance.unmount();
});

test('状态事件按修订单调呈现：迟到与同修订事件不回退展示', async () => {
  const shell = await mountedShell();
  const { ipc, frame } = shell;
  await connect(shell);

  ipc.emitProjectState(projectState(5, true, false, false));
  await settle();
  assert.equal(shell.api.mediaState.value.revision, 5);

  ipc.emitProjectState(projectState(3, false, false, false));
  ipc.emitProjectState(projectState(5, false, false, false));
  await settle();
  assert.equal(shell.api.mediaState.value.revision, 5, '迟到旧修订不得回退');
  assert.equal(shell.api.mediaState.value.dirty, true, '同修订不同内容不得回退');
  const stateMessages = desktopSent(frame).filter((item) => item.message.type === 'state');
  assert.ok(
    !stateMessages.some((item) => item.message.state.revision < 5 || (item.message.state.revision === 5 && item.message.state.dirty === false)),
    '回退状态不得转发子页',
  );

  ipc.emitAnimationState({ revision: 4, dirty: true, exitBlocked: true });
  await settle();
  ipc.emitAnimationState({ revision: 2, dirty: false, exitBlocked: false });
  await settle();
  assert.equal(shell.api.animationState.value.revision, 4, '动画页状态同样按修订单调');
  shell.instance.unmount();
});

test('双页退出处置：单侧受阻自动切页，双侧受阻逐页处置且保存互不清稿', async () => {
  const shell = await mountedShell();
  const { ipc, frame, api } = shell;
  await connect(shell);

  // 动画页受阻：自动切到动画页。
  ipc.emitAnimationState({ revision: 2, dirty: true, exitBlocked: true });
  await settle();
  assert.equal(api.activePage.value, 'animation');
  assert.equal(api.animationExitBlocked.value, true);
  assert.equal(api.mediaExitBlocked.value, false);

  // 素材画布也受阻：保持当前页，由横幅逐页处置；切回素材页可处置媒体稿。
  ipc.emitProjectState(projectState(4, true, true, false));
  await settle();
  assert.equal(api.activePage.value, 'animation', '双侧受阻时不自动来回切换');
  api.showMedia();
  assert.equal(api.activePage.value, 'media');
  assert.equal(api.animationExitBlocked.value, true, '处置一侧不清另一侧的稿');

  // 素材侧先解除：动画侧仍受阻，自动切回动画页。
  ipc.emitProjectState(projectState(5, false, false, false));
  await settle();
  assert.equal(api.activePage.value, 'animation');

  // 仅素材画布受阻（动画干净）：自动切到素材页。
  ipc.emitAnimationState({ revision: 3, dirty: false, exitBlocked: false });
  await settle();
  ipc.emitProjectState(projectState(6, true, true, false));
  await settle();
  assert.equal(api.activePage.value, 'media');
  assert.equal(api.mediaStatusText.value.includes('正在保存或处理') === false, true);
  shell.instance.unmount();
});

test('媒体状态经外壳转发给子页并更新展示', async () => {
  const shell = await mountedShell();
  const { ipc, frame } = shell;
  await connect(shell);
  ipc.emitProjectState(projectState(3, true, false, false));
  await settle();
  assert.deepEqual(desktopSent(frame).at(-1).message, {
    channel: 'moe-workbench-desktop-v1',
    type: 'state',
    session: desktopSent(frame)[0].message.session,
    state: projectState(3, true, false, false),
  });
  assert.equal(shell.api.mediaState.value.revision, 3);
  assert.ok(shell.api.mediaStatusText.value.includes('有未保存的修改'));
  shell.instance.unmount();
});

test('生成任务退出阻塞在动画页仍进入跨页退出横幅', async () => {
  const shell = await mountedShell();
  const { api } = shell;
  api.showAnimation();
  api.generationState.value = { exitBlocked: true, activeResources: 0 };
  await settle();
  assert.equal(api.activePage.value, 'animation');
  assert.equal(api.generationExitBlocked.value, true);
  assert.equal(api.anyExitBlocked.value, false, '任务退出门与两个编辑器的稿件状态分开');
  shell.instance.unmount();
});

test('助手/MCP 父桥：W2b document 注入、子页不能自填、状态与 token 分流', async () => {
  const shell = await mountedShell();
  await connect(shell);
  const { ipc, frame, api } = shell;
  const session = desktopSent(frame)[0].message.session;
  api.generationState.value = generationState(7, session);
  await settle();

  const assistantReads = ipc.assistantCommands.filter(call => call.command.type === 'state');
  const mcpReads = ipc.mcpCommands.filter(call => call.command.type === 'state');
  assert.equal(assistantReads.length, 1, '助手初始状态读取必须等 W2b attach');
  assert.equal(assistantReads[0].documentRevision, 7, '父桥注入 documentRevision');
  assert.equal(mcpReads.length, 1);
  assert.equal(mcpReads[0].documentRevision, 7);

  ipc.assistantReplyAt(0, { ok: true, reply: { state: assistantState(7, session), receipt: null } });
  ipc.mcpReplyAt(0, { ok: true, reply: { state: mcpState(7, session), receipt: null, connection: null } });
  await settle();
  assert.equal(api.assistantState.value.revision, 1);
  assert.equal(api.mcpState.value.revision, 1);
  const assistantStates = frame.sent.filter(item => item.message.channel === ASSISTANT_CHANNEL && item.message.type === 'state');
  assert.ok(assistantStates.some(item => item.message.state?.documentRevision === 7));
  assert.equal(JSON.stringify(assistantStates).includes('"token"'), false);

  const before = ipc.assistantCommands.length;
  api.onMessage(childEvent(frame.contentWindow, {
    channel: ASSISTANT_CHANNEL, type: 'request', session, id: 1, command: { type: 'state' }, documentRevision: 7,
  }));
  await settle();
  assert.equal(ipc.assistantCommands.length, before, '子页自填 documentRevision 必须整条拒绝');
  assert.equal(frame.sent.filter(item => item.message.channel === ASSISTANT_CHANNEL && item.message.type === 'reply').length, 0);

  api.onMessage(childEvent(frame.contentWindow, {
    channel: ASSISTANT_CHANNEL, type: 'request', session, id: 1, command: { type: 'state' },
  }));
  await settle();
  assert.equal(ipc.assistantCommands.at(-1).documentRevision, 7);
  ipc.assistantReplyAt(ipc.assistantPendingCount - 1, {
    ok: true, reply: { state: assistantState(7, session, { revision: 2 }), receipt: null },
  });
  await settle();
  assert.equal(api.assistantState.value.revision, 2);

  api.onMessage(childEvent(frame.contentWindow, {
    channel: MCP_CHANNEL, type: 'request', session, id: 1,
    command: { type: 'start', context: assistantContext, expectedControlRevision: 1 },
  }));
  await settle();
  assert.equal(ipc.mcpCommands.at(-1).documentRevision, 7);
  const token = 'a'.repeat(64);
  ipc.mcpReplyAt(ipc.mcpPendingCount - 1, {
    ok: true,
    reply: {
      state: mcpState(7, session, {
        revision: 2, controlRevision: 2, enabled: true, serverId: 'srv-1', endpoint: 'http://127.0.0.1:5555/mcp',
      }),
      receipt: { operation: 'start', serverId: 'srv-1' },
      connection: { serverId: 'srv-1', endpoint: 'http://127.0.0.1:5555/mcp', token, protocolVersion: '2025-03-26' },
    },
  });
  await settle();
  const mcpMessages = frame.sent.filter(item => item.message.channel === MCP_CHANNEL);
  assert.equal(mcpMessages.filter(item => item.message.type === 'reply').at(-1).message.result.reply.connection.token, token);
  assert.equal(JSON.stringify(mcpMessages.filter(item => item.message.type === 'state')).includes(token), false, '状态推送不得携带 token');
  assert.equal(api.mcpState.value.enabled, true);
  shell.instance.unmount();
});

test('助手/MCP 各自独立阻断退出并给出对应横幅原因', async () => {
  const shell = await mountedShell();
  const { api } = shell;
  api.assistantState.value = { exitBlocked: true, activeResources: 0 };
  api.mcpState.value = { exitBlocked: false, activeResources: 0 };
  await settle();
  assert.equal(api.assistantExitBlocked.value, true);
  assert.equal(api.mcpExitBlocked.value, false);
  assert.ok(api.exitBannerText.value.includes('内置助手'));

  api.assistantState.value = { exitBlocked: false, activeResources: 0 };
  api.mcpState.value = { exitBlocked: false, activeResources: 1 };
  await settle();
  assert.equal(api.assistantExitBlocked.value, false);
  assert.equal(api.mcpExitBlocked.value, true);
  assert.ok(api.exitBannerText.value.includes('MCP'));

  api.assistantState.value = { exitBlocked: false, activeResources: 0 };
  api.mcpState.value = { exitBlocked: false, activeResources: 0 };
  await settle();
  assert.equal(api.assistantExitBlocked.value, false);
  assert.equal(api.mcpExitBlocked.value, false);
  shell.instance.unmount();
});

test('助手/MCP 卸载后迟到回包不再发送', async () => {
  const shell = await mountedShell();
  await connect(shell);
  const { ipc, frame, api } = shell;
  const session = desktopSent(frame)[0].message.session;
  api.generationState.value = generationState(7, session);
  await settle();
  const before = frame.sent.length;
  shell.instance.unmount();
  await settle();
  ipc.assistantReplyAt(0, { ok: true, reply: { state: assistantState(7, session), receipt: null } });
  ipc.mcpReplyAt(0, { ok: true, reply: { state: mcpState(7, session), receipt: null, connection: null } });
  await settle();
  assert.equal(frame.sent.length, before);
});

test('卸载清理：移除监听、释放订阅、迟到的解析不再发送', async () => {
  const shell = await mountedShell();
  const { ipc, frame, api } = shell;
  await connect(shell);
  api.onMessage(childEvent(frame.contentWindow, {
    channel: 'moe-workbench-desktop-v1',
    type: 'request',
    session: desktopSent(frame).at(-1).message.session,
    id: 1,
    command: { type: 'begin_edit', expectedRevision: 1 },
  }));
  await settle();

  const sentBefore = desktopSent(frame).length;
  shell.instance.unmount();
  await settle();
  assert.ok(shell.windowLog.includes('remove:message'), '卸载必须移除 message 监听');
  assert.equal(ipc.unlistened.sort().join(','), 'animation,assistant,generation,mcp,project,theme,tools', '平台订阅（含主题、画布工具、助手与 MCP 事件）必须释放');
  assert.equal(ipc.receiverClosed, true, '主题接收代际必须关闭');

  ipc.replyAt(ipc.pendingCount - 1, reply(projectState(2, true)));
  await settle();
  assert.equal(desktopSent(frame).length, sentBefore, '卸载后迟到的解析不再发送');
});

test('运行中读失败不解除助手/MCP 退出阻断，当前 document 成功新状态才解除', async () => {
  const shell = await mountedShell();
  await connect(shell);
  const { ipc, frame, api } = shell;
  const session = desktopSent(frame)[0].message.session;
  api.generationState.value = generationState(7, session);
  await settle();
  ipc.assistantReplyAt(0, {
    ok: true, reply: { state: assistantState(7, session, { exitBlocked: true }), receipt: null },
  });
  ipc.mcpReplyAt(0, {
    ok: true,
    reply: {
      state: mcpState(7, session, {
        revision: 2, enabled: true, serverId: 'srv-1', endpoint: 'http://127.0.0.1:5555/mcp',
        clientConnected: true, activeResources: 1, exitBlocked: true,
      }),
      receipt: null,
      connection: null,
    },
  });
  await settle();
  assert.equal(api.assistantExitBlocked.value, true);
  assert.equal(api.mcpExitBlocked.value, true);
  assert.equal(api.mediaDisposalAction.value, true, '退出阻断时前往素材画布入口可见');

  // 运行中读失败：桥 failClosed 只清可见状态，不得当作已处置。
  ipc.emitAssistantInvalidation({ revision: 2 });
  ipc.emitMcpInvalidation({ revision: 2 });
  await settle();
  ipc.assistantFailAt(0, new Error('synthetic read failure'));
  ipc.mcpFailAt(0, new Error('synthetic read failure'));
  await settle();
  assert.equal(api.assistantState.value, null);
  assert.equal(api.mcpState.value, null);
  assert.equal(api.assistantExitBlocked.value, true, 'failClosed 不解除助手退出阻断');
  assert.equal(api.mcpExitBlocked.value, true, 'failClosed 不解除 MCP 退出阻断');
  assert.equal(api.mediaDisposalAction.value, true, '前往素材画布入口不得因状态失联消失');
  assert.ok(api.exitBannerText.value.includes('内置助手'));

  // 只有当前 document 的成功新状态才明确解除。
  ipc.emitAssistantInvalidation({ revision: 3 });
  ipc.emitMcpInvalidation({ revision: 3 });
  await settle();
  ipc.assistantReplyAt(0, {
    ok: true, reply: { state: assistantState(7, session, { revision: 3 }), receipt: null },
  });
  ipc.mcpReplyAt(0, {
    ok: true, reply: { state: mcpState(7, session, { revision: 3, controlRevision: 2 }), receipt: null, connection: null },
  });
  await settle();
  assert.equal(api.assistantExitBlocked.value, false);
  assert.equal(api.mcpExitBlocked.value, false);
  assert.equal(api.mediaDisposalAction.value, false);
  shell.instance.unmount();
});

test('generation 状态失联时旧助手/MCP 状态不得解除退出提示', async () => {
  const shell = await mountedShell();
  const { api } = shell;
  api.generationState.value = generationState(7, 'frame-1');
  api.assistantState.value = assistantState(7, 'frame-1', { exitBlocked: true });
  api.mcpState.value = mcpState(7, 'frame-1', { exitBlocked: true });
  assert.equal(api.assistantExitBlocked.value, true);
  assert.equal(api.mcpExitBlocked.value, true);
  api.generationState.value = null;
  api.assistantState.value = assistantState(7, 'frame-1', { revision: 2 });
  api.mcpState.value = mcpState(7, 'frame-1', { revision: 2 });
  assert.equal(api.assistantExitLatch.value, true);
  assert.equal(api.mcpExitLatch.value, true);
  assert.equal(api.mediaDisposalAction.value, true);
  shell.instance.unmount();
});

test('iframe reload 保留最近确认的助手/MCP 退出阻断，成功新状态抵达后才解除', async () => {
  const shell = await mountedShell();
  await connect(shell);
  const { ipc, frame, api } = shell;
  const session = desktopSent(frame)[0].message.session;
  api.generationState.value = generationState(7, session);
  await settle();
  ipc.assistantReplyAt(0, {
    ok: true, reply: { state: assistantState(7, session, { exitBlocked: true }), receipt: null },
  });
  ipc.mcpReplyAt(0, {
    ok: true,
    reply: {
      state: mcpState(7, session, {
        revision: 2, enabled: true, serverId: 'srv-1', endpoint: 'http://127.0.0.1:5555/mcp', exitBlocked: true,
      }),
      receipt: null,
      connection: null,
    },
  });
  await settle();
  assert.equal(api.assistantExitBlocked.value, true);
  assert.equal(api.mcpExitBlocked.value, true);

  // iframe reload：装载代际重置，旧状态与新 permission 都清空。
  api.onFrameLoad();
  await settle();
  const reloadedSession = api.bridge.currentSession;
  assert.notEqual(reloadedSession, session);
  assert.equal(api.assistantState.value, null);
  assert.equal(api.mcpState.value, null);
  assert.equal(api.assistantExitBlocked.value, true, 'reload 的 failClosed 不解除助手阻断');
  assert.equal(api.mcpExitBlocked.value, true, 'reload 的 failClosed 不解除 MCP 阻断');
  assert.equal(api.mediaDisposalAction.value, true, 'reload 后前往素材画布入口保留');
  assert.ok(api.exitBannerText.value.includes('内置助手'));

  // 新装载的桌面握手完成后再接上同一 document。
  ipc.replyAt(ipc.pendingCount - 1, reply(projectState(1, false)));
  await settle();
  api.generationState.value = generationState(7, reloadedSession);
  await settle();
  assert.equal(ipc.assistantPendingCount, 1);
  assert.equal(ipc.mcpPendingCount, 1);
  assert.equal(ipc.assistantCommands.at(-1).documentRevision, 7);
  assert.equal(ipc.mcpCommands.at(-1).documentRevision, 7);
  ipc.assistantReplyAt(0, {
    ok: true, reply: { state: assistantState(7, reloadedSession, { revision: 2 }), receipt: null },
  });
  ipc.mcpReplyAt(0, {
    ok: true, reply: { state: mcpState(7, reloadedSession, { revision: 3 }), receipt: null, connection: null },
  });
  await settle();
  assert.equal(api.assistantExitBlocked.value, false);
  assert.equal(api.mcpExitBlocked.value, false);
  assert.equal(api.mediaDisposalAction.value, false);
  shell.instance.unmount();
});

test('代际切换：旧 MCP 详情立即清空，延迟旧回包不可见，成功新状态才解除阻断', async () => {
  const shell = await mountedShell();
  await connect(shell);
  const { ipc, frame, api } = shell;
  const session = desktopSent(frame)[0].message.session;
  const token = 'c'.repeat(64);
  const endpoint = 'http://127.0.0.1:5555/mcp';
  api.generationState.value = generationState(7, session);
  await settle();
  ipc.assistantReplyAt(0, {
    ok: true, reply: { state: assistantState(7, session), receipt: null },
  });
  ipc.mcpReplyAt(0, {
    ok: true,
    reply: {
      state: mcpState(7, session, {
        revision: 2, enabled: true, serverId: 'srv-1', endpoint, clientConnected: true, activeResources: 1, exitBlocked: true,
      }),
      receipt: null,
      connection: null,
    },
  });
  await settle();
  assert.equal(api.mcpExitBlocked.value, true);

  // 子页已打开详情回执但宿主延迟：旧 token 只在这一次延迟回包里。
  api.onMessage(childEvent(frame.contentWindow, {
    channel: MCP_CHANNEL, type: 'request', session, id: 1, command: { type: 'connection' },
  }));
  await settle();
  assert.equal(ipc.mcpCommands.at(-1).documentRevision, 7);
  const delayedIndex = ipc.mcpPendingCount - 1;
  const delayedOldDetails = {
    ok: true,
    reply: {
      state: mcpState(7, session, {
        revision: 3, enabled: true, serverId: 'srv-1', endpoint, clientConnected: true, activeResources: 1, exitBlocked: true,
      }),
      receipt: null,
      connection: { serverId: 'srv-1', endpoint, token, protocolVersion: '2025-03-26' },
    },
  };

  // 代际切换：先同步推 null 清旧连接/token，再异步读新状态。
  api.generationState.value = generationState(8, session);
  await settle();
  assert.equal(api.mcpState.value, null, '旧详情在延迟窗口不可见');
  const mcpStates = frame.sent.filter(item => item.message.channel === MCP_CHANNEL && item.message.type === 'state');
  assert.equal(mcpStates.at(-1).message.state, null, '子页立即收到 null 清旧连接');
  assert.equal(api.mcpExitBlocked.value, true, '退出阻断保留到成功新状态');
  assert.equal(api.mediaDisposalAction.value, true);
  assert.equal(ipc.mcpCommands.at(-1).documentRevision, 8, '随后读取新代际状态');

  ipc.mcpReplyAt(delayedIndex, delayedOldDetails);
  await settle();
  const rejected = frame.sent.filter(item => item.message.channel === MCP_CHANNEL && item.message.type === 'reply').at(-1);
  assert.deepEqual(rejected.message.result, { ok: false, code: 'stale_session' });
  assert.equal(
    JSON.stringify(frame.sent.filter(item => item.message.channel === MCP_CHANNEL)).includes(token),
    false,
    '旧 token 在任何延迟窗口都不进入子页',
  );

  ipc.mcpReplyAt(ipc.mcpPendingCount - 1, {
    ok: true, reply: { state: mcpState(8, session, { revision: 4 }), receipt: null, connection: null },
  });
  await settle();
  assert.equal(api.mcpState.value.documentRevision, 8);
  assert.equal(api.mcpExitBlocked.value, false, '当前 document 成功状态明确解除');
  assert.equal(api.mediaDisposalAction.value, false);
  shell.instance.unmount();
});
