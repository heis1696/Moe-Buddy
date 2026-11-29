//! W2b 生成任务的固定线格式与入参校验。
//! 命令、嵌套对象与回包逐层拒绝未知字段；null 字段必须显式传 null。

use std::fmt;

use serde::{Deserialize, Serialize};

pub(crate) const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_ID_BYTES: usize = 128;
const MAX_SESSION_CHARS: usize = 256;
const MAX_MODEL_CHARS: usize = 256;
const MAX_PROMPT_CHARS: usize = 4096;

/// 显式可空的入参包装：字段缺失按协议错误拒绝，只有显式 null 才表示空。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ExplicitNull<T>(pub Option<T>);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for ExplicitNull<T> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        Option::<T>::deserialize(deserializer).map(Self)
    }
}

/// 固定安全错误码；W2a 七种桥错误加 W2b 生成专用码。
/// 冻结全集中的部分码由协议保留，宿主当前流程可能不产生。
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum GenerationError {
    InvalidCommand,
    BridgeUnavailable,
    BridgeBusy,
    StaleSession,
    StaleContext,
    StaleCatalog,
    StaleBinding,
    StaleTask,
    InvalidProject,
    InvalidParameters,
    UnsupportedPreset,
    CredentialUnavailable,
    TransmissionDenied,
    CapacityExceeded,
    DuplicateRequest,
    TaskUnavailable,
    ResultUnavailable,
    ResourceBusy,
    ExitInProgress,
}

impl GenerationError {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::InvalidCommand => "invalid_command",
            Self::BridgeUnavailable => "bridge_unavailable",
            Self::BridgeBusy => "bridge_busy",
            Self::StaleSession => "stale_session",
            Self::StaleContext => "stale_context",
            Self::StaleCatalog => "stale_catalog",
            Self::StaleBinding => "stale_binding",
            Self::StaleTask => "stale_task",
            Self::InvalidProject => "invalid_project",
            Self::InvalidParameters => "invalid_parameters",
            Self::UnsupportedPreset => "unsupported_preset",
            Self::CredentialUnavailable => "credential_unavailable",
            Self::TransmissionDenied => "transmission_denied",
            Self::CapacityExceeded => "capacity_exceeded",
            Self::DuplicateRequest => "duplicate_request",
            Self::TaskUnavailable => "task_unavailable",
            Self::ResultUnavailable => "result_unavailable",
            Self::ResourceBusy => "resource_busy",
            Self::ExitInProgress => "exit_in_progress",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Purpose {
    Image,
    Video,
}

impl Purpose {
    pub(crate) fn index(self) -> usize {
        match self {
            Self::Image => 0,
            Self::Video => 1,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProjectContext {
    pub(crate) project_id: String,
    pub(crate) open_generation: u64,
    pub(crate) graph_version: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Position {
    pub(crate) x: f64,
    pub(crate) y: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ReceiptOperation {
    Attach,
    SyncProject,
    Authorize,
    Revoke,
    Submit,
    Cancel,
    Refresh,
    Acknowledge,
    AdoptResult,
}

#[derive(PartialEq, Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GenerationReceipt {
    pub(crate) operation: ReceiptOperation,
    pub(crate) context: Option<ProjectContext>,
    pub(crate) task_id: Option<String>,
    pub(crate) request_id: Option<String>,
}

#[derive(PartialEq, Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PresetSummary {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) protocol: String,
    pub(crate) endpoint: String,
    pub(crate) default_model: String,
    pub(crate) credential_available: bool,
    pub(crate) supported_purposes: Vec<Purpose>,
}

#[derive(PartialEq, Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BindingView {
    pub(crate) purpose: Purpose,
    pub(crate) preset_id: String,
    pub(crate) model: String,
    pub(crate) binding_revision: u64,
    pub(crate) catalog_revision: u64,
    pub(crate) transmission_allowed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TaskStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TaskDelivery {
    NotSent,
    Unconfirmed,
    ResponseReceived,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TaskCode {
    CancelledLocally,
    SourceChanged,
    ProviderRejected,
    TransportUnknown,
    InvalidMedia,
    CapacityExceeded,
    StartFailed,
}

impl TaskCode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::CancelledLocally => "cancelled_locally",
            Self::SourceChanged => "source_changed",
            Self::ProviderRejected => "provider_rejected",
            Self::TransportUnknown => "transport_unknown",
            Self::InvalidMedia => "invalid_media",
            Self::CapacityExceeded => "capacity_exceeded",
            Self::StartFailed => "start_failed",
        }
    }
}

#[derive(PartialEq, Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskView {
    pub(crate) id: String,
    pub(crate) request_id: String,
    pub(crate) revision: u64,
    pub(crate) source: ProjectContext,
    pub(crate) source_node_id: Option<String>,
    pub(crate) purpose: Purpose,
    pub(crate) preset_id: String,
    pub(crate) model: String,
    pub(crate) binding_revision: u64,
    pub(crate) status: TaskStatus,
    pub(crate) delivery: TaskDelivery,
    pub(crate) progress: Option<f64>,
    pub(crate) resource_busy: bool,
    pub(crate) can_refresh: bool,
    pub(crate) result_available: bool,
    pub(crate) acknowledged: bool,
    pub(crate) code: Option<&'static str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BindingEpochs {
    pub(crate) image: u64,
    pub(crate) video: u64,
}

#[derive(PartialEq, Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GenerationState {
    pub(crate) revision: u64,
    pub(crate) context: Option<ProjectContext>,
    pub(crate) catalog_revision: u64,
    pub(crate) document_revision: u64,
    pub(crate) document_session: Option<String>,
    pub(crate) binding_epochs: BindingEpochs,
    pub(crate) presets: Vec<PresetSummary>,
    pub(crate) bindings: Vec<BindingView>,
    pub(crate) tasks: Vec<TaskView>,
    pub(crate) exit_blocked: bool,
    pub(crate) active_resources: u32,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GenerationResult {
    pub(crate) task_id: String,
    pub(crate) source: ProjectContext,
    pub(crate) purpose: Purpose,
    pub(crate) mime_type: String,
    pub(crate) bytes: u64,
    pub(crate) data_url: String,
}

impl fmt::Debug for GenerationResult {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 媒体字节不进入调试输出。
        formatter
            .debug_struct("GenerationResult")
            .field("task_id", &self.task_id)
            .field("source", &self.source)
            .field("purpose", &self.purpose)
            .field("mime_type", &self.mime_type)
            .field("bytes", &self.bytes)
            .field("data_url", &"[redacted]")
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GenerationProject {
    pub(crate) context: ProjectContext,
    pub(crate) project_json: String,
}

impl fmt::Debug for GenerationProject {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 项目正文不进入调试输出。
        formatter
            .debug_struct("GenerationProject")
            .field("context", &self.context)
            .field("project_json", &"[redacted]")
            .finish()
    }
}

#[derive(PartialEq, Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GenerationReply {
    pub(crate) state: GenerationState,
    pub(crate) receipt: Option<GenerationReceipt>,
    pub(crate) result: Option<GenerationResult>,
    pub(crate) project: Option<GenerationProject>,
}

