//! W2c 图工具核心状态机：请求队列、协作策略 CAS、提案、待交付记录与计数器预算。
//! 纯状态推进，不做 I/O、不读图；图同步与批次裁决由 WorkbenchState 的
//! 受信同步边界串行调用，任何可见变化都推进单调 revision，溢出拒绝且不留半状态。

use std::collections::{HashSet, VecDeque};

use super::protocol::{
    ToolDeliveryView, ToolIssue, ToolOrigin, ToolOutput, ToolOutputStatus, ToolProposalView,
    ToolRequestName, ToolRequestView, ToolsError, ToolsState,
};
use crate::generation::core::GenerationCore;
use crate::generation::protocol::{MAX_SAFE_INTEGER, ProjectContext};

/// 队列内未服务请求上限。
pub(crate) const MAX_PENDING: usize = 8;
/// 未消费提案上限。
pub(crate) const MAX_PROPOSALS: usize = 32;
/// 输出保留条数；淘汰不释放已消费 ID。
pub(crate) const MAX_OUTPUTS: usize = 32;
/// 每打开代际累计请求/批次上限。
pub(crate) const MAX_TOTAL_PER_GENERATION: u64 = 256;
/// 宿主批次保留前缀；外部 batchId 禁用。
pub(crate) const HOST_BATCH_PREFIX: &str = "host:";
/// 活跃来源授权上限；超限明确拒绝，不静默淘汰仍有效的授权。
#[allow(dead_code)]
pub(crate) const MAX_ACTIVE_GRANTS: usize = 16;
/// 每打开代际累计签发来源授权上限。
#[allow(dead_code)]
pub(crate) const MAX_TOTAL_GRANTS: u64 = 256;
/// 请求归属记录上限；覆盖可见输出（32 条）即可精确判定输出归属。
#[allow(dead_code)]
pub(crate) const MAX_REQUEST_OWNERS: usize = 64;

/// 排队中的不可变工具请求；服务时才读取实际图。
#[derive(Clone)]
pub(crate) struct ToolRequest {
    pub(crate) id: String,
    pub(crate) client_request_id: String,
    pub(crate) batch_id: String,
    pub(crate) name: ToolRequestName,
    pub(crate) origin: ToolOrigin,
    pub(crate) requires_edit: bool,
    /// 入队时固定的预期 context；read/list 允许 None。
    pub(crate) context: Option<ProjectContext>,
    pub(crate) patch: Option<serde_json::Value>,
    /// 入队时的协作策略水位；直接提交资格在服务时按它复验。
    pub(crate) policy_revision: u64,
    /// edit_graph 入队时协作开关已开启，预期直接提交。
    pub(crate) direct_commit: bool,
    /// apply_proposal 请求对应并最终消费的提案。
    pub(crate) proposal_id: Option<String>,
    /// 签发来源能力的 grant ID；local 窗口请求为 None。
    /// 服务前按它再验来源，撤权/换代即拒绝，不影响已提交图。
    pub(crate) grant_id: Option<u64>,
}

impl ToolRequest {
    pub(crate) fn view(&self) -> ToolRequestView {
        ToolRequestView {
            id: self.id.clone(),
            client_request_id: self.client_request_id.clone(),
            batch_id: self.batch_id.clone(),
            name: self.name,
            origin: self.origin,
            requires_edit: self.requires_edit,
        }
    }
}

/// 校验成功后登记的完整类型化提案；批准一次后保留原批次关联。
#[derive(Clone)]
pub(crate) struct ToolProposal {
    pub(crate) id: String,
    pub(crate) request_id: String,
    pub(crate) batch_id: String,
    pub(crate) context: ProjectContext,
    pub(crate) origin: ToolOrigin,
    pub(crate) patch: serde_json::Value,
    /// 已被 approve 预留；不再可批准或丢弃。
    pub(crate) reserved: bool,
    /// 产生该提案的请求来源能力；批准时随 apply 请求携带以便服务再验。
    pub(crate) grant_id: Option<u64>,
}

