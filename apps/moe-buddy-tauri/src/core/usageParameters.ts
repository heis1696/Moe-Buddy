import { IPC_CONTRACT } from './contract';
import type { ParameterKind, ParameterView } from './types';

/**
 * 伙伴聊天用途的受支持参数：允许集合、类型与范围，与运行层预设扩展参数一致。
 * 未列出的名称宿主一律拒绝；界面据此给出带范围的输入与本地提示，不静默忽略或改写。
 * 清单按名称有序，也是提交与复制时的线格式顺序。
 */
export interface UsageParameterSpec {
  name: string;
  kind: ParameterKind;
  label: string;
  /** 数值与整数参数的闭区间下界。 */
  min?: number;
  /** 数值与整数参数的闭区间上界；整数留空表示只受 64 位有符号范围约束。 */
  max?: number;
  /** 文本参数允许的取值。 */
  options?: readonly string[];
}

export const USAGE_PARAMETERS: readonly UsageParameterSpec[] = [
  { name: 'frequency_penalty', kind: 'number', label: '频率惩罚（frequency_penalty）', min: -2, max: 2 },
  { name: 'max_tokens', kind: 'integer', label: '最大输出长度（max_tokens）', min: 1, max: 131_072 },
  { name: 'presence_penalty', kind: 'number', label: '存在惩罚（presence_penalty）', min: -2, max: 2 },
  {
    name: 'reasoning_effort',
    kind: 'text',
    label: '推理投入（reasoning_effort）',
    options: ['low', 'medium', 'high'],
  },
  { name: 'seed', kind: 'integer', label: '随机种子（seed）', min: 0 },
  { name: 'temperature', kind: 'number', label: '随机性（temperature）', min: 0, max: 2 },
  { name: 'top_p', kind: 'number', label: '核采样（top_p）', min: 0, max: 1 },
];

/** 模型名：非空、至多 128 个字符且不含控制字符；空串哨兵表示尚未选择。 */
export function isSafeModelName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > IPC_CONTRACT.connectionLimits.modelMaxChars) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

const INT64_POSITIVE_LIMIT = '9223372036854775807';
const INT64_NEGATIVE_LIMIT = '9223372036854775808';

/** 十进制 64 位有符号整数的字符串形式；不经过 JavaScript 数字，避免丢精度。 */
export function isInt64Decimal(value: string): boolean {
  if (!/^-?(0|[1-9]\d*)$/.test(value)) return false;
  const negative = value.startsWith('-');
  const digits = negative ? value.slice(1) : value;
  if (digits === '0') return true;
  const limit = negative ? INT64_NEGATIVE_LIMIT : INT64_POSITIVE_LIMIT;
  return digits.length < limit.length || (digits.length === limit.length && digits <= limit);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 单个参数的取值是否与声明的种类一致（只看线格式，不看允许集合）。 */
function parameterValueMatches(kind: ParameterKind, value: unknown): boolean {
  if (kind === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (kind === 'integer') return typeof value === 'string' && isInt64Decimal(value);
  if (kind === 'boolean') return typeof value === 'boolean';
  return typeof value === 'string';
}

/**
 * 用途参数的线格式：按名称有序且不重复，`kind` 决定 `value` 的类型。
 * 整数只接受十进制字符串，超出 64 位有符号范围或写成 JSON 数字都视为不合法。
 * 快照解析与复制粘贴的用途文本共用这一条规则。
 */
export function parseUsageParameters(value: unknown): ParameterView[] | null {
  if (!Array.isArray(value) || value.length > IPC_CONTRACT.parameterLimits.maxCount) return null;
  const parameters: ParameterView[] = [];
  let previous = '';
  for (const item of value) {
    if (!isRecord(item) || !hasExactKeys(item, IPC_CONTRACT.parameterFields)) return null;
    if (typeof item.name !== 'string' || item.name.length === 0 || item.name.length > 128) return null;
    if (item.name <= previous) return null;
    previous = item.name;
    if (!IPC_CONTRACT.parameterKinds.includes(item.kind as never)) return null;
    const kind = item.kind as ParameterKind;
    if (!parameterValueMatches(kind, item.value)) return null;
    parameters.push({ name: item.name, kind, value: item.value as ParameterView['value'] });
  }
  return parameters;
}

/**
 * 参数是否在允许集合与范围内。只做与运行层相同的判定并给出可读提示；
 * 宿主仍是最终裁决，这里的结论不替代提交时的校验。
 */
export function usageParameterProblem(view: ParameterView): string | null {
  const spec = USAGE_PARAMETERS.find((item) => item.name === view.name);
  if (spec === undefined || spec.kind !== view.kind) {
    return `不支持的参数：${view.name.length > 0 ? view.name : '（空名称）'}。`;
  }
  const range = `${spec.label} 需在 ${spec.min ?? '-9223372036854775808'} 到 ${spec.max ?? '9223372036854775807'} 之间。`;
  if (spec.kind === 'text') {
    return spec.options?.includes(String(view.value)) === true
      ? null
      : `${spec.label} 只能取 ${spec.options?.join('、') ?? '受支持的取值'}。`;
  }
  if (spec.kind === 'number') {
    if (typeof view.value !== 'number' || !Number.isFinite(view.value)) {
      return `${spec.label} 需要一个数字。`;
    }
    const below = spec.min !== undefined && view.value < spec.min;
    const above = spec.max !== undefined && view.value > spec.max;
    return below || above ? range : null;
  }
  if (spec.kind !== 'integer') return `${spec.label} 的取值类型不受支持。`;
  if (typeof view.value !== 'string' || !isInt64Decimal(view.value)) {
    return `${spec.label} 需要一个整数。`;
  }
  // 种子可以超出 JavaScript 安全整数范围，比较始终在 64 位整数上进行。
  const value = BigInt(view.value);
  const below = spec.min !== undefined && value < BigInt(spec.min);
  const above = spec.max !== undefined && value > BigInt(spec.max);
  return below || above ? range : null;
}