/// IPC 回包共用 `{ ok: true, reply } | { ok: false, code }` 一层结果。
/// 回包远大于错误码，箱体差异按协议形状保留。
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub(crate) enum GenerationIpcResult {
    Ok { ok: bool, reply: GenerationReply },
    Err { ok: bool, code: &'static str },
}

impl GenerationIpcResult {
    pub(crate) fn ok(reply: GenerationReply) -> Self {
        Self::Ok { ok: true, reply }
    }

    pub(crate) fn err(error: GenerationError) -> Self {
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
pub(crate) enum GenerationCommand {
    State,
    Attach {
        session: String,
    },
    SyncProject {
        expected_project_revision: u64,
        // 字段缺失按协议错误拒绝；只有显式 null 表示建立新 context。
        // derive 对缺失字段默认走 lenient missing_field，Option 字段
        // 必须经 deserialize_with 强制存在。
        #[serde(deserialize_with = "deserialize_expected_context")]
        expected_context: Option<ProjectContext>,
        project_json: String,
    },
    Authorize {
        context: ProjectContext,
        catalog_revision: u64,
        expected_binding_revision: u64,
        preset_id: String,
        purpose: Purpose,
        model: String,
    },
    Revoke {
        context: ProjectContext,
        purpose: Purpose,
        expected_binding_revision: u64,
    },
    Submit {
        context: ProjectContext,
        binding_revision: u64,
        request_id: String,
        purpose: Purpose,
        source_node_id: ExplicitNull<String>,
        prompt: String,
        size: String,
        seconds: ExplicitNull<u8>,
    },
    Cancel {
        task_id: String,
        expected_task_revision: u64,
    },
    Refresh {
        task_id: String,
        expected_task_revision: u64,
    },
    Acknowledge {
        task_id: String,
        expected_task_revision: u64,
    },
    Result {
        context: ProjectContext,
        task_id: String,
        expected_task_revision: u64,
    },
    AdoptResult {
        context: ProjectContext,
        task_id: String,
        expected_task_revision: u64,
        natural_width: u64,
        natural_height: u64,
        position: Position,
    },
    ReadProject {
        context: ProjectContext,
    },
}

impl fmt::Debug for GenerationCommand {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 项目正文与提示词不进入调试输出；ids、版本与参数足够定位问题。
        match self {
            Self::State => formatter.write_str("State"),
            Self::Attach { session } => formatter
                .debug_struct("Attach")
                .field("session", session)
                .finish(),
            Self::SyncProject {
                expected_project_revision,
                expected_context,
                ..
            } => formatter
                .debug_struct("SyncProject")
                .field("expected_project_revision", expected_project_revision)
                .field("expected_context", expected_context)
                .field("project_json", &"[redacted]")
                .finish(),
            Self::Authorize {
                context,
                catalog_revision,
                expected_binding_revision,
                preset_id,
                purpose,
                model,
            } => formatter
                .debug_struct("Authorize")
                .field("context", context)
                .field("catalog_revision", catalog_revision)
                .field("expected_binding_revision", expected_binding_revision)
                .field("preset_id", preset_id)
                .field("purpose", purpose)
                .field("model", model)
                .finish(),
            Self::Revoke {
                context,
                purpose,
                expected_binding_revision,
            } => formatter
                .debug_struct("Revoke")
                .field("context", context)
                .field("purpose", purpose)
                .field("expected_binding_revision", expected_binding_revision)
                .finish(),
            Self::Submit {
                context,
                binding_revision,
                request_id,
                purpose,
                source_node_id,
                size,
                seconds,
                ..
            } => formatter
                .debug_struct("Submit")
                .field("context", context)
                .field("binding_revision", binding_revision)
                .field("request_id", request_id)
                .field("purpose", purpose)
                .field("source_node_id", source_node_id)
                .field("prompt", &"[redacted]")
                .field("size", size)
                .field("seconds", seconds)
                .finish(),
            Self::Cancel {
                task_id,
                expected_task_revision,
            } => formatter
                .debug_struct("Cancel")
                .field("task_id", task_id)
                .field("expected_task_revision", expected_task_revision)
                .finish(),
            Self::Refresh {
                task_id,
                expected_task_revision,
            } => formatter
                .debug_struct("Refresh")
                .field("task_id", task_id)
                .field("expected_task_revision", expected_task_revision)
                .finish(),
            Self::Acknowledge {
                task_id,
                expected_task_revision,
            } => formatter
                .debug_struct("Acknowledge")
                .field("task_id", task_id)
                .field("expected_task_revision", expected_task_revision)
                .finish(),
            Self::Result {
                context,
                task_id,
                expected_task_revision,
            } => formatter
                .debug_struct("Result")
                .field("context", context)
                .field("task_id", task_id)
                .field("expected_task_revision", expected_task_revision)
                .finish(),
            Self::AdoptResult {
                context,
                task_id,
                expected_task_revision,
                natural_width,
                natural_height,
                position,
            } => formatter
                .debug_struct("AdoptResult")
                .field("context", context)
                .field("task_id", task_id)
                .field("expected_task_revision", expected_task_revision)
                .field("natural_width", natural_width)
                .field("natural_height", natural_height)
                .field("position", position)
                .finish(),
            Self::ReadProject { context } => formatter
                .debug_struct("ReadProject")
                .field("context", context)
                .finish(),
        }
    }
}

/// sync_project 的 expectedContext：显式 null → None，值 → Some；
/// 字段缺失由 derive 按 missing field 拒绝。
fn deserialize_expected_context<'de, D>(deserializer: D) -> Result<Option<ProjectContext>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<ProjectContext>::deserialize(deserializer)
}

pub(crate) fn valid_identifier(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_ID_BYTES
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'_' | b'-'))
}

