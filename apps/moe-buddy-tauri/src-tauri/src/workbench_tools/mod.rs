//! W2c 共用图工具宿主服务：与 GenerationCore 共用 WorkbenchState 同一受信同步边界。
//! 每次工具请求先登记不可变参数与策略水位得到宿主 requestId；排队不读旧图。
//! service 在同一锁内接纳本地实际图（按 W2b 同一规则）、复验原工具 context，
//! 再裁决整批修改；提交原子更新完整项目、graphVersion 与 W2a dirty/revision，
//! 保留前后完整项目作为交付/恢复依据。纯图操作复用 graph 模块，本层不做 I/O。

pub(crate) mod activity;
pub(crate) mod core;
pub(crate) mod graph;
pub(crate) mod protocol;
pub(crate) mod schema;
pub(crate) mod source;
#[cfg(test)]
mod tests;

use crate::generation::core::GenerationCore;
use crate::generation::protocol::{
    GenerationError, MAX_SAFE_INTEGER, ProjectContext, valid_identifier, valid_revision,
};
use crate::workbench::{WorkbenchState, WorkbenchStatus};

use core::{
    GenerationSnapshot, HOST_BATCH_PREFIX, MAX_PROPOSALS, ToolDelivery, ToolProposal, ToolRequest,
    protocol_issue,
};
use graph::{PATCH_BYTES, PATCH_OPERATIONS};
use protocol::{
    GraphSummary, NodeTypeSummary, RejectCode, ToolCall, ToolCallParams, ToolIssue, ToolOrigin,
    ToolOutput, ToolOutputStatus, ToolRequestName, ToolsCommand, ToolsError, ToolsIpcResult,
    ToolsProject, ToolsReceipt, ToolsReceiptOperation, ToolsReply, ToolsState,
};
use source::ToolCapability;

/// 一次工具命令的 IPC 回包；本批不出站，无 spawn 载荷。
pub(crate) struct ToolsOp {
    pub(crate) result: ToolsIpcResult,
}

impl WorkbenchState {
    // ---- 通知与宿主回调 ----

    /// 取走工具状态变化标记并返回当前 revision；拥有方据此发布失效事件。
    pub(crate) fn drain_tools_emission(&self) -> Option<u64> {
        let mut status = self.lock();
        if status.tools_dirty {
            status.tools_dirty = false;
            Some(status.tools.revision())
        } else {
            None
        }
    }

    // ---- 命令入口 ----

    pub(crate) fn tools_command(
        &self,
        document_revision: Option<u64>,
        command: ToolsCommand,
    ) -> ToolsOp {
        match self.apply_tools_command(document_revision, command) {
            Ok(reply) => ToolsOp {
                result: ToolsIpcResult::ok(reply),
            },
            Err(error) => ToolsOp {
                result: ToolsIpcResult::err(error),
            },
        }
    }

    fn apply_tools_command(
        &self,
        document_revision: Option<u64>,
        command: ToolsCommand,
    ) -> Result<ToolsReply, ToolsError> {
        match command {
            ToolsCommand::State {} => {
                let status = self.lock();
                Ok(state_reply(&status.tools.state()))
            }
            ToolsCommand::SetCollaboration {
                context,
                expected_policy_revision,
                allowed,
            } => self.tools_set_collaboration(
                document_revision,
                context,
                expected_policy_revision,
                allowed,
            ),
            ToolsCommand::Request {
                client_request_id,
                call,
            } => self.tools_request(document_revision, client_request_id, call),
            ToolsCommand::Service {
                request_id,
                expected_project_revision,
                expected_context,
                project_json,
            } => self.tools_service(
                document_revision,
                request_id,
                expected_project_revision,
                expected_context,
                project_json,
            ),
            ToolsCommand::Reject { request_id, code } => {
                self.tools_reject(document_revision, request_id, code)
            }
            ToolsCommand::Approve {
                client_request_id,
                proposal_id,
                context,
                expected_policy_revision,
            } => self.tools_approve(
                document_revision,
                client_request_id,
                proposal_id,
                context,
                expected_policy_revision,
            ),
            ToolsCommand::Dismiss {
                proposal_id,
                context,
            } => self.tools_dismiss(document_revision, proposal_id, context),
            ToolsCommand::Acknowledge {
                request_id,
                context,
            } => self.tools_acknowledge(document_revision, request_id, context),
            ToolsCommand::Recover { request_id } => {
                self.tools_recover(document_revision, request_id)
            }
        }
    }

