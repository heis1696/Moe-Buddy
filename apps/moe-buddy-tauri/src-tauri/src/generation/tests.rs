//! W2b 生成宿主定向回归：只用合成数据与回环 HTTP 服务，不访问真实存档/凭据。
//! 出站按生产路径驱动：受理 → 预检 → 共享传输（含视频 content 级联）→ 完成接纳。

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::Arc;

use super::catalog;
use super::core::{GenerationCompletion, MAX_TASKS};
use super::net::SpawnRequest;
use super::protocol::{
    ExplicitNull, GenerationCommand, GenerationError, GenerationIpcResult, GenerationProject,
    GenerationReply, GenerationResult, Position, ProjectContext, Purpose, TaskDelivery, TaskStatus,
};
use crate::workbench::{WorkbenchCommand, WorkbenchProjectCommand, WorkbenchState};
use moe_desktop_adapters::generation::{GenerationResponse, GenerationTransportError};

const EMPTY_PROJECT: &str = r#"{"format":"moe-buddy-workbench-project","version":1,"name":"synthetic","viewport":{"x":0,"y":0,"k":1},"backgroundMode":"lines","nodes":[],"connections":[]}"#;

fn review_fixture(endpoint: &str, purpose: Purpose) -> Fixture {
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, endpoint, Some("synthetic-key"));
    fixture.attach("review-session");
    fixture.sync_project(None, EMPTY_PROJECT);
    fixture
        .authorize(&fixture.context(), purpose, "synthetic-model")
        .unwrap();
    fixture
}

#[test]
fn review_media_completion_advances_the_published_revision() {
    let fixture = review_fixture("http://127.0.0.1:9/v1", Purpose::Image);
    let (_, spawn) = fixture.submit_image("review-media").unwrap();
    assert!(
        fixture
            .workbench
            .generation_preflight(&spawn.task_id, spawn.dispatch, true)
    );
    let before = fixture.current_state().revision;
    fixture
        .workbench
        .generation_complete(GenerationCompletion {
            task_id: spawn.task_id.clone(),
            dispatch: spawn.dispatch,
            outcome: Ok(GenerationResponse::Image {
                mime_type: "image/png",
                bytes: png_bytes(),
            }),
            not_started: false,
            accepted_video_state: None,
        })
        .unwrap();
    assert_eq!(fixture.task(&spawn.task_id).status, TaskStatus::Succeeded);
    assert!(
        fixture.current_state().revision > before,
        "a changed published state needs a new revision"
    );
}

#[test]
fn review_foreign_completion_cannot_release_an_active_resource() {
    let fixture = review_fixture("http://127.0.0.1:9/v1", Purpose::Image);
    let (_, spawn) = fixture.submit_image("review-owner").unwrap();
    fixture
        .workbench
        .generation_complete(GenerationCompletion {
            task_id: spawn.task_id.clone(),
            dispatch: spawn.dispatch + 99,
            outcome: Err(GenerationTransportError::Unknown),
            not_started: false,
            accepted_video_state: None,
        })
        .unwrap();
    assert!(fixture.task(&spawn.task_id).resource_busy);
    assert_eq!(fixture.current_state().active_resources, 1);
}

#[test]
fn review_post_rejection_is_a_confirmed_failure() {
    let (endpoint, server) = serve(vec![(403, vec![], Vec::new())]);
    let fixture = review_fixture(&endpoint, Purpose::Image);
    let (task_id, outcome) = fixture.submit_and_run("review-rejected", Purpose::Image);
    assert_eq!(server.join().unwrap().len(), 1);
    assert_eq!(outcome, Err(GenerationTransportError::Rejected));
    assert_eq!(fixture.task(&task_id).status, TaskStatus::Failed);
    assert_eq!(
        fixture.task(&task_id).delivery,
        TaskDelivery::ResponseReceived
    );
}

#[test]
fn review_completed_video_keeps_its_provider_id_when_content_is_unavailable() {
    let (endpoint, server) = serve(vec![
        (
            200,
            vec![],
            br#"{"id":"video-review","status":"completed"}"#.to_vec(),
        ),
        (404, vec![], Vec::new()),
    ]);
    let fixture = review_fixture(&endpoint, Purpose::Video);
    let (task_id, _) = fixture.submit_and_run("review-content", Purpose::Video);
    assert_eq!(server.join().unwrap().len(), 2);
    let task = fixture.task(&task_id);
    assert_eq!(task.status, TaskStatus::Unknown);
    assert!(
        task.can_refresh,
        "the accepted provider id must survive a content read error"
    );
    assert!(fixture.workbench.gate_exit(7).is_err());
}

#[test]
fn review_catalog_exposes_the_actual_generation_root() {
    let fixture = review_fixture("http://127.0.0.1:9/v1/chat/completions", Purpose::Image);
    let state = fixture.current_state();
    let entry = state
        .presets
        .iter()
        .find(|preset| preset.id == "my-model")
        .unwrap();
    assert_eq!(entry.endpoint, "http://127.0.0.1:9/v1");
}

#[test]
fn review_sync_requires_an_explicit_nullable_context() {
    let omitted = serde_json::json!({
        "type": "sync_project", "expectedProjectRevision": 1, "projectJson": EMPTY_PROJECT,
    });
    assert!(serde_json::from_value::<GenerationCommand>(omitted).is_err());
}

#[test]
fn review_generation_command_debug_does_not_expose_project_text() {
    let command = GenerationCommand::SyncProject {
        expected_project_revision: 1,
        expected_context: None,
        project_json: text_project("\"synthetic-private-graph-body\""),
    };
    assert!(!format!("{command:?}").contains("synthetic-private-graph-body"));
}

#[test]
fn review_unknown_cancel_closes_refresh_and_late_result_admission() {
    let (endpoint, server) = serve(vec![
        (
            200,
            vec![],
            br#"{"id":"video-stop","status":"queued"}"#.to_vec(),
        ),
        (500, vec![], Vec::new()),
    ]);
    let fixture = review_fixture(&endpoint, Purpose::Video);
    let (task_id, _) = fixture.submit_and_run("review-stop", Purpose::Video);
    let (_, refresh) = fixture.command_refresh(&task_id).unwrap();
    assert!(run_op(&fixture.workbench, refresh).is_err());
    assert_eq!(server.join().unwrap().len(), 2);
    assert_eq!(fixture.task(&task_id).status, TaskStatus::Unknown);
    let (_, late) = fixture.command_refresh(&task_id).unwrap();
    assert!(
        fixture
            .workbench
            .generation_preflight(&task_id, late.dispatch, false)
    );
    fixture
        .command(GenerationCommand::Cancel {
            task_id: task_id.clone(),
            expected_task_revision: fixture.task(&task_id).revision,
        })
        .unwrap();
    let cancelled = fixture.task(&task_id);
    assert_eq!(cancelled.status, TaskStatus::Unknown);
    assert!(!cancelled.can_refresh);
    assert!(cancelled.resource_busy);
    fixture
        .workbench
        .generation_complete(GenerationCompletion {
            task_id: task_id.clone(),
            dispatch: late.dispatch,
            outcome: Ok(GenerationResponse::VideoContent {
                mime_type: "video/webm",
                bytes: webm_bytes(),
            }),
            not_started: false,
            accepted_video_state: None,
        })
        .unwrap();
    assert_eq!(fixture.task(&task_id).status, TaskStatus::Unknown);
    assert!(!fixture.task(&task_id).result_available);
    assert!(matches!(
        fixture.command_refresh(&task_id),
        Err(GenerationError::TaskUnavailable)
    ));
    assert!(fixture.workbench.gate_exit(21).is_err());
}

#[test]
fn review_adoption_at_node_limit_keeps_the_project_and_result_unchanged() {
    let (endpoint, server) = serve(vec![(200, vec![], image_body(&png_bytes()))]);
    let fixture = review_fixture(&endpoint, Purpose::Image);
    let mut full: serde_json::Value = serde_json::from_str(&text_project("\"synthetic\"")).unwrap();
    let template = full["nodes"][0].clone();
    full["nodes"] = serde_json::Value::Array(
        (0..128)
            .map(|index| {
                let mut node = template.clone();
                node["id"] = format!("text-{index}").into();
                node
            })
            .collect(),
    );
    let full = full.to_string();
    crate::workbench::validate_project(&full).unwrap();
    fixture.sync_project(Some(fixture.context()), &full);
    let (task_id, _) = fixture.submit_and_run("review-full", Purpose::Image);
    server.join().unwrap();
    let before = fixture.current_state();
    let media_before = fixture.workbench.project_view();
    let outcome = fixture.command(GenerationCommand::AdoptResult {
        context: fixture.context(),
        task_id: task_id.clone(),
        expected_task_revision: fixture.task(&task_id).revision,
        natural_width: 1,
        natural_height: 1,
        position: Position { x: 0.0, y: 0.0 },
    });
    assert!(matches!(outcome, Err(GenerationError::CapacityExceeded)));
    assert_eq!(fixture.current_state(), before);
    assert_eq!(fixture.workbench.project_view(), media_before);
    assert!(fixture.task(&task_id).result_available);
    assert!(!fixture.task(&task_id).acknowledged);
}

