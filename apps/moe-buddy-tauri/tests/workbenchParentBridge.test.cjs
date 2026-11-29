const test = require('node:test');
const assert = require('node:assert/strict');

const {
  PARENT_BRIDGE_ERROR_CODES,
  PARENT_MAX_IN_FLIGHT,
  PARENT_MAX_QUERY_WAITERS,
  PARENT_MAX_UNSETTLED,
  PARENT_REQUEST_TIMEOUT_MS,
  WORKBENCH_DESKTOP_CHANNEL,
  WORKBENCH_SAVE_TEXT_MAX_UNITS,
  childSourceAllowed,
  parseChildMessage,
  parseProjectCommand,
  WorkbenchParentBridge,
} = require('../.test-build/workbenchParentBridge.js');
const {
  parseWorkbenchProjectState,
} = require('../.test-build/workbenchProjectIpc.js');

/** 可手动推进的调度器；不依赖真实时间。 */
function makeScheduler() {
  const timers = [];
  let nextId = 1;
  return {
    delay(fn, ms) {
      const timer = { id: nextId, fn, ms, cancelled: false };
      nextId += 1;
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    fireLast() {
      const timer = timers.pop();
      assert.ok(timer, '没有可触发的计时器');
      if (!timer.cancelled) timer.fn();
    },
    get size() {
      return timers.length;
    },
    get activeCount() {
      return timers.filter((timer) => !timer.cancelled).length;
    },
  };
}

/** 受控桌面调用：命令入列，回执/失败按在途索引注入。 */
function makeInvoker() {
  const calls = [];
  const pending = [];
  return {
    calls,
    invoke(command) {
      calls.push(JSON.parse(JSON.stringify(command)));
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
      });
    },
    /** 派发前捕获的 pendingIndex 即回执写入位置。 */
    replyAt(index, payload) {
      pending.splice(index, 1)[0].resolve(payload);
    },
    failAt(index, failure) {
      pending.splice(index, 1)[0].reject(failure);
    },
    get pendingCount() {
      return pending.length;
    },
  };
}

function makeHarness() {
  const posted = [];
  const invoker = makeInvoker();
  const scheduler = makeScheduler();
  let sessionCounter = 0;
  const bridge = new WorkbenchParentBridge({
    post: (message) => {
      posted.push(JSON.parse(JSON.stringify(message)));
    },
    invokeProject: (command) => invoker.invoke(command),
    newSessionId: () => {
      sessionCounter += 1;
      return `session-${sessionCounter}`;
    },
    delay: scheduler.delay,
  });
  return { bridge, posted, invoker, scheduler };
}

function projectState(revision, dirty, exitBlocked = false, busy = false) {
  return { revision, dirty, exitBlocked, busy };
}

function reply(state, receipt = null) {
  return { state, receipt };
}

/** 完成「ready → load → 初始 state 查询 → init」的最短连接路径。 */
async function connectHarness(harness, state = projectState(1, false)) {
  harness.bridge.handleReady();
  harness.bridge.handleLoad();
  assert.deepEqual(harness.invoker.calls.at(-1), { type: 'state' });
  assert.equal(harness.invoker.pendingCount, 1);
  harness.invoker.replyAt(0, reply(state));
  await settle();
  return harness.posted.at(-1);
}

/** 让已 resolve/reject 的调用把微任务链跑完。 */
async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

const WRITTEN = (expectedRevision, committedRevision, fileName) => ({
  status: 'written',
  expectedRevision,
  committedRevision,
  fileName,
});

test('channel 与错误码冻结，只允许七种安全错误码', () => {
  assert.equal(WORKBENCH_DESKTOP_CHANNEL, 'moe-workbench-desktop-v1');
  assert.deepEqual([...PARENT_BRIDGE_ERROR_CODES], [
    'invalid_command',
    'invalid_reply',
    'bridge_unavailable',
    'bridge_busy',
    'stale_session',
    'unknown_result',
    'request_timeout',
  ]);
  assert.ok(PARENT_MAX_IN_FLIGHT >= 1);
  assert.ok(PARENT_REQUEST_TIMEOUT_MS > 0);
  assert.ok(WORKBENCH_SAVE_TEXT_MAX_UNITS > 0);
});

