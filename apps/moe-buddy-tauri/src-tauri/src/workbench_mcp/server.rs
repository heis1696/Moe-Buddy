//! MCP 127.0.0.1 Streamable HTTP 固定子集服务端。
//! 监听线程只接纳连接；每个实际连接在同一退出门内取得物理票据后由独立
//! 线程处理单个 HTTP/1.1 请求（Connection: close）。图读取/校验/编辑只经
//! `WorkbenchState` 共用工具围栏，输出只回所属 ToolOutput，不外传
//! state/project/凭据。stop/换代撤权后活动连接仍持票据直到真实结束。

use std::collections::HashMap;
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use super::http::{HttpError, HttpRequest, ResponseStatus, read_request, write_response};
use super::jsonrpc::{
    self, INTERNAL_ERROR, INVALID_PARAMS, INVALID_REQUEST, METHOD_NOT_FOUND, RpcCall,
};
use super::protocol::PROTOCOL_VERSION;
use crate::workbench::WorkbenchState;
use crate::workbench_tools::activity::ToolActivity;
use crate::workbench_tools::protocol::{ToolCall, ToolOutput, ToolOutputStatus};
use crate::workbench_tools::schema;
use crate::workbench_tools::source::ToolCapability;

/// 并发连接上限；等待中的 tools/call 各占一个连接。
const MAX_CONNECTIONS: usize = 2;
/// 生产图工具等待上限；超时按固定未知收口，不自动重试。
pub(crate) const TOOL_WAIT: Duration = Duration::from_secs(15);
const RPC_POLL: Duration = Duration::from_millis(20);
const ACCEPT_POLL: Duration = Duration::from_millis(20);

/// MCP 会话/在途请求的连接侧共享状态；只含连接管道，不含业务权限。
pub(crate) struct McpRuntime {
    stop: AtomicBool,
    connections: AtomicUsize,
    next_call: AtomicU64,
    /// client_request_id 前缀：start 时随机生成，避免跨服务复用。
    id_prefix: String,
    /// 生产为 15 秒；仅超时定向回归用更短值构造。
    pub(crate) tool_wait: Duration,
    /// 会话与在途请求共用一把闸；会话代际票、登记与 DELETE 在此线性化。
    gate: Mutex<SessionGate>,
    /// 仅交错回归：在会话检查之后、入队绑定之前固定排序。
    #[cfg(test)]
    admission_pause: Mutex<Option<Arc<AdmissionPause>>>,
    #[cfg(test)]
    spawn_failure_pending: AtomicBool,
    #[cfg(test)]
    spawn_failure_count: AtomicUsize,
}

/// 仅测试：两段栅栏把 tools/call 停在会话检查与入队之间。
#[cfg(test)]
pub(crate) struct AdmissionPause {
    pub(crate) reached: std::sync::Barrier,
    pub(crate) resume: std::sync::Barrier,
}

#[cfg(test)]
impl AdmissionPause {
    pub(crate) fn new() -> Self {
        Self {
            reached: std::sync::Barrier::new(2),
            resume: std::sync::Barrier::new(2),
        }
    }
}

/// 会话、代际与在途请求的同一临界区。会话结束推进代际，旧票失效；
/// 同一 JSON-RPC id 的并发调用各保留独立票据，清理只按调用身份。
#[derive(Default)]
struct SessionGate {
    session: Option<String>,
    epoch: u64,
    inflight: HashMap<String, Vec<Arc<InflightCall>>>,
}

impl SessionGate {
    fn begin(&mut self, session: String) {
        self.epoch = self.epoch.wrapping_add(1);
        self.session = Some(session);
        self.inflight.clear();
    }

    fn end(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        self.session = None;
        self.inflight.clear();
    }

    /// 会话清理失败时仍使旧代际票失效；可见会话不动，后续调用重新取票。
    fn fence(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
    }

