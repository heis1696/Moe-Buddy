//! W2b 生成任务宿主：在 WorkbenchState 的受信同步边界内协调 W2a 项目变更、
//! 用途授权、任务账本、物理资源与退出保护；网络在锁外的 Tauri async runtime 执行。

pub(crate) mod catalog;
pub(crate) mod core;
pub(crate) mod net;
pub(crate) mod protocol;
#[cfg(test)]
mod tests;

use std::sync::Arc;

use crate::workbench::{WorkbenchProjectView, WorkbenchState, WorkbenchStatus};

use catalog::{Catalog, CatalogSource};
use net::{SpawnRequest, refresh_request, spawn_operation, submit_request};
use protocol::{
    ExplicitNull, GenerationCommand, GenerationError, GenerationIpcResult, GenerationProject,
    GenerationReceipt, GenerationReply, GenerationResult, MAX_SAFE_INTEGER, Position,
    ProjectContext, Purpose, ReceiptOperation,
};

pub(crate) use core::{GenerationCompletion, GenerationCore};

/// 一次成功命令的回包与锁外出站载荷。
pub(crate) struct GenerationOp {
    pub(crate) result: GenerationIpcResult,
    pub(crate) spawn: Option<SpawnRequest>,
}

impl WorkbenchState {
    // ---- 通知与宿主回调 ----

    /// 取走生成状态变化标记并返回当前 revision；拥有方据此发布失效事件。
    pub(crate) fn drain_generation_emission(&self) -> Option<u64> {
        let mut status = self.lock();
        if status.generation_dirty {
            status.generation_dirty = false;
            Some(status.generation.revision())
        } else {
            None
        }
    }

    /// 出站前在同一同步边界内复验来源并推进发送证据。
    pub(crate) fn generation_preflight(&self, task_id: &str, dispatch: u64, submit: bool) -> bool {
        let mut status = self.lock();
        if status.generation.preflight(task_id, dispatch, submit) {
            status.generation_dirty = true;
            true
        } else {
            false
        }
    }

    /// 视频级联取 content 前在同一同步边界内复验取消/撤权。
    pub(crate) fn generation_content_admitted(&self, task_id: &str, dispatch: u64) -> bool {
        let status = self.lock();
        status.generation.content_admitted(task_id, dispatch)
    }

    /// 宿主轮询完成回执后接纳；计数器/水位错误上抛，不吞错。
    pub(crate) fn generation_complete(
        &self,
        completion: GenerationCompletion,
    ) -> Result<bool, GenerationError> {
        let mut status = self.lock();
        let changed = status.generation.complete(completion)?;
        status.generation_dirty = true;
        Ok(changed)
    }

    /// 宿主目录刷新：来源变化时推进目录修订并作废全部授权；错误上抛。
    pub(crate) fn generation_refresh_catalog(
        &self,
        source: CatalogSource,
        catalog: Catalog,
        key: Option<String>,
    ) -> Result<bool, GenerationError> {
        let mut status = self.lock();
        // 目录来源变化会作废助手绑定并终结未服务工具请求；先预检推进水位。
        status
            .assistant
            .reserve(1)
            .map_err(|_| GenerationError::BridgeUnavailable)?;
        if status.assistant.binding.is_some() {
            status
                .assistant
                .reserve_binding()
                .map_err(|_| GenerationError::BridgeUnavailable)?;
        }
        let assistant_pending: usize = status
            .assistant
            .runs
            .iter()
            .filter(|run| !run.status.terminal())
            .map(|run| status.tools.pending_for_grant(run.grant_id))
            .sum();
        status
            .tools
            .reserve_steps(assistant_pending as u64)
            .map_err(|_| GenerationError::BridgeUnavailable)?;
        let changed = status.generation.refresh_catalog(source, catalog, key)?;
        if changed {
            crate::workbench_assistant::observe_assistant(&mut status)
                .map_err(|_| GenerationError::BridgeUnavailable)?;
            status.generation_dirty = true;
            status.assistant_dirty = true;
        }
        Ok(changed)
    }

    /// 取走生成侧触发的 W2a 项目状态变化（attach/adopt_result）；
    /// 宿主据此发布 prototype://workbench-project 通知。
    pub(crate) fn drain_generation_project_emission(&self) -> Option<WorkbenchProjectView> {
        let mut status = self.lock();
        if status.generation_project_dirty {
            status.generation_project_dirty = false;
            Some(status.project)
        } else {
            None
        }
    }

