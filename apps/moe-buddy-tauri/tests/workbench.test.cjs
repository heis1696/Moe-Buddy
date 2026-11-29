const test = require('node:test');
const assert = require('node:assert/strict');

const {
  WORKBENCH_NODE_SPECS,
  WORKBENCH_PENDING_CAPABILITIES,
  WORKBENCH_TEMPLATES,
  WorkbenchEditor,
  workbenchEdgeConditionProblem,
  workbenchHints,
  workbenchLockProblem,
  workbenchNodeBadge,
  workbenchParamValueProblem,
} = require('../.test-build/workbench.js');

/** 构造已解锁编辑器，并返回一个可复用的图像生成节点 ID。 */
function unlockedEditor(options = {}) {
  const editor = new WorkbenchEditor(options);
  assert.equal(editor.apply({ type: 'add_node', canvas: 'generation', nodeType: 'gen_image', x: 0, y: 0 }).ok, false);
  editor.unlockEditing();
  return editor;
}

function addNode(editor, nodeType, canvas = 'generation', x = 0, y = 0) {
  const outcome = editor.apply({ type: 'add_node', canvas, nodeType, x, y });
  assert.equal(outcome.ok, true, `add_node 应成功：${JSON.stringify(outcome)}`);
  const draft = editor.canvas(canvas);
  return draft.nodes[draft.nodes.length - 1].id;
}

const COMPLETED = { kind: 'completed' };
const LOOP_BOUNDARY = { kind: 'loop_boundary' };
const trigger = (name) => ({ kind: 'named_trigger', name });
const boolParam = (name, value = true) => ({ kind: 'boolean_param', name, value });

test('首次编辑前处于 pending_begin 锁定；unlock 后才能添加节点', () => {
  const editor = new WorkbenchEditor();
  assert.equal(editor.editLock, 'pending_begin');
  assert.equal(editor.editUnlocked, false);
  const locked = editor.apply({ type: 'add_node', canvas: 'generation', nodeType: 'gen_prompt', x: 0, y: 0 });
  assert.equal(locked.ok, false);
  assert.match(locked.problem, /尚未确认/);
  assert.equal(editor.canvas('generation').nodes.length, 0);

  editor.unlockEditing();
  assert.equal(editor.editUnlocked, true);
  const outcome = editor.apply({ type: 'add_node', canvas: 'generation', nodeType: 'gen_prompt', x: 0, y: 0 });
  assert.equal(outcome.ok, true);
  assert.equal(editor.canvas('generation').nodes.length, 1);
});

test('未确认与重置期间的编辑锁定文案固定、互不相同且不暴露协议词', () => {
  const problems = ['unconfirmed', 'confirming', 'resetting', 'pending_begin'].map((lock) => workbenchLockProblem(lock));
  assert.equal(new Set(problems).size, problems.length);
  for (const problem of problems) {
    assert.doesNotMatch(problem, /begin_edit|revision|discard|continue_editing/);
  }
  assert.match(workbenchLockProblem('unconfirmed'), /未确认/);
  assert.match(workbenchLockProblem('resetting'), /清空/);
});

test('参数校验：文本上限、整数范围、布尔与枚举；pending 字段一律拒绝', () => {
  const promptSpec = WORKBENCH_NODE_SPECS.gen_prompt.params.find((p) => p.key === 'text');
  assert.match(workbenchParamValueProblem(promptSpec, 'x'.repeat(2001)), /最长 2000/);
  assert.equal(workbenchParamValueProblem(promptSpec, '一个提示词'), null);

  const countSpec = WORKBENCH_NODE_SPECS.gen_image.params.find((p) => p.key === 'count');
  assert.match(workbenchParamValueProblem(countSpec, 9), /1 到 8/);
  assert.match(workbenchParamValueProblem(countSpec, 1.5), /整数/);

  const playModeSpec = WORKBENCH_NODE_SPECS.anim_clip.params.find((p) => p.key === 'playMode');
  assert.match(workbenchParamValueProblem(playModeSpec, '随机播放'), /单次 \/ 循环|只能选择/);
  assert.equal(workbenchParamValueProblem(playModeSpec, '循环'), null);

  const apiKeySpec = WORKBENCH_NODE_SPECS.gen_model_connection.params.find((p) => p.key === 'apiKey');
  assert.match(workbenchParamValueProblem(apiKeySpec, 'sk-synthetic'), /待接入/);
});

test('播放节点只表达 Clip 引用与单次/循环；优先级与抢占属于动作配置', () => {
  const clipSpec = WORKBENCH_NODE_SPECS.anim_clip;
  const keys = clipSpec.params.map((param) => param.key);
  assert.deepEqual(keys, ['clipRef', 'playMode', 'note']);
  assert.equal(WORKBENCH_NODE_SPECS.anim_finish.canvas, 'animation');
  assert.ok(!WORKBENCH_NODE_SPECS.anim_entry, '入口是动作配置而不是节点类型');
  assert.ok(!WORKBENCH_NODE_SPECS.anim_transition, '条件属于时序边而不是中间节点');
});

