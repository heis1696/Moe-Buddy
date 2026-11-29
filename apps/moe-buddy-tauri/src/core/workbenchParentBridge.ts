/**
 * 桌面父桥控制器（workbench 窗口外侧）：装载独立构建的 `workbench/index.html?desktop=1`
 * 后，代理子页的固定项目命令并转发状态与主题。本模块零 DOM 依赖：
 * window/postMessage 接线在外壳组件里完成（负责 event.source、同源 origin
 * 校验与精确 origin 发送），协议与会话状态全部收口在这里。
 *
 * 时序规则（docs/GATEWAY.md「W2a 桌面桥接施工契约」）：
 * - 每次 iframe load 分配新 session 并递增装载代际；ready 可早于 load 缓存；
 *   session 与本次装载取得的启动状态就绪后才发送 init；重复 ready 只重发当前
 *   init，不轮换 session。启动补读绑定装载代际：迟到旧读与补读失败都不满足
 *   新初始化，不得据上一载缓存连通。
 * - 命令严格校验 session/id/command；id 在会话内必须单调递增。变更命令（含
 *   begin_edit/save）一旦向桌面派发就登记未结记录（带全局派发代际）：自身
 *   确定回执或后续恢复围栏（continue_editing/discard/replace）成功才收口；
 *   调用异常、回包无效或超时都按未知保留，跨 load 保留并在 init 里以
 *   recoveryRequired 呈现。首次 init 另行定格本 load 的恢复要求（装载前的
 *   dirty/busy）；此后重复 ready 只反映仍未收口的登记，不把已确认会话的
 *   正常编辑重新误报为需恢复。状态查询合并并发且等待者有界，不产生记录。
 * - 错误码只用冻结七种；未派发的拒绝（未知命令/超量/会话不符）是确定失败，
 *   已派发的异常按 unknown_result 呈现，不假定未执行。
 */
import type {
  WorkbenchProjectCommandBody,
  WorkbenchProjectReply,
  WorkbenchProjectState,
} from './workbenchProjectIpc';

/** 桥消息 channel（冻结）。 */
export const WORKBENCH_DESKTOP_CHANNEL = 'moe-workbench-desktop-v1';

/** 冻结桥错误码；两侧只接受此枚举。 */
export const PARENT_BRIDGE_ERROR_CODES = [
  'invalid_command',
  'invalid_reply',
  'bridge_unavailable',
  'bridge_busy',
  'stale_session',
  'unknown_result',
  'request_timeout',
] as const;

export type ParentBridgeErrorCode = (typeof PARENT_BRIDGE_ERROR_CODES)[number];

/** 子页主题投影：hue/chroma/mode 三字段，或 null 表示跟随基准外观。 */
export interface ParentBridgeTheme {
  hue: number;
  chroma: number;
  mode: 'light' | 'dark';
}

export type ParentBridgeOutgoing =
  | {
      channel: typeof WORKBENCH_DESKTOP_CHANNEL;
      type: 'init';
      session: string;
      state: WorkbenchProjectState;
      theme: ParentBridgeTheme | null;
      recoveryRequired: boolean;
    }
  | {
      channel: typeof WORKBENCH_DESKTOP_CHANNEL;
      type: 'reply';
      session: string;
      id: number;
      result: { ok: true; reply: WorkbenchProjectReply } | { ok: false; code: ParentBridgeErrorCode };
    }
  | { channel: typeof WORKBENCH_DESKTOP_CHANNEL; type: 'state'; session: string; state: WorkbenchProjectState }
  | { channel: typeof WORKBENCH_DESKTOP_CHANNEL; type: 'theme'; session: string; theme: ParentBridgeTheme | null };

/** invokeProject 的失败约定：`invalid_reply` 表示回包形状无效，其余一律按未知呈现。 */
export type ParentBridgeInvokeFailure = 'invalid_reply' | 'unavailable';

