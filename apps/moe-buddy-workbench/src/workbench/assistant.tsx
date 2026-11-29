// 助手区：内置模型会话的独立发送许可、指令输入、运行回复与取消/确认，以及
// W2c 图工具的本地受信入口——查看画布/节点能力、提案预览/应用/放弃、协作开关。
// 模型只发控制命令；任何图读取与修改都由共用 tools 围栏完成。默认预览建议，
// 旧画布回答只做标识、不自动写入新图。MCP 控制另见 mcp-panel.tsx。
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AlertTriangle, ChevronDown, Eye, ListTree, RefreshCw, ShieldCheck, ShieldOff, Sparkles, Square } from "lucide-react";

import type { GraphPatch } from "./graph-api";
import { useDesktopStore } from "./desktop-store";
import { getAssistantController, type AssistantStatus } from "./assistant-bridge";
import {
    sameAssistantCanvas,
    sameAssistantContext,
    type AssistantRun,
    type AssistantState,
} from "./assistant-protocol";
import { getToolsController, type ToolsStatus } from "./tools-bridge";
import type { GraphSummary, NodeTypeSummary, ToolOutput } from "./tools-protocol";
import { useWorkbenchStore } from "./workbench-store";

const DISCONNECTED_TOOLS: ToolsStatus = {
    connected: false, state: null, servingRequestId: null, frozen: false, commitUnknown: false,
    awaitingAck: false, recoveryCandidate: null, graphView: null, nodeTypesView: null, viewStale: false, approvedProposalIds: [],
};
const DISCONNECTED_ASSISTANT: AssistantStatus = {
    connected: false, state: null, busy: false, pendingSubmitRequestIds: [], lastFailureCode: null,
};

const OUTPUT_STATUS_TEXT: Record<ToolOutput["status"], string> = {
    read: "已读取", valid: "校验通过", invalid: "校验未通过", preview: "已生成预览",
    committed: "已提交", applied: "已应用", rejected: "已拒绝",
};
const ORIGIN_TEXT: Record<string, string> = { local: "本地", assistant: "助手", mcp: "外部 MCP" };
const RUN_STATUS_TEXT: Record<AssistantRun["status"], string> = {
    queued: "排队中", running: "运行中", waiting_tools: "等待图工具", succeeded: "已完成",
    failed: "失败", cancelled: "本地已结束", unknown: "结果未知",
};
const RUN_CODE_TEXT: Record<NonNullable<AssistantRun["code"]>, string> = {
    provider_rejected: "服务端拒绝了这次请求", transport_unknown: "网络结果尚未确认",
    source_changed: "画布或项目已变化，回答没有发布", cancelled_locally: "已停止本地后续请求，远端可能仍在处理",
    invalid_tool: "工具调用未通过校验", limit_reached: "已达到本地次数或长度上限",
    start_failed: "运行未能开始", editor_unavailable: "当时无法取得可执行的画布",
};
const DELIVERY_TEXT: Record<AssistantRun["delivery"], string> = {
    not_sent: "未发出", unconfirmed: "发送待确认", response_received: "已收到响应",
};

function useToolsStatus(): ToolsStatus {
    const controller = getToolsController();
    return useSyncExternalStore(
        (listener) => controller?.subscribe(listener) ?? (() => undefined),
        () => controller?.getStatus() ?? DISCONNECTED_TOOLS,
        () => DISCONNECTED_TOOLS,
    );
}
function useAssistantStatus(): AssistantStatus {
    const controller = getAssistantController();
    return useSyncExternalStore(
        (listener) => controller?.subscribe(listener) ?? (() => undefined),
        () => controller?.getStatus() ?? DISCONNECTED_ASSISTANT,
        () => DISCONNECTED_ASSISTANT,
    );
}