    fn tools_set_collaboration(
        &self,
        document_revision: Option<u64>,
        context: ProjectContext,
        expected_policy_revision: u64,
        allowed: bool,
    ) -> Result<ToolsReply, ToolsError> {
        let mut status = self.lock();
        require_tools_document(&status, document_revision)?;
        if status.exit_owner.is_some() {
            return Err(ToolsError::ExitInProgress);
        }
        if status.tools.context() != Some(&context) {
            return Err(ToolsError::StaleContext);
        }
        if status.tools.policy_revision() != expected_policy_revision {
            return Err(ToolsError::StalePolicy);
        }
        status.tools.advance_policy(allowed)?;
        status.tools_dirty = true;
        let state = status.tools.state();
        drop(status);
        Ok(ToolsReply {
            state,
            receipt: Some(ToolsReceipt {
                operation: ToolsReceiptOperation::SetCollaboration,
                request_id: None,
                context: Some(context),
            }),
            project: None,
        })
    }

    /// 排队本身不读旧图、不执行编辑；origin 由本受信入口固定为 local。
    /// 后续助手/MCP 只能经宿主内部窄门以显式 origin 入队，不能由 JSON 自填。
    fn tools_request(
        &self,
        document_revision: Option<u64>,
        client_request_id: String,
        call: ToolCall,
    ) -> Result<ToolsReply, ToolsError> {
        if !valid_identifier(&client_request_id) {
            return Err(ToolsError::InvalidCommand);
        }
        let params: ToolCallParams = call.into_params();
        if !valid_identifier(&params.batch_id) || params.batch_id.starts_with(HOST_BATCH_PREFIX) {
            return Err(ToolsError::InvalidCommand);
        }
        let mut status = self.lock();
        require_tools_document(&status, document_revision)?;
        let request_id = enqueue_locked(
            &mut status,
            client_request_id,
            params,
            ToolOrigin::Local,
            None,
        )?;
        status.tools_dirty = true;
        let state = status.tools.state();
        drop(status);
        Ok(ToolsReply {
            state,
            receipt: Some(ToolsReceipt {
                operation: ToolsReceiptOperation::Request,
                request_id: Some(request_id),
                context: None,
            }),
            project: None,
        })
    }

    // ---- 宿主内部来源门：assistant/MCP 拥有方使用的窄入口 ----
    // 首批冻结接口：拥有方在后续批次接线，当前仅受信测试调用；
    // 与 protocol.rs 的协议保留码同按 dead_code 保留。

    /// 受信授权入口：签发绑定当前 document/project/openGeneration 的能力句柄。
    /// 给定 expected 时必须精确匹配当前受信 context；授权表有硬预算。
    #[allow(dead_code)]
    pub(crate) fn authorize_tool_source(
        &self,
        origin: ToolOrigin,
        expected: Option<&ProjectContext>,
    ) -> Result<ToolCapability, ToolsError> {
        let mut status = self.lock();
        let snapshot = GenerationSnapshot::of(&status.generation);
        if snapshot.document_session.is_none() {
            return Err(ToolsError::StaleSession);
        }
        if let Some(expected) = expected
            && snapshot.context.as_ref() != Some(expected)
        {
            return Err(ToolsError::StaleContext);
        }
        let grant_id = status.tools.authorize_source(origin, &snapshot)?;
        Ok(ToolCapability::grant(grant_id, origin, &snapshot))
    }

    /// 拥有方（助手配置来源失效/MCP 关闭）显式撤权；不回滚已提交图，
    /// 该能力的后续入队/服务/输出外传立即封闭。
    #[allow(dead_code)]
    pub(crate) fn revoke_tool_source(&self, capability: &ToolCapability) {
        let grant_id = capability.grant_id();
        let mut status = self.lock();
        status.tools.revoke_source(grant_id);
    }

    /// 共用入队实现：与 local 命令走同一身份、预算、批次与围栏检查，
    /// origin 来自能力授权而非调用方声明；不得绕过任何检查。
    #[allow(dead_code)]
    pub(crate) fn enqueue_tool_call(
        &self,
        capability: &ToolCapability,
        client_request_id: String,
        call: ToolCall,
    ) -> Result<ToolsReply, ToolsError> {
        if !valid_identifier(&client_request_id) {
            return Err(ToolsError::InvalidCommand);
        }
        let params: ToolCallParams = call.into_params();
        if !valid_identifier(&params.batch_id) || params.batch_id.starts_with(HOST_BATCH_PREFIX) {
            return Err(ToolsError::InvalidCommand);
        }
        let mut status = self.lock();
        // 来源再验：句柄绑定与授权表都匹配当前 document/project/openGeneration；
        // 撤权或换代即拒绝入队。
        let snapshot = GenerationSnapshot::of(&status.generation);
        if !capability.binds(&snapshot) {
            return Err(ToolsError::StaleSession);
        }
        let origin = status
            .tools
            .validate_source(capability.grant_id(), &snapshot)?;
        let request_id = enqueue_locked(
            &mut status,
            client_request_id,
            params,
            origin,
            Some(capability.grant_id()),
        )?;
        status.tools_dirty = true;
        let state = status.tools.state();
        drop(status);
        Ok(ToolsReply {
            state,
            receipt: Some(ToolsReceipt {
                operation: ToolsReceiptOperation::Request,
                request_id: Some(request_id),
                context: None,
            }),
            project: None,
        })
    }

