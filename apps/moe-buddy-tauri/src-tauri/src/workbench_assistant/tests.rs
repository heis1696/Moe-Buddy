//! W2c 内置助手定向回归：真实回环 HTTP 模型工具调用、共用工具服务围栏、
//! 未授权零请求、预览/协作、等待 applied、取消迟到、未知退出与来源变更。

use std::{
    io::{Read, Write},
    net::TcpListener,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use super::protocol::{
    AssistantCommand, AssistantDelivery, AssistantError, AssistantIpcResult, AssistantReply,
    AssistantRunStatus, AssistantState,
};
use crate::generation::catalog::{CatalogSource, project_catalog};
use crate::generation::protocol::{
    GenerationCommand, GenerationIpcResult, GenerationReply, GenerationState, MAX_SAFE_INTEGER,
    ProjectContext,
};
use crate::workbench::{WorkbenchProjectCommand, WorkbenchState};
use crate::workbench_tools::protocol::{
    ToolOrigin, ToolsCommand, ToolsIpcResult, ToolsReply, ToolsState,
};

const BASE_PROJECT: &str = r##"{"format":"moe-buddy-workbench-project","version":1,"name":"synthetic","viewport":{"x":0,"y":0,"k":1},"backgroundMode":"lines","nodes":[
{"id":"a","type":"text","title":"A","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"content":"old"}},
{"id":"r","type":"rule:character-action","title":"R","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"rule":{"anchor":{"mode":"feet","offsetX":0,"offsetY":0,"tolerancePx":4},"background":{"mode":"transparent","color":"#ffffff","tolerance":12},"grid":{"enabled":true,"columns":4,"rows":4,"phaseX":0,"phaseY":0},"padding":{"top":1,"right":1,"bottom":1,"left":1},"qc":{"anchor":true,"background":true,"grid":true,"size":true,"minWidth":1,"minHeight":1,"maxWidth":10,"maxHeight":10}}}}
],"connections":[]}"##;

/// 仅图内容变化（节点 metadata），用于验证图版本推进。
const CHANGED_PROJECT: &str = r##"{"format":"moe-buddy-workbench-project","version":1,"name":"synthetic","viewport":{"x":0,"y":0,"k":1},"backgroundMode":"lines","nodes":[
{"id":"a","type":"text","title":"A","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"content":"changed"}},
{"id":"r","type":"rule:character-action","title":"R","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"rule":{"anchor":{"mode":"feet","offsetX":0,"offsetY":0,"tolerancePx":4},"background":{"mode":"transparent","color":"#ffffff","tolerance":12},"grid":{"enabled":true,"columns":4,"rows":4,"phaseX":0,"phaseY":0},"padding":{"top":1,"right":1,"bottom":1,"left":1},"qc":{"anchor":true,"background":true,"grid":true,"size":true,"minWidth":1,"minHeight":1,"maxWidth":10,"maxHeight":10}}}}
],"connections":[]}"##;

/// 合成回环脚本：一条 HTTP 响应及其延迟。
struct Script {
    status: &'static str,
    body: String,
    delay: Duration,
}

struct Server {
    endpoint: String,
    requests: Arc<Mutex<Vec<serde_json::Value>>>,
    stop: Arc<AtomicBool>,
}

impl Server {
    fn start(mut scripts: Vec<Script>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&requests);
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = Arc::clone(&stop);
        thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(20);
            while !scripts.is_empty()
                && Instant::now() < deadline
                && !stopped.load(Ordering::Relaxed)
            {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream.set_nonblocking(false).unwrap();
                        let mut bytes = Vec::new();
                        let mut buffer = [0u8; 8192];
                        loop {
                            let count = match stream.read(&mut buffer) {
                                Ok(0) | Err(_) => break,
                                Ok(count) => count,
                            };
                            bytes.extend_from_slice(&buffer[..count]);
                            if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                                let length: usize = String::from_utf8_lossy(&bytes[..end])
                                    .lines()
                                    .find_map(|line| {
                                        line.to_ascii_lowercase()
                                            .strip_prefix("content-length: ")
                                            .and_then(|value| value.parse().ok())
                                    })
                                    .unwrap_or(0);
                                if bytes.len() >= end + 4 + length {
                                    if let Ok(value) =
                                        serde_json::from_slice(&bytes[end + 4..end + 4 + length])
                                    {
                                        recorded.lock().unwrap().push(value);
                                    }
                                    break;
                                }
                            }
                        }
                        let script = scripts.remove(0);
                        if !script.delay.is_zero() {
                            thread::sleep(script.delay);
                        }
                        let response = format!(
                            "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            script.status,
                            script.body.len(),
                            script.body
                        );
                        let _ = stream.write_all(response.as_bytes());
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            endpoint: format!("http://{address}/v1"),
            requests,
            stop,
        }
    }

    fn count(&self) -> usize {
        self.requests.lock().unwrap().len()
    }

    fn body(&self, index: usize) -> serde_json::Value {
        self.requests.lock().unwrap()[index].clone()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

fn text_reply(text: &str) -> Script {
    Script {
        status: "200 OK",
        body: serde_json::json!({"choices":[{"message":{"role":"assistant","content":text},"finish_reason":"stop"}]})
            .to_string(),
        delay: Duration::ZERO,
    }
}

fn tool_reply(calls: serde_json::Value) -> Script {
    Script {
        status: "200 OK",
        body: serde_json::json!({"choices":[{"message":{"role":"assistant","content":null,"tool_calls":calls},"finish_reason":"tool_calls"}]})
            .to_string(),
        delay: Duration::ZERO,
    }
}

fn edit_call(id: &str, batch: &str, context: &ProjectContext) -> serde_json::Value {
    serde_json::json!({
        "id": id,
        "type": "function",
        "function": {
            "name": "edit_graph",
            "arguments": serde_json::json!({
                "context": context,
                "batchId": batch,
                "patch": {"updateNodes":[{"id":"a","metadata":{"content":"assistant"}}]}
            }).to_string()
        }
    })
}

fn read_call(id: &str, batch: &str) -> serde_json::Value {
    serde_json::json!({
        "id": id,
        "type": "function",
        "function": {
            "name": "read_graph",
            "arguments": serde_json::json!({"context":null,"batchId":batch}).to_string()
        }
    })
}

struct Fixture {
    workbench: Arc<WorkbenchState>,
    document_revision: u64,
    catalog_generation: Mutex<u64>,
}

impl Fixture {
    fn new() -> Self {
        let mut fixture = Self {
            workbench: Arc::new(WorkbenchState::default()),
            document_revision: 1,
            catalog_generation: Mutex::new(0),
        };
        fixture.attach("assistant-session");
        fixture.sync(None, BASE_PROJECT);
        fixture
    }

    fn generation(&self, command: GenerationCommand) -> Result<GenerationReply, &'static str> {
        match self
            .workbench
            .generation_command(Some(self.document_revision), command)
            .result
        {
            GenerationIpcResult::Ok { reply, .. } => Ok(reply),
            GenerationIpcResult::Err { code, .. } => Err(code),
        }
    }

    fn attach(&mut self, session: &str) {
        let reply = self
            .generation(GenerationCommand::Attach {
                session: session.into(),
            })
            .expect("attach");
        self.document_revision = reply.state.document_revision;
    }

    fn sync(&self, expected: Option<ProjectContext>, project_json: &str) -> ProjectContext {
        self.generation(GenerationCommand::SyncProject {
            expected_project_revision: self.workbench.project_view().revision,
            expected_context: expected,
            project_json: project_json.to_owned(),
        })
        .expect("sync")
        .receipt
        .and_then(|receipt| receipt.context)
        .expect("sync context")
    }

    fn generation_state(&self) -> GenerationState {
        match self
            .workbench
            .generation_command(None, GenerationCommand::State)
            .result
        {
            GenerationIpcResult::Ok { reply, .. } => reply.state,
            _ => panic!("generation state"),
        }
    }

    fn context(&self) -> ProjectContext {
        self.generation_state().context.expect("context")
    }

    fn current_project(&self) -> String {
        self.generation(GenerationCommand::ReadProject {
            context: self.context(),
        })
        .expect("read project")
        .project
        .expect("project body")
        .project_json
    }

    fn configure(&self, endpoint: &str, key: Option<&str>) -> u64 {
        self.configure_presets(endpoint, key, &[("chat-preset", "synthetic-model")])
    }

    fn configure_presets(
        &self,
        endpoint: &str,
        key: Option<&str>,
        presets: &[(&str, &str)],
    ) -> u64 {
        let host_generation = {
            let mut generation = self.catalog_generation.lock().unwrap();
            *generation += 1;
            *generation
        };
        let source = CatalogSource {
            owner: "synthetic-buddy".into(),
            selection_generation: 1,
            host_generation,
        };
        let presets = presets
            .iter()
            .map(|(id, model)| moe_chat_app::PresetSnapshot {
                id: (*id).into(),
                label: (*id).into(),
                provider: "openai-compatible".into(),
                model: (*model).into(),
                endpoint: endpoint.into(),
            })
            .collect::<Vec<_>>();
        let catalog = project_catalog(source.clone(), &presets, key.is_some());
        self.workbench
            .generation_refresh_catalog(source, catalog, key.map(str::to_owned))
            .expect("catalog refresh");
        self.generation_state().catalog_revision
    }

    fn assistant(&self, command: AssistantCommand) -> Result<AssistantReply, &'static str> {
        let op = self
            .workbench
            .assistant_command(Some(self.document_revision), command);
        if let Some(spawn) = op.spawn {
            crate::workbench_assistant::dispatch_assistant(&self.workbench, spawn);
        }
        match op.result {
            AssistantIpcResult::Ok { reply, .. } => Ok(reply),
            AssistantIpcResult::Err { code, .. } => Err(code),
        }
    }

    fn assistant_state(&self) -> AssistantState {
        match self.assistant(AssistantCommand::State {}) {
            Ok(reply) => reply.state,
            Err(code) => panic!("assistant state refused: {code}"),
        }
    }

    fn authorize(&self) -> u64 {
        self.authorize_preset("chat-preset", "synthetic-model")
    }

    fn authorize_preset(&self, preset_id: &str, model: &str) -> u64 {
        let state = self.assistant_state();
        let reply = self
            .assistant(AssistantCommand::Authorize {
                context: state.context.clone().expect("context"),
                catalog_revision: state.catalog_revision,
                expected_binding_revision: state.binding_revision,
                preset_id: preset_id.into(),
                model: model.into(),
            })
            .expect("authorize");
        reply.state.binding_revision
    }

    fn submit_deferred(
        &self,
        request_id: &str,
        prompt: &str,
    ) -> (
        Result<AssistantReply, &'static str>,
        Option<crate::workbench_assistant::AssistantSpawn>,
    ) {
        let state = self.assistant_state();
        let op = self.workbench.assistant_command(
            Some(self.document_revision),
            AssistantCommand::Submit {
                context: state.context.clone().expect("context"),
                catalog_revision: state.catalog_revision,
                binding_revision: state.binding_revision,
                request_id: request_id.into(),
                prompt: prompt.into(),
            },
        );
        let spawn = op.spawn;
        match op.result {
            AssistantIpcResult::Ok { reply, .. } => (Ok(reply), spawn),
            AssistantIpcResult::Err { code, .. } => (Err(code), None),
        }
    }

    /// 用户批准默认预览：创建宿主 apply 批次，交给前端工具泵服务。
    fn approve_preview(&self, client_request_id: &str) -> Result<ToolsReply, &'static str> {
        let state = self.tools_state();
        let proposal = state
            .proposals
            .first()
            .cloned()
            .expect("retained preview proposal");
        self.tools(ToolsCommand::Approve {
            client_request_id: client_request_id.into(),
            proposal_id: proposal.id,
            context: proposal.context,
            expected_policy_revision: state.policy_revision,
        })
    }

    fn submit(&self, request_id: &str, prompt: &str) -> Result<AssistantReply, &'static str> {
        let state = self.assistant_state();
        self.assistant(AssistantCommand::Submit {
            context: state.context.clone().expect("context"),
            catalog_revision: state.catalog_revision,
            binding_revision: state.binding_revision,
            request_id: request_id.into(),
            prompt: prompt.into(),
        })
    }

    fn run(&self, run_id: &str) -> crate::workbench_assistant::protocol::AssistantRun {
        self.assistant_state()
            .runs
            .into_iter()
            .find(|run| run.id == run_id)
            .expect("run present")
    }

    fn tools(&self, command: ToolsCommand) -> Result<ToolsReply, &'static str> {
        match self
            .workbench
            .tools_command(Some(self.document_revision), command)
            .result
        {
            ToolsIpcResult::Ok { reply, .. } => Ok(reply),
            ToolsIpcResult::Err { code, .. } => Err(code),
        }
    }

    fn tools_state(&self) -> ToolsState {
        match self
            .workbench
            .tools_command(None, ToolsCommand::State {})
            .result
        {
            ToolsIpcResult::Ok { reply, .. } => reply.state,
            _ => panic!("tools state"),
        }
    }

    fn enable_collaboration(&self) {
        let state = self.tools_state();
        self.tools(ToolsCommand::SetCollaboration {
            context: state.context.clone().expect("context"),
            expected_policy_revision: state.policy_revision,
            allowed: true,
        })
        .expect("collaboration");
    }

    /// 模拟前端工具泵：只服务助手来源的排队请求，可选安装后确认。
    fn pump_tools(&self, acknowledge: bool) -> usize {
        let pending: Vec<_> = self
            .tools_state()
            .pending
            .into_iter()
            .filter(|request| request.origin == ToolOrigin::Assistant)
            .collect();
        let mut serviced = 0;
        for request in pending {
            let project = self.current_project();
            let context = self.context();
            let Ok(reply) = self.tools(ToolsCommand::Service {
                request_id: request.id.clone(),
                expected_project_revision: self.workbench.project_view().revision,
                expected_context: Some(context),
                project_json: project,
            }) else {
                continue;
            };
            serviced += 1;
            if acknowledge && let Some(project) = reply.project {
                let _ = self.tools(ToolsCommand::Acknowledge {
                    request_id: project.request_id,
                    context: project.context,
                });
            }
        }
        serviced
    }

    fn drive(
        &self,
        run_id: &str,
        acknowledge: bool,
        timeout: Duration,
    ) -> crate::workbench_assistant::protocol::AssistantRun {
        let deadline = Instant::now() + timeout;
        loop {
            self.pump_tools(acknowledge);
            let run = self.run(run_id);
            if run.status.terminal() && !run.resource_busy {
                return run;
            }
            assert!(Instant::now() < deadline, "assistant run did not settle");
            thread::sleep(Duration::from_millis(10));
        }
    }
}

