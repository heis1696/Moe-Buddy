/**
 * 创作工作台的纯草稿模型与编辑命令：两类画布（动画编排 / 素材生成）、节点库、
 * 端口规则、有界历史与容量上限。本模块保持零依赖、不感知 Vue Flow 或 Tauri；
 * 所有界面编辑都必须经过 `WorkbenchEditor.apply` 的显式命令，画布库只做呈现。
 *
 * 边界：这里只维护本次运行的界面草稿；端口与条件检查只是草稿级结构检查，
 * 不冒充 Rust 动画定义（A0/A1）校验或真实生成已验收。动画控制流按 A0 保留
 * 时序循环：flow 端口允许自环与多入边；数据端口仍保持单输入、禁自环。
 * 完整运行校验（入口/端点/可达性/即时环）仍待接入。执行、保存、导出、播放
 * 均不在本模块内产生任何结果。
 */

export type WorkbenchCanvasKind = 'animation' | 'generation';

export const WORKBENCH_CANVAS_LABELS: Readonly<Record<WorkbenchCanvasKind, string>> = {
  animation: '动画编排',
  generation: '素材生成',
};

export type WorkbenchPortKind =
  | 'flow'
  | 'prompt'
  | 'anchor'
  | 'config'
  | 'image'
  | 'video'
  | 'frames'
  | 'report'
  | 'candidates';

export const WORKBENCH_PORT_KIND_LABELS: Readonly<Record<WorkbenchPortKind, string>> = {
  flow: '时序',
  prompt: '提示词',
  anchor: '锚点',
  config: '连接配置',
  image: '图片',
  video: '视频',
  frames: '帧序列',
  report: '检查报告',
  candidates: '候选',
};

export type WorkbenchNodeType =
  | 'anim_clip'
  | 'anim_finish'
  | 'gen_prompt'
  | 'gen_anchor'
  | 'gen_model_connection'
  | 'gen_image'
  | 'gen_video'
  | 'gen_remove_bg'
  | 'gen_frame_slice'
  | 'gen_video_frames'
  | 'gen_fit'
  | 'gen_qc'
  | 'gen_candidate'
  | 'gen_output'
  | 'gen_rule_composite';

export type WorkbenchParamValue = string | number | boolean;

export interface WorkbenchParamSpec {
  key: string;
  label: string;
  /** 属性面板的参数分组；规则复合节点按旧版功能分组。 */
  group: string;
  kind: 'text' | 'number' | 'boolean' | 'select';
  default: WorkbenchParamValue;
  /** text 的最大字符数。 */
  maxLength?: number;
  /** number 的闭区间与固定步进；必须是安全整数。 */
  min?: number;
  max?: number;
  step?: number;
  options?: readonly string[];
  /** 本版禁用采集的敏感字段（API Key 等）；只展示待接入说明，不接受输入。 */
  pending?: string;
  hint?: string;
}

export interface WorkbenchPortSpec {
  id: string;
  label: string;
  kind: WorkbenchPortKind;
  direction: 'in' | 'out';
}

export interface WorkbenchNodeSpec {
  type: WorkbenchNodeType;
  label: string;
  canvas: WorkbenchCanvasKind;
  category: string;
  summary: string;
  ports: readonly WorkbenchPortSpec[];
  params: readonly WorkbenchParamSpec[];
}

/** 触发/参数名草稿上限；A1 正式 ID 规则（ASCII、128 字节）校验待接入。 */
const ANIMATION_NAME_MAX = 128;
const CLIP_REF_MAX = 120;
const PROMPT_MAX = 2000;
const NAME_MAX = 80;
const ENDPOINT_MAX = 300;
const NOTE_MAX = 200;

const noteParam: WorkbenchParamSpec = {
  key: 'note',
  label: '备注',
  group: '说明',
  kind: 'text',
  default: '',
  maxLength: NOTE_MAX,
};