test('子页消息解析：ready 与 request 按精确字段接受，其余整条丢弃', () => {
  assert.deepEqual(parseChildMessage({ channel: WORKBENCH_DESKTOP_CHANNEL, type: 'ready' }), { kind: 'ready' });
  assert.deepEqual(
    parseChildMessage({
      channel: WORKBENCH_DESKTOP_CHANNEL,
      type: 'request',
      session: 's1',
      id: 4,
      command: { type: 'state' },
    }),
    { kind: 'request', session: 's1', id: 4, command: { type: 'state' } },
  );
  const invalid = [
    null,
    'ready',
    [],
    { type: 'ready' },
    { channel: 'other', type: 'ready' },
    { channel: WORKBENCH_DESKTOP_CHANNEL, type: 'ready', extra: 1 },
    { channel: WORKBENCH_DESKTOP_CHANNEL, type: 'init', session: 's' },
    {
      channel: WORKBENCH_DESKTOP_CHANNEL,
      type: 'request',
      session: '',
      id: 1,
      command: { type: 'state' },
    },
    {
      channel: WORKBENCH_DESKTOP_CHANNEL,
      type: 'request',
      session: 's1',
      id: 0,
      command: { type: 'state' },
    },
    {
      channel: WORKBENCH_DESKTOP_CHANNEL,
      type: 'request',
      session: 's1',
      id: 1,
      command: { type: 'state', extra: 1 },
    },
  ];
  for (const payload of invalid) {
    assert.equal(parseChildMessage(payload), null, JSON.stringify(payload));
  }
});

test('命令解析：六种命令精确接受，未知字段与越界文本拒绝', () => {
  assert.deepEqual(parseProjectCommand({ type: 'state' }), { type: 'state' });
  assert.deepEqual(parseProjectCommand({ type: 'begin_edit', expectedRevision: 2 }), {
    type: 'begin_edit',
    expectedRevision: 2,
  });
  assert.deepEqual(parseProjectCommand({ type: 'save', expectedRevision: 2, projectJson: '{}' }), {
    type: 'save',
    expectedRevision: 2,
    projectJson: '{}',
  });
  const invalid = [
    { type: 'open' },
    { type: 'state', extra: 1 },
    { type: 'begin_edit' },
    { type: 'begin_edit', expectedRevision: 0 },
    { type: 'begin_edit', expectedRevision: 1, extra: true },
    { type: 'save', expectedRevision: 1, projectJson: 5 },
    { type: 'save', expectedRevision: 1, projectJson: 'x'.repeat(WORKBENCH_SAVE_TEXT_MAX_UNITS + 1) },
    { type: 'discard', expectedRevision: '1' },
  ];
  for (const payload of invalid) {
    assert.equal(parseProjectCommand(payload), null, JSON.stringify(payload));
  }
});

test('来源许可：event.source 与本地同源 origin 必须同时匹配', () => {
  const frameWindow = { postMessage() {} };
  assert.equal(childSourceAllowed(frameWindow, frameWindow, 'http://tauri.localhost', 'http://tauri.localhost'), true);
  assert.equal(childSourceAllowed({}, frameWindow, 'http://tauri.localhost', 'http://tauri.localhost'), false);
  assert.equal(childSourceAllowed(frameWindow, frameWindow, 'https://evil.example', 'http://tauri.localhost'), false);
});

test('初始化顺序：早到 ready 被缓存，load 与启动状态就绪后才发送 init', async () => {
  const harness = makeHarness();
  harness.bridge.handleReady();
  assert.equal(harness.posted.length, 0, 'ready 不能在没有 session 前触发 init');

  harness.bridge.handleLoad();
  assert.deepEqual(harness.invoker.calls, [{ type: 'state' }], 'init 必须读取真实状态');
  assert.equal(harness.posted.length, 0, '状态未就绪前不发送 init');

  harness.invoker.replyAt(0, reply(projectState(1, false)));
  await settle();
  assert.equal(harness.posted.length, 1);
  const init = harness.posted[0];
  assert.equal(init.channel, WORKBENCH_DESKTOP_CHANNEL);
  assert.equal(init.type, 'init');
  assert.equal(init.session, 'session-1');
  assert.deepEqual(init.state, projectState(1, false));
  assert.equal(init.theme, null);
  assert.equal(init.recoveryRequired, false);
  assert.equal(harness.bridge.isConnected, true);
});

