const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseWorkbenchHostState,
  isStaleWorkbenchState,
  workbenchCommandAllowed,
  workbenchBeginEditCommand,
  workbenchContinueEditingCommand,
  workbenchDiscardCommand,
  workbenchOpenCommand,
  workbenchStateCommand,
  WORKBENCH_IPC_COMMAND,
  WORKBENCH_STATE_EVENT,
} = require('../.test-build/workbenchIpc.js');
const { resolveWindowPage } = require('../.test-build/windowLabel.js');

const IPC_NAMES = require('../.test-build/protocol.js').IPC;

test('IPC 名称与事件名冻结', () => {
  assert.equal(WORKBENCH_IPC_COMMAND, 'prototype_workbench');
  assert.equal(WORKBENCH_STATE_EVENT, 'prototype://workbench');
  // 不与既有聊天/素材 IPC 冲突。
  const existing = Object.values(IPC_NAMES);
  assert.ok(!existing.includes(WORKBENCH_IPC_COMMAND));
  assert.ok(!existing.includes(WORKBENCH_STATE_EVENT));
});

test('命令构造只携带 type 与必需字段，没有多余字段', () => {
  assert.deepEqual(workbenchOpenCommand(), { type: 'open' });
  assert.deepEqual(workbenchStateCommand(), { type: 'state' });
  assert.deepEqual(workbenchBeginEditCommand(3), { type: 'begin_edit', expectedRevision: 3 });
  assert.deepEqual(workbenchDiscardCommand(4), { type: 'discard', expectedRevision: 4 });
  assert.deepEqual(workbenchContinueEditingCommand(5), { type: 'continue_editing', expectedRevision: 5 });
  assert.deepEqual(Object.keys(workbenchBeginEditCommand(1)), ['type', 'expectedRevision']);
});

test('回复解析：只接受精确的 { revision, dirty, exitBlocked }', () => {
  assert.deepEqual(parseWorkbenchHostState({ revision: 1, dirty: false, exitBlocked: false }), {
    revision: 1,
    dirty: false,
    exitBlocked: false,
  });
  assert.deepEqual(parseWorkbenchHostState({ revision: 7, dirty: true, exitBlocked: true }), {
    revision: 7,
    dirty: true,
    exitBlocked: true,
  });
});

test('回复解析拒绝缺失、多余字段与非法 revision', () => {
  const invalid = [
    null,
    undefined,
    'state',
    [],
    {},
    { revision: 1, dirty: false },
    { revision: 1, dirty: false, exitBlocked: false, extra: 1 },
    { revision: 0, dirty: false, exitBlocked: false },
    { revision: -1, dirty: false, exitBlocked: false },
    { revision: 1.5, dirty: false, exitBlocked: false },
    { revision: Number.NaN, dirty: false, exitBlocked: false },
    { revision: 2 ** 53, dirty: false, exitBlocked: false },
    { revision: '2', dirty: false, exitBlocked: false },
    { revision: 2, dirty: 'yes', exitBlocked: false },
    { revision: 2, dirty: false, exitBlocked: 1 },
  ];
  for (const payload of invalid) {
    assert.equal(parseWorkbenchHostState(payload), null, JSON.stringify(payload) ?? String(payload));
  }
});

test('修订单调：旧修订的回包与事件按过期丢弃', () => {
  assert.equal(isStaleWorkbenchState({ revision: 3, dirty: false, exitBlocked: false }, 4), true);
  assert.equal(isStaleWorkbenchState({ revision: 4, dirty: false, exitBlocked: false }, 4), false);
  assert.equal(isStaleWorkbenchState({ revision: 5, dirty: false, exitBlocked: false }, 4), false);
});

test('窗口来源许可：open 仅 main，编辑命令仅 workbench，state 允许两者', () => {
  for (const type of ['open', 'state', 'begin_edit', 'discard', 'continue_editing']) {
    if (type === 'begin_edit' || type === 'discard' || type === 'continue_editing') {
      assert.equal(workbenchCommandAllowed('main', type), false, type);
      assert.equal(workbenchCommandAllowed('workbench', type), true, type);
    } else if (type === 'open') {
      assert.equal(workbenchCommandAllowed('main', type), true, type);
      assert.equal(workbenchCommandAllowed('workbench', type), false, type);
    } else {
      assert.equal(workbenchCommandAllowed('main', type), true, type);
      assert.equal(workbenchCommandAllowed('workbench', type), true, type);
    }
    assert.equal(workbenchCommandAllowed('pet', type), false, type);
    assert.equal(workbenchCommandAllowed(null, type), false, type);
    assert.equal(workbenchCommandAllowed(undefined, type), false, type);
  }
});

test('workbench 窗口 label 路由到独立页面', () => {
  assert.equal(resolveWindowPage('workbench'), 'workbench');
  assert.equal(resolveWindowPage('main'), 'main');
  assert.equal(resolveWindowPage('pet'), 'pet');
  assert.equal(resolveWindowPage('unknown-window'), 'unknown');
  assert.equal(resolveWindowPage(null), 'unknown');
});
