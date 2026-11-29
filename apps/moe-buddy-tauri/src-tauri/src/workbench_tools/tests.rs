//! W2c 图工具宿主定向回归：全部经 WorkbenchState 生产入口驱动，仅用合成项目数据。
//! 覆盖 stale 本地图、身份/策略 ABA、重复批次/批准、整批失败零半状态、
//! 交付未知/reload/ack 丢包、W2a/W2b 交付保护、退出初终检与计数器预算；
//! W2b 既有回归保持不变。

use std::sync::Arc;

use super::protocol::{
    EditArguments, ReadArguments, RejectCode, ToolCall, ToolOrigin, ToolOutputStatus,
    ToolRequestName, ToolsCommand, ToolsError, ToolsIpcResult, ToolsReply, ToolsState,
};
use crate::generation::net::SpawnRequest;
use crate::generation::protocol::{
    ExplicitNull, GenerationCommand, GenerationError, GenerationIpcResult, GenerationReply,
    GenerationState, Position, ProjectContext, Purpose,
};
use crate::workbench::{WorkbenchCommand, WorkbenchProjectCommand, WorkbenchState};
use moe_desktop_adapters::generation::GenerationResponse;

const BASE_PROJECT: &str = r##"{"format":"moe-buddy-workbench-project","version":1,"name":"synthetic","viewport":{"x":0,"y":0,"k":1},"backgroundMode":"lines","nodes":[
{"id":"a","type":"text","title":"A","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"content":"old"}},
{"id":"r","type":"rule:character-action","title":"R","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"rule":{"anchor":{"mode":"feet","offsetX":0,"offsetY":0,"tolerancePx":4},"background":{"mode":"transparent","color":"#ffffff","tolerance":12},"grid":{"enabled":true,"columns":4,"rows":4,"phaseX":0,"phaseY":0},"padding":{"top":1,"right":1,"bottom":1,"left":1},"qc":{"anchor":true,"background":true,"grid":true,"size":true,"minWidth":1,"minHeight":1,"maxWidth":10,"maxHeight":10}}}},
{"id":"m","type":"image","title":"M","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"content":"data:image/png;base64,iVBORw0KGgo=","naturalWidth":1,"naturalHeight":1,"bytes":8,"mimeType":"image/png"}}
],"connections":[{"id":"c","fromNodeId":"a","toNodeId":"r"}]}"##;

/// 本地实际编辑后的图稿：文本节点内容改变，节点/连线定义实际变化。
fn moved_project() -> String {
    BASE_PROJECT.replace("\"content\":\"old\"", "\"content\":\"moved\"")
}

fn edit_patch() -> serde_json::Value {
    serde_json::json!({"updateNodes":[{"id":"a","metadata":{"content":"new"}}]})
}

/// serde_json 序列化按键排序；提交候选与手写基线按 Value 语义比较。
fn value_of(text: &str) -> serde_json::Value {
    serde_json::from_str(text).expect("project json")
}

fn expected_committed() -> serde_json::Value {
    let mut expected = value_of(BASE_PROJECT);
    expected["nodes"][0]["metadata"]["content"] = serde_json::json!("new");
    expected
}

fn read_call(batch: &str, context: Option<ProjectContext>) -> ToolCall {
    ToolCall::ReadGraph {
        arguments: ReadArguments {
            context,
            batch_id: batch.into(),
        },
    }
}

fn list_call(batch: &str) -> ToolCall {
    ToolCall::ListNodeTypes {
        arguments: ReadArguments {
            context: None,
            batch_id: batch.into(),
        },
    }
}

fn edit_call(batch: &str, context: ProjectContext, patch: serde_json::Value) -> ToolCall {
    ToolCall::EditGraph {
        arguments: EditArguments {
            context,
            batch_id: batch.into(),
            patch,
        },
    }
}

fn validate_call(batch: &str, context: ProjectContext, patch: serde_json::Value) -> ToolCall {
    ToolCall::ValidatePatch {
        arguments: EditArguments {
            context,
            batch_id: batch.into(),
            patch,
        },
    }
}

fn tools_code(code: &str) -> ToolsError {
    match code {
        "invalid_command" => ToolsError::InvalidCommand,
        "invalid_reply" => ToolsError::InvalidReply,
        "bridge_unavailable" => ToolsError::BridgeUnavailable,
        "bridge_busy" => ToolsError::BridgeBusy,
        "stale_session" => ToolsError::StaleSession,
        "unknown_result" => ToolsError::UnknownResult,
        "request_timeout" => ToolsError::RequestTimeout,
        "stale_context" => ToolsError::StaleContext,
        "stale_request" => ToolsError::StaleRequest,
        "stale_policy" => ToolsError::StalePolicy,
        "invalid_project" => ToolsError::InvalidProject,
        "invalid_patch" => ToolsError::InvalidPatch,
        "capacity_exceeded" => ToolsError::CapacityExceeded,
        "duplicate_request" => ToolsError::DuplicateRequest,
        "duplicate_batch" => ToolsError::DuplicateBatch,
        "editor_unavailable" => ToolsError::EditorUnavailable,
        "collaboration_denied" => ToolsError::CollaborationDenied,
        "recovery_required" => ToolsError::RecoveryRequired,
        "exit_in_progress" => ToolsError::ExitInProgress,
        other => panic!("unknown tools code {other}"),
    }
}

fn generation_code(code: &str) -> GenerationError {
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
        other => panic!("unknown generation code {other}"),
    }
}

