const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const vue = require('vue');

/**
 * WorkbenchView 的脚本级回归：执行真实 <script setup>，用受控 IPC 模拟
 * 事件先到、回包丢失、旧查询与清空竞争。不渲染 DOM，也不伪造“已验证的
 * 画布渲染”；Vue Flow 呈现由真实窗口专项负责。
 */

function transpile(source, filename) {
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: filename,
  }).outputText;
}

/** 受控 IPC：命令可排队应答/拒绝，事件可随时注入。 */
function makeIpc(initialTheme = null) {
  const commands = [];
  let pending = [];
  let eventHandler = null;
  let themeHandler = null;
  let themePulls = 0;
  let themeState = initialTheme;
  return {
    commands,
    get themePulls() {
      return themePulls;
    },
    setThemeHandler(handler) {
      themeHandler = handler;
    },
    emitTheme(payload) {
      // 与平台监听同口径：非法负载按 null 交回，不写入上一份主题。
      themeHandler?.(require('../.test-build/theme.js').parseThemeEvent(payload));
    },
    pullThemeState() {
      themePulls += 1;
      return Promise.resolve(themeState);
    },
    dispatch(command) {
      commands.push(JSON.parse(JSON.stringify(command)));
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
      });
    },
    get pendingCount() {
      return pending.length;
    },
    reply(payload) {
      const next = pending.shift();
      assert.ok(next, '没有在等的 IPC 回包');
      next.resolve(payload);
    },
    replyAt(index, payload) {
      const next = pending.splice(index, 1)[0];
      assert.ok(next, `没有第 ${index} 个在等的 IPC 回包`);
      next.resolve(payload);
    },
    fail() {
      const next = pending.shift();
      assert.ok(next, '没有在等的 IPC 回包');
      next.reject(new Error('synthetic ipc failure'));
    },
    failAt(index) {
      const next = pending.splice(index, 1)[0];
      assert.ok(next, `没有第 ${index} 个在等的 IPC 回包`);
      next.reject(new Error('synthetic ipc failure'));
    },
    setEventHandler(handler) {
      eventHandler = handler;
    },
    emit(payload) {
      eventHandler?.(payload);
    },
  };
}

function hostState(revision, dirty, exitBlocked = false) {
  return { revision, dirty, exitBlocked };
}

/** 编译纯几何模块：菜单窗口内钳制的直接单测，不经组件。用宿主 realm 的
 * Function 执行，deepStrictEqual 才能与字面量按同原型比较。 */
function loadMenuPosition() {
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(__dirname, '../src/app/workbench/menuPosition.ts'), 'utf8');
  const code = transpile(source, 'menuPosition.ts');
  new Function('exports', 'module', 'require', code)(module.exports, module, () => {
    throw new Error('menuPosition.ts should not require anything');
  });
  return module.exports;
}

