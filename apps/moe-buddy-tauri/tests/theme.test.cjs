const test = require('node:test');
const assert = require('node:assert/strict');

const {
  THEME_ACHROMATIC_CHROMA,
  THEME_AUTO_CHROMA_MAX,
  THEME_AUTO_CHROMA_MIN,
  THEME_HUE_MAX,
  THEME_SCHEMA,
  THEME_TEXT_MAX_BYTES,
  applyThemeColorSample,
  defaultChromaForHue,
  defaultHueForBuddy,
  defaultThemeForBuddy,
  formatThemeDiff,
  sampleThemeColorFromRgba,
  serializeTheme,
  themeCssVars,
  themeRoundTrips,
  validateThemeObject,
  validateThemeText,
} = require('../.test-build/theme.js');

function rgbaFromPixels(pixels) {
  const data = new Uint8Array(pixels.length * 4);
  pixels.forEach(([r, g, b, a], index) => {
    data[index * 4] = r;
    data[index * 4 + 1] = g;
    data[index * 4 + 2] = b;
    data[index * 4 + 3] = a === undefined ? 255 : a;
  });
  return data;
}

function validThemeDoc(overrides = {}) {
  return {
    $schema: THEME_SCHEMA,
    name: '合成伙伴 的主题',
    color: { mode: 'auto', hue: 150, chroma: 1 },
    shape: { radius: 14, density: 'comfortable' },
    bubble: { tail: 'soft', maxRecent: 3 },
    osd: { header: ['name', 'preset', 'status', 'paused'] },
    ...overrides,
  };
}

test('theme.合法文档通过校验并保留全部白名单字段', () => {
  const accepted = validateThemeObject(validThemeDoc());
  assert.equal(accepted.ok, true);
  if (!accepted.ok) return;
  assert.equal(accepted.theme.color.hue, 150);
  assert.deepEqual(accepted.theme.osd.header, ['name', 'preset', 'status', 'paused']);
  assert.equal(validateThemeText(JSON.stringify(validThemeDoc())).ok, true);
  assert.equal(validateThemeText(serializeTheme(validThemeDoc())).ok, true);
});

test('theme.顶层未知字段被拒绝并指名具体字段', () => {
  const result = validateThemeObject(validThemeDoc({ persona: '试图夹带人设' }));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.field, 'persona');
  assert.match(result.message, /persona/);

  const nested = validateThemeObject(
    validThemeDoc({ color: { mode: 'auto', hue: 1, chroma: 1, opacity: 0.5 } }),
  );
  assert.equal(nested.ok, false);
  if (nested.ok) return;
  assert.equal(nested.field, 'color.opacity');

  const osd = validateThemeObject(validThemeDoc({ osd: { header: [], mood: 60 } }));
  assert.equal(osd.ok, false);
  if (osd.ok) return;
  assert.equal(osd.field, 'osd.mood');
});

test('theme.缺少 $schema 或 name、字段缺失都被拒绝', () => {
  const noSchema = validThemeDoc();
  delete noSchema.$schema;
  assert.equal(validateThemeObject(noSchema).ok, false);
  assert.equal(validateThemeObject(validThemeDoc({ $schema: 'moe-buddy/theme@2' })).ok, false);

  const noName = validThemeDoc();
  delete noName.name;
  assert.equal(validateThemeObject(noName).ok, false);

  const partialColor = validThemeDoc();
  delete partialColor.color.chroma;
  const result = validateThemeObject(partialColor);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.message, /color/);
});

test('theme.越界值被拒绝并指名字段', () => {
  const cases = [
    [validThemeDoc({ color: { mode: 'auto', hue: 360, chroma: 1 } }), 'color.hue'],
    [validThemeDoc({ color: { mode: 'auto', hue: -1, chroma: 1 } }), 'color.hue'],
    [validThemeDoc({ color: { mode: 'auto', hue: 10, chroma: 1.7 } }), 'color.chroma'],
    [validThemeDoc({ shape: { radius: 29, density: 'comfortable' } }), 'shape.radius'],
    [validThemeDoc({ shape: { radius: 14, density: 'cozy' } }), 'shape.density'],
    [validThemeDoc({ bubble: { tail: 'spiky', maxRecent: 3 } }), 'bubble.tail'],
    [validThemeDoc({ bubble: { tail: 'soft', maxRecent: 0 } }), 'bubble.maxRecent'],
    [validThemeDoc({ bubble: { tail: 'soft', maxRecent: 11 } }), 'bubble.maxRecent'],
    [validThemeDoc({ osd: { header: ['name', 'mood'] } }), 'osd.header'],
    [validThemeDoc({ osd: { header: ['name', 'name'] } }), 'osd.header'],
    [validThemeDoc({ name: '' }), 'name'],
  ];
  for (const [doc, field] of cases) {
    const result = validateThemeObject(doc);
    assert.equal(result.ok, false, `expected rejection for ${field}`);
    if (!result.ok) {
      assert.equal(result.field, field, `${field} rejection should name the field`);
    }
  }
  assert.equal(THEME_HUE_MAX, 359);
});