test('初始化顺序：load 先于 ready 时，init 等 ready 到达才发送', async () => {
  const harness = makeHarness();
  harness.bridge.handleLoad();
  harness.invoker.replyAt(0, reply(projectState(2, false)));
  await settle();
  assert.equal(harness.posted.length, 0, '没有 ready 就没有 init');

  harness.bridge.handleReady();
  assert.equal(harness.posted.length, 1);
  assert.equal(harness.posted[0].session, 'session-1');
  assert.deepEqual(harness.posted[0].state, projectState(2, false));
});

test('初始化补读失败：不伪造状态，ready 后允许有限补读', async () => {
  const harness = makeHarness();
  harness.bridge.handleLoad();
  assert.equal(harness.invoker.pendingCount, 1, '装载即预读真实状态');
  harness.invoker.failAt(0, 'unavailable');
  await settle();
  assert.equal(harness.posted.length, 0, '补读失败不得用占位状态连接');
  assert.equal(harness.invoker.pendingCount, 0, '没有 ready 时不自动重试');

  // ready 到达：允许有限补读；第一次仍失败则继续等待。
  harness.bridge.handleReady();
  assert.deepEqual(harness.invoker.calls.at(-1), { type: 'state' });
  harness.invoker.failAt(0, 'unavailable');
  await settle();
  assert.equal(harness.posted.length, 0);

  // 新的 ready 再次允许补读；这次成功即可连接。
  harness.bridge.handleReady();
  assert.equal(harness.invoker.pendingCount, 1);
  harness.invoker.replyAt(0, reply(projectState(1, false)));
  await settle();
  assert.equal(harness.posted.at(-1).type, 'init');
});

test('重复 ready：只重发当前 init，不轮换 session', async () => {
  const harness = makeHarness();
  const first = await connectHarness(harness);
  harness.bridge.handleReady();
  const second = harness.posted.at(-1);
  assert.equal(harness.bridge.currentSession, 'session-1');
  assert.equal(second.session, first.session);
  assert.equal(second.type, 'init');
});

test('init 携带推送过的主题；连接后主题变化按 session 转发，复位值按 null 转发', async () => {
  const harness = makeHarness();
  const theme = { hue: 120, chroma: 0.8, mode: 'dark' };
  harness.bridge.pushTheme(theme);
  const init = await connectHarness(harness);
  assert.deepEqual(init.theme, theme);

  const next = { hue: 30, chroma: 1, mode: 'light' };
  harness.bridge.pushTheme(next);
  assert.deepEqual(harness.posted.at(-1), {
    channel: WORKBENCH_DESKTOP_CHANNEL,
    type: 'theme',
    session: 'session-1',
    theme: next,
  });

  harness.bridge.pushTheme(null);
  assert.deepEqual(harness.posted.at(-1), {
    channel: WORKBENCH_DESKTOP_CHANNEL,
    type: 'theme',
    session: 'session-1',
    theme: null,
  });
});

test('init 的 recoveryRequired：宿主 dirty/busy 时为真，不能拿占位 clean 初始化', async () => {
  for (const state of [projectState(3, true), projectState(3, false, false, true)]) {
    const harness = makeHarness();
    const init = await connectHarness(harness, state);
    assert.equal(init.recoveryRequired, true, JSON.stringify(state));
  }
});

test('跨 load 未结记录：已派发变更未收口时，新 session 的 init 要求恢复', async () => {
  const harness = makeHarness();
  await connectHarness(harness);

  const saveIndex = harness.invoker.pendingCount;
  harness.bridge.handleRequest('session-1', 1, { type: 'save', expectedRevision: 1, projectJson: '{}' });
  assert.equal(harness.bridge.unsettledCount, 1, '派发即登记未结变更');

  // 新装载：旧保存仍未收口，init 必须要求恢复。
  harness.bridge.handleLoad();
  const initIndex = harness.invoker.pendingCount - 1;
  harness.invoker.replyAt(initIndex, reply(projectState(1, false)));
  await settle();
  const secondInit = harness.posted.at(-1);
  assert.equal(secondInit.session, 'session-2');
  assert.equal(secondInit.recoveryRequired, true, '旧保存未收口，新页必须先恢复');

  // 旧调用迟到解析：确定回执收口记录；再装载后的 init 不再要求恢复。
  harness.invoker.replyAt(saveIndex, reply(projectState(5, false), WRITTEN(1, 5, 'a.moe-workbench')));
  await settle();
  assert.equal(harness.bridge.unsettledCount, 0);

  harness.bridge.handleLoad();
  const thirdIndex = harness.invoker.pendingCount - 1;
  harness.invoker.replyAt(thirdIndex, reply(projectState(5, false)));
  await settle();
  assert.equal(harness.posted.at(-1).recoveryRequired, false, '记录收口后新 session 不再要求恢复');
});