    fn register(&mut self, id: &Value, call: Arc<InflightCall>) {
        self.inflight
            .entry(McpRuntime::key(id))
            .or_default()
            .push(call);
    }

    /// 只按调用身份移除；同一 id 的其他并发调用保留自己的取消票据。
    fn remove(&mut self, id: &Value, call: &Arc<InflightCall>) {
        let key = McpRuntime::key(id);
        let Some(calls) = self.inflight.get_mut(&key) else {
            return;
        };
        calls.retain(|entry| !Arc::ptr_eq(entry, call));
        if calls.is_empty() {
            self.inflight.remove(&key);
        }
    }

    /// 取消通知按 JSON-RPC id 作用于该 id 的全部在途调用，返回已绑定宿主请求；
    /// 尚未绑定的调用由绑定方复检标记后终结。
    fn mark_cancelled(&mut self, id: &Value) -> Vec<String> {
        let mut request_ids = Vec::new();
        if let Some(calls) = self.inflight.get(&McpRuntime::key(id)) {
            for call in calls {
                call.cancelled.store(true, Ordering::Release);
                if let Some(request_id) = call
                    .request_id
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .clone()
                {
                    request_ids.push(request_id);
                }
            }
        }
        request_ids
    }
}

#[derive(Default)]
struct InflightCall {
    /// 宿主请求 id；入队成功前为 None，期间到达的取消由绑定方复检执行。
    request_id: Mutex<Option<String>>,
    cancelled: AtomicBool,
}

impl InflightCall {
    /// 绑定宿主请求 id；返回绑定前是否已被取消（由绑定方自行终结请求）。
    fn bind(&self, request_id: String) -> bool {
        *self
            .request_id
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(request_id);
        self.cancelled.load(Ordering::Acquire)
    }
}

impl McpRuntime {
    pub(crate) fn new(id_prefix: String) -> Self {
        Self::with_wait(id_prefix, TOOL_WAIT)
    }

    pub(crate) fn with_wait(id_prefix: String, tool_wait: Duration) -> Self {
        Self {
            stop: AtomicBool::new(false),
            connections: AtomicUsize::new(0),
            next_call: AtomicU64::new(1),
            id_prefix,
            tool_wait,
            gate: Mutex::new(SessionGate::default()),
            #[cfg(test)]
            admission_pause: Mutex::new(None),
            #[cfg(test)]
            spawn_failure_pending: AtomicBool::new(false),
            #[cfg(test)]
            spawn_failure_count: AtomicUsize::new(0),
        }
    }

    /// 仅测试：安装一次交错栅栏；消费后保留，测试结束后随运行时释放。
    #[cfg(test)]
    pub(crate) fn install_admission_pause(&self, pause: Arc<AdmissionPause>) {
        *self
            .admission_pause
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(pause);
    }

    /// 仅测试：把当前 tools/call 停在会话已检查、尚未登记/入队的位置。
    #[cfg(test)]
    fn pause_admission(&self) {
        let pause = self
            .admission_pause
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        if let Some(pause) = pause {
            pause.reached.wait();
            pause.resume.wait();
        }
    }

    #[cfg(test)]
    pub(crate) fn fail_next_connection_spawn(&self) {
        self.spawn_failure_pending.store(true, Ordering::Release);
    }

    #[cfg(test)]
    pub(crate) fn injected_spawn_failures(&self) -> usize {
        self.spawn_failure_count.load(Ordering::Acquire)
    }

    /// stop/换代拆除：撤回监听与后续入队资格；不在此获取会话闸，
    /// 避免与“会话闸 → WorkbenchStatus”的入队顺序形成反向锁序。
    pub(crate) fn shutdown(&self) {
        self.stop.store(true, Ordering::Release);
    }

    pub(crate) fn stopping(&self) -> bool {
        self.stop.load(Ordering::Acquire)
    }