test('set_param 只接受本节点已定义且合法的参数', () => {
  const editor = unlockedEditor();
  const promptId = addNode(editor, 'gen_prompt');
  const ok = editor.apply({ type: 'set_param', canvas: 'generation', nodeId: promptId, paramKey: 'text', value: '合成提示词' });
  assert.equal(ok.ok, true);
  assert.equal(editor.canvas('generation').nodes[0].params.text, '合成提示词');

  const unknown = editor.apply({ type: 'set_param', canvas: 'generation', nodeId: promptId, paramKey: 'clipRef', value: 'x' });
  assert.equal(unknown.ok, false);
  assert.match(unknown.problem, /没有此参数/);

  const overlong = editor.apply({ type: 'set_param', canvas: 'generation', nodeId: promptId, paramKey: 'text', value: 'x'.repeat(2001) });
  assert.equal(overlong.ok, false);
  assert.match(overlong.problem, /最长 2000/);
  assert.equal(editor.canvas('generation').nodes[0].params.text, '合成提示词');
});

test('数据端口规则：类型匹配、方向、自连、重复、单输入与跨图拒绝', () => {
  const editor = unlockedEditor();
  const promptId = addNode(editor, 'gen_prompt');
  const imageId = addNode(editor, 'gen_image', 'generation', 300, 0);
  const anchorId = addNode(editor, 'gen_anchor', 'generation', 300, 200);

  const ok = editor.apply({ type: 'connect', canvas: 'generation', fromNodeId: promptId, fromPortId: 'out', toNodeId: imageId, toPortId: 'prompt' });
  assert.equal(ok.ok, true, ok.problem ?? '');

  const mismatch = editor.apply({ type: 'connect', canvas: 'generation', fromNodeId: anchorId, fromPortId: 'out', toNodeId: imageId, toPortId: 'prompt' });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.problem, /端口类型不匹配/);

  const duplicate = editor.apply({ type: 'connect', canvas: 'generation', fromNodeId: promptId, fromPortId: 'out', toNodeId: imageId, toPortId: 'prompt' });
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.problem, /已存在/);

  const removeBgId = addNode(editor, 'gen_remove_bg', 'generation', 500, 0);
  const selfLoop = editor.apply({ type: 'connect', canvas: 'generation', fromNodeId: removeBgId, fromPortId: 'out', toNodeId: removeBgId, toPortId: 'image' });
  assert.equal(selfLoop.ok, false);
  assert.match(selfLoop.problem, /自连/);

  // 动画画布上无法引用生成画布的节点：跨图连线被拒绝。
  const cross = editor.apply({ type: 'connect', canvas: 'animation', fromNodeId: promptId, fromPortId: 'out', toNodeId: imageId, toPortId: 'prompt' });
  assert.equal(cross.ok, false);
  assert.match(cross.problem, /跨图|不属于当前画布/);

  // 输出端口连到不同类型的输入端口被拒绝。
  const second = editor.apply({ type: 'connect', canvas: 'generation', fromNodeId: promptId, fromPortId: 'out', toNodeId: imageId, toPortId: 'anchor' });
  assert.equal(second.ok, false);
  assert.match(second.problem, /类型不匹配/);

  // 数据连线携带时序条件或优先级被拒绝。
  const withCondition = editor.apply({ type: 'connect', canvas: 'generation', fromNodeId: promptId, fromPortId: 'out', toNodeId: imageId, toPortId: 'anchor', condition: COMPLETED, priority: 2 });
  assert.equal(withCondition.ok, false);
});

test('同一数据输入端口只接受一条连线；删除节点连带删除边', () => {
  const editor = unlockedEditor();
  const promptA = addNode(editor, 'gen_prompt', 'generation', 0, 0);
  const promptB = addNode(editor, 'gen_prompt', 'generation', 0, 120);
  const imageId = addNode(editor, 'gen_image', 'generation', 300, 0);

  assert.equal(editor.apply({ type: 'connect', canvas: 'generation', fromNodeId: promptA, fromPortId: 'out', toNodeId: imageId, toPortId: 'prompt' }).ok, true);
  const busy = editor.apply({ type: 'connect', canvas: 'generation', fromNodeId: promptB, fromPortId: 'out', toNodeId: imageId, toPortId: 'prompt' });
  assert.equal(busy.ok, false);
  assert.match(busy.problem, /已有连线/);

  const deleteOutcome = editor.apply({ type: 'delete_selection', canvas: 'generation', nodeIds: [promptA], edgeIds: [] });
  assert.equal(deleteOutcome.ok, true);
  const draft = editor.canvas('generation');
  assert.equal(draft.nodes.length, 2);
  assert.equal(draft.edges.length, 0);

  const empty = editor.apply({ type: 'delete_selection', canvas: 'generation', nodeIds: [], edgeIds: [] });
  assert.equal(empty.ok, false);
  assert.match(empty.problem, /未选择/);
});