test('恢复围栏成功：continue_editing 收口被其作废的旧未知登记', async () => {
  const harness = makeHarness();
  await connectHarness(harness);

  // 旧 session 保存未知：登记保留，新装载要求恢复。
  const saveIndex = harness.invoker.pendingCount;
  harness.bridge.handleRequest('session-1', 1, { type: 'save', expectedRevision: 1, projectJson: '{}' });
  harness.invoker.failAt(saveIndex, 'unavailable');
  await settle();
  assert.equal(harness.bridge.unsettledCount, 1);
  harness.bridge.handleLoad();
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(projectState(1, false)));
  await settle();
  assert.equal(harness.posted.at(-1).recoveryRequired, true);

  // 新 session 也留下一笔未知，随后显式继续编辑成功：早于围栏的登记一并收口。
  const save2Index = harness.invoker.pendingCount;
  harness.bridge.handleRequest('session-2', 1, { type: 'save', expectedRevision: 1, projectJson: '{}' });
  harness.invoker.failAt(save2Index, 'unavailable');
  await settle();
  assert.equal(harness.bridge.unsettledCount, 2);

  harness.bridge.handleRequest('session-2', 2, { type: 'continue_editing', expectedRevision: 1 });
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(projectState(5, true)));
  await settle();
  assert.equal(harness.bridge.unsettledCount, 0, '恢复围栏成功必须收口早于它的全部旧登记');

  // 围栏之后派发的新变更未知仍保留；普通状态查询不能解锁。
  const save3Index = harness.invoker.pendingCount;
  harness.bridge.handleRequest('session-2', 3, { type: 'save', expectedRevision: 5, projectJson: '{}' });
  harness.invoker.failAt(save3Index, 'unavailable');
  await settle();
  harness.bridge.handleRequest('session-2', 4, { type: 'state' });
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(projectState(5, true)));
  await settle();
  assert.equal(harness.bridge.unsettledCount, 1, '普通状态查询不能解锁未结登记');

  harness.bridge.handleLoad();
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(projectState(5, true)));
  await settle();
  assert.equal(harness.posted.at(-1).recoveryRequired, true, '围栏后仍未收口的登记继续要求恢复');
});

test('discard 围栏同样收口旧未知；围栏成功后重复 ready 不再要求恢复', async () => {
  const harness = makeHarness();
  await connectHarness(harness, projectState(3, true));

  const replaceIndex = harness.invoker.pendingCount;
  harness.bridge.handleRequest('session-1', 1, { type: 'replace', expectedRevision: 3 });
  harness.invoker.failAt(replaceIndex, 'unavailable');
  await settle();
  assert.equal(harness.bridge.unsettledCount, 1);

  // 同会话显式清空成功：作废旧 replace 未知，装载时的恢复要求一并解除。
  harness.bridge.handleRequest('session-1', 2, { type: 'discard', expectedRevision: 4 });
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(projectState(5, false)));
  await settle();
  assert.equal(harness.bridge.unsettledCount, 0);

  harness.bridge.handleReady();
  const resent = harness.posted.at(-1);
  assert.equal(resent.type, 'init');
  assert.equal(resent.recoveryRequired, false, '恢复完成后重发 init 不得继续要求恢复');
});

test('重复 ready：已确认会话的正常编辑不得被重发 init 误报为需恢复', async () => {
  const harness = makeHarness();
  await connectHarness(harness, projectState(1, false));

  // 子页在已确认会话内正常取得编辑租约：dirty 是本会话确认的结果。
  const beginIndex = harness.invoker.pendingCount;
  harness.bridge.handleRequest('session-1', 1, { type: 'begin_edit', expectedRevision: 1 });
  harness.invoker.replyAt(beginIndex, reply(projectState(2, true)));
  await settle();
  assert.equal(harness.bridge.unsettledCount, 0);

  harness.bridge.handleReady();
  const resent = harness.posted.at(-1);
  assert.equal(resent.type, 'init');
  assert.equal(resent.recoveryRequired, false, '重发 init 只反映未结登记，不重新锁定正常编辑');
  assert.deepEqual(resent.state, projectState(2, true));
});