export interface WorkbenchParentBridgeOptions {
  /** 发送装配：接线层负责精确 target origin（本模块不带 origin）。 */
  post: (message: ParentBridgeOutgoing) => void;
  /** 桌面命令调用：resolve 为已解析回执；reject 携带 ParentBridgeInvokeFailure。 */
  invokeProject: (command: WorkbenchProjectCommandBody) => Promise<WorkbenchProjectReply>;
  /** 每次 load 的非空随机 session 来源。 */
  newSessionId: () => string;
  /** 可注入的延时调度（超时用）；返回取消函数。 */
  delay: (fn: () => void, ms: number) => () => void;
  /** 状态变化通知（外壳刷新连接展示用），可不传。 */
  onChange?: () => void;
}

export interface UnsettledMutationRecord {
  session: string;
  id: number;
  /** 全局派发代际：恢复围栏成功只收口早于自己派发的记录。 */
  dispatchSeq: number;
  /** 是否恢复围栏命令；新围栏派发即取代旧围栏登记。 */
  fence: boolean;
}

/** 同时在途的桌面调用上界（含合并后的状态查询）；超出按 bridge_busy 拒绝。 */
export const PARENT_MAX_IN_FLIGHT = 8;
/** 在途查询之外允许排队的合并查询等待者上界；超出按 bridge_busy 明确拒绝。 */
export const PARENT_MAX_QUERY_WAITERS = 8;
/** 未结变更登记上界；非恢复变更超量明确拒绝，恢复围栏始终放行。 */
export const PARENT_MAX_UNSETTLED = 8;
/** 桌面调用回执等待上界：子页超时更早，此处只做记录与在途额度的兜底收口。 */
export const PARENT_REQUEST_TIMEOUT_MS = 30_000;
/** 96 MiB 项目文本的上界（UTF-16 code units ≤ UTF-8 字节，超限必超预算）。 */
export const WORKBENCH_SAVE_TEXT_MAX_UNITS = 96 * 1024 * 1024;
const SESSION_MAX_LENGTH = 512;
/** 每次装载允许的初始化状态补读次数；仍失败则等待事件或下一次 ready 再试。 */
const INIT_STATE_QUERY_BUDGET = 2;
/** 恢复围栏命令：匹配版本成功后推进宿主版本并作废此前派发的旧命令与票据。 */
const FENCE_COMMAND_TYPES: ReadonlySet<WorkbenchProjectCommandBody['type']> = new Set([
  'continue_editing',
  'discard',
  'replace',
]);

type PendingKind = 'mutation' | 'query';

interface PendingEntry {
  key: string;
  session: string;
  id: number;
  kind: PendingKind;
  /** 子页仍在等待回执；超时或轮换后只用于收口记录，不再投递。 */
  awaitingChild: boolean;
  settled: boolean;
  cancelTimer: (() => void) | null;
}

export type ChildMessage =
  | { kind: 'ready' }
  | { kind: 'request'; session: string; id: number; command: WorkbenchProjectCommandBody };

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length) return null;
  for (const key of keys) {
    if (!(key in record)) return null;
  }
  return record;
}

function parseSessionId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > SESSION_MAX_LENGTH) return null;
  return value;
}

/** 命令形状：精确字段、正安全整数版本、save 文本上界；未知字段整条拒绝。 */
export function parseProjectCommand(value: unknown): WorkbenchProjectCommandBody | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  switch (record.type) {
    case 'state':
      return exactRecord(record, ['type']) !== null ? { type: 'state' } : null;
    case 'begin_edit':
    case 'replace':
    case 'discard':
    case 'continue_editing': {
      if (exactRecord(record, ['type', 'expectedRevision']) === null) return null;
      if (!isPositiveSafeInt(record.expectedRevision)) return null;
      return { type: record.type, expectedRevision: record.expectedRevision };
    }
    case 'save': {
      if (exactRecord(record, ['type', 'expectedRevision', 'projectJson']) === null) return null;
      if (!isPositiveSafeInt(record.expectedRevision)) return null;
      if (typeof record.projectJson !== 'string') return null;
      if (record.projectJson.length > WORKBENCH_SAVE_TEXT_MAX_UNITS) return null;
      return { type: 'save', expectedRevision: record.expectedRevision, projectJson: record.projectJson };
    }
    default:
      return null;
  }
}