    /// 只读取得该能力自己请求的输出；其他来源的请求不可见，撤权后立即封闭。
    #[allow(dead_code)]
    pub(crate) fn tool_output(
        &self,
        capability: &ToolCapability,
        request_id: &str,
    ) -> Result<Option<ToolOutput>, ToolsError> {
        if !valid_identifier(request_id) {
            return Err(ToolsError::InvalidCommand);
        }
        let status = self.lock();
        let snapshot = GenerationSnapshot::of(&status.generation);
        if !capability.binds(&snapshot) {
            return Err(ToolsError::StaleSession);
        }
        status
            .tools
            .validate_source(capability.grant_id(), &snapshot)?;
        Ok(status.tools.owned_output(capability.grant_id(), request_id))
    }

    /// 同步围栏内的实际服务：先按 W2b 同一规则接纳本地实际图并推进 graphVersion，
    /// 再复验工具参数里的预期 context，最后校验与裁决整批修改。
    /// 请求一旦进入服务，所有失败均以终态输出收口；冻结复验失败则保持排队。
    #[allow(clippy::too_many_arguments)]
    fn tools_service(
        &self,
        document_revision: Option<u64>,
        request_id: String,
        expected_project_revision: u64,
        expected_context: Option<ProjectContext>,
        project_json: String,
    ) -> Result<ToolsReply, ToolsError> {
        if !valid_identifier(&request_id) {
            return Err(ToolsError::InvalidCommand);
        }
        let mut status = self.lock();
        require_tools_document(&status, document_revision)?;
        if status.exit_owner.is_some() {
            return Err(ToolsError::ExitInProgress);
        }
        if status.project.busy {
            return Err(ToolsError::BridgeBusy);
        }
        if status.tools.delivery().is_some() {
            return Err(ToolsError::RecoveryRequired);
        }
        let request = status
            .tools
            .pending_request(&request_id)
            .cloned()
            .ok_or(ToolsError::StaleRequest)?;
        // 来源再验：撤权或换代后立即封闭服务，不回滚已提交图；终态输出收口。
        if let Some(grant_id) = request.grant_id {
            let snapshot = GenerationSnapshot::of(&status.generation);
            if let Err(code) = status.tools.validate_source(grant_id, &snapshot) {
                return finish_rejected(&mut status, &request, None, code, Vec::new());
            }
        }
        // 冻结复验：捕获的 W2a 修订与当前不一致，本次服务尝试过期，请求保持排队。
        if status.project.revision != expected_project_revision {
            return Err(ToolsError::StaleRequest);
        }
        // 副作用前预检全部水位：tools 推进、W2a 提交推进与 generation 同步推进。
        // service 全程最多推进三步（同步投影、提交后投影、终态输出），一并预检。
        status.tools.reserve_steps(3)?;
        // MCP 投影含 context/graphVersion：同步实际图最多推进一步；直接提交/
        // 应用提案还会在提交后再次同步。改图前一并预检，耗尽时保持原状。
        let mcp_steps =
            u64::from(request.direct_commit || request.name == ToolRequestName::ApplyProposal) + 1;
        status.mcp.reserve(mcp_steps)?;
        WorkbenchState::ensure_project_revision(status.project.revision)
            .map_err(|_| ToolsError::BridgeUnavailable)?;
        // 同步接纳与提交接纳各推进一步 generation revision；一并预检。
        if MAX_SAFE_INTEGER.saturating_sub(status.generation.revision()) < 2 {
            return Err(ToolsError::BridgeUnavailable);
        }
        let definitions_will_change = match (&expected_context, status.generation.context_parts()) {
            (Some(expected), Some((current, previous))) => {
                current == *expected && GenerationCore::definitions_changed(previous, &project_json)
            }
            _ => false,
        };
        let graph_steps = u64::from(definitions_will_change)
            + u64::from(request.direct_commit || request.name == ToolRequestName::ApplyProposal);
        if status
            .generation
            .context()
            .is_some_and(|view| MAX_SAFE_INTEGER.saturating_sub(view.graph_version) < graph_steps)
        {
            return Err(ToolsError::BridgeUnavailable);
        }

        // ---- 以下请求已被受理服务：失败均以终态输出收口 ----

        // 1. 完整校验本地图稿；失败保留旧图，请求以 rejected 收口。
        if crate::workbench::validate_project(&project_json).is_err() {
            return finish_rejected(
                &mut status,
                &request,
                None,
                ToolsError::InvalidProject,
                Vec::new(),
            );
        }
        // 2. 接纳实际图：context 建立或推进 graphVersion；即使请求稍后被拒，
        // 已成功同步的最新本地图也予以保留。
        let synced_view = match &expected_context {
            None => {
                if status.generation.context().is_some() {
                    return finish_rejected(
                        &mut status,
                        &request,
                        None,
                        ToolsError::StaleContext,
                        Vec::new(),
                    );
                }
                match status.generation.establish_context(project_json) {
                    Ok(view) => view,
                    Err(error) => return Err(generation_error_to_tools(error)),
                }
            }
            Some(expected) => {
                let Some((current, previous)) = status.generation.context_parts() else {
                    return finish_rejected(
                        &mut status,
                        &request,
                        None,
                        ToolsError::StaleContext,
                        Vec::new(),
                    );
                };
                if current != *expected {
                    return finish_rejected(
                        &mut status,
                        &request,
                        None,
                        ToolsError::StaleContext,
                        Vec::new(),
                    );
                }
                let changed = GenerationCore::definitions_changed(previous, &project_json);
                match status
                    .generation
                    .accept_project_graph(expected, project_json, changed)
                {
                    Ok(view) => view,
                    Err(error) => return Err(generation_error_to_tools(error)),
                }
            }
        };
        status.generation_dirty = true;
        let snapshot = GenerationSnapshot::of(&status.generation);
        match status.tools.observe_generation(&snapshot) {
            Ok(true) => status.tools_dirty = true,
            Ok(false) => {}
            Err(_) => return Err(ToolsError::BridgeUnavailable),
        }
        // MCP 状态也投影 context/graphVersion；同一锁内推进版本并登记通知，
        // 不能在返回状态中保留提交前 context（预检已覆盖本步）。
        crate::workbench_mcp::observe_mcp(&mut status)?;
        // 3. 复验工具参数里的预期图版本；本地实际改过则旧版本修改必须拒绝。
        if let Some(pinned) = &request.context
            && *pinned != synced_view
        {
            return finish_rejected(
                &mut status,
                &request,
                Some(synced_view.clone()),
                ToolsError::StaleContext,
                Vec::new(),
            );
        }
        let snapshot_json = status
            .generation
            .context_parts()
            .map(|(_, json)| json.to_owned())
            .ok_or(ToolsError::BridgeUnavailable)?;

        // 4. 按工具裁决整批修改。
        let (output, project) = match request.name {
            ToolRequestName::ReadGraph => {
                let graph = match graph::read_graph(&snapshot_json) {
                    Ok(value) => graph_summary(value)?,
                    Err(issue) => {
                        return finish_rejected(
                            &mut status,
                            &request,
                            Some(synced_view.clone()),
                            issue_code(&issue),
                            vec![protocol_issue(&issue)],
                        );
                    }
                };
                (
                    ToolOutput {
                        request_id: request.id.clone(),
                        batch_id: request.batch_id.clone(),
                        context: Some(synced_view.clone()),
                        status: ToolOutputStatus::Read,
                        graph: Some(graph),
                        node_types: None,
                        issues: Vec::new(),
                        proposal_id: None,
                        code: None,
                    },
                    None,
                )
            }
            ToolRequestName::ListNodeTypes => (
                ToolOutput {
                    request_id: request.id.clone(),
                    batch_id: request.batch_id.clone(),
                    context: Some(synced_view.clone()),
                    status: ToolOutputStatus::Read,
                    graph: None,
                    node_types: Some(node_type_summaries()?),
                    issues: Vec::new(),
                    proposal_id: None,
                    code: None,
                },
                None,
            ),
            ToolRequestName::ValidatePatch => {
                let patch = request.patch.as_ref().expect("validate carries patch");
                match graph::apply_patch(&snapshot_json, patch) {
                    Ok(_) => (
                        ToolOutput {
                            request_id: request.id.clone(),
                            batch_id: request.batch_id.clone(),
                            context: Some(synced_view.clone()),
                            status: ToolOutputStatus::Valid,
                            graph: None,
                            node_types: None,
                            issues: Vec::new(),
                            proposal_id: None,
                            code: None,
                        },
                        None,
                    ),
                    Err(issue) => {
                        return finish_invalid(
                            &mut status,
                            &request,
                            Some(synced_view.clone()),
                            vec![protocol_issue(&issue)],
                        );
                    }
                }
            }
            ToolRequestName::EditGraph | ToolRequestName::ApplyProposal => {
                let patch = request.patch.as_ref().expect("edit carries patch");
                let candidate = match graph::apply_patch(&snapshot_json, patch) {
                    Ok(candidate) => candidate,
                    Err(issue) => {
                        return finish_invalid(
                            &mut status,
                            &request,
                            Some(synced_view.clone()),
                            vec![protocol_issue(&issue)],
                        );
                    }
                };
                // 协作开关关闭后立即封闭旧直接提交资格；预览不受开关影响，
                // 也不会因开关开启被自动应用。
                if request.name == ToolRequestName::EditGraph
                    && request.direct_commit
                    && !(status.tools.collaboration_allowed()
                        && status.tools.policy_revision() == request.policy_revision)
                {
                    return finish_rejected(
                        &mut status,
                        &request,
                        Some(synced_view.clone()),
                        ToolsError::CollaborationDenied,
                        Vec::new(),
                    );
                }
                if request.name == ToolRequestName::EditGraph && !request.direct_commit {
                    // 默认预览：登记完整类型化提案，不改图、不标 dirty。
                    if status.tools.proposals_len() >= MAX_PROPOSALS {
                        return finish_rejected(
                            &mut status,
                            &request,
                            Some(synced_view.clone()),
                            ToolsError::CapacityExceeded,
                            Vec::new(),
                        );
                    }
                    let proposal_id = status.tools.next_proposal_id()?;
                    status.tools.insert_proposal(ToolProposal {
                        id: proposal_id.clone(),
                        request_id: request.id.clone(),
                        batch_id: request.batch_id.clone(),
                        context: synced_view.clone(),
                        origin: request.origin,
                        patch: patch.clone(),
                        reserved: false,
                        grant_id: request.grant_id,
                    });
                    (
                        ToolOutput {
                            request_id: request.id.clone(),
                            batch_id: request.batch_id.clone(),
                            context: Some(synced_view.clone()),
                            status: ToolOutputStatus::Preview,
                            graph: None,
                            node_types: None,
                            issues: Vec::new(),
                            proposal_id: Some(proposal_id),
                            code: None,
                        },
                        None,
                    )
                } else {
                    // 提交：原子更新完整项目、graphVersion 与 W2a dirty/revision，
                    // 保留前后完整项目作为唯一交付/恢复依据。
                    let before_project_json = snapshot_json.clone();
                    let new_view = match status.generation.accept_project_graph(
                        &synced_view,
                        candidate.project_json.clone(),
                        candidate.changed,
                    ) {
                        Ok(view) => view,
                        Err(error) => return Err(generation_error_to_tools(error)),
                    };
                    status.project.dirty = true;
                    status.project.revision += 1;
                    // 前后项目均经 W2a 完整校验（各受 96 MiB 上限约束）。
                    let document_revision = status.generation.document_revision();
                    status.tools.commit_delivery(ToolDelivery {
                        request_id: request.id.clone(),
                        batch_id: request.batch_id.clone(),
                        context: new_view.clone(),
                        project_json: candidate.project_json.clone(),
                        before_project_json: before_project_json.clone(),
                        document_revision,
                        proposal_id: request.proposal_id.clone(),
                    });
                    // 提交后同步工具投影：state.context 立即反映提交后版本，
                    // 不在返回状态中保留提交前 context（预检已覆盖本步）。
                    let snapshot = GenerationSnapshot::of(&status.generation);
                    match status.tools.observe_generation(&snapshot) {
                        Ok(_) => {}
                        Err(_) => return Err(ToolsError::BridgeUnavailable),
                    }
                    // MCP 投影同源推进提交后 context；通知只失效，不带图正文。
                    crate::workbench_mcp::observe_mcp(&mut status)?;
                    (
                        ToolOutput {
                            request_id: request.id.clone(),
                            batch_id: request.batch_id.clone(),
                            context: Some(new_view.clone()),
                            status: ToolOutputStatus::Committed,
                            graph: None,
                            node_types: None,
                            issues: Vec::new(),
                            proposal_id: None,
                            code: None,
                        },
                        Some(ToolsProject {
                            request_id: request.id.clone(),
                            context: new_view,
                            project_json: candidate.project_json,
                            before_project_json,
                        }),
                    )
                }
            }
        };
        status.tools.finish_pending(&request.id, output)?;
        status.tools_dirty = true;
        if project.is_some() {
            status.generation_dirty = true;
            status.generation_project_dirty = true;
        }
        // 回执与 state/project/delivery 同源：提交成功时即提交后 context。
        let receipt_context = match &project {
            Some(entry) => Some(entry.context.clone()),
            None => Some(synced_view.clone()),
        };
        let state = status.tools.state();
        drop(status);
        Ok(ToolsReply {
            state,
            receipt: Some(ToolsReceipt {
                operation: ToolsReceiptOperation::Service,
                request_id: Some(request.id),
                context: receipt_context,
            }),
            project,
        })
    }