    fn gate(&self) -> std::sync::MutexGuard<'_, SessionGate> {
        self.gate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// 进入会话检查并取得代际票；登记/入队前必须用同一票复验。
    fn session_ticket(&self, session: &str) -> Option<u64> {
        let gate = self.gate();
        if self.stopping() || gate.session.as_deref() != Some(session) {
            return None;
        }
        Some(gate.epoch)
    }

    /// 复验代际票、登记本次调用并返回仍持闸的守卫；调用方在持闸期间入队，
    /// DELETE 无法在检查与入队之间插队，旧票也会在代际推进后直接失效。
    fn commit_call(
        &self,
        ticket: u64,
        id: &Value,
    ) -> Result<(std::sync::MutexGuard<'_, SessionGate>, Arc<InflightCall>), ()> {
        let mut gate = self.gate();
        if self.stopping() || gate.session.is_none() || gate.epoch != ticket {
            return Err(());
        }
        let call = Arc::new(InflightCall::default());
        gate.register(id, Arc::clone(&call));
        Ok((gate, call))
    }

    fn next_client_request_id(&self) -> String {
        let sequence = self.next_call.fetch_add(1, Ordering::Relaxed);
        format!("{}-call-{sequence:x}", self.id_prefix)
    }

    fn key(id: &Value) -> String {
        id.to_string()
    }

    /// 清理映射时必须核对调用身份，不能误删同 JSON-RPC id 的另一个调用。
    fn remove_inflight(&self, id: &Value, call: &Arc<InflightCall>) {
        self.gate().remove(id, call);
    }

    #[cfg(test)]
    pub(crate) fn connection_count(&self) -> usize {
        self.connections.load(Ordering::Acquire)
    }
}

/// start 成功后的监听载荷；由 dispatch_mcp 在锁外线程消费。
pub(crate) struct McpSpawn {
    pub(crate) listener: TcpListener,
    pub(crate) state: Arc<WorkbenchState>,
    pub(crate) capability: Arc<ToolCapability>,
    pub(crate) runtime: Arc<McpRuntime>,
    pub(crate) token: String,
    pub(crate) host: String,
}

struct ConnectionEnv {
    state: Arc<WorkbenchState>,
    capability: Arc<ToolCapability>,
    runtime: Arc<McpRuntime>,
    token: String,
    host: String,
}

/// 连接级 RAII：线程结束（含 unwind）时释放并发计数与宿主侧活动记账；
/// 物理票据只由真实连接线程持有，逻辑取消/撤权都不代持。
struct ConnectionGuard {
    state: Arc<WorkbenchState>,
    runtime: Arc<McpRuntime>,
    activity: Option<ToolActivity>,
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.runtime.connections.fetch_sub(1, Ordering::AcqRel);
        if !self.state.mcp_release_connection_activity() {
            // 记账预算不足：保留物理票据，保守阻止退出；镜像 activeResources
            // 也不做无版本变化的递减。票据随本进程终止，不伪造已释放。
            if let Some(activity) = self.activity.take() {
                std::mem::forget(activity);
            }
        }
    }
}

pub(crate) fn dispatch_mcp(spawn: McpSpawn) {
    let state = Arc::clone(&spawn.state);
    let joined = std::thread::Builder::new()
        .name("moe-mcp-listener".into())
        .spawn(move || listener_loop(spawn));
    if joined.is_err() {
        // 监听线程未启动可证明零连接；按启动失败收口服务状态。
        state.mcp_listener_failed();
    }
}