test('查询等待者有界：合并批次超量按 bridge_busy 明确拒绝', async () => {
  const harness = makeHarness();
  await connectHarness(harness);
  const before = harness.invoker.calls.length;
  for (let id = 1; id <= PARENT_MAX_QUERY_WAITERS; id += 1) {
    harness.bridge.handleRequest('session-1', id, { type: 'state' });
  }
  assert.equal(harness.invoker.calls.length, before + 1, '首批查询仍合并为一次调用');

  harness.bridge.handleRequest('session-1', PARENT_MAX_QUERY_WAITERS + 1, { type: 'state' });
  assert.deepEqual(harness.posted.at(-1).result, { ok: false, code: 'bridge_busy' });
  assert.equal(harness.invoker.calls.length, before + 1, '被拒查询不派发');

  // 在途回执到达：只有排入批次的查询得到回执，额度随后释放。
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(projectState(2, true)));
  await settle();
  const okReplies = harness.posted.filter((m) => m.type === 'reply' && m.result.ok === true);
  assert.equal(okReplies.length, PARENT_MAX_QUERY_WAITERS);
  harness.bridge.handleRequest('session-1', PARENT_MAX_QUERY_WAITERS + 2, { type: 'state' });
  assert.equal(harness.invoker.calls.length, before + 2, '额度释放后查询恢复派发');
});

test('未结登记有界：普通变更超量拒绝，恢复围栏始终放行', async () => {
  const harness = makeHarness();
  await connectHarness(harness);
  for (let id = 1; id <= PARENT_MAX_UNSETTLED; id += 1) {
    const index = harness.invoker.pendingCount;
    harness.bridge.handleRequest('session-1', id, { type: 'save', expectedRevision: 1, projectJson: '{}' });
    harness.invoker.failAt(index, 'unavailable');
    await settle();
  }
  assert.equal(harness.bridge.unsettledCount, PARENT_MAX_UNSETTLED);

  // 超量的普通变更：确定性拒绝，不派发也不登记。
  const before = harness.invoker.calls.length;
  harness.bridge.handleRequest('session-1', PARENT_MAX_UNSETTLED + 1, {
    type: 'save',
    expectedRevision: 1,
    projectJson: '{}',
  });
  assert.deepEqual(harness.posted.at(-1).result, { ok: false, code: 'bridge_busy' });
  assert.equal(harness.invoker.calls.length, before);
  assert.equal(harness.bridge.unsettledCount, PARENT_MAX_UNSETTLED);

  // 恢复围栏不受登记上限约束：继续编辑仍派发，成功后收口全部旧登记。
  harness.bridge.handleRequest('session-1', PARENT_MAX_UNSETTLED + 2, {
    type: 'continue_editing',
    expectedRevision: 1,
  });
  assert.equal(harness.invoker.calls.length, before + 1, '恢复入口不得被超量登记封死');
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(projectState(4, true)));
  await settle();
  assert.equal(harness.bridge.unsettledCount, 0);

  // 额度回收：普通变更恢复派发。
  harness.bridge.handleRequest('session-1', PARENT_MAX_UNSETTLED + 3, {
    type: 'save',
    expectedRevision: 4,
    projectJson: '{}',
  });
  assert.equal(harness.invoker.calls.length, before + 2);
});

test('启动补读绑定装载代际：补读失败不据旧缓存连通', async () => {
  const harness = makeHarness();
  await connectHarness(harness, projectState(1, false));

  const initsBefore = harness.posted.filter((m) => m.type === 'init').length;
  harness.bridge.handleLoad();
  harness.invoker.failAt(harness.invoker.pendingCount - 1, 'unavailable');
  await settle();
  assert.equal(
    harness.posted.filter((m) => m.type === 'init').length,
    initsBefore,
    '补读失败不得用上一载缓存初始化',
  );
  assert.equal(harness.bridge.isConnected, false);

  // 下一次 ready 允许重新补读：成功后以新状态 init。
  harness.bridge.handleReady();
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(projectState(2, true)));
  await settle();
  const init = harness.posted.at(-1);
  assert.equal(init.type, 'init');
  assert.deepEqual(init.state, projectState(2, true));
});

