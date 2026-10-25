const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  defaultChromaForHue,
  defaultHueForBuddy,
  defaultThemeForBuddy,
  oklchToSrgb,
  relativeLuminance,
  contrastRatio,
  themeContrastReadout,
} = require('../.test-build/theme.js');

// 裁定 4 的证据：伙伴缺省色相保留 buddyId FNV 派生，浓淡落在 0.6–0.9；
// 浅色与深色下正文、主按钮文字的对比度都 ≥ 4.5:1（WCAG 相对亮度算法）。
// 令牌值从 src/styles/tokens.css 现读，避免测试复制一份可能与真实样式漂移的色值。

const tokensCss = fs.readFileSync(path.join(__dirname, '../src/styles/tokens.css'), 'utf8');

function rulesOf(css) {
  const rules = [];
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  let match = pattern.exec(css);
  while (match !== null) {
    rules.push({ selector: match[1].trim(), body: match[2] });
    match = pattern.exec(css);
  }
  return rules;
}

function tokenMap(selectorFragment) {
  const rule = rulesOf(tokensCss).find((entry) => entry.selector.includes(selectorFragment));
  assert.ok(rule, `tokens.css 缺少选择器 ${selectorFragment}`);
  const map = new Map();
  const pattern = /(--[\w-]+)\s*:\s*([^;]+);/g;
  let match = pattern.exec(rule.body);
  while (match !== null) {
    map.set(match[1], match[2].trim());
    match = pattern.exec(rule.body);
  }
  return map;
}

const LIGHT = tokenMap(':root');
const DARK = tokenMap("[data-theme='dark']");

function evalExpression(expression) {
  // 只对 tokens.css 里出现的纯数值表达式求值，不接受任何标识符。
  assert.match(expression, /^[\d\s+\-*/().]+$/, `不允许的令牌表达式：${expression}`);
  return Function(`return (${expression});`)();
}

function resolveValue(raw, hue, chroma) {
  let value = raw.replace(/var\(--h\)/g, String(hue)).replace(/var\(--cm\)/g, String(chroma));
  let guard = 0;
  while (value.includes('calc(') && guard < 8) {
    value = value.replace(/calc\(([^()]*)\)/g, (_match, expression) =>
      String(evalExpression(expression)),
    );
    guard += 1;
  }
  return value;
}

function oklchOf(raw, hue, chroma) {
  const resolved = resolveValue(raw, hue, chroma);
  const match = resolved.match(/^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/);
  assert.ok(match, `无法解析 oklch 令牌：${resolved}`);
  return oklchToSrgb(Number(match[1]), Number(match[2]), Number(match[3]));
}

function tokenColor(tokens, name, hue, chroma) {
  const raw = tokens.get(name);
  assert.ok(raw, `tokens.css 缺少令牌 ${name}`);
  return oklchOf(raw, hue, chroma);
}

/** 与 tokens.css 同源的四个色值：--ink/--bg 决定正文，--on-accent/--accent 决定主按钮。 */
function readoutFromTokens(mode, hue, chroma) {
  const tokens = mode === 'light' ? LIGHT : DARK;
  const bodyText = contrastRatio(
    tokenColor(tokens, '--ink', hue, chroma),
    tokenColor(tokens, '--bg', hue, chroma),
  );
  const primaryButtonText = contrastRatio(
    tokenColor(tokens, '--on-accent', hue, chroma),
    tokenColor(tokens, '--accent', hue, chroma),
  );
  return { bodyText, primaryButtonText };
}

test('裁定 4：默认主题保留 FNV 派生色相，浓淡按色相落在 0.6–0.9', () => {
  for (let index = 0; index < 256; index += 1) {
    const buddyId = `buddy-${index}`;
    const hue = defaultHueForBuddy(buddyId);
    assert.equal(hue, defaultHueForBuddy(buddyId));
    const chroma = defaultChromaForHue(hue);
    assert.ok(chroma >= 0.6 && chroma <= 0.9, `${buddyId}: ${chroma}`);
    const theme = defaultThemeForBuddy(buddyId, `伙伴 ${index}`);
    assert.equal(theme.color.hue, hue);
    assert.equal(theme.color.chroma, chroma);
  }
});

test('裁定 4：浅色与深色下正文、主按钮文字对比度 ≥ 4.5:1', () => {
  // 浓淡覆盖裁定区间两端（以及中值），色相扫描全部 360 度。
  for (const mode of ['light', 'dark']) {
    for (const chroma of [0.6, 0.75, 0.9]) {
      let minBody = { ratio: Number.POSITIVE_INFINITY, hue: 0 };
      let minButton = { ratio: Number.POSITIVE_INFINITY, hue: 0 };
      for (let hue = 0; hue <= 359; hue += 1) {
        const readout = readoutFromTokens(mode, hue, chroma);
        // 模块给出的读数必须与令牌文件逐值一致，证明证据与真实样式同源。
        const moduleReadout = themeContrastReadout(hue, chroma, mode);
        assert.ok(
          Math.abs(moduleReadout.bodyText - readout.bodyText) < 1e-9,
          `正文读数漂移：${mode} hue=${hue} chroma=${chroma}`,
        );
        assert.ok(
          Math.abs(moduleReadout.primaryButtonText - readout.primaryButtonText) < 1e-9,
          `按钮读数漂移：${mode} hue=${hue} chroma=${chroma}`,
        );
        assert.ok(
          readout.bodyText >= 4.5,
          `正文对比度不足：${mode} hue=${hue} chroma=${chroma} → ${readout.bodyText.toFixed(2)}`,
        );
        assert.ok(
          readout.primaryButtonText >= 4.5,
          `主按钮文字对比度不足：${mode} hue=${hue} chroma=${chroma} → ${readout.primaryButtonText.toFixed(2)}`,
        );
        if (readout.bodyText < minBody.ratio) minBody = { ratio: readout.bodyText, hue };
        if (readout.primaryButtonText < minButton.ratio) {
          minButton = { ratio: readout.primaryButtonText, hue };
        }
      }
      // 记录最差色相的实际读数，便于复核（≥ 4.5 的断言在循环内已逐点执行）。
      assert.ok(minBody.ratio >= 4.5 && minButton.ratio >= 4.5);
    }
  }
});

test('裁定 4：WCAG 相对亮度与对比度为标准值', () => {
  const white = oklchToSrgb(1, 0, 0);
  const black = oklchToSrgb(0, 0, 0);
  assert.ok(Math.abs(relativeLuminance(white) - 1) < 1e-6);
  assert.ok(Math.abs(relativeLuminance(black)) < 1e-6);
  assert.ok(Math.abs(contrastRatio(white, black) - 21) < 1e-6);
  assert.ok(Math.abs(contrastRatio(white, white) - 1) < 1e-9);
  // 对比度对称，亮暗顺序不影响结果。
  const a = oklchToSrgb(0.53, 0.095, 200);
  const b = oklchToSrgb(0.99, 0.01, 200);
  assert.ok(Math.abs(contrastRatio(a, b) - contrastRatio(b, a)) < 1e-12);
});