fn listener_loop(spawn: McpSpawn) {
    let McpSpawn {
        listener,
        state,
        capability,
        runtime,
        token,
        host,
    } = spawn;
    if listener.set_nonblocking(true).is_err() {
        state.mcp_listener_failed();
        return;
    }
    loop {
        if runtime.stopping() {
            break;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                let _ = stream.set_nonblocking(false);
                if runtime.connections.load(Ordering::Acquire) >= MAX_CONNECTIONS {
                    drop(stream);
                    continue;
                }
                // 共同退出门：活动登记失败（退出门、撤权、换代、预算）即拒绝连接。
                let Ok(activity) = state.mcp_admit_connection(&capability) else {
                    drop(stream);
                    continue;
                };
                runtime.connections.fetch_add(1, Ordering::AcqRel);
                let env = ConnectionEnv {
                    state: Arc::clone(&state),
                    capability: Arc::clone(&capability),
                    runtime: Arc::clone(&runtime),
                    token: token.clone(),
                    host: host.clone(),
                };
                // The closure owns the guard before spawn, so failed thread creation
                // drops the guard and releases this connection's activity.
                let guard = ConnectionGuard {
                    state: Arc::clone(&state),
                    runtime: Arc::clone(&runtime),
                    activity: Some(activity),
                };
                let joined = spawn_connection_thread(&runtime, move || {
                    let mut stream = stream;
                    handle_connection(&mut stream, &guard, &env);
                });
                let _ = joined;
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(ACCEPT_POLL);
            }
            Err(_) => break,
        }
    }
}

fn spawn_connection_thread(
    runtime: &McpRuntime,
    task: impl FnOnce() + Send + 'static,
) -> std::io::Result<std::thread::JoinHandle<()>> {
    #[cfg(not(test))]
    let _ = runtime;
    #[cfg(test)]
    if runtime.spawn_failure_pending.swap(false, Ordering::AcqRel) {
        drop(task);
        runtime.spawn_failure_count.fetch_add(1, Ordering::AcqRel);
        return Err(std::io::Error::other("injected connection spawn failure"));
    }
    std::thread::Builder::new()
        .name("moe-mcp-conn".into())
        .spawn(task)
}

/// 单个 HTTP 请求的完整处理；write_response 内部负责关闭连接。
fn handle_connection(stream: &mut TcpStream, _guard: &ConnectionGuard, env: &ConnectionEnv) {
    let outcome = match read_request(stream, &env.host, &env.token) {
        Ok(request) => route(request, env),
        Err(error) => Outcome::Http(error),
    };
    let _ = write_outcome(stream, outcome);
}

enum Outcome {
    Response {
        body: Value,
        session: Option<String>,
    },
    Accepted,
    Http(HttpError),
}

fn write_outcome(stream: &mut TcpStream, outcome: Outcome) -> Result<(), HttpError> {
    match outcome {
        Outcome::Response { body, session } => {
            write_response(stream, ResponseStatus::Ok, session.as_deref(), Some(&body))
        }
        Outcome::Accepted => write_response(stream, ResponseStatus::Accepted, None, None),
        Outcome::Http(error) => write_response(stream, ResponseStatus::Error(error), None, None),
    }
}

fn route(request: HttpRequest, env: &ConnectionEnv) -> Outcome {
    use super::http::HttpMethod;
    match request.method {
        // 固定无 SSE：GET 一律 405。
        HttpMethod::Get => Outcome::Http(HttpError::MethodNotAllowed),
        HttpMethod::Delete => handle_delete(request.session_id.as_deref(), env),
        HttpMethod::Post => handle_post(request, env),
    }
}

/// DELETE 与 tools/call 的会话检查/入队共用同一会话闸；宿主侧清会话与终结
/// 未服务请求在同一 WorkbenchStatus 锁内完成。成功后旧会话代际失效，
/// 已通过检查但尚未入队的请求会在复验时被拒绝。
fn handle_delete(session: Option<&str>, env: &ConnectionEnv) -> Outcome {
    let Some(session) = session else {
        return Outcome::Http(HttpError::BadRequest);
    };
    let mut gate = env.runtime.gate();
    if env.runtime.stopping() || gate.session.as_deref() != Some(session) {
        return Outcome::Http(HttpError::NotFound);
    }
    match env.state.mcp_delete_session(session) {
        Ok(_) => {
            gate.end();
            Outcome::Accepted
        }
        // 预算不足时不改可见会话、不做无版本变化；但旧代际票必须失效，
        // DELETE 返回后已通过检查但未入队的旧调用仍不得执行。
        Err(_) => {
            gate.fence();
            Outcome::Http(HttpError::Io)
        }
    }
}