export const WORKBENCH_NODE_SPECS: Readonly<Record<WorkbenchNodeType, WorkbenchNodeSpec>> = {
  anim_clip: {
    type: 'anim_clip',
    label: '动画片段',
    canvas: 'animation',
    category: '播放',
    summary: '引用一个动画 Clip 的播放节点；表达单次/循环。优先级与抢占策略属于动作配置。',
    ports: [
      { id: 'in', label: '入', kind: 'flow', direction: 'in' },
      { id: 'out', label: '出', kind: 'flow', direction: 'out' },
    ],
    params: [
      { key: 'clipRef', label: 'Clip 引用', group: '引用', kind: 'text', default: '', maxLength: CLIP_REF_MAX, hint: '素材包中的 Clip 名称草稿；未加载真实素材。' },
      { key: 'playMode', label: '播放方式', group: '引用', kind: 'select', default: '单次', options: ['单次', '循环'], hint: '「片段完成」条件只能从单次片段发出；「循环边界」只能从循环片段发出。' },
      noteParam,
    ],
  },
  anim_finish: {
    type: 'anim_finish',
    label: '完成终点',
    canvas: 'animation',
    category: '时序',
    summary: '显式 Finish 终点；转换到这里表示动作正常完成。',
    ports: [{ id: 'in', label: '入', kind: 'flow', direction: 'in' }],
    params: [noteParam],
  },
  gen_prompt: {
    type: 'gen_prompt',
    label: '提示词',
    canvas: 'generation',
    category: '输入',
    summary: '生成的文字提示草稿。',
    ports: [{ id: 'out', label: '提示词', kind: 'prompt', direction: 'out' }],
    params: [
      { key: 'text', label: '提示词', group: '内容', kind: 'text', default: '', maxLength: PROMPT_MAX },
      noteParam,
    ],
  },
  gen_anchor: {
    type: 'gen_anchor',
    label: '参考图 / 角色锚点',
    canvas: 'generation',
    category: '输入',
    summary: '参考图或角色一致性锚点的引用草稿。',
    ports: [{ id: 'out', label: '锚点', kind: 'anchor', direction: 'out' }],
    params: [
      { key: 'anchorRef', label: '锚点引用', group: '引用', kind: 'text', default: '', maxLength: CLIP_REF_MAX, hint: '界面草稿；不读取真实素材或聊天档案。' },
      noteParam,
    ],
  },
  gen_model_connection: {
    type: 'gen_model_connection',
    label: '模型连接',
    canvas: 'generation',
    category: '配置',
    summary: '端点、模型名与适用参数的界面草稿；不采集 API Key，不验证连通。',
    ports: [{ id: 'out', label: '连接配置', kind: 'config', direction: 'out' }],
    params: [
      { key: 'connectionName', label: '连接名称', group: '连接', kind: 'text', default: '', maxLength: NAME_MAX },
      { key: 'endpoint', label: '端点', group: '连接', kind: 'text', default: '', maxLength: ENDPOINT_MAX, hint: '仅界面草稿；本版不发起任何网络请求。' },
      { key: 'modelName', label: '模型名', group: '连接', kind: 'text', default: '', maxLength: NAME_MAX, hint: '只显示草稿，不表示已发现模型。' },
      { key: 'appliesTo', label: '适用生成', group: '连接', kind: 'select', default: '图像生成', options: ['图像生成', '视频生成'] },
      { key: 'apiKey', label: 'API Key', group: '连接', kind: 'text', default: '', pending: '本版不采集 API Key；密钥管理待接入。' },
      { key: 'paramsNote', label: '适用生成参数', group: '连接', kind: 'text', default: '', maxLength: NOTE_MAX, hint: '记录该连接适用的生成参数说明。' },
    ],
  },
  gen_image: {
    type: 'gen_image',
    label: '图像生成',
    canvas: 'generation',
    category: '生成',
    summary: '提示词/锚点输入、图像输出的生成节点；执行待接入。',
    ports: [
      { id: 'prompt', label: '提示词', kind: 'prompt', direction: 'in' },
      { id: 'anchor', label: '锚点', kind: 'anchor', direction: 'in' },
      { id: 'config', label: '连接配置', kind: 'config', direction: 'in' },
      { id: 'out', label: '图片', kind: 'image', direction: 'out' },
    ],
    params: [
      { key: 'sizeSpec', label: '尺寸', group: '参数', kind: 'text', default: '1024x1024', maxLength: 40 },
      { key: 'count', label: '生成张数', group: '参数', kind: 'number', default: 1, min: 1, max: 8 },
      noteParam,
    ],
  },
  gen_video: {
    type: 'gen_video',
    label: '视频生成',
    canvas: 'generation',
    category: '生成',
    summary: '支持参考锚点与首末帧草稿的视频生成节点；执行待接入。',
    ports: [
      { id: 'prompt', label: '提示词', kind: 'prompt', direction: 'in' },
      { id: 'anchor', label: '锚点', kind: 'anchor', direction: 'in' },
      { id: 'config', label: '连接配置', kind: 'config', direction: 'in' },
      { id: 'firstFrame', label: '首帧参考', kind: 'image', direction: 'in' },
      { id: 'out', label: '视频', kind: 'video', direction: 'out' },
    ],
    params: [
      { key: 'sizeSpec', label: '尺寸', group: '参数', kind: 'text', default: '1024x1024', maxLength: 40 },
      { key: 'durationMs', label: '时长（毫秒）', group: '参数', kind: 'number', default: 2000, min: 500, max: 30000, step: 100 },
      noteParam,
    ],
  },
  gen_remove_bg: {
    type: 'gen_remove_bg',
    label: '去背',
    canvas: 'generation',
    category: '处理',
    summary: '图片到透明图片的色度键去背草稿；执行待接入。',
    ports: [
      { id: 'image', label: '图片', kind: 'image', direction: 'in' },
      { id: 'out', label: '透明图片', kind: 'image', direction: 'out' },
    ],
    params: [
      { key: 'tolerance', label: '色度容差', group: '参数', kind: 'number', default: 24, min: 0, max: 100 },
      noteParam,
    ],
  },
  gen_frame_slice: {
    type: 'gen_frame_slice',
    label: '切帧',
    canvas: 'generation',
    category: '处理',
    summary: '按网格把图片切成帧序列；执行待接入。',
    ports: [
      { id: 'image', label: '图片', kind: 'image', direction: 'in' },
      { id: 'out', label: '帧序列', kind: 'frames', direction: 'out' },
    ],
    params: [
      { key: 'cols', label: '列数', group: '网格', kind: 'number', default: 4, min: 1, max: 32 },
      { key: 'rows', label: '行数', group: '网格', kind: 'number', default: 1, min: 1, max: 32 },
      noteParam,
    ],
  },
  gen_video_frames: {
    type: 'gen_video_frames',
    label: '视频抽帧',
    canvas: 'generation',
    category: '处理',
    summary: '视频到帧序列的抽帧草稿；不引入 ffmpeg 等执行工具。',
    ports: [
      { id: 'video', label: '视频', kind: 'video', direction: 'in' },
      { id: 'out', label: '帧序列', kind: 'frames', direction: 'out' },
    ],
    params: [
      { key: 'fps', label: '采样帧率', group: '参数', kind: 'number', default: 12, min: 1, max: 60 },
      { key: 'searchLoop', label: '循环窗搜索', group: '参数', kind: 'boolean', default: false, hint: '旧版循环缝搜索的表达；执行待接入。' },
      noteParam,
    ],
  },
  gen_fit: {
    type: 'gen_fit',
    label: '尺寸落位',
    canvas: 'generation',
    category: '处理',
    summary: '帧序列长边 contain、留白与锚点归一；执行待接入。',
    ports: [
      { id: 'frames', label: '帧序列', kind: 'frames', direction: 'in' },
      { id: 'out', label: '帧序列', kind: 'frames', direction: 'out' },
    ],
    params: [
      { key: 'longEdge', label: '长边', group: '参数', kind: 'number', default: 512, min: 64, max: 4096 },
      { key: 'padding', label: '留白', group: '参数', kind: 'number', default: 8, min: 0, max: 256 },
      { key: 'anchorPoint', label: '锚点落位', group: '参数', kind: 'select', default: '底部居中', options: ['中心', '底部居中', '脚底对齐'] },
      noteParam,
    ],
  },
  gen_qc: {
    type: 'gen_qc',
    label: '质量检查',
    canvas: 'generation',
    category: '检查',
    summary: '重复帧、相邻帧差、循环缝、空帧/碰边与主体一致性的检查草稿；执行待接入。',
    ports: [
      { id: 'frames', label: '帧序列', kind: 'frames', direction: 'in' },
      { id: 'anchor', label: '锚点', kind: 'anchor', direction: 'in' },
      { id: 'outFrames', label: '候选帧', kind: 'frames', direction: 'out' },
      { id: 'outReport', label: '检查报告', kind: 'report', direction: 'out' },
    ],
    params: [
      { key: 'checkDuplicate', label: '重复帧', group: '检查项', kind: 'boolean', default: true },
      { key: 'checkNeighborDiff', label: '相邻帧差', group: '检查项', kind: 'boolean', default: true },
      { key: 'checkLoopSeam', label: '循环缝', group: '检查项', kind: 'boolean', default: true },
      { key: 'checkEmptyOrEdge', label: '空帧 / 碰边', group: '检查项', kind: 'boolean', default: true },
      { key: 'checkAnchor', label: '主体一致性', group: '检查项', kind: 'boolean', default: true },
      { key: 'threshold', label: '报告阈值', group: '阈值', kind: 'number', default: 50, min: 0, max: 100 },
      noteParam,
    ],
  },
  gen_candidate: {
    type: 'gen_candidate',
    label: '候选预览',
    canvas: 'generation',
    category: '候选',
    summary: '候选与检查报告的预览占位；真实预览待接入。',
    ports: [
      { id: 'frames', label: '候选帧', kind: 'frames', direction: 'in' },
      { id: 'report', label: '检查报告', kind: 'report', direction: 'in' },
      { id: 'out', label: '候选', kind: 'candidates', direction: 'out' },
    ],
    params: [noteParam],
  },
  gen_output: {
    type: 'gen_output',
    label: '输出',
    canvas: 'generation',
    category: '候选',
    summary: '素材输出占位；保存与发布功能尚未开放，不产生结果。',
    ports: [{ id: 'candidates', label: '候选', kind: 'candidates', direction: 'in' }],
    params: [noteParam],
  },
  gen_rule_composite: {
    type: 'gen_rule_composite',
    label: '角色动作生成规则',
    canvas: 'generation',
    category: '规则',
    summary: '旧版生成规则的复合配置节点；不执行旧代码，未来可编译为受信节点链。',
    ports: [
      { id: 'prompt', label: '提示词', kind: 'prompt', direction: 'in' },
      { id: 'anchor', label: '锚点', kind: 'anchor', direction: 'in' },
      { id: 'config', label: '连接配置', kind: 'config', direction: 'in' },
      { id: 'outImage', label: '图片', kind: 'image', direction: 'out' },
      { id: 'outReport', label: '检查报告', kind: 'report', direction: 'out' },
    ],
    params: [
      { key: 'anchorConsistency', label: '锚点一致性', group: '锚点一致性', kind: 'boolean', default: true },
      { key: 'bgColor', label: '背景色', group: '背景色', kind: 'text', default: '#FFFFFF', maxLength: 20 },
      { key: 'bgTolerance', label: '背景容差', group: '背景色', kind: 'number', default: 24, min: 0, max: 100 },
      { key: 'cols', label: '列数', group: '网格 / 相位', kind: 'number', default: 4, min: 1, max: 32 },
      { key: 'rows', label: '行数', group: '网格 / 相位', kind: 'number', default: 1, min: 1, max: 32 },
      { key: 'phaseMs', label: '相位（毫秒）', group: '网格 / 相位', kind: 'number', default: 0, min: 0, max: 2000 },
      { key: 'longEdge', label: '长边', group: '尺寸留白', kind: 'number', default: 512, min: 64, max: 4096 },
      { key: 'padding', label: '留白', group: '尺寸留白', kind: 'number', default: 8, min: 0, max: 256 },
      { key: 'qcEnabled', label: '启用 QC', group: 'QC', kind: 'boolean', default: true },
      { key: 'qcThreshold', label: 'QC 阈值', group: 'QC', kind: 'number', default: 50, min: 0, max: 100 },
      noteParam,
    ],
  },
};