fn active_run_id(reply: &AssistantReply) -> String {
    reply.receipt.as_ref().unwrap().run_id.clone().unwrap()
}

fn wait_for(condition: impl Fn() -> bool, timeout: Duration, what: &str) {
    let deadline = Instant::now() + timeout;
    while !condition() {
        assert!(Instant::now() < deadline, "{what} did not settle");
        thread::sleep(Duration::from_millis(10));
    }
}

/// 仅测试边界：把助手状态水位推到指定位置，复现封闭耗尽路径。
fn set_assistant_revision(fixture: &Fixture, revision: u64) {
    fixture
        .workbench
        .lock()
        .assistant
        .set_revision_for_test(revision);
}

#[test]
fn state_accepts_null_document_but_mutations_require_the_current_document() {
    let fixture = Fixture::new();
    let state = match fixture
        .workbench
        .assistant_command(None, AssistantCommand::State {})
        .result
    {
        AssistantIpcResult::Ok { reply, .. } => reply.state,
        AssistantIpcResult::Err { code, .. } => panic!("state refused: {code}"),
    };
    let submit = |document: Option<u64>| {
        fixture
            .workbench
            .assistant_command(
                document,
                AssistantCommand::Submit {
                    context: state.context.clone().expect("context"),
                    catalog_revision: state.catalog_revision,
                    binding_revision: state.binding_revision,
                    request_id: "req-document".into(),
                    prompt: "synthetic prompt".into(),
                },
            )
            .result
    };
    assert!(matches!(
        submit(None),
        AssistantIpcResult::Err {
            code: "invalid_command",
            ..
        }
    ));
    assert!(matches!(
        submit(Some(fixture.document_revision + 1)),
        AssistantIpcResult::Err {
            code: "stale_session",
            ..
        }
    ));
    assert!(matches!(
        submit(Some(fixture.document_revision)),
        AssistantIpcResult::Err {
            code: "transmission_denied",
            ..
        }
    ));
}

