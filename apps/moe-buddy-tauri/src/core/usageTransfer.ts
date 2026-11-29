import { isSafeBuddyId } from './buddy';
import type { ParameterView } from './types';
import { USAGE_PARAMETERS, isSafeModelName, parseUsageParameters, usageParameterProblem } from './usageParameters';

/**
 * 用途的复制粘贴文本：只携带连接引用、模型与参数。
 *
 * 凭据始终由原连接在本次进程提供，发送许可只属于被复制的这位伙伴，人设属于
 * 伙伴档案——它们都不进入文本。解析按精确键集合进行：夹带 Key、人设、许可或
 * 任何未知字段的文本整体拒绝，不静默忽略。
 */
export const USAGE_TRANSFER_FORMAT = 'moe-buddy.chat-usage';
export const USAGE_TRANSFER_VERSION = 1;
/** 文本的字符上限；超出直接拒绝，不截断。 */
export const USAGE_TRANSFER_MAX_CHARS = 4096;

export interface UsageTransfer {
  connectionId: string;
  model: string;
  parameters: ParameterView[];
}

export type UsageTransferParse =
  | { ok: true; usage: UsageTransfer }
  | { ok: false; message: string };

const FIELDS = ['connectionId', 'format', 'model', 'parameters', 'version'] as const;

/** 键顺序固定：同一条用途始终得到同一份文本，便于核对与测试。 */
export function encodeUsageTransfer(usage: UsageTransfer): string {
  return JSON.stringify({
    format: USAGE_TRANSFER_FORMAT,
    version: USAGE_TRANSFER_VERSION,
    connectionId: usage.connectionId,
    model: usage.model,
    parameters: usage.parameters.map((item) => ({
      name: item.name,
      kind: item.kind,
      value: item.value,
    })),
  });
}

/**
 * 严格解析用途文本。只接受线格式合法且落在允许集合与范围内的参数——表单只能
 * 表达受支持的参数，遇到不认识的名称不能悄悄丢掉。
 */
export function parseUsageTransfer(text: string): UsageTransferParse {
  if (text.length > USAGE_TRANSFER_MAX_CHARS) {
    return { ok: false, message: '用途文本过长，未载入。' };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, message: '这不是可识别的用途文本。' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, message: '这不是可识别的用途文本。' };
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== FIELDS.length || !FIELDS.every((field) => keys.includes(field))) {
    return { ok: false, message: '用途文本只能包含连接、模型与参数；不接受 Key、人设、发送许可或其他字段。' };
  }
  if (record.format !== USAGE_TRANSFER_FORMAT || record.version !== USAGE_TRANSFER_VERSION) {
    return { ok: false, message: '用途文本的格式或版本不受支持。' };
  }
  if (!isSafeBuddyId(record.connectionId)) {
    return { ok: false, message: '用途文本里的连接标识无效。' };
  }
  if (!isSafeModelName(record.model)) {
    return { ok: false, message: '用途文本里的模型名称无效。' };
  }
  const parameters = parseUsageParameters(record.parameters);
  if (parameters === null) {
    return { ok: false, message: '用途文本里的参数无效。' };
  }
  for (const parameter of parameters) {
    if (!USAGE_PARAMETERS.some((spec) => spec.name === parameter.name)) {
      return { ok: false, message: `用途文本包含不受支持的参数：${parameter.name}。` };
    }
    const problem = usageParameterProblem(parameter);
    if (problem !== null) return { ok: false, message: problem };
  }
  return { ok: true, usage: { connectionId: record.connectionId, model: record.model, parameters } };
}