/** 子页方向只有 ready 与 request 两种；形状不精确整条丢弃。 */
export function parseChildMessage(data: unknown): ChildMessage | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (record.channel !== WORKBENCH_DESKTOP_CHANNEL) return null;
  if (record.type === 'ready') {
    return exactRecord(record, ['channel', 'type']) !== null ? { kind: 'ready' } : null;
  }
  if (record.type === 'request') {
    if (exactRecord(record, ['channel', 'type', 'session', 'id', 'command']) === null) return null;
    const session = parseSessionId(record.session);
    if (session === null || !isPositiveSafeInt(record.id)) return null;
    const command = parseProjectCommand(record.command);
    if (command === null) return null;
    return { kind: 'request', session, id: record.id, command };
  }
  return null;
}

/**
 * 子页来源与来源许可：event.source 必须是当前 iframe 的 contentWindow，
 * origin 必须与父页本地同源；接线层在解析消息前先调用本判定。
 */
export function childSourceAllowed(
  source: unknown,
  frameWindow: unknown,
  origin: unknown,
  expectedOrigin: string,
): boolean {
  return source === frameWindow && origin === expectedOrigin;
}

/**
 * 父桥控制器：一个实例对应一个 workbench 外壳（一个 iframe）。所有方法都
 * 幂等保守： disposed 之后一切输入被忽略；未连接时的状态/主题推送只更新
 * 本地认知，等 init 一并下发。
 */
export class WorkbenchParentBridge {
  private readonly options: WorkbenchParentBridgeOptions;
  private disposed = false;
  private session: string | null = null;
  private connected = false;
  private readySeen = false;
  private lastChildId = 0;
  /** 每次 iframe load 递增；启动补读与初始化只认当前装载。 */
  private loadGeneration = 0;
  private initStateQueriesLeft = 0;
  private initStateQueryInFlight = false;
  /** 在途补读所属装载代际；换载后旧补读整体丢弃。 */
  private initStateQueryGeneration = 0;
  private knownState: WorkbenchProjectState | null = null;
  /** 跨 load 保留单调水位，但旧载回包本身不能成为本载初始化依据。 */
  private stateFloor: WorkbenchProjectState | null = null;
  private theme: ParentBridgeTheme | null = null;
  /** 本 session 首次 init 定格的恢复要求；恢复围栏成功后解除。 */
  private sessionRecoveryRequired = false;
  /** 全局派发代际：未结登记与恢复围栏收口的比较基准。 */
  private dispatchSeq = 0;
  /** 跨 load 保留的未结变更记录；确定回执或恢复围栏成功才移除。 */
  private readonly unsettled = new Map<string, UnsettledMutationRecord>();
  private readonly pending = new Map<string, PendingEntry>();
  private readonly queryBatch: Array<{ session: string; id: number }> = [];
  private queryInFlight = false;
  private inFlight = 0;
  private postFailed = false;

  constructor(options: WorkbenchParentBridgeOptions) {
    this.options = options;
  }

  /** 当前 session（连接诊断用）；未装载为 null。 */
  get currentSession(): string | null {
    return this.session;
  }

  /** 当前 session 是否已完成 init 握手。 */
  get isConnected(): boolean {
    return this.connected;
  }

  /** 最近吸收的宿主状态（回复与事件共用，按修订单调保留）。 */
  get lastKnownState(): WorkbenchProjectState | null {
    return this.knownState;
  }

  get unsettledCount(): number {
    return this.unsettled.size;
  }