#[test]
fn unauthorized_submit_never_sends_http() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let fixture = Fixture::new();
    assert_eq!(
        fixture
            .submit("req-1", "synthetic prompt")
            .expect_err("unbound submit"),
        "transmission_denied"
    );
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
    assert!(fixture.assistant_state().runs.is_empty());
    assert_eq!(fixture.assistant_state().binding_revision, 1);
}

#[test]
fn preview_edit_goes_through_shared_queue_and_does_not_change_graph() {
    let placeholder = Server::start(Vec::new());
    let fixture = Fixture::new();
    fixture.configure(&placeholder.endpoint, Some("synthetic-key"));
    let context = fixture.context();
    let server = Server::start(vec![
        tool_reply(serde_json::json!([edit_call("c1", "b1", &context)])),
        text_reply("preview ready"),
    ]);
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let reply = fixture.submit("req-preview", "synthetic prompt").unwrap();
    let run_id = active_run_id(&reply);
    let run = fixture.drive(&run_id, false, Duration::from_secs(10));
    assert_eq!(run.status, AssistantRunStatus::Succeeded);
    assert_eq!(run.message.as_deref(), Some("preview ready"));
    assert!(run.source.is_some());
    let state = fixture.tools_state();
    assert_eq!(state.proposals.len(), 1);
    assert!(state.delivery.is_none());
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&fixture.current_project()).unwrap(),
        serde_json::from_str::<serde_json::Value>(BASE_PROJECT).unwrap()
    );
    assert_eq!(server.count(), 2);
    let tool_result = server.body(1)["messages"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    assert_eq!(tool_result["role"], serde_json::json!("tool"));
    let content = tool_result["content"].as_str().unwrap();
    assert!(content.contains("preview"));
    assert!(!content.contains("data:image"));
}

