//! 内置助手纯状态：独立绑定水位、运行账本、请求预算与逻辑关注记账。
//! 不执行 I/O；图读取/编辑一律经共用工具队列，状态变更由 WorkbenchState
//! 的同一受信同步边界串行调用。

use std::{collections::HashSet, fmt};

use super::protocol::{
    AssistantBinding, AssistantDelivery, AssistantPreset, AssistantRun, AssistantRunStatus,
    AssistantState,
};
use crate::generation::core::GenerationCore;
use crate::generation::protocol::{MAX_SAFE_INTEGER, ProjectContext};
use crate::workbench_tools::protocol::ToolsError;

/// 每进程累计 submit 上限；运行记录保留数与之相同，不淘汰仍可确认的未知。
pub(crate) const MAX_RUNS: usize = 64;
/// 单次运行最终模型文字上限。
pub(crate) const MAX_MESSAGE_CHARS: usize = 8_000;
/// 全部运行保留文字总量硬上限。
pub(crate) const MAX_TOTAL_MESSAGE_CHARS: usize = 512_000;
/// 单次运行最多模型 HTTP 调用轮数。
pub(crate) const MAX_MODEL_ROUNDS: u8 = 4;
/// 单次运行最多图工具请求数（含准备读取）。
pub(crate) const MAX_TOOL_REQUESTS: u8 = 8;
/// 终态收口专用水位：任何中间推进都必须至少为它留一步，
/// 保证已出站请求的终结不会被本地水位耗尽改写成可静默退出的失败。
pub(crate) const FINALIZE_RESERVE: u64 = 1;
/// 单次非出站状态推进：本次推进 + 终结水位。
pub(crate) const ADVANCE_RESERVE: u64 = FINALIZE_RESERVE + 1;
/// 实际出站前的推进预算：本轮模型轮次 + 传输证据 + 终结收口。
pub(crate) const OUTBOUND_RESERVE: u64 = FINALIZE_RESERVE + 2;

/// 出站授权绑定；Key 不在此保存，每次出站由 generation 原 owner 重新解析。
#[derive(Clone)]
pub(crate) struct AssistantBindingState {
    pub(crate) context: ProjectContext,
    pub(crate) preset_id: String,
    pub(crate) model: String,
    pub(crate) endpoint: String,
    pub(crate) catalog_revision: u64,
    pub(crate) document_revision: u64,
}

/// 运行账本内部记录；提示词、能力句柄与工具结果不进入状态投影。
pub(crate) struct Run {
    pub(crate) id: String,
    pub(crate) request_id: String,
    pub(crate) revision: u64,
    pub(crate) source: Option<ProjectContext>,
    pub(crate) preset_id: String,
    pub(crate) model: String,
    pub(crate) status: AssistantRunStatus,
    pub(crate) delivery: AssistantDelivery,
    pub(crate) resource_busy: bool,
    pub(crate) acknowledged: bool,
    pub(crate) message: Option<String>,
    pub(crate) code: Option<&'static str>,
    /// 当前工具调用固定的预期 context；成功工具输出会推进图版本。
    pub(crate) context: ProjectContext,
    /// submit 时固定的授权绑定与目录水位。
    pub(crate) binding_revision: u64,
    pub(crate) catalog_revision: u64,
    /// 首次准备读取前为 false；撤权/换代/取消立即封闭后续出站与迟到发布。
    pub(crate) admission_open: bool,
    pub(crate) cancel_requested: bool,
    /// 该运行专属来源能力 grant；服务/输出按它再验。
    pub(crate) grant_id: u64,
    /// 来源能力是否已释放；预览提案保留期间延后撤销，避免回答结束后无法应用。
    pub(crate) grant_released: bool,
    /// 本运行创建且仍可能被用户应用的预览提案 ID；为空才允许在结束时撤权。
    pub(crate) retained_proposals: Vec<String>,
    /// 尚未确认的未知逻辑关注票据；只有显式 acknowledge 才释放。
    pub(crate) attention_id: Option<u64>,
    pub(crate) prompt: String,
    pub(crate) tool_requests: u8,
    pub(crate) tool_sequence: u64,
    pub(crate) model_rounds: u8,
}

impl Run {
    pub(crate) fn terminal(&self) -> bool {
        self.status.terminal()
    }

    fn view(&self) -> AssistantRun {
        AssistantRun {
            id: self.id.clone(),
            request_id: self.request_id.clone(),
            revision: self.revision,
            source: self.source.clone(),
            preset_id: self.preset_id.clone(),
            model: self.model.clone(),
            status: self.status,
            delivery: self.delivery,
            resource_busy: self.resource_busy,
            acknowledged: self.acknowledged,
            message: self.message.clone(),
            code: self.code,
        }
    }
}

/// worker 启动所需的不可变运行输入；不含 Key。
pub(crate) struct RunPlan {
    pub(crate) prompt: String,
    pub(crate) context: ProjectContext,
}