/** 节点库顺序：按画布与分类分组展示。 */
export const WORKBENCH_NODE_LIBRARY: readonly WorkbenchNodeType[] = [
  'anim_clip',
  'anim_finish',
  'gen_prompt',
  'gen_anchor',
  'gen_image',
  'gen_video',
  'gen_remove_bg',
  'gen_frame_slice',
  'gen_video_frames',
  'gen_fit',
  'gen_qc',
  'gen_candidate',
  'gen_output',
  'gen_model_connection',
  'gen_rule_composite',
];

export function workbenchNodesOfCanvas(canvas: WorkbenchCanvasKind): WorkbenchNodeType[] {
  return WORKBENCH_NODE_LIBRARY.filter((type) => WORKBENCH_NODE_SPECS[type].canvas === canvas);
}

/** 明确标为示例的起手/循环/收尾模板；只插入草稿，不表示已加载素材或真实播放。 */
export interface WorkbenchTemplateSpec {
  id: 'anim_lifecycle_example';
  label: string;
  canvas: WorkbenchCanvasKind;
  summary: string;
}

export const WORKBENCH_TEMPLATES: readonly WorkbenchTemplateSpec[] = [
  {
    id: 'anim_lifecycle_example',
    label: '示例模板：起手 / 循环 / 收尾',
    canvas: 'animation',
    summary: '起手（单次）→ 循环；收尾 → 完成终点；动作入口与收尾入口自动设置。Clip 引用为示例，未加载真实素材。',
  },
];

const EXAMPLE_PREFIX = '示例：';

export const WORKBENCH_NODE_LIMIT = 128;
export const WORKBENCH_EDGE_LIMIT = 512;
export const WORKBENCH_HISTORY_LIMIT = 64;
export const WORKBENCH_POSITION_LIMIT = 100000;
/** 复制节点相对源节点的偏移量。 */
const DUPLICATE_OFFSET = 36;

export interface WorkbenchNode {
  id: string;
  type: WorkbenchNodeType;
  x: number;
  y: number;
  params: Record<string, WorkbenchParamValue>;
}

/** A0 条件：片段完成 / 循环边界 / 布尔参数相等 / 命名触发。 */
export type WorkbenchEdgeConditionKind = 'completed' | 'loop_boundary' | 'boolean_param' | 'named_trigger';

export const WORKBENCH_CONDITION_LABELS: Readonly<Record<WorkbenchEdgeConditionKind, string>> = {
  completed: '片段完成',
  loop_boundary: '循环边界',
  boolean_param: '布尔参数',
  named_trigger: '命名触发',
};

/**
 * 时序边条件草稿；字段形状对齐 Rust `EdgeCondition`：布尔参数带显式比较值，
 * 片段完成/循环边界不携带名称或比较值，命名触发只带触发名。
 */
export type WorkbenchEdgeCondition =
  | { kind: 'completed' }
  | { kind: 'loop_boundary' }
  | { kind: 'boolean_param'; name: string; value: boolean }
  | { kind: 'named_trigger'; name: string };

/** 结构相等比较（名称已按编辑器规则收敛后比较）；null 只与 null 相等。 */
export function workbenchSameCondition(
  a: WorkbenchEdgeCondition | null,
  b: WorkbenchEdgeCondition | null,
): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'boolean_param' && b.kind === 'boolean_param') {
    return a.name === b.name && a.value === b.value;
  }
  if (a.kind === 'named_trigger' && b.kind === 'named_trigger') {
    return a.name === b.name;
  }
  return true;
}

export interface WorkbenchEdge {
  id: string;
  fromNodeId: string;
  fromPortId: string;
  toNodeId: string;
  toPortId: string;
  /** 时序边的条件草稿；数据边固定为 null。 */
  condition: WorkbenchEdgeCondition | null;
  /** 时序边的候选优先级（降序胜出）；数据边固定为 0。 */
  priority: number;
}

export interface WorkbenchCanvasDraft {
  nodes: WorkbenchNode[];
  edges: WorkbenchEdge[];
}

/** A0 动作级配置：名称、优先级、抢占策略、入口与可选收尾入口。 */
export type WorkbenchPreemptStrategy = 'immediate' | 'after_exit';

export const WORKBENCH_PREEMPT_LABELS: Readonly<Record<WorkbenchPreemptStrategy, string>> = {
  immediate: '立即抢占',
  after_exit: '等待正常退出',
};

export interface WorkbenchActionConfig {
  readonly name: string;
  readonly priority: number;
  readonly preemptStrategy: WorkbenchPreemptStrategy;
  readonly entryNodeId: string | null;
  readonly finalEntryNodeId: string | null;
}

export interface WorkbenchActionPatch {
  name?: string;
  priority?: number;
  preemptStrategy?: WorkbenchPreemptStrategy;
  entryNodeId?: string | null;
  finalEntryNodeId?: string | null;
}

export function emptyActionConfig(): WorkbenchActionConfig {
  return { name: '', priority: 0, preemptStrategy: 'after_exit', entryNodeId: null, finalEntryNodeId: null };
}

export interface WorkbenchDocument {
  animation: WorkbenchCanvasDraft;
  generation: WorkbenchCanvasDraft;
  /** 动作级配置属于动画编排画布；生成画布没有动作概念。 */
  animationAction: WorkbenchActionConfig;
}

export function emptyWorkbenchDocument(): WorkbenchDocument {
  return {
    animation: { nodes: [], edges: [] },
    generation: { nodes: [], edges: [] },
    animationAction: emptyActionConfig(),
  };
}

/** 只读快照：草稿访问器只暴露这些类型，调用方无法改到编辑器内部状态。 */
export type WorkbenchNodeSnapshot = {
  readonly id: string;
  readonly type: WorkbenchNodeType;
  readonly x: number;
  readonly y: number;
  readonly params: Readonly<Record<string, WorkbenchParamValue>>;
};

export type WorkbenchEdgeSnapshot = {
  readonly id: string;
  readonly fromNodeId: string;
  readonly fromPortId: string;
  readonly toNodeId: string;
  readonly toPortId: string;
  readonly condition: WorkbenchEdgeCondition | null;
  readonly priority: number;
};

export interface WorkbenchCanvasSnapshot {
  readonly nodes: readonly WorkbenchNodeSnapshot[];
  readonly edges: readonly WorkbenchEdgeSnapshot[];
}

export interface WorkbenchDocumentSnapshot {
  readonly animation: WorkbenchCanvasSnapshot;
  readonly generation: WorkbenchCanvasSnapshot;
  readonly animationAction: WorkbenchActionConfig;
}