/// 图片回环：逐个应答指定次数的内嵌合成 PNG；不发送任何真实模型内容。
fn serve_images(count: usize) -> String {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for _ in 0..count {
            let Ok((mut stream, _)) = listener.accept() else {
                break;
            };
            let mut buffer = [0; 8192];
            let _ = stream.read(&mut buffer).unwrap();
            let body = format!(
                r#"{{"data":[{{"b64_json":"{}"}}]}}"#,
                crate::generation::net::encode_base64(b"\x89PNG\r\n\x1a\nsynthetic".as_ref())
            );
            let response = format!(
                "HTTP/1.1 200 Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).unwrap();
        }
    });
    format!("http://{address}/v1")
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

    fn generation(&self, command: GenerationCommand) -> Result<GenerationReply, GenerationError> {
        match self
            .workbench
            .generation_command(Some(self.document_revision), command)
            .result
        {
            GenerationIpcResult::Ok { reply, .. } => Ok(reply),
            GenerationIpcResult::Err { code, .. } => Err(generation_code(code)),
        }
    }

    fn attach(&mut self, session: &str) {
        let reply = self
            .generation(GenerationCommand::Attach {
                session: session.into(),
            })
            .expect("attach must succeed");
        self.document_revision = reply.state.document_revision;
    }

    /// 经 W2b sync_project 建立或同步 context；返回操作后的 context。
    fn sync(&self, expected: Option<ProjectContext>, project_json: &str) -> ProjectContext {
        let reply = self
            .generation(GenerationCommand::SyncProject {
                expected_project_revision: self.workbench.project_view().revision,
                expected_context: expected,
                project_json: project_json.to_owned(),
            })
            .expect("sync must succeed");
        reply
            .receipt
            .expect("sync receipt")
            .context
            .expect("sync context")
    }

    fn tools(&self, command: ToolsCommand) -> Result<ToolsReply, ToolsError> {
        self.tools_with_revision(Some(self.document_revision), command)
    }

    fn tools_with_revision(
        &self,
        document_revision: Option<u64>,
        command: ToolsCommand,
    ) -> Result<ToolsReply, ToolsError> {
        match self
            .workbench
            .tools_command(document_revision, command)
            .result
        {
            ToolsIpcResult::Ok { reply, .. } => Ok(reply),
            ToolsIpcResult::Err { code, .. } => Err(tools_code(code)),
        }
    }

    fn tools_state(&self) -> ToolsState {
        self.tools_with_revision(None, ToolsCommand::State {})
            .expect("state must succeed")
            .state
    }

    fn generation_state(&self) -> GenerationState {
        match self
            .workbench
            .generation_command(None, GenerationCommand::State)
            .result
        {
            GenerationIpcResult::Ok { reply, .. } => reply.state,
            _ => panic!("generation state must succeed"),
        }
    }

    fn context(&self) -> ProjectContext {
        self.generation_state()
            .context
            .expect("context established")
    }

    /// 宿主当前受信图快照（经 W2b read_project 投影）。
    fn current_project(&self) -> String {
        let reply = self
            .generation(GenerationCommand::ReadProject {
                context: self.context(),
            })
            .expect("read project must succeed");
        reply.project.expect("read project body").project_json
    }

    fn request(&self, client: &str, call: ToolCall) -> Result<String, ToolsError> {
        let reply = self.tools(ToolsCommand::Request {
            client_request_id: client.into(),
            call,
        })?;
        Ok(reply
            .receipt
            .expect("request receipt")
            .request_id
            .expect("request id"))
    }

    fn service(
        &self,
        request_id: &str,
        expected_context: Option<ProjectContext>,
        project_json: &str,
    ) -> Result<ToolsReply, ToolsError> {
        self.tools(ToolsCommand::Service {
            request_id: request_id.into(),
            expected_project_revision: self.workbench.project_view().revision,
            expected_context,
            project_json: project_json.to_owned(),
        })
    }

    /// 冻结当前实际图并服务一个请求；返回 (最新输出, 回包)。
    fn service_current(
        &self,
        request_id: &str,
        context: &ProjectContext,
    ) -> Result<ToolsReply, ToolsError> {
        let json = self.current_project();
        self.service(request_id, Some(context.clone()), &json)
    }

    fn enable_collaboration(&self) -> u64 {
        let state = self.tools_state();
        let reply = self
            .tools(ToolsCommand::SetCollaboration {
                context: state.context.clone().expect("context"),
                expected_policy_revision: state.policy_revision,
                allowed: true,
            })
            .expect("set_collaboration must succeed");
        reply.state.policy_revision
    }

    /// 直接提交一笔编辑（协作开启），返回 (提交前项目, 提交后 context)。
    fn commit_edit(&self, batch: &str) -> (String, ProjectContext) {
        let context = self.context();
        let request_id = self
            .request(
                &format!("client-{batch}"),
                edit_call(batch, context.clone(), edit_patch()),
            )
            .expect("enqueue must succeed");
        let reply = self
            .service_current(&request_id, &context)
            .expect("service must succeed");
        assert_eq!(
            reply.state.outputs.last().expect("output").status,
            ToolOutputStatus::Committed
        );
        let project = reply.project.expect("committed project");
        (project.before_project_json, project.context)
    }

    fn submit_image(&self, request_id: &str) -> SpawnRequest {
        let context = self.context();
        let binding_revision = self.generation_state().binding_epochs.image;
        let op = self.workbench.generation_command(
            Some(self.document_revision),
            GenerationCommand::Submit {
                context,
                binding_revision,
                request_id: request_id.into(),
                purpose: Purpose::Image,
                source_node_id: ExplicitNull(None),
                prompt: "synthetic".into(),
                size: "1024x1024".into(),
                seconds: ExplicitNull(None),
            },
        );
        match op.result {
            GenerationIpcResult::Ok { .. } => op.spawn.expect("submit spawns"),
            GenerationIpcResult::Err { code, .. } => panic!("submit refused: {code}"),
        }
    }

    /// 按生产路径执行一次出站：预检 → 共享传输 → 完成接纳。
    fn run_outbound(&self, spawn: SpawnRequest) {
        // execute_outbound 内部完成预检 → 传输 → 完成接纳的生产链。
        let completion = tauri::async_runtime::block_on(crate::generation::net::execute_outbound(
            self.workbench.clone(),
            spawn,
        ));
        assert!(matches!(
            completion.outcome,
            Ok(GenerationResponse::Image { .. })
        ));
        self.workbench.generation_complete(completion).unwrap();
    }

    /// 指定任务的当前修订（submit=1 → preflight=2 → complete=3）。
    fn task_revision(&self, task_id: &str) -> u64 {
        self.generation_state()
            .tasks
            .iter()
            .find(|task| task.id == task_id)
            .unwrap_or_else(|| panic!("task {task_id} missing"))
            .revision
    }
}

