/**
 * 纯代码预绘制四张合成猫帧（RGBA），不依赖 Canvas、网络或旧项目素材。
 * 四帧共用同一套刚体轮廓；只改变眼睛与嘴部像素，因此 alpha 通道逐像素一致。
 * 主色可由主题令牌（--pet-body/--pet-line 的计算值）传入；alpha 只由轮廓
 * 覆盖度决定，与调色板无关，命中掩码因此不受换色影响。
 */

import { CAT_FRAME_COUNT } from './contract';
import { oklchToSrgb } from './theme';
export { CAT_FRAME_COUNT } from './contract';

export interface CatFrameRaster {
  width: number;
  height: number;
  data: Uint8ClampedArray<ArrayBuffer>;
}

type Rgb = readonly [number, number, number];

/** 传入渲染的本体/线条主色（--pet-body/--pet-line 的计算值，0–255 sRGB）。 */
export interface CatFramePalette {
  body: Rgb;
  line: Rgb;
}

const COLORS = {
  paper: [250, 247, 238],
  ear: [111, 143, 122],
  scarf: [84, 121, 100],
  moss: [56, 102, 83],
  ink: [38, 47, 43],
  blush: [235, 214, 201],
  highlight: [255, 255, 255],
  outline: [42, 70, 58],
} as const satisfies Record<string, Rgb>;

/** 派生深色锚点：线条色向它压暗得到苔绿与轮廓，保持猫身可辨的明暗关系。 */
const THEME_DARK_ANCHOR: Rgb = [24, 30, 27];

function mixRgb(from: Rgb, to: Rgb, t: number): Rgb {
  return [
    Math.round(from[0] + (to[0] - from[0]) * t),
    Math.round(from[1] + (to[1] - from[1]) * t),
    Math.round(from[2] + (to[2] - from[2]) * t),
  ];
}

/**
 * 主题调色板 → 渲染用色：本体纸色取 --pet-body，围巾取 --pet-line，
 * 耳朵在两者之间插值，苔绿/轮廓由线条色向锚点压暗；眼睛、腮红与高光是
 * 表情特征色，固定不变以保证任何主题下都清晰可读。
 */
export function catPaletteColors(palette: CatFramePalette): Record<keyof typeof COLORS, Rgb> {
  return {
    paper: palette.body,
    ear: mixRgb(palette.body, palette.line, 0.45),
    scarf: palette.line,
    moss: mixRgb(palette.line, THEME_DARK_ANCHOR, 0.3),
    ink: COLORS.ink,
    blush: COLORS.blush,
    highlight: COLORS.highlight,
    outline: mixRgb(palette.line, THEME_DARK_ANCHOR, 0.55),
  };
}

/**
 * 解析浏览器计算后的 CSS 颜色文本（oklch/rgb/十六进制），返回 0–255 sRGB。
 * 无法识别、none 或全透明时返回 null，调用方回退内置配色。
 */
export function parseComputedColor(value: string): Rgb | null {
  const text = value.trim().toLowerCase();
  if (text === '' || text === 'none' || text === 'transparent') return null;
  const oklch = text.match(/^oklch\(\s*([\d.]+)\s+([\d.]+)\s+(-?[\d.]+)(?:deg)?\s*(?:\/\s*([\d.]+)\s*)?\)$/);
  if (oklch !== null) {
    if (oklch[4] !== undefined && Number(oklch[4]) === 0) return null;
    const srgb = oklchToSrgb(Number(oklch[1]), Number(oklch[2]), Number(oklch[3]));
    return [Math.round(srgb.r * 255), Math.round(srgb.g * 255), Math.round(srgb.b * 255)];
  }
  const rgb = text.match(/^rgba?\(\s*([\d.]+)(?:%)?\s*[, ]\s*([\d.]+)(?:%)?\s*[, ]\s*([\d.]+)(?:%)?\s*(?:[,/]\s*([\d.]+)\s*)?\)$/);
  if (rgb !== null) {
    if (rgb[4] !== undefined && Number(rgb[4]) === 0) return null;
    return [
      Math.round(Number(rgb[1])),
      Math.round(Number(rgb[2])),
      Math.round(Number(rgb[3])),
    ];
  }
  const hex = text.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (hex !== null) {
    const digits = hex[1].length === 3 ? hex[1].split('').map((part) => part + part).join('') : hex[1];
    return [
      Number.parseInt(digits.slice(0, 2), 16),
      Number.parseInt(digits.slice(2, 4), 16),
      Number.parseInt(digits.slice(4, 6), 16),
    ];
  }
  return null;
}