export type WorkbenchEditCommand =
  | { type: 'add_node'; canvas: WorkbenchCanvasKind; nodeType: WorkbenchNodeType; x: number; y: number }
  | { type: 'move_node'; canvas: WorkbenchCanvasKind; nodeId: string; x: number; y: number }
  | { type: 'set_param'; canvas: WorkbenchCanvasKind; nodeId: string; paramKey: string; value: WorkbenchParamValue }
  | {
      type: 'connect';
      canvas: WorkbenchCanvasKind;
      fromNodeId: string;
      fromPortId: string;
      toNodeId: string;
      toPortId: string;
      /** 时序边的条件与优先级；数据连线省略（null/0）。 */
      condition?: WorkbenchEdgeCondition | null;
      priority?: number;
    }
  | {
      type: 'set_edge_draft';
      canvas: WorkbenchCanvasKind;
      edgeId: string;
      condition: WorkbenchEdgeCondition | null;
      priority: number;
    }
  | {
      type: 'delete_selection';
      canvas: WorkbenchCanvasKind;
      nodeIds: readonly string[];
      edgeIds: readonly string[];
    }
  | { type: 'duplicate_nodes'; canvas: WorkbenchCanvasKind; nodeIds: readonly string[] }
  | { type: 'insert_template'; canvas: WorkbenchCanvasKind; template: WorkbenchTemplateSpec['id'] }
  | { type: 'set_action_config'; canvas: WorkbenchCanvasKind; patch: WorkbenchActionPatch }
  | { type: 'clear_canvas'; canvas: WorkbenchCanvasKind };

export type WorkbenchEditOutcome = { ok: true } | { ok: false; problem: string };

/** 编辑闸门：pending_begin 之外的锁定都是保守状态，只能由宿主确认的证据解除。 */
export type WorkbenchEditLock = 'pending_begin' | 'confirming' | 'unconfirmed' | 'resetting';

const LOCK_PROBLEMS: Readonly<Record<WorkbenchEditLock, string>> = {
  pending_begin: '首次编辑尚未确认，编辑暂被锁定。',
  confirming: '正在确认开始编辑，请稍候。',
  unconfirmed: '上一次操作结果未确认，编辑暂时锁定；请重新读取工作台状态。',
  resetting: '正在清空本次编辑，画布暂不可编辑。',
};

export function workbenchLockProblem(lock: WorkbenchEditLock): string {
  return LOCK_PROBLEMS[lock];
}

export function workbenchParamValueProblem(spec: WorkbenchParamSpec, value: WorkbenchParamValue): string | null {
  if (spec.pending !== undefined) {
    return `「${spec.label}」${spec.pending}`;
  }
  if (spec.kind === 'text') {
    if (typeof value !== 'string') return `「${spec.label}」必须是文本。`;
    if (value.length > (spec.maxLength ?? NAME_MAX)) {
      return `「${spec.label}」最长 ${spec.maxLength ?? NAME_MAX} 个字符。`;
    }
    return null;
  }
  if (spec.kind === 'number') {
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
      return `「${spec.label}」必须是整数。`;
    }
    const min = spec.min ?? 0;
    const max = spec.max ?? Number.MAX_SAFE_INTEGER;
    if (value < min || value > max) return `「${spec.label}」需在 ${min} 到 ${max} 之间。`;
    return null;
  }
  if (spec.kind === 'boolean') {
    return typeof value === 'boolean' ? null : `「${spec.label}」必须是开关值。`;
  }
  if (spec.options !== undefined && !spec.options.includes(String(value))) {
    return `「${spec.label}」只能选择 ${spec.options.join(' / ')}。`;
  }
  return typeof value === 'string' ? null : `「${spec.label}」必须是可选项。`;
}

/** 时序边条件草稿的结构检查；A1 完整定义校验仍待接入。 */
export function workbenchEdgeConditionProblem(condition: WorkbenchEdgeCondition | null): string | null {
  if (condition === null) return '时序连线需要选择一个条件。';
  if (condition.kind === 'boolean_param') {
    const name = condition.name.trim();
    if (name.length === 0) return '「布尔参数」条件需要填写参数名。';
    if (name.length > ANIMATION_NAME_MAX) return `参数名最长 ${ANIMATION_NAME_MAX} 个字符。`;
    if (typeof condition.value !== 'boolean') return '「布尔参数」条件需要显式的 true/false 比较值。';
    return null;
  }
  if (condition.kind === 'named_trigger') {
    const name = condition.name.trim();
    if (name.length === 0) return '「命名触发」条件需要填写触发名。';
    if (name.length > ANIMATION_NAME_MAX) return `触发名最长 ${ANIMATION_NAME_MAX} 个字符。`;
    return null;
  }
  return null;
}

/** 校验通过后的收敛：名称去空白；完成/循环边界不带名称或比较值。 */
function normalizeCondition(condition: WorkbenchEdgeCondition): WorkbenchEdgeCondition {
  switch (condition.kind) {
    case 'completed':
      return { kind: 'completed' };
    case 'loop_boundary':
      return { kind: 'loop_boundary' };
    case 'boolean_param':
      return { kind: 'boolean_param', name: condition.name.trim(), value: condition.value };
    case 'named_trigger':
      return { kind: 'named_trigger', name: condition.name.trim() };
  }
}

interface WorkbenchEditorOptions {
  nodeLimit?: number;
  edgeLimit?: number;
  historyLimit?: number;
}

/** 节点状态徽标：只描述草稿状态与待接入事实，不伪称已执行或已连通。 */
export function workbenchNodeBadge(
  node: WorkbenchNodeSnapshot,
  canvas: WorkbenchCanvasSnapshot,
): { text: string; tone: 'draft' | 'example' | 'pending' } {
  const param = (key: string): WorkbenchParamValue => node.params[key];
  const text = (key: string): string => (typeof param(key) === 'string' ? (param(key) as string) : '');
  switch (node.type) {
    case 'anim_finish':
      return { text: '显式完成终点', tone: 'draft' };
    case 'anim_clip': {
      const ref = text('clipRef');
      if (ref.length === 0) return { text: '未引用 Clip', tone: 'draft' };
      if (ref.startsWith(EXAMPLE_PREFIX)) return { text: '示例引用 · 播放待接入', tone: 'example' };
      return { text: '引用草稿 · 播放待接入', tone: 'pending' };
    }
    case 'gen_prompt':
      return text('text').length === 0
        ? { text: '提示词待填写', tone: 'draft' }
        : { text: '提示词草稿', tone: 'draft' };
    case 'gen_anchor':
      return text('anchorRef').length === 0
        ? { text: '锚点待填写', tone: 'draft' }
        : { text: '锚点草稿', tone: 'draft' };
    case 'gen_model_connection':
      return { text: '界面草稿 · 未验证连通', tone: 'pending' };
    case 'gen_image':
    case 'gen_video': {
      const hasConfig = canvas.edges.some(
        (edge) => edge.toNodeId === node.id && edge.toPortId === 'config',
      );
      return hasConfig
        ? { text: '已引用连接草稿 · 生成待接入', tone: 'pending' }
        : { text: '未连接模型配置 · 生成待接入', tone: 'pending' };
    }
    case 'gen_remove_bg':
    case 'gen_frame_slice':
    case 'gen_video_frames':
    case 'gen_fit':
      return { text: '处理待接入', tone: 'pending' };
    case 'gen_qc':
      return { text: '检查待接入', tone: 'pending' };
    case 'gen_candidate':
      return { text: '候选预览待接入', tone: 'pending' };
    case 'gen_output':
      return { text: '保存 / 发布待接入', tone: 'pending' };
    case 'gen_rule_composite':
      return { text: '规则配置 · 不执行旧代码', tone: 'draft' };
  }
}

