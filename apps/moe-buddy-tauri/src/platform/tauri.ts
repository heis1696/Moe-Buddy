import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { PrototypeBoundaryError } from '../core/failure';
import { parseHitMaskError } from '../core/hitMask';
import {
  parseMaterialFrame,
  parseMaterialReply,
  parseMaterialState,
  type MaterialCommand,
  type MaterialFrameDescriptor,
  type MaterialReply,
  type MaterialState,
} from '../core/material';
import {
  IPC,
  dispatchCommandAllowed,
  dispatchContext,
  dispatchEnvelope,
  frameSourceAllowed,
  materialCommandAllowed,
  materialStateAllowed,
  showMainPageAllowed,
  snapshotSourceAllowed,
  windowCommandAllowed,
  windowCommandPayload,
  type DispatchCommand,
  type ShowMainPage,
  type WindowCommand,
} from '../core/protocol';
import { parseSnapshotResponse } from '../core/snapshot';
import { createSnapshotRefreshAdapter, parseSnapshotInvalidation } from '../core/snapshotInvalidation';
import {
  parseWorkbenchHostState,
  WORKBENCH_IPC_COMMAND,
  WORKBENCH_STATE_EVENT,
  workbenchCommandAllowed,
  type WorkbenchCommandBody,
  type WorkbenchHostState,
} from '../core/workbenchIpc';
import {
  parseWorkbenchProjectReply,
  parseWorkbenchProjectState,
  WORKBENCH_PROJECT_IPC_COMMAND,
  WORKBENCH_PROJECT_STATE_EVENT,
  workbenchProjectCommandAllowed,
  type WorkbenchProjectCommandBody,
  type WorkbenchProjectReply,
  type WorkbenchProjectState,
} from '../core/workbenchProjectIpc';
import {
  THEME_EVENT_DEFAULT,
  parseThemeEvent,
  themeEventIsDefault,
  type ThemeEventPayload,
  type ThemeMode,
} from '../core/theme';
import {
  parseBubbleOpenPayload,
  parseBubbleSnapshot,
  parseFloatEnvelope,
  parseMenuOpenPayload,
  parseMenuSnapshot,
  type BubbleOpenPayload,
  type BubbleSnapshot,
  type MenuOpenPayload,
  type MenuSnapshot,
} from '../core/floaters';
import type {
  BuddyExpectation,
  HitMaskPayload,
  ManagementDraftAck,
  ManagementDraftKind,
  MaterialFrameTriple,
  PrototypeError,
  SnapshotResponse,
} from '../core/types';
import { WORKBENCH_GENERATION_IPC, parseGenerationIpcRequest, type GenerationCommand } from '../core/workbenchGenerationIpc';
import { WORKBENCH_TOOLS_IPC, parseToolsCommand, type ToolsCommand } from '../core/workbenchToolsIpc';
import { WORKBENCH_TOOLS_EVENT, parseToolsInvalidation } from '../core/workbenchToolsInvalidation';
import { ASSISTANT_IPC, ASSISTANT_STATE_EVENT, parseAssistantIpcRequest, type AssistantCommand } from '../core/workbenchAssistantIpc';
import { MCP_IPC, MCP_STATE_EVENT, parseMcpIpcRequest, type McpCommand } from '../core/workbenchMcpIpc';
import { parseControlInvalidation } from '../core/workbenchControlInvalidation';

/**
 * 原生拖放信号保留路径与物理坐标。坐标原样转交界面做素材区域判断；不写入日志、
 * 状态或响应，也不把路径回显给用户。
 */
export interface DragDropSignal {
  type: 'enter' | 'over' | 'drop' | 'leave';
  paths: string[];
  position: { x: number; y: number } | null;
}

/** 普通浏览器没有 Tauri 注入；该判断只用于提示从桌面启动，不启用任何模拟数据。 */
export function runningInTauri(): boolean {
  if (isTauri()) return true;
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function currentWindowLabel(): string | null {
  if (!runningInTauri()) return null;
  try {
    return getCurrentWindow().label;
  } catch {
    return null;
  }
}

async function invokeFixed<T>(
  command: string,
  args: Record<string, unknown> | undefined,
  code: string,
  message: string,
): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch {
    // 原始 invoke 错误不进入界面；只暴露本适配层定义的固定安全错误。
    throw new PrototypeBoundaryError(code, message);
  }
}

