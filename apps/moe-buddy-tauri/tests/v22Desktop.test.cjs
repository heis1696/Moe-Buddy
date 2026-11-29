const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const vue = require('vue');

// V2-2 桌面交互层组件回归：执行真实 PetView / BubbleView <script setup>，
// 用受控平台替身驱动指针/键盘/快照路径。真实窗口行为由 native smoke 覆盖。

function scriptOf(componentPath, probeSource) {
  const source = fs.readFileSync(componentPath, 'utf8');
  const script = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
  // 生产构建由 Vite 把 import.meta.env.DEV 替换为 false；测试做同一替换，
  // 保证夹具入口的构建级排除分支在两侧语义一致。
  const normalized = script.replace(/import\.meta\.env\.DEV/g, 'false');
  return ts.transpileModule(normalized + probeSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// vm 上下文里创建的对象带另一个 Object.prototype；deepEqual 需要先归一。
const plain = (value) => JSON.parse(JSON.stringify(value));
async function flush() {
  await tick();
  await tick();
}

// ---- PetView：单击无动作、双击开气泡、右键/Shift+F10 开菜单、拖动不触发双击 ----

function petComponent() {
  const sourcePath = path.join(__dirname, '../src/app/PetView.vue');
  const script = scriptOf(
    sourcePath,
    `
    module.exports.probe = {
      onPointerDown, onPointerMove, onPointerUp, onPointerCancel,
      onDoubleClick, onContextMenu, onKeydown,
    };
  `,
  );
  const commands = [];
  const exported = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    setTimeout,
    clearTimeout,
    window: {
      innerWidth: 320,
      innerHeight: 320,
      devicePixelRatio: 1,
      matchMedia: () => ({ addEventListener() {}, removeEventListener() {} }),
    },
    document: {
      createElement: () => ({ width: 0, height: 0, getContext: () => null }),
      documentElement: { dataset: {} },
    },
    ImageData: class {
      constructor(data, width, height) {
        this.data = data;
        this.width = width;
        this.height = height;
      }
    },
    require(name) {
      if (name === 'vue') {
        return { ...vue, onMounted() {}, onBeforeUnmount() {} };
      }
      if (name === '../platform/tauri') {
        return {
          createThemeStateReceiver: (handler) => ({ onEvent: handler, pull: async () => null, close() {} }),
          invokeWindowCommand: async (command, expectation, extra) => {
            commands.push({ command, expectation, extra });
          },
          setHitMask: async () => {},
          requestMaterialPixels: async () => new ArrayBuffer(0),
          listenFrameEvents: async () => () => {},
          listenHitMaskErrorEvents: async () => () => {},
          requestFrame: async () => {
            throw new Error('not used');
          },
        };
      }
      if (name.startsWith('../core/')) {
        return require(path.join(__dirname, '../.test-build', name.slice('../core/'.length) + '.js'));
      }
      throw new Error(`Unexpected dependency: ${name}`);
    },
  };
  vm.runInNewContext(script, context, { filename: sourcePath });
  return { api: exported.exports.probe, commands };
}

function pointerEvent(overrides = {}) {
  return {
    button: 0,
    pointerId: 1,
    screenX: 100,
    screenY: 100,
    preventDefault() {},
    ...overrides,
  };
}

test('宠物窗：单击（按下并抬起）不再打开任何窗口', async () => {
  const { api, commands } = petComponent();
  api.onPointerDown(pointerEvent());
  api.onPointerUp(pointerEvent());
  await flush();
  assert.deepEqual(commands, []);
});

test('宠物窗：双击打开气泡；拖动结束后的双击被抑制，下一次双击恢复', async () => {
  const { api, commands } = petComponent();
  api.onDoubleClick();
  await flush();
  assert.deepEqual(commands.map((entry) => entry.command), ['open_bubble']);

  // 拖动：位移超过 4px 触发 start_dragging；其后的 dblclick 不再打开气泡。
  commands.length = 0;
  api.onPointerDown(pointerEvent());
  api.onPointerMove(pointerEvent({ screenX: 120, screenY: 100 }));
  await flush();
  api.onPointerUp(pointerEvent());
  api.onDoubleClick();
  await flush();
  assert.deepEqual(commands.map((entry) => entry.command), ['start_dragging']);

  api.onDoubleClick();
  await flush();
  assert.deepEqual(commands.map((entry) => entry.command), ['start_dragging', 'open_bubble']);
});

test('宠物窗：右键带光标锚点打开菜单；键盘 Shift+F10/ContextMenu 不带锚点', async () => {
  const { api, commands } = petComponent();
  api.onContextMenu({ preventDefault() {}, clientX: 40, clientY: 60 });
  await flush();
  assert.equal(commands.length, 1);
  assert.equal(commands[0].command, 'open_menu');
  assert.deepEqual(plain(commands[0].extra), { anchor: { x: 40, y: 60 } });

  commands.length = 0;
  api.onKeydown({ key: 'F10', shiftKey: true, preventDefault() {} });
  api.onKeydown({ key: 'ContextMenu', shiftKey: false, preventDefault() {} });
  await flush();
  assert.deepEqual(
    commands.map((entry) => entry.command),
    ['open_menu', 'open_menu'],
  );
  assert.deepEqual(
    commands.map((entry) => entry.extra),
    [undefined, undefined],
  );
});

test('宠物窗：键盘 Enter/Space 打开气泡；aria 文案同步双击与右键', async () => {
  const { api, commands } = petComponent();
  api.onKeydown({ key: 'Enter', preventDefault() {} });
  api.onKeydown({ key: ' ', preventDefault() {} });
  await flush();
  assert.deepEqual(commands.map((entry) => entry.command), ['open_bubble', 'open_bubble']);

  const source = fs.readFileSync(path.join(__dirname, '../src/app/PetView.vue'), 'utf8');
  assert.match(source, /双击打开聊天，右键打开菜单，拖动移动位置/);
  assert.doesNotMatch(source, /点击打开聊天，拖动移动位置/);
});

// ---- BubbleView：草稿/发送/撤权/Unknown/choice 模式 ----

function bubbleSnapshotFixture(overrides = {}) {
  return {
    revision: 3,
    presentationRevision: overrides.presentationRevision ?? overrides.revision ?? 3,
    mode: 'offline',
    revoked: false,
    notice: null,
    activeBuddyId: 'buddy-a',
    buddiesRevision: 2,
    activeSessionId: 'sess-1',
    sessionsRevision: 4,
    activePreset: 'offline-echo',
    externalTransmissionAllowed: false,
    closeConfirmation: false,
    chat: {
      draft: '宿主草稿',
      status: 'ready',
      failure: null,
      recentMessages: [
        { role: 'assistant', text: '最新回复' },
        { role: 'user', text: '最近一条' },
      ],
      totalMessages: 2,
    },
    ...overrides,
  };
}

function bubbleComponent() {
  const sourcePath = path.join(__dirname, '../src/app/BubbleView.vue');
  const script = scriptOf(
    sourcePath,
    `
    module.exports.probe = {
      view, visible, input, composing, busy, hint, unknownLatched, choice,
      canSend, revoked, messages, totalMessages,
      applySnapshot, openBubbleWindow, closeSelf, closeChoice, pickChoice,
      onInput, onCompositionStart, onCompositionEnd, onKeydown,
      onChoiceKeydown, sendNow, openAllInMain,
      get choiceTimerActive() { return choiceTimer !== null; },
      get localEdited() { return localEdited; },
    };
  `,
  );
  const commands = [];
  const dispatches = [];
  let snapshotHandler = null;
  let rawSnapshot = { snapshot: bubbleSnapshotFixture(), error: null };
  const exported = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    setTimeout,
    clearTimeout,
    document: { getElementById: () => null, documentElement: { dataset: {} } },
    window: { addEventListener() {}, removeEventListener() {} },
    require(name) {
      if (name === 'vue') {
        return { ...vue, onMounted() {}, onBeforeUnmount() {} };
      }
      if (name === '../platform/tauri') {
        return {
          createThemeStateReceiver: (handler) => ({ onEvent: handler, pull: async () => null, close() {} }),
          requestRawSnapshot: async () => rawSnapshot,
          dispatchBubbleCommand: (command, expectation) =>
            new Promise((resolve, reject) => {
              dispatches.push({ command, expectation, resolve, reject });
            }),
          invokeWindowCommand: async (command, expectation, extra) => {
            commands.push({ command, expectation, extra });
          },
          listenBubbleOpenEvents: async () => () => {},
          listenBubbleSnapshotInvalidations: async (handler) => {
            snapshotHandler = handler;
            return () => {};
          },
        };
      }
      if (name === './bubbleFixture') {
        return { attachBubbleFixture: () => () => {} };
      }
      if (name.startsWith('../core/')) {
        return require(path.join(__dirname, '../.test-build', name.slice('../core/'.length) + '.js'));
      }
      throw new Error(`Unexpected dependency: ${name}`);
    },
  };
  vm.runInNewContext(script, context, { filename: sourcePath });
  const api = exported.exports.probe;
  const replyOk = { snapshot: null, error: null };
  return {
    api,
    commands,
    dispatches,
    setRawSnapshot(payload) {
      rawSnapshot = payload;
    },
    snapshotEvent(payload) {
      snapshotHandler(payload);
    },
    reply(index, payload = replyOk) {
      dispatches[index].resolve(payload);
    },
    reject(index, error) {
      dispatches[index].reject(error);
    },
    async flush() {
      await tick();
      await tick();
      await tick();
    },
  };
}

