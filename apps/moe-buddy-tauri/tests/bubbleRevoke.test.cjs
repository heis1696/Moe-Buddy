const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const vue = require('vue');

const { parseBubbleSnapshot } = require('../.test-build/floaters.js');

// P1 撤权迟到回包：撤权前发出的刷新请求，其回包在撤权之后才到达时，
// 必须因「请求序号不是最新」或「撤权代际已变」被整条丢弃。
// 这里执行真实 BubbleView <script setup>，只替身平台通道。

const tick = () => new Promise((resolve) => setImmediate(resolve));
const plain = (value) => JSON.parse(JSON.stringify(value));

function scriptOf(componentPath, probeSource) {
  const source = fs.readFileSync(componentPath, 'utf8');
  const script = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
  const normalized = script.replace(/import\.meta\.env\.DEV/g, 'false');
  return ts.transpileModule(normalized + probeSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function bubbleSnapshotFixture(overrides = {}) {
  const base = {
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
      draft: '桌面端草稿',
      status: 'ready',
      failure: null,
      recentMessages: [
        { role: 'assistant', text: '最新回复' },
        { role: 'user', text: '最近一条' },
      ],
      totalMessages: 2,
    },
  };
  const merged = { ...base, ...overrides };
  // 每条夹具都必须先通过真实解析器，保证测试输入形状与生产一致。
  const parsed = parseBubbleSnapshot(merged);
  assert.ok(parsed, `invalid bubble fixture: ${JSON.stringify(overrides)}`);
  return parsed;
}

function revokedBubbleSnapshot() {
  return bubbleSnapshotFixture({
    revision: 9,
    revoked: true,
    activeBuddyId: null,
    activeSessionId: null,
    activePreset: '',
    chat: { draft: '', status: 'ready', failure: null, recentMessages: [], totalMessages: 0 },
  });
}

function bubbleComponent() {
  const sourcePath = path.join(__dirname, '../src/app/BubbleView.vue');
  const script = scriptOf(
    sourcePath,
    `
    module.exports.probe = {
      view, visible, input, revoked, messages, totalMessages, hint, canSend,
      applySnapshot, openBubbleWindow, refreshSnapshot,
      get requestSeq() { return requestSeq; },
      get revokeGeneration() { return revokeGeneration; },
      get latestPresentationRevision() { return latestPresentationRevision; },
    };
  `,
  );
  const rawRequests = [];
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
          requestRawSnapshot: () =>
            new Promise((resolve, reject) => {
              rawRequests.push({ resolve, reject });
            }),
          dispatchBubbleCommand: async () => ({ snapshot: null, error: null }),
          invokeWindowCommand: async () => {},
          listenBubbleOpenEvents: async () => () => {},
          listenBubbleSnapshotInvalidations: async () => () => {},
          listenThemeEvents: async () => () => {},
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
  return {
    api: exported.exports.probe,
    rawRequests,
    resolveRaw(index, envelope) {
      rawRequests[index].resolve(envelope);
    },
    async flush() {
      await tick();
      await tick();
      await tick();
    },
  };
}

test('气泡 P1：撤权后注入撤权前发出的旧回包，仍是撤权态且消息/草稿不恢复', async () => {
  const instance = bubbleComponent();
  const opening = instance.api.openBubbleWindow('chat');
  await instance.flush();
  assert.equal(instance.rawRequests.length, 1, '打开时发出一次状态读取');

  // 撤权事件先到：清空消息与草稿，并递增撤权代际。
  instance.api.applySnapshot(revokedBubbleSnapshot());
  assert.equal(instance.api.revoked.value, true);
  assert.equal(instance.api.messages.value.length, 0);
  assert.equal(instance.api.revokeGeneration, 1);

  // 撤权前发出的旧回包此刻才到：带旧消息、旧伙伴预期与旧草稿。
  instance.resolveRaw(0, {
    snapshot: bubbleSnapshotFixture({
      revision: 4,
      chat: {
        draft: '撤权前草稿',
        status: 'ready',
        failure: null,
        recentMessages: [{ role: 'user', text: '撤权前消息' }],
        totalMessages: 1,
      },
    }),
    error: null,
  });
  await opening;
  await instance.flush();

  assert.equal(instance.api.revoked.value, true, '视图必须仍是撤权态');
  assert.equal(instance.api.view.value.revoked, true);
  assert.deepEqual(plain(instance.api.view.value.chat.recentMessages), []);
  assert.equal(instance.api.messages.value.length, 0, '旧消息不得复活');
  assert.equal(instance.api.totalMessages.value, 0);
  assert.equal(instance.api.input.value, '', '旧草稿不得回填');
  assert.equal(instance.api.view.value.activePreset, '', '旧预设名不得复活');
  assert.equal(instance.api.canSend.value, false);
});

test('气泡 P1：并发刷新只接受最新序号的回包，旧序号整条丢弃', async () => {
  const instance = bubbleComponent();
  const opening = instance.api.openBubbleWindow('chat');
  await instance.flush();
  assert.equal(instance.api.requestSeq, 1);

  // 第二次刷新与首次读取共用队列：先让旧请求收尾，再执行最新读取。
  const second = instance.api.refreshSnapshot();
  await instance.flush();
  assert.equal(instance.rawRequests.length, 1, '并发刷新保持单个在途读取');
  instance.resolveRaw(0, {
    snapshot: bubbleSnapshotFixture({ revision: 2, activePreset: '旧预设' }),
    error: null,
  });
  await instance.flush();
  assert.equal(instance.rawRequests.length, 2, '待处理刷新在旧读取收尾后执行');
  instance.resolveRaw(1, {
    snapshot: bubbleSnapshotFixture({ revision: 8, activePreset: '新预设' }),
    error: null,
  });
  await Promise.all([opening, second]);
  await instance.flush();
  assert.equal(instance.api.view.value.revision, 8, '旧序号回包不得覆盖新状态');
  assert.equal(instance.api.view.value.activePreset, '新预设');
});

test('气泡 P1：撤权后再次刷新并注入非撤权回包，撤权锁存仍然生效', async () => {
  const instance = bubbleComponent();
  const opening = instance.api.openBubbleWindow('chat');
  await instance.flush();
  assert.equal(instance.rawRequests.length, 1);

  // 撤权事件先到：锁存并递增代际，消息与草稿清空。
  instance.api.applySnapshot(revokedBubbleSnapshot());
  assert.equal(instance.api.revoked.value, true);
  assert.equal(instance.api.revokeGeneration, 1);
  // 撤权前发出的首次刷新此刻返回：按旧代际丢弃，避免干扰后续断言。
  instance.resolveRaw(0, {
    snapshot: bubbleSnapshotFixture({ revision: 4 }),
    error: null,
  });
  await opening;
  await instance.flush();
  assert.equal(instance.api.view.value.revoked, true);

  // 撤权之后再发起刷新：请求捕获的是撤权后的代际，代际检查会通过。
  const refreshed = instance.api.refreshSnapshot();
  await instance.flush();
  assert.equal(instance.rawRequests.length, 2);
  assert.equal(instance.api.revokeGeneration, 1);
  // 注入非撤权回包，且修订高于撤权快照：只能靠撤权锁存拒绝。
  instance.resolveRaw(1, {
    snapshot: bubbleSnapshotFixture({
      revision: 12,
      activePreset: '复活预设',
      chat: {
        draft: '复活草稿',
        status: 'ready',
        failure: null,
        recentMessages: [{ role: 'user', text: '复活消息' }],
        totalMessages: 1,
      },
    }),
    error: null,
  });
  await refreshed;
  await instance.flush();

  assert.equal(instance.api.view.value.revoked, true, '撤权后新刷新不得复活视图');
  assert.equal(instance.api.revoked.value, true);
  assert.equal(instance.api.messages.value.length, 0, '消息不得复活');
  assert.equal(instance.api.input.value, '', '草稿不得回填');
  assert.equal(instance.api.canSend.value, false);
  assert.equal(instance.api.latestPresentationRevision, 9, '非撤权回包不得推进已接受呈现修订');
});

test('气泡 P2：较新的快照事件不被旧 revision 刷新回包覆盖', async () => {
  const instance = bubbleComponent();
  const opening = instance.api.openBubbleWindow('chat');
  await instance.flush();
  assert.equal(instance.rawRequests.length, 1);

  // 事件先到：revision 8 的消息、草稿与预设已落地。
  instance.api.applySnapshot(
    bubbleSnapshotFixture({
      revision: 8,
      activePreset: '事件预设',
      chat: {
        draft: '事件草稿',
        status: 'ready',
        failure: null,
        recentMessages: [{ role: 'user', text: '事件消息' }],
        totalMessages: 1,
      },
    }),
  );
  assert.equal(instance.api.view.value.revision, 8);
  assert.equal(instance.api.latestPresentationRevision, 8);

  // 更早发出的刷新回包 revision 2 此刻才到：修订更旧，整条丢弃。
  instance.resolveRaw(0, {
    snapshot: bubbleSnapshotFixture({
      revision: 2,
      activePreset: '旧回包预设',
      chat: {
        draft: '旧回包草稿',
        status: 'ready',
        failure: null,
        recentMessages: [{ role: 'user', text: '旧回包消息' }],
        totalMessages: 1,
      },
    }),
    error: null,
  });
  await opening;
  await instance.flush();

  assert.equal(instance.api.view.value.revision, 8, '旧 revision 回包不得覆盖新事件');
  assert.equal(instance.api.view.value.activePreset, '事件预设');
  assert.deepEqual(plain(instance.api.messages.value), [{ role: 'user', text: '事件消息' }]);
  assert.equal(instance.api.input.value, '事件草稿', '旧回包草稿不得覆盖新事件草稿');
});