test('动画时序规则：允许自环与多入边；条件按 A0 结构化字段校验', () => {
  const editor = unlockedEditor();
  const loopClip = addNode(editor, 'anim_clip', 'animation', 0, 0);
  editor.apply({ type: 'set_param', canvas: 'animation', nodeId: loopClip, paramKey: 'playMode', value: '循环' });
  const entryClip = addNode(editor, 'anim_clip', 'animation', 0, 200);
  const otherClip = addNode(editor, 'anim_clip', 'animation', 300, 0);
  const finish = addNode(editor, 'anim_finish', 'animation', 300, 200);

  // 时序自环：循环片段用循环边界连回自己，是 A0 允许的时序循环。
  const selfLoop = editor.apply({
    type: 'connect', canvas: 'animation',
    fromNodeId: loopClip, fromPortId: 'out', toNodeId: loopClip, toPortId: 'in',
    condition: LOOP_BOUNDARY, priority: 5,
  });
  assert.equal(selfLoop.ok, true, selfLoop.problem ?? '');

  // 时序多入边：多个片段连到同一输入端口（不同条件/优先级的候选转换）。
  const fromEntry = editor.apply({
    type: 'connect', canvas: 'animation',
    fromNodeId: entryClip, fromPortId: 'out', toNodeId: loopClip, toPortId: 'in',
    condition: COMPLETED, priority: 0,
  });
  assert.equal(fromEntry.ok, true, fromEntry.problem ?? '');
  const fromOther = editor.apply({
    type: 'connect', canvas: 'animation',
    fromNodeId: otherClip, fromPortId: 'out', toNodeId: loopClip, toPortId: 'in',
    condition: trigger('pat'), priority: 1,
  });
  assert.equal(fromOther.ok, true, fromOther.problem ?? '');

  // 端点相同但条件不同：是不同的候选转换，不视为重复。
  const sameEndpointsDifferentCondition = editor.apply({
    type: 'connect', canvas: 'animation',
    fromNodeId: otherClip, fromPortId: 'out', toNodeId: loopClip, toPortId: 'in',
    condition: trigger('wave'), priority: 1,
  });
  assert.equal(sameEndpointsDifferentCondition.ok, true, sameEndpointsDifferentCondition.problem ?? '');
  // 端点、条件与优先级都相同：重复被拒绝。
  const exactDuplicate = editor.apply({
    type: 'connect', canvas: 'animation',
    fromNodeId: otherClip, fromPortId: 'out', toNodeId: loopClip, toPortId: 'in',
    condition: trigger('wave'), priority: 1,
  });
  assert.equal(exactDuplicate.ok, false);
  assert.match(exactDuplicate.problem, /已存在/);

  // Completed 只能从单次片段发出；LoopBoundary 只能从循环片段发出。
  const completedFromLoop = editor.apply({
    type: 'connect', canvas: 'animation',
    fromNodeId: loopClip, fromPortId: 'out', toNodeId: finish, toPortId: 'in',
    condition: COMPLETED, priority: 0,
  });
  assert.equal(completedFromLoop.ok, false);
  assert.match(completedFromLoop.problem, /片段完成.*单次/);
  const boundaryFromOnce = editor.apply({
    type: 'connect', canvas: 'animation',
    fromNodeId: entryClip, fromPortId: 'out', toNodeId: finish, toPortId: 'in',
    condition: LOOP_BOUNDARY, priority: 0,
  });
  assert.equal(boundaryFromOnce.ok, false);
  assert.match(boundaryFromOnce.problem, /循环边界.*循环/);

  // 布尔参数 / 命名触发需要非空名称；布尔参数还需显式 boolean 比较值。
  assert.match(workbenchEdgeConditionProblem(boolParam('  ')), /参数名/);
  assert.equal(workbenchEdgeConditionProblem(boolParam('isSleeping', true)), null);
  assert.equal(workbenchEdgeConditionProblem(boolParam('isSleeping', false)), null);
  assert.match(workbenchEdgeConditionProblem({ kind: 'boolean_param', name: 'isSleeping', value: 'yes' }), /比较值/);
  assert.match(workbenchEdgeConditionProblem(trigger('')), /触发名/);
  assert.equal(workbenchEdgeConditionProblem(trigger('rewind')), null);
  assert.equal(workbenchEdgeConditionProblem(COMPLETED), null);
  const badPriority = editor.apply({
    type: 'connect', canvas: 'animation',
    fromNodeId: entryClip, fromPortId: 'out', toNodeId: finish, toPortId: 'in',
    condition: COMPLETED, priority: 1000,
  });
  assert.equal(badPriority.ok, false);
  assert.match(badPriority.problem, /优先级/);

  // 时序连线缺少条件被拒绝；数据连线不受影响。
  const noCondition = editor.apply({
    type: 'connect', canvas: 'animation',
    fromNodeId: entryClip, fromPortId: 'out', toNodeId: finish, toPortId: 'in',
  });
  assert.equal(noCondition.ok, false);
  assert.match(noCondition.problem, /条件/);
});

