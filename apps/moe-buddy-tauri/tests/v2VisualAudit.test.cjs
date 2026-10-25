const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadPageRegistry } = require('./pageRegistry.cjs');

// V2-R 视觉整改验收门（整改单 2/3/6 与裁定 2 的可机器检查部分）：
// ① registry 标题与页面 h1 逐字一致；② DOM 零裸原生控件；③ 用户可见文案零内部术语。
// 口径与 docs/REVIEW.md「领队终审」视觉整改单一致；文案门豁免仅限注释与测试，
// 另按完整字面量逐条豁免线协议命令名（见文案门内 WIRE_PROTOCOL_COMMAND_NAMES）。

const appRoot = path.join(__dirname, '..');
const registry = loadPageRegistry();
const BANNED = /select_preset|configure_model|原子|伪事务|宿主|签发|阶段|投影|契约|修订|面板尚未|IPC|快照/;

/** 裸控件扫描不含三个子窗组件（其控件形态按子窗整改另行验收）；文案门不排除任何文件。 */
const NATIVE_CONTROL_EXCLUDED_VIEWS = ['BubbleView.vue', 'MenuView.vue', 'PetView.vue'];

const PAGE_FILES = {
  chat: 'src/app/pages/ChatPage.vue',
  memory: 'src/app/pages/MemoryPage.vue',
  appearance: 'src/app/pages/AppearancePage.vue',
  motion: 'src/app/pages/MotionPage.vue',
  ability: 'src/app/pages/AbilityPage.vue',
  profile: 'src/app/pages/ProfilePage.vue',
  kb: 'src/app/pages/LibraryPage.vue',
  skill: 'src/app/pages/LibraryPage.vue',
  tool: 'src/app/pages/LibraryPage.vue',
  presets: 'src/app/pages/SettingsPresetsPage.vue',
  general: 'src/app/pages/SettingsGeneralPage.vue',
  privacy: 'src/app/pages/SettingsPrivacyPage.vue',
  hotkeys: 'src/app/pages/SettingsHotkeysPage.vue',
  studio: 'src/app/pages/StudioPage.vue',
  diagnostics: 'src/app/pages/DiagnosticsPage.vue',
};

const read = (rel) => fs.readFileSync(path.join(appRoot, rel), 'utf8');

function templateOf(rel) {
  const source = read(rel);
  const start = source.indexOf('<template>');
  const end = source.lastIndexOf('</template>');
  assert.ok(start >= 0 && end > start, `${rel} 必须保留顶层模板块`);
  return source.slice(start, end);
}

/** 资源库三分区共用一个组件；h1 是 SECTION_TITLES 的动态取值，从脚本里解析映射。 */
function librarySectionTitles() {
  const source = read('src/app/pages/LibraryPage.vue');
  const match = source.match(/const SECTION_TITLES = (\{[\s\S]*?\}) as const;/);
  assert.ok(match, 'LibraryPage 必须保留 SECTION_TITLES 映射');
  return new Function(`return (${match[1]})`)();
}

test('registry 标题与页面 h1 逐字一致（整改单 6）', () => {
  const libraryTitles = librarySectionTitles();
  for (const [page, file] of Object.entries(PAGE_FILES)) {
    const template = templateOf(file);
    // 资源库三分区共用一个组件模板：按 data-page-view 切出本页片段再取 h1。
    const marker = `data-page-view="${page}"`;
    const start = template.indexOf(marker);
    assert.ok(start >= 0, `${file} 必须包含 ${marker}`);
    const rest = template.slice(start);
    const next = rest.slice(10).search(/data-page-view="/);
    const section = next === -1 ? rest : rest.slice(0, next + 10);
    const match = section.match(/<h1[^>]*>([\s\S]*?)<\/h1>/);
    assert.ok(match, `${file} 必须提供 h1（对话页与工作台用 sr-only）`);
    const h1 = match[1]
      .replace(/{{\s*SECTION_TITLES\.(\w+)\s*}}/, (_, key) => {
        assert.ok(key in libraryTitles, `SECTION_TITLES 缺少 ${key}`);
        return libraryTitles[key];
      })
      .trim();
    assert.equal(h1, registry.PAGES[page].title, `${page} 的 h1 必须与 registry title 一致`);
  }
  // 顶栏标题（name）继续来自 registry，与 h1 分权：对话/工作台照预览无可见页头。
  for (const page of ['chat', 'studio']) {
    const template = templateOf(PAGE_FILES[page]);
    assert.match(template, /class="sr-only"/, `${page} 页头按预览移除后必须保留 sr-only h1`);
  }
});

test('DOM 零裸原生控件：可见 input/select/textarea 必须带 .input 或白名单组件类（整改单 1 验收②）', () => {
  const viewFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (fs.statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith('.vue')) viewFiles.push(full);
    }
  };
  walk(path.join(appRoot, 'src/app'));

  let checked = 0;
  for (const file of viewFiles) {
    if (NATIVE_CONTROL_EXCLUDED_VIEWS.some((name) => file.endsWith(name))) continue;
    const rel = path.relative(appRoot, file).replace(/\\/g, '/');
    const template = templateOf(rel).replace(/<!--[\s\S]*?-->/g, '');
    const tags = template.match(/<(?:input|select|textarea)\b[^>]*>/g) ?? [];
    for (const tag of tags) {
      checked += 1;
      const hasInputClass = /class="[^"]*\binput\b[^"]*"/.test(tag);
      if (hasInputClass) continue;
      // 白名单：预览中同样不以 .input 呈现的控件形态。
      const composer = /\bid="chat-input"/.test(tag); // 聊天输入区由 .composer textarea 收口
      const palette = /\bclass="palette-input"/.test(tag); // 命令面板搜索框由 .palette-input 收口
      const radio = /\btype="radio"/.test(tag) && /radio-card/.test(template);
      const range = /\btype="range"/.test(tag) && /accent-color/.test(read(rel));
      const hiddenFile = /\btype="file"/.test(tag) && /\bhidden\b/.test(tag);
      assert.ok(
        composer || palette || radio || range || hiddenFile,
        `${rel} 出现裸原生控件：${tag.trim().slice(0, 120)}`,
      );
    }
  }
  assert.ok(checked >= 10, `应扫描到足量控件（实际 ${checked}），扫描器不得空转`);
});