fn text_project(content: &str) -> String {
    let node = format!(
        r#"{{"id":"text-1","type":"text","title":"fixture","position":{{"x":0,"y":0}},"width":10,"height":10,"metadata":{{"content":{content}}}}}"#
    );
    EMPTY_PROJECT.replace("\"nodes\":[]", &format!("\"nodes\":[{node}]"))
}

/// 快速拒绝回环：每个请求立即得到 500，用于账本容量测试的高速失败路径。
fn serve_rejecting() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        while let Ok((mut stream, _)) = listener.accept() {
            let _ = stream.write_all(
                b"HTTP/1.1 500 Test
Content-Length: 0
Connection: close

",
            );
        }
    });
    format!("http://{address}/v1")
}

/// 极简回环服务：逐个应答并捕获请求头；不发送任何真实模型内容。
type FixtureResponse = (u16, Vec<(String, String)>, Vec<u8>);

fn serve(responses: Vec<FixtureResponse>) -> (String, std::thread::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let handle = std::thread::spawn(move || {
        let mut heads = Vec::new();
        for (status, headers, body) in responses {
            let (mut stream, _) = listener.accept().unwrap();
            let mut bytes = Vec::new();
            let mut buffer = [0; 8192];
            loop {
                let count = stream.read(&mut buffer).unwrap();
                if count == 0 {
                    break;
                }
                bytes.extend_from_slice(&buffer[..count]);
                if String::from_utf8_lossy(&bytes).contains("\r\n\r\n") {
                    break;
                }
            }
            let mut response = format!(
                "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n",
                body.len()
            );
            for (name, value) in headers {
                response.push_str(&format!("{name}: {value}\r\n"));
            }
            response.push_str("\r\n");
            stream.write_all(response.as_bytes()).unwrap();
            stream.write_all(&body).unwrap();
            heads.push(String::from_utf8_lossy(&bytes).into_owned());
        }
        heads
    });
    (format!("http://{address}/v1"), handle)
}

fn png_bytes() -> Vec<u8> {
    b"\x89PNG\r\n\x1a\nsynthetic-image".to_vec()
}

fn webm_bytes() -> Vec<u8> {
    [0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3].to_vec()
}

fn image_body(bytes: &[u8]) -> Vec<u8> {
    format!(
        r#"{{"data":[{{"b64_json":"{}"}}]}}"#,
        super::net::encode_base64(bytes)
    )
    .into_bytes()
}

fn source(generation: u64) -> catalog::CatalogSource {
    catalog::CatalogSource {
        owner: "buddy-a".into(),
        selection_generation: 1,
        host_generation: generation,
    }
}

fn real_preset(endpoint: &str) -> moe_chat_app::PresetSnapshot {
    moe_chat_app::PresetSnapshot {
        id: "my-model".into(),
        label: "我的模型".into(),
        provider: "openai-compatible".into(),
        model: "synthetic-model".into(),
        endpoint: endpoint.into(),
    }
}

fn offline_preset() -> moe_chat_app::PresetSnapshot {
    moe_chat_app::PresetSnapshot {
        id: "offline-echo".into(),
        label: "离线验收·回声预设".into(),
        provider: "offline-fixture".into(),
        model: "offline-verifier-v1".into(),
        endpoint: "https://offline.invalid/v1".into(),
    }
}

struct Fixture {
    workbench: Arc<WorkbenchState>,
    document_revision: u64,
}

/// 按生产路径执行一次出站：预检 → 共享传输 → 完成接纳。
/// 返回结果分类（媒体字节不 Clone，分类足以断言）。
fn run_op(
    workbench: &Arc<WorkbenchState>,
    spawn: SpawnRequest,
) -> Result<&'static str, GenerationTransportError> {
    let completion =
        tauri::async_runtime::block_on(super::net::execute_outbound(workbench.clone(), spawn));
    let classification = match &completion.outcome {
        Ok(GenerationResponse::Image { .. }) => Ok("image"),
        Ok(GenerationResponse::VideoState { .. }) => Ok("video-state"),
        Ok(GenerationResponse::VideoContent { .. }) => Ok("video-content"),
        Err(error) => Err(*error),
    };
    workbench.generation_complete(completion).unwrap();
    classification
}

impl Fixture {
    fn new() -> Self {
        let workbench = Arc::new(WorkbenchState::default());
        Self {
            workbench,
            document_revision: 1,
        }
    }

    fn refresh_catalog(&self, generation: u64, endpoint: &str, key: Option<&str>) {
        let presets = if endpoint.is_empty() {
            vec![offline_preset()]
        } else {
            vec![offline_preset(), real_preset(endpoint)]
        };
        self.workbench
            .generation_refresh_catalog(
                source(generation),
                catalog::project_catalog(source(generation), &presets, key.is_some()),
                key.map(str::to_owned),
            )
            .unwrap();
    }

    fn command(&self, command: GenerationCommand) -> Result<GenerationReply, GenerationError> {
        self.command_with_revision(Some(self.document_revision), command)
    }

    fn command_with_revision(
        &self,
        document_revision: Option<u64>,
        command: GenerationCommand,
    ) -> Result<GenerationReply, GenerationError> {
        match self
            .workbench
            .generation_command(document_revision, command)
            .result
        {
            GenerationIpcResult::Ok { reply, .. } => Ok(reply),
            GenerationIpcResult::Err { code, .. } => Err(code_of(code)),
        }
    }

    fn attach(&mut self, session: &str) -> GenerationReply {
        let reply = self
            .command(GenerationCommand::Attach {
                session: session.to_owned(),
            })
            .unwrap_or_else(|error| panic!("attach must succeed: {error:?}"));
        self.document_revision = reply.state.document_revision;
        reply
    }

    fn sync_project(
        &self,
        expected: Option<ProjectContext>,
        project_json: &str,
    ) -> GenerationReply {
        self.command(GenerationCommand::SyncProject {
            expected_project_revision: self.workbench.project_view().revision,
            expected_context: expected,
            project_json: project_json.to_owned(),
        })
        .unwrap_or_else(|error| panic!("sync_project must succeed: {error:?}"))
    }

    fn authorize(
        &self,
        context: &ProjectContext,
        purpose: Purpose,
        model: &str,
    ) -> Result<GenerationReply, GenerationError> {
        let state = self.current_state();
        let expected_binding_revision = match purpose {
            Purpose::Image => state.binding_epochs.image,
            Purpose::Video => state.binding_epochs.video,
        };
        self.command(GenerationCommand::Authorize {
            context: context.clone(),
            catalog_revision: state.catalog_revision,
            expected_binding_revision,
            preset_id: "my-model".into(),
            purpose,
            model: model.to_owned(),
        })
    }

    fn current_state(&self) -> super::protocol::GenerationState {
        match self
            .workbench
            .generation_command(None, GenerationCommand::State)
            .result
        {
            GenerationIpcResult::Ok { reply, .. } => reply.state,
            _ => panic!("state must succeed"),
        }
    }

    fn context(&self) -> ProjectContext {
        self.current_state()
            .context
            .clone()
            .expect("context established")
    }

    fn binding_revision_of(&self, purpose: Purpose) -> u64 {
        self.current_state()
            .bindings
            .iter()
            .find(|binding| binding.purpose == purpose)
            .map(|binding| binding.binding_revision)
            .unwrap_or_default()
    }

    fn submit(
        &self,
        request_id: &str,
        purpose: Purpose,
        source_node_id: Option<&str>,
        prompt: &str,
        size: &str,
        seconds: Option<u8>,
    ) -> Result<(GenerationReply, SpawnRequest), GenerationError> {
        let context = self.context();
        let op = self.workbench.generation_command(
            Some(self.document_revision),
            GenerationCommand::Submit {
                context,
                binding_revision: self.binding_revision_of(purpose),
                request_id: request_id.to_owned(),
                purpose,
                source_node_id: ExplicitNull(source_node_id.map(str::to_owned)),
                prompt: prompt.to_owned(),
                size: size.to_owned(),
                seconds: ExplicitNull(seconds),
            },
        );
        match op.result {
            GenerationIpcResult::Ok { reply, .. } => Ok((reply, op.spawn.expect("submit spawns"))),
            GenerationIpcResult::Err { code, .. } => Err(code_of(code)),
        }
    }