test('set_edge_draft 修改条件与优先级并可撤销；未知连线拒绝', () => {
  const editor = unlockedEditor();
  const onceClip = addNode(editor, 'anim_clip', 'animation', 0, 0);
  const finish = addNode(editor, 'anim_finish', 'animation', 300, 0);
  assert.equal(editor.apply({
    type: 'connect', canvas: 'animation',
    fromNodeId: onceClip, fromPortId: 'out', toNodeId: finish, toPortId: 'in',
    condition: COMPLETED, priority: 0,
  }).ok, true);
  const edgeId = editor.canvas('animation').edges[0].id;

  const renamed = editor.apply({
    type: 'set_edge_draft', canvas: 'animation', edgeId,
    condition: trigger('rewind'), priority: 7,
  });
  assert.equal(renamed.ok, true, renamed.problem ?? '');
  const edge = editor.canvas('animation').edges[0];
  assert.equal(edge.condition.kind, 'named_trigger');
  assert.equal(edge.condition.name, 'rewind');
  assert.equal(edge.priority, 7);

  assert.equal(editor.apply({ type: 'set_edge_draft', canvas: 'animation', edgeId: 'wb-e-999', condition: COMPLETED, priority: 0 }).ok, false);
  assert.equal(editor.apply({ type: 'set_edge_draft', canvas: 'generation', edgeId, condition: COMPLETED, priority: 0 }).ok, false);

  assert.equal(editor.undo('animation'), true);
  const restored = editor.canvas('animation').edges[0];
  assert.equal(restored.condition.kind, 'completed');
  assert.equal(restored.priority, 0);
});

test('布尔条件携带显式比较值：true/false 皆可表达并贯通重复判定与历史', () => {
  const editor = unlockedEditor();
  const onceClip = addNode(editor, 'anim_clip', 'animation', 0, 0);
  const otherClip = addNode(editor, 'anim_clip', 'animation', 300, 0);
  const connected = editor.apply({
    type: 'connect', canvas: 'animation',
    fromNodeId: onceClip, fromPortId: 'out', toNodeId: otherClip, toPortId: 'in',
    condition: boolParam('isSleeping', false), priority: 3,
  });
  assert.equal(connected.ok, true, connected.problem ?? '');
  const edge = editor.canvas('animation').edges[0];
  assert.deepEqual(edge.condition, { kind: 'boolean_param', name: 'isSleeping', value: false });

  // 同端点同名但比较值不同：是不同候选转换；同值才是重复。
  const differentValue = editor.apply({
    type: 'connect', canvas: 'animation',
    fromNodeId: onceClip, fromPortId: 'out', toNodeId: otherClip, toPortId: 'in',
    condition: boolParam('isSleeping', true), priority: 3,
  });
  assert.equal(differentValue.ok, true, differentValue.problem ?? '');
  const sameValue = editor.apply({
    type: 'connect', canvas: 'animation',
    fromNodeId: onceClip, fromPortId: 'out', toNodeId: otherClip, toPortId: 'in',
    condition: boolParam('isSleeping', false), priority: 3,
  });
  assert.equal(sameValue.ok, false);
  assert.match(sameValue.problem, /已存在/);

  // set_edge_draft 更新比较值并可撤销回 false。
  const flipped = editor.apply({
    type: 'set_edge_draft', canvas: 'animation', edgeId: edge.id,
    condition: boolParam('isSleeping', true), priority: 3,
  });
  assert.equal(flipped.ok, true, flipped.problem ?? '');
  assert.equal(editor.canvas('animation').edges[0].condition.value, true);
  assert.equal(editor.undo('animation'), true);
  assert.equal(editor.canvas('animation').edges[0].condition.value, false);
});

test('nodeAt 返回独立只读快照：修改返回值不影响文档/版本/历史', () => {
  const editor = unlockedEditor();
  const clipId = addNode(editor, 'anim_clip', 'animation');
  const snapshot = editor.nodeAt('animation', clipId);
  assert.notEqual(snapshot, null);
  snapshot.params['clipRef'] = '外部篡改';
  snapshot.params['playMode'] = '循环';
  snapshot.x = 99999;
  snapshot.id = 'wb-n-hack';

  const versionBefore = editor.documentVersion;
  const fresh = editor.nodeAt('animation', clipId);
  assert.equal(fresh.params['clipRef'], '');
  assert.equal(fresh.params['playMode'], '单次');
  assert.equal(fresh.x, 0);
  assert.notEqual(fresh.id, 'wb-n-hack');
  assert.equal(editor.canvas('animation').nodes[0].params['clipRef'], '');
  assert.equal(editor.documentVersion, versionBefore, '快照修改不推进版本');
  assert.equal(editor.undo('animation'), true, '历史未被快照修改污染');
  assert.equal(editor.canvas('animation').nodes.length, 0);
  assert.equal(editor.nodeAt('animation', 'wb-n-404'), null);
});