fn handle_post(request: HttpRequest, env: &ConnectionEnv) -> Outcome {
    let Some(json) = request.json else {
        return Outcome::Http(HttpError::BadRequest);
    };
    let call = match jsonrpc::parse_call(&json) {
        Ok(call) => call,
        Err(response) => return respond(response, None),
    };
    if call.method == "initialize" {
        return handle_initialize(call, request.session_id.as_deref(), env);
    }
    // 非 initialize 请求必须携带匹配的会话与协议版本；检查返回代际票，
    // tools/call 在入队前会用同一票复验。
    let Some(session) = request.session_id.as_deref() else {
        return Outcome::Http(HttpError::BadRequest);
    };
    let Some(ticket) = env.runtime.session_ticket(session) else {
        return Outcome::Http(HttpError::NotFound);
    };
    if request.protocol_version.as_deref() != Some(PROTOCOL_VERSION) {
        return Outcome::Http(HttpError::BadRequest);
    }
    match (call.id.is_some(), call.method.as_str()) {
        (true, "ping") => respond(
            jsonrpc::result_response(call.id.as_ref().expect("request"), json!({})),
            None,
        ),
        (true, "tools/list") => respond(
            jsonrpc::result_response(
                call.id.as_ref().expect("request"),
                json!({"tools": schema::definitions()}),
            ),
            None,
        ),
        (true, "tools/call") => handle_tools_call(call, env, ticket),
        (true, _) => rpc_error_outcome(call.id, METHOD_NOT_FOUND, "method not found"),
        (false, "notifications/initialized") => Outcome::Accepted,
        (false, "notifications/cancelled") => handle_cancelled(call, env, ticket),
        // 未知通知按 JSON-RPC 语义忽略，不产生响应正文。
        (false, _) => Outcome::Accepted,
    }
}

fn respond(body: Value, session: Option<String>) -> Outcome {
    Outcome::Response { body, session }
}

fn rpc_error_outcome(id: Option<Value>, code: i64, message: &'static str) -> Outcome {
    respond(
        jsonrpc::error_response(id.unwrap_or(Value::Null), code, message),
        None,
    )
}

fn handle_initialize(
    call: RpcCall,
    requested_session: Option<&str>,
    env: &ConnectionEnv,
) -> Outcome {
    // 会话登记与首连检查在同一闸内完成；登记结果与后续入队看到同一代际。
    let mut gate = env.runtime.gate();
    if env.runtime.stopping() {
        return Outcome::Http(HttpError::NotFound);
    }
    if let Some(session) = requested_session {
        return if gate.session.as_deref() == Some(session) {
            rpc_error_outcome(call.id, INVALID_REQUEST, "already initialized")
        } else {
            Outcome::Http(HttpError::NotFound)
        };
    }
    let Some(params) = call.params.as_ref() else {
        return rpc_error_outcome(call.id, INVALID_PARAMS, "invalid params");
    };
    if params.get("protocolVersion").and_then(Value::as_str) != Some(PROTOCOL_VERSION) {
        return rpc_error_outcome(call.id, INVALID_PARAMS, "unsupported protocol version");
    }
    let client_ok = params
        .get("clientInfo")
        .and_then(Value::as_object)
        .is_some_and(|info| {
            info.get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| !name.is_empty())
        });
    if !client_ok {
        return rpc_error_outcome(call.id, INVALID_PARAMS, "invalid params");
    }
    let Ok(session_id) = super::random_hex(32) else {
        return rpc_error_outcome(call.id, INTERNAL_ERROR, "internal error");
    };
    match env.state.mcp_register_session(&session_id) {
        Ok(true) => {
            gate.begin(session_id.clone());
            respond(
                jsonrpc::result_response(
                    call.id.as_ref().expect("initialize is a request"),
                    json!({
                        "protocolVersion": PROTOCOL_VERSION,
                        "capabilities": {"tools": {"listChanged": false}},
                        "serverInfo": {
                            "name": "moe-buddy-workbench-mcp",
                            "version": env!("CARGO_PKG_VERSION")
                        },
                        "instructions": "Operate the authorized workbench graph only through the provided tools; edit_graph is previewed by default."
                    }),
                ),
                Some(session_id),
            )
        }
        Ok(false) => rpc_error_outcome(call.id, INVALID_REQUEST, "already initialized"),
        Err(()) => rpc_error_outcome(call.id, INTERNAL_ERROR, "internal error"),
    }
}

