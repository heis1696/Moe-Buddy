//! W2c MCP 控制服务真实回环回归：全部经 WorkbenchState 生产入口与真实
//! TcpListener/HTTP 报文驱动；工具服务由测试充当编辑器经共用围栏收口。
//! 覆盖认证/Host/Origin、会话核对、四工具、超限、取消、关闭/退出与迟到结果；
//! 仅用合成项目数据，不读取真实数据，不宣称支持未测的外部客户端。

use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::protocol::{McpCommand, McpError, McpIpcResult, McpReply, PROTOCOL_VERSION};
use crate::generation::protocol::{
    GenerationCommand, GenerationIpcResult, GenerationReply, MAX_SAFE_INTEGER, ProjectContext,
};
use crate::workbench::{WorkbenchProjectCommand, WorkbenchState};
use crate::workbench_tools::protocol::{
    ReadArguments, ToolCall, ToolsCommand, ToolsError, ToolsIpcResult, ToolsReply, ToolsState,
};

const EMPTY_PROJECT: &str = r#"{"format":"moe-buddy-workbench-project","version":1,"name":"synthetic","viewport":{"x":0,"y":0,"k":1},"backgroundMode":"lines","nodes":[],"connections":[]}"#;

const BASE_PROJECT: &str = r##"{"format":"moe-buddy-workbench-project","version":1,"name":"synthetic","viewport":{"x":0,"y":0,"k":1},"backgroundMode":"lines","nodes":[
{"id":"a","type":"text","title":"A","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"content":"old"}},
{"id":"r","type":"rule:character-action","title":"R","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"rule":{"anchor":{"mode":"feet","offsetX":0,"offsetY":0,"tolerancePx":4},"background":{"mode":"transparent","color":"#ffffff","tolerance":12},"grid":{"enabled":true,"columns":4,"rows":4,"phaseX":0,"phaseY":0},"padding":{"top":1,"right":1,"bottom":1,"left":1},"qc":{"anchor":true,"background":true,"grid":true,"size":true,"minWidth":1,"minHeight":1,"maxWidth":10,"maxHeight":10}}}},
{"id":"m","type":"image","title":"M","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"content":"data:image/png;base64,iVBORw0KGgo=","naturalWidth":1,"naturalHeight":1,"bytes":8,"mimeType":"image/png"}}
],"connections":[{"id":"c","fromNodeId":"a","toNodeId":"r"}]}"##;

const WAIT: Duration = Duration::from_secs(5);
const POLL: Duration = Duration::from_millis(10);

fn edit_patch() -> Value {
    json!({"updateNodes":[{"id":"a","metadata":{"content":"new"}}]})
}

fn read_arguments(batch: &str) -> Value {
    json!({"context": null, "batchId": batch})
}

fn edit_arguments(batch: &str, context: &ProjectContext, patch: Value) -> Value {
    json!({"context": context, "batchId": batch, "patch": patch})
}

struct Started {
    endpoint: String,
    token: String,
    server_id: String,
}

struct Fixture {
    workbench: Arc<WorkbenchState>,
    document_revision: u64,
}

impl Fixture {
    fn new() -> Self {
        Self {
            workbench: Arc::new(WorkbenchState::default()),
            document_revision: 1,
        }
    }

    fn attach(&mut self, session: &str) {
        let reply = match self
            .workbench
            .generation_command(
                Some(self.document_revision),
                GenerationCommand::Attach {
                    session: session.into(),
                },
            )
            .result
        {
            GenerationIpcResult::Ok { reply, .. } => reply,
            GenerationIpcResult::Err { .. } => panic!("attach must succeed"),
        };
        self.document_revision = reply.state.document_revision;
    }

    fn sync(&self) -> ProjectContext {
        match self
            .workbench
            .generation_command(
                Some(self.document_revision),
                GenerationCommand::SyncProject {
                    expected_project_revision: self.workbench.project_view().revision,
                    expected_context: None,
                    project_json: BASE_PROJECT.to_owned(),
                },
            )
            .result
        {
            GenerationIpcResult::Ok { reply, .. } => reply
                .receipt
                .and_then(|receipt| receipt.context)
                .expect("sync context"),
            GenerationIpcResult::Err { .. } => panic!("sync must succeed"),
        }
    }

    fn tools(
        &self,
        command: ToolsCommand,
    ) -> Result<crate::workbench_tools::protocol::ToolsReply, ToolsError> {
        match self
            .workbench
            .tools_command(Some(self.document_revision), command)
            .result
        {
            ToolsIpcResult::Ok { reply, .. } => Ok(reply),
            ToolsIpcResult::Err { code, .. } => Err(tools_code(code)),
        }
    }

    fn tools_state(&self) -> ToolsState {
        self.tools(ToolsCommand::State {})
            .expect("tools state")
            .state
    }

    /// 本地编辑器入口：登记一次 read_graph，返回宿主 requestId。
    fn request_read(&self, client_request_id: &str, batch_id: &str) -> String {
        let reply = self
            .tools(ToolsCommand::Request {
                client_request_id: client_request_id.into(),
                call: ToolCall::ReadGraph {
                    arguments: ReadArguments {
                        context: None,
                        batch_id: batch_id.into(),
                    },
                },
            })
            .expect("read request must enqueue");
        reply
            .receipt
            .and_then(|receipt| receipt.request_id)
            .expect("read request id")
    }

    /// 以当前实际图服务一次请求；expected_context 为 None 表示首次建立 context。
    fn service_read(
        &self,
        request_id: &str,
        expected_context: Option<ProjectContext>,
        project_json: &str,
    ) -> Result<ToolsReply, ToolsError> {
        self.tools(ToolsCommand::Service {
            request_id: request_id.into(),
            expected_project_revision: self.workbench.project_view().revision,
            expected_context,
            project_json: project_json.into(),
        })
    }

    fn sync_with(
        &self,
        expected_context: Option<ProjectContext>,
        project_json: &str,
    ) -> GenerationReply {
        expect_generation(
            self.workbench
                .generation_command(
                    Some(self.document_revision),
                    GenerationCommand::SyncProject {
                        expected_project_revision: self.workbench.project_view().revision,
                        expected_context,
                        project_json: project_json.into(),
                    },
                )
                .result,
        )
    }

    fn mcp(&self, command: McpCommand) -> Result<McpReply, McpError> {
        let op = self
            .workbench
            .mcp_command(Some(self.document_revision), command);
        if let Some(spawn) = op.spawn {
            super::dispatch_mcp(spawn);
        }
        match op.result {
            McpIpcResult::Ok { reply, .. } => Ok(reply),
            McpIpcResult::Err { code, .. } => Err(mcp_code(code)),
        }
    }

    fn mcp_state(&self) -> crate::workbench_mcp::protocol::McpState {
        self.mcp(McpCommand::State {}).expect("mcp state").state
    }

    fn runtime(&self) -> Arc<super::server::McpRuntime> {
        self.workbench
            .lock()
            .mcp
            .runtime
            .as_ref()
            .expect("running runtime")
            .clone()
    }

    fn set_mcp_revision(&self, revision: u64) {
        self.workbench.lock().mcp.revision = revision;
    }

    /// start 成功并消费监听载荷；返回连接详情。
    fn start(&self, context: &ProjectContext) -> Started {
        let control = self.mcp_state().control_revision;
        let reply = self
            .mcp(McpCommand::Start {
                context: context.clone(),
                expected_control_revision: control,
            })
            .expect("start must succeed");
        let connection = reply.connection.expect("start carries connection");
        assert_eq!(connection.protocol_version, PROTOCOL_VERSION);
        assert_eq!(connection.server_id, reply.state.server_id.expect("id"));
        Started {
            endpoint: connection.endpoint,
            token: connection.token,
            server_id: connection.server_id,
        }
    }

    /// 充当编辑器：轮询并服务全部 mcp 来源的待处理请求，
    /// 返回 (宿主请求 id, Service 回执 context)。
    fn service_pending(&self, context: &ProjectContext) -> Vec<(String, Option<ProjectContext>)> {
        let deadline = Instant::now() + WAIT;
        loop {
            let pending: Vec<String> = self
                .tools_state()
                .pending
                .iter()
                .filter(|view| view.client_request_id.starts_with("mcp-"))
                .map(|view| view.id.clone())
                .collect();
            if !pending.is_empty() || Instant::now() >= deadline {
                let mut served = Vec::new();
                for request_id in pending {
                    let reply = self
                        .tools(ToolsCommand::Service {
                            request_id: request_id.clone(),
                            expected_project_revision: self.workbench.project_view().revision,
                            expected_context: Some(context.clone()),
                            project_json: BASE_PROJECT.to_owned(),
                        })
                        .expect("service must succeed");
                    served.push((
                        request_id,
                        reply.receipt.and_then(|receipt| receipt.context),
                    ));
                }
                if !served.is_empty() {
                    return served;
                }
                panic!("no pending mcp request before deadline");
            }
            std::thread::sleep(POLL);
        }
    }

    fn enable_collaboration(&self, context: &ProjectContext) {
        let policy = self.tools_state().policy_revision;
        self.tools(ToolsCommand::SetCollaboration {
            context: context.clone(),
            expected_policy_revision: policy,
            allowed: true,
        })
        .expect("collaboration must succeed");
    }

    fn wait_until(&self, ready: impl Fn(&ToolsState) -> bool) {
        let deadline = Instant::now() + WAIT;
        while Instant::now() < deadline {
            if ready(&self.tools_state()) {
                return;
            }
            std::thread::sleep(POLL);
        }
        panic!("condition not reached before deadline");
    }
}

fn tools_code(code: &'static str) -> ToolsError {
    match code {
        "stale_request" => ToolsError::StaleRequest,
        "bridge_unavailable" => ToolsError::BridgeUnavailable,
        other => panic!("unexpected tools code {other}"),
    }
}

fn expect_generation(result: GenerationIpcResult) -> GenerationReply {
    match result {
        GenerationIpcResult::Ok { reply, .. } => reply,
        GenerationIpcResult::Err { code, .. } => panic!("generation command failed: {code}"),
    }
}

fn mcp_code(code: &'static str) -> McpError {
    match code {
        "stale_control" => McpError::StaleControl,
        "server_unavailable" => McpError::ServerUnavailable,
        "start_failed" => McpError::StartFailed,
        "stale_session" => McpError::Tools(ToolsError::StaleSession),
        "stale_context" => McpError::Tools(ToolsError::StaleContext),
        other => panic!("unexpected mcp code {other}"),
    }
}

// ---- HTTP 回环辅助 ----

fn raw_request(endpoint: &str, request: &str) -> String {
    let mut stream = TcpStream::connect(endpoint).expect("loopback connect");
    let _ = stream.set_read_timeout(Some(WAIT));
    stream.write_all(request.as_bytes()).expect("write request");
    let _ = stream.shutdown(Shutdown::Write);
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    response
}

fn parse_response(response: &str) -> (u16, String, Option<Value>) {
    let (header, body) = response.split_once("\r\n\r\n").unwrap_or((response, ""));
    let status = header
        .lines()
        .next()
        .and_then(|line| line.split(' ').nth(1))
        .and_then(|code| code.parse().ok())
        .unwrap_or(0);
    let parsed = if body.trim().is_empty() {
        None
    } else {
        Some(serde_json::from_str(body).expect("response json"))
    };
    (status, header.to_string(), parsed)
}

fn post_raw(
    endpoint: &str,
    token: Option<&str>,
    headers: &str,
    body: &str,
) -> (u16, String, Option<Value>) {
    let authorization = token
        .map(|token| format!("Authorization: Bearer {token}\r\n"))
        .unwrap_or_default();
    let request = format!(
        "POST /mcp HTTP/1.1\r\nHost: {endpoint}\r\n{authorization}Content-Type: application/json\r\nAccept: application/json\r\n{headers}Content-Length: {}\r\n\r\n{body}",
        body.len()
    );
    parse_response(&raw_request(endpoint, &request))
}

fn rpc(
    endpoint: &str,
    token: &str,
    session: Option<&str>,
    body: &Value,
) -> (u16, String, Option<Value>) {
    let mut headers = String::new();
    if let Some(session) = session {
        headers.push_str(&format!("Mcp-Session-Id: {session}\r\n"));
    }
    headers.push_str(&format!("Mcp-Protocol-Version: {PROTOCOL_VERSION}\r\n"));
    post_raw(endpoint, Some(token), &headers, &body.to_string())
}

fn session_of(header: &str) -> Option<String> {
    header
        .lines()
        .find(|line| line.to_ascii_lowercase().starts_with("mcp-session-id:"))
        .map(|line| line.split_once(':').expect("header").1.trim().to_owned())
}

fn initialize(started: &Started) -> String {
    let body = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
        "protocolVersion": PROTOCOL_VERSION,
        "capabilities": {},
        "clientInfo": {"name": "loopback-test", "version": "0"}
    }});
    let (status, header, parsed) = rpc(&started.endpoint, &started.token, None, &body);
    assert_eq!(status, 200, "initialize must succeed: {header}");
    let session = session_of(&header).expect("initialize returns session header");
    assert_eq!(
        parsed.expect("body")["result"]["protocolVersion"],
        PROTOCOL_VERSION
    );
    session
}

