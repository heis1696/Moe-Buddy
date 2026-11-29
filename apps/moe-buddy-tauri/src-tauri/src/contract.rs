use serde::{Deserialize, Serialize};

#[derive(Clone, Serialize)]
pub(super) struct Snapshot {
    pub revision: u64,
    #[serde(rename = "activeBuddyId")]
    pub active_buddy_id: Option<String>,
    #[serde(rename = "buddiesRevision")]
    pub buddies_revision: u64,
    pub buddies: Vec<BuddyView>,
    #[serde(rename = "activeBuddyPersona")]
    pub active_buddy_persona: Option<String>,
    #[serde(rename = "buddyCommit")]
    pub buddy_commit: Option<BuddyCommitView>,
    #[serde(rename = "activeSessionId")]
    pub active_session_id: Option<String>,
    #[serde(rename = "sessionsRevision")]
    pub sessions_revision: u64,
    #[serde(rename = "sessionIsolationAllowed")]
    pub session_isolation_allowed: bool,
    pub sessions: Vec<SessionView>,
    #[serde(rename = "presentationRevision")]
    pub presentation_revision: u64,
    pub mode: String,
    pub revoked: bool,
    pub chat: ChatView,
    #[serde(rename = "closeConfirmation")]
    pub close_confirmation: bool,
    #[serde(rename = "closeIntent")]
    pub close_intent: Option<CloseIntent>,
    #[serde(rename = "managementDraft")]
    pub management_draft: ManagementDraftView,
    #[serde(rename = "managementExit")]
    pub management_exit: Option<ManagementExitView>,
    #[serde(rename = "managementDiscardedVersion")]
    pub management_discarded_version: Option<u64>,
    #[serde(rename = "chatDraft")]
    pub chat_draft: ChatDraftView,
    #[serde(rename = "activePreset")]
    pub active_preset: String,
    #[serde(rename = "externalTransmissionAllowed")]
    pub external_transmission_allowed: bool,
    pub presets: Vec<PresetView>,
    pub memories: Vec<MemoryView>,
    pub diagnostics: Vec<DiagnosticView>,
    pub notice: Option<String>,
    #[serde(rename = "modelSettings")]
    pub model_settings: Option<ModelSettingsView>,
    #[serde(rename = "persistenceEnabled")]
    pub persistence_enabled: bool,
    /// 应用级连接目录的修订栅栏；连接命令必须携带发起时的值。
    #[serde(rename = "connectionsRevision")]
    pub connections_revision: u64,
    /// 应用级连接目录的非秘密视图；撤权后为空。
    pub connections: Vec<ConnectionView>,
    /// 当前伙伴的聊天用途配置；未配置模型或撤权时为 null。
    #[serde(rename = "chatUsage")]
    pub chat_usage: Option<ChatUsageView>,
    /// 最近一次连接测试的宿主视图；无在途探测且无已发布结果时为 null。
    #[serde(rename = "connectionTest")]
    pub connection_test: Option<ConnectionTestView>,
}

/// 一次连接测试的宿主视图：状态、收到的 HTTP 状态码与耗时。不含响应正文、
/// 凭据或除固定安全说明之外的任何服务返回内容。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ConnectionTestView {
    pub connection_id: String,
    /// 受理时复验通过的连接版本；回执按同一版本发布。
    pub connection_version: u64,
    /// 用途模型；null 表示只探测连接本身。
    pub model: Option<String>,
    /// `pending | passed | unauthorized | rejected | server_error | unreachable`。
    pub status: String,
    pub http_status: Option<u16>,
    pub elapsed_ms: u64,
    /// 宿主给出的固定安全中文说明。
    pub message: String,
}

/// 应用级连接预设的非秘密视图。`hasApiKey` 只报告本次进程是否持有凭据，
/// 永不回显正文；`usedBy` 列出引用该连接的全部用途。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ConnectionView {
    pub id: String,
    pub name: String,
    pub protocol: String,
    /// 保存的服务地址；完整请求路径见 [`ChatUsageView::endpoint`]。
    pub endpoint: String,
    /// `complete`（历史完整端点，原样发送）或 `service_root`（按协议解析路径）。
    pub endpoint_kind: String,
    pub version: u64,
    pub has_api_key: bool,
    pub used_by: Vec<ConnectionUseView>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ConnectionUseView {
    /// 用途种类；当前只有 `buddy_chat`。
    pub kind: String,
    pub buddy_id: String,
    pub buddy_label: String,
}

/// 伙伴聊天用途的非秘密配置：`source` 为 `connection`（引用连接）或
/// `inline`（历史内联端点）。`endpoint` 是解析后的完整聊天请求路径。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ChatUsageView {
    pub source: String,
    pub connection_id: Option<String>,
    pub endpoint: String,
    pub model: String,
    /// 按名称有序的受支持参数。
    pub parameters: Vec<ParameterView>,
}

/// 参数的线格式：`kind` 为 `number | integer | boolean | text`。整数以十进制
/// 字符串表示，避免超出 JavaScript 安全整数范围时丢失精度。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ParameterView {
    pub name: String,
    pub kind: String,
    pub value: serde_json::Value,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BuddyCommitView {
    pub kind: String,
    pub from_buddy_id: String,
    pub from_revision: u64,
    pub to_buddy_id: String,
    pub to_revision: u64,
    pub management_version: u64,
}