impl ToolProposal {
    pub(crate) fn view(&self) -> ToolProposalView {
        ToolProposalView {
            id: self.id.clone(),
            request_id: self.request_id.clone(),
            batch_id: self.batch_id.clone(),
            context: self.context.clone(),
            origin: self.origin,
            patch: self.patch.clone(),
        }
    }
}

/// 已提交未交付（或 reload 后待显式恢复）的整组编辑记录。
pub(crate) struct ToolDelivery {
    pub(crate) request_id: String,
    pub(crate) batch_id: String,
    /// 提交后 context；acknowledge/recover 以它精确匹配。
    pub(crate) context: ProjectContext,
    pub(crate) project_json: String,
    pub(crate) before_project_json: String,
    /// 提交时的 document；reload 后改绑到新 document。
    pub(crate) document_revision: u64,
    pub(crate) proposal_id: Option<String>,
}

impl ToolDelivery {
    pub(crate) fn view(&self) -> ToolDeliveryView {
        ToolDeliveryView {
            request_id: self.request_id.clone(),
            batch_id: self.batch_id.clone(),
            context: self.context.clone(),
        }
    }
}

/// GenerationCore 的可见投影快照；取值后工具推进不再与 generation 借位冲突。
pub(crate) struct GenerationSnapshot {
    pub(crate) document_revision: u64,
    pub(crate) document_session: Option<String>,
    pub(crate) context: Option<ProjectContext>,
    pub(crate) open_generation: u64,
}

impl GenerationSnapshot {
    pub(crate) fn of(generation: &GenerationCore) -> Self {
        Self {
            document_revision: generation.document_revision(),
            document_session: generation.document_session().map(str::to_owned),
            context: generation.context(),
            open_generation: generation.open_generation(),
        }
    }
}

/// 来源授权表内的受信记录；只由受信 Rust 授权入口经 ToolsCore 登记。
/// 首批冻结接口：拥有方在后续批次接线，与 protocol.rs 的协议保留码同按
/// dead_code 保留。
#[allow(dead_code)]
pub(crate) struct ToolSourceGrant {
    pub(crate) id: u64,
    pub(crate) origin: ToolOrigin,
    pub(crate) document_revision: u64,
    pub(crate) project_id: String,
    pub(crate) open_generation: u64,
}

pub(crate) struct ToolsCore {
    revision: u64,
    policy_revision: u64,
    collaboration_allowed: bool,
    /// 下列三项缓存 GenerationCore 的可见投影；变化即推进 tools revision。
    document_revision: u64,
    document_session: Option<String>,
    context: Option<ProjectContext>,
    open_generation: u64,
    pending: Vec<ToolRequest>,
    proposals: Vec<ToolProposal>,
    delivery: Option<ToolDelivery>,
    outputs: VecDeque<ToolOutput>,
    /// 已消费批次/clientRequest ID；单独保留到打开代际失效。
    consumed_batches: HashSet<String>,
    consumed_client_ids: HashSet<String>,
    /// 来源授权表与单调 grant 序列；打开代际变化自动失效全部能力。
    /// 首批冻结接口：拥有方在后续批次接线，消费方暂仅受信测试。
    #[allow(dead_code)]
    source_grants: Vec<ToolSourceGrant>,
    #[allow(dead_code)]
    next_grant_sequence: u64,
    grants_total: u64,
    /// 请求归属（requestId -> 来源 grant）；有界保留，输出外传只认自己的能力。
    request_owners: VecDeque<(String, Option<u64>)>,
    physical_activities: HashSet<u64>,
    attention_holds: HashSet<u64>,
    next_activity: u64,
    requests_total: u64,
    batches_total: u64,
    next_request_sequence: u64,
    next_proposal_sequence: u64,
    next_batch_sequence: u64,
    exit_blocked: bool,
}