    /// 前端显式终结尚未服务的请求；与 service 竞争只能有一方取得请求。
    fn tools_reject(
        &self,
        document_revision: Option<u64>,
        request_id: String,
        code: RejectCode,
    ) -> Result<ToolsReply, ToolsError> {
        if !valid_identifier(&request_id) {
            return Err(ToolsError::InvalidCommand);
        }
        let mut status = self.lock();
        require_tools_document(&status, document_revision)?;
        let batch_id = status
            .tools
            .pending_request(&request_id)
            .map(|request| request.batch_id.clone())
            .ok_or(ToolsError::StaleRequest)?;
        let output = ToolOutput {
            request_id: request_id.clone(),
            batch_id,
            context: None,
            status: ToolOutputStatus::Rejected,
            graph: None,
            node_types: None,
            issues: Vec::new(),
            proposal_id: None,
            code: Some(code.error()),
        };
        status.tools.finish_pending(&request_id, output)?;
        status.tools_dirty = true;
        let state = status.tools.state();
        drop(status);
        Ok(ToolsReply {
            state,
            receipt: Some(ToolsReceipt {
                operation: ToolsReceiptOperation::Reject,
                request_id: Some(request_id),
                context: None,
            }),
            project: None,
        })
    }

    /// 批准为提案创建新宿主批次；入队时预留提案，重复批准一律拒绝。
    fn tools_approve(
        &self,
        document_revision: Option<u64>,
        client_request_id: String,
        proposal_id: String,
        context: ProjectContext,
        expected_policy_revision: u64,
    ) -> Result<ToolsReply, ToolsError> {
        if !valid_identifier(&client_request_id) || !valid_identifier(&proposal_id) {
            return Err(ToolsError::InvalidCommand);
        }
        let mut status = self.lock();
        require_tools_document(&status, document_revision)?;
        gate_tools_mutation(&status)?;
        let proposal = {
            let tools = &status.tools;
            let proposal = tools
                .proposal(&proposal_id)
                .ok_or(ToolsError::StaleRequest)?;
            if proposal.reserved {
                return Err(ToolsError::DuplicateRequest);
            }
            if tools.context() != Some(&context) || proposal.context != context {
                return Err(ToolsError::StaleContext);
            }
            if tools.policy_revision() != expected_policy_revision {
                return Err(ToolsError::StalePolicy);
            }
            proposal.clone()
        };
        let request_id = {
            let tools = &mut status.tools;
            tools.precheck_enqueue(&client_request_id)?;
            let request_id = tools.next_request_id()?;
            let batch_id = tools.next_host_batch_id()?;
            tools.finish_enqueue(ToolRequest {
                id: request_id.clone(),
                client_request_id,
                batch_id,
                name: ToolRequestName::ApplyProposal,
                origin: proposal.origin,
                requires_edit: true,
                context: Some(proposal.context.clone()),
                patch: Some(proposal.patch.clone()),
                policy_revision: tools.policy_revision(),
                direct_commit: false,
                proposal_id: Some(proposal.id.clone()),
                grant_id: proposal.grant_id,
            })?;
            let reserved = tools
                .proposal_mut(&proposal.id)
                .expect("proposal present above");
            reserved.reserved = true;
            request_id
        };
        status.tools_dirty = true;
        let state = status.tools.state();
        drop(status);
        Ok(ToolsReply {
            state,
            receipt: Some(ToolsReceipt {
                operation: ToolsReceiptOperation::Approve,
                request_id: Some(request_id),
                context: Some(context),
            }),
            project: None,
        })
    }