#[test]
fn repeated_runs_release_grants_and_use_fresh_prep_batches() {
    // 同一打开代际内连续 17 次运行：准备批次不得复用，来源能力必须逐个释放。
    let scripts = (0..17)
        .map(|index| text_reply(&format!("reply {index}")))
        .collect::<Vec<_>>();
    let server = Server::start(scripts);
    let fixture = Fixture::new();
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    for index in 0..17 {
        let reply = fixture
            .submit(&format!("req-{index}"), "synthetic prompt")
            .unwrap_or_else(|code| panic!("submit {index} refused: {code}"));
        let run_id = active_run_id(&reply);
        let run = fixture.drive(&run_id, false, Duration::from_secs(10));
        assert_eq!(run.status, AssistantRunStatus::Succeeded);
        assert_eq!(
            run.message.as_deref(),
            Some(format!("reply {index}").as_str())
        );
    }
    assert_eq!(server.count(), 17);
}

#[test]
fn cancel_terminates_unserved_tool_requests_without_http() {
    let server = Server::start(Vec::new());
    let fixture = Fixture::new();
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let reply = fixture
        .submit("req-cancel-queued", "synthetic prompt")
        .unwrap();
    let run_id = active_run_id(&reply);
    wait_for(
        || !fixture.tools_state().pending.is_empty(),
        Duration::from_secs(10),
        "preparation request",
    );
    let run = fixture.run(&run_id);
    fixture
        .assistant(AssistantCommand::Cancel {
            run_id: run_id.clone(),
            expected_run_revision: run.revision,
        })
        .expect("cancel");
    // 未服务请求被本地终结，worker 不再出站。
    wait_for(
        || fixture.tools_state().pending.is_empty(),
        Duration::from_secs(10),
        "pending cancellation",
    );
    let run = fixture.drive(&run_id, false, Duration::from_secs(10));
    assert_eq!(run.status, AssistantRunStatus::Cancelled);
    assert_eq!(server.count(), 0);
}

#[test]
fn collaboration_commit_waits_for_applied_before_model_continues() {
    let placeholder = Server::start(Vec::new());
    let fixture = Fixture::new();
    fixture.configure(&placeholder.endpoint, Some("synthetic-key"));
    let context = fixture.context();
    let server = Server::start(vec![
        tool_reply(serde_json::json!([edit_call("c1", "commit-1", &context)])),
        text_reply("commit complete"),
    ]);
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.enable_collaboration();
    fixture.authorize();
    let reply = fixture.submit("req-commit", "synthetic prompt").unwrap();
    let run_id = active_run_id(&reply);
    // 服务提交后等待 applied；此时不能继续下一段模型请求。
    wait_for(
        || {
            fixture.pump_tools(false);
            fixture.tools_state().delivery.is_some()
        },
        Duration::from_secs(10),
        "commit delivery",
    );
    thread::sleep(Duration::from_millis(150));
    let run = fixture.run(&run_id);
    assert_eq!(run.status, AssistantRunStatus::WaitingTools);
    assert!(run.resource_busy);
    assert_eq!(server.count(), 1);
    // 第二个 worker 被单 worker 规则拒绝。
    assert_eq!(
        fixture
            .submit("req-second", "another prompt")
            .expect_err("single worker"),
        "resource_busy"
    );
    let delivery = fixture.tools_state().delivery.expect("delivery");
    fixture
        .tools(ToolsCommand::Acknowledge {
            request_id: delivery.request_id,
            context: delivery.context,
        })
        .expect("acknowledge");
    let run = fixture.drive(&run_id, true, Duration::from_secs(10));
    assert_eq!(run.status, AssistantRunStatus::Succeeded);
    assert_eq!(run.message.as_deref(), Some("commit complete"));
    assert_eq!(server.count(), 2);
    assert!(fixture.current_project().contains("assistant"));
    let tool_result = server.body(1)["messages"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    assert!(tool_result["content"].as_str().unwrap().contains("applied"));
}

#[test]
fn cancel_during_http_discards_late_success_and_keeps_resource_until_worker_ends() {
    let server = Server::start(vec![Script {
        status: "200 OK",
        body: text_reply("late success").body,
        delay: Duration::from_millis(300),
    }]);
    let fixture = Fixture::new();
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let reply = fixture.submit("req-cancel", "synthetic prompt").unwrap();
    let run_id = active_run_id(&reply);
    // 先让准备读取完成并进入实际 HTTP 出站，再取消；迟到成功必须丢弃。
    wait_for(
        || {
            fixture.pump_tools(false);
            server.count() == 1
        },
        Duration::from_secs(5),
        "assistant outbound",
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let run = fixture.run(&run_id);
        match fixture.assistant(AssistantCommand::Cancel {
            run_id: run_id.clone(),
            expected_run_revision: run.revision,
        }) {
            Ok(_) => break,
            Err("stale_request") => {
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(5));
            }
            Err(code) => panic!("cancel refused: {code}"),
        }
    }
    assert_eq!(fixture.run(&run_id).status, AssistantRunStatus::Cancelled);
    assert!(fixture.run(&run_id).resource_busy);
    // worker 返回后的迟到成功不得写入正文，也不得撤销已取消状态。
    let run = fixture.drive(&run_id, true, Duration::from_secs(10));
    assert_eq!(run.status, AssistantRunStatus::Cancelled);
    assert!(run.message.is_none());
    assert_eq!(server.count(), 1);
    assert_eq!(fixture.tools_state().pending.len(), 0);
    assert!(fixture.tools_state().delivery.is_none());
}