impl ToolsCore {
    pub(crate) fn new() -> Self {
        Self {
            revision: 1,
            policy_revision: 1,
            collaboration_allowed: false,
            document_revision: 1,
            document_session: None,
            context: None,
            open_generation: 1,
            pending: Vec::new(),
            proposals: Vec::new(),
            delivery: None,
            outputs: VecDeque::new(),
            consumed_batches: HashSet::new(),
            consumed_client_ids: HashSet::new(),
            source_grants: Vec::new(),
            next_grant_sequence: 1,
            grants_total: 0,
            request_owners: VecDeque::new(),
            physical_activities: HashSet::new(),
            attention_holds: HashSet::new(),
            next_activity: 1,
            requests_total: 0,
            batches_total: 0,
            next_request_sequence: 1,
            next_proposal_sequence: 1,
            next_batch_sequence: 1,
            exit_blocked: false,
        }
    }

    pub(crate) fn revision(&self) -> u64 {
        self.revision
    }

    pub(crate) fn policy_revision(&self) -> u64 {
        self.policy_revision
    }

    pub(crate) fn collaboration_allowed(&self) -> bool {
        self.collaboration_allowed
    }

    pub(crate) fn delivery(&self) -> Option<&ToolDelivery> {
        self.delivery.as_ref()
    }

    pub(crate) fn context(&self) -> Option<&ProjectContext> {
        self.context.as_ref()
    }

    pub(crate) fn proposals_len(&self) -> usize {
        self.proposals.len()
    }

    pub(crate) fn state(&self) -> ToolsState {
        ToolsState {
            revision: self.revision,
            document_revision: self.document_revision,
            document_session: self.document_session.clone(),
            context: self.context.clone(),
            policy_revision: self.policy_revision,
            collaboration_allowed: self.collaboration_allowed,
            pending: self.pending.iter().map(ToolRequest::view).collect(),
            proposals: self.proposals.iter().map(ToolProposal::view).collect(),
            delivery: self.delivery.as_ref().map(ToolDelivery::view),
            outputs: self.outputs.iter().cloned().collect(),
            exit_blocked: self.exit_blocked,
        }
    }

    fn ensure_revision_headroom(&self, transitions: u64) -> Result<(), ToolsError> {
        if MAX_SAFE_INTEGER.saturating_sub(self.revision) < transitions {
            return Err(ToolsError::BridgeUnavailable);
        }
        Ok(())
    }

    fn bump(&mut self) -> Result<(), ToolsError> {
        self.ensure_revision_headroom(1)?;
        self.revision += 1;
        Ok(())
    }

    /// 调用方已完成全部校验后的收尾推进；预检保证不再失败。
    pub(crate) fn bump_revision(&mut self) -> Result<(), ToolsError> {
        self.bump()
    }

    /// 变更前的精确水位预检；调用方保证之后同一锁内完成全部推进。
    pub(crate) fn reserve_steps(&self, steps: u64) -> Result<(), ToolsError> {
        self.ensure_revision_headroom(steps)
    }

    /// 两条推进步的保守预检（单次可见变化及其收尾）。
    pub(crate) fn reserve_transition(&self) -> Result<(), ToolsError> {
        self.reserve_steps(2)
    }

    pub(crate) fn reserve_project_transition(&self) -> Result<(), ToolsError> {
        self.reserve_steps(2)?;
        if self.policy_revision >= MAX_SAFE_INTEGER {
            return Err(ToolsError::BridgeUnavailable);
        }
        Ok(())
    }

    pub(crate) fn blocks_exit(&self) -> bool {
        !self.pending.is_empty()
            || self.delivery.is_some()
            || !self.physical_activities.is_empty()
            || !self.attention_holds.is_empty()
    }

