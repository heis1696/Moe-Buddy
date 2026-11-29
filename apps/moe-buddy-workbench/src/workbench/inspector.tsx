// 属性面板：随选中对象出现，可收起；规则节点在这里配置锚点/背景/网格/留白/质检。
import { useEffect, useRef, useState } from "react";
import { PanelRightClose, PanelRightOpen } from "lucide-react";

import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { WORKBENCH_LIMITS } from "./limits";
import { isRuleNode, normalizeCharacterActionRule, ruleBackgroundLabel, type CharacterActionRule } from "./rule-node";
import { useWorkbenchStore } from "./workbench-store";
const FONT_SIZES = [12, 14, 16, 18, 20, 24];

const TYPE_LABELS: Record<string, string> = {
    [CanvasNodeType.Image]: "图片",
    [CanvasNodeType.Text]: "文本",
    [CanvasNodeType.Video]: "视频",
    [CanvasNodeType.Audio]: "音频",
    [CanvasNodeType.Config]: "配置",
    [CanvasNodeType.Group]: "分组",
    "rule:character-action": "角色动作规则",
};

function formatBytes(bytes: number) {
    if (!bytes || bytes <= 0) return "";
    const units = ["B", "KB", "MB", "GB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    const rounded = value >= 10 || unit === 0 ? Math.round(value) : Math.round(value * 10) / 10;
    return `${rounded} ${units[unit]}`;
}

function NumberField({
    label,
    value,
    min,
    max,
    step = 1,
    onChange,
}: {
    label: string;
    value: number;
    min: number;
    max: number;
    step?: number;
    onChange: (value: number) => void;
}) {
    const [draft, setDraft] = useState(String(value));
    const cancelBlur = useRef(false);
    useEffect(() => setDraft(String(value)), [value]);
    const commit = () => {
        if (cancelBlur.current) {
            cancelBlur.current = false;
            return;
        }
        const parsed = Number(draft);
        if (!Number.isFinite(parsed)) {
            setDraft(String(value));
            return;
        }
        const clamped = Math.min(max, Math.max(min, parsed));
        // 先回显模型值再提交：提交被门/校验拒绝时，输入框与模型保持一致；
        // 接受时由 value 变化的副作用刷新为最新值。
        setDraft(String(value));
        if (clamped !== value) onChange(clamped);
    };
    return (
        <label className="wb-number-field">
            <span>{label}</span>
            <input
                className="wb-input"
                type="number"
                inputMode="decimal"
                min={min}
                max={max}
                step={step}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onFocus={() => { cancelBlur.current = false; }}
                onBlur={commit}
                onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                    if (event.key === "Escape") {
                        event.preventDefault();
                        cancelBlur.current = true;
                        setDraft(String(value));
                        event.currentTarget.blur();
                    }
                }}
            />
        </label>
    );
}

function SwitchField({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
    return (
        <div className="wb-switch-row">
            <span className="wb-field-label">{label}</span>
            <button type="button" role="switch" aria-checked={checked} aria-label={label} className={`wb-switch${checked ? " on" : ""}`} onClick={() => onChange(!checked)}>
                <span className="wb-switch-dot" />
            </button>
        </div>
    );
}

function HexColorField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
    const [draft, setDraft] = useState(value);
    useEffect(() => setDraft(value), [value]);
    const commit = () => {
        // 先回显模型值：提交被门/校验拒绝时输入框与模型一致；接受时由副作用刷新。
        setDraft(value);
        if (/^#[0-9a-fA-F]{6}$/.test(draft) && draft !== value) onChange(draft);
    };
    return (
        <div className="wb-color-row">
            <span className="wb-color-swatch" style={{ background: value }} />
            <input
                className="wb-input"
                value={draft}
                maxLength={7}
                spellCheck={false}
                aria-label="背景颜色"
                onChange={(event) => setDraft(event.target.value)}
                onBlur={commit}
                onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                }}
            />
        </div>
    );
}

