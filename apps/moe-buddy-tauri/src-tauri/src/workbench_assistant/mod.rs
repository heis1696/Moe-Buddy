//! W2c 内置助手宿主：独立 Chat 预设发送授权、单 worker 有界模型工具循环、
//! 取消/未知/确认与来源复验。图读取/节点目录/校验/编辑全部经 W2c 共用工具队列；
//! 不直接读取 generation 旧快照，也不执行模型自由文本。网络在锁外执行。

pub(crate) mod core;
pub(crate) mod protocol;
#[cfg(test)]
mod tests;
mod worker;

use std::sync::Arc;

use crate::generation::core::AssistantSend;
use crate::generation::protocol::{
    GenerationError, MAX_SAFE_INTEGER, ProjectContext, valid_identifier, valid_model,
    valid_revision,
};
use crate::workbench::{WorkbenchState, WorkbenchStatus};
use crate::workbench_tools::core::GenerationSnapshot;
use crate::workbench_tools::protocol::{ToolCall, ToolOrigin, ToolOutputStatus, ToolsError};
use crate::workbench_tools::source::ToolCapability;

use core::{
    ADVANCE_RESERVE, AssistantBindingState, FINALIZE_RESERVE, MAX_MESSAGE_CHARS, MAX_RUNS,
    MAX_TOTAL_MESSAGE_CHARS, OUTBOUND_RESERVE, Run, RunPlan,
};
use protocol::{
    AssistantCommand, AssistantDelivery, AssistantError, AssistantIpcResult, AssistantReceipt,
    AssistantReceiptOperation, AssistantReply, AssistantRunStatus,
};

pub(crate) use worker::{AssistantSpawn, WorkerStop, dispatch_assistant};

/// 一次助手控制命令的回包与锁外 worker 启动载荷。
pub(crate) struct AssistantOp {
    pub(crate) result: AssistantIpcResult,
    pub(crate) spawn: Option<AssistantSpawn>,
}

impl WorkbenchState {
    // ---- 通知 ----

    pub(crate) fn drain_assistant_emission(&self) -> Option<u64> {
        let mut status = self.lock();
        if status.assistant_dirty {
            status.assistant_dirty = false;
            Some(status.assistant.revision)
        } else {
            None
        }
    }

    // ---- 命令入口 ----

    pub(crate) fn assistant_command(
        self: &Arc<Self>,
        document_revision: Option<u64>,
        command: AssistantCommand,
    ) -> AssistantOp {
        match self.apply_assistant_command(document_revision, command) {
            Ok(op) => op,
            Err(error) => AssistantOp {
                result: AssistantIpcResult::err(error),
                spawn: None,
            },
        }
    }