function component(ipc) {
  const viewPath = path.join(__dirname, '../src/app/WorkbenchView.vue');
  const adapterPath = path.join(__dirname, '../src/app/workbench/flowAdapter.ts');
  const menuPositionPath = path.join(__dirname, '../src/app/workbench/menuPosition.ts');
  const source = fs.readFileSync(viewPath, 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
  const script = transpile(source + `
    module.exports.probe = {
      editor, docVersion, lockVersion, restoreEpoch, inputEpoch,
      activeCanvas, hostState, hostProblem, canvasProblem, showContinueRecovery,
      ensureEditing, runEdit, undo, redo, refreshState, consumeHostState,
      requestDiscard, requestContinueEditing, addFromLibrary, insertTemplate,
      switchCanvas, onSelectNode, onSelectEdge, onMoveNode, onCanvasConnect,
      onCanvasConnectRejected, submitConnect, connectFrom, connectTo,
      commitAction, actionConfig, selection,
      conditionForm, conditionFormUncommitted, submitConditionForm,
      setConditionFormKind, setConditionFormName, setConditionFormValue,
      setConditionFormPriority, edgeSelectionInfo, conditionSummary,
      contextMenu, menuSubOpen, menuGroups, libraryOpen, themeVars,
      onCanvasContext, openCanvasMenu, closeCanvasMenu, addFromMenu,
    };
  `, viewPath);
  const adapterScript = transpile(fs.readFileSync(adapterPath, 'utf8'), adapterPath);
  const menuPositionScript = transpile(fs.readFileSync(menuPositionPath, 'utf8'), menuPositionPath);

  const mountedCallbacks = [];
  const beforeUnmount = [];
  const scope = vue.effectScope();
  const exported = { exports: {} };
  const adapterExports = { exports: {} };
  const menuPositionExports = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === 'vue') {
        return {
          ...vue,
          onMounted(callback) { mountedCallbacks.push(callback); },
          onBeforeUnmount(callback) { beforeUnmount.push(callback); },
        };
      }
      if (name === '@vue-flow/core/dist/style.css' || name === '@vue-flow/core/dist/theme-default.css') return {};
      if (name === './workbench/WorkbenchCanvas.vue') return {};
      if (name === './workbench/flowAdapter') {
        return vm.runInNewContext(adapterScript, {
          module: adapterExports,
          exports: adapterExports.exports,
          require(adapterName) {
            if (adapterName === '@vue-flow/core') {
              return { MarkerType: { ArrowClosed: 'arrowclosed' } };
            }
            if (adapterName === '../../core/workbench') {
              return require(path.join(__dirname, '../.test-build/workbench.js'));
            }
            throw new Error(`Unexpected adapter dependency: ${adapterName}`);
          },
        }, { filename: adapterPath });
      }
      if (name === './workbench/menuPosition') {
        return vm.runInNewContext(menuPositionScript, {
          module: menuPositionExports,
          exports: menuPositionExports.exports,
        }, { filename: menuPositionPath });
      }
      if (name === '../platform/tauri') {
        return {
          createThemeStateReceiver: (handler) => ({
            onEvent: handler,
            pull: () => ipc.pullThemeState().then((payload) => {
              if (payload !== null) handler(payload);
              return payload;
            }),
            close() {},
          }),
          dispatchWorkbenchCommand: (command) => ipc.dispatch(command),
          listenWorkbenchEvents: (handler) => {
            ipc.setEventHandler(handler);
            return Promise.resolve(() => {});
          },
          listenThemeEvents: (handler) => {
            ipc.setThemeHandler(handler);
            return Promise.resolve(() => {});
          },
        };
      }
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

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 挂载并完成初始 state 读取（revision 1、未 dirty）。 */
async function mountedView(initialTheme = null) {
  const ipc = makeIpc(initialTheme);
  const instance = component(ipc);
  const mounting = instance.mount();
  await tick();
  ipc.reply(hostState(1, false, false));
  await mounting;
  await tick();
  return { ipc, instance, api: instance.api };
}

/** 走真实 begin_edit 握手把编辑解锁（dirty=true, revision=2）；不产生编辑。 */
async function unlockWithBeginEdit(view) {
  const gate = view.api.ensureEditing();
  await tick();
  assert.deepEqual(view.ipc.commands.at(-1), { type: 'begin_edit', expectedRevision: 1 });
  view.ipc.reply(hostState(2, true, false));
  assert.equal(await gate, null);
  await tick();
  assert.equal(view.api.editor.editUnlocked, true);
  assert.equal(view.api.editor.canvas('animation').nodes.length, 0);
}

/** 解锁后添加两个动画片段并真实连线，返回最后一条边（默认 completed）。 */
async function connectedClips(view) {
  await unlockWithBeginEdit(view);
  view.api.addFromLibrary('anim_clip');
  await tick();
  view.api.addFromLibrary('anim_clip');
  await tick();
  const [from, to] = view.api.editor.canvas('animation').nodes;
  view.api.onCanvasConnect('animation', { fromNodeId: from.id, fromPortId: 'out', toNodeId: to.id, toPortId: 'in' });
  await tick();
  return view.api.editor.canvas('animation').edges.at(-1);
}

test('旧工作台只读主题：监听映射 --h/--cm、复位清空，并在装载后补拉一次', async () => {
  const template = fs.readFileSync(
    path.join(__dirname, '../src/app/WorkbenchView.vue'),
    'utf8',
  );
  assert.match(template, /class="wb-root themed"/, '主题变量必须落在本窗 .themed 根节点');
  assert.match(template, /:style="themeVars"/, '根节点必须消费只读主题变量');
  const view = await mountedView();
  try {
    assert.equal(view.ipc.themePulls, 1, '装载后必须补拉一次宿主缓存主题');
    assert.deepEqual({ ...view.api.themeVars.value }, {});
    view.ipc.emitTheme({ hue: 210, chroma: 0.7, mode: 'dark' });
    assert.deepEqual({ ...view.api.themeVars.value }, { '--h': '210', '--cm': '0.7' });
    // 复位值回到令牌基准；非法负载保持上一份主题，不写回主窗。
    view.ipc.emitTheme({ hue: 150, chroma: 1, mode: 'light' });
    assert.deepEqual({ ...view.api.themeVars.value }, {});
    view.ipc.emitTheme({ hue: '210' });
    assert.deepEqual({ ...view.api.themeVars.value }, {});
  } finally {
    view.instance.unmount();
  }
});

test('工作台启动补拉通过主题接收器更新 .themed 变量', async () => {
  const view = await mountedView({ hue: 210, chroma: 0.7, mode: 'dark' });
  try {
    assert.deepEqual({ ...view.api.themeVars.value }, { '--h': '210', '--cm': '0.7' });
  } finally {
    view.instance.unmount();
  }
});

test('首次编辑不再被 pending_begin 拒绝：先发 begin_edit，回执后解锁并落节点', async () => {
  const view = await mountedView();
  try {
    assert.equal(view.api.editor.editLock, 'pending_begin');
    view.api.addFromLibrary('anim_clip');
    await tick();
    // 修复点：pending_begin 必须触发 begin_edit 命令，而不是直接拒绝。
    assert.deepEqual(view.ipc.commands.at(-1), { type: 'begin_edit', expectedRevision: 1 });
    view.ipc.reply(hostState(2, true, false));
    await tick();
    assert.equal(view.api.editor.editUnlocked, true);
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1);
    assert.equal(view.api.docVersion.value, 1);
    assert.equal(view.api.canvasProblem.value, null);
  } finally {
    view.instance.unmount();
  }
});

test('事件先到：begin_edit 在途时 dirty 事件先行解锁，回包幂等收口', async () => {
  const view = await mountedView();
  try {
    view.api.addFromLibrary('anim_clip');
    await tick();
    view.ipc.emit(hostState(2, true, false));
    assert.equal(view.api.editor.editUnlocked, true, '事件先到即以宿主为准解锁');
    view.ipc.reply(hostState(2, true, false));
    await tick();
    assert.equal(view.api.editor.editUnlocked, true);
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1, '同一编辑只落一次节点');
  } finally {
    view.instance.unmount();
  }
});

test('回包丢失且命令已生效：catch 内的状态重读解锁编辑，且不重发 begin_edit', async () => {
  const view = await mountedView();
  try {
    view.api.addFromLibrary('anim_clip');
    await tick();
    view.ipc.fail();
    await tick();
    assert.match(view.api.hostProblem.value, /开始编辑的结果未确认/);
    assert.equal(view.api.editor.editUnlocked, false, '未确认期间保持锁定');
    // catch 内自动 refreshState：state 命令已发出且没有被占用挡住。
    assert.equal(view.ipc.commands.at(-1).type, 'state');
    view.ipc.reply(hostState(2, true, false));
    await tick();
    assert.equal(view.api.editor.editUnlocked, true);
    // 解锁后的编辑不再需要新的 begin_edit。
    const before = view.ipc.commands.length;
    view.api.addFromLibrary('anim_clip');
    await tick();
    assert.equal(view.ipc.commands.length, before, 'dirty 后本地继续编辑不发命令');
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1);
  } finally {
    view.instance.unmount();
  }
});