#[derive(Clone, Serialize)]
pub(super) struct SessionView {
    pub id: String,
    pub label: String,
    pub archived: bool,
    pub status: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BuddyView {
    pub id: String,
    pub label: String,
    pub profile_revision: u64,
    pub persona_revision: u64,
    pub model_revision: u64,
}

#[derive(Clone, Serialize)]
pub(super) struct PresetView {
    pub id: String,
    pub label: String,
    pub provider: String,
    pub model: String,
    pub endpoint: String,
}

#[derive(Clone, Serialize)]
pub(super) struct MemoryView {
    pub id: String,
    pub revision: u64,
    pub text: String,
}

#[derive(Clone, Serialize)]
pub(super) struct DiagnosticView {
    pub sequence: u64,
    pub run: String,
    pub event: String,
    pub status: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ModelSettingsView {
    pub endpoint: String,
    pub model: String,
    pub persona: String,
    pub allow_transmission: bool,
    pub has_api_key: bool,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ManagementDraftView {
    pub version: u64,
    pub dirty: bool,
    pub kind: ManagementDraftKind,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum ManagementDraftKind {
    #[default]
    None,
    General,
    BuddyCreate,
    BuddyRename,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ManagementExitView {
    pub version: u64,
    pub intent: CloseIntent,
}

/// Body-free chat draft projection: the current revision plus the latest
/// authoritative discard receipt and bounded per-session watermarks. It never
/// carries draft text or queue state.
#[derive(Clone, Serialize)]
pub(super) struct ChatDraftView {
    pub revision: u64,
    pub discard: Option<ChatDraftDiscardView>,
    pub sessions: Vec<ChatDraftSessionView>,
}

/// Latest draft-change revision and latest explicit discard revision for one
/// live logical session. `discardedRevision` is null until an explicit discard
/// consumes that session's unsent text.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ChatDraftSessionView {
    pub id: String,
    pub revision: u64,
    pub discarded_revision: Option<u64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ChatDraftDiscardView {
    pub revision: u64,
    pub session_ids: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum CloseIntent {
    CloseChat,
    QuitApplication,
}

#[derive(Clone, Serialize)]
pub(super) struct ChatView {
    pub draft: String,
    pub messages: Vec<MessageView>,
    pub status: String,
    pub failure: Option<String>,
}

#[derive(Clone, Serialize)]
pub(super) struct MessageView {
    pub role: String,
    pub text: String,
}

#[derive(Clone, Serialize)]
pub(super) struct Failure {
    pub code: String,
    pub message: String,
    pub disposition: String,
}

#[derive(Clone, Serialize)]
pub(super) struct DispatchResult {
    pub snapshot: Option<Snapshot>,
    pub error: Option<Failure>,
}

#[derive(Clone, Serialize)]
#[serde(untagged)]
pub(super) enum SnapshotEnvelope {
    Main(Box<DispatchResult>),
    Bubble(BubbleSnapshotResult),
    Menu(MenuSnapshotResult),
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BubbleSnapshotResult {
    pub snapshot: Option<BubbleSnapshotView>,
    pub error: Option<Failure>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MenuSnapshotResult {
    pub snapshot: Option<MenuSnapshotView>,
    pub error: Option<Failure>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BubbleSnapshotView {
    pub revision: u64,
    pub presentation_revision: u64,
    pub mode: String,
    pub revoked: bool,
    pub notice: Option<String>,
    pub active_buddy_id: Option<String>,
    pub buddies_revision: u64,
    pub active_session_id: Option<String>,
    pub sessions_revision: u64,
    pub active_preset: String,
    pub external_transmission_allowed: bool,
    pub close_confirmation: bool,
    pub chat: BubbleChatView,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BubbleChatView {
    pub draft: String,
    pub status: String,
    pub failure: Option<String>,
    pub recent_messages: Vec<MessageView>,
    pub total_messages: usize,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MenuSnapshotView {
    pub revision: u64,
    pub presentation_revision: u64,
    pub revoked: bool,
    pub notice: Option<String>,
    pub buddy_label: Option<String>,
    pub active_buddy_id: Option<String>,
    pub buddies_revision: u64,
    pub active_preset: String,
    pub external_transmission_allowed: bool,
    pub close_confirmation: bool,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FrameSnapshot {
    pub resource_generation: u64,
    pub playback_generation: u64,
    pub presentation_sequence: u64,
    pub source: String,
    pub clip_id: Option<String>,
    pub frame_index: Option<u8>,
    pub width: u32,
    pub height: u32,
    pub paused: bool,
    pub faulted: bool,
}

impl FrameSnapshot {
    pub(super) fn builtin(frame_index: u8, paused: bool, faulted: bool) -> Self {
        Self::builtin_with_sequence(frame_index, paused, faulted, 1)
    }

    pub(super) fn builtin_with_sequence(
        frame_index: u8,
        paused: bool,
        faulted: bool,
        presentation_sequence: u64,
    ) -> Self {
        Self {
            resource_generation: 1,
            playback_generation: 1,
            presentation_sequence,
            source: "builtin".into(),
            clip_id: Some("idle-four-frame".into()),
            frame_index: Some(frame_index),
            width: 320,
            height: 320,
            paused,
            faulted,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MaterialDescriptor {
    pub frame_count: u8,
    pub frame_duration_ms: u64,
    pub clip_duration_ms: u64,
}

pub(super) fn material_descriptor() -> &'static MaterialDescriptor {
    static DESCRIPTOR: std::sync::OnceLock<MaterialDescriptor> = std::sync::OnceLock::new();
    DESCRIPTOR.get_or_init(|| {
        serde_json::from_str(include_str!("../../src/core/contract-fixture.json"))
            .expect("valid shared IPC/material contract fixture")
    })
}