// 编辑中的输入走本地草稿：store 提交被桌面门控延迟时，连续输入不丢首字符、不串目标。
function DraftTextField({
    id,
    className,
    value,
    rows,
    maxLength,
    ariaLabel,
    onCommit,
}: {
    id: string;
    className: string;
    value: string;
    rows?: number;
    maxLength?: number;
    ariaLabel: string;
    onCommit: (value: string) => void;
}) {
    const [draft, setDraft] = useState(value);
    useEffect(() => setDraft(value), [value]);
    return (
        <input
            id={id}
            className={className}
            value={draft}
            maxLength={maxLength}
            aria-label={ariaLabel}
            onChange={(event) => {
                setDraft(event.target.value);
                onCommit(event.target.value);
            }}
        />
    );
}

function DraftTextArea({ id, className, value, rows, maxLength, onCommit }: { id: string; className: string; value: string; rows: number; maxLength: number; onCommit: (value: string) => void }) {
    const [draft, setDraft] = useState(value);
    useEffect(() => setDraft(value), [value]);
    return (
        <textarea
            id={id}
            className={className}
            rows={rows}
            maxLength={maxLength}
            value={draft}
            onChange={(event) => {
                setDraft(event.target.value);
                onCommit(event.target.value);
            }}
        />
    );
}

