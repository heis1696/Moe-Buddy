const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 基础 UI 层契约：组件存在且被视图引用、按钮 variant 映射、token 收口。
// 与既有源码契约测试同一口径：检查生产源码本身，不渲染 DOM。

const appRoot = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(appRoot, rel), 'utf8');

const BASE_COMPONENTS = [
  'BaseButton',
  'BaseCard',
  'BasePill',
  'BaseField',
  'NoteText',
  'EmptyState',
  'BaseDialog',
];
// V2-1 组件化后的视图集：主视图 + 独立组件 + 外壳与十五个页面组件
// （资源库三分区共用一个组件；对话/记忆/外观/诊断沿用既有页面）。
const VIEWS = [
  'src/app/MainView.vue',
  'src/app/MaterialPanel.vue',
  'src/app/NoticeView.vue',
  'src/app/shell/CompanionRail.vue',
  'src/app/shell/ContextSidebar.vue',
  'src/app/shell/TopBar.vue',
  'src/app/shell/CommandPalette.vue',
  'src/app/pages/ChatPage.vue',
  'src/app/pages/AppearancePage.vue',
  'src/app/pages/MemoryPage.vue',
  'src/app/pages/MotionPage.vue',
  'src/app/pages/AbilityPage.vue',
  'src/app/pages/ProfilePage.vue',
  'src/app/pages/LibraryPage.vue',
  'src/app/pages/SettingsPresetsPage.vue',
  'src/app/pages/SettingsGeneralPage.vue',
  'src/app/pages/SettingsPrivacyPage.vue',
  'src/app/pages/SettingsHotkeysPage.vue',
  'src/app/pages/StudioPage.vue',
  'src/app/pages/DiagnosticsPage.vue',
];
// 视图样式来源：主视图样式在 V2-0 迁到 main-view.css，独立组件仍带 scoped 样式块。
const STYLE_SOURCES = ['src/app/main-view.css', 'src/app/MaterialPanel.vue', 'src/app/NoticeView.vue'];

/** 圆角 token 覆盖的裸值；命中即要求 token 化或显式豁免标记。 */
const BARE_RADIUS = [16, 10, 18];
/** 字号刻度 token 覆盖的裸值；媒体查询的响应式标题字号不在此列。 */
const BARE_FONT = [10, 11, 12, 13, 14, 17];

function styleSection(rel) {
  const source = read(rel);
  if (rel.endsWith('.css')) return source;
  const match = source.match(/<style scoped>([\s\S]*?)<\/style>/);
  assert.ok(match, `${rel} 必须保留 scoped 样式块`);
  return match[1];
}

function templateSection(rel) {
  const source = read(rel);
  const start = source.indexOf('<template>');
  const end = source.lastIndexOf('</template>');
  assert.ok(start >= 0 && end > start, `${rel} 必须保留顶层模板块`);
  return source.slice(start, end);
}

test('七个基础组件存在且至少被一个视图引用', () => {
  for (const name of BASE_COMPONENTS) {
    const file = `src/app/base/${name}.vue`;
    assert.ok(fs.existsSync(path.join(appRoot, file)), `${file} 必须存在`);
    // 页面与外壳组件经 ../base/ 相对路径导入，主视图与同层组件经 ./base/。
    const referenced = VIEWS.some((view) => read(view).includes(`/base/${name}.vue'`));
    assert.ok(referenced, `${name} 必须至少被一个视图导入（MainView/外壳/页面/MaterialPanel/NoticeView）`);
  }
});

test('BaseButton 透传 type/dispatch click，并提供图标插槽', () => {
  const template = templateSection('src/app/base/BaseButton.vue');
  assert.ok(template.includes(':type="type"'), 'type 属性必须透传');
  assert.ok(template.includes(':disabled="disabled"'), 'disabled 必须透传');
  assert.ok(template.includes('@click="emit(\'click\', $event)"'), '点击必须经 emits 收口');
  assert.ok(template.includes('<slot name="icon"'), '必须提供图标插槽');
  assert.ok(template.includes('<slot />'), '必须提供默认内容插槽');
});