export async function dispatchWorkbenchCommand(command: WorkbenchCommandBody): Promise<WorkbenchHostState> {
  if (!workbenchCommandAllowed(currentWindowLabel(), command.type)) {
    throw new PrototypeBoundaryError('workbench_command_not_allowed', '当前窗口不允许执行该工作台命令');
  }
  const payload = await invokeFixed<unknown>(WORKBENCH_IPC_COMMAND, { command }, 'workbench_unavailable', '桌面宿主未能完成工作台命令');
  const parsed = parseWorkbenchHostState(payload);
  if (parsed === null) throw new PrototypeBoundaryError('invalid_workbench_state', '桌面宿主返回了无法识别的工作台状态');
  return parsed;
}

export function listenWorkbenchEvents(handler: (state: WorkbenchHostState | null) => void): Promise<UnlistenFn> {
  return listen<unknown>(WORKBENCH_STATE_EVENT, (event) => handler(parseWorkbenchHostState(event.payload)));
}

/**
 * 素材画布项目命令：仅实际 workbench 窗口可用；回复只接受精确的
 * `{ state, receipt }`。调用失败与形状无效都收敛为本层固定安全错误，
 * 由父桥按 invalid_reply / unavailable 分别呈现。
 */
export async function dispatchWorkbenchProjectCommand(
  command: WorkbenchProjectCommandBody,
): Promise<WorkbenchProjectReply> {
  if (!workbenchProjectCommandAllowed(currentWindowLabel())) {
    throw new PrototypeBoundaryError('workbench_command_not_allowed', '当前窗口不允许执行素材画布命令');
  }
  const payload = await invokeFixed<unknown>(
    WORKBENCH_PROJECT_IPC_COMMAND,
    { command },
    'workbench_unavailable',
    '桌面端未能完成素材画布命令',
  );
  const parsed = parseWorkbenchProjectReply(payload);
  if (parsed === null) {
    throw new PrototypeBoundaryError('invalid_workbench_state', '桌面端返回了无法识别的素材画布状态');
  }
  return parsed;
}

/** 素材画布状态事件只含四字段投影；非法负载按 null 交给调用方丢弃。 */
export function listenWorkbenchProjectEvents(
  handler: (state: WorkbenchProjectState | null) => void,
): Promise<UnlistenFn> {
  return listen<unknown>(WORKBENCH_PROJECT_STATE_EVENT, (event) => {
    handler(parseWorkbenchProjectState(event.payload));
  });
}

/** W2b IPC is available only to the real workbench window; the parent injects the load fence. */
export async function dispatchWorkbenchGenerationCommand(
  documentRevision: number | null,
  command: GenerationCommand,
): Promise<unknown> {
  if (!workbenchProjectCommandAllowed(currentWindowLabel())) {
    throw new PrototypeBoundaryError('workbench_command_not_allowed', '当前窗口不允许执行生成任务命令');
  }
  const request = parseGenerationIpcRequest({ documentRevision, command }, true);
  if (request === null) throw new PrototypeBoundaryError('invalid_workbench_generation', '生成任务命令参数无法识别');
  return invokeFixed<unknown>(
    WORKBENCH_GENERATION_IPC,
    { documentRevision: request.documentRevision, command: request.command },
    'workbench_generation_unavailable',
    '桌面端未能完成生成任务命令',
  );
}

/** Invalidations carry only a revision. Payload data is never treated as generation state. */
export function listenWorkbenchGenerationEvents(handler: (payload: unknown) => void): Promise<UnlistenFn> {
  return listen<unknown>('prototype://workbench-generation', (event) => handler(event.payload));
}

export async function dispatchWorkbenchToolsCommand(documentRevision: number | null, command: ToolsCommand): Promise<unknown> {
  if (!workbenchProjectCommandAllowed(currentWindowLabel())) {
    throw new PrototypeBoundaryError('workbench_command_not_allowed', '当前窗口不允许执行画布工具');
  }
  if (parseToolsCommand(command) === null || !(documentRevision === null || (Number.isSafeInteger(documentRevision) && documentRevision > 0))
    || (command.type !== 'state' && documentRevision === null)) {
    throw new PrototypeBoundaryError('invalid_workbench_tools', '画布工具参数无法识别');
  }
  return invokeFixed(WORKBENCH_TOOLS_IPC, { documentRevision, command }, 'workbench_tools_unavailable', '桌面端未能完成画布操作');
}

export function listenWorkbenchToolsEvents(handler: (payload: unknown) => void): Promise<UnlistenFn> {
  return listen<unknown>(WORKBENCH_TOOLS_EVENT, event => {
    const payload = parseToolsInvalidation(event.payload);
    if (payload !== null) handler(payload);
  });
}

