const test = require('node:test');
const assert = require('node:assert/strict');

const { buildMenuTree, flattenEnabledItems } = require('../.test-build/menuTree.js');

// V2-2 菜单数据树：尚无后端的分区灰显「尚未开放」且不可执行；预设项只读显示
// 当前名并跳能力页；撤权后只保留「打开控制中心」「退出…」两个可达项。

const ACTIVE_VIEW = { revoked: false, closeConfirmation: false, activePreset: 'offline-echo' };
const MATERIAL = {
  source: 'builtin',
  status: 'playing',
  actions: [{ id: 'idle', label: '待机' }],
  actionId: 'idle',
};

function byId(nodes, id) {
  for (const node of nodes) {
    if (node.id === id) return node;
    const found = byId(node.children ?? [], id);
    if (found !== null) return found;
  }
  return null;
}

test('菜单树给出完整键盘可达的动作项与灰显说明', () => {
  const tree = buildMenuTree(ACTIVE_VIEW, MATERIAL);
  const ids = tree.map((node) => node.id);
  assert.deepEqual(ids, [
    'chat',
    'ask',
    'interact',
    'assist',
    'materials',
    'preset',
    'memory',
    'ability',
    'control',
    'pin',
    'hide',
    'quit',
  ]);

  const chat = byId(tree, 'chat');
  assert.equal(chat.disabledReason, null);
  assert.deepEqual(chat.action, { type: 'open_bubble' });
  assert.equal(chat.hint, '双击');

  // 尚无后端的分区灰显且必须带文字说明，不可执行。
  for (const id of ['ask', 'pin']) {
    const node = byId(tree, id);
    assert.equal(node.disabledReason, '尚未开放');
    assert.equal(node.action, null);
  }
  assert.equal(byId(tree, 'interact').children.every((child) => child.disabledReason === '尚未开放'), true);
  assert.equal(byId(tree, 'assist').children.every((child) => child.disabledReason === '尚未开放'), true);
  assert.equal(byId(tree, 'materials.studio').disabledReason, '尚未开放');
});

test('动作子菜单映射 play/toggle_pause，勾选当前动作', () => {
  const tree = buildMenuTree(ACTIVE_VIEW, MATERIAL);
  const idle = byId(tree, 'materials.idle');
  assert.equal(idle.checked, true);
  assert.deepEqual(idle.action, { type: 'play', actionId: 'idle' });
  const toggle = byId(tree, 'materials.toggle-pause');
  assert.equal(toggle.label, '暂停动画');
  assert.deepEqual(toggle.action, { type: 'toggle_pause' });

  const paused = buildMenuTree(ACTIVE_VIEW, { ...MATERIAL, status: 'paused' });
  assert.equal(byId(paused, 'materials.toggle-pause').label, '继续播放');
  // 空素材时暂停入口灰显并说明原因。
  const empty = buildMenuTree(ACTIVE_VIEW, null);
  assert.notEqual(byId(empty, 'materials.toggle-pause').disabledReason, null);
});

test('预设项只读显示当前名并跳能力页，不派发 select_preset', () => {
  const tree = buildMenuTree(ACTIVE_VIEW, MATERIAL);
  const preset = byId(tree, 'preset');
  assert.equal(preset.label, '预设：offline-echo');
  assert.deepEqual(preset.action, { type: 'show_main', page: 'ability' });
  const treeWithoutPreset = buildMenuTree({ ...ACTIVE_VIEW, activePreset: '' }, MATERIAL);
  assert.equal(byId(treeWithoutPreset, 'preset').label, '预设：');
});

test('记忆与能力导航走 show_main 白名单页面', () => {
  const tree = buildMenuTree(ACTIVE_VIEW, MATERIAL);
  assert.deepEqual(byId(tree, 'memory').action, { type: 'show_main', page: 'memory' });
  assert.deepEqual(byId(tree, 'ability').action, { type: 'show_main', page: 'ability' });
  assert.deepEqual(byId(tree, 'control').action, { type: 'show_chat' });
  assert.deepEqual(byId(tree, 'hide').action, { type: 'hide_pet' });
  assert.deepEqual(byId(tree, 'quit').action, { type: 'quit' });
  assert.equal(byId(tree, 'quit').danger, true);
});

test('关闭确认挂起时业务项灰显，控制中心与退出仍可达', () => {
  const tree = buildMenuTree({ ...ACTIVE_VIEW, closeConfirmation: true }, MATERIAL);
  assert.notEqual(byId(tree, 'chat').disabledReason, null);
  assert.notEqual(byId(tree, 'memory').disabledReason, null);
  assert.equal(byId(tree, 'memory').disabledReason, '关闭确认处理中');
  assert.equal(byId(tree, 'control').disabledReason, null);
  assert.equal(byId(tree, 'quit').disabledReason, null);
});

test('撤权后只保留打开控制中心与退出两项可达，其余灰显', () => {
  const tree = buildMenuTree({ ...ACTIVE_VIEW, revoked: true }, MATERIAL);
  const reachable = flattenEnabledItems(tree).map((node) => node.id);
  assert.deepEqual(reachable.sort(), ['control', 'quit']);
  assert.equal(byId(tree, 'chat').disabledReason, '授权已撤回');
  assert.equal(byId(tree, 'memory').disabledReason, '授权已撤回');
});

test('宿主快照未到达时除退出外全部灰显，不伪造入口', () => {
  const tree = buildMenuTree(null, null);
  const reachable = flattenEnabledItems(tree).map((node) => node.id);
  assert.deepEqual(reachable, ['quit']);
  assert.equal(byId(tree, 'chat').disabledReason, '尚未连接桌面宿主');
});

test('键盘焦点序列只含可用项并保持层级顺序', () => {
  const tree = buildMenuTree(ACTIVE_VIEW, MATERIAL);
  const flat = flattenEnabledItems(tree);
  assert.equal(flat[0].id, 'chat');
  assert.equal(flat.includes(byId(tree, 'ask')), false);
  assert.equal(flat.includes(byId(tree, 'materials.idle')), true);
  assert.equal(flat[flat.length - 1].id, 'quit');
});