test('回包丢失且命令未生效：状态重读回到待确认，下一次编辑重发 begin_edit', async () => {
  const view = await mountedView();
  try {
    view.api.addFromLibrary('anim_clip');
    await tick();
    view.ipc.fail();
    await tick();
    view.ipc.reply(hostState(1, false, false));
    await tick();
    assert.equal(view.api.editor.editLock, 'pending_begin');
    assert.equal(view.api.editor.canvas('animation').nodes.length, 0);
    view.api.addFromLibrary('anim_clip');
    await tick();
    assert.deepEqual(view.ipc.commands.at(-1), { type: 'begin_edit', expectedRevision: 1 });
    view.ipc.reply(hostState(2, true, false));
    await tick();
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1);
  } finally {
    view.instance.unmount();
  }
});

test('discard 成功回执：清空两类草稿并回到待确认，不再停留 resetting', async () => {
  const view = await mountedView();
  try {
    await unlockWithBeginEdit(view);
    view.api.addFromLibrary('anim_clip');
    await tick();
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1);
    view.api.requestDiscard();
    await tick();
    assert.deepEqual(view.ipc.commands.at(-1), { type: 'discard', expectedRevision: 2 });
    const versionBeforeDiscard = view.api.docVersion.value;
    view.ipc.reply(hostState(3, false, false));
    await tick();
    // 修复点：resetting + dirty=false 必须清空草稿，不能永久 resetting。
    assert.equal(view.api.editor.canvas('animation').nodes.length, 0);
    assert.equal(view.api.editor.canvas('generation').nodes.length, 0);
    assert.equal(view.api.editor.editLock, 'pending_begin');
    assert.ok(view.api.docVersion.value > versionBeforeDiscard, '清空推进文档版本以驱动画布重建');
  } finally {
    view.instance.unmount();
  }
});

test('discard 在途 dirty 事件不解锁；结果未知后同版本 dirty 保持锁定，显式恢复解锁', async () => {
  const view = await mountedView();
  try {
    await unlockWithBeginEdit(view);
    view.api.addFromLibrary('anim_clip');
    await tick();
    view.api.requestDiscard();
    await tick();
    // 清空在途时（例如主窗先阻止退出）事件 dirty=true：不得解锁。
    view.ipc.emit(hostState(3, true, true));
    assert.equal(view.api.editor.editUnlocked, false);
    assert.equal(view.api.editor.editLock, 'resetting');
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1, '清空在途草稿保留');
    // 回包失败：结果未知。重读同版本 dirty 不能证明旧 discard 未执行。
    view.ipc.fail();
    await tick();
    assert.equal(view.ipc.commands.at(-1).type, 'state');
    // 修复点：未知清空后同版本 dirty 不再解锁，保持锁定并保留草稿。
    view.ipc.reply(hostState(3, true, true));
    await tick();
    assert.equal(view.api.editor.editUnlocked, false, '结果未知的清空保持锁定');
    assert.equal(view.api.editor.editLock, 'unconfirmed');
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1, '草稿保留');
    assert.equal(view.api.showContinueRecovery.value, true, '提供显式继续编辑恢复');
    const discardCount = view.ipc.commands.filter((command) => command.type === 'discard').length;
    assert.equal(discardCount, 1, '结果未知时不重发 discard');
    // 显式继续编辑：宿主 dirty 下推进版本，使旧 discard(2) 失效并保留草稿。
    view.api.requestContinueEditing();
    await tick();
    assert.deepEqual(view.ipc.commands.at(-1), { type: 'continue_editing', expectedRevision: 3 });
    view.ipc.reply(hostState(4, true, true));
    await tick();
    assert.equal(view.api.editor.editUnlocked, true, '显式恢复后解锁');
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1, '恢复保留草稿');
    assert.equal(view.api.showContinueRecovery.value, false);
  } finally {
    view.instance.unmount();
  }
});

test('discard 回包丢失且宿主已清空：状态重读裁决清空，不重发 discard', async () => {
  const view = await mountedView();
  try {
    await unlockWithBeginEdit(view);
    view.api.addFromLibrary('anim_clip');
    await tick();
    view.api.requestDiscard();
    await tick();
    view.ipc.fail();
    await tick();
    view.ipc.reply(hostState(3, false, false));
    await tick();
    assert.equal(view.api.editor.canvas('animation').nodes.length, 0);
    assert.equal(view.api.editor.editLock, 'pending_begin');
    const discardCount = view.ipc.commands.filter((command) => command.type === 'discard').length;
    assert.equal(discardCount, 1, '未知清空不得重发');
  } finally {
    view.instance.unmount();
  }
});

test('discard 回包丢失且宿主未清空：同版本 dirty 保持锁定，继续编辑裁决旧清空并保留草稿', async () => {
  const view = await mountedView();
  try {
    await unlockWithBeginEdit(view);
    view.api.addFromLibrary('anim_clip');
    await tick();
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1);
    view.api.requestDiscard();
    await tick();
    assert.deepEqual(view.ipc.commands.at(-1), { type: 'discard', expectedRevision: 2 });
    view.ipc.fail();
    await tick();
    assert.equal(view.ipc.commands.at(-1).type, 'state');
    // 领队复现场景：dirty revision=2 的重读不能证明旧 discard 未执行。
    // 修复点（红）：旧代码在此解锁并允许新编辑，随后旧 discard 的 clean
    // 事件会把新编辑一并清掉；修复后必须保持锁定。
    view.ipc.reply(hostState(2, true, false));
    await tick();
    assert.equal(view.api.editor.editUnlocked, false, '同版本 dirty 必须保持锁定');
    assert.equal(view.api.editor.editLock, 'unconfirmed');
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1, '草稿保留');
    assert.equal(view.api.showContinueRecovery.value, true, '提供显式继续编辑恢复');
    const discardCount = view.ipc.commands.filter((command) => command.type === 'discard').length;
    assert.equal(discardCount, 1, '不自动重发 discard');

    // 继续编辑：宿主在 dirty 下受理并推进版本，旧 discard(2) 从此失效。
    view.api.requestContinueEditing();
    await tick();
    assert.deepEqual(view.ipc.commands.at(-1), { type: 'continue_editing', expectedRevision: 2 });
    view.ipc.reply(hostState(3, true, false));
    await tick();
    assert.equal(view.api.editor.editUnlocked, true, '显式恢复后解锁');
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1, '恢复保留草稿');
    assert.equal(view.api.showContinueRecovery.value, false);
    // 新一轮编辑落在保留的草稿上；旧 discard 若此刻迟到也不得清掉（见并发用例）。
    view.api.addFromLibrary('anim_clip');
    await tick();
    assert.equal(view.api.editor.canvas('animation').nodes.length, 2);
    assert.equal(view.api.editor.editUnlocked, true);
  } finally {
    view.instance.unmount();
  }
});