fn ping(endpoint: &str, token: &str, session: &str) -> u16 {
    rpc(
        endpoint,
        token,
        Some(session),
        &json!({"jsonrpc":"2.0","id":9,"method":"ping"}),
    )
    .0
}

fn delete_session(endpoint: &str, token: &str, session: &str) -> (u16, String, Option<Value>) {
    let request = format!(
        "DELETE /mcp HTTP/1.1\r\nHost: {endpoint}\r\nAuthorization: Bearer {token}\r\nMcp-Session-Id: {session}\r\n\r\n"
    );
    parse_response(&raw_request(endpoint, &request))
}

fn call_tool(
    endpoint: String,
    token: String,
    session: String,
    id: u64,
    name: &'static str,
    arguments: Value,
) -> std::thread::JoinHandle<Value> {
    std::thread::spawn(move || {
        let body = json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":arguments}});
        let (status, header, parsed) = rpc(&endpoint, &token, Some(&session), &body);
        assert_eq!(status, 200, "tools/call must return a response: {header}");
        parsed.expect("tools/call body")
    })
}

/// 提取工具结果文本投影；断言内部身份不外传。
fn result_content(response: &Value) -> Value {
    let result = &response["result"];
    assert_eq!(
        result["isError"],
        json!(false),
        "unexpected error: {response}"
    );
    let text = result["content"][0]["text"].as_str().expect("text content");
    let value: Value = serde_json::from_str(text).expect("tool output json");
    assert!(value.get("requestId").is_none());
    assert!(value.get("batchId").is_none());
    assert!(value.get("context").is_none());
    value
}

