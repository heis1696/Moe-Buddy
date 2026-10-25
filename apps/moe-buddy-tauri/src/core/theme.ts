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

/**
 * 伙伴缺省主题的浓淡区间（领队裁定 4）：形制保留 buddyId FNV 派生的色相，
 * 浓淡由色相在上述中段取值，稳定且落在 0.6–0.9。
 */
export const THEME_DEFAULT_CHROMA_MIN = 0.6;
export const THEME_DEFAULT_CHROMA_MAX = 0.9;

/** 跨窗主题事件只接受这三种深浅色取值。 */
export const THEME_MODES = ['light', 'dark'] as const;
export type ThemeMode = (typeof THEME_MODES)[number];

/** 跨窗主题事件的字段白名单：只有色相、浓淡与深浅色，不携带身份或正文。 */
export const THEME_EVENT_KEYS = ['hue', 'chroma', 'mode'] as const;

export interface ThemeEventPayload {
  hue: number;
  chroma: number;
  mode: ThemeMode;
}

/** 事件的复位值：与 tokens.css 的 :root 基准一致，撤权时下发即回到基准外观。 */
export const THEME_EVENT_DEFAULT: ThemeEventPayload = { hue: 150, chroma: 1, mode: 'light' };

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

/**
 * 跨窗主题事件的唯一校验入口：逐字段白名单，范围与主题颜色组完全一致。
 * 未知字段、缺字段、越界值或缺模式一律整条丢弃，不做宽松兼容。
 */
export function parseThemeEvent(value: unknown): ThemeEventPayload | null {
  if (!isRecord(value) || !hasExactKeys(value, THEME_EVENT_KEYS)) return null;
  if (!isSafeInteger(value.hue) || !inRange(value.hue, 0, THEME_HUE_MAX)) return null;
  if (!isFiniteNumber(value.chroma) || !inRange(value.chroma, 0, THEME_CHROMA_MAX)) return null;
  if (value.mode !== 'light' && value.mode !== 'dark') return null;
  return { hue: value.hue, chroma: value.chroma, mode: value.mode };
}

/** 复位判定：撤权时下发这组基准值，接收方据此回到基准外观。 */
export function themeEventIsDefault(payload: ThemeEventPayload): boolean {
  return (
    payload.hue === THEME_EVENT_DEFAULT.hue &&
    payload.chroma === THEME_EVENT_DEFAULT.chroma &&
    payload.mode === THEME_EVENT_DEFAULT.mode
  );
}

/**
 * 主题事件映射到 `.themed` 容器的内联变量；复位值返回空对象，
 * 让令牌文件的基准值重新生效。深浅色由 html[data-theme] 决定。
 */