pub(crate) fn valid_session(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= MAX_SESSION_CHARS
        && !value.chars().any(char::is_control)
}

pub(crate) fn valid_model(value: &str) -> bool {
    let count = value.chars().count();
    (1..=MAX_MODEL_CHARS).contains(&count) && !value.chars().any(char::is_control)
}

pub(crate) fn valid_prompt(value: &str) -> bool {
    let count = value.chars().count();
    (1..=MAX_PROMPT_CHARS).contains(&count)
        && !value
            .chars()
            .any(|character| character.is_control() && !matches!(character, '\n' | '\r' | '\t'))
}

pub(crate) fn valid_revision(value: u64) -> bool {
    (1..=MAX_SAFE_INTEGER).contains(&value)
}

pub(crate) fn valid_natural_dimension(value: u64) -> bool {
    (1..=100_000).contains(&value)
}

pub(crate) fn valid_position_value(value: f64) -> bool {
    value.is_finite() && (-1_000_000.0..=1_000_000.0).contains(&value)
}

pub(crate) const IMAGE_SIZES: [&str; 3] = ["1024x1024", "1536x1024", "1024x1536"];
pub(crate) const VIDEO_SIZES: [&str; 2] = ["1280x720", "720x1280"];
pub(crate) const VIDEO_SECONDS: [u8; 3] = [4, 8, 12];