    fn submit_image(
        &self,
        request_id: &str,
    ) -> Result<(GenerationReply, SpawnRequest), GenerationError> {
        self.submit(
            request_id,
            Purpose::Image,
            None,
            "synthetic prompt",
            "1024x1024",
            None,
        )
    }

    fn task(&self, task_id: &str) -> super::protocol::TaskView {
        self.current_state()
            .tasks
            .into_iter()
            .find(|task| task.id == task_id)
            .unwrap_or_else(|| panic!("task {task_id} missing"))
    }

    /// 受理提交并按生产路径执行出站。
    fn submit_and_run(
        &self,
        request_id: &str,
        purpose: Purpose,
    ) -> (String, Result<&'static str, GenerationTransportError>) {
        let (_, spawn) = self
            .submit_and_accept(request_id, purpose)
            .unwrap_or_else(|error| panic!("submit {request_id} refused: {error:?}"));
        let task_id = spawn.task_id.clone();
        let outcome = run_op(&self.workbench, spawn);
        (task_id, outcome)
    }

    fn submit_and_accept(
        &self,
        request_id: &str,
        purpose: Purpose,
    ) -> Result<(GenerationReply, SpawnRequest), GenerationError> {
        match purpose {
            Purpose::Image => self.submit_image(request_id),
            Purpose::Video => self.submit(
                request_id,
                Purpose::Video,
                None,
                "synthetic prompt",
                "1280x720",
                Some(8),
            ),
        }
    }
}

fn code_of(code: &str) -> GenerationError {
    match code {
        "invalid_command" => GenerationError::InvalidCommand,
        "bridge_unavailable" => GenerationError::BridgeUnavailable,
        "bridge_busy" => GenerationError::BridgeBusy,
        "stale_session" => GenerationError::StaleSession,
        "stale_context" => GenerationError::StaleContext,
        "stale_catalog" => GenerationError::StaleCatalog,
        "stale_binding" => GenerationError::StaleBinding,
        "stale_task" => GenerationError::StaleTask,
        "invalid_project" => GenerationError::InvalidProject,
        "invalid_parameters" => GenerationError::InvalidParameters,
        "unsupported_preset" => GenerationError::UnsupportedPreset,
        "credential_unavailable" => GenerationError::CredentialUnavailable,
        "transmission_denied" => GenerationError::TransmissionDenied,
        "capacity_exceeded" => GenerationError::CapacityExceeded,
        "duplicate_request" => GenerationError::DuplicateRequest,
        "task_unavailable" => GenerationError::TaskUnavailable,
        "result_unavailable" => GenerationError::ResultUnavailable,
        "resource_busy" => GenerationError::ResourceBusy,
        "exit_in_progress" => GenerationError::ExitInProgress,
        other => panic!("unknown code {other}"),
    }
}

fn delivery_code(delivery: TaskDelivery) -> &'static str {
    match delivery {
        TaskDelivery::NotSent => "not_sent",
        TaskDelivery::Unconfirmed => "unconfirmed",
        TaskDelivery::ResponseReceived => "response_received",
    }
}

/// 未授权 / 缺 Key：零出站请求；目录与绑定 CAS 逐层拒绝。
#[test]
fn unauthorized_and_missing_key_never_send_a_request() {
    let (endpoint, server) = serve(vec![]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, None);
    fixture.attach("session-1");
    let reply = fixture.sync_project(None, EMPTY_PROJECT);
    let context = reply.state.context.clone().unwrap();

    assert_eq!(
        fixture.authorize(&context, Purpose::Image, "synthetic-model"),
        Err(GenerationError::CredentialUnavailable)
    );

    fixture.refresh_catalog(2, &endpoint, Some("synthetic-key"));
    // 未授权提交 → stale_binding。
    assert_eq!(
        fixture.submit_image("req-1"),
        Err(GenerationError::StaleBinding)
    );
    // 目录修订过期 → stale_catalog（用旧目录修订 authorize）。
    let state = fixture.current_state();
    assert_eq!(
        fixture.command(GenerationCommand::Authorize {
            context: context.clone(),
            catalog_revision: state.catalog_revision - 1,
            expected_binding_revision: state.binding_epochs.image,
            preset_id: "my-model".into(),
            purpose: Purpose::Image,
            model: "synthetic-model".into(),
        }),
        Err(GenerationError::StaleCatalog)
    );
    // 绑定水位 CAS 不匹配 → stale_binding。
    assert_eq!(
        fixture.command(GenerationCommand::Authorize {
            context: context.clone(),
            catalog_revision: fixture.current_state().catalog_revision,
            expected_binding_revision: state.binding_epochs.image + 5,
            preset_id: "my-model".into(),
            purpose: Purpose::Image,
            model: "synthetic-model".into(),
        }),
        Err(GenerationError::StaleBinding)
    );
    assert!(server.join().unwrap().is_empty());
}

/// 授权/撤回交错与用途隔离：水位单调推进不重用。
#[test]
fn authorize_revoke_interleaving_and_purpose_isolation() {
    let (endpoint, server) = serve(vec![]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("synthetic-key"));
    fixture.attach("session-1");
    let reply = fixture.sync_project(None, EMPTY_PROJECT);
    let context = reply.state.context.clone().unwrap();

    let image_epoch = fixture.current_state().binding_epochs.image;
    let video_epoch = fixture.current_state().binding_epochs.video;
    fixture
        .authorize(&context, Purpose::Image, "synthetic-model")
        .unwrap();
    let state = fixture.current_state();
    assert_eq!(state.binding_epochs.image, image_epoch + 1);
    assert_eq!(state.binding_epochs.video, video_epoch);
    assert_eq!(state.bindings.len(), 1);
    assert!(state.bindings[0].transmission_allowed);
    assert_eq!(state.bindings[0].binding_revision, image_epoch + 1);

    // revoke 未授权的 video 用途同样推进水位（包括未授权时撤回）。
    fixture
        .command(GenerationCommand::Revoke {
            context: context.clone(),
            purpose: Purpose::Video,
            expected_binding_revision: video_epoch,
        })
        .unwrap();
    assert_eq!(
        fixture.current_state().binding_epochs.video,
        video_epoch + 1
    );
    // 旧水位的 video revoke 越不过新水位。
    assert_eq!(
        fixture.command(GenerationCommand::Revoke {
            context: context.clone(),
            purpose: Purpose::Video,
            expected_binding_revision: video_epoch,
        }),
        Err(GenerationError::StaleBinding)
    );

    // revoke image 后绑定清除、水位推进；旧水位 authorize 失败。
    fixture
        .command(GenerationCommand::Revoke {
            context: context.clone(),
            purpose: Purpose::Image,
            expected_binding_revision: image_epoch + 1,
        })
        .unwrap();
    let state = fixture.current_state();
    assert!(state.bindings.is_empty());
    assert_eq!(state.binding_epochs.image, image_epoch + 2);
    fixture
        .authorize(&context, Purpose::Image, "synthetic-model")
        .unwrap();
    assert!(server.join().unwrap().is_empty());
}

/// 配置 / Key / 伙伴 ABA：来源代际变化使旧授权失效，水位不复用。
#[test]
fn config_key_and_buddy_aba_invalidate_authorizations() {
    let (endpoint, server) = serve(vec![]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("key-a"));
    fixture.attach("session-1");
    let reply = fixture.sync_project(None, EMPTY_PROJECT);
    let context = reply.state.context.clone().unwrap();
    let initial_epoch = reply.state.binding_epochs.image;

    fixture
        .authorize(&context, Purpose::Image, "model-a")
        .unwrap();
    assert_eq!(
        fixture.current_state().binding_epochs.image,
        initial_epoch + 1
    );

    // Key 轮换：目录修订推进，绑定清除并推进水位，旧目录修订 CAS 失败。
    fixture.refresh_catalog(2, &endpoint, Some("key-b"));
    let state = fixture.current_state();
    assert!(state.bindings.is_empty());
    assert!(state.catalog_revision > 1);
    assert_eq!(state.binding_epochs.image, initial_epoch + 2);
    assert_eq!(
        fixture.command(GenerationCommand::Authorize {
            context: context.clone(),
            catalog_revision: 1,
            expected_binding_revision: state.binding_epochs.image,
            preset_id: "my-model".into(),
            purpose: Purpose::Image,
            model: "model-a".into(),
        }),
        Err(GenerationError::StaleCatalog)
    );

    // 回到 key-a（ABA）：水位继续单调，授权不复用。
    fixture.refresh_catalog(3, &endpoint, Some("key-a"));
    assert_eq!(
        fixture.current_state().binding_epochs.image,
        initial_epoch + 3
    );
    fixture
        .authorize(&context, Purpose::Image, "model-a")
        .unwrap();
    assert_eq!(
        fixture.current_state().binding_epochs.image,
        initial_epoch + 4
    );

    // 伙伴 A→B→A：宿主代际推进作废绑定并推进水位。
    fixture.refresh_catalog(4, &endpoint, Some("key-a"));
    let state = fixture.current_state();
    assert!(state.bindings.is_empty());
    assert_eq!(state.binding_epochs.image, initial_epoch + 5);
    assert!(server.join().unwrap().is_empty());
}

