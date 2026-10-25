/**
 * 伙伴主题（moe-buddy/theme@1）的唯一纯函数模块。
 *
 * 主题只描述外观：色相/浓淡、圆角/密度、气泡形态与 OSD 头部条目白名单。
 * 界面编辑、导入与将来的伙伴提议都走这里的同一个校验器；校验拒绝未知字段、
 * 越界值与超过 8 KiB 的文本。主题不是身份、记忆、人设或凭据的载体，也不携带
 * 任何可执行内容。本阶段主题不落盘，只在本次运行内有效。
 */

/** 主题对象唯一接受的 schema 标识。 */
export const THEME_SCHEMA = 'moe-buddy/theme@1';

/** 单份主题文本的硬上限；超限直接拒绝，不做截断或宽松解析。 */
export const THEME_TEXT_MAX_BYTES = 8 * 1024;

export const THEME_COLOR_MODES = ['auto', 'manual'] as const;
export type ThemeColorMode = (typeof THEME_COLOR_MODES)[number];

export const THEME_DENSITIES = ['comfortable', 'compact'] as const;
export type ThemeDensity = (typeof THEME_DENSITIES)[number];

export const THEME_TAILS = ['soft', 'sharp'] as const;
export type ThemeTail = (typeof THEME_TAILS)[number];

/**
 * OSD 头部条目白名单：只收录浮窗状态头实际能展示的字段。
 * 心情/精力等尚未接入的条目不进入白名单，避免主题承诺不存在的内容。
 */
export const THEME_HEADER_KEYS = ['name', 'preset', 'status', 'paused'] as const;
export type ThemeHeaderKey = (typeof THEME_HEADER_KEYS)[number];

/** 与预览 THEME_KEYS 一致的分组字段白名单。 */
export const THEME_KEYS = {
  color: ['mode', 'hue', 'chroma'],
  shape: ['radius', 'density'],
  bubble: ['tail', 'maxRecent'],
  osd: ['header'],
} as const;

/** 主题数值范围：与界面滑杆、自动取色限制共用同一组常数。 */
export const THEME_HUE_MAX = 359;
export const THEME_CHROMA_MAX = 1.6;
export const THEME_RADIUS_MAX = 28;
export const THEME_MAX_RECENT_MAX = 10;

/** 自动取色的浓淡限制与近乎无彩色的退化值。 */
export const THEME_AUTO_CHROMA_MIN = 0.35;
export const THEME_AUTO_CHROMA_MAX = 1.2;
export const THEME_ACHROMATIC_CHROMA = 0.15;

/** 自动取色只统计不透明度足够的像素。 */
const THEME_SAMPLE_MIN_ALPHA = 128;
/** 饱和度低于该值的像素视为无彩色，不参与色相平均。 */
const THEME_SAMPLE_MIN_SATURATION = 0.08;
const THEME_NAME_MAX_SCALARS = 64;

export interface BuddyTheme {
  $schema: typeof THEME_SCHEMA;
  name: string;
  color: { mode: ThemeColorMode; hue: number; chroma: number };
  shape: { radius: number; density: ThemeDensity };
  bubble: { tail: ThemeTail; maxRecent: number };
  osd: { header: ThemeHeaderKey[] };
}

/** 校验失败必须指名具体字段；解析层失败（语法/体积）没有字段可指。 */
export interface ThemeRejection {
  ok: false;
  field: string | null;
  message: string;
}

export interface ThemeAcceptance {
  ok: true;
  theme: BuddyTheme;
}

export type ThemeValidation = ThemeAcceptance | ThemeRejection;

/**
 * 伙伴主题提议负载：V2-4 只保留组件形态并经夹具验证；真正的提议流依赖
 * 模型受控输出，属于后续阶段。生产界面恒传 null。
 */
export interface ThemeProposalPayload {
  /** 提议的完整主题对象；展示前已通过校验。 */
  theme: BuddyTheme;
  /** 提议理由（可空）。 */
  why: string | null;
}

export interface ThemeColorSample {
  /** 平均色相（0–359 整数）；近乎无彩色时为 null，调用方保留原色相。 */
  hue: number | null;
  chroma: number;
  achromatic: boolean;
}