    pub(crate) fn begin_activity(&mut self) -> Result<u64, ToolsError> {
        self.ensure_revision_headroom(1)?;
        if self.physical_activities.len() >= 4 || self.next_activity >= MAX_SAFE_INTEGER {
            return Err(ToolsError::CapacityExceeded);
        }
        let id = self.next_activity;
        self.next_activity += 1;
        self.physical_activities.insert(id);
        self.revision += 1;
        Ok(id)
    }

    #[allow(dead_code)] // Runtime owners are connected in the next implementation batch.
    pub(crate) fn finish_activity(&mut self, id: u64) -> Result<bool, ToolsError> {
        if !self.physical_activities.contains(&id) {
            return Ok(false);
        }
        self.ensure_revision_headroom(1)?;
        self.physical_activities.remove(&id);
        self.clear_exit_prompt_if_unblocked();
        self.revision += 1;
        Ok(true)
    }

    pub(crate) fn begin_attention(&mut self) -> Result<u64, ToolsError> {
        self.ensure_revision_headroom(1)?;
        if self.attention_holds.len() >= 64 || self.next_activity >= MAX_SAFE_INTEGER {
            return Err(ToolsError::CapacityExceeded);
        }
        let id = self.next_activity;
        self.next_activity += 1;
        self.attention_holds.insert(id);
        self.revision += 1;
        Ok(id)
    }

    #[allow(dead_code)] // Runtime owners are connected in the next implementation batch.
    pub(crate) fn finish_attention(&mut self, id: u64) -> Result<bool, ToolsError> {
        if !self.attention_holds.contains(&id) {
            return Ok(false);
        }
        self.ensure_revision_headroom(1)?;
        self.attention_holds.remove(&id);
        self.clear_exit_prompt_if_unblocked();
        self.revision += 1;
        Ok(true)
    }

    pub(crate) fn cancel_source_pending(&mut self, grant_id: u64) -> Result<(), ToolsError> {
        let requests: Vec<_> = self
            .pending
            .iter()
            .filter(|request| request.grant_id == Some(grant_id))
            .cloned()
            .collect();
        self.reserve_steps(requests.len() as u64)?;
        for request in requests {
            self.finish_pending(
                &request.id,
                ToolOutput {
                    request_id: request.id.clone(),
                    batch_id: request.batch_id.clone(),
                    context: request.context.clone(),
                    status: super::protocol::ToolOutputStatus::Rejected,
                    graph: None,
                    node_types: None,
                    issues: Vec::new(),
                    proposal_id: None,
                    code: Some(ToolsError::EditorUnavailable),
                },
            )?;
        }
        Ok(())
    }

    pub(crate) fn exit_prompt_active(&self) -> bool {
        self.exit_blocked
    }

    pub(crate) fn set_exit_prompt(&mut self, blocked: bool) -> Result<(), ToolsError> {
        if self.exit_blocked == blocked {
            return Ok(());
        }
        self.ensure_revision_headroom(1)?;
        self.exit_blocked = blocked;
        self.bump()
    }

    /// 队列与交付清空后清除退出提示；返回是否发生可见变化。
    pub(crate) fn clear_exit_prompt_if_unblocked(&mut self) -> bool {
        if self.exit_blocked && !self.blocks_exit() {
            self.exit_blocked = false;
            true
        } else {
            false
        }
    }

    // ---- generation 投影同步 ----

    /// 跟随 GenerationCore 的可见变化；打开代际推进时重置代际内计数器。
    pub(crate) fn observe_generation(
        &mut self,
        snapshot: &GenerationSnapshot,
    ) -> Result<bool, ToolsError> {
        self.observe_transition(
            snapshot.document_revision,
            snapshot.document_session.clone(),
            snapshot.context.clone(),
            snapshot.open_generation,
        )
    }