/// 换装载 / 换项目：attach 作废 context 与授权、保留任务；discard 同锁作废；
/// continue_editing 不换项目身份；迟到 attach 不得覆盖新 load。
#[test]
fn attach_and_project_reset_invalidate_context_while_preserving_tasks() {
    let (endpoint, server) = serve(vec![(200, vec![], image_body(&png_bytes()))]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("synthetic-key"));
    fixture.attach("session-1");
    let reply = fixture.sync_project(None, EMPTY_PROJECT);
    let old_context = reply.state.context.clone().unwrap();
    fixture
        .authorize(&old_context, Purpose::Image, "synthetic-model")
        .unwrap();

    let (task_id, outcome) = fixture.submit_and_run("req-1", Purpose::Image);
    assert_eq!(outcome, Ok("image"));
    assert_eq!(fixture.task(&task_id).status, TaskStatus::Succeeded);

    // 迟到 attach（旧 documentRevision）不得覆盖新 load。
    assert_eq!(
        fixture.command_with_revision(
            Some(fixture.document_revision - 1),
            GenerationCommand::Attach {
                session: "late-load".into()
            }
        ),
        Err(GenerationError::StaleSession)
    );
    fixture.attach("load-2");

    let state = fixture.current_state();
    assert!(state.context.is_none());
    assert!(state.bindings.is_empty());
    assert_eq!(state.tasks.len(), 1);
    assert_eq!(state.tasks[0].status, TaskStatus::Succeeded);
    assert_eq!(state.document_session.as_deref(), Some("load-2"));
    // 旧 context 上的 sync 被拒。
    assert_eq!(
        fixture.command(GenerationCommand::SyncProject {
            expected_project_revision: fixture.workbench.project_view().revision,
            expected_context: Some(old_context.clone()),
            project_json: EMPTY_PROJECT.into(),
        }),
        Err(GenerationError::StaleContext)
    );
    // 新装载建立新 context：新的 opaque id 与打开代际。
    let reply = fixture.sync_project(None, EMPTY_PROJECT);
    let new_context = reply.state.context.clone().unwrap();
    assert_ne!(new_context.project_id, old_context.project_id);
    assert!(new_context.open_generation > old_context.open_generation);
    // 旧任务结果不能进入新图（result 的 context 必须匹配任务来源）。
    assert_eq!(
        fixture.command(GenerationCommand::Result {
            context: new_context.clone(),
            task_id: task_id.clone(),
            expected_task_revision: fixture.task(&task_id).revision,
        }),
        Err(GenerationError::StaleContext)
    );

    // W2a discard 在同一锁内作废新 context 与授权并推进打开代际。
    fixture
        .workbench
        .apply_project(WorkbenchProjectCommand::Discard {
            expected_revision: fixture.workbench.project_view().revision,
        })
        .unwrap();
    let reply = fixture.sync_project(None, EMPTY_PROJECT);
    let third = reply.state.context.clone().unwrap();
    assert!(third.open_generation > new_context.open_generation);
    // 普通 continue_editing 不换项目身份；视口变化不推进图版本。
    fixture
        .workbench
        .apply_project(WorkbenchProjectCommand::ContinueEditing {
            expected_revision: fixture.workbench.project_view().revision,
        })
        .unwrap();
    let moved = EMPTY_PROJECT.replace(
        r#""viewport":{"x":0,"y":0,"k":1}"#,
        r#""viewport":{"x":12,"y":-3,"k":1.5}"#,
    );
    let reply = fixture.sync_project(Some(third.clone()), &moved);
    assert_eq!(
        reply.state.context.as_ref().unwrap().project_id,
        third.project_id
    );
    assert_eq!(
        reply.state.context.as_ref().unwrap().graph_version,
        third.graph_version
    );
    // 节点定义变化推进图版本。
    let reply = fixture.sync_project(Some(third.clone()), &text_project("\"changed\""));
    assert_eq!(
        reply.state.context.as_ref().unwrap().graph_version,
        third.graph_version + 1
    );
    assert_eq!(server.join().unwrap().len(), 1);
}

/// 重复提交：同项目/打开代际内同 requestId 只受理一次、只出站一次。
#[test]
fn duplicate_request_ids_never_send_twice() {
    let (endpoint, server) = serve(vec![(200, vec![], image_body(&png_bytes()))]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("synthetic-key"));
    fixture.attach("session-1");
    fixture.sync_project(None, EMPTY_PROJECT);
    fixture
        .authorize(&fixture.context(), Purpose::Image, "synthetic-model")
        .unwrap();

    let (first, spawn) = fixture.submit_image("dup-1").unwrap();
    let task_id = first.receipt.as_ref().unwrap().task_id.clone().unwrap();
    assert_eq!(
        first.receipt.as_ref().unwrap().request_id.as_deref(),
        Some("dup-1")
    );
    assert_eq!(
        first.receipt.as_ref().unwrap().context.as_ref(),
        Some(&fixture.context())
    );
    assert_eq!(
        fixture.submit_image("dup-1"),
        Err(GenerationError::DuplicateRequest)
    );
    let outcome = run_op(&fixture.workbench, spawn).unwrap();
    assert_eq!(outcome, "image");
    // 任务保留在账本中：同 id 依旧拒绝。
    assert_eq!(
        fixture.submit_image("dup-1"),
        Err(GenerationError::DuplicateRequest)
    );
    assert_eq!(server.join().unwrap().len(), 1);
    assert_eq!(fixture.task(&task_id).status, TaskStatus::Succeeded);
}

/// 图片取消 + 迟到成功：取消不被覆盖，结果丢弃，资源释放后退出放行。
#[test]
fn cancel_and_late_success_preserve_accurate_semantics() {
    let (endpoint, server) = serve(vec![(200, vec![], image_body(&png_bytes()))]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("synthetic-key"));
    fixture.attach("session-1");
    fixture.sync_project(None, EMPTY_PROJECT);
    fixture
        .authorize(&fixture.context(), Purpose::Image, "synthetic-model")
        .unwrap();

    let (reply, spawn) = fixture.submit_image("req-late").unwrap();
    let task_id = reply.receipt.as_ref().unwrap().task_id.clone().unwrap();
    let revision = fixture.task(&task_id).revision;

    // 在途物理资源阻止整应用退出并呈现提示。
    assert!(fixture.workbench.gate_exit(7).is_err());
    assert!(fixture.current_state().exit_blocked);

    // 用户取消：立即 cancelled；物理资源仍在途。
    fixture
        .command(GenerationCommand::Cancel {
            task_id: task_id.clone(),
            expected_task_revision: revision,
        })
        .unwrap();
    let task = fixture.task(&task_id);
    assert_eq!(task.status, TaskStatus::Cancelled);
    assert_eq!(task.code, Some("cancelled_locally"));
    assert!(task.resource_busy);
    assert!(fixture.workbench.final_exit_check().is_err());

    // 迟到成功不覆盖 cancelled：结果丢弃，资源释放。
    let outcome = tauri::async_runtime::block_on(moe_desktop_adapters::generation::request(
        spawn.operation.clone(),
        &spawn.input,
        &spawn.key,
    ))
    .unwrap();
    assert!(matches!(outcome, GenerationResponse::Image { .. }));
    fixture
        .workbench
        .generation_complete(GenerationCompletion {
            task_id: task_id.clone(),
            dispatch: spawn.dispatch,
            outcome: Ok(outcome),
            not_started: false,
            accepted_video_state: None,
        })
        .unwrap();
    let task = fixture.task(&task_id);
    assert_eq!(task.status, TaskStatus::Cancelled);
    assert!(!task.result_available);
    assert!(!task.resource_busy);
    // cancelled 且无其他阻塞：退出门可取得并终检通过。
    fixture.workbench.gate_exit(7).unwrap();
    assert!(!fixture.current_state().exit_blocked);
    assert!(fixture.workbench.final_exit_check().is_ok());
    server.join().unwrap();
}