test('启动补读绑定装载代际：迟到旧读不满足新初始化', async () => {
  const harness = makeHarness();
  harness.bridge.handleReady();
  harness.bridge.handleLoad(); // 补读 #1 在途
  harness.bridge.handleLoad(); // 新装载必须取代旧补读并自行补读
  assert.equal(harness.invoker.pendingCount, 2, '新装载不得等待旧载补读');

  // 迟到的旧载补读：整体丢弃，不吸收状态也不触发 init。
  harness.invoker.replyAt(0, reply(projectState(7, true)));
  await settle();
  assert.equal(harness.posted.filter((m) => m.type === 'init').length, 0, '迟到旧读不得完成新初始化');
  assert.equal(harness.bridge.lastKnownState, null, '迟到旧读不得进入本地认知');

  // 本次装载的补读成功：以新状态完成 init。
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(projectState(9, false)));
  await settle();
  const init = harness.posted.at(-1);
  assert.equal(init.type, 'init');
  assert.deepEqual(init.state, projectState(9, false));
});

test('请求校验：会话不符/未连接按 stale_session，非单调 id 与坏命令按 invalid_command', async () => {
  const harness = makeHarness();
  await connectHarness(harness);

  harness.bridge.handleRequest('session-9', 1, { type: 'state' });
  assert.equal(harness.posted.at(-1).result.code, 'stale_session');
  assert.equal(harness.invoker.pendingCount, 0, '被拒请求不派发');

  // 首个 id 允许任意正整数，但必须严格递增；重复/回退拒绝且不派发。
  const beginIndex = harness.invoker.pendingCount;
  harness.bridge.handleRequest('session-1', 1, { type: 'begin_edit', expectedRevision: 1 });
  assert.deepEqual(harness.invoker.calls.at(-1), { type: 'begin_edit', expectedRevision: 1 });

  harness.bridge.handleRequest('session-1', 1, { type: 'state' });
  assert.equal(harness.posted.at(-1).result.code, 'invalid_command', '同会话 id 必须单调递增');
  harness.bridge.handleRequest('session-1', 1, { type: 'open' });
  assert.equal(harness.posted.at(-1).result.code, 'invalid_command');
  harness.bridge.handleRequest('session-1', 1, { type: 'begin_edit', expectedRevision: 1, extra: 1 });
  assert.equal(harness.posted.at(-1).result.code, 'invalid_command');
  assert.equal(harness.invoker.pendingCount, beginIndex + 1, '被拒请求不派发');

  harness.invoker.replyAt(beginIndex, reply(projectState(2, true)));
  await settle();

  const detached = makeHarness();
  detached.bridge.handleReady();
  detached.bridge.handleRequest('session-1', 1, { type: 'state' });
  assert.equal(detached.posted.at(-1).result.code, 'stale_session', 'init 之前没有可用的会话');
});

test('并发限制：在途额度占满后新请求按 bridge_busy 拒绝且不派发', async () => {
  const harness = makeHarness();
  await connectHarness(harness);
  assert.equal(harness.invoker.pendingCount, 0);
  for (let id = 1; id <= PARENT_MAX_IN_FLIGHT; id += 1) {
    harness.bridge.handleRequest('session-1', id, { type: 'begin_edit', expectedRevision: 1 });
  }
  assert.equal(harness.invoker.pendingCount, PARENT_MAX_IN_FLIGHT);
  harness.bridge.handleRequest('session-1', PARENT_MAX_IN_FLIGHT + 1, { type: 'state' });
  assert.equal(harness.posted.at(-1).result.code, 'bridge_busy');
  assert.equal(harness.invoker.pendingCount, PARENT_MAX_IN_FLIGHT, '被拒请求不派发');
});

test('状态查询合并并发：多个查询共用一次桌面调用并得到同一回执', async () => {
  const harness = makeHarness();
  await connectHarness(harness);
  const before = harness.invoker.calls.length;
  harness.bridge.handleRequest('session-1', 1, { type: 'state' });
  harness.bridge.handleRequest('session-1', 2, { type: 'state' });
  harness.bridge.handleRequest('session-1', 3, { type: 'state' });
  assert.equal(harness.invoker.calls.length, before + 1, '并发查询必须合并');

  const finalState = projectState(7, true);
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(finalState));
  await settle();
  const queryReplies = harness.posted.filter((message) => message.type === 'reply');
  assert.equal(queryReplies.length, 3);
  for (const message of queryReplies) {
    assert.deepEqual(message.result, { ok: true, reply: reply(finalState) });
  }
});