/** W2c assistant commands: the parent injects the W2b document revision. */
export async function dispatchWorkbenchAssistantCommand(documentRevision: number | null, command: AssistantCommand): Promise<unknown> {
  if (!workbenchProjectCommandAllowed(currentWindowLabel())) {
    throw new PrototypeBoundaryError('workbench_command_not_allowed', '当前窗口不允许执行内置助手命令');
  }
  const request = parseAssistantIpcRequest({ documentRevision, command });
  if (request === null) throw new PrototypeBoundaryError('invalid_workbench_assistant', '内置助手命令参数无法识别');
  return invokeFixed(ASSISTANT_IPC, { documentRevision: request.documentRevision, command: request.command }, 'workbench_assistant_unavailable', '桌面端未能完成内置助手命令');
}

/** Assistant notifications carry only `{ revision }`; payload data is never state. */
export function listenWorkbenchAssistantEvents(handler: (payload: unknown) => void): Promise<UnlistenFn> {
  return listen<unknown>(ASSISTANT_STATE_EVENT, event => {
    const payload = parseControlInvalidation(event.payload);
    if (payload !== null) handler(payload);
  });
}

/** W2c MCP control commands: the parent injects the W2b document revision. */
export async function dispatchWorkbenchMcpCommand(documentRevision: number | null, command: McpCommand): Promise<unknown> {
  if (!workbenchProjectCommandAllowed(currentWindowLabel())) {
    throw new PrototypeBoundaryError('workbench_command_not_allowed', '当前窗口不允许执行 MCP 控制命令');
  }
  const request = parseMcpIpcRequest({ documentRevision, command });
  if (request === null) throw new PrototypeBoundaryError('invalid_workbench_mcp', 'MCP 控制命令参数无法识别');
  return invokeFixed(MCP_IPC, { documentRevision: request.documentRevision, command: request.command }, 'workbench_mcp_unavailable', '桌面端未能完成 MCP 控制命令');
}

/** MCP notifications carry only `{ revision }`; they never carry a token. */
export function listenWorkbenchMcpEvents(handler: (payload: unknown) => void): Promise<UnlistenFn> {
  return listen<unknown>(MCP_STATE_EVENT, event => {
    const payload = parseControlInvalidation(event.payload);
    if (payload !== null) handler(payload);
  });
}

function parseSnapshotOrThrow(payload: unknown): SnapshotResponse {
  const parsed = parseSnapshotResponse(payload);
  if (parsed === null) {
    throw new PrototypeBoundaryError('invalid_snapshot', '桌面宿主返回了无法识别的聊天状态');
  }
  return parsed;
}

/**
 * 快照读取按窗口分流：main 读取完整快照并按冻结契约严格解析（携带管理稿
 * 同步副作用）；bubble/menu 走 requestRawSnapshot 只拿宿主过滤后的受限视图。
 */
export async function requestSnapshot(): Promise<SnapshotResponse> {
  assertMainWindow();
  return parseSnapshotOrThrow(await requestRawSnapshot());
}

/** 浮窗原始读取：返回宿主按窗口收窄的信封，由调用方按本窗口解析器解释。 */
export async function requestRawSnapshot(): Promise<unknown> {
  const label = currentWindowLabel();
  if (label !== null && !snapshotSourceAllowed(label)) {
    throw new PrototypeBoundaryError(
      'dispatch_source_not_allowed',
      '当前窗口不允许读取聊天状态',
    );
  }
  return invokeFixed<unknown>(
    IPC.snapshot,
    undefined,
    'snapshot_unavailable',
    '无法从桌面宿主读取聊天状态',
  );
}

/**
 * 受控派发：`{ command, context }` 是冻结负载。`context` 必须由调用方在发起
 * 命令时捕获，本适配层不使用“当前伙伴”临时替换，也不提供省略上下文的重载。
 * 气泡窗只允许 set_draft/send；菜单没有任何业务派发命令。
 */
export async function dispatchPrototype(
  command: DispatchCommand,
  expectation: BuddyExpectation,
): Promise<SnapshotResponse> {
  const label = currentWindowLabel();
  if (label !== null && !dispatchCommandAllowed(label, command)) {
    throw new PrototypeBoundaryError(
      'dispatch_source_not_allowed',
      '当前窗口不允许派发该聊天命令',
    );
  }
  const envelope = dispatchEnvelope(command, expectation);
  const payload = await invokeFixed<unknown>(
    IPC.dispatch,
    { command: envelope.command, context: envelope.context },
    'dispatch_unavailable',
    '桌面宿主未能完成聊天命令',
  );
  return parseSnapshotOrThrow(payload);
}