test('duplicate_nodes 原子校验偏移坐标：任一越界整次拒绝且不改历史', () => {
  const editor = unlockedEditor();
  const nearLimit = addNode(editor, 'gen_prompt', 'generation', 99965, 0);
  const normal = addNode(editor, 'gen_prompt', 'generation', 0, 0);

  const versionBefore = editor.documentVersion;
  const rejected = editor.apply({ type: 'duplicate_nodes', canvas: 'generation', nodeIds: [normal, nearLimit] });
  assert.equal(rejected.ok, false);
  assert.match(rejected.problem, /越界/);
  assert.equal(editor.canvas('generation').nodes.length, 2, '不部分复制');
  assert.equal(editor.documentVersion, versionBefore, '拒绝的复制不推进版本');
  assert.equal(editor.nodeAt('generation', nearLimit).x, 99965, '源节点坐标不变');
  // 单个越界节点同样整次拒绝。
  const single = editor.apply({ type: 'duplicate_nodes', canvas: 'generation', nodeIds: [nearLimit] });
  assert.equal(single.ok, false);
  assert.equal(editor.canvas('generation').nodes.length, 2);
  assert.equal(editor.documentVersion, versionBefore);

  // 偏移后恰在边界上（±100000）允许；界内节点正常复制并偏移 36。
  const atBoundary = addNode(editor, 'gen_prompt', 'generation', 99964, 0);
  const boundaryCopy = editor.apply({ type: 'duplicate_nodes', canvas: 'generation', nodeIds: [atBoundary] });
  assert.equal(boundaryCopy.ok, true, boundaryCopy.problem ?? '');
  assert.equal(editor.nodeAt('generation', editor.canvas('generation').nodes[3].id).x, 100000);

  const copied = editor.apply({ type: 'duplicate_nodes', canvas: 'generation', nodeIds: [normal] });
  assert.equal(copied.ok, true, copied.problem ?? '');
  assert.deepEqual(
    { x: editor.nodeAt('generation', editor.canvas('generation').nodes[4].id).x,
      y: editor.nodeAt('generation', editor.canvas('generation').nodes[4].id).y },
    { x: 36, y: 36 },
  );
});

test('撤销/重做按画布独立；新编辑清空本画布重做栈', () => {
  const editor = unlockedEditor();
  const promptId = addNode(editor, 'gen_prompt');
  const clipId = addNode(editor, 'anim_clip', 'animation');
  assert.equal(editor.canUndo('generation'), true);
  assert.equal(editor.canUndo('animation'), true);

  editor.apply({ type: 'set_param', canvas: 'generation', nodeId: promptId, paramKey: 'text', value: 'v1' });
  editor.apply({ type: 'move_node', canvas: 'animation', nodeId: clipId, x: 40, y: 60 });

  // 生成画布：撤销参数修改，再撤销添加；动画画布历史不受影响。
  assert.equal(editor.undo('generation'), true);
  assert.equal(editor.canvas('generation').nodes.length, 1);
  assert.equal(editor.canvas('generation').nodes[0].params.text, '');
  assert.equal(editor.undo('generation'), true);
  assert.equal(editor.canvas('generation').nodes.length, 0);
  assert.equal(editor.undo('generation'), false);
  assert.equal(editor.canvas('animation').nodes.length, 1, '生成撤销不影响动画画布');

  // 动画画布：撤销移动与添加；重做不带动生成画布。
  assert.equal(editor.undo('animation'), true);
  assert.equal(editor.canvas('animation').nodes[0].x, 0);
  assert.equal(editor.undo('animation'), true);
  assert.equal(editor.canvas('animation').nodes.length, 0);
  assert.equal(editor.undo('animation'), false);

  assert.equal(editor.redo('animation'), true);
  assert.equal(editor.canvas('animation').nodes.length, 1);
  assert.equal(editor.canvas('animation').nodes[0].x, 0);
  assert.equal(editor.redo('animation'), true);
  assert.equal(editor.canvas('animation').nodes[0].x, 40);
  assert.equal(editor.canvas('generation').nodes.length, 0, '动画重做不带动生成画布');

  editor.apply({ type: 'move_node', canvas: 'animation', nodeId: clipId, x: 0, y: 0 });
  assert.equal(editor.canRedo('animation'), false);
  assert.equal(editor.canvas('animation').nodes[0].x, 0);
});

test('历史硬上限按画布生效：快照栈不超过上限，最早历史被淘汰', () => {
  const editor = unlockedEditor({ historyLimit: 4 });
  const promptId = addNode(editor, 'gen_prompt');
  const clipId = addNode(editor, 'anim_clip', 'animation');
  for (let index = 0; index < 10; index += 1) {
    const outcome = editor.apply({ type: 'set_param', canvas: 'generation', nodeId: promptId, paramKey: 'text', value: `v${index}` });
    assert.equal(outcome.ok, true);
    const animationOutcome = editor.apply({ type: 'move_node', canvas: 'animation', nodeId: clipId, x: index, y: 0 });
    assert.equal(animationOutcome.ok, true);
  }
  let generationUndos = 0;
  while (editor.undo('generation')) generationUndos += 1;
  assert.equal(generationUndos, 4);
  assert.equal(editor.canvas('generation').nodes[0].params.text, 'v5');
  let animationUndos = 0;
  while (editor.undo('animation')) animationUndos += 1;
  assert.equal(animationUndos, 4);
});

