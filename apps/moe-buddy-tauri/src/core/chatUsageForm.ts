import { buddyPersonaProblem, isSafeBuddyId } from './buddy';
import { bindChatUsageCommand, type DispatchCommand } from './protocol';
import type {
  ChatUsageView,
  ConnectionTestView,
  ConnectionView,
  ParameterView,
} from './types';
import { USAGE_PARAMETERS, isSafeModelName, usageParameterProblem } from './usageParameters';

/** 一个参数的编辑状态：是否启用，以及输入框里的原始文本。 */
export interface ParameterDraft {
  name: string;
  enabled: boolean;
  text: string;
}

/**
 * 伙伴聊天用途的表单：引用一条应用级连接，并独立保存模型与受支持参数。
 * 人设与发送许可随同一次绑定提交；这里没有任何 Key 字段——凭据归连接所有，
 * 只能在连接本身设置。
 */
export interface ChatUsageFormState {
  /** 选中的连接；空串表示尚未选择。 */
  connectionId: string;
  /**
   * 用户选中（或粘贴载入）该连接时目录里的版本。提交时原样携带，不随快照
   * 推进：未被引用的连接改址不会推进伙伴修订，只有这个字段能识别旧表单。
   */
  expectedConnectionVersion: number;
  /**
   * 连接是用户在当前面板里显式选中的。此后连接被更新时，即使表单其余字段与
   * 已保存用途相同（例如选了别的连接又选回来），捕获的版本也保留到用户显式
   * 重选或放弃为止；回到已保存的基线、保存成功或切换作用域时清除。
   */
  connectionTouched: boolean;
  model: string;
  /** 固定按允许集合的名称顺序排列。 */
  parameters: ParameterDraft[];
  persona: string;
  allowTransmission: boolean;
  /** 用户是否主动改过发送许可；目标变化时要求重新确认。 */
  transmissionTouched: boolean;
}

export type UsageCommandBuild =
  | { ok: true; command: DispatchCommand }
  | { ok: false; message: string };

export const USAGE_TARGET_UNSELECTED = '';

/** 把已保存的参数铺成编辑状态；不在允许集合里的名称不会出现（目录里也不会有）。 */
export function usageParameterDrafts(parameters: readonly ParameterView[]): ParameterDraft[] {
  return USAGE_PARAMETERS.map((spec) => {
    const existing = parameters.find((item) => item.name === spec.name);
    return {
      name: spec.name,
      enabled: existing !== undefined,
      text: existing === undefined ? '' : String(existing.value),
    };
  });
}

/** 尚未选择连接的空表单；人设取活动档案的当前值，不继承其他伙伴的内容。 */
export function emptyUsageForm(persona: string | null = null): ChatUsageFormState {
  return {
    connectionId: USAGE_TARGET_UNSELECTED,
    expectedConnectionVersion: 0,
    connectionTouched: false,
    model: '',
    parameters: usageParameterDrafts([]),
    persona: persona ?? '',
    allowTransmission: false,
    transmissionTouched: false,
  };
}

/**
 * 表单基线。已绑定连接的伙伴取用途与所引用连接的当前版本；尚未绑定（含历史
 * 内联端点）的伙伴从空目标开始，发送许可不沿用内联配置——连接用途的许可只能
 * 由本次显式绑定给出。
 */
export function usageFormFromSnapshot(
  usage: ChatUsageView | null,
  connections: readonly ConnectionView[],
  transmissionAllowed: boolean,
  persona: string | null,
): ChatUsageFormState {
  const blank = emptyUsageForm(persona);
  if (usage === null || usage.source !== 'connection' || usage.connectionId === null) {
    return blank;
  }
  const connection = connections.find((item) => item.id === usage.connectionId);
  return {
    connectionId: usage.connectionId,
    expectedConnectionVersion: connection?.version ?? 0,
    connectionTouched: false,
    model: usage.model,
    parameters: usageParameterDrafts(usage.parameters),
    persona: persona ?? '',
    allowTransmission: transmissionAllowed,
    transmissionTouched: false,
  };
}

const NUMBER_LITERAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
/** 与线格式一致的十进制整数：没有小数点、正号或前导零，符号只在负数前。 */
const INTEGER_LITERAL = /^(?:0|-?[1-9]\d*)$/;