function patchSummary(patch: GraphPatch): string {
    const parts: string[] = [];
    if (patch.addNodes?.length) parts.push(`新增 ${patch.addNodes.length} 个节点（${patch.addNodes.map((node) => node.title).slice(0, 4).join("、")}${patch.addNodes.length > 4 ? "…" : ""}）`);
    if (patch.updateNodes?.length) parts.push(`更新 ${patch.updateNodes.length} 个节点`);
    if (patch.removeNodeIds?.length) parts.push(`删除 ${patch.removeNodeIds.length} 个节点`);
    if (patch.addConnections?.length) parts.push(`新增 ${patch.addConnections.length} 条连线`);
    if (patch.removeConnectionIds?.length) parts.push(`删除 ${patch.removeConnectionIds.length} 条连线`);
    return parts.length ? parts.join(" · ") : "空修改";
}

function formatCoord(value: number): string { return `${Math.round(value * 100) / 100}`; }

function GraphViewBody({ summary }: { summary: GraphSummary }) {
    return (
        <div className="wb-tools-view" role="group" aria-label="画布读取结果">
            <p>节点 {summary.counts.nodes} · 连线 {summary.counts.connections} · 媒体 {summary.counts.media} · 规则 {summary.counts.rules}{summary.truncated ? " · 输出已截断" : ""}</p>
            <ul>
                {summary.nodes.map((node) => (
                    <li key={node.id}>
                        <span className="wb-tools-view-title">[{node.type}] {node.title}</span>
                        <span className="wb-tools-view-meta">{node.id} · ({formatCoord(node.position.x)}, {formatCoord(node.position.y)}) · {formatCoord(node.width)}×{formatCoord(node.height)}</span>
                        {node.text ? <span className="wb-tools-view-meta">文本 {node.text.length} 字{node.text.truncated ? "（已截断）" : ""}：{node.text.value.slice(0, 80)}{node.text.value.length > 80 ? "…" : ""}</span> : null}
                        {node.media ? <span className="wb-tools-view-meta">{node.media.kind === "image" ? "图片" : "视频"} · {node.media.mimeType} · {node.media.width}×{node.media.height} · {Math.ceil(node.media.bytes / 1024)} KB</span> : null}
                        {node.rule ? <span className="wb-tools-view-meta">角色动作规则（锚点/背景/网格/质检配置）</span> : null}
                    </li>
                ))}
            </ul>
        </div>
    );
}

function NodeTypesViewBody({ types }: { types: NodeTypeSummary[] }) {
    return (
        <div className="wb-tools-view" role="group" aria-label="节点能力">
            <ul>
                {types.map((nodeType) => (
                    <li key={nodeType.type}>
                        <span className="wb-tools-view-title">{nodeType.label}（{nodeType.type}）</span>
                        <span className="wb-tools-view-meta">{nodeType.canCreate ? "可新建" : "不可新建"} · {nodeType.acceptsConnections ? "可连线" : "不可连线"}</span>
                        {nodeType.editableFields.length ? <span className="wb-tools-view-meta">可编辑字段：{nodeType.editableFields.join("、")}</span> : null}
                        {nodeType.parameters.map((parameter) => (
                            <span key={parameter.path} className="wb-tools-view-meta">
                                {parameter.path} · {parameter.kind}
                                {parameter.minimum !== null || parameter.maximum !== null ? ` · ${parameter.minimum ?? "-∞"}~${parameter.maximum ?? "∞"}` : ""}
                                {parameter.maxLength !== null ? ` · 最长 ${parameter.maxLength}` : ""}
                                {parameter.values.length ? ` · ${parameter.values.join("/")}` : ""}
                            </span>
                        ))}
                    </li>
                ))}
            </ul>
        </div>
    );
}

function contextNote(run: AssistantRun, state: AssistantState | null): string {
    if (!run.source) return "准备中：尚未读取画布";
    if (!state?.context || !sameAssistantCanvas(run.source, state.context)) return "来自其他项目或已切换的画布，回答不会写入当前图";
    if (!sameAssistantContext(run.source, state.context)) return "基于较早的画布版本，不会自动改写当前图";
    return "基于当前画布";
}