  get hasPostFailed(): boolean {
    return this.postFailed;
  }

  /** 本 load 剩余的初始化补读次数（诊断用）。 */
  get initStateQueriesRemaining(): number {
    return this.initStateQueriesLeft;
  }

  // ---- 装载与握手 ----

  /**
   * iframe load 事件：轮换 session、递增装载代际，丢弃旧 session 的待回执
   * 投递，并始终重新读取真实状态。上一载的状态认知不作数：当前装载未取得
   * 新有效状态前不得据旧缓存连通。早于 load 到达的 ready 保持缓存（首次
   * boot 的 ready 不依赖父页已收到 load），init 仍等 session + ready + 新状态。
   */
  handleLoad(): void {
    if (this.disposed) return;
    this.session = this.options.newSessionId();
    this.connected = false;
    this.lastChildId = 0;
    this.loadGeneration += 1;
    this.knownState = null;
    this.sessionRecoveryRequired = false;
    this.initStateQueriesLeft = INIT_STATE_QUERY_BUDGET;
    for (const entry of this.pending.values()) entry.awaitingChild = false;
    this.queryBatch.length = 0;
    this.notifyChange();
    this.requestInitState();
    this.trySendInit();
  }

  /** 子页 ready（可早于 load 到达并被缓存）；已连接时只重发当前 init。 */
  handleReady(): void {
    if (this.disposed) return;
    this.readySeen = true;
    if (this.connected) {
      this.resendInit();
      return;
    }
    // 每次新 ready 允许有限的补读重试；ready 频次由子页限次，总额仍有界。
    this.initStateQueriesLeft = INIT_STATE_QUERY_BUDGET;
    this.trySendInit();
  }

  private trySendInit(): void {
    if (this.disposed || this.connected || this.session === null || !this.readySeen) return;
    if (this.initStateQueryInFlight) return;
    if (this.knownState === null) {
      this.requestInitState();
      return;
    }
    this.connected = true;
    // 首次 init 定格本 load 的恢复要求：新页还没有与装载前 dirty/busy 对应的
    // 本地图；此后的正常编辑与恢复由围栏收口，重复 ready 不得重新误报。
    this.sessionRecoveryRequired = this.knownState.dirty || this.knownState.busy;
    this.postInit();
    this.notifyChange();
  }

  private requestInitState(): void {
    if (this.disposed) return;
    if (this.initStateQueryInFlight) {
      // 上一载的在途补读不再等待：其回包按代际丢弃，本 load 立即自行补读。
      if (this.initStateQueryGeneration === this.loadGeneration) return;
      this.initStateQueryInFlight = false;
    }
    if (this.initStateQueriesLeft <= 0) return;
    this.initStateQueriesLeft -= 1;
    const generation = this.loadGeneration;
    this.initStateQueryGeneration = generation;
    this.initStateQueryInFlight = true;
    this.options
      .invokeProject({ type: 'state' })
      .then(
        (reply) => {
          // 迟到的旧载补读整体丢弃：既不吸收状态，也不满足新初始化。
          if (this.disposed || generation !== this.loadGeneration) return;
          this.initStateQueryInFlight = false;
          this.absorbState(reply.state);
          this.trySendInit();
        },
        () => {
          // 补读失败同样不满足初始化：不据旧缓存连通，也不自动重试；
          // 等本 load 的宿主事件或下一次 ready 再推进。
          if (this.disposed || generation !== this.loadGeneration) return;
          this.initStateQueryInFlight = false;
        },
      );
  }

  private buildInit(): ParentBridgeOutgoing {
    const state = this.knownState as WorkbenchProjectState;
    return {
      channel: WORKBENCH_DESKTOP_CHANNEL,
      type: 'init',
      session: this.session as string,
      state,
      theme: this.theme,
      // 首次 init：装载前 dirty/busy（定格值）或未结登记都要求恢复；重复 ready
      // 只反映仍未收口的登记，不把已确认会话的正常编辑重新误报为需恢复。
      recoveryRequired: this.sessionRecoveryRequired || this.unsettled.size > 0,
    };
  }