test('保留先成功：清空在途时继续编辑先受理，旧 discard 迟到失败不改新一轮', async () => {
  const view = await mountedView();
  try {
    await unlockWithBeginEdit(view);
    // 主窗已暂缓退出：退出横幅的「继续编辑」可用。
    view.ipc.emit(hostState(2, true, true));
    await tick();
    view.api.addFromLibrary('anim_clip');
    await tick();
    view.api.requestDiscard();
    await tick();
    assert.deepEqual(view.ipc.commands.at(-1), { type: 'discard', expectedRevision: 2 });
    // 并发命令：清空在途时用户显式继续编辑，两条命令同时在途；重复点击被防重。
    const before = view.ipc.commands.length;
    view.api.requestDiscard();
    view.api.requestContinueEditing();
    view.api.requestContinueEditing();
    await tick();
    assert.equal(view.ipc.commands.length, before + 1, '继续编辑只发一次，discard 不重发');
    assert.deepEqual(view.ipc.commands.at(-1), { type: 'continue_editing', expectedRevision: 2 });
    // 继续编辑先被宿主受理：推进版本并保留 dirty。
    view.ipc.replyAt(1, hostState(3, true, false));
    await tick();
    assert.equal(view.api.editor.editUnlocked, true, '旧 discard(2) 失效，解锁保留草稿');
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1);
    view.api.addFromLibrary('anim_clip');
    await tick();
    assert.equal(view.api.editor.canvas('animation').nodes.length, 2, '新一轮编辑落在保留草稿上');
    // 旧 discard 迟到被宿主版本拒绝：不得改写新一轮的锁或草稿，也不触发重读。
    view.ipc.fail();
    await tick();
    assert.equal(view.api.editor.editUnlocked, true);
    assert.equal(view.api.editor.canvas('animation').nodes.length, 2);
    assert.equal(view.ipc.commands.at(-1).type, 'continue_editing', '旧命令失败不触发状态重读');
  } finally {
    view.instance.unmount();
  }
});

test('旧清空先成功：继续编辑被版本拒绝，权威 clean 状态收口清空', async () => {
  const view = await mountedView();
  try {
    await unlockWithBeginEdit(view);
    view.api.addFromLibrary('anim_clip');
    await tick();
    view.api.requestDiscard();
    await tick();
    view.ipc.fail();
    await tick();
    view.ipc.reply(hostState(2, true, false));
    await tick();
    assert.equal(view.api.editor.editUnlocked, false);
    // 宿主实际已执行旧 discard（clean revision=3）：继续编辑(2) 被版本拒绝。
    view.api.requestContinueEditing();
    await tick();
    assert.deepEqual(view.ipc.commands.at(-1), { type: 'continue_editing', expectedRevision: 2 });
    view.ipc.fail();
    await tick();
    assert.equal(view.ipc.commands.at(-1).type, 'state', '版本拒绝后重读权威状态');
    view.ipc.reply(hostState(3, false, false));
    await tick();
    assert.equal(view.api.editor.canvas('animation').nodes.length, 0, '旧清空已执行：按权威状态清空');
    assert.equal(view.api.editor.editLock, 'pending_begin');
    assert.equal(view.api.showContinueRecovery.value, false);
  } finally {
    view.instance.unmount();
  }
});

test('旧状态与新编辑交错：恢复后旧修订事件被丢弃，新一轮草稿不受影响', async () => {
  const view = await mountedView();
  try {
    await unlockWithBeginEdit(view);
    view.api.addFromLibrary('anim_clip');
    await tick();
    view.api.requestDiscard();
    await tick();
    view.ipc.fail();
    await tick();
    view.ipc.reply(hostState(2, true, false));
    await tick();
    view.api.requestContinueEditing();
    await tick();
    view.ipc.reply(hostState(3, true, false));
    await tick();
    assert.equal(view.api.editor.editUnlocked, true);
    view.api.addFromLibrary('anim_clip');
    await tick();
    assert.equal(view.api.editor.canvas('animation').nodes.length, 2);
    // 旧一轮的迟到状态事件：修订更旧，按单调守卫丢弃。
    view.ipc.emit(hostState(2, true, false));
    await tick();
    assert.equal(view.api.hostState.value.revision, 3, '旧修订事件被丢弃');
    assert.equal(view.api.editor.canvas('animation').nodes.length, 2);
    assert.equal(view.api.editor.editUnlocked, true);
    // 同版本幂等事件不改变状态。
    view.ipc.emit(hostState(3, true, false));
    await tick();
    assert.equal(view.api.editor.canvas('animation').nodes.length, 2);
    assert.equal(view.api.editor.editUnlocked, true);
  } finally {
    view.instance.unmount();
  }
});

test('卸载后迟到的命令回包与失败不再改写组件状态', async () => {
  const view = await mountedView();
  try {
    await unlockWithBeginEdit(view);
    view.api.addFromLibrary('anim_clip');
    await tick();
    view.api.requestDiscard();
    await tick();
    assert.equal(view.api.editor.editLock, 'resetting');
    view.instance.unmount();
    // 卸载后 discard 回包到达：不清空、不裁决，状态保持卸载前快照。
    view.ipc.reply(hostState(3, false, false));
    await tick();
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1, '卸载后回包不清空草稿');
    assert.equal(view.api.hostState.value.revision, 2, '卸载后回包不收口');
    assert.equal(view.api.editor.editLock, 'resetting', '卸载后回包不改变锁定');
    // 卸载后继续编辑的失败同样被忽略。
    view.api.requestContinueEditing();
    await tick();
    view.ipc.fail();
    await tick();
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1);
    assert.equal(view.api.editor.editLock, 'resetting', '迟到失败不改写卸载前状态');
  } finally {
    view.instance.unmount();
  }
});