/**
 * 把一条参数的编辑状态转成线格式。未启用表示不提交该参数；已启用但填错时
 * 返回可读问题，不静默丢弃也不替换成默认值。整数保持十进制字符串，范围
 * （含超出 JavaScript 安全整数的种子）交给与运行层一致的判定。
 */
export function parameterViewOf(
  draft: ParameterDraft,
): { ok: true; view: ParameterView | null } | { ok: false; message: string } {
  if (!draft.enabled) return { ok: true, view: null };
  const spec = USAGE_PARAMETERS.find((item) => item.name === draft.name);
  if (spec === undefined) return { ok: false, message: `不支持的参数：${draft.name}。` };
  const text = draft.text.trim();
  if (text.length === 0) return { ok: false, message: `请填写${spec.label}，或关闭该参数。` };
  let view: ParameterView;
  if (spec.kind === 'number') {
    if (!NUMBER_LITERAL.test(text) || !Number.isFinite(Number(text))) {
      return { ok: false, message: `${spec.label} 需要一个数字。` };
    }
    view = { name: spec.name, kind: 'number', value: Number(text) };
  } else if (spec.kind === 'integer') {
    if (!INTEGER_LITERAL.test(text)) {
      return { ok: false, message: `${spec.label} 需要一个不带小数点和前导零的整数。` };
    }
    view = { name: spec.name, kind: 'integer', value: text };
  } else {
    view = { name: spec.name, kind: 'text', value: draft.text };
  }
  const problem = usageParameterProblem(view);
  return problem === null ? { ok: true, view } : { ok: false, message: problem };
}

/** 全部已启用参数的线格式；任何一条有问题都整体拒绝。 */
export function usageParametersOf(
  drafts: readonly ParameterDraft[],
): { ok: true; parameters: ParameterView[] } | { ok: false; message: string } {
  const parameters: ParameterView[] = [];
  for (const draft of drafts) {
    const converted = parameterViewOf(draft);
    if (!converted.ok) return converted;
    if (converted.view !== null) parameters.push(converted.view);
  }
  return { ok: true, parameters };
}

function sameParameters(a: readonly ParameterDraft[], b: readonly ParameterDraft[]): boolean {
  return USAGE_PARAMETERS.every((_, index) => {
    const left = parameterViewOf(a[index] ?? { name: '', enabled: false, text: '' });
    const right = parameterViewOf(b[index] ?? { name: '', enabled: false, text: '' });
    // 填错的草稿无法比较，按已修改处理，避免把无效输入当成已保存的基线。
    if (!left.ok || !right.ok) return false;
    const x = left.view;
    const y = right.view;
    if (x === null || y === null) return x === y;
    return x.kind === y.kind && x.value === y.value;
  });
}

/** 与基线比较：目标连接、模型、参数、人设或许可任一不同都算未保存编辑。 */
export function usageFormDirty(form: ChatUsageFormState, baseline: ChatUsageFormState): boolean {
  return (
    form.connectionId !== baseline.connectionId ||
    form.model.trim() !== baseline.model.trim() ||
    form.persona !== baseline.persona ||
    form.allowTransmission !== baseline.allowTransmission ||
    !sameParameters(form.parameters, baseline.parameters)
  );
}

/** 所选连接相对当前目录的状态；版本以选中时捕获的值为准。 */
export type UsageConnectionState =
  | { kind: 'none' }
  | { kind: 'missing' }
  | { kind: 'stale'; current: ConnectionView }
  | { kind: 'current'; connection: ConnectionView };

export function usageConnectionState(
  form: ChatUsageFormState,
  connections: readonly ConnectionView[],
): UsageConnectionState {
  if (form.connectionId === USAGE_TARGET_UNSELECTED) return { kind: 'none' };
  const current = connections.find((item) => item.id === form.connectionId);
  if (current === undefined) return { kind: 'missing' };
  if (current.version !== form.expectedConnectionVersion) return { kind: 'stale', current };
  return { kind: 'current', connection: current };
}

/**
 * 表单是否保留着一次已被目录更新的显式选择。为 true 时表单不跟随新基线：
 * 用户选中的是旧版本的连接，改址后的连接不能借这份表单取得发送许可。
 */
export function usageSelectionHeld(
  form: ChatUsageFormState,
  connections: readonly ConnectionView[],
): boolean {
  return form.connectionTouched && usageConnectionState(form, connections).kind === 'stale';
}