fn handle_cancelled(call: RpcCall, env: &ConnectionEnv, ticket: u64) -> Outcome {
    let Some(id) = call
        .param("requestId")
        .filter(|id| id.is_string() || id.is_number())
    else {
        return Outcome::Accepted;
    };
    let request_ids = {
        let mut gate = env.runtime.gate();
        if env.runtime.stopping() || gate.session.is_none() || gate.epoch != ticket {
            return Outcome::Http(HttpError::NotFound);
        }
        gate.mark_cancelled(id)
    };
    // 只终结该能力尚未服务的请求；已提交交付与物理资源不受影响。
    for request_id in request_ids {
        let _ = env.state.cancel_tool_request(&env.capability, &request_id);
    }
    Outcome::Accepted
}

fn handle_tools_call(call: RpcCall, env: &ConnectionEnv, ticket: u64) -> Outcome {
    let id = call.id.expect("tools/call is a request");
    let Some(params) = call.params.as_ref() else {
        return rpc_error_outcome(Some(id), INVALID_PARAMS, "invalid params");
    };
    for name in params.keys() {
        if !matches!(name.as_str(), "name" | "arguments" | "_meta") {
            return rpc_error_outcome(Some(id), INVALID_PARAMS, "invalid params");
        }
    }
    let Some(name) = params.get("name").and_then(Value::as_str) else {
        return rpc_error_outcome(Some(id), INVALID_PARAMS, "invalid params");
    };
    let arguments = match params.get("arguments") {
        None => Value::Object(Map::new()),
        Some(Value::Object(arguments)) => Value::Object(arguments.clone()),
        Some(_) => return rpc_error_outcome(Some(id), INVALID_PARAMS, "invalid params"),
    };
    let tool_call =
        match serde_json::from_value::<ToolCall>(json!({"name": name, "arguments": arguments})) {
            Ok(call) => call,
            Err(_) => return rpc_error_outcome(Some(id), INVALID_PARAMS, "invalid params"),
        };
    // 仅测试：固定“会话已通过、尚未登记/入队”的交错点。
    #[cfg(test)]
    env.runtime.pause_admission();
    // 代际票复验 + 登记 + 入队在仍持会话闸时完成：DELETE 要么在入队前结束
    // 会话（本次被拒绝），要么在入队后同一宿主锁内终结请求。
    let (mut gate, inflight) = match env.runtime.commit_call(ticket, &id) {
        Ok(pair) => pair,
        Err(()) => return Outcome::Http(HttpError::NotFound),
    };
    let client_request_id = env.runtime.next_client_request_id();
    let request_id =
        match env
            .state
            .enqueue_tool_call(&env.capability, client_request_id, tool_call)
        {
            Ok(reply) => match reply.receipt.and_then(|receipt| receipt.request_id) {
                Some(request_id) => request_id,
                None => {
                    gate.remove(&id, &inflight);
                    return rpc_error_outcome(Some(id), INTERNAL_ERROR, "internal error");
                }
            },
            // 工具业务拒绝使用固定码文本，不泄露原文。
            Err(error) => {
                gate.remove(&id, &inflight);
                return tool_error_outcome(id, error.code());
            }
        };
    // 绑定前已到达的取消由绑定方终结；绑定后的取消由通知路径终结。
    if inflight.bind(request_id.clone()) {
        let _ = env.state.cancel_tool_request(&env.capability, &request_id);
        gate.remove(&id, &inflight);
        return tool_error_outcome(id, "cancelled");
    }
    drop(gate);
    let outcome = wait_for_output(env, &id, &request_id, &inflight);
    env.runtime.remove_inflight(&id, &inflight);
    outcome
}

