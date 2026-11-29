//! W2c 共用图工具宿主的固定线格式与入参校验。
//! 命令、嵌套对象与回包逐层拒绝未知字段；null 字段必须显式传 null；
//! 输出只携带有界只读投影，不透出项目正文、路径、凭据或模型原文。

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::generation::protocol::ProjectContext;

/// 冻结安全错误码：W2a 七种桥错误加 W2c 工具专用码。
/// 冻结全集中的部分码由协议保留，宿主当前流程可能不产生。
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ToolsError {
    InvalidCommand,
    InvalidReply,
    BridgeUnavailable,
    BridgeBusy,
    StaleSession,
    UnknownResult,
    RequestTimeout,
    StaleContext,
    StaleRequest,
    StalePolicy,
    InvalidProject,
    InvalidPatch,
    CapacityExceeded,
    DuplicateRequest,
    DuplicateBatch,
    EditorUnavailable,
    CollaborationDenied,
    RecoveryRequired,
    ExitInProgress,
}

impl ToolsError {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::InvalidCommand => "invalid_command",
            Self::InvalidReply => "invalid_reply",
            Self::BridgeUnavailable => "bridge_unavailable",
            Self::BridgeBusy => "bridge_busy",
            Self::StaleSession => "stale_session",
            Self::UnknownResult => "unknown_result",
            Self::RequestTimeout => "request_timeout",
            Self::StaleContext => "stale_context",
            Self::StaleRequest => "stale_request",
            Self::StalePolicy => "stale_policy",
            Self::InvalidProject => "invalid_project",
            Self::InvalidPatch => "invalid_patch",
            Self::CapacityExceeded => "capacity_exceeded",
            Self::DuplicateRequest => "duplicate_request",
            Self::DuplicateBatch => "duplicate_batch",
            Self::EditorUnavailable => "editor_unavailable",
            Self::CollaborationDenied => "collaboration_denied",
            Self::RecoveryRequired => "recovery_required",
            Self::ExitInProgress => "exit_in_progress",
        }
    }
}

impl Serialize for ToolsError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.code())
    }
}

