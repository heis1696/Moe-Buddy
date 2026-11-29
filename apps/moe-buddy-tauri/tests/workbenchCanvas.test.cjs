const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const vue = require('vue');
const core = require('../.test-build/workbench.js');

function canvas() {
  const editor = new core.WorkbenchEditor();
  editor.confirmFromHostState(1, true);
  editor.apply({ type: 'add_node', canvas: 'animation', nodeType: 'anim_clip', x: 80, y: 80 });
  const props = vue.reactive({
    canvas: 'animation', active: true, draft: editor.canvas('animation'),
    version: 1, restoreEpoch: 0, selectedNodeId: null, selectedEdgeId: null,
  });
  const emitted = [];
  const applied = [];
  const stub = {
    MarkerType: { ArrowClosed: 'arrowclosed' },
    useVueFlow: () => ({
      fitView() {},
      applyNodeChanges(changes) { applied.push(changes); },
      // 合成换算：验证画布菜单锚点确实经所属实例的 screenToFlowCoordinate 转换。
      screenToFlowCoordinate: (point) => ({ x: point.x / 2 + 7, y: point.y / 2 + 11 }),
    }),
  };
  function load(file, extra, deps) {
    const module = { exports: {} };
    const source = fs.readFileSync(path.join(__dirname, '../src/app/workbench', file), 'utf8');
    const script = file.endsWith('.vue') ? source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1] : source;
    const code = ts.transpileModule(script + extra, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    vm.runInNewContext(code, {
      module, exports: module.exports,
      defineProps: () => props,
      defineEmits: () => (...event) => emitted.push(event),
      defineExpose() {},
      require(name) {
        if (name === 'vue') return vue;
        if (name === '@vue-flow/core') return stub;
        if (name === '@vue-flow/background') return {};
        if (name === '../../core/workbench') return core;
        if (deps[name]) return deps[name];
        throw new Error(`Unexpected dependency: ${name}`);
      },
    });
    return module.exports;
  }
  const scope = vue.effectScope();
  let api;
  scope.run(() => {
    const adapter = load('flowAdapter.ts', '', {});
    const menuPosition = load('menuPosition.ts', '', {});
    api = load('WorkbenchCanvas.vue', '\nmodule.exports.probe = { onNodesChange, flowNodes, onPaneContextMenu, onWrapKeydown };', {
      './flowAdapter': adapter,
      './menuPosition': menuPosition,
    }).probe;
  });
  return { props, api, emitted, applied, id: props.draft.nodes[0].id, stop: () => scope.stop() };
}

test('Vue Flow drag positions preview locally and a positionless stop commits the latest position once', () => {
  const c = canvas();
  try {
    c.api.onNodesChange([{ type: 'dimensions', id: c.id, dimensions: { width: 200, height: 80 } }]);
    c.api.onNodesChange([{ type: 'position', id: c.id, position: { x: 100, y: 120 }, dragging: true }]);
    c.api.onNodesChange([{ type: 'position', id: c.id, position: { x: 160, y: 180 }, dragging: true }]);
    assert.equal(c.emitted.length, 0);
    assert.equal(c.applied.length, 3);
    assert.equal(c.props.draft.nodes[0].x, 80);
    c.api.onNodesChange([{ type: 'position', id: c.id, dragging: false }]);
    assert.deepEqual(c.emitted, [['moveNode', 'animation', c.id, 160, 180]]);
    c.api.onNodesChange([{ type: 'position', id: c.id, dragging: false }]);
    assert.equal(c.emitted.length, 1);
  } finally { c.stop(); }
});

test('rejected drag restoration drops temporary positions before any late drag-stop event', async () => {
  const c = canvas();
  try {
    c.api.onNodesChange([{ type: 'position', id: c.id, position: { x: 220, y: 180 }, dragging: true }]);
    c.props.restoreEpoch += 1;
    await vue.nextTick();
    c.api.onNodesChange([{ type: 'position', id: c.id, dragging: false }]);
    assert.equal(c.emitted.length, 0);
    assert.equal(c.api.flowNodes.value[0].position.x, 80);
    c.api.onNodesChange([{ type: 'position', id: c.id, position: { x: 90, y: 80 }, dragging: false }]);
    assert.deepEqual(c.emitted, [['moveNode', 'animation', c.id, 90, 80]]);
  } finally { c.stop(); }
});

test('pane 右键阻止默认菜单，并发出经 screenToFlowCoordinate 换算的画布锚点', () => {
  const c = canvas();
  try {
    const prevented = [];
    c.api.onPaneContextMenu({
      clientX: 300,
      clientY: 160,
      preventDefault: () => prevented.push(true),
    });
    assert.deepEqual(prevented, [true], 'pane 右键必须阻止浏览器默认菜单');
    // 事件参数来自组件 realm：先 JSON 归一成宿主对象再比较。
    assert.deepEqual(JSON.parse(JSON.stringify(c.emitted.at(-1))), [
      'canvasContext', 'animation',
      { screen: { x: 300, y: 160 }, flow: { x: 157, y: 91 } },
    ], '锚点应携带屏幕点与所属实例换算的画布点');
  } finally { c.stop(); }
});

test('画布焦点下 Shift+F10 与菜单键发出画布中心锚点，其他按键不发事件', () => {
  const c = canvas();
  try {
    const rect = { left: 20, top: 30, width: 800, height: 600 };
    const keyEvent = (key, extra = {}) => ({
      key,
      preventDefault: () => {},
      currentTarget: { getBoundingClientRect: () => rect },
      ...extra,
    });

    c.api.onWrapKeydown(keyEvent('a'));
    c.api.onWrapKeydown(keyEvent('F10', { shiftKey: false }));
    assert.equal(c.emitted.length, 0, '非菜单键不发事件');

    c.api.onWrapKeydown(keyEvent('F10', { shiftKey: true }));
    assert.deepEqual(JSON.parse(JSON.stringify(c.emitted.at(-1))), [
      'canvasContext', 'animation',
      { screen: { x: 420, y: 330 }, flow: { x: 217, y: 176 } },
    ]);

    c.api.onWrapKeydown(keyEvent('ContextMenu'));
    assert.deepEqual(JSON.parse(JSON.stringify(c.emitted.at(-1))), [
      'canvasContext', 'animation',
      { screen: { x: 420, y: 330 }, flow: { x: 217, y: 176 } },
    ], '菜单键与 Shift+F10 等价');
    assert.equal(c.emitted.length, 2);
  } finally { c.stop(); }
});