/// 视频全链：排队/轮询/content；查询 4xx/5xx 只转 unknown 保留原 id；
/// unknown 不能被 cancel 变成可静默退出的 cancelled；成功结果须显式放弃。
#[test]
fn video_queue_refresh_content_and_query_failures_stay_unknown() {
    let webm = webm_bytes();
    let (endpoint, server) = serve(vec![
        (200, vec![], br#"{"id":"vid_1","status":"queued"}"#.to_vec()),
        (404, vec![], b"gone".to_vec()),
        (500, vec![], b"boom".to_vec()),
        (
            200,
            vec![],
            br#"{"id":"vid_1","status":"completed"}"#.to_vec(),
        ),
        (
            200,
            vec![("Content-Type".into(), "video/webm".into())],
            webm.clone(),
        ),
    ]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("synthetic-key"));
    fixture.attach("session-1");
    fixture.sync_project(None, EMPTY_PROJECT);
    fixture
        .authorize(&fixture.context(), Purpose::Video, "synthetic-model")
        .unwrap();

    // 提交：provider id 登记，可刷新。
    let (task_id, outcome) = fixture.submit_and_run("vid-1", Purpose::Video);
    assert!(
        matches!(outcome, Ok("video-state")),
        "queued submit should classify as video-state: {outcome:?}"
    );
    let task = fixture.task(&task_id);
    assert_eq!(task.status, TaskStatus::Running);
    assert!(task.can_refresh);
    assert_eq!(delivery_code(task.delivery), "response_received");

    // 4xx 查询：unknown，保留可刷新。
    let (_, spawn) = fixture
        .command_refresh(&task_id)
        .unwrap_or_else(|error| panic!("refresh refused: {error:?}"));
    let outcome = run_op(&fixture.workbench, spawn);
    assert!(outcome.is_err());
    let task = fixture.task(&task_id);
    assert_eq!(task.status, TaskStatus::Unknown);
    assert_eq!(task.code, Some("transport_unknown"));
    assert!(task.can_refresh);

    // 5xx：仍 unknown；退出被阻止。
    assert!(fixture.workbench.gate_exit(31).is_err());
    assert!(fixture.current_state().exit_blocked);
    let (_, spawn) = fixture
        .command_refresh(&task_id)
        .unwrap_or_else(|error| panic!("refresh refused: {error:?}"));
    assert!(run_op(&fixture.workbench, spawn).is_err());
    assert_eq!(fixture.task(&task_id).status, TaskStatus::Unknown);
    // 未取消的 unknown 允许用户显式查询；取消后的禁入另有完整回归。
    assert_eq!(fixture.task(&task_id).status, TaskStatus::Unknown);
    assert!(fixture.workbench.final_exit_check().is_err());

    // 显式再次查询：completed 后同源 content → succeeded（含未知恢复）。
    let (_, spawn) = fixture
        .command_refresh(&task_id)
        .unwrap_or_else(|error| panic!("refresh refused: {error:?}"));
    let outcome = run_op(&fixture.workbench, spawn).unwrap();
    assert_eq!(outcome, "video-content");
    let task = fixture.task(&task_id);
    assert_eq!(task.status, TaskStatus::Succeeded);
    assert!(task.result_available);

    // 未处置成功结果阻止退出；acknowledge 释放后放行。
    assert!(fixture.workbench.gate_exit(31).is_err());
    fixture
        .command(GenerationCommand::Acknowledge {
            task_id: task_id.clone(),
            expected_task_revision: fixture.task(&task_id).revision,
        })
        .unwrap();
    fixture.workbench.gate_exit(31).unwrap();
    assert!(!fixture.current_state().exit_blocked);
    assert!(fixture.workbench.final_exit_check().is_ok());
    let heads = server.join().unwrap();
    assert_eq!(heads.len(), 5);
    assert!(heads[0].starts_with("POST /v1/videos "));
    assert!(heads[1].starts_with("GET /v1/videos/vid_1 "));
    assert!(heads[2].starts_with("GET /v1/videos/vid_1 "));
    assert!(heads[3].starts_with("GET /v1/videos/vid_1 "));
    assert!(heads[4].starts_with("GET /v1/videos/vid_1/content"));
}

impl Fixture {
    fn command_refresh(
        &self,
        task_id: &str,
    ) -> Result<(GenerationReply, SpawnRequest), GenerationError> {
        let op = self.workbench.generation_command(
            Some(self.document_revision),
            GenerationCommand::Refresh {
                task_id: task_id.to_owned(),
                expected_task_revision: self.task(task_id).revision,
            },
        );
        match op.result {
            GenerationIpcResult::Ok { reply, .. } => Ok((reply, op.spawn.expect("refresh spawns"))),
            GenerationIpcResult::Err { code, .. } => Err(code_of(code)),
        }
    }
}

/// 采用前撤权：succeeded 结果不可再采用；一次原子入图推进图版本与 W2a 修订。
#[test]
fn adopt_requires_live_binding_and_inserts_one_atomic_node() {
    let (endpoint, server) = serve(vec![
        (200, vec![], image_body(&png_bytes())),
        (200, vec![], image_body(&png_bytes())),
    ]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("synthetic-key"));
    fixture.attach("session-1");
    fixture.sync_project(None, EMPTY_PROJECT);
    fixture
        .authorize(&fixture.context(), Purpose::Image, "synthetic-model")
        .unwrap();

    let (first_task, _) = fixture.submit_and_run("req-adopt", Purpose::Image);
    assert_eq!(fixture.task(&first_task).status, TaskStatus::Succeeded);
    let adopt = |fixture: &Fixture, task_id: &str| {
        fixture.workbench.generation_command(
            Some(fixture.document_revision),
            GenerationCommand::AdoptResult {
                context: fixture.context(),
                task_id: task_id.to_owned(),
                expected_task_revision: fixture.task(task_id).revision,
                natural_width: 32,
                natural_height: 16,
                position: Position { x: 10.0, y: -4.5 },
            },
        )
    };

    // 撤权后采用被拒（提交是采用的线性化点；此前撤权则拒绝）。
    let image_epoch = fixture.current_state().binding_epochs.image;
    fixture
        .command(GenerationCommand::Revoke {
            context: fixture.context(),
            purpose: Purpose::Image,
            expected_binding_revision: image_epoch,
        })
        .unwrap();
    let GenerationIpcResult::Err { code, .. } = adopt(&fixture, &first_task).result else {
        panic!("adopt without live binding must fail");
    };
    assert_eq!(code, "stale_binding");

    // 重新授权也不能复活旧任务：绑定修订不再匹配任务登记值。
    fixture
        .authorize(&fixture.context(), Purpose::Image, "synthetic-model")
        .unwrap();
    let GenerationIpcResult::Err { code, .. } = adopt(&fixture, &first_task).result else {
        panic!("re-auth cannot revive the old task");
    };
    assert_eq!(code, "stale_binding");

    // 全新任务走完整链路后原子入图。
    let (second_task, _) = fixture.submit_and_run("req-adopt-2", Purpose::Image);
    let project_revision_before = fixture.workbench.project_view().revision;
    let graph_version_before = fixture.context().graph_version;
    let GenerationIpcResult::Ok { reply, .. } = adopt(&fixture, &second_task).result else {
        panic!("live adopt must succeed");
    };
    let project = reply.project.as_ref().unwrap();
    let value: serde_json::Value = serde_json::from_str(&project.project_json).unwrap();
    let nodes = value["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 1);
    assert_eq!(nodes[0]["type"], "image");
    assert_eq!(nodes[0]["title"], "生成的图片");
    assert_eq!(nodes[0]["metadata"]["status"], "success");
    assert_eq!(nodes[0]["metadata"]["mimeType"], "image/png");
    assert_eq!(nodes[0]["metadata"]["bytes"], png_bytes().len() as f64);
    assert_eq!(nodes[0]["metadata"]["naturalWidth"], 32_f64);
    assert_eq!(nodes[0]["width"], 480_f64);
    assert_eq!(nodes[0]["height"], 240_f64);
    let new_context = reply.receipt.as_ref().unwrap().context.clone().unwrap();
    assert_eq!(new_context.graph_version, graph_version_before + 1);
    assert_eq!(
        fixture.workbench.project_view().revision,
        project_revision_before + 1
    );
    assert!(fixture.workbench.project_view().dirty);
    let task = fixture.task(&second_task);
    assert!(task.acknowledged);
    assert!(!task.result_available);
    // 一次入图后重复采用被拒：图版本已推进，旧任务来源与当前 context 不再一致。
    let GenerationIpcResult::Err { code, .. } = adopt(&fixture, &second_task).result else {
        panic!("second adopt must fail");
    };
    assert_eq!(code, "stale_context");
    server.join().unwrap();
}

/// read_project 恢复与来源节点规则：提示词必须等于节点文本；尺寸/时长越界拒绝。
#[test]
fn read_project_and_source_node_rules_are_enforced() {
    let (endpoint, server) = serve(vec![]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("synthetic-key"));
    fixture.attach("session-1");
    let reply = fixture.sync_project(None, &text_project("\"画一只猫\""));
    let context = reply.state.context.clone().unwrap();
    fixture
        .authorize(&context, Purpose::Image, "synthetic-model")
        .unwrap();
    fixture
        .authorize(&context, Purpose::Video, "synthetic-model")
        .unwrap();

    let op = fixture.workbench.generation_command(
        Some(fixture.document_revision),
        GenerationCommand::ReadProject {
            context: context.clone(),
        },
    );
    let GenerationIpcResult::Ok { reply, .. } = op.result else {
        panic!("read_project must succeed");
    };
    let project = reply.project.unwrap();
    assert_eq!(project.context, context);
    assert!(project.project_json.contains("画一只猫"));
    assert!(reply.receipt.is_none() || reply.receipt.is_none());

    // sourceNodeId 提示词不等于节点文本 → invalid_parameters。
    assert_eq!(
        fixture
            .submit(
                "node-1",
                Purpose::Image,
                Some("text-1"),
                "改成别的",
                "1024x1024",
                None
            )
            .map(|_| ()),
        Err(GenerationError::InvalidParameters)
    );
    // 图片用途带视频尺寸 → invalid_parameters。
    assert_eq!(
        fixture
            .submit("node-2", Purpose::Image, None, "画一只猫", "1280x720", None)
            .map(|_| ()),
        Err(GenerationError::InvalidParameters)
    );
    // 图片用途带 seconds → invalid_parameters。
    assert_eq!(
        fixture
            .submit(
                "node-3",
                Purpose::Image,
                None,
                "画一只猫",
                "1024x1024",
                Some(4)
            )
            .map(|_| ()),
        Err(GenerationError::InvalidParameters)
    );
    // 视频用途 seconds 越界 → invalid_parameters。
    assert_eq!(
        fixture
            .submit(
                "node-4",
                Purpose::Video,
                None,
                "画一只猫",
                "1280x720",
                Some(6)
            )
            .map(|_| ()),
        Err(GenerationError::InvalidParameters)
    );
    // 非文本节点引用 → invalid_parameters。
    let image_project = EMPTY_PROJECT.replace(
        "\"nodes\":[]",
        "\"nodes\":[{\"id\":\"pic-1\",\"type\":\"image\",\"title\":\"p\",\"position\":{\"x\":0,\"y\":0},\"width\":4,\"height\":4,\"metadata\":{\"content\":\"data:image/png;base64,iVBORw0KGgo=\",\"status\":\"idle\",\"naturalWidth\":1,\"naturalHeight\":1,\"bytes\":8,\"mimeType\":\"image/png\"}}]",
    );
    let reply = fixture.sync_project(Some(fixture.context()), &image_project);
    let _ = reply;
    assert_eq!(
        fixture
            .submit(
                "node-5",
                Purpose::Image,
                Some("pic-1"),
                "任意",
                "1024x1024",
                None
            )
            .map(|_| ()),
        Err(GenerationError::InvalidParameters)
    );
    server.join().unwrap();
}

/// 网络资源阻止退出：在途请求与未处置结果分别阻塞；获得退出门后变更拒绝。
#[test]
fn network_resources_block_exit_until_resolved() {
    let (endpoint, server) = serve(vec![(200, vec![], image_body(&png_bytes()))]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("synthetic-key"));
    fixture.attach("session-1");
    fixture.sync_project(None, EMPTY_PROJECT);
    fixture
        .authorize(&fixture.context(), Purpose::Image, "synthetic-model")
        .unwrap();

    let (reply, spawn) = fixture.submit_image("req-exit").unwrap();
    let task_id = reply.receipt.as_ref().unwrap().task_id.clone().unwrap();

    // 在途：初检阻止并聚焦退出提示。
    assert!(fixture.workbench.gate_exit(5).is_err());
    // 传输已应答、宿主未接纳前资源仍占用。
    let raw = tauri::async_runtime::block_on(moe_desktop_adapters::generation::request(
        spawn.operation.clone(),
        &spawn.input,
        &spawn.key,
    ))
    .unwrap();
    assert!(fixture.workbench.gate_exit(5).is_err());
    // 接纳成功：未处置结果继续阻止。
    fixture
        .workbench
        .generation_complete(GenerationCompletion {
            task_id: task_id.clone(),
            dispatch: spawn.dispatch,
            outcome: Ok(raw),
            not_started: false,
            accepted_video_state: None,
        })
        .unwrap();
    assert!(fixture.workbench.gate_exit(5).is_err());
    assert!(fixture.current_state().exit_blocked);
    // 放弃结果后可取得退出门；门内 submit/authorize/sync 全部拒绝。
    fixture
        .command(GenerationCommand::Acknowledge {
            task_id: task_id.clone(),
            expected_task_revision: fixture.task(&task_id).revision,
        })
        .unwrap();
    fixture.workbench.gate_exit(5).unwrap();
    assert!(!fixture.current_state().exit_blocked);
    assert_eq!(
        fixture.submit_image("after-gate"),
        Err(GenerationError::ExitInProgress)
    );
    assert_eq!(
        fixture.command(GenerationCommand::SyncProject {
            expected_project_revision: fixture.workbench.project_view().revision,
            expected_context: Some(fixture.context()),
            project_json: EMPTY_PROJECT.into(),
        }),
        Err(GenerationError::ExitInProgress)
    );
    // 取消与确认仍可用（不在拒绝列表）。
    assert!(
        fixture
            .command(GenerationCommand::Acknowledge {
                task_id: task_id.clone(),
                expected_task_revision: fixture.task(&task_id).revision,
            })
            .is_ok()
    );
    server.join().unwrap();
}

/// 任务与物理资源账本：64 任务上限、2 物理请求上限、not_started 证明未出站。
#[test]
fn task_and_resource_ledgers_are_bounded() {
    let endpoint = serve_rejecting();
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("synthetic-key"));
    fixture.attach("session-1");
    fixture.sync_project(None, EMPTY_PROJECT);
    fixture
        .authorize(&fixture.context(), Purpose::Image, "synthetic-model")
        .unwrap();

    // 物理请求上限：2 个在途后第 3 个提交被 resource_busy 拒绝。
    let mut spawns = Vec::new();
    for index in 0..2 {
        let (_, spawn) = fixture.submit_image(&format!("cap-{index}")).unwrap();
        spawns.push(spawn);
    }
    assert_eq!(
        fixture.submit_image("cap-overflow"),
        Err(GenerationError::ResourceBusy)
    );
    // 预检通过后按生产路径完成两个任务（回环无应答 → unknown，资源释放）。
    for spawn in spawns {
        let outcome = run_op(&fixture.workbench, spawn);
        assert!(outcome.is_err());
    }
    let state = fixture.current_state();
    assert_eq!(state.active_resources, 0);
    assert!(
        state
            .tasks
            .iter()
            .all(|task| task.status == TaskStatus::Unknown)
    );

    // not_started：线程未启动可证明 not_sent → failed/start_failed。
    let (reply, spawn) = fixture.submit_image("not-started").unwrap();
    assert!(reply.receipt.is_some());
    let (_, probe) = fixture.submit_image("probe").unwrap();
    assert_eq!(
        fixture.submit_image("should-be-busy"),
        Err(GenerationError::ResourceBusy)
    );
    let _ = run_op(&fixture.workbench, probe);
    fixture
        .workbench
        .generation_complete(GenerationCompletion {
            task_id: spawn.task_id.clone(),
            dispatch: spawn.dispatch,
            outcome: Err(GenerationTransportError::InvalidInput),
            not_started: true,
            accepted_video_state: None,
        })
        .unwrap();
    let task = fixture.task(&spawn.task_id);
    assert_eq!(task.status, TaskStatus::Failed);
    assert_eq!(task.code, Some("start_failed"));
    assert_eq!(delivery_code(task.delivery), "not_sent");

    // 继续提交直至任务上限：每个出站在无应答回环上快速失败并释放资源。
    for index in (fixture.current_state().tasks.len())..MAX_TASKS {
        let (_, spawn) = fixture
            .submit_image(&format!("cap2-{index}"))
            .unwrap_or_else(|error| panic!("task {index} must be accepted: {error:?}"));
        let _ = run_op(&fixture.workbench, spawn);
    }
    assert_eq!(
        fixture.submit_image("cap2-overflow"),
        Err(GenerationError::CapacityExceeded)
    );
}

/// 目录投影：离线夹具不可生成；已配置 HTTP 预设支持双用途且端点为解析根。
#[test]
fn catalog_projection_matches_freeze() {
    let (endpoint, server) = serve(vec![]);
    let fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, None);
    let state = fixture.current_state();
    assert_eq!(state.presets.len(), 2);
    let offline = state
        .presets
        .iter()
        .find(|preset| preset.id == "offline-echo")
        .unwrap();
    assert!(offline.supported_purposes.is_empty());
    let real = state
        .presets
        .iter()
        .find(|preset| preset.id == "my-model")
        .unwrap();
    assert_eq!(real.supported_purposes.len(), 2);
    assert!(!real.credential_available);
    assert!(state.bindings.is_empty());

    fixture.refresh_catalog(2, &endpoint, Some("synthetic-key"));
    let state = fixture.current_state();
    let generatable: Vec<_> = state
        .presets
        .iter()
        .filter(|preset| !preset.supported_purposes.is_empty())
        .collect();
    assert_eq!(generatable.len(), 1);
    assert_eq!(generatable[0].id, "my-model");
    assert_eq!(generatable[0].endpoint, endpoint);
    assert!(generatable[0].credential_available);
    assert_eq!(
        generatable[0].supported_purposes,
        vec![Purpose::Image, Purpose::Video]
    );
    assert!(state.catalog_revision > 1);
    // 凭据再次可用后同一目录来源不变（同代际刷新不推进修订）。
    let revision = fixture.current_state().catalog_revision;
    fixture.refresh_catalog(2, &endpoint, Some("synthetic-key"));
    assert_eq!(fixture.current_state().catalog_revision, revision);
    server.join().unwrap();
}