test('变更回执：精确转发 { ok: true, reply }，回执匹配后未结记录收口', async () => {
  const harness = makeHarness();
  await connectHarness(harness);
  const command = { type: 'discard', expectedRevision: 1 };
  harness.bridge.handleRequest('session-1', 1, command);
  assert.deepEqual(harness.invoker.calls.at(-1), command);
  assert.equal(harness.bridge.unsettledCount, 1);

  const next = projectState(2, false);
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(next));
  await settle();
  assert.deepEqual(harness.posted.at(-1), {
    channel: WORKBENCH_DESKTOP_CHANNEL,
    type: 'reply',
    session: 'session-1',
    id: 1,
    result: { ok: true, reply: reply(next) },
  });
  assert.equal(harness.bridge.unsettledCount, 0);
});

test('已派发异常按未知：回执 unknown_result，未结记录保留', async () => {
  const harness = makeHarness();
  await connectHarness(harness);
  harness.bridge.handleRequest('session-1', 1, { type: 'continue_editing', expectedRevision: 1 });
  harness.invoker.failAt(harness.invoker.pendingCount - 1, 'unavailable');
  await settle();
  assert.deepEqual(harness.posted.at(-1).result, { ok: false, code: 'unknown_result' });
  assert.equal(harness.bridge.unsettledCount, 1, '不能假定未执行');
});

test('回包无效按 invalid_reply 呈现，未结记录同样保留', async () => {
  const harness = makeHarness();
  await connectHarness(harness);
  harness.bridge.handleRequest('session-1', 1, { type: 'replace', expectedRevision: 1 });
  harness.invoker.failAt(harness.invoker.pendingCount - 1, 'invalid_reply');
  await settle();
  assert.deepEqual(harness.posted.at(-1).result, { ok: false, code: 'invalid_reply' });
  assert.equal(harness.bridge.unsettledCount, 1);
});

test('超时兜底：回执 request_timeout、记录保留、额度释放；迟到解析只收口不投递', async () => {
  const harness = makeHarness();
  await connectHarness(harness);
  const saveIndex = harness.invoker.pendingCount;
  harness.bridge.handleRequest('session-1', 1, { type: 'save', expectedRevision: 1, projectJson: '{}' });
  assert.ok(harness.scheduler.size >= 1, '派发后应挂上超时计时');

  harness.scheduler.fireLast();
  assert.deepEqual(harness.posted.at(-1).result, { ok: false, code: 'request_timeout' });
  assert.equal(harness.bridge.unsettledCount, 1);

  // 超时释放在途额度：下一个查询仍可派发（旧保存调用仍在宿主在途）。
  harness.bridge.handleRequest('session-1', 2, { type: 'state' });
  assert.deepEqual(harness.invoker.calls.at(-1), { type: 'state' });
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(projectState(1, false)));
  await settle();

  // 迟到的保存回执：记录收口、状态吸收，但不再向子页投递第二条回复。
  const repliesBefore = harness.posted.filter((message) => message.type === 'reply').length;
  harness.invoker.replyAt(saveIndex, reply(projectState(4, false), WRITTEN(1, 4, 'a.moe-workbench')));
  await settle();
  assert.equal(harness.bridge.unsettledCount, 0);
  assert.deepEqual(harness.bridge.lastKnownState, projectState(4, false));
  const repliesAfter = harness.posted.filter((message) => message.type === 'reply').length;
  assert.equal(repliesAfter, repliesBefore, '迟到回执不得再次进入子页');
});

test('跨 load 迟到：旧 session 回执只收口旧记录，不提供本载状态', async () => {
  const harness = makeHarness();
  await connectHarness(harness);
  const beginIndex = harness.invoker.pendingCount;
  harness.bridge.handleRequest('session-1', 1, { type: 'begin_edit', expectedRevision: 1 });

  harness.bridge.handleLoad();
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(projectState(1, false)));
  await settle();
  assert.equal(harness.posted.at(-1).type, 'init');

  harness.invoker.replyAt(beginIndex, reply(projectState(2, true)));
  await settle();
  const lastPosted = harness.posted.at(-1);
  assert.equal(lastPosted.type, 'init', '旧 session 回执不得转发');
  assert.deepEqual(harness.bridge.lastKnownState, projectState(1, false));
  assert.equal(harness.bridge.unsettledCount, 0);
  harness.bridge.handleRequest('session-2', 1, { type: 'state' });
  harness.invoker.replyAt(0, reply(projectState(2, true)));
  await settle();
  assert.deepEqual(harness.bridge.lastKnownState, projectState(2, true));
});