    fn observe_transition(
        &mut self,
        document_revision: u64,
        document_session: Option<String>,
        context: Option<ProjectContext>,
        open_generation: u64,
    ) -> Result<bool, ToolsError> {
        let changed = self.document_revision != document_revision
            || self.document_session != document_session
            || self.context != context
            || self.open_generation != open_generation;
        if changed {
            self.ensure_revision_headroom(1)?;
        }
        if open_generation != self.open_generation {
            self.open_generation = open_generation;
            self.consumed_batches.clear();
            self.consumed_client_ids.clear();
            // 打开代际变化自动失效全部来源能力；代际内签发计数一并重置。
            self.source_grants.clear();
            self.grants_total = 0;
            self.request_owners.clear();
            self.requests_total = 0;
            self.batches_total = 0;
        }
        if changed {
            // 单步推进：命令级预检已在调用方完成，这里只保证本步本身。
            self.ensure_revision_headroom(1)?;
            self.document_revision = document_revision;
            self.document_session = document_session;
            self.context = context;
            self.revision += 1;
        }
        Ok(changed)
    }

    /// attach（真正 reload）：作废旧 document 的请求、提案与输出，关闭协作许可并
    /// 推进策略水位，作废旧直接提交资格与旧来源能力（换代由 observe 统一清空）；
    /// 未交付图保留为恢复依据并改绑新 document，保持 dirty 与恢复锁。
    pub(crate) fn invalidate_document(
        &mut self,
        snapshot: &GenerationSnapshot,
    ) -> Result<(), ToolsError> {
        // 策略推进与投影跟随各推进一步；预检后不再失败，不留半状态。
        self.ensure_revision_headroom(2)?;
        if self.policy_revision >= MAX_SAFE_INTEGER {
            return Err(ToolsError::BridgeUnavailable);
        }
        self.pending.clear();
        self.proposals.clear();
        self.outputs.clear();
        self.collaboration_allowed = false;
        self.policy_revision += 1;
        if let Some(delivery) = self.delivery.as_mut() {
            delivery.document_revision = snapshot.document_revision;
        }
        self.observe_generation(snapshot).map(|_| ())
    }

    /// 显式新建/丢弃：清除恢复记录与全部工具状态，关闭协作许可并推进策略水位；
    /// 打开代际由调用方推进。
    pub(crate) fn reset_for_new_project(
        &mut self,
        snapshot: &GenerationSnapshot,
    ) -> Result<(), ToolsError> {
        // 策略推进与投影跟随各推进一步；预检后不再失败，不留半状态。
        self.ensure_revision_headroom(2)?;
        if self.policy_revision >= MAX_SAFE_INTEGER {
            return Err(ToolsError::BridgeUnavailable);
        }
        self.pending.clear();
        self.proposals.clear();
        self.delivery = None;
        self.outputs.clear();
        self.collaboration_allowed = false;
        self.policy_revision += 1;
        self.observe_generation(snapshot).map(|_| ())
    }

    // ---- 队列 ----

    pub(crate) fn pending_request(&self, request_id: &str) -> Option<&ToolRequest> {
        self.pending.iter().find(|request| request.id == request_id)
    }

    pub(crate) fn next_request_id(&mut self) -> Result<String, ToolsError> {
        if self.next_request_sequence >= MAX_SAFE_INTEGER {
            return Err(ToolsError::BridgeUnavailable);
        }
        let id = format!("treq-{:x}", self.next_request_sequence);
        self.next_request_sequence += 1;
        Ok(id)
    }

    pub(crate) fn next_host_batch_id(&mut self) -> Result<String, ToolsError> {
        if self.next_batch_sequence >= MAX_SAFE_INTEGER {
            return Err(ToolsError::BridgeUnavailable);
        }
        let id = format!("{HOST_BATCH_PREFIX}b-{:x}", self.next_batch_sequence);
        self.next_batch_sequence += 1;
        Ok(id)
    }