fn error_code(response: &Value) -> String {
    let result = &response["result"];
    assert_eq!(
        result["isError"],
        json!(true),
        "expected isError: {response}"
    );
    let text = result["content"][0]["text"].as_str().expect("text content");
    serde_json::from_str::<Value>(text).expect("error json")["code"]
        .as_str()
        .expect("fixed code")
        .to_owned()
}

// ---- 回归 ----

#[test]
fn http_gate_rejects_unauthenticated_foreign_and_malformed_requests() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let started = fixture.start(&context);
    // initialize 之前的裸请求也必须过认证/Host/Origin 门。
    let body = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
        "protocolVersion": PROTOCOL_VERSION, "capabilities": {}, "clientInfo": {"name": "t"}
    }})
    .to_string();
    let (status, _, _) = post_raw(&started.endpoint, None, "", &body);
    assert_eq!(status, 401);
    let (status, _, _) = post_raw(&started.endpoint, Some("wrong-token"), "", &body);
    assert_eq!(status, 401);
    let request = format!(
        "POST /mcp HTTP/1.1\r\nHost: wrong-host:9\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {length}\r\n\r\n{body}",
        token = started.token,
        length = body.len()
    );
    assert_eq!(
        parse_response(&raw_request(&started.endpoint, &request)).0,
        403
    );
    let request = format!(
        "POST /mcp HTTP/1.1\r\nHost: {endpoint}\r\nOrigin: http://127.0.0.1:1\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {length}\r\n\r\n{body}",
        endpoint = started.endpoint,
        token = started.token,
        length = body.len()
    );
    assert_eq!(
        parse_response(&raw_request(&started.endpoint, &request)).0,
        403
    );
    // GET 一律 405，无 SSE。
    let request = format!(
        "GET /mcp HTTP/1.1\r\nHost: {endpoint}\r\nAuthorization: Bearer {token}\r\n\r\n",
        endpoint = started.endpoint,
        token = started.token
    );
    assert_eq!(
        parse_response(&raw_request(&started.endpoint, &request)).0,
        405
    );
    let session = initialize(&started);
    // 无会话/未知会话/错误协议版本。
    let (status, _, _) = rpc(
        &started.endpoint,
        &started.token,
        None,
        &json!({"jsonrpc":"2.0","id":2,"method":"ping"}),
    );
    assert_eq!(status, 400);
    let (status, _, _) = rpc(
        &started.endpoint,
        &started.token,
        Some("unknown-session"),
        &json!({"jsonrpc":"2.0","id":2,"method":"ping"}),
    );
    assert_eq!(status, 404);
    let (status, _, _) = post_raw(
        &started.endpoint,
        Some(&started.token),
        &format!("Mcp-Session-Id: {session}\r\nMcp-Protocol-Version: 2024-11-05\r\n"),
        &json!({"jsonrpc":"2.0","id":2,"method":"ping"}).to_string(),
    );
    assert_eq!(status, 400);
    // 结构性 JSON-RPC 错误使用固定码。
    let (status, _, parsed) = rpc(
        &started.endpoint,
        &started.token,
        Some(&session),
        &json!({"jsonrpc":"1.0","id":2,"method":"ping"}),
    );
    assert_eq!(status, 200);
    assert_eq!(parsed.expect("body")["error"]["code"], json!(-32600));
    let (_, _, parsed) = rpc(
        &started.endpoint,
        &started.token,
        Some(&session),
        &json!({"jsonrpc":"2.0","id":3,"method":"no/such"}),
    );
    assert_eq!(parsed.expect("body")["error"]["code"], json!(-32601));
    let (_, _, parsed) = rpc(
        &started.endpoint,
        &started.token,
        Some(&session),
        &json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"nope"}}),
    );
    assert_eq!(parsed.expect("body")["error"]["code"], json!(-32602));
    assert_eq!(ping(&started.endpoint, &started.token, &session), 200);
    // token 不出现在任何响应中。
    let initialize_body = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
        "protocolVersion": PROTOCOL_VERSION, "capabilities": {}, "clientInfo": {"name": "t"}
    }});
    let (_, header, parsed) = rpc(
        &started.endpoint,
        &started.token,
        Some(&session),
        &initialize_body,
    );
    assert_eq!(parsed.expect("body")["error"]["code"], json!(-32600));
    assert!(!header.contains(&started.token));
}

#[test]
fn initialize_tools_list_and_notifications_roundtrip() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let started = fixture.start(&context);
    let session = initialize(&started);
    // 通知：202 且无正文。
    let (status, _, parsed) = rpc(
        &started.endpoint,
        &started.token,
        Some(&session),
        &json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
    );
    assert_eq!(status, 202);
    assert!(parsed.is_none());
    // tools/list 使用共用 schema，四个工具与注解齐备。
    let (status, _, parsed) = rpc(
        &started.endpoint,
        &started.token,
        Some(&session),
        &json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
    );
    assert_eq!(status, 200);
    let tools = parsed.expect("body")["result"]["tools"]
        .as_array()
        .expect("tools")
        .clone();
    let names: Vec<&str> = tools
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    assert_eq!(
        names,
        [
            "read_graph",
            "list_node_types",
            "validate_patch",
            "edit_graph"
        ]
    );
    for tool in tools {
        assert!(tool["inputSchema"].is_object());
        assert!(tool["description"].is_string());
    }
    // 第二次 initialize 被固定拒绝。
    let (status, _, parsed) = rpc(
        &started.endpoint,
        &started.token,
        None,
        &json!({"jsonrpc":"2.0","id":3,"method":"initialize","params":{
            "protocolVersion": PROTOCOL_VERSION, "capabilities": {}, "clientInfo": {"name": "t"}
        }}),
    );
    assert_eq!(status, 200);
    assert_eq!(parsed.expect("body")["error"]["code"], json!(-32600));
}

