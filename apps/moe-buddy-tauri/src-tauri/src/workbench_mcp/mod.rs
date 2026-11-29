//! W2c MCP 控制宿主：默认关闭的本机回环 MCP 服务端控制面。
//! start 在受信同步边界内完成 CAS 授权、回环绑定、随机 token/服务标识与
//! 来源能力签发；stop 与换代/attach 在同一锁内撤权并终结未服务请求，
//! 已连接活动仍持物理票据直到真实资源结束。连接详情只在 start 成功回包
//! 或显式 connection 读取中携带 token；state/通知/工具结果一律不携带。

pub(crate) mod http;
pub(crate) mod jsonrpc;
pub(crate) mod protocol;
pub(crate) mod server;
#[cfg(test)]
mod tests;

use std::fmt;
use std::net::TcpListener;
use std::sync::Arc;

use crate::generation::core::GenerationCore;
use crate::generation::protocol::{
    MAX_SAFE_INTEGER, ProjectContext, valid_identifier, valid_revision,
};
use crate::workbench::{WorkbenchState, WorkbenchStatus};
use crate::workbench_tools::activity::ToolActivity;
use crate::workbench_tools::core::GenerationSnapshot;
use crate::workbench_tools::protocol::{ToolOrigin, ToolsError};
use crate::workbench_tools::source::ToolCapability;

use protocol::{
    McpCommand, McpConnection, McpError, McpIpcResult, McpReceipt, McpReceiptOperation, McpReply,
    McpState, PROTOCOL_VERSION,
};
pub(crate) use server::{McpRuntime, McpSpawn, dispatch_mcp};

/// 一次 MCP 控制命令的 IPC 回包与锁外监听启动载荷。
pub(crate) struct McpOp {
    pub(crate) result: McpIpcResult,
    pub(crate) spawn: Option<McpSpawn>,
}

/// MCP 控制面核心；token/session 只存在于宿主内，不进入任何投影。
pub(crate) struct McpCore {
    pub(crate) revision: u64,
    /// start/stop 专用 CAS 水位；活动状态更新不推进。
    pub(crate) control_revision: u64,
    pub(crate) enabled: bool,
    pub(crate) server_id: Option<String>,
    pub(crate) endpoint: Option<String>,
    pub(crate) token: Option<String>,
    pub(crate) session: Option<String>,
    pub(crate) client_connected: bool,
    pub(crate) active_resources: u64,
    pub(crate) grant_id: Option<u64>,
    pub(crate) runtime: Option<Arc<McpRuntime>>,
    synchronized: bool,
    /// 上次投影的装载/打开代际与完整 context（含 projectId/graphVersion）。
    /// 与 assistant 的投影同理，任何可见字段变化都必须推进 revision，
    /// 否则前端会看到同版本不同内容并失败封闭。
    base_document_revision: u64,
    base_document_session: Option<String>,
    base_open_generation: u64,
    base_context: Option<ProjectContext>,
}

impl Default for McpCore {
    fn default() -> Self {
        Self::new()
    }
}

impl McpCore {
    pub(crate) fn new() -> Self {
        Self {
            revision: 1,
            control_revision: 1,
            enabled: false,
            server_id: None,
            endpoint: None,
            token: None,
            session: None,
            client_connected: false,
            active_resources: 0,
            grant_id: None,
            runtime: None,
            synchronized: false,
            base_document_revision: 1,
            base_document_session: None,
            base_open_generation: 1,
            base_context: None,
        }
    }

    pub(crate) fn state(&self, generation: &GenerationCore, exit_blocked: bool) -> McpState {
        McpState {
            revision: self.revision,
            control_revision: self.control_revision,
            document_revision: generation.document_revision(),
            document_session: generation.document_session().map(str::to_owned),
            context: generation.context(),
            enabled: self.enabled,
            server_id: self.server_id.clone(),
            endpoint: self.endpoint.clone(),
            client_connected: self.client_connected,
            active_resources: self.active_resources,
            exit_blocked,
        }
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

    pub(crate) fn reserve_control(&self) -> Result<(), ToolsError> {
        if self.control_revision >= MAX_SAFE_INTEGER {
            return Err(ToolsError::BridgeUnavailable);
        }
        Ok(())
    }

    /// 一次 context/图版本投影变化的精确预检：只推进可见版本一步。
    pub(crate) fn reserve_projection(&self) -> Result<(), ToolsError> {
        self.reserve(1)
    }

    /// 装载/打开代际/项目身份变化前的预检：context 推进一步；若服务运行中，
    /// 同一锁内拆除还要一步 revision 与一步 controlRevision。
    pub(crate) fn reserve_structural_projection(&self) -> Result<(), ToolsError> {
        if self.enabled {
            self.reserve(2)?;
            self.reserve_control()?;
        } else {
            self.reserve(1)?;
        }
        Ok(())
    }
}

impl fmt::Debug for McpCore {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // token/session 不进入调试输出。
        formatter
            .debug_struct("McpCore")
            .field("revision", &self.revision)
            .field("control_revision", &self.control_revision)
            .field("enabled", &self.enabled)
            .field("server_id", &self.server_id)
            .field("endpoint", &self.endpoint)
            .field("client_connected", &self.client_connected)
            .field("active_resources", &self.active_resources)
            .field("grant_id", &self.grant_id)
            .finish()
    }
}