pub(crate) fn valid_size(purpose: Purpose, size: &str) -> bool {
    match purpose {
        Purpose::Image => IMAGE_SIZES.contains(&size),
        Purpose::Video => VIDEO_SIZES.contains(&size),
    }
}

pub(crate) fn valid_seconds(purpose: Purpose, seconds: Option<u8>) -> bool {
    match purpose {
        Purpose::Image => seconds.is_none(),
        Purpose::Video => seconds.is_some_and(|value| VIDEO_SECONDS.contains(&value)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_reject_unknown_fields_and_missing_null_fields() {
        assert!(
            serde_json::from_str::<GenerationCommand>(
                r#"{"type":"submit","context":null,"bindingRevision":1,"requestId":"r1","purpose":"image","prompt":"p","size":"1024x1024","seconds":null,"extra":1}"#
            )
            .is_err()
        );
        // sourceNodeId 缺失与 seconds 缺失都按协议错误拒绝。
        assert!(
            serde_json::from_str::<GenerationCommand>(
                r#"{"type":"submit","context":null,"bindingRevision":1,"requestId":"r1","purpose":"image","prompt":"p","size":"1024x1024","seconds":null}"#
            )
            .is_err()
        );
        assert!(
            serde_json::from_str::<GenerationCommand>(
                r#"{"type":"submit","context":null,"bindingRevision":1,"requestId":"r1","purpose":"image","sourceNodeId":null,"prompt":"p","size":"1024x1024"}"#
            )
            .is_err()
        );
        let parsed = serde_json::from_str::<GenerationCommand>(
            r#"{"type":"submit","context":{"projectId":"p","openGeneration":1,"graphVersion":1},"bindingRevision":2,"requestId":"r1","purpose":"video","sourceNodeId":null,"prompt":"p","size":"1280x720","seconds":8}"#,
        )
        .unwrap();
        match parsed {
            GenerationCommand::Submit {
                source_node_id,
                seconds,
                ..
            } => {
                assert_eq!(source_node_id, ExplicitNull(None));
                assert_eq!(seconds, ExplicitNull(Some(8)));
            }
            _ => panic!("submit command expected"),
        }
    }

    #[test]
    fn validation_rules_match_the_frozen_protocol() {
        assert!(valid_identifier("task-1"));
        assert!(valid_identifier("a:b_c-d"));
        assert!(!valid_identifier(""));
        assert!(!valid_identifier("_lead"));
        assert!(!valid_identifier(&"a".repeat(129)));
        assert!(valid_session("session-1"));
        assert!(!valid_session(""));
        assert!(!valid_session("bad\nsession"));
        assert!(valid_model("synthetic-model"));
        assert!(!valid_model(""));
        assert!(!valid_model("bad\r\nmodel"));
        assert!(valid_prompt("line1\nline2\tend"));
        assert!(!valid_prompt(""));
        assert!(!valid_prompt("bad\u{0}prompt"));
        assert!(!valid_prompt("好的 \u{7}控制"));
        assert!(!valid_revision(0));
        assert!(!valid_revision(MAX_SAFE_INTEGER + 1));
        assert!(valid_size(Purpose::Image, "1024x1024"));
        assert!(!valid_size(Purpose::Image, "1280x720"));
        assert!(valid_seconds(Purpose::Image, None));
        assert!(!valid_seconds(Purpose::Image, Some(4)));
        assert!(valid_seconds(Purpose::Video, Some(12)));
        assert!(!valid_seconds(Purpose::Video, None));
        assert!(valid_natural_dimension(1) && valid_natural_dimension(100_000));
        assert!(!valid_natural_dimension(0) && !valid_natural_dimension(100_001));
        assert!(valid_position_value(-1_000_000.0));
        assert!(!valid_position_value(1_000_000.5));
        assert!(!valid_position_value(f64::NAN));
    }

    #[test]
    fn ipc_result_keeps_exact_envelope_shapes() {
        let reply = GenerationReply {
            state: GenerationState {
                revision: 1,
                context: None,
                catalog_revision: 1,
                document_revision: 1,
                document_session: None,
                binding_epochs: BindingEpochs { image: 1, video: 1 },
                presets: Vec::new(),
                bindings: Vec::new(),
                tasks: Vec::new(),
                exit_blocked: false,
                active_resources: 0,
            },
            receipt: None,
            result: None,
            project: None,
        };
        let ok = serde_json::to_value(GenerationIpcResult::ok(reply)).unwrap();
        assert_eq!(ok, serde_json::json!({ "ok": true, "reply": ok["reply"] }));
        let error =
            serde_json::to_value(GenerationIpcResult::err(GenerationError::StaleContext)).unwrap();
        assert_eq!(
            error,
            serde_json::json!({ "ok": false, "code": "stale_context" })
        );
    }
}