/// 异源完成不是真实资源 owner：不释放物理资源也不写状态；
/// 取消只失效接纳票据，物理所有权保留到真实回执才释放。
#[test]
fn mismatched_completions_only_release_resources() {
    let (endpoint, server) = serve(vec![]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("synthetic-key"));
    fixture.attach("session-1");
    fixture.sync_project(None, EMPTY_PROJECT);
    fixture
        .authorize(&fixture.context(), Purpose::Image, "synthetic-model")
        .unwrap();

    let (reply, spawn) = fixture.submit_image("req-race").unwrap();
    let task_id = reply.receipt.as_ref().unwrap().task_id.clone().unwrap();

    // 异源 dispatch 回执：资源仍被真实 owner 占用，状态不变，无出站。
    fixture
        .workbench
        .generation_complete(GenerationCompletion {
            task_id: task_id.clone(),
            dispatch: spawn.dispatch + 99,
            outcome: Ok(GenerationResponse::Image {
                mime_type: "image/png",
                bytes: png_bytes(),
            }),
            not_started: false,
            accepted_video_state: None,
        })
        .unwrap();
    let task = fixture.task(&task_id);
    assert_eq!(task.status, TaskStatus::Queued);
    assert!(
        task.resource_busy,
        "a foreign completion cannot release the live physical owner"
    );
    assert_eq!(fixture.current_state().active_resources, 1);

    // 取消只失效接纳票据；物理所有权与退出保护保留。
    fixture
        .command(GenerationCommand::Cancel {
            task_id: task_id.clone(),
            expected_task_revision: fixture.task(&task_id).revision,
        })
        .unwrap();
    assert_eq!(fixture.task(&task_id).status, TaskStatus::Cancelled);
    assert!(fixture.task(&task_id).resource_busy);
    assert!(fixture.workbench.final_exit_check().is_err());

    // 真实 owner 的迟到完成按其 dispatch 释放资源；结果丢弃，cancelled 不被覆盖。
    fixture
        .workbench
        .generation_complete(GenerationCompletion {
            task_id: task_id.clone(),
            dispatch: spawn.dispatch,
            outcome: Ok(GenerationResponse::Image {
                mime_type: "image/png",
                bytes: png_bytes(),
            }),
            not_started: false,
            accepted_video_state: None,
        })
        .unwrap();
    let task = fixture.task(&task_id);
    assert_eq!(task.status, TaskStatus::Cancelled);
    assert!(!task.resource_busy);
    assert!(!task.result_available);
    assert_eq!(fixture.current_state().active_resources, 0);
    // 资源释放后可取得退出门，终检通过。
    fixture.workbench.gate_exit(9).unwrap();
    assert!(fixture.workbench.final_exit_check().is_ok());
    assert!(server.join().unwrap().is_empty());
}