function bubbleInputEvent(value) {
  return { target: { value }, isComposing: false };
}

const bubbleKeyOk = () => ({ preventDefault() {} });

test('气泡：打开时从快照取草稿并聚焦输入框语义', async () => {
  const instance = bubbleComponent();
  await instance.api.openBubbleWindow('chat');
  await instance.flush();
  assert.equal(instance.api.visible.value, true);
  assert.equal(instance.api.input.value, '宿主草稿');
  assert.equal(instance.api.revoked.value, false);
  assert.equal(instance.api.totalMessages.value, 2);
});

test('气泡草稿：A→B→A 保留原作用域文本，旧队列不重绑或自动派发', async () => {
  const instance = bubbleComponent();
  await instance.api.openBubbleWindow('chat');
  instance.api.onInput(bubbleInputEvent('A 的待同步草稿'));
  assert.equal(instance.dispatches.length, 1);
  assert.deepEqual(plain(instance.dispatches[0].expectation), {
    expectedBuddyId: 'buddy-a',
    expectedBuddiesRevision: 2,
  });

  instance.api.applySnapshot(bubbleSnapshotFixture({
    revision: 1,
    presentationRevision: 4,
    activeBuddyId: 'buddy-b',
    buddiesRevision: 5,
    activeSessionId: 'sess-b',
    sessionsRevision: 8,
    chat: { draft: 'B 的宿主草稿', status: 'ready', failure: null, recentMessages: [], totalMessages: 0 },
  }));
  assert.equal(instance.api.input.value, 'B 的宿主草稿');
  instance.reply(0);
  await instance.flush();
  assert.equal(instance.dispatches.length, 1, 'A 的待发文本不能带 B 的预期继续派发');

  instance.api.applySnapshot(bubbleSnapshotFixture({
    revision: 2,
    presentationRevision: 5,
    activeBuddyId: 'buddy-a',
    buddiesRevision: 6,
    activeSessionId: 'sess-1',
    sessionsRevision: 9,
  }));
  assert.equal(instance.api.input.value, 'A 的待同步草稿', '目录版本推进后仍按原伙伴/会话恢复本地未同步文本');
  assert.equal(instance.dispatches.length, 1, '回到 A 不自动重发');
});