  private postInit(): void {
    this.safePost(this.buildInit());
  }

  /** 重复 ready：同 session 重发当前认知的 init，不重置子页编辑状态。 */
  private resendInit(): void {
    if (this.session === null || this.knownState === null) return;
    this.postInit();
  }

  // ---- 子页请求 ----

  /** 接线层已通过 childSourceAllowed 后调用；这里负责 session/id/command 与额度。 */
  handleRequest(session: string, id: number, command: WorkbenchProjectCommandBody): void {
    if (this.disposed) return;
    if (this.session !== session || !this.connected) {
      this.replyFailure(session, id, 'stale_session');
      return;
    }
    if (!isPositiveSafeInt(id) || id <= this.lastChildId) {
      this.replyFailure(session, id, 'invalid_command');
      return;
    }
    // 纵深防御：接线层解析过的命令在这里按同一规则复验，未知形状整条拒绝。
    const checked = parseProjectCommand(command);
    if (checked === null) {
      this.replyFailure(session, id, 'invalid_command');
      return;
    }
    this.lastChildId = id;
    if (this.inFlight >= PARENT_MAX_IN_FLIGHT) {
      this.replyFailure(session, id, 'bridge_busy');
      return;
    }
    if (checked.type === 'state') {
      this.enqueueQuery(session, id);
      return;
    }
    this.dispatchMutation(session, id, checked);
  }

  private replyFailure(session: string, id: number, code: ParentBridgeErrorCode): void {
    // 非法 id 无法构造回执（协议要求 id 为正安全整数），只能整条丢弃。
    if (!isPositiveSafeInt(id)) return;
    this.postReply(session, id, { ok: false, code });
  }

  private postReply(
    session: string,
    id: number,
    result: Extract<Extract<ParentBridgeOutgoing, { type: 'reply' }>['result'], object>,
  ): void {
    this.safePost({ channel: WORKBENCH_DESKTOP_CHANNEL, type: 'reply', session, id, result });
  }

  /** 只向当前 session 投递；轮换后的迟到回执不再进入子页。 */
  private postReplyIfCurrent(session: string, id: number, result: Extract<Extract<ParentBridgeOutgoing, { type: 'reply' }>['result'], object>): void {
    if (this.disposed || this.session !== session) return;
    this.postReply(session, id, result);
  }

  // ---- 状态查询（合并并发） ----

  private enqueueQuery(session: string, id: number): void {
    if (this.queryBatch.length >= PARENT_MAX_QUERY_WAITERS) {
      // 合并等待有界：超量立即按确定性失败拒绝，不排队也不派发。
      this.replyFailure(session, id, 'bridge_busy');
      return;
    }
    this.queryBatch.push({ session, id });
    this.runQueryBatch();
  }