function RunRow({ run, state, working, controller }: {
    run: AssistantRun;
    state: AssistantState | null;
    working: boolean;
    controller: ReturnType<typeof getAssistantController>;
}) {
    const [pending, setPending] = useState(false);
    const active = run.status === "queued" || run.status === "running" || run.status === "waiting_tools";
    const runAction = async (fn: () => Promise<boolean>) => {
        setPending(true);
        try { await fn(); } finally { setPending(false); }
    };
    const acknowledge = () => {
        const warning = run.status === "unknown"
            ? "确认后只清理本地对这次未知结果的关注，不代表远端已停止，也不代表图已应用。要继续吗？"
            : "清除这条本地运行记录吗？";
        if (window.confirm(warning)) void runAction(() => controller?.acknowledge(run.id) ?? Promise.resolve(false));
    };
    return (
        <article className="wb-assistant-run">
            <div className="wb-assistant-run-head">
                <span className={`wb-chip ${run.status === "unknown" || run.status === "failed" ? "warn" : ""}`}>{RUN_STATUS_TEXT[run.status]}</span>
                <span className="wb-assistant-run-model">{run.model}</span>
            </div>
            <p className="wb-assistant-status">{contextNote(run, state)} · 发送：{DELIVERY_TEXT[run.delivery]}{run.resourceBusy ? " · 仍在处理" : ""}</p>
            {run.status === "succeeded" && run.message ? <p className="wb-assistant-message">{run.message}</p> : null}
            {run.code ? <p className="wb-assistant-code">{RUN_CODE_TEXT[run.code]}</p> : null}
            <div className="wb-assistant-actions">
                {active ? <button type="button" className="wb-btn" disabled={working || pending} onClick={() => void runAction(() => controller?.cancel(run.id) ?? Promise.resolve(false))}><Square className="size-3.5" />停止后续请求</button> : null}
                {!active && !run.acknowledged && run.status !== "succeeded" ? <button type="button" className="wb-btn quiet" disabled={working || pending} onClick={acknowledge}>清除关注</button> : null}
            </div>
        </article>
    );
}