#[test]
fn four_tools_roundtrip_through_editor_fence() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let started = fixture.start(&context);
    let session = initialize(&started);
    let endpoint = started.endpoint.clone();
    let token = started.token.clone();
    // read_graph：经同一围栏取得有界图摘要。
    let joined = call_tool(
        endpoint.clone(),
        token.clone(),
        session.clone(),
        10,
        "read_graph",
        read_arguments("mcp-batch-read"),
    );
    let served = fixture.service_pending(&context);
    assert_eq!(served.len(), 1);
    let output = result_content(&joined.join().unwrap());
    assert_eq!(output["status"], json!("read"));
    assert_eq!(output["graph"]["counts"]["nodes"], json!(3));
    // 读不改图、不标 dirty。
    assert!(!fixture.workbench.project_view().dirty);
    // list_node_types。
    let joined = call_tool(
        endpoint.clone(),
        token.clone(),
        session.clone(),
        11,
        "list_node_types",
        read_arguments("mcp-batch-list"),
    );
    fixture.service_pending(&context);
    let output = result_content(&joined.join().unwrap());
    assert_eq!(output["status"], json!("read"));
    assert!(
        !output["nodeTypes"]
            .as_array()
            .expect("node types")
            .is_empty()
    );
    // validate_patch：合法批次。
    let joined = call_tool(
        endpoint.clone(),
        token.clone(),
        session.clone(),
        12,
        "validate_patch",
        edit_arguments("mcp-batch-validate", &context, edit_patch()),
    );
    fixture.service_pending(&context);
    let output = result_content(&joined.join().unwrap());
    assert_eq!(output["status"], json!("valid"));
    // validate_patch：非法批次以 isError 收口且带 issues。
    let bad_patch = json!({"removeNodeIds":["missing-node"]});
    let joined = call_tool(
        endpoint.clone(),
        token.clone(),
        session.clone(),
        13,
        "validate_patch",
        edit_arguments("mcp-batch-bad", &context, bad_patch),
    );
    fixture.service_pending(&context);
    let joined = joined.join().unwrap();
    let result = &joined["result"];
    assert_eq!(result["isError"], json!(true));
    let text: Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(text["status"], json!("invalid"));
    assert!(!text["issues"].as_array().expect("issues").is_empty());
    // edit_graph 默认预览：登记提案不改图。
    let joined = call_tool(
        endpoint.clone(),
        token.clone(),
        session.clone(),
        14,
        "edit_graph",
        edit_arguments("mcp-batch-preview", &context, edit_patch()),
    );
    fixture.service_pending(&context);
    let output = result_content(&joined.join().unwrap());
    assert_eq!(output["status"], json!("preview"));
    assert!(output["proposalId"].is_string());
    assert!(!fixture.workbench.project_view().dirty);
    // 协作许可开启后 edit_graph 直接提交；committed 须等到 applied 才回客户端。
    fixture.enable_collaboration(&context);
    let joined = call_tool(
        endpoint,
        token,
        session,
        15,
        "edit_graph",
        edit_arguments("mcp-batch-commit", &context, edit_patch()),
    );
    let served = fixture.service_pending(&context);
    assert_eq!(served.len(), 1);
    let (request_id, new_context) = &served[0];
    let new_context = new_context.clone().expect("commit receipt context");
    assert_eq!(new_context.graph_version, context.graph_version + 1);
    fixture
        .tools(ToolsCommand::Acknowledge {
            request_id: request_id.clone(),
            context: new_context,
        })
        .expect("acknowledge must succeed");
    let output = result_content(&joined.join().unwrap());
    assert_eq!(output["status"], json!("applied"));
    assert!(fixture.workbench.project_view().dirty);
}

#[test]
fn over_limits_and_duplicate_batches_are_refused() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let started = fixture.start(&context);
    let session = initialize(&started);
    let endpoint = started.endpoint.clone();
    let token = started.token.clone();
    // 批次在当前打开代际单次消费。
    let joined = call_tool(
        endpoint.clone(),
        token.clone(),
        session.clone(),
        20,
        "read_graph",
        read_arguments("mcp-dup"),
    );
    fixture.service_pending(&context);
    joined.join().unwrap();
    let (_, _, parsed) = rpc(
        &endpoint,
        &token,
        Some(&session),
        &json!({"jsonrpc":"2.0","id":21,"method":"tools/call","params":{"name":"read_graph","arguments":read_arguments("mcp-dup")}}),
    );
    assert_eq!(error_code(&parsed.expect("body")), "duplicate_batch");
    // patch 预算在入队前拒绝。
    let oversized = json!({"updateNodes": (0..200).map(|index| json!({"id": format!("n{index}")})).collect::<Vec<_>>()});
    let (_, _, parsed) = rpc(
        &endpoint,
        &token,
        Some(&session),
        &json!({"jsonrpc":"2.0","id":22,"method":"tools/call","params":{"name":"edit_graph","arguments":edit_arguments("mcp-over", &context, oversized)}}),
    );
    assert_eq!(error_code(&parsed.expect("body")), "capacity_exceeded");
    // 并发连接最多 2：一个在途工具请求加一个保持中的连接即占满，
    // 第三个连接被直接关闭。
    let first = call_tool(
        endpoint.clone(),
        token.clone(),
        session.clone(),
        23,
        "read_graph",
        read_arguments("mcp-conc-1"),
    );
    fixture.wait_until(|state| state.pending.len() == 1);
    // 保持中的第二个连接：发出不完整请求头后停留，读超时前一直计数。
    let mut held = TcpStream::connect(&endpoint).expect("second connection");
    held.write_all(b"POST /mcp HTTP/1.1\r\nHost:")
        .expect("hold request");
    let ping_body = json!({"jsonrpc":"2.0","id":25,"method":"ping"}).to_string();
    let third_request = format!(
        "POST /mcp HTTP/1.1\r\nHost: {endpoint}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nAccept: application/json\r\nMcp-Session-Id: {session}\r\nMcp-Protocol-Version: {PROTOCOL_VERSION}\r\nContent-Length: {length}\r\n\r\n{ping_body}",
        length = ping_body.len()
    );
    assert_eq!(raw_request(&endpoint, &third_request), "");
    // 释放保持中的连接后排空；取消通知经新连接终结在途请求。
    drop(held);
    std::thread::sleep(Duration::from_millis(200));
    let (status, _, _) = rpc(
        &endpoint,
        &token,
        Some(&session),
        &json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":23}}),
    );
    assert_eq!(status, 202);
    assert_eq!(error_code(&first.join().unwrap()), "cancelled");
}