test('状态推送：连接后按 session 转发；同修订不同内容不回退本地认知', async () => {
  const harness = makeHarness();
  await connectHarness(harness, projectState(5, false));

  harness.bridge.pushHostState(projectState(6, true));
  assert.deepEqual(harness.posted.at(-1), {
    channel: WORKBENCH_DESKTOP_CHANNEL,
    type: 'state',
    session: 'session-1',
    state: projectState(6, true),
  });

  // 同修订不同内容：转发交由子页拒绝，本地认知保持先到的内容。
  harness.bridge.pushHostState(projectState(6, false));
  assert.deepEqual(harness.bridge.lastKnownState, projectState(6, true));

  // 未连接时只吸收，不转发；下一次 init 使用最新认知。
  harness.bridge.handleLoad();
  harness.bridge.pushHostState(projectState(8, false));
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(projectState(9, false)));
  await settle();
  assert.equal(harness.posted.at(-1).type, 'init');
  assert.deepEqual(harness.posted.at(-1).state, projectState(9, false));
  assert.ok(!harness.posted.some((message) => message.type === 'state' && message.state.revision === 8));
});

test('dispose：清理计时器，迟到的解析不再投递', async () => {
  const harness = makeHarness();
  await connectHarness(harness);
  harness.bridge.handleRequest('session-1', 1, { type: 'begin_edit', expectedRevision: 1 });
  assert.ok(harness.scheduler.activeCount >= 1);
  harness.bridge.dispose();
  assert.equal(harness.scheduler.activeCount, 0, '计时器必须清理');
  const postedBefore = harness.posted.length;
  harness.invoker.replyAt(harness.invoker.pendingCount - 1, reply(projectState(2, true)));
  await settle();
  assert.equal(harness.posted.length, postedBefore, 'dispose 后不再发送');
});

test('宿主状态解析入口只接受四字段状态（与平台解析同口径）', () => {
  assert.equal(parseWorkbenchProjectState(projectState(1, false)) !== null, true);
  assert.equal(parseWorkbenchProjectState({ revision: 1, dirty: false }), null);
});

test('旧 load 普通查询不能为读取失败的新 load 提供 clean 初值', async () => {
  const h = makeHarness();
  await connectHarness(h);
  h.bridge.handleRequest('session-1', 1, { type: 'state' });
  h.bridge.pushHostState(projectState(2, true));
  h.bridge.handleLoad();
  h.invoker.failAt(1, 'unavailable');
  await settle();
  h.invoker.replyAt(0, reply(projectState(1, false)));
  await settle();
  h.bridge.handleReady();
  assert.equal(h.bridge.isConnected, false);
  assert.ok(!h.posted.some(m => m.type === 'init' && m.session === 'session-2'));
  h.invoker.replyAt(0, reply(projectState(2, true)));
  await settle();
  assert.equal(h.posted.at(-1).recoveryRequired, true);
});

test('旧 load 变更回执也不能建立新 load 的初值或解除其恢复要求', async () => {
  const h = makeHarness();
  await connectHarness(h, projectState(2, true));
  h.bridge.handleRequest('session-1', 1, { type: 'discard', expectedRevision: 2 });
  h.bridge.pushHostState(projectState(4, true));
  h.bridge.handleLoad();
  h.invoker.failAt(1, 'unavailable');
  await settle();
  h.invoker.replyAt(0, reply(projectState(3, false)));
  await settle();
  h.bridge.handleReady();
  assert.equal(h.bridge.isConnected, false);
  h.invoker.replyAt(0, reply(projectState(4, true)));
  await settle();
  assert.equal(h.posted.at(-1).recoveryRequired, true);
});

test('跨 load 保留状态水位，迟到旧事件不能把初始状态回退为 clean', async () => {
  const h = makeHarness();
  await connectHarness(h, projectState(8, true));
  h.bridge.handleLoad();
  h.invoker.failAt(0, 'unavailable');
  await settle();
  h.bridge.pushHostState(projectState(7, false));
  h.bridge.handleReady();
  assert.equal(h.bridge.isConnected, false);
  h.invoker.replyAt(0, reply(projectState(8, true)));
  await settle();
  assert.equal(h.posted.at(-1).recoveryRequired, true);
});