/// 冻结投影中的来源枚举：本批 IPC 入口只产生 local；
/// assistant/mcp 由后续批次的宿主内部窄入队门构造。
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ToolOrigin {
    Local,
    Assistant,
    Mcp,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ToolRequestName {
    ReadGraph,
    ListNodeTypes,
    ValidatePatch,
    EditGraph,
    ApplyProposal,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ToolOutputStatus {
    Read,
    Valid,
    Invalid,
    Preview,
    Committed,
    Applied,
    Rejected,
}

/// 前端显式终结排队请求的固定理由。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RejectCode {
    EditorUnavailable,
    StaleContext,
}

impl RejectCode {
    pub(crate) fn error(self) -> ToolsError {
        match self {
            Self::EditorUnavailable => ToolsError::EditorUnavailable,
            Self::StaleContext => ToolsError::StaleContext,
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(tag = "name", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum ToolCall {
    ReadGraph { arguments: ReadArguments },
    ListNodeTypes { arguments: ReadArguments },
    ValidatePatch { arguments: EditArguments },
    EditGraph { arguments: EditArguments },
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReadArguments {
    // 字段缺失按协议错误拒绝；只有显式 null 表示读取当前已获准项目。
    #[serde(deserialize_with = "deserialize_optional_context")]
    pub(crate) context: Option<ProjectContext>,
    pub(crate) batch_id: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EditArguments {
    pub(crate) context: ProjectContext,
    pub(crate) batch_id: String,
    pub(crate) patch: serde_json::Value,
}

/// 服务实际图前登记的不可变工具参数；origin 由宿主入口建立，不经 JSON 自填。
/// 编辑租约资格不入参：由入队入口按协作策略与工具名受信判定。
pub(crate) struct ToolCallParams {
    pub(crate) name: ToolRequestName,
    pub(crate) context: Option<ProjectContext>,
    pub(crate) batch_id: String,
    pub(crate) patch: Option<serde_json::Value>,
}

impl ToolCall {
    /// 拆出不可变参数；origin 由调用入口决定，命令 JSON 不携带 origin。
    pub(crate) fn into_params(self) -> ToolCallParams {
        match self {
            Self::ReadGraph { arguments } => ToolCallParams {
                name: ToolRequestName::ReadGraph,
                context: arguments.context,
                batch_id: arguments.batch_id,
                patch: None,
            },
            Self::ListNodeTypes { arguments } => ToolCallParams {
                name: ToolRequestName::ListNodeTypes,
                context: arguments.context,
                batch_id: arguments.batch_id,
                patch: None,
            },
            Self::ValidatePatch { arguments } => ToolCallParams {
                name: ToolRequestName::ValidatePatch,
                context: Some(arguments.context),
                batch_id: arguments.batch_id,
                patch: Some(arguments.patch),
            },
            Self::EditGraph { arguments } => ToolCallParams {
                name: ToolRequestName::EditGraph,
                context: Some(arguments.context),
                batch_id: arguments.batch_id,
                patch: Some(arguments.patch),
            },
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolRequestView {
    pub(crate) id: String,
    pub(crate) client_request_id: String,
    pub(crate) batch_id: String,
    pub(crate) name: ToolRequestName,
    pub(crate) origin: ToolOrigin,
    pub(crate) requires_edit: bool,
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolProposalView {
    pub(crate) id: String,
    pub(crate) request_id: String,
    pub(crate) batch_id: String,
    pub(crate) context: ProjectContext,
    pub(crate) origin: ToolOrigin,
    pub(crate) patch: serde_json::Value,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolDeliveryView {
    pub(crate) request_id: String,
    pub(crate) batch_id: String,
    pub(crate) context: ProjectContext,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolIssue {
    pub(crate) code: String,
    pub(crate) path: String,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GraphText {
    pub(crate) value: String,
    pub(crate) length: u64,
    pub(crate) truncated: bool,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GraphMedia {
    pub(crate) kind: String,
    pub(crate) mime_type: String,
    pub(crate) width: f64,
    pub(crate) height: f64,
    pub(crate) bytes: f64,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GraphNodeSummary {
    pub(crate) id: String,
    pub(crate) r#type: String,
    pub(crate) title: String,
    pub(crate) position: GraphPosition,
    pub(crate) width: f64,
    pub(crate) height: f64,
    pub(crate) text: Option<GraphText>,
    pub(crate) media: Option<GraphMedia>,
    /// 已通过 W2a 项目规则校验的完整规则节点内容。
    pub(crate) rule: serde_json::Value,
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GraphPosition {
    pub(crate) x: f64,
    pub(crate) y: f64,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GraphConnectionSummary {
    pub(crate) id: String,
    pub(crate) from_node_id: String,
    pub(crate) to_node_id: String,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GraphCounts {
    pub(crate) nodes: u64,
    pub(crate) connections: u64,
    pub(crate) media: u64,
    pub(crate) rules: u64,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GraphSummary {
    pub(crate) nodes: Vec<GraphNodeSummary>,
    pub(crate) connections: Vec<GraphConnectionSummary>,
    pub(crate) counts: GraphCounts,
    pub(crate) truncated: bool,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NodeParameter {
    pub(crate) path: String,
    pub(crate) kind: String,
    pub(crate) minimum: Option<f64>,
    pub(crate) maximum: Option<f64>,
    pub(crate) max_length: Option<u64>,
    pub(crate) values: Vec<String>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NodeTypeSummary {
    pub(crate) r#type: String,
    pub(crate) label: String,
    pub(crate) can_create: bool,
    pub(crate) editable_fields: Vec<String>,
    pub(crate) parameters: Vec<NodeParameter>,
    pub(crate) accepts_connections: bool,
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolOutput {
    pub(crate) request_id: String,
    pub(crate) batch_id: String,
    pub(crate) context: Option<ProjectContext>,
    pub(crate) status: ToolOutputStatus,
    pub(crate) graph: Option<GraphSummary>,
    pub(crate) node_types: Option<Vec<NodeTypeSummary>>,
    pub(crate) issues: Vec<ToolIssue>,
    pub(crate) proposal_id: Option<String>,
    pub(crate) code: Option<ToolsError>,
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolsState {
    pub(crate) revision: u64,
    pub(crate) document_revision: u64,
    pub(crate) document_session: Option<String>,
    pub(crate) context: Option<ProjectContext>,
    pub(crate) policy_revision: u64,
    pub(crate) collaboration_allowed: bool,
    pub(crate) pending: Vec<ToolRequestView>,
    pub(crate) proposals: Vec<ToolProposalView>,
    pub(crate) delivery: Option<ToolDeliveryView>,
    pub(crate) outputs: Vec<ToolOutput>,
    pub(crate) exit_blocked: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ToolsReceiptOperation {
    SetCollaboration,
    Request,
    Service,
    Reject,
    Approve,
    Dismiss,
    Acknowledge,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolsReceipt {
    pub(crate) operation: ToolsReceiptOperation,
    pub(crate) request_id: Option<String>,
    pub(crate) context: Option<ProjectContext>,
}

/// 一次整组编辑的完整前后项目；before 是该批一步撤销的受信基线。
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolsProject {
    pub(crate) request_id: String,
    pub(crate) context: ProjectContext,
    pub(crate) project_json: String,
    pub(crate) before_project_json: String,
}

impl fmt::Debug for ToolsProject {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 前后项目正文不进入调试输出。
        formatter
            .debug_struct("ToolsProject")
            .field("request_id", &self.request_id)
            .field("context", &self.context)
            .field("project_json", &"[redacted]")
            .field("before_project_json", &"[redacted]")
            .finish()
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolsReply {
    pub(crate) state: ToolsState,
    pub(crate) receipt: Option<ToolsReceipt>,
    pub(crate) project: Option<ToolsProject>,
}

impl fmt::Debug for ToolsReply {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 状态投影不进入调试输出；回执与已脱敏的项目摘要足够定位问题。
        formatter
            .debug_struct("ToolsReply")
            .field("state_revision", &self.state.revision)
            .field("pending", &self.state.pending.len())
            .field("proposals", &self.state.proposals.len())
            .field("outputs", &self.state.outputs.len())
            .field("receipt", &self.receipt)
            .field("project", &self.project)
            .finish()
    }
}

/// IPC 回包共用 `{ ok: true, reply } | { ok: false, code }` 一层结果。
/// 回包远大于错误码，箱体差异按协议形状保留。
#[allow(clippy::large_enum_variant)]
#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum ToolsIpcResult {
    Ok { ok: bool, reply: ToolsReply },
    Err { ok: bool, code: &'static str },
}

impl ToolsIpcResult {
    pub(crate) fn ok(reply: ToolsReply) -> Self {
        Self::Ok { ok: true, reply }
    }

    pub(crate) fn err(error: ToolsError) -> Self {
        Self::Err {
            ok: false,
            code: error.code(),
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum ToolsCommand {
    State {},
    SetCollaboration {
        context: ProjectContext,
        expected_policy_revision: u64,
        allowed: bool,
    },
    Request {
        client_request_id: String,
        call: ToolCall,
    },
    Service {
        request_id: String,
        expected_project_revision: u64,
        #[serde(deserialize_with = "deserialize_optional_context")]
        expected_context: Option<ProjectContext>,
        project_json: String,
    },
    Reject {
        request_id: String,
        code: RejectCode,
    },
    Approve {
        client_request_id: String,
        proposal_id: String,
        context: ProjectContext,
        expected_policy_revision: u64,
    },
    Dismiss {
        proposal_id: String,
        context: ProjectContext,
    },
    Acknowledge {
        request_id: String,
        context: ProjectContext,
    },
    Recover {
        request_id: String,
    },
}

impl fmt::Debug for ToolsCommand {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 项目正文与 patch 正文不进入调试输出。
        match self {
            Self::State {} => formatter.write_str("State"),
            Self::SetCollaboration {
                context,
                expected_policy_revision,
                allowed,
            } => formatter
                .debug_struct("SetCollaboration")
                .field("context", context)
                .field("expected_policy_revision", expected_policy_revision)
                .field("allowed", allowed)
                .finish(),
            Self::Request {
                client_request_id,
                call,
            } => formatter
                .debug_struct("Request")
                .field("client_request_id", client_request_id)
                .field("call", &ToolsCallDebug(call))
                .finish(),
            Self::Service {
                request_id,
                expected_project_revision,
                expected_context,
                ..
            } => formatter
                .debug_struct("Service")
                .field("request_id", request_id)
                .field("expected_project_revision", expected_project_revision)
                .field("expected_context", expected_context)
                .field("project_json", &"[redacted]")
                .finish(),
            Self::Reject { request_id, code } => formatter
                .debug_struct("Reject")
                .field("request_id", request_id)
                .field("code", code)
                .finish(),
            Self::Approve {
                client_request_id,
                proposal_id,
                context,
                expected_policy_revision,
            } => formatter
                .debug_struct("Approve")
                .field("client_request_id", client_request_id)
                .field("proposal_id", proposal_id)
                .field("context", context)
                .field("expected_policy_revision", expected_policy_revision)
                .finish(),
            Self::Dismiss {
                proposal_id,
                context,
            } => formatter
                .debug_struct("Dismiss")
                .field("proposal_id", proposal_id)
                .field("context", context)
                .finish(),
            Self::Acknowledge {
                request_id,
                context,
            } => formatter
                .debug_struct("Acknowledge")
                .field("request_id", request_id)
                .field("context", context)
                .finish(),
            Self::Recover { request_id } => formatter
                .debug_struct("Recover")
                .field("request_id", request_id)
                .finish(),
        }
    }
}

struct ToolsCallDebug<'a>(&'a ToolCall);

impl fmt::Debug for ToolsCallDebug<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (name, batch_id) = match &self.0 {
            ToolCall::ReadGraph { arguments } => ("read_graph", &arguments.batch_id),
            ToolCall::ListNodeTypes { arguments } => ("list_node_types", &arguments.batch_id),
            ToolCall::ValidatePatch { arguments } => ("validate_patch", &arguments.batch_id),
            ToolCall::EditGraph { arguments } => ("edit_graph", &arguments.batch_id),
        };
        formatter
            .debug_struct("ToolCall")
            .field("name", &name)
            .field("batch_id", &batch_id)
            .finish()
    }
}

fn deserialize_optional_context<'de, D>(deserializer: D) -> Result<Option<ProjectContext>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<ProjectContext>::deserialize(deserializer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_reject_unknown_fields_and_missing_null_fields() {
        // request 不存在 origin 字段：来源由宿主入口建立，不能由 JSON 自填。
        assert!(
            serde_json::from_str::<ToolsCommand>(
                r#"{"type":"request","clientRequestId":"c1","origin":"assistant","call":{"name":"read_graph","arguments":{"context":null,"batchId":"b1"}}}"#
            )
            .is_err()
        );
        // read/list 的 context 缺失与显式 null 必须区分。
        assert!(
            serde_json::from_str::<ToolsCommand>(
                r#"{"type":"request","clientRequestId":"c1","call":{"name":"read_graph","arguments":{"batchId":"b1"}}}"#
            )
            .is_err()
        );
        let parsed = serde_json::from_str::<ToolsCommand>(
            r#"{"type":"request","clientRequestId":"c1","call":{"name":"read_graph","arguments":{"context":null,"batchId":"b1"}}}"#,
        )
        .unwrap();
        match parsed {
            ToolsCommand::Request { call, .. } => match call {
                ToolCall::ReadGraph { arguments } => {
                    assert_eq!(arguments.context, None);
                    assert_eq!(arguments.batch_id, "b1");
                }
                _ => panic!("read_graph expected"),
            },
            _ => panic!("request expected"),
        }
        assert!(
            serde_json::from_str::<ToolsCommand>(
                r#"{"type":"service","requestId":"r1","expectedProjectRevision":1,"projectJson":"{}"}"#
            )
            .is_err()
        );
        assert!(
            serde_json::from_str::<ToolsCommand>(
                r#"{"type":"reject","requestId":"r1","code":"other"}"#
            )
            .is_err()
        );
        assert!(serde_json::from_str::<ToolsCommand>(r#"{"type":"state","extra":1}"#).is_err());
    }

    #[test]
    fn reply_and_output_shapes_carry_explicit_nulls() {
        let state = ToolsState {
            revision: 1,
            document_revision: 1,
            document_session: None,
            context: None,
            policy_revision: 1,
            collaboration_allowed: false,
            pending: Vec::new(),
            proposals: Vec::new(),
            delivery: None,
            outputs: Vec::new(),
            exit_blocked: false,
        };
        let value = serde_json::to_value(ToolsIpcResult::ok(ToolsReply {
            state,
            receipt: None,
            project: None,
        }))
        .unwrap();
        assert_eq!(value["ok"], serde_json::Value::Bool(true));
        assert_eq!(value["reply"]["receipt"], serde_json::Value::Null);
        assert_eq!(value["reply"]["project"], serde_json::Value::Null);
        assert_eq!(
            value["reply"]["state"]["documentSession"],
            serde_json::Value::Null
        );
        assert_eq!(value["reply"]["state"]["context"], serde_json::Value::Null);
        assert_eq!(value["reply"]["state"]["delivery"], serde_json::Value::Null);
        let error = serde_json::to_value(ToolsIpcResult::err(ToolsError::StaleContext)).unwrap();
        assert_eq!(
            error,
            serde_json::json!({ "ok": false, "code": "stale_context" })
        );
        let output = serde_json::to_value(ToolOutput {
            request_id: "treq-1".into(),
            batch_id: "b1".into(),
            context: None,
            status: ToolOutputStatus::Read,
            graph: None,
            node_types: None,
            issues: Vec::new(),
            proposal_id: None,
            code: None,
        })
        .unwrap();
        assert_eq!(output["graph"], serde_json::Value::Null);
        assert_eq!(output["nodeTypes"], serde_json::Value::Null);
        assert_eq!(output["proposalId"], serde_json::Value::Null);
        assert_eq!(output["code"], serde_json::Value::Null);
        assert_eq!(output["status"], serde_json::json!("read"));
    }
}