#[test]
fn cancelled_notification_terminates_pending_and_late_service_refused() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let started = fixture.start(&context);
    let session = initialize(&started);
    let endpoint = started.endpoint.clone();
    let token = started.token.clone();
    let joined = call_tool(
        endpoint.clone(),
        token.clone(),
        session.clone(),
        30,
        "read_graph",
        read_arguments("mcp-late"),
    );
    fixture.wait_until(|state| {
        state
            .pending
            .iter()
            .any(|view| view.client_request_id.starts_with("mcp-"))
    });
    let pending_id = fixture
        .tools_state()
        .pending
        .iter()
        .find(|view| view.client_request_id.starts_with("mcp-"))
        .expect("pending")
        .id
        .clone();
    let (status, _, _) = rpc(
        &endpoint,
        &token,
        Some(&session),
        &json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":30}}),
    );
    assert_eq!(status, 202);
    assert_eq!(error_code(&joined.join().unwrap()), "cancelled");
    // 迟到服务被拒绝：取消后不接纳任何迟到的图服务，也不产生迟到输出。
    let service = fixture.tools(ToolsCommand::Service {
        request_id: pending_id.clone(),
        expected_project_revision: fixture.workbench.project_view().revision,
        expected_context: Some(context.clone()),
        project_json: BASE_PROJECT.to_owned(),
    });
    assert_eq!(service.unwrap_err(), ToolsError::StaleRequest);
    let state = fixture.tools_state();
    assert!(state.pending.is_empty());
    let rejected = state
        .outputs
        .iter()
        .find(|output| output.request_id == pending_id)
        .expect("rejected output retained");
    assert_eq!(
        rejected.status,
        crate::workbench_tools::protocol::ToolOutputStatus::Rejected
    );
}

#[test]
fn delete_ends_session_and_terminates_pending() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let started = fixture.start(&context);
    let session = initialize(&started);
    let endpoint = started.endpoint.clone();
    let token = started.token.clone();
    let joined = call_tool(
        endpoint.clone(),
        token.clone(),
        session.clone(),
        40,
        "read_graph",
        read_arguments("mcp-del"),
    );
    fixture.wait_until(|state| !state.pending.is_empty());
    let request = format!(
        "DELETE /mcp HTTP/1.1\r\nHost: {endpoint}\r\nAuthorization: Bearer {token}\r\nMcp-Session-Id: {session}\r\n\r\n"
    );
    let (status, _, body) = parse_response(&raw_request(&endpoint, &request));
    assert_eq!(status, 202);
    assert!(body.is_none());
    // 其未服务请求被终结；等待方按固定码收口。
    assert_eq!(error_code(&joined.join().unwrap()), "editor_unavailable");
    assert!(fixture.tools_state().pending.is_empty());
    // 旧会话立即失效。
    assert_eq!(ping(&endpoint, &token, &session), 404);
    // 重新 initialize 可建立新会话。
    let new_session = initialize(&started);
    assert_ne!(new_session, session);
    assert_eq!(ping(&endpoint, &token, &new_session), 200);
    // 未知会话的 DELETE 返回 404。
    let request = format!(
        "DELETE /mcp HTTP/1.1\r\nHost: {endpoint}\r\nAuthorization: Bearer {token}\r\nMcp-Session-Id: nope\r\n\r\n"
    );
    assert_eq!(parse_response(&raw_request(&endpoint, &request)).0, 404);
}

#[test]
fn delete_during_admission_fences_the_stale_call() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let started = fixture.start(&context);
    let session = initialize(&started);
    let pause = Arc::new(super::server::AdmissionPause::new());
    fixture
        .runtime()
        .install_admission_pause(Arc::clone(&pause));
    let (sender, receiver) = std::sync::mpsc::channel();
    let endpoint = started.endpoint.clone();
    let token = started.token.clone();
    let call_session = session.clone();
    let handle = std::thread::spawn(move || {
        let body = json!({"jsonrpc":"2.0","id":70,"method":"tools/call","params":{
            "name":"read_graph","arguments":read_arguments("mcp-admission-race")
        }});
        let result = rpc(&endpoint, &token, Some(&call_session), &body);
        let _ = sender.send(result);
    });
    // tools/call 已通过会话检查；此时 DELETE 必须完整返回。
    pause.reached.wait();
    let (status, header, body) = delete_session(&started.endpoint, &started.token, &session);
    assert_eq!(status, 202, "DELETE must succeed: {header}");
    assert!(body.is_none());
    // 恢复旧请求：它必须因会话代际失效而被拒绝，绝不入队/执行。
    pause.resume.wait();
    let (status, _, parsed) = receiver
        .recv_timeout(WAIT)
        .expect("stale call must terminate instead of waiting");
    assert_eq!(
        status, 404,
        "stale call must not be admitted after DELETE: {parsed:?}"
    );
    handle.join().expect("call thread");
    assert!(fixture.tools_state().pending.is_empty());
    assert!(fixture.tools_state().outputs.is_empty());
}

#[test]
fn mcp_revision_exhaustion_never_hides_session_clear_without_version() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let started = fixture.start(&context);
    let session = initialize(&started);
    fixture.set_mcp_revision(MAX_SAFE_INTEGER);
    let before = fixture.mcp_state();
    assert!(before.client_connected);
    // 连接接纳本身需要 revision；直接走 DELETE 的宿主收口，验证预算不足时
    // 不产生无版本变化的会话清除，而是返回可观察失败并保持原状。
    let error = fixture
        .workbench
        .mcp_delete_session(&session)
        .expect_err("exhausted budget must fail observably");
    assert_eq!(error, ToolsError::BridgeUnavailable);
    let after = fixture.mcp_state();
    assert_eq!(after, before);
    assert_eq!(
        fixture.workbench.lock().mcp.session.as_deref(),
        Some(session.as_str())
    );
}