/** 底部问题区的草稿提醒；允许不完整草稿，这里只提示不阻止。 */
export function workbenchHints(document: WorkbenchDocumentSnapshot): string[] {
  const hints: string[] = [];
  const hintEmpty = (canvas: WorkbenchCanvasKind, key: string, label: string, limit: number): void => {
    const draft = document[canvas];
    const empty = draft.nodes.filter((node) => {
      const value = node.params[key];
      return typeof value === 'string' && value.length === 0;
    }).length;
    if (empty > 0) {
      hints.push(`${WORKBENCH_CANVAS_LABELS[canvas]}：${empty} 个「${label}」内容为空（允许留空，仅提醒）。`.slice(0, limit));
    }
  };
  hintEmpty('animation', 'clipRef', 'Clip 引用', 120);
  hintEmpty('generation', 'text', '提示词', 120);
  if (document.animation.nodes.some((node) => node.type === 'anim_clip') && document.animationAction.entryNodeId === null) {
    hints.push('动画编排：动作入口尚未设置；完整运行校验待接入，当前仅提醒。');
  }
  if (document.generation.nodes.some((node) => node.type === 'gen_image' || node.type === 'gen_video')) {
    const connectedConfigs = new Set(
      document.generation.edges.filter((edge) => edge.toPortId === 'config').map((edge) => edge.toNodeId),
    );
    const missing = document.generation.nodes.filter(
      (node) => (node.type === 'gen_image' || node.type === 'gen_video') && !connectedConfigs.has(node.id),
    ).length;
    if (missing > 0) {
      hints.push(`素材生成：${missing} 个生成节点尚未连接「模型连接」配置（界面草稿）。`);
    }
  }
  return hints.slice(0, 6);
}

/** 明确待接入的能力清单：按钮禁用并逐条说明原因，不出现伪成功。 */
export const WORKBENCH_PENDING_CAPABILITIES: ReadonlyArray<{ key: string; label: string; reason: string }> = [
  { key: 'execute', label: '执行生成 / 素材处理', reason: '真实生成与素材处理执行尚未接线，本版不产生任何结果。' },
  { key: 'preview', label: '动画 / 候选预览', reason: '独立真实预览尚未接线，界面不提供伪预览。' },
  { key: 'validate', label: '动画完整运行校验', reason: '入口、可达性与即时环等完整校验待接入；当前只有草稿级检查。' },
  { key: 'publish', label: '保存 / 导出 / 发布', reason: '项目保存与素材发布功能尚未开放。' },
  { key: 'connection', label: '测试连接 / API Key', reason: '本版不采集 API Key；连接测试待接入。' },
];

function cloneCanvas(draft: WorkbenchCanvasDraft): WorkbenchCanvasDraft {
  return {
    nodes: draft.nodes.map((node) => ({ ...node, params: { ...node.params } })),
    edges: draft.edges.map((edge) => ({ ...edge, condition: edge.condition === null ? null : { ...edge.condition } })),
  };
}

function snapshotCanvas(draft: WorkbenchCanvasDraft): WorkbenchCanvasSnapshot {
  return cloneCanvas(draft);
}

function snapshotDocument(document: WorkbenchDocument): WorkbenchDocumentSnapshot {
  return {
    animation: snapshotCanvas(document.animation),
    generation: snapshotCanvas(document.generation),
    animationAction: { ...document.animationAction },
  };
}

function defaultParams(type: WorkbenchNodeType): Record<string, WorkbenchParamValue> {
  const params: Record<string, WorkbenchParamValue> = {};
  for (const spec of WORKBENCH_NODE_SPECS[type].params) {
    params[spec.key] = spec.default;
  }
  return params;
}

/**
 * 工作台草稿编辑器：唯一可变更两类画布的入口。容量、端口与参数校验都在
 * `apply` 内完成；撤销/重做按画布各自独立且为有界快照栈；清空两个画布只
 * 能经 `resetAfterConfirmedDiscard`（discard 成功回执或证明其已完成的新
 * 版本权威 clean 状态之后）。结果未确认的清空会记录期望版本并保持锁定，
 * 直到对应终态、显式继续编辑或更新版本裁决；草稿访问器只返回只读快照。
 */
export class WorkbenchEditor {
  private readonly nodeLimit: number;
  private readonly edgeLimit: number;
  private readonly historyLimit: number;
  private doc: WorkbenchDocument = emptyWorkbenchDocument();
  private readonly undoStacks: Record<WorkbenchCanvasKind, Array<{ draft: WorkbenchCanvasDraft; action: WorkbenchActionConfig | null }>> = {
    animation: [],
    generation: [],
  };
  private readonly redoStacks: Record<WorkbenchCanvasKind, Array<{ draft: WorkbenchCanvasDraft; action: WorkbenchActionConfig | null }>> = {
    animation: [],
    generation: [],
  };
  private idCounter = 0;
  private lock: WorkbenchEditLock | null = 'pending_begin';
  private docVersion = 0;
  /** 在途或结果未确认的 discard 的期望版本；null 表示没有待裁决的清空。 */
  private unconfirmedDiscardAt: number | null = null;

  constructor(options: WorkbenchEditorOptions = {}) {
    this.nodeLimit = options.nodeLimit ?? WORKBENCH_NODE_LIMIT;
    this.edgeLimit = options.edgeLimit ?? WORKBENCH_EDGE_LIMIT;
    this.historyLimit = options.historyLimit ?? WORKBENCH_HISTORY_LIMIT;
  }

  /** 只读快照：修改返回值不影响编辑器内部草稿。 */
  get document(): WorkbenchDocumentSnapshot {
    return snapshotDocument(this.doc);
  }

  get documentVersion(): number {
    return this.docVersion;
  }

  get editLock(): WorkbenchEditLock | null {
    return this.lock;
  }

  get editUnlocked(): boolean {
    return this.lock === null;
  }

  canUndo(kind: WorkbenchCanvasKind): boolean {
    return this.undoStacks[kind].length > 0;
  }

  canRedo(kind: WorkbenchCanvasKind): boolean {
    return this.redoStacks[kind].length > 0;
  }

  /** 只读快照：修改返回值不影响编辑器内部草稿。 */
  canvas(kind: WorkbenchCanvasKind): WorkbenchCanvasSnapshot {
    return snapshotCanvas(this.doc[kind]);
  }

  /** 只读的动画动作配置快照。 */
  actionConfig(): WorkbenchActionConfig {
    return { ...this.doc.animationAction };
  }

  /** 只读快照：节点与参数都是独立副本，修改返回值不影响文档/版本/历史。 */
  nodeAt(kind: WorkbenchCanvasKind, nodeId: string): WorkbenchNodeSnapshot | null {
    const node = this.doc[kind].nodes.find((item) => item.id === nodeId);
    return node === undefined ? null : { ...node, params: { ...node.params } };
  }

  /** 宿主确认 dirty=true 或 begin_edit 成功回执后解锁。 */
  unlockEditing(): void {
    this.unconfirmedDiscardAt = null;
    this.lock = null;
  }

  lockPendingBeginEdit(): void {
    this.lock = 'pending_begin';
  }

  markConfirming(): void {
    this.lock = 'confirming';
  }

  /** 命令失败或回包不可识别时的保守锁定；只能由新的宿主状态解除。 */
  markUnconfirmed(): void {
    this.lock = 'unconfirmed';
  }

  /** discard 在途期间锁定编辑，防止与清空竞争；记录本次清空的期望版本。 */
  markResetting(expectedRevision: number): void {
    this.unconfirmedDiscardAt = expectedRevision;
    this.lock = 'resetting';
  }

  /** 结果未确认且尚未裁决的 discard 期望版本；用于恢复动作与保守锁定。 */
  get pendingDiscardRevision(): number | null {
    return this.unconfirmedDiscardAt;
  }

  /**
   * 宿主权威状态的统一收口（按修订单调裁决）：
   * - resetting 期间只有比 discard 期望版本更新的 dirty=false 才证明清空
   *   已完成；dirty 事件与同/旧版本状态不得解锁或清空。
   * - dirty=true 解锁，但未确认的 discard 例外：相同或更新版本的 dirty
   *   都不能证明旧 discard 未执行，必须保持锁定，等待显式恢复或更新版本
   *   的权威状态。
   * - dirty=false：存在待裁决 discard 时，只有更新版本的 clean 才证明其
   *   已完成并清空；未确认的 begin_edit 或已解锁状态下 clean 对齐为已
   *   清空；confirming 回到待确认。
   */
  confirmFromHostState(revision: number, dirty: boolean): void {
    if (this.lock === 'resetting') {
      if (!dirty && this.unconfirmedDiscardAt !== null && revision > this.unconfirmedDiscardAt) {
        this.settlePendingDiscard();
        this.resetAfterConfirmedDiscard();
      }
      return;
    }
    if (dirty) {
      if (this.lock === 'unconfirmed' && this.unconfirmedDiscardAt !== null) {
        return;
      }
      this.lock = null;
      return;
    }
    if (this.unconfirmedDiscardAt !== null) {
      if (revision > this.unconfirmedDiscardAt) {
        this.settlePendingDiscard();
        this.resetAfterConfirmedDiscard();
      }
      return;
    }
    if (this.editUnlocked || this.lock === 'unconfirmed') {
      this.resetAfterConfirmedDiscard();
      return;
    }
    if (this.lock === 'confirming') {
      this.lock = 'pending_begin';
    }
  }