/**
 * 一次连接测试实际探测的用途。宿主结论只带连接、版本与模型，不带参数，也不记
 * 得是哪份草稿发起：回执属于哪一份用途，只能按派发时记下的这份内容核对。
 */
export interface ProbedUsage {
  connectionId: string;
  connectionVersion: number;
  model: string;
  parameters: ParameterView[];
}

/** 草稿在测试之后改过时保留的「上一次测试」：结论加上测试时的连接、模型与参数。 */
export interface UsagePreviousTest {
  view: ConnectionTestView;
  connectionName: string;
  model: string;
  parameters: ParameterView[];
}

/** 两份用途是否就是同一份：连接版本与模型相同，参数按名称逐一比较（名称唯一，不依赖顺序）。 */
export function sameProbedUsage(a: ProbedUsage, b: ProbedUsage): boolean {
  if (
    a.connectionId !== b.connectionId ||
    a.connectionVersion !== b.connectionVersion ||
    a.model !== b.model ||
    a.parameters.length !== b.parameters.length
  ) {
    return false;
  }
  return a.parameters.every((left) => {
    const right = b.parameters.find((item) => item.name === left.name);
    return right !== undefined && right.kind === left.kind && right.value === left.value;
  });
}

/** 结论就是这次探测的回执时返回它：连接、版本与模型一致，且该连接版本仍在目录中。 */
export function probedUsageReceipt(
  probed: ProbedUsage,
  view: ConnectionTestView | null,
  connections: readonly ConnectionView[],
): ConnectionTestView | null {
  if (
    view === null ||
    view.connectionId !== probed.connectionId ||
    view.connectionVersion !== probed.connectionVersion ||
    view.model !== probed.model
  ) {
    return null;
  }
  return connections.some(
    (connection) => connection.id === view.connectionId && connection.version === view.connectionVersion,
  )
    ? view
    : null;
}

/** 表单此刻的内容是否就是被探测的那份用途；填错、无法比较的草稿按不对应处理。 */
export function usageFormIsProbed(form: ChatUsageFormState, probed: ProbedUsage): boolean {
  const parameters = usageParametersOf(form.parameters);
  if (!parameters.ok) return false;
  return sameProbedUsage(
    {
      connectionId: form.connectionId,
      connectionVersion: form.expectedConnectionVersion,
      model: form.model.trim(),
      parameters: parameters.parameters,
    },
    probed,
  );
}

/**
 * 构造绑定命令。`expectedConnectionVersion` 取表单在选中那一刻捕获的值，
 * 不在这里重新读取目录——否则旧表单会借改址后的连接取得许可。
 */
export function buildBindChatUsageCommand(form: ChatUsageFormState): UsageCommandBuild {
  if (!isSafeBuddyId(form.connectionId)) return { ok: false, message: '请先选择一条连接。' };
  if (!Number.isSafeInteger(form.expectedConnectionVersion) || form.expectedConnectionVersion < 1) {
    return { ok: false, message: '所选连接的版本不可用，请重新选择连接。' };
  }
  const model = form.model.trim();
  if (!isSafeModelName(model)) {
    return { ok: false, message: '请填写模型名称（最多 128 个字符，且不含控制字符）。' };
  }
  const parameters = usageParametersOf(form.parameters);
  if (!parameters.ok) return parameters;
  const personaProblem = buddyPersonaProblem(form.persona);
  if (personaProblem !== null) return { ok: false, message: personaProblem };
  return {
    ok: true,
    command: bindChatUsageCommand({
      connectionId: form.connectionId,
      expectedConnectionVersion: form.expectedConnectionVersion,
      model,
      parameters: parameters.parameters,
      persona: form.persona,
      allowTransmission: form.allowTransmission,
    }),
  };
}

/**
 * 目标（连接或模型）相对已绑定值变化后，旧发送许可不能自动沿用：与内联
 * 配置同一条规则，用户必须主动重新勾选。
 */
export function usageTransmissionResetNeeded(
  form: ChatUsageFormState,
  baseline: ChatUsageFormState,
): boolean {
  if (form.transmissionTouched || !form.allowTransmission || !baseline.allowTransmission) {
    return false;
  }
  return (
    form.connectionId !== baseline.connectionId || form.model.trim() !== baseline.model.trim()
  );
}