    /// 入队前的全部预算/重复预检；耗尽不留半状态。
    pub(crate) fn precheck_enqueue(&self, client_request_id: &str) -> Result<(), ToolsError> {
        if self.pending.len() >= MAX_PENDING {
            return Err(ToolsError::CapacityExceeded);
        }
        if self.requests_total >= MAX_TOTAL_PER_GENERATION
            || self.batches_total >= MAX_TOTAL_PER_GENERATION
        {
            return Err(ToolsError::CapacityExceeded);
        }
        if self.consumed_client_ids.contains(client_request_id) {
            return Err(ToolsError::DuplicateRequest);
        }
        if self.next_request_sequence >= MAX_SAFE_INTEGER
            || self.next_batch_sequence >= MAX_SAFE_INTEGER
        {
            return Err(ToolsError::BridgeUnavailable);
        }
        self.reserve_transition()
    }

    /// 批次 ID 在当前打开代际中单次消费；同 ID 不重复编辑，内容不同也不覆盖。
    pub(crate) fn batch_consumed(&self, batch_id: &str) -> bool {
        self.consumed_batches.contains(batch_id)
    }

    /// 入队收尾：登记不可变参数并消费批次/clientRequest ID；
    /// 入队对观察者是可见变更，推进 revision（调用方已预检水位）。
    pub(crate) fn finish_enqueue(&mut self, request: ToolRequest) -> Result<(), ToolsError> {
        self.consumed_client_ids
            .insert(request.client_request_id.clone());
        self.consumed_batches.insert(request.batch_id.clone());
        self.request_owners
            .push_back((request.id.clone(), request.grant_id));
        while self.request_owners.len() > MAX_REQUEST_OWNERS {
            self.request_owners.pop_front();
        }
        self.requests_total += 1;
        self.batches_total += 1;
        self.pending.push(request);
        self.bump()
    }

    /// 终结排队请求：记录终态输出、按需清除退出提示并推进 revision。
    /// 全部推进步在变异前预检，耗尽时保持原状（不先清队列再报错）。
    pub(crate) fn finish_pending(
        &mut self,
        request_id: &str,
        output: ToolOutput,
    ) -> Result<ToolRequest, ToolsError> {
        let index = self
            .pending
            .iter()
            .position(|request| request.id == request_id)
            .ok_or(ToolsError::StaleRequest)?;
        self.ensure_revision_headroom(1)?;
        let request = self.pending.remove(index);
        if let Some(proposal_id) = request.proposal_id.as_deref() {
            // Approval is consumed once even when stale/rejected. Release its retained
            // patch and capacity; the consumed request/batch ledger still prevents replay.
            self.consume_proposal(proposal_id);
        }
        self.push_output(output);
        let _cleared = self.clear_exit_prompt_if_unblocked();
        self.revision += 1;
        Ok(request)
    }

    // ---- 提案 ----

    pub(crate) fn next_proposal_id(&mut self) -> Result<String, ToolsError> {
        if self.next_proposal_sequence >= MAX_SAFE_INTEGER {
            return Err(ToolsError::BridgeUnavailable);
        }
        let id = format!("tprop-{:x}", self.next_proposal_sequence);
        self.next_proposal_sequence += 1;
        Ok(id)
    }

    pub(crate) fn insert_proposal(&mut self, proposal: ToolProposal) {
        self.proposals.push(proposal);
    }

    pub(crate) fn proposal(&self, proposal_id: &str) -> Option<&ToolProposal> {
        self.proposals.iter().find(|entry| entry.id == proposal_id)
    }

    pub(crate) fn proposal_mut(&mut self, proposal_id: &str) -> Option<&mut ToolProposal> {
        self.proposals
            .iter_mut()
            .find(|entry| entry.id == proposal_id)
    }

    pub(crate) fn consume_proposal(&mut self, proposal_id: &str) {
        self.proposals.retain(|entry| entry.id != proposal_id);
    }

    /// 只读匹配记录中的已提交完整项目；查询不清锁、不重复记历史。
    pub(crate) fn retained_delivery_project(&self) -> Option<String> {
        self.delivery
            .as_ref()
            .map(|delivery| delivery.project_json.clone())
    }