  /**
   * 继续编辑成功回执：宿主在 dirty 下推进 revision 并保留编辑，使未执行的
   * 旧版本 discard 失效（其期望版本不再可能匹配宿主），清空在途时同样成立
   * ——宿主受理即证明旧 discard 未达宿主。解锁并保留本地草稿；旧 discard
   * 已先执行时版本会被拒绝，改由权威状态收口。返回是否裁决了待定 discard。
   */
  confirmContinueEditing(revision: number): boolean {
    const expected = this.unconfirmedDiscardAt;
    if (expected === null) return false;
    if (!Number.isSafeInteger(revision) || revision <= expected) return false;
    this.unconfirmedDiscardAt = null;
    this.lock = null;
    return true;
  }

  private settlePendingDiscard(): void {
    this.unconfirmedDiscardAt = null;
  }

  /**
   * discard 成功回执或权威 clean 状态确认后的唯一清空入口：两类草稿、动作
   * 配置与历史一起清空，并回到首次编辑待确认状态。
   */
  resetAfterConfirmedDiscard(): void {
    this.doc = emptyWorkbenchDocument();
    this.undoStacks.animation = [];
    this.undoStacks.generation = [];
    this.redoStacks.animation = [];
    this.redoStacks.generation = [];
    this.unconfirmedDiscardAt = null;
    this.lock = 'pending_begin';
    this.docVersion += 1;
  }

  undo(kind: WorkbenchCanvasKind): boolean {
    const previous = this.undoStacks[kind].pop();
    if (previous === undefined) return false;
    this.redoStacks[kind].push(this.captureSlice(kind));
    if (this.redoStacks[kind].length > this.historyLimit) this.redoStacks[kind].shift();
    this.restoreSlice(kind, previous);
    this.docVersion += 1;
    return true;
  }

  redo(kind: WorkbenchCanvasKind): boolean {
    const next = this.redoStacks[kind].pop();
    if (next === undefined) return false;
    this.undoStacks[kind].push(this.captureSlice(kind));
    if (this.undoStacks[kind].length > this.historyLimit) this.undoStacks[kind].shift();
    this.restoreSlice(kind, next);
    this.docVersion += 1;
    return true;
  }

  private captureSlice(kind: WorkbenchCanvasKind): { draft: WorkbenchCanvasDraft; action: WorkbenchActionConfig | null } {
    return {
      draft: cloneCanvas(this.doc[kind]),
      action: kind === 'animation' ? { ...this.doc.animationAction } : null,
    };
  }

  private restoreSlice(
    kind: WorkbenchCanvasKind,
    slice: { draft: WorkbenchCanvasDraft; action: WorkbenchActionConfig | null },
  ): void {
    this.doc[kind] = slice.draft;
    if (kind === 'animation' && slice.action !== null) {
      this.doc.animationAction = slice.action;
    }
  }

  apply(command: WorkbenchEditCommand): WorkbenchEditOutcome {
    if (this.lock !== null) return { ok: false, problem: workbenchLockProblem(this.lock) };
    const outcome = this.applyUnlocked(command);
    if (outcome.ok) {
      this.docVersion += 1;
    }
    return outcome;
  }

  private applyUnlocked(command: WorkbenchEditCommand): WorkbenchEditOutcome {
    switch (command.type) {
      case 'add_node':
        return this.addNode(command.canvas, command.nodeType, command.x, command.y);
      case 'move_node':
        return this.moveNode(command.canvas, command.nodeId, command.x, command.y);
      case 'set_param':
        return this.setParam(command.canvas, command.nodeId, command.paramKey, command.value);
      case 'connect':
        return this.connect(command.canvas, command);
      case 'set_edge_draft':
        return this.setEdgeDraft(command.canvas, command);
      case 'delete_selection':
        return this.deleteSelection(command.canvas, command.nodeIds, command.edgeIds);
      case 'duplicate_nodes':
        return this.duplicateNodes(command.canvas, command.nodeIds);
      case 'insert_template':
        return this.insertTemplate(command.canvas, command.template);
      case 'set_action_config':
        return this.setActionConfig(command.canvas, command.patch);
      case 'clear_canvas':
        return this.clearCanvas(command.canvas);
    }
  }

  private canvasDraft(kind: WorkbenchCanvasKind): WorkbenchCanvasDraft {
    return this.doc[kind];
  }

  private positionProblem(x: number, y: number): string | null {
    const bound = WORKBENCH_POSITION_LIMIT;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return '节点坐标必须是有限数值。';
    if (Math.abs(x) > bound || Math.abs(y) > bound) {
      return `节点坐标需在 ±${bound} 以内。`;
    }
    return null;
  }

  private withHistory(
    kind: WorkbenchCanvasKind,
    mutate: (doc: WorkbenchDocument) => WorkbenchEditOutcome,
  ): WorkbenchEditOutcome {
    const snapshot = this.captureSlice(kind);
    const outcome = mutate(this.doc);
    if (!outcome.ok) return outcome;
    this.undoStacks[kind].push(snapshot);
    if (this.undoStacks[kind].length > this.historyLimit) this.undoStacks[kind].shift();
    this.redoStacks[kind] = [];
    return outcome;
  }

  private addNode(
    canvas: WorkbenchCanvasKind,
    nodeType: WorkbenchNodeType,
    x: number,
    y: number,
  ): WorkbenchEditOutcome {
    const spec = WORKBENCH_NODE_SPECS[nodeType];
    if (spec.canvas !== canvas) return { ok: false, problem: '该节点类型不属于当前画布。' };
    const position = this.positionProblem(x, y);
    if (position !== null) return { ok: false, problem: position };
    const draft = this.canvasDraft(canvas);
    if (draft.nodes.length >= this.nodeLimit) {
      return { ok: false, problem: `当前画布已达 ${this.nodeLimit} 个节点的上限。` };
    }
    return this.withHistory(canvas, (doc) => {
      this.idCounter += 1;
      doc[canvas].nodes.push({
        id: `wb-n-${this.idCounter}`,
        type: nodeType,
        x,
        y,
        params: defaultParams(nodeType),
      });
      return { ok: true };
    });
  }

  private moveNode(canvas: WorkbenchCanvasKind, nodeId: string, x: number, y: number): WorkbenchEditOutcome {
    const draft = this.canvasDraft(canvas);
    const node = draft.nodes.find((item) => item.id === nodeId);
    if (node === undefined) return { ok: false, problem: '节点不存在或不属于当前画布。' };
    if (node.x === x && node.y === y) return { ok: true };
    const position = this.positionProblem(x, y);
    if (position !== null) return { ok: false, problem: position };
    return this.withHistory(canvas, (doc) => {
      const target = doc[canvas].nodes.find((item) => item.id === nodeId);
      if (target === undefined) return { ok: false, problem: '节点不存在或不属于当前画布。' };
      target.x = x;
      target.y = y;
      return { ok: true };
    });
  }