/** 派发回执里的安全错误形状（与冻结 errorFields 一致）；非法形状按回包丢失处理。 */
function parseReplyError(value: unknown): PrototypeError | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.code !== 'string' ||
    typeof record.message !== 'string' ||
    (record.disposition !== 'not_executed' &&
      record.disposition !== 'settled' &&
      record.disposition !== 'unknown')
  ) {
    return undefined;
  }
  return { code: record.code, message: record.message, disposition: record.disposition };
}

/**
 * 浮窗受限派发（仅 bubble）：宿主在返回前把回执快照按窗口收窄，这里只解出
 * 安全错误；`snapshot` 不回填（成功后的展示由受限快照事件驱动）。
 */
export async function dispatchBubbleCommand(
  command: DispatchCommand,
  expectation: BuddyExpectation,
): Promise<SnapshotResponse> {
  const label = currentWindowLabel();
  if (label !== null && label !== 'bubble') {
    throw new PrototypeBoundaryError(
      'dispatch_source_not_allowed',
      '气泡派发只允许气泡窗口调用',
    );
  }
  if (!dispatchCommandAllowed('bubble', command)) {
    throw new PrototypeBoundaryError(
      'dispatch_source_not_allowed',
      '当前窗口不允许派发该聊天命令',
    );
  }
  const envelope = dispatchEnvelope(command, expectation);
  const payload = await invokeFixed<unknown>(
    IPC.dispatch,
    { command: envelope.command, context: envelope.context },
    'dispatch_unavailable',
    '桌面宿主未能完成聊天命令',
  );
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new PrototypeBoundaryError('invalid_snapshot', '桌面宿主返回了无法识别的聊天状态');
  }
  const record = payload as Record<string, unknown>;
  const error = parseReplyError(record.error);
  if (error === undefined) {
    throw new PrototypeBoundaryError('invalid_snapshot', '桌面宿主返回了无法识别的聊天状态');
  }
  return { snapshot: null, error };
}

/** 管理编辑同步同样携带发起时捕获的伙伴上下文与必填种类；回执仍只有 `{ version, dirty }`。 */
export async function updateManagementDraftState(
  version: number,
  dirty: boolean,
  kind: ManagementDraftKind,
  expectation: BuddyExpectation,
): Promise<ManagementDraftAck> {
  assertMainWindow();
  const payload = await invokeFixed<unknown>(
    IPC.managementDraftState,
    { version, dirty, kind, context: dispatchContext(expectation) },
    'management_state_unavailable',
    '管理编辑状态未能同步到桌面宿主',
  );
  if (
    typeof payload !== 'object' ||
    payload === null ||
    Array.isArray(payload) ||
    Object.keys(payload).sort().join(',') !== 'dirty,version' ||
    typeof (payload as Record<string, unknown>).version !== 'number' ||
    !Number.isSafeInteger((payload as Record<string, unknown>).version) ||
    typeof (payload as Record<string, unknown>).dirty !== 'boolean'
  ) {
    throw new PrototypeBoundaryError(
      'invalid_management_state',
      '桌面宿主返回了无法识别的管理编辑状态',
    );
  }
  return {
    version: (payload as Record<string, unknown>).version as number,
    dirty: (payload as Record<string, unknown>).dirty as boolean,
  };
}

/**
 * 窗口命令适配：主窗 `show_chat | hide_chat | quit` 必须由调用方传入发起时
 * 捕获的完整伙伴上下文；适配层只固化该值，绝不在异步前改读“当前伙伴”。
 * show_main 携带白名单页面；open_menu 可携带宠物窗内锚点。
 */
export async function invokeWindowCommand(
  command: WindowCommand,
  expectation?: BuddyExpectation,
  extra?: { page?: ShowMainPage; anchor?: { x: number; y: number } },
): Promise<void> {
  const label = currentWindowLabel();
  if (label !== null && !windowCommandAllowed(label, command, extra?.page)) {
    throw new PrototypeBoundaryError(
      'window_command_not_allowed',
      '当前窗口不允许执行该窗口命令',
    );
  }
  const payload = windowCommandPayload(command, label, expectation, extra);
  await invokeFixed<unknown>(
    IPC.window,
    { ...payload },
    'window_unavailable',
    '桌面宿主未能完成窗口命令',
  );
}

function assertMainWindow(): void {
  const label = currentWindowLabel();
  if (label !== null && label !== 'main') {
    throw new PrototypeBoundaryError(
      'dispatch_source_not_allowed',
      '聊天读取与派发仅允许主窗口调用',
    );
  }
}