const SUBPIXEL_OFFSETS = [
  { x: 0.25, y: 0.25 },
  { x: 0.75, y: 0.25 },
  { x: 0.25, y: 0.75 },
  { x: 0.75, y: 0.75 },
] as const;

const EYE_CENTERS = [0.405, 0.595] as const;
const EYE_Y = 0.405;

function isIntegerSize(value: number): boolean {
  return Number.isInteger(value) && value > 0;
}

export function isCatFrameIndex(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < CAT_FRAME_COUNT
  );
}

function insideEllipse(
  x: number,
  y: number,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
): boolean {
  const dx = (x - cx) / rx;
  const dy = (y - cy) / ry;
  return dx * dx + dy * dy <= 1;
}

function triangleSign(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  return (px - bx) * (ay - by) - (ax - bx) * (py - by);
}

function insideTriangle(
  x: number,
  y: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): boolean {
  const d1 = triangleSign(x, y, ax, ay, bx, by);
  const d2 = triangleSign(x, y, bx, by, cx, cy);
  const d3 = triangleSign(x, y, cx, cy, ax, ay);
  const hasNegative = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPositive = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNegative && hasPositive);
}

function insideLeftEar(x: number, y: number): boolean {
  return insideTriangle(x, y, 0.235, 0.3, 0.3, 0.055, 0.435, 0.21);
}

function insideRightEar(x: number, y: number): boolean {
  return insideTriangle(x, y, 0.765, 0.3, 0.7, 0.055, 0.565, 0.21);
}

function insideEar(x: number, y: number): boolean {
  return insideLeftEar(x, y) || insideRightEar(x, y);
}

const TAIL_POINTS: ReadonlyArray<{ x: number; y: number }> = buildTailPoints();

function buildTailPoints(): Array<{ x: number; y: number }> {
  const points: Array<{ x: number; y: number }> = [];
  const segments = 20;
  for (let index = 0; index <= segments; index += 1) {
    const t = index / segments;
    const oneMinus = 1 - t;
    points.push({
      x: oneMinus * oneMinus * 0.7 + 2 * oneMinus * t * 0.95 + t * t * 0.86,
      y: oneMinus * oneMinus * 0.79 + 2 * oneMinus * t * 0.86 + t * t * 0.53,
    });
  }
  return points;
}

function insideTail(x: number, y: number): boolean {
  // 尾巴弯到右侧上方，形成与头部之间的一块透明缝，轮廓不是简单椭圆。
  if (x < 0.64 || x > 0.95 || y < 0.48 || y > 0.84) return false;
  const radiusSquared = 0.043 * 0.043;
  for (const point of TAIL_POINTS) {
    const dx = x - point.x;
    const dy = y - point.y;
    if (dx * dx + dy * dy <= radiusSquared) return true;
  }
  return false;
}

function insideSilhouette(x: number, y: number): boolean {
  if (x < 0.18 || x > 0.96 || y < 0.03 || y > 0.98) return false;
  if (insideEllipse(x, y, 0.5, 0.42, 0.3, 0.24)) return true;
  if (insideEllipse(x, y, 0.5, 0.71, 0.235, 0.225)) return true;
  if (insideEar(x, y)) return true;
  if (insideEllipse(x, y, 0.36, 0.915, 0.085, 0.04)) return true;
  if (insideEllipse(x, y, 0.64, 0.915, 0.085, 0.04)) return true;
  return insideTail(x, y);
}

function insideEye(x: number, y: number, frameIndex: number): boolean {
  for (const cx of EYE_CENTERS) {
    if (frameIndex === 1) {
      const t = (x - cx) / 0.05;
      if (Math.abs(t) > 1) continue;
      const arcY = EYE_Y - 0.018 * (1 - t * t);
      if (Math.abs(y - arcY) <= 0.009) return true;
    } else if (frameIndex === 2) {
      if (Math.abs(x - cx) <= 0.043 && Math.abs(y - (EYE_Y + 0.004)) <= 0.006) return true;
    } else if (insideEllipse(x, y, cx, EYE_Y, frameIndex === 3 ? 0.05 : 0.042, frameIndex === 3 ? 0.06 : 0.052)) {
      return true;
    }
  }
  return false;
}