test('节点与连线容量上限（测试边界内收窄）', () => {
  const editor = unlockedEditor({ nodeLimit: 3, edgeLimit: 3 });
  const a = addNode(editor, 'gen_prompt', 'generation', 0, 0);
  const b = addNode(editor, 'gen_anchor', 'generation', 0, 100);
  addNode(editor, 'gen_image', 'generation', 200, 0);
  const overflow = editor.apply({ type: 'add_node', canvas: 'generation', nodeType: 'gen_prompt', x: 0, y: 300 });
  assert.equal(overflow.ok, false);
  assert.match(overflow.problem, /上限/);

  const imageId = editor.canvas('generation').nodes[2].id;
  assert.equal(editor.apply({ type: 'connect', canvas: 'generation', fromNodeId: a, fromPortId: 'out', toNodeId: imageId, toPortId: 'prompt' }).ok, true);
  assert.equal(editor.apply({ type: 'connect', canvas: 'generation', fromNodeId: b, fromPortId: 'out', toNodeId: imageId, toPortId: 'anchor' }).ok, true);

  const copy = editor.apply({ type: 'duplicate_nodes', canvas: 'generation', nodeIds: [a] });
  assert.equal(copy.ok, false);
  assert.match(copy.problem, /上限/);

  const unknownDuplicate = editor.apply({ type: 'duplicate_nodes', canvas: 'animation', nodeIds: [a] });
  assert.equal(unknownDuplicate.ok, false);

  // 默认上限为计划值：普通编辑器不受测试收窄影响。
  const defaults = new WorkbenchEditor();
  assert.equal(defaults.canvas('animation').nodes.length, 0);
});

test('坐标边界与未知画布节点拒绝', () => {
  const editor = unlockedEditor();
  const bad = editor.apply({ type: 'add_node', canvas: 'generation', nodeType: 'gen_prompt', x: Number.NaN, y: 0 });
  assert.equal(bad.ok, false);
  const far = editor.apply({ type: 'add_node', canvas: 'generation', nodeType: 'gen_prompt', x: 100001, y: 0 });
  assert.equal(far.ok, false);
  assert.equal(editor.canvas('generation').nodes.length, 0);

  // 动画节点类型不能添加到生成画布。
  const wrongCanvasNode = editor.apply({ type: 'add_node', canvas: 'generation', nodeType: 'anim_clip', x: 0, y: 0 });
  assert.equal(wrongCanvasNode.ok, false);
  assert.match(wrongCanvasNode.problem, /不属于当前画布/);
});

test('示例模板：两段链 + 动作入口/收尾入口，Clip 引用明确标示例且可整体撤销', () => {
  const editor = unlockedEditor();
  const outcome = editor.apply({ type: 'insert_template', canvas: 'animation', template: 'anim_lifecycle_example' });
  assert.equal(outcome.ok, true, outcome.problem ?? '');
  const draft = editor.canvas('animation');
  assert.equal(draft.nodes.length, 4);
  assert.equal(draft.edges.length, 2);
  const clips = draft.nodes.filter((node) => node.type === 'anim_clip');
  assert.equal(clips.length, 3);
  assert.equal(draft.nodes.filter((node) => node.type === 'anim_finish').length, 1);
  for (const clip of clips) {
    assert.ok(clip.params.clipRef.startsWith('示例：'), 'Clip 引用必须明确标为示例');
  }
  const loopClip = clips.find((clip) => clip.params.playMode === '循环');
  assert.ok(loopClip !== undefined, '模板应包含循环片段');
  for (const edge of draft.edges) {
    assert.deepEqual(edge.condition, { kind: 'completed' });
    assert.ok(!('name' in edge.condition), '完成条件不携带名称');
    assert.ok(!('value' in edge.condition), '完成条件不携带比较值');
  }
  const action = editor.actionConfig();
  assert.equal(action.entryNodeId, clips[0].id, '入口应指向起手片段');
  assert.equal(action.finalEntryNodeId, clips[2].id, '收尾入口应指向收尾片段');

  const wrongCanvas = editor.apply({ type: 'insert_template', canvas: 'generation', template: 'anim_lifecycle_example' });
  assert.equal(wrongCanvas.ok, false);
  assert.ok(WORKBENCH_TEMPLATES.length === 1);

  assert.equal(editor.undo('animation'), true);
  assert.equal(editor.canvas('animation').nodes.length, 0);
  assert.equal(editor.canvas('animation').edges.length, 0);
  assert.equal(editor.actionConfig().entryNodeId, null, '撤销模板也回退动作配置');
});

test('清空画布只影响当前画布且可撤销；空画布清空被拒绝', () => {
  const editor = unlockedEditor();
  addNode(editor, 'gen_prompt', 'generation');
  addNode(editor, 'anim_clip', 'animation');
  assert.equal(editor.apply({ type: 'clear_canvas', canvas: 'animation' }).ok, true);
  assert.equal(editor.canvas('animation').nodes.length, 0);
  assert.equal(editor.canvas('generation').nodes.length, 1);
  const empty = editor.apply({ type: 'clear_canvas', canvas: 'animation' });
  assert.equal(empty.ok, false);
  assert.match(empty.problem, /已经为空/);
  assert.equal(editor.undo('animation'), true);
  assert.equal(editor.canvas('animation').nodes.length, 1);
});