  private setParam(
    canvas: WorkbenchCanvasKind,
    nodeId: string,
    paramKey: string,
    value: WorkbenchParamValue,
  ): WorkbenchEditOutcome {
    const node = this.nodeAt(canvas, nodeId);
    if (node === null) return { ok: false, problem: '节点不存在或不属于当前画布。' };
    const spec = WORKBENCH_NODE_SPECS[node.type].params.find((item) => item.key === paramKey);
    if (spec === undefined) return { ok: false, problem: '该节点没有此参数。' };
    const problem = workbenchParamValueProblem(spec, value);
    if (problem !== null) return { ok: false, problem };
    if (node.params[paramKey] === value) return { ok: true };
    return this.withHistory(canvas, (doc) => {
      const target = doc[canvas].nodes.find((item) => item.id === nodeId);
      if (target === undefined) return { ok: false, problem: '节点不存在或不属于当前画布。' };
      target.params[paramKey] = value;
      return { ok: true };
    });
  }

  /** 条件与优先级的结构检查；只约束草稿，完整运行校验待接入。 */
  private conditionProblem(
    canvas: WorkbenchCanvasKind,
    fromNodeId: string,
    fromPort: WorkbenchPortSpec,
    toPort: WorkbenchPortSpec,
    condition: WorkbenchEdgeCondition | null,
    priority: number,
  ): string | null {
    const isFlow = fromPort.kind === 'flow' && toPort.kind === 'flow';
    if (!isFlow) {
      if (condition !== null) return '数据连线不携带转换条件。';
      if (priority !== 0) return '数据连线不支持优先级。';
      return null;
    }
    const conditionIssue = workbenchEdgeConditionProblem(condition);
    if (conditionIssue !== null) return conditionIssue;
    if (!Number.isSafeInteger(priority) || priority < 0 || priority > 999) {
      return '条件优先级需在 0 到 999 之间。';
    }
    if (condition !== null && (condition.kind === 'completed' || condition.kind === 'loop_boundary')) {
      const from = this.canvasDraft(canvas).nodes.find((node) => node.id === fromNodeId);
      if (from === undefined) return '节点不存在或不属于当前画布。';
      if (from.type === 'anim_clip') {
        const playMode = from.params['playMode'];
        if (condition.kind === 'completed' && playMode !== '单次') {
          return '「片段完成」条件只能从单次片段发出；循环片段请用「循环边界」。';
        }
        if (condition.kind === 'loop_boundary' && playMode !== '循环') {
          return '「循环边界」条件只能从循环片段发出；单次片段请用「片段完成」。';
        }
      }
    }
    return null;
  }

  private connect(
    canvas: WorkbenchCanvasKind,
    command: Extract<WorkbenchEditCommand, { type: 'connect' }>,
  ): WorkbenchEditOutcome {
    const draft = this.canvasDraft(canvas);
    const from = draft.nodes.find((node) => node.id === command.fromNodeId);
    const to = draft.nodes.find((node) => node.id === command.toNodeId);
    if (from === undefined || to === undefined) {
      return { ok: false, problem: '节点不存在或不属于当前画布；不允许跨图连线。' };
    }
    const fromPort = WORKBENCH_NODE_SPECS[from.type].ports.find(
      (port) => port.id === command.fromPortId && port.direction === 'out',
    );
    const toPort = WORKBENCH_NODE_SPECS[to.type].ports.find(
      (port) => port.id === command.toPortId && port.direction === 'in',
    );
    if (fromPort === undefined || toPort === undefined) {
      return { ok: false, problem: '端口不存在或方向不匹配：只能从输出端口连到输入端口。' };
    }
    if (fromPort.kind !== toPort.kind) {
      return {
        ok: false,
        problem: `端口类型不匹配：「${WORKBENCH_PORT_KIND_LABELS[fromPort.kind]}」不能连接「${WORKBENCH_PORT_KIND_LABELS[toPort.kind]}」。`,
      };
    }
    const isFlow = fromPort.kind === 'flow';
    // 数据端口保持无环：禁止自连；时序端口按 A0 允许自环（时序循环）。
    if (!isFlow && from.id === to.id) {
      return { ok: false, problem: '数据节点不允许自连。' };
    }
    const condition = command.condition ?? null;
    const priority = command.priority ?? 0;
    const conditionIssue = this.conditionProblem(canvas, from.id, fromPort, toPort, condition, priority);
    if (conditionIssue !== null) return { ok: false, problem: conditionIssue };
    const sameEndpoints = (edge: WorkbenchEdge): boolean =>
      edge.fromNodeId === from.id && edge.fromPortId === fromPort.id
      && edge.toNodeId === to.id && edge.toPortId === toPort.id;
    if (draft.edges.some((edge) =>
      sameEndpoints(edge)
      && edge.priority === priority
      && workbenchSameCondition(edge.condition, condition === null ? null : normalizeCondition(condition)),
    )) {
      return { ok: false, problem: '该连线已存在。' };
    }
    // 数据端口保持单输入；时序端口允许多条入边（不同条件/优先级的候选转换）。
    if (!isFlow && draft.edges.some((edge) => edge.toNodeId === to.id && edge.toPortId === toPort.id)) {
      return { ok: false, problem: '目标输入端口已有连线；每个数据输入端口只接受一条连线。' };
    }
    if (draft.edges.length >= this.edgeLimit) {
      return { ok: false, problem: `当前画布已达 ${this.edgeLimit} 条连线的上限。` };
    }
    return this.withHistory(canvas, (doc) => {
      this.idCounter += 1;
      doc[canvas].edges.push({
        id: `wb-e-${this.idCounter}`,
        fromNodeId: from.id,
        fromPortId: fromPort.id,
        toNodeId: to.id,
        toPortId: toPort.id,
        condition: condition === null ? null : normalizeCondition(condition),
        priority,
      });
      return { ok: true };
    });
  }

  private setEdgeDraft(
    canvas: WorkbenchCanvasKind,
    command: Extract<WorkbenchEditCommand, { type: 'set_edge_draft' }>,
  ): WorkbenchEditOutcome {
    const draft = this.canvasDraft(canvas);
    const edge = draft.edges.find((item) => item.id === command.edgeId);
    if (edge === undefined) return { ok: false, problem: '连线不存在或不属于当前画布。' };
    const from = draft.nodes.find((node) => node.id === edge.fromNodeId);
    const to = draft.nodes.find((node) => node.id === edge.toNodeId);
    if (from === undefined || to === undefined) return { ok: false, problem: '连线端点不存在。' };
    const fromPort = WORKBENCH_NODE_SPECS[from.type].ports.find((port) => port.id === edge.fromPortId);
    const toPort = WORKBENCH_NODE_SPECS[to.type].ports.find((port) => port.id === edge.toPortId);
    if (fromPort === undefined || toPort === undefined) return { ok: false, problem: '连线端口不存在。' };
    const condition = command.condition;
    const conditionIssue = this.conditionProblem(canvas, edge.fromNodeId, fromPort, toPort, condition, command.priority);
    if (conditionIssue !== null) return { ok: false, problem: conditionIssue };
    if (edge.condition === null && condition === null && edge.priority === command.priority) return { ok: true };
    if (edge.priority === command.priority
      && workbenchSameCondition(edge.condition, condition === null ? null : normalizeCondition(condition))) {
      return { ok: true };
    }
    return this.withHistory(canvas, (doc) => {
      const target = doc[canvas].edges.find((item) => item.id === command.edgeId);
      if (target === undefined) return { ok: false, problem: '连线不存在或不属于当前画布。' };
      target.condition = condition === null ? null : normalizeCondition(condition);
      target.priority = command.priority;
      return { ok: true };
    });
  }