export function AssistantPanel() {
    const [open, setOpen] = useState(false);
    const [working, setWorking] = useState(false);
    const [presetId, setPresetId] = useState("");
    const [model, setModel] = useState("");
    const [prompt, setPrompt] = useState("");
    const toolsController = getToolsController();
    const assistantController = getAssistantController();
    const status = useToolsStatus();
    const assistant = useAssistantStatus();
    const toolsFrozen = useWorkbenchStore((state) => state.toolsEditLocked);
    const desktopSession = useDesktopStore((state) => state.status?.session ?? null);
    const state = status.state;
    const assistantState = assistant.state;
    const collaborationAllowed = state?.collaborationAllowed ?? false;
    const presets = useMemo(() => assistantState?.presets ?? [], [assistantState?.presets]);
    const binding = assistantState?.binding ?? null;
    const selectedPreset = presets.find((preset) => preset.id === presetId) ?? null;
    const bindingMatchesSelection = !!binding && !!selectedPreset
        && binding.presetId === presetId && binding.model === model
        && binding.catalogRevision === assistantState?.catalogRevision
        && (!assistantState?.context || sameAssistantCanvas(binding.context, assistantState.context));
    const hasActiveRun = !!assistantState?.runs.some((run) => run.status === "queued" || run.status === "running" || run.status === "waiting_tools");
    const promptLength = Array.from(prompt).length;
    const canSubmit = !!assistantController && assistant.connected && !!assistantState?.context && bindingMatchesSelection
        && promptLength >= 1 && promptLength <= 4096 && prompt.trim().length > 0
        && !working && !assistant.busy && !assistantState?.exitBlocked && !hasActiveRun
        && assistant.pendingSubmitRequestIds.length === 0 && status.connected;
    const destination = binding?.endpoint
        ?? (selectedPreset ? `${selectedPreset.endpoint.replace(/\/$/, "")}/chat/completions` : "未选择预设");

    // 桌面会话建立/变化后主动读取一次工具状态；后续由父页推送驱动。
    useEffect(() => {
        if (toolsController && desktopSession) void toolsController.refreshState();
    }, [toolsController, desktopSession]);
    useEffect(() => {
        if (assistantController && desktopSession) void assistantController.refreshState();
    }, [assistantController, desktopSession]);
    // 选择默认跟随已允许的绑定；用户随后改动即形成“与已授权不一致”的禁发态。
    useEffect(() => {
        if (!assistantState) return;
        if (assistantState.binding) {
            if (!assistantState.presets.some((preset) => preset.id === presetId)) {
                setPresetId(assistantState.binding.presetId);
                setModel(assistantState.binding.model);
            }
            return;
        }
        if (!assistantState.presets.some((preset) => preset.id === presetId)) {
            const next = assistantState.presets.find((preset) => preset.supported && preset.credentialAvailable) ?? assistantState.presets[0];
            setPresetId(next?.id ?? "");
            setModel(next?.defaultModel ?? "");
        }
    }, [assistantState, presetId]);

    const run = async (fn: () => Promise<unknown>) => {
        setWorking(true);
        try { await fn(); } finally { setWorking(false); }
    };

    if (!open) {
        return (
            <button type="button" className="wb-assistant-tab" onClick={() => setOpen(true)}>
                <Sparkles className="size-4" />
                <span>助手</span>
                <span className={`wb-chip ${status.connected ? (toolsFrozen ? "warn" : "") : "warn"}`}>{status.connected ? (toolsFrozen ? "围栏中" : "可用") : "未连接"}</span>
            </button>
        );
    }

    return (
        <section className="wb-assistant-panel" aria-label="助手">
            <header className="wb-assistant-head">
                <div className="flex items-center gap-2">
                    <Sparkles className="size-4" />
                    <span className="wb-assistant-title">助手</span>
                    <span className={`wb-chip ${assistant.connected ? "" : "warn"}`}>{assistant.connected ? "模型可配置" : "模型未连接"}</span>
                </div>
                <button type="button" className="wb-btn" title="收起" aria-label="收起助手" onClick={() => setOpen(false)}>
                    <ChevronDown className="size-4" />
                </button>
            </header>
            <div className="wb-assistant-body">
                <div className="wb-tools-section" role="group" aria-label="模型与发送许可">
                    <p className="wb-tools-row-label">模型发送</p>
                    {!assistant.connected ? <p className="wb-assistant-status">模型助手需要已连接的桌面工作台。这里不会直接连接网络。</p> : null}
                    {assistant.connected && !assistantState?.context ? (
                        <div className="wb-assistant-consent on">
                            <p>当前项目还没有可同步的画布。先读取画布，之后才能允许发送或开启 MCP。</p>
                            <button type="button" className="wb-btn" disabled={working || !status.connected} onClick={() => void run(() => assistantController?.ensureContext() ?? Promise.resolve(false))}>读取画布建立上下文</button>
                        </div>
                    ) : null}
                    <label className="wb-generation-field"><span>用途预设</span>
                        <select className="wb-input" value={presetId} disabled={!assistant.connected || !presets.length || working || assistant.busy} onChange={(event) => {
                            const next = presets.find((item) => item.id === event.target.value);
                            setPresetId(event.target.value);
                            setModel(next?.defaultModel ?? "");
                        }}>
                            {!presets.length ? <option value="">没有可用预设</option> : presets.map((preset) => (
                                <option key={preset.id} value={preset.id}>{preset.label}{preset.credentialAvailable ? "" : " · 无可用凭据"}{preset.supported ? "" : " · 不支持"}</option>
                            ))}
                        </select>
                    </label>
                    <label className="wb-generation-field"><span>模型</span>
                        <input className="wb-input" value={model} maxLength={256} disabled={!assistant.connected || working || assistant.busy || !selectedPreset} onChange={(event) => setModel(event.target.value)} />
                    </label>
                    <div className="wb-generation-binding" aria-live="polite">
                        <span className={`wb-chip ${bindingMatchesSelection ? "warn" : ""}`}>{bindingMatchesSelection ? "已允许发送" : binding ? "允许与当前选择不一致" : "未允许发送"}</span>
                        <span>目的地址：{destination}</span>
                        {binding ? <span>模型：{binding.model} · 更新于目录状态 {binding.catalogRevision}</span> : null}
                    </div>
                    <div className={`wb-generation-consent${bindingMatchesSelection ? " on" : ""}`}>
                        <p>允许后，每次提交会把这条输入、当前画布的文字、标题、位置、尺寸、规则与连线摘要，以及固定参数发送到上述目的地址；不包含伙伴聊天、人设或私密记忆。画布修改仍先出预览，由你逐条应用。</p>
                        <div className="wb-tools-row">
                            {bindingMatchesSelection ? null : <button type="button" className="wb-btn" disabled={!assistant.connected || !assistantState?.context || !selectedPreset?.supported || !selectedPreset?.credentialAvailable || !model || working || assistant.busy || assistantState?.exitBlocked} onClick={() => void run(() => assistantController?.authorize(presetId, model) ?? Promise.resolve(false))}><ShieldCheck className="size-4" />{binding ? "更新发送允许" : "单独允许发送"}</button>}
                            {binding ? <button type="button" className="wb-btn danger" disabled={working || assistant.busy || assistantState?.exitBlocked} onClick={() => void run(() => assistantController?.revoke() ?? Promise.resolve(false))}><ShieldOff className="size-4" />撤回发送允许</button> : null}
                        </div>
                    </div>
                    {binding && !bindingMatchesSelection ? <p className="wb-assistant-code" role="alert">当前预设或模型与已允许的不一致。请更新允许后再发送，不会沿用旧绑定。</p> : null}
                </div>

                <div className="wb-tools-section" role="group" aria-label="指令">
                    <label className="wb-generation-field"><span>指令</span>
                        <textarea className="wb-input wb-textarea" rows={3} maxLength={4096} value={prompt} disabled={!assistant.connected || working || assistant.busy || assistantState?.exitBlocked} placeholder="说明想怎样调整当前画布" onChange={(event) => setPrompt(event.target.value)} />
                    </label>
                    <div className="wb-tools-row">
                        <button type="button" className="wb-btn primary" disabled={!canSubmit} onClick={() => void run(async () => {
                            const controller = assistantController;
                            if (!controller) return;
                            if (await controller.submit(prompt, { presetId, model })) setPrompt("");
                        })}>{working || assistant.busy ? "处理中…" : "发送指令"}</button>
                        <span className="wb-assistant-status">{promptLength}/4096</span>
                    </div>
                    {!status.connected ? <p className="wb-assistant-status">发送前需要图工具连接可用。</p> : null}
                    {hasActiveRun ? <p className="wb-assistant-status">已有运行中的请求；完成、取消或确认后才能再次发送。</p> : null}
                    {assistant.pendingSubmitRequestIds.length ? (
                        <div className="wb-assistant-recovery" role="status">
                            <p><AlertTriangle className="size-3.5" />提交结果待确认。请读取状态核对，不会自动重发。请求编号：{assistant.pendingSubmitRequestIds.join("、")}</p>
                            <div className="wb-tools-row">
                                <button type="button" className="wb-btn" disabled={working} onClick={() => void run(() => assistantController?.resolvePendingSubmits() ?? Promise.resolve(false))}><RefreshCw className="size-4" />读取状态核对</button>
                                <button type="button" className="wb-btn quiet" disabled={working} onClick={() => {
                                    if (!window.confirm("只放弃等待这次提交的确认，不证明请求未执行；如果运行已登记，仍会出现在运行记录中。继续吗？")) return;
                                    for (const requestId of assistant.pendingSubmitRequestIds) assistantController?.abandonPendingSubmit(requestId);
                                }}>放弃等待</button>
                            </div>
                        </div>
                    ) : null}
                </div>

                <div className="wb-tools-section" role="group" aria-label="运行记录">
                    <p className="wb-tools-row-label">运行记录（{assistantState?.runs.length ?? 0}）</p>
                    {assistantState?.runs.length
                        ? assistantState.runs.slice().reverse().slice(0, 12).map((runItem) => (
                            <RunRow key={runItem.id} run={runItem} state={assistantState} working={working} controller={assistantController} />
                        ))
                        : <p className="wb-assistant-status">暂无运行。发送后，最终已接纳的回复会显示在这里。</p>}
                </div>

                <div className="wb-tools-section" role="group" aria-label="查看能力">
                    <div className="wb-tools-row">
                        <button type="button" className="wb-btn" disabled={!status.connected || working || toolsFrozen} title="读取当前画布摘要" onClick={() => void run(() => toolsController?.requestLocalTool("graph") ?? Promise.resolve(false))}>
                            <Eye className="size-4" />查看画布
                        </button>
                        <button type="button" className="wb-btn" disabled={!status.connected || working || toolsFrozen} title="读取节点目录" onClick={() => void run(() => toolsController?.requestLocalTool("nodeTypes") ?? Promise.resolve(false))}>
                            <ListTree className="size-4" />节点能力
                        </button>
                    </div>
                    {status.viewStale ? <p className="wb-assistant-status">画布已变化，上次读取结果可能过期，可重新查看。</p> : null}
                    {status.graphView?.summary ? <GraphViewBody summary={status.graphView.summary} /> : null}
                    {status.nodeTypesView?.types ? <NodeTypesViewBody types={status.nodeTypesView.types} /> : null}
                </div>

                <div className="wb-tools-section" role="group" aria-label="协作编辑">
                    <div className="wb-tools-row">
                        <span className="wb-tools-row-label">协作编辑</span>
                        <button
                            type="button"
                            className="wb-btn"
                            aria-pressed={collaborationAllowed}
                            disabled={!status.connected || !state?.context || working}
                            title={collaborationAllowed ? "关闭后立即封闭旧的直接提交资格" : "开启后后续请求可直接提交受控草稿（整体可撤销）"}
                            onClick={() => void run(() => toolsController?.setCollaboration(!collaborationAllowed) ?? Promise.resolve(false))}
                        >
                            {collaborationAllowed ? "已开启" : "已关闭"}
                        </button>
                    </div>
                    <p className="wb-assistant-status">默认关闭：建议只生成预览，由你逐条应用或放弃；开启后模型可直接应用整组可撤销草稿。发送允许与协作编辑彼此独立。</p>
                </div>

                <div className="wb-tools-section" role="group" aria-label="修改提案">
                    <p className="wb-tools-row-label">修改提案（{state?.proposals.length ?? 0}）</p>
                    {state?.proposals.length
                        ? state.proposals.slice().reverse().map((proposal) => {
                            const reserved = status.approvedProposalIds.includes(proposal.id);
                            return (
                                <article key={proposal.id} className="wb-tools-proposal">
                                    <p className="wb-tools-proposal-summary">{patchSummary(proposal.patch)}</p>
                                    <p className="wb-assistant-status">来源：{ORIGIN_TEXT[proposal.origin] ?? proposal.origin} · 批次 {proposal.batchId}</p>
                                    <div className="wb-tools-row">
                                        {reserved
                                            ? <span className="wb-chip warn">已请求应用，等待执行</span>
                                            : <button type="button" className="wb-btn primary" disabled={working || toolsFrozen || !status.connected} onClick={() => void run(() => toolsController?.approveProposal(proposal.id) ?? Promise.resolve(false))}>应用这组修改</button>}
                                        <button type="button" className="wb-btn quiet" disabled={working || reserved} onClick={() => void run(() => toolsController?.dismissProposal(proposal.id) ?? Promise.resolve(false))}>放弃</button>
                                    </div>
                                </article>
                            );
                        })
                        : <p className="wb-assistant-status">暂无提案。助手与外部工具的整组修改会先在这里出预览。</p>}
                </div>

                {status.state?.outputs.length ? (
                    <div className="wb-tools-section" role="group" aria-label="最近工具输出">
                        <p className="wb-tools-row-label">最近工具输出</p>
                        <ul className="wb-tools-outputs">
                            {status.state.outputs.slice(-5).reverse().map((output) => (
                                <li key={`${output.requestId}:${output.status}`}>{OUTPUT_STATUS_TEXT[output.status]}{output.code ? ` · ${output.code}` : ""}{output.issues.length ? ` · ${output.issues.length} 项问题` : ""}</li>
                            ))}
                        </ul>
                    </div>
                ) : null}

                <p className="wb-assistant-status">状态：{assistant.connected ? "模型控制已连接" : "模型控制未连接"} · 发送需要单独允许 · 画布提交需你确认 · 生成与素材采用仍走生成入口</p>
            </div>
        </section>
    );
}