    fn apply_assistant_command(
        self: &Arc<Self>,
        document_revision: Option<u64>,
        command: AssistantCommand,
    ) -> Result<AssistantOp, AssistantError> {
        match command {
            AssistantCommand::State {} => {
                let mut status = self.lock();
                observe_assistant(&mut status)?;
                let reply = state_reply(&status);
                Ok(AssistantOp {
                    result: AssistantIpcResult::ok(reply),
                    spawn: None,
                })
            }
            AssistantCommand::Authorize {
                context,
                catalog_revision,
                expected_binding_revision,
                preset_id,
                model,
            } => self.assistant_authorize(
                document_revision,
                context,
                catalog_revision,
                expected_binding_revision,
                preset_id,
                model,
            ),
            AssistantCommand::Revoke {
                context,
                expected_binding_revision,
            } => self.assistant_revoke(document_revision, context, expected_binding_revision),
            AssistantCommand::Submit {
                context,
                catalog_revision,
                binding_revision,
                request_id,
                prompt,
            } => self.assistant_submit(
                document_revision,
                context,
                catalog_revision,
                binding_revision,
                request_id,
                prompt,
            ),
            AssistantCommand::Cancel {
                run_id,
                expected_run_revision,
            } => self.assistant_cancel(document_revision, run_id, expected_run_revision),
            AssistantCommand::Acknowledge {
                run_id,
                expected_run_revision,
            } => self.assistant_acknowledge(document_revision, run_id, expected_run_revision),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn assistant_authorize(
        &self,
        document_revision: Option<u64>,
        context: ProjectContext,
        catalog_revision: u64,
        expected_binding_revision: u64,
        preset_id: String,
        model: String,
    ) -> Result<AssistantOp, AssistantError> {
        if !valid_identifier(&preset_id)
            || !valid_model(&model)
            || !valid_revision(catalog_revision)
            || !valid_revision(expected_binding_revision)
            || !valid_context(&context)
        {
            return Err(AssistantError::Tools(ToolsError::InvalidCommand));
        }
        let mut status = self.lock();
        observe_assistant(&mut status)?;
        require_document(&status, document_revision)?;
        if status.exit_owner.is_some() {
            return Err(AssistantError::Tools(ToolsError::ExitInProgress));
        }
        if status.generation.context().as_ref() != Some(&context) {
            return Err(AssistantError::Tools(ToolsError::StaleContext));
        }
        if status.assistant.binding_revision != expected_binding_revision {
            return Err(AssistantError::StaleBinding);
        }
        if status.generation.catalog_revision() != catalog_revision {
            return Err(AssistantError::StaleCatalog);
        }
        let send = status
            .generation
            .resolve_assistant_send(catalog_revision, &preset_id, &model)
            .map_err(map_generation_error)?;
        status
            .assistant
            .reserve(ADVANCE_RESERVE)
            .map_err(AssistantError::Tools)?;
        status
            .assistant
            .reserve_binding()
            .map_err(AssistantError::Tools)?;
        status.assistant.binding = Some(AssistantBindingState {
            context: context.clone(),
            preset_id: preset_id.clone(),
            model: model.clone(),
            endpoint: chat_endpoint(&send),
            catalog_revision,
            document_revision: status.generation.document_revision(),
        });
        status.assistant.binding_revision += 1;
        status.assistant.bump().map_err(AssistantError::Tools)?;
        status.assistant_dirty = true;
        let state = status.assistant.state(&status.generation);
        drop(status);
        Ok(AssistantOp {
            result: AssistantIpcResult::ok(AssistantReply {
                state,
                receipt: Some(AssistantReceipt {
                    operation: AssistantReceiptOperation::Authorize,
                    request_id: None,
                    run_id: None,
                }),
            }),
            spawn: None,
        })
    }

    fn assistant_revoke(
        &self,
        document_revision: Option<u64>,
        context: ProjectContext,
        expected_binding_revision: u64,
    ) -> Result<AssistantOp, AssistantError> {
        if !valid_context(&context) || !valid_revision(expected_binding_revision) {
            return Err(AssistantError::Tools(ToolsError::InvalidCommand));
        }
        let mut status = self.lock();
        observe_assistant(&mut status)?;
        require_document(&status, document_revision)?;
        if status.exit_owner.is_some() {
            return Err(AssistantError::Tools(ToolsError::ExitInProgress));
        }
        if status.assistant.binding_revision != expected_binding_revision {
            return Err(AssistantError::StaleBinding);
        }
        let Some(binding) = status.assistant.binding.as_ref() else {
            return Err(AssistantError::StaleBinding);
        };
        let current = status
            .generation
            .context()
            .ok_or(AssistantError::Tools(ToolsError::StaleContext))?;
        if !same_project(&binding.context, &context) || !same_project(&current, &context) {
            return Err(AssistantError::Tools(ToolsError::StaleContext));
        }
        status
            .assistant
            .reserve(ADVANCE_RESERVE)
            .map_err(AssistantError::Tools)?;
        status
            .assistant
            .reserve_binding()
            .map_err(AssistantError::Tools)?;
        close_active_runs(&mut status)?;
        status.assistant.binding = None;
        status.assistant.binding_revision += 1;
        status.assistant.bump().map_err(AssistantError::Tools)?;
        status.assistant_dirty = true;
        let state = status.assistant.state(&status.generation);
        drop(status);
        Ok(AssistantOp {
            result: AssistantIpcResult::ok(AssistantReply {
                state,
                receipt: Some(AssistantReceipt {
                    operation: AssistantReceiptOperation::Revoke,
                    request_id: None,
                    run_id: None,
                }),
            }),
            spawn: None,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn assistant_submit(
        self: &Arc<Self>,
        document_revision: Option<u64>,
        context: ProjectContext,
        catalog_revision: u64,
        binding_revision: u64,
        request_id: String,
        prompt: String,
    ) -> Result<AssistantOp, AssistantError> {
        if !valid_context(&context)
            || !valid_identifier(&request_id)
            || !valid_revision(catalog_revision)
            || !valid_revision(binding_revision)
            || !valid_prompt(&prompt)
        {
            return Err(AssistantError::Tools(ToolsError::InvalidCommand));
        }
        let mut status = self.lock();
        observe_assistant(&mut status)?;
        require_document(&status, document_revision)?;
        if status.exit_owner.is_some() {
            return Err(AssistantError::Tools(ToolsError::ExitInProgress));
        }
        if status.generation.context().as_ref() != Some(&context) {
            return Err(AssistantError::Tools(ToolsError::StaleContext));
        }
        if status.generation.catalog_revision() != catalog_revision {
            return Err(AssistantError::StaleCatalog);
        }
        if status.assistant.binding_revision != binding_revision {
            return Err(AssistantError::StaleBinding);
        }
        let Some(binding) = status.assistant.binding.as_ref() else {
            return Err(AssistantError::TransmissionDenied);
        };
        if binding.catalog_revision != catalog_revision
            || binding.document_revision != status.generation.document_revision()
            || !same_project(&binding.context, &context)
        {
            return Err(AssistantError::StaleBinding);
        }
        let preset_id = binding.preset_id.clone();
        let model = binding.model.clone();
        let endpoint = binding.endpoint.clone();
        // 出站前重新解析实际目录与进程 Key；缺 Key/来源变化明确拒绝且零出站。
        let send = status
            .generation
            .resolve_assistant_send(catalog_revision, &preset_id, &model)
            .map_err(map_generation_error)?;
        if chat_endpoint(&send) != endpoint {
            return Err(AssistantError::StaleCatalog);
        }
        if status.assistant.runs_total >= MAX_RUNS as u64 || status.assistant.runs.len() >= MAX_RUNS
        {
            return Err(AssistantError::Tools(ToolsError::CapacityExceeded));
        }
        if status.assistant.consumed_request_ids.contains(&request_id) {
            return Err(AssistantError::Tools(ToolsError::DuplicateRequest));
        }
        if status
            .assistant
            .runs
            .iter()
            .any(|run| !run.status.terminal() || run.resource_busy)
        {
            return Err(AssistantError::ResourceBusy);
        }
        status
            .assistant
            .reserve(ADVANCE_RESERVE)
            .map_err(AssistantError::Tools)?;
        let run_id = status
            .assistant
            .next_run_id()
            .map_err(AssistantError::Tools)?;
        let snapshot = GenerationSnapshot::of(&status.generation);
        let grant_id = status
            .tools
            .authorize_source(ToolOrigin::Assistant, &snapshot)
            .map_err(AssistantError::Tools)?;
        let capability = ToolCapability::grant(grant_id, ToolOrigin::Assistant, &snapshot);
        let activity_id = match status.tools.begin_activity() {
            Ok(id) => id,
            Err(error) => {
                status.tools.revoke_source(grant_id);
                return Err(AssistantError::Tools(error));
            }
        };
        let activity =
            crate::workbench_tools::activity::ToolActivity::retain(Arc::clone(self), activity_id);
        let receipt_request_id = request_id.clone();
        status
            .assistant
            .consumed_request_ids
            .insert(request_id.clone());
        status.assistant.runs_total += 1;
        status.assistant.runs.push(Run {
            id: run_id.clone(),
            request_id,
            revision: 1,
            source: None,
            preset_id,
            model,
            status: AssistantRunStatus::Queued,
            delivery: AssistantDelivery::NotSent,
            resource_busy: true,
            acknowledged: false,
            message: None,
            code: None,
            context,
            binding_revision,
            catalog_revision,
            admission_open: true,
            cancel_requested: false,
            grant_id,
            grant_released: false,
            retained_proposals: Vec::new(),
            attention_id: None,
            prompt,
            tool_requests: 0,
            tool_sequence: 0,
            model_rounds: 0,
        });
        status.assistant.bump().map_err(AssistantError::Tools)?;
        status.assistant_dirty = true;
        status.tools_dirty = true;
        let state = status.assistant.state(&status.generation);
        drop(status);
        Ok(AssistantOp {
            result: AssistantIpcResult::ok(AssistantReply {
                state,
                receipt: Some(AssistantReceipt {
                    operation: AssistantReceiptOperation::Submit,
                    request_id: Some(receipt_request_id),
                    run_id: Some(run_id.clone()),
                }),
            }),
            spawn: Some(AssistantSpawn {
                run_id,
                capability,
                activity,
            }),
        })
    }

    fn assistant_cancel(
        &self,
        document_revision: Option<u64>,
        run_id: String,
        expected_run_revision: u64,
    ) -> Result<AssistantOp, AssistantError> {
        if !valid_identifier(&run_id) || !valid_revision(expected_run_revision) {
            return Err(AssistantError::Tools(ToolsError::InvalidCommand));
        }
        let mut status = self.lock();
        observe_assistant(&mut status)?;
        require_document(&status, document_revision)?;
        if status.exit_owner.is_some() {
            return Err(AssistantError::Tools(ToolsError::ExitInProgress));
        }
        let (grant_id, already_cancelled) = {
            let run = status
                .assistant
                .find_run(&run_id)
                .ok_or(AssistantError::RunUnavailable)?;
            if run.revision != expected_run_revision {
                return Err(AssistantError::Tools(ToolsError::StaleRequest));
            }
            if run.status == AssistantRunStatus::Cancelled {
                (run.grant_id, true)
            } else if run.status.terminal() {
                // 未知/成功/失败不能被取消洗成可静默退出的终态。
                return Err(AssistantError::RunUnavailable);
            } else {
                (run.grant_id, false)
            }
        };
        if !already_cancelled {
            status
                .assistant
                .reserve(ADVANCE_RESERVE)
                .map_err(AssistantError::Tools)?;
            let pending = status.tools.pending_for_grant(grant_id);
            status
                .tools
                .reserve_steps(pending as u64)
                .map_err(AssistantError::Tools)?;
            if let Some(run) = status.assistant.find_run_mut(&run_id) {
                run.cancel_requested = true;
                run.admission_open = false;
                run.status = AssistantRunStatus::Cancelled;
                run.code = Some("cancelled_locally");
                run.message = None;
                run.acknowledged = false;
                run.revision += 1;
            }
            // 只终结该来源尚未服务的请求；已提交交付不回滚。
            status
                .tools
                .cancel_source_pending(grant_id)
                .map_err(AssistantError::Tools)?;
            status.assistant.bump().map_err(AssistantError::Tools)?;
            status.assistant_dirty = true;
            status.tools_dirty = true;
        }
        let state = status.assistant.state(&status.generation);
        drop(status);
        Ok(AssistantOp {
            result: AssistantIpcResult::ok(AssistantReply {
                state,
                receipt: Some(AssistantReceipt {
                    operation: AssistantReceiptOperation::Cancel,
                    request_id: None,
                    run_id: Some(run_id),
                }),
            }),
            spawn: None,
        })
    }

    fn assistant_acknowledge(
        &self,
        document_revision: Option<u64>,
        run_id: String,
        expected_run_revision: u64,
    ) -> Result<AssistantOp, AssistantError> {
        if !valid_identifier(&run_id) || !valid_revision(expected_run_revision) {
            return Err(AssistantError::Tools(ToolsError::InvalidCommand));
        }
        let mut status = self.lock();
        observe_assistant(&mut status)?;
        require_document(&status, document_revision)?;
        let (already, attention_id) = {
            let run = status
                .assistant
                .find_run(&run_id)
                .ok_or(AssistantError::RunUnavailable)?;
            if run.revision != expected_run_revision {
                return Err(AssistantError::Tools(ToolsError::StaleRequest));
            }
            if !run.status.terminal() {
                return Err(AssistantError::RunUnavailable);
            }
            (run.acknowledged, run.attention_id)
        };
        if !already {
            status
                .assistant
                .reserve(ADVANCE_RESERVE)
                .map_err(AssistantError::Tools)?;
            if attention_id.is_some() {
                status
                    .tools
                    .reserve_steps(1)
                    .map_err(AssistantError::Tools)?;
            }
            if let Some(run) = status.assistant.find_run_mut(&run_id) {
                run.acknowledged = true;
                run.attention_id = None;
                run.revision += 1;
            }
            if let Some(id) = attention_id {
                status
                    .tools
                    .finish_attention(id)
                    .map_err(AssistantError::Tools)?;
                status.tools_dirty = true;
            }
            status.assistant.bump().map_err(AssistantError::Tools)?;
            status.assistant_dirty = true;
        }
        let state = status.assistant.state(&status.generation);
        drop(status);
        Ok(AssistantOp {
            result: AssistantIpcResult::ok(AssistantReply {
                state,
                receipt: Some(AssistantReceipt {
                    operation: AssistantReceiptOperation::Acknowledge,
                    request_id: None,
                    run_id: Some(run_id),
                }),
            }),
            spawn: None,
        })
    }

    // ---- worker 状态入口（同一受信同步边界） ----

    /// 启动前复验：取消、来源失效或绑定/目录/项目变化都封闭出站。
    pub(crate) fn assistant_start(&self, run_id: &str) -> Result<RunPlan, WorkerStop> {
        let mut status = self.lock();
        if observe_assistant(&mut status).is_err() {
            return Err(WorkerStop::Failed("start_failed"));
        }
        worker_gate(&status, run_id)?;
        status
            .assistant
            .reserve(ADVANCE_RESERVE)
            .map_err(|_| WorkerStop::Failed("start_failed"))?;
        let run = status
            .assistant
            .find_run_mut(run_id)
            .expect("worker gate found run");
        run.status = AssistantRunStatus::Running;
        run.revision += 1;
        let plan = RunPlan {
            prompt: run.prompt.clone(),
            context: run.context.clone(),
        };
        status
            .assistant
            .bump()
            .map_err(|_| WorkerStop::Failed("start_failed"))?;
        status.assistant_dirty = true;
        Ok(plan)
    }

    /// 每次实际出站前复验绑定/目录/项目/能力，并用原 owner 重新解析 Key。
    pub(crate) fn assistant_outbound(&self, run_id: &str) -> Result<AssistantSend, WorkerStop> {
        let status = self.lock();
        let index = worker_gate(&status, run_id)?;
        let run = &status.assistant.runs[index];
        let binding = run_binding(&status, run)?;
        let send = status
            .generation
            .resolve_assistant_send(binding.catalog_revision, &binding.preset_id, &binding.model)
            .map_err(|_| WorkerStop::SourceChanged)?;
        Ok(send)
    }

    /// 工具调用固定 context；调用前同一锁内复验 admission 与绑定。
    pub(crate) fn assistant_pin(&self, run_id: &str) -> Result<ProjectContext, WorkerStop> {
        let mut status = self.lock();
        if observe_assistant(&mut status).is_err() {
            return Err(WorkerStop::SourceChanged);
        }
        let index = worker_gate(&status, run_id)?;
        run_binding(&status, &status.assistant.runs[index])?;
        Ok(status.assistant.runs[index].context.clone())
    }

    /// 工具请求预算预检并生成该运行专属 clientRequestId。
    pub(crate) fn assistant_reserve_tool(&self, run_id: &str) -> Result<String, WorkerStop> {
        let mut status = self.lock();
        if observe_assistant(&mut status).is_err() {
            return Err(WorkerStop::SourceChanged);
        }
        let index = worker_gate(&status, run_id)?;
        let run = &mut status.assistant.runs[index];
        if run.tool_requests >= core::MAX_TOOL_REQUESTS {
            return Err(WorkerStop::Failed("limit_reached"));
        }
        if run.tool_sequence >= MAX_SAFE_INTEGER {
            return Err(WorkerStop::Failed("limit_reached"));
        }
        run.tool_requests += 1;
        run.tool_sequence += 1;
        Ok(format!("at-{}-{:x}", run.id, run.tool_sequence))
    }

    pub(crate) fn assistant_mark_waiting(&self, run_id: &str) -> Result<(), WorkerStop> {
        let mut status = self.lock();
        let index = worker_gate(&status, run_id)?;
        status
            .assistant
            .reserve(ADVANCE_RESERVE)
            .map_err(|_| WorkerStop::Failed("editor_unavailable"))?;
        let run = &mut status.assistant.runs[index];
        run.status = AssistantRunStatus::WaitingTools;
        run.revision += 1;
        status
            .assistant
            .bump()
            .map_err(|_| WorkerStop::Failed("editor_unavailable"))?;
        status.assistant_dirty = true;
        Ok(())
    }

    /// 工具等待每轮复验：取消、撤权、换项目或目录来源变化都停止后续出站/接纳。
    pub(crate) fn assistant_wait_gate(&self, run_id: &str) -> Result<(), WorkerStop> {
        let mut status = self.lock();
        if observe_assistant(&mut status).is_err() {
            return Err(WorkerStop::SourceChanged);
        }
        worker_gate(&status, run_id).map(|_| ())
    }

    /// 登记一次工具输出：初次 read_graph 后固定 source，推进后续调用的 context，
    /// 并记住本运行创建、仍需在回答结束后保留来源能力的预览提案。
    pub(crate) fn assistant_note_tool(
        &self,
        run_id: &str,
        status_value: ToolOutputStatus,
        context: Option<ProjectContext>,
        proposal_id: Option<String>,
    ) -> Result<(), WorkerStop> {
        let mut status = self.lock();
        let index = worker_gate(&status, run_id)?;
        status
            .assistant
            .reserve(ADVANCE_RESERVE)
            .map_err(|_| WorkerStop::Failed("editor_unavailable"))?;
        let run = &mut status.assistant.runs[index];
        if status_value == ToolOutputStatus::Read
            && run.source.is_none()
            && let Some(context) = context.as_ref()
        {
            run.source = Some(context.clone());
        }
        if let Some(context) = context {
            run.context = context;
        }
        if let Some(proposal_id) = proposal_id
            && !run.retained_proposals.contains(&proposal_id)
        {
            run.retained_proposals.push(proposal_id);
        }
        run.revision += 1;
        status
            .assistant
            .bump()
            .map_err(|_| WorkerStop::Failed("editor_unavailable"))?;
        status.assistant_dirty = true;
        Ok(())
    }

    pub(crate) fn assistant_note_round(&self, run_id: &str) -> Result<u8, WorkerStop> {
        let mut status = self.lock();
        let index = worker_gate(&status, run_id)?;
        if status.assistant.runs[index].model_rounds >= core::MAX_MODEL_ROUNDS {
            return Err(WorkerStop::Failed("limit_reached"));
        }
        status
            .assistant
            .reserve(OUTBOUND_RESERVE)
            .map_err(|_| WorkerStop::Failed("start_failed"))?;
        let run = &mut status.assistant.runs[index];
        run.model_rounds += 1;
        run.status = AssistantRunStatus::Running;
        run.revision += 1;
        let rounds = run.model_rounds;
        status
            .assistant
            .bump()
            .map_err(|_| WorkerStop::Failed("start_failed"))?;
        status.assistant_dirty = true;
        Ok(rounds)
    }

    /// 记录实际 HTTP 出站证据：只加强、不回退，且取消/撤权后仍保留。
    /// 本地后续错误或来源变化不得抹掉已经发生的传输事实。
    pub(crate) fn assistant_note_delivery(
        &self,
        run_id: &str,
        delivery: AssistantDelivery,
    ) -> Result<(), WorkerStop> {
        let mut status = self.lock();
        let Some(index) = status
            .assistant
            .runs
            .iter()
            .position(|run| run.id == run_id)
        else {
            return Err(WorkerStop::Failed("start_failed"));
        };
        let merged = status.assistant.runs[index].delivery.strongest(delivery);
        if merged == status.assistant.runs[index].delivery {
            return Ok(());
        }
        status
            .assistant
            .reserve(ADVANCE_RESERVE)
            .map_err(|_| WorkerStop::Failed("start_failed"))?;
        let run = &mut status.assistant.runs[index];
        run.delivery = merged;
        run.revision += 1;
        status
            .assistant
            .bump()
            .map_err(|_| WorkerStop::Failed("start_failed"))?;
        status.assistant_dirty = true;
        Ok(())
    }

    /// worker 终结：取消与来源变化优先；unknown 保留逻辑关注直到显式确认。
    pub(crate) fn assistant_finish(&self, run_id: &str, outcome: WorkerStop) {
        let mut status = self.lock();
        let _ = observe_assistant(&mut status);
        let Some(index) = status
            .assistant
            .runs
            .iter()
            .position(|run| run.id == run_id)
        else {
            return;
        };
        if status.assistant.reserve(FINALIZE_RESERVE).is_err() {
            // 终态推进水位已耗尽时，物理票据仍须释放，但绝不能用 Failed
            // 洗掉已经出站的 Unknown 并允许静默退出：保守保留 unknown/取消语义。
            let grant_id = status.assistant.runs[index].grant_id;
            let preview_pending = run_retains_preview(&status.tools, &status.assistant.runs[index]);
            if !preview_pending {
                status.tools.revoke_source(grant_id);
            }
            let run = &mut status.assistant.runs[index];
            run.resource_busy = false;
            if run.cancel_requested || run.status == AssistantRunStatus::Cancelled {
                run.status = AssistantRunStatus::Cancelled;
                run.code = Some("cancelled_locally");
                run.message = None;
            } else if matches!(outcome, WorkerStop::Unknown(_))
                || run.status == AssistantRunStatus::Unknown
                || run.delivery != AssistantDelivery::NotSent
            {
                // 已出站（含传输证据已登记）却没有终态水位：按未知保留，防止静默退出。
                run.status = AssistantRunStatus::Unknown;
                if run.delivery == AssistantDelivery::NotSent {
                    run.delivery = AssistantDelivery::Unconfirmed;
                }
                run.code = Some(match outcome {
                    WorkerStop::Unknown(code) => code,
                    _ => "transport_unknown",
                });
                run.message = None;
                run.acknowledged = false;
            } else {
                // 可证明未出站的本地失败仍明确失败，不伪造未知。
                run.status = AssistantRunStatus::Failed;
                run.code = Some("start_failed");
                run.message = None;
            }
            run.grant_released = run.grant_released || !preview_pending;
            run.revision += 1;
            status.assistant_dirty = true;
            return;
        }
        let binding_ok = run_binding(&status, &status.assistant.runs[index]).is_ok();
        let grant_id = status.assistant.runs[index].grant_id;
        // 默认预览仍待用户应用：来源能力要留到提案真正消费之后再撤销，
        // 否则回答结束后 apply_proposal 会因旧 grant 失效被拒。
        let preview_pending = run_retains_preview(&status.tools, &status.assistant.runs[index]);
        if !preview_pending {
            status.tools.revoke_source(grant_id);
            status.assistant.runs[index].grant_released = true;
        }
        let message = match &outcome {
            WorkerStop::Succeeded(message) => Some(message.clone()),
            _ => None,
        };
        let message_chars = message
            .as_ref()
            .map_or(0, |message| message.chars().count());
        let message_fits = message_chars <= MAX_MESSAGE_CHARS
            && status
                .assistant
                .message_chars_total
                .checked_add(message_chars)
                .is_some_and(|total| total <= MAX_TOTAL_MESSAGE_CHARS);
        let unknown = matches!(outcome, WorkerStop::Unknown(_));
        let already_unknown_or_cancelled = {
            let run = &status.assistant.runs[index];
            run.cancel_requested
                || run.status == AssistantRunStatus::Unknown
                || run.status == AssistantRunStatus::Cancelled
        };
        let attention = if unknown && !already_unknown_or_cancelled {
            // 分配失败仍以保守关注码保留，宁可持续阻止退出也不能静默关闭未知。
            Some(status.tools.begin_attention().unwrap_or(u64::MAX))
        } else {
            None
        };
        let mut accepted_message_chars = 0usize;
        {
            let run = &mut status.assistant.runs[index];
            run.resource_busy = false;
            run.revision += 1;
            if run.cancel_requested || run.status == AssistantRunStatus::Cancelled {
                run.status = AssistantRunStatus::Cancelled;
                run.code = Some("cancelled_locally");
                run.message = None;
            } else if run.status == AssistantRunStatus::Unknown {
                // 已登记未知不因迟到终态被洗成其它状态。
            } else {
                match outcome {
                    WorkerStop::Succeeded(message) => {
                        if binding_ok && run.admission_open && message_fits {
                            accepted_message_chars = message_chars;
                            run.status = AssistantRunStatus::Succeeded;
                            run.message = Some(message);
                            run.code = None;
                        } else {
                            run.status = AssistantRunStatus::Failed;
                            run.code = Some(if binding_ok && run.admission_open {
                                "limit_reached"
                            } else {
                                "source_changed"
                            });
                            run.message = None;
                        }
                    }
                    WorkerStop::Failed(code) => {
                        run.status = AssistantRunStatus::Failed;
                        run.code = Some(code);
                        run.message = None;
                    }
                    WorkerStop::Cancelled => {
                        run.status = AssistantRunStatus::Cancelled;
                        run.code = Some("cancelled_locally");
                        run.message = None;
                    }
                    WorkerStop::SourceChanged => {
                        run.status = AssistantRunStatus::Failed;
                        run.code = Some("source_changed");
                        run.message = None;
                    }
                    WorkerStop::Unknown(code) => {
                        run.status = AssistantRunStatus::Unknown;
                        // 已收到模型响应却卡在工具未知时保留 response_received 证据。
                        if run.delivery == AssistantDelivery::NotSent {
                            run.delivery = AssistantDelivery::Unconfirmed;
                        }
                        run.code = Some(code);
                        run.message = None;
                    }
                }
            }
            if let Some(run) = status.assistant.find_run_mut(run_id)
                && run.status == AssistantRunStatus::Unknown
            {
                // 逻辑关注独立于物理票据；只有显式 acknowledge 才释放。
                run.attention_id = attention;
            }
        }
        status.assistant.message_chars_total += accepted_message_chars;
        let _ = status.assistant.bump();
        status.assistant_dirty = true;
        if status
            .assistant
            .runs
            .iter()
            .any(|run| run.attention_id.is_some())
        {
            status.tools_dirty = true;
        }
    }

    /// worker 线程无法启动：可证明未出站，明确失败并释放物理票据。
    pub(crate) fn assistant_start_failed(&self, run_id: &str, code: &'static str) {
        let mut status = self.lock();
        let Some(grant_id) = status
            .assistant
            .find_run(run_id)
            .filter(|run| !run.status.terminal())
            .map(|run| run.grant_id)
        else {
            return;
        };
        status.tools.revoke_source(grant_id);
        if let Some(run) = status.assistant.find_run_mut(run_id) {
            run.status = AssistantRunStatus::Failed;
            run.resource_busy = false;
            run.grant_released = true;
            run.code = Some(code);
            run.message = None;
            run.revision += 1;
            let _ = status.assistant.bump();
            status.assistant_dirty = true;
        }
    }
}

fn state_reply(status: &WorkbenchStatus) -> AssistantReply {
    AssistantReply {
        state: status.assistant.state(&status.generation),
        receipt: None,
    }
}

/// 来源/项目/装载/目录变化时在同一锁内作废旧绑定、撤权并终结未服务请求；
/// 仅图版本推进时保留绑定，但同样推进助手状态 revision，避免同版异内容。
/// 返回是否发生可见变化；全部推进步在变异前预检。
pub(crate) fn observe_assistant(status: &mut WorkbenchStatus) -> Result<bool, ToolsError> {
    let current_document = status.generation.document_revision();
    let current_open = status.generation.open_generation();
    let current_catalog = status.generation.catalog_revision();
    let current_graph = status
        .generation
        .context()
        .map_or(0, |context| context.graph_version);
    if !status.assistant.synchronized {
        let assistant = &mut status.assistant;
        assistant.base_document_revision = current_document;
        assistant.base_open_generation = current_open;
        assistant.base_catalog_revision = current_catalog;
        assistant.base_graph_version = current_graph;
        assistant.synchronized = true;
        return Ok(false);
    }
    let structural = status.assistant.base_document_revision != current_document
        || status.assistant.base_open_generation != current_open
        || status.assistant.base_catalog_revision != current_catalog;
    let graph_advanced = status.assistant.base_graph_version != current_graph;
    if !structural {
        if graph_advanced {
            status.assistant.reserve(ADVANCE_RESERVE)?;
            status.assistant.base_graph_version = current_graph;
            status.assistant.bump()?;
            status.assistant_dirty = true;
        }
        // 预览提案被应用/撤下后，及时释放其保留的来源能力。
        release_idle_grants(status);
        return Ok(graph_advanced);
    }
    let grants: Vec<u64> = status
        .assistant
        .runs
        .iter()
        .filter(|run| !run.grant_released)
        .map(|run| run.grant_id)
        .collect();
    let pending: usize = grants
        .iter()
        .map(|grant| status.tools.pending_for_grant(*grant))
        .sum();
    status.assistant.reserve(ADVANCE_RESERVE)?;
    if status.assistant.binding.is_some() {
        status.assistant.reserve_binding()?;
    }
    status.tools.reserve_steps(pending as u64)?;
    if status.assistant.binding.take().is_some() {
        status.assistant.binding_revision += 1;
    }
    for run in &mut status.assistant.runs {
        if !run.terminal() {
            run.admission_open = false;
        }
    }
    for grant in grants {
        release_grant_if_idle(status, grant)?;
    }
    status.assistant.base_document_revision = current_document;
    status.assistant.base_open_generation = current_open;
    status.assistant.base_catalog_revision = current_catalog;
    status.assistant.base_graph_version = current_graph;
    status.assistant.bump()?;
    status.assistant_dirty = true;
    status.tools_dirty = true;
    Ok(true)
}

/// 终结运行仍有待用户处置的已生成预览提案：来源能力保留到应用/放弃后再回收。
fn run_retains_preview(tools: &crate::workbench_tools::core::ToolsCore, run: &Run) -> bool {
    run.retained_proposals
        .iter()
        .any(|proposal_id| tools.proposal(proposal_id).is_some())
}

/// 释放已经没有待应用预览提案的终结运行来源能力；仍有提案则延后撤销。
fn release_idle_grants(status: &mut WorkbenchStatus) {
    let WorkbenchStatus {
        assistant, tools, ..
    } = status;
    let mut grants = Vec::new();
    for run in &mut assistant.runs {
        if run.grant_released || !run.terminal() {
            continue;
        }
        if run_retains_preview(tools, run) {
            continue;
        }
        run.grant_released = true;
        grants.push(run.grant_id);
    }
    for grant in grants {
        tools.revoke_source(grant);
    }
}

/// 预留一次 observation 的推进水位；generation 变更前由调用方预检，避免半状态。
fn worker_gate(status: &WorkbenchStatus, run_id: &str) -> Result<usize, WorkerStop> {
    let index = status
        .assistant
        .runs
        .iter()
        .position(|run| run.id == run_id)
        .ok_or(WorkerStop::Failed("start_failed"))?;
    let run = &status.assistant.runs[index];
    if run.cancel_requested || run.status == AssistantRunStatus::Cancelled {
        return Err(WorkerStop::Cancelled);
    }
    if !run.admission_open {
        return Err(WorkerStop::SourceChanged);
    }
    run_binding(status, run)?;
    Ok(index)
}

fn run_binding<'a>(
    status: &'a WorkbenchStatus,
    run: &'a Run,
) -> Result<&'a AssistantBindingState, WorkerStop> {
    let binding = status
        .assistant
        .binding
        .as_ref()
        .ok_or(WorkerStop::SourceChanged)?;
    // 绑定版本必须精确相等：A→B→A 即使预设/模型/目录相同也必须封闭旧运行。
    if binding.preset_id != run.preset_id
        || binding.model != run.model
        || binding.catalog_revision != run.catalog_revision
        || binding.document_revision != status.generation.document_revision()
        || status.assistant.binding_revision != run.binding_revision
        || status.generation.catalog_revision() != run.catalog_revision
    {
        return Err(WorkerStop::SourceChanged);
    }
    let current = status
        .generation
        .context()
        .ok_or(WorkerStop::SourceChanged)?;
    if !same_project(&current, &run.context) || !same_project(&binding.context, &run.context) {
        return Err(WorkerStop::SourceChanged);
    }
    Ok(binding)
}

/// 撤权：同一锁内封闭未终结运行的后续出站并终结未服务请求；已生成预览的
/// 本地图应用资格保留到提案应用/放弃之后，不留下可见但永远无法应用的提案。
fn close_active_runs(status: &mut WorkbenchStatus) -> Result<(), AssistantError> {
    let grants: Vec<u64> = status
        .assistant
        .runs
        .iter()
        .filter(|run| !run.grant_released)
        .map(|run| run.grant_id)
        .collect();
    let pending: usize = grants
        .iter()
        .map(|grant| status.tools.pending_for_grant(*grant))
        .sum();
    status
        .tools
        .reserve_steps(pending as u64)
        .map_err(AssistantError::Tools)?;
    for run in &mut status.assistant.runs {
        if !run.terminal() {
            run.admission_open = false;
        }
    }
    for grant in grants {
        release_grant_if_idle(status, grant).map_err(AssistantError::Tools)?;
    }
    status.tools_dirty = true;
    Ok(())
}

/// 撤权/来源失效时先终结未服务请求；已生成预览或仍可能有预览在途的运行延后到
/// finish 按实际提案决定回收，避免“服务已生成提案、worker 尚未登记”的竞态留下
/// 可见却永远无法应用的提案。
fn release_grant_if_idle(status: &mut WorkbenchStatus, grant: u64) -> Result<(), ToolsError> {
    let WorkbenchStatus {
        assistant, tools, ..
    } = status;
    tools.cancel_source_pending(grant)?;
    let active = assistant
        .runs
        .iter()
        .any(|run| run.grant_id == grant && !run.terminal());
    let preview = assistant
        .runs
        .iter()
        .any(|run| run.grant_id == grant && run_retains_preview(tools, run));
    if active || preview {
        return Ok(());
    }
    tools.revoke_source(grant);
    for run in &mut assistant.runs {
        if run.grant_id == grant {
            run.grant_released = true;
        }
    }
    Ok(())
}

fn require_document(
    status: &WorkbenchStatus,
    document_revision: Option<u64>,
) -> Result<(), AssistantError> {
    let expected = document_revision
        .filter(|value| valid_revision(*value))
        .ok_or(AssistantError::Tools(ToolsError::InvalidCommand))?;
    if expected != status.generation.document_revision()
        || status.generation.document_session().is_none()
    {
        return Err(AssistantError::Tools(ToolsError::StaleSession));
    }
    Ok(())
}

fn same_project(left: &ProjectContext, right: &ProjectContext) -> bool {
    left.project_id == right.project_id && left.open_generation == right.open_generation
}

fn valid_context(context: &ProjectContext) -> bool {
    valid_identifier(&context.project_id)
        && valid_revision(context.open_generation)
        && valid_revision(context.graph_version)
}

fn valid_prompt(prompt: &str) -> bool {
    let count = prompt.chars().count();
    (1..=4096).contains(&count)
        && !prompt.trim().is_empty()
        && !prompt
            .chars()
            .any(|character| character.is_control() && !matches!(character, '\n' | '\r' | '\t'))
}

fn chat_endpoint(send: &AssistantSend) -> String {
    format!("{}/chat/completions", send.endpoint_root)
}

fn map_generation_error(error: GenerationError) -> AssistantError {
    match error {
        GenerationError::StaleCatalog => AssistantError::StaleCatalog,
        GenerationError::StaleBinding => AssistantError::StaleBinding,
        GenerationError::UnsupportedPreset => AssistantError::UnsupportedPreset,
        GenerationError::CredentialUnavailable => AssistantError::CredentialUnavailable,
        GenerationError::InvalidParameters | GenerationError::InvalidCommand => {
            AssistantError::Tools(ToolsError::InvalidCommand)
        }
        GenerationError::StaleContext => AssistantError::Tools(ToolsError::StaleContext),
        _ => AssistantError::Tools(ToolsError::BridgeUnavailable),
    }
}

/// 由模型工具参数构造受信 ToolCall；模型给出的 context 必须精确复验，
/// 读取允许显式 null，编辑必须逐字段等于当前 pin（含 graphVersion），绝不替换。
pub(crate) fn build_tool_call(
    pin: &ProjectContext,
    call: &moe_desktop_adapters::assistant::ModelToolCall,
) -> Result<ToolCall, ()> {
    use moe_desktop_adapters::assistant::ToolName;
    let valid_batch = |batch: &str| valid_identifier(batch) && !batch.starts_with("host:");
    match call.name {
        ToolName::ReadGraph | ToolName::ListNodeTypes => {
            let arguments: crate::workbench_tools::protocol::ReadArguments =
                serde_json::from_value(call.arguments.clone()).map_err(|_| ())?;
            if !valid_batch(&arguments.batch_id) {
                return Err(());
            }
            if let Some(context) = arguments.context.as_ref()
                && context != pin
            {
                return Err(());
            }
            let arguments = crate::workbench_tools::protocol::ReadArguments {
                context: None,
                batch_id: arguments.batch_id,
            };
            Ok(match call.name {
                ToolName::ReadGraph => ToolCall::ReadGraph { arguments },
                _ => ToolCall::ListNodeTypes { arguments },
            })
        }
        ToolName::ValidatePatch | ToolName::EditGraph => {
            let arguments: crate::workbench_tools::protocol::EditArguments =
                serde_json::from_value(call.arguments.clone()).map_err(|_| ())?;
            // 精确复验项目身份、打开代际与图版本；旧版本修改不得被当前 pin 掩盖。
            if !valid_batch(&arguments.batch_id) || arguments.context != *pin {
                return Err(());
            }
            let arguments = crate::workbench_tools::protocol::EditArguments {
                context: arguments.context,
                batch_id: arguments.batch_id,
                patch: arguments.patch,
            };
            Ok(match call.name {
                ToolName::ValidatePatch => ToolCall::ValidatePatch { arguments },
                _ => ToolCall::EditGraph { arguments },
            })
        }
    }
}