test('theme.超过 8 KiB 的文本被拒绝，且不尝试解析', () => {
  const hugeName = '长'.repeat(THEME_TEXT_MAX_BYTES);
  const text = JSON.stringify(validThemeDoc({ name: hugeName }));
  assert.ok(text.length > THEME_TEXT_MAX_BYTES);
  const result = validateThemeText(text);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.field, null);
    assert.match(result.message, /8 KiB|体积上限/);
  }
  // 恰好在上限内的合法文档不受影响。
  const borderName = '名'.repeat(64);
  assert.equal(validateThemeText(JSON.stringify(validThemeDoc({ name: borderName }))).ok, true);
});

test('theme.JSON 语法错误拒绝时不指名主题字段', () => {
  const result = validateThemeText('{"$schema": "moe-buddy/theme@1",');
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.field, null);
    assert.match(result.message, /JSON 语法错误/);
  }
});

test('theme.自动取色取饱和度加权的平均色相', () => {
  // 纯红像素：色相 0，饱和度拉满 → 浓淡被上限 1.2 截住。
  const red = sampleThemeColorFromRgba(rgbaFromPixels([[255, 0, 0], [255, 0, 0]]), 2, 1);
  assert.equal(red.hue, 0);
  assert.equal(red.chroma, THEME_AUTO_CHROMA_MAX);
  assert.equal(red.achromatic, false);

  // 蓝色像素：色相 240。
  const blue = sampleThemeColorFromRgba(rgbaFromPixels([[0, 0, 255]]), 1, 1);
  assert.equal(blue.hue, 240);

  // 红绿各半：向量平均落在 60°（黄色），不会被 0° 折断成紫色。
  const mixed = sampleThemeColorFromRgba(
    rgbaFromPixels([[255, 0, 0], [0, 255, 0], [255, 0, 0], [0, 255, 0]]),
    2,
    2,
  );
  assert.ok(Math.abs(mixed.hue - 60) <= 1, `expected ~60, got ${mixed.hue}`);

  // 半透明像素被跳过；全透明输入没有彩色像素。
  const alphaOnly = sampleThemeColorFromRgba(rgbaFromPixels([[255, 0, 0, 64], [0, 0, 255, 100]]), 2, 1);
  assert.equal(alphaOnly.achromatic, true);
  assert.equal(alphaOnly.hue, null);
  assert.equal(alphaOnly.chroma, THEME_ACHROMATIC_CHROMA);
});

test('theme.自动取色浓淡限制在 0.35–1.2', () => {
  // 单个饱和度刚过阈值的彩色像素混在大片灰底里：加权浓淡远低于下限，被抬到 0.35。
  const pixels = [[154, 128, 128]];
  for (let index = 1; index < 16; index += 1) pixels.push([128, 128, 128]);
  const faint = sampleThemeColorFromRgba(rgbaFromPixels(pixels), 4, 4);
  assert.equal(faint.achromatic, false);
  assert.equal(faint.chroma, THEME_AUTO_CHROMA_MIN);
  assert.ok(faint.chroma >= 0.35 && faint.chroma <= 1.2);
});

test('theme.近乎无彩色的形象退化为 0.15 中性主题', () => {
  const gray = sampleThemeColorFromRgba(
    rgbaFromPixels([[128, 128, 128], [200, 200, 200], [64, 64, 64], [240, 240, 240]]),
    2,
    2,
  );
  assert.equal(gray.achromatic, true);
  assert.equal(gray.hue, null);
  assert.equal(gray.chroma, 0.15);
  assert.equal(THEME_ACHROMATIC_CHROMA, 0.15);
  // 退化结果并入主题时保留原色相，浓淡换成 0.15。
  const base = defaultThemeForBuddy('buddy-a', '阿伴');
  const merged = applyThemeColorSample(base, gray);
  assert.equal(merged.color.mode, 'auto');
  assert.equal(merged.color.hue, base.color.hue);
  assert.equal(merged.color.chroma, 0.15);
});