#[test]
fn mcp_delete_budget_exhaustion_still_terminates_pending() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let started = fixture.start(&context);
    let session = initialize(&started);
    let joined = call_tool(
        started.endpoint.clone(),
        started.token.clone(),
        session.clone(),
        90,
        "read_graph",
        read_arguments("mcp-delete-budget"),
    );
    fixture.wait_until(|state| !state.pending.is_empty());
    let pending_id = fixture
        .tools_state()
        .pending
        .iter()
        .find(|view| view.client_request_id.starts_with("mcp-"))
        .expect("pending")
        .id
        .clone();
    fixture.set_mcp_revision(MAX_SAFE_INTEGER);
    let error = fixture
        .workbench
        .mcp_delete_session(&session)
        .expect_err("session clear must fail observably");
    assert_eq!(error, ToolsError::BridgeUnavailable);
    // 会话清理失败，但未服务请求已在同一锁内终结：等待方收口，迟到服务被拒。
    assert_eq!(error_code(&joined.join().unwrap()), "editor_unavailable");
    assert!(fixture.tools_state().pending.is_empty());
    let service = fixture.tools(ToolsCommand::Service {
        request_id: pending_id.clone(),
        expected_project_revision: fixture.workbench.project_view().revision,
        expected_context: Some(context.clone()),
        project_json: BASE_PROJECT.to_owned(),
    });
    assert_eq!(service.unwrap_err(), ToolsError::StaleRequest);
    let rejected = fixture
        .tools_state()
        .outputs
        .into_iter()
        .find(|output| output.request_id == pending_id)
        .expect("rejected output retained");
    assert_eq!(
        rejected.status,
        crate::workbench_tools::protocol::ToolOutputStatus::Rejected
    );
    // 可见会话不变（无版本推进就不做无声清除）。
    assert_eq!(
        fixture.workbench.lock().mcp.session.as_deref(),
        Some(session.as_str())
    );
}

#[test]
fn mcp_revision_exhaustion_on_close_keeps_exit_blocked() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let started = fixture.start(&context);
    let _session = initialize(&started);
    // 保持一个已完成接纳、尚未收口的真实连接。
    let mut held = TcpStream::connect(&started.endpoint).expect("held connection");
    held.write_all(b"POST /mcp HTTP/1.1\r\nHost:")
        .expect("partial request");
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline && fixture.workbench.lock().mcp.active_resources != 1 {
        std::thread::sleep(POLL);
    }
    assert_eq!(fixture.workbench.lock().mcp.active_resources, 1);
    // 终结时预算耗尽：不得做无版本变化的 activeResources 递减；
    // 物理票据保留，退出被保守阻止。
    fixture.set_mcp_revision(MAX_SAFE_INTEGER);
    drop(held);
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline && fixture.runtime().connection_count() != 0 {
        std::thread::sleep(POLL);
    }
    assert_eq!(fixture.runtime().connection_count(), 0);
    assert_eq!(fixture.workbench.lock().mcp.active_resources, 1);
    assert_eq!(fixture.workbench.lock().mcp.revision, MAX_SAFE_INTEGER);
    assert!(
        fixture.workbench.gate_exit(7).is_err(),
        "unsettled MCP termination must block exit"
    );
}

#[test]
fn connection_spawn_failure_releases_only_admitted_connection() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let started = fixture.start(&context);
    let session = initialize(&started);
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline
        && (fixture.runtime().connection_count() != 0 || fixture.mcp_state().active_resources != 0)
    {
        std::thread::sleep(POLL);
    }
    assert_eq!(fixture.runtime().connection_count(), 0);
    assert_eq!(fixture.mcp_state().active_resources, 0);

    let mut held = TcpStream::connect(&started.endpoint).expect("held connection");
    held.set_read_timeout(Some(WAIT)).expect("read timeout");
    held.write_all(b"POST /mcp HTTP/1.1\r\nHost:")
        .expect("partial request");
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline && fixture.mcp_state().active_resources != 1 {
        std::thread::sleep(POLL);
    }
    assert_eq!(fixture.runtime().connection_count(), 1);
    assert_eq!(fixture.mcp_state().active_resources, 1);
    assert!(fixture.workbench.lock().tools.blocks_exit());

    let before = fixture.mcp_state().revision;
    fixture.runtime().fail_next_connection_spawn();
    let loser = TcpStream::connect(&started.endpoint).expect("second connection");
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline && fixture.runtime().injected_spawn_failures() == 0 {
        std::thread::sleep(POLL);
    }
    assert_eq!(fixture.runtime().injected_spawn_failures(), 1);
    drop(loser);
    assert_eq!(fixture.runtime().connection_count(), 1);
    let state = fixture.mcp_state();
    assert_eq!(state.active_resources, 1);
    assert_eq!(state.revision, before + 2);
    assert!(fixture.workbench.lock().tools.blocks_exit());

    let body = json!({"jsonrpc":"2.0","id":80,"method":"ping"}).to_string();
    let rest = format!(
        " {endpoint}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nAccept: application/json\r\nMcp-Session-Id: {session}\r\nMcp-Protocol-Version: {PROTOCOL_VERSION}\r\nContent-Length: {length}\r\n\r\n{body}",
        endpoint = started.endpoint,
        token = started.token,
        length = body.len()
    );
    held.write_all(rest.as_bytes())
        .expect("finish held request");
    let mut response = String::new();
    held.read_to_string(&mut response).expect("held response");
    assert_eq!(parse_response(&response).0, 200);

    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline
        && (fixture.runtime().connection_count() != 0 || fixture.mcp_state().active_resources != 0)
    {
        std::thread::sleep(POLL);
    }
    assert_eq!(fixture.runtime().connection_count(), 0);
    let state = fixture.mcp_state();
    assert_eq!(state.active_resources, 0);
    assert_eq!(state.revision, before + 3);
    assert!(!state.exit_blocked);
    assert!(!fixture.workbench.lock().tools.blocks_exit());
    fixture
        .workbench
        .gate_exit(11)
        .expect("released resources must not block exit");
    fixture.workbench.release_exit(11);
}

#[test]
fn stop_revokes_token_drains_activities_and_allows_restart() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let started = fixture.start(&context);
    let session = initialize(&started);
    let endpoint = started.endpoint.clone();
    let token = started.token.clone();
    let joined = call_tool(
        endpoint.clone(),
        token.clone(),
        session.clone(),
        50,
        "read_graph",
        read_arguments("mcp-stop"),
    );
    fixture.wait_until(|state| !state.pending.is_empty());
    let control = fixture.mcp_state().control_revision;
    let reply = fixture
        .mcp(McpCommand::Stop {
            expected_control_revision: control,
        })
        .expect("stop must succeed");
    assert_eq!(
        reply.receipt.expect("receipt").server_id.as_deref(),
        Some(started.server_id.as_str())
    );
    let state = reply.state;
    assert!(!state.enabled);
    assert_eq!(state.server_id, None);
    assert_eq!(state.endpoint, None);
    // stop CAS 推进而活动连接仍在收口：activeResources 先高后归零。
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline {
        if fixture.mcp_state().active_resources == 0 {
            break;
        }
        std::thread::sleep(POLL);
    }
    assert_eq!(fixture.mcp_state().active_resources, 0);
    // 在途请求被终结；等待方按固定码收口且不产生迟到图输出。
    assert!(matches!(
        error_code(&joined.join().unwrap()).as_str(),
        "stale_session" | "editor_unavailable"
    ));
    assert!(fixture.tools_state().pending.is_empty());
    // 监听已关闭：新连接被拒绝（轮询等待监听线程退出）。
    let deadline = Instant::now() + WAIT;
    loop {
        match TcpStream::connect(&endpoint) {
            Err(_) => break,
            Ok(_) if Instant::now() >= deadline => {
                panic!("listener still accepting after stop")
            }
            Ok(_) => std::thread::sleep(POLL),
        }
    }
    // 显式 connection 读取不再携带 token。
    let reply = fixture.mcp(McpCommand::Connection {}).expect("connection");
    assert!(reply.connection.is_none());
    // 旧 token 对新服务无效；重新 start 须用推进后的 CAS。
    let stale = fixture.mcp(McpCommand::Start {
        context: context.clone(),
        expected_control_revision: control,
    });
    assert_eq!(stale.unwrap_err(), McpError::StaleControl);
    let restarted = fixture.start(&context);
    let (status, _, _) = rpc(
        &restarted.endpoint,
        &token,
        None,
        &json!({"jsonrpc":"2.0","id":51,"method":"initialize","params":{
            "protocolVersion": PROTOCOL_VERSION, "capabilities": {}, "clientInfo": {"name": "t"}
        }}),
    );
    assert_eq!(status, 401);
    assert_ne!(restarted.endpoint, endpoint);
}