/// W2a 双稿与装载语义在生成接入后保持：attach 推进项目修订、旧稿保留。
#[test]
fn w2a_exit_and_load_semantics_survive_generation_integration() {
    let (endpoint, server) = serve(vec![]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, None);
    fixture.attach("session-1");
    fixture.sync_project(None, EMPTY_PROJECT);
    // 旧 Vue 稿 dirty 阻止退出，且生成侧不误报退出提示。
    fixture
        .workbench
        .apply(WorkbenchCommand::BeginEdit {
            expected_revision: fixture.workbench.view().revision,
        })
        .unwrap();
    assert!(fixture.workbench.gate_exit(3).is_err());
    assert!(fixture.workbench.view().dirty);
    assert!(!fixture.current_state().exit_blocked);
    // attach 推进 W2a 项目修订并作废旧保存票据，保留原 dirty。
    let project_revision = fixture.workbench.project_view().revision;
    fixture.attach("load-2");
    assert!(fixture.workbench.project_view().revision > project_revision);
    // 新装载建立 context 后 state 与 read_project 可用。
    fixture.sync_project(None, EMPTY_PROJECT);
    assert!(
        fixture
            .command(GenerationCommand::ReadProject {
                context: fixture.context()
            })
            .is_ok()
    );
    // 旧 documentRevision 上的命令全部失效。
    assert_eq!(
        fixture
            .command_with_revision(
                Some(1),
                GenerationCommand::ReadProject {
                    context: fixture.context()
                }
            )
            .map(|_| ()),
        Err(GenerationError::StaleSession)
    );
    server.join().unwrap();
}

/// 两阶段回环：捕获首个请求后挂起，等测试信号后再应答，用于级联前复验窗口。
fn serve_gated(
    body: Vec<u8>,
) -> (
    String,
    std::sync::mpsc::Receiver<()>,
    std::sync::mpsc::SyncSender<()>,
    std::thread::JoinHandle<Vec<String>>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let (captured_tx, captured_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::sync_channel(1);
    let handle = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut bytes = Vec::new();
        let mut buffer = [0; 8192];
        loop {
            let count = stream.read(&mut buffer).unwrap();
            if count == 0 {
                break;
            }
            bytes.extend_from_slice(&buffer[..count]);
            if String::from_utf8_lossy(&bytes).contains("\r\n\r\n") {
                break;
            }
        }
        let _ = captured_tx.send(());
        let _ = release_rx.recv();
        let head = String::from_utf8_lossy(&bytes).into_owned();
        let response = format!(
            "HTTP/1.1 200 Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(response.as_bytes()).unwrap();
        stream.write_all(&body).unwrap();
        vec![head]
    });
    (
        format!("http://{address}/v1"),
        captured_rx,
        release_tx,
        handle,
    )
}

/// 在后台线程按生产路径执行出站，回执经通道交回测试线程。
fn run_outbound_in_background(
    workbench: Arc<WorkbenchState>,
    spawn: SpawnRequest,
) -> std::sync::mpsc::Receiver<GenerationCompletion> {
    let (done, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let completion =
            tauri::async_runtime::block_on(super::net::execute_outbound(workbench, spawn));
        done.send(completion).unwrap();
    });
    receiver
}

/// 级联取 content 前在同一同步边界内复验撤权：不再向失效来源发起新出站；
/// 已受理 provider id 保留为阶段证据，任务按 unknown 保留关注保护。
#[test]
fn content_cascade_reverifies_revocation_before_fetching() {
    let (endpoint, captured, release, server) =
        serve_gated(br#"{"id":"vid_cascade","status":"completed"}"#.to_vec());
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("synthetic-key"));
    fixture.attach("session-1");
    fixture.sync_project(None, EMPTY_PROJECT);
    fixture
        .authorize(&fixture.context(), Purpose::Video, "synthetic-model")
        .unwrap();

    let (_, spawn) = fixture
        .submit_and_accept("vid-cascade", Purpose::Video)
        .unwrap();
    let task_id = spawn.task_id.clone();
    let receiver = run_outbound_in_background(fixture.workbench.clone(), spawn);
    captured
        .recv()
        .unwrap_or_else(|_| panic!("the gated server must capture the submit POST"));

    // POST 已出站、content 未发起：此刻撤权，级联必须停止。
    let video_epoch = fixture.current_state().binding_epochs.video;
    fixture
        .command(GenerationCommand::Revoke {
            context: fixture.context(),
            purpose: Purpose::Video,
            expected_binding_revision: video_epoch,
        })
        .unwrap();
    release.send(()).unwrap();
    let completion = receiver.recv().unwrap();
    assert!(
        matches!(
            completion.outcome,
            Ok(GenerationResponse::VideoState { .. })
        ),
        "the completed POST state is the final outcome when the cascade stops"
    );
    assert_eq!(
        completion.accepted_video_state.as_deref(),
        Some("vid_cascade")
    );
    assert!(fixture.workbench.generation_complete(completion).unwrap());
    let task = fixture.task(&task_id);
    assert_eq!(task.status, TaskStatus::Unknown);
    assert_eq!(task.code, Some("source_changed"));
    assert!(
        !task.can_refresh,
        "revocation retains evidence without granting another query"
    );
    assert!(!task.resource_busy);
    let heads = server.join().unwrap();
    assert_eq!(
        heads.len(),
        1,
        "content must not be fetched after revocation"
    );
    assert!(heads[0].starts_with("POST /v1/videos "));
}

