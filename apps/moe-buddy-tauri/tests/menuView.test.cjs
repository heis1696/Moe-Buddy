const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const vue = require('vue');

const { parseMenuSnapshot } = require('../.test-build/floaters.js');
const { flattenEnabledItems } = require('../.test-build/menuTree.js');

// 菜单窗回归：P1 撤权迟到回包（请求序号 + 撤权代际 + 素材缓存清空），
// 以及视觉整改单 ④ 的图标、26px 头像与透明背景契约。
// 执行真实 MenuView <script setup>，只替身平台通道。

const tick = () => new Promise((resolve) => setImmediate(resolve));
const plain = (value) => JSON.parse(JSON.stringify(value));

function scriptOf(componentPath, probeSource) {
  const source = fs.readFileSync(componentPath, 'utf8');
  const script = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
  return ts.transpileModule(script + probeSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function menuSnapshotFixture(overrides = {}) {
  const parsed = parseMenuSnapshot({
    revision: 3,
    presentationRevision: overrides.presentationRevision ?? overrides.revision ?? 3,
    revoked: false,
    notice: null,
    buddyLabel: '旧伙伴',
    activeBuddyId: 'buddy-a',
    buddiesRevision: 2,
    activePreset: 'offline-echo',
    externalTransmissionAllowed: false,
    closeConfirmation: false,
    ...overrides,
  });
  assert.ok(parsed, `invalid menu fixture: ${JSON.stringify(overrides)}`);
  return parsed;
}

function revokedMenuSnapshot() {
  // 撤权后宿主不再给出伙伴名与预设，素材缓存由本窗清空。
  return menuSnapshotFixture({
    revision: 9,
    revoked: true,
    buddyLabel: null,
    activeBuddyId: null,
    activePreset: '',
  });
}

function materialStateFixture(overrides = {}) {
  return {
    source: 'builtin',
    status: 'playing',
    actions: [{ id: 'idle', label: '待机' }],
    actionId: 'idle',
    resourceGeneration: 1,
    playbackGeneration: 1,
    ...overrides,
  };
}

function menuComponent() {
  const sourcePath = path.join(__dirname, '../src/app/MenuView.vue');
  const script = scriptOf(
    sourcePath,
    `
    module.exports.probe = {
      open, dir, view, material, tree, levels, themeVars,
      headerBuddy, headerPreset, paused, iconFor, isDisabled,
      applyMenuSnapshot, applyMaterial, openMenu, refreshState,
      get stateSeq() { return stateSeq; },
      get revokeGeneration() { return revokeGeneration; },
      get latestPresentationRevision() { return latestPresentationRevision; },
    };
  `,
  );
  const rawRequests = [];
  const materialRequests = [];
  const commands = [];
  const exported = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    setTimeout,
    clearTimeout,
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
          requestMaterialState: () =>
            new Promise((resolve, reject) => {
              materialRequests.push({ resolve, reject });
            }),
          dispatchMaterialCommand: async () => ({ ok: true, state: null, error: null }),
          invokeWindowCommand: async (command, expectation, extra) => {
            commands.push({ command, expectation, extra });
          },
          listenMaterialEvents: async () => () => {},
          listenMenuOpenEvents: async () => () => {},
          listenMenuSnapshotInvalidations: async () => () => {},
          listenThemeEvents: async () => () => {},
        };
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
    materialRequests,
    commands,
    resolveRaw(index, envelope) {
      rawRequests[index].resolve(envelope);
    },
    resolveMaterial(index, state) {
      materialRequests[index].resolve(state);
    },
    async flush() {
      await tick();
      await tick();
      await tick();
      await tick();
    },
  };
}

function reachableIds(tree) {
  return flattenEnabledItems(tree)
    .map((node) => node.id)
    .sort();
}