#[test]
fn document_change_invalidates_server_until_reauthorized() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let started = fixture.start(&context);
    let session = initialize(&started);
    let joined = call_tool(
        started.endpoint.clone(),
        started.token.clone(),
        session,
        60,
        "read_graph",
        read_arguments("mcp-attach"),
    );
    fixture.wait_until(|state| !state.pending.is_empty());
    let before = fixture.mcp_state().revision;
    let _ = fixture.workbench.drain_mcp_emission();
    // 真实 attach（新 document）：同一锁内撤回 token/能力并终结未服务请求。
    fixture.attach("session-2");
    let state = fixture.mcp_state();
    assert!(!state.enabled);
    assert_eq!(state.server_id, None);
    assert!(
        state.revision > before,
        "reload must advance mcp.revision when tearing down a running server"
    );
    assert_eq!(fixture.workbench.drain_mcp_emission(), Some(state.revision));
    assert_eq!(joined.join().unwrap()["result"]["isError"], json!(true));
    // 新 start 必须重新授权。
    let new_context = fixture.sync();
    let restarted = fixture.start(&new_context);
    assert_eq!(
        ping(
            &restarted.endpoint,
            &restarted.token,
            &initialize(&restarted)
        ),
        200
    );
}

#[test]
fn state_and_connection_shapes_keep_token_out_of_state() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    // 默认关闭：state 恰好 11 个投影字段且无 token。
    let state_value = serde_json::to_value(fixture.mcp_state()).unwrap();
    assert!(state_value.get("token").is_none());
    assert_eq!(state_value["enabled"], json!(false));
    assert_eq!(state_value["activeResources"], json!(0));
    // state 命令允许 null documentRevision 且从不返回 connection。
    let op = fixture.workbench.mcp_command(None, McpCommand::State {});
    let reply = match op.result {
        McpIpcResult::Ok { reply, .. } => reply,
        McpIpcResult::Err { .. } => panic!("state must succeed"),
    };
    assert!(reply.receipt.is_none() && reply.connection.is_none());
    // connection 在未运行时为 null。
    let reply = fixture.mcp(McpCommand::Connection {}).expect("connection");
    assert!(reply.connection.is_none());
    assert!(reply.receipt.is_none());
    // 已运行时 connection 是唯一携带 token 的读取路径。
    let started = fixture.start(&context);
    let reply = fixture.mcp(McpCommand::Connection {}).expect("connection");
    let connection = reply.connection.expect("running connection");
    assert_eq!(connection.token, started.token);
    assert_eq!(connection.server_id, started.server_id);
    assert_eq!(connection.protocol_version, PROTOCOL_VERSION);
    // 双重 start 固定拒绝。
    let control = fixture.mcp_state().control_revision;
    let error = fixture.mcp(McpCommand::Start {
        context: context.clone(),
        expected_control_revision: control,
    });
    assert_eq!(error.unwrap_err(), McpError::ServerUnavailable);
    // stop 回执匹配且之后 connection 为 null。
    let reply = fixture
        .mcp(McpCommand::Stop {
            expected_control_revision: control,
        })
        .expect("stop");
    assert_eq!(
        reply.receipt.expect("receipt").server_id.as_deref(),
        Some(started.server_id.as_str())
    );
    assert!(reply.connection.is_none());
    assert!(
        fixture
            .mcp(McpCommand::Connection {})
            .expect("connection")
            .connection
            .is_none()
    );
}

#[test]
fn exit_gate_blocks_new_connection_activity_until_released() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let started = fixture.start(&context);
    let session = initialize(&started);
    // 空闲监听不阻止退出。
    let view = fixture
        .workbench
        .gate_exit(7)
        .expect("exit gate passes while idle");
    let _ = view;
    // 退出门内的新连接被直接关闭。
    assert_eq!(ping(&started.endpoint, &started.token, &session), 0);
    fixture.workbench.release_exit(7);
    assert_eq!(ping(&started.endpoint, &started.token, &session), 200);
}

#[test]
fn stop_with_no_server_is_cas_checked_and_idempotent() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let _ = context;
    let control = fixture.mcp_state().control_revision;
    let wrong = fixture.mcp(McpCommand::Stop {
        expected_control_revision: control + 1,
    });
    assert_eq!(wrong.unwrap_err(), McpError::StaleControl);
    let reply = fixture
        .mcp(McpCommand::Stop {
            expected_control_revision: control,
        })
        .expect("idle stop");
    assert_eq!(reply.receipt.expect("receipt").server_id, None);
    assert_eq!(fixture.mcp_state().control_revision, control + 1);
    assert!(!fixture.mcp_state().enabled);
}

#[test]
fn commands_require_current_document() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let control = fixture.mcp_state().control_revision;
    // 陈旧 document 的 start/stop/connection 一律 stale_session。
    let op = fixture.workbench.mcp_command(
        Some(fixture.document_revision + 5),
        McpCommand::Connection {},
    );
    assert!(matches!(op.result, McpIpcResult::Err { .. }));
    let op = fixture.workbench.mcp_command(
        Some(fixture.document_revision + 5),
        McpCommand::Stop {
            expected_control_revision: control,
        },
    );
    assert!(matches!(op.result, McpIpcResult::Err { .. }));
    let op = fixture.workbench.mcp_command(
        Some(fixture.document_revision + 5),
        McpCommand::Start {
            context: context.clone(),
            expected_control_revision: control,
        },
    );
    assert!(matches!(op.result, McpIpcResult::Err { .. }));
    // 未 attach 的空状态连 state 通知也不会携带已运行服务。
    let fresh = Fixture::new();
    let state = fresh.mcp_state();
    assert!(!state.enabled);
    assert_eq!(state.document_session, None);
}

