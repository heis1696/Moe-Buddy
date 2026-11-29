//! W2c 修订 3 冻结的 MCP 控制协议线格式。
//! 命令、嵌套字段与回包逐层拒绝未知字段；null 字段必须显式传递；
//! 状态投影与通知绝不携带 Bearer token，连接详情只在 start 成功回包或
//! 显式 connection 读取中出现。

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::generation::protocol::ProjectContext;
use crate::workbench_tools::protocol::ToolsError;

/// MCP 固定协议版本；不支持其他版本，也不宣称 SSE。
pub(crate) const PROTOCOL_VERSION: &str = "2025-03-26";

/// ToolsError 全集加 MCP 控制专用封闭码。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum McpError {
    Tools(ToolsError),
    StaleControl,
    ServerUnavailable,
    /// 协议保留码：当前流程不产生，冻结全集含它以对齐前端 McpError。
    #[allow(dead_code)]
    ResourceBusy,
    StartFailed,
}

impl McpError {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Tools(error) => error.code(),
            Self::StaleControl => "stale_control",
            Self::ServerUnavailable => "server_unavailable",
            Self::ResourceBusy => "resource_busy",
            Self::StartFailed => "start_failed",
        }
    }
}

impl From<ToolsError> for McpError {
    fn from(error: ToolsError) -> Self {
        Self::Tools(error)
    }
}

impl Serialize for McpError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.code())
    }
}

/// 固定状态投影；恰好这 11 个字段，不含 token 与会话标识。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpState {
    pub(crate) revision: u64,
    pub(crate) control_revision: u64,
    pub(crate) document_revision: u64,
    pub(crate) document_session: Option<String>,
    pub(crate) context: Option<ProjectContext>,
    pub(crate) enabled: bool,
    pub(crate) server_id: Option<String>,
    pub(crate) endpoint: Option<String>,
    pub(crate) client_connected: bool,
    pub(crate) active_resources: u64,
    pub(crate) exit_blocked: bool,
}

#[derive(Clone, PartialEq, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum McpCommand {
    State {},
    Start {
        context: ProjectContext,
        expected_control_revision: u64,
    },
    Stop {
        expected_control_revision: u64,
    },
    Connection {},
}

impl fmt::Debug for McpCommand {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 授权绑定细节足以定位问题；不复制正文。
        match self {
            Self::State {} => formatter.write_str("State"),
            Self::Start {
                context,
                expected_control_revision,
            } => formatter
                .debug_struct("Start")
                .field("context", context)
                .field("expected_control_revision", expected_control_revision)
                .finish(),
            Self::Stop {
                expected_control_revision,
            } => formatter
                .debug_struct("Stop")
                .field("expected_control_revision", expected_control_revision)
                .finish(),
            Self::Connection {} => formatter.write_str("Connection"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum McpReceiptOperation {
    Start,
    Stop,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpReceipt {
    pub(crate) operation: McpReceiptOperation,
    pub(crate) server_id: Option<String>,
}

/// 连接详情：只在 start 成功回包或显式 connection 读取可非 null。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpConnection {
    pub(crate) server_id: String,
    pub(crate) endpoint: String,
    pub(crate) token: String,
    pub(crate) protocol_version: &'static str,
}

impl fmt::Debug for McpConnection {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // token 不进入调试输出。
        formatter
            .debug_struct("McpConnection")
            .field("server_id", &self.server_id)
            .field("endpoint", &self.endpoint)
            .field("token", &"[redacted]")
            .field("protocol_version", &self.protocol_version)
            .finish()
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpReply {
    pub(crate) state: McpState,
    pub(crate) receipt: Option<McpReceipt>,
    pub(crate) connection: Option<McpConnection>,
}

/// IPC 回包共用 `{ ok: true, reply } | { ok: false, code }` 一层结果。
/// 回包远大于错误码，箱体差异按协议形状保留。
#[allow(clippy::large_enum_variant)]
#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum McpIpcResult {
    Ok { ok: bool, reply: McpReply },
    Err { ok: bool, code: &'static str },
}

impl McpIpcResult {
    pub(crate) fn ok(reply: McpReply) -> Self {
        Self::Ok { ok: true, reply }
    }

    pub(crate) fn err(error: McpError) -> Self {
        Self::Err {
            ok: false,
            code: error.code(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_reject_unknown_fields_and_missing_fields() {
        assert!(
            serde_json::from_str::<McpCommand>(
                r#"{"type":"start","context":{"projectId":"wp-1","openGeneration":1,"graphVersion":1},"expectedControlRevision":1,"extra":true}"#
            )
            .is_err()
        );
        assert!(serde_json::from_str::<McpCommand>(r#"{"type":"stop"}"#).is_err());
        assert!(serde_json::from_str::<McpCommand>(r#"{"type":"state","revision":1}"#).is_err());
        assert!(serde_json::from_str::<McpCommand>(r#"{"type":"listen"}"#).is_err());
        let start = serde_json::from_str::<McpCommand>(
            r#"{"type":"start","context":{"projectId":"wp-1","openGeneration":1,"graphVersion":1},"expectedControlRevision":2}"#,
        )
        .unwrap();
        assert_eq!(
            start,
            McpCommand::Start {
                context: ProjectContext {
                    project_id: "wp-1".into(),
                    open_generation: 1,
                    graph_version: 1,
                },
                expected_control_revision: 2,
            }
        );
    }

    #[test]
    fn state_projection_has_exactly_eleven_fields_and_never_carries_token() {
        let state = McpState {
            revision: 1,
            control_revision: 1,
            document_revision: 1,
            document_session: None,
            context: None,
            enabled: true,
            server_id: Some("srv-1".into()),
            endpoint: Some("127.0.0.1:39201".into()),
            client_connected: false,
            active_resources: 0,
            exit_blocked: false,
        };
        let value = serde_json::to_value(&state).unwrap();
        let mut keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "activeResources",
                "clientConnected",
                "context",
                "controlRevision",
                "documentRevision",
                "documentSession",
                "enabled",
                "endpoint",
                "exitBlocked",
                "revision",
                "serverId"
            ]
        );
        let rendered = format!("{state:?}");
        assert!(!rendered.contains("secret-token"));
        let connection = McpConnection {
            server_id: "srv-1".into(),
            endpoint: "127.0.0.1:39201".into(),
            token: "secret-token".into(),
            protocol_version: PROTOCOL_VERSION,
        };
        let rendered = format!("{connection:?}");
        assert!(!rendered.contains("secret-token"));
    }

    #[test]
    fn ipc_result_shapes() {
        let reply = McpReply {
            state: McpState {
                revision: 1,
                control_revision: 1,
                document_revision: 1,
                document_session: None,
                context: None,
                enabled: false,
                server_id: None,
                endpoint: None,
                client_connected: false,
                active_resources: 0,
                exit_blocked: false,
            },
            receipt: None,
            connection: None,
        };
        let value = serde_json::to_value(McpIpcResult::ok(reply)).unwrap();
        assert_eq!(value["ok"], serde_json::Value::Bool(true));
        assert_eq!(value["reply"]["receipt"], serde_json::Value::Null);
        assert_eq!(value["reply"]["connection"], serde_json::Value::Null);
        assert_eq!(
            value["reply"]["state"]["documentSession"],
            serde_json::Value::Null
        );
        let error = serde_json::to_value(McpIpcResult::err(McpError::StaleControl)).unwrap();
        assert_eq!(
            error,
            serde_json::json!({ "ok": false, "code": "stale_control" })
        );
    }
}