#[test]
fn reads_are_bounded_do_not_dirty_and_verify_pinned_context() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);

    // null context 读取当前已获准项目；节点目录如实列出四种类型。
    let request_id = fixture
        .request("read-1", read_call("batch-read-1", None))
        .unwrap();
    let reply = fixture
        .service(&request_id, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    let output = reply.state.outputs.last().unwrap();
    assert_eq!(output.status, ToolOutputStatus::Read);
    let graph = output.graph.as_ref().expect("graph summary");
    assert_eq!(graph.nodes.len(), 3);
    assert_eq!(graph.connections.len(), 1);
    assert_eq!(graph.counts.media, 1);
    assert_eq!(graph.counts.rules, 1);
    assert!(!graph.truncated);
    let text = graph.nodes[0].text.as_ref().expect("text summary");
    assert_eq!(text.value, "old");
    assert_eq!(text.length, 3);
    assert!(graph.nodes[2].media.as_ref().is_some());
    assert!(graph.nodes[2].text.is_none());
    assert!(reply.state.delivery.is_none());

    let request_id = fixture
        .request("list-1", list_call("batch-list-1"))
        .unwrap();
    let reply = fixture
        .service(&request_id, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    let node_types = reply
        .state
        .outputs
        .last()
        .unwrap()
        .node_types
        .as_ref()
        .unwrap();
    assert_eq!(node_types.len(), 4);

    // 固定错误 context 的读取被拒，且读取不标 dirty、不推进图版本。
    let stale = ProjectContext {
        project_id: context.project_id.clone(),
        open_generation: context.open_generation,
        graph_version: context.graph_version + 7,
    };
    let request_id = fixture
        .request("read-2", read_call("batch-read-2", Some(stale)))
        .unwrap();
    let reply = fixture
        .service(&request_id, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    let output = reply.state.outputs.last().unwrap();
    assert_eq!(output.status, ToolOutputStatus::Rejected);
    assert_eq!(output.code, Some(ToolsError::StaleContext));
    assert!(!fixture.workbench.project_view().dirty);
    assert_eq!(fixture.context(), context);
}

#[test]
fn preview_registers_proposal_without_graph_or_dirty_changes() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);
    let tools_revision = fixture.tools_state().revision;

    let request_id = fixture
        .request(
            "edit-1",
            edit_call("batch-edit-1", context.clone(), edit_patch()),
        )
        .unwrap();
    let reply = fixture
        .service(&request_id, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    let output = reply.state.outputs.last().unwrap();
    assert_eq!(output.status, ToolOutputStatus::Preview);
    let proposal_id = output.proposal_id.clone().expect("proposal id");
    assert_eq!(reply.state.proposals.len(), 1);
    assert_eq!(reply.state.proposals[0].id, proposal_id);
    assert_eq!(reply.state.proposals[0].batch_id, "batch-edit-1");
    assert_eq!(reply.state.proposals[0].origin, ToolOrigin::Local);
    assert_eq!(
        reply.state.proposals[0].patch,
        serde_json::json!({"updateNodes":[{"id":"a","metadata":{"content":"new"}}]})
    );
    // 预览不改图、不标 dirty（图版本与快照保持不变），工具投影因提案推进 revision。
    assert!(!fixture.workbench.project_view().dirty);
    assert_eq!(fixture.context(), context);
    assert!(fixture.tools_state().revision > tools_revision);

    // validate_patch 复用同一候选构造路径，只给裁决不落图、不建提案。
    let request_id = fixture
        .request(
            "validate-1",
            validate_call("batch-validate-1", context.clone(), edit_patch()),
        )
        .unwrap();
    let reply = fixture
        .service(&request_id, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    assert_eq!(
        reply.state.outputs.last().unwrap().status,
        ToolOutputStatus::Valid
    );
    assert_eq!(reply.state.proposals.len(), 1);
}

#[test]
fn approve_applies_one_undoable_group_and_acknowledge_closes_delivery() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);
    let request_id = fixture
        .request(
            "edit-1",
            edit_call("batch-edit-1", context.clone(), edit_patch()),
        )
        .unwrap();
    let reply = fixture
        .service(&request_id, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    let proposal_id = reply
        .state
        .outputs
        .last()
        .unwrap()
        .proposal_id
        .clone()
        .unwrap();
    let policy_revision = fixture.tools_state().policy_revision;

    // 批准创建新宿主批次并预留提案；原预览批次不再次消费。
    let approve = fixture
        .tools(ToolsCommand::Approve {
            client_request_id: "apply-1".into(),
            proposal_id: proposal_id.clone(),
            context: context.clone(),
            expected_policy_revision: policy_revision,
        })
        .unwrap();
    let apply_request_id = approve
        .receipt
        .as_ref()
        .unwrap()
        .request_id
        .clone()
        .unwrap();
    let apply_view = approve
        .state
        .pending
        .iter()
        .find(|view| view.id == apply_request_id)
        .expect("apply request pending");
    assert_eq!(apply_view.name, ToolRequestName::ApplyProposal);
    assert_eq!(apply_view.client_request_id, "apply-1");
    assert!(apply_view.requires_edit);
    assert!(apply_view.batch_id.starts_with("host:"));
    // 已批准提案仍保留原批次关联（视图无 reserved 标记；再次批准已被拒绝）。
    assert!(
        approve
            .state
            .proposals
            .iter()
            .any(|p| p.id == proposal_id && p.batch_id == "batch-edit-1")
    );
    // 重复批准（同/不同 clientRequestId）均拒绝。
    for client in ["apply-1", "apply-2"] {
        assert_eq!(
            fixture
                .tools(ToolsCommand::Approve {
                    client_request_id: client.into(),
                    proposal_id: proposal_id.clone(),
                    context: context.clone(),
                    expected_policy_revision: policy_revision,
                })
                .unwrap_err(),
            ToolsError::DuplicateRequest
        );
    }

    // 应用请求走同一 service 围栏：同步当前实际图并复验原 context。
    let before_revision = fixture.workbench.project_view().revision;
    let reply = fixture
        .service(&apply_request_id, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    assert_eq!(
        reply.state.outputs.last().unwrap().status,
        ToolOutputStatus::Committed
    );
    let project = reply.project.as_ref().unwrap();
    assert_eq!(project.request_id, apply_request_id);
    assert_eq!(project.before_project_json, BASE_PROJECT);
    assert_eq!(value_of(&project.project_json), expected_committed());
    let applied_context = project.context.clone();
    assert_eq!(applied_context.graph_version, context.graph_version + 1);
    // 宿主原子推进 W2a dirty/revision 与图版本。
    assert!(fixture.workbench.project_view().dirty);
    assert_eq!(
        fixture.workbench.project_view().revision,
        before_revision + 1
    );
    assert_eq!(fixture.context(), applied_context);
    let delivery = reply.state.delivery.as_ref().expect("delivery view");
    assert_eq!(delivery.request_id, apply_request_id);
    assert_eq!(delivery.context, applied_context);

    // acknowledge 匹配 context 后收口，留下 applied 终态证据。
    let ack = fixture
        .tools(ToolsCommand::Acknowledge {
            request_id: apply_request_id.clone(),
            context: applied_context.clone(),
        })
        .unwrap();
    assert!(ack.state.delivery.is_none());
    assert_eq!(
        ack.state.outputs.last().unwrap().status,
        ToolOutputStatus::Applied
    );
    // ack 回包丢失时重读 applied 状态即可收口：重复 acknowledge 不重复安装。
    let before_state = fixture.tools_state();
    let again = fixture
        .tools(ToolsCommand::Acknowledge {
            request_id: apply_request_id.clone(),
            context: applied_context,
        })
        .unwrap();
    assert_eq!(fixture.tools_state().revision, before_state.revision);
    assert_eq!(again.state.outputs.len(), before_state.outputs.len());
    // 交付收口后 W2b sync 恢复可用。
    fixture.sync(Some(fixture.context()), BASE_PROJECT);
}

#[test]
fn stale_local_graph_rejects_old_version_edit_but_keeps_synced_graph() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);

    // 本地实际编辑后 service：实际图先按 W2b 规则接纳并推进 graphVersion，
    // 再复验原工具图版本——旧版本修改必须拒绝。
    let request_id = fixture
        .request(
            "edit-1",
            edit_call("batch-edit-1", context.clone(), edit_patch()),
        )
        .unwrap();
    let reply = fixture
        .service(&request_id, Some(context.clone()), &moved_project())
        .unwrap();
    let output = reply.state.outputs.last().unwrap();
    assert_eq!(output.status, ToolOutputStatus::Rejected);
    assert_eq!(output.code, Some(ToolsError::StaleContext));
    // 已成功同步的最新本地图保留；不留部分工具修改、不标 dirty。
    let synced = fixture.context();
    assert_eq!(synced.graph_version, context.graph_version + 1);
    let reply = fixture
        .generation(GenerationCommand::ReadProject {
            context: synced.clone(),
        })
        .unwrap();
    assert_eq!(reply.project.unwrap().project_json, moved_project());
    assert!(!fixture.workbench.project_view().dirty);
    assert!(fixture.tools_state().delivery.is_none());
    // 已消费批次不因失败复活。
    assert_eq!(
        fixture
            .request("edit-2", edit_call("batch-edit-1", synced, edit_patch()))
            .unwrap_err(),
        ToolsError::DuplicateBatch
    );
}

#[test]
fn policy_cas_gates_collaboration_and_closes_stale_direct_commit() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);

    // CAS 不匹配拒绝；正确 CAS 推进水位（包括无实际变化的设置）。
    assert_eq!(
        fixture
            .tools(ToolsCommand::SetCollaboration {
                context: context.clone(),
                expected_policy_revision: 0,
                allowed: true,
            })
            .unwrap_err(),
        ToolsError::StalePolicy
    );
    let revision_on = fixture.enable_collaboration();
    assert!(fixture.tools_state().collaboration_allowed);
    // 协作开启时入队的直接提交资格，被随后的关闭立即封闭。
    let request_id = fixture
        .request(
            "edit-1",
            edit_call("batch-edit-1", context.clone(), edit_patch()),
        )
        .unwrap();
    assert_eq!(
        fixture
            .tools(ToolsCommand::SetCollaboration {
                context: context.clone(),
                expected_policy_revision: revision_on,
                allowed: false,
            })
            .unwrap()
            .state
            .policy_revision,
        revision_on + 1
    );
    assert!(!fixture.tools_state().collaboration_allowed);
    let reply = fixture
        .service(&request_id, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    let output = reply.state.outputs.last().unwrap();
    assert_eq!(output.status, ToolOutputStatus::Rejected);
    assert_eq!(output.code, Some(ToolsError::CollaborationDenied));
    assert_eq!(fixture.context(), context);
    assert!(!fixture.workbench.project_view().dirty);
    assert!(reply.state.proposals.is_empty());

    // 重新开启后同形请求直接提交，不产生提案；已有预览不会被自动应用。
    fixture.enable_collaboration();
    let request_id = fixture
        .request(
            "edit-2",
            edit_call("batch-edit-2", context.clone(), edit_patch()),
        )
        .unwrap();
    let reply = fixture
        .service(&request_id, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    assert_eq!(
        reply.state.outputs.last().unwrap().status,
        ToolOutputStatus::Committed
    );
    assert!(reply.state.proposals.is_empty());
}

#[test]
fn duplicate_batch_ids_and_client_request_ids_are_single_use_per_generation() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);

    fixture
        .request("client-1", read_call("batch-1", None))
        .unwrap();
    // 同批次不同内容不覆盖前批记录。
    assert_eq!(
        fixture
            .request("client-2", read_call("batch-1", None))
            .unwrap_err(),
        ToolsError::DuplicateBatch
    );
    // 同 clientRequestId 不重复入队。
    assert_eq!(
        fixture
            .request("client-1", read_call("batch-2", None))
            .unwrap_err(),
        ToolsError::DuplicateRequest
    );
    // host: 前缀为宿主保留，外部 batchId 禁用。
    assert_eq!(
        fixture
            .request("client-3", read_call("host:batch", None))
            .unwrap_err(),
        ToolsError::InvalidCommand
    );
    // 服务后批次同样不可复用。
    let request_id = fixture
        .request("client-4", read_call("batch-3", None))
        .unwrap();
    fixture
        .service(&request_id, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    assert_eq!(
        fixture
            .request("client-5", read_call("batch-3", None))
            .unwrap_err(),
        ToolsError::DuplicateBatch
    );
}