  private runQueryBatch(): void {
    if (this.disposed || this.queryInFlight || this.queryBatch.length === 0) return;
    if (this.inFlight >= PARENT_MAX_IN_FLIGHT) {
      for (const query of this.queryBatch.splice(0, this.queryBatch.length)) {
        this.replyFailure(query.session, query.id, 'bridge_busy');
      }
      return;
    }
    this.queryInFlight = true;
    this.inFlight += 1;
    const generation = this.loadGeneration;
    const entry: PendingEntry = {
      key: 'query',
      session: '',
      id: 0,
      kind: 'query',
      awaitingChild: true,
      settled: false,
      cancelTimer: null,
    };
    this.pending.set(entry.key, entry);
    // 在途期间新到的查询并入同一批次，共享本次回执；完成时统一取出。
    const respond = (result: Extract<Extract<ParentBridgeOutgoing, { type: 'reply' }>['result'], object>): void => {
      if (generation !== this.loadGeneration || this.disposed) return;
      for (const query of this.queryBatch.splice(0, this.queryBatch.length)) {
        this.postReplyIfCurrent(query.session, query.id, result);
      }
    };
    entry.cancelTimer = this.options.delay(() => {
      if (entry.settled) return;
      entry.awaitingChild = false;
      // 查询超时：只给等待方固定失败，不解除任何锁，也没有未结记录。
      respond({ ok: false, code: 'request_timeout' });
      this.finishQuery(entry);
    }, PARENT_REQUEST_TIMEOUT_MS);
    this.options.invokeProject({ type: 'state' }).then(
      (reply) => {
        if (this.disposed) return;
        this.rememberState(reply.state);
        if (generation !== this.loadGeneration) {
          if (!entry.settled) this.finishQuery(entry);
          return;
        }
        this.absorbState(reply.state);
        if (entry.settled) return;
        respond({ ok: true, reply });
        this.finishQuery(entry);
      },
      (failure: ParentBridgeInvokeFailure) => {
        if (entry.settled) return;
        if (generation !== this.loadGeneration || this.disposed) {
          this.finishQuery(entry);
          return;
        }
        const code: ParentBridgeErrorCode = failure === 'invalid_reply' ? 'invalid_reply' : 'unknown_result';
        respond({ ok: false, code });
        this.finishQuery(entry);
      },
    );
  }

  private finishQuery(entry: PendingEntry): void {
    if (entry.cancelTimer !== null) {
      entry.cancelTimer();
      entry.cancelTimer = null;
    }
    entry.settled = true;
    this.pending.delete(entry.key);
    this.queryInFlight = false;
    this.inFlight -= 1;
    this.runQueryBatch();
  }

  // ---- 变更命令（未结记录 + 超时兜底） ----

  private dispatchMutation(session: string, id: number, command: WorkbenchProjectCommandBody): void {
    const generation = this.loadGeneration;
    const fence = FENCE_COMMAND_TYPES.has(command.type);
    // 未结登记有界：普通变更超量按确定性拒绝且不派发；恢复围栏始终放行，
    // 保证被锁会话始终保有可用的恢复入口。
    if (!fence && this.unsettled.size >= PARENT_MAX_UNSETTLED) {
      this.replyFailure(session, id, 'bridge_busy');
      return;
    }
    const key = `${session}:${id}`;
    const dispatchSeq = ++this.dispatchSeq;
    if (fence) this.closeSupersededFences();
    // 派发即登记：调用异常/回包无效/超时都按未知保留，自身确定回执或后续
    // 恢复围栏成功才收口。
    this.unsettled.set(key, { session, id, dispatchSeq, fence });
    this.inFlight += 1;
    const entry: PendingEntry = {
      key,
      session,
      id,
      kind: 'mutation',
      awaitingChild: true,
      settled: false,
      cancelTimer: null,
    };
    this.pending.set(key, entry);
    entry.cancelTimer = this.options.delay(() => {
      if (entry.settled) return;
      entry.awaitingChild = false;
      this.postReplyIfCurrent(session, id, { ok: false, code: 'request_timeout' });
      this.finishEntry(entry);
      this.notifyChange();
    }, PARENT_REQUEST_TIMEOUT_MS);
    this.options.invokeProject(command).then(
      (reply) => {
        if (this.disposed) return;
        // 迟到解析同样收口：宿主已给出确定结果，未结记录随之解除；不再投递。
        this.unsettled.delete(key);
        this.rememberState(reply.state);
        if (fence) {
          // 恢复围栏成功：宿主已推进版本并作废此前派发的旧命令与票据，
          // 早于围栏的未结登记（跨 load 保留的旧未知在内）随之收口。
          this.closeUnsettledBefore(dispatchSeq);
          if (generation === this.loadGeneration) this.sessionRecoveryRequired = false;
        }
        if (generation === this.loadGeneration) this.absorbState(reply.state);
        if (entry.settled) return;
        this.finishEntry(entry);
        this.postReplyIfCurrent(session, id, { ok: true, reply });
        this.notifyChange();
      },
      (failure: ParentBridgeInvokeFailure) => {
        // 记录保留：invalid_reply 与已派发异常都不证明未执行。
        if (entry.settled) return;
        this.finishEntry(entry);
        const code: ParentBridgeErrorCode = failure === 'invalid_reply' ? 'invalid_reply' : 'unknown_result';
        this.postReplyIfCurrent(session, id, { ok: false, code });
        this.notifyChange();
      },
    );
  }