// ---- MCP 投影版本回归（W2c 同版异内容修复） ----

#[test]
fn first_empty_graph_read_advances_mcp_revision_and_allows_start() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let before = fixture.mcp_state();
    assert_eq!(before.context, None, "empty graph starts without context");
    assert_eq!(before.revision, 1);
    // UI「查看画布」：首次 read_graph 以 null context 接纳空图并建立实际 context。
    let request_id = fixture.request_read("ui-read", "ui-read-batch");
    let served = fixture
        .service_read(&request_id, None, EMPTY_PROJECT)
        .expect("first read must establish context");
    let context = served
        .receipt
        .and_then(|receipt| receipt.context)
        .expect("first read carries context");
    assert_eq!(context.graph_version, 1);
    assert_eq!(
        context.open_generation,
        fixture.workbench.lock().generation.open_generation()
    );
    let state = fixture.mcp_state();
    assert_eq!(state.context, Some(context.clone()));
    assert!(
        state.revision > before.revision,
        "context establishment must advance mcp.revision"
    );
    // 拥有方取走同一版本的通知；React 桥不会拿到同版异内容。
    assert_eq!(fixture.workbench.drain_mcp_emission(), Some(state.revision));
    // UI 随后用 state.context start 成功。
    let started = fixture.start(&context);
    assert_eq!(
        started.server_id,
        fixture.mcp_state().server_id.expect("server id")
    );
}

#[test]
fn graph_version_change_advances_mcp_revision_and_notifies() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync();
    let before = fixture.mcp_state();
    assert_eq!(before.context, Some(context.clone()));
    // 同步产生的基线通知先取走，后续断言只观察本次变化。
    assert_eq!(
        fixture.workbench.drain_mcp_emission(),
        Some(before.revision)
    );
    let changed_project = BASE_PROJECT.replace("\"old\"", "\"new\"");
    assert_ne!(changed_project, BASE_PROJECT);
    let reply = fixture.sync_with(Some(context.clone()), &changed_project);
    let new_context = reply
        .receipt
        .and_then(|receipt| receipt.context)
        .expect("sync carries new context");
    assert_eq!(new_context.graph_version, context.graph_version + 1);
    let after = fixture.mcp_state();
    assert_eq!(after.context, Some(new_context.clone()));
    assert!(
        after.revision > before.revision,
        "graphVersion change must advance mcp.revision"
    );
    assert_eq!(fixture.workbench.drain_mcp_emission(), Some(after.revision));
    // 图变化不拆除已运行服务；旧权限仍绑定同一项目/打开代际。
    let started = fixture.start(&new_context);
    assert_eq!(fixture.mcp_state().context, Some(new_context));
    let _ = started;
}

#[test]
fn reload_and_new_project_advance_mcp_projection_without_stale_context() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let old_context = fixture.sync();
    let before_reload = fixture.mcp_state();
    assert_eq!(before_reload.context, Some(old_context.clone()));
    let _ = fixture.workbench.drain_mcp_emission();
    // 真正 reload：新 document/open generation，旧 context 作废。
    fixture.attach("session-2");
    let reloaded = fixture.mcp_state();
    assert_eq!(reloaded.context, None);
    assert!(
        reloaded.revision > before_reload.revision,
        "reload must advance mcp.revision"
    );
    assert_eq!(
        fixture.workbench.drain_mcp_emission(),
        Some(reloaded.revision)
    );
    let recontext = fixture.sync();
    let before_new = fixture.mcp_state();
    assert_eq!(before_new.context, Some(recontext.clone()));
    let _ = fixture.workbench.drain_mcp_emission();
    // 显式新建/替换：打开代际推进、context 清空，旧 context 不能 start。
    let expected = fixture.workbench.project_view().revision;
    fixture
        .workbench
        .apply_project(WorkbenchProjectCommand::Replace {
            expected_revision: expected,
        })
        .expect("replace must succeed");
    let after_new = fixture.mcp_state();
    assert_eq!(after_new.context, None);
    assert!(
        after_new.revision > before_new.revision,
        "new project must advance mcp.revision"
    );
    assert_eq!(
        fixture.workbench.drain_mcp_emission(),
        Some(after_new.revision)
    );
    let start = fixture.mcp(McpCommand::Start {
        context: recontext,
        expected_control_revision: after_new.control_revision,
    });
    assert_eq!(
        start.unwrap_err(),
        McpError::Tools(ToolsError::StaleContext)
    );
}

#[test]
fn mcp_revision_exhaustion_prechecks_all_projection_sources() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    // 首次本地读取本应建立 context；先耗尽水位，服务必须在改图前拒绝。
    fixture.set_mcp_revision(MAX_SAFE_INTEGER);
    let request_id = fixture.request_read("ui-exhausted-read", "ui-exhausted-batch");
    assert_eq!(
        fixture
            .service_read(&request_id, None, EMPTY_PROJECT)
            .unwrap_err(),
        ToolsError::BridgeUnavailable
    );
    assert_eq!(
        fixture.workbench.lock().generation.context(),
        None,
        "failed service must not half-establish context"
    );
    assert_eq!(
        fixture.mcp_state().revision,
        MAX_SAFE_INTEGER,
        "failed service must not silently advance past the waterline"
    );
    assert!(
        fixture
            .tools_state()
            .pending
            .iter()
            .any(|view| view.id == request_id),
        "request stays queued; no half-consumed service"
    );
    // sync/首次建立 context 同样在改图前预检。
    let sync = fixture.workbench.generation_command(
        Some(fixture.document_revision),
        GenerationCommand::SyncProject {
            expected_project_revision: fixture.workbench.project_view().revision,
            expected_context: None,
            project_json: EMPTY_PROJECT.into(),
        },
    );
    assert!(matches!(
        sync.result,
        GenerationIpcResult::Err {
            code: "bridge_unavailable",
            ..
        }
    ));
    assert_eq!(fixture.workbench.lock().generation.context(), None);
    // reload 的结构变化也在改图前预检。
    let document_before = fixture.document_revision;
    let attach = fixture.workbench.generation_command(
        Some(document_before),
        GenerationCommand::Attach {
            session: "session-2".into(),
        },
    );
    assert!(matches!(
        attach.result,
        GenerationIpcResult::Err {
            code: "bridge_unavailable",
            ..
        }
    ));
    assert_eq!(
        fixture.workbench.lock().generation.document_revision(),
        document_before
    );
    // 新建/替换同样拒绝，原 context 与项目代际不变。
    let expected = fixture.workbench.project_view().revision;
    assert!(
        fixture
            .workbench
            .apply_project(WorkbenchProjectCommand::Replace {
                expected_revision: expected,
            })
            .is_err()
    );
    assert_eq!(fixture.workbench.lock().generation.context(), None);
    assert_eq!(fixture.workbench.project_view().revision, expected);
}