#[test]
fn whole_batch_failure_and_media_injection_leave_zero_half_state() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);

    // 一个合法操作叠加一个非法操作：整批拒绝，不留下半组修改。
    let mixed = serde_json::json!({
        "updateNodes":[
            {"id":"a","metadata":{"content":"new"}},
            {"id":"missing","title":"x"}
        ]
    });
    let request_id = fixture
        .request("edit-1", edit_call("batch-edit-1", context.clone(), mixed))
        .unwrap();
    let reply = fixture
        .service(&request_id, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    let output = reply.state.outputs.last().unwrap();
    assert_eq!(output.status, ToolOutputStatus::Invalid);
    assert!(!output.issues.is_empty());
    assert_eq!(fixture.context(), context);
    assert!(!fixture.workbench.project_view().dirty);
    assert!(reply.state.proposals.is_empty());
    assert!(reply.state.delivery.is_none());

    // 媒体注入与未知字段一律拒绝：媒体节点只能调整呈现字段或删除。
    let media_node = serde_json::json!({
        "id":"m2","type":"image","title":"x","position":{"x":0,"y":0},"width":1,"height":1,
        "metadata":{"content":"data:image/png;base64,iVBORw0KGgo=","naturalWidth":1,"naturalHeight":1,"bytes":8,"mimeType":"image/png"}
    });
    let patches = [
        serde_json::json!({"addNodes":[media_node]}),
        serde_json::json!({"updateNodes":[{"id":"m","metadata":{"content":"data:image/png;base64,iVBORw0KGgo="}}]}),
        serde_json::json!({"updateNodes":[{"id":"a","unknown":1}]}),
    ];
    for (index, patch) in patches.iter().enumerate() {
        let batch = format!("batch-media-{index}");
        let request_id = fixture
            .request(
                &format!("client-{}", batch),
                edit_call(&batch, context.clone(), patch.clone()),
            )
            .unwrap();
        let reply = fixture
            .service(&request_id, Some(context.clone()), BASE_PROJECT)
            .unwrap();
        assert_eq!(
            reply.state.outputs.last().unwrap().status,
            ToolOutputStatus::Invalid
        );
    }
    assert_eq!(fixture.context(), context);
}

#[test]
fn delivery_locks_w2a_and_w2b_mutations_until_matched_acknowledge() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);
    fixture.enable_collaboration();
    let (_, applied_context) = fixture.commit_edit("batch-1");

    // W2a 保存/替换/继续编辑拒绝；保护整组编辑的恢复依据。
    let save_error = fixture
        .workbench
        .begin_save(fixture.workbench.project_view().revision, BASE_PROJECT)
        .unwrap_err();
    assert_eq!(save_error, "workbench tools delivery is pending");
    for command in [
        WorkbenchProjectCommand::Replace {
            expected_revision: fixture.workbench.project_view().revision,
        },
        WorkbenchProjectCommand::ContinueEditing {
            expected_revision: fixture.workbench.project_view().revision,
        },
    ] {
        assert_eq!(
            fixture.workbench.apply_project(command).unwrap_err(),
            "workbench tools delivery is pending"
        );
    }
    // W2b sync 拒绝：旧本地图不得覆盖恢复依据。
    assert_eq!(
        fixture
            .generation(GenerationCommand::SyncProject {
                expected_project_revision: fixture.workbench.project_view().revision,
                expected_context: Some(fixture.context()),
                project_json: BASE_PROJECT.into(),
            })
            .unwrap_err(),
        GenerationError::ResourceBusy
    );
    // 其他工具请求被拒绝；state/reject/ack/recover 仍可操作。
    assert_eq!(
        fixture
            .request("client-blocked", read_call("batch-blocked", None))
            .unwrap_err(),
        ToolsError::RecoveryRequired
    );
    // 错误 context 的 acknowledge 拒绝且不清锁。
    assert_eq!(
        fixture
            .tools(ToolsCommand::Acknowledge {
                request_id: "treq-1".into(),
                context,
            })
            .unwrap_err(),
        ToolsError::StaleContext
    );
    assert!(fixture.tools_state().delivery.is_some());

    // 匹配的 acknowledge 收口，保存与 sync 恢复可用。
    fixture
        .tools(ToolsCommand::Acknowledge {
            request_id: "treq-1".into(),
            context: applied_context,
        })
        .unwrap();
    assert!(fixture.tools_state().delivery.is_none());
    let ticket = fixture
        .workbench
        .begin_save(fixture.workbench.project_view().revision, BASE_PROJECT)
        .unwrap();
    fixture.workbench.cancel_save(ticket).unwrap();
    fixture.sync(Some(fixture.context()), BASE_PROJECT);
}

#[test]
fn recover_reads_committed_project_readonly_and_committed_reply_is_delivery_evidence() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    fixture.sync(None, BASE_PROJECT);
    fixture.enable_collaboration();
    let (before, applied_context) = fixture.commit_edit("batch-1");

    // recover 只读匹配记录中的已提交完整项目；查询不清锁、不重复记历史。
    let tools_revision = fixture.tools_state().revision;
    let recover = fixture
        .tools(ToolsCommand::Recover {
            request_id: "treq-1".into(),
        })
        .unwrap();
    let project = recover.project.as_ref().expect("recovered project");
    assert_eq!(project.before_project_json, before);
    assert_eq!(value_of(&project.project_json), expected_committed());
    assert_eq!(project.context, applied_context);
    assert_eq!(fixture.tools_state().revision, tools_revision);
    assert!(recover.receipt.is_none());
    assert!(fixture.tools_state().delivery.is_some());
    assert_eq!(
        fixture
            .tools(ToolsCommand::Recover {
                request_id: "treq-missing".into(),
            })
            .unwrap_err(),
        ToolsError::StaleRequest
    );

    // service 回包丢失时，输出中的 committed 状态即交付证据（可 recover 收口）。
    let outputs = fixture.tools_state().outputs;
    assert!(
        outputs
            .iter()
            .any(|output| output.status == ToolOutputStatus::Committed
                && output.batch_id == "batch-1")
    );
}