#[test]
fn unknown_keeps_logical_attention_until_explicit_acknowledge() {
    let server = Server::start(vec![Script {
        status: "503 Service Unavailable",
        body: "synthetic-error".into(),
        delay: Duration::ZERO,
    }]);
    let fixture = Fixture::new();
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let reply = fixture.submit("req-unknown", "synthetic prompt").unwrap();
    let run_id = active_run_id(&reply);
    let run = fixture.drive(&run_id, false, Duration::from_secs(10));
    assert_eq!(run.status, AssistantRunStatus::Unknown);
    assert_eq!(run.code, Some("transport_unknown"));
    assert_eq!(run.delivery, AssistantDelivery::Unconfirmed);
    assert!(!run.acknowledged);
    assert!(fixture.assistant_state().exit_blocked);
    // 未确认未知阻止静默退出；不会自动重发，也不能被 cancel 洗成可静默退出的终态。
    assert!(fixture.workbench.gate_exit(1).is_err());
    assert_eq!(server.count(), 1);
    let stale = fixture.run(&run_id).revision;
    assert_eq!(
        fixture
            .assistant(AssistantCommand::Cancel {
                run_id: run_id.clone(),
                expected_run_revision: stale,
            })
            .expect_err("unknown cannot be cancelled"),
        "run_unavailable"
    );
    assert_eq!(fixture.run(&run_id).status, AssistantRunStatus::Unknown);
    assert_eq!(
        fixture
            .assistant(AssistantCommand::Acknowledge {
                run_id: run_id.clone(),
                expected_run_revision: stale - 1,
            })
            .expect_err("stale acknowledge"),
        "stale_request"
    );
    fixture
        .assistant(AssistantCommand::Acknowledge {
            run_id: run_id.clone(),
            expected_run_revision: stale,
        })
        .expect("acknowledge unknown");
    assert!(fixture.run(&run_id).acknowledged);
    assert!(!fixture.assistant_state().exit_blocked);
    assert!(fixture.workbench.gate_exit(1).is_ok());
    assert_eq!(server.count(), 1);
}

#[test]
fn source_revocation_stops_late_response_without_publishing() {
    let server = Server::start(vec![Script {
        status: "200 OK",
        body: text_reply("late success").body,
        delay: Duration::from_millis(400),
    }]);
    let fixture = Fixture::new();
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let reply = fixture.submit("req-source", "synthetic prompt").unwrap();
    let run_id = active_run_id(&reply);
    // 等实际 HTTP 出站已发生后再撤权，验证迟到响应不得发布。
    wait_for(
        || {
            fixture.pump_tools(false);
            server.count() == 1
        },
        Duration::from_secs(5),
        "assistant outbound",
    );
    let state = fixture.assistant_state();
    fixture
        .assistant(AssistantCommand::Revoke {
            context: state.context.clone().expect("context"),
            expected_binding_revision: state.binding_revision,
        })
        .expect("revoke");
    let run = fixture.drive(&run_id, false, Duration::from_secs(10));
    assert_eq!(run.status, AssistantRunStatus::Failed);
    assert_eq!(run.code, Some("source_changed"));
    assert!(run.message.is_none());
    assert!(fixture.assistant_state().binding.is_none());
    assert_eq!(server.count(), 1);
}

#[test]
fn model_and_tool_budgets_stop_before_unbounded_loop() {
    let mut scripts = Vec::new();
    for round in 0..2 {
        let calls = (0..4)
            .map(|index| read_call(&format!("c{round}-{index}"), &format!("b{round}-{index}")))
            .collect::<Vec<_>>();
        scripts.push(tool_reply(serde_json::json!(calls)));
    }
    let server = Server::start(scripts);
    let fixture = Fixture::new();
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let reply = fixture.submit("req-budget", "synthetic prompt").unwrap();
    let run_id = active_run_id(&reply);
    let run = fixture.drive(&run_id, false, Duration::from_secs(15));
    assert_eq!(run.status, AssistantRunStatus::Failed);
    assert_eq!(run.code, Some("limit_reached"));
    assert_eq!(server.count(), 2);
    // 累计 requestId 不重复：同 ID 重提被拒绝。
    assert_eq!(
        fixture
            .submit("req-budget", "synthetic prompt")
            .expect_err("duplicate request id"),
        "duplicate_request"
    );
}

#[test]
fn reload_invalidates_binding_and_old_binding_revision() {
    let placeholder = Server::start(Vec::new());
    let mut fixture = Fixture::new();
    let catalog_revision = fixture.configure(&placeholder.endpoint, Some("synthetic-key"));
    let binding_revision = fixture.authorize();
    // 真正 reload：新 document 代际作废旧绑定与旧能力。
    fixture.attach("assistant-session-2");
    fixture.sync(None, BASE_PROJECT);
    let state = fixture.assistant_state();
    assert!(state.binding.is_none());
    assert!(state.binding_revision > binding_revision);
    assert_eq!(state.catalog_revision, catalog_revision);
    assert_eq!(
        fixture
            .assistant(AssistantCommand::Submit {
                context: state.context.clone().expect("context"),
                catalog_revision: state.catalog_revision,
                binding_revision,
                request_id: "req-load-aba".into(),
                prompt: "synthetic prompt".into(),
            })
            .expect_err("old binding after reload"),
        "stale_binding"
    );
}

#[test]
fn catalog_change_invalidates_binding_and_rejects_stale_cas() {
    let placeholder = Server::start(Vec::new());
    let fixture = Fixture::new();
    let catalog_revision = fixture.configure(&placeholder.endpoint, Some("synthetic-key"));
    let binding_revision = fixture.authorize();
    fixture.configure(&placeholder.endpoint, None);
    let state = fixture.assistant_state();
    assert!(state.binding.is_none());
    assert!(state.binding_revision > binding_revision);
    assert!(state.catalog_revision > catalog_revision);
    assert_eq!(
        fixture
            .assistant(AssistantCommand::Authorize {
                context: state.context.clone().expect("context"),
                catalog_revision,
                expected_binding_revision: state.binding_revision,
                preset_id: "chat-preset".into(),
                model: "synthetic-model".into(),
            })
            .expect_err("stale catalog"),
        "stale_catalog"
    );
    // 缺少进程 Key 时即使目录/绑定 CAS 匹配也拒绝授权，零出站。
    assert_eq!(
        fixture
            .assistant(AssistantCommand::Authorize {
                context: state.context.clone().expect("context"),
                catalog_revision: state.catalog_revision,
                expected_binding_revision: state.binding_revision,
                preset_id: "chat-preset".into(),
                model: "synthetic-model".into(),
            })
            .expect_err("missing key"),
        "credential_unavailable"
    );
}