test('旧修订回包与事件被丢弃；同版本事件幂等', async () => {
  const view = await mountedView();
  try {
    await unlockWithBeginEdit(view);
    // 旧查询回包：revision 低于已知值，丢弃。
    view.ipc.emit(hostState(1, false, false));
    assert.equal(view.api.hostState.value.revision, 2);
    assert.equal(view.api.editor.editUnlocked, true, '过期事件不得改写解锁状态');
    // 同版本重复事件：幂等。
    view.ipc.emit(hostState(2, true, false));
    assert.equal(view.api.editor.editUnlocked, true);
    assert.equal(view.api.editor.canvas('animation').nodes.length, 0);
  } finally {
    view.instance.unmount();
  }
});

test('编辑被拒绝时推进 restoreEpoch 驱动画布复原，且文档版本不变', async () => {
  // 状态未读取时闸门直接拒绝，不触发 begin_edit。
  const ipc = makeIpc();
  const instance = component(ipc);
  const api = instance.api;
  const mounting = instance.mount();
  await tick();
  ipc.fail();
  await mounting;
  await tick();
  try {
    const epochBefore = api.restoreEpoch.value;
    api.onMoveNode('animation', 'wb-n-404', 50, 60);
    await tick();
    assert.equal(api.restoreEpoch.value, epochBefore + 1, '闸门拒绝要求画布复原');
    assert.equal(api.docVersion.value, 0);
    assert.notEqual(api.canvasProblem.value, null);
    assert.equal(ipc.commands.every((command) => command.type === 'state'), true, '闸门拒绝不发明令');

    // 正常解锁后添加节点，再拒绝一次未知节点的移动。
    // 闸门拒绝期间后台已发起一次 state 重读，先应答它再解锁。
    ipc.reply(hostState(1, false, false));
    await tick();
    const gate = api.ensureEditing();
    await tick();
    ipc.reply(hostState(2, true, false));
    assert.equal(await gate, null);
    api.addFromLibrary('anim_clip');
    await tick();
    assert.equal(api.docVersion.value, 1);
    const docBefore = api.docVersion.value;
    api.onMoveNode('animation', 'wb-n-404', 10, 10);
    await tick();
    assert.equal(api.restoreEpoch.value, epochBefore + 2, '编辑拒绝再次要求复原');
    assert.equal(api.docVersion.value, docBefore);
    // 同一位置移动是 no-op 成功：不推进复原纪元。
    const node = api.editor.canvas('animation').nodes[0];
    api.onMoveNode('animation', node.id, node.x, node.y);
    await tick();
    assert.equal(api.restoreEpoch.value, epochBefore + 2);
  } finally {
    instance.unmount();
  }
});

test('事件携带来源画布：非当前页的移动/选择不串画布，撤销重做按画布独立', async () => {
  const view = await mountedView();
  try {
    await unlockWithBeginEdit(view);
    view.api.addFromLibrary('anim_clip');
    await tick();
    view.api.switchCanvas('generation');
    view.api.addFromLibrary('gen_prompt');
    await tick();
    const clipId = view.api.editor.canvas('animation').nodes[0].id;
    const promptId = view.api.editor.canvas('generation').nodes[0].id;
    const clipStartX = view.api.editor.canvas('animation').nodes[0].x;
    const promptStartX = view.api.editor.canvas('generation').nodes[0].x;
    assert.notEqual(clipId, promptId);

    // 当前页是生成画布：动画画布的事件仍写入动画草稿（事件来源画布优先）。
    view.api.onMoveNode('animation', clipId, 33, 44);
    await tick();
    view.api.onMoveNode('generation', promptId, 55, 66);
    await tick();
    assert.equal(view.api.editor.canvas('animation').nodes[0].x, 33);
    assert.equal(view.api.editor.canvas('generation').nodes[0].x, 55);

    view.api.onSelectNode('generation', promptId);
    assert.equal(view.api.selection.generation.nodeId, promptId);
    assert.equal(view.api.selection.animation.nodeId, null);

    // 生成画布撤销只回退生成编辑；动画草稿保持。
    view.api.undo();
    await tick();
    assert.equal(view.api.editor.canvas('generation').nodes[0].x, promptStartX, '撤销移动本身');
    view.api.undo();
    await tick();
    assert.equal(view.api.editor.canvas('generation').nodes.length, 0);
    assert.equal(view.api.editor.canvas('animation').nodes.length, 1, '动画草稿不受生成撤销影响');
    assert.equal(view.api.editor.canvas('animation').nodes[0].x, 33);

    view.api.switchCanvas('animation');
    view.api.undo();
    await tick();
    assert.equal(view.api.editor.canvas('animation').nodes[0].x, clipStartX, '动画画布撤销独立可用');
  } finally {
    view.instance.unmount();
  }
});

test('拖放连线按来源画布与播放方式给默认条件；循环片段用循环边界', async () => {
  const view = await mountedView();
  try {
    await unlockWithBeginEdit(view);
    view.api.addFromLibrary('anim_clip');
    await tick();
    view.api.addFromLibrary('anim_clip');
    await tick();
    const [first, second] = view.api.editor.canvas('animation').nodes;
    view.api.onCanvasConnect('animation', {
      fromNodeId: first.id, fromPortId: 'out', toNodeId: second.id, toPortId: 'in',
    });
    await tick();
    let edge = view.api.editor.canvas('animation').edges.at(-1);
    assert.deepEqual(edge.condition, { kind: 'completed' });

    // 改为循环片段后再连线：默认条件应是循环边界。
    view.api.runEdit({
      type: 'set_param', canvas: 'animation', nodeId: first.id, paramKey: 'playMode', value: '循环',
    });
    await tick();
    view.api.onCanvasConnect('animation', {
      fromNodeId: first.id, fromPortId: 'out', toNodeId: second.id, toPortId: 'in',
    });
    await tick();
    edge = view.api.editor.canvas('animation').edges.at(-1);
    assert.deepEqual(edge.condition, { kind: 'loop_boundary' });
  } finally {
    view.instance.unmount();
  }
});