#[test]
fn reload_keeps_undelivered_graph_as_recovery_basis_and_rebinds_document() {
    let mut fixture = Fixture::new();
    fixture.attach("session-1");
    let context = fixture.sync(None, BASE_PROJECT);
    fixture.enable_collaboration();
    let _ = fixture.commit_edit("batch-1");
    let old_document = fixture.document_revision;

    // 真正 reload：attach 作废旧 document 的请求与提案，保留未交付图并改绑。
    fixture.attach("session-2");
    assert_ne!(fixture.document_revision, old_document);
    let state = fixture.tools_state();
    assert_eq!(state.document_revision, fixture.document_revision);
    assert_eq!(state.document_session.as_deref(), Some("session-2"));
    assert!(state.pending.is_empty() && state.proposals.is_empty());
    assert!(state.delivery.is_some());
    // 旧 document 的命令失效。
    assert_eq!(
        fixture
            .tools_with_revision(
                Some(old_document),
                ToolsCommand::Recover {
                    request_id: "treq-1".into()
                }
            )
            .unwrap_err(),
        ToolsError::StaleSession
    );
    // 普通 sync 不能覆盖保留图。
    assert_eq!(
        fixture
            .generation(GenerationCommand::SyncProject {
                expected_project_revision: fixture.workbench.project_view().revision,
                expected_context: None,
                project_json: BASE_PROJECT.into(),
            })
            .unwrap_err(),
        GenerationError::ResourceBusy
    );
    // 显式恢复：reload 已把保留的提交后图绑定为新代际受信 context，
    // 恢复读取同一新 context；不能用旧基线在恢复后重建项目。
    let rebound = fixture.context();
    assert_ne!(rebound.open_generation, context.open_generation);
    let recover = fixture
        .tools(ToolsCommand::Recover {
            request_id: "treq-1".into(),
        })
        .unwrap();
    let project = recover.project.as_ref().unwrap();
    assert_eq!(project.context, rebound);
    assert_eq!(value_of(&project.project_json), expected_committed());
    fixture
        .tools(ToolsCommand::Acknowledge {
            request_id: "treq-1".into(),
            context: rebound.clone(),
        })
        .unwrap();
    // 收口后普通 sync 须匹配受信 context；保留提交后图仍是当前权威项目。
    let authoritative = fixture.current_project();
    let synced = fixture.sync(Some(rebound.clone()), &authoritative);
    assert_eq!(synced, rebound);
    assert_eq!(fixture.tools_state().context, Some(rebound));
}

#[test]
fn explicit_discard_clears_delivery_and_rebuilds_fresh_projection() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    fixture.sync(None, BASE_PROJECT);
    fixture.enable_collaboration();
    let _ = fixture.commit_edit("batch-1");
    let revision_before = fixture.tools_state().revision;

    fixture
        .workbench
        .apply_project(WorkbenchProjectCommand::Discard {
            expected_revision: fixture.workbench.project_view().revision,
        })
        .unwrap();
    let state = fixture.tools_state();
    assert!(state.delivery.is_none() && state.proposals.is_empty());
    assert!(state.context.is_none());
    assert!(state.revision > revision_before);
    let fresh = fixture.sync(None, BASE_PROJECT);
    assert_eq!(fixture.tools_state().context, Some(fresh));
}

#[test]
fn exit_checks_cover_pending_requests_and_delivery() {
    let mut fixture = Fixture::new();
    fixture.attach("session");

    // 排队请求阻塞退出初检，并呈现工具退出提示。
    fixture
        .request("client-1", read_call("batch-1", None))
        .unwrap();
    assert!(fixture.workbench.gate_exit(1).is_err());
    assert!(fixture.tools_state().exit_blocked);
    assert!(fixture.workbench.final_exit_check().is_err());
    // 前端显式终结排队请求后解除阻塞；迟到的 service 被终结记录拒绝。
    fixture
        .tools(ToolsCommand::Reject {
            request_id: "treq-1".into(),
            code: RejectCode::EditorUnavailable,
        })
        .unwrap();
    assert_eq!(
        fixture.service("treq-1", None, BASE_PROJECT).unwrap_err(),
        ToolsError::StaleRequest
    );
    assert!(!fixture.tools_state().exit_blocked);
    fixture.workbench.gate_exit(1).unwrap();
    assert!(fixture.workbench.final_exit_check().is_ok());
    fixture.workbench.release_exit(1);

    // 未交付提交纳入退出终检；退出门取得后新请求拒绝。
    fixture.sync(None, BASE_PROJECT);
    fixture.enable_collaboration();
    let request_id = fixture
        .request(
            "client-2",
            edit_call("batch-2", fixture.context(), edit_patch()),
        )
        .unwrap();
    fixture
        .service_current(&request_id, &fixture.context())
        .unwrap();
    assert!(fixture.tools_state().delivery.is_some());
    assert!(fixture.workbench.gate_exit(2).is_err());
    {
        let mut status = fixture.workbench.lock();
        status.exit_owner = Some(3);
    }
    assert!(fixture.workbench.final_exit_check().is_err());
    assert_eq!(
        fixture
            .request("client-3", read_call("batch-3", None))
            .unwrap_err(),
        ToolsError::ExitInProgress
    );
    fixture
        .tools(ToolsCommand::Acknowledge {
            request_id: "treq-2".into(),
            context: fixture.context(),
        })
        .unwrap();
    // 工具侧不再阻塞；W2a 草稿仍按原规则阻塞终检。
    assert!(!fixture.tools_state().exit_blocked);
    assert!(fixture.workbench.final_exit_check().is_err());
    // 显式丢弃清稿后，退出门可正常取得。
    fixture.workbench.release_exit(3);
    fixture
        .workbench
        .apply_project(WorkbenchProjectCommand::Discard {
            expected_revision: fixture.workbench.project_view().revision,
        })
        .unwrap();
    fixture.workbench.gate_exit(4).unwrap();
    assert!(fixture.workbench.final_exit_check().is_ok());
}

#[test]
fn budgets_are_prechecked_and_consumed_ids_survive_output_eviction() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    fixture.sync(None, BASE_PROJECT);

    // pending 最多 8：第 9 个请求容量拒绝且不入队。
    for index in 0..8 {
        fixture
            .request(
                &format!("fill-{index}"),
                read_call(&format!("fill-batch-{index}"), None),
            )
            .unwrap();
    }
    assert_eq!(fixture.tools_state().pending.len(), 8);
    assert_eq!(
        fixture
            .request("fill-9", read_call("fill-batch-9", None))
            .unwrap_err(),
        ToolsError::CapacityExceeded
    );
    for index in 0..8 {
        fixture
            .tools(ToolsCommand::Reject {
                request_id: format!("treq-{:x}", index + 1),
                code: RejectCode::StaleContext,
            })
            .unwrap();
    }

    // 输出保留最近 32 条；已消费 ID 单独保留到代际失效，不因淘汰而重用。
    for index in 0..40 {
        let client = format!("loop-{index}");
        let batch = format!("loop-batch-{index}");
        let request_id = fixture
            .request(&client, read_call(&batch, None))
            .unwrap_or_else(|error| panic!("iteration {index} refused: {error:?}"));
        fixture
            .tools(ToolsCommand::Reject {
                request_id,
                code: RejectCode::StaleContext,
            })
            .unwrap();
    }
    assert_eq!(fixture.tools_state().outputs.len(), 32);
    assert_eq!(
        fixture
            .request("fill-0", read_call("fill-batch-0", None))
            .unwrap_err(),
        ToolsError::DuplicateRequest
    );

    // 每打开代际累计请求/批次最多 256：继续消耗至满额后明确拒绝。
    for index in 0..208 {
        let client = format!("drain-{index}");
        let batch = format!("drain-batch-{index}");
        let request_id = fixture
            .request(&client, read_call(&batch, None))
            .unwrap_or_else(|error| panic!("drain {index} refused: {error:?}"));
        fixture
            .tools(ToolsCommand::Reject {
                request_id,
                code: RejectCode::StaleContext,
            })
            .unwrap();
    }
    assert_eq!(
        fixture
            .request("drain-final", read_call("drain-batch-final", None))
            .unwrap_err(),
        ToolsError::CapacityExceeded
    );
}