/**
 * 文案门（整改单 2 验收③）：src/app 下全部 .vue 与 .ts、src/core 下全部 .ts 的
 * 用户可见字符串零内部术语。注释与测试豁免；三个子窗组件（Bubble/Menu/Pet）
 * 不再整文件豁免，一并纳入扫描。线协议判别值按完整命令名字面量逐条豁免
 * （见 WIRE_PROTOCOL_COMMAND_NAMES：'configure_model' 与 'select_preset'，
 * 目前分别作为 protocol.ts/types.ts 的消息 kind 与 useModelConfig.ts 的
 * 提交意图 kind），不设目录或文件级豁免。
 */
function stripJsComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  const BS = String.fromCharCode(92);
  while (i < n) {
    if (src[i] === '"' || src[i] === "'" || src[i] === '`') {
      const q = src[i];
      out += src[i];
      i += 1;
      while (i < n) {
        if (src[i] === BS) {
          out += src[i] + (src[i + 1] ?? '');
          i += 2;
          continue;
        }
        out += src[i];
        if (src[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (src[i] === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i += 1;
      continue;
    }
    if (src[i] === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += src[i];
    i += 1;
  }
  return out;
}

function stringLiterals(js) {
  const out = [];
  let i = 0;
  const n = js.length;
  const BS = String.fromCharCode(92);
  while (i < n) {
    const c = js[i];
    if (c === '"' || c === "'" || c === '`') {
      const q = c;
      let lit = c;
      i += 1;
      while (i < n) {
        if (js[i] === BS) {
          lit += js[i] + (js[i + 1] ?? '');
          i += 2;
          continue;
        }
        lit += js[i];
        i += 1;
        if (js[i - 1] === q) break;
      }
      out.push(lit.slice(1, -1));
      continue;
    }
    i += 1;
  }
  return out;
}

test('用户可见文案零内部术语（整改单 2 验收③）', () => {
  const hits = [];
  const walk = (dir, out = []) => {
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (fs.statSync(full).isDirectory()) walk(full, out);
      else out.push(full);
    }
    return out;
  };
  const vueFiles = walk(path.join(appRoot, 'src/app')).filter((f) => f.endsWith('.vue'));
  for (const file of vueFiles) {
    const rel = path.relative(appRoot, file).replace(/\\/g, '/');
    const source = read(rel);
    const template = templateOf(rel).replace(/<!--[\s\S]*?-->/g, '');
    if (BANNED.test(template)) {
      hits.push(`${rel} 模板命中内部术语`);
    }
    const script = [...source.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
      .map((m) => stripJsComments(m[1]))
      .join('\n');
    for (const lit of stringLiterals(script)) {
      if (BANNED.test(lit)) hits.push(`${rel} 脚本字符串命中：${lit.slice(0, 60)}`);
    }
  }
  const tsFiles = [
    ...walk(path.join(appRoot, 'src/app')),
    ...walk(path.join(appRoot, 'src/core')),
  ].filter((f) => f.endsWith('.ts'));
  assert.ok(
    tsFiles.some((f) => f.replace(/\\/g, '/').endsWith('src/app/composables/kernel.ts')),
    '扫描必须覆盖 src/app/**/*.ts（composables 提供的显示字符串也要过文案门）',
  );
  // 线协议命令名判别值，按完整字面量逐条豁免；不得扩成目录或文件级豁免。
  const WIRE_PROTOCOL_COMMAND_NAMES = new Set(['configure_model', 'select_preset']);
  for (const file of tsFiles) {
    const rel = path.relative(appRoot, file).replace(/\\/g, '/');
    const source = fs.readFileSync(file, 'utf8');
    for (const lit of stringLiterals(stripJsComments(source))) {
      if (!BANNED.test(lit)) continue;
      if (WIRE_PROTOCOL_COMMAND_NAMES.has(lit)) continue;
      hits.push(`${rel} 字符串命中：${lit.slice(0, 60)}`);
    }
  }
  assert.deepEqual(hits, [], '用户可见文案不得包含内部术语');
});

test('裁定 2：令牌收口——--on-accent 已接入主按钮，--r-* 已删除，--pet-* 保留待接', () => {
  const tokens = read('src/styles/tokens.css');
  assert.ok(tokens.includes('--on-accent:'), 'tokens 必须保留 --on-accent');
  assert.ok(!/--r-(sm|md|lg):/.test(tokens), '预览 --r-* 刻度必须删除，统一走 base.css --radius-*');
  assert.ok(tokens.includes('--pet-body:'), '--pet-body 保留（宠物配色另行接入）');
  assert.ok(tokens.includes('--pet-line:'), '--pet-line 保留（宠物配色另行接入）');
  const button = read('src/app/base/BaseButton.vue');
  assert.match(button, /color:\s*var\(--on-accent\)/, '主按钮文字必须用 --on-accent');
  const base = read('src/styles/base.css');
  assert.match(base, /^button,\ninput,\nselect,\ntextarea \{\n  font: inherit;/m, 'input/select 必须继承字体');
});