export async function setHitMask(mask: HitMaskPayload): Promise<void> {
  const label = currentWindowLabel();
  if (label !== null && label !== 'pet') {
    throw new PrototypeBoundaryError('hit_mask_not_allowed', '命中区域只允许宠物窗写入');
  }
  await invokeFixed<unknown>(
    IPC.setHitMask,
    {
      width: mask.width,
      height: mask.height,
      alpha: mask.alpha,
      frame: {
        resourceGeneration: mask.frame.resourceGeneration,
        playbackGeneration: mask.frame.playbackGeneration,
        presentationSequence: mask.frame.presentationSequence,
      },
    },
    'hit_mask_unavailable',
    '桌面宿主未能安装宠物命中区域',
  );
}

export async function requestFrame(): Promise<MaterialFrameDescriptor> {
  const label = currentWindowLabel();
  if (label !== null && !frameSourceAllowed(label)) {
    throw new PrototypeBoundaryError('frame_not_allowed', '动画帧状态只允许主窗与宠物窗读取');
  }
  const payload = await invokeFixed<unknown>(
    IPC.frame,
    undefined,
    'frame_unavailable',
    '桌面宿主未能提供动画帧状态',
  );
  const parsed = parseMaterialFrame(payload);
  if (parsed === null) {
    throw new PrototypeBoundaryError('invalid_frame', '桌面宿主返回了无法识别的帧状态');
  }
  return parsed;
}

/** main/pet 读取呈现状态；menu 只读播放元数据；气泡不读素材。 */
export async function requestMaterialState(): Promise<MaterialState> {
  const label = currentWindowLabel();
  if (label !== null && !materialStateAllowed(label)) {
    throw new PrototypeBoundaryError(
      'material_state_not_allowed',
      '当前窗口不允许读取素材状态',
    );
  }
  const payload = await invokeFixed<unknown>(
    IPC.materialState,
    undefined,
    'material_state_unavailable',
    '桌面宿主未能提供素材状态',
  );
  const parsed = parseMaterialState(payload);
  if (parsed === null) {
    throw new PrototypeBoundaryError('invalid_material_state', '桌面宿主返回了无法识别的素材状态');
  }
  return parsed;
}

/**
 * 素材命令 main 全量保留；菜单只允许 play。发起时捕获的完整伙伴 context 原样
 * 携带，不用“当前伙伴”替换。回复只解析为冻结的 `{ ok, state, error }`。
 */
export async function dispatchMaterialCommand(
  command: MaterialCommand,
  expectation: BuddyExpectation,
): Promise<MaterialReply> {
  const label = currentWindowLabel();
  if (label !== null && !materialCommandAllowed(label, command)) {
    throw new PrototypeBoundaryError(
      'material_command_not_allowed',
      '当前窗口不允许执行该素材命令',
    );
  }
  const envelope = {
    command,
    context: dispatchContext(expectation),
  };
  const payload = await invokeFixed<unknown>(
    IPC.materialCommand,
    { command: envelope.command, context: envelope.context },
    'material_command_unavailable',
    '桌面宿主未能处理素材命令',
  );
  const parsed = parseMaterialReply(payload);
  if (parsed === null) {
    throw new PrototypeBoundaryError('invalid_material_reply', '桌面宿主返回了无法识别的素材回执');
  }
  return parsed;
}

/** 只允许 pet 按当前三元组取帧；不接路径或 Clip 索引，不给任意资源读取能力。 */
export async function requestMaterialPixels(frame: MaterialFrameTriple): Promise<ArrayBuffer> {
  const label = currentWindowLabel();
  if (label !== null && label !== 'pet') {
    throw new PrototypeBoundaryError('material_pixels_not_allowed', '像素读取只允许宠物窗调用');
  }
  if (
    !Number.isSafeInteger(frame.resourceGeneration) ||
    frame.resourceGeneration < 1 ||
    !Number.isSafeInteger(frame.playbackGeneration) ||
    frame.playbackGeneration < 1 ||
    !Number.isSafeInteger(frame.presentationSequence) ||
    frame.presentationSequence < 1
  ) {
    throw new PrototypeBoundaryError('invalid_material_frame', '素材帧三元组无效');
  }
  const payload = await invokeFixed<unknown>(
    IPC.materialPixels,
    {
      frame: {
        resourceGeneration: frame.resourceGeneration,
        playbackGeneration: frame.playbackGeneration,
        presentationSequence: frame.presentationSequence,
      },
    },
    'material_pixels_unavailable',
    '桌面宿主未能提供当前素材帧',
  );
  if (payload instanceof ArrayBuffer) return payload;
  if (ArrayBuffer.isView(payload)) {
    const view = payload as ArrayBufferView;
    const copy = new Uint8Array(view.byteLength);
    copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    return copy.buffer;
  }
  throw new PrototypeBoundaryError('invalid_material_pixels', '桌面宿主返回了无法识别的素材像素');
}