function insideEyeHighlight(x: number, y: number, frameIndex: number): boolean {
  if (frameIndex !== 0 && frameIndex !== 3) return false;
  for (const cx of EYE_CENTERS) {
    const radius = frameIndex === 3 ? 0.013 : 0.01;
    if (insideEllipse(x, y, cx - 0.012, EYE_Y - 0.017, radius, radius)) return true;
  }
  return false;
}

function insideMouth(x: number, y: number, frameIndex: number): boolean {
  if (frameIndex === 1) return insideEllipse(x, y, 0.5, 0.514, 0.028, 0.016);
  if (frameIndex === 3) return insideEllipse(x, y, 0.5, 0.512, 0.011, 0.015);
  const t = (x - 0.5) / 0.03;
  if (Math.abs(t) > 1) return false;
  const arcY = 0.514 - 0.007 * (1 - t * t);
  return Math.abs(y - arcY) <= 0.0045;
}

function insideNose(x: number, y: number): boolean {
  return insideTriangle(x, y, 0.486, 0.466, 0.514, 0.466, 0.5, 0.486);
}

function insideCheek(x: number, y: number): boolean {
  return (
    insideEllipse(x, y, 0.325, 0.49, 0.035, 0.02) ||
    insideEllipse(x, y, 0.675, 0.49, 0.035, 0.02)
  );
}

function insideScarf(x: number, y: number): boolean {
  if (y >= 0.655 && y <= 0.688 && Math.abs(x - 0.5) <= 0.235) return true;
  return insideEllipse(x, y, 0.5, 0.694, 0.028, 0.022);
}

function featureColor(
  x: number,
  y: number,
  frameIndex: number,
  colors: Record<keyof typeof COLORS, Rgb>,
): Rgb {
  if (insideEar(x, y)) return colors.ear;
  if (insideTail(x, y) && y < 0.6) return colors.moss;
  if (insideScarf(x, y)) return colors.scarf;
  if (insideCheek(x, y)) return colors.blush;
  if (insideEyeHighlight(x, y, frameIndex)) return colors.highlight;
  if (insideEye(x, y, frameIndex)) return colors.ink;
  if (insideNose(x, y)) return colors.moss;
  if (insideMouth(x, y, frameIndex)) return colors.ink;
  return colors.paper;
}

function isSilhouetteEdge(x: number, y: number, step: number): boolean {
  return (
    !insideSilhouette(x - step, y) ||
    !insideSilhouette(x + step, y) ||
    !insideSilhouette(x, y - step) ||
    !insideSilhouette(x, y + step)
  );
}

export function renderCatFrame(
  width: number,
  height: number,
  frameIndex: number,
  palette?: CatFramePalette,
): CatFrameRaster {
  if (!isIntegerSize(width) || !isIntegerSize(height)) {
    throw new RangeError('cat frame size must be a positive integer');
  }
  if (!isCatFrameIndex(frameIndex)) {
    throw new RangeError('cat frame index must be 0..3');
  }

  // alpha 只由子像素覆盖度决定，与调色板无关：换色不改命中掩码。
  const colors = palette === undefined ? COLORS : catPaletteColors(palette);
  const size = Math.min(width, height);
  const offsetX = (width - size) / 2;
  const offsetY = (height - size) / 2;
  const outlineStep = 2.2 / size;
  const data = new Uint8ClampedArray(width * height * 4);

  for (let py = 0; py < height; py += 1) {
    for (let px = 0; px < width; px += 1) {
      let coveredSamples = 0;
      for (const offset of SUBPIXEL_OFFSETS) {
        const nx = (px + offset.x - offsetX) / size;
        const ny = (py + offset.y - offsetY) / size;
        if (insideSilhouette(nx, ny)) coveredSamples += 1;
      }
      if (coveredSamples === 0) continue;

      const nx = (px + 0.5 - offsetX) / size;
      const ny = (py + 0.5 - offsetY) / size;
      const inside = insideSilhouette(nx, ny);
      const color = inside && isSilhouetteEdge(nx, ny, outlineStep)
        ? colors.outline
        : featureColor(nx, ny, frameIndex, colors);
      const target = (py * width + px) * 4;
      data[target] = color[0];
      data[target + 1] = color[1];
      data[target + 2] = color[2];
      data[target + 3] = Math.round((coveredSamples / SUBPIXEL_OFFSETS.length) * 255);
    }
  }

  return { width, height, data };
}