/// 有界等待匹配输出；committed 继续等 applied，超时本地终结未服务请求。
fn wait_for_output(
    env: &ConnectionEnv,
    id: &Value,
    request_id: &str,
    inflight: &InflightCall,
) -> Outcome {
    let deadline = Instant::now() + env.runtime.tool_wait;
    loop {
        match env.state.tool_output(&env.capability, request_id) {
            Err(_) => return tool_error_outcome(id.clone(), "stale_session"),
            Ok(Some(output)) => match output.status {
                // 宿主已提交；必须等到前端 applied 才能告诉客户端已应用。
                ToolOutputStatus::Committed => {}
                ToolOutputStatus::Rejected => {
                    let text = if inflight.cancelled.load(Ordering::Acquire) {
                        "cancelled"
                    } else {
                        output
                            .code
                            .map(|code| code.code())
                            .unwrap_or("editor_unavailable")
                    };
                    return tool_error_outcome(id.clone(), text);
                }
                ToolOutputStatus::Invalid => return tool_output_outcome(id.clone(), &output, true),
                _ => return tool_output_outcome(id.clone(), &output, false),
            },
            Ok(None) => {}
        }
        if Instant::now() >= deadline {
            // 未服务请求本地终结；不重发、不把未服务请求当已执行。
            let _ = env.state.cancel_tool_request(&env.capability, request_id);
            return tool_error_outcome(id.clone(), "request_timeout");
        }
        std::thread::sleep(RPC_POLL);
    }
}

/// 只返回所属 ToolOutput 的有界投影；内部请求/批次身份不外传。
fn tool_output_outcome(id: Value, output: &ToolOutput, is_error: bool) -> Outcome {
    let Ok(mut value) = serde_json::to_value(output) else {
        return rpc_error_outcome(Some(id), INTERNAL_ERROR, "internal error");
    };
    if let Some(object) = value.as_object_mut() {
        object.remove("requestId");
        object.remove("batchId");
        object.remove("context");
    }
    respond(
        jsonrpc::result_response(
            &id,
            json!({"content":[{"type":"text","text":value.to_string()}],"isError":is_error}),
        ),
        None,
    )
}