#[test]
fn debug_output_never_contains_prompt_key_or_endpoint_credentials() {
    let command = AssistantCommand::Submit {
        context: ProjectContext {
            project_id: "wp-1".into(),
            open_generation: 1,
            graph_version: 1,
        },
        catalog_revision: 2,
        binding_revision: 1,
        request_id: "req-secret".into(),
        prompt: "secret prompt".into(),
    };
    let debug = format!("{command:?}");
    assert!(!debug.contains("secret prompt"));
    assert!(!format!("{:?}", AssistantError::CredentialUnavailable).contains("key"));
}

#[test]
fn build_tool_call_rejects_stale_graph_version_without_pin_substitution() {
    let placeholder = Server::start(Vec::new());
    let fixture = Fixture::new();
    fixture.configure(&placeholder.endpoint, Some("synthetic-key"));
    let context = fixture.context();
    let stale = ProjectContext {
        graph_version: context.graph_version + 1,
        ..context.clone()
    };
    let server = Server::start(vec![
        tool_reply(serde_json::json!([edit_call(
            "c1",
            "stale-version",
            &stale
        )])),
        text_reply("must not reach the model"),
    ]);
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let reply = fixture
        .submit("req-stale-version", "synthetic prompt")
        .unwrap();
    let run_id = active_run_id(&reply);
    let run = fixture.drive(&run_id, false, Duration::from_secs(10));
    // 模型给出的 graphVersion 过期时必须在入队前拒绝，不能替换成当前 pin。
    assert_eq!(run.status, AssistantRunStatus::Failed);
    assert_eq!(run.code, Some("invalid_tool"));
    assert!(fixture.tools_state().proposals.is_empty());
    assert_eq!(server.count(), 1);
}

#[test]
fn default_preview_stays_applicable_after_answer_ends() {
    let placeholder = Server::start(Vec::new());
    let fixture = Fixture::new();
    fixture.configure(&placeholder.endpoint, Some("synthetic-key"));
    let context = fixture.context();
    let server = Server::start(vec![
        tool_reply(serde_json::json!([edit_call(
            "c1",
            "preview-after-end",
            &context
        )])),
        text_reply("preview ready"),
    ]);
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let reply = fixture
        .submit("req-preview-after-end", "synthetic prompt")
        .unwrap();
    let run_id = active_run_id(&reply);
    let run = fixture.drive(&run_id, false, Duration::from_secs(10));
    assert_eq!(run.status, AssistantRunStatus::Succeeded);
    assert_eq!(run.message.as_deref(), Some("preview ready"));
    let tools = fixture.tools_state();
    assert_eq!(tools.proposals.len(), 1);
    assert!(tools.delivery.is_none());
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&fixture.current_project()).unwrap(),
        serde_json::from_str::<serde_json::Value>(BASE_PROJECT).unwrap()
    );
    // 回答结束之后，用户仍应能应用默认预览；来源能力不能随运行结束一并撤销。
    fixture
        .approve_preview("approve-after-end")
        .expect("approve preview after answer ended");
    let serviced = fixture.pump_tools(true);
    assert_eq!(serviced, 1);
    assert!(fixture.tools_state().proposals.is_empty());
    assert!(fixture.current_project().contains("assistant"));
}

#[test]
fn run_binding_requires_exact_revision_across_aba_reauthorize() {
    let server = Server::start(vec![text_reply("must not be sent")]);
    let fixture = Fixture::new();
    fixture.configure_presets(
        &server.endpoint,
        Some("synthetic-key"),
        &[
            ("chat-preset", "synthetic-model"),
            ("chat-preset-b", "synthetic-model"),
        ],
    );
    fixture.authorize_preset("chat-preset", "synthetic-model");
    let (reply, spawn) = fixture.submit_deferred("req-aba", "synthetic prompt");
    let reply = reply.expect("submit");
    let run_id = active_run_id(&reply);
    let spawn = spawn.expect("spawn");
    // A→B→A：旧运行仍 admission_open，但绑定版本已经变化，必须封闭旧运行。
    fixture.authorize_preset("chat-preset-b", "synthetic-model");
    fixture.authorize_preset("chat-preset", "synthetic-model");
    crate::workbench_assistant::dispatch_assistant(&fixture.workbench, spawn);
    let run = fixture.drive(&run_id, false, Duration::from_secs(10));
    assert_eq!(run.status, AssistantRunStatus::Failed);
    assert_eq!(run.code, Some("source_changed"));
    assert_eq!(server.count(), 0);
}