/** 素材状态事件只向 main/pet 发布同一投影；非法负载明确丢弃。 */
export function listenMaterialEvents(
  handler: (state: MaterialState | null) => void,
): Promise<UnlistenFn> {
  return listen<unknown>(IPC.materialEvent, (event) => {
    handler(parseMaterialState(event.payload));
  });
}

/** 复用 Tauri 已有原生拖放，不引入对话框插件或浏览器文件输入。 */
export function listenDragDropEvent(
  handler: (signal: DragDropSignal) => void,
): Promise<UnlistenFn> {
  return getCurrentWindow().onDragDropEvent((event) => {
    const payload = event.payload;
    if (payload.type === 'drop' || payload.type === 'enter') {
      handler({
        type: payload.type,
        paths: [...payload.paths],
        position: { x: payload.position.x, y: payload.position.y },
      });
      return;
    }
    if (payload.type === 'over') {
      handler({
        type: 'over',
        paths: [],
        position: { x: payload.position.x, y: payload.position.y },
      });
      return;
    }
    handler({ type: 'leave', paths: [], position: null });
  });
}

/**
 * 主窗快照通知：宿主只发布 `{ revision }` 失效信号，完整快照必须经
 * `prototype_snapshot` 重读。适配器把并发通知合并为一次在途读取加一次
 * 待处理读取，并在解绑时关闭，迟到的重读回包不再进入界面。
 */
export function listenSnapshotEvents(
  handler: (response: SnapshotResponse | null) => void,
): Promise<UnlistenFn> {
  return listenInvalidatedSnapshot(IPC.snapshotEvent, requestSnapshot, handler);
}

/**
 * 通知重读适配：事件负载只作为失效信号，读取仍走窗口自己的 snapshot
 * 命令；读取失败或负载非法时按 null 交给调用方，不伪造快照。
 */
function listenInvalidatedSnapshot<T>(
  eventName: string,
  read: () => Promise<T>,
  handler: (value: T | null) => void,
): Promise<UnlistenFn> {
  const refresh = createSnapshotRefreshAdapter(read, handler);
  return listen<unknown>(eventName, (event) => refresh.notify(event.payload)).then(
    (unlisten) => () => {
      refresh.close();
      unlisten();
    },
    (error: unknown) => {
      refresh.close();
      throw error;
    },
  );
}

export function listenFrameEvents(
  handler: (state: MaterialFrameDescriptor | null) => void,
): Promise<UnlistenFn> {
  return listen<unknown>(IPC.frameEvent, (event) => {
    handler(parseMaterialFrame(event.payload));
  });
}

/** 宿主命中/穿透系统调用失败时只发送固定错误码，界面统一映射为固定安全文案。 */
export function listenHitMaskErrorEvents(
  handler: (message: string | null) => void,
): Promise<UnlistenFn> {
  return listen<unknown>(IPC.hitMaskErrorEvent, (event) => {
    handler(parseHitMaskError(event.payload));
  });
}

/**
 * V2-2 浮窗事件：打开参数与受限快照只由宿主定向发往对应窗口，
 * 不做全局广播。负载形状未知时按未打开/无数据处理。
 */
export function listenBubbleOpenEvents(
  handler: (payload: BubbleOpenPayload | null) => void,
): Promise<UnlistenFn> {
  return listen<unknown>(IPC.bubbleOpenEvent, (event) => {
    handler(parseBubbleOpenPayload(event.payload));
  });
}

export function listenMenuOpenEvents(
  handler: (payload: MenuOpenPayload | null) => void,
): Promise<UnlistenFn> {
  return listen<unknown>(IPC.menuOpenEvent, (event) => {
    handler(parseMenuOpenPayload(event.payload));
  });
}

/**
 * 气泡窗的受限快照通知：事件只有 `{ revision }`，重读本窗 `prototype_snapshot`
 * 得到宿主收窄的信封。同修订的合法变化也允许重读落地，由窗口自行做撤权
 * 锁存与迟到回包排序；解绑时关闭适配器。
 */