  private deleteSelection(
    canvas: WorkbenchCanvasKind,
    nodeIds: readonly string[],
    edgeIds: readonly string[],
  ): WorkbenchEditOutcome {
    const draft = this.canvasDraft(canvas);
    const nodeSet = new Set(nodeIds);
    const edgeSet = new Set(edgeIds);
    if (nodeSet.size === 0 && edgeSet.size === 0) {
      return { ok: false, problem: '未选择要删除的节点或连线。' };
    }
    const knownNodes = draft.nodes.filter((node) => nodeSet.has(node.id));
    if (knownNodes.length !== nodeSet.size) {
      return { ok: false, problem: '所选节点不存在或不属于当前画布。' };
    }
    return this.withHistory(canvas, (doc) => {
      const target = doc[canvas];
      target.nodes = target.nodes.filter((node) => !nodeSet.has(node.id));
      target.edges = target.edges.filter((edge) =>
        !edgeSet.has(edge.id) && !nodeSet.has(edge.fromNodeId) && !nodeSet.has(edge.toNodeId),
      );
      return { ok: true };
    });
  }

  private duplicateNodes(canvas: WorkbenchCanvasKind, nodeIds: readonly string[]): WorkbenchEditOutcome {
    const draft = this.canvasDraft(canvas);
    const idSet = new Set(nodeIds);
    if (idSet.size === 0) return { ok: false, problem: '未选择要复制的节点。' };
    const sources = draft.nodes.filter((node) => idSet.has(node.id));
    if (sources.length !== idSet.size) {
      return { ok: false, problem: '所选节点不存在或不属于当前画布。' };
    }
    if (draft.nodes.length + sources.length > this.nodeLimit) {
      return { ok: false, problem: `复制后超出当前画布 ${this.nodeLimit} 个节点的上限。` };
    }
    // 原子性：任何偏移目标越界时整次拒绝，不分配 ID、不改动文档或历史。
    for (const source of sources) {
      const position = this.positionProblem(source.x + DUPLICATE_OFFSET, source.y + DUPLICATE_OFFSET);
      if (position !== null) {
        return { ok: false, problem: `复制后的节点坐标越界：${position}` };
      }
    }
    return this.withHistory(canvas, (doc) => {
      const target = doc[canvas];
      for (const source of sources) {
        this.idCounter += 1;
        target.nodes.push({
          id: `wb-n-${this.idCounter}`,
          type: source.type,
          x: source.x + DUPLICATE_OFFSET,
          y: source.y + DUPLICATE_OFFSET,
          params: { ...source.params },
        });
      }
      return { ok: true };
    });
  }

  private insertTemplate(
    canvas: WorkbenchCanvasKind,
    template: WorkbenchTemplateSpec['id'],
  ): WorkbenchEditOutcome {
    if (template !== 'anim_lifecycle_example') {
      return { ok: false, problem: '未知的模板。' };
    }
    if (canvas !== 'animation') {
      return { ok: false, problem: '该模板只用于动画编排画布。' };
    }
    const draft = this.canvasDraft(canvas);
    const exampleClip = (name: string): Record<string, WorkbenchParamValue> => ({
      clipRef: `${EXAMPLE_PREFIX}${name}`,
      playMode: '单次',
      note: '示例模板：未加载真实素材，播放待接入。',
    });
    const plan: Array<{ type: WorkbenchNodeType; x: number; y: number; params?: Record<string, WorkbenchParamValue> }> = [
      { type: 'anim_clip', x: 80, y: 80, params: exampleClip('起手') },
      { type: 'anim_clip', x: 80, y: 220, params: { ...exampleClip('循环'), playMode: '循环' } },
      { type: 'anim_clip', x: 340, y: 80, params: exampleClip('收尾') },
      { type: 'anim_finish', x: 340, y: 220 },
    ];
    const plannedEdges: Array<[number, number]> = [[0, 1], [2, 3]];
    if (draft.nodes.length + plan.length > this.nodeLimit) {
      return { ok: false, problem: `插入模板后超出当前画布 ${this.nodeLimit} 个节点的上限。` };
    }
    if (draft.edges.length + plannedEdges.length > this.edgeLimit) {
      return { ok: false, problem: `插入模板后超出当前画布 ${this.edgeLimit} 条连线的上限。` };
    }
    return this.withHistory(canvas, (doc) => {
      const target = doc[canvas];
      const ids: string[] = [];
      for (const item of plan) {
        this.idCounter += 1;
        const id = `wb-n-${this.idCounter}`;
        ids.push(id);
        target.nodes.push({
          id,
          type: item.type,
          x: item.x,
          y: item.y,
          params: item.params ?? defaultParams(item.type),
        });
      }
      for (const [fromIndex, toIndex] of plannedEdges) {
        const fromType = plan[fromIndex].type;
        const toType = plan[toIndex].type;
        const fromPort = WORKBENCH_NODE_SPECS[fromType].ports.find((item) => item.direction === 'out');
        const toPort = WORKBENCH_NODE_SPECS[toType].ports.find((item) => item.direction === 'in');
        if (fromPort === undefined || toPort === undefined) continue;
        this.idCounter += 1;
        target.edges.push({
          id: `wb-e-${this.idCounter}`,
          fromNodeId: ids[fromIndex],
          fromPortId: fromPort.id,
          toNodeId: ids[toIndex],
          toPortId: toPort.id,
          condition: { kind: 'completed' },
          priority: 0,
        });
      }
      // 动作配置随模板一起设置：入口=起手，收尾入口=收尾。
      doc.animationAction = {
        ...doc.animationAction,
        entryNodeId: ids[0],
        finalEntryNodeId: ids[2],
      };
      return { ok: true };
    });
  }

  private setActionConfig(canvas: WorkbenchCanvasKind, patch: WorkbenchActionPatch): WorkbenchEditOutcome {
    if (canvas !== 'animation') return { ok: false, problem: '动作配置只属于动画编排画布。' };
    const next = { ...this.doc.animationAction };
    if (patch.name !== undefined) {
      if (typeof patch.name !== 'string') return { ok: false, problem: '动作名称必须是文本。' };
      if (patch.name.length > NAME_MAX) return { ok: false, problem: `动作名称最长 ${NAME_MAX} 个字符。` };
      next.name = patch.name;
    }
    if (patch.priority !== undefined) {
      if (typeof patch.priority !== 'number' || !Number.isSafeInteger(patch.priority)) {
        return { ok: false, problem: '动作优先级必须是整数。' };
      }
      if (patch.priority < 0 || patch.priority > 999) {
        return { ok: false, problem: '动作优先级需在 0 到 999 之间。' };
      }
      next.priority = patch.priority;
    }
    if (patch.preemptStrategy !== undefined) {
      if (patch.preemptStrategy !== 'immediate' && patch.preemptStrategy !== 'after_exit') {
        return { ok: false, problem: '抢占策略只能选择立即抢占或等待正常退出。' };
      }
      next.preemptStrategy = patch.preemptStrategy;
    }
    for (const key of ['entryNodeId', 'finalEntryNodeId'] as const) {
      const value = patch[key];
      if (value === undefined) continue;
      if (value !== null && !this.canvasDraft('animation').nodes.some((node) => node.id === value)) {
        return { ok: false, problem: key === 'entryNodeId' ? '动作入口必须是当前画布已有的节点。' : '收尾入口必须是当前画布已有的节点。' };
      }
      next[key] = value;
    }
    const current = this.doc.animationAction;
    if (current.name === next.name && current.priority === next.priority
      && current.preemptStrategy === next.preemptStrategy
      && current.entryNodeId === next.entryNodeId
      && current.finalEntryNodeId === next.finalEntryNodeId) {
      return { ok: true };
    }
    return this.withHistory('animation', (doc) => {
      doc.animationAction = next;
      return { ok: true };
    });
  }

  private clearCanvas(canvas: WorkbenchCanvasKind): WorkbenchEditOutcome {
    const draft = this.canvasDraft(canvas);
    if (draft.nodes.length === 0 && draft.edges.length === 0) {
      return { ok: false, problem: '当前画布已经为空。' };
    }
    return this.withHistory(canvas, (doc) => {
      doc[canvas] = { nodes: [], edges: [] };
      return { ok: true };
    });
  }
}
