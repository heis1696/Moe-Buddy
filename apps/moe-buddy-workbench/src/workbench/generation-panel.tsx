import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ChevronDown, Image as ImageIcon, RefreshCw, ShieldCheck, ShieldOff, Sparkles, Video, X } from "lucide-react";

import { useDesktopStore } from "./desktop-store";
import { getGenerationController } from "./generation-bridge";
import type { GenerationPurpose, TaskView } from "./generation-protocol";
import { useWorkbenchStore } from "./workbench-store";

const PURPOSE_LABEL: Record<GenerationPurpose, string> = { image: "图片", video: "视频" };
const TASK_LABEL: Record<TaskView["status"], string> = { queued: "排队中", running: "生成中", succeeded: "已完成", failed: "失败", cancelled: "本地已结束", unknown: "结果未知" };
const SIZES: Record<GenerationPurpose, string[]> = { image: ["1024x1024", "1536x1024", "1024x1536"], video: ["1280x720", "720x1280"] };
const DISCONNECTED_STATUS = { connected: false, state: null, preview: null, adoptionUnknown: false, recoveryProject: null, recoveryContext: null, recoveryDocumentRevision: null, recoveryStamp: null, busy: false, unknownRequestId: null } as const;

function useGenerationStatus() {
    const controller = getGenerationController();
    return useSyncExternalStore(
        (listener) => controller?.subscribe(listener) ?? (() => undefined),
        () => controller?.getStatus() ?? DISCONNECTED_STATUS,
        () => DISCONNECTED_STATUS,
    );
}

function TaskRow({ task, controller, onPreview }: { task: TaskView; controller: NonNullable<ReturnType<typeof getGenerationController>>; onPreview: (id: string) => void }) {
    const [pending, setPending] = useState(false);
    const run = async (fn: () => Promise<boolean>) => { setPending(true); try { await fn(); } finally { setPending(false); } };
    const abandon = () => {
        const warning = task.status === "unknown"
            ? "任务结果仍未知。放弃后只清理本地关注和结果缓存，不能证明远端已停止。要继续吗？"
            : "放弃这项任务的关注和本地结果吗？";
        if (window.confirm(warning)) void run(() => controller.taskCommand("acknowledge", task.id));
    };
    return (
        <article className="wb-generation-task">
            <div className="wb-generation-task-head">
                <span className={`wb-chip ${task.status === "unknown" ? "warn" : task.status === "failed" ? "danger" : ""}`}>{TASK_LABEL[task.status]}</span>
                <span>{PURPOSE_LABEL[task.purpose]} · {task.model}</span>
                {task.progress !== null ? <span className="wb-generation-progress">{Math.round(task.progress)}%</span> : null}
            </div>
            {task.code ? <p className="wb-generation-code">{task.code === "transport_unknown" ? "远端状态尚未确认" : task.code === "source_changed" ? "来源图已变化" : task.code === "provider_rejected" ? "服务端拒绝了请求" : task.code === "cancelled_locally" ? "已记录本地取消请求，远端状态未确认" : "任务未能完成"}</p> : null}
            <div className="wb-generation-task-actions">
                {task.status === "queued" || task.status === "running" ? <button type="button" className="wb-btn" disabled={pending} onClick={() => void run(() => controller.taskCommand("cancel", task.id))}>请求取消</button> : null}
                {task.canRefresh ? <button type="button" className="wb-btn" disabled={pending} onClick={() => void run(() => controller.taskCommand("refresh", task.id))}><RefreshCw className="size-3.5" />刷新远端</button> : null}
                {task.resultAvailable ? <button type="button" className="wb-btn" disabled={pending} onClick={() => onPreview(task.id)}>预览</button> : null}
                {task.status === "unknown" || task.status === "failed" || task.status === "cancelled" || (task.status === "succeeded" && !task.acknowledged) ? <button type="button" className="wb-btn quiet" disabled={pending} onClick={abandon}>{task.status === "succeeded" ? "放弃结果" : "放弃关注"}</button> : null}
            </div>
        </article>
    );
}