fn tool_error_outcome(id: Value, code: &'static str) -> Outcome {
    respond(
        jsonrpc::result_response(
            &id,
            json!({
                "content":[{"type":"text","text":json!({"code": code}).to_string()}],
                "isError": true
            }),
        ),
        None,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generation::protocol::{GenerationCommand, GenerationIpcResult};
    use crate::workbench_tools::protocol::{
        ReadArguments, ToolOrigin, ToolOutputStatus, ToolsError,
    };

    /// 仅用合成项目数据；与 tools 围栏回归同源的最小可同步画布。
    const BASE_PROJECT: &str = r##"{"format":"moe-buddy-workbench-project","version":1,"name":"synthetic","viewport":{"x":0,"y":0,"k":1},"backgroundMode":"lines","nodes":[
{"id":"a","type":"text","title":"A","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"content":"old"}}],"connections":[]}"##;

    /// 有界等待超时按固定 request_timeout 收口并终结未服务请求；不重发，
    /// 后续真实服务尝试被拒绝，不产生迟到接纳。
    #[test]
    fn bounded_wait_times_out_and_cancels_pending_request() {
        let state = Arc::new(WorkbenchState::default());
        let document_revision = match state
            .generation_command(
                Some(1),
                GenerationCommand::Attach {
                    session: "session".into(),
                },
            )
            .result
        {
            GenerationIpcResult::Ok { reply, .. } => reply.state.document_revision,
            _ => panic!("attach must succeed"),
        };
        let reply = match state
            .generation_command(
                Some(document_revision),
                GenerationCommand::SyncProject {
                    expected_project_revision: state.project_view().revision,
                    expected_context: None,
                    project_json: BASE_PROJECT.to_owned(),
                },
            )
            .result
        {
            GenerationIpcResult::Ok { reply, .. } => reply,
            _ => panic!("sync must succeed"),
        };
        let context = reply
            .receipt
            .and_then(|receipt| receipt.context)
            .expect("sync context");
        let capability = Arc::new(
            state
                .authorize_tool_source(ToolOrigin::Mcp, Some(&context))
                .expect("authorize"),
        );
        let runtime = Arc::new(McpRuntime::with_wait(
            "mcp-test".into(),
            Duration::from_millis(300),
        ));
        let env = ConnectionEnv {
            state: Arc::clone(&state),
            capability: Arc::clone(&capability),
            runtime,
            token: String::new(),
            host: String::new(),
        };
        let reply = state
            .enqueue_tool_call(
                &capability,
                "mcp-test-1".into(),
                ToolCall::ReadGraph {
                    arguments: ReadArguments {
                        context: None,
                        batch_id: "mcp-test-batch".into(),
                    },
                },
            )
            .expect("enqueue");
        let request_id = reply
            .receipt
            .and_then(|receipt| receipt.request_id)
            .expect("request id");
        let inflight = InflightCall::default();
        match wait_for_output(&env, &json!(1), &request_id, &inflight) {
            Outcome::Response {
                body,
                session: None,
            } => {
                assert_eq!(body["result"]["isError"], json!(true));
                let text = body["result"]["content"][0]["text"].as_str().unwrap();
                assert!(text.contains("request_timeout"), "{text}");
            }
            _ => panic!("expected fixed timeout error response"),
        }
        // 未服务请求已被本地终结为 rejected，等待方不再接纳任何真实结果。
        let output = state
            .tool_output(&capability, &request_id)
            .expect("output readable")
            .expect("terminal output");
        assert_eq!(output.status, ToolOutputStatus::Rejected);
        assert_eq!(output.code, Some(ToolsError::EditorUnavailable));
    }

    /// 并发复用同一 JSON-RPC ID 时，每个调用保留自己的取消票据；
    /// 清理映射按调用身份，不会误删同 ID 的另一个在途调用。
    #[test]
    fn duplicate_ids_keep_independent_cancel_tickets() {
        let runtime = McpRuntime::new("mcp-dup".into());
        {
            let mut gate = runtime.gate();
            gate.begin("session".into());
        }
        let ticket = runtime.session_ticket("session").expect("ticket");
        let (gate, first) = runtime.commit_call(ticket, &json!(1)).expect("first");
        drop(gate);
        let (gate, second) = runtime.commit_call(ticket, &json!(1)).expect("second");
        drop(gate);
        assert!(!Arc::ptr_eq(&first, &second));
        assert!(!first.bind("req-first".into()));
        assert!(!second.bind("req-second".into()));
        let request_ids = {
            let mut gate = runtime.gate();
            gate.mark_cancelled(&json!(1))
        };
        assert_eq!(
            request_ids,
            ["req-first".to_owned(), "req-second".to_owned()],
            "both calls must retain independent cancel tickets"
        );
        assert!(first.cancelled.load(Ordering::Acquire));
        assert!(second.cancelled.load(Ordering::Acquire));
        runtime.remove_inflight(&json!(1), &first);
        {
            let gate = runtime.gate();
            assert!(
                gate.inflight.contains_key("1"),
                "identity cleanup must leave the other call addressable"
            );
        }
        runtime.remove_inflight(&json!(1), &second);
        assert!(runtime.gate().inflight.is_empty());
    }
}
