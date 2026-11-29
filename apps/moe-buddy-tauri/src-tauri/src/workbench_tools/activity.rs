//! Physical assistant/MCP activity remains registered until its actual owner finishes.
//! Project replacement and source revocation never free another running resource.
use super::{core::GenerationSnapshot, protocol::ToolsError, source::ToolCapability};
use crate::workbench::WorkbenchState;
use std::sync::Arc;

/// Held by the actual worker, never by a UI acknowledgement or a logical cancel.
#[allow(dead_code)]
pub(crate) struct ToolActivity {
    owner: Arc<WorkbenchState>,
    id: u64,
}

/// Logical attention is distinct from an executing worker. Unknown results retain this until explicit acknowledgement.
#[allow(dead_code)]
pub(crate) struct ToolAttention {
    owner: Arc<WorkbenchState>,
    id: u64,
}

impl Drop for ToolAttention {
    fn drop(&mut self) {
        let mut status = self.owner.lock();
        if matches!(status.tools.finish_attention(self.id), Ok(true)) {
            status.tools_dirty = true;
        }
    }
}

impl Drop for ToolActivity {
    fn drop(&mut self) {
        let mut status = self.owner.lock();
        // Exhaustion preserves the exit block. It never reports an unregistered resource as released.
        if matches!(status.tools.finish_activity(self.id), Ok(true)) {
            status.tools_dirty = true;
        }
    }
}

impl ToolActivity {
    /// 受信拥有方在已登记物理活动后把 RAII 票据交给真实 worker；
    /// 只有 worker 结束才释放，逻辑取消/撤权都不代持。
    pub(crate) fn retain(owner: Arc<WorkbenchState>, id: u64) -> Self {
        Self { owner, id }
    }
}

impl WorkbenchState {
    #[allow(dead_code)]
    pub(crate) fn begin_tool_attention(
        self: &Arc<Self>,
        capability: &ToolCapability,
    ) -> Result<ToolAttention, ToolsError> {
        let mut status = self.lock();
        if status.exit_owner.is_some() {
            return Err(ToolsError::ExitInProgress);
        }
        let snapshot = GenerationSnapshot::of(&status.generation);
        if !capability.binds(&snapshot) {
            return Err(ToolsError::StaleSession);
        }
        status
            .tools
            .validate_source(capability.grant_id(), &snapshot)?;
        let id = status.tools.begin_attention()?;
        status.tools_dirty = true;
        Ok(ToolAttention {
            owner: Arc::clone(self),
            id,
        })
    }
    #[allow(dead_code)]
    pub(crate) fn begin_tool_activity(
        self: &Arc<Self>,
        capability: &ToolCapability,
    ) -> Result<ToolActivity, ToolsError> {
        let mut status = self.lock();
        if status.exit_owner.is_some() {
            return Err(ToolsError::ExitInProgress);
        }
        let snapshot = GenerationSnapshot::of(&status.generation);
        if !capability.binds(&snapshot) {
            return Err(ToolsError::StaleSession);
        }
        status
            .tools
            .validate_source(capability.grant_id(), &snapshot)?;
        let id = status.tools.begin_activity()?;
        status.tools_dirty = true;
        Ok(ToolActivity {
            owner: Arc::clone(self),
            id,
        })
    }

    #[allow(dead_code)]
    pub(crate) fn validate_tool_source(
        &self,
        capability: &ToolCapability,
    ) -> Result<(), ToolsError> {
        let status = self.lock();
        let snapshot = GenerationSnapshot::of(&status.generation);
        if !capability.binds(&snapshot) {
            return Err(ToolsError::StaleSession);
        }
        status
            .tools
            .validate_source(capability.grant_id(), &snapshot)
            .map(|_| ())
    }

    /// Cancel only this source's pending work. A committed delivery and physical worker remain owned.
    #[allow(dead_code)]
    pub(crate) fn cancel_tool_requests(
        &self,
        capability: &ToolCapability,
    ) -> Result<(), ToolsError> {
        let mut status = self.lock();
        status.tools.cancel_source_pending(capability.grant_id())?;
        status.tools_dirty = true;
        Ok(())
    }

    #[allow(dead_code)]
    pub(crate) fn cancel_tool_request(
        &self,
        capability: &ToolCapability,
        request_id: &str,
    ) -> Result<bool, ToolsError> {
        let mut status = self.lock();
        let Some(request) = status.tools.pending_request(request_id).cloned() else {
            return Ok(false);
        };
        if request.grant_id != Some(capability.grant_id()) {
            return Err(ToolsError::StaleRequest);
        }
        status.tools.finish_pending(
            request_id,
            super::protocol::ToolOutput {
                request_id: request.id,
                batch_id: request.batch_id,
                context: request.context,
                status: super::protocol::ToolOutputStatus::Rejected,
                graph: None,
                node_types: None,
                issues: Vec::new(),
                proposal_id: None,
                code: Some(ToolsError::EditorUnavailable),
            },
        )?;
        status.tools_dirty = true;
        Ok(true)
    }
}