test('菜单 P1：撤权清空素材缓存，撤权前发出的素材回包不得恢复', async () => {
  const instance = menuComponent();
  const opening = instance.api.openMenu('right');
  await instance.flush();
  assert.equal(instance.rawRequests.length, 1);

  // 撤权前的状态回包先到：伙伴名与菜单项可见，随后发起素材读取（挂起）。
  instance.resolveRaw(0, { snapshot: menuSnapshotFixture(), error: null });
  await instance.flush();
  assert.equal(instance.api.headerBuddy.value, '旧伙伴');
  assert.equal(instance.materialRequests.length, 1);

  // 撤权事件到达：清空素材缓存并递增撤权代际。
  instance.api.applyMenuSnapshot(revokedMenuSnapshot());
  assert.equal(instance.api.view.value.revoked, true);
  assert.equal(instance.api.material.value, null, '撤权时立即清空素材缓存');
  assert.equal(instance.api.revokeGeneration, 1);

  // 撤权前发出的素材回包此刻才到：代际已变，整条丢弃。
  instance.resolveMaterial(0, materialStateFixture({ status: 'paused' }));
  await opening;
  await instance.flush();

  assert.equal(instance.api.material.value, null, '旧素材状态不得恢复');
  assert.equal(instance.api.paused.value, false);
  // 撤权后即使再来素材事件也不能回填缓存。
  instance.api.applyMaterial(materialStateFixture({ status: 'playing' }));
  assert.equal(instance.api.material.value, null);
  assert.equal(instance.api.view.value.revoked, true);
  assert.equal(instance.api.headerBuddy.value, null, '撤权后伙伴名保持清空');
  assert.deepEqual(reachableIds(instance.api.tree.value), ['control', 'quit']);
});

test('菜单 P1：撤权后注入撤权前发出的旧状态回包，视图仍是撤权态', async () => {
  const instance = menuComponent();
  const opening = instance.api.openMenu('right');
  await instance.flush();
  assert.equal(instance.rawRequests.length, 1);
  assert.equal(instance.api.stateSeq, 1);

  // 撤权先到。
  instance.api.applyMenuSnapshot(revokedMenuSnapshot());
  assert.equal(instance.api.view.value.revoked, true);

  // 撤权前发出的状态请求（旧代际）此刻才到，带旧伙伴名与旧预设。
  instance.resolveRaw(0, {
    snapshot: menuSnapshotFixture({ revision: 7, buddyLabel: '迟到的伙伴', activePreset: '旧预设' }),
    error: null,
  });
  await opening;
  await instance.flush();

  assert.equal(instance.api.view.value.revoked, true, '视图必须仍是撤权态');
  assert.equal(instance.api.headerBuddy.value, null, '伙伴名不得复活');
  assert.equal(instance.api.headerPreset.value, '');
  assert.equal(instance.api.material.value, null);
  assert.equal(instance.materialRequests.length, 0, '已撤权就不再读取素材');
  assert.deepEqual(reachableIds(instance.api.tree.value), ['control', 'quit']);
});

test('菜单 P1：并发刷新只接受最新序号的回包', async () => {
  const instance = menuComponent();
  const opening = instance.api.openMenu('right');
  await instance.flush();
  const second = instance.api.refreshState();
  await instance.flush();
  assert.equal(instance.rawRequests.length, 1, '并发刷新保持单个在途读取');

  instance.resolveRaw(0, {
    snapshot: menuSnapshotFixture({ revision: 2, buddyLabel: '旧伙伴' }),
    error: null,
  });
  await instance.flush();
  assert.equal(instance.rawRequests.length, 2, '待处理刷新在首个读取结束后执行');
  instance.resolveRaw(1, {
    snapshot: menuSnapshotFixture({ revision: 8, buddyLabel: '新伙伴' }),
    error: null,
  });
  await instance.flush();
  assert.equal(instance.api.headerBuddy.value, '新伙伴');
  instance.resolveMaterial(0, materialStateFixture());
  await Promise.all([opening, second]);
  await instance.flush();
  assert.equal(instance.api.view.value.revision, 8, '旧序号回包不得覆盖新状态');
  assert.equal(instance.api.headerBuddy.value, '新伙伴');
});