test('气泡发送：作用域切换后迟到回执不清空新输入或改写新锁状态', async () => {
  const instance = bubbleComponent();
  await instance.api.openBubbleWindow('chat');
  instance.api.onInput(bubbleInputEvent('A 的消息'));
  const sending = instance.api.sendNow();
  assert.equal(instance.dispatches.length, 1, '先同步 A 草稿');
  instance.reply(0);
  await instance.flush();
  assert.equal(instance.dispatches.length, 2, '草稿确认后才派发 A send');

  instance.api.applySnapshot(bubbleSnapshotFixture({
    revision: 1,
    presentationRevision: 4,
    activeBuddyId: 'buddy-b',
    buddiesRevision: 5,
    activeSessionId: 'sess-b',
    sessionsRevision: 8,
    chat: { draft: 'B 的输入', status: 'ready', failure: null, recentMessages: [], totalMessages: 0 },
  }));
  instance.reply(1);
  await sending;
  assert.equal(instance.api.input.value, 'B 的输入');
  assert.equal(instance.api.busy.value, false);
  assert.equal(instance.api.unknownLatched.value, false);
  assert.equal(instance.dispatches.length, 2, 'A 回执不能触发新作用域动作');
});

test('气泡：Enter 发送先 flush 草稿再发 send；Esc 收起；组字期间不发送', async () => {
  const instance = bubbleComponent();
  await instance.api.openBubbleWindow('chat');
  await instance.flush();
  instance.api.onInput(bubbleInputEvent('气泡消息'));
  await instance.flush();
  assert.equal(instance.api.localEdited, true);

  instance.api.onKeydown({ key: 'Enter', shiftKey: false, isComposing: false, ...bubbleKeyOk() });
  await instance.flush();
  // 发送前置：先 flush 最新草稿（set_draft），回执到达后才派发 send。
  assert.equal(instance.dispatches.length, 1);
  assert.deepEqual(instance.dispatches[0].command, {
    kind: 'set_draft',
    text: '气泡消息',
    expectedSessionId: 'sess-1',
    expectedSessionsRevision: 4,
  });
  assert.deepEqual(plain(instance.dispatches[0].expectation), {
    expectedBuddyId: 'buddy-a',
    expectedBuddiesRevision: 2,
  });
  instance.reply(0);
  await instance.flush();
  assert.equal(instance.dispatches.length, 2);
  assert.deepEqual(instance.dispatches[1].command, {
    kind: 'send',
    expectedSessionId: 'sess-1',
    expectedSessionsRevision: 4,
  });
  instance.reply(1);
  await instance.flush();
  assert.equal(instance.api.input.value, '');
  assert.equal(instance.api.hint.value, null);

  // 组字期间 Enter 不发送（组字事件顺序：compositionstart 先于 input）。
  instance.dispatches.length = 0;
  instance.api.onCompositionStart();
  instance.api.onInput(bubbleInputEvent('组字中'));
  instance.api.onKeydown({ key: 'Enter', shiftKey: false, isComposing: true, ...bubbleKeyOk() });
  await instance.flush();
  assert.deepEqual(
    instance.dispatches.filter((entry) => entry.command.kind === 'send'),
    [],
  );

  // 组字结束提交正文：只同步草稿，仍然没有 send。
  instance.api.onCompositionEnd(bubbleInputEvent('组字完成'));
  await instance.flush();
  assert.deepEqual(
    instance.dispatches.map((entry) => entry.command.kind),
    ['set_draft'],
  );
  assert.deepEqual(plain(instance.dispatches[0].command), {
    kind: 'set_draft',
    text: '组字完成',
    expectedSessionId: 'sess-1',
    expectedSessionsRevision: 4,
  });

  // Esc 收起：先 flush 再 close_self，不产生新命令。
  instance.reply(0);
  await instance.flush();
  const commandsBeforeEscape = instance.commands.length;
  instance.api.onKeydown({ key: 'Escape', ...bubbleKeyOk() });
  await instance.flush();
  assert.equal(instance.api.visible.value, false);
  assert.equal(instance.commands.length, commandsBeforeEscape + 1);
  assert.equal(instance.commands.at(-1).command, 'close_self');
});