test('set_action_config 只影响动画动作配置，可撤销且校验入口', () => {
  const editor = unlockedEditor();
  const clipId = addNode(editor, 'anim_clip', 'animation');
  const ok = editor.apply({
    type: 'set_action_config', canvas: 'animation',
    patch: { name: '睡眠', priority: 30, preemptStrategy: 'immediate', entryNodeId: clipId, finalEntryNodeId: null },
  });
  assert.equal(ok.ok, true, ok.problem ?? '');
  assert.deepEqual(editor.actionConfig(), {
    name: '睡眠', priority: 30, preemptStrategy: 'immediate', entryNodeId: clipId, finalEntryNodeId: null,
  });

  const badPriority = editor.apply({ type: 'set_action_config', canvas: 'animation', patch: { priority: -1 } });
  assert.equal(badPriority.ok, false);
  const badStrategy = editor.apply({ type: 'set_action_config', canvas: 'animation', patch: { preemptStrategy: 'whenever' } });
  assert.equal(badStrategy.ok, false);
  const badEntry = editor.apply({ type: 'set_action_config', canvas: 'animation', patch: { entryNodeId: 'wb-n-999' } });
  assert.equal(badEntry.ok, false);
  const wrongCanvas = editor.apply({ type: 'set_action_config', canvas: 'generation', patch: { name: 'x' } });
  assert.equal(wrongCanvas.ok, false);
  assert.match(wrongCanvas.problem, /动画编排/);

  assert.equal(editor.apply({ type: 'set_action_config', canvas: 'animation', patch: { entryNodeId: null } }).ok, true);
  assert.equal(editor.undo('animation'), true);
  assert.equal(editor.actionConfig().entryNodeId, clipId);
  assert.equal(editor.redo('animation'), true);
  assert.equal(editor.actionConfig().entryNodeId, null);
});

test('resetAfterConfirmedDiscard 清空两类草稿、动作配置与历史并回到 pending_begin', () => {
  const editor = unlockedEditor();
  addNode(editor, 'gen_prompt', 'generation');
  addNode(editor, 'anim_clip', 'animation');
  editor.apply({ type: 'set_action_config', canvas: 'animation', patch: { name: '临时' } });
  editor.resetAfterConfirmedDiscard();
  assert.equal(editor.canvas('animation').nodes.length, 0);
  assert.equal(editor.canvas('generation').nodes.length, 0);
  assert.equal(editor.actionConfig().name, '');
  assert.equal(editor.editLock, 'pending_begin');
  assert.equal(editor.canUndo('animation'), false);
  assert.equal(editor.canUndo('generation'), false);
  assert.equal(editor.canRedo('generation'), false);
  const locked = editor.apply({ type: 'add_node', canvas: 'generation', nodeType: 'gen_prompt', x: 0, y: 0 });
  assert.equal(locked.ok, false);
});

test('宿主状态收口按修订裁决：事件先到/回包丢失/清空在途都收敛到同一状态机', () => {
  const editor = new WorkbenchEditor();

  // 事件先到（begin_edit 的事件先于回包）：dirty=true 直接解锁。
  editor.confirmFromHostState(1, true);
  assert.equal(editor.editUnlocked, true);

  // 已解锁且无待裁决 discard 收到 clean：宿主已无编辑，对齐为已清空。
  const first = addNode(editor, 'gen_prompt');
  editor.confirmFromHostState(2, false);
  assert.equal(editor.canvas('generation').nodes.length, 0);
  assert.equal(editor.editLock, 'pending_begin');
  assert.notEqual(first, undefined);

  // 未确认的 begin_edit：更新版本 dirty 证明已生效解锁；clean 回到待确认。
  editor.markUnconfirmed();
  editor.confirmFromHostState(3, true);
  assert.equal(editor.editUnlocked, true);

  editor.unlockEditing();
  addNode(editor, 'gen_prompt');
  editor.markUnconfirmed();
  editor.confirmFromHostState(4, false);
  assert.equal(editor.canvas('generation').nodes.length, 0);
  assert.equal(editor.editLock, 'pending_begin');

  // 未确认的 discard：同版本与更新版本的 dirty 都不能证明旧 discard 未执行，
  // 必须保持锁定（修复点：旧实现在此解锁并允许新编辑）；只有更新版本 clean
  // 才证明清空已完成。
  editor.unlockEditing();
  addNode(editor, 'gen_prompt');
  editor.markResetting(4);
  editor.markUnconfirmed();
  assert.equal(editor.pendingDiscardRevision, 4);
  editor.confirmFromHostState(4, true);
  assert.equal(editor.editUnlocked, false, '同版本 dirty 保持锁定');
  assert.equal(editor.canvas('generation').nodes.length, 1, '草稿保留');
  editor.confirmFromHostState(9, true);
  assert.equal(editor.editUnlocked, false, '更新版本 dirty 同样保持锁定');
  editor.confirmFromHostState(5, false);
  assert.equal(editor.canvas('generation').nodes.length, 0, '更新版本 clean 证明清空已完成');
  assert.equal(editor.editLock, 'pending_begin');
  assert.equal(editor.pendingDiscardRevision, null);

  // 清空在途：dirty 事件与同版本 clean 都不解锁、不清空；只有比期望版本更新
  // 的 clean 才清空并回到待确认。
  editor.unlockEditing();
  addNode(editor, 'gen_prompt');
  editor.markResetting(5);
  editor.confirmFromHostState(6, true);
  assert.equal(editor.editLock, 'resetting');
  assert.equal(editor.canvas('generation').nodes.length, 1, '清空在途期间草稿保留');
  editor.confirmFromHostState(5, false);
  assert.equal(editor.editLock, 'resetting', '同版本 clean 不构成完成证明');
  editor.confirmFromHostState(6, false);
  assert.equal(editor.canvas('generation').nodes.length, 0);
  assert.equal(editor.editLock, 'pending_begin');

  // 确认在途收到 clean（例如主窗退出暂缓解除）：回到待确认。
  editor.markConfirming();
  editor.confirmFromHostState(6, false);
  assert.equal(editor.editLock, 'pending_begin');

  // pending_begin 期间 clean 事件不改变状态。
  editor.confirmFromHostState(6, false);
  assert.equal(editor.editLock, 'pending_begin');
});

