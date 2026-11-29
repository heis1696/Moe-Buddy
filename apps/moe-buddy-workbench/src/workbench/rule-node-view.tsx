// 画布上的“角色动作生成规则”摘要卡：只展示本地参数，不冒充生成结果。
import type { CanvasNodeData } from "@/types/canvas";
import { normalizeCharacterActionRule, ruleAnchorLabel, ruleBackgroundLabel } from "./rule-node";

export function RuleNodeCard({ node }: { node: CanvasNodeData }) {
    const rule = normalizeCharacterActionRule(node.metadata?.rule);
    const qcCount = [rule.qc.anchor, rule.qc.background, rule.qc.grid, rule.qc.size].filter(Boolean).length;

    return (
        <div className="wb-rule-card pointer-events-none">
            <div className="wb-rule-card-head">
                <span>规则配置</span>
                <span className="wb-chip">不执行生成</span>
            </div>
            <div className="wb-rule-card-grid">
                <span>锚点</span>
                <span>
                    {ruleAnchorLabel(rule.anchor.mode)} · 偏移 {rule.anchor.offsetX}, {rule.anchor.offsetY} · 容差 {rule.anchor.tolerancePx}px
                </span>
                <span>背景</span>
                <span>
                    {ruleBackgroundLabel(rule.background.mode)}
                    {rule.background.mode === "solid" ? ` · ${rule.background.color}` : ""} · 容差 {rule.background.tolerance}
                </span>
                <span>网格</span>
                <span>
                    {rule.grid.enabled ? `${rule.grid.columns} × ${rule.grid.rows}` : "已关闭"} · 相位 {rule.grid.phaseX.toFixed(2)} / {rule.grid.phaseY.toFixed(2)}
                </span>
                <span>留白</span>
                <span>
                    {rule.padding.top} / {rule.padding.right} / {rule.padding.bottom} / {rule.padding.left}
                </span>
                <span>质检</span>
                <span>
                    {qcCount} 项 · {rule.qc.minWidth}–{rule.qc.maxWidth} × {rule.qc.minHeight}–{rule.qc.maxHeight}
                </span>
            </div>
            <div className="wb-rule-card-foot">仅保存参数，生成与质检由执行入口处理</div>
        </div>
    );
}
