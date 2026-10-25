const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CAT_FRAME_COUNT,
  catPaletteColors,
  parseComputedColor,
  renderCatFrame,
} = require('../.test-build/catFrame.js');
const { oklchToSrgb } = require('../.test-build/theme.js');

// catFrame.ts 的内置主色（paper/ear/scarf/moss/outline）与派生锚点。
const LEGACY_COLORS = {
  paper: [250, 247, 238],
  ear: [111, 143, 122],
  scarf: [84, 121, 100],
  moss: [56, 102, 83],
  ink: [38, 47, 43],
  blush: [235, 214, 201],
  highlight: [255, 255, 255],
  outline: [42, 70, 58],
};
const DARK_ANCHOR = [24, 30, 27];

function mix(from, to, t) {
  return from.map((value, index) => Math.round(value + (to[index] - value) * t));
}

/** 按规则手工推导的期望调色板（独立于 catPaletteColors 实现，作对照 oracle）。 */
function expectedPalette(palette) {
  return {
    paper: palette.body,
    ear: mix(palette.body, palette.line, 0.45),
    scarf: palette.line,
    moss: mix(palette.line, DARK_ANCHOR, 0.3),
    ink: LEGACY_COLORS.ink,
    blush: LEGACY_COLORS.blush,
    highlight: LEGACY_COLORS.highlight,
    outline: mix(palette.line, DARK_ANCHOR, 0.55),
  };
}

function alphaOf(frame) {
  const alpha = new Uint8ClampedArray(frame.width * frame.height);
  for (let pixel = 0; pixel < alpha.length; pixel += 1) {
    alpha[pixel] = frame.data[pixel * 4 + 3];
  }
  return alpha;
}

/** 把无参渲染的每个像素按内置色 → 主题色映射，得到完整期望帧。 */
function expectedThemedData(legacy, palette) {
  const mapping = new Map(
    Object.entries(LEGACY_COLORS).map(([name, color]) => [color.join(','), expectedPalette(palette)[name]]),
  );
  const out = new Uint8ClampedArray(legacy.data.length);
  for (let offset = 0; offset < legacy.data.length; offset += 4) {
    if (legacy.data[offset + 3] === 0) continue; // 轮廓外像素恒为 0,0,0,0。
    const key = `${legacy.data[offset]},${legacy.data[offset + 1]},${legacy.data[offset + 2]}`;
    const mapped = mapping.get(key);
    assert.ok(mapped !== undefined, `unexpected legacy color ${key} in the builtin frame`);
    out[offset] = mapped[0];
    out[offset + 1] = mapped[1];
    out[offset + 2] = mapped[2];
    out[offset + 3] = legacy.data[offset + 3];
  }
  return out;
}

test('不带调色板的渲染保持内置配色，alpha 与四帧轮廓回归不变', () => {
  const frame = renderCatFrame(160, 160, 0);
  // 头心（猫身坐标约 0.5,0.42）是纸色，围巾带（0.5,0.67）是围巾色。
  const sample = (x, y) => {
    const base = (y * 160 + x) * 4;
    return [frame.data[base], frame.data[base + 1], frame.data[base + 2]];
  };
  assert.deepEqual(sample(80, 67), LEGACY_COLORS.paper);
  assert.deepEqual(sample(80, 107), LEGACY_COLORS.scarf);
});

test('传入调色板后 paper/ear/scarf/moss/outline 全帧替换，特征色固定，alpha 逐像素不变', () => {
  const palettes = [
    { body: [10, 20, 30], line: [200, 100, 50] },
    { body: [220, 210, 190], line: [40, 90, 70] },
    { body: [128, 128, 128], line: [0, 0, 0] },
  ];
  for (const palette of palettes) {
    // 派生结果落在 0–255 且与 oracle 一致。
    assert.deepEqual(catPaletteColors(palette), expectedPalette(palette));
    for (let index = 0; index < CAT_FRAME_COUNT; index += 1) {
      const legacy = renderCatFrame(160, 160, index);
      const themed = renderCatFrame(160, 160, index, palette);
      assert.deepEqual(themed.data, expectedThemedData(legacy, palette));
      // 命中掩码依赖 alpha：任意调色板下 alpha 必须与内置配色逐像素一致。
      assert.deepEqual(alphaOf(themed), alphaOf(legacy));
    }
  }
});

test('深浅两套令牌色（--pet-body/--pet-line 的 oklch 近似值）下 alpha 仍逐像素一致', () => {
  const light = { body: [236, 240, 229], line: [125, 156, 135] };
  const dark = { body: [196, 206, 198], line: [92, 111, 99] };
  const legacy = renderCatFrame(320, 320, 2);
  for (const palette of [light, dark]) {
    const themed = renderCatFrame(320, 320, 2, palette);
    assert.deepEqual(alphaOf(themed), alphaOf(legacy));
    assert.notDeepEqual(
      themed.data.slice(0, themed.data.length),
      legacy.data.slice(0, legacy.data.length),
    );
  }
});

test('parseComputedColor 解析 oklch/rgb/十六进制，拒绝空值与全透明', () => {
  const oklch = oklchToSrgb(0.93, 0.045, 150);
  assert.deepEqual(parseComputedColor('oklch(0.93 0.045 150)'), [
    Math.round(oklch.r * 255),
    Math.round(oklch.g * 255),
    Math.round(oklch.b * 255),
  ]);
  assert.deepEqual(parseComputedColor('OKLCH(0.82 0.05 258.9)'), [
    Math.round(oklchToSrgb(0.82, 0.05, 258.9).r * 255),
    Math.round(oklchToSrgb(0.82, 0.05, 258.9).g * 255),
    Math.round(oklchToSrgb(0.82, 0.05, 258.9).b * 255),
  ]);
  assert.deepEqual(parseComputedColor('rgb(10, 20, 30)'), [10, 20, 30]);
  assert.deepEqual(parseComputedColor('rgb(10 20 30)'), [10, 20, 30]);
  assert.deepEqual(parseComputedColor('rgba(4, 5, 6, 0.5)'), [4, 5, 6]);
  assert.deepEqual(parseComputedColor('rgba(4 5 6 / 0.5)'), [4, 5, 6]);
  assert.deepEqual(parseComputedColor('#aabbcc'), [170, 187, 204]);
  assert.deepEqual(parseComputedColor('#abc'), [170, 187, 204]);
  for (const rejected of ['', '   ', 'none', 'transparent', 'oklch(0.5 0.1 20 / 0)', 'rgba(0, 0, 0, 0)', 'garbage', 'oklch(1 0)']) {
    assert.equal(parseComputedColor(rejected), null, `expected null for ${JSON.stringify(rejected)}`);
  }
});
