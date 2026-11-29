const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseWorkbenchProjectState,
  parseWorkbenchProjectReply,
  workbenchProjectCommandAllowed,
  workbenchProjectBeginEditCommand,
  workbenchProjectContinueEditingCommand,
  workbenchProjectDiscardCommand,
  workbenchProjectReplaceCommand,
  workbenchProjectSaveCommand,
  workbenchProjectStateCommand,
  WORKBENCH_PROJECT_IPC_COMMAND,
  WORKBENCH_PROJECT_STATE_EVENT,
} = require('../.test-build/workbenchProjectIpc.js');
const { IPC: IPC_NAMES } = require('../.test-build/protocol.js');

test('项目 IPC 名称与事件名冻结', () => {
  assert.equal(WORKBENCH_PROJECT_IPC_COMMAND, 'prototype_workbench_project');
  assert.equal(WORKBENCH_PROJECT_STATE_EVENT, 'prototype://workbench-project');
  // 不与既有聊天/素材/旧工作台 IPC 冲突。
  const existing = Object.values(IPC_NAMES);
  assert.ok(!existing.includes(WORKBENCH_PROJECT_IPC_COMMAND));
  assert.ok(!existing.includes(WORKBENCH_PROJECT_STATE_EVENT));
});

test('命令构造只携带 type 与必需字段，没有多余字段', () => {
  assert.deepEqual(workbenchProjectStateCommand(), { type: 'state' });
  assert.deepEqual(workbenchProjectBeginEditCommand(3), { type: 'begin_edit', expectedRevision: 3 });
  assert.deepEqual(workbenchProjectReplaceCommand(4), { type: 'replace', expectedRevision: 4 });
  assert.deepEqual(workbenchProjectDiscardCommand(5), { type: 'discard', expectedRevision: 5 });
  assert.deepEqual(workbenchProjectContinueEditingCommand(6), { type: 'continue_editing', expectedRevision: 6 });
  assert.deepEqual(workbenchProjectSaveCommand(7, '{}'), { type: 'save', expectedRevision: 7, projectJson: '{}' });
  assert.deepEqual(Object.keys(workbenchProjectSaveCommand(1, 'x')), ['type', 'expectedRevision', 'projectJson']);
});

test('状态解析：只接受精确的 { revision, dirty, exitBlocked, busy }', () => {
  assert.deepEqual(parseWorkbenchProjectState({ revision: 1, dirty: false, exitBlocked: false, busy: false }), {
    revision: 1,
    dirty: false,
    exitBlocked: false,
    busy: false,
  });
  assert.deepEqual(parseWorkbenchProjectState({ revision: 9, dirty: true, exitBlocked: true, busy: true }), {
    revision: 9,
    dirty: true,
    exitBlocked: true,
    busy: true,
  });
});

test('状态解析拒绝缺失、多余字段与非法 revision', () => {
  const invalid = [
    null,
    undefined,
    'state',
    [],
    {},
    { revision: 1, dirty: false, exitBlocked: false },
    { revision: 1, dirty: false, exitBlocked: false, busy: false, extra: 1 },
    { revision: 0, dirty: false, exitBlocked: false, busy: false },
    { revision: 1.5, dirty: false, exitBlocked: false, busy: false },
    { revision: '3', dirty: false, exitBlocked: false, busy: false },
    { revision: 3, dirty: 'false', exitBlocked: false, busy: false },
    { revision: 3, dirty: false, exitBlocked: 0, busy: false },
    { revision: 3, dirty: false, exitBlocked: false, busy: 1 },
  ];
  for (const payload of invalid) {
    assert.equal(parseWorkbenchProjectState(payload), null, JSON.stringify(payload));
  }
});

test('回复解析：receipt 为 null 或精确的保存回执', () => {
  const state = { revision: 4, dirty: false, exitBlocked: false, busy: false };
  assert.deepEqual(parseWorkbenchProjectReply({ state, receipt: null }), { state, receipt: null });
  assert.deepEqual(
    parseWorkbenchProjectReply({
      state,
      receipt: { status: 'written', expectedRevision: 3, committedRevision: 4, fileName: 'a.moe-workbench' },
    }),
    { state, receipt: { status: 'written', expectedRevision: 3, committedRevision: 4, fileName: 'a.moe-workbench' } },
  );
  assert.deepEqual(
    parseWorkbenchProjectReply({
      state,
      receipt: { status: 'cancelled', expectedRevision: 3, committedRevision: 4, fileName: null },
    }),
    { state, receipt: { status: 'cancelled', expectedRevision: 3, committedRevision: 4, fileName: null } },
  );
});

test('回复解析拒绝形状不符的回执', () => {
  const state = { revision: 4, dirty: true, exitBlocked: false, busy: false };
  const invalid = [
    {},
    { state },
    { receipt: null },
    { state, receipt: {} },
    { state, receipt: { status: 'written', expectedRevision: 1, committedRevision: 2 } },
    { state, receipt: { status: 'written', expectedRevision: 1, committedRevision: 2, fileName: '' } },
    { state, receipt: { status: 'written', expectedRevision: 1, committedRevision: 2, fileName: 'x', extra: 1 } },
    { state, receipt: { status: 'cancelled', expectedRevision: 1, committedRevision: 2, fileName: 'x' } },
    { state, receipt: { status: 'cancelled', expectedRevision: 1, committedRevision: 2, fileName: '' } },
    { state, receipt: { status: 'pending', expectedRevision: 1, committedRevision: 2, fileName: null } },
    { state, receipt: { status: 'written', expectedRevision: 0, committedRevision: 2, fileName: 'x' } },
    { state: { revision: 1, dirty: false, exitBlocked: false }, receipt: null },
  ];
  for (const payload of invalid) {
    assert.equal(parseWorkbenchProjectReply(payload), null, JSON.stringify(payload));
  }
});

test('窗口来源许可：仅 workbench 窗口可用', () => {
  assert.equal(workbenchProjectCommandAllowed('workbench'), true);
  for (const label of ['main', 'pet', 'bubble', 'menu', 'unknown', null, undefined, '']) {
    assert.equal(workbenchProjectCommandAllowed(label), false, String(label));
  }
});