test('显式继续编辑：宿主推进版本并保留 dirty，使未执行的旧 discard 失效并保留草稿', () => {
  const editor = unlockedEditor();
  addNode(editor, 'gen_prompt');
  editor.markResetting(2);
  editor.markUnconfirmed();
  // 无待裁决 discard 或版本未推进时，继续编辑不构成裁决。
  assert.equal(new WorkbenchEditor().confirmContinueEditing(9), false);
  assert.equal(editor.confirmContinueEditing(2), false, '版本未推进不能裁决');
  assert.equal(editor.editUnlocked, false);
  // 宿主在 dirty 下受理：推进到 3 并保留编辑，旧 discard(2) 从此不可能执行。
  assert.equal(editor.confirmContinueEditing(3), true);
  assert.equal(editor.editUnlocked, true);
  assert.equal(editor.pendingDiscardRevision, null);
  assert.equal(editor.canvas('generation').nodes.length, 1, '恢复保留本地草稿');
  // 裁决后旧 discard 的迟到回包按普通状态收口：dirty 幂等、clean 只在更新版本清空。
  editor.confirmFromHostState(3, true);
  assert.equal(editor.editUnlocked, true);
  assert.equal(editor.canvas('generation').nodes.length, 1);
  editor.confirmFromHostState(4, false);
  assert.equal(editor.canvas('generation').nodes.length, 0, '宿主确认已无编辑时对齐为已清空');
  assert.equal(editor.editLock, 'pending_begin');
});

test('草稿访问器只提供只读快照：外部修改不影响编辑器', () => {
  const editor = unlockedEditor();
  const clipId = addNode(editor, 'anim_clip', 'animation');
  const draft = editor.canvas('animation');
  draft.nodes[0].params['clipRef'] = '外部篡改';
  draft.nodes.length = 0;
  assert.equal(editor.canvas('animation').nodes[0].id, clipId);
  assert.equal(editor.canvas('animation').nodes[0].params['clipRef'], '');

  const document = editor.document;
  document.generation.nodes.push({ id: 'wb-n-hack', type: 'gen_prompt', x: 0, y: 0, params: {} });
  assert.equal(editor.canvas('generation').nodes.length, 0);
});

test('节点徽标与草稿提醒只描述草稿与待接入事实', () => {
  const editor = unlockedEditor();
  const promptId = addNode(editor, 'gen_prompt', 'generation', 0, 0);
  const imageId = addNode(editor, 'gen_image', 'generation', 300, 0);
  const draft = editor.canvas('generation');
  const promptNode = draft.nodes.find((node) => node.id === promptId);
  const imageNode = draft.nodes.find((node) => node.id === imageId);
  assert.equal(workbenchNodeBadge(promptNode, draft).text, '提示词待填写');
  assert.equal(workbenchNodeBadge(imageNode, draft).text, '未连接模型配置 · 生成待接入');
  editor.apply({ type: 'connect', canvas: 'generation', fromNodeId: promptId, fromPortId: 'out', toNodeId: imageId, toPortId: 'prompt' });
  assert.equal(
    workbenchNodeBadge(imageNode, editor.canvas('generation')).text,
    '未连接模型配置 · 生成待接入',
    '提示词连线不应冒充模型配置',
  );

  const hints = workbenchHints(editor.document);
  assert.ok(hints.some((hint) => hint.includes('提示词')), '空提示词应有提醒');

  addNode(editor, 'anim_clip', 'animation');
  const animationHints = workbenchHints(editor.document);
  assert.ok(
    animationHints.some((hint) => hint.includes('动作入口')),
    '动画画布有片段但未设入口时应提醒；完整校验待接入',
  );
});

test('待接入能力清单固定存在且都有原因说明', () => {
  assert.ok(WORKBENCH_PENDING_CAPABILITIES.length >= 4);
  for (const capability of WORKBENCH_PENDING_CAPABILITIES) {
    assert.ok(capability.reason.length > 6);
  }
  assert.ok(WORKBENCH_PENDING_CAPABILITIES.some((capability) => capability.reason.includes('API Key')));
  assert.ok(WORKBENCH_PENDING_CAPABILITIES.some((capability) => capability.reason.includes('完整校验待接入')));
});
