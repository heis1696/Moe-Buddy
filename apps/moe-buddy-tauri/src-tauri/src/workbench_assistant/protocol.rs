//! W2c 修订 3 冻结的内置助手控制协议。
//! 命令、嵌套字段与回包逐层拒绝未知字段；null 字段必须显式传递；
//! 状态投影只含固定码与有界文字，不含 Key、端点凭据、模型原文或工具正文。

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::generation::protocol::ProjectContext;
use crate::workbench_tools::protocol::ToolsError;

/// ToolsError 全集加助手专用封闭码。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AssistantError {
    Tools(ToolsError),
    StaleCatalog,
    StaleBinding,
    UnsupportedPreset,
    CredentialUnavailable,
    TransmissionDenied,
    RunUnavailable,
    ResourceBusy,
}

impl AssistantError {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Tools(error) => error.code(),
            Self::StaleCatalog => "stale_catalog",
            Self::StaleBinding => "stale_binding",
            Self::UnsupportedPreset => "unsupported_preset",
            Self::CredentialUnavailable => "credential_unavailable",
            Self::TransmissionDenied => "transmission_denied",
            Self::RunUnavailable => "run_unavailable",
            Self::ResourceBusy => "resource_busy",
        }
    }
}

impl From<ToolsError> for AssistantError {
    fn from(error: ToolsError) -> Self {
        Self::Tools(error)
    }
}

impl Serialize for AssistantError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.code())
    }
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssistantPreset {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) protocol: String,
    pub(crate) endpoint: String,
    pub(crate) default_model: String,
    pub(crate) credential_available: bool,
    pub(crate) supported: bool,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssistantBinding {
    pub(crate) context: ProjectContext,
    pub(crate) preset_id: String,
    pub(crate) model: String,
    pub(crate) endpoint: String,
    pub(crate) catalog_revision: u64,
    pub(crate) transmission_allowed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AssistantRunStatus {
    Queued,
    Running,
    WaitingTools,
    Succeeded,
    Failed,
    Cancelled,
    Unknown,
}

impl AssistantRunStatus {
    pub(crate) fn terminal(self) -> bool {
        matches!(
            self,
            Self::Succeeded | Self::Failed | Self::Cancelled | Self::Unknown
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AssistantDelivery {
    NotSent,
    Unconfirmed,
    ResponseReceived,
}

impl AssistantDelivery {
    fn strength(self) -> u8 {
        match self {
            Self::NotSent => 0,
            Self::Unconfirmed => 1,
            Self::ResponseReceived => 2,
        }
    }

    /// 已发生的传输证据只能加强、不能被后续本地判定抹掉。
    pub(crate) fn strongest(self, observed: Self) -> Self {
        if observed.strength() > self.strength() {
            observed
        } else {
            self
        }
    }
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssistantRun {
    pub(crate) id: String,
    pub(crate) request_id: String,
    pub(crate) revision: u64,
    pub(crate) source: Option<ProjectContext>,
    pub(crate) preset_id: String,
    pub(crate) model: String,
    pub(crate) status: AssistantRunStatus,
    pub(crate) delivery: AssistantDelivery,
    pub(crate) resource_busy: bool,
    pub(crate) acknowledged: bool,
    pub(crate) message: Option<String>,
    pub(crate) code: Option<&'static str>,
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssistantState {
    pub(crate) revision: u64,
    pub(crate) document_revision: u64,
    pub(crate) document_session: Option<String>,
    pub(crate) context: Option<ProjectContext>,
    pub(crate) catalog_revision: u64,
    pub(crate) presets: Vec<AssistantPreset>,
    pub(crate) binding_revision: u64,
    pub(crate) binding: Option<AssistantBinding>,
    pub(crate) runs: Vec<AssistantRun>,
    pub(crate) active_resources: u32,
    pub(crate) exit_blocked: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AssistantReceiptOperation {
    Authorize,
    Revoke,
    Submit,
    Cancel,
    Acknowledge,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssistantReceipt {
    pub(crate) operation: AssistantReceiptOperation,
    pub(crate) request_id: Option<String>,
    pub(crate) run_id: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssistantReply {
    pub(crate) state: AssistantState,
    pub(crate) receipt: Option<AssistantReceipt>,
}

impl fmt::Debug for AssistantReply {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 状态投影只保留计数；回执 ID 足以定位，不输出模型文字。
        formatter
            .debug_struct("AssistantReply")
            .field("state_revision", &self.state.revision)
            .field("runs", &self.state.runs.len())
            .field("binding_revision", &self.state.binding_revision)
            .field("receipt", &self.receipt)
            .finish()
    }
}

/// IPC 回包共用 `{ ok: true, reply } | { ok: false, code }` 一层结果。
#[allow(clippy::large_enum_variant)]
#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum AssistantIpcResult {
    Ok { ok: bool, reply: AssistantReply },
    Err { ok: bool, code: &'static str },
}

impl AssistantIpcResult {
    pub(crate) fn ok(reply: AssistantReply) -> Self {
        Self::Ok { ok: true, reply }
    }

    pub(crate) fn err(error: AssistantError) -> Self {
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
pub(crate) enum AssistantCommand {
    State {},
    Authorize {
        context: ProjectContext,
        catalog_revision: u64,
        expected_binding_revision: u64,
        preset_id: String,
        model: String,
    },
    Revoke {
        context: ProjectContext,
        expected_binding_revision: u64,
    },
    Submit {
        context: ProjectContext,
        catalog_revision: u64,
        binding_revision: u64,
        request_id: String,
        prompt: String,
    },
    Cancel {
        run_id: String,
        expected_run_revision: u64,
    },
    Acknowledge {
        run_id: String,
        expected_run_revision: u64,
    },
}

impl fmt::Debug for AssistantCommand {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 用户指令正文不进入调试输出。
        match self {
            Self::State {} => formatter.write_str("State"),
            Self::Authorize {
                context,
                catalog_revision,
                expected_binding_revision,
                preset_id,
                model,
            } => formatter
                .debug_struct("Authorize")
                .field("context", context)
                .field("catalog_revision", catalog_revision)
                .field("expected_binding_revision", expected_binding_revision)
                .field("preset_id", preset_id)
                .field("model", model)
                .finish(),
            Self::Revoke {
                context,
                expected_binding_revision,
            } => formatter
                .debug_struct("Revoke")
                .field("context", context)
                .field("expected_binding_revision", expected_binding_revision)
                .finish(),
            Self::Submit {
                context,
                catalog_revision,
                binding_revision,
                request_id,
                ..
            } => formatter
                .debug_struct("Submit")
                .field("context", context)
                .field("catalog_revision", catalog_revision)
                .field("binding_revision", binding_revision)
                .field("request_id", request_id)
                .field("prompt", &"[redacted]")
                .finish(),
            Self::Cancel {
                run_id,
                expected_run_revision,
            }
            | Self::Acknowledge {
                run_id,
                expected_run_revision,
            } => formatter
                .debug_struct("CancelOrAcknowledge")
                .field("run_id", run_id)
                .field("expected_run_revision", expected_run_revision)
                .finish(),
        }
    }
}