    /// 锁外出站在 Tauri async runtime 中执行；通道未装配时以可证明未出站收口。
    pub(crate) fn dispatch_spawn(self: &Arc<Self>, spawn: SpawnRequest) {
        match self.generation_events() {
            Some(events) => spawn_operation(self.clone(), spawn, events),
            None => {
                // 通道未装配的兜底回执；此处再遇水位耗尽属双重封闭故障，无观察者可呈现。
                let _ = self.generation_complete(GenerationCompletion {
                    task_id: spawn.task_id,
                    dispatch: spawn.dispatch,
                    outcome: Err(
                        moe_desktop_adapters::generation::GenerationTransportError::InvalidInput,
                    ),
                    not_started: true,
                    accepted_video_state: None,
                });
            }
        }
    }

    // ---- 命令入口 ----

    pub(crate) fn generation_command(
        self: &Arc<Self>,
        document_revision: Option<u64>,
        command: GenerationCommand,
    ) -> GenerationOp {
        match self.apply_command(document_revision, command) {
            Ok(op) => op,
            Err(error) => GenerationOp {
                result: GenerationIpcResult::err(error),
                spawn: None,
            },
        }
    }

    fn apply_command(
        self: &Arc<Self>,
        document_revision: Option<u64>,
        command: GenerationCommand,
    ) -> Result<GenerationOp, GenerationError> {
        match command {
            GenerationCommand::State => {
                let status = self.lock();
                let reply = state_reply(&status.generation.generation_state());
                Ok(GenerationOp {
                    result: GenerationIpcResult::ok(reply),
                    spawn: None,
                })
            }
            GenerationCommand::Attach { session } => {
                let expected = require_document_revision(document_revision)?;
                self.attach(expected, session)
            }
            GenerationCommand::SyncProject {
                expected_project_revision,
                expected_context,
                project_json,
            } => {
                let expected = require_document_revision(document_revision)?;
                self.sync_project(
                    expected,
                    expected_project_revision,
                    expected_context,
                    project_json,
                )
            }
            GenerationCommand::Authorize {
                context,
                catalog_revision,
                expected_binding_revision,
                preset_id,
                purpose,
                model,
            } => {
                let expected = require_document_revision(document_revision)?;
                self.authorize(
                    expected,
                    context,
                    catalog_revision,
                    expected_binding_revision,
                    preset_id,
                    purpose,
                    model,
                )
            }
            GenerationCommand::Revoke {
                context,
                purpose,
                expected_binding_revision,
            } => {
                let expected = require_document_revision(document_revision)?;
                self.revoke(expected, context, purpose, expected_binding_revision)
            }
            GenerationCommand::Submit {
                context,
                binding_revision,
                request_id,
                purpose,
                source_node_id: ExplicitNull(source_node_id),
                prompt,
                size,
                seconds: ExplicitNull(seconds),
            } => {
                let expected = require_document_revision(document_revision)?;
                self.submit(
                    expected,
                    context,
                    binding_revision,
                    request_id,
                    purpose,
                    source_node_id.as_deref(),
                    prompt,
                    size,
                    seconds,
                )
            }
            GenerationCommand::Cancel {
                task_id,
                expected_task_revision,
            } => {
                let expected = require_document_revision(document_revision)?;
                self.cancel(expected, task_id, expected_task_revision)
            }
            GenerationCommand::Refresh {
                task_id,
                expected_task_revision,
            } => {
                let expected = require_document_revision(document_revision)?;
                self.refresh(expected, task_id, expected_task_revision)
            }
            GenerationCommand::Acknowledge {
                task_id,
                expected_task_revision,
            } => {
                let expected = require_document_revision(document_revision)?;
                self.acknowledge(expected, task_id, expected_task_revision)
            }
            GenerationCommand::Result {
                context,
                task_id,
                expected_task_revision,
            } => {
                let expected = require_document_revision(document_revision)?;
                self.result(expected, context, task_id, expected_task_revision)
            }
            GenerationCommand::AdoptResult {
                context,
                task_id,
                expected_task_revision,
                natural_width,
                natural_height,
                position,
            } => {
                let expected = require_document_revision(document_revision)?;
                self.adopt_result(
                    expected,
                    context,
                    task_id,
                    expected_task_revision,
                    natural_width,
                    natural_height,
                    position,
                )
            }
            GenerationCommand::ReadProject { context } => {
                let expected = require_document_revision(document_revision)?;
                self.read_project(expected, context)
            }
        }
    }