    fn tools_dismiss(
        &self,
        document_revision: Option<u64>,
        proposal_id: String,
        context: ProjectContext,
    ) -> Result<ToolsReply, ToolsError> {
        if !valid_identifier(&proposal_id) {
            return Err(ToolsError::InvalidCommand);
        }
        let mut status = self.lock();
        require_tools_document(&status, document_revision)?;
        if status.exit_owner.is_some() {
            return Err(ToolsError::ExitInProgress);
        }
        if status.tools.context() != Some(&context) {
            return Err(ToolsError::StaleContext);
        }
        {
            let tools = &mut status.tools;
            let proposal = tools
                .proposal(&proposal_id)
                .ok_or(ToolsError::StaleRequest)?;
            if proposal.reserved {
                return Err(ToolsError::DuplicateRequest);
            }
            // 删除提案是可见变更：预检后推进 revision，不留半状态。
            tools.reserve_steps(1)?;
            tools.consume_proposal(&proposal_id);
            tools.bump_revision()?;
        }
        status.tools_dirty = true;
        let state = status.tools.state();
        drop(status);
        Ok(ToolsReply {
            state,
            receipt: Some(ToolsReceipt {
                operation: ToolsReceiptOperation::Dismiss,
                request_id: None,
                context: Some(context),
            }),
            project: None,
        })
    }