#[test]
fn system_context_uses_read_synced_identity() {
    let server = Server::start(vec![text_reply("synced")]);
    let fixture = Fixture::new();
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let submitted = fixture.context();
    let (reply, spawn) = fixture.submit_deferred("req-system-sync", "synthetic prompt");
    let reply = reply.expect("submit");
    let run_id = active_run_id(&reply);
    let spawn = spawn.expect("spawn");
    // 运行真正启动前图已在别处同步：system context 必须取实际 read_graph 身份。
    fixture.sync(Some(submitted.clone()), CHANGED_PROJECT);
    let synced = fixture.context();
    assert_eq!(synced.graph_version, submitted.graph_version + 1);
    crate::workbench_assistant::dispatch_assistant(&fixture.workbench, spawn);
    let run = fixture.drive(&run_id, false, Duration::from_secs(10));
    assert_eq!(run.status, AssistantRunStatus::Succeeded);
    let system = server.body(0)["messages"][0]["content"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(system.contains(&format!("\"graphVersion\":{}", synced.graph_version)));
    assert!(!system.contains(&format!("\"graphVersion\":{}", submitted.graph_version)));
}

#[test]
fn tool_results_expose_current_graph_version_for_later_rounds() {
    let placeholder = Server::start(Vec::new());
    let fixture = Fixture::new();
    fixture.configure(&placeholder.endpoint, Some("synthetic-key"));
    let context = fixture.context();
    let advanced = ProjectContext {
        graph_version: context.graph_version + 1,
        ..context.clone()
    };
    let server = Server::start(vec![
        tool_reply(serde_json::json!([edit_call("c1", "commit-1", &context)])),
        tool_reply(serde_json::json!([edit_call("c2", "commit-2", &advanced)])),
        text_reply("done"),
    ]);
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.enable_collaboration();
    fixture.authorize();
    let reply = fixture
        .submit("req-graph-version", "synthetic prompt")
        .unwrap();
    let run_id = active_run_id(&reply);
    let run = fixture.drive(&run_id, true, Duration::from_secs(15));
    assert_eq!(run.status, AssistantRunStatus::Succeeded);
    assert_eq!(server.count(), 3);
    let tool_message = server.body(1)["messages"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    assert_eq!(tool_message["role"], serde_json::json!("tool"));
    let content = tool_message["content"].as_str().unwrap();
    assert!(content.contains(&format!("\"graphVersion\":{}", advanced.graph_version)));
    assert!(fixture.current_project().contains("assistant"));
}

#[test]
fn external_graph_advance_bumps_assistant_revision() {
    let fixture = Fixture::new();
    let before = fixture.assistant_state();
    let submitted = before.context.clone().expect("context");
    fixture.sync(Some(submitted.clone()), CHANGED_PROJECT);
    let after = fixture.assistant_state();
    // 图版本已变化，助手状态 revision 必须推进，不能同版异内容。
    assert_eq!(
        after.context.as_ref().map(|context| context.graph_version),
        Some(submitted.graph_version + 1)
    );
    assert!(after.revision > before.revision);
    // 同一图版本重复读取不再推进 revision。
    let again = fixture.assistant_state();
    assert_eq!(again.revision, after.revision);
}

#[test]
fn sent_http_evidence_survives_later_source_revocation() {
    let server = Server::start(vec![Script {
        status: "200 OK",
        body: text_reply("late success").body,
        delay: Duration::from_millis(400),
    }]);
    let fixture = Fixture::new();
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let reply = fixture
        .submit("req-sent-evidence", "synthetic prompt")
        .unwrap();
    let run_id = active_run_id(&reply);
    wait_for(
        || {
            fixture.pump_tools(false);
            server.count() == 1
        },
        Duration::from_secs(5),
        "assistant outbound",
    );
    let state = fixture.assistant_state();
    fixture
        .assistant(AssistantCommand::Revoke {
            context: state.context.clone().expect("context"),
            expected_binding_revision: state.binding_revision,
        })
        .expect("revoke");
    let run = fixture.drive(&run_id, false, Duration::from_secs(10));
    assert_eq!(run.status, AssistantRunStatus::Failed);
    assert_eq!(run.code, Some("source_changed"));
    assert!(run.message.is_none());
    // 后面本地撤权失败不能抹掉已经出站的传输证据。
    assert_eq!(run.delivery, AssistantDelivery::ResponseReceived);
    assert_eq!(server.count(), 1);
}

#[test]
fn cancel_receipt_updates_only_transport_evidence() {
    let server = Server::start(vec![Script {
        status: "200 OK",
        body: text_reply("late success").body,
        delay: Duration::from_millis(300),
    }]);
    let fixture = Fixture::new();
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let reply = fixture
        .submit("req-cancel-evidence", "synthetic prompt")
        .unwrap();
    let run_id = active_run_id(&reply);
    wait_for(
        || {
            fixture.pump_tools(false);
            server.count() == 1
        },
        Duration::from_secs(5),
        "assistant outbound",
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let run = fixture.run(&run_id);
        match fixture.assistant(AssistantCommand::Cancel {
            run_id: run_id.clone(),
            expected_run_revision: run.revision,
        }) {
            Ok(_) => break,
            Err("stale_request") => {
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(5));
            }
            Err(code) => panic!("cancel refused: {code}"),
        }
    }
    let run = fixture.drive(&run_id, true, Duration::from_secs(10));
    assert_eq!(run.status, AssistantRunStatus::Cancelled);
    // 迟到的回执只更新传输证据，不发布正文，也不改变取消状态。
    assert!(run.message.is_none());
    assert_eq!(run.delivery, AssistantDelivery::ResponseReceived);
    assert_eq!(server.count(), 1);
}

#[test]
fn revoke_after_default_preview_keeps_local_apply_and_stops_outbound() {
    let placeholder = Server::start(Vec::new());
    let fixture = Fixture::new();
    fixture.configure(&placeholder.endpoint, Some("synthetic-key"));
    let context = fixture.context();
    let server = Server::start(vec![
        tool_reply(serde_json::json!([edit_call(
            "c1",
            "revoke-preview",
            &context
        )])),
        text_reply("preview ready"),
    ]);
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let reply = fixture
        .submit("req-revoke-preview", "synthetic prompt")
        .unwrap();
    let run_id = active_run_id(&reply);
    let run = fixture.drive(&run_id, false, Duration::from_secs(10));
    assert_eq!(run.status, AssistantRunStatus::Succeeded);
    assert_eq!(fixture.tools_state().proposals.len(), 1);

    let state = fixture.assistant_state();
    fixture
        .assistant(AssistantCommand::Revoke {
            context: state.context.clone().expect("context"),
            expected_binding_revision: state.binding_revision,
        })
        .expect("revoke");
    let revoked = fixture.assistant_state();
    assert!(revoked.binding.is_none());
    // 撤权立即停止模型出站：新提交零请求。
    assert_eq!(
        fixture
            .submit("req-after-revoke", "another prompt")
            .expect_err("revoked submit"),
        "transmission_denied"
    );
    assert_eq!(server.count(), 2);
    // 已生成预览属于本地图应用资格，撤权后仍必须可批准并应用。
    fixture
        .approve_preview("approve-after-revoke")
        .expect("approve retained preview");
    assert_eq!(fixture.pump_tools(true), 1);
    assert!(fixture.tools_state().proposals.is_empty());
    assert!(fixture.current_project().contains("assistant"));
    // 应用完成后运行仍保持撤权后的来源失效状态，不会隐性恢复出站。
    assert!(fixture.assistant_state().binding.is_none());
    assert_eq!(
        fixture
            .submit("req-after-apply", "another prompt")
            .expect_err("still revoked"),
        "transmission_denied"
    );
    assert_eq!(server.count(), 2);
}

#[test]
fn project_switch_still_forbids_retained_preview_from_previous_source() {
    let placeholder = Server::start(Vec::new());
    let fixture = Fixture::new();
    fixture.configure(&placeholder.endpoint, Some("synthetic-key"));
    let context = fixture.context();
    let server = Server::start(vec![
        tool_reply(serde_json::json!([edit_call(
            "c1",
            "switch-preview",
            &context
        )])),
        text_reply("preview ready"),
    ]);
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let reply = fixture
        .submit("req-switch-preview", "synthetic prompt")
        .unwrap();
    let run_id = active_run_id(&reply);
    let run = fixture.drive(&run_id, false, Duration::from_secs(10));
    assert_eq!(run.status, AssistantRunStatus::Succeeded);
    let stale = fixture.tools_state().proposals[0].clone();
    // 先撤权保留本地应用资格，再换项目：旧来源与旧提案都必须失效。
    let state = fixture.assistant_state();
    fixture
        .assistant(AssistantCommand::Revoke {
            context: state.context.clone().expect("context"),
            expected_binding_revision: state.binding_revision,
        })
        .expect("revoke");
    fixture
        .workbench
        .apply_project(WorkbenchProjectCommand::Discard {
            expected_revision: fixture.workbench.project_view().revision,
        })
        .expect("discard project");
    assert!(fixture.tools_state().proposals.is_empty());
    assert!(fixture.generation_state().context.is_none());
    let tools = fixture.tools_state();
    // 旧提案 ID 不能借保留的 grant 在新项目复活。
    assert_eq!(
        fixture
            .tools(ToolsCommand::Approve {
                client_request_id: "stale-approve".into(),
                proposal_id: stale.id,
                context: stale.context.clone(),
                expected_policy_revision: tools.policy_revision,
            })
            .expect_err("old proposal after project switch"),
        "stale_request"
    );
    // 旧项目 context 也不能向新项目提交。
    let state = fixture.assistant_state();
    assert_eq!(
        fixture
            .assistant(AssistantCommand::Submit {
                context: stale.context,
                catalog_revision: state.catalog_revision,
                binding_revision: state.binding_revision,
                request_id: "req-old-project".into(),
                prompt: "synthetic prompt".into(),
            })
            .expect_err("old project context"),
        "stale_context"
    );
    assert_eq!(server.count(), 2);
}

#[test]
fn outbound_stops_before_sending_without_reserved_terminal_water_level() {
    let server = Server::start(vec![Script {
        status: "503 Service Unavailable",
        body: "synthetic-error".into(),
        delay: Duration::ZERO,
    }]);
    let fixture = Fixture::new();
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let (reply, spawn) = fixture.submit_deferred("req-water", "synthetic prompt");
    let reply = reply.expect("submit");
    let run_id = active_run_id(&reply);
    let spawn = spawn.expect("spawn");
    // 只剩足够若干中间推进、但不足“本轮 + 传输证据 + 终态收口”的水位：
    // 必须在实际出站前失败，而不是出站后才把 Unknown 写成 Failed。
    set_assistant_revision(&fixture, MAX_SAFE_INTEGER - 8);
    crate::workbench_assistant::dispatch_assistant(&fixture.workbench, spawn);
    let run = fixture.drive(&run_id, false, Duration::from_secs(10));
    assert_eq!(server.count(), 0);
    assert_eq!(run.status, AssistantRunStatus::Failed);
    assert!(!run.resource_busy);
}

#[test]
fn unknown_after_outbound_survives_exhausted_revision_and_blocks_exit() {
    let server = Server::start(vec![Script {
        status: "503 Service Unavailable",
        body: "synthetic-error".into(),
        delay: Duration::from_millis(250),
    }]);
    let fixture = Fixture::new();
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let reply = fixture
        .submit("req-exhausted-unknown", "synthetic prompt")
        .unwrap();
    let run_id = active_run_id(&reply);
    wait_for(
        || {
            fixture.pump_tools(false);
            server.count() == 1
        },
        Duration::from_secs(5),
        "assistant outbound",
    );
    // HTTP 已在途时水位耗尽：终态收口不能把未知改写成可静默退出的失败。
    set_assistant_revision(&fixture, MAX_SAFE_INTEGER);
    let run = fixture.drive(&run_id, false, Duration::from_secs(10));
    assert_eq!(run.status, AssistantRunStatus::Unknown);
    assert_eq!(run.code, Some("transport_unknown"));
    assert_eq!(run.delivery, AssistantDelivery::Unconfirmed);
    assert!(!run.resource_busy);
    assert!(!run.acknowledged);
    assert!(fixture.assistant_state().exit_blocked);
    assert!(fixture.workbench.gate_exit(1).is_err());
    // 物理票据仍由 worker 实际释放：四个活动槽全部可用，逻辑未知单独阻止退出。
    let context = fixture.context();
    let capability = fixture
        .workbench
        .authorize_tool_source(ToolOrigin::Assistant, Some(&context))
        .expect("capability");
    wait_for(
        || {
            let mut tickets = Vec::new();
            for _ in 0..4 {
                let Ok(ticket) = fixture.workbench.begin_tool_activity(&capability) else {
                    return false;
                };
                tickets.push(ticket);
            }
            tickets.len() == 4
        },
        Duration::from_secs(5),
        "physical activity release",
    );
    let tools = fixture.tools_state();
    assert!(tools.pending.is_empty());
    assert!(tools.delivery.is_none());
}

#[test]
fn malformed_response_body_is_recorded_as_received_response() {
    let server = Server::start(vec![Script {
        status: "200 OK",
        body: "{not-json".into(),
        delay: Duration::ZERO,
    }]);
    let fixture = Fixture::new();
    fixture.configure(&server.endpoint, Some("synthetic-key"));
    fixture.authorize();
    let reply = fixture
        .submit("req-malformed-body", "synthetic prompt")
        .unwrap();
    let run_id = active_run_id(&reply);
    let run = fixture.drive(&run_id, false, Duration::from_secs(10));
    // 已收到 HTTP 响应但正文坏包：业务结果未知，传输证据必须是 response_received。
    assert_eq!(run.status, AssistantRunStatus::Unknown);
    assert_eq!(run.code, Some("transport_unknown"));
    assert_eq!(run.delivery, AssistantDelivery::ResponseReceived);
    assert!(fixture.assistant_state().exit_blocked);
    assert_eq!(server.count(), 1);
}