test('theme.取样函数拒绝非法尺寸或长度', () => {
  assert.throws(() => sampleThemeColorFromRgba(new Uint8Array(4), 0, 1), TypeError);
  assert.throws(() => sampleThemeColorFromRgba(new Uint8Array(3), 1, 1), TypeError);
  assert.throws(() => sampleThemeColorFromRgba('no', 1, 1), TypeError);
});

test('theme.导入导出往返保真', () => {
  const theme = defaultThemeForBuddy('buddy-abc', '小毛');
  assert.equal(themeRoundTrips(theme), true);
  const text = serializeTheme(theme);
  const accepted = validateThemeText(text);
  assert.equal(accepted.ok, true);
  if (accepted.ok) {
    assert.deepEqual(accepted.theme, theme);
    assert.equal(JSON.stringify(accepted.theme), JSON.stringify(theme));
  }
  // 含换行与缩进的两空格 JSON 是规范文本形态。
  assert.match(text, /\n/);
});

test('theme.默认主题与伙伴派生色相稳定', () => {
  assert.equal(defaultHueForBuddy('buddy-a'), defaultHueForBuddy('buddy-a'));
  assert.ok(defaultHueForBuddy('buddy-a') >= 0 && defaultHueForBuddy('buddy-a') < 360);
  const theme = defaultThemeForBuddy('buddy-a', '阿伴');
  assert.equal(theme.color.hue, defaultHueForBuddy('buddy-a'));
  assert.equal(theme.color.mode, 'auto');
  assert.match(theme.name, /^阿伴 的主题/);
  assert.equal(validateThemeObject(theme).ok, true);
  // 裁定 4：浓淡按色相派生，稳定且严格落在 0.6–0.9。
  assert.equal(theme.color.chroma, defaultChromaForHue(theme.color.hue));
  assert.ok(theme.color.chroma >= 0.6 && theme.color.chroma <= 0.9);
  for (const hue of [0, 1, 29, 30, 179, 359]) {
    const chroma = defaultChromaForHue(hue);
    assert.equal(chroma, defaultChromaForHue(hue));
    assert.ok(chroma >= 0.6 && chroma <= 0.9, `hue ${hue} → ${chroma}`);
    assert.equal(validateThemeObject({ ...theme, color: { mode: 'auto', hue, chroma } }).ok, true);
  }
  // 空白标签回退到中性名，仍可校验。
  const fallback = defaultThemeForBuddy('buddy-a', '  ');
  assert.match(fallback.name, /^伙伴 的主题/);
  assert.equal(validateThemeObject(fallback).ok, true);
});

test('theme.themeCssVars 只输出 --h 与 --cm', () => {
  const theme = defaultThemeForBuddy('buddy-a', '阿伴');
  const vars = themeCssVars(theme);
  assert.deepEqual(Object.keys(vars).sort(), ['--cm', '--h']);
  assert.equal(vars['--h'], String(defaultHueForBuddy('buddy-a')));
  assert.equal(vars['--cm'], String(theme.color.chroma));
  const frac = themeCssVars({
    ...validThemeDoc(),
    color: { mode: 'manual', hue: 42, chroma: 0.3333333 },
  });
  assert.equal(frac['--h'], '42');
  assert.equal(frac['--cm'], '0.333');
});

test('theme.diff 逐字段列出当前与提议差异', () => {
  const current = defaultThemeForBuddy('buddy-a', '阿伴');
  const proposed = {
    ...current,
    color: { mode: 'manual', hue: 300, chroma: 0.5 },
    bubble: { tail: 'sharp', maxRecent: 5 },
  };
  const lines = formatThemeDiff(current, proposed);
  const added = lines.filter((line) => line.kind === 'a');
  const removed = lines.filter((line) => line.kind === 'b');
  assert.deepEqual(
    added.map((line) => line.path).sort(),
    ['bubble.maxRecent', 'bubble.tail', 'color.chroma', 'color.hue', 'color.mode'],
  );
  assert.equal(removed.length, added.length);
  const hueAdd = added.find((line) => line.path === 'color.hue');
  assert.equal(hueAdd.value, '300');
  // 相同主题没有差异。
  assert.deepEqual(formatThemeDiff(current, current), []);
});