test('variant→类名映射契约：四个变体保持既有 .btn 体系类名', () => {
  const script = read('src/app/base/BaseButton.vue').match(
    /<script setup lang="ts">([\s\S]*?)<\/script>/,
  )[1];
  const match = script.match(/const VARIANT_CLASSES[^=]*= (\{[\s\S]*?\});/);
  assert.ok(match, 'VARIANT_CLASSES 映射必须存在');
  const table = vm.runInNewContext(`(${match[1]})`);
  // vm 域内创建的对象原型不同；展开到测试域后再做结构比较。
  assert.deepEqual({ ...table }, {
    default: 'btn',
    primary: 'btn primary',
    quiet: 'btn quiet',
    danger: 'btn danger',
  });
  const mainTemplate = templateSection('src/app/MainView.vue');
  for (const variant of ['primary', 'quiet', 'danger']) {
    assert.ok(
      mainTemplate.includes(`variant="${variant}"`),
      `MainView 必须用到 ${variant} 变体`,
    );
  }
});

test('base.css 定义圆角、两级阴影与字号刻度 token', () => {
  const base = read('src/styles/base.css');
  const expected = [
    '--radius-card: 16px',
    '--radius-control: 10px',
    '--radius-small: 6px',
    '--shadow-soft',
    '--shadow-raised',
    '--font-size-10',
    '--font-size-11',
    '--font-size-12',
    '--font-size-13',
    '--font-size-14',
    '--font-size-17',
  ];
  for (const token of expected) {
    assert.ok(base.includes(token), `base.css 缺少 ${token}`);
  }
});

test('基础组件样式只用 token，不回退到裸圆角或裸字号', () => {
  for (const name of BASE_COMPONENTS) {
    const css = styleSection(`src/app/base/${name}.vue`);
    const radius = css.match(/border-radius:\s*([^;]+);/g) ?? [];
    for (const declaration of radius) {
      const value = declaration.replace('border-radius:', '').replace(';', '').trim();
      assert.ok(
        !BARE_RADIUS.some((px) => value === `${px}px`),
        `${name}.vue 出现应走 token 的裸圆角：${declaration.trim()}`,
      );
    }
    const fonts = css.match(/font-size:\s*([^;]+);/g) ?? [];
    for (const declaration of fonts) {
      const value = declaration.replace('font-size:', '').replace(';', '').trim();
      assert.ok(
        !BARE_FONT.some((px) => value === `${px}px`),
        `${name}.vue 出现应走 token 的裸字号：${declaration.trim()}`,
      );
    }
  }
});

test('视图样式来源不再有裸 16/10/18px 圆角（radius-exempt 标记除外）', () => {
  for (const view of STYLE_SOURCES) {
    const css = styleSection(view);
    const declarations = css.match(/[^;{}]*border-radius:[^;]+;/g) ?? [];
    for (const declaration of declarations) {
      const value = declaration.split('border-radius:')[1].replace(';', '').trim();
      if (!BARE_RADIUS.some((px) => value === `${px}px`)) continue;
      assert.match(
        declaration,
        /radius-exempt/,
        `${view} 存在未走 token 的裸圆角：${declaration.trim()}；如确属豁免，请加 /* radius-exempt */ 标记并写明理由`,
      );
    }
  }
});

test('视图样式来源不再有字号刻度内的裸字号（媒体查询响应式标题除外）', () => {
  for (const view of STYLE_SOURCES) {
    const css = styleSection(view);
    const lines = css.split('\n');
    for (const line of lines) {
      const match = line.match(/font-size:\s*(\d+)px/);
      if (match === null) continue;
      const value = Number(match[1]);
      if (!BARE_FONT.includes(value)) continue;
      assert.match(
        line,
        /font-size-exempt/,
        `${view} 存在未走 token 的裸字号：${line.trim()}`,
      );
    }
  }
});

test('BaseDialog 收口背景、盒子与动作槽，但焦点与关闭行为留给调用方', () => {
  const source = read('src/app/base/BaseDialog.vue');
  assert.ok(source.includes('class="dialog-backdrop"'), '必须提供背景层');
  assert.ok(source.includes('class="dialog"'), '必须提供盒子层');
  assert.ok(/<slot name="actions"[\s\S]*?\/>/.test(source), '必须提供动作槽');
  assert.ok(!source.includes('autofocus'), 'BaseDialog 不接管焦点行为');
  assert.ok(!/addEventListener|watch\(|ref\(/.test(source), 'BaseDialog 不承载行为状态');
  const mainTemplate = templateSection('src/app/MainView.vue');
  for (const id of [
    'close-dialog-title',
    'management-exit-title',
    'leave-dialog-title',
    'memory-switch-title',
  ]) {
    assert.ok(mainTemplate.includes(`id="${id}"`), `对话框标题 ${id} 必须留在调用方模板`);
  }
});