/// 至少 256 位的进程内随机素材：token、服务标识与会话标识的十六进制编码。
fn random_hex(bytes: usize) -> Result<String, ()> {
    let mut buffer = vec![0_u8; bytes];
    getrandom::fill(&mut buffer).map_err(|_| ())?;
    Ok(buffer.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// 来源/装载变化时在同一锁内拆除服务：撤回 token/能力并终结未服务请求；
/// 已连接活动仍持物理票据。返回是否发生可见变化；推进步全部预检。
///
/// 投影除装载代际外还包含 `context`（projectId/openGeneration/graphVersion）：
/// 首次工具读取把 context 从 null 建成实际图、提交或 reload 重建 context 时，
/// 即使 `mcp.revision` 不变也会产生同版异内容，故这些变化同样推进 revision
/// 并标记通知；仅图版本前进时保留运行中服务，只推进可见版本。
pub(crate) fn observe_mcp(status: &mut WorkbenchStatus) -> Result<bool, ToolsError> {
    let current_document = status.generation.document_revision();
    let current_session = status.generation.document_session().map(str::to_owned);
    let current_open = status.generation.open_generation();
    let current_context = status.generation.context();
    let mcp = &mut status.mcp;
    if !mcp.synchronized {
        mcp.base_document_revision = current_document;
        mcp.base_document_session = current_session;
        mcp.base_open_generation = current_open;
        mcp.base_context = current_context;
        mcp.synchronized = true;
        return Ok(false);
    }
    // 结构变化：装载代际/打开代际/项目身份或 context 存在性变化。
    let project_changed = match (mcp.base_context.as_ref(), current_context.as_ref()) {
        (None, None) => false,
        (Some(base), Some(current)) => {
            base.project_id != current.project_id || base.open_generation != current.open_generation
        }
        _ => true,
    };
    let structural = mcp.base_document_revision != current_document
        || mcp.base_document_session != current_session
        || mcp.base_open_generation != current_open
        || project_changed;
    let graph_advanced = !structural
        && mcp
            .base_context
            .as_ref()
            .map(|context| context.graph_version)
            != current_context
                .as_ref()
                .map(|context| context.graph_version);
    if !structural && !graph_advanced {
        return Ok(false);
    }
    // 副作用前预检全部推进水位：context 一步；结构变化且服务运行中，
    // 拆除另需一步 revision 与一步 controlRevision。
    let steps = u64::from(structural && mcp.enabled) + 1;
    mcp.reserve(steps)?;
    if structural && mcp.enabled {
        mcp.reserve_control()?;
    }
    if structural && mcp.enabled {
        teardown_locked(status)?;
    }
    let mcp = &mut status.mcp;
    mcp.base_document_revision = current_document;
    mcp.base_document_session = current_session;
    mcp.base_open_generation = current_open;
    mcp.base_context = current_context;
    mcp.bump()?;
    status.mcp_dirty = true;
    Ok(true)
}

/// 预检全部推进水位后一次性拆除服务；不回滚已提交图与交付记录。
fn teardown_locked(status: &mut WorkbenchStatus) -> Result<(), ToolsError> {
    let grant = status.mcp.grant_id;
    let pending = grant
        .map(|grant| status.tools.pending_for_grant(grant))
        .unwrap_or(0);
    status.tools.reserve_steps(pending as u64)?;
    status.mcp.reserve(1)?;
    status.mcp.reserve_control()?;
    if let Some(grant) = grant {
        status.tools.revoke_source(grant);
        status.tools.cancel_source_pending(grant)?;
    }
    if let Some(runtime) = status.mcp.runtime.take() {
        runtime.shutdown();
    }
    let mcp = &mut status.mcp;
    mcp.enabled = false;
    mcp.server_id = None;
    mcp.endpoint = None;
    mcp.token = None;
    mcp.session = None;
    mcp.client_connected = false;
    mcp.grant_id = None;
    mcp.control_revision += 1;
    mcp.bump()?;
    status.tools_dirty = true;
    status.mcp_dirty = true;
    Ok(())
}

impl WorkbenchState {
    // ---- 通知 ----

    /// 取走 MCP 状态变化标记并返回当前 revision；拥有方据此发布失效事件。
    pub(crate) fn drain_mcp_emission(&self) -> Option<u64> {
        let mut status = self.lock();
        if status.mcp_dirty {
            status.mcp_dirty = false;
            Some(status.mcp.revision)
        } else {
            None
        }
    }

    // ---- 命令入口 ----

    pub(crate) fn mcp_command(
        self: &Arc<Self>,
        document_revision: Option<u64>,
        command: McpCommand,
    ) -> McpOp {
        let outcome = match command {
            McpCommand::State {} => {
                let mut status = self.lock();
                let applied = observe_mcp(&mut status);
                match applied {
                    Ok(_) => {
                        let state = status
                            .mcp
                            .state(&status.generation, status.tools.blocks_exit());
                        drop(status);
                        Ok((
                            McpReply {
                                state,
                                receipt: None,
                                connection: None,
                            },
                            None,
                        ))
                    }
                    Err(error) => Err(error.into()),
                }
            }
            McpCommand::Start {
                context,
                expected_control_revision,
            } => self.mcp_start(document_revision, context, expected_control_revision),
            McpCommand::Stop {
                expected_control_revision,
            } => self
                .mcp_stop(document_revision, expected_control_revision)
                .map(|reply| (reply, None)),
            McpCommand::Connection {} => {
                let mut status = self.lock();
                let applied = observe_mcp(&mut status);
                match applied {
                    Ok(_) => match require_document(&status, document_revision) {
                        Ok(()) => {
                            let state = status
                                .mcp
                                .state(&status.generation, status.tools.blocks_exit());
                            let connection = status.mcp.enabled.then(|| McpConnection {
                                server_id: status
                                    .mcp
                                    .server_id
                                    .clone()
                                    .expect("enabled carries server id"),
                                endpoint: status
                                    .mcp
                                    .endpoint
                                    .clone()
                                    .expect("enabled carries endpoint"),
                                token: status.mcp.token.clone().expect("enabled carries token"),
                                protocol_version: PROTOCOL_VERSION,
                            });
                            drop(status);
                            Ok((
                                McpReply {
                                    state,
                                    receipt: None,
                                    connection,
                                },
                                None,
                            ))
                        }
                        Err(error) => Err(error),
                    },
                    Err(error) => Err(error.into()),
                }
            }
        };
        match outcome {
            Ok((reply, spawn)) => McpOp {
                result: McpIpcResult::ok(reply),
                spawn,
            },
            Err(error) => McpOp {
                result: McpIpcResult::err(error),
                spawn: None,
            },
        }
    }

    /// 默认关闭；start 明确授权向本机 MCP 客户端开放当前画布摘要与四图工具，
    /// 权限固定在本次 project/openGeneration/document。绑定 127.0.0.1:0。
    fn mcp_start(
        self: &Arc<Self>,
        document_revision: Option<u64>,
        context: ProjectContext,
        expected_control_revision: u64,
    ) -> Result<(McpReply, Option<McpSpawn>), McpError> {
        if !valid_context(&context) || !valid_revision(expected_control_revision) {
            return Err(McpError::Tools(ToolsError::InvalidCommand));
        }
        let mut status = self.lock();
        observe_mcp(&mut status)?;
        require_document(&status, document_revision)?;
        if status.exit_owner.is_some() {
            return Err(McpError::Tools(ToolsError::ExitInProgress));
        }
        if status.generation.context().as_ref() != Some(&context) {
            return Err(McpError::Tools(ToolsError::StaleContext));
        }
        if status.mcp.enabled {
            return Err(McpError::ServerUnavailable);
        }
        if status.mcp.control_revision != expected_control_revision {
            return Err(McpError::StaleControl);
        }
        // 回环绑定是宿主边界内的瞬时 I/O；失败按固定 start_failed 收口。
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|_| McpError::StartFailed)?;
        let endpoint = listener
            .local_addr()
            .map_err(|_| McpError::StartFailed)?
            .to_string();
        let token = random_hex(32).map_err(|_| McpError::StartFailed)?;
        let server_id = random_hex(16).map_err(|_| McpError::StartFailed)?;
        let Ok(prefix) = random_hex(8) else {
            return Err(McpError::StartFailed);
        };
        // 副作用前预检全部推进水位；失败不留游离授权。
        status.mcp.reserve(1)?;
        status.mcp.reserve_control()?;
        let snapshot = GenerationSnapshot::of(&status.generation);
        let grant_id = status
            .tools
            .authorize_source(ToolOrigin::Mcp, &snapshot)
            .map_err(McpError::Tools)?;
        let capability = Arc::new(ToolCapability::grant(grant_id, ToolOrigin::Mcp, &snapshot));
        let runtime = Arc::new(McpRuntime::new(format!("mcp-{prefix}")));
        let mcp = &mut status.mcp;
        mcp.enabled = true;
        mcp.server_id = Some(server_id.clone());
        mcp.endpoint = Some(endpoint.clone());
        mcp.token = Some(token.clone());
        mcp.grant_id = Some(grant_id);
        mcp.runtime = Some(Arc::clone(&runtime));
        mcp.control_revision += 1;
        mcp.bump()?;
        status.mcp_dirty = true;
        let state = status
            .mcp
            .state(&status.generation, status.tools.blocks_exit());
        drop(status);
        let spawn = McpSpawn {
            listener,
            state: Arc::clone(self),
            capability,
            runtime,
            token: token.clone(),
            host: endpoint.clone(),
        };
        Ok((
            McpReply {
                state,
                receipt: Some(McpReceipt {
                    operation: McpReceiptOperation::Start,
                    server_id: Some(server_id.clone()),
                }),
                connection: Some(McpConnection {
                    server_id,
                    endpoint,
                    token,
                    protocol_version: PROTOCOL_VERSION,
                }),
            },
            Some(spawn),
        ))
    }

    /// stop CAS：撤回 token 与后续入队资格；活动 worker 仍持实际资源直到结束。
    /// 未运行时的 stop 仍推进 CAS 水位，回执 serverId 为 null。
    fn mcp_stop(
        &self,
        document_revision: Option<u64>,
        expected_control_revision: u64,
    ) -> Result<McpReply, McpError> {
        if !valid_revision(expected_control_revision) {
            return Err(McpError::Tools(ToolsError::InvalidCommand));
        }
        let mut status = self.lock();
        observe_mcp(&mut status)?;
        require_document(&status, document_revision)?;
        if status.mcp.control_revision != expected_control_revision {
            return Err(McpError::StaleControl);
        }
        let was_enabled = status.mcp.enabled;
        let previous_server = was_enabled.then(|| {
            status
                .mcp
                .server_id
                .clone()
                .expect("enabled carries server id")
        });
        if was_enabled {
            teardown_locked(&mut status)?;
        } else {
            status.mcp.reserve(1)?;
            status.mcp.reserve_control()?;
            status.mcp.control_revision += 1;
            status.mcp.bump()?;
            status.mcp_dirty = true;
        }
        let state = status
            .mcp
            .state(&status.generation, status.tools.blocks_exit());
        drop(status);
        Ok(McpReply {
            state,
            receipt: Some(McpReceipt {
                operation: McpReceiptOperation::Stop,
                server_id: previous_server,
            }),
            connection: None,
        })
    }

    // ---- 服务端线程回调（同一受信同步边界） ----

    /// 共同退出门内的连接接纳：登记物理活动（上限 4 由 ToolsCore 把关）并
    /// 推进 activeResources 记账；拒绝即直接关闭连接。
    pub(crate) fn mcp_admit_connection(
        self: &Arc<Self>,
        capability: &ToolCapability,
    ) -> Result<ToolActivity, ()> {
        let mut status = self.lock();
        let _ = observe_mcp(&mut status);
        if status.exit_owner.is_some() {
            return Err(());
        }
        let snapshot = GenerationSnapshot::of(&status.generation);
        if status
            .tools
            .validate_source(capability.grant_id(), &snapshot)
            .is_err()
        {
            return Err(());
        }
        if status.mcp.reserve(1).is_err() {
            return Err(());
        }
        let id = match status.tools.begin_activity() {
            Ok(id) => id,
            Err(_) => return Err(()),
        };
        // 先推进版本再公开 activeResources；预检已保证不会失败。若此处仍失败，
        // 物理活动保持登记，由退出门保守阻止退出。
        if status.mcp.bump().is_err() {
            return Err(());
        }
        status.mcp.active_resources += 1;
        status.mcp_dirty = true;
        Ok(ToolActivity::retain(Arc::clone(self), id))
    }

    /// 连接线程结束（含 unwind）后的活动记账。预算不足时返回 false，调用方
    /// 保留物理票据并保守阻止退出；绝不出现 activeResources 无版本变化的递减。
    pub(crate) fn mcp_release_connection_activity(&self) -> bool {
        let mut status = self.lock();
        if status.mcp.active_resources == 0 {
            return true;
        }
        if status.mcp.reserve(1).is_err() {
            return false;
        }
        if status.mcp.bump().is_err() {
            return false;
        }
        status.mcp.active_resources -= 1;
        status.mcp_dirty = true;
        true
    }

    /// initialize 会话登记：仅运行中服务且来源有效可登记；最多一个会话。
    pub(crate) fn mcp_register_session(&self, session_id: &str) -> Result<bool, ()> {
        let mut status = self.lock();
        let _ = observe_mcp(&mut status);
        if !status.mcp.enabled {
            return Err(());
        }
        if status.mcp.session.is_some() {
            return Ok(false);
        }
        let snapshot = GenerationSnapshot::of(&status.generation);
        let Some(grant) = status.mcp.grant_id else {
            return Err(());
        };
        if status.tools.validate_source(grant, &snapshot).is_err() {
            return Err(());
        }
        if status.mcp.reserve(1).is_err() {
            return Err(());
        }
        // 先推进版本再公开可见变化；预检后 bump 不会失败。
        if status.mcp.bump().is_err() {
            return Err(());
        }
        status.mcp.session = Some(session_id.to_owned());
        status.mcp.client_connected = true;
        status.mcp_dirty = true;
        Ok(true)
    }

    /// DELETE 的宿主线性化点：与入队共用会话闸，并在同一 WorkbenchStatus 锁内
    /// 先终结该来源未服务请求，再清会话与 clientConnected。会话清理预算不足时
    /// 不变更会话可见状态并以失败收口，但旧请求已被终结或无法再被服务；
    /// 已提交图、交付记录和物理资源不回滚。
    pub(crate) fn mcp_delete_session(&self, session: &str) -> Result<bool, ToolsError> {
        let mut status = self.lock();
        if !status.mcp.enabled || status.mcp.session.as_deref() != Some(session) {
            return Ok(false);
        }
        let grant = status.mcp.grant_id;
        let pending = grant
            .map(|grant| status.tools.pending_for_grant(grant))
            .unwrap_or(0);
        // 先终结未服务请求：即使随后会话清理预算不足，旧请求也不能再执行。
        // 若工具自身预算也不足，service 前置预检会拒绝执行，队列保留并阻止退出。
        status.tools.reserve_steps(pending as u64)?;
        if let Some(grant) = grant {
            status.tools.cancel_source_pending(grant)?;
        }
        if pending > 0 {
            status.tools_dirty = true;
        }
        status.mcp.reserve(1)?;
        // 预检完成；先推进版本，再公开会话已结束。
        status.mcp.bump()?;
        status.mcp.session = None;
        status.mcp.client_connected = false;
        status.mcp_dirty = true;
        Ok(true)
    }

    /// 监听线程无法启动：可证明零连接，按固定启动失败收口服务状态。
    pub(crate) fn mcp_listener_failed(&self) {
        let mut status = self.lock();
        if !status.mcp.enabled {
            return;
        }
        if teardown_locked(&mut status).is_err() {
            return;
        }
        status.mcp_dirty = true;
    }
}

fn require_document(
    status: &WorkbenchStatus,
    document_revision: Option<u64>,
) -> Result<(), McpError> {
    let expected = document_revision
        .filter(|value| valid_revision(*value))
        .ok_or(McpError::Tools(ToolsError::InvalidCommand))?;
    if expected != status.generation.document_revision()
        || status.generation.document_session().is_none()
    {
        return Err(McpError::Tools(ToolsError::StaleSession));
    }
    Ok(())
}

fn valid_context(context: &ProjectContext) -> bool {
    valid_identifier(&context.project_id)
        && valid_revision(context.open_generation)
        && valid_revision(context.graph_version)
}