export function themeEventCssVars(payload: ThemeEventPayload): Record<string, string> {
  if (themeEventIsDefault(payload)) return {};
  const chroma = Math.round(payload.chroma * 1000) / 1000;
  return { '--h': String(payload.hue), '--cm': String(chroma) };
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

/** 伙伴主题缺省值：色相由稳定实例 ID 派生，浓淡按色相落在 0.6–0.9 区间。 */
export function defaultHueForBuddy(buddyId: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < buddyId.length; index += 1) {
    hash ^= buddyId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 360;
}

/**
 * 缺省浓淡由色相派生：同一伙伴稳定，取值上限 0.89，整体落在裁定的 0.6–0.9。
 * 区间上限留 0.01 余量，保证浮点往返后仍严格满足 `<= 0.9`。
 */
export function defaultChromaForHue(hue: number): number {
  const bounded = Math.abs(Math.trunc(hue)) % 360;
  const derived = THEME_DEFAULT_CHROMA_MIN + (bounded % 30) / 100;
  return Math.round(Math.min(THEME_DEFAULT_CHROMA_MAX, derived) * 1000) / 1000;
}

export function defaultThemeForBuddy(buddyId: string, buddyLabel: string): BuddyTheme {
  const label = buddyLabel.trim().length > 0 ? buddyLabel.trim() : '伙伴';
  const name = `${label} 的主题`.slice(0, THEME_NAME_MAX_SCALARS);
  const hue = defaultHueForBuddy(buddyId);
  return {
    $schema: THEME_SCHEMA,
    name,
    color: { mode: 'auto', hue, chroma: defaultChromaForHue(hue) },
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

/** sRGB 三通道（0–1）与 WCAG 相对亮度/对比度计算；测试用同一实现出证据。 */
export interface SrgbColor {
  r: number;
  g: number;
  b: number;
}

/**
 * OKLCH → sRGB。参考实现走 OKLab → 线性 sRGB → Gamma 编码；
 * 越界分量按 sRGB 色域裁剪（不做色相保持映射），与浏览器渲染的近似一致。
 */
export function oklchToSrgb(lightness: number, chroma: number, hue: number): SrgbColor {
  const radians = (hue * Math.PI) / 180;
  const a = chroma * Math.cos(radians);
  const b = chroma * Math.sin(radians);
  const lRoot = lightness + 0.3963377774 * a + 0.2158037573 * b;
  const mRoot = lightness - 0.1055613458 * a - 0.0638541728 * b;
  const sRoot = lightness - 0.0894841775 * a - 1.291485548 * b;
  const l = lRoot * lRoot * lRoot;
  const m = mRoot * mRoot * mRoot;
  const s = sRoot * sRoot * sRoot;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  const encode = (value: number): number => {
    const clamped = Math.min(1, Math.max(0, value));
    return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
  };
  return { r: encode(linear[0]), g: encode(linear[1]), b: encode(linear[2]) };
}

/** WCAG 2.x 相对亮度（输入已 Gamma 编码的 sRGB 分量）。 */
export function relativeLuminance(color: SrgbColor): number {
  const linearize = (value: number): number => {
    const clamped = Math.min(1, Math.max(0, value));
    return clamped <= 0.04045 ? clamped / 12.92 : ((clamped + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linearize(color.r) + 0.7152 * linearize(color.g) + 0.0722 * linearize(color.b);
}

/** WCAG 对比度：(较亮 + 0.05) / (较暗 + 0.05)，取值 1–21。 */
export function contrastRatio(first: SrgbColor, second: SrgbColor): number {
  const firstLuminance = relativeLuminance(first);
  const secondLuminance = relativeLuminance(second);
  const lighter = Math.max(firstLuminance, secondLuminance);
  const darker = Math.min(firstLuminance, secondLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

/** 正文与主按钮文字的对比度读数；令牌公式与 tokens.css 同源。 */
export interface ThemeContrastReadout {
  bodyText: number;
  primaryButtonText: number;
}

/**
 * 浅/深色下正文（--ink on --bg）与主按钮文字（--on-accent on --accent）的
 * 对比度读数。`--accent` 的浓淡按 `calc(0.095 * var(--cm))` / `calc(0.1 * var(--cm))`
 * 计算，与令牌文件一致；裁定 4 要求两者都 ≥ 4.5:1。
 */
export function themeContrastReadout(
  hue: number,
  chroma: number,
  mode: ThemeMode,
): ThemeContrastReadout {
  const bodyText =
    mode === 'light'
      ? contrastRatio(oklchToSrgb(0.26, 0.018, hue), oklchToSrgb(0.985, 0.005, hue))
      : contrastRatio(oklchToSrgb(0.93, 0.01, hue), oklchToSrgb(0.205, 0.01, hue));
  const primaryButtonText =
    mode === 'light'
      ? contrastRatio(oklchToSrgb(0.99, 0.01, hue), oklchToSrgb(0.53, 0.095 * chroma, hue))
      : contrastRatio(oklchToSrgb(0.2, 0.03, hue), oklchToSrgb(0.74, 0.1 * chroma, hue));
  return { bodyText, primaryButtonText };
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