test('菜单视觉④：每项都渲染已定义的 svg.i 图标，状态头带 26px 头像', async () => {
  const sourcePath = path.join(__dirname, '../src/app/MenuView.vue');
  const source = fs.readFileSync(sourcePath, 'utf8');
  const instance = menuComponent();
  instance.api.applyMenuSnapshot(menuSnapshotFixture());
  instance.api.material.value = materialStateFixture();

  const nodes = [];
  const walk = (entries) => {
    for (const node of entries) {
      nodes.push(node);
      if (node.children.length > 0) walk(node.children);
    }
  };
  walk(instance.api.tree.value);
  assert.ok(nodes.length >= 12, '启用状态下的菜单树包含全部分区');
  for (const node of nodes) {
    const symbol = instance.api.iconFor(node);
    assert.match(symbol, /^menu-i-[a-z]+$/, `${node.id} 缺少图标`);
    assert.ok(source.includes(`id="${symbol}"`), `${node.id} 的图标 ${symbol} 未在模板定义符号`);
  }
  // 每个菜单项都实际渲染该图标（模板绑定而非仅数据）。
  assert.match(source, /<svg class="i" aria-hidden="true"><use :href="`#\$\{iconFor\(node\)\}`" \/><\/svg>/);
  // 26px 头像存在；心情/精力计按裁定不加。
  assert.match(source, /\.osd-avatar \{[^}]*width: 26px;[^}]*height: 26px;/);
  assert.match(source, /#menu-pet-cat/);
  assert.doesNotMatch(source, /心情|精力/);
});

test('菜单视觉④：menu 与 bubble 两窗的 html/body/#app 背景透明', () => {
  for (const [label, file] of [
    ['menu', 'MenuView.vue'],
    ['bubble', 'BubbleView.vue'],
  ]) {
    const source = fs.readFileSync(path.join(__dirname, '../src/app', file), 'utf8');
    assert.match(
      source,
      new RegExp(`html\\[data-window='${label}'\\]`),
      `${file} 缺少 html[data-window='${label}'] 透明规则`,
    );
    assert.match(source, new RegExp(`html\\[data-window='${label}'\\] body`));
    assert.match(source, new RegExp(`html\\[data-window='${label}'\\] #app`));
    assert.match(source, /background: transparent !important;/);
  }
});

test('菜单 P1：撤权后再次刷新并注入非撤权回包，撤权锁存仍然生效', async () => {
  const instance = menuComponent();
  const opening = instance.api.openMenu('right');
  await instance.flush();
  assert.equal(instance.rawRequests.length, 1);
  instance.resolveRaw(0, { snapshot: menuSnapshotFixture(), error: null });
  await instance.flush();
  instance.resolveMaterial(0, materialStateFixture());
  await opening;
  await instance.flush();
  assert.equal(instance.api.headerBuddy.value, '旧伙伴');
  assert.equal(instance.api.material.value.status, 'playing');

  // 撤权事件先到：锁存并递增代际，素材缓存立即清空。
  instance.api.applyMenuSnapshot(revokedMenuSnapshot());
  assert.equal(instance.api.revokeGeneration, 1);
  assert.equal(instance.api.material.value, null);

  // 撤权之后再发起刷新：请求捕获的是撤权后的代际，代际检查会通过。
  const refreshed = instance.api.refreshState();
  await instance.flush();
  assert.equal(instance.rawRequests.length, 2);
  assert.equal(instance.api.revokeGeneration, 1);
  // 注入非撤权回包，且修订高于撤权快照：只能靠撤权锁存拒绝。
  instance.resolveRaw(1, {
    snapshot: menuSnapshotFixture({
      revision: 12,
      buddyLabel: '复活伙伴',
      activePreset: '复活预设',
    }),
    error: null,
  });
  await refreshed;
  await instance.flush();

  assert.equal(instance.api.view.value.revoked, true, '撤权后新刷新不得复活视图');
  assert.equal(instance.api.headerBuddy.value, null, '伙伴名不得复活');
  assert.equal(instance.api.headerPreset.value, '');
  assert.equal(instance.api.material.value, null);
  assert.equal(instance.materialRequests.length, 1, '已撤权不再读取素材');
  assert.equal(instance.api.latestPresentationRevision, 9, '非撤权回包不得推进已接受呈现修订');
  assert.deepEqual(reachableIds(instance.api.tree.value), ['control', 'quit']);
});