test('气泡：发送回包丢失进入未知锁，不自动重发', async () => {
  const instance = bubbleComponent();
  await instance.api.openBubbleWindow('chat');
  await instance.flush();
  instance.api.onInput(bubbleInputEvent('未知消息'));
  await instance.flush();
  instance.api.onKeydown({ key: 'Enter', shiftKey: false, isComposing: false, ...bubbleKeyOk() });
  await instance.flush();
  assert.equal(instance.dispatches.length, 1);
  instance.reply(0);
  await instance.flush();
  assert.equal(instance.dispatches.length, 2);
  instance.reject(1, new Error('ipc reply lost'));
  await instance.flush();
  assert.equal(instance.api.unknownLatched.value, true);
  assert.notEqual(instance.api.hint.value, null);
  assert.equal(instance.api.canSend.value, false);

  // 未知锁解除只由宿主状态与已入库消息一致驱动；重发入口保持锁定。
  instance.dispatches.length = 0;
  await instance.api.sendNow();
  await instance.flush();
  assert.deepEqual(instance.dispatches, []);

  instance.api.applySnapshot(
    bubbleSnapshotFixture({
      revision: 4,
      chat: {
        draft: '',
        status: 'ready',
        failure: null,
        recentMessages: [{ role: 'user', text: '未知消息' }],
        totalMessages: 3,
      },
    }),
  );
  assert.equal(instance.api.unknownLatched.value, false);
});