    /// 前端安装成功后的确认；回包丢失时重读已记录的 applied 状态即可收口。
    fn tools_acknowledge(
        &self,
        document_revision: Option<u64>,
        request_id: String,
        context: ProjectContext,
    ) -> Result<ToolsReply, ToolsError> {
        if !valid_identifier(&request_id) {
            return Err(ToolsError::InvalidCommand);
        }
        let mut status = self.lock();
        require_tools_document(&status, document_revision)?;
        let matches_delivery = status
            .tools
            .delivery()
            .is_some_and(|record| record.request_id == request_id);
        if matches_delivery {
            if status
                .tools
                .delivery()
                .is_some_and(|record| record.context != context)
            {
                return Err(ToolsError::StaleContext);
            }
            // 推进步在变异前预检：耗尽时保持待交付原状，不先清锁再报错。
            status.tools.reserve_steps(1)?;
            let delivery = status
                .tools
                .take_delivery(&request_id)
                .expect("delivery checked above");
            status.tools.push_output(ToolOutput {
                request_id: request_id.clone(),
                batch_id: delivery.batch_id.clone(),
                context: Some(delivery.context.clone()),
                status: ToolOutputStatus::Applied,
                graph: None,
                node_types: None,
                issues: Vec::new(),
                proposal_id: None,
                code: None,
            });
            let _cleared = status.tools.clear_exit_prompt_if_unblocked();
            status.tools.bump_revision()?;
            status.tools_dirty = true;
            let state = status.tools.state();
            drop(status);
            Ok(ToolsReply {
                state,
                receipt: Some(ToolsReceipt {
                    operation: ToolsReceiptOperation::Acknowledge,
                    request_id: Some(request_id),
                    context: Some(delivery.context),
                }),
                project: None,
            })
        } else if let Some(applied) = status.tools.applied_context(&request_id) {
            // 已 applied：不重复安装、不重复记历史，直接回执当前状态；
            // 幂等 ack 仍须精确核对 context，错误 context 不返回成功。
            if applied != context {
                return Err(ToolsError::StaleContext);
            }
            Ok(ToolsReply {
                state: status.tools.state(),
                receipt: Some(ToolsReceipt {
                    operation: ToolsReceiptOperation::Acknowledge,
                    request_id: Some(request_id),
                    context: Some(applied),
                }),
                project: None,
            })
        } else {
            Err(ToolsError::StaleRequest)
        }
    }

