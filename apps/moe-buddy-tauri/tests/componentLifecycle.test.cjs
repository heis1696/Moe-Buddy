const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const vue = require('vue');

// Execute the actual component script with controlled IPC completion. This does
// not add a production inspection API or pretend to verify DOM rendering.
function component() {
  const sourcePath = path.join(__dirname, '../src/app/MainView.vue');
  const source = fs.readFileSync(sourcePath, 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
  const script = ts.transpileModule(source + `
    module.exports.probe = {
      applyResponse, beginEditMemory, saveMemory,
      confirmMemoryEditSwitch, cancelMemoryEditSwitch,
      activePanel, memoryDraft, memoryEdit, memories, memoryEditMissingTarget,
      pendingMemoryEditSwitch, snapshot, snapshots,
    };
  `, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  let complete;
  const pending = new Promise((resolve) => { complete = resolve; });
  const beforeUnmount = [];
  const scope = vue.effectScope();
  const exported = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === 'vue') return {
        ...vue,
        onMounted() {},
        onBeforeUnmount(callback) { beforeUnmount.push(callback); },
      };
      if (name === '../platform/tauri') return {
        dispatchPrototype: () => pending,
        updateManagementDraftState: async (version, dirty, kind) => ({ version, dirty, kind }),
      };
      if (name === './MaterialPanel.vue') return {};
      if (name.startsWith('../core/')) {
        return require(path.join(__dirname, '../.test-build', name.slice('../core/'.length) + '.js'));
      }
      // 组件化后视图脚本会导入 base 呈现组件；本测试只执行脚本逻辑，不渲染模板。
      if (name.startsWith('./base/')) return {};
      throw new Error(`Unexpected component dependency: ${name}`);
    },
  };
  scope.run(() => vm.runInNewContext(script, context, { filename: sourcePath }));
  let unmounted = false;
  return {
    api: exported.exports.probe,
    complete,
    unmount() {
      if (unmounted) return;
      unmounted = true;
      for (const callback of beforeUnmount) callback();
      scope.stop();
    },
  };
}

function snapshot(revision, overrides = {}) {
  return {
    revision, presentationRevision: revision, mode: 'offline', revoked: false,
    chat: { draft: '', messages: [], status: 'ready', failure: null },
    closeConfirmation: false, closeIntent: null,
    managementDraft: { version: 0, dirty: false, kind: 'none' }, managementExit: null,
    managementDiscardedVersion: null, chatDraft: { revision: 1, discard: null, sessions: [] },
    activePreset: '', externalTransmissionAllowed: false,
    presets: [], memories: [{ id: '1', revision: 1, text: 'synthetic private note' }],
    diagnostics: [], notice: null, modelSettings: null, persistenceEnabled: true,
    activeBuddyId: 'buddy-a', buddiesRevision: 2,
    activeBuddyPersona: '伙伴 A 的合成人设',
    buddyCommit: null,
    buddies: [{ id: 'buddy-a', label: 'A', profileRevision: 1, personaRevision: 1, modelRevision: 1 }],
    ...overrides,
    chat: {
      draft: '', messages: [], status: 'ready', failure: null,
      ...(overrides.chat ?? {}),
    },
  };
}

function conflictResponse() {
  return {
    snapshot: snapshot(2),
    error: {
      code: 'memory_revision_conflict', message: 'Synthetic conflict', disposition: 'not_executed',
    },
  };
}

function beginSave(instance) {
  const api = instance.api;
  const initial = snapshot(1);
  api.applyResponse({ snapshot: initial, error: null }, 'load');
  api.activePanel.value = 'memory';
  api.beginEditMemory(initial.memories[0]);
  api.memoryDraft.value = 'synthetic retained edit';
  return api.saveMemory();
}

test('a late real memory callback cannot repopulate a released component or its snapshot cache', async () => {
  const instance = component();
  try {
    const saving = beginSave(instance);
    instance.unmount();
    instance.complete(conflictResponse());
    await saving;
    assert.equal(instance.api.memoryEdit.value, null);
    assert.equal(instance.api.memoryDraft.value, '');
    assert.equal(instance.api.snapshot.value, null);
    assert.equal(instance.api.snapshots.current, null);
  } finally {
    instance.unmount();
  }
});