export function GenerationPanel() {
    const [open, setOpen] = useState(false);
    const [purpose, setPurpose] = useState<GenerationPurpose>("image");
    const [presetId, setPresetId] = useState("");
    const [model, setModel] = useState("");
    const [prompt, setPrompt] = useState("");
    const [size, setSize] = useState(SIZES.image[0]);
    const [seconds, setSeconds] = useState(4);
    const [selectedTextNode, setSelectedTextNode] = useState("");
    const [working, setWorking] = useState(false);
    const [mediaDimensions, setMediaDimensions] = useState<{ width: number; height: number } | null>(null);
    const controller = getGenerationController();
    const status = useGenerationStatus();
    const desktopSession = useDesktopStore((state) => state.status?.session ?? null);
    const desktopReady = useDesktopStore((state) => state.active && state.status?.phase === "connected" && !!state.status.session);
    const nodes = useWorkbenchStore((state) => state.nodes);
    const editLocked = useWorkbenchStore((state) => state.generationEditLocked || state.toolsEditLocked);
    const state = status.state;
    const purposePresets = useMemo(() => state?.presets.filter((preset) => preset.supportedPurposes.includes(purpose)) ?? [], [state?.presets, purpose]);
    const binding = state?.bindings.find((candidate) => candidate.purpose === purpose);
    const selectedPreset = purposePresets.find((candidate) => candidate.id === presetId);
    const bindingMatchesSelection = !!binding && !!selectedPreset && binding.transmissionAllowed && binding.presetId === selectedPreset.id
        && binding.model === model && binding.catalogRevision === state?.catalogRevision;
    const textNodes = useMemo(() => nodes.filter((node) => node.type === "text"), [nodes]);

    useEffect(() => { if (controller && desktopSession) void controller.refreshState(); }, [controller, desktopSession]);
    useEffect(() => {
        if (!purposePresets.some((preset) => preset.id === presetId)) {
            const next = purposePresets[0];
            setPresetId(next?.id ?? "");
            setModel(next?.defaultModel ?? "");
        }
    }, [purposePresets, presetId]);
    useEffect(() => setSize(SIZES[purpose][0]), [purpose]);
    useEffect(() => {
        if (!selectedTextNode) return;
        const node = textNodes.find((candidate) => candidate.id === selectedTextNode);
        if (node) setPrompt(node.metadata?.content ?? "");
        else setSelectedTextNode("");
    }, [selectedTextNode, textNodes]);

    if (!open) return <button type="button" className="wb-generation-tab" onClick={() => setOpen(true)}><Sparkles className="size-4" /><span>生成</span><span className="wb-chip warn">{status.connected ? (binding?.transmissionAllowed ? "已允许" : "未授权") : "未连接"}</span></button>;
    const endpoint = selectedPreset ? `${selectedPreset.endpoint.replace(/\/$/, "")}${purpose === "image" ? "/images/generations" : "/videos"}` : "未选择预设";
    const selectedTask = state?.tasks.find((task) => task.id === status.preview?.taskId);
    const doSubmit = async () => {
        if (!controller) return;
        const source = selectedTextNode || null;
        if (source) {
            const sourceText = textNodes.find((node) => node.id === source)?.metadata?.content;
            if (sourceText !== prompt) { useWorkbenchStore.getState().notify("warn", "提示词与所选文本节点不一致，请重新选择或清除来源。"); return; }
        }
        setWorking(true);
        try {
            const ok = await controller.submit({ purpose, prompt, size, seconds: purpose === "video" ? seconds : null, sourceNodeId: source, requestId: crypto.randomUUID(), presetId: selectedPreset?.id ?? "", model });
            if (ok) setPrompt("");
        } finally { setWorking(false); }
    };
    const authorize = async () => {
        if (!controller || !selectedPreset) return;
        setWorking(true);
        try { await controller.authorize(purpose, selectedPreset.id, model); } finally { setWorking(false); }
    };
    const revoke = async () => {
        if (!controller) return;
        setWorking(true);
        try { await controller.revoke(purpose); } finally { setWorking(false); }
    };
    const previewTask = async (id: string) => {
        if (!controller) return;
        setMediaDimensions(null);
        setWorking(true);
        try { await controller.loadResult(id); } finally { setWorking(false); }
    };
    const adopt = async () => {
        if (!controller || !mediaDimensions) return;
        const viewport = useWorkbenchStore.getState().viewport;
        const width = window.innerWidth;
        const height = window.innerHeight;
        const position = { x: Math.round((width / 2 - viewport.x) / viewport.k), y: Math.round((height / 2 - viewport.y) / viewport.k) };
        setWorking(true);
        try { await controller.adoptPreview(position, mediaDimensions.width, mediaDimensions.height); } finally { setWorking(false); }
    };
    const discardPreview = () => controller?.dismissPreview();

    return (
        <section className="wb-generation-panel" aria-label="图片与视频生成">
            <header className="wb-generation-head">
                <div className="flex items-center gap-2"><Sparkles className="size-4" /><strong>图片与视频生成</strong><span className={`wb-chip ${status.connected ? "" : "warn"}`}>{status.connected ? "桌面已连接" : "生成未连接"}</span></div>
                <button type="button" className="wb-btn" aria-label="收起生成面板" title="收起" onClick={() => setOpen(false)}><ChevronDown className="size-4" /></button>
            </header>
            <div className="wb-generation-body">
                {!status.connected ? <p className="wb-generation-note">需要已连接的桌面工作台。这里不会直接连接网络。</p> : null}
                {status.connected && !state?.context ? <p className="wb-generation-note">正在读取当前项目…</p> : null}
                <div className="wb-generation-segment" role="group" aria-label="生成用途">
                    <button type="button" aria-pressed={purpose === "image"} onClick={() => setPurpose("image")}><ImageIcon className="size-4" />图片</button>
                    <button type="button" aria-pressed={purpose === "video"} onClick={() => setPurpose("video")}><Video className="size-4" />视频</button>
                </div>
                <label className="wb-generation-field"><span>用途预设</span><select className="wb-input" value={selectedPreset?.id ?? ""} disabled={!status.connected || !purposePresets.length || working || editLocked} onChange={(event) => { const next = purposePresets.find((item) => item.id === event.target.value); setPresetId(event.target.value); setModel(next?.defaultModel ?? ""); }}>
                    {!purposePresets.length ? <option value="">没有可用预设</option> : purposePresets.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}{preset.credentialAvailable ? "" : " · 无可用凭据"}</option>)}
                </select></label>
                <label className="wb-generation-field"><span>模型</span><input className="wb-input" value={model} maxLength={512} disabled={!status.connected || working || editLocked || !selectedPreset} onChange={(event) => setModel(event.target.value)} /></label>
                <div className="wb-generation-binding" aria-live="polite">
                    <span className={`wb-chip ${bindingMatchesSelection ? "warn" : ""}`}>{bindingMatchesSelection ? "已允许发送" : binding?.transmissionAllowed ? "授权与当前选择不一致" : "未允许发送"}</span>
                    <span>{endpoint}</span>
                </div>
                <div className={`wb-generation-consent${bindingMatchesSelection ? " on" : ""}`}>
                    <p>将发送到上述目的端点：所选模型、{purpose === "image" ? "图片" : "视频"}用途、固定参数和下方提示词。项目图仅由桌面本地校验。</p>
                    {bindingMatchesSelection ? <button type="button" className="wb-btn danger" disabled={working || editLocked} onClick={() => void revoke()}><ShieldOff className="size-4" />撤回允许</button>
                        : <button type="button" className="wb-btn" disabled={!status.connected || !selectedPreset?.credentialAvailable || !model.trim() || working || editLocked} onClick={() => void authorize()}><ShieldCheck className="size-4" />{binding?.transmissionAllowed ? "更新发送授权" : "单独允许发送"}</button>}
                </div>
                <label className="wb-generation-field"><span>文本来源</span><select className="wb-input" value={selectedTextNode} disabled={!status.connected || working || editLocked} onChange={(event) => setSelectedTextNode(event.target.value)}>
                    <option value="">手动输入</option>{textNodes.map((node) => <option key={node.id} value={node.id}>{node.title}</option>)}
                </select></label>
                <label className="wb-generation-field"><span>提示词</span><textarea className="wb-input wb-textarea" rows={3} maxLength={8192} value={prompt} disabled={!status.connected || working || editLocked} onChange={(event) => setPrompt(event.target.value)} placeholder="输入要提交的文字" /></label>
                <div className="wb-generation-parameters">
                    <label className="wb-generation-field"><span>尺寸</span><select className="wb-input" value={size} disabled={!status.connected || working || editLocked} onChange={(event) => setSize(event.target.value)}>{SIZES[purpose].map((value) => <option key={value}>{value}</option>)}</select></label>
                    {purpose === "video" ? <label className="wb-generation-field"><span>时长</span><select className="wb-input" value={seconds} disabled={!status.connected || working || editLocked} onChange={(event) => setSeconds(Number(event.target.value))}><option value={4}>4 秒</option><option value={8}>8 秒</option><option value={12}>12 秒</option></select></label> : null}
                </div>
                <button type="button" className="wb-btn primary wide" disabled={!status.connected || !bindingMatchesSelection || !prompt.trim() || Array.from(prompt).length > 4096 || working || editLocked || status.adoptionUnknown} onClick={() => void doSubmit()}>{working ? "处理中…" : `提交${PURPOSE_LABEL[purpose]}任务`}</button>
                {status.unknownRequestId ? <p className="wb-generation-note" role="status">提交结果待确认。请求编号：{status.unknownRequestId}。请读取任务状态，不要重新提交。</p> : null}
                {status.adoptionUnknown ? <div className="wb-generation-recovery"><p>采用结果未知。画布已锁定，读取状态不会自动解锁。</p>{!status.recoveryProject ? <button type="button" className="wb-btn" disabled={working} onClick={() => void controller?.recoverAdoption()}>读取桌面项目</button> : <button type="button" className="wb-btn primary" disabled={working} onClick={() => { if (window.confirm("使用桌面读取的完整项目恢复画布吗？这会结束未知采用的锁定。")) controller?.chooseRecoveryProject(); }}>恢复读取的项目</button>}</div> : null}
                <div className="wb-generation-task-list" aria-label="生成任务">
                    <div className="wb-generation-list-head"><span>任务</span><button type="button" className="wb-btn" disabled={!desktopReady || !controller || working} title="读取任务状态" aria-label="读取任务状态" onClick={() => void controller?.refreshState()}><RefreshCw className="size-4" /></button></div>
                    {state?.tasks.length ? state.tasks.slice().reverse().map((task) => <TaskRow key={task.id} task={task} controller={controller!} onPreview={(id) => void previewTask(id)} />) : <p className="wb-generation-note">暂无任务</p>}
                </div>
            </div>
            {status.preview ? <div className="wb-generation-modal-backdrop" role="presentation">
                <section className="wb-generation-preview" role="dialog" aria-modal="true" aria-label="生成结果预览">
                    <header className="wb-generation-head"><strong>生成结果预览</strong><button type="button" className="wb-btn" aria-label="关闭预览" onClick={discardPreview}><X className="size-4" /></button></header>
                    <div className="wb-generation-preview-media">
                        {status.preview.purpose === "image" ? <img src={status.preview.dataUrl} alt="生成结果" onLoad={(event) => setMediaDimensions({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} onError={() => useWorkbenchStore.getState().notify("error", "图片无法解码，结果没有采用。")} />
                            : <video src={status.preview.dataUrl} controls preload="metadata" onLoadedMetadata={(event) => setMediaDimensions({ width: event.currentTarget.videoWidth, height: event.currentTarget.videoHeight })} onError={() => useWorkbenchStore.getState().notify("error", "视频无法解码，结果没有采用。")} />}
                    </div>
                    <p>{selectedTask ? `${PURPOSE_LABEL[selectedTask.purpose]} · ${status.preview.mimeType} · ${Math.ceil(status.preview.bytes / 1024)} KB` : status.preview.mimeType}</p>
                    <footer><button type="button" className="wb-btn" disabled={working || status.busy} onClick={discardPreview}>稍后处理</button><button type="button" className="wb-btn primary" disabled={!mediaDimensions || !state?.context || working || status.busy || status.adoptionUnknown || editLocked} onClick={() => void adopt()}>{status.busy || editLocked ? "正在采用…" : "采用到画布"}</button></footer>
                </section>
            </div> : null}
        </section>
    );
}