    fn attach(
        &self,
        document_revision: u64,
        session: String,
    ) -> Result<GenerationOp, GenerationError> {
        if !protocol::valid_session(&session) {
            return Err(GenerationError::InvalidCommand);
        }
        let mut status = self.lock();
        // W2a 侧水位预检在前，保证整体不留半状态。
        WorkbenchState::ensure_project_revision(status.project.revision)
            .map_err(|_| GenerationError::BridgeUnavailable)?;
        if status.save_generation >= MAX_SAFE_INTEGER {
            return Err(GenerationError::BridgeUnavailable);
        }
        // 有未交付图时，reload 还将用保留的提交后图建立新代际 context；
        // attach 与重建的推进水位在副作用前一并预检。
        if status.tools.delivery().is_some() {
            status
                .generation
                .reserve_attach_with_recovery()
                .map_err(|_| GenerationError::BridgeUnavailable)?;
        }
        // 工具投影跟随 document 变化；预检其推进水位。
        status
            .tools
            .reserve_project_transition()
            .map_err(|_| GenerationError::BridgeUnavailable)?;
        // MCP 投影含 context；reload 可能拆除运行中服务并重建 context，
        // 在同一锁内预检全部推进水位。
        status
            .mcp
            .reserve_structural_projection()
            .map_err(|_| GenerationError::BridgeUnavailable)?;
        // reload 作废助手绑定并释放其未服务请求；一并预检。
        status
            .assistant
            .reserve(1)
            .map_err(|_| GenerationError::BridgeUnavailable)?;
        if status.assistant.binding.is_some() {
            status
                .assistant
                .reserve_binding()
                .map_err(|_| GenerationError::BridgeUnavailable)?;
        }
        let assistant_pending: usize = status
            .assistant
            .runs
            .iter()
            .filter(|run| !run.status.terminal())
            .map(|run| status.tools.pending_for_grant(run.grant_id))
            .sum();
        status
            .tools
            .reserve_steps(assistant_pending as u64)
            .map_err(|_| GenerationError::BridgeUnavailable)?;
        let (_document, changed) = {
            let generation = &mut status.generation;
            generation.attach(&session, document_revision)?
        };
        if changed {
            // 同一锁内作废旧逻辑保存票据、推进 W2a 项目修订；
            // 保留原 dirty、物理保存资源和全部任务。
            status.save_generation += 1;
            status.project.revision += 1;
            status.generation_dirty = true;
            status.generation_project_dirty = true;
            // 有未交付图时，同一锁内用保留的提交后图建立新代际受信 context，
            // 并把恢复记录改绑到同一新 context；state/recover 立即可读，
            // 不能把新页空图当作该批原图，普通 sync 也不能覆盖保留图。
            if let Some(project_json) = status.tools.retained_delivery_project() {
                let view = status
                    .generation
                    .establish_context(project_json)
                    .map_err(|_| GenerationError::BridgeUnavailable)?;
                status.tools.rebind_delivery_context(&view);
            }
            // 同一锁内作废旧 document 的工具请求/提案/输出与旧直接提交资格；
            // 未交付图保留为显式恢复依据并改绑新 document，保持 dirty 与恢复锁。
            let snapshot = crate::workbench_tools::core::GenerationSnapshot::of(&status.generation);
            status
                .tools
                .invalidate_document(&snapshot)
                .map_err(|_| GenerationError::BridgeUnavailable)?;
            status.tools_dirty = true;
            // 同一锁内作废旧助手绑定与未服务请求；未确认未知仍保留关注。
            crate::workbench_assistant::observe_assistant(&mut status)
                .map_err(|_| GenerationError::BridgeUnavailable)?;
            // 同一锁内撤回旧 document 的 MCP 授权与 token；活动票据由持有方保留。
            crate::workbench_mcp::observe_mcp(&mut status)
                .map_err(|_| GenerationError::BridgeUnavailable)?;
            status.assistant_dirty = true;
            status.mcp_dirty = true;
        }
        let reply = state_reply(&status.generation.generation_state());
        drop(status);
        Ok(GenerationOp {
            result: GenerationIpcResult::ok(GenerationReply {
                receipt: Some(GenerationReceipt {
                    operation: ReceiptOperation::Attach,
                    context: None,
                    task_id: None,
                    request_id: None,
                }),
                ..reply
            }),
            spawn: None,
        })
    }