function RuleInspector({ node }: { node: CanvasNodeData }) {
    const updateNodeMetadata = useWorkbenchStore((state) => state.updateNodeMetadata);
    // 受控规则草稿：包含此前全部待决字段，等待握手期间连续修改不丢字段。
    // 切目标由外层 key 重挂载重置；模型推进（提交成功/撤销）后跟随模型值；提交被拒时回显模型值。
    const committedRule = normalizeCharacterActionRule(node.metadata?.rule);
    const [ruleDraft, setRuleDraft] = useState(() => normalizeCharacterActionRule(node.metadata?.rule));
    useEffect(() => {
        setRuleDraft(normalizeCharacterActionRule(node.metadata?.rule));
    }, [node.metadata?.rule]);
    const update = (mutate: (draft: CharacterActionRule) => void) => {
        const draft = normalizeCharacterActionRule(ruleDraft);
        mutate(draft);
        const next = normalizeCharacterActionRule(draft);
        setRuleDraft(next);
        if (!updateNodeMetadata(node.id, { rule: next })) setRuleDraft(committedRule);
    };

    return (
        <>
            <div className="wb-inspector-section">
                <div className="wb-section-head">
                    <span>锚点</span>
                    <span className="wb-chip">一致性</span>
                </div>
                <div className="wb-row-2">
                    <label className="wb-field">
                        <span className="wb-field-label">模式</span>
                        <select className="wb-input" value={ruleDraft.anchor.mode} onChange={(event) => update((draft) => (draft.anchor.mode = event.target.value as CharacterActionRule["anchor"]["mode"]))}>
                            <option value="feet">脚底</option>
                            <option value="center">中心</option>
                        </select>
                    </label>
                    <NumberField label="容差 px" value={ruleDraft.anchor.tolerancePx} min={0} max={512} onChange={(value) => update((draft) => (draft.anchor.tolerancePx = value))} />
                </div>
                <div className="wb-row-2">
                    <NumberField label="偏移 X" value={ruleDraft.anchor.offsetX} min={-100000} max={100000} onChange={(value) => update((draft) => (draft.anchor.offsetX = value))} />
                    <NumberField label="偏移 Y" value={ruleDraft.anchor.offsetY} min={-100000} max={100000} onChange={(value) => update((draft) => (draft.anchor.offsetY = value))} />
                </div>
            </div>

            <div className="wb-inspector-section">
                <div className="wb-section-head">
                    <span>背景</span>
                    <span className="wb-inspector-note">{ruleBackgroundLabel(ruleDraft.background.mode)}</span>
                </div>
                <div className="wb-row-2">
                    <label className="wb-field">
                        <span className="wb-field-label">模式</span>
                        <select className="wb-input" value={ruleDraft.background.mode} onChange={(event) => update((draft) => (draft.background.mode = event.target.value as CharacterActionRule["background"]["mode"]))}>
                            <option value="transparent">透明</option>
                            <option value="solid">纯色</option>
                        </select>
                    </label>
                    <NumberField label="容差" value={ruleDraft.background.tolerance} min={0} max={255} onChange={(value) => update((draft) => (draft.background.tolerance = value))} />
                </div>
                <label className="wb-field">
                    <span className="wb-field-label">颜色</span>
                    <HexColorField value={ruleDraft.background.color} onChange={(value) => update((draft) => (draft.background.color = value))} />
                </label>
            </div>

            <div className="wb-inspector-section">
                <div className="wb-section-head">
                    <span>网格</span>
                    <span className="wb-inspector-note">相位 -1 到 1</span>
                </div>
                <SwitchField label="启用网格参考" checked={ruleDraft.grid.enabled} onChange={(checked) => update((draft) => (draft.grid.enabled = checked))} />
                <div className="wb-row-2">
                    <NumberField label="列" value={ruleDraft.grid.columns} min={1} max={64} onChange={(value) => update((draft) => (draft.grid.columns = value))} />
                    <NumberField label="行" value={ruleDraft.grid.rows} min={1} max={64} onChange={(value) => update((draft) => (draft.grid.rows = value))} />
                </div>
                <div className="wb-row-2">
                    <NumberField label="相位 X" value={ruleDraft.grid.phaseX} min={-1} max={1} step={0.05} onChange={(value) => update((draft) => (draft.grid.phaseX = value))} />
                    <NumberField label="相位 Y" value={ruleDraft.grid.phaseY} min={-1} max={1} step={0.05} onChange={(value) => update((draft) => (draft.grid.phaseY = value))} />
                </div>
            </div>

            <div className="wb-inspector-section">
                <div className="wb-section-head">
                    <span>尺寸留白</span>
                    <span className="wb-inspector-note">像素</span>
                </div>
                <div className="wb-row-2">
                    <NumberField label="上" value={ruleDraft.padding.top} min={0} max={4096} onChange={(value) => update((draft) => (draft.padding.top = value))} />
                    <NumberField label="下" value={ruleDraft.padding.bottom} min={0} max={4096} onChange={(value) => update((draft) => (draft.padding.bottom = value))} />
                    <NumberField label="左" value={ruleDraft.padding.left} min={0} max={4096} onChange={(value) => update((draft) => (draft.padding.left = value))} />
                    <NumberField label="右" value={ruleDraft.padding.right} min={0} max={4096} onChange={(value) => update((draft) => (draft.padding.right = value))} />
                </div>
            </div>

            <div className="wb-inspector-section">
                <div className="wb-section-head">
                    <span>质检</span>
                    <span className="wb-chip">QC</span>
                </div>
                <div className="wb-switch-grid">
                    <SwitchField label="锚点" checked={ruleDraft.qc.anchor} onChange={(checked) => update((draft) => (draft.qc.anchor = checked))} />
                    <SwitchField label="背景" checked={ruleDraft.qc.background} onChange={(checked) => update((draft) => (draft.qc.background = checked))} />
                    <SwitchField label="网格" checked={ruleDraft.qc.grid} onChange={(checked) => update((draft) => (draft.qc.grid = checked))} />
                    <SwitchField label="尺寸" checked={ruleDraft.qc.size} onChange={(checked) => update((draft) => (draft.qc.size = checked))} />
                </div>
                <div className="wb-row-2">
                    <NumberField label="最小宽度" value={ruleDraft.qc.minWidth} min={1} max={100000} onChange={(value) => update((draft) => (draft.qc.minWidth = value))} />
                    <NumberField label="最大宽度" value={ruleDraft.qc.maxWidth} min={1} max={100000} onChange={(value) => update((draft) => (draft.qc.maxWidth = value))} />
                    <NumberField label="最小高度" value={ruleDraft.qc.minHeight} min={1} max={100000} onChange={(value) => update((draft) => (draft.qc.minHeight = value))} />
                    <NumberField label="最大高度" value={ruleDraft.qc.maxHeight} min={1} max={100000} onChange={(value) => update((draft) => (draft.qc.maxHeight = value))} />
                </div>
            </div>

            <p className="wb-inspector-callout">规则节点只保存配置，不会触发生成，也不会执行脚本。生成与质检由执行入口处理。</p>
        </>
    );
}