    /// reload 恢复改绑：把未交付记录的 context 更新为保留图的新代际受信 context。
    pub(crate) fn rebind_delivery_context(&mut self, context: &ProjectContext) {
        if let Some(delivery) = self.delivery.as_mut() {
            delivery.context = context.clone();
        }
    }

    // ---- 来源授权门 ----
    // 首批冻结接口：拥有方（内置助手/MCP）在后续批次接线，当前仅受信测试调用，
    // 与 protocol.rs 的协议保留码同按 dead_code 保留。

    /// 受信入口签发来源授权；绑定签发时的 document/project/openGeneration，
    /// 授权表与代际内累计签发数有硬预算，耗尽明确拒绝。
    #[allow(dead_code)]
    pub(crate) fn authorize_source(
        &mut self,
        origin: ToolOrigin,
        snapshot: &GenerationSnapshot,
    ) -> Result<u64, ToolsError> {
        let Some(context) = snapshot.context.as_ref() else {
            return Err(ToolsError::StaleContext);
        };
        if self.grants_total >= MAX_TOTAL_GRANTS || self.source_grants.len() >= MAX_ACTIVE_GRANTS {
            return Err(ToolsError::CapacityExceeded);
        }
        if self.next_grant_sequence >= MAX_SAFE_INTEGER {
            return Err(ToolsError::BridgeUnavailable);
        }
        let id = self.next_grant_sequence;
        self.next_grant_sequence += 1;
        self.grants_total += 1;
        self.source_grants.push(ToolSourceGrant {
            id,
            origin,
            document_revision: snapshot.document_revision,
            project_id: context.project_id.clone(),
            open_generation: snapshot.open_generation,
        });
        Ok(id)
    }

    /// 拥有方显式撤权：从授权表移除；不回滚已提交图，后续服务/输出外传立即封闭。
    #[allow(dead_code)]
    pub(crate) fn revoke_source(&mut self, grant_id: u64) {
        self.source_grants.retain(|grant| grant.id != grant_id);
    }

    /// service/入队/输出前的来源再验：撤权或 document/project/openGeneration
    /// 变化即失效（打开代际变化已统一清空授权表）。
    pub(crate) fn validate_source(
        &self,
        grant_id: u64,
        snapshot: &GenerationSnapshot,
    ) -> Result<ToolOrigin, ToolsError> {
        let grant = self
            .source_grants
            .iter()
            .find(|grant| grant.id == grant_id)
            .ok_or(ToolsError::StaleSession)?;
        let project_matches = snapshot
            .context
            .as_ref()
            .is_some_and(|context| context.project_id == grant.project_id);
        if !project_matches
            || grant.document_revision != snapshot.document_revision
            || grant.open_generation != snapshot.open_generation
        {
            return Err(ToolsError::StaleSession);
        }
        Ok(grant.origin)
    }

    /// 该来源当前排队中的请求数；撤权/换代前预检释放水位。
    pub(crate) fn pending_for_grant(&self, grant_id: u64) -> usize {
        self.pending
            .iter()
            .filter(|request| request.grant_id == Some(grant_id))
            .count()
    }

    /// 只读取得该能力自己请求的最新输出；其他来源的请求不可见。
    /// committed 之后的 applied 以最新记录为准，助手须等到 applied 才能告诉模型已应用。
    #[allow(dead_code)]
    pub(crate) fn owned_output(&self, grant_id: u64, request_id: &str) -> Option<ToolOutput> {
        let owned = self
            .request_owners
            .iter()
            .any(|(id, owner)| id == request_id && owner.is_some_and(|grant| grant == grant_id));
        if !owned {
            return None;
        }
        self.outputs
            .iter()
            .rev()
            .find(|output| output.request_id == request_id)
            .cloned()
    }

    // ---- 交付 ----