pub(crate) struct AssistantCore {
    pub(crate) revision: u64,
    pub(crate) binding_revision: u64,
    pub(crate) binding: Option<AssistantBindingState>,
    /// 最近一次已同步的 generation 可见水位；首次使用前建立基线。
    pub(crate) synchronized: bool,
    pub(crate) base_document_revision: u64,
    pub(crate) base_open_generation: u64,
    pub(crate) base_catalog_revision: u64,
    /// 已同步的实际图版本；图变化也要推进助手状态 revision，避免同版异内容。
    pub(crate) base_graph_version: u64,
    pub(crate) runs: Vec<Run>,
    pub(crate) runs_total: u64,
    pub(crate) consumed_request_ids: HashSet<String>,
    pub(crate) next_run_sequence: u64,
    pub(crate) message_chars_total: usize,
}

impl Default for AssistantCore {
    fn default() -> Self {
        Self::new()
    }
}

impl AssistantCore {
    pub(crate) fn new() -> Self {
        Self {
            revision: 1,
            binding_revision: 1,
            binding: None,
            synchronized: false,
            base_document_revision: 1,
            base_open_generation: 1,
            base_catalog_revision: 1,
            base_graph_version: 1,
            runs: Vec::new(),
            runs_total: 0,
            consumed_request_ids: HashSet::new(),
            next_run_sequence: 1,
            message_chars_total: 0,
        }
    }

    pub(crate) fn state(&self, generation: &GenerationCore) -> AssistantState {
        let (catalog_revision, entries) = generation.assistant_catalog();
        AssistantState {
            revision: self.revision,
            document_revision: generation.document_revision(),
            document_session: generation.document_session().map(str::to_owned),
            context: generation.context(),
            catalog_revision,
            presets: entries
                .into_iter()
                .map(|entry| AssistantPreset {
                    id: entry.id,
                    label: entry.label,
                    protocol: entry.protocol,
                    endpoint: entry.endpoint,
                    default_model: entry.default_model,
                    credential_available: entry.credential_available,
                    supported: entry.supported,
                })
                .collect(),
            binding_revision: self.binding_revision,
            binding: self.binding.as_ref().map(|binding| AssistantBinding {
                context: binding.context.clone(),
                preset_id: binding.preset_id.clone(),
                model: binding.model.clone(),
                endpoint: binding.endpoint.clone(),
                catalog_revision: binding.catalog_revision,
                transmission_allowed: true,
            }),
            runs: self.runs.iter().map(Run::view).collect(),
            active_resources: self
                .runs
                .iter()
                .filter(|run| run.resource_busy)
                .count()
                .try_into()
                .unwrap_or(u32::MAX),
            exit_blocked: self.blocks_exit(),
        }
    }

    /// 未终结 worker 与未确认未知都阻止静默退出；物理票据另行由 ToolsCore 记账。
    pub(crate) fn blocks_exit(&self) -> bool {
        self.runs.iter().any(|run| {
            !run.terminal()
                || run.attention_id.is_some()
                || !run.acknowledged && run.status == AssistantRunStatus::Unknown
        })
    }

    pub(crate) fn find_run(&self, run_id: &str) -> Option<&Run> {
        self.runs.iter().find(|run| run.id == run_id)
    }

    pub(crate) fn find_run_mut(&mut self, run_id: &str) -> Option<&mut Run> {
        self.runs.iter_mut().find(|run| run.id == run_id)
    }

    pub(crate) fn reserve(&self, steps: u64) -> Result<(), ToolsError> {
        if MAX_SAFE_INTEGER.saturating_sub(self.revision) < steps {
            return Err(ToolsError::BridgeUnavailable);
        }
        Ok(())
    }

    pub(crate) fn bump(&mut self) -> Result<(), ToolsError> {
        self.reserve(1)?;
        self.revision += 1;
        Ok(())
    }

    pub(crate) fn reserve_binding(&self) -> Result<(), ToolsError> {
        if self.binding_revision >= MAX_SAFE_INTEGER {
            return Err(ToolsError::BridgeUnavailable);
        }
        Ok(())
    }

    pub(crate) fn next_run_id(&mut self) -> Result<String, ToolsError> {
        if self.next_run_sequence >= MAX_SAFE_INTEGER {
            return Err(ToolsError::BridgeUnavailable);
        }
        let id = format!("arun-{:x}", self.next_run_sequence);
        self.next_run_sequence += 1;
        Ok(id)
    }

    /// 仅测试边界：把水位推到指定位置，验证封闭耗尽路径。
    #[cfg(test)]
    pub(crate) fn set_revision_for_test(&mut self, revision: u64) {
        self.revision = revision;
    }
}

impl fmt::Debug for AssistantCore {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 提示词、绑定端点与运行正文一律不进入调试输出。
        formatter
            .debug_struct("AssistantCore")
            .field("revision", &self.revision)
            .field("binding_revision", &self.binding_revision)
            .field("has_binding", &self.binding.is_some())
            .field("runs", &self.runs.len())
            .field("runs_total", &self.runs_total)
            .field("message_chars_total", &self.message_chars_total)
            .finish()
    }
}