test('the same active component callback retains a failed memory edit', async () => {
  const instance = component();
  try {
    const saving = beginSave(instance);
    instance.complete(conflictResponse());
    await saving;
    assert.equal(instance.api.memoryEdit.value.id, '1');
    assert.equal(instance.api.memoryEdit.value.baseText, 'synthetic private note');
    assert.equal(instance.api.memoryDraft.value, 'synthetic retained edit');
    assert.equal(instance.api.snapshots.current.revision, 2);
  } finally {
    instance.unmount();
  }
});

function bootWithTwoMemories(instance) {
  const initial = snapshot(1, {
    memories: [
      { id: '1', revision: 1, text: '第一条合成记忆' },
      { id: '2', revision: 1, text: '第二条合成记忆' },
    ],
  });
  instance.api.applyResponse({ snapshot: initial, error: null }, 'load');
  instance.api.activePanel.value = 'memory';
  return initial;
}

test('当前编辑 dirty 时切换另一条记忆先经确认：取消保稿，确认才切换', async () => {
  const instance = component();
  try {
    const initial = bootWithTwoMemories(instance);
    const api = instance.api;

    api.beginEditMemory(initial.memories[0]);
    api.memoryDraft.value = '第一条的未保存编辑';

    // dirty 时点击另一条记忆：不直接覆盖，先弹确认。
    api.beginEditMemory(initial.memories[1]);
    assert.equal(api.memoryEdit.value.id, '1', '确认前不得覆盖当前编辑目标');
    assert.equal(api.memoryDraft.value, '第一条的未保存编辑', '确认前草稿必须保留');
    assert.equal(api.pendingMemoryEditSwitch.value?.id, '2');

    // 取消：保留原目标与草稿，不发生切换。
    api.cancelMemoryEditSwitch();
    assert.equal(api.pendingMemoryEditSwitch.value, null);
    assert.equal(api.memoryEdit.value.id, '1');
    assert.equal(api.memoryDraft.value, '第一条的未保存编辑');

    // 确认放弃：切换到目标记忆并带入其原文。
    api.beginEditMemory(initial.memories[1]);
    assert.equal(api.pendingMemoryEditSwitch.value?.id, '2');
    api.confirmMemoryEditSwitch();
    assert.equal(api.pendingMemoryEditSwitch.value, null);
    assert.equal(api.memoryEdit.value.id, '2');
    assert.equal(api.memoryDraft.value, '第二条合成记忆');

    // 干净草稿时直接切换，不经确认。
    api.memoryDraft.value = '第二条合成记忆';
    api.beginEditMemory(initial.memories[0]);
    assert.equal(api.pendingMemoryEditSwitch.value, null);
    assert.equal(api.memoryEdit.value.id, '1');
    assert.equal(api.memoryDraft.value, '第一条合成记忆');

    // 同一条记忆的重复点击不重置草稿。
    api.memoryDraft.value = '第一条的再次编辑';
    api.beginEditMemory(initial.memories[0]);
    assert.equal(api.memoryDraft.value, '第一条的再次编辑');
  } finally {
    instance.unmount();
  }
});

test('编辑目标被检索结果过滤后编辑器仍在列表外可用并提示缺目标', async () => {
  const instance = component();
  try {
    const initial = bootWithTwoMemories(instance);
    const api = instance.api;

    api.beginEditMemory(initial.memories[0]);
    api.memoryDraft.value = '被过滤后仍保留的草稿';
    assert.equal(api.memoryEditMissingTarget.value, false);

    // 新快照的检索结果不再包含目标记忆：编辑目标与草稿不被清掉。
    api.applyResponse({
      snapshot: snapshot(2, { memories: [initial.memories[1]] }),
      error: null,
    }, 'load');
    assert.equal(api.memories.value.length, 1);
    assert.equal(api.memoryEdit.value.id, '1', '编辑目标不因列表过滤而消失');
    assert.equal(api.memoryDraft.value, '被过滤后仍保留的草稿');
    assert.equal(api.memoryEditMissingTarget.value, true, '目标不在结果时必须给出提示态');
  } finally {
    instance.unmount();
  }
});