export function listenBubbleSnapshotEvents(
  handler: (snapshot: BubbleSnapshot | null) => void,
): Promise<UnlistenFn> {
  return listenInvalidatedSnapshot<BubbleSnapshot | null>(
    IPC.bubbleSnapshotEvent,
    async () => parseFloatEnvelope(await requestRawSnapshot(), parseBubbleSnapshot),
    handler,
  );
}

/** 浮窗失效通知只触发组件自己的统一刷新入口，与显式读取共用请求/撤权代际。 */
export function listenBubbleSnapshotInvalidations(handler: () => void): Promise<UnlistenFn> {
  return listen<unknown>(IPC.bubbleSnapshotEvent, (event) => {
    if (parseSnapshotInvalidation(event.payload) !== null) handler();
  });
}

/** 菜单窗的受限快照通知：与气泡同构，重读后按菜单信封解析。 */
export function listenMenuSnapshotEvents(
  handler: (snapshot: MenuSnapshot | null) => void,
): Promise<UnlistenFn> {
  return listenInvalidatedSnapshot<MenuSnapshot | null>(
    IPC.menuSnapshotEvent,
    async () => parseFloatEnvelope(await requestRawSnapshot(), parseMenuSnapshot),
    handler,
  );
}

export function listenMenuSnapshotInvalidations(handler: () => void): Promise<UnlistenFn> {
  return listen<unknown>(IPC.menuSnapshotEvent, (event) => {
    if (parseSnapshotInvalidation(event.payload) !== null) handler();
  });
}

/**
 * 宿主定向发给主窗的导航事件（show_main 触发）。页面必须在白名单内，
 * 未知页面整条丢弃；主窗收到后走自己的 Hide/Open 回执流程切页。
 */
export function listenMainNavigateEvents(
  handler: (page: ShowMainPage | null) => void,
): Promise<UnlistenFn> {
  return listen<unknown>(IPC.mainNavigateEvent, (event) => {
    const payload = event.payload;
    if (
      typeof payload === 'object' &&
      payload !== null &&
      'page' in payload &&
      typeof (payload as { page: unknown }).page === 'string' &&
      showMainPageAllowed((payload as { page: string }).page)
    ) {
      handler((payload as { page: ShowMainPage }).page);
      return;
    }
    handler(null);
  });
}

/**
 * 气泡打开前通知主窗：正停在对话页的主窗先 flush 本地草稿，
 * 气泡随后读取的快照才携带最新权威草稿。
 */
export function listenBubbleOpeningEvents(handler: () => void): Promise<UnlistenFn> {
  return listen<unknown>(IPC.bubbleOpeningEvent, () => {
    handler();
  });
}

/** 跨窗主题只由主窗上报：负载固定为 `{ hue, chroma, mode }` 三个字段。 */
export async function broadcastTheme(payload: ThemeEventPayload): Promise<void> {
  assertMainWindow();
  const parsed = parseThemeEvent(payload);
  if (parsed === null) {
    throw new PrototypeBoundaryError('invalid_theme', '主题参数不在允许范围内');
  }
  await invokeFixed<unknown>(
    IPC.theme,
    { theme: { hue: parsed.hue, chroma: parsed.chroma, mode: parsed.mode } },
    'theme_unavailable',
    '桌面端未能同步主题',
  );
}

/**
 * 应用跨窗主题事件：校验后写 html[data-theme] 与内联 --h/--cm；
 * 复位值清掉两者，回到 tokens.css 的基准外观。非法负载整条丢弃。
 */
export function applyThemeEvent(value: unknown): ThemeEventPayload | null {
  const parsed = parseThemeEvent(value);
  if (parsed === null) return null;
  if (typeof document === 'undefined') return parsed;
  const root = document.documentElement;
  if (themeEventIsDefault(parsed)) {
    delete root.dataset.theme;
    root.style.removeProperty('--h');
    root.style.removeProperty('--cm');
    return parsed;
  }
  root.dataset.theme = parsed.mode;
  root.style.setProperty('--h', String(parsed.hue));
  root.style.setProperty('--cm', String(parsed.chroma));
  return parsed;
}

/** 监听定向主题事件；pet/bubble/menu 收到即写 html，复位值清除内联覆盖。 */
export function listenThemeEvents(
  handler?: (payload: ThemeEventPayload | null) => void,
): Promise<UnlistenFn> {
  return listen<unknown>(IPC.themeEvent, (event) => {
    handler?.(parseThemeEvent(event.payload));
  });
}

/**
 * A window-local theme subscription and startup read share one receive generation.
 * A valid event that arrives while a read is pending makes that read stale.
 */