#[test]
fn revision_exhaustion_never_leaves_half_state() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);

    {
        let mut status = fixture.workbench.lock();
        status.tools.exhaust_revision_for_test();
    }
    let before = fixture.tools_state();
    assert_eq!(
        fixture
            .request("client-1", read_call("batch-1", None))
            .unwrap_err(),
        ToolsError::BridgeUnavailable
    );
    assert_eq!(
        fixture
            .tools(ToolsCommand::SetCollaboration {
                context: context.clone(),
                expected_policy_revision: before.policy_revision,
                allowed: false,
            })
            .unwrap_err(),
        ToolsError::BridgeUnavailable
    );
    let after = fixture.tools_state();
    assert_eq!(after.pending.len(), before.pending.len());
    assert_eq!(after.policy_revision, before.policy_revision);
    assert_eq!(after.outputs.len(), before.outputs.len());
    assert_eq!(after.revision, before.revision);
}

#[test]
fn generation_side_changes_advance_tools_projection() {
    let mut fixture = Fixture::new();
    let initial = fixture.tools_state();
    assert_eq!(initial.document_revision, 1);
    assert!(initial.context.is_none());
    fixture.attach("session-1");
    let after_attach = fixture.tools_state();
    assert!(after_attach.revision > initial.revision);
    assert_eq!(after_attach.document_revision, fixture.document_revision);
    let context = fixture.sync(None, BASE_PROJECT);
    let after_sync = fixture.tools_state();
    assert!(after_sync.revision > after_attach.revision);
    assert_eq!(after_sync.context, Some(context));
    // 同 revision 不同内容被拒绝由前端执行；宿主保证每次可见变化都推进 revision。
    assert_ne!(after_sync.revision, after_attach.revision);
}

#[test]
fn adopt_result_is_rejected_while_tools_delivery_is_pending() {
    let endpoint = serve_images(2);
    let mut fixture = Fixture::new();
    let source = crate::generation::catalog::CatalogSource {
        owner: "synthetic-owner".into(),
        selection_generation: 1,
        host_generation: 1,
    };
    let preset = moe_chat_app::PresetSnapshot {
        id: "my-model".into(),
        label: "我的模型".into(),
        provider: "openai-compatible".into(),
        model: "synthetic-model".into(),
        endpoint: endpoint.clone(),
    };
    fixture
        .workbench
        .generation_refresh_catalog(
            source.clone(),
            crate::generation::catalog::project_catalog(source, &[preset], true),
            Some("synthetic-key".into()),
        )
        .unwrap();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);
    let state = fixture.generation_state();
    fixture
        .generation(GenerationCommand::Authorize {
            context: context.clone(),
            catalog_revision: state.catalog_revision,
            expected_binding_revision: state.binding_epochs.image,
            preset_id: "my-model".into(),
            purpose: Purpose::Image,
            model: "synthetic-model".into(),
        })
        .unwrap();

    // 正向对照：无交付锁时采用成功。
    let spawn = fixture.submit_image("gen-1");
    let task_id = spawn.task_id.clone();
    fixture.run_outbound(spawn);
    let revision = fixture.task_revision(&task_id);
    let adopt = fixture
        .generation(GenerationCommand::AdoptResult {
            context: context.clone(),
            task_id,
            expected_task_revision: revision,
            natural_width: 1,
            natural_height: 1,
            position: Position { x: 0.0, y: 0.0 },
        })
        .expect("adopt must succeed before any tools delivery");
    assert_eq!(
        adopt.project.expect("adopt project").context,
        fixture.context()
    );

    // 工具提交建立交付锁；此后的采用被交付保护拒绝（先于 W2b 来源复验）。
    fixture.enable_collaboration();
    let _ = fixture.commit_edit("batch-tools");
    let spawn = fixture.submit_image("gen-2");
    let task_id = spawn.task_id.clone();
    fixture.run_outbound(spawn);
    let revision = fixture.task_revision(&task_id);
    assert_eq!(
        fixture
            .generation(GenerationCommand::AdoptResult {
                context: fixture.context(),
                task_id,
                expected_task_revision: revision,
                natural_width: 1,
                natural_height: 1,
                position: Position { x: 0.0, y: 0.0 },
            })
            .unwrap_err(),
        GenerationError::ResourceBusy
    );
}

#[test]
fn legacy_workbench_view_is_not_cleared_by_tools_side_effects() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    fixture.sync(None, BASE_PROJECT);
    // 旧 Vue 编辑器草稿由 WorkbenchCommand 保护；工具命令不经过它。
    let dirty = fixture
        .workbench
        .apply(WorkbenchCommand::BeginEdit {
            expected_revision: 1,
        })
        .unwrap();
    fixture.enable_collaboration();
    let _ = fixture.commit_edit("batch-1");
    assert_eq!(fixture.workbench.view(), dirty);
}

#[test]
fn review_enqueue_advances_revision_for_observers() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let before = fixture.tools_state().revision;
    fixture.request("read", read_call("read", None)).unwrap();
    assert!(fixture.tools_state().revision > before);
}

#[test]
fn review_preview_does_not_request_an_edit_lease() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);
    fixture
        .request("preview", edit_call("preview", context, edit_patch()))
        .unwrap();
    assert!(!fixture.tools_state().pending[0].requires_edit);
}

#[test]
fn review_dismiss_advances_revision_for_observers() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);
    let request = fixture
        .request(
            "preview",
            edit_call("preview", context.clone(), edit_patch()),
        )
        .unwrap();
    let preview = fixture
        .service(&request, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    let proposal_id = preview.state.proposals[0].id.clone();
    let before = preview.state.revision;
    let reply = fixture
        .tools(ToolsCommand::Dismiss {
            proposal_id,
            context,
        })
        .unwrap();
    assert!(reply.state.revision > before);
}

#[test]
fn review_commit_publishes_the_same_context_in_every_projection() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);
    fixture.enable_collaboration();
    let request = fixture
        .request("edit", edit_call("edit", context.clone(), edit_patch()))
        .unwrap();
    let reply = fixture
        .service(&request, Some(context), BASE_PROJECT)
        .unwrap();
    let committed = reply.project.as_ref().unwrap().context.clone();
    assert_eq!(reply.state.context, Some(committed.clone()));
    assert_eq!(reply.receipt.unwrap().context, Some(committed.clone()));
    assert_eq!(fixture.context(), committed);
}

#[test]
fn review_reload_rebinds_recovery_to_the_current_authoritative_project() {
    let mut fixture = Fixture::new();
    fixture.attach("session-one");
    fixture.sync(None, BASE_PROJECT);
    fixture.enable_collaboration();
    let (_, old_context) = fixture.commit_edit("edit");
    fixture.attach("session-two");
    let state = fixture.tools_state();
    let current = fixture
        .generation_state()
        .context
        .expect("reload must preserve the committed graph under a fresh context");
    assert_ne!(current.open_generation, old_context.open_generation);
    assert_eq!(state.context, Some(current.clone()));
    assert_eq!(state.delivery.unwrap().context, current);
    assert_eq!(value_of(&fixture.current_project()), expected_committed());
}

#[test]
fn review_new_project_revokes_collaboration_and_old_outputs() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);
    let policy = fixture.enable_collaboration();
    let request = fixture.request("read", read_call("read", None)).unwrap();
    fixture
        .service(&request, Some(context), BASE_PROJECT)
        .unwrap();
    fixture
        .workbench
        .apply_project(WorkbenchProjectCommand::Discard {
            expected_revision: fixture.workbench.project_view().revision,
        })
        .unwrap();
    let state = fixture.tools_state();
    assert!(!state.collaboration_allowed);
    assert!(state.policy_revision > policy);
    assert!(state.outputs.is_empty());
}