test('动作级配置经命令编辑：优先级与抢占策略属于动作而不是片段', async () => {
  const view = await mountedView();
  try {
    await unlockWithBeginEdit(view);
    view.api.commitAction({ priority: 42, preemptStrategy: 'immediate', name: '睡眠' });
    await tick();
    assert.equal(view.api.actionConfig.value.priority, 42);
    assert.equal(view.api.actionConfig.value.preemptStrategy, 'immediate');
    assert.equal(view.api.actionConfig.value.name, '睡眠');
    view.api.addFromLibrary('anim_clip');
    await tick();
    // 片段参数不含优先级/可抢占布尔。
    const clipKeys = Object.keys(view.api.editor.canvas('animation').nodes[0].params);
    assert.ok(!clipKeys.includes('priority'));
    assert.ok(!clipKeys.includes('preemptible'));
    // 非法值被拒绝且文档不变。
    const versionBefore = view.api.docVersion.value;
    view.api.commitAction({ priority: 1000 });
    await tick();
    assert.equal(view.api.docVersion.value, versionBefore);
    assert.match(view.api.canvasProblem.value, /优先级/);
  } finally {
    view.instance.unmount();
  }
});

test('未连接桌面宿主（无法读取状态）时保守拒绝首编辑并触发重读', async () => {
  const ipc = makeIpc();
  const instance = component(ipc);
  const api = instance.api;
  const mounting = instance.mount();
  await tick();
  // 挂载时的初始 state 查询失败：工作台状态保持未知。
  ipc.fail();
  await mounting;
  await tick();
  try {
    assert.match(api.hostProblem.value, /无法读取工作台状态/);
    api.addFromLibrary('anim_clip');
    await tick();
    assert.match(api.canvasProblem.value, /状态尚未读取/);
    assert.equal(api.editor.canvas('animation').nodes.length, 0);
    // 用户点击“重新读取状态”成功后可正常开始编辑；先应答首编辑触发的那次
    // 自动重读，再应答显式刷新。
    api.refreshState();
    await tick();
    ipc.reply(hostState(1, false, false));
    ipc.reply(hostState(1, false, false));
    await tick();
    api.addFromLibrary('anim_clip');
    await tick();
    assert.deepEqual(ipc.commands.at(-1), { type: 'begin_edit', expectedRevision: 1 });
    ipc.reply(hostState(2, true, false));
    await tick();
    assert.equal(api.editor.canvas('animation').nodes.length, 1);
  } finally {
    instance.unmount();
  }
});

test('卸载后迟到的事件不再改写组件状态', async () => {
  const view = await mountedView();
  view.ipc.emit(hostState(5, true, false));
  await tick();
  assert.equal(view.api.hostState.value.revision, 5);
  view.instance.unmount();
  view.ipc.emit(hostState(6, false, false));
  await tick();
  assert.equal(view.api.hostState.value.revision, 5, '卸载后事件不再收口');
});

test('条件表单：切换类型→填名称→设置false→提交→切走回来/撤销重做', async () => {
  const view = await mountedView();
  try {
    const edge = await connectedClips(view);

    // 选中时序边：表单从已提交条件初始化。
    view.api.onSelectEdge('animation', edge.id);
    await tick();
    assert.equal(view.api.conditionForm.value.edgeId, edge.id);
    assert.equal(view.api.conditionForm.value.kind, 'completed');
    assert.equal(view.api.conditionFormUncommitted.value, false);

    // 修复点：切换“布尔参数”只暂存，不提交空名、不报错；名称框立即可用。
    const versionBefore = view.api.docVersion.value;
    view.api.setConditionFormKind('boolean_param');
    await tick();
    assert.equal(view.api.docVersion.value, versionBefore, '切换类型不产生提交');
    assert.equal(view.api.canvasProblem.value, null);
    assert.equal(view.api.conditionForm.value.kind, 'boolean_param');
    assert.equal(view.api.conditionFormUncommitted.value, true, '未提交状态明确可见');
    assert.equal(view.api.editor.canvas('animation').edges[0].condition.kind, 'completed', '提交态保持原条件');

    // 空名提交被结构校验拒绝：草稿保留，可直接继续填写（不再死路）。
    view.api.submitConditionForm();
    await tick();
    assert.match(view.api.canvasProblem.value, /参数名/);
    assert.equal(view.api.conditionForm.value.kind, 'boolean_param', '拒绝后草稿保留');
    assert.equal(view.api.conditionFormUncommitted.value, true);

    // 填名称 + 显式 false，经一次完整命令提交。
    view.api.setConditionFormName('isSleeping');
    view.api.setConditionFormValue(false);
    const versionBeforeSubmit = view.api.docVersion.value;
    view.api.submitConditionForm();
    await tick();
    assert.equal(view.api.canvasProblem.value, null);
    assert.deepEqual(view.api.editor.canvas('animation').edges[0].condition, {
      kind: 'boolean_param', name: 'isSleeping', value: false,
    });
    assert.equal(view.api.docVersion.value, versionBeforeSubmit + 1);
    assert.equal(view.api.conditionFormUncommitted.value, false, '提交后草稿与提交态一致');

    // 切走（选中节点）再回来：表单按已提交条件重建。
    const toNode = view.api.editor.canvas('animation').nodes[1];
    view.api.onSelectNode('animation', toNode.id);
    await tick();
    assert.equal(view.api.conditionForm.value, null, '选中节点时无条件表单');
    view.api.onSelectEdge('animation', edge.id);
    await tick();
    assert.equal(view.api.conditionForm.value.kind, 'boolean_param');
    assert.equal(view.api.conditionForm.value.name, 'isSleeping');
    assert.equal(view.api.conditionForm.value.value, false);
    assert.equal(view.api.conditionFormUncommitted.value, false);

    // 撤销回 completed 时表单按提交态重建；重做恢复布尔 false。
    view.api.undo();
    await tick();
    assert.equal(view.api.editor.canvas('animation').edges[0].condition.kind, 'completed');
    assert.equal(view.api.conditionForm.value.kind, 'completed');
    assert.equal(view.api.conditionFormUncommitted.value, false);
    view.api.redo();
    await tick();
    assert.deepEqual(view.api.editor.canvas('animation').edges[0].condition, {
      kind: 'boolean_param', name: 'isSleeping', value: false,
    });
    assert.equal(view.api.conditionForm.value.value, false);
  } finally {
    view.instance.unmount();
  }
});