export function createThemeStateReceiver(
  handler: (payload: ThemeEventPayload | null) => void,
): {
  onEvent: (payload: ThemeEventPayload | null) => void;
  pull: () => Promise<ThemeEventPayload | null>;
  close: () => void;
} {
  let active = true;
  let generation = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let cancelRetry: (() => void) | null = null;

  const waitToRetry = (): Promise<void> => new Promise((resolve) => {
    if (!active) {
      resolve();
      return;
    }
    retryTimer = setTimeout(() => {
      retryTimer = null;
      cancelRetry = null;
      resolve();
    }, 400);
    cancelRetry = resolve;
  });

  return {
    onEvent(payload) {
      if (!active) return;
      const parsed = parseThemeEvent(payload);
      if (parsed === null) {
        handler(null);
        return;
      }
      generation += 1;
      applyThemeEvent(parsed);
      handler(parsed);
    },
    async pull() {
      const requestGeneration = generation;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (!active || generation !== requestGeneration) return null;
        try {
          const state = await invokeFixed<unknown>(
            IPC.themeState,
            {},
            'theme_unavailable',
            '桌面端未能读取主题状态',
          );
          if (!active || generation !== requestGeneration) return null;
          const parsed = parseThemeEvent(state);
          if (parsed === null) return null;
          this.onEvent(parsed);
          return parsed;
        } catch {
          if (!active || generation !== requestGeneration || attempt === 2) return null;
          await waitToRetry();
        }
      }
      return null;
    },
    close() {
      if (!active) return;
      active = false;
      generation += 1;
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
      cancelRetry?.();
      cancelRetry = null;
    },
  };
}

/**
 * 主题补拉：浮窗的监听注册可能晚于主窗首份上报（装载竞态），
 * 注册监听后立即拉一次宿主缓存的最近主题。失败保持令牌基准外观。
 * 启动补拉是错过首份事件后唯一的纠正路径；宿主读取是幂等的呈现态查询，
 * IPC 单次抖动失败按固定间隔有界重试，避免整窗永久停留在令牌基准。
 */
export async function pullThemeState(): Promise<ThemeEventPayload | null> {
  const receiver = createThemeStateReceiver(() => {});
  return receiver.pull();
}

/** 主窗当前生效的主题：深浅色看 html[data-theme]，色相/浓淡看 .themed 内联变量。 */
export function readAppliedTheme(): ThemeEventPayload {
  const fallbackMode: ThemeMode =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  if (typeof document === 'undefined') return { ...THEME_EVENT_DEFAULT, mode: fallbackMode };
  const root = document.documentElement;
  const mode: ThemeMode =
    root.dataset.theme === 'dark' ? 'dark' : root.dataset.theme === 'light' ? 'light' : fallbackMode;
  const themed = document.querySelector<HTMLElement>('.themed');
  const hueText = (themed?.style.getPropertyValue('--h') ?? '').trim();
  const chromaText = (themed?.style.getPropertyValue('--cm') ?? '').trim();
  if (hueText === '' && chromaText === '') {
    // 没有伙伴主题变量：尚未连接的启动期或撤权清场后。此时必须上报复位值，
    // 否则「默认色相＋当前深浅色」会被浮窗当成一份真实主题，覆盖撤权复位。
    return { ...THEME_EVENT_DEFAULT };
  }
  const hue = Number.parseInt(hueText, 10);
  const chroma = Number.parseFloat(chromaText);
  return (
    parseThemeEvent({
      hue: Number.isFinite(hue) ? hue : THEME_EVENT_DEFAULT.hue,
      chroma: Number.isFinite(chroma) ? chroma : THEME_EVENT_DEFAULT.chroma,
      mode,
    }) ?? { ...THEME_EVENT_DEFAULT, mode }
  );
}

/**
 * 主窗主题上报：观察 html 深浅色与 `.themed` 容器的 --h/--cm 变化，
 * 每次应用主题或切换深浅色都把三字段定向广播一次。返回解绑函数。
 * 只在主窗调用；非主窗由 broadcastTheme 的窗口守卫拒绝。
 */
export function startThemeBroadcast(): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => {};
  }
  let lastKey = '';
  const flush = (): void => {
    const current = readAppliedTheme();
    const key = `${current.hue}:${current.chroma}:${current.mode}`;
    if (key === lastKey) return;
    lastKey = key;
    // 上报失败不影响主窗呈现；下一次主题变化会重新上报。
    void broadcastTheme(current).catch(() => {});
  };
  const observer = new MutationObserver(flush);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'style'],
    subtree: true,
  });
  flush();
  return () => observer.disconnect();
}