/// 级联取 content 前在同一同步边界内复验取消：不向已取消任务发起新出站，
/// 真实回执仍释放物理资源，迟到结果不覆盖 cancelled。
#[test]
fn content_cascade_reverifies_cancellation_before_fetching() {
    let (endpoint, captured, release, server) =
        serve_gated(br#"{"id":"vid_cancel","status":"completed"}"#.to_vec());
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("synthetic-key"));
    fixture.attach("session-1");
    fixture.sync_project(None, EMPTY_PROJECT);
    fixture
        .authorize(&fixture.context(), Purpose::Video, "synthetic-model")
        .unwrap();

    let (_, spawn) = fixture
        .submit_and_accept("vid-cancel", Purpose::Video)
        .unwrap();
    let task_id = spawn.task_id.clone();
    let receiver = run_outbound_in_background(fixture.workbench.clone(), spawn);
    captured
        .recv()
        .unwrap_or_else(|_| panic!("the gated server must capture the submit POST"));

    fixture
        .command(GenerationCommand::Cancel {
            task_id: task_id.clone(),
            expected_task_revision: fixture.task(&task_id).revision,
        })
        .unwrap();
    release.send(()).unwrap();
    let completion = receiver.recv().unwrap();
    assert!(fixture.workbench.generation_complete(completion).unwrap());
    let task = fixture.task(&task_id);
    assert_eq!(task.status, TaskStatus::Cancelled);
    assert_eq!(task.code, Some("cancelled_locally"));
    assert!(!task.resource_busy);
    assert!(!task.result_available);
    assert_eq!(fixture.current_state().active_resources, 0);
    let heads = server.join().unwrap();
    assert_eq!(heads.len(), 1, "content must not be fetched after cancel");
}

/// attach/adopt_result 修改 W2a 项目状态后发布项目通知；其余生成命令不发布。
#[test]
fn generation_project_emission_follows_attach_and_adopt() {
    let (endpoint, server) = serve(vec![(200, vec![], image_body(&png_bytes()))]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("synthetic-key"));
    assert!(
        fixture
            .workbench
            .drain_generation_project_emission()
            .is_none()
    );
    fixture.attach("session-1");
    let emission = fixture
        .workbench
        .drain_generation_project_emission()
        .expect("attach advancing the W2a revision must notify the project");
    assert_eq!(emission.revision, fixture.workbench.project_view().revision);
    assert!(
        fixture
            .workbench
            .drain_generation_project_emission()
            .is_none()
    );

    fixture.sync_project(None, EMPTY_PROJECT);
    fixture
        .authorize(&fixture.context(), Purpose::Image, "synthetic-model")
        .unwrap();
    let (task_id, _) = fixture.submit_and_run("req-emit", Purpose::Image);
    assert_eq!(fixture.task(&task_id).status, TaskStatus::Succeeded);
    assert!(
        fixture
            .workbench
            .drain_generation_project_emission()
            .is_none()
    );

    let revision_before = fixture.workbench.project_view().revision;
    let GenerationIpcResult::Ok { .. } = fixture
        .workbench
        .generation_command(
            Some(fixture.document_revision),
            GenerationCommand::AdoptResult {
                context: fixture.context(),
                task_id: task_id.clone(),
                expected_task_revision: fixture.task(&task_id).revision,
                natural_width: 32,
                natural_height: 16,
                position: Position { x: 0.0, y: 0.0 },
            },
        )
        .result
    else {
        panic!("adopt must succeed");
    };
    let emission = fixture
        .workbench
        .drain_generation_project_emission()
        .expect("adopt_result must notify the W2a project");
    assert!(emission.dirty);
    assert_eq!(emission.revision, revision_before + 1);
    assert!(
        fixture
            .workbench
            .drain_generation_project_emission()
            .is_none()
    );
    server.join().unwrap();
}

/// 结果预算在出站前按用途预留；取消后未释放的物理资源继续占用预算；
/// 预算拒绝显式返回且不留下半授权（水位、任务账本、目录均不变）。
#[test]
fn result_budget_is_reserved_before_outbound_and_survives_cancel() {
    let (endpoint, server) = serve(vec![]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("synthetic-key"));
    fixture.attach("session-1");
    fixture.sync_project(None, EMPTY_PROJECT);
    fixture
        .authorize(&fixture.context(), Purpose::Video, "synthetic-model")
        .unwrap();

    // 两个视频占满 64 MiB 预算；第三个提交在出站前被 capacity_exceeded 拒绝。
    let (first, first_spawn) = fixture.submit_and_accept("vid-a", Purpose::Video).unwrap();
    let first_task = first.receipt.as_ref().unwrap().task_id.clone().unwrap();
    fixture.submit_and_accept("vid-b", Purpose::Video).unwrap();
    let epoch_before = fixture.current_state().binding_epochs.video;
    let tasks_before = fixture.current_state().tasks.len();
    assert_eq!(
        fixture.submit_and_accept("vid-c", Purpose::Video),
        Err(GenerationError::CapacityExceeded)
    );
    assert_eq!(fixture.current_state().binding_epochs.video, epoch_before);
    assert_eq!(fixture.current_state().tasks.len(), tasks_before);
    assert_eq!(fixture.current_state().active_resources, 2);

    // 取消只失效接纳票据：物理资源未回执前预算继续占用。
    fixture
        .command(GenerationCommand::Cancel {
            task_id: first_task.clone(),
            expected_task_revision: fixture.task(&first_task).revision,
        })
        .unwrap();
    assert_eq!(
        fixture.submit_and_accept("vid-d", Purpose::Video),
        Err(GenerationError::CapacityExceeded)
    );

    // 真实回执释放资源与预留后预算恢复，可继续受理。
    fixture
        .workbench
        .generation_complete(GenerationCompletion {
            task_id: first_task.clone(),
            dispatch: first_spawn.dispatch,
            outcome: Err(GenerationTransportError::Unknown),
            not_started: false,
            accepted_video_state: None,
        })
        .unwrap();
    assert!(fixture.submit_and_accept("vid-e", Purpose::Video).is_ok());
    assert!(server.join().unwrap().is_empty());
}

/// 配置 Published/Unknown 封闭路径按无凭据刷新目录：
/// 生成资格同步撤销，旧授权失效，缺 Key 拒绝且不沿用陈旧缓存 Key。
#[test]
fn closed_credential_refresh_revokes_generation_eligibility() {
    let (endpoint, server) = serve(vec![]);
    let mut fixture = Fixture::new();
    fixture.refresh_catalog(1, &endpoint, Some("key-a"));
    fixture.attach("session-1");
    fixture.sync_project(None, EMPTY_PROJECT);
    fixture
        .authorize(&fixture.context(), Purpose::Image, "model-a")
        .unwrap();
    assert!(fixture.binding_revision_of(Purpose::Image) > 0);

    // HostWorker 封闭路径（configure_model Published/Unknown 分支）调用的同一刷新。
    fixture.refresh_catalog(2, &endpoint, None);
    let state = fixture.current_state();
    assert!(
        state
            .presets
            .iter()
            .all(|preset| !preset.credential_available),
        "the closed path must project credentials as unavailable"
    );
    assert!(
        state.bindings.is_empty(),
        "closed paths revoke live authorizations"
    );
    assert_eq!(
        fixture.submit_image("req-closed"),
        Err(GenerationError::StaleBinding)
    );
    assert_eq!(
        fixture.authorize(&fixture.context(), Purpose::Image, "model-a"),
        Err(GenerationError::CredentialUnavailable)
    );
    server.join().unwrap();
}

/// 项目回包与媒体结果的 Debug 不暴露项目正文或媒体字节。
#[test]
fn generation_project_and_media_debug_are_redacted() {
    let context = ProjectContext {
        project_id: "wp-1".into(),
        open_generation: 1,
        graph_version: 1,
    };
    let project = GenerationProject {
        context: context.clone(),
        project_json: r#"{"secret":"synthetic-private-graph-body"}"#.into(),
    };
    assert!(!format!("{project:?}").contains("synthetic-private-graph-body"));
    let result = GenerationResult {
        task_id: "gtask-1".into(),
        source: context,
        purpose: Purpose::Image,
        mime_type: "image/png".into(),
        bytes: 4,
        data_url: "data:image/png;base64,c2VjcmV0LW1lZGlhLWJ5dGVz".into(),
    };
    let debug = format!("{result:?}");
    assert!(!debug.contains("c2VjcmV0LW1lZGlhLWJ5dGVz"));
    assert!(!debug.contains("data:image"));
}