/** 工具围栏遮罩：恢复与明确丢弃入口在遮罩上保持可操作，不允许永久锁死。 */
export function ToolsLockOverlay() {
    const controller = getToolsController();
    const status = useToolsStatus();
    const [working, setWorking] = useState(false);
    const committed = status.commitUnknown || !!status.state?.delivery;

    useEffect(() => { setWorking(false); }, [status.servingRequestId, status.commitUnknown, status.state?.delivery?.requestId]);

    if (!controller || !committed) {
        return (
            <div className="wb-tools-overlay" role="alertdialog" aria-modal="true" aria-label="图工具围栏">
                <div className="wb-tools-overlay-card">
                    <header><Sparkles className="size-4" /><strong>图工具执行中</strong></header>
                    <p>正在按同步围栏服务图工具请求，画布暂时锁定。</p>
                </div>
            </div>
        );
    }

    const run = async (fn: () => Promise<unknown>) => {
        setWorking(true);
        try { await fn(); } finally { setWorking(false); }
    };
    const candidate = status.recoveryCandidate;
    return (
        <div className="wb-tools-overlay" role="alertdialog" aria-modal="true" aria-label="待恢复的图提交">
            <div className="wb-tools-overlay-card">
                <header>
                    <Sparkles className="size-4" />
                    <strong>存在待处置的图提交</strong>
                </header>
                <p>图工具的提交结果尚未确认，画布保持锁定。读取状态不会解锁；恢复会安装已提交的图（可整体撤销），丢弃会新建空项目并放弃恢复。</p>
                <div className="wb-tools-row">
                    <button type="button" className="wb-btn" disabled={working} onClick={() => void run(() => controller.resolveUnknown())}>读取状态</button>
                    {candidate
                        ? <button type="button" className="wb-btn primary" disabled={working} onClick={() => { if (window.confirm("使用桌面读取的完整项目恢复画布吗？恢复后会确认交付并重新取得编辑租约。")) controller.chooseRecoveredProject(); }}>确认恢复已提交的图</button>
                        : <button type="button" className="wb-btn" disabled={working || !status.state?.delivery} onClick={() => void run(() => controller.recoverDelivery())}>读取已提交记录</button>}
                    {controller.discardable() ? <button type="button" className="wb-btn danger" disabled={working} onClick={() => { if (window.confirm("放弃恢复并新建空项目吗？已提交未交付的图将被明确丢弃。")) void run(() => controller.discardRecovery()); }}>新建空项目（放弃恢复）</button> : null}
                </div>
                {candidate ? <p className="wb-assistant-status">已读取候选记录（批次 {status.state?.delivery?.batchId ?? candidate.requestId}），确认后安装。</p> : null}
            </div>
        </div>
    );
}