#[test]
fn review_duplicate_ack_still_checks_its_context() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    fixture.sync(None, BASE_PROJECT);
    fixture.enable_collaboration();
    let (_, context) = fixture.commit_edit("edit");
    fixture
        .tools(ToolsCommand::Acknowledge {
            request_id: "treq-1".into(),
            context: context.clone(),
        })
        .unwrap();
    let mut stale = context;
    stale.open_generation += 1;
    assert_eq!(
        fixture
            .tools(ToolsCommand::Acknowledge {
                request_id: "treq-1".into(),
                context: stale
            })
            .unwrap_err(),
        ToolsError::StaleContext
    );
}

#[test]
fn review_enqueue_rejects_oversized_patch_before_retention() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);
    let oversized = serde_json::json!({"updateNodes":[{"id":"a","metadata":{"content":"x".repeat(256 * 1024)}}]});
    assert_eq!(
        fixture
            .request("large", edit_call("large", context, oversized))
            .unwrap_err(),
        ToolsError::CapacityExceeded
    );
    assert!(fixture.tools_state().pending.is_empty());
}

#[test]
fn review_exhausted_reject_keeps_the_unresolved_request() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let request = fixture.request("read", read_call("read", None)).unwrap();
    fixture.workbench.lock().tools.exhaust_revision_for_test();
    let before = serde_json::to_value(fixture.tools_state()).unwrap();
    assert_eq!(
        fixture
            .tools(ToolsCommand::Reject {
                request_id: request,
                code: RejectCode::EditorUnavailable
            })
            .unwrap_err(),
        ToolsError::BridgeUnavailable
    );
    assert_eq!(serde_json::to_value(fixture.tools_state()).unwrap(), before);
}

#[test]
fn review_failed_approval_releases_proposal_capacity_without_allowing_retry() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);
    let request = fixture
        .request(
            "preview",
            edit_call("preview", context.clone(), edit_patch()),
        )
        .unwrap();
    let preview = fixture
        .service(&request, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    let proposal_id = preview.state.proposals[0].id.clone();
    let approved = fixture
        .tools(ToolsCommand::Approve {
            client_request_id: "approve".into(),
            proposal_id: proposal_id.clone(),
            context: context.clone(),
            expected_policy_revision: preview.state.policy_revision,
        })
        .unwrap();
    let request_id = approved.receipt.unwrap().request_id.unwrap();
    fixture
        .tools(ToolsCommand::Reject {
            request_id,
            code: RejectCode::EditorUnavailable,
        })
        .unwrap();
    assert!(fixture.tools_state().proposals.is_empty());
    assert!(
        fixture
            .tools(ToolsCommand::Approve {
                client_request_id: "approve-again".into(),
                proposal_id,
                context,
                expected_policy_revision: fixture.tools_state().policy_revision,
            })
            .is_err()
    );
}

#[test]
fn review_exhausted_exit_prompt_preserves_all_projections() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    fixture.request("read", read_call("read", None)).unwrap();
    fixture
        .workbench
        .apply_project(WorkbenchProjectCommand::BeginEdit {
            expected_revision: fixture.workbench.project_view().revision,
        })
        .unwrap();
    fixture.workbench.lock().tools.exhaust_revision_for_test();
    let before_tools = serde_json::to_value(fixture.tools_state()).unwrap();
    let before_project = serde_json::to_value(fixture.workbench.project_view()).unwrap();
    assert!(fixture.workbench.gate_exit(1).is_err());
    assert_eq!(
        serde_json::to_value(fixture.tools_state()).unwrap(),
        before_tools
    );
    assert_eq!(
        serde_json::to_value(fixture.workbench.project_view()).unwrap(),
        before_project
    );
}

#[test]
fn review_exhausted_graph_commit_does_not_consume_sync_revision() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    fixture.sync(None, BASE_PROJECT);
    fixture.enable_collaboration();
    {
        let mut status = fixture.workbench.lock();
        status.generation.exhaust_graph_version_for_test();
        let snapshot = super::core::GenerationSnapshot::of(&status.generation);
        status.tools.observe_generation(&snapshot).unwrap();
    }
    let context = fixture.context();
    let request = fixture
        .request("edit", edit_call("edit", context.clone(), edit_patch()))
        .unwrap();
    let before = fixture.generation_state().revision;
    assert_eq!(
        fixture
            .service(&request, Some(context), BASE_PROJECT)
            .unwrap_err(),
        ToolsError::BridgeUnavailable
    );
    assert_eq!(fixture.generation_state().revision, before);
}

#[test]
fn review_reload_reply_is_the_current_generation_state() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    fixture.sync(None, BASE_PROJECT);
    fixture.enable_collaboration();
    fixture.commit_edit("edit");
    let attached = fixture
        .generation(GenerationCommand::Attach {
            session: "reload".into(),
        })
        .unwrap();
    assert_eq!(
        serde_json::to_value(attached.state).unwrap(),
        serde_json::to_value(fixture.generation_state()).unwrap()
    );
}

#[test]
fn physical_tool_owner_survives_revocation_and_project_discard_until_drop() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);
    let capability = fixture
        .workbench
        .authorize_tool_source(ToolOrigin::Assistant, Some(&context))
        .unwrap();
    let activity = fixture.workbench.begin_tool_activity(&capability).unwrap();
    fixture.workbench.revoke_tool_source(&capability);
    fixture
        .workbench
        .apply_project(WorkbenchProjectCommand::Discard {
            expected_revision: fixture.workbench.project_view().revision,
        })
        .unwrap();
    assert!(fixture.workbench.gate_exit(7).is_err());
    assert!(fixture.workbench.final_exit_check().is_err());
    drop(activity);
    assert!(fixture.workbench.gate_exit(7).is_ok());
    assert!(fixture.workbench.final_exit_check().is_ok());
    assert!(fixture.workbench.begin_tool_activity(&capability).is_err());
}

#[test]
fn source_cancellation_closes_only_owned_pending_requests() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);
    let capability = fixture
        .workbench
        .authorize_tool_source(ToolOrigin::Mcp, Some(&context))
        .unwrap();
    fixture
        .workbench
        .enqueue_tool_call(&capability, "external".into(), read_call("external", None))
        .unwrap();
    let local = fixture.request("local", read_call("local", None)).unwrap();
    fixture.workbench.cancel_tool_requests(&capability).unwrap();
    let state = fixture.tools_state();
    assert_eq!(state.pending.len(), 1);
    assert_eq!(state.pending[0].id, local);
    assert_eq!(
        fixture
            .workbench
            .tool_output(&capability, "treq-1")
            .unwrap()
            .unwrap()
            .status,
        ToolOutputStatus::Rejected
    );
}

#[test]
fn logical_attention_and_physical_activity_release_independently() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);
    let capability = fixture
        .workbench
        .authorize_tool_source(ToolOrigin::Assistant, Some(&context))
        .unwrap();
    let physical = fixture.workbench.begin_tool_activity(&capability).unwrap();
    let attention = fixture.workbench.begin_tool_attention(&capability).unwrap();
    drop(physical);
    assert!(fixture.workbench.gate_exit(1).is_err());
    drop(attention);
    assert!(fixture.workbench.gate_exit(1).is_ok());
}