  /** 恢复围栏成功：收口所有早于围栏派发的未结登记。 */
  private closeUnsettledBefore(fenceSeq: number): void {
    for (const [key, record] of this.unsettled) {
      if (record.dispatchSeq < fenceSeq) this.unsettled.delete(key);
    }
  }

  /** 新恢复围栏派发即取代旧围栏登记：围栏收口以最新一次为准，过期命令由宿主按版本拒绝。 */
  private closeSupersededFences(): void {
    for (const [key, record] of this.unsettled) {
      if (record.fence) this.unsettled.delete(key);
    }
  }

  private finishEntry(entry: PendingEntry): void {
    if (entry.cancelTimer !== null) {
      entry.cancelTimer();
      entry.cancelTimer = null;
    }
    entry.settled = true;
    this.pending.delete(entry.key);
    this.inFlight -= 1;
  }

  // ---- 宿主状态与主题转发 ----

  /**
   * 宿主事件推送（已通过严格解析）：按修订单调吸收后转发给当前 session。
   * 同修订不同内容的冲突不在父侧裁决，转发交由子页按同规则拒绝。
   * 未连接时本 load 的事件也是有效启动状态：补读不在途即可推进初始化。
   */
  pushHostState(state: WorkbenchProjectState): void {
    if (this.disposed) return;
    this.absorbState(state);
    if (this.connected && this.session !== null) {
      this.safePost({ channel: WORKBENCH_DESKTOP_CHANNEL, type: 'state', session: this.session, state });
      return;
    }
    this.trySendInit();
  }

  /** 主题跟随：null 仅表示初值未知，复位仍使用完整默认三字段。 */
  pushTheme(theme: ParentBridgeTheme | null): void {
    if (this.disposed) return;
    this.theme = theme;
    if (this.connected && this.session !== null) {
      this.safePost({ channel: WORKBENCH_DESKTOP_CHANNEL, type: 'theme', session: this.session, theme });
    }
  }

  private absorbState(state: WorkbenchProjectState): void {
    if (!this.rememberState(state)) return;
    const known = this.knownState;
    if (known !== null && state.revision <= known.revision) return;
    this.knownState = state;
    this.notifyChange();
  }

  private rememberState(state: WorkbenchProjectState): boolean {
    const floor = this.stateFloor;
    if (floor !== null) {
      if (state.revision < floor.revision) return false;
      if (state.revision === floor.revision && (state.dirty !== floor.dirty
          || state.busy !== floor.busy || state.exitBlocked !== floor.exitBlocked)) return false;
    }
    this.stateFloor = state;
    return true;
  }

  private safePost(message: ParentBridgeOutgoing): void {
    try {
      this.options.post(message);
    } catch {
      // 子页窗口可能正在卸载：发送失败只标记，不改变任何记录或锁。
      this.postFailed = true;
    }
  }

  private notifyChange(): void {
    this.options.onChange?.();
  }

  /** 卸载：清理监听期资源与在途计时；未结记录语义上属于宿主侧，不在前端销毁。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.pending.values()) {
      if (entry.cancelTimer !== null) {
        entry.cancelTimer();
        entry.cancelTimer = null;
      }
      entry.settled = true;
    }
    this.pending.clear();
    this.queryBatch.length = 0;
    this.queryInFlight = false;
    this.connected = false;
  }
}