function reject(field: string | null, message: string): ThemeRejection {
  return { ok: false, field, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function inRange(value: number, min: number, max: number): boolean {
  return value >= min && value <= max;
}

function isThemeText(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1) return false;
  let scalars = 0;
  for (const character of value) {
    const point = character.codePointAt(0);
    if (point === undefined) return false;
    // 控制字符与孤立代理项不允许出现在显示名里。
    if (point <= 0x1f || (point >= 0x7f && point <= 0x9f)) return false;
    if (point >= 0xd800 && point <= 0xdfff) return false;
    scalars += 1;
    if (scalars > THEME_NAME_MAX_SCALARS) return false;
  }
  return true;
}

type GroupParse<T> = { ok: true; value: T } | ThemeRejection;

function parseColorGroup(value: unknown): GroupParse<BuddyTheme['color']> {
  if (!isRecord(value)) return reject('color', 'color 必须是对象');
  for (const key of Object.keys(value)) {
    if (!(THEME_KEYS.color as readonly string[]).includes(key)) {
      return reject(`color.${key}`, `不允许的字段「color.${key}」：主题只能描述外观`);
    }
  }
  if (!hasExactKeys(value, THEME_KEYS.color)) return reject('color', 'color 缺少必填字段 mode/hue/chroma');
  if (
    value.mode !== 'auto' &&
    value.mode !== 'manual'
  ) {
    return reject('color.mode', 'color.mode 只能是 auto 或 manual');
  }
  if (!isSafeInteger(value.hue) || !inRange(value.hue, 0, THEME_HUE_MAX)) {
    return reject('color.hue', `color.hue 需为 0–${THEME_HUE_MAX} 的整数`);
  }
  if (!isFiniteNumber(value.chroma) || !inRange(value.chroma, 0, THEME_CHROMA_MAX)) {
    return reject('color.chroma', `color.chroma 需在 0–${THEME_CHROMA_MAX} 之间`);
  }
  return { ok: true, value: { mode: value.mode, hue: value.hue, chroma: value.chroma } };
}

function parseShapeGroup(value: unknown): GroupParse<BuddyTheme['shape']> {
  if (!isRecord(value)) return reject('shape', 'shape 必须是对象');
  for (const key of Object.keys(value)) {
    if (!(THEME_KEYS.shape as readonly string[]).includes(key)) {
      return reject(`shape.${key}`, `不允许的字段「shape.${key}」`);
    }
  }
  if (!hasExactKeys(value, THEME_KEYS.shape)) return reject('shape', 'shape 缺少必填字段 radius/density');
  if (!isSafeInteger(value.radius) || !inRange(value.radius, 0, THEME_RADIUS_MAX)) {
    return reject('shape.radius', `shape.radius 需为 0–${THEME_RADIUS_MAX} 的整数像素`);
  }
  if (value.density !== 'comfortable' && value.density !== 'compact') {
    return reject('shape.density', 'shape.density 只能是 comfortable 或 compact');
  }
  return { ok: true, value: { radius: value.radius, density: value.density } };
}

function parseBubbleGroup(value: unknown): GroupParse<BuddyTheme['bubble']> {
  if (!isRecord(value)) return reject('bubble', 'bubble 必须是对象');
  for (const key of Object.keys(value)) {
    if (!(THEME_KEYS.bubble as readonly string[]).includes(key)) {
      return reject(`bubble.${key}`, `不允许的字段「bubble.${key}」`);
    }
  }
  if (!hasExactKeys(value, THEME_KEYS.bubble)) return reject('bubble', 'bubble 缺少必填字段 tail/maxRecent');
  if (value.tail !== 'soft' && value.tail !== 'sharp') {
    return reject('bubble.tail', 'bubble.tail 只能是 soft 或 sharp');
  }
  if (!isSafeInteger(value.maxRecent) || !inRange(value.maxRecent, 1, THEME_MAX_RECENT_MAX)) {
    return reject('bubble.maxRecent', `bubble.maxRecent 需为 1–${THEME_MAX_RECENT_MAX} 的整数`);
  }
  return { ok: true, value: { tail: value.tail, maxRecent: value.maxRecent } };
}

function parseOsdGroup(value: unknown): GroupParse<BuddyTheme['osd']> {
  if (!isRecord(value)) return reject('osd', 'osd 必须是对象');
  for (const key of Object.keys(value)) {
    if (!(THEME_KEYS.osd as readonly string[]).includes(key)) {
      return reject(`osd.${key}`, `不允许的字段「osd.${key}」`);
    }
  }
  if (!hasExactKeys(value, THEME_KEYS.osd)) return reject('osd', 'osd 缺少必填字段 header');
  const header = value.header;
  if (!Array.isArray(header)) return reject('osd.header', 'osd.header 必须是字符串数组');
  if (header.length > THEME_HEADER_KEYS.length) {
    return reject('osd.header', `osd.header 最多 ${THEME_HEADER_KEYS.length} 项`);
  }
  const entries: ThemeHeaderKey[] = [];
  for (const item of header) {
    if (
      typeof item !== 'string' ||
      !(THEME_HEADER_KEYS as readonly string[]).includes(item)
    ) {
      return reject('osd.header', `osd.header 只接受 ${THEME_HEADER_KEYS.join(' / ')}`);
    }
    if (entries.includes(item as ThemeHeaderKey)) {
      return reject('osd.header', `osd.header 有重复条目「${item}」`);
    }
    entries.push(item as ThemeHeaderKey);
  }
  return { ok: true, value: { header: entries } };
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

/** 校验已反序列化的主题对象；文本形态请用 validateThemeText。 */
export function validateThemeObject(value: unknown): ThemeValidation {
  if (!isRecord(value)) return reject(null, '主题必须是一个 JSON 对象');
  const topLevel = ['$schema', 'name', ...Object.keys(THEME_KEYS)] as const;
  for (const key of Object.keys(value)) {
    if (!topLevel.includes(key as (typeof topLevel)[number])) {
      return reject(key, `不允许的字段「${key}」：主题只能描述外观`);
    }
  }
  if (value.$schema !== THEME_SCHEMA) {
    return reject('$schema', `缺少或不支持的 $schema，需要「${THEME_SCHEMA}」`);
  }
  if (!isThemeText(value.name)) {
    return reject('name', `name 需为 1–${THEME_NAME_MAX_SCALARS} 个非控制字符`);
  }
  const color = parseColorGroup(value.color);
  if (!color.ok) return color;
  const shape = parseShapeGroup(value.shape);
  if (!shape.ok) return shape;
  const bubble = parseBubbleGroup(value.bubble);
  if (!bubble.ok) return bubble;
  const osd = parseOsdGroup(value.osd);
  if (!osd.ok) return osd;
  return {
    ok: true,
    theme: {
      $schema: THEME_SCHEMA,
      name: value.name,
      color: color.value,
      shape: shape.value,
      bubble: bubble.value,
      osd: osd.value,
    },
  };
}

/** UTF-8 字节长度；不依赖 DOM/Node 全局，核心层零环境假设。 */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const point = character.codePointAt(0) ?? 0;
    if (point < 0x80) bytes += 1;
    else if (point < 0x800) bytes += 2;
    else if (point < 0x10000) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/**
 * 校验主题文本：先检查 8 KiB 体积上限，再解析并校验对象。
 * 界面编辑、导入与伙伴提议共用这一个入口。
 */
export function validateThemeText(text: string): ThemeValidation {
  if (typeof text !== 'string') return reject(null, '主题内容必须是文本');
  if (utf8ByteLength(text) > THEME_TEXT_MAX_BYTES) {
    return reject(null, `主题文件超过 ${THEME_TEXT_MAX_BYTES / 1024} KiB 体积上限`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return reject(null, `JSON 语法错误：${error instanceof Error ? error.message : String(error)}`);
  }
  return validateThemeObject(parsed);
}

/** 主题的规范文本形态（两空格缩进 JSON）；导出与代码编辑框共用。 */
export function serializeTheme(theme: BuddyTheme): string {
  return JSON.stringify(theme, null, 2);
}

/** 导入导出往返：解析自身导出的文本必须得到等价对象。 */
export function themeRoundTrips(theme: BuddyTheme): boolean {
  const validated = validateThemeText(serializeTheme(theme));
  return validated.ok && JSON.stringify(validated.theme) === JSON.stringify(theme);
}

/** 伙伴主题缺省值：色相由稳定实例 ID 派生，其余取预览基准值。 */
export function defaultHueForBuddy(buddyId: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < buddyId.length; index += 1) {
    hash ^= buddyId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 360;
}

export function defaultThemeForBuddy(buddyId: string, buddyLabel: string): BuddyTheme {
  const label = buddyLabel.trim().length > 0 ? buddyLabel.trim() : '伙伴';
  const name = `${label} 的主题`.slice(0, THEME_NAME_MAX_SCALARS);
  return {
    $schema: THEME_SCHEMA,
    name,
    color: { mode: 'auto', hue: defaultHueForBuddy(buddyId), chroma: 1 },
    shape: { radius: 14, density: 'comfortable' },
    bubble: { tail: 'soft', maxRecent: 3 },
    osd: { header: ['name', 'preset', 'status', 'paused'] },
  };
}

/**
 * 主题映射到 `.themed` 容器的内联自定义属性。只输出 `--h`/`--cm` 两个派生源；
 * 深浅色仍由 html[data-theme] 决定，不在这里触碰。
 */
export function themeCssVars(theme: BuddyTheme): Record<string, string> {
  const chroma = Math.round(theme.color.chroma * 1000) / 1000;
  return { '--h': String(theme.color.hue), '--cm': String(chroma) };
}

/**
 * 自动取色：48×48（或其他尺寸）RGBA 像素的饱和度加权平均色相。
 * 只统计 alpha ≥ 128 且饱和度 ≥ 0.08 的像素；色相按向量平均，避免红绿跨越
 * 0° 时被算成中间紫。浓淡压到 0.35–1.2；没有足够彩色像素时退化为 0.15
 * 的中性主题（hue 返回 null，调用方保留原色相）。
 */
export function sampleThemeColorFromRgba(
  data: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
): ThemeColorSample {
  if (!isSafeInteger(width) || !isSafeInteger(height) || width < 1 || height < 1) {
    throw new TypeError('theme sample requires positive integer dimensions');
  }
  if (!(data instanceof Uint8ClampedArray) && !(data instanceof Uint8Array)) {
    throw new TypeError('theme sample requires a Uint8Array or Uint8ClampedArray');
  }
  const pixelCount = width * height;
  if (data.length !== pixelCount * 4) {
    throw new TypeError('theme sample data length must match width*height*4');
  }
  let sinSum = 0;
  let cosSum = 0;
  let weightSum = 0;
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const offset = pixel * 4;
    if (data[offset + 3] < THEME_SAMPLE_MIN_ALPHA) continue;
    const r = data[offset] / 255;
    const g = data[offset + 1] / 255;
    const b = data[offset + 2] / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const saturation = max - min;
    if (saturation < THEME_SAMPLE_MIN_SATURATION) continue;
    let hue: number;
    if (max === r) hue = ((g - b) / saturation) % 6;
    else if (max === g) hue = (b - r) / saturation + 2;
    else hue = (r - g) / saturation + 4;
    hue *= 60;
    const radians = (hue * Math.PI) / 180;
    sinSum += Math.sin(radians) * saturation;
    cosSum += Math.cos(radians) * saturation;
    weightSum += saturation;
  }
  if (weightSum <= 0) {
    return { hue: null, chroma: THEME_ACHROMATIC_CHROMA, achromatic: true };
  }
  const hue = Math.round(((Math.atan2(sinSum, cosSum) * 180) / Math.PI + 360) % 360) % 360;
  const chroma = Math.min(
    THEME_AUTO_CHROMA_MAX,
    Math.max(THEME_AUTO_CHROMA_MIN, (weightSum / pixelCount) * 3),
  );
  return { hue, chroma, achromatic: false };
}

/** 把取样结果并回主题颜色组；mode 随取色改为 auto。 */
export function applyThemeColorSample(
  theme: BuddyTheme,
  sample: ThemeColorSample,
): BuddyTheme {
  return {
    ...theme,
    color: {
      mode: 'auto',
      hue: sample.hue ?? theme.color.hue,
      chroma: sample.chroma,
    },
  };
}

export interface ThemeDiffLine {
  /** 'a' 表示新增（目标主题），'b' 表示移除（当前主题）。 */
  kind: 'a' | 'b';
  path: string;
  value: string;
}

function diffLeaf(
  lines: ThemeDiffLine[],
  path: string,
  before: unknown,
  after: unknown,
): void {
  const beforeText = JSON.stringify(before) ?? '';
  const afterText = JSON.stringify(after) ?? '';
  if (beforeText === afterText) return;
  lines.push({ kind: 'b', path, value: beforeText });
  lines.push({ kind: 'a', path, value: afterText });
}

/** 伙伴提议 diff：逐叶子字段展开；数组（osd.header）整体比较。 */
export function formatThemeDiff(current: BuddyTheme, proposed: BuddyTheme): ThemeDiffLine[] {
  const lines: ThemeDiffLine[] = [];
  diffLeaf(lines, 'name', current.name, proposed.name);
  diffLeaf(lines, 'color.mode', current.color.mode, proposed.color.mode);
  diffLeaf(lines, 'color.hue', current.color.hue, proposed.color.hue);
  diffLeaf(lines, 'color.chroma', current.color.chroma, proposed.color.chroma);
  diffLeaf(lines, 'shape.radius', current.shape.radius, proposed.shape.radius);
  diffLeaf(lines, 'shape.density', current.shape.density, proposed.shape.density);
  diffLeaf(lines, 'bubble.tail', current.bubble.tail, proposed.bubble.tail);
  diffLeaf(lines, 'bubble.maxRecent', current.bubble.maxRecent, proposed.bubble.maxRecent);
  diffLeaf(lines, 'osd.header', current.osd.header, proposed.osd.header);
  return lines;
}