    /// 只读匹配记录中的已提交完整项目；查询不清锁、不重复记历史。
    fn tools_recover(
        &self,
        document_revision: Option<u64>,
        request_id: String,
    ) -> Result<ToolsReply, ToolsError> {
        if !valid_identifier(&request_id) {
            return Err(ToolsError::InvalidCommand);
        }
        let status = self.lock();
        require_tools_document(&status, document_revision)?;
        let record = status
            .tools
            .delivery()
            .filter(|delivery| delivery.request_id == request_id)
            .ok_or(ToolsError::StaleRequest)?;
        Ok(ToolsReply {
            state: status.tools.state(),
            receipt: None,
            project: Some(ToolsProject {
                request_id: record.request_id.clone(),
                context: record.context.clone(),
                project_json: record.project_json.clone(),
                before_project_json: record.before_project_json.clone(),
            }),
        })
    }
}

/// 允许取消/确认/恢复之外的工具命令在退出门取得后拒绝；
/// 待交付期间新请求与提交一律拒绝，直至显式恢复或明确丢弃。
fn gate_tools_mutation(status: &WorkbenchStatus) -> Result<(), ToolsError> {
    if status.exit_owner.is_some() {
        return Err(ToolsError::ExitInProgress);
    }
    if status.tools.delivery().is_some() {
        return Err(ToolsError::RecoveryRequired);
    }
    Ok(())
}

/// patch 的队列保留前预算：编码最多 256 KiB、操作最多 128 项。
/// 预算检查不能延后到 service：保留前即拒绝，队列不留超限请求。
fn precheck_patch(patch: &Option<serde_json::Value>) -> Result<(), ToolsError> {
    let Some(patch) = patch.as_ref() else {
        return Ok(());
    };
    if serde_json::to_vec(patch)
        .map_err(|_| ToolsError::InvalidPatch)?
        .len()
        > PATCH_BYTES
    {
        return Err(ToolsError::CapacityExceeded);
    }
    if let Some(object) = patch.as_object() {
        let mut operations = 0usize;
        for name in [
            "addNodes",
            "updateNodes",
            "removeNodeIds",
            "addConnections",
            "removeConnectionIds",
        ] {
            if let Some(value) = object.get(name) {
                operations += value.as_array().ok_or(ToolsError::InvalidPatch)?.len();
            }
        }
        if operations > PATCH_OPERATIONS {
            return Err(ToolsError::CapacityExceeded);
        }
    }
    Ok(())
}