    /// 原子提交收尾：登记待交付记录（含前后完整项目）并消费关联提案。
    pub(crate) fn commit_delivery(&mut self, delivery: ToolDelivery) {
        if let Some(proposal_id) = delivery.proposal_id.clone() {
            self.consume_proposal(&proposal_id);
        }
        self.delivery = Some(delivery);
    }

    pub(crate) fn take_delivery(&mut self, request_id: &str) -> Option<ToolDelivery> {
        if self
            .delivery
            .as_ref()
            .is_some_and(|d| d.request_id == request_id)
        {
            self.delivery.take()
        } else {
            None
        }
    }

    /// 已记录的 applied 输出（ack 回包丢失时的收口证据）。
    pub(crate) fn applied_context(&self, request_id: &str) -> Option<ProjectContext> {
        self.outputs
            .iter()
            .find(|output| {
                output.status == ToolOutputStatus::Applied && output.request_id == request_id
            })
            .and_then(|output| output.context.clone())
    }

    pub(crate) fn push_output(&mut self, output: ToolOutput) {
        self.outputs.push_back(output);
        while self.outputs.len() > MAX_OUTPUTS {
            self.outputs.pop_front();
        }
    }

    // ---- 策略 ----

    /// 协作开关 CAS 推进；水位每次成功设置都推进，阻止旧资格越过新开关。
    pub(crate) fn advance_policy(&mut self, allowed: bool) -> Result<(), ToolsError> {
        if self.policy_revision >= MAX_SAFE_INTEGER {
            return Err(ToolsError::BridgeUnavailable);
        }
        self.reserve_transition()?;
        self.collaboration_allowed = allowed;
        self.policy_revision += 1;
        self.bump()
    }

    /// 仅测试边界：把 revision 推到耗尽，验证封闭故障不留半状态。
    #[cfg(test)]
    pub(crate) fn exhaust_revision_for_test(&mut self) {
        self.revision = MAX_SAFE_INTEGER;
    }
}

/// 由纯图模块的有界 issue 构造协议输出 issue。
pub(crate) fn protocol_issue(issue: &super::graph::ToolIssue) -> ToolIssue {
    ToolIssue {
        code: issue.code.to_owned(),
        path: issue.path.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generation_changes_advance_tools_projection_and_reset_generation_scoped_counters() {
        let mut core = ToolsCore::new();
        let mut generation = GenerationCore::new();
        let snapshot = GenerationSnapshot::of(&generation);
        assert!(!core.observe_generation(&snapshot).unwrap());
        generation.attach("session-1", 1).unwrap();
        let snapshot = GenerationSnapshot::of(&generation);
        assert!(core.observe_generation(&snapshot).unwrap());
        assert_eq!(core.state().document_revision, snapshot.document_revision);
        assert_eq!(core.state().document_session.as_deref(), Some("session-1"));
        // 打开代际推进后，代际内计数器与已消费 ID 全部失效。
        core.finish_enqueue(ToolRequest {
            id: "treq-1".into(),
            client_request_id: "client-1".into(),
            batch_id: "batch-1".into(),
            name: ToolRequestName::ReadGraph,
            origin: ToolOrigin::Local,
            requires_edit: false,
            context: None,
            patch: None,
            policy_revision: core.policy_revision(),
            direct_commit: false,
            proposal_id: None,
            grant_id: None,
        })
        .unwrap();
        core.reset_for_new_project(&snapshot).unwrap();
        assert!(core.pending_request("treq-1").is_none());
        // 打开代际未推进时，已消费 ID 不会因清理而重用。
        assert!(core.precheck_enqueue("client-1").is_err());
        // 显式新建/丢弃推进打开代际后，代际内计数器与已消费 ID 全部失效。
        generation.reset_project().unwrap();
        let snapshot = GenerationSnapshot::of(&generation);
        core.reset_for_new_project(&snapshot).unwrap();
        assert!(core.precheck_enqueue("client-1").is_ok());
        assert!(!core.batch_consumed("batch-1"));
    }
}