test('条件草稿绑定具体边：切换选择/无关编辑/删除不串用未提交内容', async () => {
  const view = await mountedView();
  try {
    const edge = await connectedClips(view);
    const nodes = view.api.editor.canvas('animation').nodes;
    view.api.onCanvasConnect('animation', { fromNodeId: nodes[1].id, fromPortId: 'out', toNodeId: nodes[0].id, toPortId: 'in' });
    await tick();
    const edge2 = view.api.editor.canvas('animation').edges[1];

    view.api.onSelectEdge('animation', edge.id);
    await tick();
    view.api.setConditionFormKind('named_trigger');
    view.api.setConditionFormName('stale-draft');
    assert.equal(view.api.conditionFormUncommitted.value, true);

    // 切到另一条边：表单按其提交态重建，草稿不串用。
    view.api.onSelectEdge('animation', edge2.id);
    await tick();
    assert.equal(view.api.conditionForm.value.edgeId, edge2.id);
    assert.equal(view.api.conditionForm.value.kind, 'completed');
    assert.equal(view.api.conditionForm.value.name, '');
    assert.equal(view.api.conditionFormUncommitted.value, false);

    // 回到第一条边：旧未提交草稿已被丢弃。
    view.api.onSelectEdge('animation', edge.id);
    await tick();
    assert.equal(view.api.conditionForm.value.kind, 'completed');
    assert.equal(view.api.conditionForm.value.name, '');

    // 未提交期间的无关编辑（移动节点）不丢弃当前草稿。
    view.api.setConditionFormKind('boolean_param');
    view.api.setConditionFormName('keep-draft');
    view.api.onMoveNode('animation', nodes[0].id, 40, 50);
    await tick();
    assert.equal(view.api.conditionForm.value.kind, 'boolean_param', '无关编辑保留草稿');
    assert.equal(view.api.conditionForm.value.name, 'keep-draft');
    assert.equal(view.api.conditionFormUncommitted.value, true);

    // 选择切换后未等表单重建就提交：守卫拒绝串用旧草稿。
    view.api.onSelectEdge('animation', edge2.id);
    view.api.submitConditionForm();
    await tick();
    assert.match(view.api.canvasProblem.value, /未提交/);
    assert.equal(view.api.conditionForm.value.edgeId, edge2.id, '守卫后表单按当前选择重建');
    assert.equal(view.api.conditionFormUncommitted.value, false);

    // 删除当前选中的边：表单丢弃。
    view.api.runEdit({ type: 'delete_selection', canvas: 'animation', nodeIds: [], edgeIds: [edge2.id] });
    await tick();
    assert.equal(view.api.conditionForm.value, null, '删除选中边后表单丢弃');
  } finally {
    view.instance.unmount();
  }
});

test('切换画布后条件表单跟随当前画布，不跨画布保留未提交草稿', async () => {
  const view = await mountedView();
  try {
    const edge = await connectedClips(view);
    view.api.onSelectEdge('animation', edge.id);
    await tick();
    view.api.setConditionFormKind('boolean_param');
    assert.equal(view.api.conditionFormUncommitted.value, true);
    view.api.switchCanvas('generation');
    await tick();
    assert.equal(view.api.conditionForm.value, null, '生成画布无边选中，表单清空');
    view.api.switchCanvas('animation');
    await tick();
    assert.equal(view.api.conditionForm.value.edgeId, edge.id);
    assert.equal(view.api.conditionForm.value.kind, 'completed', '切回按提交态重建');
    assert.equal(view.api.conditionFormUncommitted.value, false);
  } finally {
    view.instance.unmount();
  }
});

test('条件摘要区分布尔比较值、命名触发与无名称条件', () => {
  // conditionSummary 是纯函数；经任一实例的 probe 断言文本。
  return mountedView().then(({ instance, api }) => {
    try {
      assert.equal(api.conditionSummary(null, 0), '数据连线（无条件）');
      assert.equal(api.conditionSummary({ kind: 'completed' }, 0), '片段完成 · 优先级 0');
      assert.equal(api.conditionSummary({ kind: 'loop_boundary' }, 5), '循环边界 · 优先级 5');
      assert.equal(api.conditionSummary({ kind: 'boolean_param', name: 'isSleeping', value: false }, 2), '布尔参数：isSleeping=false · 优先级 2');
      assert.equal(api.conditionSummary({ kind: 'boolean_param', name: 'isSleeping', value: true }, 2), '布尔参数：isSleeping=true · 优先级 2');
      assert.equal(api.conditionSummary({ kind: 'named_trigger', name: 'rewind' }, 7), '命名触发：rewind · 优先级 7');
    } finally {
      instance.unmount();
    }
  });
});