function MediaPreview({ node }: { node: CanvasNodeData }) {
    const content = node.metadata?.content;
    if (!content) return <p className="wb-inspector-meta">未设置内容</p>;
    if (node.type === CanvasNodeType.Image) return <img className="wb-media-preview" src={content} alt={node.title} draggable={false} />;
    if (node.type === CanvasNodeType.Video) return <video className="wb-media-preview" src={content} controls preload="metadata" data-canvas-no-zoom />;
    return null;
}

export function InspectorPanel() {
    const nodes = useWorkbenchStore((state) => state.nodes);
    const connections = useWorkbenchStore((state) => state.connections);
    const selectedNodeIds = useWorkbenchStore((state) => state.selectedNodeIds);
    const selectedConnectionId = useWorkbenchStore((state) => state.selectedConnectionId);
    const renameNode = useWorkbenchStore((state) => state.renameNode);
    const updateNodeContent = useWorkbenchStore((state) => state.updateNodeContent);
    const updateNodeMetadata = useWorkbenchStore((state) => state.updateNodeMetadata);
    const deleteSelection = useWorkbenchStore((state) => state.deleteSelection);
    const deleteConnection = useWorkbenchStore((state) => state.deleteConnection);
    const [collapsed, setCollapsed] = useState(false);

    const selectedNodes = nodes.filter((node) => selectedNodeIds.has(node.id));
    const activeConnection = selectedConnectionId ? connections.find((connection) => connection.id === selectedConnectionId) : undefined;
    const selectionKey = selectedNodes.length === 1 ? `node:${selectedNodes[0].id}` : selectedNodes.length > 1 ? `nodes:${[...selectedNodeIds].sort().join(",")}` : activeConnection ? `connection:${activeConnection.id}` : "";
    const titleOf = (id: string) => nodes.find((node) => node.id === id)?.title || "已删除节点";

    useEffect(() => {
        if (selectionKey) setCollapsed(false);
    }, [selectionKey]);

    if (!selectedNodes.length && !activeConnection) return null;

    if (collapsed) {
        return (
            <aside className="wb-inspector collapsed" aria-label="属性">
                <button type="button" className="wb-inspector-expand" title="展开属性" aria-label="展开属性" onClick={() => setCollapsed(false)}>
                    <PanelRightOpen className="size-4" />
                    <span>属性</span>
                </button>
            </aside>
        );
    }

    return (
        <aside className="wb-inspector" aria-label="属性">
            <div className="wb-inspector-head">
                <span>属性</span>
                <button type="button" className="wb-btn" title="收起属性" aria-label="收起属性" onClick={() => setCollapsed(true)}>
                    <PanelRightClose className="size-4" />
                </button>
            </div>

            {activeConnection ? (
                <div className="wb-inspector-body">
                    <div className="wb-field">
                        <span className="wb-field-label">连线</span>
                        <p className="wb-inspector-line">
                            {titleOf(activeConnection.fromNodeId)} → {titleOf(activeConnection.toNodeId)}
                        </p>
                    </div>
                    <button type="button" className="wb-btn danger wide" onClick={() => deleteConnection(activeConnection.id)}>
                        删除连线
                    </button>
                </div>
            ) : null}

            {selectedNodes.length > 1 ? (
                <div className="wb-inspector-body">
                    <p className="wb-inspector-hint">已选择 {selectedNodes.length} 个节点。可整体拖动，或在此删除。</p>
                    <button type="button" className="wb-btn danger wide" onClick={deleteSelection}>
                        删除所选
                    </button>
                </div>
            ) : null}

            {selectedNodes.length === 1
                ? (() => {
                      const node = selectedNodes[0];
                      const isText = node.type === CanvasNodeType.Text;
                      const isMedia = node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video;
                      const ruleNode = isRuleNode(node);
                      return (
                          // key 按节点身份重挂载：标题/文本/数字/颜色/规则草稿等全部输入缓冲
                          // 随目标切换重建，不能只依赖两个目标 value 相同来沿用旧缓冲。
                          <div className="wb-inspector-body" key={node.id}>
                              <div className="wb-field">
                                  <label className="wb-field-label" htmlFor="wb-inspector-title">
                                      标题
                                  </label>
                                  <DraftTextField
                                      id="wb-inspector-title"
                                      className="wb-input"
                                      value={node.title}
                                      maxLength={WORKBENCH_LIMITS.maxTitleLength}
                                      ariaLabel="节点标题"
                                      onCommit={(value) => renameNode(node.id, value)}
                                  />
                              </div>

                              <div className="wb-inspector-tags">
                                  <span className="wb-chip">{TYPE_LABELS[node.type] || node.type}</span>
                                  {ruleNode ? <span className="wb-chip warn">仅配置</span> : null}
                                  {isMedia ? <span className="wb-chip">本地素材</span> : null}
                              </div>

                              {isText ? (
                                  <>
                                      <div className="wb-field">
                                          <label className="wb-field-label" htmlFor="wb-inspector-content">
                                              内容
                                          </label>
                                          <DraftTextArea
                                              id="wb-inspector-content"
                                              className="wb-input wb-textarea code"
                                              rows={8}
                                              maxLength={WORKBENCH_LIMITS.maxTextContentLength}
                                              value={node.metadata?.content || ""}
                                              onCommit={(value) => updateNodeContent(node.id, value)}
                                          />
                                      </div>
                                      <div className="wb-field">
                                          <label className="wb-field-label" htmlFor="wb-inspector-font">
                                              字号
                                          </label>
                                          <select id="wb-inspector-font" className="wb-input" value={node.metadata?.fontSize || 14} onChange={(event) => updateNodeMetadata(node.id, { fontSize: Number(event.target.value) })}>
                                              {FONT_SIZES.map((size) => (
                                                  <option key={size} value={size}>
                                                      {size}px
                                                  </option>
                                              ))}
                                          </select>
                                      </div>
                                  </>
                              ) : null}

                              {isMedia ? (
                                  <>
                                      <div className="wb-field">
                                          <span className="wb-field-label">预览</span>
                                          <MediaPreview node={node} />
                                      </div>
                                      <div className="wb-field">
                                          <span className="wb-field-label">素材信息</span>
                                          <p className="wb-inspector-meta">
                                              {node.metadata?.naturalWidth || 0} x {node.metadata?.naturalHeight || 0}
                                              {node.metadata?.bytes ? ` · ${formatBytes(node.metadata.bytes)}` : ""}
                                              {node.metadata?.mimeType ? ` · ${node.metadata.mimeType}` : ""}
                                          </p>
                                      </div>
                                  </>
                              ) : null}

                              {ruleNode ? <RuleInspector node={node} /> : null}

                              <div className="wb-field">
                                  <span className="wb-field-label">位置与尺寸</span>
                                  <p className="wb-inspector-meta">
                                      X {Math.round(node.position.x)} · Y {Math.round(node.position.y)} · {Math.round(node.width)} x {Math.round(node.height)}
                                  </p>
                              </div>

                              <button type="button" className="wb-btn danger wide" onClick={deleteSelection}>
                                  删除节点
                              </button>
                          </div>
                      );
                  })()
                : null}
        </aside>
    );
}