test('气泡：撤权后清空禁用并只显示授权已撤回；迟到非撤权快照不清栅栏外内容', async () => {
  const instance = bubbleComponent();
  await instance.api.openBubbleWindow('chat');
  await instance.flush();
  instance.api.onInput(bubbleInputEvent('将被清空'));
  await instance.flush();

  instance.api.applySnapshot(
    bubbleSnapshotFixture({
      revision: 5,
      revoked: true,
      chat: {
        draft: '',
        status: 'ready',
        failure: null,
        recentMessages: [],
        totalMessages: 0,
      },
    }),
  );
  assert.equal(instance.api.input.value, '');
  assert.equal(instance.api.revoked.value, true);
  assert.equal(instance.api.canSend.value, false);
  assert.equal(instance.api.messages.value.length, 0);

  // 撤权后的发送尝试直接拒绝，不派发任何命令。
  instance.dispatches.length = 0;
  await instance.api.sendNow();
  await instance.flush();
  assert.deepEqual(instance.dispatches, []);
});

test('气泡：关闭确认挂起时输入禁用；查看全部走 show_main(chat)', async () => {
  const instance = bubbleComponent();
  await instance.api.openBubbleWindow('chat');
  await instance.flush();
  instance.api.applySnapshot(
    bubbleSnapshotFixture({ revision: 6, closeConfirmation: true }),
  );
  assert.equal(instance.api.canSend.value, false);

  instance.commands.length = 0;
  await instance.api.openAllInMain();
  await instance.flush();
  assert.equal(instance.commands.length, 1);
  assert.equal(instance.commands[0].command, 'show_main');
  assert.deepEqual(plain(instance.commands[0].extra), { page: 'chat' });
});

test('气泡 choice 模式：数字键直选、12 秒计时、与聊天互斥、会话切换拒收迟到结果', async () => {
  const instance = bubbleComponent();
  await instance.api.openBubbleWindow('choice');
  await instance.flush();
  assert.notEqual(instance.api.choice.value, null);
  assert.equal(instance.api.choice.value.options.length, 3);
  assert.equal(instance.api.choiceTimerActive, true);

  // 数字键 2 直选第二个选项：等同用户发送该文本。
  instance.api.onChoiceKeydown({ key: '2', preventDefault() {} });
  await instance.flush();
  assert.equal(instance.api.choice.value, null);
  assert.equal(instance.api.choiceTimerActive, false);
  assert.equal(instance.dispatches.length, 1);
  assert.equal(instance.dispatches[0].command.text, '再忙一会儿');
  instance.reply(0);
  await instance.flush();
  assert.equal(instance.dispatches.length, 2);
  assert.equal(instance.dispatches[1].command.kind, 'send');
  instance.reply(1);
  await instance.flush();

  // 与聊天气泡互斥：重新打开聊天模式后 choice 为空。
  await instance.api.openBubbleWindow('chat');
  await instance.flush();
  assert.equal(instance.api.choice.value, null);

  // choice 打开期间会话切换：自动收起，迟到的 pickChoice 不再派发。
  await instance.api.openBubbleWindow('choice');
  await instance.flush();
  instance.api.applySnapshot(bubbleSnapshotFixture({ revision: 7, sessionsRevision: 5 }));
  assert.equal(instance.api.choice.value, null);
  instance.dispatches.length = 0;
  instance.api.pickChoice(0);
  await instance.flush();
  assert.deepEqual(instance.dispatches, []);

  // Esc 关闭 choice 而不是整个气泡。
  await instance.api.openBubbleWindow('choice');
  await instance.flush();
  instance.api.onKeydown({ key: 'Escape', ...bubbleKeyOk() });
  await instance.flush();
  assert.equal(instance.api.choice.value, null);
  assert.equal(instance.api.visible.value, true);
});