test('右键菜单开关不构成编辑；经菜单添加使用捕获的画布与坐标并走 begin_edit 握手', async () => {
  const view = await mountedView();
  try {
    const commandsBefore = view.ipc.commands.length;
    const versionBefore = view.api.docVersion.value;
    view.api.openCanvasMenu('animation', { screen: { x: 120, y: 90 }, flow: { x: 55, y: 66 } });
    await tick();
    assert.notEqual(view.api.contextMenu.value, null);
    assert.equal(view.api.contextMenu.value.canvas, 'animation');
    assert.equal(view.api.libraryOpen.value, false, '节点库默认收起');
    assert.deepEqual(
      [...view.api.menuGroups.value.map((group) => group.category)],
      ['播放', '时序'],
      '动画画布菜单只含动画分类',
    );
    assert.equal(view.ipc.commands.length, commandsBefore, '打开菜单不发任何命令');
    assert.equal(view.api.docVersion.value, versionBefore, '打开菜单不推进文档版本');

    view.api.closeCanvasMenu({ restoreFocus: false });
    await tick();
    assert.equal(view.api.contextMenu.value, null);
    assert.equal(view.ipc.commands.length, commandsBefore, '关闭菜单不发命令');
    assert.equal(view.api.docVersion.value, versionBefore, '关闭菜单不推进文档版本');

    // 重新打开并经菜单添加：坐标与画布使用打开时捕获的值，经 runEdit 走握手。
    view.api.openCanvasMenu('animation', { screen: { x: 120, y: 90 }, flow: { x: 55, y: 66 } });
    view.api.addFromMenu('anim_clip');
    await tick();
    assert.deepEqual(view.ipc.commands.at(-1), { type: 'begin_edit', expectedRevision: 1 });
    view.ipc.reply(hostState(2, true, false));
    await tick();
    const nodes = view.api.editor.canvas('animation').nodes;
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].x, 55, '节点落在触发点换算出的画布坐标');
    assert.equal(nodes[0].y, 66);
    assert.equal(view.api.contextMenu.value, null, '添加后菜单关闭');
  } finally {
    view.instance.unmount();
  }
});

test('切图与宿主 clean 使旧菜单失效；锁定期间经菜单添加不得绕过闸门', async () => {
  const view = await mountedView();
  try {
    await unlockWithBeginEdit(view);
    view.api.openCanvasMenu('animation', { screen: { x: 1, y: 2 }, flow: { x: 3, y: 4 } });
    await tick();
    view.api.switchCanvas('generation');
    assert.equal(view.api.contextMenu.value, null, '切图关闭旧菜单');
    const commandsBefore = view.ipc.commands.length;
    view.api.addFromMenu('anim_clip');
    await tick();
    assert.equal(view.ipc.commands.length, commandsBefore, '旧菜单意图失效：不产生编辑命令');
    assert.equal(view.api.editor.canvas('animation').nodes.length, 0, '旧意图不向已切走的图添加');
    assert.equal(view.api.editor.canvas('generation').nodes.length, 0);

    // 生成画布菜单分组不含动画分类。
    view.api.openCanvasMenu('generation', { screen: { x: 1, y: 2 }, flow: { x: 3, y: 4 } });
    assert.equal(view.api.menuGroups.value.some((group) => group.category === '播放'), false);
    assert.equal(view.api.menuGroups.value.some((group) => group.category === '生成'), true);

    // 宿主 clean 状态（草稿被清空）关闭旧菜单。
    view.ipc.emit(hostState(3, false, false));
    await tick();
    assert.equal(view.api.contextMenu.value, null, '宿主清空后旧菜单失效');

    // 清空在途（resetting 锁定）时经菜单添加：仍被 runEdit 闸门拒绝。
    view.ipc.emit(hostState(3, true, false));
    await tick();
    view.api.openCanvasMenu('generation', { screen: { x: 0, y: 0 }, flow: { x: 5, y: 6 } });
    view.api.requestDiscard();
    await tick();
    assert.deepEqual(view.ipc.commands.at(-1), { type: 'discard', expectedRevision: 3 });
    const versionBefore = view.api.docVersion.value;
    view.api.addFromMenu('gen_prompt');
    await tick();
    assert.equal(view.api.editor.canvas('generation').nodes.length, 0, '锁定期间菜单添加被拒绝');
    assert.notEqual(view.api.canvasProblem.value, null, '拒绝原因可见');
    assert.equal(view.api.docVersion.value, versionBefore, '被拒的菜单添加不改文档');
    assert.equal(view.api.contextMenu.value, null);
    view.ipc.reply(hostState(4, false, false));
    await tick();
  } finally {
    view.instance.unmount();
  }
});

test('菜单添加等待首次确认时，切图再返回或关闭菜单会取消旧意图', async () => {
  for (const cancel of ['switch', 'close']) {
    const view = await mountedView();
    try {
      view.api.openCanvasMenu('animation', { screen: { x: 120, y: 90 }, flow: { x: 55, y: 66 } });
      view.api.addFromMenu('anim_clip');
      await tick();
      assert.deepEqual(view.ipc.commands.at(-1), { type: 'begin_edit', expectedRevision: 1 });
      if (cancel === 'switch') {
        view.api.switchCanvas('generation');
        view.api.switchCanvas('animation');
      } else {
        view.api.closeCanvasMenu({ restoreFocus: false });
      }
      view.ipc.reply(hostState(2, true, false));
      await tick();
      assert.equal(view.api.editor.canvas('animation').nodes.length, 0, `${cancel} 后迟到确认不执行旧添加`);
      assert.equal(view.api.editor.canvas('generation').nodes.length, 0);
    } finally {
      view.instance.unmount();
    }
  }
});

test('clampMenuPosition：窗口边缘收拢、负锚点与超视口菜单锚点钳制', () => {
  const { clampMenuPosition, MENU_VIEWPORT_MARGIN } = loadMenuPosition();
  assert.equal(MENU_VIEWPORT_MARGIN, 8);
  // 触发点在窗口中部：原位摆放。
  assert.deepEqual(
    clampMenuPosition({ x: 200, y: 150 }, { width: 120, height: 200 }, { width: 800, height: 600 }),
    { left: 200, top: 150 },
  );
  // 靠近右/下边缘：向内收拢，保留边距。
  assert.deepEqual(
    clampMenuPosition({ x: 760, y: 520 }, { width: 120, height: 200 }, { width: 800, height: 600 }),
    { left: 800 - 120 - 8, top: 600 - 200 - 8 },
  );
  // 负坐标/越界锚点：钉在边距处。
  assert.deepEqual(
    clampMenuPosition({ x: -50, y: -10 }, { width: 120, height: 200 }, { width: 800, height: 600 }),
    { left: 8, top: 8 },
  );
  // 菜单本身大于视口：两个方向都钉在边距，不产生溢出。
  assert.deepEqual(
    clampMenuPosition({ x: 300, y: 300 }, { width: 900, height: 700 }, { width: 800, height: 600 }),
    { left: 8, top: 8 },
  );
});