test('菜单 P2：较新的快照事件不被旧 revision 刷新回包覆盖', async () => {
  const instance = menuComponent();
  const opening = instance.api.openMenu('right');
  await instance.flush();
  assert.equal(instance.rawRequests.length, 1);

  // 事件先到：revision 8 的状态头与预设已落地。
  instance.api.applyMenuSnapshot(
    menuSnapshotFixture({ revision: 8, buddyLabel: '事件伙伴', activePreset: '事件预设' }),
  );
  assert.equal(instance.api.view.value.revision, 8);
  assert.equal(instance.api.latestPresentationRevision, 8);

  // 打开时发出的回包 revision 2 此刻才到：修订更旧，整条丢弃；
  // 该回包不会让刷新提前返回，仍会发起一次素材读取，需一并收尾。
  instance.resolveRaw(0, {
    snapshot: menuSnapshotFixture({ revision: 2, buddyLabel: '旧回包伙伴', activePreset: '旧回包预设' }),
    error: null,
  });
  await instance.flush();
  assert.equal(instance.materialRequests.length, 1);
  instance.resolveMaterial(0, materialStateFixture());
  await opening;
  await instance.flush();

  assert.equal(instance.api.view.value.revision, 8, '旧 revision 回包不得覆盖新事件');
  assert.equal(instance.api.headerBuddy.value, '事件伙伴');
  assert.equal(instance.api.headerPreset.value, '事件预设');
});

test('菜单呈现排序：A→B 业务修订回退可落地，迟到查询不能撤销关闭确认', async () => {
  const instance = menuComponent();
  instance.api.applyMenuSnapshot(menuSnapshotFixture({
    revision: 20,
    presentationRevision: 20,
    buddyLabel: '伙伴 A',
  }));
  instance.api.applyMenuSnapshot(menuSnapshotFixture({
    revision: 3,
    presentationRevision: 21,
    buddyLabel: '伙伴 B',
    closeConfirmation: true,
  }));
  assert.equal(instance.api.view.value.revision, 3);
  assert.equal(instance.api.view.value.presentationRevision, 21);
  assert.equal(instance.api.view.value.buddyLabel, '伙伴 B');
  assert.equal(instance.api.view.value.closeConfirmation, true);
  instance.api.applyMenuSnapshot(menuSnapshotFixture({
    revision: 3,
    presentationRevision: 22,
    buddyLabel: '伙伴 B',
    closeConfirmation: true,
  }));
  assert.equal(instance.api.view.value.presentationRevision, 22, '同业务修订的较新呈现状态必须落地');

  const refresh = instance.api.refreshState();
  await instance.flush();
  instance.resolveRaw(0, {
    snapshot: menuSnapshotFixture({
      revision: 22,
      presentationRevision: 20,
      buddyLabel: '迟到查询',
      closeConfirmation: false,
    }),
    error: null,
  });
  await instance.flush();
  assert.equal(instance.api.view.value.closeConfirmation, true, '旧呈现不得回退确认态');
  assert.equal(instance.api.view.value.buddyLabel, '伙伴 B');
  instance.resolveMaterial(0, materialStateFixture());
  await refresh;
});

test('菜单 P2：较新的 paused 素材事件不被旧 playing 回包覆盖', async () => {
  const instance = menuComponent();
  const opening = instance.api.openMenu('right');
  await instance.flush();
  // 状态回包先落地，素材读取随即在途。
  instance.resolveRaw(0, { snapshot: menuSnapshotFixture(), error: null });
  await instance.flush();
  assert.equal(instance.materialRequests.length, 1);

  // 较新的暂停事件先到：资源代际 1、播放代际 2。
  instance.api.applyMaterial(
    materialStateFixture({
      revision: 7,
      status: 'paused',
      resourceGeneration: 1,
      playbackGeneration: 2,
    }),
  );
  assert.equal(instance.api.paused.value, true);

  // 在途的旧 playing 回包（播放代际 1）此刻才到：代际更旧，整条丢弃。
  instance.resolveMaterial(
    0,
    materialStateFixture({
      revision: 4,
      status: 'playing',
      resourceGeneration: 1,
      playbackGeneration: 1,
    }),
  );
  await opening;
  await instance.flush();

  assert.equal(instance.api.material.value.status, 'paused', '旧 playing 回包不得覆盖新事件');
  assert.equal(instance.api.material.value.playbackGeneration, 2);
  assert.equal(instance.api.paused.value, true);
});