#[test]
fn tool_source_gate_binds_authorize_revoke_and_output_ownership() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);

    // 错误 context 的授权被拒；正确 context 签发绑定当前代际的能力。
    let stale = ProjectContext {
        project_id: "wp-other".into(),
        open_generation: context.open_generation,
        graph_version: context.graph_version,
    };
    assert_eq!(
        fixture
            .workbench
            .authorize_tool_source(ToolOrigin::Assistant, Some(&stale))
            .unwrap_err(),
        ToolsError::StaleContext
    );
    let capability = fixture
        .workbench
        .authorize_tool_source(ToolOrigin::Assistant, Some(&context))
        .unwrap();

    // 共用入队：与 local 同一预算/批次检查；origin 来自能力授权而非 JSON。
    let request_id = fixture
        .workbench
        .enqueue_tool_call(
            &capability,
            "assistant-1".into(),
            read_call("assistant-batch-1", None),
        )
        .unwrap()
        .receipt
        .expect("receipt")
        .request_id
        .expect("request id");
    let pending = fixture.tools_state().pending;
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].origin, ToolOrigin::Assistant);
    assert_eq!(
        fixture
            .request("local-1", read_call("assistant-batch-1", None))
            .unwrap_err(),
        ToolsError::DuplicateBatch
    );
    assert_eq!(fixture.tools_state().pending.len(), 1);

    // 服务走同一围栏；完成后只读取得自己请求的输出，其他能力不可见。
    let reply = fixture
        .service(&request_id, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    assert_eq!(
        reply.state.outputs.last().unwrap().status,
        ToolOutputStatus::Read
    );
    let output = fixture
        .workbench
        .tool_output(&capability, &request_id)
        .unwrap()
        .expect("own output");
    assert_eq!(output.request_id, request_id);
    let other = fixture
        .workbench
        .authorize_tool_source(ToolOrigin::Mcp, Some(&context))
        .unwrap();
    assert!(
        fixture
            .workbench
            .tool_output(&other, &request_id)
            .unwrap()
            .is_none()
    );

    // 撤权立即封闭输出外传、入队与在途请求服务；已提交图不受影响。
    let pending_id = fixture
        .workbench
        .enqueue_tool_call(
            &capability,
            "assistant-2".into(),
            read_call("assistant-batch-2", None),
        )
        .unwrap()
        .receipt
        .expect("receipt")
        .request_id
        .expect("request id");
    fixture.workbench.revoke_tool_source(&other);
    fixture.workbench.revoke_tool_source(&capability);
    assert!(matches!(
        fixture.workbench.tool_output(&capability, &request_id),
        Err(ToolsError::StaleSession)
    ));
    assert_eq!(
        fixture
            .workbench
            .enqueue_tool_call(
                &capability,
                "assistant-3".into(),
                read_call("assistant-batch-3", None)
            )
            .unwrap_err(),
        ToolsError::StaleSession
    );
    let reply = fixture
        .service(&pending_id, Some(context.clone()), BASE_PROJECT)
        .unwrap();
    let output = reply.state.outputs.last().unwrap();
    assert_eq!(output.status, ToolOutputStatus::Rejected);
    assert_eq!(output.code, Some(ToolsError::StaleSession));
    assert_eq!(fixture.context(), context);
    assert!(fixture.tools_state().delivery.is_none());

    // 打开代际变化自动失效全部能力：重新授权后被显式新建作废。
    let capability = fixture
        .workbench
        .authorize_tool_source(ToolOrigin::Assistant, Some(&context))
        .unwrap();
    fixture
        .workbench
        .apply_project(WorkbenchProjectCommand::Discard {
            expected_revision: fixture.workbench.project_view().revision,
        })
        .unwrap();
    assert_eq!(
        fixture
            .workbench
            .enqueue_tool_call(
                &capability,
                "assistant-4".into(),
                read_call("assistant-batch-4", None)
            )
            .unwrap_err(),
        ToolsError::StaleSession
    );

    // 授权表有硬预算：活跃授权到限明确拒绝，不静默淘汰。
    let fresh = fixture.sync(None, BASE_PROJECT);
    for index in 0..super::core::MAX_ACTIVE_GRANTS {
        fixture
            .workbench
            .authorize_tool_source(ToolOrigin::Mcp, Some(&fresh))
            .unwrap_or_else(|error| panic!("grant {index} refused: {error:?}"));
    }
    assert_eq!(
        fixture
            .workbench
            .authorize_tool_source(ToolOrigin::Mcp, Some(&fresh))
            .unwrap_err(),
        ToolsError::CapacityExceeded
    );
}

#[test]
fn acknowledge_exhaustion_keeps_delivery_pending() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    fixture.sync(None, BASE_PROJECT);
    fixture.enable_collaboration();
    let (_, applied) = fixture.commit_edit("edit");
    fixture.workbench.lock().tools.exhaust_revision_for_test();
    let before = serde_json::to_value(fixture.tools_state()).unwrap();
    assert_eq!(
        fixture
            .tools(ToolsCommand::Acknowledge {
                request_id: "treq-1".into(),
                context: applied,
            })
            .unwrap_err(),
        ToolsError::BridgeUnavailable
    );
    assert_eq!(serde_json::to_value(fixture.tools_state()).unwrap(), before);
    assert!(fixture.tools_state().delivery.is_some());
}

#[test]
fn tools_commit_publishes_generation_invalidation_for_observers() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    fixture.sync(None, BASE_PROJECT);
    fixture.enable_collaboration();
    // 提交修改 GenerationCore context/graphVersion：generation 失效通知必须发布。
    let _ = fixture.workbench.drain_generation_emission();
    let (_, applied) = fixture.commit_edit("batch-1");
    assert!(fixture.workbench.drain_generation_emission().is_some());
    // 收口交付锁后再验证拒绝路径：先接纳本地图（graphVersion 推进），
    // 旧版本修改被拒，同样发布失效通知。
    fixture
        .tools(ToolsCommand::Acknowledge {
            request_id: "treq-1".into(),
            context: applied,
        })
        .unwrap();
    let _ = fixture.workbench.drain_generation_emission();
    let context = fixture.context();
    let request_id = fixture
        .request(
            "edit-stale",
            edit_call("batch-2", context.clone(), edit_patch()),
        )
        .unwrap();
    fixture
        .service(&request_id, Some(context), &moved_project())
        .unwrap();
    assert!(fixture.workbench.drain_generation_emission().is_some());
}

#[test]
fn service_rejects_while_physical_save_resource_is_held() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    fixture.sync(None, BASE_PROJECT);
    let ticket = fixture
        .workbench
        .begin_save(fixture.workbench.project_view().revision, BASE_PROJECT)
        .unwrap();
    let request_id = fixture.request("read", read_call("read", None)).unwrap();
    // 保存物理资源在途时 service 拒绝且请求保持排队，不伪造终态。
    assert_eq!(
        fixture
            .service(&request_id, Some(fixture.context()), BASE_PROJECT)
            .unwrap_err(),
        ToolsError::BridgeBusy
    );
    assert_eq!(fixture.tools_state().pending.len(), 1);
    fixture.workbench.cancel_save(ticket).unwrap();
    let reply = fixture
        .service(&request_id, Some(fixture.context()), BASE_PROJECT)
        .unwrap();
    assert_eq!(
        reply.state.outputs.last().unwrap().status,
        ToolOutputStatus::Read
    );
}

#[test]
fn enqueue_prechecks_patch_operation_budget_before_retention() {
    let mut fixture = Fixture::new();
    fixture.attach("session");
    let context = fixture.sync(None, BASE_PROJECT);
    // 操作数超限在保留前拒绝，队列保持为空。
    let oversized_ops = serde_json::json!({
        "removeNodeIds": (0..129)
            .map(|index| format!("n{index}"))
            .collect::<Vec<String>>()
    });
    assert_eq!(
        fixture
            .request("ops", edit_call("ops", context.clone(), oversized_ops))
            .unwrap_err(),
        ToolsError::CapacityExceeded
    );
    // 已知字段不是数组同样在保留前按形状拒绝。
    let malformed = serde_json::json!({"updateNodes": "not-an-array"});
    assert_eq!(
        fixture
            .request("malformed", edit_call("malformed", context, malformed))
            .unwrap_err(),
        ToolsError::InvalidPatch
    );
    assert!(fixture.tools_state().pending.is_empty());
}