    fn sync_project(
        &self,
        document_revision: u64,
        expected_project_revision: u64,
        expected_context: Option<ProjectContext>,
        project_json: String,
    ) -> Result<GenerationOp, GenerationError> {
        crate::workbench::validate_project(&project_json)
            .map_err(|_| GenerationError::InvalidProject)?;
        let mut status = self.lock();
        gate_mutation(&status)?;
        // 工具待交付/恢复期间拒绝 sync：旧本地图不得覆盖恢复依据。
        if status.tools.delivery().is_some() {
            return Err(GenerationError::ResourceBusy);
        }
        // 工具投影跟随 context 变化；预检其推进水位。
        status
            .tools
            .reserve_transition()
            .map_err(|_| GenerationError::BridgeUnavailable)?;
        // MCP 投影含 context/graphVersion；同一锁内先预检可见推进水位。
        status
            .mcp
            .reserve_projection()
            .map_err(|_| GenerationError::BridgeUnavailable)?;
        let project_revision = status.project.revision;
        let context = {
            let generation = &mut status.generation;
            require_document_match(generation, document_revision)?;
            if project_revision != expected_project_revision {
                return Err(GenerationError::StaleContext);
            }
            match expected_context {
                None => generation.establish_context(project_json)?,
                Some(expected) => {
                    let (current, previous) = generation
                        .context_parts()
                        .ok_or(GenerationError::StaleContext)?;
                    if current != expected {
                        return Err(GenerationError::StaleContext);
                    }
                    let changed =
                        core::GenerationCore::definitions_changed(previous, &project_json);
                    generation.accept_project_graph(&expected, project_json, changed)?
                }
            }
        };
        status.generation_dirty = true;
        observe_tools_projection(&mut status)?;
        observe_mcp_projection(&mut status)?;
        let reply = state_reply(&status.generation.generation_state());
        drop(status);
        Ok(GenerationOp {
            result: GenerationIpcResult::ok(GenerationReply {
                receipt: Some(GenerationReceipt {
                    operation: ReceiptOperation::SyncProject,
                    context: Some(context),
                    task_id: None,
                    request_id: None,
                }),
                ..reply
            }),
            spawn: None,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn authorize(
        &self,
        document_revision: u64,
        context: ProjectContext,
        catalog_revision: u64,
        expected_binding_revision: u64,
        preset_id: String,
        purpose: Purpose,
        model: String,
    ) -> Result<GenerationOp, GenerationError> {
        if !protocol::valid_identifier(&preset_id) {
            return Err(GenerationError::InvalidCommand);
        }
        let mut status = self.lock();
        gate_mutation(&status)?;
        let reply = {
            let generation = &mut status.generation;
            require_document_match(generation, document_revision)?;
            generation.authorize(
                &context,
                catalog_revision,
                expected_binding_revision,
                &preset_id,
                purpose,
                &model,
            )?;
            state_reply(&generation.generation_state())
        };
        status.generation_dirty = true;
        drop(status);
        Ok(GenerationOp {
            result: GenerationIpcResult::ok(GenerationReply {
                receipt: Some(GenerationReceipt {
                    operation: ReceiptOperation::Authorize,
                    context: Some(context),
                    task_id: None,
                    request_id: None,
                }),
                ..reply
            }),
            spawn: None,
        })
    }

    fn revoke(
        &self,
        document_revision: u64,
        context: ProjectContext,
        purpose: Purpose,
        expected_binding_revision: u64,
    ) -> Result<GenerationOp, GenerationError> {
        let mut status = self.lock();
        let reply = {
            let generation = &mut status.generation;
            require_document_match(generation, document_revision)?;
            generation.revoke(&context, purpose, expected_binding_revision)?;
            state_reply(&generation.generation_state())
        };
        status.generation_dirty = true;
        drop(status);
        Ok(GenerationOp {
            result: GenerationIpcResult::ok(GenerationReply {
                receipt: Some(GenerationReceipt {
                    operation: ReceiptOperation::Revoke,
                    context: Some(context),
                    task_id: None,
                    request_id: None,
                }),
                ..reply
            }),
            spawn: None,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn submit(
        self: &Arc<Self>,
        document_revision: u64,
        context: ProjectContext,
        binding_revision: u64,
        request_id: String,
        purpose: Purpose,
        source_node_id: Option<&str>,
        prompt: String,
        size: String,
        seconds: Option<u8>,
    ) -> Result<GenerationOp, GenerationError> {
        let mut status = self.lock();
        gate_mutation(&status)?;
        let spawn = {
            let generation = &mut status.generation;
            require_document_match(generation, document_revision)?;
            let plan = generation.submit(
                &context,
                binding_revision,
                &request_id,
                purpose,
                source_node_id,
                &prompt,
                &size,
                seconds,
            )?;
            submit_request(&plan, &prompt, &size, seconds)
        };
        status.generation_dirty = true;
        let reply = state_reply(&status.generation.generation_state());
        drop(status);
        Ok(GenerationOp {
            result: GenerationIpcResult::ok(GenerationReply {
                receipt: Some(GenerationReceipt {
                    operation: ReceiptOperation::Submit,
                    context: Some(context),
                    task_id: Some(spawn.task_id.clone()),
                    request_id: Some(request_id),
                }),
                ..reply
            }),
            spawn: Some(spawn),
        })
    }

    fn cancel(
        &self,
        document_revision: u64,
        task_id: String,
        expected_task_revision: u64,
    ) -> Result<GenerationOp, GenerationError> {
        if !protocol::valid_identifier(&task_id) {
            return Err(GenerationError::InvalidCommand);
        }
        let mut status = self.lock();
        let reply = {
            let generation = &mut status.generation;
            require_document_match(generation, document_revision)?;
            generation.cancel(&task_id, expected_task_revision)?;
            state_reply(&generation.generation_state())
        };
        status.generation_dirty = true;
        let task_source = status
            .generation
            .task_source(&task_id)
            .ok_or(GenerationError::TaskUnavailable)?;
        drop(status);
        Ok(GenerationOp {
            result: GenerationIpcResult::ok(GenerationReply {
                receipt: Some(GenerationReceipt {
                    operation: ReceiptOperation::Cancel,
                    context: Some(task_source),
                    task_id: Some(task_id),
                    request_id: None,
                }),
                ..reply
            }),
            spawn: None,
        })
    }

    fn refresh(
        self: &Arc<Self>,
        document_revision: u64,
        task_id: String,
        expected_task_revision: u64,
    ) -> Result<GenerationOp, GenerationError> {
        if !protocol::valid_identifier(&task_id) {
            return Err(GenerationError::InvalidCommand);
        }
        let mut status = self.lock();
        gate_mutation(&status)?;
        let spawn = {
            let generation = &mut status.generation;
            require_document_match(generation, document_revision)?;
            let plan = generation.refresh(&task_id, expected_task_revision)?;
            refresh_request(&plan)
        };
        status.generation_dirty = true;
        let task_source = status
            .generation
            .task_source(&task_id)
            .ok_or(GenerationError::TaskUnavailable)?;
        let reply = state_reply(&status.generation.generation_state());
        drop(status);
        Ok(GenerationOp {
            result: GenerationIpcResult::ok(GenerationReply {
                receipt: Some(GenerationReceipt {
                    operation: ReceiptOperation::Refresh,
                    context: Some(task_source),
                    task_id: Some(task_id),
                    request_id: None,
                }),
                ..reply
            }),
            spawn: Some(spawn),
        })
    }

    fn acknowledge(
        &self,
        document_revision: u64,
        task_id: String,
        expected_task_revision: u64,
    ) -> Result<GenerationOp, GenerationError> {
        if !protocol::valid_identifier(&task_id) {
            return Err(GenerationError::InvalidCommand);
        }
        let mut status = self.lock();
        let reply = {
            let generation = &mut status.generation;
            require_document_match(generation, document_revision)?;
            generation.acknowledge(&task_id, expected_task_revision)?;
            state_reply(&generation.generation_state())
        };
        status.generation_dirty = true;
        let task_source = status
            .generation
            .task_source(&task_id)
            .ok_or(GenerationError::TaskUnavailable)?;
        drop(status);
        Ok(GenerationOp {
            result: GenerationIpcResult::ok(GenerationReply {
                receipt: Some(GenerationReceipt {
                    operation: ReceiptOperation::Acknowledge,
                    context: Some(task_source),
                    task_id: Some(task_id),
                    request_id: None,
                }),
                ..reply
            }),
            spawn: None,
        })
    }

    fn result(
        &self,
        document_revision: u64,
        context: ProjectContext,
        task_id: String,
        expected_task_revision: u64,
    ) -> Result<GenerationOp, GenerationError> {
        if !protocol::valid_identifier(&task_id) {
            return Err(GenerationError::InvalidCommand);
        }
        let status = self.lock();
        let (result, reply) = {
            let generation = &status.generation;
            require_document_match(generation, document_revision)?;
            let result: GenerationResult =
                generation.result(&context, &task_id, expected_task_revision)?;
            (result, state_reply(&generation.generation_state()))
        };
        drop(status);
        Ok(GenerationOp {
            result: GenerationIpcResult::ok(GenerationReply {
                receipt: None,
                result: Some(result),
                ..reply
            }),
            spawn: None,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn adopt_result(
        &self,
        document_revision: u64,
        context: ProjectContext,
        task_id: String,
        expected_task_revision: u64,
        natural_width: u64,
        natural_height: u64,
        position: Position,
    ) -> Result<GenerationOp, GenerationError> {
        if !protocol::valid_natural_dimension(natural_width)
            || !protocol::valid_natural_dimension(natural_height)
            || !protocol::valid_position_value(position.x)
            || !protocol::valid_position_value(position.y)
        {
            return Err(GenerationError::InvalidParameters);
        }
        if !protocol::valid_identifier(&task_id) {
            return Err(GenerationError::InvalidCommand);
        }
        let mut status = self.lock();
        if status.exit_owner.is_some() {
            return Err(GenerationError::ExitInProgress);
        }
        // W2a 冻结：保存/清空/替换在途时锁住所有图变更。
        if status.project.busy {
            return Err(GenerationError::ResourceBusy);
        }
        // 工具待交付/恢复期间拒绝采用：旧图不得覆盖整组编辑的恢复依据。
        if status.tools.delivery().is_some() {
            return Err(GenerationError::ResourceBusy);
        }
        WorkbenchState::ensure_project_revision(status.project.revision)
            .map_err(|_| GenerationError::BridgeUnavailable)?;
        // 工具投影跟随 context 变化；预检其推进水位。
        status
            .tools
            .reserve_transition()
            .map_err(|_| GenerationError::BridgeUnavailable)?;
        // MCP 投影同样跟随采用后的 context/graphVersion。
        status
            .mcp
            .reserve_projection()
            .map_err(|_| GenerationError::BridgeUnavailable)?;
        let (info, new_project_json) = {
            let generation = &mut status.generation;
            require_document_match(generation, document_revision)?;
            let info = generation.adopt_validate(&context, &task_id, expected_task_revision)?;
            let (_, project_json) = generation
                .context_parts()
                .ok_or(GenerationError::StaleContext)?;
            let node_id = generation.allocate_node_id(project_json);
            let node = build_result_node(
                &node_id,
                info.purpose,
                &info.data_url,
                &info.mime_type,
                info.bytes_len,
                natural_width,
                natural_height,
                &position,
            );
            (info, insert_node(project_json, node)?)
        };
        let context_view = {
            let generation = &mut status.generation;
            generation.adopt_commit(info, new_project_json)?
        };
        // 同一裁决内推进 W2a dirty/revision，并登记项目状态通知。
        status.project.dirty = true;
        status.project.revision += 1;
        status.generation_dirty = true;
        status.generation_project_dirty = true;
        observe_tools_projection(&mut status)?;
        observe_mcp_projection(&mut status)?;
        let project = GenerationProject {
            context: context_view.clone(),
            project_json: status
                .generation
                .context_parts()
                .map(|(_, json)| json.to_owned())
                .ok_or(GenerationError::BridgeUnavailable)?,
        };
        let reply = state_reply(&status.generation.generation_state());
        drop(status);
        Ok(GenerationOp {
            result: GenerationIpcResult::ok(GenerationReply {
                receipt: Some(GenerationReceipt {
                    operation: ReceiptOperation::AdoptResult,
                    context: Some(context_view),
                    task_id: Some(task_id),
                    request_id: None,
                }),
                project: Some(project),
                ..reply
            }),
            spawn: None,
        })
    }

    fn read_project(
        &self,
        document_revision: u64,
        context: ProjectContext,
    ) -> Result<GenerationOp, GenerationError> {
        let status = self.lock();
        let (project, reply) = {
            let generation = &status.generation;
            require_document_match(generation, document_revision)?;
            generation.verify_context(&context)?;
            let (view, project_json) = generation
                .context_parts()
                .ok_or(GenerationError::StaleContext)?;
            (
                GenerationProject {
                    context: view,
                    project_json: project_json.to_owned(),
                },
                state_reply(&generation.generation_state()),
            )
        };
        drop(status);
        Ok(GenerationOp {
            result: GenerationIpcResult::ok(GenerationReply {
                receipt: None,
                project: Some(project),
                ..reply
            }),
            spawn: None,
        })
    }
}

/// 允许取消/确认之外的变更命令在退出门取得后拒绝。
fn gate_mutation(status: &WorkbenchStatus) -> Result<(), GenerationError> {
    if status.exit_owner.is_some() {
        return Err(GenerationError::ExitInProgress);
    }
    Ok(())
}

/// 工具投影跟随 generation 的可见变化；同一锁内预检后推进。
/// 水位耗尽属封闭故障，显式上抛，不吞错也不留下半状态。
fn observe_tools_projection(status: &mut WorkbenchStatus) -> Result<(), GenerationError> {
    let snapshot = crate::workbench_tools::core::GenerationSnapshot::of(&status.generation);
    match status.tools.observe_generation(&snapshot) {
        Ok(true) => {
            status.tools_dirty = true;
            Ok(())
        }
        Ok(false) => Ok(()),
        Err(_) => Err(GenerationError::BridgeUnavailable),
    }
}

/// MCP 投影跟随 generation 的 context/graphVersion 变化；同一锁内预检后推进。
/// 水位耗尽属封闭故障，显式上抛；调用方已在改图前预检，不会留下半状态。
fn observe_mcp_projection(status: &mut WorkbenchStatus) -> Result<(), GenerationError> {
    crate::workbench_mcp::observe_mcp(status)
        .map(|_| ())
        .map_err(|_| GenerationError::BridgeUnavailable)
}

fn require_document_revision(document_revision: Option<u64>) -> Result<u64, GenerationError> {
    document_revision
        .filter(|value| protocol::valid_revision(*value))
        .ok_or(GenerationError::InvalidCommand)
}

fn require_document_match(
    generation: &core::GenerationCore,
    document_revision: u64,
) -> Result<(), GenerationError> {
    if document_revision != generation.document_revision()
        || generation.document_session().is_none()
    {
        return Err(GenerationError::StaleSession);
    }
    Ok(())
}

fn state_reply(state: &protocol::GenerationState) -> GenerationReply {
    GenerationReply {
        state: state.clone(),
        receipt: None,
        result: None,
        project: None,
    }
}

#[allow(clippy::too_many_arguments)]
fn build_result_node(
    node_id: &str,
    purpose: Purpose,
    data_url: &str,
    mime_type: &str,
    bytes_len: u64,
    natural_width: u64,
    natural_height: u64,
    position: &Position,
) -> serde_json::Value {
    let (title, kind) = match purpose {
        Purpose::Image => ("生成的图片", "image"),
        Purpose::Video => ("生成的视频", "video"),
    };
    let max_side = natural_width.max(natural_height) as f64;
    let scale = 480.0 / max_side;
    let width = ((natural_width as f64 * scale).round().clamp(1.0, 480.0)) as u64;
    let height = ((natural_height as f64 * scale).round().clamp(1.0, 480.0)) as u64;
    serde_json::json!({
        "id": node_id,
        "type": kind,
        "title": title,
        "position": {"x": position.x, "y": position.y},
        "width": width,
        "height": height,
        "metadata": {
            "content": data_url,
            "status": "success",
            "naturalWidth": natural_width,
            "naturalHeight": natural_height,
            "bytes": bytes_len,
            "mimeType": mime_type,
        },
    })
}

fn insert_node(project_json: &str, node: serde_json::Value) -> Result<String, GenerationError> {
    let mut value: serde_json::Value =
        serde_json::from_str(project_json).map_err(|_| GenerationError::InvalidProject)?;
    let nodes = value
        .get_mut("nodes")
        .and_then(serde_json::Value::as_array_mut)
        .ok_or(GenerationError::InvalidProject)?;
    nodes.push(node);
    let candidate = serde_json::to_string(&value).map_err(|_| GenerationError::InvalidProject)?;
    crate::workbench::validate_project(&candidate).map_err(|error| match error {
        "project capacity exceeded" | "project size is invalid" => {
            GenerationError::CapacityExceeded
        }
        _ => GenerationError::InvalidProject,
    })?;
    Ok(candidate)
}