/// local 窗口命令与内部能力入口共用的入队实现：同一围栏、预算与批次检查；
/// requiresEdit 仅在已获准直接提交时为 true，默认 edit_graph 预览不取编辑租约。
fn enqueue_locked(
    status: &mut WorkbenchStatus,
    client_request_id: String,
    params: ToolCallParams,
    origin: ToolOrigin,
    grant_id: Option<u64>,
) -> Result<String, ToolsError> {
    gate_tools_mutation(status)?;
    precheck_patch(&params.patch)?;
    let tools = &mut status.tools;
    tools.precheck_enqueue(&client_request_id)?;
    if tools.batch_consumed(&params.batch_id) {
        return Err(ToolsError::DuplicateBatch);
    }
    let request_id = tools.next_request_id()?;
    let direct_commit = params.name == ToolRequestName::EditGraph && tools.collaboration_allowed();
    tools.finish_enqueue(ToolRequest {
        id: request_id.clone(),
        client_request_id,
        batch_id: params.batch_id,
        name: params.name,
        origin,
        requires_edit: direct_commit,
        context: params.context,
        patch: params.patch,
        policy_revision: tools.policy_revision(),
        direct_commit,
        proposal_id: None,
        grant_id,
    })?;
    Ok(request_id)
}

fn require_tools_document(
    status: &WorkbenchStatus,
    document_revision: Option<u64>,
) -> Result<(), ToolsError> {
    let expected = document_revision
        .filter(|value| valid_revision(*value))
        .ok_or(ToolsError::InvalidCommand)?;
    if expected != status.generation.document_revision()
        || status.generation.document_session().is_none()
    {
        return Err(ToolsError::StaleSession);
    }
    Ok(())
}

fn state_reply(state: &ToolsState) -> ToolsReply {
    ToolsReply {
        state: state.clone(),
        receipt: None,
        project: None,
    }
}

/// 预检已覆盖的封闭故障按同义码上抛，不吞错也不伪造成功。
fn generation_error_to_tools(error: GenerationError) -> ToolsError {
    match error {
        GenerationError::StaleContext => ToolsError::StaleContext,
        GenerationError::CapacityExceeded => ToolsError::CapacityExceeded,
        _ => ToolsError::BridgeUnavailable,
    }
}

fn graph_summary(value: serde_json::Value) -> Result<GraphSummary, ToolsError> {
    serde_json::from_value(value).map_err(|_| ToolsError::BridgeUnavailable)
}

fn node_type_summaries() -> Result<Vec<NodeTypeSummary>, ToolsError> {
    graph::node_types()
        .into_iter()
        .map(|value| serde_json::from_value(value).map_err(|_| ToolsError::BridgeUnavailable))
        .collect()
}

fn issue_code(issue: &graph::ToolIssue) -> ToolsError {
    match issue.code {
        "capacity_exceeded" => ToolsError::CapacityExceeded,
        "invalid_patch" => ToolsError::InvalidPatch,
        "invalid_project" => ToolsError::InvalidProject,
        _ => ToolsError::BridgeUnavailable,
    }
}

fn finish_rejected(
    status: &mut WorkbenchStatus,
    request: &ToolRequest,
    context: Option<ProjectContext>,
    code: ToolsError,
    issues: Vec<ToolIssue>,
) -> Result<ToolsReply, ToolsError> {
    let output = ToolOutput {
        request_id: request.id.clone(),
        batch_id: request.batch_id.clone(),
        context: context.clone(),
        status: ToolOutputStatus::Rejected,
        graph: None,
        node_types: None,
        issues,
        proposal_id: None,
        code: Some(code),
    };
    status.tools.finish_pending(&request.id, output)?;
    status.tools_dirty = true;
    Ok(ToolsReply {
        state: status.tools.state(),
        receipt: Some(ToolsReceipt {
            operation: ToolsReceiptOperation::Service,
            request_id: Some(request.id.clone()),
            context,
        }),
        project: None,
    })
}

fn finish_invalid(
    status: &mut WorkbenchStatus,
    request: &ToolRequest,
    context: Option<ProjectContext>,
    issues: Vec<ToolIssue>,
) -> Result<ToolsReply, ToolsError> {
    let output = ToolOutput {
        request_id: request.id.clone(),
        batch_id: request.batch_id.clone(),
        context: context.clone(),
        status: ToolOutputStatus::Invalid,
        graph: None,
        node_types: None,
        issues,
        proposal_id: None,
        code: None,
    };
    status.tools.finish_pending(&request.id, output)?;
    status.tools_dirty = true;
    Ok(ToolsReply {
        state: status.tools.state(),
        receipt: Some(ToolsReceipt {
            operation: ToolsReceiptOperation::Service,
            request_id: Some(request.id.clone()),
            context,
        }),
        project: None,
    })
}
