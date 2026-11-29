use std::collections::BTreeMap;
use std::error::Error;
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc, mpsc::SyncSender};
use std::thread;
use std::time::{Duration, Instant};

use crate::contract::{
    BubbleChatView, BubbleSnapshotResult, BubbleSnapshotView, BuddyView, ChatDraftDiscardView,
    ChatDraftSessionView, ChatDraftView, ChatUsageView, CloseIntent, ConnectionUseView,
    ConnectionView, DiagnosticView, DispatchResult, Failure, FrameSnapshot, ManagementDraftKind,
    ManagementDraftView, ManagementExitView, MemoryView, MenuSnapshotResult, MenuSnapshotView,
    ModelSettingsView, ParameterView, PresetView, SessionView, Snapshot, SnapshotEnvelope,
};
use moe_agent_runtime::animation::{
    AnimationAction, AnimationClip, AnimationDefinition, AnimationNode, AnimationSpec, Animator,
    ClipCapabilities, ClipPlayer, PlaybackAck, PlaybackAdvance, PlaybackMode, PlaybackPosition,
};
use moe_chat_app::{
    Action, AppSnapshot, ChatApplication, MAX_SESSION_ID_BYTES, ModelSettings, PanelKind,
    PanelVisibility,
};
use moe_desktop_adapters::storage::{BuddyDraftRevision, BuddyStorage, BuddyStorageError};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, tray::TrayIconBuilder};

#[cfg(windows)]
use crate::hit_mask::{apply_hit_mask, poll_cursor_passthrough};

const QUEUE_CAPACITY: usize = 32;
const CLOSE_QUEUE_CAPACITY: usize = 8;
const MAX_COMMAND_BYTES: usize = 32_768;
const MAX_HIT_CELLS: usize = 256 * 256;
const MAX_MANAGEMENT_DRAFT_VERSION: u64 = 9_007_199_254_740_991;
const MAX_PRESENTATION_SEQUENCE: u64 = 9_007_199_254_740_991;
const RETENTION_MAINTENANCE_INTERVAL: Duration = Duration::from_secs(30);
const TRAY_ID: &str = "moe-buddy-tray";
const PROTOTYPE_THEME_EVENT: &str = "prototype://theme";
const PROTOTYPE_THEME_TARGETS: [&str; 4] = ["pet", "bubble", "menu", "workbench"];
const BUBBLE_RECENT_MESSAGES: usize = 3;
const BUBBLE_SNAPSHOT_EVENT: &str = "prototype://snapshot-bubble";
const MENU_SNAPSHOT_EVENT: &str = "prototype://snapshot-menu";
const BUBBLE_OPEN_EVENT: &str = "prototype://bubble";
const MENU_OPEN_EVENT: &str = "prototype://menu";
const MAIN_NAVIGATE_EVENT: &str = "prototype://navigate";
const BUBBLE_OPENING_EVENT: &str = "prototype://bubble-opening";
/// 退出待处理时，先把已经受理的普通命令与关闭命令处理掉，避免越过刚排队的草稿。
const MAX_DRAIN_PER_TURN: usize = QUEUE_CAPACITY + CLOSE_QUEUE_CAPACITY;

use crate::contract::material_descriptor;
use crate::contract::{ChatView, MessageView};
use crate::generation::net::COMPLETION_CHANNEL_CAPACITY;
use crate::generation::protocol::{GenerationCommand, GenerationIpcResult};
use crate::generation::{GenerationCompletion, catalog as generation_catalog};
use crate::material::host::{MaterialCommand, MaterialHost, MaterialState};
use crate::workbench::{
    ProjectReply, WorkbenchCommand, WorkbenchProjectCommand, WorkbenchProjectView, WorkbenchState,
    WorkbenchView,
};

const GENERATION_EVENT: &str = "prototype://workbench-generation";
const TOOLS_EVENT: &str = "prototype://workbench-tools";
const ASSISTANT_EVENT: &str = "prototype://workbench-assistant";
const MCP_EVENT: &str = "prototype://workbench-mcp";

#[derive(Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum ChatCommand {
    CreateBuddy {
        label: String,
        persona: String,
        expected_management_draft_version: u64,
    },
    SwitchBuddy {
        id: String,
    },
    RenameBuddy {
        label: String,
        expected_management_draft_version: u64,
    },
    NewSession {
        expected_session_id: String,
        expected_sessions_revision: u64,
    },
    SwitchSession {
        id: String,
        expected_session_id: String,
        expected_sessions_revision: u64,
    },
    ArchiveSession {
        id: String,
        expected_session_id: String,
        expected_sessions_revision: u64,
    },
    SetDraft {
        text: String,
        expected_session_id: String,
        expected_sessions_revision: u64,
    },
    Send {
        expected_session_id: String,
        expected_sessions_revision: u64,
    },
    HideChat,
    CloseChat,
    ConfirmClose {
        discard: bool,
        #[serde(deserialize_with = "deserialize_required_close_intent")]
        expected_intent: Option<CloseIntent>,
    },
    ConfirmManagementDiscard {
        version: u64,
        intent: CloseIntent,
    },
    CancelManagementExit {
        version: u64,
        intent: CloseIntent,
    },
    Revoke,
    OpenPanel {
        panel: String,
    },
    HidePanel {
        panel: String,
    },
    ConfigureModel {
        endpoint: String,
        model: String,
        persona: String,
        allow_transmission: bool,
        #[serde(rename = "apiKey", default)]
        api_key: RequiredNullableString,
    },
    SelectPreset {
        id: String,
    },
    /// 新建应用级连接；标识由受信存储签发，调用方不提供。
    CreateConnection {
        name: String,
        protocol: String,
        endpoint: String,
        /// `complete`（历史完整端点）或 `service_root`（服务根地址）。
        endpoint_kind: String,
        expected_connections_revision: u64,
        #[serde(rename = "apiKey", default)]
        api_key: RequiredNullableString,
    },
    /// 编辑连接；地址或协议变化时 `apiKey` 为 null 会被拒绝。
    UpdateConnection {
        id: String,
        expected_version: u64,
        expected_connections_revision: u64,
        name: String,
        protocol: String,
        endpoint: String,
        endpoint_kind: String,
        #[serde(rename = "apiKey", default)]
        api_key: RequiredNullableString,
    },
    /// 删除连接；仍被引用时拒绝并在错误信息与快照中列出引用位置。
    DeleteConnection {
        id: String,
        expected_version: u64,
        expected_connections_revision: u64,
    },
    /// 把当前伙伴的聊天用途绑定到连接：连接给出地址，用途独立保存模型与参数。
    /// `expectedConnectionVersion` 是用户选中连接时看到的版本；过期即拒绝。
    BindChatUsage {
        connection_id: String,
        expected_connection_version: u64,
        model: String,
        parameters: Vec<ParameterView>,
        persona: String,
        allow_transmission: bool,
    },
    /// 连接测试：只校验并受理已保存连接的一次探测，网络请求在后台线程执行，
    /// 结果经宿主轮询写入快照 `connectionTest`。`model` 必须显式给出（字符串
    /// 或 null）；null 表示只探测连接本身，此时 `parameters` 必须为空。
    TestConnection {
        id: String,
        expected_version: u64,
        expected_connections_revision: u64,
        #[serde(default)]
        model: RequiredNullableString,
        parameters: Vec<ParameterView>,
    },
    Remember {
        text: String,
    },
    SearchMemories {
        query: String,
    },
    UpdateMemory {
        id: String,
        revision: u64,
        text: String,
    },
    DeleteMemory {
        id: String,
        revision: u64,
    },
    RefreshMemories,
    RefreshDiagnostics,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BuddyContext {
    expected_buddy_id: String,
    expected_buddies_revision: u64,
}

#[derive(Clone, Default)]
enum RequiredNullableString {
    #[default]
    Missing,
    Present(Option<String>),
}

impl<'de> Deserialize<'de> for RequiredNullableString {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        Option::<String>::deserialize(deserializer).map(Self::Present)
    }
}

impl Serialize for RequiredNullableString {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            Self::Missing => serializer.serialize_none(),
            Self::Present(value) => value.serialize(serializer),
        }
    }
}

impl RequiredNullableString {
    fn into_option(self) -> Result<Option<String>, ()> {
        match self {
            Self::Missing => Err(()),
            Self::Present(value) => Ok(value),
        }
    }
}

enum Request {
    Dispatch(ChatCommand, BuddyContext, mpsc::SyncSender<DispatchResult>),
    BubbleDispatch(ChatCommand, BuddyContext, mpsc::SyncSender<DispatchResult>),
    PrepareChatPanel(mpsc::SyncSender<Result<(), String>>),
    HitMask {
        width: u16,
        height: u16,
        alpha: Vec<u8>,
        frame: MaterialFrameTriple,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    MaterialCommand {
        command: MaterialCommand,
        context: BuddyContext,
        reply: mpsc::SyncSender<MaterialReply>,
    },
    MaterialPixels {
        frame: MaterialFrameTriple,
        reply: mpsc::SyncSender<Result<Vec<u8>, String>>,
    },
    MaterialState(mpsc::SyncSender<MaterialState>),
    TogglePause(mpsc::SyncSender<Result<(), String>>),
    Snapshot(mpsc::SyncSender<DispatchResult>),
    ManagementDraftState {
        version: u64,
        dirty: bool,
        kind: ManagementDraftKind,
        context: BuddyContext,
        reply: mpsc::SyncSender<Result<ManagementDraftAck, String>>,
    },
    SetVisibility {
        label: &'static str,
        visible: bool,
        context: Option<BuddyContext>,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MaterialFrameTriple {
    resource_generation: u64,
    playback_generation: u64,
    presentation_sequence: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MaterialReply {
    ok: bool,
    state: MaterialState,
    error: Option<Failure>,
}

/// 关闭/确认走独立的小队列：普通命令队列满时仍能受理关闭确认与取消。
enum CloseRequest {
    CloseChat {
        context: BuddyContext,
        reply: mpsc::SyncSender<DispatchResult>,
    },
    ConfirmClose {
        discard: bool,
        expected_intent: Option<CloseIntent>,
        context: BuddyContext,
        reply: mpsc::SyncSender<DispatchResult>,
    },
    ConfirmManagementDiscard {
        version: u64,
        intent: CloseIntent,
        context: BuddyContext,
        reply: mpsc::SyncSender<DispatchResult>,
    },
    CancelManagementExit {
        version: u64,
        intent: CloseIntent,
        context: BuddyContext,
        reply: mpsc::SyncSender<DispatchResult>,
    },
}

fn deserialize_required_close_intent<'de, D>(
    deserializer: D,
) -> Result<Option<CloseIntent>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<CloseIntent>::deserialize(deserializer)
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct ManagementDraftStatus {
    version: u64,
    dirty: bool,
    revoked: bool,
    discarded_version: Option<u64>,
    kind: ManagementDraftKind,
    context: Option<BuddyContext>,
}

#[derive(Default)]
struct ManagementDraftMailbox {
    status: Mutex<ManagementDraftStatus>,
}

impl ManagementDraftMailbox {
    fn update(
        &self,
        version: u64,
        dirty: bool,
        kind: ManagementDraftKind,
        context: BuddyContext,
    ) -> Result<ManagementDraftStatus, &'static str> {
        if version > MAX_MANAGEMENT_DRAFT_VERSION {
            return Err("management draft version exceeds the safe integer limit");
        }
        if dirty == (kind == ManagementDraftKind::None) {
            return Err("management draft kind does not match its dirty state");
        }
        let mut status = self
            .status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if status
            .context
            .as_ref()
            .is_some_and(|current| current != &context)
            && (status.dirty || version <= status.version)
        {
            return Err("management draft context is stale");
        }
        if status.revoked {
            if version > status.version {
                status.version = version;
                status.discarded_version = None;
                status.kind = kind;
                status.context = Some(context);
            }
            return Ok(status.clone());
        }
        if version < status.version {
            return Ok(status.clone());
        }
        if version == status.version {
            if status.dirty != dirty || status.kind != kind {
                return Err("management draft version was reused with different state");
            }
            return Ok(status.clone());
        }
        status.version = version;
        status.dirty = dirty;
        status.kind = kind;
        status.context = Some(context);
        status.discarded_version = None;
        Ok(status.clone())
    }

    fn current(&self) -> ManagementDraftStatus {
        self.status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    fn with_version<T>(
        &self,
        version: u64,
        action: impl FnOnce(&mut ManagementDraftStatus) -> T,
    ) -> Result<T, ManagementDraftStatus> {
        let mut status = self
            .status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if status.version != version {
            return Err(status.clone());
        }
        Ok(action(&mut status))
    }

    fn revoke(&self) -> ManagementDraftStatus {
        let mut status = self
            .status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        status.revoked = true;
        status.dirty = false;
        status.kind = ManagementDraftKind::None;
        status.discarded_version = None;
        status.clone()
    }

    fn confirm_discard(
        &self,
        version: u64,
    ) -> Result<ManagementDraftStatus, ManagementDraftStatus> {
        let mut status = self
            .status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if status.version != version {
            return Err(status.clone());
        }
        if status.dirty && !status.revoked {
            status.dirty = false;
            status.kind = ManagementDraftKind::None;
            status.discarded_version = Some(version);
        }
        Ok(status.clone())
    }

    fn rebind(
        &self,
        context: BuddyContext,
    ) -> Result<ManagementDraftStatus, ManagementDraftStatus> {
        let mut status = self
            .status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if status.dirty {
            return Err(status.clone());
        }
        status.context = Some(context);
        status.kind = ManagementDraftKind::None;
        status.discarded_version = None;
        Ok(status.clone())
    }

    fn coordinate_commit(
        &self,
        from: &BuddyContext,
        to: BuddyContext,
    ) -> Result<ManagementDraftStatus, ManagementDraftStatus> {
        let mut status = self
            .status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if status.context.as_ref() != Some(from) || status.revoked {
            return Err(status.clone());
        }
        status.context = Some(to);
        Ok(status.clone())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ExitIntent {
    CloseChat,
    QuitApplication,
}

impl ExitIntent {
    /// 退出强于只关闭聊天；后来的关闭请求不能把已受理的退出降级。
    fn precedence(self, other: Self) -> Self {
        if self == Self::QuitApplication || other == Self::QuitApplication {
            Self::QuitApplication
        } else {
            Self::CloseChat
        }
    }
}

fn close_intent(intent: ExitIntent) -> CloseIntent {
    match intent {
        ExitIntent::CloseChat => CloseIntent::CloseChat,
        ExitIntent::QuitApplication => CloseIntent::QuitApplication,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ExitRequest {
    id: u64,
    intent: ExitIntent,
    buddy_context: Option<BuddyContext>,
}

#[derive(Default)]
struct ExitMailboxState {
    next_id: u64,
    pending: Option<ExitRequest>,
}

/// 唯一的退出/原生关闭入口。槽位独立于普通命令队列，只保留最新意图，
/// 因此队列满时退出请求不会丢失，也不会被之后的普通聊天命令覆盖。
#[derive(Default)]
struct ExitMailbox {
    state: Mutex<ExitMailboxState>,
}

impl ExitMailbox {
    fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
    fn submit(&self, intent: ExitIntent) -> ExitRequest {
        self.submit_with_context(intent, None)
    }

    fn submit_with_context(
        &self,
        intent: ExitIntent,
        buddy_context: Option<BuddyContext>,
    ) -> ExitRequest {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.next_id = state.next_id.saturating_add(1).max(1);
        let request = ExitRequest {
            id: state.next_id,
            intent,
            buddy_context,
        };
        let (intent, buddy_context) =
            state
                .pending
                .as_ref()
                .map_or((intent, request.buddy_context.clone()), |pending| {
                    (
                        pending.intent.precedence(intent),
                        request
                            .buddy_context
                            .clone()
                            .or_else(|| pending.buddy_context.clone()),
                    )
                });
        let request = ExitRequest {
            intent,
            buddy_context,
            ..request
        };
        state.pending = Some(request.clone());
        request
    }

    fn take(&self) -> Option<ExitRequest> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .pending
            .take()
    }

    fn has_pending(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .pending
            .is_some()
    }
}

struct HostState {
    sender: SyncSender<Request>,
    close_sender: SyncSender<CloseRequest>,
    latest: Arc<Mutex<Snapshot>>,
    frame: Arc<Mutex<FrameSnapshot>>,
    exit: Arc<ExitMailbox>,
    workbench: Arc<WorkbenchState>,
    theme: ThemeCache,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum PrototypeThemeMode {
    Light,
    Dark,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrototypeTheme {
    hue: u16,
    chroma: f64,
    mode: PrototypeThemeMode,
}

impl PrototypeTheme {
    const DEFAULT: Self = Self {
        hue: 150,
        chroma: 1.0,
        mode: PrototypeThemeMode::Light,
    };

    fn validate(self) -> Result<Self, String> {
        if self.hue > 359 || !self.chroma.is_finite() || !(0.0..=1.6).contains(&self.chroma) {
            return Err("invalid prototype theme values".to_owned());
        }
        Ok(self)
    }
}

#[derive(Default)]
struct ThemeCacheState {
    theme: Option<PrototypeTheme>,
    revoked: bool,
}

#[derive(Clone, Default)]
struct ThemeCache(Arc<Mutex<ThemeCacheState>>);

#[derive(Debug)]
enum ThemeReportError<E> {
    Revoked,
    Emit(E),
}

impl ThemeCache {
    fn set_revoked(&self, revoked: bool) {
        self.0.lock().expect("theme mutex poisoned").revoked = revoked;
    }

    fn report<E>(
        &self,
        theme: PrototypeTheme,
        emit: impl FnOnce() -> Result<(), E>,
    ) -> Result<(), ThemeReportError<E>> {
        let mut state = self.0.lock().expect("theme mutex poisoned");
        if state.revoked {
            return Err(ThemeReportError::Revoked);
        }
        state.theme = Some(theme);
        emit().map_err(ThemeReportError::Emit)
    }

    fn revoke<E>(&self, emit: impl FnOnce() -> Result<(), E>) -> Result<(), E> {
        let mut state = self.0.lock().expect("theme mutex poisoned");
        state.revoked = true;
        state.theme = Some(PrototypeTheme::DEFAULT);
        emit()
    }

    fn current(&self) -> PrototypeTheme {
        self.0
            .lock()
            .expect("theme mutex poisoned")
            .theme
            .unwrap_or(PrototypeTheme::DEFAULT)
    }
}

fn prototype_theme_allowed(label: &str) -> bool {
    label == "main"
}

fn prototype_theme_read_allowed(label: &str) -> bool {
    matches!(label, "main" | "pet" | "bubble" | "menu" | "workbench")
}

fn project(app: &ChatApplication) -> Snapshot {
    let snapshot = app.snapshot();
    let chat_draft = app.chat_draft_snapshot();
    Snapshot {
        revision: snapshot.revision,
        active_buddy_id: Some(snapshot.companion.clone()),
        buddies_revision: 1,
        buddies: vec![BuddyView {
            id: snapshot.companion,
            label: "离线验收伙伴".to_owned(),
            profile_revision: 1,
            persona_revision: 1,
            model_revision: 1,
        }],
        active_buddy_persona: None,
        buddy_commit: None,
        active_session_id: snapshot.active_session_id,
        sessions_revision: snapshot.sessions_revision,
        session_isolation_allowed: snapshot.session_isolation_allowed,
        sessions: snapshot
            .sessions
            .into_iter()
            .map(|session| SessionView {
                id: session.id,
                label: session.label,
                archived: session.archived,
                status: session.status.as_str().to_owned(),
            })
            .collect(),
        presentation_revision: snapshot.revision,
        mode: snapshot.mode.to_owned(),
        revoked: snapshot.revoked,
        chat: ChatView {
            draft: snapshot.chat.draft,
            messages: snapshot
                .chat
                .messages
                .into_iter()
                .map(|message| MessageView {
                    role: message.role.as_str().to_owned(),
                    text: message.text,
                })
                .collect(),
            status: snapshot.chat.status.as_str().to_owned(),
            failure: snapshot.chat.failure,
        },
        close_confirmation: snapshot
            .panels
            .iter()
            .any(|panel| panel.kind == PanelKind::Chat && panel.confirmation),
        close_intent: None,
        management_draft: ManagementDraftView {
            version: 0,
            dirty: false,
            kind: ManagementDraftKind::None,
        },
        management_exit: None,
        management_discarded_version: None,
        chat_draft: ChatDraftView {
            revision: chat_draft.revision,
            discard: chat_draft.discard.map(|discard| ChatDraftDiscardView {
                revision: discard.revision,
                session_ids: discard.session_ids,
            }),
            sessions: chat_draft
                .sessions
                .into_iter()
                .map(|session| ChatDraftSessionView {
                    id: session.id,
                    revision: session.revision,
                    discarded_revision: session.discarded_revision,
                })
                .collect(),
        },
        active_preset: snapshot.active_preset,
        external_transmission_allowed: snapshot.external_transmission_allowed,
        presets: snapshot
            .presets
            .into_iter()
            .map(|preset| PresetView {
                id: preset.id,
                label: preset.label,
                provider: preset.provider,
                model: preset.model,
                endpoint: preset.endpoint,
            })
            .collect(),
        memories: snapshot
            .memories
            .into_iter()
            .map(|memory| MemoryView {
                id: memory.id,
                revision: memory.revision,
                text: memory.text,
            })
            .collect(),
        diagnostics: snapshot
            .diagnostics
            .into_iter()
            .map(|event| DiagnosticView {
                sequence: event.sequence,
                run: event.run,
                event: event.event,
                status: event.status,
            })
            .collect(),
        notice: snapshot.notice,
        model_settings: None,
        persistence_enabled: false,
        connections_revision: 1,
        connections: Vec::new(),
        chat_usage: app.chat_usage_settings().as_ref().map(chat_usage_view),
        connection_test: None,
    }
}

fn project_storage(storage: &BuddyStorage) -> Result<Snapshot, String> {
    let registry = storage
        .registry_snapshot()
        .map_err(|error| error.to_string())?;
    let active_id = storage
        .active_buddy_id()
        .map_err(|error| error.to_string())?
        .to_owned();
    let profile = storage
        .buddy_profile(&active_id)
        .map_err(|error| error.to_string())?;
    let app = storage
        .active_application()
        .map_err(|error| error.to_string())?;
    let mut projected = project(app);
    projected.active_buddy_id = Some(active_id.clone());
    projected.buddies_revision = registry.revision;
    projected.buddies = registry
        .buddies
        .into_iter()
        .map(|buddy| BuddyView {
            id: buddy.id,
            label: buddy.label,
            profile_revision: buddy.profile_revision,
            persona_revision: buddy.persona_revision,
            model_revision: buddy.model_revision,
        })
        .collect();
    projected.active_buddy_persona = Some(profile.persona().to_owned());
    // 连接目录是应用级配置：列出每条连接的全部引用，凭据状态由宿主在发布时补充。
    let catalog = storage
        .connection_catalog()
        .map_err(|error| error.to_string())?;
    projected.connections_revision = catalog.revision;
    projected.connections = Vec::with_capacity(catalog.connections.len());
    for connection in catalog.connections {
        let used_by = storage
            .connection_references(&connection.id)
            .map_err(|error| error.to_string())?
            .into_iter()
            .map(|reference| ConnectionUseView {
                kind: reference.kind.to_owned(),
                buddy_id: reference.owner_id,
                buddy_label: reference.owner_label,
            })
            .collect();
        projected.connections.push(ConnectionView {
            endpoint_kind: connection.endpoint_kind.as_str().to_owned(),
            has_api_key: false,
            used_by,
            id: connection.id,
            name: connection.name,
            protocol: connection.protocol,
            endpoint: connection.endpoint,
            version: connection.version,
        });
    }
    projected.chat_usage = storage
        .chat_usage_settings(&active_id)
        .map_err(|error| error.to_string())?
        .as_ref()
        .map(chat_usage_view);
    if projected.revoked {
        projected.active_buddy_id = None;
        projected.buddies.clear();
        projected.active_buddy_persona = None;
        projected.connections.clear();
        projected.chat_usage = None;
        projected.connection_test = None;
    }
    Ok(projected)
}

fn empty_snapshot() -> Snapshot {
    Snapshot {
        revision: 0,
        active_buddy_id: Some("offline-companion".into()),
        buddies_revision: 1,
        buddies: vec![BuddyView {
            id: "offline-companion".into(),
            label: "离线验收伙伴".into(),
            profile_revision: 1,
            persona_revision: 1,
            model_revision: 1,
        }],
        active_buddy_persona: None,
        buddy_commit: None,
        active_session_id: Some("session-1".into()),
        sessions_revision: 1,
        session_isolation_allowed: false,
        sessions: vec![SessionView {
            id: "session-1".into(),
            label: "会话 1".into(),
            archived: false,
            status: "ready".into(),
        }],
        presentation_revision: 0,
        mode: "offline".into(),
        revoked: false,
        chat: ChatView {
            draft: String::new(),
            messages: Vec::new(),
            status: "ready".into(),
            failure: None,
        },
        close_confirmation: false,
        close_intent: None,
        management_draft: ManagementDraftView {
            version: 0,
            dirty: false,
            kind: ManagementDraftKind::None,
        },
        management_exit: None,
        management_discarded_version: None,
        chat_draft: ChatDraftView {
            revision: 1,
            discard: None,
            sessions: Vec::new(),
        },
        active_preset: "offline-echo".into(),
        external_transmission_allowed: false,
        presets: Vec::new(),
        memories: Vec::new(),
        diagnostics: Vec::new(),
        notice: None,
        model_settings: None,
        persistence_enabled: false,
        connections_revision: 1,
        connections: Vec::new(),
        chat_usage: None,
        connection_test: None,
    }
}

fn decorate_snapshot(
    snapshot: &mut Snapshot,
    settings: Option<&ModelSettings>,
    has_api_key: bool,
    persistence_enabled: bool,
    host_notice: Option<String>,
) {
    snapshot.model_settings = settings.map(|settings| ModelSettingsView {
        endpoint: settings.endpoint.clone(),
        model: settings.model.clone(),
        persona: settings.persona.clone(),
        allow_transmission: settings.allow_transmission,
        has_api_key,
    });
    snapshot.persistence_enabled = persistence_enabled;
    if host_notice.is_some() {
        snapshot.notice = host_notice;
    }
}

fn chat_visibility(snapshot: &AppSnapshot) -> PanelVisibility {
    snapshot
        .panels
        .iter()
        .find(|panel| panel.kind == PanelKind::Chat)
        .map(|panel| panel.visibility)
        .unwrap_or(PanelVisibility::Closed)
}

/// 连接命令的原始字段；进入存储前统一做运行层校验。
struct ConnectionFields {
    name: String,
    protocol: String,
    endpoint: String,
    endpoint_kind: String,
}

/// `bind_chat_usage` 的业务字段；目标伙伴与修订来自命令上下文。
struct ChatUsageFields {
    connection_id: String,
    /// 用户选中连接时看到的版本；与当前目录不一致时不执行。
    expected_connection_version: u64,
    model: String,
    parameters: Vec<ParameterView>,
    persona: String,
    allow_transmission: bool,
}

/// 连接命令的目标及其乐观并发栅栏。
struct ConnectionTarget {
    id: String,
    expected_version: u64,
    expected_connections_revision: u64,
}

/// 用途参数的数量上限，与运行层预设扩展参数一致。
const MAX_USAGE_PARAMETERS: usize = 16;

/// 宿主可能写入快照 `connectionTest.status` 的全部取值；与契约夹具
/// `connectionTestStatuses` 逐项对齐（仅契约对齐测试使用）。
#[cfg(test)]
const CONNECTION_TEST_STATUSES: [&str; 6] = [
    "pending",
    "passed",
    "unauthorized",
    "rejected",
    "server_error",
    "unreachable",
];

/// 受理中的固定文案；结果未回来前快照只报告 pending。
const CONNECTION_TEST_PENDING_MESSAGE: &str = "正在测试连接…";

/// 连接测试的终态状态与固定安全说明。文案由宿主给定，不含响应正文、Key
/// 或地址以外的服务返回内容。
fn connection_test_outcome(
    verdict: moe_desktop_adapters::connection_probe::ProbeVerdict,
    http_status: Option<u16>,
    with_model: bool,
    with_key: bool,
) -> (&'static str, &'static str) {
    use moe_desktop_adapters::connection_probe::ProbeVerdict;
    match verdict {
        ProbeVerdict::Passed => {
            if with_model {
                ("passed", "模型与参数已被接受，服务返回成功。")
            } else {
                (
                    "passed",
                    "服务可达并接受了探测；完整验证请在绑定模型后再测试。",
                )
            }
        }
        ProbeVerdict::Unauthorized => (
            "unauthorized",
            if with_key {
                "服务拒绝了凭据，请检查该连接的 API Key。"
            } else {
                "该连接本次进程没有可用的 API Key，服务要求凭据。"
            },
        ),
        ProbeVerdict::Rejected => {
            if with_model {
                (
                    "rejected",
                    "服务可达，但拒绝了模型或参数；请检查模型名称与参数取值。",
                )
            } else if matches!(http_status, Some(300..=399)) {
                (
                    "rejected",
                    "服务要求重定向；连接测试不跟随跳转，请检查服务地址。",
                )
            } else {
                // 不带模型的探测被 4xx 拒绝：服务没有接受这次请求，也就没有证明
                // 凭据有效。按 `rejected` 如实收口并保留状态码，不写成通过。
                (
                    "rejected",
                    "端点已响应，但未接受这次不带模型的探测；凭据与模型仍待验证，绑定模型后再测试。",
                )
            }
        }
        ProbeVerdict::ServerError => ("server_error", "服务端出错，请稍后再试。"),
        ProbeVerdict::Unreachable => (
            "unreachable",
            "无法连接到服务或响应超时；请检查服务地址与网络。",
        ),
    }
}

fn model_settings_of(usage: &moe_chat_app::ChatUsageSettings) -> ModelSettings {
    ModelSettings {
        endpoint: usage.endpoint.clone(),
        model: usage.model.clone(),
        persona: usage.persona.clone(),
        allow_transmission: false,
    }
}

fn chat_usage_view(usage: &moe_chat_app::ChatUsageSettings) -> ChatUsageView {
    ChatUsageView {
        source: if usage.connection_id.is_some() {
            "connection"
        } else {
            "inline"
        }
        .to_owned(),
        connection_id: usage.connection_id.clone(),
        endpoint: usage.endpoint.clone(),
        model: usage.model.clone(),
        parameters: usage
            .parameters
            .iter()
            .map(|(name, value)| ParameterView {
                name: name.clone(),
                kind: parameter_kind(value).to_owned(),
                value: parameter_value(value),
            })
            .collect(),
    }
}

fn parameter_kind(value: &moe_agent_runtime::ExtensionValue) -> &'static str {
    match value {
        moe_agent_runtime::ExtensionValue::Number(_) => "number",
        moe_agent_runtime::ExtensionValue::Integer(_) => "integer",
        moe_agent_runtime::ExtensionValue::Boolean(_) => "boolean",
        moe_agent_runtime::ExtensionValue::Text(_) => "text",
    }
}

/// 整数以十进制字符串过线，超出 JavaScript 安全整数范围也不丢精度。
fn parameter_value(value: &moe_agent_runtime::ExtensionValue) -> serde_json::Value {
    match value {
        moe_agent_runtime::ExtensionValue::Number(number) => serde_json::json!(number),
        moe_agent_runtime::ExtensionValue::Integer(integer) => {
            serde_json::Value::String(integer.to_string())
        }
        moe_agent_runtime::ExtensionValue::Boolean(flag) => serde_json::Value::Bool(*flag),
        moe_agent_runtime::ExtensionValue::Text(text) => serde_json::Value::String(text.clone()),
    }
}

fn parse_connection(
    fields: ConnectionFields,
) -> Result<moe_agent_runtime::ConnectionConfig, (&'static str, String)> {
    let endpoint_kind = moe_agent_runtime::EndpointKind::parse(&fields.endpoint_kind).ok_or((
        "connection_invalid",
        "地址种类无效：只能是 complete（完整端点）或 service_root（服务根地址）".to_owned(),
    ))?;
    moe_agent_runtime::ConnectionConfig::new(
        fields.name,
        fields.protocol,
        fields.endpoint,
        endpoint_kind,
    )
    .map_err(|error| {
        (
            "connection_invalid",
            connection_error_message(&error).to_owned(),
        )
    })
}

/// 运行层校验失败的固定安全文案；不回显用户输入。
fn connection_error_message(error: &moe_agent_runtime::GatewayError) -> &'static str {
    match error {
        moe_agent_runtime::GatewayError::InvalidInput("invalid endpoint") => {
            "服务地址无效：需要 HTTPS（仅回环地址可用 HTTP），且不能含凭据、查询或片段"
        }
        moe_agent_runtime::GatewayError::InvalidInput(
            "service root must not be a complete chat endpoint",
        ) => "服务根地址不能已是完整请求路径；请去掉 /chat/completions，或把地址种类改为 complete",
        moe_agent_runtime::GatewayError::InvalidInput(
            "service root leaves no room for the chat path",
        ) => "服务根地址过长，追加聊天路径后超过地址长度上限",
        moe_agent_runtime::GatewayError::InvalidInput("invalid identifier") => "协议名称无效",
        moe_agent_runtime::GatewayError::InvalidInput("invalid text") => "连接名称无效",
        _ => "连接配置无效",
    }
}

/// 解析用途参数：`kind` 与取值类型必须匹配，再经运行层允许集合与范围校验。
fn parse_parameters(
    inputs: &[ParameterView],
) -> Result<BTreeMap<String, moe_agent_runtime::ExtensionValue>, (&'static str, String)> {
    if inputs.len() > MAX_USAGE_PARAMETERS {
        return Err((
            "invalid_parameters",
            format!("参数数量超过上限 {MAX_USAGE_PARAMETERS}"),
        ));
    }
    let mut parameters = BTreeMap::new();
    for input in inputs {
        use moe_agent_runtime::ExtensionValue;
        if parameters.contains_key(&input.name) {
            return Err(("invalid_parameters", "同一参数不能重复出现".to_owned()));
        }
        let value = match (input.kind.as_str(), &input.value) {
            ("number", serde_json::Value::Number(number)) => number
                .as_f64()
                .filter(|number| number.is_finite())
                .map(ExtensionValue::Number),
            ("integer", serde_json::Value::String(text)) => {
                text.parse::<i64>().ok().map(ExtensionValue::Integer)
            }
            ("boolean", serde_json::Value::Bool(flag)) => Some(ExtensionValue::Boolean(*flag)),
            ("text", serde_json::Value::String(text)) => Some(ExtensionValue::Text(text.clone())),
            _ => None,
        }
        .ok_or((
            "invalid_parameters",
            "参数种类与取值不匹配；整数需用十进制字符串表示".to_owned(),
        ))?;
        parameters.insert(input.name.clone(), value);
    }
    moe_agent_runtime::PresetConfig::validate_parameters(&parameters).map_err(|_| {
        (
            "unsupported_parameter",
            "存在不受支持的参数或取值超出范围；可用参数：temperature、top_p、frequency_penalty、presence_penalty、max_tokens、seed、reasoning_effort".to_owned(),
        )
    })?;
    Ok(parameters)
}

/// 宿主的窗口/事件效果抽象。生产实现直接调用 Tauri；测试实现记录受控效果，
/// 让协调逻辑可以沿生产入口回归，而不必在测试里重新实现一遍业务规则。
trait HostPort {
    fn show(&mut self, label: &str) -> Result<(), String>;
    fn hide(&mut self, label: &str) -> Result<(), String>;
    fn focus(&mut self, label: &str) -> Result<(), String>;
    fn unminimize(&mut self, label: &str) -> Result<(), String>;
    fn is_visible(&mut self, label: &str) -> Result<bool, String>;
    fn emit_snapshot(&mut self, snapshot: &Snapshot) -> Result<(), String>;
    fn emit_frame(&mut self, frame: FrameSnapshot) -> Result<(), String>;
    fn emit_material(&mut self, _state: MaterialState) -> Result<(), String> {
        Ok(())
    }
    fn emit_theme(&mut self, _theme: &PrototypeTheme) -> Result<(), String> {
        Ok(())
    }
    fn emit_workbench(&mut self, _state: WorkbenchView) -> Result<(), String> {
        Ok(())
    }
    fn emit_workbench_project(&mut self, _state: WorkbenchProjectView) -> Result<(), String> {
        Ok(())
    }

    /// 生成状态只携带 `{ revision }` 失效通知；默认实现供测试端口复用。
    fn emit_generation(&mut self, _revision: u64) {}

    /// 图工具状态只携带 `{ revision }` 失效通知；默认实现供测试端口复用。
    fn emit_tools(&mut self, _revision: u64) {}

    /// 内置助手状态只携带 `{ revision }` 失效通知；默认实现供测试端口复用。
    fn emit_assistant(&mut self, _revision: u64) {}

    /// MCP 控制状态只携带 `{ revision }` 失效通知；默认实现供测试端口复用。
    fn emit_mcp(&mut self, _revision: u64) {}
    fn apply_hit_mask(&mut self, width: u16, height: u16, alpha: &[u8]) -> Result<(), String>;
    fn poll_hit_mask(&mut self, width: u16, height: u16, alpha: &[u8]);
    fn notify_error(&mut self, code: &str);
    fn request_exit(&mut self, code: i32);
}

fn feedback_message(code: &str) -> &'static str {
    match code {
        "animation_progress_failed" => return "动画进度读取失败，已暂停播放。",
        "animation_progress_out_of_bounds" => return "动画进度超出素材范围，已暂停播放。",
        "animation_material_invalid" => return "动画素材描述无效，已暂停播放。",
        _ => {}
    }
    match code {
        "window_show_failed" => "无法显示聊天窗口，请从托盘重试。",
        "window_hide_failed" => "无法隐藏聊天窗口，请从托盘重试。",
        "animation_advance_failed" => "动画推进失败，已暂停播放。",
        "animation_pause_failed" => "动画暂停切换失败。",
        "animation_release_failed" => "动画资源未能正常释放，退出可能不完整。",
        "snapshot_emit_failed" => "桌面状态未能推送到界面。",
        "exit_failed" => "关闭或退出请求未能完成，窗口已保留。",
        "exit_request_failed" => "退出请求未能送达桌面宿主。",
        "tray_command_failed" => "托盘命令未送达桌面宿主，请稍后重试。",
        "host_state_unavailable" => "桌面宿主状态不可用。",
        _ => "桌面宿主操作失败。",
    }
}

fn material_descriptor_is_valid(descriptor: &crate::contract::MaterialDescriptor) -> bool {
    descriptor.frame_count > 0
        && descriptor.frame_duration_ms > 0
        && descriptor
            .frame_duration_ms
            .checked_mul(u64::from(descriptor.frame_count))
            == Some(descriptor.clip_duration_ms)
        && descriptor.clip_duration_ms > 0
}

fn frame_index_for_progress(
    elapsed_ms: Option<u64>,
    descriptor: &crate::contract::MaterialDescriptor,
) -> Result<Option<u8>, ()> {
    if !material_descriptor_is_valid(descriptor) {
        return Err(());
    }
    match elapsed_ms {
        None => Ok(None),
        Some(elapsed_ms) if elapsed_ms < descriptor.clip_duration_ms => {
            Ok(Some((elapsed_ms / descriptor.frame_duration_ms) as u8))
        }
        Some(_) => Err(()),
    }
}

struct TauriPort {
    handle: AppHandle,
    theme: ThemeCache,
}

impl TauriPort {
    fn new(handle: AppHandle, theme: ThemeCache) -> Self {
        Self { handle, theme }
    }

    fn window(&self, label: &str) -> Result<tauri::WebviewWindow, String> {
        self.handle
            .get_webview_window(label)
            .ok_or_else(|| "window unavailable".to_owned())
    }
}

impl HostPort for TauriPort {
    fn show(&mut self, label: &str) -> Result<(), String> {
        self.window(label)?
            .show()
            .map_err(|_| "window show failed".to_owned())
    }

    fn hide(&mut self, label: &str) -> Result<(), String> {
        self.window(label)?
            .hide()
            .map_err(|_| "window hide failed".to_owned())
    }

    fn focus(&mut self, label: &str) -> Result<(), String> {
        self.window(label)?
            .set_focus()
            .map_err(|_| "window focus failed".to_owned())
    }

    fn unminimize(&mut self, label: &str) -> Result<(), String> {
        self.window(label)?
            .unminimize()
            .map_err(|_| "window restore failed".to_owned())
    }

    fn is_visible(&mut self, label: &str) -> Result<bool, String> {
        self.window(label)?
            .is_visible()
            .map_err(|_| "window visibility query failed".to_owned())
    }

    fn emit_snapshot(&mut self, snapshot: &Snapshot) -> Result<(), String> {
        self.theme.set_revoked(snapshot.revoked);
        let invalidation = SnapshotInvalidation {
            revision: snapshot.revision,
        };
        let succeeded = deliver_all(
            [
                ("main", "prototype://snapshot"),
                ("bubble", BUBBLE_SNAPSHOT_EVENT),
                ("menu", MENU_SNAPSHOT_EVENT),
            ],
            |(label, event)| {
                if self.handle.get_webview_window(label).is_some() {
                    self.handle.emit_to(label, event, invalidation).is_ok()
                } else {
                    true
                }
            },
        );
        if !succeeded {
            Err("snapshot event delivery failed".to_owned())
        } else {
            Ok(())
        }
    }

    fn emit_frame(&mut self, frame: FrameSnapshot) -> Result<(), String> {
        for label in ["main", "pet"] {
            if let Some(window) = self.handle.get_webview_window(label) {
                window
                    .emit("prototype://frame", frame.clone())
                    .map_err(|error| error.to_string())?;
            }
        }
        Ok(())
    }

    fn emit_material(&mut self, state: MaterialState) -> Result<(), String> {
        for label in ["main", "pet", "menu"] {
            if let Some(window) = self.handle.get_webview_window(label) {
                window
                    .emit("prototype://material", state.clone())
                    .map_err(|error| error.to_string())?;
            }
        }
        Ok(())
    }

    fn emit_theme(&mut self, theme: &PrototypeTheme) -> Result<(), String> {
        self.theme
            .revoke(|| emit_theme_targets(&self.handle, theme))
    }

    fn emit_workbench(&mut self, state: WorkbenchView) -> Result<(), String> {
        self.handle
            .emit_to("workbench", "prototype://workbench", state)
            .map_err(|_| "workbench event delivery failed".to_owned())
    }

    fn emit_workbench_project(&mut self, state: WorkbenchProjectView) -> Result<(), String> {
        self.handle
            .emit_to("workbench", "prototype://workbench-project", state)
            .map_err(|_| "workbench project event delivery failed".to_owned())
    }

    fn emit_generation(&mut self, revision: u64) {
        let _ = self.handle.emit_to(
            "workbench",
            GENERATION_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }

    fn emit_tools(&mut self, revision: u64) {
        let _ = self.handle.emit_to(
            "workbench",
            TOOLS_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }

    fn emit_assistant(&mut self, revision: u64) {
        let _ = self.handle.emit_to(
            "workbench",
            ASSISTANT_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }

    fn emit_mcp(&mut self, revision: u64) {
        let _ = self.handle.emit_to(
            "workbench",
            MCP_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }

    fn apply_hit_mask(&mut self, width: u16, height: u16, alpha: &[u8]) -> Result<(), String> {
        #[cfg(windows)]
        {
            apply_hit_mask(&self.handle, width, height, alpha)
        }
        #[cfg(not(windows))]
        {
            let _ = (width, height, alpha);
            Err("alpha hit masks are supported only by the Windows host".to_owned())
        }
    }

    fn poll_hit_mask(&mut self, width: u16, height: u16, alpha: &[u8]) {
        #[cfg(windows)]
        poll_cursor_passthrough(&self.handle, width, height, alpha);
        #[cfg(not(windows))]
        {
            let _ = (width, height, alpha);
        }
    }

    fn notify_error(&mut self, code: &str) {
        eprintln!("moe-buddy-tauri: {code}");
        if let Some(tray) = self.handle.tray_by_id(TRAY_ID) {
            // 托盘提示只使用固定安全文案，不回显宿主原始错误。
            let tooltip = format!("Moe Buddy：{}", feedback_message(code));
            if let Err(error) = tray.set_tooltip(Some(tooltip)) {
                eprintln!("moe-buddy-tauri: unable to update tray feedback: {error}");
            }
        }
    }

    fn request_exit(&mut self, code: i32) {
        self.handle.exit(code);
    }
}

fn emit_theme_targets(handle: &AppHandle, theme: &PrototypeTheme) -> Result<(), String> {
    if deliver_all(PROTOTYPE_THEME_TARGETS, |label| {
        handle.emit_to(label, PROTOTYPE_THEME_EVENT, theme).is_ok()
    }) {
        Ok(())
    } else {
        Err("theme event delivery failed".to_owned())
    }
}

fn deliver_all<T>(items: impl IntoIterator<Item = T>, mut deliver: impl FnMut(T) -> bool) -> bool {
    let mut succeeded = true;
    for item in items {
        if !deliver(item) {
            succeeded = false;
        }
    }
    succeeded
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
struct SnapshotInvalidation {
    revision: u64,
}

#[derive(Clone)]
struct PendingExit {
    intent: ExitIntent,
    request_id: u64,
    buddy_context: BuddyContext,
    chat_draft_revisions: Vec<BuddyDraftRevision>,
    management_draft_version: u64,
    management_discard_confirmed_version: Option<u64>,
    host_confirmation: bool,
}

struct HostWorkerContext {
    #[cfg(test)]
    model_settings: Option<ModelSettings>,
    persistence_enabled: bool,
    management_drafts: Arc<ManagementDraftMailbox>,
    workbench: Arc<WorkbenchState>,
    epoch_start_ms: u64,
    latest: Arc<Mutex<Snapshot>>,
    frame: Arc<Mutex<FrameSnapshot>>,
    generation_events: mpsc::Receiver<GenerationCompletion>,
}

/// 宿主协调器：业务状态、关闭确认、退出意图和受控窗口效果只看这一处。
/// 普通聊天命令、UI 关闭、原生关闭与托盘退出都经由它的受控入口。
struct HostWorker<P: HostPort> {
    app: Option<ChatApplication>,
    buddy_storage: Option<BuddyStorage>,
    animator: Option<Animator<FourFramePlayer>>,
    #[cfg(test)]
    player: FourFramePlayer,
    port: P,
    latest: Arc<Mutex<Snapshot>>,
    frame: Arc<Mutex<FrameSnapshot>>,
    material_host: MaterialHost,
    material_load: Option<MaterialLoadTask>,
    material_backend_error: Option<Box<dyn std::error::Error>>,
    pending_exit: Option<PendingExit>,
    management_drafts: Arc<ManagementDraftMailbox>,
    workbench: Arc<WorkbenchState>,
    management_status: ManagementDraftStatus,
    management_exit_version: Option<u64>,
    management_discarded_version: Option<u64>,
    buddy_commit: Option<crate::contract::BuddyCommitView>,
    shutdown_code: Option<i32>,
    last_frame: Option<FrameSnapshot>,
    presentation_sequence: u64,
    hit_mask: Option<(u16, u16, Vec<u8>, MaterialFrameTriple)>,
    hit_mask_clear_failed: bool,
    animation_faulted: bool,
    animation_error_reported: bool,
    model_settings: Option<ModelSettings>,
    model_key: Option<String>,
    /// 连接的本次进程凭据，按连接 ID 保管；不落盘、不进入快照正文。
    connection_keys: BTreeMap<String, ConnectionCredential>,
    /// 在途连接探测的账目；同一进程最多一个，回执须先复验再发布。连接变更、
    /// 删除或撤权只隐藏视图，账目保留到回执到达：请求已经发出，期间不接受
    /// 第二个探测。
    connection_probe: Option<PendingConnectionProbe>,
    /// 最近一次已受理或已完成的连接测试视图；撤权、删除或改址后立即隐藏。
    connection_test: Option<crate::contract::ConnectionTestView>,
    buddy_runtime: BTreeMap<String, BuddyRuntimeAuthorization>,
    model_requests: BTreeMap<String, PendingExternalRequest>,
    generation_events: mpsc::Receiver<GenerationCompletion>,
    /// 生成目录宿主代际：配置、凭据或选择每次实际变化都推进，A→B→A 不复用。
    generation_catalog_generation: u64,
    persistence_enabled: bool,
    host_notice: Option<String>,
    retention_notice: Option<String>,
    last_retention_maintenance: Instant,
    epoch_start_ms: u64,
    started: Instant,
}

#[derive(Clone, Default)]
struct BuddyRuntimeAuthorization {
    api_key: Option<String>,
    allow_transmission: bool,
}

/// 连接的本次进程凭据。`scope` 是录入 Key 时连接自身的协议、服务地址与地址
/// 种类；连接任一项变化后旧凭据不再可用，不会被发往新地址。范围与协议是否
/// 适配聊天无关：未适配聊天的连接同样保存与轮换 Key，聊天适用性在绑定或
/// 发送时单独检查。
#[derive(Clone)]
struct ConnectionCredential {
    key: String,
    scope: ConnectionCredentialScope,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ConnectionCredentialScope {
    protocol: String,
    endpoint: String,
    endpoint_kind: moe_agent_runtime::EndpointKind,
}

impl ConnectionCredentialScope {
    fn of(connection: &moe_chat_app::ConnectionSummary) -> Self {
        Self {
            protocol: connection.protocol.clone(),
            endpoint: connection.endpoint.clone(),
            endpoint_kind: connection.endpoint_kind,
        }
    }
}

/// 连接用途没有可用 Key 时拒绝发送的固定文案。
const CONNECTION_KEY_UNAVAILABLE: &str =
    "连接的 API Key 已清除或不再适用于当前地址，请重新提供后再发送";

/// 目录或档案的发布结果已经是 Published 或 Unknown：副作用可能已经发生。
fn uncertain_commit(error: &BuddyStorageError) -> bool {
    matches!(
        error.publication_state(),
        Some(
            moe_desktop_adapters::storage::BuddyPublicationState::Published
                | moe_desktop_adapters::storage::BuddyPublicationState::Unknown
        )
    )
}

struct PendingExternalRequest {
    receiver: mpsc::Receiver<moe_desktop_adapters::transport::Reply>,
    ticket: moe_chat_app::ExternalRequestTicket,
}

/// 在途连接探测的宿主侧账目：发起时复验过的连接身份、版本、协议/地址范围
/// 与凭据使用情况。回执只在全部仍与目录一致时才发布。
struct PendingConnectionProbe {
    receiver: mpsc::Receiver<moe_desktop_adapters::connection_probe::ProbeReply>,
    connection_id: String,
    connection_version: u64,
    scope: ConnectionCredentialScope,
    model: Option<String>,
    with_key: bool,
}

struct MaterialLoadTask {
    context: BuddyContext,
    resource_generation: u64,
    playback_generation: u64,
    cancel: Arc<AtomicBool>,
    receiver: mpsc::Receiver<Result<crate::material::MaterialPack, crate::material::MaterialError>>,
    worker: Option<thread::JoinHandle<()>>,
    pending: Option<Result<crate::material::MaterialPack, crate::material::MaterialError>>,
}

fn buddy_registry_failure(error: &moe_chat_app::BuddyError) -> (String, String, &'static str) {
    let (code, message) = match error {
        moe_chat_app::BuddyError::InvalidId => ("buddy_id_invalid", "伙伴 ID 无效"),
        moe_chat_app::BuddyError::InvalidLabel => ("buddy_label_invalid", "伙伴名称无效"),
        moe_chat_app::BuddyError::InvalidPersona => {
            ("invalid_persona", "人设不能为空且最多 4096 字")
        }
        moe_chat_app::BuddyError::InvalidConfiguration => ("model_configuration", "模型配置无效"),
        moe_chat_app::BuddyError::InvalidParameters(_) => {
            ("unsupported_parameter", "用途参数不在受支持范围内")
        }
        moe_chat_app::BuddyError::InvalidRegistry => ("buddy_registry_invalid", "伙伴档案无效"),
        moe_chat_app::BuddyError::DuplicateId => ("buddy_id_duplicate", "伙伴 ID 已存在"),
        moe_chat_app::BuddyError::NotFound => ("buddy_not_found", "伙伴档案不存在"),
        moe_chat_app::BuddyError::StaleRegistry => {
            ("buddy_context_stale", "伙伴选择已变化，本次操作未执行")
        }
        moe_chat_app::BuddyError::StaleProfile => {
            ("buddy_profile_stale", "伙伴档案版本已变化，本次操作未执行")
        }
        moe_chat_app::BuddyError::CapacityExceeded => ("buddies_full", "伙伴档案容量已满"),
        moe_chat_app::BuddyError::RevisionExhausted => {
            ("buddy_revision_exhausted", "伙伴修订号已耗尽")
        }
    };
    (code.to_owned(), message.to_owned(), "not_executed")
}

impl<P: HostPort> HostWorker<P> {
    #[cfg(test)]
    fn with_application(port: P, app: ChatApplication, context: HostWorkerContext) -> Self {
        let HostWorkerContext {
            model_settings,
            persistence_enabled,
            management_drafts,
            workbench,
            epoch_start_ms,
            latest,
            frame,
            generation_events,
        } = context;
        let (mut animator, _player) = create_animator();
        animator
            .request_action("idle")
            .expect("built-in animation initialization");
        let mut snapshot = project(&app);
        decorate_snapshot(
            &mut snapshot,
            model_settings.as_ref(),
            false,
            persistence_enabled,
            None,
        );
        let management_context = BuddyContext {
            expected_buddy_id: snapshot.active_buddy_id.clone().unwrap_or_default(),
            expected_buddies_revision: snapshot.buddies_revision,
        };
        let management_status = management_drafts
            .rebind(management_context)
            .unwrap_or_else(|status| status);
        snapshot.management_draft = ManagementDraftView {
            version: management_status.version,
            dirty: management_status.dirty,
            kind: management_status.kind,
        };
        *latest.lock().expect("snapshot mutex poisoned") = snapshot;
        let mut worker = Self {
            app: Some(app),
            buddy_storage: None,
            animator: Some(animator),
            #[cfg(test)]
            player: _player,
            port,
            latest,
            frame,
            material_host: MaterialHost::default(),
            material_load: None,
            material_backend_error: None,
            pending_exit: None,
            management_drafts,
            workbench,
            management_status: management_status.clone(),
            management_exit_version: None,
            management_discarded_version: management_status.discarded_version,
            buddy_commit: None,
            shutdown_code: None,
            last_frame: None,
            presentation_sequence: 1,
            hit_mask: None,
            hit_mask_clear_failed: false,
            animation_faulted: false,
            animation_error_reported: false,
            model_settings,
            model_key: None,
            connection_keys: BTreeMap::new(),
            connection_probe: None,
            connection_test: None,
            buddy_runtime: BTreeMap::new(),
            model_requests: BTreeMap::new(),
            generation_events,
            generation_catalog_generation: 0,
            persistence_enabled,
            host_notice: None,
            retention_notice: None,
            last_retention_maintenance: Instant::now(),
            epoch_start_ms,
            started: Instant::now(),
        };
        worker.refresh_generation_catalog();
        worker
    }

    fn with_buddy_storage(
        port: P,
        buddy_storage: BuddyStorage,
        context: HostWorkerContext,
    ) -> Result<Self, String> {
        let HostWorkerContext {
            persistence_enabled,
            management_drafts,
            workbench,
            epoch_start_ms,
            latest,
            frame,
            generation_events,
            ..
        } = context;
        let active_id = buddy_storage
            .active_buddy_id()
            .map_err(|error| error.to_string())?
            .to_owned();
        let settings = buddy_storage
            .chat_usage_settings(&active_id)
            .map_err(|error| error.to_string())?
            .map(|usage| model_settings_of(&usage));
        let buddy_context = BuddyContext {
            expected_buddy_id: active_id.clone(),
            expected_buddies_revision: buddy_storage
                .registry_snapshot()
                .map_err(|error| error.to_string())?
                .revision,
        };
        let mut snapshot = project_storage(&buddy_storage)?;
        decorate_snapshot(
            &mut snapshot,
            settings.as_ref(),
            false,
            persistence_enabled,
            None,
        );
        let existing_management_status = management_drafts.current();
        let management_status = if existing_management_status.dirty {
            if existing_management_status.context.as_ref() != Some(&buddy_context) {
                return Err("management draft is dirty during host initialization".to_owned());
            }
            existing_management_status
        } else {
            management_drafts
                .rebind(buddy_context)
                .map_err(|_| "management draft is dirty during host initialization".to_owned())?
        };
        snapshot.management_draft = ManagementDraftView {
            version: management_status.version,
            dirty: management_status.dirty,
            kind: management_status.kind,
        };
        *latest
            .lock()
            .map_err(|_| "snapshot mutex poisoned".to_owned())? = snapshot;
        let (mut animator, _player) = create_animator();
        animator
            .request_action("idle")
            .expect("built-in animation initialization");
        let mut buddy_runtime = BTreeMap::new();
        buddy_runtime.insert(active_id, BuddyRuntimeAuthorization::default());
        let mut worker = Self {
            app: None,
            buddy_storage: Some(buddy_storage),
            animator: Some(animator),
            #[cfg(test)]
            player: _player,
            port,
            latest,
            frame,
            material_host: MaterialHost::default(),
            material_load: None,
            material_backend_error: None,
            pending_exit: None,
            management_drafts,
            workbench,
            management_status,
            management_exit_version: None,
            management_discarded_version: None,
            buddy_commit: None,
            shutdown_code: None,
            last_frame: None,
            presentation_sequence: 1,
            hit_mask: None,
            hit_mask_clear_failed: false,
            animation_faulted: false,
            animation_error_reported: false,
            model_settings: settings,
            model_key: None,
            connection_keys: BTreeMap::new(),
            connection_probe: None,
            connection_test: None,
            buddy_runtime,
            model_requests: BTreeMap::new(),
            generation_events,
            generation_catalog_generation: 0,
            persistence_enabled,
            host_notice: None,
            retention_notice: None,
            last_retention_maintenance: Instant::now(),
            epoch_start_ms,
            started: Instant::now(),
        };
        worker.refresh_generation_catalog();
        Ok(worker)
    }

    fn now_ms(&self) -> u64 {
        self.epoch_start_ms
            .saturating_add(self.started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64)
    }

    fn maintain_retention_if_due(&mut self) {
        if !self.persistence_enabled
            || self.last_retention_maintenance.elapsed() < RETENTION_MAINTENANCE_INTERVAL
        {
            return;
        }
        self.last_retention_maintenance = Instant::now();
        let now_ms = self.now_ms();
        self.retention_notice = match self.app_mut() {
            Err(_) => Some("原文留存状态无法读取，写入已封闭".into()),
            Ok(app) => match app.maintain_retention(now_ms) {
                Ok(Some(report)) if report.cold_blocked.is_some() => {
                    Some(if report.live.pending_transfer > 0 {
                        format!(
                            "原文维护因存储容量不足停止；已处理 {} 个冷段、确认 {} 笔提交，尚有 {} 个待处理；另有 {} 项等待回收区容量",
                            report.cold_segments_processed,
                            report.receipts.raw.len(),
                            report.cold_segments_remaining,
                            report.live.pending_transfer
                        )
                    } else {
                        format!(
                            "原文维护因存储容量不足停止；已处理 {} 个冷段、确认 {} 笔提交，尚有 {} 个待处理",
                            report.cold_segments_processed,
                            report.receipts.raw.len(),
                            report.cold_segments_remaining
                        )
                    })
                }
                Ok(Some(report)) if report.live.pending_transfer > 0 => {
                    Some("原文留存维护遇到回收区容量背压，未转移内容仍被保留".into())
                }
                Ok(Some(report)) if report.cold_segments_remaining > 0 => Some(format!(
                    "原文维护本轮处理 {} 个冷段，尚有 {} 个冷段待处理",
                    report.cold_segments_processed, report.cold_segments_remaining
                )),
                Ok(_) => None,
                Err(_) => Some("原文留存维护失败，写入已封闭".into()),
            },
        };
        self.publish_current_snapshot();
    }

    fn combined_host_notice(&self) -> Option<String> {
        match (&self.host_notice, &self.retention_notice) {
            (Some(host), Some(retention)) => Some(format!("{host}；{retention}")),
            (Some(notice), None) | (None, Some(notice)) => Some(notice.clone()),
            (None, None) => None,
        }
    }

    fn current_projection(&self) -> Result<Snapshot, String> {
        if let Some(storage) = self.buddy_storage.as_ref() {
            project_storage(storage)
        } else {
            self.app
                .as_ref()
                .map(project)
                .ok_or_else(|| "chat host released".to_owned())
        }
    }

    fn app_mut(&mut self) -> Result<&mut ChatApplication, String> {
        if let Some(storage) = self.buddy_storage.as_mut() {
            storage
                .active_application_mut()
                .map_err(|error| error.to_string())
        } else {
            self.app
                .as_mut()
                .ok_or_else(|| "chat host released".to_owned())
        }
    }

    fn app_snapshot(&self) -> Result<AppSnapshot, String> {
        if let Some(storage) = self.buddy_storage.as_ref() {
            storage
                .active_application()
                .map(|app| app.snapshot())
                .map_err(|error| error.to_string())
        } else {
            self.app
                .as_ref()
                .map(ChatApplication::snapshot)
                .ok_or_else(|| "chat host released".to_owned())
        }
    }

    fn active_context(&self) -> Result<BuddyContext, String> {
        if let Some(storage) = self.buddy_storage.as_ref() {
            let registry = storage.registry_snapshot();
            if registry.is_err() && storage.registry_is_unknown() {
                let snapshot = self.latest_snapshot();
                return Ok(BuddyContext {
                    expected_buddy_id: snapshot.active_buddy_id.unwrap_or_default(),
                    expected_buddies_revision: snapshot.buddies_revision,
                });
            }
            let registry = registry.map_err(|error| error.to_string())?;
            let expected_buddy_id = storage
                .active_buddy_id()
                .map_err(|error| error.to_string())?
                .to_owned();
            Ok(BuddyContext {
                expected_buddy_id,
                expected_buddies_revision: registry.revision,
            })
        } else {
            let snapshot = self.latest_snapshot();
            Ok(BuddyContext {
                expected_buddy_id: snapshot.active_buddy_id.unwrap_or_default(),
                expected_buddies_revision: snapshot.buddies_revision,
            })
        }
    }

    fn sync_selected_buddy_runtime(&mut self) -> Result<BuddyContext, String> {
        let context = {
            let storage = self
                .buddy_storage
                .as_ref()
                .ok_or_else(|| "伙伴存储尚未就绪".to_owned())?;
            let registry = storage
                .registry_snapshot()
                .map_err(|error| error.to_string())?;
            let buddy_id = storage
                .active_buddy_id()
                .map_err(|error| error.to_string())?
                .to_owned();
            BuddyContext {
                expected_buddy_id: buddy_id,
                expected_buddies_revision: registry.revision,
            }
        };
        let runtime = self
            .buddy_runtime
            .entry(context.expected_buddy_id.clone())
            .or_default()
            .clone();
        self.model_settings = self.profile_model_settings(&context.expected_buddy_id, &runtime);
        self.model_key = self.buddy_key(&context.expected_buddy_id, runtime.api_key);
        Ok(context)
    }

    fn context_failure(&self, context: &BuddyContext) -> Option<Failure> {
        if self
            .buddy_storage
            .as_ref()
            .is_some_and(BuddyStorage::registry_is_unknown)
        {
            return Some(failure_with_disposition(
                "buddy_storage_unknown",
                "伙伴档案状态未知；普通业务已冻结",
                "unknown",
            ));
        }
        match self.active_context() {
            Ok(current) if current == *context => None,
            Ok(_) => Some(failure(
                "buddy_context_stale",
                "伙伴选择已变化，本次操作未执行",
            )),
            Err(message) => Some(failure_with_disposition(
                "buddy_storage_unknown",
                &message,
                "unknown",
            )),
        }
    }

    fn window_context_failure(&self, context: &BuddyContext) -> Option<Failure> {
        if context.expected_buddy_id.is_empty()
            && self.latest_snapshot().revoked
            && self.active_context().is_ok_and(|current| {
                current.expected_buddies_revision == context.expected_buddies_revision
            })
        {
            return None;
        }
        self.context_failure(context)
    }

    fn last_known_context_matches(&self, context: &BuddyContext) -> bool {
        let snapshot = self.latest_snapshot();
        snapshot.active_buddy_id.as_deref() == Some(context.expected_buddy_id.as_str())
            && snapshot.buddies_revision == context.expected_buddies_revision
    }

    fn exit_context_failure(&self, context: &BuddyContext) -> Option<Failure> {
        if self
            .buddy_storage
            .as_ref()
            .is_some_and(BuddyStorage::registry_is_unknown)
        {
            let snapshot = self.latest_snapshot();
            let revoked_context_matches = snapshot.revoked
                && context.expected_buddy_id.is_empty()
                && context.expected_buddies_revision == snapshot.buddies_revision;
            return (!(self.last_known_context_matches(context) || revoked_context_matches))
                .then(|| failure("buddy_context_stale", "退出处置上下文已变化"));
        }
        self.window_context_failure(context)
    }

    fn exit_context_matches(&self, expected: &BuddyContext, received: &BuddyContext) -> bool {
        expected == received
            || (self
                .buddy_storage
                .as_ref()
                .is_some_and(BuddyStorage::registry_is_unknown)
                && self.last_known_context_matches(received)
                && self.last_known_context_matches(expected))
            || (received.expected_buddy_id.is_empty()
                && self.latest_snapshot().revoked
                && expected.expected_buddies_revision == received.expected_buddies_revision)
    }

    fn draft_revision_set(&self) -> Result<Vec<BuddyDraftRevision>, String> {
        if let Some(storage) = self.buddy_storage.as_ref() {
            return storage
                .draft_revision_set()
                .map_err(|error| error.to_string());
        }
        let app = self
            .app
            .as_ref()
            .ok_or_else(|| "chat host released".to_owned())?;
        let id = self.active_context()?.expected_buddy_id;
        let draft = app.chat_draft_snapshot();
        Ok(vec![BuddyDraftRevision {
            buddy_id: id,
            revision: draft.revision,
            has_unsubmitted_drafts: app.has_unsubmitted_chat_drafts(),
            sessions: draft
                .sessions
                .into_iter()
                .map(
                    |session| moe_desktop_adapters::storage::BuddyDraftWatermark {
                        session_id: session.id,
                        revision: session.revision,
                        discarded_revision: session.discarded_revision,
                    },
                )
                .collect(),
        }])
    }

    fn preflight_quit_drafts(
        &self,
        expected: &[BuddyDraftRevision],
        active_close_discards_active: bool,
    ) -> Result<(), String> {
        if let Some(storage) = self.buddy_storage.as_ref() {
            return storage
                .preflight_quit_draft_discard(expected, active_close_discards_active)
                .map_err(|error| error.to_string());
        }
        if self.draft_revision_set()? != expected {
            return Err("草稿已变化，请重新确认退出".into());
        }
        self.app
            .as_ref()
            .ok_or_else(|| "chat host released".to_owned())?
            .preflight_quit_draft_discard(active_close_discards_active)
            .map_err(|error| error.public_message().to_owned())
    }

    fn discard_quit_drafts(&mut self, expected: &[BuddyDraftRevision]) -> Result<(), String> {
        if let Some(storage) = self.buddy_storage.as_mut() {
            return storage
                .discard_all_chat_drafts(expected)
                .map_err(|error| error.to_string());
        }
        if self.draft_revision_set()? != expected {
            return Err("草稿已变化，请重新确认退出".into());
        }
        let revision = expected
            .first()
            .ok_or_else(|| "chat host released".to_owned())?
            .revision;
        self.app
            .as_mut()
            .ok_or_else(|| "chat host released".to_owned())?
            .discard_all_chat_drafts(revision)
            .map_err(|error| error.public_message().to_owned())
    }

    fn apply_exit_confirmation_overlay(&self, snapshot: &mut Snapshot) {
        if self
            .pending_exit
            .as_ref()
            .is_some_and(|pending| pending.host_confirmation)
        {
            snapshot.close_confirmation = true;
            snapshot.close_intent = Some(CloseIntent::QuitApplication);
        }
    }

    fn latest_snapshot(&self) -> Snapshot {
        let mut snapshot = self.latest.lock().expect("snapshot mutex poisoned").clone();
        if self
            .buddy_storage
            .as_ref()
            .is_some_and(BuddyStorage::registry_is_unknown)
        {
            snapshot.external_transmission_allowed = false;
            if let Some(settings) = &mut snapshot.model_settings {
                settings.allow_transmission = false;
            }
            // 注册表状态未知时不发布任何连接测试视图：结果可能在封闭路径上失效。
            snapshot.connection_test = None;
        }
        snapshot
    }

    fn publish_snapshot(&mut self, snapshot: &Snapshot) {
        let mut snapshot = snapshot.clone();
        for connection in &mut snapshot.connections {
            connection.has_api_key = self.connection_key(&connection.id).is_some();
        }
        snapshot.connection_test = self.connection_test.clone();
        let prior = self
            .latest
            .lock()
            .expect("snapshot mutex poisoned")
            .presentation_revision;
        snapshot.presentation_revision = prior
            .checked_add(1)
            .map(|next| next.max(snapshot.revision))
            .unwrap_or(prior);
        *self.latest.lock().expect("snapshot mutex poisoned") = snapshot.clone();
        if snapshot.close_confirmation || snapshot.management_exit.is_some() {
            self.cancel_material_candidate();
        }
        if let Err(error) = self.port.emit_snapshot(&snapshot) {
            eprintln!("moe-buddy-tauri: {error}");
            self.port.notify_error("snapshot_emit_failed");
        }
    }

    fn apply_business(&mut self, action: Action, now_ms: u64) -> DispatchResult {
        let revoke = matches!(&action, Action::Revoke);
        if revoke
            && self
                .buddy_storage
                .as_ref()
                .is_some_and(BuddyStorage::registry_is_unknown)
        {
            let owner = self.latest_snapshot().active_buddy_id.unwrap_or_default();
            let error = self
                .buddy_storage
                .as_mut()
                .expect("checked storage exists")
                .revoke_known_buddy(&owner, now_ms)
                .err()
                .map(|error| {
                    failure_with_disposition("revoke_failed", &error.to_string(), "unknown")
                });
            if error.is_none() {
                self.model_key = None;
                self.model_settings = None;
                self.connection_keys.clear();
                // 撤权立即隐藏既有结果；在途探测的账目保留到回执到达、复验后
                // 丢弃，先清理再发布撤权快照。
                self.connection_test = None;
                self.buddy_runtime.remove(&owner);
                self.management_status = self.management_drafts.revoke();
                self.management_discarded_version = None;
                self.buddy_commit = None;
                self.host_notice = Some("授权已撤回；模型设置与本次凭据已清除".into());
                self.advance_generation_catalog_generation();
                let mut snapshot = self.latest_snapshot();
                snapshot.revoked = true;
                snapshot.active_buddy_id = None;
                snapshot.buddies.clear();
                snapshot.active_buddy_persona = None;
                snapshot.buddy_commit = None;
                snapshot.active_session_id = None;
                snapshot.sessions.clear();
                snapshot.session_isolation_allowed = false;
                snapshot.chat.draft.clear();
                snapshot.chat.messages.clear();
                snapshot.chat_draft.discard = None;
                snapshot.chat_draft.sessions.clear();
                snapshot.active_preset.clear();
                snapshot.presets.clear();
                snapshot.connections.clear();
                snapshot.chat_usage = None;
                snapshot.connection_test = None;
                snapshot.memories.clear();
                snapshot.diagnostics.clear();
                snapshot.model_settings = None;
                snapshot.external_transmission_allowed = false;
                snapshot.persistence_enabled = false;
                self.decorate_management_snapshot(&mut snapshot);
                self.publish_snapshot(&snapshot);
                self.publish_default_theme_after_revoke();
            }
            return DispatchResult {
                snapshot: Some(self.latest_snapshot()),
                error,
            };
        }
        let error = match self.app_mut() {
            Ok(app) => app.dispatch(action, now_ms).err().map(|error| Failure {
                code: error.public_code().to_owned(),
                message: error.public_message().to_owned(),
                disposition: error.execution_disposition().as_str().to_owned(),
            }),
            Err(message) => Some(failure_with_disposition(
                "buddy_storage_unknown",
                &message,
                "unknown",
            )),
        };
        if revoke && error.is_none() {
            self.model_key = None;
            self.model_settings = None;
            self.connection_keys.clear();
            // 撤权立即隐藏既有结果；在途探测的账目保留到回执到达、复验后
            // 丢弃，先清理再发布撤权快照。
            self.connection_test = None;
            if let Ok(context) = self.active_context() {
                self.buddy_runtime.remove(&context.expected_buddy_id);
            }
            self.management_status = self.management_drafts.revoke();
            self.buddy_commit = None;
            self.management_discarded_version = None;
            if self.pending_exit.is_some() {
                self.management_exit_version = Some(self.management_status.version);
            }
            self.host_notice = Some("授权已撤回；模型设置与本次凭据已清除".into());
            self.advance_generation_catalog_generation();
        }
        let mut snapshot = match self.current_projection() {
            Ok(snapshot) => snapshot,
            Err(message) => {
                return DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: Some(error.unwrap_or_else(|| {
                        failure_with_disposition("buddy_storage_unknown", &message, "unknown")
                    })),
                };
            }
        };
        self.apply_exit_confirmation_overlay(&mut snapshot);
        snapshot.close_intent = snapshot.close_confirmation.then(|| {
            match self.pending_exit.as_ref().map(|pending| pending.intent) {
                Some(ExitIntent::QuitApplication) => CloseIntent::QuitApplication,
                _ => CloseIntent::CloseChat,
            }
        });
        snapshot.buddy_commit = self.buddy_commit.clone();
        decorate_snapshot(
            &mut snapshot,
            self.model_settings.as_ref(),
            self.model_key.is_some(),
            self.persistence_enabled,
            self.combined_host_notice(),
        );
        self.decorate_management_snapshot(&mut snapshot);
        self.publish_snapshot(&snapshot);
        if revoke && error.is_none() {
            self.publish_default_theme_after_revoke();
        }
        let snapshot = self.latest_snapshot();
        DispatchResult {
            snapshot: Some(snapshot),
            error,
        }
    }

    /// 显示/隐藏 main：先完成业务 Open/Hide（或确认目标已满足），成功后才改变物理窗口。
    fn set_visibility(&mut self, label: &str, visible: bool, now_ms: u64) -> Result<(), String> {
        match (label, visible) {
            ("main", true) => self.show_main(now_ms),
            ("main", false) => self.hide_main(now_ms),
            ("pet", true) => self.change_window("pet", true),
            ("pet", false) => self.change_window("pet", false),
            _ => Err("window label is not supported".to_owned()),
        }
    }

    fn change_window(&mut self, label: &str, visible: bool) -> Result<(), String> {
        let changed = if visible {
            self.port.show(label)
        } else {
            self.port.hide(label)
        };
        if changed.is_err() {
            self.port.notify_error(if visible {
                "window_show_failed"
            } else {
                "window_hide_failed"
            });
        }
        changed
    }

    fn show_main(&mut self, now_ms: u64) -> Result<(), String> {
        if self
            .buddy_storage
            .as_ref()
            .is_some_and(BuddyStorage::registry_is_unknown)
        {
            self.port.show("main")?;
            return self.restore_and_focus_main();
        }
        let snapshot = self.app_snapshot()?;
        // 撤权后没有可重新打开的业务面板；仍允许显示只读的撤权状态与退出入口。
        if !snapshot.revoked && chat_visibility(&snapshot) != PanelVisibility::Visible {
            let opened = self.apply_business(Action::Open(PanelKind::Chat), now_ms);
            if let Some(error) = opened.error {
                self.port.notify_error("window_show_failed");
                return Err(error.message);
            }
        }
        if let Err(detail) = self.port.show("main") {
            self.port.notify_error("window_show_failed");
            return Err(detail);
        }
        self.restore_and_focus_main()
    }

    fn restore_and_focus_main(&mut self) -> Result<(), String> {
        if let Err(error) = self.port.unminimize("main") {
            eprintln!("moe-buddy-tauri: {error}");
        }
        if let Err(detail) = self.port.focus("main") {
            self.port.notify_error("window_show_failed");
            return Err(detail);
        }
        Ok(())
    }

    fn hide_main(&mut self, now_ms: u64) -> Result<(), String> {
        if self
            .buddy_storage
            .as_ref()
            .is_some_and(BuddyStorage::registry_is_unknown)
        {
            return self.port.hide("main");
        }
        let snapshot = self.app_snapshot()?;
        if !snapshot.revoked && chat_visibility(&snapshot) == PanelVisibility::Visible {
            let hidden = self.apply_business(Action::Hide(PanelKind::Chat), now_ms);
            if let Some(error) = hidden.error {
                self.port.notify_error("window_hide_failed");
                return Err(error.message);
            }
        }
        if let Err(detail) = self.port.hide("main") {
            self.port.notify_error("window_hide_failed");
            return Err(detail);
        }
        Ok(())
    }

    fn toggle_pause(&mut self) -> Result<(), String> {
        if self.hit_mask_clear_failed {
            return Err("material_hit_mask_clear_failed".into());
        }
        let state = self.material_host.state();
        if !matches!(state.status.as_str(), "playing" | "paused") || state.source == "empty" {
            return Err("no active playback to pause or resume".into());
        }
        let command = if state.status == "paused" {
            MaterialCommand::Resume {
                expected_resource_generation: state.resource_generation,
                expected_playback_generation: state.playback_generation,
            }
        } else {
            MaterialCommand::Pause {
                expected_resource_generation: state.resource_generation,
                expected_playback_generation: state.playback_generation,
            }
        };
        self.material_host.preflight_command(&command)?;
        if state.source == "package" {
            let result = if state.status == "paused" {
                self.material_host.resume()
            } else {
                self.material_host.pause()
            };
            result?;
            self.publish_material_state();
            self.emit_material_frame();
            return Ok(());
        }
        let Some(animator) = self.animator.as_mut() else {
            return Err("animation host is released".to_owned());
        };
        if animator.snapshot().ticket.is_none() {
            return Err("no active builtin playback to pause or resume".into());
        }
        let outcome = if animator.snapshot().paused {
            animator.resume().map(|_| ())
        } else {
            animator.pause().map(|_| ())
        };
        if let Err(error) = &outcome {
            eprintln!("moe-buddy-tauri: animator pause toggle failed: {error}");
            self.port.notify_error("animation_pause_failed");
            return Err("animator pause toggle failed".to_owned());
        }
        self.animation_faulted = false;
        self.animation_error_reported = false;
        self.material_host
            .set_builtin_status(if animator.snapshot().paused {
                "paused"
            } else {
                "playing"
            })?;
        self.publish_material_state();
        Ok(())
    }

    fn dispatch_command(
        &mut self,
        command: ChatCommand,
        context: BuddyContext,
        now_ms: u64,
    ) -> DispatchResult {
        let restricted_unknown_revoke = matches!(&command, ChatCommand::Revoke)
            && self
                .buddy_storage
                .as_ref()
                .is_some_and(BuddyStorage::registry_is_unknown);
        let restricted_unknown_panel_hide = matches!(
            &command,
            ChatCommand::HidePanel { panel }
                if panel_kind(panel).is_some_and(|panel| panel != PanelKind::Chat)
        ) && self
            .buddy_storage
            .as_ref()
            .is_some_and(BuddyStorage::registry_is_unknown);
        let guard_error = if restricted_unknown_revoke || restricted_unknown_panel_hide {
            self.exit_context_failure(&context)
        } else {
            self.context_failure(&context)
        };
        if let Some(error) = guard_error {
            return DispatchResult {
                snapshot: Some(self.latest_snapshot()),
                error: Some(error),
            };
        }
        // 撤权后应用不再接受任何操作；连接命令不经过应用，须在宿主复验。
        if matches!(
            &command,
            ChatCommand::CreateConnection { .. }
                | ChatCommand::UpdateConnection { .. }
                | ChatCommand::DeleteConnection { .. }
                | ChatCommand::BindChatUsage { .. }
                | ChatCommand::TestConnection { .. }
        ) && self.app_snapshot().is_ok_and(|snapshot| snapshot.revoked)
        {
            return self.command_failure(
                "authorization_revoked",
                "buddy authorization has been revoked",
            );
        }
        if matches!(
            &command,
            ChatCommand::NewSession { .. }
                | ChatCommand::SwitchSession { .. }
                | ChatCommand::ArchiveSession { .. }
                | ChatCommand::CreateBuddy { .. }
                | ChatCommand::SwitchBuddy { .. }
                | ChatCommand::RenameBuddy { .. }
        ) && (self.pending_exit.is_some() || self.management_exit_version.is_some())
        {
            return self.command_failure(
                "close_confirmation_pending",
                "关闭确认尚未处理，暂不能执行会话操作",
            );
        }
        match command {
            ChatCommand::CreateBuddy {
                label,
                persona,
                expected_management_draft_version,
            } => self.create_buddy(
                &context,
                label,
                persona,
                expected_management_draft_version,
                now_ms,
            ),
            ChatCommand::SwitchBuddy { id } => self.switch_buddy(&context, id, now_ms),
            ChatCommand::RenameBuddy {
                label,
                expected_management_draft_version,
            } => self.rename_buddy(&context, label, expected_management_draft_version),
            ChatCommand::CloseChat => self.close_from_ui(context, now_ms),
            ChatCommand::ConfirmClose { .. } => {
                self.command_failure("invalid_close_command", "关闭确认入口无效")
            }
            ChatCommand::ConfirmManagementDiscard { .. }
            | ChatCommand::CancelManagementExit { .. } => {
                self.command_failure("invalid_close_command", "退出确认入口无效")
            }
            ChatCommand::HideChat => match self.set_visibility("main", false, now_ms) {
                Ok(()) => DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: None,
                },
                Err(message) => DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: Some(Failure {
                        code: "window_hide_failed".to_owned(),
                        message,
                        disposition: "unknown".to_owned(),
                    }),
                },
            },
            ChatCommand::NewSession {
                expected_session_id,
                expected_sessions_revision,
            } => self.apply_business(
                Action::NewSession {
                    expected_session_id,
                    expected_sessions_revision,
                },
                now_ms,
            ),
            ChatCommand::SwitchSession {
                id,
                expected_session_id,
                expected_sessions_revision,
            } => self.apply_business(
                Action::SwitchSession {
                    id,
                    expected_session_id,
                    expected_sessions_revision,
                },
                now_ms,
            ),
            ChatCommand::ArchiveSession {
                id,
                expected_session_id,
                expected_sessions_revision,
            } => self.apply_business(
                Action::ArchiveSession {
                    id,
                    expected_session_id,
                    expected_sessions_revision,
                },
                now_ms,
            ),
            ChatCommand::SetDraft {
                text,
                expected_session_id,
                expected_sessions_revision,
            } => self.apply_business(
                Action::SetDraftGuarded {
                    text,
                    expected_session_id,
                    expected_sessions_revision,
                },
                now_ms,
            ),
            ChatCommand::Send {
                expected_session_id,
                expected_sessions_revision,
            } => {
                // 连接用途的发送许可以可用 Key 为前提：缺失时在受理前拒绝，不登记本轮。
                if let Some(message) = self.connection_send_blocked() {
                    return self.command_failure("api_key_required", message);
                }
                let mut result = self.apply_business(
                    Action::SendGuarded {
                        expected_session_id,
                        expected_sessions_revision,
                    },
                    now_ms,
                );
                if result.error.is_none() {
                    self.start_external_request();
                    result.snapshot = Some(self.latest_snapshot());
                }
                result
            }
            ChatCommand::Revoke => self.apply_business(Action::Revoke, now_ms),
            ChatCommand::OpenPanel { panel } => match panel_kind(&panel) {
                Some(panel) => self.apply_business(Action::Open(panel), now_ms),
                None => self.command_failure("invalid_panel", "unsupported panel"),
            },
            ChatCommand::HidePanel { panel } => match panel_kind(&panel) {
                Some(panel) if restricted_unknown_panel_hide => {
                    let result = self
                        .buddy_storage
                        .as_mut()
                        .expect("unknown presentation guard requires persistent storage")
                        .hide_management_panel_during_unknown(
                            &context.expected_buddy_id,
                            context.expected_buddies_revision,
                            panel,
                            now_ms,
                        );
                    match result {
                        Ok(()) => DispatchResult {
                            snapshot: Some(self.latest_snapshot()),
                            error: None,
                        },
                        Err(message) => self.command_failure("panel_close_failed", &message),
                    }
                }
                Some(panel) => self.apply_business(Action::Hide(panel), now_ms),
                None => self.command_failure("invalid_panel", "unsupported panel"),
            },
            ChatCommand::ConfigureModel {
                endpoint,
                model,
                persona,
                allow_transmission,
                api_key,
            } => match api_key.into_option() {
                Ok(api_key) => self.configure_model(
                    ModelSettings {
                        endpoint,
                        model,
                        persona,
                        allow_transmission,
                    },
                    api_key,
                    &context,
                    None,
                    now_ms,
                ),
                Err(()) => {
                    self.command_failure("api_key_required", "apiKey must be a string or null")
                }
            },
            ChatCommand::SelectPreset { id } => self.select_preset(&context, id, now_ms),
            ChatCommand::CreateConnection {
                name,
                protocol,
                endpoint,
                endpoint_kind,
                expected_connections_revision,
                api_key,
            } => match api_key.into_option() {
                Ok(api_key) => self.create_connection(
                    &context,
                    ConnectionFields {
                        name,
                        protocol,
                        endpoint,
                        endpoint_kind,
                    },
                    expected_connections_revision,
                    api_key,
                ),
                Err(()) => {
                    self.command_failure("api_key_required", "apiKey must be a string or null")
                }
            },
            ChatCommand::UpdateConnection {
                id,
                expected_version,
                expected_connections_revision,
                name,
                protocol,
                endpoint,
                endpoint_kind,
                api_key,
            } => match api_key.into_option() {
                Ok(api_key) => self.update_connection(
                    &context,
                    ConnectionTarget {
                        id,
                        expected_version,
                        expected_connections_revision,
                    },
                    ConnectionFields {
                        name,
                        protocol,
                        endpoint,
                        endpoint_kind,
                    },
                    api_key,
                ),
                Err(()) => {
                    self.command_failure("api_key_required", "apiKey must be a string or null")
                }
            },
            ChatCommand::DeleteConnection {
                id,
                expected_version,
                expected_connections_revision,
            } => self.delete_connection(
                &context,
                ConnectionTarget {
                    id,
                    expected_version,
                    expected_connections_revision,
                },
            ),
            ChatCommand::BindChatUsage {
                connection_id,
                expected_connection_version,
                model,
                parameters,
                persona,
                allow_transmission,
            } => self.bind_chat_usage(
                &context,
                ChatUsageFields {
                    connection_id,
                    expected_connection_version,
                    model,
                    parameters,
                    persona,
                    allow_transmission,
                },
                now_ms,
            ),
            ChatCommand::TestConnection {
                id,
                expected_version,
                expected_connections_revision,
                model,
                parameters,
            } => match model.into_option() {
                Ok(model) => self.test_connection(
                    &context,
                    ConnectionTarget {
                        id,
                        expected_version,
                        expected_connections_revision,
                    },
                    model,
                    parameters,
                ),
                Err(()) => {
                    self.command_failure("invalid_parameters", "model must be a string or null")
                }
            },
            ChatCommand::Remember { text } => self.apply_business(Action::Remember(text), now_ms),
            ChatCommand::SearchMemories { query } => {
                self.apply_business(Action::SearchMemories(query), now_ms)
            }
            ChatCommand::UpdateMemory { id, revision, text } => {
                self.apply_business(Action::UpdateMemory { id, revision, text }, now_ms)
            }
            ChatCommand::DeleteMemory { id, revision } => {
                self.apply_business(Action::DeleteMemory { id, revision }, now_ms)
            }
            ChatCommand::RefreshMemories => self.apply_business(Action::RefreshMemories, now_ms),
            ChatCommand::RefreshDiagnostics => {
                self.apply_business(Action::RefreshDiagnostics, now_ms)
            }
        }
    }

    fn dispatch_bubble_command(
        &mut self,
        command: ChatCommand,
        context: BuddyContext,
        now_ms: u64,
    ) -> DispatchResult {
        if let Some(error) = self.context_failure(&context) {
            return DispatchResult {
                snapshot: Some(self.latest_snapshot()),
                error: Some(error),
            };
        }
        if let Some(reason) = self.bubble_entry_blocked() {
            return self.command_failure("close_confirmation_pending", reason);
        }
        let current = match self.app_snapshot() {
            Ok(snapshot) => snapshot,
            Err(message) => return self.command_failure("buddy_storage_unknown", &message),
        };
        if current.revoked {
            return self.command_failure(
                "authorization_revoked",
                "buddy authorization has been revoked",
            );
        }
        if chat_visibility(&current) != PanelVisibility::Visible {
            let opened = self.apply_business(Action::Open(PanelKind::Chat), now_ms);
            if opened.error.is_some() {
                return opened;
            }
        }
        self.dispatch_command(command, context, now_ms)
    }

    fn prepare_chat_panel(&mut self, now_ms: u64) -> Result<(), String> {
        if let Some(reason) = self.bubble_entry_blocked() {
            return Err(reason.to_owned());
        }
        let current = self.app_snapshot()?;
        if current.revoked {
            return Err("buddy authorization has been revoked".to_owned());
        }
        if chat_visibility(&current) != PanelVisibility::Visible {
            let opened = self.apply_business(Action::Open(PanelKind::Chat), now_ms);
            if let Some(error) = opened.error {
                return Err(error.message);
            }
        }
        Ok(())
    }

    fn bubble_entry_blocked(&self) -> Option<&'static str> {
        let snapshot = self.latest_snapshot();
        if self.pending_exit.is_some() {
            return Some("close or quit confirmation is pending");
        }
        if snapshot.close_confirmation {
            return Some("chat close confirmation is pending");
        }
        if snapshot.management_exit.is_some() {
            return Some("management exit confirmation is pending");
        }
        None
    }

    fn publish_default_theme_after_revoke(&mut self) {
        if let Err(error) = self.port.emit_theme(&PrototypeTheme::DEFAULT) {
            eprintln!("moe-buddy-tauri: default theme event failed: {error}");
        }
    }

    fn management_submission_matches(
        &self,
        context: &BuddyContext,
        version: u64,
        kind: ManagementDraftKind,
    ) -> bool {
        let status = self.management_drafts.current();
        status.version == version
            && status.dirty
            && status.kind == kind
            && status.context.as_ref() == Some(context)
    }

    fn consume_management_submission(
        &mut self,
        context: BuddyContext,
        version: u64,
        kind: ManagementDraftKind,
    ) {
        let mailbox = self.management_drafts.clone();
        let _ = mailbox.with_version(version, |status| {
            if status.context.as_ref() == Some(&context) && status.dirty && status.kind == kind {
                status.dirty = false;
                status.kind = ManagementDraftKind::None;
                status.discarded_version = None;
                if let Ok(next) = self.active_context() {
                    status.context = Some(next);
                }
            }
        });
        self.management_status = mailbox.current();
        self.management_discarded_version = self.management_status.discarded_version;
        self.management_exit_version = None;
    }

    fn create_buddy(
        &mut self,
        context: &BuddyContext,
        label: String,
        persona: String,
        expected_management_draft_version: u64,
        now_ms: u64,
    ) -> DispatchResult {
        if !self.management_submission_matches(
            context,
            expected_management_draft_version,
            ManagementDraftKind::BuddyCreate,
        ) {
            return self
                .command_failure("management_draft_stale", "伙伴创建草稿已变化或上下文已过期");
        }
        let Some(storage) = self.buddy_storage.as_mut() else {
            return self.command_failure("buddy_storage_unavailable", "伙伴存储尚未就绪");
        };
        let result =
            storage.create_buddy(context.expected_buddies_revision, &label, &persona, now_ms);
        match result {
            Ok(receipt) => {
                let active_id = receipt.registry.active_buddy_id.unwrap_or_default();
                self.buddy_commit = Some(crate::contract::BuddyCommitView {
                    kind: "create_buddy".into(),
                    from_buddy_id: context.expected_buddy_id.clone(),
                    from_revision: context.expected_buddies_revision,
                    to_buddy_id: active_id.clone(),
                    to_revision: receipt.registry.revision,
                    management_version: expected_management_draft_version,
                });
                self.buddy_runtime
                    .insert(active_id, BuddyRuntimeAuthorization::default());
                self.model_settings = None;
                self.model_key = None;
                self.consume_management_submission(
                    context.clone(),
                    expected_management_draft_version,
                    ManagementDraftKind::BuddyCreate,
                );
                self.host_notice = Some("伙伴已创建；凭据与发送许可尚未配置".into());
                self.advance_generation_catalog_generation();
                self.publish_current_snapshot();
                DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: None,
                }
            }
            Err(error) => {
                self.close_generation_on_publication_error(&error);
                if error.publication_state()
                    == Some(moe_desktop_adapters::storage::BuddyPublicationState::Published)
                {
                    if self.sync_selected_buddy_runtime().is_err() {
                        self.model_settings = None;
                        self.model_key = None;
                    } else {
                        self.advance_generation_catalog_generation();
                    }
                }
                let result = self.buddy_storage_failure(error);
                if result
                    .error
                    .as_ref()
                    .is_some_and(|failure| failure.disposition != "not_executed")
                {
                    self.publish_current_snapshot();
                }
                result
            }
        }
    }

    fn switch_buddy(&mut self, context: &BuddyContext, id: String, now_ms: u64) -> DispatchResult {
        if self.management_status.dirty
            || self.management_status.kind != ManagementDraftKind::None
            || self.management_exit_version.is_some()
            || self.pending_exit.is_some()
        {
            return self.command_failure(
                "management_draft_pending",
                "请先处理未保存的管理编辑或关闭确认",
            );
        }
        let current_id = context.expected_buddy_id.clone();
        let result = match self.buddy_storage.as_mut() {
            Some(storage) => storage.switch_buddy(&id, context.expected_buddies_revision, now_ms),
            None => return self.command_failure("buddy_storage_unavailable", "伙伴存储尚未就绪"),
        };
        match result {
            Ok(receipt) => {
                self.buddy_runtime
                    .entry(current_id.clone())
                    .or_default()
                    .allow_transmission = self
                    .model_settings
                    .as_ref()
                    .is_some_and(|settings| settings.allow_transmission);
                let active_id = receipt.registry.active_buddy_id.unwrap_or_default();
                self.buddy_commit = Some(crate::contract::BuddyCommitView {
                    kind: "switch_buddy".into(),
                    from_buddy_id: current_id.clone(),
                    from_revision: context.expected_buddies_revision,
                    to_buddy_id: active_id.clone(),
                    to_revision: receipt.registry.revision,
                    management_version: self.management_status.version,
                });
                let runtime = self
                    .buddy_runtime
                    .entry(active_id.clone())
                    .or_default()
                    .clone();
                self.model_settings = self.profile_model_settings(&active_id, &runtime);
                self.model_key = self.buddy_key(&active_id, runtime.api_key);
                self.management_status = self
                    .management_drafts
                    .rebind(BuddyContext {
                        expected_buddy_id: active_id,
                        expected_buddies_revision: receipt.registry.revision,
                    })
                    .unwrap_or_else(|status| status);
                self.management_discarded_version = self.management_status.discarded_version;
                self.host_notice = None;
                self.advance_generation_catalog_generation();
                self.publish_current_snapshot();
                DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: None,
                }
            }
            Err(error) => {
                self.close_generation_on_publication_error(&error);
                if error.publication_state()
                    == Some(moe_desktop_adapters::storage::BuddyPublicationState::Published)
                    && let Ok(context) = self.sync_selected_buddy_runtime()
                {
                    self.management_status = self
                        .management_drafts
                        .rebind(context)
                        .unwrap_or_else(|status| status);
                    self.management_discarded_version = self.management_status.discarded_version;
                    // 运行时凭据可能已被重同步：同步推进生成目录代际，拒绝陈旧缓存。
                    self.advance_generation_catalog_generation();
                    self.publish_current_snapshot();
                }
                self.buddy_storage_failure(error)
            }
        }
    }

    fn rename_buddy(
        &mut self,
        context: &BuddyContext,
        label: String,
        expected_management_draft_version: u64,
    ) -> DispatchResult {
        if !self.management_submission_matches(
            context,
            expected_management_draft_version,
            ManagementDraftKind::BuddyRename,
        ) {
            return self
                .command_failure("management_draft_stale", "伙伴改名草稿已变化或上下文已过期");
        }
        let profile = match self.buddy_storage.as_ref() {
            Some(storage) => match storage.buddy_profile(&context.expected_buddy_id) {
                Ok(profile) => profile,
                Err(error) => return self.buddy_storage_failure(error),
            },
            None => return self.command_failure("buddy_storage_unavailable", "伙伴存储尚未就绪"),
        };
        let result = match self.buddy_storage.as_mut() {
            Some(storage) => storage.rename_buddy(
                &context.expected_buddy_id,
                context.expected_buddies_revision,
                profile.profile_revision(),
                &label,
            ),
            None => return self.command_failure("buddy_storage_unavailable", "伙伴存储尚未就绪"),
        };
        match result {
            Ok(receipt) => {
                self.buddy_commit = Some(crate::contract::BuddyCommitView {
                    kind: "rename_buddy".into(),
                    from_buddy_id: context.expected_buddy_id.clone(),
                    from_revision: context.expected_buddies_revision,
                    to_buddy_id: context.expected_buddy_id.clone(),
                    to_revision: receipt.registry.revision,
                    management_version: expected_management_draft_version,
                });
                self.consume_management_submission(
                    context.clone(),
                    expected_management_draft_version,
                    ManagementDraftKind::BuddyRename,
                );
                self.publish_current_snapshot();
                DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: None,
                }
            }
            Err(error) => {
                self.close_generation_on_publication_error(&error);
                if error.publication_state()
                    == Some(moe_desktop_adapters::storage::BuddyPublicationState::Published)
                {
                    self.publish_current_snapshot();
                }
                self.buddy_storage_failure(error)
            }
        }
    }

    fn buddy_storage_failure(
        &self,
        error: moe_desktop_adapters::storage::BuddyStorageError,
    ) -> DispatchResult {
        use moe_desktop_adapters::storage::BuddyStorageError;
        let (code, message, disposition) = match &error {
            BuddyStorageError::Application(app_error) => (
                app_error.public_code().to_owned(),
                app_error.public_message().to_owned(),
                app_error.execution_disposition().as_str(),
            ),
            BuddyStorageError::Registry(registry_error) => buddy_registry_failure(registry_error),
            BuddyStorageError::RegistryCommit {
                disposition: moe_desktop_adapters::storage::BuddyPublicationState::NotPublished,
                source,
            }
            | BuddyStorageError::CatalogCommit {
                disposition: moe_desktop_adapters::storage::BuddyPublicationState::NotPublished,
                source,
            } => match source.as_ref() {
                BuddyStorageError::Application(app_error) => (
                    app_error.public_code().to_owned(),
                    app_error.public_message().to_owned(),
                    app_error.execution_disposition().as_str(),
                ),
                BuddyStorageError::Registry(registry_error) => {
                    buddy_registry_failure(registry_error)
                }
                BuddyStorageError::ModelConfiguration(error) => (
                    "model_configuration".to_owned(),
                    error.to_string(),
                    "not_executed",
                ),
                BuddyStorageError::Preparation(_) => (
                    "buddy_preparation_failed".to_owned(),
                    source.to_string(),
                    "unknown",
                ),
                BuddyStorageError::PendingRegistry
                | BuddyStorageError::PendingLegacySettings
                | BuddyStorageError::PendingConnections
                | BuddyStorageError::ConnectionMissing
                | BuddyStorageError::RevisionConflict
                | BuddyStorageError::BuddyNotFound
                | BuddyStorageError::InactiveBuddy => (
                    "buddy_storage_failed".to_owned(),
                    source.to_string(),
                    "not_executed",
                ),
                _ => (
                    "buddy_storage_failed".to_owned(),
                    error.to_string(),
                    "unknown",
                ),
            },
            BuddyStorageError::RegistryCommit { .. }
            | BuddyStorageError::CatalogCommit { .. }
            | BuddyStorageError::CandidateCommit { .. } => (
                "buddy_storage_failed".to_owned(),
                error.to_string(),
                "unknown",
            ),
            BuddyStorageError::Preparation(_) => (
                "buddy_preparation_failed".to_owned(),
                error.to_string(),
                "unknown",
            ),
            BuddyStorageError::Io {
                stage:
                    moe_desktop_adapters::storage::BuddyRegistryIoStage::WriteCandidate
                    | moe_desktop_adapters::storage::BuddyRegistryIoStage::SyncCandidate
                    | moe_desktop_adapters::storage::BuddyRegistryIoStage::SyncCandidateDirectory,
                ..
            } => (
                "buddy_preparation_failed".to_owned(),
                error.to_string(),
                "unknown",
            ),
            _ => (
                "buddy_storage_failed".to_owned(),
                error.to_string(),
                "not_executed",
            ),
        };
        DispatchResult {
            snapshot: Some(self.latest_snapshot()),
            error: Some(failure_with_disposition(&code, &message, disposition)),
        }
    }

    fn select_preset(&mut self, context: &BuddyContext, id: String, now_ms: u64) -> DispatchResult {
        let Some(storage) = self.buddy_storage.as_ref() else {
            return self.apply_business(Action::SelectPreset(id), now_ms);
        };
        let profile = match storage.buddy_profile(&context.expected_buddy_id) {
            Ok(profile) => profile,
            Err(error) => return self.buddy_storage_failure(error),
        };
        let Some(model) = profile.model() else {
            return self.apply_business(Action::SelectPreset(id), now_ms);
        };
        if let Some(connection) = model.connection_id() {
            // 连接用途在预设目录里只有它自己：重复选择是空操作，改用其他连接须经 bind_chat_usage。
            if connection.as_str() == id {
                return DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: None,
                };
            }
            return self.command_failure(
                "usage_bound_to_connection",
                "该伙伴的聊天配置引用了连接预设，请在用途配置中修改",
            );
        }
        if model.preset_id() == Some(id.as_str()) {
            return DispatchResult {
                snapshot: Some(self.latest_snapshot()),
                error: None,
            };
        }
        let preset = match self
            .latest_snapshot()
            .presets
            .into_iter()
            .find(|preset| preset.id == id)
        {
            Some(preset) => preset,
            None => return self.command_failure("invalid_preset", "预设不存在，已拒绝绑定"),
        };
        let current = self
            .model_settings
            .clone()
            .unwrap_or_else(|| moe_chat_app::ModelSettings {
                endpoint: model.endpoint().unwrap_or_default().to_owned(),
                model: model.model().to_owned(),
                persona: profile.persona().to_owned(),
                allow_transmission: false,
            });
        let changed_target = current.endpoint != preset.endpoint || current.model != preset.model;
        self.configure_model(
            ModelSettings {
                endpoint: preset.endpoint,
                model: preset.model,
                persona: profile.persona().to_owned(),
                allow_transmission: current.allow_transmission && !changed_target,
            },
            changed_target.then(String::new),
            context,
            Some(id),
            now_ms,
        )
    }

    /// 伙伴的非秘密模型配置视图：地址已按连接解析，许可取本次进程的运行期值。
    fn profile_model_settings(
        &self,
        buddy_id: &str,
        runtime: &BuddyRuntimeAuthorization,
    ) -> Option<ModelSettings> {
        let usage = self
            .buddy_storage
            .as_ref()?
            .chat_usage_settings(buddy_id)
            .ok()??;
        let mut settings = model_settings_of(&usage);
        settings.allow_transmission = runtime.allow_transmission;
        Some(settings)
    }

    /// 目录中该连接的当前条目（非秘密）；目录不可读或连接已不在时为 `None`。
    fn connection_summary(&self, connection_id: &str) -> Option<moe_chat_app::ConnectionSummary> {
        self.buddy_storage
            .as_ref()?
            .connection_catalog()
            .ok()?
            .connections
            .into_iter()
            .find(|connection| connection.id == connection_id)
    }

    /// 连接本次进程可用的凭据：仅当连接当前的协议、地址与地址种类与录入 Key 时
    /// 一致。连接已经变化（含目录已发布而档案未完成的封闭路径）时，旧 Key 不会
    /// 发往新地址；协议是否适配聊天不在这里判断。
    fn connection_key(&self, connection_id: &str) -> Option<String> {
        let summary = self.connection_summary(connection_id)?;
        let credential = self.connection_keys.get(connection_id)?;
        (credential.scope == ConnectionCredentialScope::of(&summary))
            .then(|| credential.key.clone())
    }

    /// 目录里的连接已与录入 Key 时不同：立即作废这份凭据。目录不可读（发布
    /// 结果未知）时不猜测，读取凭据的路径自会因拿不到目录而拒绝。
    fn expire_connection_credential(&mut self, connection_id: &str) {
        let mismatched = match (
            self.connection_summary(connection_id),
            self.connection_keys.get(connection_id),
        ) {
            (Some(summary), Some(credential)) => {
                credential.scope != ConnectionCredentialScope::of(&summary)
            }
            _ => false,
        };
        if mismatched {
            self.connection_keys.remove(connection_id);
        }
    }

    /// 伙伴发送时实际使用的凭据：连接用途取所引用连接的可用 Key，
    /// 历史内联端点沿用伙伴自己的 Key。
    fn buddy_key(&self, buddy_id: &str, inline_key: Option<String>) -> Option<String> {
        let usage = self
            .buddy_storage
            .as_ref()?
            .chat_usage_settings(buddy_id)
            .ok()??;
        match usage.connection_id {
            Some(connection_id) => self.connection_key(&connection_id),
            None => inline_key,
        }
    }

    /// 连接用途发送前的凭据复验：发送许可以可用 Key 为前提，缺失时拒绝发送。
    fn connection_send_blocked(&self) -> Option<&'static str> {
        let owner = self.active_context().ok()?.expected_buddy_id;
        let usage = self
            .buddy_storage
            .as_ref()?
            .chat_usage_settings(&owner)
            .ok()??;
        match usage.connection_id {
            Some(connection_id) if self.connection_key(&connection_id).is_none() => {
                Some(CONNECTION_KEY_UNAVAILABLE)
            }
            _ => None,
        }
    }

    /// 新建应用级连接。标识由存储签发；API Key 只留在宿主进程内存，并与录入时
    /// 连接自身的协议、地址与地址种类一起保管，不以能否解析聊天地址为条件。
    fn create_connection(
        &mut self,
        context: &BuddyContext,
        fields: ConnectionFields,
        expected_connections_revision: u64,
        api_key: Option<String>,
    ) -> DispatchResult {
        let config = match parse_connection(fields) {
            Ok(config) => config,
            Err((code, message)) => return self.command_failure(code, &message),
        };
        let Some(storage) = self.buddy_storage.as_mut() else {
            return self.command_failure("buddy_storage_unavailable", "连接目录尚未就绪");
        };
        let created = match storage.create_connection(expected_connections_revision, config) {
            Ok(created) => created,
            Err(error) => {
                if uncertain_commit(&error) {
                    self.close_after_uncertain_commit(&[]);
                }
                return self.connection_failure(error);
            }
        };
        if let Some(key) = api_key.filter(|key| !key.is_empty()) {
            let scope = ConnectionCredentialScope::of(&created.connection);
            self.connection_keys.insert(
                created.connection.id.clone(),
                ConnectionCredential { key, scope },
            );
        }
        self.after_catalog_commit(
            context,
            created.registry.revision,
            None,
            "连接已保存；API Key 仅在本次进程有效",
        );
        DispatchResult {
            snapshot: Some(self.latest_snapshot()),
            error: None,
        }
    }

    /// 编辑连接。引用它的伙伴按新地址重新绑定；地址或协议变化时不沿用旧 Key，
    /// 清除 Key 时这些伙伴的发送许可一并收回。Key 始终按连接自身的协议、地址
    /// 与地址种类保管，协议是否适配聊天由绑定或发送时单独检查。
    fn update_connection(
        &mut self,
        context: &BuddyContext,
        target: ConnectionTarget,
        fields: ConnectionFields,
        api_key: Option<String>,
    ) -> DispatchResult {
        let config = match parse_connection(fields) {
            Ok(config) => config,
            Err((code, message)) => return self.command_failure(code, &message),
        };
        let Some(storage) = self.buddy_storage.as_mut() else {
            return self.command_failure("buddy_storage_unavailable", "连接目录尚未就绪");
        };
        let current = match storage.connection_catalog() {
            Ok(catalog) => catalog
                .connections
                .into_iter()
                .find(|connection| connection.id == target.id),
            Err(error) => return self.connection_failure(error),
        };
        let Some(current) = current else {
            return self.command_failure("connection_not_found", "连接不存在");
        };
        let destination_changed = current.protocol != config.protocol()
            || current.endpoint != config.endpoint()
            || current.endpoint_kind != config.endpoint_kind();
        if destination_changed && api_key.is_none() {
            return self.command_failure(
                "api_key_required",
                "地址或协议已更改，请明确替换 API Key；空字符串可清除",
            );
        }
        // 目录可能已发布而档案未完成：提前记下引用伙伴，封闭路径只收回它们的许可。
        let affected: Vec<String> = storage
            .connection_references(&target.id)
            .map(|references| {
                references
                    .into_iter()
                    .map(|reference| reference.owner_id)
                    .collect()
            })
            .unwrap_or_default();
        let key_cleared = api_key.as_deref() == Some("");
        let updated = match storage.update_connection(
            target.expected_connections_revision,
            context.expected_buddies_revision,
            &target.id,
            target.expected_version,
            config,
            key_cleared,
        ) {
            Ok(updated) => updated,
            Err(error) => {
                if uncertain_commit(&error) {
                    // 目录可能已经发布：连接已与录入 Key 时不同，旧 Key 立即作废。
                    self.expire_connection_credential(&target.id);
                    self.close_after_uncertain_commit(&affected);
                }
                return self.connection_failure(error);
            }
        };
        let scope = ConnectionCredentialScope::of(&updated.connection);
        match api_key {
            Some(key) if key.is_empty() => {
                self.connection_keys.remove(&target.id);
            }
            Some(key) => {
                self.connection_keys
                    .insert(target.id.clone(), ConnectionCredential { key, scope });
            }
            None => {
                // 保留原凭据；它只对录入时的协议、地址与地址种类有效，范围已不同则作废。
                self.expire_connection_credential(&target.id);
            }
        }
        // 编辑成功后，指向该连接的在途探测与既有结果立即作废。
        self.drop_connection_test_for(&target.id);
        // 发送许可绑定确切地址并以可用 Key 为前提：地址变化或清除 Key 都收回引用伙伴的许可。
        if updated.destination_changed || key_cleared {
            for buddy in &updated.affected_buddies {
                if let Some(runtime) = self.buddy_runtime.get_mut(buddy) {
                    runtime.allow_transmission = false;
                }
            }
        }
        let commit = updated
            .registry_publication
            .map(|_| crate::contract::BuddyCommitView {
                kind: "update_connection".into(),
                from_buddy_id: context.expected_buddy_id.clone(),
                from_revision: context.expected_buddies_revision,
                to_buddy_id: context.expected_buddy_id.clone(),
                to_revision: updated.registry.revision,
                management_version: self.management_status.version,
            });
        let registry_revision = updated.registry.revision;
        if self.sync_selected_buddy_runtime().is_err() {
            self.model_settings = None;
            self.model_key = None;
        }
        self.after_catalog_commit(
            context,
            registry_revision,
            commit,
            if updated.destination_changed {
                "连接已更新；地址变化后发送许可需重新确认"
            } else if key_cleared {
                "连接已保存；清除 API Key 后发送许可需重新确认"
            } else {
                "连接已保存；API Key 仅在本次进程有效"
            },
        );
        DispatchResult {
            snapshot: Some(self.latest_snapshot()),
            error: None,
        }
    }

    /// 连接已成功变更或删除：指向它的既有结果立即隐藏。实际在途的探测不受
    /// 目录变化影响，请求已经发出，宿主保留它的账目直到回执到达并由
    /// [`poll_connection_probe`](Self::poll_connection_probe) 丢弃；期间新的测试
    /// 仍以 `request_pending` 拒绝，不会发出第二个请求。
    fn drop_connection_test_for(&mut self, connection_id: &str) {
        if self
            .connection_test
            .as_ref()
            .is_some_and(|test| test.connection_id == connection_id)
        {
            self.connection_test = None;
        }
    }

    /// 删除连接。仍被引用时存储拒绝并列出全部引用位置，宿主不留下失效绑定。
    fn delete_connection(
        &mut self,
        context: &BuddyContext,
        target: ConnectionTarget,
    ) -> DispatchResult {
        let Some(storage) = self.buddy_storage.as_mut() else {
            return self.command_failure("buddy_storage_unavailable", "连接目录尚未就绪");
        };
        let deleted = match storage.delete_connection(
            target.expected_connections_revision,
            &target.id,
            target.expected_version,
        ) {
            Ok(deleted) => deleted,
            Err(error) => {
                // 目录可能已经发布：连接即使只剩残片，它的凭据也立即作废。
                if uncertain_commit(&error) {
                    self.connection_keys.remove(&target.id);
                }
                return self.connection_failure(error);
            }
        };
        self.connection_keys.remove(&target.id);
        self.drop_connection_test_for(&target.id);
        self.after_catalog_commit(context, deleted.registry.revision, None, "连接已删除");
        DispatchResult {
            snapshot: Some(self.latest_snapshot()),
            error: None,
        }
    }

    /// 把当前伙伴的聊天用途绑定到连接：连接给出地址，用途独立保存模型与参数。
    /// 绑定携带用户选中连接时的版本；未被引用的连接改址不推进伙伴修订，这道
    /// 复验是旧表单与当前目录之间唯一的区别。
    fn bind_chat_usage(
        &mut self,
        context: &BuddyContext,
        fields: ChatUsageFields,
        now_ms: u64,
    ) -> DispatchResult {
        let ChatUsageFields {
            connection_id,
            expected_connection_version,
            model,
            parameters,
            persona,
            allow_transmission,
        } = fields;
        let parameters = match parse_parameters(&parameters) {
            Ok(parameters) => parameters,
            Err((code, message)) => return self.command_failure(code, &message),
        };
        let id = match moe_chat_app::ConnectionId::new(connection_id.clone()) {
            Ok(id) => id,
            Err(_) => return self.command_failure("connection_not_found", "连接不存在"),
        };
        let usage =
            match moe_chat_app::BuddyModelConfiguration::for_connection(id, model, parameters) {
                Ok(usage) => usage,
                Err(moe_chat_app::BuddyError::InvalidConfiguration) => {
                    return self.command_failure("model_configuration", "模型配置无效");
                }
                Err(_) => {
                    return self
                        .command_failure("unsupported_parameter", "用途参数不在受支持范围内");
                }
            };
        // 先复验用户选中时的连接版本，再检查发送许可的前提：旧表单不能借改址后的
        // 连接取得许可，版本已过期时也不该先报 Key 缺失。存储提交前会再做同一条复验。
        let selected = {
            let Some(storage) = self.buddy_storage.as_ref() else {
                return self.command_failure("buddy_storage_unavailable", "伙伴存储尚未就绪");
            };
            match storage.connection_catalog() {
                Ok(catalog) => catalog
                    .connections
                    .into_iter()
                    .find(|connection| connection.id == connection_id),
                Err(error) => return self.connection_failure(error),
            }
        };
        match selected {
            Some(connection) if connection.version == expected_connection_version => {}
            Some(_) => {
                return self.connection_failure(BuddyStorageError::Catalog(
                    moe_chat_app::ConnectionError::StaleConnection,
                ));
            }
            None => {
                return self.connection_failure(BuddyStorageError::Catalog(
                    moe_chat_app::ConnectionError::NotFound,
                ));
            }
        }
        // 发送许可以确切地址和可用 Key 为前提：启用前所引用的连接必须已有适用于当前地址的 Key。
        if allow_transmission && self.connection_key(&connection_id).is_none() {
            return self.command_failure(
                "api_key_required",
                "启用发送许可前必须先为该连接的当前地址提供 API Key",
            );
        }
        let management_version = self.management_status.version;
        let Some(storage) = self.buddy_storage.as_mut() else {
            return self.command_failure("buddy_storage_unavailable", "伙伴存储尚未就绪");
        };
        let commit = match storage.bind_chat_usage(
            &context.expected_buddy_id,
            moe_desktop_adapters::storage::UsageBindingFence {
                expected_buddies_revision: context.expected_buddies_revision,
                expected_connection_version,
            },
            usage,
            &persona,
            allow_transmission,
            now_ms,
        ) {
            Ok(commit) => commit,
            Err(error) => {
                if uncertain_commit(&error) {
                    self.close_after_uncertain_commit(std::slice::from_ref(
                        &context.expected_buddy_id,
                    ));
                }
                return self.connection_failure(error);
            }
        };
        let next_context = BuddyContext {
            expected_buddy_id: context.expected_buddy_id.clone(),
            expected_buddies_revision: commit.receipt.registry.revision,
        };
        if let Ok(status) = self
            .management_drafts
            .coordinate_commit(context, next_context)
        {
            self.management_status = status;
            self.management_discarded_version = self.management_status.discarded_version;
        }
        self.buddy_commit = Some(crate::contract::BuddyCommitView {
            kind: "bind_chat_usage".into(),
            from_buddy_id: context.expected_buddy_id.clone(),
            from_revision: context.expected_buddies_revision,
            to_buddy_id: context.expected_buddy_id.clone(),
            to_revision: commit.receipt.registry.revision,
            management_version,
        });
        self.buddy_runtime.insert(
            context.expected_buddy_id.clone(),
            BuddyRuntimeAuthorization {
                api_key: None,
                allow_transmission,
            },
        );
        if self.sync_selected_buddy_runtime().is_err() {
            self.model_settings = None;
            self.model_key = None;
        }
        self.host_notice = Some("聊天用途已保存；API Key 与发送许可仅在本次进程有效".into());
        self.advance_generation_catalog_generation();
        self.publish_current_snapshot();
        DispatchResult {
            snapshot: Some(self.latest_snapshot()),
            error: None,
        }
    }

    /// 受理一次连接测试：只对已保存连接做与 update/delete 相同的 CAS 复验与
    /// 用途校验，通过后立即返回；真正的探测在后台线程执行，结果由宿主循环
    /// 轮询发布。探测不带人设、记忆或会话历史，不登记聊天轮次，不改动任何
    /// 伙伴的绑定、许可或管理稿，也不落盘。
    fn test_connection(
        &mut self,
        _context: &BuddyContext,
        target: ConnectionTarget,
        model: Option<String>,
        parameters: Vec<ParameterView>,
    ) -> DispatchResult {
        // model 为 null（只探测连接本身）时不允许携带参数。
        if model.is_none() && !parameters.is_empty() {
            return self
                .command_failure("invalid_parameters", "只探测连接本身时 parameters 必须为空");
        }
        // 与 update/delete 相同的 CAS 复验：目录修订、连接存在性与版本。
        let summary = {
            let Some(storage) = self.buddy_storage.as_ref() else {
                return self.command_failure("buddy_storage_unavailable", "连接目录尚未就绪");
            };
            let catalog = match storage.connection_catalog() {
                Ok(catalog) => catalog,
                Err(error) => return self.connection_failure(error),
            };
            if catalog.revision != target.expected_connections_revision {
                return self.connection_failure(BuddyStorageError::Catalog(
                    moe_chat_app::ConnectionError::StaleCatalog,
                ));
            }
            catalog
                .connections
                .into_iter()
                .find(|connection| connection.id == target.id)
        };
        let Some(summary) = summary else {
            return self.connection_failure(BuddyStorageError::Catalog(
                moe_chat_app::ConnectionError::NotFound,
            ));
        };
        if summary.version != target.expected_version {
            return self.connection_failure(BuddyStorageError::Catalog(
                moe_chat_app::ConnectionError::StaleConnection,
            ));
        }
        // 同一进程最多一个在途探测。连接变更或撤权只隐藏视图、不清账目，所以
        // 先收走已经到达的回执：请求确实结束后才放行新的测试。
        if self.connection_probe.is_some() {
            self.poll_connection_probe();
            if self.connection_probe.is_some() {
                return self.command_failure("request_pending", "已有连接测试正在进行，请稍后再试");
            }
        }
        // 只探测已保存连接解析出的完整聊天请求路径；协议未适配聊天在这里拒绝。
        let endpoint = match summary.chat_endpoint() {
            Ok(endpoint) => endpoint,
            Err(moe_agent_runtime::GatewayError::UnsupportedCapability) => {
                return self.command_failure(
                    "connection_protocol_unsupported",
                    "该连接的协议尚不能用于聊天",
                );
            }
            Err(_) => {
                return self.command_failure("connection_invalid", "连接配置无效");
            }
        };
        // 最后把 model=Some 的用途校验成一份可绑定的合法配置：保证探测的就是
        // 将来能绑定的用途。参数映射与 bind_chat_usage 完全一致。
        let probe_parameters = if let Some(model) = &model {
            let parameters = match parse_parameters(&parameters) {
                Ok(parameters) => parameters,
                Err((code, message)) => return self.command_failure(code, &message),
            };
            let id = match moe_chat_app::ConnectionId::new(target.id.clone()) {
                Ok(id) => id,
                Err(_) => return self.command_failure("connection_not_found", "连接不存在"),
            };
            match moe_chat_app::BuddyModelConfiguration::for_connection(id, model, parameters) {
                Ok(usage) => usage.parameters().clone(),
                Err(moe_chat_app::BuddyError::InvalidConfiguration) => {
                    return self.command_failure("model_configuration", "模型配置无效");
                }
                Err(_) => {
                    return self
                        .command_failure("unsupported_parameter", "用途参数不在受支持范围内");
                }
            }
        } else {
            BTreeMap::new()
        };
        let scope = ConnectionCredentialScope::of(&summary);
        let credential = self.connection_key(&target.id);
        let probe_model = model.clone();
        match moe_desktop_adapters::connection_probe::start(
            moe_desktop_adapters::connection_probe::ProbeTarget {
                endpoint,
                credential: credential.clone(),
                model: probe_model.clone(),
                parameters: probe_parameters,
            },
        ) {
            Ok(receiver) => {
                self.connection_probe = Some(PendingConnectionProbe {
                    receiver,
                    connection_id: target.id.clone(),
                    connection_version: summary.version,
                    scope,
                    model: probe_model,
                    with_key: credential.is_some(),
                });
                self.connection_test = Some(crate::contract::ConnectionTestView {
                    connection_id: target.id,
                    connection_version: summary.version,
                    model,
                    status: "pending".into(),
                    http_status: None,
                    elapsed_ms: 0,
                    message: CONNECTION_TEST_PENDING_MESSAGE.to_owned(),
                });
                self.publish_current_snapshot();
                DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: None,
                }
            }
            Err(_) => {
                // 探测线程起不来：不发请求，按不可达收口并发布，不留挂起的 pending。
                self.connection_test = Some(crate::contract::ConnectionTestView {
                    connection_id: target.id,
                    connection_version: summary.version,
                    model,
                    status: "unreachable".into(),
                    http_status: None,
                    elapsed_ms: 0,
                    message: "无法启动探测线程；尚未发送".into(),
                });
                self.publish_current_snapshot();
                DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: None,
                }
            }
        }
    }

    /// 宿主循环轮询在途探测。取到回执或通道断开（按不可达收口）后先复验再
    /// 发布：应用已撤权、连接已不在目录、版本已变或协议/地址/地址种类与发起
    /// 时不同，都丢弃结果并保持视图隐藏。账目随回执一并结清，此后才能受理
    /// 新的测试。
    fn poll_connection_probe(&mut self) {
        let reply = match self.connection_probe.as_ref() {
            Some(pending) => match pending.receiver.try_recv() {
                Ok(reply) => reply,
                Err(mpsc::TryRecvError::Empty) => return,
                Err(mpsc::TryRecvError::Disconnected) => {
                    moe_desktop_adapters::connection_probe::ProbeReply {
                        verdict: moe_desktop_adapters::connection_probe::ProbeVerdict::Unreachable,
                        http_status: None,
                        elapsed_ms: 0,
                    }
                }
            },
            None => return,
        };
        let pending = self.connection_probe.take().expect("probe checked above");
        let summary = self.connection_summary(&pending.connection_id);
        let keep = !self.app_snapshot().is_ok_and(|snapshot| snapshot.revoked)
            && summary.as_ref().is_some_and(|summary| {
                summary.version == pending.connection_version
                    && ConnectionCredentialScope::of(summary) == pending.scope
            });
        if !keep {
            // 连接已变化或应用已撤权：迟到的回执直接丢弃，不发布过期视图。
            self.connection_test = None;
            self.publish_current_snapshot();
            return;
        }
        let (status, message) = connection_test_outcome(
            reply.verdict,
            reply.http_status,
            pending.model.is_some(),
            pending.with_key,
        );
        self.connection_test = Some(crate::contract::ConnectionTestView {
            connection_id: pending.connection_id,
            connection_version: pending.connection_version,
            model: pending.model,
            status: status.to_owned(),
            http_status: reply.http_status,
            elapsed_ms: reply.elapsed_ms,
            message: message.to_owned(),
        });
        self.publish_current_snapshot();
    }

    /// 目录提交成功后的宿主收尾：把管理稿上下文协调到新修订、记录回执并发布快照。
    fn after_catalog_commit(
        &mut self,
        context: &BuddyContext,
        registry_revision: u64,
        commit: Option<crate::contract::BuddyCommitView>,
        notice: &str,
    ) {
        if commit.is_some() {
            let next_context = BuddyContext {
                expected_buddy_id: context.expected_buddy_id.clone(),
                expected_buddies_revision: registry_revision,
            };
            if let Ok(status) = self
                .management_drafts
                .coordinate_commit(context, next_context)
            {
                self.management_status = status;
                self.management_discarded_version = self.management_status.discarded_version;
            }
            self.buddy_commit = commit;
        }
        self.host_notice = Some(notice.to_owned());
        self.advance_generation_catalog_generation();
        self.publish_current_snapshot();
    }

    /// Published/Unknown 封闭路径：只收回受影响伙伴的发送许可并撤销生成资格。
    /// 其他伙伴的许可与实例状态保持一致，不留下投影与实际发送能力不符；缓存的
    /// 模型设置与 Key 镜像按存储现状重新解析，不沿用改址前的投影。
    fn close_after_uncertain_commit(&mut self, affected: &[String]) {
        for buddy in affected {
            if let Some(runtime) = self.buddy_runtime.get_mut(buddy) {
                runtime.allow_transmission = false;
            }
        }
        if self
            .latest_snapshot()
            .active_buddy_id
            .is_some_and(|active| affected.contains(&active))
            && let Some(settings) = &mut self.model_settings
        {
            settings.allow_transmission = false;
        }
        // 连接可能已经变化而凭据随之作废：缓存的模型设置与 Key 镜像按存储现状
        // 重新解析（与成功提交后的做法相同），快照不把失效的 Key 报告为可用，
        // 也不让二者各说各话。
        if self.sync_selected_buddy_runtime().is_err() {
            self.model_settings = None;
            self.model_key = None;
        }
        // 封闭路径上既有结果可能已失效：立即隐藏，不发布过期视图。实际在途的
        // 探测同样保留账目到回执到达，期间不接受第二个请求。
        self.connection_test = None;
        self.host_notice = Some("连接目录提交已发生或结果未知；受影响伙伴的发送许可已收回".into());
        self.close_generation_credentials();
        self.publish_current_snapshot();
    }

    /// 连接命令的失败映射：未发布的具体原因转为固定公开码，其余沿用存储映射。
    fn connection_failure(&self, error: BuddyStorageError) -> DispatchResult {
        use BuddyStorageError::{
            Catalog, CatalogCommit, ConnectionConfiguration, RegistryCommit, Usage,
        };
        use moe_chat_app::ConnectionError;
        use moe_chat_app::UsageResolveError;
        use moe_desktop_adapters::storage::BuddyPublicationState::NotPublished;
        let inner = match &error {
            RegistryCommit {
                disposition: NotPublished,
                source,
            }
            | CatalogCommit {
                disposition: NotPublished,
                source,
            } => source.as_ref(),
            other => other,
        };
        let specific = match inner {
            Catalog(ConnectionError::InUse(references)) => Some((
                "connection_in_use",
                format!(
                    "连接仍被 {} 个伙伴的聊天使用：{}；请先为这些伙伴选择其他连接",
                    references.len(),
                    references
                        .iter()
                        .map(|reference| reference.owner_label.as_str())
                        .collect::<Vec<_>>()
                        .join("、")
                ),
            )),
            Catalog(ConnectionError::StaleCatalog) => Some((
                "connection_context_stale",
                "连接目录已变化，请刷新后重试".to_owned(),
            )),
            Catalog(ConnectionError::StaleConnection) => Some((
                "connection_stale",
                "连接已被修改或删除，请刷新后重试".to_owned(),
            )),
            Catalog(ConnectionError::NotFound) | Usage(UsageResolveError::ConnectionMissing) => {
                Some(("connection_not_found", "连接不存在".to_owned()))
            }
            Catalog(ConnectionError::CapacityExceeded) => {
                Some(("connections_full", "连接数量已达到上限".to_owned()))
            }
            Catalog(ConnectionError::RevisionExhausted) => Some((
                "connection_revision_exhausted",
                "连接目录修订号已耗尽".to_owned(),
            )),
            Catalog(_) => Some(("connection_catalog_invalid", "连接目录无效".to_owned())),
            ConnectionConfiguration(error) => Some((
                "connection_invalid",
                connection_error_message(error).to_owned(),
            )),
            Usage(UsageResolveError::Unsupported(_)) => Some((
                "connection_protocol_unsupported",
                "该连接的协议尚不能用于聊天".to_owned(),
            )),
            _ => None,
        };
        match specific {
            Some((code, message)) => DispatchResult {
                snapshot: Some(self.latest_snapshot()),
                error: Some(failure(code, &message)),
            },
            None => self.buddy_storage_failure(error),
        }
    }

    fn command_failure(&self, code: &str, message: &str) -> DispatchResult {
        DispatchResult {
            snapshot: Some(self.latest_snapshot()),
            error: Some(failure(code, message)),
        }
    }

    fn configure_model(
        &mut self,
        settings: ModelSettings,
        api_key: Option<String>,
        context: &BuddyContext,
        preset_id_override: Option<String>,
        now_ms: u64,
    ) -> DispatchResult {
        // 连接用途不能被旧的内联表单覆盖成内联端点；请改用 bind_chat_usage。
        if self.buddy_storage.as_ref().is_some_and(|storage| {
            storage
                .buddy_profile(&context.expected_buddy_id)
                .is_ok_and(|profile| {
                    profile
                        .model()
                        .is_some_and(|model| model.connection_id().is_some())
                })
        }) {
            return self.command_failure(
                "usage_bound_to_connection",
                "该伙伴的聊天配置引用了连接预设，请在用途配置中修改",
            );
        }
        if let Some(current) = self.model_settings.as_ref()
            && (current.endpoint != settings.endpoint || current.model != settings.model)
            && api_key.is_none()
        {
            return self.command_failure(
                "api_key_required",
                "端点或模型已更改，请明确替换 API Key；空字符串可清除",
            );
        }
        let next_key = match api_key {
            Some(value) if !value.is_empty() => Some(value),
            Some(_) => None,
            None => self.model_key.clone(),
        };
        if settings.allow_transmission && next_key.is_none() {
            return self.command_failure("api_key_required", "启用发送许可前必须提供 API Key");
        }
        let active_preset = self.latest_snapshot().active_preset;
        let management_version = self.management_status.version;
        let commit_kind = if preset_id_override.is_some() {
            "select_preset"
        } else {
            "configure_model"
        };
        if let Some(storage) = self.buddy_storage.as_mut() {
            let profile = match storage.buddy_profile(&context.expected_buddy_id) {
                Ok(profile) => profile,
                Err(error) => return self.buddy_storage_failure(error),
            };
            let preset_id = preset_id_override.unwrap_or_else(|| {
                profile.model().map_or_else(
                    || active_preset,
                    |model| model.preset_id().unwrap_or_default().to_owned(),
                )
            });
            let model_binding = match moe_chat_app::BuddyModelConfiguration::new(
                settings.endpoint.clone(),
                settings.model.clone(),
                preset_id,
            ) {
                Ok(binding) => binding,
                Err(error) => {
                    return self.command_failure("model_configuration", &error.to_string());
                }
            };
            let result = storage.commit_configuration_with_runtime(
                &context.expected_buddy_id,
                context.expected_buddies_revision,
                profile.profile_revision(),
                model_binding,
                settings.clone(),
                now_ms,
            );
            let receipt = match result {
                Ok(receipt) => receipt,
                Err(error) => {
                    let uncertain = matches!(
                        error.publication_state(),
                        Some(
                            moe_desktop_adapters::storage::BuddyPublicationState::Published
                                | moe_desktop_adapters::storage::BuddyPublicationState::Unknown
                        )
                    );
                    if uncertain {
                        if let Some(settings) = &mut self.model_settings {
                            settings.allow_transmission = false;
                        }
                        if let Some(runtime) =
                            self.buddy_runtime.get_mut(&context.expected_buddy_id)
                        {
                            runtime.allow_transmission = false;
                        }
                        self.host_notice =
                            Some("伙伴配置提交已发生或结果未知；当前实例已封闭配置与发送".into());
                        // 封闭路径同步撤销生成资格：结果未知时不得沿用陈旧缓存 Key。
                        self.close_generation_credentials();
                        self.publish_current_snapshot();
                    }
                    return self.buddy_storage_failure(error);
                }
            };
            let next_context = BuddyContext {
                expected_buddy_id: context.expected_buddy_id.clone(),
                expected_buddies_revision: receipt.registry.revision,
            };
            if let Ok(status) = self
                .management_drafts
                .coordinate_commit(context, next_context)
            {
                self.management_status = status;
                self.management_discarded_version = self.management_status.discarded_version;
            }
            self.buddy_commit = Some(crate::contract::BuddyCommitView {
                kind: commit_kind.into(),
                from_buddy_id: context.expected_buddy_id.clone(),
                from_revision: context.expected_buddies_revision,
                to_buddy_id: context.expected_buddy_id.clone(),
                to_revision: receipt.registry.revision,
                management_version,
            });
        } else {
            if self.persistence_enabled {
                return self.command_failure("buddy_storage_unavailable", "伙伴存储尚未就绪");
            }
            let Ok(app) = self.app_mut() else {
                return self.command_failure("application_unavailable", "聊天应用当前不可用");
            };
            if let Err(error) = app.configure_model(&settings) {
                return self.app_failure(error);
            }
        }
        let committed_allow_transmission = settings.allow_transmission;
        self.model_settings = Some(settings);
        self.model_key = next_key;
        if self.buddy_storage.is_none() {
            self.buddy_commit = None;
        }
        self.buddy_runtime.insert(
            context.expected_buddy_id.clone(),
            BuddyRuntimeAuthorization {
                api_key: self.model_key.clone(),
                allow_transmission: committed_allow_transmission,
            },
        );
        self.host_notice = Some("模型设置已保存；密钥与发送许可仅在本次进程有效".into());
        self.advance_generation_catalog_generation();
        self.publish_current_snapshot();
        DispatchResult {
            snapshot: Some(self.latest_snapshot()),
            error: None,
        }
    }

    fn app_failure(&self, error: moe_chat_app::AppError) -> DispatchResult {
        DispatchResult {
            snapshot: Some(self.latest_snapshot()),
            error: Some(Failure {
                code: error.public_code().to_owned(),
                message: error.public_message().to_owned(),
                disposition: error.execution_disposition().as_str().to_owned(),
            }),
        }
    }

    fn publish_current_snapshot(&mut self) {
        let storage_unknown = self
            .buddy_storage
            .as_ref()
            .is_some_and(BuddyStorage::registry_is_unknown);
        let mut snapshot = self.current_projection().unwrap_or_else(|message| {
            let mut fallback = self.latest_snapshot();
            fallback.close_confirmation = false;
            fallback.close_intent = None;
            if storage_unknown {
                fallback.external_transmission_allowed = false;
                if let Some(settings) = &mut fallback.model_settings {
                    settings.allow_transmission = false;
                }
            }
            fallback.notice = Some(format!("伙伴存储状态未知；当前操作已封闭：{message}"));
            fallback
        });
        if storage_unknown {
            snapshot.external_transmission_allowed = false;
            if let Some(settings) = &mut snapshot.model_settings {
                settings.allow_transmission = false;
            }
        }
        self.apply_exit_confirmation_overlay(&mut snapshot);
        snapshot.close_intent = snapshot.close_confirmation.then(|| {
            match self.pending_exit.as_ref().map(|pending| pending.intent) {
                Some(ExitIntent::QuitApplication) => CloseIntent::QuitApplication,
                _ => CloseIntent::CloseChat,
            }
        });
        snapshot.buddy_commit = self.buddy_commit.clone();
        decorate_snapshot(
            &mut snapshot,
            self.model_settings.as_ref(),
            self.model_key.is_some(),
            self.persistence_enabled,
            self.combined_host_notice(),
        );
        if storage_unknown {
            snapshot.external_transmission_allowed = false;
            if let Some(settings) = &mut snapshot.model_settings {
                settings.allow_transmission = false;
            }
        }
        self.decorate_management_snapshot(&mut snapshot);
        self.publish_snapshot(&snapshot);
    }

    fn decorate_management_snapshot(&self, snapshot: &mut Snapshot) {
        snapshot.management_draft = ManagementDraftView {
            version: self.management_status.version,
            dirty: self.management_status.dirty,
            kind: self.management_status.kind,
        };
        snapshot.management_exit = self.management_exit_version.and_then(|version| {
            self.pending_exit
                .as_ref()
                .map(|pending| ManagementExitView {
                    version,
                    intent: close_intent(pending.intent),
                })
        });
        snapshot.management_discarded_version = self.management_discarded_version;
    }

    fn sync_management_drafts(&mut self) {
        let status = self.management_drafts.current();
        if status == self.management_status {
            return;
        }
        self.management_status = status.clone();
        self.management_discarded_version = status.discarded_version;
        if self.pending_exit.is_some() {
            self.management_exit_version = Some(status.version);
        }
        self.publish_current_snapshot();
    }

    fn accept_management_draft_state(
        &mut self,
        version: u64,
        dirty: bool,
        kind: ManagementDraftKind,
        context: BuddyContext,
    ) -> Result<ManagementDraftAck, String> {
        let restricted_unknown_update = self
            .buddy_storage
            .as_ref()
            .is_some_and(BuddyStorage::registry_is_unknown)
            && self.last_known_context_matches(&context)
            && self.management_status.context.as_ref() == Some(&context);
        if !restricted_unknown_update && let Some(error) = self.context_failure(&context) {
            return Err(error.message);
        }
        let accepted = self
            .management_drafts
            .update(version, dirty, kind, context)
            .map_err(str::to_owned)?;
        self.management_status = accepted.clone();
        self.management_discarded_version = accepted.discarded_version;
        if self.pending_exit.is_some() {
            self.management_exit_version = Some(accepted.version);
        }
        self.publish_current_snapshot();
        Ok(ManagementDraftAck {
            version: accepted.version,
            dirty: accepted.dirty,
        })
    }

    fn start_external_request(&mut self) {
        let owner = match self.active_context() {
            Ok(context) => context.expected_buddy_id,
            Err(message) => {
                self.host_notice = Some(message);
                self.publish_current_snapshot();
                return;
            }
        };
        if self.model_requests.contains_key(&owner) {
            return;
        }
        let request = match self.app_mut() {
            Ok(app) => app.take_external_request(),
            Err(message) => {
                self.host_notice = Some(message);
                self.publish_current_snapshot();
                return;
            }
        };
        let Some(request) = request else {
            return;
        };
        // 凭据随请求实际引用的连接：连接用途取该连接对当前地址可用的 Key，历史内联取伙伴自己的。
        let request_connection = request.connection_id().map(str::to_owned);
        let (input, ticket) = request.into_parts();
        let api_key = match request_connection.as_deref() {
            Some(connection_id) => match self.connection_key(connection_id) {
                Some(key) => key,
                None => {
                    // 连接用途没有可用 Key：以“尚未发送”失败收口，不以空 Key 联网。
                    self.complete_external(
                        &owner,
                        ticket,
                        moe_agent_runtime::ModelOutcome::Failed(
                            moe_agent_runtime::ModelFailure::Unavailable,
                        ),
                        "连接的 API Key 不可用，尚未发送".to_owned(),
                    );
                    return;
                }
            },
            None if self.buddy_storage.is_some() => self
                .buddy_runtime
                .get(&owner)
                .and_then(|runtime| runtime.api_key.clone())
                .unwrap_or_default(),
            None => self.model_key.clone().unwrap_or_default(),
        };
        match moe_desktop_adapters::transport::start(input, api_key) {
            Ok(receiver) => {
                self.model_requests
                    .insert(owner, PendingExternalRequest { receiver, ticket });
            }
            Err(_) => self.complete_external(
                &owner,
                ticket,
                moe_agent_runtime::ModelOutcome::Failed(
                    moe_agent_runtime::ModelFailure::Unavailable,
                ),
                "无法启动请求线程；尚未发送".into(),
            ),
        }
    }

    fn poll_external_request(&mut self) {
        let owners = self.model_requests.keys().cloned().collect::<Vec<_>>();
        for owner in owners {
            let result = match self
                .model_requests
                .get(&owner)
                .map(|request| request.receiver.try_recv())
            {
                Some(Ok(reply)) => Some((reply.outcome, reply.message.to_owned())),
                Some(Err(mpsc::TryRecvError::Empty)) | None => None,
                Some(Err(mpsc::TryRecvError::Disconnected)) => Some((
                    moe_agent_runtime::ModelOutcome::Unknown,
                    "请求线程已中断；结果未知，不会重发".into(),
                )),
            };
            if let Some((outcome, message)) = result
                && let Some(request) = self.model_requests.remove(&owner)
            {
                self.complete_external(&owner, request.ticket, outcome, message);
            }
        }
    }

    /// 轮询生成完成回执；接纳后发布生成状态失效通知。
    /// 计数器/水位错误显式呈现，不吞错也不假装任务已收口。
    fn poll_generation_completions(&mut self) {
        while let Ok(completion) = self.generation_events.try_recv() {
            if self.workbench.generation_complete(completion).is_err() {
                self.host_notice =
                    Some("生成回执接纳失败；生成任务状态已停止推进，请重启应用".into());
            }
            self.emit_generation_revision();
        }
    }

    /// 生成状态变化只发布 `{ revision }` 失效通知，不广播正文或配置。
    fn emit_generation_revision(&mut self) {
        if let Some(revision) = self.workbench.drain_generation_emission() {
            self.port.emit_generation(revision);
        }
    }

    /// 工具状态变化只发布 `{ revision }` 失效通知；由退出门等宿主路径触发时同样发布。
    fn emit_tools_revision(&mut self) {
        if let Some(revision) = self.workbench.drain_tools_emission() {
            self.port.emit_tools(revision);
        }
    }

    /// 助手状态变化只发布 `{ revision }` 失效通知；worker 完成由宿主循环取走。
    fn emit_assistant_revision(&mut self) {
        if let Some(revision) = self.workbench.drain_assistant_emission() {
            self.port.emit_assistant(revision);
        }
    }

    /// MCP 状态变化只发布 `{ revision }` 失效通知；连接活动由宿主循环取走。
    fn emit_mcp_revision(&mut self) {
        if let Some(revision) = self.workbench.drain_mcp_emission() {
            self.port.emit_mcp(revision);
        }
    }

    /// 由受信伙伴应用实际发布的非秘密预设构建生成目录投影；
    /// Key 仅在原授权 owner 内解析，缺 Key 明确投影为不可用。
    fn refresh_generation_catalog(&mut self) {
        self.refresh_generation_catalog_with(self.active_generation_key());
    }

    fn refresh_generation_catalog_with(&mut self, key: Option<String>) {
        let owner = self
            .active_context()
            .map(|context| context.expected_buddy_id)
            .unwrap_or_default();
        let selection_generation = self.latest_snapshot().buddies_revision;
        let presets = match self.app.as_ref() {
            Some(app) => app.preset_catalog(),
            None => match self
                .buddy_storage
                .as_ref()
                .and_then(|storage| storage.active_application().ok())
            {
                Some(app) => app.preset_catalog(),
                None => Vec::new(),
            },
        };
        let source = generation_catalog::CatalogSource {
            owner,
            selection_generation,
            host_generation: self.generation_catalog_generation,
        };
        let catalog = generation_catalog::project_catalog(source.clone(), &presets, key.is_some());
        if self
            .workbench
            .generation_refresh_catalog(source, catalog, key)
            .is_err()
        {
            // 目录水位耗尽属封闭故障：明确呈现，不继续沿用旧目录或旧 Key。
            self.host_notice = Some("生成目录刷新失败；生成授权已拒绝，请重启应用".into());
        }
        self.emit_generation_revision();
        // 目录/Key/伙伴来源变化同时作废助手绑定，立即发布助手失效通知。
        self.emit_assistant_revision();
    }

    fn active_generation_key(&self) -> Option<String> {
        let Some(storage) = self.buddy_storage.as_ref() else {
            return self.model_key.clone();
        };
        let owner = storage.active_buddy_id().ok()?;
        let usage = storage.chat_usage_settings(owner).ok()??;
        if usage.connection_id.is_some() {
            return None;
        }
        self.buddy_runtime.get(owner)?.api_key.clone()
    }

    /// 配置、凭据或伙伴选择每次实际变化都推进目录代际；A→B→A 不复用旧授权。
    fn advance_generation_catalog_generation(&mut self) {
        self.generation_catalog_generation = self.generation_catalog_generation.saturating_add(1);
        self.refresh_generation_catalog();
    }

    /// Published/Unknown 封闭路径：同步按无凭据刷新目录，
    /// 撤销生成资格并拒绝继续使用结果未知的陈旧缓存 Key。
    fn close_generation_credentials(&mut self) {
        self.generation_catalog_generation = self.generation_catalog_generation.saturating_add(1);
        self.refresh_generation_catalog_with(None);
    }

    fn close_generation_on_publication_error(
        &mut self,
        error: &moe_desktop_adapters::storage::BuddyStorageError,
    ) {
        use moe_desktop_adapters::storage::BuddyPublicationState::{Published, Unknown};
        if matches!(error.publication_state(), Some(Published | Unknown)) {
            self.close_generation_credentials();
        }
    }

    fn complete_external(
        &mut self,
        owner: &str,
        ticket: moe_chat_app::ExternalRequestTicket,
        outcome: moe_agent_runtime::ModelOutcome,
        message: String,
    ) {
        let now_ms = self.now_ms();
        let result = if let Some(storage) = self.buddy_storage.as_mut() {
            storage
                .complete_external_for_buddy(owner, ticket, outcome, now_ms)
                .map_err(|error| error.to_string())
        } else {
            self.app_mut().and_then(|app| {
                app.complete_external(ticket, outcome, now_ms)
                    .map_err(|error| error.public_message().to_owned())
            })
        };
        if self
            .active_context()
            .is_ok_and(|context| context.expected_buddy_id == owner)
        {
            self.host_notice = Some(result.err().unwrap_or(message));
            self.publish_current_snapshot();
        }
    }

    /// CloseChat consumes only the selected app's current session draft.
    fn close_from_ui(&mut self, context: BuddyContext, now_ms: u64) -> DispatchResult {
        self.sync_management_drafts();
        if self.app_snapshot().is_ok_and(|snapshot| snapshot.revoked) {
            return match self.finish_close(None) {
                Ok(()) => DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: None,
                },
                Err(message) => DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: Some(failure_with_disposition(
                        "window_hide_failed",
                        &message,
                        "unknown",
                    )),
                },
            };
        }
        if self.management_status.dirty {
            if let Err(message) = self.associate_exit(
                ExitRequest {
                    id: 0,
                    intent: ExitIntent::CloseChat,
                    buddy_context: Some(context.clone()),
                },
                context,
            ) {
                return self.command_failure("close_state_unavailable", &message);
            }
            self.management_exit_version = Some(self.management_status.version);
            self.publish_current_snapshot();
            return DispatchResult {
                snapshot: Some(self.latest_snapshot()),
                error: None,
            };
        }
        let result = self.apply_business(Action::Close(PanelKind::Chat), now_ms);
        if result.error.is_some() {
            return result;
        }
        let Some(snapshot) = result.snapshot.as_ref() else {
            return self.command_failure("close_state_unavailable", "关闭状态无法读取");
        };
        if snapshot.close_confirmation {
            if self.pending_exit.is_some()
                && let Err(error) = self.present_confirmation()
            {
                eprintln!("moe-buddy-tauri: unable to present close confirmation: {error}");
            }
            return result;
        }
        let pending_request_id = self.pending_exit.as_ref().map(|pending| pending.request_id);
        let intent = self.pending_exit.take().map(|pending| pending.intent);
        match self.finish_close(intent) {
            Ok(()) => result,
            Err(message) => {
                if intent == Some(ExitIntent::QuitApplication)
                    && let Some(owner) = pending_request_id
                    && let Some(project) = self.workbench.release_exit(owner)
                {
                    let _ = self.port.emit_workbench_project(project);
                    self.emit_tools_revision();
                }
                DispatchResult {
                    snapshot: result.snapshot,
                    error: Some(Failure {
                        code: "window_hide_failed".to_owned(),
                        message,
                        disposition: "unknown".to_owned(),
                    }),
                }
            }
        }
    }

    fn confirm_close(
        &mut self,
        discard: bool,
        expected_intent: Option<CloseIntent>,
        context: BuddyContext,
        now_ms: u64,
    ) -> DispatchResult {
        if self
            .pending_exit
            .as_ref()
            .is_some_and(|pending| pending.intent == ExitIntent::QuitApplication)
            && let Err(message) = self.workbench.final_exit_check()
        {
            return self.quit_state_failure(message.to_owned());
        }
        if let Some(error) = self.exit_context_failure(&context) {
            return DispatchResult {
                snapshot: Some(self.latest_snapshot()),
                error: Some(error),
            };
        }
        self.sync_management_drafts();
        if self
            .buddy_storage
            .as_ref()
            .is_some_and(BuddyStorage::registry_is_unknown)
        {
            let Some(pending) = self.pending_exit.clone() else {
                return self.command_failure("no_pending_confirmation", "没有待处理的退出确认");
            };
            if pending.intent != ExitIntent::QuitApplication
                || expected_intent != Some(CloseIntent::QuitApplication)
                || pending.buddy_context != context
                || !pending.host_confirmation
            {
                return self
                    .command_failure("close_confirmation_stale", "退出确认或伙伴上下文已变化");
            }
            if !discard {
                self.release_pending_quit_gate();
                self.pending_exit = None;
                self.management_exit_version = None;
                self.publish_current_snapshot();
                return DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: None,
                };
            }
            let management_confirmed = self.pending_exit.as_ref().is_some_and(|pending| {
                pending.management_discard_confirmed_version == Some(self.management_status.version)
            });
            if self.management_status.dirty && !management_confirmed {
                return self.command_failure("management_draft_pending", "请先明确处理管理草稿");
            }
            let revisions = match self.draft_revision_set() {
                Ok(revisions) => revisions,
                Err(message) => return self.quit_state_failure(message),
            };
            if revisions != pending.chat_draft_revisions {
                return self.command_failure("confirm_stale", "聊天草稿已变化，请重新确认退出");
            }
            if let Err(message) = self.preflight_quit_drafts(&revisions, false) {
                return self.quit_state_failure(message);
            }
            if let Err(message) = self.discard_quit_drafts(&revisions) {
                return self.quit_state_failure(message);
            }
            if self.management_status.dirty && management_confirmed {
                match self
                    .management_drafts
                    .confirm_discard(self.management_status.version)
                {
                    Ok(status) => {
                        self.management_status = status.clone();
                        self.management_discarded_version = status.discarded_version;
                    }
                    Err(_) => {
                        return self
                            .command_failure("confirm_stale", "管理草稿已变化，请重新确认退出");
                    }
                }
            }
            return match self.finish_close(Some(ExitIntent::QuitApplication)) {
                Ok(()) => DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: None,
                },
                Err(message) => self.command_failure("window_hide_failed", &message),
            };
        }
        let current_snapshot = match self.app_snapshot() {
            Ok(snapshot) => snapshot,
            Err(message) => {
                return DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: Some(failure_with_disposition(
                        "buddy_storage_unknown",
                        &message,
                        "unknown",
                    )),
                };
            }
        };
        let app_close_is_pending = current_snapshot
            .panels
            .iter()
            .any(|panel| panel.kind == PanelKind::Chat && panel.confirmation);
        let pending = self.pending_exit.clone();
        let host_close_is_pending = pending
            .as_ref()
            .is_some_and(|pending| pending.host_confirmation);
        if !app_close_is_pending && !host_close_is_pending {
            return self.command_failure("no_pending_confirmation", "没有待处理的聊天关闭确认");
        }
        let current_intent = Some(
            pending
                .as_ref()
                .map(|pending| close_intent(pending.intent))
                .unwrap_or(CloseIntent::CloseChat),
        );
        if pending
            .as_ref()
            .is_some_and(|pending| !self.exit_context_matches(&pending.buddy_context, &context))
            || expected_intent != current_intent
        {
            self.publish_current_snapshot();
            return self.command_failure("close_confirmation_stale", "关闭意图或伙伴上下文已变化");
        }

        if !discard {
            if app_close_is_pending {
                let result = self.apply_business(
                    Action::ConfirmClose {
                        panel: PanelKind::Chat,
                        discard: false,
                    },
                    now_ms,
                );
                if result.error.is_some() {
                    self.release_pending_quit_gate();
                    self.pending_exit = None;
                    self.publish_current_snapshot();
                    return result;
                }
            }
            self.release_pending_quit_gate();
            self.pending_exit = None;
            self.management_exit_version = None;
            self.publish_current_snapshot();
            return DispatchResult {
                snapshot: Some(self.latest_snapshot()),
                error: None,
            };
        }

        if let Some(pending) = pending.as_ref()
            && pending.intent == ExitIntent::QuitApplication
        {
            let current_set = match self.draft_revision_set() {
                Ok(set) => set,
                Err(message) => {
                    return self.quit_state_failure(message);
                }
            };
            if current_set != pending.chat_draft_revisions
                || self.management_status.version != pending.management_draft_version
                || self.management_status.context.as_ref() != Some(&pending.buddy_context)
                || (self.management_status.dirty
                    && pending.management_discard_confirmed_version
                        != Some(pending.management_draft_version))
            {
                if app_close_is_pending {
                    let _ = self.apply_business(
                        Action::ConfirmClose {
                            panel: PanelKind::Chat,
                            discard: false,
                        },
                        now_ms,
                    );
                }
                self.release_pending_quit_gate();
                self.pending_exit = None;
                self.management_exit_version = None;
                self.publish_current_snapshot();
                return self.command_failure("confirm_stale", "草稿已变化，请重新确认退出");
            }
            if let Err(message) = self.preflight_quit_drafts(&current_set, app_close_is_pending) {
                return self.quit_state_failure(message);
            }
        }

        let close_result = if host_close_is_pending && current_snapshot.revoked {
            DispatchResult {
                snapshot: Some(self.latest_snapshot()),
                error: None,
            }
        } else if host_close_is_pending {
            self.apply_business(Action::Close(PanelKind::Chat), now_ms)
        } else {
            self.apply_business(
                Action::ConfirmClose {
                    panel: PanelKind::Chat,
                    discard: true,
                },
                now_ms,
            )
        };
        if close_result.error.is_some() {
            self.release_pending_quit_gate();
            self.pending_exit = None;
            self.publish_current_snapshot();
            return close_result;
        }
        let after_close = match self.app_snapshot() {
            Ok(snapshot) => snapshot,
            Err(message) => return self.quit_state_failure(message),
        };
        let app_confirmation_remains = after_close
            .panels
            .iter()
            .any(|panel| panel.kind == PanelKind::Chat && panel.confirmation);
        if app_confirmation_remains {
            if let Some(pending) = &mut self.pending_exit {
                pending.host_confirmation = false;
            }
            self.publish_current_snapshot();
            return close_result;
        }

        let Some(pending) = pending.filter(|pending| pending.intent == ExitIntent::QuitApplication)
        else {
            let intent = self.pending_exit.take().map(|pending| pending.intent);
            return match self.finish_close(intent) {
                Ok(()) => close_result,
                Err(message) => DispatchResult {
                    snapshot: close_result.snapshot,
                    error: Some(failure_with_disposition(
                        "window_hide_failed",
                        &message,
                        "unknown",
                    )),
                },
            };
        };
        let current_set = match self.draft_revision_set() {
            Ok(set) => set,
            Err(message) => return self.quit_state_failure(message),
        };
        let old_buddies = pending
            .chat_draft_revisions
            .iter()
            .map(|entry| entry.buddy_id.as_str())
            .collect::<Vec<_>>();
        let new_buddies = current_set
            .iter()
            .map(|entry| entry.buddy_id.as_str())
            .collect::<Vec<_>>();
        if old_buddies != new_buddies {
            return self.command_failure("confirm_stale", "已加载伙伴集合已变化，请重新确认退出");
        }
        if let Err(message) = self.preflight_quit_drafts(&current_set, false) {
            return self.quit_state_failure(message);
        }
        let mailbox = self.management_drafts.clone();
        let result = mailbox.with_version(pending.management_draft_version, |status| {
            if status.context.as_ref() != Some(&pending.buddy_context)
                || (status.dirty
                    && pending.management_discard_confirmed_version != Some(status.version))
            {
                return Err("管理草稿已变化，请重新确认退出".to_owned());
            }
            self.discard_quit_drafts(&current_set)?;
            if status.dirty && !status.revoked {
                status.dirty = false;
                status.kind = ManagementDraftKind::None;
                status.discarded_version = Some(status.version);
            }
            self.management_status = status.clone();
            self.management_discarded_version = status.discarded_version;
            self.management_exit_version = None;
            self.publish_current_snapshot();
            self.finish_close(Some(ExitIntent::QuitApplication))
        });
        match result {
            Ok(Ok(())) => DispatchResult {
                snapshot: Some(self.latest_snapshot()),
                error: None,
            },
            Ok(Err(message)) => self.quit_state_failure(message),
            Err(status) => {
                self.management_status = status.clone();
                self.management_discarded_version = status.discarded_version;
                self.command_failure("confirm_stale", "管理草稿已变化，请重新确认退出")
            }
        }
    }

    fn quit_state_failure(&mut self, message: String) -> DispatchResult {
        if let Some(pending) = &mut self.pending_exit
            && pending.intent == ExitIntent::QuitApplication
        {
            pending.host_confirmation = true;
        }
        self.publish_current_snapshot();
        DispatchResult {
            snapshot: Some(self.latest_snapshot()),
            error: Some(failure_with_disposition(
                "quit_draft_state_unknown",
                &message,
                "unknown",
            )),
        }
    }

    fn confirm_management_discard(
        &mut self,
        version: u64,
        intent: CloseIntent,
        context: BuddyContext,
    ) -> DispatchResult {
        self.sync_management_drafts();
        if let Some(error) = self.exit_context_failure(&context) {
            return DispatchResult {
                snapshot: Some(self.latest_snapshot()),
                error: Some(error),
            };
        }
        if self.management_exit_version != Some(version)
            || self.management_status.context.as_ref() != Some(&context)
            || self
                .pending_exit
                .as_ref()
                .map(|pending| close_intent(pending.intent))
                != Some(intent)
        {
            return self.command_failure(
                "management_confirmation_stale",
                "管理编辑已变化，请重新确认退出",
            );
        }
        if intent == CloseIntent::QuitApplication {
            if let Err(message) = self.workbench.final_exit_check() {
                return self.quit_state_failure(message.to_owned());
            }
            let draft_revisions = match self.draft_revision_set() {
                Ok(revisions) => revisions,
                Err(message) => return self.quit_state_failure(message),
            };
            let Some(pending) = &mut self.pending_exit else {
                return self.command_failure(
                    "management_confirmation_stale",
                    "管理编辑已变化，请重新确认退出",
                );
            };
            pending.buddy_context = context;
            pending.chat_draft_revisions = draft_revisions;
            pending.management_draft_version = version;
            pending.management_discard_confirmed_version = Some(version);
            self.management_exit_version = None;
            self.publish_current_snapshot();
            let request = self.pending_exit.as_ref().map(|pending| ExitRequest {
                id: pending.request_id,
                intent: pending.intent,
                buddy_context: Some(pending.buddy_context.clone()),
            });
            if let Some(request) = request
                && let Err(message) = self.handle_exit(request)
            {
                self.fail_exit(&message);
                return DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: Some(failure_with_disposition(
                        "exit_after_discard_failed",
                        &message,
                        "unknown",
                    )),
                };
            }
            return DispatchResult {
                snapshot: Some(self.latest_snapshot()),
                error: None,
            };
        }
        let status = match self.management_drafts.confirm_discard(version) {
            Ok(status) => status,
            Err(status) => {
                self.management_status = status.clone();
                self.management_exit_version = self.pending_exit.as_ref().map(|_| status.version);
                self.management_discarded_version = status.discarded_version;
                self.publish_current_snapshot();
                return self.command_failure(
                    "management_confirmation_stale",
                    "管理编辑已变化，请重新确认退出",
                );
            }
        };
        self.management_status = status.clone();
        self.management_discarded_version = status.discarded_version;
        self.management_exit_version = None;
        self.publish_current_snapshot();

        if let Some(pending) = self.pending_exit.as_ref() {
            let request = ExitRequest {
                id: pending.request_id,
                intent: pending.intent,
                buddy_context: Some(pending.buddy_context.clone()),
            };
            if let Err(message) = self.handle_exit(request) {
                self.fail_exit(&message);
                return DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: Some(failure_with_disposition(
                        "exit_after_discard_failed",
                        &message,
                        "unknown",
                    )),
                };
            }
        }
        DispatchResult {
            snapshot: Some(self.latest_snapshot()),
            error: None,
        }
    }

    fn cancel_management_exit(
        &mut self,
        version: u64,
        intent: CloseIntent,
        context: BuddyContext,
    ) -> DispatchResult {
        self.sync_management_drafts();
        if let Some(error) = self.exit_context_failure(&context) {
            return DispatchResult {
                snapshot: Some(self.latest_snapshot()),
                error: Some(error),
            };
        }
        if self.management_exit_version != Some(version)
            || self.management_status.version != version
            || self.management_status.context.as_ref() != Some(&context)
            || self
                .pending_exit
                .as_ref()
                .map(|pending| close_intent(pending.intent))
                != Some(intent)
        {
            return self.command_failure(
                "management_confirmation_stale",
                "管理编辑已变化，请重新确认退出",
            );
        }
        self.management_exit_version = None;
        self.release_pending_quit_gate();
        self.pending_exit = None;
        self.publish_current_snapshot();
        DispatchResult {
            snapshot: Some(self.latest_snapshot()),
            error: None,
        }
    }

    /// 唯一的关闭收尾：意图 `None` 表示只关闭聊天；`CloseChat` 表示原生关窗；
    /// `QuitApplication` 表示关闭聊天后结束进程。物理隐藏先完成，再请求事件循环停止。
    fn finish_close(&mut self, intent: Option<ExitIntent>) -> Result<(), String> {
        if intent == Some(ExitIntent::QuitApplication) {
            self.workbench.final_exit_check().map_err(str::to_owned)?;
        }
        self.pending_exit = None;
        self.management_exit_version = None;
        let hidden = self.port.hide("main");
        if hidden.is_err() {
            self.port.notify_error("window_hide_failed");
        }
        if intent == Some(ExitIntent::QuitApplication) {
            // 进程退出会关闭窗口；隐藏失败不能让退出请求丢失。
            self.shutdown_code = Some(0);
            return Ok(());
        }
        hidden
    }

    /// 把受理到的退出请求和当前关联意图合并。新请求只会提升意图，
    /// 后来的普通关闭请求不会清掉或降级它；更旧的通知也不能覆盖新意图。
    fn associate_exit(
        &mut self,
        request: ExitRequest,
        context: BuddyContext,
    ) -> Result<ExitIntent, String> {
        let chat_draft_revisions = self.draft_revision_set()?;
        self.sync_management_drafts();
        if self.management_status.context.as_ref() != Some(&context) {
            if self.management_status.dirty {
                return Err("管理草稿属于另一个伙伴上下文".into());
            }
            self.management_status = self
                .management_drafts
                .rebind(context.clone())
                .map_err(|_| "管理草稿属于另一个伙伴上下文".to_owned())?;
        }
        let management_draft_version = self.management_status.version;
        match &mut self.pending_exit {
            Some(active) if request.id >= active.request_id => {
                let confirmed = (active.management_draft_version == management_draft_version)
                    .then_some(active.management_discard_confirmed_version)
                    .flatten();
                active.intent = active.intent.precedence(request.intent);
                active.request_id = request.id;
                active.buddy_context = context;
                active.chat_draft_revisions = chat_draft_revisions;
                active.management_draft_version = management_draft_version;
                active.management_discard_confirmed_version = confirmed;
                active.host_confirmation = false;
                Ok(active.intent)
            }
            Some(active) => Ok(active.intent),
            None => {
                self.pending_exit = Some(PendingExit {
                    intent: request.intent,
                    request_id: request.id,
                    buddy_context: context,
                    chat_draft_revisions,
                    management_draft_version,
                    management_discard_confirmed_version: None,
                    host_confirmation: false,
                });
                Ok(request.intent)
            }
        }
    }

    /// 原生关窗、托盘退出和 main 的 quit 命令共用入口。退出意图独立于普通队列。
    fn handle_exit(&mut self, request: ExitRequest) -> Result<(), String> {
        let context = request
            .buddy_context
            .clone()
            .map(Ok)
            .unwrap_or_else(|| self.active_context())
            .inspect_err(|message| self.fail_exit(message))?;
        if let Some(error) = self.exit_context_failure(&context) {
            if request.intent == ExitIntent::QuitApplication
                && self
                    .pending_exit
                    .as_ref()
                    .is_none_or(|pending| pending.request_id <= request.id)
                && let Some(project) = self.workbench.release_stale_exit()
            {
                let _ = self.port.emit_workbench_project(project);
                self.emit_tools_revision();
            }
            return Err(error.message);
        }
        let gate_owner = self
            .pending_exit
            .as_ref()
            .filter(|pending| {
                request.intent == ExitIntent::QuitApplication
                    && pending.intent == ExitIntent::QuitApplication
                    && pending.request_id > request.id
            })
            .map_or(request.id, |pending| pending.request_id);
        let is_quit = request.intent == ExitIntent::QuitApplication;
        if is_quit {
            let before = self.workbench.view();
            if self.workbench.gate_exit(gate_owner).is_err() {
                let state = self.workbench.view();
                if state != before {
                    let _ = self.port.emit_workbench(state);
                }
                let _ = self
                    .port
                    .emit_workbench_project(self.workbench.project_view());
                // 退出提示可能新覆盖工具状态；同锁外发布失效通知。
                self.emit_tools_revision();
                let presentation = self
                    .port
                    .show("workbench")
                    .and_then(|()| self.port.unminimize("workbench"))
                    .and_then(|()| self.port.focus("workbench"));
                if presentation.is_err() {
                    self.port.notify_error("workbench_show_failed");
                }
                return Err("workbench contains unconfirmed edits".into());
            }
        }
        let result = self.handle_exit_after_workbench_gate(request, context);
        if result.is_err() {
            if let Some(project) = self.workbench.release_exit(gate_owner) {
                let _ = self.port.emit_workbench_project(project);
            }
            self.emit_tools_revision();
            self.release_pending_quit_gate();
        } else if let Some(pending) = self
            .pending_exit
            .as_ref()
            .filter(|pending| pending.intent == ExitIntent::QuitApplication)
        {
            self.workbench.rebind_exit_owner(pending.request_id);
        } else if is_quit
            && !self.should_shutdown()
            && let Some(project) = self.workbench.release_exit(gate_owner)
        {
            let _ = self.port.emit_workbench_project(project);
            self.emit_tools_revision();
        }
        result
    }

    fn handle_exit_after_workbench_gate(
        &mut self,
        request: ExitRequest,
        context: BuddyContext,
    ) -> Result<(), String> {
        if request.intent == ExitIntent::QuitApplication {
            self.cancel_material_candidate();
        }
        self.sync_management_drafts();
        if self
            .buddy_storage
            .as_ref()
            .is_some_and(BuddyStorage::registry_is_unknown)
        {
            let intent = self.associate_exit(request, context.clone())?;
            if intent != ExitIntent::QuitApplication {
                return Err("伙伴档案状态未知；仅允许显式确认整应用退出".into());
            }
            let management_confirmed = self.pending_exit.as_ref().is_some_and(|pending| {
                pending.management_discard_confirmed_version == Some(self.management_status.version)
            });
            if self.management_status.dirty && !management_confirmed {
                self.management_exit_version = Some(self.management_status.version);
                self.publish_current_snapshot();
                return self.present_confirmation();
            }
            let revisions = self.draft_revision_set()?;
            self.preflight_quit_drafts(&revisions, false)?;
            let pending = self.pending_exit.as_mut().expect("exit was associated");
            pending.chat_draft_revisions = revisions.clone();
            pending.management_draft_version = self.management_status.version;
            if revisions.iter().any(|draft| draft.has_unsubmitted_drafts) {
                pending.host_confirmation = true;
                self.publish_current_snapshot();
                return self.present_confirmation();
            }
            if self.management_status.dirty && management_confirmed {
                let status = self
                    .management_drafts
                    .confirm_discard(self.management_status.version)
                    .map_err(|_| "管理草稿已变化，请重新确认退出".to_owned())?;
                self.management_status = status.clone();
                self.management_discarded_version = status.discarded_version;
            }
            self.finish_close(Some(ExitIntent::QuitApplication))?;
            return Ok(());
        }
        let current = self
            .app_snapshot()
            .inspect_err(|message| self.fail_exit(message))?;
        let intent = self
            .associate_exit(request, context.clone())
            .inspect_err(|message| self.fail_exit(message))?;
        let pending_before = self.pending_exit.clone();
        let management_discard_confirmed = pending_before.as_ref().is_some_and(|pending| {
            pending.intent == ExitIntent::QuitApplication
                && pending.buddy_context == context
                && pending.management_discard_confirmed_version
                    == Some(self.management_status.version)
        });
        if self.management_status.dirty && !management_discard_confirmed {
            self.management_exit_version = Some(self.management_status.version);
            if chat_visibility(&current) != PanelVisibility::Visible
                && let Err(error) = self.show_main(self.now_ms())
            {
                self.pending_exit = None;
                self.management_exit_version = None;
                self.fail_exit(&error);
                return Err(error);
            }
            self.publish_current_snapshot();
            return self.present_confirmation();
        }
        self.management_exit_version = None;
        let all_draft_revisions = if intent == ExitIntent::QuitApplication {
            self.draft_revision_set()
                .inspect_err(|message| self.fail_exit(message))?
        } else {
            Vec::new()
        };
        let drafts_pending = all_draft_revisions
            .iter()
            .any(|entry| entry.has_unsubmitted_drafts);
        if current.revoked && intent == ExitIntent::CloseChat {
            return self.finish_exit_request();
        }
        if chat_visibility(&current) == PanelVisibility::Closed && !drafts_pending {
            return self.finish_exit_request();
        }
        if current
            .panels
            .iter()
            .any(|panel| panel.kind == PanelKind::Chat && panel.confirmation)
        {
            // 已有未确认的关闭请求：提升意图并恢复确认入口，不重复关闭使核心确认陈旧。
            let mut snapshot = self.latest_snapshot();
            snapshot.close_intent = Some(
                match self.pending_exit.as_ref().map(|pending| pending.intent) {
                    Some(ExitIntent::QuitApplication) => CloseIntent::QuitApplication,
                    _ => CloseIntent::CloseChat,
                },
            );
            self.publish_snapshot(&snapshot);
            return self.present_confirmation();
        }

        // 隐藏时先按业务规则重新打开：隐藏会卸载视图并清空展示缓存，
        // 重新打开才能恢复草稿与确认入口，取消后也能继续编辑/发送。
        if !current.revoked && chat_visibility(&current) != PanelVisibility::Visible {
            let opened = self.apply_business(Action::Open(PanelKind::Chat), self.now_ms());
            if let Some(error) = opened.error {
                self.pending_exit = None;
                self.fail_exit(&error.message);
                return Err(error.message);
            }
        }

        let active_draft_is_dirty = self
            .app_snapshot()
            .map(|snapshot| !snapshot.chat.draft.is_empty())
            .inspect_err(|message| self.fail_exit(message))?;
        if intent == ExitIntent::QuitApplication && drafts_pending && !active_draft_is_dirty {
            if let Some(pending) = &mut self.pending_exit {
                pending.chat_draft_revisions = all_draft_revisions;
                pending.management_draft_version = self.management_status.version;
                pending.host_confirmation = true;
            }
            self.publish_current_snapshot();
            return self.present_confirmation();
        }

        let result = self.apply_business(Action::Close(PanelKind::Chat), self.now_ms());
        if let Some(error) = &result.error {
            if matches!(error.code.as_str(), "panel_not_open" | "revoked") {
                if intent == ExitIntent::CloseChat {
                    return self.finish_exit_request();
                }
                if !self
                    .draft_revision_set()?
                    .iter()
                    .any(|entry| entry.has_unsubmitted_drafts)
                {
                    return self.finish_exit_request();
                }
            }
            self.pending_exit = None;
            self.fail_exit(&error.message);
            return Err(error.message.clone());
        }
        let Some(snapshot) = result.snapshot else {
            return Err("business close snapshot unavailable".into());
        };
        if snapshot.close_confirmation {
            self.present_confirmation()
        } else {
            self.finish_exit_request()
        }
    }

    fn finish_exit_request(&mut self) -> Result<(), String> {
        let Some(pending) = self.pending_exit.clone() else {
            return Ok(());
        };
        if pending.intent == ExitIntent::QuitApplication {
            self.workbench.final_exit_check().map_err(str::to_owned)?;
            let current = self.draft_revision_set()?;
            if current.iter().any(|entry| entry.has_unsubmitted_drafts) {
                return Err("全伙伴会话仍有未保存草稿，必须完成退出确认".into());
            }
            let current_ids = current
                .iter()
                .map(|entry| entry.buddy_id.as_str())
                .collect::<Vec<_>>();
            let expected_ids = pending
                .chat_draft_revisions
                .iter()
                .map(|entry| entry.buddy_id.as_str())
                .collect::<Vec<_>>();
            if current_ids != expected_ids {
                return Err("已加载伙伴集合已变化，请重新确认退出".into());
            }
            let mailbox = self.management_drafts.clone();
            let result = mailbox.with_version(pending.management_draft_version, |status| {
                let management_confirmed =
                    pending.management_discard_confirmed_version == Some(status.version);
                if status.context.as_ref() != Some(&pending.buddy_context)
                    || (status.dirty && !management_confirmed)
                {
                    return Err("管理草稿已变化，请重新确认退出".to_owned());
                }
                if status.dirty {
                    status.dirty = false;
                    status.kind = ManagementDraftKind::None;
                    status.discarded_version = Some(status.version);
                }
                self.management_status = status.clone();
                self.management_discarded_version = status.discarded_version;
                self.management_exit_version = None;
                self.publish_current_snapshot();
                self.finish_close(Some(ExitIntent::QuitApplication))
            });
            return match result {
                Ok(Ok(())) => Ok(()),
                Ok(Err(detail)) => {
                    self.fail_exit(&detail);
                    Err(detail)
                }
                Err(status) => {
                    self.management_status = status.clone();
                    self.management_discarded_version = status.discarded_version;
                    self.fail_exit("management confirmation became stale");
                    Err("management confirmation became stale".to_owned())
                }
            };
        }
        self.pending_exit = None;
        match self.finish_close(Some(pending.intent)) {
            Ok(()) => Ok(()),
            Err(detail) => {
                self.fail_exit(&detail);
                Err(detail)
            }
        }
    }

    fn release_pending_quit_gate(&mut self) {
        if let Some(owner) = self
            .pending_exit
            .as_ref()
            .filter(|pending| pending.intent == ExitIntent::QuitApplication)
            .map(|pending| pending.request_id)
            && let Some(project) = self.workbench.release_exit(owner)
        {
            let _ = self.port.emit_workbench_project(project);
            self.emit_tools_revision();
        }
    }

    fn fail_exit(&mut self, detail: &str) {
        eprintln!("moe-buddy-tauri: exit request failed: {detail}");
        self.port.notify_error("exit_failed");
    }

    /// 隐藏中的确认必须恢复可操作入口：显示、取消最小化并聚焦。
    fn present_confirmation(&mut self) -> Result<(), String> {
        let visible = self.port.is_visible("main").unwrap_or(false);
        if !visible && let Err(detail) = self.port.show("main") {
            self.port.notify_error("window_show_failed");
            return Err(detail);
        }
        self.restore_and_focus_main()
    }

    fn handle_close(&mut self, request: CloseRequest) {
        let now_ms = self.now_ms();
        match request {
            CloseRequest::CloseChat { context, reply } => {
                let result = self
                    .exit_context_failure(&context)
                    .map(|error| DispatchResult {
                        snapshot: Some(self.latest_snapshot()),
                        error: Some(error),
                    })
                    .unwrap_or_else(|| self.close_from_ui(context, now_ms));
                let _ = reply.send(result);
            }
            CloseRequest::ConfirmClose {
                discard,
                expected_intent,
                context,
                reply,
            } => {
                let result = self
                    .exit_context_failure(&context)
                    .map(|error| DispatchResult {
                        snapshot: Some(self.latest_snapshot()),
                        error: Some(error),
                    })
                    .unwrap_or_else(|| {
                        self.confirm_close(discard, expected_intent, context, now_ms)
                    });
                let _ = reply.send(result);
            }
            CloseRequest::ConfirmManagementDiscard {
                version,
                intent,
                context,
                reply,
            } => {
                let result = self
                    .exit_context_failure(&context)
                    .map(|error| DispatchResult {
                        snapshot: Some(self.latest_snapshot()),
                        error: Some(error),
                    })
                    .unwrap_or_else(|| self.confirm_management_discard(version, intent, context));
                let _ = reply.send(result);
            }
            CloseRequest::CancelManagementExit {
                version,
                intent,
                context,
                reply,
            } => {
                let result = self
                    .exit_context_failure(&context)
                    .map(|error| DispatchResult {
                        snapshot: Some(self.latest_snapshot()),
                        error: Some(error),
                    })
                    .unwrap_or_else(|| self.cancel_management_exit(version, intent, context));
                let _ = reply.send(result);
            }
        }
    }

    fn handle(&mut self, request: Request) {
        match request {
            Request::Dispatch(command, context, reply) => {
                let previous_context = self.active_context().ok();
                let result = self.dispatch_command(command, context, self.now_ms());
                if previous_context != self.active_context().ok()
                    || self.material_lifecycle_failure().is_some()
                {
                    self.cancel_material_candidate();
                }
                let _ = reply.send(result);
            }
            Request::BubbleDispatch(command, context, reply) => {
                let previous_context = self.active_context().ok();
                let result = self.dispatch_bubble_command(command, context, self.now_ms());
                if previous_context != self.active_context().ok()
                    || self.material_lifecycle_failure().is_some()
                {
                    self.cancel_material_candidate();
                }
                let _ = reply.send(result);
            }
            Request::PrepareChatPanel(reply) => {
                let result = self.prepare_chat_panel(self.now_ms());
                let _ = reply.send(result);
            }
            Request::HitMask {
                width,
                height,
                alpha,
                frame,
                reply,
            } => {
                let empty_frame =
                    self.frame.lock().expect("frame mutex poisoned").source == "empty";
                let empty_mask_invalid =
                    empty_frame && (width != 1 || height != 1 || alpha.as_slice() != [0]);
                let applied = if self.current_material_triple() != frame {
                    Err("hit mask frame is stale".into())
                } else if self.hit_mask_clear_failed {
                    Err("material hit mask recovery requires explicit stop or unload".into())
                } else if empty_mask_invalid {
                    Err("empty frames only accept a 1x1 zero-alpha mask".into())
                } else {
                    self.port.apply_hit_mask(width, height, &alpha)
                };
                if applied.is_ok() {
                    self.hit_mask = (width != 1 || height != 1 || alpha != [0])
                        .then_some((width, height, alpha, frame));
                }
                let _ = reply.send(applied);
            }
            Request::MaterialCommand {
                command,
                context,
                reply,
            } => {
                let result = self.handle_material_command(command, context);
                let _ = reply.send(result);
            }
            Request::MaterialPixels { frame, reply } => {
                let result = self.material_host.frame_pixels((
                    frame.resource_generation,
                    frame.playback_generation,
                    frame.presentation_sequence,
                ));
                let _ = reply.send(result);
            }
            Request::MaterialState(reply) => {
                let _ = reply.send(self.material_host.state());
            }
            Request::TogglePause(reply) => {
                let outcome = self.toggle_pause();
                let _ = reply.send(outcome);
            }
            Request::Snapshot(reply) => {
                self.sync_management_drafts();
                let result = DispatchResult {
                    snapshot: Some(self.latest_snapshot()),
                    error: None,
                };
                let _ = reply.send(result);
            }
            Request::ManagementDraftState {
                version,
                dirty,
                kind,
                context,
                reply,
            } => {
                let result = self.accept_management_draft_state(version, dirty, kind, context);
                let _ = reply.send(result);
            }
            Request::SetVisibility {
                label,
                visible,
                context,
                reply,
            } => {
                let outcome = match context {
                    Some(context) => self.window_context_failure(&context).map_or_else(
                        || self.set_visibility(label, visible, self.now_ms()),
                        |error| Err(error.message),
                    ),
                    None if label == "main" && visible => self
                        .port
                        .show("main")
                        .and_then(|()| self.restore_and_focus_main()),
                    None if label == "pet" => self.change_window("pet", visible),
                    None => Err("presentation-only window request is not allowed".into()),
                };
                let _ = reply.send(outcome);
            }
        }
    }

    fn pet_visible(&mut self) -> bool {
        self.port.is_visible("pet").unwrap_or(true)
    }

    fn current_material_triple(&self) -> MaterialFrameTriple {
        let frame = self.frame.lock().expect("frame mutex poisoned");
        MaterialFrameTriple {
            resource_generation: frame.resource_generation,
            playback_generation: frame.playback_generation,
            presentation_sequence: frame.presentation_sequence,
        }
    }

    fn cancel_material_candidate(&mut self) {
        if let Some(task) = self.material_load.as_ref() {
            task.cancel.store(true, Ordering::Release);
            if self.material_host.state().loading {
                let _ = self.material_host.set_loading(false);
                self.publish_material_state();
            }
        }
    }

    fn publish_material_state(&mut self) {
        let state = self.material_host.state();
        if let Err(error) = self.port.emit_material(state) {
            eprintln!("moe-buddy-tauri: material state event failed: {error}");
        }
    }

    fn material_lifecycle_failure(&self) -> Option<Failure> {
        let snapshot = self.latest_snapshot();
        if snapshot.revoked {
            return Some(failure(
                "material_lifecycle_blocked",
                "授权已撤回，不能加载或变更素材",
            ));
        }
        if self.shutdown_code.is_some()
            || self.pending_exit.is_some()
            || snapshot.close_confirmation
            || snapshot.management_exit.is_some()
        {
            return Some(failure(
                "material_lifecycle_blocked",
                "关闭或退出处理中，不能加载或变更素材",
            ));
        }
        None
    }

    fn handle_material_command(
        &mut self,
        command: MaterialCommand,
        context: BuddyContext,
    ) -> MaterialReply {
        let context_error = self
            .context_failure(&context)
            .or_else(|| self.material_lifecycle_failure());
        if let Some(error) = context_error {
            return MaterialReply {
                ok: false,
                state: self.material_host.state(),
                error: Some(error),
            };
        }
        let (resource, playback) = command.generations();
        let state = self.material_host.state();
        let initial_material_revision = state.revision;
        if resource != state.resource_generation || playback != state.playback_generation {
            return MaterialReply {
                ok: false,
                state,
                error: Some(failure(
                    "material_generation_stale",
                    "素材状态已变化，请重新读取后重试",
                )),
            };
        }
        if let Err(code) = self.material_host.preflight_command(&command) {
            return MaterialReply {
                ok: false,
                state,
                error: Some(failure(&code, material_error_message(&code))),
            };
        }
        if self.hit_mask_clear_failed {
            let is_recovery = matches!(
                command,
                MaterialCommand::Stop { .. } | MaterialCommand::Unload { .. }
            );
            if !is_recovery {
                return MaterialReply {
                    ok: false,
                    state,
                    error: Some(failure_with_disposition(
                        "material_hit_mask_clear_failed",
                        "请显式停止或卸载以恢复命中区域",
                        "not_executed",
                    )),
                };
            }
            if self.port.apply_hit_mask(1, 1, &[0]).is_err() {
                return MaterialReply {
                    ok: false,
                    state,
                    error: Some(failure_unknown(
                        "material_hit_mask_clear_failed",
                        "无法确认旧命中区域已清除，请再次显式停止或卸载",
                    )),
                };
            }
            self.hit_mask = None;
            self.hit_mask_clear_failed = false;
            if let Err(code) = self.material_host.recover_presentation("stopped") {
                return MaterialReply {
                    ok: false,
                    state: self.material_host.state(),
                    error: Some(failure_unknown(&code, material_error_message(&code))),
                };
            }
        }
        if matches!(
            command,
            MaterialCommand::Load { .. }
                | MaterialCommand::Play { .. }
                | MaterialCommand::Pause { .. }
                | MaterialCommand::Resume { .. }
                | MaterialCommand::Builtin { .. }
        ) && self.material_load.is_some()
        {
            return MaterialReply {
                ok: false,
                state,
                error: Some(failure(
                    "material_busy",
                    material_error_message("material_busy"),
                )),
            };
        }
        let loading = self.material_load.is_some();
        let source = state.source.clone();
        let is_load = matches!(&command, MaterialCommand::Load { .. });
        let result = match command {
            MaterialCommand::Load { path, .. } => {
                if loading {
                    Err("material_busy".into())
                } else {
                    self.start_material_load(path, context)
                }
            }
            MaterialCommand::Play { action_id, .. } if !loading && source == "builtin" => {
                if action_id != "idle" {
                    Err("unknown_material_action".into())
                } else {
                    match self.stop_builtin_material() {
                        Err(error) => Err(error),
                        Ok(()) => self.start_builtin_material(),
                    }
                }
            }
            MaterialCommand::Play { action_id, .. } if !loading => {
                self.material_host.play(&action_id)
            }
            MaterialCommand::Pause { .. } if !loading && source == "builtin" => {
                self.pause_builtin_material()
            }
            MaterialCommand::Pause { .. } if !loading => self.material_host.pause(),
            MaterialCommand::Resume { .. } if !loading && source == "builtin" => {
                self.resume_builtin_material()
            }
            MaterialCommand::Resume { .. } if !loading => self.material_host.resume(),
            MaterialCommand::Stop { .. } => {
                if let Some(task) = self.material_load.as_ref() {
                    task.cancel.store(true, Ordering::Release);
                }
                let _ = self.material_host.set_loading(false);
                if source == "builtin" {
                    match self.stop_builtin_material() {
                        Ok(()) => self.material_host.set_builtin_status("stopped"),
                        Err(error) => Err(error),
                    }
                } else {
                    self.material_host.stop()
                }
            }
            MaterialCommand::Unload { .. } => {
                if let Some(task) = self.material_load.as_ref() {
                    task.cancel.store(true, Ordering::Release);
                }
                let _ = self.material_host.set_loading(false);
                if source == "builtin"
                    && let Err(_error) = self.stop_builtin_material()
                {
                    return MaterialReply {
                        ok: false,
                        state: self.material_host.state(),
                        error: Some(failure_unknown(
                            "material_stop_failed",
                            "无法确认素材播放已停止",
                        )),
                    };
                }
                self.material_host.unload()
            }
            MaterialCommand::Builtin { .. } if !loading => match self.stop_builtin_material() {
                Err(error) => Err(error),
                Ok(()) => match self.material_host.builtin() {
                    Err(error) => Err(error),
                    Ok(()) => self.start_builtin_material(),
                },
            },
            _ => Err("material_busy".into()),
        };
        let state_changed = self.material_host.state().revision != initial_material_revision;
        if result.is_ok() || state_changed {
            if !is_load {
                self.tick(false, 0);
            }
            self.publish_material_state();
        }
        let state = self.material_host.state();
        match result {
            Ok(())
                if state
                    .error
                    .as_ref()
                    .is_some_and(|error| error.code == "material_hit_mask_clear_failed") =>
            {
                MaterialReply {
                    ok: false,
                    state,
                    error: Some(failure_unknown(
                        "material_hit_mask_clear_failed",
                        "无法确认旧命中区域已清除，请显式重试停止",
                    )),
                }
            }
            Ok(()) => MaterialReply {
                ok: true,
                state,
                error: None,
            },
            Err(code) => MaterialReply {
                ok: false,
                state,
                error: Some(
                    if code == "material_stop_failed" || code == "material_playback_failed" {
                        failure_unknown(&code, material_error_message(&code))
                    } else if state_changed {
                        failure_with_disposition(&code, material_error_message(&code), "settled")
                    } else {
                        failure(&code, material_error_message(&code))
                    },
                ),
            },
        }
    }

    fn start_material_load(&mut self, path: String, context: BuddyContext) -> Result<(), String> {
        self.start_material_load_with_barrier(path, context, None, None)
    }

    fn start_material_load_with_barrier(
        &mut self,
        path: String,
        context: BuddyContext,
        barrier: Option<Arc<std::sync::Barrier>>,
        candidate_dropped: Option<Arc<AtomicBool>>,
    ) -> Result<(), String> {
        if !std::path::Path::new(&path).is_absolute() {
            return Err("material_path_invalid".into());
        }
        self.material_host.ensure_revision_available()?;
        let path = std::path::PathBuf::from(path);
        let root = if path.file_name().is_some_and(|name| name == "manifest.json") {
            path.parent().ok_or("material_path_invalid")?.to_path_buf()
        } else {
            path
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let thread_cancel = Arc::clone(&cancel);
        let thread_barrier = barrier;
        let thread_candidate_dropped = candidate_dropped;
        let (sender, receiver) = mpsc::sync_channel(1);
        let worker = thread::Builder::new()
            .name("moe-material-loader".into())
            .spawn(move || {
                let result = if thread_cancel.load(Ordering::Acquire) {
                    Err(crate::material::MaterialError::Cancelled)
                } else {
                    crate::material::MaterialPack::load_cancellable(&root, &thread_cancel)
                };
                if let Some(barrier) = thread_barrier {
                    barrier.wait();
                    barrier.wait();
                }
                if thread_cancel.load(Ordering::Acquire) {
                    drop(result);
                    if let Some(marker) = thread_candidate_dropped {
                        marker.store(true, Ordering::Release);
                    }
                    return;
                }
                if !thread_cancel.load(Ordering::Acquire) {
                    let _ = sender.send(result);
                }
            })
            .map_err(|_| "material_loader_unavailable")?;
        let state = self.material_host.state();
        self.material_host.set_loading(true)?;
        self.material_load = Some(MaterialLoadTask {
            context,
            resource_generation: state.resource_generation,
            playback_generation: state.playback_generation,
            cancel,
            receiver,
            worker: Some(worker),
            pending: None,
        });
        self.publish_material_state();
        Ok(())
    }

    fn poll_material_load(&mut self) {
        if self.material_load.is_none() {
            return;
        }
        if self
            .material_load
            .as_ref()
            .is_some_and(|task| task.cancel.load(Ordering::Acquire))
        {
            if self.material_load.as_ref().is_some_and(|task| {
                task.worker
                    .as_ref()
                    .is_some_and(thread::JoinHandle::is_finished)
            }) && let Some(mut task) = self.material_load.take()
            {
                if let Some(worker) = task.worker.take() {
                    let _ = worker.join();
                }
                while task.receiver.try_recv().is_ok() {}
                drop(task);
                self.publish_material_state();
            }
            return;
        }
        let still_current = {
            let task = self.material_load.as_ref().expect("checked material task");
            self.context_failure(&task.context).is_none()
                && self.material_lifecycle_failure().is_none()
                && self.material_host.state().resource_generation == task.resource_generation
                && self.material_host.state().playback_generation == task.playback_generation
        };
        if !still_current {
            if let Some(task) = self.material_load.as_ref() {
                task.cancel.store(true, Ordering::Release);
            }
            let _ = self.material_host.set_loading(false);
            self.publish_material_state();
            return;
        }
        let received = self
            .material_load
            .as_ref()
            .filter(|task| task.pending.is_none())
            .map(|task| task.receiver.try_recv());
        let disconnected = matches!(
            received.as_ref(),
            Some(Err(mpsc::TryRecvError::Disconnected))
        );
        if let Some(Ok(result)) = received
            && let Some(task) = self.material_load.as_mut()
        {
            task.pending = Some(result);
        }
        if self.material_load.as_ref().is_some_and(|task| {
            task.pending.is_some()
                && task
                    .worker
                    .as_ref()
                    .is_some_and(thread::JoinHandle::is_finished)
        }) {
            let mut task = self.material_load.take().expect("checked material task");
            if let Some(worker) = task.worker.take() {
                let _ = worker.join();
            }
            let result = task.pending.take().expect("checked material result");
            while task.receiver.try_recv().is_ok() {}
            drop(task);
            match result {
                Ok(pack) => {
                    if self.material_host.state().source == "builtin"
                        && let Some(animator) = self.animator.as_mut()
                        && let Err(error) = animator.stop()
                    {
                        self.material_host.retain_backend_error(error);
                        let _ = self
                            .material_host
                            .set_playback_fault("material_stop_failed", "");
                        self.publish_material_state();
                        return;
                    }
                    match self.material_host.install(pack) {
                        Ok(()) => {
                            self.emit_material_frame();
                            self.publish_material_state();
                        }
                        Err(code) => {
                            let _ = self
                                .material_host
                                .set_error(&code, material_error_message(&code));
                            self.publish_material_state();
                        }
                    }
                }
                Err(error) => {
                    let cancelled = matches!(error, crate::material::MaterialError::Cancelled);
                    self.material_backend_error = Some(Box::new(error));
                    let code = if cancelled {
                        "material_load_cancelled"
                    } else {
                        "material_package_invalid"
                    };
                    let _ = self
                        .material_host
                        .set_error(code, material_error_message(code));
                    self.publish_material_state();
                }
            }
        } else if disconnected
            && self.material_load.as_ref().is_some_and(|task| {
                task.worker
                    .as_ref()
                    .is_some_and(thread::JoinHandle::is_finished)
            })
            && let Some(mut task) = self.material_load.take()
        {
            if let Some(worker) = task.worker.take() {
                let _ = worker.join();
            }
            while task.receiver.try_recv().is_ok() {}
            drop(task);
            let _ = self
                .material_host
                .set_error("material_loader_failed", "素材加载失败，旧素材保持不变");
            self.publish_material_state();
        }
    }

    fn emit_material_frame(&mut self) {
        if self.hit_mask_clear_failed {
            return;
        }
        if let Err(error) = self.material_host.set_presentation_sequence(
            self.presentation_sequence
                .max(self.material_host.frame_triple().2),
        ) {
            eprintln!("moe-buddy-tauri: material presentation sequence exhausted: {error}");
            return;
        }
        let frame = self.material_host.frame_snapshot();
        if self.last_frame.as_ref().is_some_and(|previous| {
            previous.resource_generation != frame.resource_generation
                || previous.playback_generation != frame.playback_generation
        }) {
            if !self.clear_hit_mask_before_transition() {
                return;
            }
            self.hit_mask = None;
        }
        *self.frame.lock().expect("frame mutex poisoned") = frame.clone();
        if self.last_frame.as_ref() != Some(&frame) {
            if let Err(error) = self.port.emit_frame(frame.clone()) {
                eprintln!("moe-buddy-tauri: {error}");
            }
            self.last_frame = Some(frame);
        }
    }

    fn tick(&mut self, active: bool, delta_ms: u64) {
        if self.hit_mask_clear_failed {
            return;
        }
        self.presentation_sequence = self
            .presentation_sequence
            .max(self.material_host.frame_triple().2);
        self.poll_material_load();
        let source = self.material_host.state().source;
        if source == "package" {
            let material_revision = self.material_host.state().revision;
            if active
                && self.material_host.advance(delta_ms).is_err()
                && let Err(error) = self
                    .material_host
                    .set_playback_fault("material_playback_failed", "素材播放失败，已停止当前动作")
            {
                eprintln!("moe-buddy-tauri: unable to close failed material playback: {error}");
            }
            if self.material_host.state().revision != material_revision {
                self.publish_material_state();
            }
            self.emit_material_frame();
        } else if source == "empty" {
            self.emit_material_frame();
        }
        if source == "builtin"
            && matches!(
                self.material_host.state().status.as_str(),
                "playing" | "paused"
            )
            && active
            && !self.animation_faulted
        {
            if self.presentation_sequence >= MAX_PRESENTATION_SEQUENCE
                || self.material_host.ensure_revision_available().is_err()
            {
                self.port.notify_error("animation_generation_exhausted");
                return;
            }
            let mut failed = false;
            if let Some(animator) = self.animator.as_mut()
                && !animator.snapshot().paused
                && let Err(error) = animator.advance(delta_ms)
            {
                failed = true;
                eprintln!("moe-buddy-tauri: animation advance failed: {error}");
                if let Err(pause_error) = animator.pause() {
                    eprintln!(
                        "moe-buddy-tauri: animation pause after failure failed: {pause_error}"
                    );
                }
            }
            if failed {
                self.animation_faulted = true;
                if !self.animation_error_reported {
                    self.animation_error_reported = true;
                    self.port.notify_error("animation_advance_failed");
                }
            }
        }
        if let Some((width, height, alpha, frame)) = self.hit_mask.take()
            && self.current_material_triple() == frame
        {
            self.port.poll_hit_mask(width, height, &alpha);
            self.hit_mask = Some((width, height, alpha, frame));
        }
        if source != "builtin" {
            return;
        }
        let descriptor = material_descriptor();
        let descriptor_valid = material_descriptor_is_valid(descriptor);
        let playback = if descriptor_valid {
            match self.animator.as_mut() {
                Some(animator) => match animator.playback_progress() {
                    Ok(progress) => progress,
                    Err(error) => {
                        eprintln!("moe-buddy-tauri: animation progress failed: {error}");
                        self.animation_faulted = true;
                        if !self.animation_error_reported {
                            self.animation_error_reported = true;
                            self.port.notify_error("animation_progress_failed");
                        }
                        None
                    }
                },
                None => None,
            }
        } else {
            eprintln!("moe-buddy-tauri: invalid animation material descriptor");
            self.animation_faulted = true;
            if !self.animation_error_reported {
                self.animation_error_reported = true;
                self.port.notify_error("animation_material_invalid");
            }
            None
        };
        let frame_index = match frame_index_for_progress(
            playback.map(|position| position.elapsed_ms),
            descriptor,
        ) {
            Ok(Some(index)) => index,
            Ok(None) => 0,
            Err(()) => {
                eprintln!("moe-buddy-tauri: animation progress exceeded clip duration");
                self.animation_faulted = true;
                if !self.animation_error_reported {
                    self.animation_error_reported = true;
                    self.port.notify_error("animation_progress_out_of_bounds");
                }
                0
            }
        };
        let animation = self.animator.as_ref().map(|animator| animator.snapshot());
        let faulted =
            self.animation_faulted || animation.as_ref().is_some_and(|state| state.faulted);
        let paused = faulted || animation.as_ref().map(|state| state.paused).unwrap_or(true);
        let changed = self.last_frame.as_ref().is_none_or(|previous| {
            previous.frame_index != Some(frame_index)
                || previous.paused != paused
                || previous.faulted != faulted
                || previous.resource_generation != self.material_host.state().resource_generation
                || previous.playback_generation != self.material_host.state().playback_generation
        });
        if changed && self.last_frame.is_some() {
            let Some(sequence) = self
                .presentation_sequence
                .checked_add(1)
                .filter(|sequence| *sequence <= MAX_PRESENTATION_SEQUENCE)
            else {
                return;
            };
            self.presentation_sequence = sequence;
        }
        let mut current = FrameSnapshot::builtin_with_sequence(
            frame_index,
            paused,
            faulted,
            self.presentation_sequence,
        );
        current.resource_generation = self.material_host.state().resource_generation;
        current.playback_generation = self.material_host.state().playback_generation;
        if self.material_host.state().status == "stopped" {
            current.source = "empty".into();
            current.clip_id = None;
            current.frame_index = None;
            current.width = 0;
            current.height = 0;
        }
        if let Err(error) = self
            .material_host
            .set_presentation_sequence(self.presentation_sequence)
        {
            eprintln!("moe-buddy-tauri: material presentation sequence exhausted: {error}");
            return;
        }
        if self.last_frame.as_ref().is_some_and(|previous| {
            previous.resource_generation != current.resource_generation
                || previous.playback_generation != current.playback_generation
        }) {
            if !self.clear_hit_mask_before_transition() {
                return;
            }
            self.hit_mask = None;
        }
        *self.frame.lock().expect("frame mutex poisoned") = current.clone();
        if self.last_frame.as_ref() != Some(&current) {
            if let Err(error) = self.port.emit_frame(current.clone()) {
                eprintln!("moe-buddy-tauri: {error}");
            }
            self.last_frame = Some(current);
        }
    }

    fn should_shutdown(&self) -> bool {
        self.shutdown_code.is_some()
    }

    fn clear_hit_mask_before_transition(&mut self) -> bool {
        if self.hit_mask_clear_failed {
            return false;
        }
        match self.port.apply_hit_mask(1, 1, &[0]) {
            Ok(()) => true,
            Err(_) => {
                self.hit_mask_clear_failed = true;
                let _ = self
                    .material_host
                    .set_presentation_fault("material_hit_mask_clear_failed");
                self.port.notify_error("material_hit_mask_clear_failed");
                self.publish_material_state();
                false
            }
        }
    }

    fn stop_builtin_material(&mut self) -> Result<(), String> {
        let result = self
            .animator
            .as_mut()
            .ok_or("animation_unavailable")?
            .stop();
        if let Err(error) = result {
            self.material_host.retain_backend_error(error);
            let _ = self
                .material_host
                .set_playback_fault("material_stop_failed", "");
            return Err("material_stop_failed".into());
        }
        Ok(())
    }

    fn start_builtin_material(&mut self) -> Result<(), String> {
        let start = self
            .animator
            .as_mut()
            .ok_or("animation_unavailable")?
            .request_action("idle");
        if let Err(error) = start {
            self.material_host.retain_backend_error(error);
            let _ = self
                .material_host
                .set_playback_fault("material_start_failed", "");
            return Err("material_start_failed".into());
        }
        let active = self.animator.as_ref().is_some_and(|animator| {
            let snapshot = animator.snapshot();
            snapshot.action.as_deref() == Some("idle") && snapshot.ticket.is_some()
        });
        if !active {
            let _ = self
                .material_host
                .set_playback_fault("material_start_failed", "");
            return Err("material_start_failed".into());
        }
        self.material_host.restart_builtin()
    }

    fn pause_builtin_material(&mut self) -> Result<(), String> {
        self.validate_builtin_control("playing", "material_pause_unavailable")?;
        let result = self
            .animator
            .as_mut()
            .ok_or("animation_unavailable")?
            .pause();
        if let Err(error) = result {
            self.material_host.retain_backend_error(error);
            let _ = self
                .material_host
                .set_playback_fault("material_pause_failed", "");
            return Err("material_pause_failed".into());
        }
        self.material_host.set_builtin_status("paused")
    }

    fn resume_builtin_material(&mut self) -> Result<(), String> {
        self.validate_builtin_control("paused", "material_resume_unavailable")?;
        let result = self
            .animator
            .as_mut()
            .ok_or("animation_unavailable")?
            .resume();
        if let Err(error) = result {
            self.material_host.retain_backend_error(error);
            let _ = self
                .material_host
                .set_playback_fault("material_resume_failed", "");
            return Err("material_resume_failed".into());
        }
        self.material_host.set_builtin_status("playing")
    }

    fn validate_builtin_control(
        &self,
        expected_status: &str,
        error_code: &str,
    ) -> Result<(), String> {
        let state = self.material_host.state();
        let Some(animator) = self.animator.as_ref() else {
            return Err(error_code.into());
        };
        let snapshot = animator.snapshot();
        if state.source != "builtin"
            || state.status != expected_status
            || state.action_id.is_none()
            || snapshot.ticket.is_none()
            || snapshot.action.is_none()
            || snapshot.action != state.action_id
            || snapshot.paused != (expected_status == "paused")
        {
            return Err(error_code.into());
        }
        Ok(())
    }

    /// 先停止动画播放器并释放应用对象，再由调用方向事件循环发出退出请求。
    fn shutdown(&mut self) -> Option<i32> {
        if let Some(task) = self.material_load.as_ref() {
            task.cancel.store(true, Ordering::Release);
        }
        if let Some(task) = self.material_load.as_mut()
            && let Some(worker) = task.worker.take()
            && worker.join().is_err()
        {
            self.port.notify_error("material_loader_panicked");
            self.material_backend_error = Some(Box::new(std::io::Error::other(
                "material loader thread panicked during confirmed shutdown",
            )));
        }
        if let Some(task) = self.material_load.take() {
            while task.receiver.try_recv().is_ok() {}
            drop(task);
        }
        if let Err(error) = self.material_host.release_for_shutdown() {
            self.port.notify_error("material_release_unconfirmed");
            let _ = error;
        }
        if let Some(mut animator) = self.animator.take()
            && let Err(error) = animator.stop()
        {
            self.material_host.retain_backend_error(error);
            self.port.notify_error("animation_release_failed");
        }
        if self.hit_mask.is_some() {
            if self.port.apply_hit_mask(1, 1, &[0]).is_ok() {
                self.hit_mask = None;
                self.hit_mask_clear_failed = false;
            } else {
                self.hit_mask_clear_failed = true;
                self.port.notify_error("material_hit_mask_clear_failed");
            }
        }
        self.app.take();
        self.buddy_storage.take();
        self.model_requests.clear();
        self.buddy_runtime.clear();
        self.model_key = None;
        self.model_settings = None;
        self.shutdown_code.take()
    }

    fn request_event_loop_exit(&mut self, code: i32) {
        self.port.request_exit(code);
    }
}

fn run_worker_loop<P, F>(
    build: F,
    receiver: mpsc::Receiver<Request>,
    close_receiver: mpsc::Receiver<CloseRequest>,
    exit_mailbox: Arc<ExitMailbox>,
    stop: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
    event_loop_alive: Arc<AtomicBool>,
) where
    P: HostPort,
    F: FnOnce() -> HostWorker<P>,
{
    let mut worker = build();
    let mut last_tick = Instant::now();
    'run: loop {
        if stop.load(Ordering::Acquire) {
            break;
        }
        worker.sync_management_drafts();
        // 关闭确认走优先小队列，普通队列满时仍可受理。
        loop {
            match close_receiver.try_recv() {
                Ok(request) => {
                    handle_close_with_exit_mailbox(&mut worker, request, &exit_mailbox, &receiver);
                    if worker.should_shutdown() {
                        break 'run;
                    }
                }
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => break 'run,
            }
        }
        if exit_mailbox.has_pending() {
            // 先处理已经受理、排在退出请求之前的命令，确保最新草稿参与关闭确认。
            for _ in 0..MAX_DRAIN_PER_TURN {
                match receiver.try_recv() {
                    Ok(request) => {
                        worker.handle(request);
                        if worker.should_shutdown() {
                            break 'run;
                        }
                    }
                    Err(_) => break,
                }
            }
            while let Ok(request) = close_receiver.try_recv() {
                handle_close_with_exit_mailbox(&mut worker, request, &exit_mailbox, &receiver);
                if worker.should_shutdown() {
                    break 'run;
                }
            }
            if worker.should_shutdown() {
                break;
            }
            if let Some(request) = exit_mailbox.take()
                && let Err(error) = worker.handle_exit(request)
            {
                // handle_exit 已给出固定安全反馈；这里只保留内部诊断。
                eprintln!("moe-buddy-tauri: exit handling did not complete: {error}");
            }
            if worker.should_shutdown() {
                break;
            }
        }
        let active = worker.pet_visible();
        match receiver.recv_timeout(if active {
            Duration::from_millis(16)
        } else {
            Duration::from_millis(250)
        }) {
            Ok(request) => {
                worker.handle(request);
                if worker.should_shutdown() {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        worker.poll_external_request();
        worker.poll_connection_probe();
        worker.poll_generation_completions();
        // 退出初检等路径也会推进生成状态；每轮统一取走失效标记。
        worker.emit_generation_revision();
        worker.emit_tools_revision();
        worker.emit_assistant_revision();
        worker.emit_mcp_revision();
        worker.maintain_retention_if_due();
        let now = Instant::now();
        let delta = now
            .duration_since(last_tick)
            .as_millis()
            .min(u128::from(u64::MAX)) as u64;
        last_tick = now;
        worker.tick(active, delta);
        if worker.should_shutdown() {
            break;
        }
    }
    let exit_code = worker.shutdown().unwrap_or(0);
    // 先标记完成，再请求事件循环退出；事件循环据此确认 worker 已释放窗口访问。
    finished.store(true, Ordering::Release);
    if event_loop_alive.load(Ordering::Acquire) {
        worker.request_event_loop_exit(exit_code);
    }
}

fn handle_close_with_exit_mailbox<P: HostPort>(
    worker: &mut HostWorker<P>,
    request: CloseRequest,
    exit_mailbox: &ExitMailbox,
    receiver: &mpsc::Receiver<Request>,
) {
    let is_confirmation = matches!(
        &request,
        CloseRequest::ConfirmClose { .. }
            | CloseRequest::ConfirmManagementDiscard { .. }
            | CloseRequest::CancelManagementExit { .. }
    );
    if is_confirmation {
        let mut accepted = exit_mailbox.take();
        // Both confirmation queues must observe accepted edits, even when no
        // separate native/tray exit is pending. Keep each drain bounded.
        for _ in 0..MAX_DRAIN_PER_TURN {
            match receiver.try_recv() {
                Ok(request) => worker.handle(request),
                Err(_) => break,
            }
        }
        if let Some(next) = exit_mailbox.take() {
            accepted = Some(if let Some(mut exit) = accepted {
                exit.intent = exit.intent.precedence(next.intent);
                exit.id = exit.id.max(next.id);
                exit
            } else {
                next
            });
        }
        worker.sync_management_drafts();
        if let Some(accepted) = accepted
            && let Err(error) = worker.handle_exit(accepted)
        {
            worker.fail_exit(&error);
        }
    }
    worker.handle_close(request);
}

#[tauri::command]
async fn prototype_snapshot(
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<SnapshotEnvelope, String> {
    let label = window.label();
    if !snapshot_view_allowed(label) {
        return Err("snapshot is not available to this window".to_owned());
    }
    if label != "main" {
        let snapshot = state
            .latest
            .lock()
            .expect("snapshot mutex poisoned")
            .clone();
        return Ok(match label {
            "bubble" => SnapshotEnvelope::Bubble(BubbleSnapshotResult {
                snapshot: Some(bubble_view(&snapshot)),
                error: None,
            }),
            _ => SnapshotEnvelope::Menu(MenuSnapshotResult {
                snapshot: Some(menu_view(&snapshot)),
                error: None,
            }),
        });
    }
    let (reply, receive) = mpsc::sync_channel(1);
    if state.sender.try_send(Request::Snapshot(reply)).is_err() {
        return Ok(SnapshotEnvelope::Main(Box::new(DispatchResult {
            snapshot: None,
            error: Some(failure("queue_full", "host command queue is full")),
        })));
    }
    Ok(SnapshotEnvelope::Main(Box::new(
        await_dispatch(receive).await,
    )))
}

#[tauri::command]
fn prototype_theme(
    theme: PrototypeTheme,
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<(), String> {
    if !prototype_theme_allowed(window.label()) {
        return Err("this window cannot set the prototype theme".to_owned());
    }
    let theme = theme.validate()?;
    state
        .theme
        .report(theme, || emit_theme_targets(window.app_handle(), &theme))
        .map_err(|error| match error {
            ThemeReportError::Revoked => {
                "theme changes are unavailable after authorization revocation".to_owned()
            }
            ThemeReportError::Emit(error) => error,
        })
}

#[tauri::command]
fn prototype_theme_state(
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<PrototypeTheme, String> {
    if !prototype_theme_read_allowed(window.label()) {
        return Err("this window cannot read the prototype theme".to_owned());
    }
    Ok(state.theme.current())
}

fn snapshot_view_allowed(label: &str) -> bool {
    matches!(label, "main" | "bubble" | "menu")
}

#[cfg(test)]
fn snapshot_response(label: &str, snapshot: Snapshot) -> DispatchResult {
    if label != "main" {
        return DispatchResult {
            snapshot: None,
            error: Some(failure("command_source", "snapshot is main-window only")),
        };
    }
    DispatchResult {
        snapshot: Some(snapshot),
        error: None,
    }
}

fn bubble_view(snapshot: &Snapshot) -> BubbleSnapshotView {
    BubbleSnapshotView {
        revision: snapshot.revision,
        presentation_revision: snapshot.presentation_revision,
        mode: snapshot.mode.clone(),
        revoked: snapshot.revoked,
        notice: snapshot.notice.clone(),
        active_buddy_id: snapshot.active_buddy_id.clone(),
        buddies_revision: snapshot.buddies_revision,
        active_session_id: snapshot.active_session_id.clone(),
        sessions_revision: snapshot.sessions_revision,
        active_preset: snapshot.active_preset.clone(),
        external_transmission_allowed: snapshot.external_transmission_allowed,
        close_confirmation: snapshot.close_confirmation,
        chat: BubbleChatView {
            draft: snapshot.chat.draft.clone(),
            status: snapshot.chat.status.clone(),
            failure: snapshot.chat.failure.clone(),
            recent_messages: snapshot
                .chat
                .messages
                .iter()
                .rev()
                .take(BUBBLE_RECENT_MESSAGES)
                .rev()
                .cloned()
                .collect(),
            total_messages: snapshot.chat.messages.len(),
        },
    }
}

fn menu_view(snapshot: &Snapshot) -> MenuSnapshotView {
    let buddy_label = snapshot.active_buddy_id.as_ref().and_then(|active| {
        snapshot
            .buddies
            .iter()
            .find(|buddy| &buddy.id == active)
            .map(|buddy| buddy.label.clone())
    });
    MenuSnapshotView {
        revision: snapshot.revision,
        presentation_revision: snapshot.presentation_revision,
        revoked: snapshot.revoked,
        notice: snapshot.notice.clone(),
        buddy_label,
        active_buddy_id: snapshot.active_buddy_id.clone(),
        buddies_revision: snapshot.buddies_revision,
        active_preset: snapshot.active_preset.clone(),
        external_transmission_allowed: snapshot.external_transmission_allowed,
        close_confirmation: snapshot.close_confirmation,
    }
}

async fn await_dispatch(receive: mpsc::Receiver<DispatchResult>) -> DispatchResult {
    tauri::async_runtime::spawn_blocking(move || receive.recv())
        .await
        .unwrap_or(Err(mpsc::RecvError))
        .unwrap_or_else(|_| DispatchResult {
            snapshot: None,
            error: Some(failure_unknown(
                "host_stopped",
                "host stopped before completing the command",
            )),
        })
}

#[tauri::command]
async fn prototype_dispatch(
    command: ChatCommand,
    context: BuddyContext,
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<SnapshotEnvelope, String> {
    let label = window.label();
    if !dispatch_allowed(label, &command) {
        return Ok(snapshot_failure_envelope(
            label,
            "command_source",
            "this window cannot dispatch this command",
        ));
    }
    if command_over_budget(&command) {
        return Ok(snapshot_failure_envelope(
            label,
            "input_budget",
            "command exceeds the byte budget",
        ));
    }
    let (reply, receive) = mpsc::sync_channel(1);
    let queued = match (label, command) {
        ("main", ChatCommand::CloseChat) => state
            .close_sender
            .try_send(CloseRequest::CloseChat { context, reply })
            .is_ok(),
        (
            "main",
            ChatCommand::ConfirmClose {
                discard,
                expected_intent,
            },
        ) => state
            .close_sender
            .try_send(CloseRequest::ConfirmClose {
                discard,
                expected_intent,
                context,
                reply,
            })
            .is_ok(),
        ("main", ChatCommand::ConfirmManagementDiscard { version, intent }) => state
            .close_sender
            .try_send(CloseRequest::ConfirmManagementDiscard {
                version,
                intent,
                context,
                reply,
            })
            .is_ok(),
        ("main", ChatCommand::CancelManagementExit { version, intent }) => state
            .close_sender
            .try_send(CloseRequest::CancelManagementExit {
                version,
                intent,
                context,
                reply,
            })
            .is_ok(),
        ("bubble", command) => state
            .sender
            .try_send(Request::BubbleDispatch(command, context, reply))
            .is_ok(),
        (_, command) => state
            .sender
            .try_send(Request::Dispatch(command, context, reply))
            .is_ok(),
    };
    if !queued {
        return Ok(snapshot_failure_envelope(
            label,
            "queue_full",
            "host command queue is full",
        ));
    }
    let result = await_dispatch(receive).await;
    Ok(match label {
        "bubble" => SnapshotEnvelope::Bubble(BubbleSnapshotResult {
            snapshot: result.snapshot.as_ref().map(bubble_view),
            error: result.error,
        }),
        _ => SnapshotEnvelope::Main(Box::new(result)),
    })
}

fn snapshot_failure_envelope(label: &str, code: &str, message: &str) -> SnapshotEnvelope {
    let error = Some(failure(code, message));
    match label {
        "bubble" => SnapshotEnvelope::Bubble(BubbleSnapshotResult {
            snapshot: None,
            error,
        }),
        "menu" => SnapshotEnvelope::Menu(MenuSnapshotResult {
            snapshot: None,
            error,
        }),
        _ => SnapshotEnvelope::Main(Box::new(DispatchResult {
            snapshot: None,
            error,
        })),
    }
}

fn dispatch_allowed(label: &str, command: &ChatCommand) -> bool {
    match label {
        "main" => true,
        "bubble" => matches!(
            command,
            ChatCommand::SetDraft { .. } | ChatCommand::Send { .. }
        ),
        _ => false,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ManagementDraftAck {
    version: u64,
    dirty: bool,
}

#[tauri::command]
async fn prototype_management_draft_state(
    version: u64,
    dirty: bool,
    kind: ManagementDraftKind,
    context: BuddyContext,
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<ManagementDraftAck, String> {
    if !dispatch_source_allowed(window.label()) {
        return Err("management draft state is main-window only".into());
    }
    let (reply, receive) = mpsc::sync_channel(1);
    state
        .sender
        .try_send(Request::ManagementDraftState {
            version,
            dirty,
            kind,
            context,
            reply,
        })
        .map_err(|_| "host queue full".to_owned())?;
    tauri::async_runtime::spawn_blocking(move || receive.recv())
        .await
        .map_err(|_| "host stopped".to_owned())?
        .map_err(|_| "host stopped".to_owned())?
}

#[tauri::command]
async fn prototype_workbench(
    command: WorkbenchCommand,
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<WorkbenchView, String> {
    let source = window.label();
    if !WorkbenchState::source_allowed(command, source) {
        return Err("workbench command is not allowed from this window".to_owned());
    }
    match command {
        WorkbenchCommand::Open if source == "main" => {
            let target = window
                .app_handle()
                .get_webview_window("workbench")
                .ok_or_else(|| "workbench window unavailable".to_owned())?;
            target
                .show()
                .map_err(|_| "workbench window unavailable".to_owned())?;
            target
                .unminimize()
                .map_err(|_| "workbench window unavailable".to_owned())?;
            target
                .set_focus()
                .map_err(|_| "workbench window unavailable".to_owned())?;
            Ok(state.workbench.view())
        }
        WorkbenchCommand::State if source == "main" || source == "workbench" => {
            Ok(state.workbench.view())
        }
        WorkbenchCommand::BeginEdit { .. }
        | WorkbenchCommand::Discard { .. }
        | WorkbenchCommand::ContinueEditing { .. }
            if source == "workbench" =>
        {
            let before = state.workbench.view();
            let updated = state.workbench.apply(command).map_err(str::to_owned)?;
            if updated != before {
                let _ = window.emit("prototype://workbench", updated);
            }
            Ok(updated)
        }
        _ => Err("workbench command is not allowed from this window".to_owned()),
    }
}

#[tauri::command]
async fn prototype_workbench_project(
    command: WorkbenchProjectCommand,
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<ProjectReply, String> {
    if !WorkbenchState::source_allowed_project(window.label()) {
        return Err("workbench project command is not allowed from this window".into());
    }
    let before = state.workbench.project_view();
    let save_command = match command {
        WorkbenchProjectCommand::Save {
            expected_revision,
            project_json,
        } => Some((expected_revision, project_json)),
        other => {
            let reply = state
                .workbench
                .apply_project(other)
                .map_err(str::to_owned)?;
            if reply.state != before {
                let _ = window.emit("prototype://workbench-project", reply.state);
            }
            // 显式丢弃推进打开代际并清除恢复记录后，转发工具失效通知。
            if let Some(revision) = state.workbench.drain_tools_emission() {
                let _ = window.app_handle().emit_to(
                    "workbench",
                    TOOLS_EVENT,
                    serde_json::json!({ "revision": revision }),
                );
            }
            // 显式丢弃/替换同样作废助手绑定与未服务请求。
            if let Some(revision) = state.workbench.drain_assistant_emission() {
                let _ = window.app_handle().emit_to(
                    "workbench",
                    ASSISTANT_EVENT,
                    serde_json::json!({ "revision": revision }),
                );
            }
            // 显式丢弃/替换推进打开代际并使运行中 MCP 服务失效。
            if let Some(revision) = state.workbench.drain_mcp_emission() {
                let _ = window.app_handle().emit_to(
                    "workbench",
                    MCP_EVENT,
                    serde_json::json!({ "revision": revision }),
                );
            }
            return Ok(reply);
        }
    };
    if let Some((expected_revision, project_json)) = save_command {
        #[cfg(windows)]
        let dialog_owner = window
            .hwnd()
            .map_err(|_| "workbench window handle is unavailable".to_owned())?
            .0 as isize;
        #[cfg(not(windows))]
        let dialog_owner = 0;
        let ticket = state
            .workbench
            .begin_save(expected_revision, &project_json)
            .map_err(str::to_owned)?;
        let app = window.app_handle().clone();
        let coordinator = state.workbench.clone();
        let busy = coordinator.project_view();
        let _ = window.emit("prototype://workbench-project", busy);
        let joined = tauri::async_runtime::spawn_blocking(move || {
            let _resource = WorkbenchSaveResource {
                coordinator: coordinator.clone(),
                app: app.clone(),
                ticket,
            };
            let target = match crate::workbench::choose_project_path(dialog_owner)? {
                Some(path) => path,
                None => {
                    let reply = coordinator.cancel_save(ticket).map_err(str::to_owned)?;
                    let _ = app.emit_to("workbench", "prototype://workbench-project", reply.state);
                    return Ok(reply);
                }
            };
            let file_name = target
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or_else(|| "save file name is invalid".to_owned())?
                .to_owned();
            let staged =
                match crate::workbench::stage_project_file(&target, project_json.as_bytes()) {
                    Ok(path) => path,
                    Err(error) => {
                        let _ = coordinator.cancel_save(ticket);
                        let _ = app.emit_to(
                            "workbench",
                            "prototype://workbench-project",
                            coordinator.project_view(),
                        );
                        return Err(error);
                    }
                };
            let published = coordinator.publish_save(ticket, file_name, || {
                crate::workbench::publish_staged_file(&staged, &target)
            });
            if published.is_err() {
                let _ = std::fs::remove_file(&staged);
            }
            let reply = published?;
            let _ = app.emit_to("workbench", "prototype://workbench-project", reply.state);
            Ok(reply)
        })
        .await;
        let result = match joined {
            Ok(result) => result,
            Err(_) => Err("project save task failed".to_owned()),
        };
        if result.is_err() {
            let _ = state.workbench.cancel_save(ticket);
            let _ = window.emit(
                "prototype://workbench-project",
                state.workbench.project_view(),
            );
        }
        return result;
    }
    unreachable!()
}

struct WorkbenchSaveResource {
    coordinator: Arc<WorkbenchState>,
    app: tauri::AppHandle,
    ticket: crate::workbench::SaveTicket,
}

impl Drop for WorkbenchSaveResource {
    fn drop(&mut self) {
        let _ = self.coordinator.cancel_save(self.ticket);
        self.coordinator.finish_save_resource(self.ticket);
        let _ = self.app.emit_to(
            "workbench",
            "prototype://workbench-project",
            self.coordinator.project_view(),
        );
    }
}

/// W2b 生成任务唯一 IPC 入口：只允许实际 workbench 窗口；
/// 状态在 WorkbenchState 受信同步边界内推进，网络在锁外 Tauri runtime 执行。
#[tauri::command]
async fn prototype_workbench_generation(
    document_revision: Option<u64>,
    command: GenerationCommand,
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<GenerationIpcResult, String> {
    if window.label() != "workbench" {
        return Err("generation command is not allowed from this window".into());
    }
    let op = state
        .workbench
        .generation_command(document_revision, command);
    if let Some(spawn) = op.spawn {
        state.workbench.dispatch_spawn(spawn);
    }
    if let Some(revision) = state.workbench.drain_generation_emission() {
        let _ = window.app_handle().emit_to(
            "workbench",
            GENERATION_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }
    // W2b sync/adopt 会改变工具投影可见的 context/document；同步转发工具失效通知。
    if let Some(revision) = state.workbench.drain_tools_emission() {
        let _ = window.app_handle().emit_to(
            "workbench",
            TOOLS_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }
    // attach/reload 会作废助手绑定与未服务请求；同步发布助手失效通知。
    if let Some(revision) = state.workbench.drain_assistant_emission() {
        let _ = window.app_handle().emit_to(
            "workbench",
            ASSISTANT_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }
    // attach/reload 会撤回 MCP 授权与 token；同步发布 MCP 失效通知。
    if let Some(revision) = state.workbench.drain_mcp_emission() {
        let _ = window.app_handle().emit_to(
            "workbench",
            MCP_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }
    // attach/adopt_result 修改了 W2a 项目状态：发布项目通知，父桥与子页同步新 revision。
    if let Some(project) = state.workbench.drain_generation_project_emission() {
        let _ = window
            .app_handle()
            .emit_to("workbench", "prototype://workbench-project", project);
    }
    Ok(op.result)
}

/// W2c 共用图工具唯一 IPC 入口：只允许实际 workbench 窗口。
/// state 可用 null documentRevision 初始化；其余命令必须匹配当前已 attach 的 document。
/// 请求 origin 由本受信入口固定为 local，助手/MCP 的入队门留在宿主内部。
#[tauri::command]
async fn prototype_workbench_tools(
    document_revision: Option<u64>,
    command: crate::workbench_tools::protocol::ToolsCommand,
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<crate::workbench_tools::protocol::ToolsIpcResult, String> {
    if window.label() != "workbench" {
        return Err("tools command is not allowed from this window".into());
    }
    let op = state.workbench.tools_command(document_revision, command);
    // 工具提交/reload 恢复修改了 GenerationCore context/graphVersion：
    // 必须同步发布 generation 失效通知，不能只通知 tools/project。
    if let Some(revision) = state.workbench.drain_generation_emission() {
        let _ = window.app_handle().emit_to(
            "workbench",
            GENERATION_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }
    if let Some(revision) = state.workbench.drain_tools_emission() {
        let _ = window.app_handle().emit_to(
            "workbench",
            TOOLS_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }
    // 工具同步/提交同样推进 MCP 投影（context/graphVersion）：同一入口发布失效通知。
    if let Some(revision) = state.workbench.drain_mcp_emission() {
        let _ = window.app_handle().emit_to(
            "workbench",
            MCP_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }
    // 工具提交修改了 W2a 项目状态（dirty/revision）：发布项目通知。
    if let Some(project) = state.workbench.drain_generation_project_emission() {
        let _ = window
            .app_handle()
            .emit_to("workbench", "prototype://workbench-project", project);
    }
    Ok(op.result)
}

/// W2c 内置助手唯一 IPC 入口：只允许实际 workbench 窗口。
/// 状态可用 null documentRevision 初始化；其余命令必须匹配当前已 attach 的 document。
/// 模型网络在锁外 worker 线程执行，图访问只经共用工具队列。
#[tauri::command]
async fn prototype_workbench_assistant(
    document_revision: Option<u64>,
    command: crate::workbench_assistant::protocol::AssistantCommand,
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<crate::workbench_assistant::protocol::AssistantIpcResult, String> {
    if window.label() != "workbench" {
        return Err("assistant command is not allowed from this window".into());
    }
    let op = state
        .workbench
        .assistant_command(document_revision, command);
    if let Some(spawn) = op.spawn {
        crate::workbench_assistant::dispatch_assistant(&state.workbench, spawn);
    }
    if let Some(revision) = state.workbench.drain_assistant_emission() {
        let _ = window.app_handle().emit_to(
            "workbench",
            ASSISTANT_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }
    if let Some(revision) = state.workbench.drain_tools_emission() {
        let _ = window.app_handle().emit_to(
            "workbench",
            TOOLS_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }
    if let Some(revision) = state.workbench.drain_generation_emission() {
        let _ = window.app_handle().emit_to(
            "workbench",
            GENERATION_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }
    if let Some(project) = state.workbench.drain_generation_project_emission() {
        let _ = window
            .app_handle()
            .emit_to("workbench", "prototype://workbench-project", project);
    }
    Ok(op.result)
}

/// W2c MCP 控制唯一 IPC 入口：只允许实际 workbench 窗口。
/// 状态可用 null documentRevision 初始化；其余命令必须匹配当前已 attach 的 document。
/// 回环监听在锁外线程运行；stop/换代撤权后活动连接仍持物理票据直到真实结束。
#[tauri::command]
async fn prototype_workbench_mcp(
    document_revision: Option<u64>,
    command: crate::workbench_mcp::protocol::McpCommand,
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<crate::workbench_mcp::protocol::McpIpcResult, String> {
    if window.label() != "workbench" {
        return Err("mcp command is not allowed from this window".into());
    }
    let op = state.workbench.mcp_command(document_revision, command);
    if let Some(spawn) = op.spawn {
        crate::workbench_mcp::dispatch_mcp(spawn);
    }
    if let Some(revision) = state.workbench.drain_mcp_emission() {
        let _ = window.app_handle().emit_to(
            "workbench",
            MCP_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }
    // stop/换代拆除会终结未服务工具请求；同步转发工具失效通知。
    if let Some(revision) = state.workbench.drain_tools_emission() {
        let _ = window.app_handle().emit_to(
            "workbench",
            TOOLS_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }
    if let Some(revision) = state.workbench.drain_generation_emission() {
        let _ = window.app_handle().emit_to(
            "workbench",
            GENERATION_EVENT,
            serde_json::json!({ "revision": revision }),
        );
    }
    Ok(op.result)
}

#[tauri::command]
async fn prototype_window(
    command: String,
    page: Option<String>,
    anchor: Option<MenuAnchor>,
    context: Option<BuddyContext>,
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<(), String> {
    let label = window.label();
    if command.len() > 32 || !window_command_allowed(label, &command, page.as_deref()) {
        return Err("window command is not allowed".into());
    }
    if anchor.is_some() && command != "open_menu" {
        return Err("anchor is only valid for open_menu".into());
    }
    match command.as_str() {
        command @ ("show_chat" | "hide_chat" | "show_pet" | "hide_pet") => {
            let target = if command.ends_with("pet") {
                "pet"
            } else {
                "main"
            };
            let visible = command.starts_with("show");
            let context = if target == "main" && label == "main" {
                Some(required_window_context(context)?)
            } else {
                None
            };
            let (reply, receive) = mpsc::sync_channel(1);
            state
                .sender
                .try_send(Request::SetVisibility {
                    label: target,
                    visible,
                    context,
                    reply,
                })
                .map_err(|_| "host queue full".to_owned())?;
            tauri::async_runtime::spawn_blocking(move || receive.recv())
                .await
                .map_err(|_| "host stopped".to_owned())?
                .map_err(|_| "host stopped".to_owned())??;
            if visible && target == "main" && matches!(label, "bubble" | "menu") {
                hide_float_window(&window, label);
            }
            Ok(())
        }
        "toggle_pause" => {
            let (reply, receive) = mpsc::sync_channel(1);
            state
                .sender
                .try_send(Request::TogglePause(reply))
                .map_err(|_| "host queue full".to_owned())?;
            tauri::async_runtime::spawn_blocking(move || receive.recv())
                .await
                .map_err(|_| "host stopped".to_owned())?
                .map_err(|_| "host stopped".to_owned())?
        }
        "start_dragging" => window.start_dragging().map_err(|e| e.to_string()),
        "quit" => {
            let context = if label == "main" {
                Some(required_window_context(context)?)
            } else {
                snapshot_context(&state)
            };
            state
                .exit
                .submit_with_context(ExitIntent::QuitApplication, context);
            Ok(())
        }
        "close_self" => {
            hide_float_window(&window, label);
            Ok(())
        }
        "show_main" => {
            let page = page
                .as_deref()
                .and_then(show_main_page)
                .ok_or("invalid page")?;
            show_window(window.app_handle(), "main")?;
            window
                .app_handle()
                .emit_to(
                    "main",
                    MAIN_NAVIGATE_EVENT,
                    serde_json::json!({"page": page}),
                )
                .map_err(|_| "main navigation event delivery failed".to_owned())?;
            hide_float_window(&window, label);
            Ok(())
        }
        "open_bubble" => {
            let app = window.app_handle();
            hide_label_window(app, "menu");
            let (reply, receive) = mpsc::sync_channel(1);
            state
                .sender
                .try_send(Request::PrepareChatPanel(reply))
                .map_err(|_| "host queue full".to_owned())?;
            tauri::async_runtime::spawn_blocking(move || receive.recv())
                .await
                .map_err(|_| "host stopped".to_owned())?
                .map_err(|_| "host stopped".to_owned())??;
            app.emit_to("main", BUBBLE_OPENING_EVENT, serde_json::json!({}))
                .map_err(|_| "bubble opening notification failed".to_owned())?;
            position_bubble_window(app)?;
            let target = app
                .get_webview_window("bubble")
                .ok_or("bubble window unavailable")?;
            target
                .show()
                .map_err(|_| "bubble window unavailable".to_owned())?;
            target
                .set_focus()
                .map_err(|_| "bubble window unavailable".to_owned())?;
            app.emit_to(
                "bubble",
                BUBBLE_OPEN_EVENT,
                serde_json::json!({"mode":"chat"}),
            )
            .map_err(|_| "bubble open event delivery failed".to_owned())?;
            if label == "menu" {
                hide_float_window(&window, label);
            }
            Ok(())
        }
        "open_menu" => {
            let app = window.app_handle();
            hide_label_window(app, "bubble");
            let direction = position_menu_window(app, anchor.as_ref())?;
            let target = app
                .get_webview_window("menu")
                .ok_or("menu window unavailable")?;
            target
                .show()
                .map_err(|_| "menu window unavailable".to_owned())?;
            target
                .set_focus()
                .map_err(|_| "menu window unavailable".to_owned())?;
            app.emit_to(
                "menu",
                MENU_OPEN_EVENT,
                serde_json::json!({"dir":direction}),
            )
            .map_err(|_| "menu open event delivery failed".to_owned())?;
            Ok(())
        }
        _ => Err("command is not allowed from this window".to_owned()),
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MenuAnchor {
    x: f64,
    y: f64,
}

fn show_main_page(page: &str) -> Option<&'static str> {
    match page {
        "chat" => Some("chat"),
        "memory" => Some("memory"),
        "ability" => Some("ability"),
        _ => None,
    }
}

fn window_command_allowed(label: &str, command: &str, page: Option<&str>) -> bool {
    if page.is_some() && command != "show_main" {
        return false;
    }
    match label {
        "main" => matches!(
            command,
            "show_chat" | "hide_chat" | "show_pet" | "hide_pet" | "toggle_pause" | "quit"
        ),
        "pet" => matches!(
            command,
            "show_chat" | "toggle_pause" | "start_dragging" | "open_bubble" | "open_menu"
        ),
        "bubble" => {
            matches!(command, "show_chat" | "close_self" | "show_main")
                && (command != "show_main" || page.and_then(show_main_page).is_some())
        }
        "menu" => {
            matches!(
                command,
                "show_chat"
                    | "hide_pet"
                    | "toggle_pause"
                    | "quit"
                    | "close_self"
                    | "open_bubble"
                    | "show_main"
            ) && (command != "show_main" || page.and_then(show_main_page).is_some())
        }
        _ => false,
    }
}

fn hide_float_window(window: &tauri::WebviewWindow, label: &str) {
    if let Some(target) = window.app_handle().get_webview_window(label)
        && let Err(error) = target.hide()
    {
        eprintln!("moe-buddy-tauri: unable to hide {label} window: {error}");
    }
}

fn hide_label_window(app: &AppHandle, label: &str) {
    if let Some(target) = app.get_webview_window(label)
        && target.is_visible().unwrap_or(false)
    {
        let _ = target.hide();
    }
}

fn snapshot_context(state: &State<'_, HostState>) -> Option<BuddyContext> {
    state.latest.lock().ok().map(|snapshot| BuddyContext {
        expected_buddy_id: snapshot.active_buddy_id.clone().unwrap_or_default(),
        expected_buddies_revision: snapshot.buddies_revision,
    })
}

fn show_window(app: &AppHandle, label: &str) -> Result<(), String> {
    let target = app.get_webview_window(label).ok_or("window unavailable")?;
    target.show().map_err(|_| "window unavailable".to_owned())?;
    target
        .unminimize()
        .map_err(|_| "window unavailable".to_owned())?;
    target
        .set_focus()
        .map_err(|_| "window unavailable".to_owned())
}

fn position_bubble_window(app: &AppHandle) -> Result<(), String> {
    let bubble = app
        .get_webview_window("bubble")
        .ok_or("bubble window unavailable")?;
    let pet = app
        .get_webview_window("pet")
        .ok_or("pet window unavailable")?;
    let scale = pet.scale_factor().map_err(|e| e.to_string())?;
    let pos = pet.outer_position().map_err(|e| e.to_string())?;
    let size = pet.outer_size().map_err(|e| e.to_string())?;
    let work = float_work_area(&pet)?;
    let width = (330.0 * scale).round() as i32;
    let mut height = (360.0 * scale).round() as i32;
    let margin = (10.0 * scale).round() as i32;
    let gap = (14.0 * scale).round() as i32;
    let available = work.height - 2 * margin;
    if available <= 0 {
        return Err("monitor work area is too small".into());
    }
    if height > available {
        height = available;
        bubble
            .set_size(tauri::PhysicalSize::new(
                width.max(1) as u32,
                height.max(1) as u32,
            ))
            .map_err(|e| e.to_string())?;
    }
    let max_x = (work.x + work.width - margin - width).max(work.x + margin);
    let x = (pos.x + (size.width as i32 - width) / 2).clamp(work.x + margin, max_x);
    let y_top = pos.y - height - gap;
    let y = if y_top < work.y + margin {
        pos.y + size.height as i32 + gap
    } else {
        y_top
    };
    let y = y.clamp(
        work.y + margin,
        (work.y + work.height - margin - height).max(work.y + margin),
    );
    bubble
        .set_position(tauri::PhysicalPosition::new(x, y))
        .map_err(|e| e.to_string())
}

fn position_menu_window(
    app: &AppHandle,
    anchor: Option<&MenuAnchor>,
) -> Result<&'static str, String> {
    let menu = app
        .get_webview_window("menu")
        .ok_or("menu window unavailable")?;
    let pet = app
        .get_webview_window("pet")
        .ok_or("pet window unavailable")?;
    let scale = pet.scale_factor().map_err(|e| e.to_string())?;
    let pos = pet.outer_position().map_err(|e| e.to_string())?;
    let size = pet.outer_size().map_err(|e| e.to_string())?;
    let work = float_work_area(&pet)?;
    let margin = (10.0 * scale).round() as i32;
    let mut width = (680.0 * scale).round() as i32;
    let mut height = (560.0 * scale).round() as i32;
    let available_height = work.height - 2 * margin;
    if available_height <= 0 {
        return Err("monitor work area is too small".into());
    }
    if height > available_height {
        height = available_height;
        menu.set_size(tauri::PhysicalSize::new(width as u32, height as u32))
            .map_err(|e| e.to_string())?;
    }
    width = width.min((work.width - 2 * margin).max(1));
    let (ax, ay) = anchor.map_or((pos.x + size.width as i32, pos.y + margin), |a| {
        (
            pos.x
                + (a.x.clamp(0.0, f64::from(size.width.saturating_sub(1))) * scale.max(1.0)).round()
                    as i32,
            pos.y
                + (a.y.clamp(0.0, f64::from(size.height.saturating_sub(1))) * scale.max(1.0))
                    .round() as i32,
        )
    });
    let direction = if ax + width > work.x + work.width - margin {
        "left"
    } else {
        "right"
    };
    let x = (if direction == "left" { ax - width } else { ax }).clamp(
        work.x + margin,
        (work.x + work.width - margin - width).max(work.x + margin),
    );
    let y = ay.clamp(
        work.y + margin,
        (work.y + work.height - margin - height).max(work.y + margin),
    );
    menu.set_position(tauri::PhysicalPosition::new(x, y))
        .map_err(|e| e.to_string())?;
    Ok(direction)
}

fn float_work_area(pet: &tauri::WebviewWindow) -> Result<WorkArea, String> {
    let monitor = pet
        .current_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("pet monitor unavailable")?;
    let area = monitor.work_area();
    Ok(WorkArea {
        x: area.position.x,
        y: area.position.y,
        width: area.size.width as i32,
        height: area.size.height as i32,
    })
}

struct WorkArea {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

fn required_window_context(context: Option<BuddyContext>) -> Result<BuddyContext, String> {
    context.ok_or_else(|| "window command requires buddy context".to_owned())
}

#[tauri::command]
async fn prototype_set_hit_mask(
    width: u16,
    height: u16,
    alpha: Vec<u8>,
    frame: MaterialFrameTriple,
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<(), String> {
    if window.label() != "pet" {
        return Err("hit mask is pet-only".into());
    }
    #[cfg(not(windows))]
    return Err("alpha hit masks are supported only by the Windows host".into());
    #[cfg(windows)]
    {
        validate_mask(width, height, alpha.len())?;
        let (reply, receive) = mpsc::sync_channel(1);
        state
            .sender
            .try_send(Request::HitMask {
                width,
                height,
                alpha,
                frame,
                reply,
            })
            .map_err(|_| "host queue full".to_owned())?;
        tauri::async_runtime::spawn_blocking(move || receive.recv())
            .await
            .map_err(|_| "host stopped".to_owned())?
            .map_err(|_| "host stopped".to_owned())?
    }
}

#[tauri::command]
async fn prototype_material_state(
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<MaterialState, String> {
    if window.label() != "main" && window.label() != "pet" && window.label() != "menu" {
        return Err("material state is unavailable to this window".into());
    }
    let (reply, receive) = mpsc::sync_channel(1);
    state
        .sender
        .try_send(Request::MaterialState(reply))
        .map_err(|_| "host queue full".to_owned())?;
    tauri::async_runtime::spawn_blocking(move || receive.recv())
        .await
        .map_err(|_| "host stopped".to_owned())?
        .map_err(|_| "host stopped".to_owned())
}

#[tauri::command]
async fn prototype_material_command(
    command: MaterialCommand,
    context: BuddyContext,
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<MaterialReply, String> {
    if !material_command_allowed(window.label(), &command) {
        return Err("material commands are not allowed from this window".into());
    }
    if serde_json::to_vec(&command).map_or(true, |bytes| bytes.len() > MAX_COMMAND_BYTES) {
        return Err("material command exceeds the byte budget".into());
    }
    let (reply, receive) = mpsc::sync_channel(1);
    state
        .sender
        .try_send(Request::MaterialCommand {
            command,
            context,
            reply,
        })
        .map_err(|_| "host queue full".to_owned())?;
    tauri::async_runtime::spawn_blocking(move || receive.recv())
        .await
        .map_err(|_| "host stopped".to_owned())?
        .map_err(|_| "host stopped".to_owned())
}

#[tauri::command]
async fn prototype_material_pixels(
    frame: MaterialFrameTriple,
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<tauri::ipc::Response, String> {
    if window.label() != "pet" {
        return Err("material pixels are pet-window only".into());
    }
    if [
        frame.resource_generation,
        frame.playback_generation,
        frame.presentation_sequence,
    ]
    .into_iter()
    .any(|value| value == 0 || value > MAX_PRESENTATION_SEQUENCE)
    {
        return Err("invalid material frame token".into());
    }
    let (reply, receive) = mpsc::sync_channel(1);
    state
        .sender
        .try_send(Request::MaterialPixels { frame, reply })
        .map_err(|_| "host queue full".to_owned())?;
    let pixels = tauri::async_runtime::spawn_blocking(move || receive.recv())
        .await
        .map_err(|_| "host stopped".to_owned())?
        .map_err(|_| "host stopped".to_owned())??;
    Ok(tauri::ipc::Response::new(pixels))
}

#[tauri::command]
fn prototype_frame(
    window: tauri::WebviewWindow,
    state: State<'_, HostState>,
) -> Result<FrameSnapshot, String> {
    if window.label() != "main" && window.label() != "pet" {
        return Err("frame state is unavailable to this window".into());
    }
    Ok(state.frame.lock().expect("frame mutex poisoned").clone())
}

fn failure(code: &str, message: &str) -> Failure {
    failure_with_disposition(code, message, "not_executed")
}

fn failure_unknown(code: &str, message: &str) -> Failure {
    failure_with_disposition(code, message, "unknown")
}

fn failure_with_disposition(code: &str, message: &str, disposition: &str) -> Failure {
    Failure {
        code: code.into(),
        message: message.into(),
        disposition: disposition.into(),
    }
}

fn material_error_message(code: &str) -> &'static str {
    match code {
        "material_busy" => "素材任务正在处理，请等待或停止当前加载",
        "material_path_invalid" => "素材路径无效或不受支持",
        "material_package_invalid" => "素材包无效，旧素材保持不变",
        "material_loader_unavailable" => "无法启动素材加载，旧素材保持不变",
        "material_generation_stale" => "素材状态已变化，请重新读取后重试",
        "material_action_unknown" | "unknown_material_action" => "所选动作不存在",
        "no_material_package" => "当前没有已加载的素材包",
        "material_stop_failed" => "素材停止失败，当前状态需要重新读取",
        "material_start_failed" => "素材播放启动失败，需确认停止后重试",
        "material_generation_exhausted" => "素材代际已耗尽，操作未应用",
        "material_unload_failed" => "素材卸载失败，当前状态需要重新读取",
        _ => "素材操作失败，旧素材保持不变",
    }
}

fn command_over_budget(command: &ChatCommand) -> bool {
    let id_over_budget = match command {
        ChatCommand::NewSession {
            expected_session_id,
            ..
        }
        | ChatCommand::SetDraft {
            expected_session_id,
            ..
        }
        | ChatCommand::Send {
            expected_session_id,
            ..
        } => expected_session_id.len() > MAX_SESSION_ID_BYTES,
        ChatCommand::SwitchSession {
            id,
            expected_session_id,
            ..
        }
        | ChatCommand::ArchiveSession {
            id,
            expected_session_id,
            ..
        } => id.len() > MAX_SESSION_ID_BYTES || expected_session_id.len() > MAX_SESSION_ID_BYTES,
        _ => false,
    };
    id_over_budget
        || serde_json::to_vec(command).map_or(true, |bytes| bytes.len() > MAX_COMMAND_BYTES)
}

fn validate_mask(width: u16, height: u16, alpha_len: usize) -> Result<(), String> {
    let cells = usize::from(width)
        .checked_mul(usize::from(height))
        .ok_or("mask dimensions overflow")?;
    if width == 0
        || height == 0
        || width > 256
        || height > 256
        || cells > MAX_HIT_CELLS
        || cells != alpha_len
    {
        return Err("invalid hit mask dimensions or length".into());
    }
    Ok(())
}

fn dispatch_source_allowed(label: &str) -> bool {
    label == "main"
}

fn material_command_allowed(label: &str, command: &MaterialCommand) -> bool {
    match label {
        "main" => true,
        "menu" => matches!(command, MaterialCommand::Play { .. }),
        _ => false,
    }
}

#[derive(Default)]
struct PlaybackState {
    ticket: Option<moe_agent_runtime::animation::PlaybackTicket>,
    elapsed_ms: u64,
    paused: bool,
}

#[derive(Clone, Default)]
struct FourFramePlayer(Arc<Mutex<PlaybackState>>);

#[derive(Debug)]
struct PlayerError;
impl fmt::Display for PlayerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("invalid clip playback ticket")
    }
}
impl Error for PlayerError {}

impl ClipPlayer for FourFramePlayer {
    type Error = PlayerError;
    fn prepare(
        &mut self,
        _clip: &AnimationClip,
        _mode: PlaybackMode,
    ) -> Result<ClipCapabilities, Self::Error> {
        Ok(ClipCapabilities { pause_resume: true })
    }
    fn start(
        &mut self,
        _clip: &AnimationClip,
        _mode: PlaybackMode,
        ticket: &moe_agent_runtime::animation::PlaybackTicket,
    ) -> Result<PlaybackAck, Self::Error> {
        let mut state = self.0.lock().map_err(|_| PlayerError)?;
        state.ticket = Some(ticket.clone());
        state.elapsed_ms = 0;
        state.paused = false;
        Ok(PlaybackAck {
            ticket: ticket.clone(),
        })
    }
    fn advance(
        &mut self,
        ticket: &moe_agent_runtime::animation::PlaybackTicket,
        delta_ms: u64,
    ) -> Result<PlaybackAdvance, Self::Error> {
        let mut state = self.0.lock().map_err(|_| PlayerError)?;
        if state.ticket.as_ref() != Some(ticket) || state.paused {
            return Err(PlayerError);
        }
        let consumed = delta_ms.min(material_descriptor().clip_duration_ms - state.elapsed_ms);
        state.elapsed_ms += consumed;
        let boundary = (state.elapsed_ms == material_descriptor().clip_duration_ms)
            .then_some(moe_agent_runtime::animation::PlaybackBoundary::LoopBoundary);
        if boundary.is_some() {
            state.elapsed_ms = 0;
        }
        Ok(PlaybackAdvance {
            ticket: ticket.clone(),
            consumed_ms: consumed,
            boundary,
        })
    }
    fn pause(
        &mut self,
        ticket: &moe_agent_runtime::animation::PlaybackTicket,
    ) -> Result<PlaybackAck, Self::Error> {
        let mut state = self.0.lock().map_err(|_| PlayerError)?;
        if state.ticket.as_ref() != Some(ticket) {
            return Err(PlayerError);
        }
        state.paused = true;
        Ok(PlaybackAck {
            ticket: ticket.clone(),
        })
    }
    fn resume(
        &mut self,
        ticket: &moe_agent_runtime::animation::PlaybackTicket,
    ) -> Result<PlaybackAck, Self::Error> {
        let mut state = self.0.lock().map_err(|_| PlayerError)?;
        if state.ticket.as_ref() != Some(ticket) {
            return Err(PlayerError);
        }
        state.paused = false;
        Ok(PlaybackAck {
            ticket: ticket.clone(),
        })
    }
    fn stop(
        &mut self,
        ticket: &moe_agent_runtime::animation::PlaybackTicket,
    ) -> Result<PlaybackAck, Self::Error> {
        let mut state = self.0.lock().map_err(|_| PlayerError)?;
        if state.ticket.as_ref() != Some(ticket) {
            return Err(PlayerError);
        }
        state.ticket = None;
        state.elapsed_ms = 0;
        state.paused = false;
        Ok(PlaybackAck {
            ticket: ticket.clone(),
        })
    }
    fn progress(
        &self,
        ticket: &moe_agent_runtime::animation::PlaybackTicket,
    ) -> Result<PlaybackPosition, Self::Error> {
        let state = self.0.lock().map_err(|_| PlayerError)?;
        if state.ticket.as_ref() != Some(ticket) {
            return Err(PlayerError);
        }
        Ok(PlaybackPosition {
            ticket: ticket.clone(),
            elapsed_ms: state.elapsed_ms,
            paused: state.paused,
        })
    }
}

fn create_animator() -> (Animator<FourFramePlayer>, FourFramePlayer) {
    let clip = AnimationClip::new("idle-four-frame", 1, material_descriptor().clip_duration_ms)
        .expect("valid built-in clip");
    let definition = AnimationDefinition::new(AnimationSpec {
        version: 1,
        clips: vec![clip],
        actions: vec![AnimationAction {
            id: "idle".into(),
            entry: "idle-loop".into(),
            exit: None,
            priority: 0,
            preemption: moe_agent_runtime::animation::PreemptionPolicy::Immediate,
            nodes: vec![AnimationNode {
                id: "idle-loop".into(),
                clip: "idle-four-frame".into(),
                mode: PlaybackMode::Loop,
                edges: vec![],
            }],
        }],
        parameters: vec![],
        triggers: vec![],
        bindings: vec![],
    })
    .expect("valid built-in animation");
    let player = FourFramePlayer::default();
    (Animator::new(definition, player.clone()), player)
}

fn submit_visibility(
    sender: &SyncSender<Request>,
    label: &'static str,
    visible: bool,
    context: Option<BuddyContext>,
) -> Result<(), ()> {
    let (reply, _receive) = mpsc::sync_channel(1);
    sender
        .try_send(Request::SetVisibility {
            label,
            visible,
            context,
            reply,
        })
        .map_err(|_| ())
}

fn submit_toggle_pause(sender: &SyncSender<Request>) -> Result<(), ()> {
    let (reply, _receive) = mpsc::sync_channel(1);
    sender.try_send(Request::TogglePause(reply)).map_err(|_| ())
}

fn tray_feedback(app: &AppHandle, code: &str) {
    eprintln!("moe-buddy-tauri: {code}");
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tooltip = format!("Moe Buddy：{}", feedback_message(code));
        if let Err(error) = tray.set_tooltip(Some(tooltip)) {
            eprintln!("moe-buddy-tauri: unable to update tray feedback: {error}");
        }
    }
}

fn handle_tray_menu(app: &AppHandle, id: &str) {
    let Some(state) = app.try_state::<HostState>() else {
        tray_feedback(app, "host_state_unavailable");
        return;
    };
    let main_context = || {
        state
            .latest
            .lock()
            .map(|snapshot| {
                let snapshot = snapshot.clone();
                BuddyContext {
                    expected_buddy_id: snapshot.active_buddy_id.unwrap_or_default(),
                    expected_buddies_revision: snapshot.buddies_revision,
                }
            })
            .map_err(|_| ())
    };
    let outcome = match id {
        "show" => main_context()
            .and_then(|context| submit_visibility(&state.sender, "main", true, Some(context))),
        "hide" => main_context()
            .and_then(|context| submit_visibility(&state.sender, "main", false, Some(context))),
        "pause" => submit_toggle_pause(&state.sender),
        "quit" => {
            state
                .exit
                .submit_with_context(ExitIntent::QuitApplication, main_context().ok());
            Ok(())
        }
        _ => return,
    };
    if outcome.is_err() {
        tray_feedback(app, "tray_command_failed");
    }
}

fn join_worker(worker: &Mutex<Option<thread::JoinHandle<()>>>) {
    let join = worker.lock().expect("worker mutex poisoned").take();
    if let Some(join) = join
        && join.join().is_err()
    {
        eprintln!("moe-buddy-tauri: chat host thread panicked");
    }
}

pub fn run() -> i32 {
    let generation = match process_generation() {
        Ok(generation) => generation,
        Err(error) => {
            eprintln!("moe-buddy-tauri: {error}");
            return 1;
        }
    };
    let startup = match startup_paths_from_args() {
        Ok(root) => root,
        Err(error) => {
            eprintln!("moe-buddy-tauri: {error}");
            return 1;
        }
    };
    let epoch_start_ms = match current_epoch_ms() {
        Ok(now) => now,
        Err(error) => {
            eprintln!("moe-buddy-tauri: {error}");
            return 1;
        }
    };
    let (sender, receiver) = mpsc::sync_channel::<Request>(QUEUE_CAPACITY);
    let (close_sender, close_receiver) = mpsc::sync_channel::<CloseRequest>(CLOSE_QUEUE_CAPACITY);
    let initial = empty_snapshot();
    let latest = Arc::new(Mutex::new(initial));
    let frame = Arc::new(Mutex::new(FrameSnapshot::builtin(0, false, false)));
    let exit = Arc::new(ExitMailbox::new());
    let management_drafts = Arc::new(ManagementDraftMailbox::default());
    let workbench = Arc::new(WorkbenchState::default());
    let (generation_sender, generation_receiver) =
        mpsc::sync_channel::<GenerationCompletion>(COMPLETION_CHANNEL_CAPACITY);
    workbench.set_generation_events(generation_sender);
    let theme = ThemeCache::default();
    let stop = Arc::new(AtomicBool::new(false));
    let finished = Arc::new(AtomicBool::new(false));
    let event_loop_alive = Arc::new(AtomicBool::new(true));
    let worker_started = Arc::new(AtomicBool::new(false));
    let worker: Arc<Mutex<Option<thread::JoinHandle<()>>>> = Arc::new(Mutex::new(None));

    let host_latest = latest.clone();
    let run_latest = latest.clone();
    let host_frame = frame.clone();
    let setup_exit = exit.clone();
    let host_workbench = workbench.clone();
    let host_theme = theme.clone();
    let host_data_root = startup.data_root;
    let host_generation = generation;
    let host_generation_receiver = generation_receiver;
    let host_epoch_start_ms = epoch_start_ms;
    let host_stop = stop.clone();
    let host_finished = finished.clone();
    let host_alive = event_loop_alive.clone();
    let setup_worker = worker.clone();
    let setup_started = worker_started.clone();
    let mut context = tauri::generate_context!();
    let mut portable_windows = Vec::new();
    if let Some(profile) = startup.webview_data {
        for config in &mut context.config_mut().app.windows {
            portable_windows.push((config.clone(), profile.clone()));
            // Config dataDirectory only accepts relative paths. Build these
            // windows explicitly so the host can supply the absolute profile.
            config.create = false;
        }
    }
    let builder = tauri::Builder::default()
        .manage(HostState {
            sender: sender.clone(),
            close_sender: close_sender.clone(),
            latest,
            frame,
            exit: exit.clone(),
            workbench: workbench.clone(),
            theme: theme.clone(),
        })
        .invoke_handler(tauri::generate_handler![
            prototype_snapshot,
            prototype_theme,
            prototype_theme_state,
            prototype_dispatch,
            prototype_management_draft_state,
            prototype_workbench,
            prototype_workbench_project,
            prototype_workbench_generation,
            prototype_workbench_tools,
            prototype_workbench_assistant,
            prototype_workbench_mcp,
            prototype_window,
            prototype_set_hit_mask,
            prototype_frame,
            prototype_material_state,
            prototype_material_command,
            prototype_material_pixels
        ])
        .setup(move |app| {
            for (config, profile) in &portable_windows {
                tauri::WebviewWindowBuilder::from_config(app, config)?
                    .data_directory(profile.clone())
                    .build()?;
            }
            let handle = app.handle().clone();
            let worker_handle = handle.clone();
            let (startup_sender, startup_receiver) = mpsc::sync_channel(1);
            let join = thread::Builder::new()
                .name("moe-chat-owner".into())
                .spawn(move || {
                    let mut storage = match BuddyStorage::open(
                        &host_data_root,
                        host_generation,
                        host_epoch_start_ms,
                    ) {
                        Ok(storage) => storage,
                        Err(error) => {
                            let message = format!("local restore refused: {error}");
                            eprintln!("moe-buddy-tauri: {message}");
                            let _ = startup_sender.send(Err(message));
                            host_finished.store(true, Ordering::Release);
                            return;
                        }
                    };
                    let app = match storage.active_application_mut() {
                        Ok(app) => app,
                        Err(error) => {
                            let message = format!("local restore refused: {error}");
                            eprintln!("moe-buddy-tauri: {message}");
                            let _ = startup_sender.send(Err(message));
                            host_finished.store(true, Ordering::Release);
                            return;
                        }
                    };
                    if let Err(error) =
                        app.dispatch(Action::Open(PanelKind::Chat), host_epoch_start_ms)
                    {
                        let message = format!("chat restore refused: {}", error.public_message());
                        eprintln!("moe-buddy-tauri: {message}");
                        let _ = startup_sender.send(Err(message));
                        host_finished.store(true, Ordering::Release);
                        return;
                    }
                    let worker = match HostWorker::with_buddy_storage(
                        TauriPort::new(worker_handle, host_theme),
                        storage,
                        HostWorkerContext {
                            #[cfg(test)]
                            model_settings: None,
                            persistence_enabled: true,
                            management_drafts: management_drafts.clone(),
                            workbench: host_workbench.clone(),
                            epoch_start_ms: host_epoch_start_ms,
                            latest: host_latest,
                            frame: host_frame,
                            generation_events: host_generation_receiver,
                        },
                    ) {
                        Ok(worker) => worker,
                        Err(message) => {
                            eprintln!("moe-buddy-tauri: {message}");
                            let _ = startup_sender.send(Err(message));
                            host_finished.store(true, Ordering::Release);
                            return;
                        }
                    };
                    if startup_sender.send(Ok(())).is_err() {
                        return;
                    }
                    run_worker_loop(
                        move || worker,
                        receiver,
                        close_receiver,
                        setup_exit,
                        host_stop,
                        host_finished,
                        host_alive,
                    )
                })
                .map_err(tauri::Error::from)?;
            *setup_worker.lock().expect("worker mutex poisoned") = Some(join);
            match startup_receiver.recv() {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    join_worker(&setup_worker);
                    return Err(std::io::Error::other(error).into());
                }
                Err(_) => {
                    join_worker(&setup_worker);
                    return Err(std::io::Error::other("host worker stopped during startup").into());
                }
            }
            setup_started.store(true, Ordering::Release);
            let show = tauri::menu::MenuItem::with_id(app, "show", "显示聊天", true, None::<&str>)?;
            let hide = tauri::menu::MenuItem::with_id(app, "hide", "隐藏聊天", true, None::<&str>)?;
            let pause =
                tauri::menu::MenuItem::with_id(app, "pause", "暂停动画", true, None::<&str>)?;
            let quit = tauri::menu::MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = tauri::menu::Menu::with_items(app, &[&show, &hide, &pause, &quit])?;
            let icon = app.default_window_icon().cloned().unwrap_or_else(|| {
                let mut rgba = vec![0_u8; 16 * 16 * 4];
                for pixel in rgba.as_chunks_mut::<4>().0 {
                    pixel.copy_from_slice(&[76, 132, 166, 255]);
                }
                tauri::image::Image::new_owned(rgba, 16, 16)
            });
            TrayIconBuilder::with_id(TRAY_ID)
                .icon(icon)
                .tooltip("Moe Buddy Prototype")
                .menu(&menu)
                .on_menu_event(|app, event| handle_tray_menu(app, event.id().as_ref()))
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if window.label() == "pet" {
                    if let Err(error) = window.hide() {
                        eprintln!("moe-buddy-tauri: unable to hide pet window: {error}");
                    }
                } else if matches!(window.label(), "workbench" | "bubble" | "menu") {
                    if let Err(error) = window.hide() {
                        eprintln!(
                            "moe-buddy-tauri: unable to hide {} window: {error}",
                            window.label()
                        );
                    }
                } else if window.label() == "main"
                    && let Some(state) = window.app_handle().try_state::<HostState>()
                {
                    let context = state.latest.lock().ok().map(|snapshot| BuddyContext {
                        expected_buddy_id: snapshot.active_buddy_id.clone().unwrap_or_default(),
                        expected_buddies_revision: snapshot.buddies_revision,
                    });
                    state
                        .exit
                        .submit_with_context(ExitIntent::CloseChat, context);
                }
            }
        });
    let app = match builder.build(context) {
        Ok(app) => app,
        Err(error) => {
            eprintln!("moe-buddy-tauri: startup failed: {error}");
            event_loop_alive.store(false, Ordering::Release);
            stop.store(true, Ordering::Release);
            join_worker(&worker);
            return 1;
        }
    };
    let run_finished = finished.clone();
    let run_started = worker_started.clone();
    let run_exit = exit.clone();
    let exit_code = app.run_return(move |_, event| {
        if let tauri::RunEvent::ExitRequested { api, .. } = event {
            if run_finished.load(Ordering::Acquire) || !run_started.load(Ordering::Acquire) {
                return;
            }
            api.prevent_exit();
            let context = run_latest
                .lock()
                .map(|snapshot| BuddyContext {
                    expected_buddy_id: snapshot.active_buddy_id.clone().unwrap_or_default(),
                    expected_buddies_revision: snapshot.buddies_revision,
                })
                .unwrap_or_else(|_| BuddyContext {
                    expected_buddy_id: String::new(),
                    expected_buddies_revision: 0,
                });
            run_exit.submit_with_context(ExitIntent::QuitApplication, Some(context));
        }
    });
    event_loop_alive.store(false, Ordering::Release);
    stop.store(true, Ordering::Release);
    if finished.load(Ordering::Acquire) {
        join_worker(&worker);
    } else {
        // 事件循环已停止时，不能等待仍依赖窗口查询的线程；异常路径只记录并让其随进程结束。
        eprintln!(
            "moe-buddy-tauri: event loop stopped before the chat host released window access"
        );
    }
    exit_code
}

fn process_generation() -> Result<u64, String> {
    let mut bytes = [0_u8; 8];
    getrandom::fill(&mut bytes).map_err(|_| "unable to create a process generation".to_owned())?;
    let generation = u64::from_le_bytes(bytes);
    Ok(if generation == 0 { 1 } else { generation })
}

fn current_epoch_ms() -> Result<u64, String> {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "system clock is before the Unix epoch".to_owned())?
        .as_millis()
        .try_into()
        .map_err(|_| "system clock exceeds the supported range".to_owned())
}

fn startup_paths_from_args() -> Result<crate::startup::StartupPaths, String> {
    let explicit = parse_data_dir_args(std::env::args_os().skip(1))?;
    let executable = std::env::current_exe().map_err(|_| "executable path unavailable")?;
    crate::startup::resolve(explicit, &executable)
}

fn parse_data_dir_args(
    args: impl IntoIterator<Item = std::ffi::OsString>,
) -> Result<Option<std::path::PathBuf>, String> {
    let mut selected = None;
    let mut args = args.into_iter();
    while let Some(argument) = args.next() {
        if argument == "--data-dir" {
            if selected.is_some() {
                return Err("--data-dir may only be provided once".into());
            }
            let Some(path) = args.next() else {
                return Err("--data-dir requires a path".into());
            };
            if path.is_empty() {
                return Err("--data-dir requires a path".into());
            }
            selected = Some(std::path::PathBuf::from(path));
        } else if let Some(argument) = argument.to_str()
            && let Some(path) = argument.strip_prefix("--data-dir=")
        {
            if selected.is_some() || path.is_empty() {
                return Err("--data-dir requires one non-empty path".into());
            }
            selected = Some(std::path::PathBuf::from(path));
        }
    }
    Ok(selected)
}

fn panel_kind(value: &str) -> Option<PanelKind> {
    match value {
        "presets" => Some(PanelKind::Presets),
        "memory" => Some(PanelKind::Memory),
        "diagnostics" => Some(PanelKind::Diagnostics),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prototype_window_requires_context_for_main_window_commands() {
        assert_eq!(
            required_window_context(None).unwrap_err(),
            "window command requires buddy context"
        );
        let context = BuddyContext {
            expected_buddy_id: "offline-companion".into(),
            expected_buddies_revision: 1,
        };
        assert_eq!(required_window_context(Some(context.clone())), Ok(context));
    }

    fn guarded_draft(snapshot: &Snapshot, text: impl Into<String>) -> ChatCommand {
        ChatCommand::SetDraft {
            text: text.into(),
            expected_session_id: snapshot
                .active_session_id
                .clone()
                .expect("active session in test snapshot"),
            expected_sessions_revision: snapshot.sessions_revision,
        }
    }

    fn guarded_send(snapshot: &Snapshot) -> ChatCommand {
        ChatCommand::Send {
            expected_session_id: snapshot
                .active_session_id
                .clone()
                .expect("active session in test snapshot"),
            expected_sessions_revision: snapshot.sessions_revision,
        }
    }
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpListener};
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

    fn isolated_root() -> std::path::PathBuf {
        static NEXT_ROOT: AtomicU64 = AtomicU64::new(1);
        std::env::temp_dir().join(format!(
            "moe-buddy-tauri-test-{}-{}",
            std::process::id(),
            NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
        ))
    }

    fn update_management_draft_state(
        mailbox: &ManagementDraftMailbox,
        _sender: &SyncSender<Request>,
        version: u64,
        dirty: bool,
        kind: ManagementDraftKind,
        context: BuddyContext,
    ) -> Result<ManagementDraftAck, String> {
        let accepted = mailbox
            .update(version, dirty, kind, context)
            .map_err(str::to_owned)?;
        Ok(ManagementDraftAck {
            version: accepted.version,
            dirty: accepted.dirty,
        })
    }

    fn configure_command(
        endpoint: String,
        allow_transmission: bool,
        api_key: Option<&str>,
    ) -> ChatCommand {
        ChatCommand::ConfigureModel {
            endpoint,
            model: "synthetic-model".into(),
            persona: "synthetic persona".into(),
            allow_transmission,
            api_key: RequiredNullableString::Present(api_key.map(str::to_owned)),
        }
    }

    #[test]
    fn data_root_argument_accepts_explicit_paths_and_rejects_ambiguous_values() {
        let selected = parse_data_dir_args([
            std::ffi::OsString::from("--data-dir"),
            std::ffi::OsString::from("synthetic-root"),
        ])
        .unwrap();
        assert_eq!(selected, Some(std::path::PathBuf::from("synthetic-root")));
        let selected =
            parse_data_dir_args([std::ffi::OsString::from("--data-dir=synthetic-root-equals")])
                .unwrap();
        assert_eq!(
            selected,
            Some(std::path::PathBuf::from("synthetic-root-equals"))
        );
        assert!(parse_data_dir_args(std::iter::empty()).unwrap().is_none());
        assert!(parse_data_dir_args([std::ffi::OsString::from("--data-dir")]).is_err());
        assert!(parse_data_dir_args([std::ffi::OsString::from("--data-dir=")]).is_err());
        assert!(
            parse_data_dir_args([
                std::ffi::OsString::from("--data-dir"),
                std::ffi::OsString::from("one"),
                std::ffi::OsString::from("--data-dir"),
                std::ffi::OsString::from("two"),
            ])
            .is_err()
        );
    }

    fn synthetic_reply_server(text: &'static str) -> (SocketAddr, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let worker = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let request = read_synthetic_request(&mut stream);
            assert!(
                request
                    .to_ascii_lowercase()
                    .contains("authorization: bearer synthetic-key")
            );
            assert!(request.contains("synthetic request body"));
            let body = format!(
                "{{\"choices\":[{{\"message\":{{\"content\":{}}}}}]}}",
                serde_json::to_string(text).unwrap()
            );
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).unwrap();
            request
        });
        (address, worker)
    }

    fn gated_synthetic_server(
        text: &'static str,
    ) -> (
        SocketAddr,
        mpsc::Receiver<()>,
        mpsc::Sender<()>,
        thread::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (accepted_tx, accepted_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let request = read_synthetic_request(&mut stream);
            assert!(
                request
                    .to_ascii_lowercase()
                    .contains("authorization: bearer synthetic-key")
            );
            accepted_tx.send(()).unwrap();
            release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            let body = format!(
                "{{\"choices\":[{{\"message\":{{\"content\":{}}}}}]}}",
                serde_json::to_string(text).unwrap()
            );
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(response.as_bytes());
        });
        (address, accepted_rx, release_tx, worker)
    }

    fn read_synthetic_request(stream: &mut std::net::TcpStream) -> String {
        let mut bytes = Vec::new();
        let mut chunk = [0; 4096];
        loop {
            let count = stream.read(&mut chunk).unwrap();
            assert!(count > 0);
            bytes.extend_from_slice(&chunk[..count]);
            let text = String::from_utf8_lossy(&bytes);
            if let Some((headers, body)) = text.split_once("\r\n\r\n") {
                let length = headers
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .and_then(|value| value.trim().parse::<usize>().ok())
                    })
                    .expect("synthetic request has a bounded content length");
                if body.len() >= length {
                    return text.into_owned();
                }
            }
            assert!(bytes.len() < 32_768);
        }
    }

    #[test]
    fn exit_mailbox_preserves_quit_precedence_and_latest_request_id() {
        let mailbox = ExitMailbox::new();
        let first = mailbox.submit(ExitIntent::QuitApplication);
        let second = mailbox.submit(ExitIntent::CloseChat);
        assert!(second.id > first.id);
        assert_eq!(
            mailbox.take(),
            Some(ExitRequest {
                id: second.id,
                intent: ExitIntent::QuitApplication,
                buddy_context: None,
            })
        );
        assert_eq!(mailbox.take(), None);

        mailbox.submit(ExitIntent::CloseChat);
        mailbox.submit(ExitIntent::CloseChat);
        assert_eq!(mailbox.take().unwrap().intent, ExitIntent::CloseChat);
        assert_eq!(mailbox.take(), None);
    }

    #[test]
    fn shared_fixture_matches_rust_contract_enums_and_fields() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../src/core/contract-fixture.json")).unwrap();
        let close = serde_json::to_value(CloseIntent::CloseChat).unwrap();
        let quit = serde_json::to_value(CloseIntent::QuitApplication).unwrap();
        assert!(fixture["closeIntents"].as_array().unwrap().contains(&close));
        assert!(fixture["closeIntents"].as_array().unwrap().contains(&quit));
        let dispatch_commands = fixture["dispatchCommands"].as_array().unwrap();
        for command in [
            "new_session",
            "switch_session",
            "archive_session",
            "confirm_management_discard",
            "cancel_management_exit",
        ] {
            assert!(dispatch_commands.contains(&serde_json::json!(command)));
        }
        assert_eq!(
            fixture["hostCommands"],
            serde_json::json!(["prototype_management_draft_state"])
        );
        let dispositions = [
            moe_chat_app::ExecutionDisposition::NotExecuted,
            moe_chat_app::ExecutionDisposition::Settled,
            moe_chat_app::ExecutionDisposition::Unknown,
        ]
        .map(|value| value.as_str());
        let expected_dispositions = fixture["dispositions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(dispositions.as_slice(), expected_dispositions.as_slice());
        assert_eq!(
            material_descriptor().frame_count,
            fixture["frameCount"].as_u64().unwrap() as u8
        );
        assert_eq!(
            material_descriptor().frame_duration_ms * u64::from(material_descriptor().frame_count),
            material_descriptor().clip_duration_ms
        );
        let snapshot = Snapshot {
            revision: 1,
            active_buddy_id: Some("offline-companion".into()),
            buddies_revision: 1,
            buddies: vec![BuddyView {
                id: "offline-companion".into(),
                label: "离线验收伙伴".into(),
                profile_revision: 1,
                persona_revision: 1,
                model_revision: 1,
            }],
            active_buddy_persona: None,
            buddy_commit: None,
            active_session_id: Some("session-1".into()),
            sessions_revision: 1,
            session_isolation_allowed: false,
            sessions: vec![SessionView {
                id: "session-1".into(),
                label: "会话 1".into(),
                archived: false,
                status: "ready".into(),
            }],
            presentation_revision: 1,
            mode: "offline".into(),
            revoked: false,
            chat: ChatView {
                draft: String::new(),
                messages: Vec::new(),
                status: "ready".into(),
                failure: None,
            },
            close_confirmation: false,
            close_intent: None,
            management_draft: ManagementDraftView {
                version: 0,
                dirty: false,
                kind: ManagementDraftKind::None,
            },
            management_exit: None,
            management_discarded_version: None,
            chat_draft: ChatDraftView {
                revision: 1,
                discard: None,
                sessions: Vec::new(),
            },
            active_preset: "offline-echo".into(),
            external_transmission_allowed: false,
            presets: Vec::new(),
            memories: Vec::new(),
            diagnostics: Vec::new(),
            notice: None,
            model_settings: None,
            persistence_enabled: false,
            connections_revision: 1,
            connections: Vec::new(),
            chat_usage: None,
            connection_test: None,
        };
        let serialized = serde_json::to_value(snapshot).unwrap();
        assert!(serialized["buddyCommit"].is_null());
        let commit = serde_json::to_value(crate::contract::BuddyCommitView {
            kind: "configure_model".into(),
            from_buddy_id: "offline-companion".into(),
            from_revision: 4,
            to_buddy_id: "offline-companion".into(),
            to_revision: 5,
            management_version: 7,
        })
        .unwrap();
        let mut commit_fields = commit
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        commit_fields.sort();
        let mut expected_commit_fields = fixture["buddyCommitFields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        expected_commit_fields.sort();
        assert_eq!(commit_fields, expected_commit_fields);
        assert!(
            fixture["buddyCommitKinds"]
                .as_array()
                .unwrap()
                .contains(&serde_json::json!(commit["kind"]))
        );
        assert_eq!(
            serialized["managementDraft"],
            serde_json::json!({ "version": 0, "dirty": false, "kind": "none" })
        );
        assert_eq!(
            serialized["chatDraft"],
            serde_json::json!({ "revision": 1, "discard": null, "sessions": [] })
        );
        let mut chat_draft_expected = fixture["chatDraftFields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        chat_draft_expected.sort();
        let mut chat_draft_fields = serialized["chatDraft"]
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        chat_draft_fields.sort();
        assert_eq!(chat_draft_fields, chat_draft_expected);
        let mut draft_session_expected = fixture["chatDraftSessionFields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        draft_session_expected.sort();
        let mut draft_session_fields = serde_json::to_value(ChatDraftSessionView {
            id: String::from("session-1"),
            revision: 1,
            discarded_revision: Some(1),
        })
        .unwrap()
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect::<Vec<_>>();
        draft_session_fields.sort();
        assert_eq!(draft_session_fields, draft_session_expected);
        let fields = serialized
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        let mut expected = fixture["snapshotFields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        expected.sort();
        assert_eq!(fields, expected);
        let mut session_expected = fixture["sessionFields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        session_expected.sort();
        let mut session_fields = serde_json::to_value(SessionView {
            id: String::from("session-1"),
            label: String::from("会话 1"),
            archived: false,
            status: String::from("ready"),
        })
        .unwrap()
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect::<Vec<_>>();
        session_fields.sort();
        assert_eq!(session_fields, session_expected);
        let mut frame_expected = fixture["frameFields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        frame_expected.sort();
        assert_eq!(
            serde_json::to_value(FrameSnapshot::builtin(0, true, false))
                .unwrap()
                .as_object()
                .unwrap()
                .keys()
                .cloned()
                .collect::<Vec<_>>(),
            frame_expected
        );
        let mut error_expected = fixture["errorFields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        error_expected.sort();
        assert_eq!(
            serde_json::to_value(Failure {
                code: "safe".into(),
                message: "safe message".into(),
                disposition: "unknown".into(),
            })
            .unwrap()
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<Vec<_>>(),
            error_expected
        );

        // 连接测试：命令字段、视图字段、状态取值与命令入口都由夹具冻结。
        let test_command = serde_json::to_value(ChatCommand::TestConnection {
            id: "conn-synthetic".into(),
            expected_version: 2,
            expected_connections_revision: 4,
            model: RequiredNullableString::Present(None),
            parameters: Vec::new(),
        })
        .unwrap();
        let mut command_fields = test_command
            .as_object()
            .unwrap()
            .keys()
            .filter(|key| key.as_str() != "kind")
            .cloned()
            .collect::<Vec<_>>();
        command_fields.sort();
        let mut test_command_expected = fixture["connectionTestFields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        test_command_expected.sort();
        assert_eq!(command_fields, test_command_expected);
        let mut view_fields = serde_json::to_value(crate::contract::ConnectionTestView {
            connection_id: "conn-synthetic".into(),
            connection_version: 2,
            model: None,
            status: "pending".into(),
            http_status: None,
            elapsed_ms: 0,
            message: CONNECTION_TEST_PENDING_MESSAGE.into(),
        })
        .unwrap()
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect::<Vec<_>>();
        view_fields.sort();
        let mut view_expected = fixture["connectionTestViewFields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        view_expected.sort();
        assert_eq!(view_fields, view_expected);
        assert_eq!(
            fixture["connectionTestStatuses"]
                .as_array()
                .unwrap()
                .iter()
                .map(|value| value.as_str().unwrap())
                .collect::<Vec<_>>(),
            CONNECTION_TEST_STATUSES,
            "夹具状态列表与宿主实际写出的状态常量逐项一致"
        );
        for command_list in ["connectionCommands", "dispatchCommands"] {
            assert!(
                fixture[command_list]
                    .as_array()
                    .unwrap()
                    .contains(&serde_json::json!("test_connection")),
                "{command_list} must contain test_connection"
            );
        }
    }

    #[test]
    fn dispatch_wait_disconnect_reports_unknown_after_acceptance() {
        let (reply, receive) = mpsc::sync_channel(1);
        drop(reply);
        let result = tauri::async_runtime::block_on(await_dispatch(receive));
        let failure = result.error.expect("disconnected accepted request fails");
        assert_eq!(failure.code, "host_stopped");
        assert_eq!(failure.disposition, "unknown");
    }

    #[test]
    fn playback_progress_handles_idle_valid_and_out_of_range_states() {
        let descriptor = crate::contract::MaterialDescriptor {
            frame_count: 4,
            frame_duration_ms: 100,
            clip_duration_ms: 400,
        };
        assert_eq!(frame_index_for_progress(None, &descriptor), Ok(None));
        assert_eq!(frame_index_for_progress(Some(0), &descriptor), Ok(Some(0)));
        assert_eq!(
            frame_index_for_progress(Some(399), &descriptor),
            Ok(Some(3))
        );
        assert_eq!(frame_index_for_progress(Some(400), &descriptor), Err(()));
        assert_eq!(
            frame_index_for_progress(
                Some(1),
                &crate::contract::MaterialDescriptor {
                    clip_duration_ms: 401,
                    ..descriptor
                }
            ),
            Err(())
        );
        assert_eq!(
            frame_index_for_progress(
                Some(1),
                &crate::contract::MaterialDescriptor {
                    frame_count: 0,
                    ..descriptor
                }
            ),
            Err(())
        );
        assert!(feedback_message("animation_progress_failed").contains("暂停"));
        assert!(feedback_message("animation_progress_out_of_bounds").contains("超出"));
        assert!(feedback_message("animation_material_invalid").contains("无效"));
    }

    #[test]
    fn business_rejections_keep_host_settled_disposition_and_messages() {
        let mut host = TestHost::new();
        let empty = host.dispatch(guarded_send(&host.snapshot()));
        let empty = empty.error.expect("empty send is rejected");
        assert_eq!(empty.code, "empty_input");
        assert_eq!(empty.disposition, "not_executed");
        assert!(!empty.message.is_empty());

        let oversized = host.dispatch(guarded_draft(&host.snapshot(), "x".repeat(8_001)));
        let oversized = oversized.error.expect("oversized draft is rejected");
        assert_eq!(oversized.code, "input_too_large");
        assert_eq!(oversized.disposition, "not_executed");
        assert!(!oversized.message.is_empty());
    }

    #[test]
    fn command_dto_requires_exact_camel_case_and_explicit_nullable_key() {
        let valid: ChatCommand = serde_json::from_value(serde_json::json!({
            "kind": "configure_model",
            "endpoint": "http://127.0.0.1:9/v1/chat/completions",
            "model": "synthetic-model",
            "persona": "synthetic persona",
            "allowTransmission": true,
            "apiKey": null
        }))
        .unwrap();
        assert!(matches!(valid, ChatCommand::ConfigureModel { .. }));
        assert!(
            serde_json::from_value::<ChatCommand>(serde_json::json!({
                "kind": "send"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<ChatCommand>(serde_json::json!({
                "kind": "set_draft",
                "text": "synthetic"
            }))
            .is_err()
        );
        assert!(matches!(
            serde_json::from_value::<ChatCommand>(serde_json::json!({
                "kind": "switch_session",
                "id": "session-2",
                "expectedSessionId": "session-1",
                "expectedSessionsRevision": 1
            }))
            .unwrap(),
            ChatCommand::SwitchSession {
                id,
                expected_session_id,
                expected_sessions_revision: 1
            } if id == "session-2" && expected_session_id == "session-1"
        ));
        assert!(matches!(
            serde_json::from_value::<ChatCommand>(serde_json::json!({
                "kind": "confirm_close",
                "discard": true,
                "expectedIntent": null
            }))
            .unwrap(),
            ChatCommand::ConfirmClose {
                discard: true,
                expected_intent: None
            }
        ));
        assert!(
            serde_json::from_value::<ChatCommand>(serde_json::json!({
                "kind": "confirm_close",
                "discard": true
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<ChatCommand>(serde_json::json!({
                "kind": "confirm_close",
                "discard": true,
                "expectedIntent": "exit"
            }))
            .is_err()
        );
        assert!(matches!(
            serde_json::from_value::<ChatCommand>(serde_json::json!({
                "kind": "confirm_management_discard",
                "version": 7,
                "intent": "quit_application"
            }))
            .unwrap(),
            ChatCommand::ConfirmManagementDiscard {
                version: 7,
                intent: CloseIntent::QuitApplication
            }
        ));
        assert!(
            serde_json::from_value::<ChatCommand>(serde_json::json!({
                "kind": "cancel_management_exit",
                "version": 7,
                "intent": "close_chat",
                "extra": true
            }))
            .is_err()
        );
        let missing_key: ChatCommand = serde_json::from_value(serde_json::json!({
            "kind": "configure_model",
            "endpoint": "http://127.0.0.1:9/v1/chat/completions",
            "model": "synthetic-model",
            "persona": "synthetic persona",
            "allowTransmission": true
        }))
        .unwrap();
        let mut host = TestHost::new();
        let missing_key = host.dispatch(missing_key);
        assert_eq!(
            missing_key.error.as_ref().map(|error| error.code.as_str()),
            Some("api_key_required")
        );
        assert!(
            serde_json::from_value::<ChatCommand>(serde_json::json!({
                "kind": "configure_model",
                "endpoint": "http://127.0.0.1:9/v1/chat/completions",
                "model": "synthetic-model",
                "persona": "synthetic persona",
                "allow_transmission": true,
                "apiKey": "synthetic-key"
            }))
            .is_err()
        );
    }

    #[test]
    fn no_transmission_permission_never_starts_transport() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let mut host = TestHost::new();
        let configured = host.dispatch(configure_command(
            format!("http://{address}/v1/chat/completions"),
            false,
            None,
        ));
        assert!(configured.error.is_none());
        assert!(!host.snapshot().external_transmission_allowed);
        host.dispatch(guarded_draft(&host.snapshot(), "synthetic request body"));
        let rejected = host
            .dispatch(guarded_send(&host.snapshot()))
            .error
            .expect("send without explicit permission is rejected");
        assert_eq!(rejected.code, "transmission_denied");
        assert_eq!(rejected.disposition, "not_executed");
        assert!(matches!(
            listener.accept(),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock
        ));
    }

    #[test]
    fn model_key_rules_and_registry_failure_preserve_the_committed_binding() {
        let mut host = TestHost::new();
        let invalid_configuration = host.dispatch(ChatCommand::ConfigureModel {
            endpoint: "http://127.0.0.1:9/v1/chat/completions".into(),
            model: "synthetic-model".into(),
            persona: String::new(),
            allow_transmission: true,
            api_key: RequiredNullableString::Present(Some("synthetic-key".into())),
        });
        assert_eq!(
            invalid_configuration
                .error
                .as_ref()
                .map(|error| error.code.as_str()),
            Some("invalid_persona")
        );
        assert!(!host.snapshot().external_transmission_allowed);
        assert!(host.worker.model_key.is_none());
        assert!(
            !host.root.as_ref().unwrap().join("buddies.v1").exists()
                || !std::fs::read_to_string(host.root.as_ref().unwrap().join("buddies.v1"))
                    .unwrap()
                    .contains("synthetic-key")
        );

        let configured = host.dispatch(configure_command(
            "http://127.0.0.1:9/v1/chat/completions".into(),
            true,
            Some("synthetic-key"),
        ));
        assert!(configured.error.is_none());
        let snapshot = host.snapshot();
        assert!(snapshot.model_settings.as_ref().unwrap().has_api_key);
        assert!(snapshot.external_transmission_allowed);
        let registry_bytes =
            std::fs::read_to_string(host.root.as_ref().unwrap().join("buddies.v1")).unwrap();
        assert!(!registry_bytes.contains("synthetic-key"));
        assert!(!registry_bytes.contains("allowTransmission"));

        let changed_endpoint = host.dispatch(configure_command(
            "http://127.0.0.1:10/v1/chat/completions".into(),
            true,
            None,
        ));
        assert_eq!(
            changed_endpoint
                .error
                .as_ref()
                .map(|error| error.code.as_str()),
            Some("api_key_required")
        );
        let cleared = host.dispatch(configure_command(
            "http://127.0.0.1:9/v1/chat/completions".into(),
            false,
            Some(""),
        ));
        assert!(cleared.error.is_none());
        assert!(!host.snapshot().model_settings.as_ref().unwrap().has_api_key);

        std::fs::write(
            host.root.as_ref().unwrap().join("buddies.pending"),
            b"occupied",
        )
        .unwrap();
        let failed_save = host.dispatch(configure_command(
            "http://127.0.0.1:11/v1/chat/completions".into(),
            true,
            Some("synthetic-key"),
        ));
        assert_eq!(
            failed_save.error.as_ref().map(|error| error.code.as_str()),
            Some("buddy_storage_failed")
        );
        assert_eq!(
            failed_save
                .error
                .as_ref()
                .map(|error| error.disposition.as_str()),
            Some("not_executed"),
            "a pending registry prevents both the persisted and runtime binding update"
        );
        assert_eq!(
            host.snapshot().model_settings.as_ref().unwrap().endpoint,
            "http://127.0.0.1:9/v1/chat/completions"
        );
        assert!(!host.snapshot().external_transmission_allowed);
        assert!(!host.snapshot().model_settings.as_ref().unwrap().has_api_key);
    }

    #[test]
    fn two_buddy_apps_keep_memory_drafts_models_and_credentials_isolated_a_b_a() {
        let mut host = TestHost::new();
        let first = host.snapshot();
        let first_id = first.active_buddy_id.clone().unwrap();
        assert!(
            host.dispatch(guarded_draft(&first, "A private unsent draft"))
                .error
                .is_none()
        );
        host.dispatch(ChatCommand::OpenPanel {
            panel: "memory".into(),
        });
        host.dispatch(ChatCommand::Remember {
            text: "A private memory".into(),
        });
        host.dispatch(ChatCommand::RefreshMemories);
        assert!(
            host.dispatch(configure_command(
                "http://127.0.0.1:9/v1/chat/completions".into(),
                true,
                Some("synthetic-A-key"),
            ))
            .error
            .is_none()
        );

        let second_id = host.create_buddy("Buddy B", "B persona");
        let second = host.snapshot();
        let create_commit = second.buddy_commit.as_ref().unwrap();
        assert_eq!(create_commit.kind, "create_buddy");
        assert_eq!(create_commit.from_buddy_id, first_id);
        assert_eq!(create_commit.to_buddy_id, second_id);
        assert_eq!(create_commit.to_revision, second.buddies_revision);
        assert_ne!(second_id, first_id);
        assert_eq!(second.buddies.len(), 2);
        assert!(second.buddies_revision > first.buddies_revision);
        assert_eq!(second.active_buddy_persona.as_deref(), Some("B persona"));
        assert!(second.model_settings.is_none());
        assert!(!second.external_transmission_allowed);
        assert_eq!(second.chat.draft, "");
        assert_eq!(second.active_session_id, first.active_session_id);

        assert!(
            host.dispatch(guarded_draft(&second, "B private unsent draft"))
                .error
                .is_none()
        );
        host.dispatch(ChatCommand::OpenPanel {
            panel: "memory".into(),
        });
        host.dispatch(ChatCommand::RefreshMemories);
        assert!(host.snapshot().memories.is_empty());
        host.dispatch(ChatCommand::Remember {
            text: "B private memory".into(),
        });
        host.dispatch(ChatCommand::RefreshMemories);
        let context_before_model_save = host.worker.active_context().unwrap();
        assert!(
            host.dispatch(configure_command(
                "http://127.0.0.1:10/v1/chat/completions".into(),
                true,
                Some("synthetic-B-key"),
            ))
            .error
            .is_none()
        );
        let configured = host.snapshot();
        let model_commit = configured.buddy_commit.as_ref().unwrap();
        assert_eq!(model_commit.kind, "configure_model");
        assert_eq!(model_commit.from_buddy_id, second_id);
        assert_eq!(
            model_commit.from_revision,
            context_before_model_save.expected_buddies_revision
        );
        assert_eq!(model_commit.to_revision, configured.buddies_revision);
        assert_eq!(
            model_commit.management_version,
            host.management_drafts.current().version
        );
        let stale_edit = host.worker.accept_management_draft_state(
            host.management_drafts.current().version + 1,
            true,
            ManagementDraftKind::General,
            context_before_model_save,
        );
        assert!(
            stale_edit.is_err(),
            "old queued edit must not inherit the new revision"
        );

        let revision_before = host.snapshot().buddies_revision;
        let presentation_before = host.snapshot().presentation_revision;
        let first_again = host.switch_buddy(&first_id);
        assert_eq!(
            first_again.buddy_commit.as_ref().unwrap().kind,
            "switch_buddy"
        );
        assert!(first_again.buddies_revision > revision_before);
        assert!(first_again.presentation_revision > presentation_before);
        assert_eq!(
            first_again.active_buddy_id.as_deref(),
            Some(first_id.as_str())
        );
        assert_eq!(
            first_again.active_buddy_persona.as_deref(),
            Some("synthetic persona")
        );
        assert_eq!(first_again.chat.draft, "A private unsent draft");
        assert_eq!(
            first_again
                .model_settings
                .as_ref()
                .map(|settings| settings.endpoint.as_str()),
            Some("http://127.0.0.1:9/v1/chat/completions")
        );
        assert!(first_again.model_settings.as_ref().unwrap().has_api_key);
        assert!(first_again.external_transmission_allowed);
        assert!(
            first_again
                .memories
                .iter()
                .any(|memory| memory.text == "A private memory")
        );
        assert!(
            first_again
                .memories
                .iter()
                .all(|memory| memory.text != "B private memory")
        );

        let second_again = host.switch_buddy(&second_id);
        assert!(second_again.buddies_revision > first_again.buddies_revision);
        assert!(second_again.presentation_revision > first_again.presentation_revision);
        assert_eq!(second_again.chat.draft, "B private unsent draft");
        assert_eq!(
            second_again
                .model_settings
                .as_ref()
                .map(|settings| settings.endpoint.as_str()),
            Some("http://127.0.0.1:10/v1/chat/completions")
        );
        assert!(second_again.model_settings.as_ref().unwrap().has_api_key);
        assert!(second_again.external_transmission_allowed);
        assert!(
            second_again
                .memories
                .iter()
                .any(|memory| memory.text == "B private memory")
        );
        assert!(
            second_again
                .memories
                .iter()
                .all(|memory| memory.text != "A private memory")
        );

        let before_animation = host.snapshot();
        host.worker.toggle_pause().unwrap();
        let after_animation = host.snapshot();
        assert_eq!(
            after_animation.active_buddy_id,
            before_animation.active_buddy_id
        );
        assert_eq!(
            after_animation.buddies_revision,
            before_animation.buddies_revision
        );

        let registry =
            std::fs::read_to_string(host.root.as_ref().unwrap().join("buddies.v1")).unwrap();
        assert!(!registry.contains("synthetic-A-key"));
        assert!(!registry.contains("synthetic-B-key"));
        assert!(!registry.contains("allowTransmission"));
    }

    #[test]
    fn late_ticket_uses_its_captured_buddy_and_cannot_consume_another_pending_request() {
        fn take_ticket(
            host: &mut TestHost,
            buddy_id: &str,
            text: &str,
            now_ms: u64,
        ) -> moe_chat_app::ExternalRequestTicket {
            let storage = host.worker.buddy_storage.as_mut().unwrap();
            let app = storage.application_mut(buddy_id).unwrap();
            let before = app.snapshot();
            app.dispatch(
                Action::SetDraftGuarded {
                    text: text.into(),
                    expected_session_id: before.active_session_id.unwrap(),
                    expected_sessions_revision: before.sessions_revision,
                },
                now_ms,
            )
            .unwrap();
            let before_send = app.snapshot();
            app.dispatch(
                Action::SendGuarded {
                    expected_session_id: before_send.active_session_id.unwrap(),
                    expected_sessions_revision: before_send.sessions_revision,
                },
                now_ms,
            )
            .unwrap();
            app.take_external_request().unwrap().into_parts().1
        }

        let mut host = TestHost::new();
        let first_id = host.snapshot().active_buddy_id.clone().unwrap();
        let second_id = host.create_buddy("Buddy B", "B persona");
        assert!(
            host.dispatch(configure_command(
                "http://127.0.0.1:10/v1/chat/completions".into(),
                true,
                Some("synthetic-B-key"),
            ))
            .error
            .is_none()
        );
        host.switch_buddy(&first_id);
        assert!(
            host.dispatch(configure_command(
                "http://127.0.0.1:9/v1/chat/completions".into(),
                true,
                Some("synthetic-A-key"),
            ))
            .error
            .is_none()
        );

        let now_a = host.worker.now_ms();
        let ticket_a = take_ticket(&mut host, &first_id, "A request", now_a);
        let late_ticket_a = ticket_a.clone();
        host.worker
            .buddy_storage
            .as_mut()
            .unwrap()
            .application_mut(&first_id)
            .unwrap()
            .complete_external(
                ticket_a,
                moe_agent_runtime::ModelOutcome::Text {
                    text: "A original result".into(),
                    presentation: Vec::new(),
                },
                now_a + 1,
            )
            .unwrap();
        host.switch_buddy(&second_id);

        let now_b = host.worker.now_ms();
        let ticket_b = take_ticket(&mut host, &second_id, "B request", now_b);
        host.worker.complete_external(
            &first_id,
            late_ticket_a,
            moe_agent_runtime::ModelOutcome::Text {
                text: "late A result".into(),
                presentation: Vec::new(),
            },
            "late A result".into(),
        );
        let b_pending = host
            .worker
            .buddy_storage
            .as_mut()
            .unwrap()
            .application_mut(&second_id)
            .unwrap()
            .snapshot();
        assert_eq!(b_pending.chat.status.as_str(), "sending");
        assert!(
            !host
                .snapshot()
                .chat
                .messages
                .iter()
                .any(|message| message.text.contains("late A result"))
        );

        host.worker.complete_external(
            &second_id,
            ticket_b,
            moe_agent_runtime::ModelOutcome::Text {
                text: "B result".into(),
                presentation: Vec::new(),
            },
            "B result".into(),
        );
        let final_snapshot = host.snapshot();
        assert!(
            final_snapshot.chat.messages.iter().any(|message| {
                message.role == "assistant" && message.text.contains("B result")
            })
        );
        assert!(
            !final_snapshot
                .chat
                .messages
                .iter()
                .any(|message| message.text.contains("late A result"))
        );
    }

    #[test]
    fn stale_buddy_context_is_rejected_by_business_close_and_management_mailbox() {
        let mut host = TestHost::new();
        let stale_context = host.worker.active_context().unwrap();
        host.edit_management(1, ManagementDraftKind::BuddyRename);
        let renamed = host.dispatch(ChatCommand::RenameBuddy {
            label: "Renamed A".into(),
            expected_management_draft_version: 1,
        });
        assert!(renamed.error.is_none());
        let current = host.snapshot();
        assert_eq!(current.buddy_commit.as_ref().unwrap().kind, "rename_buddy");
        assert_eq!(current.buddies[0].label, "Renamed A");
        assert!(current.buddies_revision > stale_context.expected_buddies_revision);

        let (reply, receive) = mpsc::sync_channel(1);
        host.worker.handle(Request::Dispatch(
            ChatCommand::RefreshMemories,
            stale_context.clone(),
            reply,
        ));
        assert_eq!(
            receive.recv().unwrap().error.unwrap().code,
            "buddy_context_stale"
        );

        let (reply, receive) = mpsc::sync_channel(1);
        host.worker.handle_close(CloseRequest::CloseChat {
            context: stale_context.clone(),
            reply,
        });
        assert_eq!(
            receive.recv().unwrap().error.unwrap().code,
            "buddy_context_stale"
        );
        assert!(!host.snapshot().close_confirmation);

        assert!(
            host.worker
                .accept_management_draft_state(
                    2,
                    true,
                    ManagementDraftKind::General,
                    stale_context.clone(),
                )
                .is_err()
        );
        assert_eq!(host.management_drafts.current().version, 1);
        assert!(!host.management_drafts.current().dirty);
        assert!(
            serde_json::from_value::<BuddyContext>(serde_json::json!({
                "expectedBuddyId": "offline-companion"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<BuddyContext>(serde_json::json!({
                "expectedBuddyId": "offline-companion",
                "expectedBuddiesRevision": current.buddies_revision,
                "path": "unexpected"
            }))
            .is_err()
        );
    }

    #[test]
    fn unknown_registry_allows_cancelled_or_confirmed_quit_with_exact_draft_disposal() {
        let mut host = TestHost::new();
        assert!(
            host.dispatch(guarded_draft(
                &host.snapshot(),
                "keep until storage recovers"
            ))
            .error
            .is_none()
        );
        let first_id = host.snapshot().active_buddy_id.clone().unwrap();
        let second_id = host.create_buddy("Buddy B", "B persona");
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "B draft"))
                .error
                .is_none()
        );
        host.switch_buddy(&first_id);
        let (address, accepted, release, server) = gated_synthetic_server("settled in flight");
        assert!(
            host.dispatch(configure_command(
                format!("http://{address}/v1/chat/completions"),
                true,
                Some("synthetic-key"),
            ))
            .error
            .is_none()
        );
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "synthetic request body"))
                .error
                .is_none()
        );
        assert!(
            host.dispatch(guarded_send(&host.snapshot()))
                .error
                .is_none()
        );
        accepted.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(host.worker.model_requests.contains_key(&first_id));
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "A draft retained"))
                .error
                .is_none()
        );

        let root = host.root.as_ref().unwrap();
        let registry = root.join("buddies.v1");
        let preserved = root.join("buddies.saved");
        std::fs::rename(&registry, &preserved).unwrap();
        std::fs::create_dir(&registry).unwrap();
        host.edit_management(2, ManagementDraftKind::BuddyRename);
        let failed = host.dispatch(ChatCommand::RenameBuddy {
            label: "A renamed".into(),
            expected_management_draft_version: 2,
        });
        assert_eq!(failed.error.as_ref().unwrap().disposition, "unknown");
        assert!(host.dispatch(ChatCommand::RefreshMemories).error.is_some());

        release.send(()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(8);
        while host.worker.model_requests.contains_key(&first_id) && Instant::now() < deadline {
            host.worker.poll_external_request();
            thread::sleep(Duration::from_millis(5));
        }
        server.join().unwrap();
        assert!(!host.worker.model_requests.contains_key(&first_id));
        let settled = host
            .worker
            .buddy_storage
            .as_ref()
            .unwrap()
            .inspect_known_buddy(&first_id)
            .unwrap();
        assert_eq!(settled.chat.status.as_str(), "ready");
        assert!(settled.chat.messages.iter().any(|message| {
            message.role == moe_chat_app::MessageRole::Assistant
                && message.text.contains("settled in flight")
        }));

        let request = host.exit.submit(ExitIntent::QuitApplication);
        assert!(host.worker.handle_exit(request).is_ok());
        assert!(!host.worker.should_shutdown());
        assert_eq!(host.snapshot().management_exit.unwrap().version, 2);
        let cancelled_management = host.cancel_management_exit(2, CloseIntent::QuitApplication);
        assert!(cancelled_management.error.is_none());
        assert!(!host.worker.should_shutdown());
        assert!(host.management_drafts.current().dirty);
        assert!(
            host.worker
                .draft_revision_set()
                .unwrap()
                .iter()
                .all(|draft| { draft.has_unsubmitted_drafts })
        );

        let request = host.exit.submit(ExitIntent::QuitApplication);
        assert!(host.worker.handle_exit(request).is_ok());
        assert!(
            host.confirm_management_exit(2, CloseIntent::QuitApplication)
                .error
                .is_none()
        );
        assert!(host.snapshot().close_confirmation);
        let cancelled = host.confirm(false);
        assert!(cancelled.error.is_none());
        assert!(!host.worker.should_shutdown());
        assert!(
            host.worker
                .draft_revision_set()
                .unwrap()
                .iter()
                .all(|draft| { draft.has_unsubmitted_drafts })
        );

        let request = host.exit.submit(ExitIntent::QuitApplication);
        assert!(host.worker.handle_exit(request).is_ok());
        assert_eq!(host.snapshot().management_exit.unwrap().version, 2);
        assert!(
            host.confirm_management_exit(2, CloseIntent::QuitApplication)
                .error
                .is_none()
        );
        assert!(host.snapshot().close_confirmation);
        let confirmed = host.confirm(true);
        assert!(
            confirmed.error.is_none(),
            "{:?}",
            confirmed
                .error
                .as_ref()
                .map(|error| (&error.code, &error.message))
        );
        assert!(host.worker.should_shutdown());
        assert!(
            host.worker
                .draft_revision_set()
                .unwrap()
                .iter()
                .all(|draft| !draft.has_unsubmitted_drafts)
        );
        assert!(
            host.worker
                .buddy_storage
                .as_ref()
                .unwrap()
                .registry_is_unknown()
        );
        assert!(!second_id.is_empty());
    }

    #[test]
    fn unknown_registry_allows_only_context_bound_revocation_of_loaded_active_buddy() {
        let mut host = TestHost::new();
        assert!(
            host.dispatch(configure_command(
                "http://127.0.0.1:9/v1/chat/completions".into(),
                true,
                Some("synthetic-key"),
            ))
            .error
            .is_none()
        );
        host.edit_management(1, ManagementDraftKind::BuddyRename);
        let root = host.root.as_ref().unwrap();
        let registry = root.join("buddies.v1");
        let preserved = root.join("synthetic-registry-for-revoke");
        std::fs::rename(&registry, &preserved).unwrap();
        std::fs::create_dir(&registry).unwrap();
        let failed = host.dispatch(ChatCommand::RenameBuddy {
            label: "unknown archive".into(),
            expected_management_draft_version: 1,
        });
        assert_eq!(failed.error.as_ref().unwrap().disposition, "unknown");

        let blocked = host.dispatch(ChatCommand::OpenPanel {
            panel: "diagnostics".into(),
        });
        assert_eq!(blocked.error.as_ref().unwrap().disposition, "unknown");
        assert_eq!(
            blocked.error.as_ref().unwrap().code,
            "buddy_storage_unknown"
        );

        let revoked = host.dispatch(ChatCommand::Revoke);
        assert!(revoked.error.is_none());
        let snapshot = host.snapshot();
        assert!(snapshot.revoked);
        assert!(snapshot.active_buddy_id.is_none());
        assert!(snapshot.buddies.is_empty());
        assert!(snapshot.active_buddy_persona.is_none());
        assert!(snapshot.active_session_id.is_none());
        assert!(snapshot.sessions.is_empty());
        assert!(!snapshot.session_isolation_allowed);
        assert!(snapshot.chat.draft.is_empty());
        assert!(snapshot.chat.messages.is_empty());
        assert!(snapshot.chat_draft.discard.is_none());
        assert!(snapshot.chat_draft.sessions.is_empty());
        assert!(snapshot.active_preset.is_empty());
        assert!(snapshot.presets.is_empty());
        assert!(snapshot.memories.is_empty());
        assert!(snapshot.diagnostics.is_empty());
        assert!(snapshot.model_settings.is_none());
        assert!(!snapshot.external_transmission_allowed);
        assert!(snapshot.buddy_commit.is_none());
        assert!(host.worker.model_key.is_none());
        let reread = host.read_snapshot();
        assert!(reread.error.is_none());
        let reread = reread.snapshot.unwrap();
        assert!(reread.revoked);
        assert!(reread.active_buddy_id.is_none());
        assert!(reread.sessions.is_empty());
        assert!(reread.chat.messages.is_empty());
        assert!(reread.chat_draft.sessions.is_empty());
        assert_eq!(reread.presentation_revision, snapshot.presentation_revision);
        let published = host
            .port
            .state
            .lock()
            .unwrap()
            .snapshots
            .last()
            .cloned()
            .unwrap();
        assert!(published.revoked);
        assert!(published.active_buddy_id.is_none());
        assert!(published.sessions.is_empty());
        assert!(published.chat.messages.is_empty());

        for rejected in [
            BuddyContext {
                expected_buddy_id: String::new(),
                expected_buddies_revision: snapshot.buddies_revision - 1,
            },
            BuddyContext {
                expected_buddy_id: "another-buddy".into(),
                expected_buddies_revision: snapshot.buddies_revision,
            },
        ] {
            assert!(host.worker.exit_context_failure(&rejected).is_some());
        }
        assert!(
            host.worker
                .exit_context_failure(&BuddyContext {
                    expected_buddy_id: String::new(),
                    expected_buddies_revision: snapshot.buddies_revision,
                })
                .is_none()
        );

        host.request_exit(ExitIntent::QuitApplication).unwrap();
        assert!(host.worker.should_shutdown());
        assert!(host.port.errors().is_empty());
        let code = host.worker.shutdown().expect("quit code");
        host.worker.request_event_loop_exit(code);
        assert_eq!(host.port.exit_code(), Some(0));
    }

    #[test]
    fn unknown_registry_closes_transmission_projection_and_allows_presentation_hide() {
        let mut host = TestHost::new();
        assert!(
            host.dispatch(configure_command(
                "http://127.0.0.1:9/v1/chat/completions".into(),
                true,
                Some("synthetic-key"),
            ))
            .error
            .is_none()
        );
        assert!(host.snapshot().external_transmission_allowed);
        assert!(
            host.dispatch(ChatCommand::OpenPanel {
                panel: "memory".into(),
            })
            .error
            .is_none()
        );
        host.edit_management(1, ManagementDraftKind::BuddyRename);
        let root = host.root.as_ref().unwrap();
        let registry = root.join("buddies.v1");
        std::fs::rename(&registry, root.join("synthetic-registry-before-unknown")).unwrap();
        std::fs::create_dir(&registry).unwrap();
        let failed = host.dispatch(ChatCommand::RenameBuddy {
            label: "synthetic unknown publish".into(),
            expected_management_draft_version: 1,
        });
        assert_eq!(failed.error.as_ref().unwrap().disposition, "unknown");
        let hidden = host.dispatch(ChatCommand::HidePanel {
            panel: "memory".into(),
        });
        assert!(
            hidden.error.is_none(),
            "management presentation should remain closable"
        );

        host.worker.publish_current_snapshot();
        let projected = host.snapshot();
        assert!(!projected.external_transmission_allowed);
        assert!(!projected.model_settings.unwrap().allow_transmission);
        assert!(host.worker.hide_main(10).is_ok());
        assert!(!host.port.main_visible());
        assert!(host.worker.show_main(11).is_ok());
        assert!(host.port.main_visible());
        assert!(
            host.worker
                .buddy_storage
                .as_ref()
                .unwrap()
                .registry_is_unknown()
        );
    }

    #[test]
    fn quit_binds_all_loaded_buddy_drafts_and_invalidates_after_inactive_edit() {
        let mut host = TestHost::new();
        let first_id = host.snapshot().active_buddy_id.clone().unwrap();
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "A draft"))
                .error
                .is_none()
        );
        let second_id = host.create_buddy("Buddy B", "B persona");
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "B draft"))
                .error
                .is_none()
        );
        host.edit_management(2, ManagementDraftKind::General);

        host.request_exit(ExitIntent::QuitApplication).unwrap();
        assert_eq!(host.snapshot().management_exit.unwrap().version, 2);
        assert!(
            host.confirm_management_exit(2, CloseIntent::QuitApplication)
                .error
                .is_none()
        );
        assert!(host.snapshot().close_confirmation);
        let captured = host.worker.pending_exit.as_ref().unwrap();
        assert_eq!(captured.chat_draft_revisions.len(), 2);
        assert!(
            captured
                .chat_draft_revisions
                .iter()
                .any(|entry| entry.buddy_id == first_id)
        );
        assert!(
            captured
                .chat_draft_revisions
                .iter()
                .any(|entry| entry.buddy_id == second_id)
        );

        let now_ms = host.worker.now_ms();
        {
            let storage = host.worker.buddy_storage.as_mut().unwrap();
            let app = storage.application_mut(&first_id).unwrap();
            let app_snapshot = app.snapshot();
            app.dispatch(
                Action::SetDraftGuarded {
                    text: "A edited after Quit prompt".into(),
                    expected_session_id: app_snapshot.active_session_id.unwrap(),
                    expected_sessions_revision: app_snapshot.sessions_revision,
                },
                now_ms,
            )
            .unwrap();
        }

        let stale = host.confirm(true);
        assert_eq!(stale.error.as_ref().unwrap().code, "confirm_stale");
        assert!(!host.worker.should_shutdown());
        assert_eq!(
            host.worker
                .buddy_storage
                .as_mut()
                .unwrap()
                .application_mut(&first_id)
                .unwrap()
                .snapshot()
                .chat
                .draft,
            "A edited after Quit prompt"
        );

        host.request_exit(ExitIntent::QuitApplication).unwrap();
        assert!(host.snapshot().management_exit.is_some());
        assert!(
            host.confirm_management_exit(2, CloseIntent::QuitApplication)
                .error
                .is_none()
        );
        assert!(host.snapshot().close_confirmation);
        assert!(host.confirm(true).error.is_none());
        assert!(host.worker.should_shutdown());
        assert_eq!(host.snapshot().management_discarded_version, Some(2));
        let storage = host.worker.buddy_storage.as_mut().unwrap();
        assert!(
            !storage
                .application_mut(&first_id)
                .unwrap()
                .has_unsubmitted_chat_drafts()
        );
        assert!(
            !storage
                .application_mut(&second_id)
                .unwrap()
                .has_unsubmitted_chat_drafts()
        );
    }

    #[test]
    fn quit_after_revocation_still_protects_drafts_in_other_loaded_buddies() {
        let mut host = TestHost::new();
        let first_id = host.snapshot().active_buddy_id.clone().unwrap();
        let second_id = host.create_buddy("Buddy B", "B persona");
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "B survives A revoke"))
                .error
                .is_none()
        );
        host.switch_buddy(&first_id);
        assert!(host.dispatch(ChatCommand::Revoke).error.is_none());
        let revoked = host.snapshot();
        assert!(revoked.revoked);
        assert!(revoked.active_buddy_id.is_none());
        assert!(revoked.buddies.is_empty());

        host.request_exit(ExitIntent::QuitApplication).unwrap();
        let prompt = host.snapshot();
        assert!(prompt.close_confirmation);
        let (reply, receive) = mpsc::sync_channel(1);
        host.worker.handle_close(CloseRequest::ConfirmClose {
            discard: true,
            expected_intent: Some(CloseIntent::QuitApplication),
            context: BuddyContext {
                expected_buddy_id: String::new(),
                expected_buddies_revision: prompt.buddies_revision,
            },
            reply,
        });
        assert!(receive.recv().unwrap().error.is_none());
        assert!(host.worker.should_shutdown());
        assert!(
            !host
                .worker
                .buddy_storage
                .as_mut()
                .unwrap()
                .application_mut(&second_id)
                .unwrap()
                .has_unsubmitted_chat_drafts()
        );
    }

    #[test]
    fn production_host_completes_loopback_request_and_reports_disconnect_unknown() {
        let (address, server) = synthetic_reply_server("synthetic loopback reply");
        let mut host = TestHost::new();
        let configured = host.dispatch(configure_command(
            format!("http://{address}/v1/chat/completions"),
            true,
            Some("synthetic-key"),
        ));
        assert!(configured.error.is_none());
        host.dispatch(guarded_draft(&host.snapshot(), "synthetic request body"));
        assert!(
            host.dispatch(guarded_send(&host.snapshot()))
                .error
                .is_none()
        );
        let deadline = Instant::now() + Duration::from_secs(8);
        while host.snapshot().chat.status == "sending" && Instant::now() < deadline {
            host.worker.poll_external_request();
            thread::sleep(Duration::from_millis(5));
        }
        server.join().unwrap();
        let snapshot = host.snapshot();
        assert_eq!(snapshot.chat.status, "ready");
        assert!(snapshot.chat.messages.iter().any(|message| {
            message.role == "assistant" && message.text.contains("synthetic loopback reply")
        }));

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let mut disconnected = TestHost::new();
        assert!(
            disconnected
                .dispatch(configure_command(
                    format!("http://{address}/v1/chat/completions"),
                    true,
                    Some("synthetic-key"),
                ))
                .error
                .is_none()
        );
        disconnected.dispatch(guarded_draft(
            &disconnected.snapshot(),
            "synthetic request body",
        ));
        assert!(
            disconnected
                .dispatch(guarded_send(&disconnected.snapshot()))
                .error
                .is_none()
        );
        let deadline = Instant::now() + Duration::from_secs(8);
        while disconnected.snapshot().chat.status == "sending" && Instant::now() < deadline {
            disconnected.worker.poll_external_request();
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(disconnected.snapshot().chat.status, "unknown");
        assert!(
            disconnected
                .snapshot()
                .notice
                .as_deref()
                .is_some_and(|notice| notice.contains("未知"))
        );
    }

    #[test]
    fn memory_commands_preserve_revision_conflicts_and_restore_from_isolated_root() {
        let mut host = TestHost::new();
        host.dispatch(ChatCommand::OpenPanel {
            panel: "memory".into(),
        });
        assert!(
            host.dispatch(ChatCommand::Remember {
                text: "synthetic blue tea".into(),
            })
            .error
            .is_none()
        );
        let note = host.snapshot().memories.first().unwrap().clone();
        assert!(
            host.dispatch(ChatCommand::SearchMemories {
                query: "tea".into(),
            })
            .error
            .is_none()
        );
        assert!(
            host.snapshot()
                .memories
                .iter()
                .any(|entry| entry.id == note.id)
        );
        assert!(
            host.dispatch(ChatCommand::UpdateMemory {
                id: note.id.clone(),
                revision: note.revision,
                text: "synthetic green tea".into(),
            })
            .error
            .is_none()
        );
        let changed = host.snapshot().memories[0].clone();
        assert!(changed.revision > note.revision);
        let stale = host.dispatch(ChatCommand::UpdateMemory {
            id: note.id.clone(),
            revision: note.revision,
            text: "stale overwrite".into(),
        });
        assert!(stale.error.is_some(), "stale revision must be rejected");
        assert_eq!(host.snapshot().memories[0].text, "synthetic green tea");
        let stale_delete = host.dispatch(ChatCommand::DeleteMemory {
            id: note.id.clone(),
            revision: note.revision,
        });
        assert!(
            stale_delete.error.is_some(),
            "stale memory deletion was accepted"
        );
        host.dispatch(ChatCommand::OpenPanel {
            panel: "diagnostics".into(),
        });
        assert!(
            host.dispatch(ChatCommand::RefreshDiagnostics)
                .error
                .is_none()
        );
        assert!(host.snapshot().diagnostics.len() <= 8);

        assert!(
            host.dispatch(configure_command(
                "http://127.0.0.1:9/v1/chat/completions".into(),
                true,
                Some("synthetic-key"),
            ))
            .error
            .is_none()
        );
        let root = host.preserve_root();
        let registry_json = std::fs::read_to_string(root.join("buddies.v1")).unwrap();
        assert!(!registry_json.contains("synthetic-key"));
        assert!(!registry_json.contains("allowTransmission"));
        assert!(!registry_json.contains("transmissionAllowed"));
        let restore_now = 1_800_000_010_000;
        let mut restored =
            BuddyStorage::open(&root, 2, restore_now).expect("isolated saved archive restores");
        let restored_snapshot = {
            let app = restored.active_application_mut().unwrap();
            app.dispatch(Action::Open(PanelKind::Memory), restore_now)
                .unwrap();
            app.dispatch(Action::RefreshMemories, restore_now + 1)
                .unwrap();
            app.snapshot()
        };
        assert!(!restored_snapshot.external_transmission_allowed);
        assert!(
            restored_snapshot
                .memories
                .iter()
                .any(|entry| { entry.id == note.id && entry.text == "synthetic green tea" })
        );
        drop(restored);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn revocation_clears_credentials_and_rejects_late_ticket_result() {
        let (address, accepted, release, server) = gated_synthetic_server("late synthetic secret");
        let mut host = TestHost::new();
        let first_id = host.snapshot().active_buddy_id.clone().unwrap();
        let second_id = host.create_buddy("Buddy B", "B persona");
        host.switch_buddy(&first_id);
        assert!(
            host.dispatch(configure_command(
                format!("http://{address}/v1/chat/completions"),
                true,
                Some("synthetic-key"),
            ))
            .error
            .is_none()
        );
        host.dispatch(guarded_draft(&host.snapshot(), "synthetic request body"));
        assert!(
            host.dispatch(guarded_send(&host.snapshot()))
                .error
                .is_none()
        );
        accepted.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(host.worker.model_requests.contains_key(&first_id));

        assert!(host.dispatch(ChatCommand::Revoke).error.is_none());
        let revoked = host.snapshot();
        assert!(revoked.revoked);
        assert!(!revoked.external_transmission_allowed);
        assert!(revoked.model_settings.is_none());
        assert!(host.worker.model_key.is_none());
        release.send(()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(8);
        while host.worker.model_requests.contains_key(&first_id) && Instant::now() < deadline {
            host.worker.poll_external_request();
            thread::sleep(Duration::from_millis(5));
        }
        server.join().unwrap();
        assert!(!host.worker.model_requests.contains_key(&first_id));
        let final_snapshot = host.snapshot();
        assert!(final_snapshot.revoked);
        assert!(final_snapshot.model_settings.is_none());
        assert!(
            !final_snapshot
                .chat
                .messages
                .iter()
                .any(|message| { message.text.contains("late synthetic secret") })
        );
        let second_runtime = host.worker.buddy_runtime.get(&second_id).unwrap();
        assert!(second_runtime.api_key.is_none());
        assert!(!second_runtime.allow_transmission);
        let second_app = host
            .worker
            .buddy_storage
            .as_mut()
            .unwrap()
            .application_mut(&second_id)
            .unwrap()
            .snapshot();
        assert!(
            !second_app
                .chat
                .messages
                .iter()
                .any(|message| { message.text.contains("late synthetic secret") })
        );
    }

    #[derive(Default)]
    struct RecordingState {
        effects: Vec<String>,
        errors: Vec<String>,
        snapshots: Vec<Snapshot>,
        frames: Vec<FrameSnapshot>,
        themes: Vec<PrototypeTheme>,
        main_visible: bool,
        pet_visible: bool,
        workbench_visible: bool,
        exit_code: Option<i32>,
        stopped: bool,
        after_stop: Vec<String>,
        fail_show: bool,
        fail_hide: bool,
        fail_hit_mask: bool,
    }

    #[derive(Clone, Default)]
    struct RecordingPort {
        state: Arc<Mutex<RecordingState>>,
    }

    impl RecordingPort {
        fn visible(main: bool, pet: bool) -> Self {
            let port = Self::default();
            {
                let mut state = port.state.lock().unwrap();
                state.main_visible = main;
                state.pet_visible = pet;
            }
            port
        }

        fn record(&self, effect: String) {
            let mut state = self.state.lock().unwrap();
            if state.stopped {
                state.after_stop.push(effect.clone());
            }
            state.effects.push(effect);
        }

        fn main_visible(&self) -> bool {
            self.state.lock().unwrap().main_visible
        }

        fn last_effect(&self) -> Option<String> {
            self.state.lock().unwrap().effects.last().cloned()
        }

        fn errors(&self) -> Vec<String> {
            self.state.lock().unwrap().errors.clone()
        }

        fn after_stop(&self) -> Vec<String> {
            self.state.lock().unwrap().after_stop.clone()
        }

        fn themes(&self) -> Vec<PrototypeTheme> {
            self.state.lock().unwrap().themes.clone()
        }

        fn exit_code(&self) -> Option<i32> {
            self.state.lock().unwrap().exit_code
        }
    }

    impl HostPort for RecordingPort {
        fn emit_theme(&mut self, theme: &PrototypeTheme) -> Result<(), String> {
            self.state.lock().unwrap().themes.push(*theme);
            Ok(())
        }

        fn show(&mut self, label: &str) -> Result<(), String> {
            let mut state = self.state.lock().unwrap();
            if state.fail_show {
                return Err("test show failure".to_owned());
            }
            if state.stopped {
                state.after_stop.push(format!("show:{label}"));
            }
            state.effects.push(format!("show:{label}"));
            if label == "main" {
                state.main_visible = true;
            } else if label == "pet" {
                state.pet_visible = true;
            } else if label == "workbench" {
                state.workbench_visible = true;
            }
            Ok(())
        }

        fn hide(&mut self, label: &str) -> Result<(), String> {
            let mut state = self.state.lock().unwrap();
            if state.fail_hide {
                return Err("test hide failure".to_owned());
            }
            if state.stopped {
                state.after_stop.push(format!("hide:{label}"));
            }
            state.effects.push(format!("hide:{label}"));
            if label == "main" {
                state.main_visible = false;
            } else if label == "pet" {
                state.pet_visible = false;
            } else if label == "workbench" {
                state.workbench_visible = false;
            }
            Ok(())
        }

        fn focus(&mut self, label: &str) -> Result<(), String> {
            self.record(format!("focus:{label}"));
            Ok(())
        }

        fn unminimize(&mut self, label: &str) -> Result<(), String> {
            self.record(format!("unminimize:{label}"));
            Ok(())
        }

        fn is_visible(&mut self, label: &str) -> Result<bool, String> {
            let state = self.state.lock().unwrap();
            Ok(match label {
                "main" => state.main_visible,
                "pet" => state.pet_visible,
                "workbench" => state.workbench_visible,
                _ => false,
            })
        }

        fn emit_snapshot(&mut self, snapshot: &Snapshot) -> Result<(), String> {
            let mut state = self.state.lock().unwrap();
            if state.stopped {
                state
                    .after_stop
                    .push(format!("snapshot:{}", snapshot.revision));
            }
            state
                .effects
                .push(format!("snapshot:{}", snapshot.revision));
            state.snapshots.push(snapshot.clone());
            Ok(())
        }

        fn emit_frame(&mut self, frame: FrameSnapshot) -> Result<(), String> {
            let mut state = self.state.lock().unwrap();
            if state.stopped {
                state
                    .after_stop
                    .push(format!("frame:{:?}", frame.frame_index));
            }
            state.effects.push(format!("frame:{:?}", frame.frame_index));
            state.frames.push(frame);
            Ok(())
        }

        fn apply_hit_mask(
            &mut self,
            _width: u16,
            _height: u16,
            _alpha: &[u8],
        ) -> Result<(), String> {
            let mut state = self.state.lock().unwrap();
            state.effects.push("hit_mask".to_owned());
            if state.fail_hit_mask {
                Err("test hit mask failure".to_owned())
            } else {
                Ok(())
            }
        }

        fn poll_hit_mask(&mut self, _width: u16, _height: u16, _alpha: &[u8]) {}

        fn notify_error(&mut self, code: &str) {
            self.state.lock().unwrap().errors.push(code.to_owned());
        }

        fn request_exit(&mut self, code: i32) {
            let mut state = self.state.lock().unwrap();
            if state.stopped {
                state.after_stop.push(format!("exit:{code}"));
            }
            state.effects.push(format!("exit:{code}"));
            state.exit_code = Some(code);
            state.stopped = true;
        }
    }

    struct TestHost {
        worker: HostWorker<RecordingPort>,
        port: RecordingPort,
        latest: Arc<Mutex<Snapshot>>,
        exit: Arc<ExitMailbox>,
        management_drafts: Arc<ManagementDraftMailbox>,
        workbench: Arc<WorkbenchState>,
        root: Option<std::path::PathBuf>,
    }

    impl TestHost {
        fn new_volatile() -> Self {
            let port = RecordingPort::visible(true, true);
            let epoch = 1_800_000_000_000;
            let app = chat_app();
            let latest = Arc::new(Mutex::new(project(&app)));
            let frame = Arc::new(Mutex::new(FrameSnapshot::builtin(0, false, false)));
            let exit = Arc::new(ExitMailbox::new());
            let management_drafts = Arc::new(ManagementDraftMailbox::default());
            let workbench = Arc::new(WorkbenchState::default());
            let worker = HostWorker::with_application(
                port.clone(),
                app,
                HostWorkerContext {
                    model_settings: None,
                    persistence_enabled: false,
                    management_drafts: management_drafts.clone(),
                    workbench: workbench.clone(),
                    epoch_start_ms: epoch,
                    latest: latest.clone(),
                    frame,
                    generation_events: mpsc::sync_channel(8).1,
                },
            );
            Self {
                worker,
                port,
                latest,
                exit,
                management_drafts,
                workbench,
                root: None,
            }
        }

        fn new() -> Self {
            Self::with_root(isolated_root(), 1)
        }

        /// 用给定存档根与进程代际建立宿主；对同一根再次调用即模拟重启后的恢复。
        fn with_root(root: std::path::PathBuf, generation: u64) -> Self {
            Self::with_root_at(root, generation, 1_800_000_000_000)
        }

        /// 用给定存档根、进程代际与单调递增时钟建立宿主，用于模拟跨会话重启。
        fn with_root_at(root: std::path::PathBuf, generation: u64, epoch: u64) -> Self {
            let port = RecordingPort::visible(true, true);
            let mut storage =
                BuddyStorage::open(&root, generation, epoch).expect("isolated buddy storage opens");
            storage
                .active_application_mut()
                .unwrap()
                .dispatch(Action::Open(PanelKind::Chat), epoch)
                .expect("isolated chat opens");
            let initial = project_storage(&storage).expect("isolated buddy snapshot projects");
            let latest = Arc::new(Mutex::new(initial));
            let frame = Arc::new(Mutex::new(FrameSnapshot::builtin(0, false, false)));
            let exit = Arc::new(ExitMailbox::new());
            let management_drafts = Arc::new(ManagementDraftMailbox::default());
            let workbench = Arc::new(WorkbenchState::default());
            let worker = HostWorker::with_buddy_storage(
                port.clone(),
                storage,
                HostWorkerContext {
                    model_settings: None,
                    persistence_enabled: true,
                    management_drafts: management_drafts.clone(),
                    workbench: workbench.clone(),
                    epoch_start_ms: epoch,
                    latest: latest.clone(),
                    frame,
                    generation_events: mpsc::sync_channel(8).1,
                },
            )
            .expect("worker attaches to shared buddy storage");
            Self {
                worker,
                port,
                latest,
                exit,
                management_drafts,
                workbench,
                root: Some(root),
            }
        }

        fn preserve_root(mut self) -> std::path::PathBuf {
            self.worker.app.take();
            self.worker.buddy_storage.take();
            self.root.take().expect("test root is available")
        }

        fn dispatch(&mut self, command: ChatCommand) -> DispatchResult {
            let (reply, receive) = mpsc::sync_channel(1);
            let context = self.worker.active_context().unwrap();
            // 经生产请求入口进入协调器，而不是直接调用 ChatApplication。
            self.worker
                .handle(Request::Dispatch(command, context, reply));
            receive.recv().expect("dispatch reply")
        }

        fn dispatch_from_bubble(&mut self, command: ChatCommand) -> DispatchResult {
            let (reply, receive) = mpsc::sync_channel(1);
            let context = self.worker.active_context().unwrap();
            self.worker
                .handle(Request::BubbleDispatch(command, context, reply));
            receive.recv().expect("bubble dispatch reply")
        }

        fn prepare_chat_panel(&mut self) -> Result<(), String> {
            let (reply, receive) = mpsc::sync_channel(1);
            self.worker.handle(Request::PrepareChatPanel(reply));
            receive.recv().expect("prepare chat panel reply")
        }

        fn material_command(
            &mut self,
            command: MaterialCommand,
            context: BuddyContext,
        ) -> MaterialReply {
            let (reply, receive) = mpsc::sync_channel(1);
            self.worker.handle(Request::MaterialCommand {
                command,
                context,
                reply,
            });
            receive.recv().expect("material command reply")
        }

        fn material_pixels(&mut self, frame: MaterialFrameTriple) -> Result<Vec<u8>, String> {
            let (reply, receive) = mpsc::sync_channel(1);
            self.worker.handle(Request::MaterialPixels { frame, reply });
            receive.recv().expect("material pixel reply")
        }

        fn close(&mut self) -> DispatchResult {
            let (reply, receive) = mpsc::sync_channel(1);
            let context = self.worker.active_context().unwrap();
            self.worker
                .handle_close(CloseRequest::CloseChat { context, reply });
            receive.recv().expect("close reply")
        }

        fn confirm_with_intent(
            &mut self,
            discard: bool,
            expected_intent: Option<CloseIntent>,
        ) -> DispatchResult {
            let (reply, receive) = mpsc::sync_channel(1);
            let context = self.worker.active_context().unwrap();
            self.worker.handle_close(CloseRequest::ConfirmClose {
                discard,
                expected_intent,
                context,
                reply,
            });
            receive.recv().expect("confirm reply")
        }

        fn confirm(&mut self, discard: bool) -> DispatchResult {
            self.confirm_with_intent(discard, self.snapshot().close_intent)
        }

        fn confirm_management_exit(&mut self, version: u64, intent: CloseIntent) -> DispatchResult {
            let (reply, receive) = mpsc::sync_channel(1);
            let context = self.worker.active_context().unwrap();
            self.worker
                .handle_close(CloseRequest::ConfirmManagementDiscard {
                    version,
                    intent,
                    context,
                    reply,
                });
            receive.recv().expect("management confirmation reply")
        }

        fn cancel_management_exit(&mut self, version: u64, intent: CloseIntent) -> DispatchResult {
            let (reply, receive) = mpsc::sync_channel(1);
            let context = self.worker.active_context().unwrap();
            self.worker
                .handle_close(CloseRequest::CancelManagementExit {
                    version,
                    intent,
                    context,
                    reply,
                });
            receive.recv().expect("management cancel reply")
        }

        fn visibility(&mut self, label: &'static str, visible: bool) -> Result<(), String> {
            let (reply, receive) = mpsc::sync_channel(1);
            let context = (label == "main").then(|| self.worker.active_context().unwrap());
            self.worker.handle(Request::SetVisibility {
                label,
                visible,
                context,
                reply,
            });
            receive.recv().expect("visibility reply")
        }

        fn request_exit(&mut self, intent: ExitIntent) -> Result<(), String> {
            self.exit.submit(intent);
            let request = self
                .exit
                .take()
                .expect("exit mailbox has the submitted intent");
            self.worker.handle_exit(request)
        }

        fn snapshot(&self) -> Snapshot {
            self.latest.lock().unwrap().clone()
        }

        /// 目录中该连接的当前版本：相当于表单在最新快照上选中连接。
        fn connection_version(&self, connection_id: &str) -> u64 {
            self.snapshot()
                .connections
                .iter()
                .find(|connection| connection.id == connection_id)
                .expect("connection is in the catalog")
                .version
        }

        fn edit_management(&mut self, version: u64, kind: ManagementDraftKind) {
            let context = self.worker.active_context().unwrap();
            self.management_drafts
                .update(version, true, kind, context)
                .unwrap();
            self.worker.sync_management_drafts();
        }

        fn create_buddy(&mut self, label: &str, persona: &str) -> String {
            let context = self.worker.active_context().unwrap();
            let version = self.management_drafts.current().version + 1;
            self.management_drafts
                .update(version, true, ManagementDraftKind::BuddyCreate, context)
                .unwrap();
            self.worker.sync_management_drafts();
            let result = self.dispatch(ChatCommand::CreateBuddy {
                label: label.into(),
                persona: persona.into(),
                expected_management_draft_version: version,
            });
            assert!(
                result.error.is_none(),
                "buddy creation failed: {:?}",
                result.error.map(|error| error.message)
            );
            self.snapshot()
                .active_buddy_id
                .expect("created buddy is selected")
        }

        fn switch_buddy(&mut self, buddy_id: &str) -> Snapshot {
            let result = self.dispatch(ChatCommand::SwitchBuddy {
                id: buddy_id.to_owned(),
            });
            assert!(
                result.error.is_none(),
                "buddy switch failed: {:?}",
                result.error.map(|error| error.message)
            );
            result.snapshot.expect("switch publishes a snapshot")
        }

        /// 走生产 `Request::Snapshot` 入口重新读取状态，而不是直接读缓存。
        fn read_snapshot(&mut self) -> DispatchResult {
            let (reply, receive) = mpsc::sync_channel(1);
            self.worker.handle(Request::Snapshot(reply));
            receive.recv().expect("snapshot reply")
        }

        fn app_snapshot(&self) -> AppSnapshot {
            self.worker.app_snapshot().unwrap()
        }

        fn chat_visibility(&self) -> PanelVisibility {
            chat_visibility(&self.app_snapshot())
        }
    }

    fn host_generation_source_regression(change: &str) {
        use crate::generation::protocol::{ExplicitNull, Position, Purpose, TaskStatus};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let endpoint = format!(
            "http://{}/v1/chat/completions",
            listener.local_addr().unwrap()
        );
        let mut host = TestHost::new();
        let buddy_a = host.snapshot().active_buddy_id.unwrap();
        let uncertain_target = if change == "unknown-switch" {
            let target = host.create_buddy("synthetic target", "synthetic persona");
            host.switch_buddy(&buddy_a);
            Some(target)
        } else {
            None
        };
        assert!(
            host.dispatch(configure_command(
                endpoint.clone(),
                true,
                Some("synthetic-key-a")
            ))
            .error
            .is_none()
        );
        assert!(host.snapshot().external_transmission_allowed);
        let workbench = host.workbench.clone();
        let command = |revision, command| workbench.generation_command(revision, command);
        let state = |revision, cmd| match command(revision, cmd).result {
            GenerationIpcResult::Ok { reply, .. } => reply.state,
            other => panic!("generation command failed: {other:?}"),
        };
        let initial = state(None, GenerationCommand::State);
        let attached = state(
            Some(initial.document_revision),
            GenerationCommand::Attach {
                session: "synthetic-session".into(),
            },
        );
        let document = Some(attached.document_revision);
        let project = state(document, GenerationCommand::SyncProject {
            expected_project_revision: workbench.project_view().revision, expected_context: None,
            project_json: r#"{"format":"moe-buddy-workbench-project","version":1,"name":"synthetic","viewport":{"x":0,"y":0,"k":1},"backgroundMode":"lines","nodes":[],"connections":[]}"#.into(),
        });
        let context = project.context.clone().unwrap();
        let preset = project
            .presets
            .iter()
            .find(|preset| preset.supported_purposes.contains(&Purpose::Video))
            .unwrap();
        let submit = |id: &str, binding_revision| GenerationCommand::Submit {
            context: context.clone(),
            binding_revision,
            request_id: id.into(),
            purpose: Purpose::Video,
            source_node_id: ExplicitNull(None),
            prompt: "synthetic prompt".into(),
            size: "1280x720".into(),
            seconds: ExplicitNull(Some(8)),
        };
        assert!(matches!(
            command(
                document,
                submit("before-authorization", project.binding_epochs.video)
            )
            .result,
            GenerationIpcResult::Err {
                code: "stale_binding",
                ..
            }
        ));
        let authorized = state(
            document,
            GenerationCommand::Authorize {
                context: context.clone(),
                catalog_revision: project.catalog_revision,
                expected_binding_revision: project.binding_epochs.video,
                preset_id: preset.id.clone(),
                purpose: Purpose::Video,
                model: "synthetic-model".into(),
            },
        );
        let binding = authorized
            .bindings
            .iter()
            .find(|binding| binding.purpose == Purpose::Video)
            .unwrap()
            .binding_revision;
        let queued = command(document, submit("queued", binding)).spawn.unwrap();
        let running = command(document, submit("running", binding)).spawn.unwrap();
        let task_id = running.task_id.clone();
        let outbound_workbench = workbench.clone();
        let (done_tx, done_rx) = mpsc::channel();
        let outbound = thread::spawn(move || {
            let completion = tauri::async_runtime::block_on(
                crate::generation::net::execute_outbound(outbound_workbench, running),
            );
            done_tx.send(completion).unwrap();
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        && std::time::Instant::now() < deadline =>
                {
                    thread::sleep(Duration::from_millis(10))
                }
                Err(error) => panic!("synthetic request not received: {error}"),
            }
        };
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let request = read_synthetic_request(&mut stream);
        assert!(
            request
                .to_ascii_lowercase()
                .contains("authorization: bearer synthetic-key-a")
        );
        match change {
            "unknown-create" | "unknown-switch" | "unknown-configure" | "unknown-rename" => {
                let root = host.root.as_ref().unwrap();
                let registry = root.join("buddies.v1");
                std::fs::rename(&registry, root.join("buddies-generation.saved")).unwrap();
                std::fs::create_dir(&registry).unwrap();
                let failed = match change {
                    "unknown-create" => {
                        let version = host.management_drafts.current().version + 1;
                        host.edit_management(version, ManagementDraftKind::BuddyCreate);
                        host.dispatch(ChatCommand::CreateBuddy {
                            label: "synthetic uncertain".into(),
                            persona: "synthetic persona".into(),
                            expected_management_draft_version: version,
                        })
                    }
                    "unknown-switch" => host.dispatch(ChatCommand::SwitchBuddy {
                        id: uncertain_target.clone().unwrap(),
                    }),
                    "unknown-rename" => {
                        let version = host.management_drafts.current().version + 1;
                        host.edit_management(version, ManagementDraftKind::BuddyRename);
                        host.dispatch(ChatCommand::RenameBuddy {
                            label: "synthetic renamed".into(),
                            expected_management_draft_version: version,
                        })
                    }
                    _ => host.dispatch(configure_command(
                        endpoint.clone(),
                        true,
                        Some("synthetic-key-b"),
                    )),
                };
                assert_eq!(
                    failed
                        .error
                        .as_ref()
                        .map(|error| error.disposition.as_str()),
                    Some("unknown")
                );
            }
            "configuration" => {
                let mut changed =
                    configure_command(endpoint.clone(), true, Some("synthetic-key-a"));
                if let ChatCommand::ConfigureModel { model, .. } = &mut changed {
                    *model = "synthetic-model-b".into();
                }
                assert!(host.dispatch(changed).error.is_none());
                assert!(
                    host.dispatch(configure_command(
                        endpoint.clone(),
                        true,
                        Some("synthetic-key-a")
                    ))
                    .error
                    .is_none()
                );
            }
            "key" => {
                assert!(
                    host.dispatch(configure_command(
                        endpoint.clone(),
                        true,
                        Some("synthetic-key-b")
                    ))
                    .error
                    .is_none()
                );
                assert!(
                    host.dispatch(configure_command(
                        endpoint.clone(),
                        true,
                        Some("synthetic-key-a")
                    ))
                    .error
                    .is_none()
                );
            }
            "buddy" => {
                let buddy_b = host.create_buddy("synthetic buddy b", "synthetic persona b");
                assert_ne!(buddy_a, buddy_b);
                assert!(
                    host.dispatch(configure_command(
                        endpoint.clone(),
                        true,
                        Some("synthetic-key-b")
                    ))
                    .error
                    .is_none()
                );
                assert!(matches!(
                    command(document, submit("old-binding-on-b", binding)).result,
                    GenerationIpcResult::Err {
                        code: "stale_binding",
                        ..
                    }
                ));
                assert!(!workbench.generation_preflight(&queued.task_id, queued.dispatch, true));
                host.switch_buddy(&buddy_a);
            }
            _ => unreachable!(),
        }
        let current = state(None, GenerationCommand::State);
        assert!(current.catalog_revision > authorized.catalog_revision);
        assert!(current.bindings.is_empty());
        assert!(matches!(
            command(document, submit("old-binding", binding)).result,
            GenerationIpcResult::Err {
                code: "stale_binding",
                ..
            }
        ));
        let skipped = tauri::async_runtime::block_on(crate::generation::net::execute_outbound(
            workbench.clone(),
            queued,
        ));
        assert!(skipped.not_started);
        workbench.generation_complete(skipped).unwrap();
        let body = r#"{"id":"synthetic-video","status":"completed"}"#;
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        )
        .unwrap();
        let completion = done_rx.recv_timeout(Duration::from_secs(10)).unwrap();
        outbound.join().unwrap();
        workbench.generation_complete(completion).unwrap();
        let current = state(None, GenerationCommand::State);
        let task = current
            .tasks
            .iter()
            .find(|task| task.id == task_id)
            .unwrap();
        assert_eq!(task.status, TaskStatus::Unknown);
        assert_eq!(task.code, Some("source_changed"));
        assert!(!task.result_available);
        assert!(matches!(
            command(
                document,
                GenerationCommand::AdoptResult {
                    context: context.clone(),
                    task_id,
                    expected_task_revision: task.revision,
                    natural_width: 1,
                    natural_height: 1,
                    position: Position { x: 0.0, y: 0.0 },
                }
            )
            .result,
            GenerationIpcResult::Err { .. }
        ));
        assert!(
            matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock)
        );
    }

    #[test]
    fn host_generation_configuration_aba_revokes_old_binding() {
        host_generation_source_regression("configuration");
    }
    #[test]
    fn host_generation_key_aba_revokes_old_binding() {
        host_generation_source_regression("key");
    }
    #[test]
    fn host_generation_buddy_aba_revokes_old_binding() {
        host_generation_source_regression("buddy");
    }

    #[test]
    fn host_generation_unknown_create_revokes_old_binding() {
        host_generation_source_regression("unknown-create");
    }
    #[test]
    fn host_generation_unknown_switch_revokes_old_binding() {
        host_generation_source_regression("unknown-switch");
    }
    #[test]
    fn host_generation_unknown_configure_revokes_old_binding() {
        host_generation_source_regression("unknown-configure");
    }
    #[test]
    fn host_generation_unknown_rename_revokes_old_binding() {
        host_generation_source_regression("unknown-rename");
    }

    impl Drop for TestHost {
        fn drop(&mut self) {
            self.worker.app.take();
            self.worker.buddy_storage.take();
            if let Some(mut animator) = self.worker.animator.take() {
                let _ = animator.stop();
            }
            if let Some(root) = self.root.take() {
                let _ = std::fs::remove_dir_all(root);
            }
        }
    }

    #[test]
    fn management_status_mailbox_survives_normal_queue_backpressure_and_rejects_reordering() {
        let mut host = TestHost::new();
        let mailbox = host.management_drafts.clone();
        let (sender, _receiver) = mpsc::sync_channel(1);
        let (reply, _receive) = mpsc::sync_channel(1);
        sender.try_send(Request::Snapshot(reply)).unwrap();
        let context = host.worker.active_context().unwrap();

        let accepted = update_management_draft_state(
            &mailbox,
            &sender,
            20,
            true,
            ManagementDraftKind::General,
            context.clone(),
        )
        .unwrap();
        assert_eq!(accepted.version, 20);
        assert!(accepted.dirty);
        assert_eq!(mailbox.current().version, 20);
        assert!(mailbox.current().dirty);

        let stale = update_management_draft_state(
            &mailbox,
            &sender,
            19,
            false,
            ManagementDraftKind::None,
            context.clone(),
        )
        .unwrap();
        assert_eq!(stale.version, 20);
        assert!(
            stale.dirty,
            "an older clean update must not clear newer edits"
        );
        assert!(
            update_management_draft_state(
                &mailbox,
                &sender,
                20,
                false,
                ManagementDraftKind::None,
                context.clone(),
            )
            .is_err()
        );
        assert!(
            update_management_draft_state(
                &mailbox,
                &sender,
                MAX_MANAGEMENT_DRAFT_VERSION + 1,
                true,
                ManagementDraftKind::General,
                context,
            )
            .is_err()
        );

        host.request_exit(ExitIntent::QuitApplication).unwrap();
        assert!(host.snapshot().management_draft.dirty);
        assert_eq!(host.snapshot().management_exit.unwrap().version, 20);
    }

    #[test]
    fn workbench_exit_gate_precedes_chat_and_management_draft_disposal() {
        let mut host = TestHost::new();
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "preserve chat draft"))
                .error
                .is_none()
        );
        host.edit_management(1, ManagementDraftKind::General);
        let workbench = host.workbench.clone();
        let dirty = workbench
            .apply(WorkbenchCommand::BeginEdit {
                expected_revision: 1,
            })
            .unwrap();

        assert!(host.request_exit(ExitIntent::QuitApplication).is_err());
        let blocked = workbench.view();
        assert!(blocked.dirty && blocked.exit_blocked);
        assert!(host.port.state.lock().unwrap().workbench_visible);
        assert!(
            host.port
                .state
                .lock()
                .unwrap()
                .effects
                .contains(&"focus:workbench".to_owned())
        );
        assert_eq!(host.snapshot().chat.draft, "preserve chat draft");
        assert!(host.management_drafts.current().dirty);
        assert!(host.snapshot().management_exit.is_none());

        let discarded = workbench
            .apply(WorkbenchCommand::Discard {
                expected_revision: blocked.revision,
            })
            .unwrap();
        assert!(!discarded.dirty);
        assert!(host.request_exit(ExitIntent::QuitApplication).is_ok());
        assert_eq!(host.snapshot().management_exit.unwrap().version, 1);
        assert!(host.management_drafts.current().dirty);
        assert_eq!(host.snapshot().chat.draft, "preserve chat draft");
        assert!(dirty.dirty);
    }

    #[test]
    fn management_edits_guard_hidden_window_exit_and_confirmation_is_version_bound() {
        let mut host = TestHost::new();
        host.edit_management(12, ManagementDraftKind::General);
        host.visibility("main", false).unwrap();
        assert!(!host.port.main_visible());

        host.request_exit(ExitIntent::QuitApplication).unwrap();
        let prompt = host.snapshot();
        assert!(
            host.port.main_visible(),
            "a hidden window must reopen for confirmation"
        );
        assert!(prompt.management_draft.dirty);
        assert_eq!(prompt.management_draft.version, 12);
        assert_eq!(
            prompt.management_exit.unwrap().intent,
            CloseIntent::QuitApplication
        );
        assert_eq!(host.worker.shutdown_code, None);

        let cancelled = host.cancel_management_exit(12, CloseIntent::QuitApplication);
        assert!(cancelled.error.is_none());
        assert!(host.snapshot().management_draft.dirty);
        assert!(host.snapshot().management_exit.is_none());
        assert_eq!(host.worker.shutdown_code, None);

        host.request_exit(ExitIntent::QuitApplication).unwrap();
        host.edit_management(13, ManagementDraftKind::General);
        let stale = host.confirm_management_exit(12, CloseIntent::QuitApplication);
        assert_eq!(
            stale.error.as_ref().map(|error| error.code.as_str()),
            Some("management_confirmation_stale")
        );
        assert!(host.snapshot().management_draft.dirty);
        assert_eq!(host.snapshot().management_exit.unwrap().version, 13);
        assert_eq!(host.worker.shutdown_code, None);

        let confirmed = host.confirm_management_exit(13, CloseIntent::QuitApplication);
        assert!(confirmed.error.is_none());
        assert!(!host.snapshot().management_draft.dirty);
        assert_eq!(host.snapshot().management_discarded_version, Some(13));
        assert_eq!(host.worker.shutdown_code, Some(0));
    }

    #[test]
    fn ui_close_chat_uses_management_confirmation_without_clearing_drafts() {
        let mut host = TestHost::new();
        host.edit_management(3, ManagementDraftKind::General);
        let result = host.close();
        assert!(result.error.is_none());
        assert_eq!(
            result.snapshot.unwrap().management_exit.unwrap().intent,
            CloseIntent::CloseChat
        );

        host.request_exit(ExitIntent::QuitApplication).unwrap();
        let stale_intent = host.confirm_management_exit(3, CloseIntent::CloseChat);
        assert_eq!(
            stale_intent.error.as_ref().map(|error| error.code.as_str()),
            Some("management_confirmation_stale")
        );
        assert_eq!(
            host.snapshot().management_exit.unwrap().intent,
            CloseIntent::QuitApplication
        );

        let cancelled = host.cancel_management_exit(3, CloseIntent::QuitApplication);
        assert!(cancelled.error.is_none());
        assert!(host.snapshot().management_draft.dirty);
        assert!(host.port.main_visible());
        assert_eq!(host.worker.shutdown_code, None);
    }

    fn chat_app() -> ChatApplication {
        let mut app = ChatApplication::new(1).unwrap();
        app.dispatch(Action::Open(PanelKind::Chat), 0).unwrap();
        app
    }

    fn assistant_text(snapshot: &Snapshot) -> Option<&str> {
        snapshot
            .chat
            .messages
            .iter()
            .find(|message| message.role == "assistant")
            .map(|message| message.text.as_str())
    }

    #[test]
    fn command_budget_and_queue_are_bounded() {
        assert!(dispatch_source_allowed("main"));
        assert!(!dispatch_source_allowed("pet"));
        assert!(!command_over_budget(&guarded_draft(&empty_snapshot(), "x")));
        assert!(command_over_budget(&guarded_draft(
            &empty_snapshot(),
            "x".repeat(MAX_COMMAND_BYTES)
        )));
        assert!(validate_mask(256, 256, MAX_HIT_CELLS).is_ok());
        assert!(validate_mask(257, 1, 257).is_err());
        assert!(validate_mask(4, 4, 15).is_err());
        let (sender, _receiver) = mpsc::sync_channel(1);
        sender.try_send(Request::TogglePause).unwrap();
        assert!(sender.try_send(Request::TogglePause).is_err());
    }

    #[test]
    fn rejected_snapshot_has_no_data_and_uses_the_standard_envelope() {
        let actual = snapshot_response("pet", project(&chat_app()));
        let json = serde_json::to_value(actual).unwrap();
        assert!(json["snapshot"].is_null());
        assert_eq!(json["error"]["code"], "command_source");
        assert!(json.get("revision").is_none());

        let accepted = snapshot_response("main", project(&chat_app()));
        let json = serde_json::to_value(accepted).unwrap();
        assert!(json["snapshot"].is_object());
        assert_eq!(json["snapshot"]["activeSessionId"], "session-1");
        assert_eq!(json["snapshot"]["sessionsRevision"], 1);
        assert_eq!(json["snapshot"]["sessions"][0]["id"], "session-1");
        assert!(json["snapshot"]["sessions"][0].get("draft").is_none());
        assert!(json["error"].is_null());
    }

    #[test]
    fn snapshot_event_serializes_only_a_revision_invalidation() {
        assert_eq!(
            serde_json::to_value(SnapshotInvalidation { revision: 19 }).unwrap(),
            serde_json::json!({ "revision": 19 })
        );
    }

    #[test]
    fn snapshot_notifications_are_revision_only_and_reads_use_the_calling_window() {
        let mut snapshot = project(&chat_app());
        snapshot.presentation_revision = snapshot.revision + 20;
        snapshot.chat.messages = (0..5)
            .map(|index| MessageView {
                role: "user".into(),
                text: format!("synthetic message {index}"),
            })
            .collect();
        snapshot.memories.push(MemoryView {
            id: "secret-memory".into(),
            revision: 1,
            text: "synthetic memory body".into(),
        });

        assert_eq!(
            serde_json::to_value(SnapshotInvalidation {
                revision: snapshot.revision
            })
            .unwrap(),
            serde_json::json!({"revision": snapshot.revision})
        );
        assert!(snapshot_view_allowed("main"));
        assert!(snapshot_view_allowed("bubble"));
        assert!(snapshot_view_allowed("menu"));
        assert!(!snapshot_view_allowed("workbench"));
        assert!(!snapshot_view_allowed("pet"));

        let bubble = serde_json::to_value(SnapshotEnvelope::Bubble(BubbleSnapshotResult {
            snapshot: Some(bubble_view(&snapshot)),
            error: None,
        }))
        .unwrap();
        assert_eq!(
            bubble["snapshot"]["chat"]["recentMessages"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
        assert_eq!(bubble["snapshot"]["chat"]["totalMessages"], 5);
        assert_eq!(bubble["snapshot"]["revision"], snapshot.revision);
        assert_eq!(
            bubble["snapshot"]["presentationRevision"],
            snapshot.presentation_revision
        );
        assert!(bubble["snapshot"].get("memories").is_none());
        assert!(
            bubble["snapshot"]["chat"]
                .get("synthetic memory body")
                .is_none()
        );

        let menu = serde_json::to_value(SnapshotEnvelope::Menu(MenuSnapshotResult {
            snapshot: Some(menu_view(&snapshot)),
            error: None,
        }))
        .unwrap();
        assert!(menu["snapshot"].get("chat").is_none());
        assert!(menu["snapshot"].get("memories").is_none());
        assert!(menu["snapshot"].get("modelSettings").is_none());
        assert_eq!(menu["snapshot"]["revision"], snapshot.revision);
        assert_eq!(
            menu["snapshot"]["presentationRevision"],
            snapshot.presentation_revision
        );
    }

    #[test]
    fn floating_window_permissions_are_checked_by_source_and_command() {
        assert!(dispatch_allowed("main", &ChatCommand::Revoke));
        assert!(dispatch_allowed(
            "bubble",
            &ChatCommand::SetDraft {
                text: "synthetic draft".into(),
                expected_session_id: "session-1".into(),
                expected_sessions_revision: 1,
            }
        ));
        assert!(dispatch_allowed(
            "bubble",
            &ChatCommand::Send {
                expected_session_id: "session-1".into(),
                expected_sessions_revision: 1,
            }
        ));
        assert!(!dispatch_allowed("bubble", &ChatCommand::Revoke));
        assert!(!dispatch_allowed(
            "menu",
            &ChatCommand::SetDraft {
                text: "synthetic draft".into(),
                expected_session_id: "session-1".into(),
                expected_sessions_revision: 1,
            }
        ));
        assert!(window_command_allowed("pet", "open_menu", None));
        assert!(window_command_allowed("menu", "open_bubble", None));
        assert!(window_command_allowed("bubble", "show_main", Some("chat")));
        assert!(!window_command_allowed(
            "bubble",
            "show_main",
            Some("diagnostics")
        ));
        assert!(!window_command_allowed("bubble", "quit", None));
        assert!(material_command_allowed(
            "menu",
            &MaterialCommand::Play {
                action_id: "idle".into(),
                expected_resource_generation: 1,
                expected_playback_generation: 1,
            }
        ));
        assert!(!material_command_allowed(
            "menu",
            &MaterialCommand::Stop {
                expected_resource_generation: 1,
                expected_playback_generation: 1,
            }
        ));
    }

    #[test]
    fn theme_is_main_write_only_and_workbench_read_only() {
        assert!(prototype_theme_allowed("main"));
        assert!(!prototype_theme_allowed("workbench"));
        assert!(!prototype_theme_allowed("bubble"));
        for label in ["main", "pet", "bubble", "menu", "workbench"] {
            assert!(prototype_theme_read_allowed(label));
        }
        assert!(!prototype_theme_read_allowed("unknown"));
        assert_eq!(
            PrototypeTheme::DEFAULT.validate().unwrap(),
            PrototypeTheme::DEFAULT
        );
        assert!(
            PrototypeTheme {
                hue: 360,
                ..PrototypeTheme::DEFAULT
            }
            .validate()
            .is_err()
        );
        assert!(
            PrototypeTheme {
                chroma: f64::NAN,
                ..PrototypeTheme::DEFAULT
            }
            .validate()
            .is_err()
        );
        assert_eq!(
            PROTOTYPE_THEME_TARGETS,
            ["pet", "bubble", "menu", "workbench"]
        );
    }

    #[test]
    fn theme_cache_retains_report_before_failed_delivery() {
        let cache = ThemeCache::default();
        let custom = PrototypeTheme {
            hue: 210,
            ..PrototypeTheme::DEFAULT
        };

        let result = cache.report(custom, || Err("delivery failed"));

        assert!(matches!(
            result,
            Err(ThemeReportError::Emit("delivery failed"))
        ));
        assert_eq!(cache.current(), custom);
    }

    #[test]
    fn theme_cache_rejects_reports_after_revocation_snapshot() {
        let cache = ThemeCache::default();
        let custom = PrototypeTheme {
            hue: 210,
            ..PrototypeTheme::DEFAULT
        };
        cache.set_revoked(true);

        assert!(matches!(
            cache.report(custom, || Ok::<(), ()>(())),
            Err(ThemeReportError::Revoked)
        ));
        assert_eq!(cache.current(), PrototypeTheme::DEFAULT);
    }

    #[test]
    fn theme_cache_serializes_report_before_revoke() {
        let cache = ThemeCache::default();
        let custom = PrototypeTheme {
            hue: 210,
            ..PrototypeTheme::DEFAULT
        };
        let (report_entered, report_wait) = mpsc::sync_channel(0);
        let (release_report, report_release) = mpsc::sync_channel(0);
        let reporting_cache = cache.clone();
        let report = thread::spawn(move || {
            reporting_cache.report(custom, || {
                report_entered.send(()).unwrap();
                report_release.recv().unwrap();
                Ok::<(), ()>(())
            })
        });
        report_wait.recv().unwrap();

        let (revoke_started, revoke_wait) = mpsc::sync_channel(0);
        let revoking_cache = cache.clone();
        let revoke = thread::spawn(move || {
            revoke_started.send(()).unwrap();
            revoking_cache.revoke(|| Ok::<(), ()>(()))
        });
        revoke_wait.recv().unwrap();
        release_report.send(()).unwrap();

        assert!(report.join().unwrap().is_ok());
        assert!(revoke.join().unwrap().is_ok());
        assert_eq!(cache.current(), PrototypeTheme::DEFAULT);
        assert!(matches!(
            cache.report(custom, || Ok::<(), ()>(())),
            Err(ThemeReportError::Revoked)
        ));
    }

    #[test]
    fn failed_notification_does_not_skip_other_targets() {
        let mut delivered = Vec::new();
        let succeeded = deliver_all(PROTOTYPE_THEME_TARGETS, |label| {
            delivered.push(label);
            label != "bubble"
        });

        assert!(!succeeded);
        assert_eq!(delivered, PROTOTYPE_THEME_TARGETS);
    }

    #[test]
    fn bubble_rebuilds_chat_without_showing_main_and_sends_through_guarded_dispatch() {
        let mut host = TestHost::new();
        let initial = host.snapshot();
        assert!(host.close().error.is_none());
        host.visibility("main", false).unwrap();
        assert_eq!(host.chat_visibility(), PanelVisibility::Closed);
        assert!(!host.port.main_visible());

        host.prepare_chat_panel().unwrap();
        assert_eq!(host.chat_visibility(), PanelVisibility::Visible);
        assert_eq!(host.snapshot().active_session_id, initial.active_session_id);
        assert_eq!(
            host.snapshot().chat_draft.revision,
            initial.chat_draft.revision
        );
        assert!(!host.port.main_visible());

        let draft = guarded_draft(&host.snapshot(), "synthetic bubble message");
        assert!(host.dispatch_from_bubble(draft).error.is_none());
        let sent = host.dispatch_from_bubble(guarded_send(&host.snapshot()));
        assert!(sent.error.is_none());
        assert!(sent.snapshot.unwrap().chat.messages.iter().any(|message| {
            message.role == "user" && message.text == "synthetic bubble message"
        }));
        assert!(!host.port.main_visible());
    }

    #[test]
    fn bubble_send_rejects_pending_close_and_stale_context_before_rebuilding() {
        let mut pending = TestHost::new();
        assert!(
            pending
                .dispatch(guarded_draft(
                    &pending.snapshot(),
                    "synthetic pending draft"
                ))
                .error
                .is_none()
        );
        assert!(pending.close().snapshot.unwrap().close_confirmation);
        let before = pending.snapshot();
        let reply = pending.dispatch_from_bubble(guarded_send(&before));
        assert_eq!(
            reply.error.as_ref().unwrap().code,
            "close_confirmation_pending"
        );
        assert_eq!(
            pending.snapshot().active_session_id,
            before.active_session_id
        );
        assert_eq!(
            pending.snapshot().chat_draft.revision,
            before.chat_draft.revision
        );

        let mut stale = TestHost::new();
        assert!(stale.close().error.is_none());
        stale.visibility("main", false).unwrap();
        let context = BuddyContext {
            expected_buddy_id: "stale-buddy".into(),
            expected_buddies_revision: 1,
        };
        let (reply, receive) = mpsc::sync_channel(1);
        stale.worker.handle(Request::BubbleDispatch(
            guarded_send(&stale.snapshot()),
            context,
            reply,
        ));
        let result = receive.recv().unwrap();
        assert_eq!(result.error.unwrap().code, "buddy_context_stale");
        assert_eq!(stale.chat_visibility(), PanelVisibility::Closed);
        assert!(!stale.port.main_visible());
    }

    #[test]
    fn revocation_publishes_and_caches_the_default_theme() {
        let mut host = TestHost::new();
        assert!(host.dispatch(ChatCommand::Revoke).error.is_none());
        assert_eq!(host.port.themes(), vec![PrototypeTheme::DEFAULT]);
    }

    #[test]
    fn offline_chat_dispatch_close_cancel_and_revoke_use_application_contract() {
        let mut app = chat_app();
        app.dispatch(Action::SetDraft("hello offline".into()), 1)
            .unwrap();
        app.dispatch(Action::Send, 2).unwrap();
        let sent = app.snapshot();
        assert_eq!(sent.mode, "offline");
        assert!(
            sent.chat
                .messages
                .iter()
                .any(|message| message.role.as_str() == "user" && message.text == "hello offline")
        );

        app.dispatch(Action::SetDraft("keep me".into()), 3).unwrap();
        app.dispatch(Action::Close(PanelKind::Chat), 4).unwrap();
        assert!(project(&app).close_confirmation);
        app.dispatch(
            Action::ConfirmClose {
                panel: PanelKind::Chat,
                discard: false,
            },
            5,
        )
        .unwrap();
        assert_eq!(app.snapshot().chat.draft, "keep me");
        app.dispatch(Action::Close(PanelKind::Chat), 6).unwrap();
        app.dispatch(
            Action::ConfirmClose {
                panel: PanelKind::Chat,
                discard: true,
            },
            7,
        )
        .unwrap();
        app.dispatch(Action::Revoke, 8).unwrap();
        assert!(app.snapshot().revoked);
    }

    #[test]
    fn animator_pause_resume_is_deterministic() {
        let (mut animator, player) = create_animator();
        animator.request_action("idle").unwrap();
        animator.advance(200).unwrap();
        assert_eq!(player.0.lock().unwrap().elapsed_ms, 200);
        animator.pause().unwrap();
        animator.advance(0).unwrap();
        assert_eq!(player.0.lock().unwrap().elapsed_ms, 200);
        animator.resume().unwrap();
        animator.advance(200).unwrap();
        assert_eq!(player.0.lock().unwrap().elapsed_ms, 400);
    }

    #[test]
    fn frame_presentation_sequence_advances_with_authoritative_builtin_frames() {
        let mut host = TestHost::new();
        host.worker
            .tick(true, material_descriptor().frame_duration_ms);
        let first = host.worker.last_frame.clone().unwrap();
        assert_eq!(first.source, "builtin");
        assert_eq!(first.clip_id.as_deref(), Some("idle-four-frame"));
        assert_eq!(
            (first.width, first.height, first.frame_index),
            (320, 320, Some(1))
        );
        host.worker
            .tick(true, material_descriptor().frame_duration_ms);
        let second = host.worker.last_frame.clone().unwrap();
        assert_eq!(second.frame_index, Some(2));
        assert!(second.presentation_sequence > first.presentation_sequence);
    }

    #[test]
    fn host_close_without_draft_reopens_and_sends() {
        let mut host = TestHost::new();
        let close = host.close();
        assert!(close.error.is_none());
        assert!(!host.snapshot().close_confirmation);
        assert_eq!(host.chat_visibility(), PanelVisibility::Closed);
        assert!(!host.port.main_visible());

        host.visibility("main", true).unwrap();
        assert!(host.port.main_visible());
        assert_eq!(host.chat_visibility(), PanelVisibility::Visible);

        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "after reopen"))
                .error
                .is_none()
        );
        let send = host.dispatch(guarded_send(&host.snapshot()));
        assert!(send.error.is_none());
        let snapshot = host.snapshot();
        assert_eq!(snapshot.chat.draft, "");
        assert!(
            snapshot
                .chat
                .messages
                .iter()
                .any(|message| message.role == "user" && message.text == "after reopen")
        );
        let reply = assistant_text(&snapshot).expect("offline reply exists");
        assert!(!reply.trim().is_empty());
    }

    #[test]
    fn session_ipc_uses_directory_guards_and_keeps_archived_sessions_read_only() {
        let mut host = TestHost::new_volatile();
        let initial = host.snapshot();
        let created = host.dispatch(ChatCommand::NewSession {
            expected_session_id: initial.active_session_id.clone().unwrap(),
            expected_sessions_revision: initial.sessions_revision,
        });
        assert!(created.error.is_none());
        let current = host.snapshot();
        assert_eq!(current.active_session_id.as_deref(), Some("session-2"));
        assert_eq!(current.sessions_revision, initial.sessions_revision + 1);

        let stale = host.dispatch(ChatCommand::SetDraft {
            text: "stale draft".into(),
            expected_session_id: initial.active_session_id.unwrap(),
            expected_sessions_revision: initial.sessions_revision,
        });
        assert_eq!(stale.error.unwrap().code, "stale_session_command");
        assert_eq!(host.snapshot().chat.draft, "");

        let archived = host.dispatch(ChatCommand::ArchiveSession {
            id: String::from("session-2"),
            expected_session_id: String::from("session-2"),
            expected_sessions_revision: current.sessions_revision,
        });
        assert!(archived.error.is_none());
        let archived = host.snapshot();
        assert!(archived.sessions[1].archived);
        let send = host.dispatch(ChatCommand::Send {
            expected_session_id: String::from("session-2"),
            expected_sessions_revision: archived.sessions_revision,
        });
        assert_eq!(send.error.unwrap().code, "session_archived");
    }

    #[test]
    fn hidden_tray_quit_binds_all_chat_and_management_drafts_until_final_confirmation() {
        let mut host = TestHost::new_volatile();
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "session A draft"))
                .error
                .is_none()
        );
        let first = host.snapshot();
        assert!(
            host.dispatch(ChatCommand::NewSession {
                expected_session_id: first.active_session_id.unwrap(),
                expected_sessions_revision: first.sessions_revision,
            })
            .error
            .is_none()
        );
        assert_eq!(
            host.snapshot().active_session_id.as_deref(),
            Some("session-2")
        );
        host.edit_management(7, ManagementDraftKind::General);
        host.visibility("main", false).unwrap();
        assert!(!host.port.main_visible());

        host.exit.submit(ExitIntent::QuitApplication);
        let tray_request = host
            .exit
            .take()
            .expect("tray quit is in the production mailbox");
        host.worker.handle_exit(tray_request).unwrap();
        assert!(host.port.main_visible());
        assert_eq!(host.snapshot().management_exit.unwrap().version, 7);
        assert!(!host.snapshot().close_confirmation);

        let management = host.confirm_management_exit(7, CloseIntent::QuitApplication);
        assert!(management.error.is_none());
        let chat_prompt = host.snapshot();
        assert!(chat_prompt.close_confirmation);
        assert_eq!(chat_prompt.close_intent, Some(CloseIntent::QuitApplication));
        assert!(chat_prompt.management_draft.dirty);
        assert_eq!(host.worker.shutdown_code, None);

        let cancel = host.confirm(false);
        assert!(cancel.error.is_none());
        assert!(!host.worker.should_shutdown());
        assert!(host.snapshot().management_draft.dirty);
        let current = host.snapshot();
        assert!(
            host.dispatch(ChatCommand::SwitchSession {
                id: String::from("session-1"),
                expected_session_id: current.active_session_id.unwrap(),
                expected_sessions_revision: current.sessions_revision,
            })
            .error
            .is_none()
        );
        assert_eq!(host.snapshot().chat.draft, "session A draft");
        let current = host.snapshot();
        assert!(
            host.dispatch(ChatCommand::SwitchSession {
                id: String::from("session-2"),
                expected_session_id: current.active_session_id.unwrap(),
                expected_sessions_revision: current.sessions_revision,
            })
            .error
            .is_none()
        );
        assert_eq!(host.snapshot().chat.draft, "");

        host.exit.submit(ExitIntent::QuitApplication);
        host.worker
            .handle_exit(host.exit.take().expect("second tray quit"))
            .unwrap();
        assert_eq!(host.snapshot().management_exit.unwrap().version, 7);
        assert!(
            host.confirm_management_exit(7, CloseIntent::QuitApplication)
                .error
                .is_none()
        );
        assert!(host.snapshot().close_confirmation);
        assert!(host.snapshot().management_draft.dirty);
        let confirmed = host.confirm(true);
        assert!(confirmed.error.is_none());
        assert!(host.worker.should_shutdown());
        assert!(!host.management_drafts.current().dirty);
        assert_eq!(host.management_drafts.current().discarded_version, Some(7));
        assert!(
            !host
                .worker
                .app
                .as_ref()
                .unwrap()
                .has_unsubmitted_chat_drafts()
        );
    }

    #[test]
    fn chat_edit_invalidates_a_pending_quit_confirmation_and_preserves_other_sessions() {
        let mut host = TestHost::new_volatile();
        host.dispatch(guarded_draft(&host.snapshot(), "inactive draft"));
        let first = host.snapshot();
        host.dispatch(ChatCommand::NewSession {
            expected_session_id: first.active_session_id.unwrap(),
            expected_sessions_revision: first.sessions_revision,
        });
        host.request_exit(ExitIntent::QuitApplication).unwrap();
        assert!(host.snapshot().close_confirmation);

        let (sender, receiver) = mpsc::sync_channel(1);
        let (edit_reply, edit_result) = mpsc::sync_channel(1);
        let current = host.snapshot();
        let context = host.worker.active_context().unwrap();
        sender
            .try_send(Request::Dispatch(
                ChatCommand::SetDraft {
                    text: String::from("accepted edit after prompt"),
                    expected_session_id: current.active_session_id.unwrap(),
                    expected_sessions_revision: current.sessions_revision,
                },
                context.clone(),
                edit_reply,
            ))
            .unwrap();
        let (confirmation, confirm_result) = mpsc::sync_channel(1);
        handle_close_with_exit_mailbox(
            &mut host.worker,
            CloseRequest::ConfirmClose {
                discard: true,
                expected_intent: Some(CloseIntent::QuitApplication),
                context,
                reply: confirmation,
            },
            &host.exit,
            &receiver,
        );
        assert!(edit_result.recv().unwrap().error.is_none());
        assert_eq!(
            confirm_result.recv().unwrap().error.unwrap().code,
            "confirm_stale"
        );
        assert!(!host.worker.should_shutdown());
        assert_eq!(host.snapshot().chat.draft, "accepted edit after prompt");
        let current = host.snapshot();
        assert!(
            host.dispatch(ChatCommand::SwitchSession {
                id: String::from("session-1"),
                expected_session_id: current.active_session_id.unwrap(),
                expected_sessions_revision: current.sessions_revision,
            })
            .error
            .is_none()
        );
        assert_eq!(host.snapshot().chat.draft, "inactive draft");
    }

    #[test]
    fn close_chat_keeps_drafts_owned_by_other_sessions() {
        let mut host = TestHost::new_volatile();
        host.dispatch(guarded_draft(&host.snapshot(), "preserved inactive draft"));
        let first = host.snapshot();
        assert!(
            host.dispatch(ChatCommand::NewSession {
                expected_session_id: first.active_session_id.unwrap(),
                expected_sessions_revision: first.sessions_revision,
            })
            .error
            .is_none()
        );
        let close = host.close();
        assert!(close.error.is_none());
        assert_eq!(host.chat_visibility(), PanelVisibility::Closed);

        host.visibility("main", true).unwrap();
        let current = host.snapshot();
        assert!(
            host.dispatch(ChatCommand::SwitchSession {
                id: String::from("session-1"),
                expected_session_id: current.active_session_id.unwrap(),
                expected_sessions_revision: current.sessions_revision,
            })
            .error
            .is_none()
        );
        assert_eq!(host.snapshot().chat.draft, "preserved inactive draft");
    }

    #[test]
    fn confirmed_chat_close_projects_a_versioned_discard_receipt_on_reopen_and_reread() {
        let mut host = TestHost::new_volatile();
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "discard me"))
                .error
                .is_none()
        );
        let close = host.close();
        assert!(close.error.is_none());
        assert!(host.snapshot().close_confirmation);
        let active = host.snapshot().active_session_id.expect("active session");

        let confirmed = host.confirm(true);
        assert!(confirmed.error.is_none());
        let discarded = host.snapshot();
        assert_eq!(discarded.chat.draft, "");
        let receipt = discarded
            .chat_draft
            .discard
            .as_ref()
            .expect("confirmed chat close emits an authoritative receipt");
        assert_eq!(receipt.revision, discarded.chat_draft.revision);
        assert_eq!(receipt.session_ids, vec![active.clone()]);
        let entry = discarded
            .chat_draft
            .sessions
            .iter()
            .find(|session| session.id == active)
            .expect("discarded session has a body-free watermark");
        assert_eq!(entry.revision, receipt.revision);
        assert_eq!(entry.discarded_revision, Some(receipt.revision));
        assert!(!host.port.main_visible());

        // 隐藏重开并走生产快照读取：普通重读不得伪造新回执或再清其他会话。
        host.visibility("main", true).unwrap();
        let reread = host.read_snapshot();
        let reread = reread.snapshot.expect("snapshot envelope");
        assert_eq!(reread.chat.draft, "");
        let reread_receipt = reread
            .chat_draft
            .discard
            .as_ref()
            .expect("receipt survives a status re-read");
        assert_eq!(reread_receipt.revision, receipt.revision);
        assert_eq!(reread_receipt.session_ids, vec![active.clone()]);
        assert_eq!(reread.chat_draft.revision, discarded.chat_draft.revision);
        let reread_entry = reread
            .chat_draft
            .sessions
            .iter()
            .find(|session| session.id == active)
            .expect("reread keeps the same per-session watermark");
        assert_eq!(reread_entry.revision, receipt.revision);
        assert_eq!(reread_entry.discarded_revision, Some(receipt.revision));

        // 取消后的普通关闭确认不会产生新回执。
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "kept"))
                .error
                .is_none()
        );
        let keep = host.close();
        assert!(keep.error.is_none());
        let cancelled = host.confirm(false);
        assert!(cancelled.error.is_none());
        assert_eq!(host.snapshot().chat.draft, "kept");
        assert_eq!(
            host.snapshot()
                .chat_draft
                .discard
                .as_ref()
                .map(|receipt| receipt.revision),
            Some(reread_receipt.revision),
            "an ordinary edit/cancel keeps the old receipt historical, never a new discard"
        );

        // 新会话编辑只推进自己的会话修订和全局修订，A 的丢弃水位仍可读。
        let before_new = host.snapshot();
        assert!(
            host.dispatch(ChatCommand::NewSession {
                expected_session_id: before_new.active_session_id.unwrap(),
                expected_sessions_revision: before_new.sessions_revision,
            })
            .error
            .is_none()
        );
        let new_session = host.snapshot().active_session_id.expect("new session");
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "B newer draft"))
                .error
                .is_none()
        );
        let after_new = host.snapshot();
        let a_entry = after_new
            .chat_draft
            .sessions
            .iter()
            .find(|session| session.id == active)
            .expect("A keeps its per-session entry");
        assert_eq!(
            a_entry.discarded_revision,
            Some(reread_receipt.revision),
            "an edit of B must not invalidate A's discard watermark"
        );
        let b_entry = after_new
            .chat_draft
            .sessions
            .iter()
            .find(|session| session.id == new_session)
            .expect("B has its own entry");
        assert_eq!(b_entry.discarded_revision, None);
        assert!(b_entry.revision >= after_new.chat_draft.revision);
        assert!(after_new.chat_draft.revision > reread_receipt.revision);
    }

    #[test]
    fn hidden_reopen_keeps_the_draft_without_faking_a_discard_receipt() {
        let mut host = TestHost::new_volatile();
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "hidden keeps me"))
                .error
                .is_none()
        );
        host.visibility("main", false).unwrap();
        assert!(host.snapshot().chat.draft.is_empty());
        assert!(host.snapshot().chat_draft.discard.is_none());
        host.visibility("main", true).unwrap();
        assert_eq!(host.snapshot().chat.draft, "hidden keeps me");
        assert!(host.snapshot().chat_draft.discard.is_none());
    }

    #[test]
    fn candidate_publish_failure_keeps_unknown_disposition_and_evidence() {
        let mut host = TestHost::new();
        let before = host.snapshot();
        let root = host.root.clone().unwrap();
        let registry = root.join("buddies.v1");
        std::fs::rename(&registry, root.join("buddies.saved")).unwrap();
        std::fs::create_dir(&registry).unwrap();
        host.edit_management(1, ManagementDraftKind::BuddyCreate);
        let result = host.dispatch(ChatCommand::CreateBuddy {
            label: "synthetic failed creation".into(),
            persona: "synthetic candidate persona".into(),
            expected_management_draft_version: 1,
        });
        assert!(root.join("buddies.create-candidate").is_file());
        assert!(root.join("buddies.pending").is_file());
        assert_eq!(result.error.unwrap().disposition, "unknown");
        assert_eq!(host.snapshot().active_buddy_id, before.active_buddy_id);
        assert!(
            host.worker
                .buddy_storage
                .as_ref()
                .unwrap()
                .registry_is_unknown()
        );
    }

    #[test]
    fn stale_quit_context_is_rejected_before_associating_exit() {
        for same_buddy in [false, true] {
            let mut host = TestHost::new();
            let previous = host.worker.active_context().unwrap();
            host.exit
                .submit_with_context(ExitIntent::QuitApplication, Some(previous));
            let request = host.exit.take().unwrap();
            if same_buddy {
                let configured = host.dispatch(configure_command(
                    "http://127.0.0.1:9/v1/chat/completions".into(),
                    false,
                    Some(""),
                ));
                assert!(configured.error.is_none());
            } else {
                host.create_buddy("synthetic second", "synthetic second persona");
            }
            let selected = host.snapshot().active_buddy_id;
            assert!(host.worker.handle_exit(request).is_err());
            assert!(!host.worker.should_shutdown());
            assert!(host.worker.pending_exit.is_none());
            assert_eq!(host.snapshot().active_buddy_id, selected);
            assert!(host.port.is_visible("main").unwrap());
            host.request_exit(ExitIntent::QuitApplication).unwrap();
            assert!(host.worker.should_shutdown());
        }
    }

    #[test]
    fn stale_quit_after_close_chat_releases_any_legacy_workbench_exit_lock() {
        let mut host = TestHost::new();
        host.dispatch(guarded_draft(&host.snapshot(), "keep pending close"));
        host.request_exit(ExitIntent::CloseChat).unwrap();
        assert_eq!(
            host.worker
                .pending_exit
                .as_ref()
                .map(|pending| pending.intent),
            Some(ExitIntent::CloseChat)
        );

        let stale = host.worker.active_context().unwrap();
        let token = host.exit.submit(ExitIntent::QuitApplication).id;
        host.workbench.gate_exit(token).unwrap();
        let mut stale = stale;
        stale.expected_buddies_revision += 1;
        host.exit
            .submit_with_context(ExitIntent::QuitApplication, Some(stale));
        let request = host.exit.take().unwrap();
        assert!(host.worker.handle_exit(request).is_err());
        assert!(host.workbench.final_exit_check().is_err());
        assert_eq!(
            host.worker
                .pending_exit
                .as_ref()
                .map(|pending| pending.intent),
            Some(ExitIntent::CloseChat)
        );
    }

    #[test]
    fn close_chat_rebinds_an_active_quit_gate_and_cancel_releases_it() {
        let mut host = TestHost::new();
        host.edit_management(1, ManagementDraftKind::General);
        host.request_exit(ExitIntent::QuitApplication).unwrap();
        let first_owner = host.worker.pending_exit.as_ref().unwrap().request_id;
        assert!(host.workbench.final_exit_check().is_ok());

        let request = host.exit.submit(ExitIntent::CloseChat);
        assert_eq!(request.intent, ExitIntent::CloseChat);
        host.worker.handle_exit(request).unwrap();
        let rebound_owner = host.worker.pending_exit.as_ref().unwrap().request_id;
        assert!(rebound_owner > first_owner);
        assert!(host.workbench.final_exit_check().is_ok());

        let cancelled = host.cancel_management_exit(1, CloseIntent::QuitApplication);
        assert!(cancelled.error.is_none());
        assert!(host.workbench.final_exit_check().is_err());
        let edited = host.workbench.apply(WorkbenchCommand::BeginEdit {
            expected_revision: 1,
        });
        assert!(edited.is_ok());
        assert_eq!(host.worker.shutdown_code, None);
    }

    #[test]
    fn workbench_edit_stays_blocked_after_quit_is_accepted() {
        let mut host = TestHost::new();
        host.request_exit(ExitIntent::QuitApplication).unwrap();
        assert!(host.worker.should_shutdown());
        assert!(host.workbench.final_exit_check().is_ok());
        assert!(
            host.workbench
                .apply(WorkbenchCommand::BeginEdit {
                    expected_revision: host.workbench.view().revision,
                })
                .is_err()
        );
    }

    #[test]
    fn pet_visibility_is_presentation_only_and_keeps_chat_state() {
        let mut host = TestHost::new();
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "retained draft"))
                .error
                .is_none()
        );
        let before = serde_json::to_value(host.snapshot()).unwrap();
        host.visibility("pet", false).unwrap();
        assert!(!host.port.is_visible("pet").unwrap());
        host.visibility("pet", true).unwrap();
        assert!(host.port.is_visible("pet").unwrap());
        assert_eq!(serde_json::to_value(host.snapshot()).unwrap(), before);
        let (reply, receive) = mpsc::sync_channel(1);
        host.worker.handle(Request::SetVisibility {
            label: "main",
            visible: false,
            context: None,
            reply,
        });
        assert!(receive.recv().unwrap().is_err());
        assert!(host.port.is_visible("main").unwrap());
    }

    #[test]
    fn whole_application_quit_projects_one_receipt_for_every_discarded_session() {
        let mut host = TestHost::new_volatile();
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "first draft"))
                .error
                .is_none()
        );
        let first = host.snapshot();
        assert!(
            host.dispatch(ChatCommand::NewSession {
                expected_session_id: first.active_session_id.unwrap(),
                expected_sessions_revision: first.sessions_revision,
            })
            .error
            .is_none()
        );
        assert!(
            host.dispatch(guarded_draft(&host.snapshot(), "second draft"))
                .error
                .is_none()
        );

        host.edit_management(3, ManagementDraftKind::General);
        host.request_exit(ExitIntent::QuitApplication).unwrap();
        assert!(
            host.confirm_management_exit(3, CloseIntent::QuitApplication)
                .error
                .is_none()
        );
        assert!(host.snapshot().close_confirmation);
        let confirmed = host.confirm(true);
        assert!(confirmed.error.is_none());
        assert!(host.worker.should_shutdown());

        let after = host.snapshot();
        let returned = confirmed
            .snapshot
            .expect("Quit returns its final projection");
        assert_eq!(returned.presentation_revision, after.presentation_revision);
        assert_eq!(returned.management_discarded_version, Some(3));
        assert_eq!(
            returned.chat_draft.discard.as_ref().unwrap().session_ids,
            after.chat_draft.discard.as_ref().unwrap().session_ids,
        );
        assert_eq!(after.chat.draft, "");
        let receipt = after
            .chat_draft
            .discard
            .expect("quit discard receipt reaches the host DTO");
        assert_eq!(receipt.revision, after.chat_draft.revision);
        assert_eq!(
            receipt.session_ids,
            vec![String::from("session-1"), String::from("session-2")]
        );
        assert!(
            !host
                .worker
                .app
                .as_ref()
                .unwrap()
                .has_unsubmitted_chat_drafts()
        );
    }

    #[test]
    fn host_retention_maintenance_runs_on_the_bounded_cadence() {
        let mut host = TestHost::new();
        let initial = host.snapshot().presentation_revision;
        host.worker.last_retention_maintenance = Instant::now() - RETENTION_MAINTENANCE_INTERVAL;
        host.worker.maintain_retention_if_due();
        let maintained = host.snapshot().presentation_revision;
        assert!(maintained > initial);

        host.worker.maintain_retention_if_due();
        assert_eq!(host.snapshot().presentation_revision, maintained);
    }

    #[test]
    fn management_exit_confirmation_blocks_session_ipc() {
        let mut host = TestHost::new_volatile();
        host.edit_management(9, ManagementDraftKind::General);
        host.request_exit(ExitIntent::QuitApplication).unwrap();
        let prompt = host.snapshot();
        assert_eq!(prompt.management_exit.unwrap().version, 9);

        let result = host.dispatch(ChatCommand::NewSession {
            expected_session_id: prompt.active_session_id.unwrap(),
            expected_sessions_revision: prompt.sessions_revision,
        });
        assert_eq!(result.error.unwrap().code, "close_confirmation_pending");
        assert_eq!(host.snapshot().sessions.len(), 1);
    }

    #[test]
    fn host_draft_close_cancel_keeps_draft_and_send() {
        let mut host = TestHost::new();
        host.dispatch(guarded_draft(&host.snapshot(), "keep me"));
        let close = host.close();
        assert!(close.error.is_none());
        assert!(host.snapshot().close_confirmation);
        assert_eq!(host.snapshot().chat.draft, "keep me");
        assert!(host.port.main_visible());

        let cancel = host.confirm(false);
        assert!(cancel.error.is_none());
        assert!(!host.snapshot().close_confirmation);
        assert_eq!(host.snapshot().chat.draft, "keep me");
        assert_eq!(host.chat_visibility(), PanelVisibility::Visible);

        let send = host.dispatch(guarded_send(&host.snapshot()));
        assert!(send.error.is_none());
        assert!(assistant_text(&host.snapshot()).is_some());
    }

    #[test]
    fn hidden_exit_cancel_restores_editor_and_sending() {
        let mut host = TestHost::new();
        host.dispatch(guarded_draft(&host.snapshot(), "hidden draft"));
        host.visibility("main", false).unwrap();
        assert!(!host.port.main_visible());
        assert_eq!(host.chat_visibility(), PanelVisibility::Hidden);

        host.request_exit(ExitIntent::QuitApplication).unwrap();
        // 隐藏时退出必须先恢复可操作确认入口与展示草稿，再产生关闭确认。
        assert!(host.port.main_visible());
        assert_eq!(host.chat_visibility(), PanelVisibility::Visible);
        assert_eq!(host.snapshot().chat.draft, "hidden draft");
        assert!(host.snapshot().close_confirmation);
        assert!(!host.worker.should_shutdown());

        let cancel = host.confirm(false);
        assert!(cancel.error.is_none());
        assert!(!host.worker.should_shutdown());
        assert!(!host.snapshot().close_confirmation);
        assert_eq!(host.snapshot().chat.draft, "hidden draft");
        assert!(host.port.main_visible());
        assert_eq!(host.chat_visibility(), PanelVisibility::Visible);

        let send = host.dispatch(guarded_send(&host.snapshot()));
        assert!(send.error.is_none());
        assert!(assistant_text(&host.snapshot()).is_some());
    }

    #[test]
    fn hidden_exit_confirm_quits_after_hiding() {
        let mut host = TestHost::new();
        host.dispatch(guarded_draft(&host.snapshot(), "discard on exit"));
        host.visibility("main", false).unwrap();
        host.request_exit(ExitIntent::QuitApplication).unwrap();
        assert!(host.snapshot().close_confirmation);
        assert!(host.port.main_visible());

        let confirm = host.confirm(true);
        assert!(confirm.error.is_none());
        assert!(host.worker.should_shutdown());
        assert!(!host.port.main_visible());
        assert_eq!(host.chat_visibility(), PanelVisibility::Closed);

        let code = host.worker.shutdown().expect("quit code");
        assert!(host.worker.animator.is_none(), "动画播放器必须先释放");
        assert!(host.worker.app.is_none(), "业务应用必须先释放");
        host.worker.request_event_loop_exit(code);
        assert_eq!(host.port.exit_code(), Some(0));
        assert_eq!(host.port.last_effect().as_deref(), Some("exit:0"));
        assert!(host.port.after_stop().is_empty());
    }

    #[test]
    fn closed_chat_exit_still_quits() {
        let mut host = TestHost::new();
        let close = host.close();
        assert!(close.error.is_none());
        assert_eq!(host.chat_visibility(), PanelVisibility::Closed);

        host.request_exit(ExitIntent::QuitApplication).unwrap();
        assert!(host.worker.should_shutdown());
        let code = host.worker.shutdown().expect("quit code");
        host.worker.request_event_loop_exit(code);
        assert_eq!(host.port.exit_code(), Some(0));
    }

    #[test]
    fn revoked_chat_exit_still_quits() {
        let mut host = TestHost::new();
        let revoked = host.dispatch(ChatCommand::Revoke);
        assert!(revoked.error.is_none());
        assert!(host.snapshot().revoked);
        assert_eq!(host.chat_visibility(), PanelVisibility::Closed);

        host.request_exit(ExitIntent::QuitApplication).unwrap();
        assert!(host.worker.should_shutdown());
        assert!(host.port.errors().is_empty());
        let code = host.worker.shutdown().expect("quit code");
        host.worker.request_event_loop_exit(code);
        assert_eq!(host.port.exit_code(), Some(0));
    }

    #[test]
    fn exit_survives_full_command_queue_with_confirmation() {
        let mut host = TestHost::new();
        let (sender, receiver) = mpsc::sync_channel::<Request>(QUEUE_CAPACITY);
        let mut replies = Vec::new();
        let context = host.worker.active_context().unwrap();
        for index in 0..QUEUE_CAPACITY {
            let (reply, receive) = mpsc::sync_channel(1);
            replies.push(receive);
            sender
                .try_send(Request::Dispatch(
                    guarded_draft(&host.snapshot(), format!("queued-draft-{index}")),
                    context.clone(),
                    reply,
                ))
                .expect("fill queue");
        }
        let (probe, _probe_receive) = mpsc::sync_channel(1);
        assert!(
            sender.try_send(Request::Snapshot(probe)).is_err(),
            "普通队列应已满"
        );

        // 退出走独立邮箱：普通队列满也不能丢失。
        host.exit.submit(ExitIntent::QuitApplication);
        assert!(host.exit.has_pending());

        // 复现宿主循环：先处理已受理命令，再从独立邮箱取退出请求。
        while let Ok(queued) = receiver.try_recv() {
            host.worker.handle(queued);
        }
        let request = host
            .exit
            .take()
            .expect("exit mailbox must keep the request");
        host.worker.handle_exit(request).unwrap();

        let snapshot = host.snapshot();
        assert_eq!(snapshot.chat.draft, "queued-draft-31");
        assert!(
            snapshot.close_confirmation,
            "队列中的最新草稿必须参与退出确认"
        );
        assert!(host.port.main_visible());
        assert!(!host.worker.should_shutdown());

        let confirm = host.confirm(true);
        assert!(confirm.error.is_none());
        assert!(host.worker.should_shutdown());
    }

    #[test]
    fn chat_confirmation_observes_queued_edit_without_exit_mailbox_request() {
        let mut host = TestHost::new();
        host.dispatch(guarded_draft(&host.snapshot(), "original synthetic draft"));
        assert!(host.close().error.is_none());
        assert!(host.snapshot().close_confirmation);
        assert!(!host.exit.has_pending());

        let (sender, receiver) = mpsc::sync_channel(QUEUE_CAPACITY);
        let (edited, edit_result) = mpsc::sync_channel(1);
        let context = host.worker.active_context().unwrap();
        sender
            .send(Request::Dispatch(
                guarded_draft(&host.snapshot(), "new accepted synthetic draft"),
                context.clone(),
                edited,
            ))
            .unwrap();
        let (reply, result) = mpsc::sync_channel(1);
        handle_close_with_exit_mailbox(
            &mut host.worker,
            CloseRequest::ConfirmClose {
                discard: true,
                expected_intent: Some(CloseIntent::CloseChat),
                context,
                reply,
            },
            &host.exit,
            &receiver,
        );
        assert!(edit_result.recv().unwrap().error.is_none());
        assert!(result.recv().unwrap().error.is_some());
        assert_eq!(host.snapshot().chat.draft, "new accepted synthetic draft");
        assert_eq!(host.chat_visibility(), PanelVisibility::Visible);
        assert!(host.port.main_visible());
        assert!(!host.worker.should_shutdown());
    }

    #[test]
    fn repeated_and_stale_confirmation_never_exits() {
        let mut host = TestHost::new();
        host.dispatch(guarded_draft(&host.snapshot(), "first"));
        host.request_exit(ExitIntent::CloseChat).unwrap();
        assert!(host.snapshot().close_confirmation);
        assert!(host.confirm(true).error.is_none(), "第一次确认应关闭聊天");
        assert_eq!(host.chat_visibility(), PanelVisibility::Closed);
        assert!(!host.worker.should_shutdown());

        let repeated = host.confirm(true);
        assert_eq!(
            repeated.error.as_ref().map(|failure| failure.code.as_str()),
            Some("no_pending_confirmation")
        );
        assert!(!host.worker.should_shutdown());

        let mut stale_host = TestHost::new();
        stale_host.dispatch(guarded_draft(&stale_host.snapshot(), "stale draft"));
        stale_host
            .request_exit(ExitIntent::QuitApplication)
            .unwrap();
        assert!(stale_host.snapshot().close_confirmation);
        // 确认签发后草稿又变化，核心关闭确认失效；陈旧确认不能当作退出同意。
        stale_host.dispatch(guarded_draft(&stale_host.snapshot(), "stale draft changed"));
        let stale = stale_host.confirm(true);
        assert_eq!(
            stale.error.as_ref().map(|failure| failure.code.as_str()),
            Some("confirm_stale")
        );
        assert!(!stale_host.worker.should_shutdown());
        assert_eq!(stale_host.snapshot().chat.draft, "stale draft changed");
        // 陈旧确认已使退出意图失效，稍后的重复确认不再退出。
        let repeated_stale = stale_host.confirm(true);
        assert!(repeated_stale.error.is_some());
        assert!(!stale_host.worker.should_shutdown());

        // 取消/陈旧后重新发起退出仍可工作。
        stale_host
            .request_exit(ExitIntent::QuitApplication)
            .unwrap();
        assert!(stale_host.snapshot().close_confirmation);
        assert!(stale_host.confirm(true).error.is_none());
        assert!(stale_host.worker.should_shutdown());
    }

    #[test]
    fn raising_close_intent_updates_presentation_revision_without_business_revision() {
        let mut host = TestHost::new();
        host.dispatch(guarded_draft(&host.snapshot(), "keep me"));
        host.request_exit(ExitIntent::CloseChat).unwrap();
        let close = host.snapshot();
        assert_eq!(close.close_intent, Some(CloseIntent::CloseChat));
        host.request_exit(ExitIntent::QuitApplication).unwrap();
        let quit = host.snapshot();
        assert_eq!(quit.revision, close.revision);
        assert!(quit.presentation_revision > close.presentation_revision);
        assert_eq!(quit.close_intent, Some(CloseIntent::QuitApplication));
        let cancel = host.confirm(false);
        assert!(cancel.error.is_none());
        assert_eq!(host.snapshot().close_intent, None);
        assert!(!host.worker.should_shutdown());
    }

    #[test]
    fn chat_close_confirmation_rejects_intent_drift_and_preserves_the_draft() {
        let mut host = TestHost::new();
        host.dispatch(guarded_draft(&host.snapshot(), "preserve chat draft"));
        assert!(host.close().error.is_none());
        assert!(host.snapshot().close_confirmation);
        assert_eq!(host.snapshot().close_intent, Some(CloseIntent::CloseChat));

        host.request_exit(ExitIntent::QuitApplication).unwrap();
        let stale = host.confirm_with_intent(true, None);
        assert_eq!(
            stale.error.as_ref().map(|error| error.code.as_str()),
            Some("close_confirmation_stale")
        );
        let prompt = host.snapshot();
        assert!(prompt.close_confirmation);
        assert_eq!(prompt.close_intent, Some(CloseIntent::QuitApplication));
        assert_eq!(prompt.chat.draft, "preserve chat draft");
        assert!(!host.worker.should_shutdown());

        let confirmed = host.confirm_with_intent(true, Some(CloseIntent::QuitApplication));
        assert!(confirmed.error.is_none());
        assert!(host.worker.should_shutdown());
        assert_eq!(host.snapshot().chat.draft, "");
    }

    #[test]
    fn snapshot_barrier_reads_prior_host_dispatch() {
        let mut host = TestHost::new();
        let (sender, receiver) = mpsc::sync_channel::<Request>(QUEUE_CAPACITY);
        let (draft_reply, draft_receive) = mpsc::sync_channel(1);
        let context = host.worker.active_context().unwrap();
        sender
            .try_send(Request::Dispatch(
                guarded_draft(&host.snapshot(), "barrier"),
                context,
                draft_reply,
            ))
            .unwrap();
        let (snapshot_reply, snapshot_receive) = mpsc::sync_channel(1);
        sender.try_send(Request::Snapshot(snapshot_reply)).unwrap();
        while let Ok(queued) = receiver.try_recv() {
            host.worker.handle(queued);
        }
        let draft_result = draft_receive.recv().unwrap();
        let snapshot_result = snapshot_receive.recv().unwrap();
        assert_eq!(
            draft_result
                .snapshot
                .as_ref()
                .map(|snapshot| snapshot.chat.draft.as_str()),
            Some("barrier")
        );
        let barrier = snapshot_result.snapshot.expect("snapshot reply");
        assert_eq!(barrier.chat.draft, "barrier");
        assert_eq!(barrier.revision, host.snapshot().revision);
        assert!(
            host.port
                .state
                .lock()
                .unwrap()
                .snapshots
                .iter()
                .any(|emitted| emitted.revision == barrier.revision)
        );
    }

    #[test]
    fn later_close_request_does_not_downgrade_pending_quit() {
        let mut host = TestHost::new();
        host.dispatch(guarded_draft(&host.snapshot(), "quit guard"));
        host.request_exit(ExitIntent::QuitApplication).unwrap();
        assert!(host.snapshot().close_confirmation);
        assert!(!host.worker.should_shutdown());

        // 后续原生关窗请求只能复用/提升意图，不能把已受理的退出降级为只关聊天。
        host.request_exit(ExitIntent::CloseChat).unwrap();
        assert!(host.snapshot().close_confirmation);
        assert!(!host.worker.should_shutdown());
        let confirm = host.confirm(true);
        assert!(confirm.error.is_none(), "确认不应因重复关闭而陈旧");
        assert!(host.worker.should_shutdown());
    }

    #[test]
    fn animation_advance_and_pause_failures_are_reported() {
        let mut host = TestHost::new();
        // 让播放器票据失效，迫使 Animator::advance 返回错误。
        host.worker.player.0.lock().unwrap().ticket = None;
        host.worker.tick(true, 16);
        let last_frame = host
            .port
            .state
            .lock()
            .unwrap()
            .frames
            .last()
            .cloned()
            .unwrap();
        assert!(last_frame.faulted);
        assert!(last_frame.paused);
        let advance_errors = host
            .port
            .errors()
            .iter()
            .filter(|error| error.as_str() == "animation_advance_failed")
            .count();
        assert_eq!(advance_errors, 1, "动画推进错误必须显式反馈一次");
        // 故障后停止继续推进，而不是每个 tick 重复吞错/刷错误。
        host.worker.tick(true, 16);
        assert_eq!(
            host.port
                .errors()
                .iter()
                .filter(|error| error.as_str() == "animation_advance_failed")
                .count(),
            1
        );
        assert!(host.worker.toggle_pause().is_err());
        assert!(
            host.port
                .errors()
                .iter()
                .any(|error| error == "animation_pause_failed")
        );
    }

    #[test]
    fn main_visibility_failures_are_reported_and_retryable() {
        let mut host = TestHost::new();
        host.dispatch(guarded_draft(&host.snapshot(), "retry draft"));
        host.port.state.lock().unwrap().fail_hide = true;
        assert!(host.visibility("main", false).is_err());
        assert!(host.port.main_visible(), "失败时不得假装已隐藏");
        assert!(
            host.port
                .errors()
                .iter()
                .any(|error| error == "window_hide_failed")
        );

        host.port.state.lock().unwrap().fail_hide = false;
        // 业务 Hide 已成功，重试只补物理隐藏即可。
        host.visibility("main", false).unwrap();
        assert!(!host.port.main_visible());

        host.port.state.lock().unwrap().fail_show = true;
        assert!(host.visibility("main", true).is_err());
        assert!(!host.port.main_visible());
        assert!(
            host.port
                .errors()
                .iter()
                .any(|error| error == "window_show_failed")
        );
        host.port.state.lock().unwrap().fail_show = false;
        host.visibility("main", true).unwrap();
        assert!(host.port.main_visible());
        assert_eq!(host.chat_visibility(), PanelVisibility::Visible);
        // 重新打开恢复展示缓存，草稿不因隐藏/失败重试而丢失。
        assert_eq!(host.snapshot().chat.draft, "retry draft");
    }

    #[test]
    fn worker_stops_after_release_and_requests_exit_last() {
        let state = Arc::new(Mutex::new(RecordingState {
            main_visible: true,
            pet_visible: true,
            ..RecordingState::default()
        }));
        let port = RecordingPort {
            state: state.clone(),
        };
        let latest = Arc::new(Mutex::new(Snapshot {
            revision: 0,
            active_buddy_id: Some("offline-companion".into()),
            buddies_revision: 1,
            buddies: vec![BuddyView {
                id: "offline-companion".into(),
                label: "离线验收伙伴".into(),
                profile_revision: 1,
                persona_revision: 1,
                model_revision: 1,
            }],
            active_buddy_persona: None,
            buddy_commit: None,
            active_session_id: Some("session-1".into()),
            sessions_revision: 1,
            session_isolation_allowed: false,
            sessions: vec![SessionView {
                id: "session-1".into(),
                label: "会话 1".into(),
                archived: false,
                status: "ready".into(),
            }],
            presentation_revision: 0,
            mode: "offline".to_owned(),
            revoked: false,
            chat: ChatView {
                draft: String::new(),
                messages: Vec::new(),
                status: "ready".to_owned(),
                failure: None,
            },
            close_confirmation: false,
            close_intent: None,
            management_draft: ManagementDraftView {
                version: 0,
                dirty: false,
                kind: ManagementDraftKind::None,
            },
            management_exit: None,
            management_discarded_version: None,
            chat_draft: ChatDraftView {
                revision: 1,
                discard: None,
                sessions: Vec::new(),
            },
            active_preset: "offline-echo".into(),
            external_transmission_allowed: false,
            presets: Vec::new(),
            memories: Vec::new(),
            diagnostics: Vec::new(),
            notice: None,
            model_settings: None,
            persistence_enabled: false,
            connections_revision: 1,
            connections: Vec::new(),
            chat_usage: None,
            connection_test: None,
        }));
        let frame = Arc::new(Mutex::new(FrameSnapshot::builtin(0, false, false)));
        let (sender, receiver) = mpsc::sync_channel::<Request>(QUEUE_CAPACITY);
        let (_close_sender, close_receiver) =
            mpsc::sync_channel::<CloseRequest>(CLOSE_QUEUE_CAPACITY);
        let exit = Arc::new(ExitMailbox::new());
        let stop = Arc::new(AtomicBool::new(false));
        let finished = Arc::new(AtomicBool::new(false));
        let alive = Arc::new(AtomicBool::new(true));
        let (done_sender, done_receiver) = mpsc::channel();
        let run_exit = exit.clone();
        let worker_stop = stop.clone();
        let worker_finished = finished.clone();
        let worker_alive = alive.clone();
        let root = isolated_root();
        let worker_root = root.clone();
        let worker_latest = latest.clone();
        let worker_frame = frame.clone();
        let handle = thread::spawn(move || {
            run_worker_loop(
                move || {
                    let epoch = 1_800_000_000_000;
                    let mut storage = BuddyStorage::open(&worker_root, 1, epoch).unwrap();
                    storage
                        .active_application_mut()
                        .unwrap()
                        .dispatch(Action::Open(PanelKind::Chat), epoch)
                        .unwrap();
                    let management_drafts = Arc::new(ManagementDraftMailbox::default());
                    let workbench = Arc::new(WorkbenchState::default());
                    HostWorker::with_buddy_storage(
                        port,
                        storage,
                        HostWorkerContext {
                            model_settings: None,
                            persistence_enabled: true,
                            management_drafts,
                            workbench,
                            epoch_start_ms: epoch,
                            latest: worker_latest,
                            frame: worker_frame,
                            generation_events: mpsc::sync_channel(8).1,
                        },
                    )
                    .unwrap()
                },
                receiver,
                close_receiver,
                run_exit,
                worker_stop,
                worker_finished,
                worker_alive,
            );
            let _ = done_sender.send(());
        });
        // 保持发送端存活，确保循环不是因为通道断开而退出。
        let _sender = sender;
        exit.submit(ExitIntent::QuitApplication);
        assert!(
            done_receiver.recv_timeout(Duration::from_secs(5)).is_ok(),
            "worker 必须在收到退出请求后结束"
        );
        handle.join().unwrap();
        assert!(finished.load(Ordering::Acquire));
        assert_eq!(state.lock().unwrap().exit_code, Some(0));
        assert_eq!(
            state.lock().unwrap().effects.last().map(String::as_str),
            Some("exit:0"),
            "退出请求必须在窗口收起与释放之后最后发出"
        );
        assert!(state.lock().unwrap().after_stop.is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn worker_queue_merges_quit_before_stale_management_confirmation_and_cancel() {
        let state = Arc::new(Mutex::new(RecordingState {
            main_visible: true,
            pet_visible: true,
            ..RecordingState::default()
        }));
        let port = RecordingPort {
            state: state.clone(),
        };
        let latest = Arc::new(Mutex::new(project(&chat_app())));
        let frame = Arc::new(Mutex::new(FrameSnapshot::builtin(0, false, false)));
        let (sender, receiver) = mpsc::sync_channel::<Request>(QUEUE_CAPACITY);
        let (close_sender, close_receiver) =
            mpsc::sync_channel::<CloseRequest>(CLOSE_QUEUE_CAPACITY);
        let exit = Arc::new(ExitMailbox::new());
        let stop = Arc::new(AtomicBool::new(false));
        let finished = Arc::new(AtomicBool::new(false));
        let alive = Arc::new(AtomicBool::new(true));
        let management_drafts = Arc::new(ManagementDraftMailbox::default());
        let workbench = Arc::new(WorkbenchState::default());
        let context = BuddyContext {
            expected_buddy_id: "offline-companion".into(),
            expected_buddies_revision: 1,
        };
        management_drafts
            .update(1, true, ManagementDraftKind::General, context.clone())
            .unwrap();

        let (draft_reply, draft_result) = mpsc::sync_channel(1);
        let current = latest.lock().unwrap().clone();
        sender
            .try_send(Request::Dispatch(
                guarded_draft(&current, "accepted before confirmation"),
                context.clone(),
                draft_reply,
            ))
            .unwrap();
        for _ in 1..QUEUE_CAPACITY {
            let (reply, _receive) = mpsc::sync_channel(1);
            sender.try_send(Request::TogglePause(reply)).unwrap();
        }
        let (reply, _receive) = mpsc::sync_channel(1);
        assert!(sender.try_send(Request::TogglePause(reply)).is_err());

        let (close_reply, close_result) = mpsc::sync_channel(1);
        close_sender
            .try_send(CloseRequest::CloseChat {
                context: context.clone(),
                reply: close_reply,
            })
            .unwrap();
        let (confirm_reply, confirm_result) = mpsc::sync_channel(1);
        close_sender
            .try_send(CloseRequest::ConfirmManagementDiscard {
                version: 1,
                intent: CloseIntent::CloseChat,
                context: context.clone(),
                reply: confirm_reply,
            })
            .unwrap();
        let (stale_cancel_reply, stale_cancel_result) = mpsc::sync_channel(1);
        close_sender
            .try_send(CloseRequest::CancelManagementExit {
                version: 1,
                intent: CloseIntent::CloseChat,
                context: context.clone(),
                reply: stale_cancel_reply,
            })
            .unwrap();
        let (cancel_reply, cancel_result) = mpsc::sync_channel(1);
        close_sender
            .try_send(CloseRequest::CancelManagementExit {
                version: 1,
                intent: CloseIntent::QuitApplication,
                context: context.clone(),
                reply: cancel_reply,
            })
            .unwrap();
        exit.submit(ExitIntent::QuitApplication);

        let root = isolated_root();
        let worker_root = root.clone();
        let worker_latest = latest.clone();
        let worker_frame = frame.clone();
        let worker_drafts = management_drafts.clone();
        let worker_exit = exit.clone();
        let worker_stop = stop.clone();
        let worker_finished = finished.clone();
        let worker_alive = alive.clone();
        let handle = thread::spawn(move || {
            run_worker_loop(
                move || {
                    let epoch = 1_800_000_000_000;
                    let mut storage = BuddyStorage::open(&worker_root, 1, epoch).unwrap();
                    storage
                        .active_application_mut()
                        .unwrap()
                        .dispatch(Action::Open(PanelKind::Chat), epoch)
                        .unwrap();
                    HostWorker::with_buddy_storage(
                        port,
                        storage,
                        HostWorkerContext {
                            model_settings: None,
                            persistence_enabled: true,
                            management_drafts: worker_drafts,
                            workbench: workbench.clone(),
                            epoch_start_ms: epoch,
                            latest: worker_latest,
                            frame: worker_frame,
                            generation_events: mpsc::sync_channel(8).1,
                        },
                    )
                    .unwrap()
                },
                receiver,
                close_receiver,
                worker_exit,
                worker_stop,
                worker_finished,
                worker_alive,
            );
        });

        let close = close_result
            .recv_timeout(Duration::from_secs(5))
            .expect("queued close opens management confirmation");
        assert_eq!(
            close.snapshot.unwrap().management_exit.unwrap().intent,
            CloseIntent::CloseChat
        );
        let stale = confirm_result
            .recv_timeout(Duration::from_secs(5))
            .expect("worker rejects old queued confirmation");
        assert_eq!(
            stale.error.as_ref().map(|error| error.code.as_str()),
            Some("management_confirmation_stale")
        );
        let prompt = stale.snapshot.unwrap();
        assert!(prompt.management_draft.dirty);
        assert_eq!(prompt.management_draft.version, 1);
        assert_eq!(prompt.chat.draft, "accepted before confirmation");
        assert_eq!(
            draft_result
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .snapshot
                .unwrap()
                .chat
                .draft,
            "accepted before confirmation"
        );
        assert_eq!(
            prompt.management_exit.unwrap().intent,
            CloseIntent::QuitApplication
        );

        let stale_cancel = stale_cancel_result
            .recv_timeout(Duration::from_secs(5))
            .expect("worker rejects old queued cancellation");
        assert_eq!(
            stale_cancel.error.as_ref().map(|error| error.code.as_str()),
            Some("management_confirmation_stale")
        );
        assert_eq!(
            stale_cancel
                .snapshot
                .unwrap()
                .management_exit
                .unwrap()
                .intent,
            CloseIntent::QuitApplication
        );

        let cancelled = cancel_result
            .recv_timeout(Duration::from_secs(5))
            .expect("matching cancellation is honored");
        assert!(cancelled.error.is_none());
        assert!(cancelled.snapshot.unwrap().management_exit.is_none());
        assert!(management_drafts.current().dirty);

        stop.store(true, Ordering::Release);
        handle.join().unwrap();
        assert!(finished.load(Ordering::Acquire));
        assert!(!exit.has_pending());
        drop(sender);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn worker_queue_resolves_unknown_management_draft_and_quits_normally() {
        let state = Arc::new(Mutex::new(RecordingState {
            main_visible: true,
            pet_visible: true,
            ..RecordingState::default()
        }));
        let port = RecordingPort {
            state: state.clone(),
        };
        let latest = Arc::new(Mutex::new(project(&chat_app())));
        let frame = Arc::new(Mutex::new(FrameSnapshot::builtin(0, false, false)));
        let (sender, receiver) = mpsc::sync_channel::<Request>(QUEUE_CAPACITY);
        let (close_sender, close_receiver) =
            mpsc::sync_channel::<CloseRequest>(CLOSE_QUEUE_CAPACITY);
        let exit = Arc::new(ExitMailbox::new());
        let stop = Arc::new(AtomicBool::new(false));
        let finished = Arc::new(AtomicBool::new(false));
        let alive = Arc::new(AtomicBool::new(true));
        let root = isolated_root();
        let epoch = 1_800_000_000_000;
        let management_drafts = Arc::new(ManagementDraftMailbox::default());
        let worker_latest = latest.clone();
        let worker_frame = frame.clone();
        let worker_exit = exit.clone();
        let worker_stop = stop.clone();
        let worker_finished = finished.clone();
        let worker_alive = alive.clone();
        let worker_drafts = management_drafts.clone();
        let worker_root = root.clone();
        let (ready_sender, ready_receiver) = mpsc::sync_channel(1);
        let handle = thread::spawn(move || {
            run_worker_loop(
                move || {
                    let mut storage = BuddyStorage::open(&worker_root, 1, epoch).unwrap();
                    let first_id = storage.active_buddy_id().unwrap().to_owned();
                    let first_revision = storage.registry_snapshot().unwrap().revision;
                    let created = storage
                        .create_buddy(first_revision, "second", "synthetic second", epoch + 1)
                        .unwrap();
                    let second_id = created.registry.active_buddy_id.unwrap();
                    for (id, text) in [
                        (&first_id, "synthetic first buddy draft"),
                        (&second_id, "synthetic second buddy draft"),
                    ] {
                        let app = storage.application_mut(id).unwrap();
                        app.dispatch(Action::Open(PanelKind::Chat), epoch + 2)
                            .unwrap();
                        app.dispatch(Action::SetDraft(text.into()), epoch + 3)
                            .unwrap();
                    }
                    let context = BuddyContext {
                        expected_buddy_id: storage.active_buddy_id().unwrap().to_owned(),
                        expected_buddies_revision: storage.registry_snapshot().unwrap().revision,
                    };
                    let draft_set = storage.draft_revision_set().unwrap();
                    assert_eq!(draft_set.len(), 2);
                    assert!(draft_set.iter().all(|draft| draft.has_unsubmitted_drafts));
                    worker_drafts
                        .update(1, true, ManagementDraftKind::BuddyCreate, context.clone())
                        .unwrap();
                    let mut worker = HostWorker::with_buddy_storage(
                        port,
                        storage,
                        HostWorkerContext {
                            model_settings: None,
                            persistence_enabled: true,
                            management_drafts: worker_drafts,
                            workbench: Arc::new(WorkbenchState::default()),
                            epoch_start_ms: epoch,
                            latest: worker_latest,
                            frame: worker_frame,
                            generation_events: mpsc::sync_channel(8).1,
                        },
                    )
                    .unwrap();
                    let registry = worker_root.join("buddies.v1");
                    std::fs::rename(&registry, worker_root.join("synthetic-registry-backup"))
                        .unwrap();
                    std::fs::create_dir(&registry).unwrap();
                    let error = worker
                        .buddy_storage
                        .as_mut()
                        .unwrap()
                        .create_buddy(
                            context.expected_buddies_revision,
                            "unknown",
                            "synthetic",
                            epoch + 2,
                        )
                        .unwrap_err();
                    assert_eq!(
                        error.publication_state(),
                        Some(moe_desktop_adapters::storage::BuddyPublicationState::Unknown)
                    );
                    ready_sender.send((context, draft_set)).unwrap();
                    worker
                },
                receiver,
                close_receiver,
                worker_exit,
                worker_stop,
                worker_finished,
                worker_alive,
            );
        });
        let (context, all_buddy_drafts) =
            ready_receiver.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(all_buddy_drafts.len(), 2);
        assert!(
            all_buddy_drafts
                .iter()
                .all(|draft| draft.has_unsubmitted_drafts)
        );

        let update = |version, dirty, kind| {
            let (reply, receive) = mpsc::sync_channel(1);
            sender
                .try_send(Request::ManagementDraftState {
                    version,
                    dirty,
                    kind,
                    context: context.clone(),
                    reply,
                })
                .unwrap();
            receive.recv_timeout(Duration::from_secs(5)).unwrap()
        };
        let snapshot = || {
            let (reply, receive) = mpsc::sync_channel(1);
            sender.try_send(Request::Snapshot(reply)).unwrap();
            receive
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .snapshot
                .unwrap()
        };
        let queue_exit =
            || exit.submit_with_context(ExitIntent::QuitApplication, Some(context.clone()));
        let confirm_management = |version| {
            let (reply, receive) = mpsc::sync_channel(1);
            close_sender
                .try_send(CloseRequest::ConfirmManagementDiscard {
                    version,
                    intent: CloseIntent::QuitApplication,
                    context: context.clone(),
                    reply,
                })
                .unwrap();
            receive.recv_timeout(Duration::from_secs(5)).unwrap()
        };

        queue_exit();
        let mut prompt = snapshot();
        for _ in 0..50 {
            if prompt.management_exit.is_some() {
                break;
            }
            thread::sleep(Duration::from_millis(10));
            prompt = snapshot();
        }
        assert_eq!(
            prompt.management_exit.as_ref().map(|exit| exit.version),
            Some(1),
            "initial management exit should bind the dirty version"
        );
        assert!(update(2, false, ManagementDraftKind::None).is_ok());
        let abandoned = confirm_management(2);
        assert!(abandoned.error.is_none());

        let edited = update(3, true, ManagementDraftKind::General);
        assert!(edited.is_ok());
        prompt = snapshot();
        assert_eq!(prompt.management_draft.version, 3);
        assert_eq!(
            prompt.management_exit.as_ref().map(|exit| exit.version),
            Some(3),
            "edited management exit should advance to version 3"
        );
        let (reply, receive) = mpsc::sync_channel(1);
        close_sender
            .try_send(CloseRequest::CancelManagementExit {
                version: 3,
                intent: CloseIntent::QuitApplication,
                context: context.clone(),
                reply,
            })
            .unwrap();
        assert!(
            receive
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .error
                .is_none()
        );
        assert!(snapshot().management_exit.is_none());

        queue_exit();
        prompt = snapshot();
        for _ in 0..50 {
            if prompt.management_exit.is_some() {
                break;
            }
            thread::sleep(Duration::from_millis(10));
            prompt = snapshot();
        }
        assert_eq!(
            prompt.management_exit.as_ref().map(|exit| exit.version),
            Some(3),
            "reopened management exit should bind version 3"
        );
        assert!(confirm_management(3).error.is_none());
        let (reply, receive) = mpsc::sync_channel(1);
        close_sender
            .try_send(CloseRequest::ConfirmClose {
                discard: true,
                expected_intent: Some(CloseIntent::QuitApplication),
                context,
                reply,
            })
            .unwrap();
        let final_result = receive.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(final_result.error.is_none());
        for _ in 0..500 {
            if finished.load(Ordering::Acquire) {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert!(
            finished.load(Ordering::Acquire) || state.lock().unwrap().exit_code == Some(0),
            "confirmed quit must finish through the worker exit path"
        );
        let _sender = sender;
        assert!(finished.load(Ordering::Acquire));
        handle.join().unwrap();
        assert_eq!(state.lock().unwrap().exit_code, Some(0));
        assert!(state.lock().unwrap().after_stop.is_empty());
        std::fs::remove_dir(root.join("buddies.v1")).unwrap();
        std::fs::rename(
            root.join("synthetic-registry-backup"),
            root.join("buddies.v1"),
        )
        .unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn material_worker_rechecks_buddy_context_and_keeps_business_live_during_load() {
        let mut host = TestHost::new_volatile();
        let context = host.worker.active_context().unwrap();
        let initial = host.worker.material_host.state();
        let mut stale = context.clone();
        stale.expected_buddies_revision += 1;
        let rejected = host.material_command(
            MaterialCommand::Load {
                path: std::env::temp_dir().display().to_string(),
                expected_resource_generation: initial.resource_generation,
                expected_playback_generation: initial.playback_generation,
            },
            stale,
        );
        assert!(!rejected.ok);
        assert_eq!(rejected.error.unwrap().code, "buddy_context_stale");
        assert_eq!(host.worker.material_host.state().revision, initial.revision);

        let root = isolated_root();
        std::fs::create_dir(&root).unwrap();
        let accepted = host.material_command(
            MaterialCommand::Load {
                path: root.display().to_string(),
                expected_resource_generation: initial.resource_generation,
                expected_playback_generation: initial.playback_generation,
            },
            context.clone(),
        );
        assert!(accepted.ok);
        assert!(accepted.state.loading);
        let busy = host.material_command(
            MaterialCommand::Play {
                action_id: "idle".into(),
                expected_resource_generation: accepted.state.resource_generation,
                expected_playback_generation: accepted.state.playback_generation,
            },
            context.clone(),
        );
        assert!(!busy.ok);
        assert_eq!(busy.error.unwrap().code, "material_busy");

        let latest = host.latest.lock().unwrap().clone();
        let business = host.dispatch(ChatCommand::SetDraft {
            text: "still responsive".into(),
            expected_session_id: latest.active_session_id.unwrap(),
            expected_sessions_revision: latest.sessions_revision,
        });
        assert!(business.error.is_none());
        for _ in 0..100 {
            host.worker.poll_material_load();
            if !host.worker.material_host.state().loading {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
        let failed = host.worker.material_host.state();
        assert!(!failed.loading);
        assert_eq!(failed.source, "builtin");
        assert_eq!(failed.status, "playing");
        assert!(failed.error.is_some());

        let cancelled = host.material_command(
            MaterialCommand::Load {
                path: root.display().to_string(),
                expected_resource_generation: failed.resource_generation,
                expected_playback_generation: failed.playback_generation,
            },
            context.clone(),
        );
        assert!(cancelled.ok && cancelled.state.loading);
        let stopped = host.material_command(
            MaterialCommand::Stop {
                expected_resource_generation: cancelled.state.resource_generation,
                expected_playback_generation: cancelled.state.playback_generation,
            },
            context.clone(),
        );
        assert!(stopped.ok);
        if host.worker.material_load.is_some() {
            let state = stopped.state.clone();
            let busy_load = host.material_command(
                MaterialCommand::Load {
                    path: root.display().to_string(),
                    expected_resource_generation: state.resource_generation,
                    expected_playback_generation: state.playback_generation,
                },
                context.clone(),
            );
            assert_eq!(busy_load.error.unwrap().code, "material_busy");
        }
        for _ in 0..100 {
            host.worker.poll_material_load();
            if host.worker.material_load.is_none() {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
        assert!(host.worker.material_load.is_none());

        let state = host.worker.material_host.state();
        let _ = host.material_command(
            MaterialCommand::Load {
                path: root.display().to_string(),
                expected_resource_generation: state.resource_generation,
                expected_playback_generation: state.playback_generation,
            },
            context,
        );
        assert!(host.worker.material_load.is_some());
        let cancel = Arc::clone(&host.worker.material_load.as_ref().unwrap().cancel);
        let quit_context = host.worker.active_context().unwrap();
        host.worker
            .handle_exit(ExitRequest {
                id: 1,
                intent: ExitIntent::QuitApplication,
                buddy_context: Some(quit_context),
            })
            .unwrap();
        assert!(cancel.load(Ordering::Acquire));
        assert!(!host.worker.material_host.state().loading);
        host.worker.shutdown();
        assert!(host.worker.material_load.is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    fn synthetic_png_rgba(pixel: [u8; 4]) -> Vec<u8> {
        let raw = [0, pixel[0], pixel[1], pixel[2], pixel[3]];
        let mut zlib = vec![0x78, 0x01, 0x01, 5, 0, 250, 255];
        zlib.extend_from_slice(&raw);
        let mut a = 1u32;
        let mut b = 0u32;
        for byte in raw {
            a = (a + u32::from(byte)) % 65_521;
            b = (b + a) % 65_521;
        }
        zlib.extend_from_slice(&((b << 16) | a).to_be_bytes());
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&1u32.to_be_bytes());
        ihdr.extend_from_slice(&1u32.to_be_bytes());
        ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
        append_test_png_chunk(&mut png, b"IHDR", &ihdr);
        append_test_png_chunk(&mut png, b"IDAT", &zlib);
        append_test_png_chunk(&mut png, b"IEND", &[]);
        png
    }

    fn append_test_png_chunk(output: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
        output.extend_from_slice(&(data.len() as u32).to_be_bytes());
        output.extend_from_slice(kind);
        output.extend_from_slice(data);
        let start = output.len() - data.len() - 4;
        let mut crc = !0u32;
        for byte in &output[start..] {
            crc ^= u32::from(*byte);
            for _ in 0..8 {
                crc = (crc >> 1) ^ (0xedb8_8320 & 0u32.wrapping_sub(crc & 1));
            }
        }
        output.extend_from_slice(&(!crc).to_be_bytes());
    }

    #[test]
    fn material_worker_loads_package_and_validates_pixels_and_hit_masks_by_frame() {
        let mut host = TestHost::new_volatile();
        let context = host.worker.active_context().unwrap();
        let builtin = host.worker.material_host.state();
        assert_eq!(
            builtin.actions.first().map(|action| action.id.as_str()),
            Some("idle")
        );
        let replayed_builtin = host.material_command(
            MaterialCommand::Play {
                action_id: "idle".into(),
                expected_resource_generation: builtin.resource_generation,
                expected_playback_generation: builtin.playback_generation,
            },
            context.clone(),
        );
        assert!(replayed_builtin.ok);
        assert_eq!(replayed_builtin.state.action_id.as_deref(), Some("idle"));
        assert!(replayed_builtin.state.playback_generation > builtin.playback_generation);
        let root = isolated_root();
        std::fs::create_dir(&root).unwrap();
        std::fs::write(
            root.join("frame.png"),
            synthetic_png_rgba([10, 20, 30, 255]),
        )
        .unwrap();
        std::fs::write(root.join("manifest.json"), r#"{"formatVersion":1,"id":"test-pack","version":1,"label":"Test pack","clips":[{"id":"walk","type":"sequence","frames":[{"path":"frame.png","durationMs":10}]}],"actions":[{"id":"walk","label":"Walk","clip":"walk","mode":"loop"}],"defaultAction":"walk"}"#).unwrap();
        let initial = replayed_builtin.state;
        let accepted = host.material_command(
            MaterialCommand::Load {
                path: root.display().to_string(),
                expected_resource_generation: initial.resource_generation,
                expected_playback_generation: initial.playback_generation,
            },
            context.clone(),
        );
        assert!(accepted.ok && accepted.state.loading);
        for _ in 0..100 {
            host.worker.poll_material_load();
            if !host.worker.material_host.state().loading {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
        let loaded = host.worker.material_host.state();
        assert_eq!(loaded.source, "package");
        assert_eq!(loaded.pack.as_ref().unwrap().id, "test-pack");
        let frame = host.worker.frame.lock().unwrap().clone();
        assert_eq!(frame.source, "package");
        let triple = MaterialFrameTriple {
            resource_generation: frame.resource_generation,
            playback_generation: frame.playback_generation,
            presentation_sequence: frame.presentation_sequence,
        };
        assert_eq!(host.material_pixels(triple).unwrap(), [10, 20, 30, 255]);
        let stale = MaterialFrameTriple {
            presentation_sequence: triple.presentation_sequence - 1,
            ..triple
        };
        assert!(host.material_pixels(stale).is_err());

        let invalid_root = isolated_root();
        std::fs::create_dir(&invalid_root).unwrap();
        let failed_switch = host.material_command(
            MaterialCommand::Load {
                path: invalid_root.display().to_string(),
                expected_resource_generation: loaded.resource_generation,
                expected_playback_generation: loaded.playback_generation,
            },
            context.clone(),
        );
        assert!(failed_switch.ok && failed_switch.state.loading);
        for _ in 0..100 {
            host.worker.poll_material_load();
            if !host.worker.material_host.state().loading {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
        let preserved = host.worker.material_host.state();
        assert_eq!(preserved.source, "package");
        assert_eq!(preserved.pack.as_ref().unwrap().id, "test-pack");
        assert_eq!(preserved.playback_generation, loaded.playback_generation);
        assert_eq!(preserved.status, "playing");
        assert!(preserved.error.is_some());
        assert_eq!(host.material_pixels(triple).unwrap(), [10, 20, 30, 255]);
        std::fs::remove_dir_all(invalid_root).unwrap();

        let effects_before = host.port.state.lock().unwrap().effects.len();
        let (reply, receive) = mpsc::sync_channel(1);
        host.worker.handle(Request::HitMask {
            width: 1,
            height: 1,
            alpha: vec![255],
            frame: stale,
            reply,
        });
        assert!(receive.recv().unwrap().is_err());
        assert_eq!(
            host.port.state.lock().unwrap().effects.len(),
            effects_before
        );
        let (reply, receive) = mpsc::sync_channel(1);
        host.worker.handle(Request::HitMask {
            width: 1,
            height: 1,
            alpha: vec![255],
            frame: triple,
            reply,
        });
        assert!(receive.recv().unwrap().is_ok());

        let played = host.material_command(
            MaterialCommand::Play {
                action_id: "walk".into(),
                expected_resource_generation: loaded.resource_generation,
                expected_playback_generation: loaded.playback_generation,
            },
            context.clone(),
        );
        assert!(played.ok);
        assert_ne!(played.state.playback_generation, loaded.playback_generation);
        let playing_frame = host.worker.frame.lock().unwrap().clone();
        let playing_triple = MaterialFrameTriple {
            resource_generation: playing_frame.resource_generation,
            playback_generation: playing_frame.playback_generation,
            presentation_sequence: playing_frame.presentation_sequence,
        };
        let (reply, receive) = mpsc::sync_channel(1);
        host.worker.handle(Request::HitMask {
            width: 1,
            height: 1,
            alpha: vec![255],
            frame: playing_triple,
            reply,
        });
        assert!(receive.recv().unwrap().is_ok());
        let frame_before_failed_clear = host.worker.frame.lock().unwrap().clone();
        host.port.state.lock().unwrap().fail_hit_mask = true;
        let stopped = host.material_command(
            MaterialCommand::Stop {
                expected_resource_generation: played.state.resource_generation,
                expected_playback_generation: played.state.playback_generation,
            },
            context.clone(),
        );
        assert!(!stopped.ok);
        assert_eq!(stopped.error.as_ref().unwrap().disposition, "unknown");
        assert_eq!(stopped.state.status, "faulted");
        assert!(*host.worker.frame.lock().unwrap() == frame_before_failed_clear);
        assert!(
            host.worker.hit_mask.is_some(),
            "unconfirmed native mask remains owned"
        );

        let failed_projection = serde_json::to_value(host.worker.material_host.state()).unwrap();
        let failed_frame = host.worker.frame.lock().unwrap().clone();
        let failed_mask = host.worker.hit_mask.clone();
        assert!(host.worker.toggle_pause().is_err());
        host.worker.tick(true, 100);
        assert_eq!(
            serde_json::to_value(host.worker.material_host.state()).unwrap(),
            failed_projection
        );
        assert!(*host.worker.frame.lock().unwrap() == failed_frame);
        assert_eq!(host.worker.hit_mask, failed_mask);
        let mut rejected_commands = vec![
            MaterialCommand::Load {
                path: root.display().to_string(),
                expected_resource_generation: stopped.state.resource_generation,
                expected_playback_generation: stopped.state.playback_generation,
            },
            MaterialCommand::Play {
                action_id: "walk".into(),
                expected_resource_generation: stopped.state.resource_generation,
                expected_playback_generation: stopped.state.playback_generation,
            },
            MaterialCommand::Pause {
                expected_resource_generation: stopped.state.resource_generation,
                expected_playback_generation: stopped.state.playback_generation,
            },
            MaterialCommand::Resume {
                expected_resource_generation: stopped.state.resource_generation,
                expected_playback_generation: stopped.state.playback_generation,
            },
            MaterialCommand::Builtin {
                expected_resource_generation: stopped.state.resource_generation,
                expected_playback_generation: stopped.state.playback_generation,
            },
        ];
        for command in rejected_commands.drain(..) {
            let reply = host.material_command(command, context.clone());
            assert!(!reply.ok);
            assert_eq!(reply.error.as_ref().unwrap().disposition, "not_executed");
            assert_eq!(
                serde_json::to_value(reply.state).unwrap(),
                failed_projection
            );
            assert!(*host.worker.frame.lock().unwrap() == failed_frame);
            assert_eq!(host.worker.hit_mask, failed_mask);
        }
        let effects_before_pet_clear = host.port.state.lock().unwrap().effects.len();
        let (reply, receive) = mpsc::sync_channel(1);
        host.worker.handle(Request::HitMask {
            width: 1,
            height: 1,
            alpha: vec![0],
            frame: playing_triple,
            reply,
        });
        assert!(
            receive.recv().unwrap().is_err(),
            "pet mask response cannot clear the host lock"
        );
        assert_eq!(
            host.port.state.lock().unwrap().effects.len(),
            effects_before_pet_clear
        );
        assert!(host.worker.hit_mask_clear_failed);
        host.port.state.lock().unwrap().fail_hit_mask = true;
        let failed_recovery = host.material_command(
            MaterialCommand::Stop {
                expected_resource_generation: stopped.state.resource_generation,
                expected_playback_generation: stopped.state.playback_generation,
            },
            context.clone(),
        );
        assert!(!failed_recovery.ok);
        assert_eq!(
            failed_recovery.error.as_ref().unwrap().disposition,
            "unknown"
        );
        assert!(host.worker.hit_mask_clear_failed);
        assert!(*host.worker.frame.lock().unwrap() == failed_frame);

        host.port.state.lock().unwrap().fail_hit_mask = false;
        let stopped = host.material_command(
            MaterialCommand::Stop {
                expected_resource_generation: stopped.state.resource_generation,
                expected_playback_generation: stopped.state.playback_generation,
            },
            context.clone(),
        );
        assert!(stopped.ok, "explicit stop retries the native mask clear");
        let empty = host.worker.frame.lock().unwrap().clone();
        assert_eq!(
            (
                empty.source.as_str(),
                empty.width,
                empty.height,
                empty.frame_index
            ),
            ("empty", 0, 0, None)
        );
        let empty_triple = MaterialFrameTriple {
            resource_generation: empty.resource_generation,
            playback_generation: empty.playback_generation,
            presentation_sequence: empty.presentation_sequence,
        };
        let (reply, receive) = mpsc::sync_channel(1);
        host.worker.handle(Request::HitMask {
            width: 1,
            height: 1,
            alpha: vec![255],
            frame: empty_triple,
            reply,
        });
        assert!(receive.recv().unwrap().is_err());
        let (reply, receive) = mpsc::sync_channel(1);
        host.worker.handle(Request::HitMask {
            width: 1,
            height: 1,
            alpha: vec![0],
            frame: empty_triple,
            reply,
        });
        assert!(receive.recv().unwrap().is_ok());
        assert!(!host.worker.hit_mask_clear_failed);
        let replayed = host.material_command(
            MaterialCommand::Play {
                action_id: "walk".into(),
                expected_resource_generation: stopped.state.resource_generation,
                expected_playback_generation: stopped.state.playback_generation,
            },
            context.clone(),
        );
        assert!(replayed.ok, "play succeeds after explicit mask recovery");
        let replay_frame = host.worker.frame.lock().unwrap().clone();
        let replay_triple = MaterialFrameTriple {
            resource_generation: replay_frame.resource_generation,
            playback_generation: replay_frame.playback_generation,
            presentation_sequence: replay_frame.presentation_sequence,
        };
        let (reply, receive) = mpsc::sync_channel(1);
        host.worker.handle(Request::HitMask {
            width: 2,
            height: 2,
            alpha: vec![255; 4],
            frame: replay_triple,
            reply,
        });
        assert!(receive.recv().unwrap().is_ok());
        host.port.state.lock().unwrap().fail_hit_mask = true;
        let failed_stop = host.material_command(
            MaterialCommand::Stop {
                expected_resource_generation: replayed.state.resource_generation,
                expected_playback_generation: replayed.state.playback_generation,
            },
            context.clone(),
        );
        assert!(!failed_stop.ok);
        assert_eq!(failed_stop.error.as_ref().unwrap().disposition, "unknown");
        host.port.state.lock().unwrap().fail_hit_mask = false;
        let unloaded = host.material_command(
            MaterialCommand::Unload {
                expected_resource_generation: failed_stop.state.resource_generation,
                expected_playback_generation: failed_stop.state.playback_generation,
            },
            context.clone(),
        );
        assert!(unloaded.ok && unloaded.state.source == "empty");
        assert!(!host.worker.hit_mask_clear_failed);
        let builtin = host.material_command(
            MaterialCommand::Builtin {
                expected_resource_generation: unloaded.state.resource_generation,
                expected_playback_generation: unloaded.state.playback_generation,
            },
            context,
        );
        assert!(builtin.ok && builtin.state.source == "builtin");
        assert_eq!(builtin.state.action_id.as_deref(), Some("idle"));
        assert_eq!(builtin.state.actions[0].id, "idle");
        assert_eq!(builtin.state.status, "playing");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn builtin_material_mask_clear_failure_locks_commands_until_explicit_recovery() {
        let mut host = TestHost::new_volatile();
        let context = host.worker.active_context().unwrap();
        let initial = host.worker.material_host.state();
        let played = host.material_command(
            MaterialCommand::Play {
                action_id: "idle".into(),
                expected_resource_generation: initial.resource_generation,
                expected_playback_generation: initial.playback_generation,
            },
            context.clone(),
        );
        assert!(played.ok);
        let frame = host.worker.frame.lock().unwrap().clone();
        let triple = MaterialFrameTriple {
            resource_generation: frame.resource_generation,
            playback_generation: frame.playback_generation,
            presentation_sequence: frame.presentation_sequence,
        };
        let (reply, receive) = mpsc::sync_channel(1);
        host.worker.handle(Request::HitMask {
            width: 2,
            height: 2,
            alpha: vec![255; 4],
            frame: triple,
            reply,
        });
        assert!(receive.recv().unwrap().is_ok());
        host.port.state.lock().unwrap().fail_hit_mask = true;
        let stopped = host.material_command(
            MaterialCommand::Stop {
                expected_resource_generation: played.state.resource_generation,
                expected_playback_generation: played.state.playback_generation,
            },
            context.clone(),
        );
        assert!(!stopped.ok);
        assert_eq!(stopped.error.as_ref().unwrap().disposition, "unknown");
        assert!(host.worker.hit_mask_clear_failed);
        let failed = serde_json::to_value(stopped.state).unwrap();
        let failed_frame = host.worker.frame.lock().unwrap().clone();
        let mut generation = host.worker.material_host.state().resource_generation;
        let playback_generation = host.worker.material_host.state().playback_generation;
        for command in [
            MaterialCommand::Load {
                path: std::env::temp_dir().display().to_string(),
                expected_resource_generation: generation,
                expected_playback_generation: playback_generation,
            },
            MaterialCommand::Play {
                action_id: "idle".into(),
                expected_resource_generation: generation,
                expected_playback_generation: playback_generation,
            },
            MaterialCommand::Pause {
                expected_resource_generation: generation,
                expected_playback_generation: playback_generation,
            },
            MaterialCommand::Resume {
                expected_resource_generation: generation,
                expected_playback_generation: playback_generation,
            },
            MaterialCommand::Builtin {
                expected_resource_generation: generation,
                expected_playback_generation: playback_generation,
            },
        ] {
            let reply = host.material_command(command, context.clone());
            assert!(!reply.ok);
            assert_eq!(reply.error.as_ref().unwrap().disposition, "not_executed");
            assert_eq!(serde_json::to_value(reply.state).unwrap(), failed);
            assert!(*host.worker.frame.lock().unwrap() == failed_frame);
            generation = host.worker.material_host.state().resource_generation;
        }
        let failed_recovery = host.material_command(
            MaterialCommand::Stop {
                expected_resource_generation: generation,
                expected_playback_generation: playback_generation,
            },
            context.clone(),
        );
        assert!(!failed_recovery.ok);
        assert_eq!(
            failed_recovery.error.as_ref().unwrap().disposition,
            "unknown"
        );
        assert!(host.worker.hit_mask_clear_failed);
        assert_eq!(serde_json::to_value(failed_recovery.state).unwrap(), failed);
        assert!(*host.worker.frame.lock().unwrap() == failed_frame);
        host.port.state.lock().unwrap().fail_hit_mask = false;
        let recovered = host.material_command(
            MaterialCommand::Stop {
                expected_resource_generation: generation,
                expected_playback_generation: playback_generation,
            },
            context.clone(),
        );
        assert!(
            recovered.ok,
            "recovery failed: {}",
            recovered
                .error
                .as_ref()
                .map(|error| error.code.as_str())
                .unwrap_or("no error")
        );
        assert!(!host.worker.hit_mask_clear_failed);
        assert_eq!(recovered.state.status, "stopped");
        let replayed = host.material_command(
            MaterialCommand::Play {
                action_id: "idle".into(),
                expected_resource_generation: recovered.state.resource_generation,
                expected_playback_generation: recovered.state.playback_generation,
            },
            context,
        );
        assert!(replayed.ok, "play succeeds after explicit native recovery");
        assert_eq!(replayed.state.status, "playing");
    }

    #[test]
    fn stopped_builtin_pause_and_resume_are_rejected_before_animator_calls() {
        let mut host = TestHost::new_volatile();
        let context = host.worker.active_context().unwrap();
        let initial = host.worker.material_host.state();
        let played = host.material_command(
            MaterialCommand::Play {
                action_id: "idle".into(),
                expected_resource_generation: initial.resource_generation,
                expected_playback_generation: initial.playback_generation,
            },
            context.clone(),
        );
        assert!(played.ok);
        let paused = host.material_command(
            MaterialCommand::Pause {
                expected_resource_generation: played.state.resource_generation,
                expected_playback_generation: played.state.playback_generation,
            },
            context.clone(),
        );
        assert!(paused.ok && paused.state.status == "paused");
        let resumed = host.material_command(
            MaterialCommand::Resume {
                expected_resource_generation: paused.state.resource_generation,
                expected_playback_generation: paused.state.playback_generation,
            },
            context.clone(),
        );
        assert!(resumed.ok && resumed.state.status == "playing");
        let stopped = host.material_command(
            MaterialCommand::Stop {
                expected_resource_generation: resumed.state.resource_generation,
                expected_playback_generation: resumed.state.playback_generation,
            },
            context.clone(),
        );
        assert!(stopped.ok);
        let stopped_projection = serde_json::to_value(&stopped.state).unwrap();
        let empty_frame = host.worker.frame.lock().unwrap().clone();
        assert_eq!(empty_frame.source, "empty");
        let animator_snapshot = host.worker.animator.as_ref().unwrap().snapshot();
        for command in [
            MaterialCommand::Pause {
                expected_resource_generation: stopped.state.resource_generation,
                expected_playback_generation: stopped.state.playback_generation,
            },
            MaterialCommand::Resume {
                expected_resource_generation: stopped.state.resource_generation,
                expected_playback_generation: stopped.state.playback_generation,
            },
        ] {
            let reply = host.material_command(command, context.clone());
            assert!(!reply.ok);
            assert_eq!(reply.error.as_ref().unwrap().disposition, "not_executed");
            assert_eq!(
                serde_json::to_value(reply.state).unwrap(),
                stopped_projection
            );
            assert!(*host.worker.frame.lock().unwrap() == empty_frame);
            assert_eq!(
                host.worker.animator.as_ref().unwrap().snapshot(),
                animator_snapshot
            );
        }
    }

    #[test]
    fn material_lifecycle_blocks_load_after_revoke_and_during_close_confirmation() {
        for revoke in [true, false] {
            let mut host = TestHost::new();
            let context = host.worker.active_context().unwrap();
            if revoke {
                assert!(host.dispatch(ChatCommand::Revoke).error.is_none());
                assert!(host.snapshot().revoked);
                assert_eq!(host.worker.active_context().unwrap(), context);
            } else {
                let draft = guarded_draft(&host.snapshot(), "protected synthetic draft");
                assert!(host.dispatch(draft).error.is_none());
                assert!(host.close().error.is_none());
                assert!(host.snapshot().close_confirmation);
            }
            let before = host.worker.material_host.state();
            let reply = host.material_command(
                MaterialCommand::Load {
                    path: host.root.as_ref().unwrap().display().to_string(),
                    expected_resource_generation: before.resource_generation,
                    expected_playback_generation: before.playback_generation,
                },
                context,
            );
            let spawned = host.worker.material_load.is_some();
            host.worker.shutdown();
            assert!(!reply.ok, "load accepted with revoke={revoke}");
            assert!(!spawned, "background task created with revoke={revoke}");
            assert_eq!(reply.error.unwrap().disposition, "not_executed");
            assert_eq!(reply.state.revision, before.revision);
        }
    }

    #[test]
    fn material_lifecycle_revoke_invalidates_prepared_candidate_with_same_buddy_context() {
        let mut host = TestHost::new();
        let context = host.worker.active_context().unwrap();
        let root = host.root.as_ref().unwrap().join("synthetic-material");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("frame.png"), synthetic_png_rgba([1, 2, 3, 255])).unwrap();
        std::fs::write(root.join("manifest.json"), r#"{"formatVersion":1,"id":"test-pack","version":1,"label":"Test pack","clips":[{"id":"walk","type":"sequence","frames":[{"path":"frame.png","durationMs":10}]}],"actions":[{"id":"walk","label":"Walk","clip":"walk","mode":"loop"}],"defaultAction":"walk"}"#).unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let dropped = Arc::new(AtomicBool::new(false));
        host.worker
            .start_material_load_with_barrier(
                root.display().to_string(),
                context.clone(),
                Some(Arc::clone(&barrier)),
                Some(Arc::clone(&dropped)),
            )
            .unwrap();
        barrier.wait();
        let cancel = Arc::clone(&host.worker.material_load.as_ref().unwrap().cancel);
        let result = host.dispatch(ChatCommand::Revoke);
        let cancelled_at_revoke = cancel.load(Ordering::Acquire);
        let context_after = host.worker.active_context().unwrap();
        barrier.wait();
        for _ in 0..100 {
            host.worker.poll_material_load();
            if host.worker.material_load.is_none() {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
        let state = host.worker.material_host.state();
        host.worker.shutdown();
        assert!(result.error.is_none());
        assert_eq!(context_after, context);
        assert!(cancelled_at_revoke, "revocation retained a live candidate");
        assert!(dropped.load(Ordering::Acquire));
        assert_eq!(state.source, "builtin");
        assert!(state.pack.is_none());
    }

    #[test]
    fn legacy_pause_does_not_revive_stopped_or_unloaded_material() {
        let mut host = TestHost::new_volatile();
        let context = host.worker.active_context().unwrap();
        for unload in [false, true] {
            let state = host.worker.material_host.state();
            let command = if unload {
                MaterialCommand::Unload {
                    expected_resource_generation: state.resource_generation,
                    expected_playback_generation: state.playback_generation,
                }
            } else {
                MaterialCommand::Stop {
                    expected_resource_generation: state.resource_generation,
                    expected_playback_generation: state.playback_generation,
                }
            };
            assert!(host.material_command(command, context.clone()).ok);
            let before = serde_json::to_value(host.worker.material_host.state()).unwrap();
            let frame = host.worker.frame.lock().unwrap().clone();
            assert_eq!(frame.source, "empty");
            let (reply, receive) = mpsc::sync_channel(1);
            host.worker.handle(Request::TogglePause(reply));
            assert!(receive.recv().unwrap().is_err(), "unload={unload}");
            host.worker.tick(false, 0);
            assert_eq!(
                serde_json::to_value(host.worker.material_host.state()).unwrap(),
                before
            );
            assert_eq!(host.worker.frame.lock().unwrap().source, "empty");
        }
    }

    #[test]
    fn material_close_then_cancel_before_tick_keeps_candidate_invalidated() {
        let mut host = TestHost::new();
        let context = host.worker.active_context().unwrap();
        let draft = guarded_draft(&host.snapshot(), "synthetic protected draft");
        assert!(host.dispatch(draft).error.is_none());
        let root = host.root.as_ref().unwrap().join("synthetic-close-material");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("frame.png"), synthetic_png_rgba([1, 2, 3, 255])).unwrap();
        std::fs::write(root.join("manifest.json"), r#"{"formatVersion":1,"id":"test-pack","version":1,"label":"Test pack","clips":[{"id":"walk","type":"sequence","frames":[{"path":"frame.png","durationMs":10}]}],"actions":[{"id":"walk","label":"Walk","clip":"walk","mode":"loop"}],"defaultAction":"walk"}"#).unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        host.worker
            .start_material_load_with_barrier(
                root.display().to_string(),
                context,
                Some(Arc::clone(&barrier)),
                None,
            )
            .unwrap();
        barrier.wait();
        let cancel = Arc::clone(&host.worker.material_load.as_ref().unwrap().cancel);
        let closed = host.close();
        let prompted = host.snapshot().close_confirmation;
        let cancelled = host.confirm(false);
        let candidate_invalid = cancel.load(Ordering::Acquire);
        barrier.wait();
        for _ in 0..100 {
            host.worker.poll_material_load();
            if host.worker.material_load.is_none() {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
        let state = host.worker.material_host.state();
        host.worker.shutdown();
        assert!(closed.error.is_none() && prompted && cancelled.error.is_none());
        assert!(
            candidate_invalid,
            "cancelled close revived the earlier candidate"
        );
        assert_eq!(state.source, "builtin");
    }

    #[test]
    fn cancelled_material_candidate_is_dropped_before_task_slot_clears() {
        let mut host = TestHost::new_volatile();
        let context = host.worker.active_context().unwrap();
        let root = isolated_root();
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("frame.png"), synthetic_png_rgba([1, 2, 3, 255])).unwrap();
        std::fs::write(root.join("manifest.json"), r#"{"formatVersion":1,"id":"test-pack","version":1,"label":"Test pack","clips":[{"id":"walk","type":"sequence","frames":[{"path":"frame.png","durationMs":10}]}],"actions":[{"id":"walk","label":"Walk","clip":"walk","mode":"loop"}],"defaultAction":"walk"}"#).unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let dropped = Arc::new(AtomicBool::new(false));
        host.worker
            .start_material_load_with_barrier(
                root.display().to_string(),
                context,
                Some(Arc::clone(&barrier)),
                Some(Arc::clone(&dropped)),
            )
            .unwrap();
        barrier.wait();
        let cancel = Arc::clone(&host.worker.material_load.as_ref().unwrap().cancel);
        cancel.store(true, Ordering::Release);
        host.worker.poll_material_load();
        assert!(host.worker.material_load.is_some());
        assert!(!dropped.load(Ordering::Acquire));
        barrier.wait();
        for _ in 0..100 {
            host.worker.poll_material_load();
            if host.worker.material_load.is_none() {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
        assert!(host.worker.material_load.is_none());
        assert!(dropped.load(Ordering::Acquire));
        host.worker.shutdown();
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Published/Unknown 封闭路径同步撤销生成资格：目录按无凭据刷新，
    /// 旧授权作废、凭据投影不可用，陈旧缓存 Key 不再被宿主持有。
    #[test]
    fn closed_credential_path_revokes_generation_eligibility() {
        let mut host = TestHost::new_volatile();
        host.worker.model_key = Some("synthetic-key".into());
        host.worker.advance_generation_catalog_generation();
        let generation_state = |workbench: &Arc<WorkbenchState>| match workbench
            .generation_command(None, GenerationCommand::State)
            .result
        {
            GenerationIpcResult::Ok { reply, .. } => reply.state,
            _ => panic!("state must succeed"),
        };
        let before = generation_state(&host.workbench);
        assert!(
            before
                .presets
                .iter()
                .all(|preset| preset.credential_available)
        );

        // configure_model 的 Published/Unknown 封闭分支调用的同一入口。
        host.worker.close_generation_credentials();
        let after = generation_state(&host.workbench);
        assert!(after.catalog_revision > before.catalog_revision);
        assert!(
            after
                .presets
                .iter()
                .all(|preset| !preset.credential_available),
            "the closed path must revoke projected credential availability"
        );
        assert!(after.bindings.is_empty());
        assert!(
            host.worker.model_key.is_some(),
            "chat-side key state is unchanged"
        );
        host.worker.shutdown();
    }

    const C1_PERSONA: &str =
        "离线验收人设：本机离线验收伙伴；回答必须标明离线验收，不冒充真实模型。";

    fn parameter(name: &str, kind: &str, value: serde_json::Value) -> ParameterView {
        ParameterView {
            name: name.into(),
            kind: kind.into(),
            value,
        }
    }

    fn create_connection_command(
        name: &str,
        endpoint: &str,
        endpoint_kind: &str,
        expected_connections_revision: u64,
        api_key: Option<&str>,
    ) -> ChatCommand {
        ChatCommand::CreateConnection {
            name: name.into(),
            protocol: "openai-compatible".into(),
            endpoint: endpoint.into(),
            endpoint_kind: endpoint_kind.into(),
            expected_connections_revision,
            api_key: RequiredNullableString::Present(api_key.map(str::to_owned)),
        }
    }

    fn update_connection_command(
        id: &str,
        expected_version: u64,
        expected_connections_revision: u64,
        name: &str,
        endpoint: &str,
        api_key: Option<&str>,
    ) -> ChatCommand {
        ChatCommand::UpdateConnection {
            id: id.into(),
            expected_version,
            expected_connections_revision,
            name: name.into(),
            protocol: "openai-compatible".into(),
            endpoint: endpoint.into(),
            endpoint_kind: "service_root".into(),
            api_key: RequiredNullableString::Present(api_key.map(str::to_owned)),
        }
    }

    fn delete_connection_command(
        id: &str,
        expected_version: u64,
        expected_connections_revision: u64,
    ) -> ChatCommand {
        ChatCommand::DeleteConnection {
            id: id.into(),
            expected_version,
            expected_connections_revision,
        }
    }

    /// 按给定版本构造绑定命令；既有测试在最新快照上选中连接，过期表单另行显式给版本。
    fn bind_usage_command(
        connection_id: &str,
        expected_version: u64,
        model: &str,
        parameters: Vec<ParameterView>,
        persona: &str,
        allow_transmission: bool,
    ) -> ChatCommand {
        ChatCommand::BindChatUsage {
            connection_id: connection_id.into(),
            expected_connection_version: expected_version,
            model: model.into(),
            parameters,
            persona: persona.into(),
            allow_transmission,
        }
    }

    fn error_code(result: DispatchResult) -> String {
        result.error.expect("command is rejected").code
    }

    /// 只记录请求原文并返回合成回复的回环服务；不预设 Key 或路径。
    fn recording_reply_server() -> (SocketAddr, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let request = read_synthetic_request(&mut stream);
            let body = r#"{"choices":[{"message":{"content":"synthetic connection reply"}}]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).unwrap();
            request
        });
        (address, server)
    }

    fn settle_external(host: &mut TestHost, server: thread::JoinHandle<String>) -> String {
        let deadline = Instant::now() + Duration::from_secs(8);
        while host.snapshot().chat.status == "sending" && Instant::now() < deadline {
            host.worker.poll_external_request();
            thread::sleep(Duration::from_millis(5));
        }
        let request = server.join().unwrap();
        assert_eq!(host.snapshot().chat.status, "ready");
        assert!(
            host.snapshot()
                .chat
                .messages
                .iter()
                .any(|message| message.text.contains("synthetic connection reply"))
        );
        request
    }

    /// 回环服务：按到达顺序记录每条请求原文，逐条以脚本应答；脚本项为 `None` 时
    /// 读完请求即断开。脚本用完后继续接收并记录，供断言请求只到达一次。
    struct ScriptedLoopback {
        address: SocketAddr,
        requests: mpsc::Receiver<String>,
        stop: Arc<AtomicBool>,
        server: Option<thread::JoinHandle<()>>,
    }

    impl ScriptedLoopback {
        fn start(script: Vec<Option<(&'static str, String)>>) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let address = listener.local_addr().unwrap();
            let (sender, requests) = mpsc::channel();
            let stop = Arc::new(AtomicBool::new(false));
            let stopping = Arc::clone(&stop);
            let server = thread::spawn(move || {
                let mut script = script.into_iter();
                loop {
                    let (mut stream, _) = match listener.accept() {
                        Ok(accepted) => accepted,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            if stopping.load(Ordering::SeqCst) {
                                break;
                            }
                            thread::sleep(Duration::from_millis(2));
                            continue;
                        }
                        Err(error) => panic!("loopback accept failed: {error}"),
                    };
                    // Windows 上接受的套接字继承监听器的非阻塞模式。
                    stream.set_nonblocking(false).unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let request = read_synthetic_request(&mut stream);
                    sender.send(request).unwrap();
                    if let Some((status, body)) = script.next().flatten() {
                        let response = format!(
                            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        stream.write_all(response.as_bytes()).unwrap();
                    }
                }
            });
            Self {
                address,
                requests,
                stop,
                server: Some(server),
            }
        }

        /// 等一个静默窗口确认没有迟到的请求，再收拢服务并返回全部记录。
        fn finish(mut self) -> Vec<String> {
            thread::sleep(Duration::from_millis(250));
            self.stop.store(true, Ordering::SeqCst);
            self.server.take().unwrap().join().unwrap();
            self.requests.try_iter().collect()
        }
    }

    fn reply_script(count: usize, text: &str) -> Vec<Option<(&'static str, String)>> {
        std::iter::repeat_n(
            Some((
                "200 OK",
                format!(
                    r#"{{"choices":[{{"message":{{"content":{}}}}}]}}"#,
                    serde_json::to_string(text).unwrap()
                ),
            )),
            count,
        )
        .collect()
    }

    /// 等待在途请求收口并返回最新快照。
    fn settle(host: &mut TestHost) -> Snapshot {
        let deadline = Instant::now() + Duration::from_secs(8);
        while host.snapshot().chat.status == "sending" && Instant::now() < deadline {
            host.worker.poll_external_request();
            thread::sleep(Duration::from_millis(5));
        }
        host.snapshot()
    }

    fn send_text(host: &mut TestHost, text: &str) -> DispatchResult {
        host.dispatch(guarded_draft(&host.snapshot(), text));
        host.dispatch(guarded_send(&host.snapshot()))
    }

    /// 新建指向回环服务的服务根连接，并把当前伙伴的聊天用途绑定到它。
    fn bind_loopback_usage(
        host: &mut TestHost,
        address: SocketAddr,
        key: &str,
        model: &str,
        parameters: Vec<ParameterView>,
        allow_transmission: bool,
    ) -> String {
        let created = host.dispatch(create_connection_command(
            "Loopback",
            &format!("http://{address}"),
            "service_root",
            host.snapshot().connections_revision,
            Some(key),
        ));
        assert!(
            created.error.is_none(),
            "{:?}",
            created.error.map(|error| error.message)
        );
        let connection_id = host.snapshot().connections[0].id.clone();
        let bound = host.dispatch(bind_usage_command(
            &connection_id,
            host.connection_version(&connection_id),
            model,
            parameters,
            C1_PERSONA,
            allow_transmission,
        ));
        assert!(
            bound.error.is_none(),
            "{:?}",
            bound.error.map(|error| error.message)
        );
        connection_id
    }

    fn request_json(request: &str) -> serde_json::Value {
        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap()
    }

    /// 请求携带的 `Authorization: Bearer` 凭据；未携带时为 `None`。
    fn request_bearer(request: &str) -> Option<String> {
        request.split_once("\r\n\r\n")?.0.lines().find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("authorization")
                .then(|| value.trim().strip_prefix("Bearer ").map(str::to_owned))
                .flatten()
        })
    }

    /// 请求里的消息序列：角色与完整正文，按原顺序。
    fn request_messages(request: &str) -> Vec<(String, String)> {
        request_json(request)["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|message| {
                (
                    message["role"].as_str().unwrap().to_owned(),
                    message["content"].as_str().unwrap().to_owned(),
                )
            })
            .collect()
    }

    #[test]
    fn connection_commands_require_exact_camel_case_fields_and_an_explicit_nullable_key() {
        let created: ChatCommand = serde_json::from_value(serde_json::json!({
            "kind": "create_connection",
            "name": "Synthetic",
            "protocol": "openai-compatible",
            "endpoint": "https://api.example.com",
            "endpointKind": "service_root",
            "expectedConnectionsRevision": 3,
            "apiKey": "synthetic-connection-key"
        }))
        .unwrap();
        assert!(matches!(
            created.clone(),
            ChatCommand::CreateConnection { .. }
        ));
        // apiKey 字段缺失时按“未提供”解析，派发入口明确拒绝而不是当作 null。
        let mut without_key = serde_json::to_value(created.clone()).unwrap();
        without_key.as_object_mut().unwrap().remove("apiKey");
        let missing_key: ChatCommand = serde_json::from_value(without_key).unwrap();
        let mut host = TestHost::new_volatile();
        assert_eq!(error_code(host.dispatch(missing_key)), "api_key_required");
        for invalid in [
            serde_json::json!({
                "kind": "create_connection", "name": "x", "protocol": "p",
                "endpoint": "https://api.example.com", "endpointKind": "service_root",
                "expectedConnectionsRevision": 3, "apiKey": null, "extra": true
            }),
            serde_json::json!({
                "kind": "create_connection", "name": "x", "protocol": "p",
                "endpoint": "https://api.example.com", "endpoint_kind": "service_root",
                "expectedConnectionsRevision": 3, "apiKey": null
            }),
            serde_json::json!({
                "kind": "update_connection", "id": "conn-a", "expectedVersion": 1,
                "name": "x", "protocol": "p", "endpoint": "https://api.example.com",
                "endpointKind": "complete", "apiKey": null
            }),
            serde_json::json!({"kind": "delete_connection", "id": "conn-a", "expectedVersion": 1 }),
            serde_json::json!({
                "kind": "bind_chat_usage", "connectionId": "conn-a", "model": "m",
                "persona": "p", "allowTransmission": false
            }),
            serde_json::json!({
                "kind": "bind_chat_usage", "connectionId": "conn-a", "model": "m",
                "parameters": [{"name": "temperature", "kind": "number", "value": 0.5, "extra": 1}],
                "persona": "p", "allowTransmission": false
            }),
            serde_json::json!({
                "kind": "bind_chat_usage", "connectionId": "conn-a",
                "expected_connection_version": 2, "model": "m", "parameters": [],
                "persona": "p", "allowTransmission": false
            }),
        ] {
            assert!(
                serde_json::from_value::<ChatCommand>(invalid.clone()).is_err(),
                "{invalid}"
            );
        }
        // 绑定必须携带用户选中时的连接版本：缺失时整条命令拒绝解析，不当作任意版本。
        let bound: ChatCommand = serde_json::from_value(serde_json::json!({
            "kind": "bind_chat_usage", "connectionId": "conn-a",
            "expectedConnectionVersion": 2, "model": "m",
            "parameters": [{"name": "temperature", "kind": "number", "value": 0.5}],
            "persona": "p", "allowTransmission": false
        }))
        .unwrap();
        assert!(matches!(
            bound.clone(),
            ChatCommand::BindChatUsage {
                expected_connection_version: 2,
                ..
            }
        ));
        let mut without_version = serde_json::to_value(bound).unwrap();
        without_version
            .as_object_mut()
            .unwrap()
            .remove("expectedConnectionVersion");
        assert!(
            serde_json::from_value::<ChatCommand>(without_version).is_err(),
            "缺少连接版本的绑定不解析"
        );
        // 没有伙伴存储的宿主没有连接目录，命令明确拒绝而不是回落到内联配置。
        let mut host = TestHost::new_volatile();
        assert_eq!(
            error_code(host.dispatch(created)),
            "buddy_storage_unavailable"
        );
        assert!(host.snapshot().connections.is_empty());
    }

    #[test]
    fn connection_catalog_manages_presets_and_lists_every_reference_before_deletion() {
        let mut host = TestHost::new();
        let first = host.snapshot().active_buddy_id.unwrap();
        let initial = host.snapshot();
        assert_eq!(initial.connections_revision, 1);
        assert!(initial.connections.is_empty());
        assert!(initial.chat_usage.is_none());

        let created = host.dispatch(create_connection_command(
            "DeepSeek",
            "https://api.deepseek.com",
            "service_root",
            1,
            Some("synthetic-connection-key"),
        ));
        assert!(created.error.is_none());
        let snapshot = host.snapshot();
        assert_eq!(snapshot.connections_revision, 2);
        assert_eq!(snapshot.connections.len(), 1);
        let connection = snapshot.connections[0].clone();
        assert_eq!(connection.name, "DeepSeek");
        assert_eq!(connection.protocol, "openai-compatible");
        assert_eq!(connection.endpoint, "https://api.deepseek.com");
        assert_eq!(connection.endpoint_kind, "service_root");
        assert_eq!(connection.version, 1);
        assert!(connection.has_api_key);
        assert!(connection.used_by.is_empty());
        assert!(
            snapshot.buddy_commit.is_none(),
            "目录提交不改动伙伴档案，不签发档案回执"
        );
        assert_eq!(
            error_code(host.dispatch(create_connection_command(
                "Stale",
                "https://api.example.com",
                "service_root",
                1,
                None
            ))),
            "connection_context_stale"
        );
        assert_eq!(host.snapshot().connections.len(), 1);

        // 两个伙伴引用同一连接，各自使用不同模型与参数。
        let second = host.create_buddy("second", "second persona");
        let bound = host.dispatch(bind_usage_command(
            &connection.id,
            host.connection_version(&connection.id),
            "deepseek-chat",
            vec![parameter("temperature", "number", serde_json::json!(0.7))],
            "second persona",
            false,
        ));
        assert!(bound.error.is_none());
        let snapshot = host.snapshot();
        let usage = snapshot.chat_usage.clone().unwrap();
        assert_eq!(usage.source, "connection");
        assert_eq!(usage.connection_id.as_deref(), Some(connection.id.as_str()));
        assert_eq!(usage.endpoint, "https://api.deepseek.com/chat/completions");
        assert_eq!(usage.model, "deepseek-chat");
        assert_eq!(usage.parameters.len(), 1);
        assert_eq!(
            snapshot.buddy_commit.clone().unwrap().kind,
            "bind_chat_usage"
        );
        assert!(!snapshot.external_transmission_allowed);

        host.switch_buddy(&first);
        let bound = host.dispatch(bind_usage_command(
            &connection.id,
            host.connection_version(&connection.id),
            "deepseek-flash",
            vec![parameter("max_tokens", "integer", serde_json::json!("512"))],
            C1_PERSONA,
            true,
        ));
        assert!(bound.error.is_none());
        let snapshot = host.snapshot();
        assert!(snapshot.external_transmission_allowed);
        let settings = snapshot.model_settings.clone().unwrap();
        assert!(settings.has_api_key);
        assert_eq!(
            settings.endpoint,
            "https://api.deepseek.com/chat/completions"
        );
        assert_eq!(settings.model, "deepseek-flash");
        let usage = snapshot.chat_usage.clone().unwrap();
        assert_eq!(usage.model, "deepseek-flash");
        assert_eq!(usage.parameters.len(), 1);
        assert_eq!(usage.parameters[0].name, "max_tokens");
        assert_eq!(snapshot.active_preset, connection.id);
        let uses = &snapshot.connections[0].used_by;
        assert_eq!(uses.len(), 2);
        assert_eq!(uses[0].kind, "buddy_chat");
        assert_eq!(uses[0].buddy_label, "离线验收伙伴");
        assert_eq!(uses[1].buddy_id, second);
        assert_eq!(uses[1].buddy_label, "second");

        // 删除被引用的连接：拒绝并列出全部引用位置，目录保持不变。
        let blocked = host.dispatch(delete_connection_command(
            &connection.id,
            connection.version,
            snapshot.connections_revision,
        ));
        let error = blocked
            .error
            .expect("referenced connection cannot be deleted");
        assert_eq!(error.code, "connection_in_use");
        assert!(error.message.contains("离线验收伙伴"), "{}", error.message);
        assert!(error.message.contains("second"), "{}", error.message);
        assert_eq!(error.disposition, "not_executed");
        assert_eq!(host.snapshot().connections.len(), 1);
        assert_eq!(
            host.snapshot().connections[0].used_by.len(),
            2,
            "失败的删除不留下失效绑定"
        );

        // 第一个伙伴改用另一条连接后仍剩一处引用；两处都解除后才能删除。
        let revision = host.snapshot().connections_revision;
        host.dispatch(create_connection_command(
            "Other",
            "https://other.example.com",
            "service_root",
            revision,
            None,
        ));
        let other = host.snapshot().connections[1].id.clone();
        assert!(
            host.dispatch(bind_usage_command(
                &other,
                host.connection_version(&other),
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                false
            ))
            .error
            .is_none()
        );
        let snapshot = host.snapshot();
        let still_blocked = host.dispatch(delete_connection_command(
            &connection.id,
            connection.version,
            snapshot.connections_revision,
        ));
        let error = still_blocked.error.unwrap();
        assert_eq!(error.code, "connection_in_use");
        assert!(error.message.contains("second"));
        assert!(!error.message.contains("离线验收伙伴"), "{}", error.message);
        host.switch_buddy(&second);
        assert!(
            host.dispatch(bind_usage_command(
                &other,
                host.connection_version(&other),
                "deepseek-chat",
                vec![],
                "second persona",
                false
            ))
            .error
            .is_none()
        );
        let snapshot = host.snapshot();
        let deleted = host.dispatch(delete_connection_command(
            &connection.id,
            connection.version,
            snapshot.connections_revision,
        ));
        assert!(deleted.error.is_none());
        let snapshot = host.snapshot();
        assert_eq!(snapshot.connections.len(), 1);
        assert_eq!(snapshot.connections[0].id, other);
        assert_eq!(snapshot.connections[0].used_by.len(), 2);
        assert_eq!(
            snapshot.buddy_commit.clone().unwrap().kind,
            "bind_chat_usage",
            "目录提交不改动伙伴档案，不签发新的档案回执"
        );
        assert_eq!(
            error_code(host.dispatch(delete_connection_command(
                &connection.id,
                connection.version,
                snapshot.connections_revision
            ))),
            "connection_not_found"
        );
    }

    #[test]
    fn connection_edit_rebinds_referencing_buddies_and_never_reuses_a_key_across_addresses() {
        let mut host = TestHost::new();
        let first = host.snapshot().active_buddy_id.unwrap();
        assert!(
            host.dispatch(create_connection_command(
                "Shared",
                "https://api.example.com",
                "service_root",
                1,
                Some("synthetic-key")
            ))
            .error
            .is_none()
        );
        let connection = host.snapshot().connections[0].clone();
        assert!(
            host.dispatch(bind_usage_command(
                &connection.id,
                host.connection_version(&connection.id),
                "model-a",
                vec![],
                C1_PERSONA,
                true
            ))
            .error
            .is_none()
        );
        let second = host.create_buddy("second", "second persona");
        assert!(
            host.dispatch(bind_usage_command(
                &connection.id,
                host.connection_version(&connection.id),
                "model-b",
                vec![],
                "second persona",
                true
            ))
            .error
            .is_none()
        );
        assert!(host.snapshot().external_transmission_allowed);

        // 地址变化却没有明确替换或清除 Key：拒绝，不把旧凭据发往新地址。
        let revision = host.snapshot().connections_revision;
        let refused = host.dispatch(update_connection_command(
            &connection.id,
            connection.version,
            revision,
            "Shared",
            "https://api.example.com/v1",
            None,
        ));
        assert_eq!(error_code(refused), "api_key_required");
        assert_eq!(
            host.snapshot().connections[0].endpoint,
            "https://api.example.com"
        );
        assert!(host.snapshot().external_transmission_allowed);

        // 只改名称：Key 与发送许可保留，引用伙伴的档案版本被推进并签发回执。
        let buddies_before = host.snapshot().buddies_revision;
        let renamed = host.dispatch(update_connection_command(
            &connection.id,
            connection.version,
            revision,
            "Renamed",
            "https://api.example.com",
            None,
        ));
        assert!(renamed.error.is_none());
        let snapshot = host.snapshot();
        assert_eq!(snapshot.connections[0].name, "Renamed");
        assert_eq!(snapshot.connections[0].version, 2);
        assert!(snapshot.connections[0].has_api_key);
        assert!(snapshot.external_transmission_allowed);
        assert_eq!(snapshot.buddies_revision, buddies_before + 1);
        assert_eq!(snapshot.buddy_commit.unwrap().kind, "update_connection");

        // 改地址并显式清除 Key：两个引用伙伴都按新地址重新绑定，许可收回。
        let moved = host.dispatch(update_connection_command(
            &connection.id,
            2,
            snapshot.connections_revision,
            "Renamed",
            "https://api.example.com/v1",
            Some(""),
        ));
        assert!(moved.error.is_none());
        let snapshot = host.snapshot();
        assert!(!snapshot.connections[0].has_api_key);
        assert_eq!(
            snapshot.connections[0].endpoint,
            "https://api.example.com/v1"
        );
        assert!(!snapshot.external_transmission_allowed);
        assert_eq!(
            snapshot.chat_usage.clone().unwrap().endpoint,
            "https://api.example.com/v1/chat/completions"
        );
        let settings = snapshot.model_settings.clone().unwrap();
        assert_eq!(
            settings.endpoint,
            "https://api.example.com/v1/chat/completions"
        );
        assert!(!settings.has_api_key);
        assert!(!settings.allow_transmission);
        host.dispatch(guarded_draft(&host.snapshot(), "synthetic request body"));
        assert_eq!(
            error_code(host.dispatch(guarded_send(&host.snapshot()))),
            "api_key_required"
        );
        host.switch_buddy(&second);
        let snapshot = host.snapshot();
        assert!(!snapshot.external_transmission_allowed);
        assert_eq!(
            snapshot.chat_usage.clone().unwrap().endpoint,
            "https://api.example.com/v1/chat/completions"
        );
        host.switch_buddy(&first);

        // 过期版本或修订、无效地址、重复追加的根地址和尚不支持聊天的协议都被拒绝。
        let snapshot = host.snapshot();
        let revision = snapshot.connections_revision;
        assert_eq!(
            error_code(host.dispatch(delete_connection_command(
                &connection.id,
                connection.version,
                revision
            ))),
            "connection_stale"
        );
        assert_eq!(
            error_code(host.dispatch(update_connection_command(
                &connection.id,
                3,
                revision - 1,
                "Stale",
                "https://api.example.com/v1",
                None
            ))),
            "connection_context_stale"
        );
        assert_eq!(
            error_code(host.dispatch(update_connection_command(
                "conn-missing",
                1,
                revision,
                "Missing",
                "https://api.example.com",
                None
            ))),
            "connection_not_found"
        );
        for endpoint in [
            "http://example.com",
            "https://api.example.com/chat/completions",
        ] {
            let refused = host.dispatch(ChatCommand::UpdateConnection {
                id: connection.id.clone(),
                expected_version: 3,
                expected_connections_revision: revision,
                name: "Invalid".into(),
                protocol: "openai-compatible".into(),
                endpoint: endpoint.into(),
                endpoint_kind: "service_root".into(),
                api_key: RequiredNullableString::Present(Some(String::new())),
            });
            let error = refused.error.unwrap();
            assert_eq!(error.code, "connection_invalid", "{endpoint}");
            assert_eq!(error.disposition, "not_executed");
        }
        let unadapted = host.dispatch(ChatCommand::UpdateConnection {
            id: connection.id.clone(),
            expected_version: 3,
            expected_connections_revision: revision,
            name: "Relay".into(),
            protocol: "custom-relay".into(),
            endpoint: "https://api.example.com/v1".into(),
            endpoint_kind: "service_root".into(),
            api_key: RequiredNullableString::Present(Some("synthetic-key".into())),
        });
        assert_eq!(error_code(unadapted), "connection_protocol_unsupported");
        let snapshot = host.snapshot();
        assert_eq!(snapshot.connections[0].name, "Renamed");
        assert_eq!(snapshot.connections[0].version, 3);
    }

    #[test]
    fn connection_key_and_transmission_consent_do_not_survive_reopen() {
        let root = isolated_root();
        let (connection_id, buddy_id) = {
            let mut host = TestHost::with_root(root.clone(), 1);
            let buddy_id = host.snapshot().active_buddy_id.unwrap();
            assert!(
                host.dispatch(create_connection_command(
                    "DeepSeek",
                    "https://api.deepseek.com",
                    "service_root",
                    1,
                    Some("synthetic-connection-key")
                ))
                .error
                .is_none()
            );
            let connection_id = host.snapshot().connections[0].id.clone();
            assert!(
                host.dispatch(bind_usage_command(
                    &connection_id,
                    host.connection_version(&connection_id),
                    "deepseek-flash",
                    vec![parameter("temperature", "number", serde_json::json!(0.3))],
                    C1_PERSONA,
                    true
                ))
                .error
                .is_none()
            );
            let snapshot = host.snapshot();
            assert!(snapshot.connections[0].has_api_key);
            assert!(snapshot.external_transmission_allowed);
            assert!(snapshot.model_settings.clone().unwrap().has_api_key);
            let preserved = host.preserve_root();
            assert_eq!(preserved, root, "存档根跨重启保持同一目录");
            (connection_id, buddy_id)
        };

        // 重开：非秘密配置恢复，Key 与发送许可都不恢复。
        let mut host = TestHost::with_root(root, 2);
        let snapshot = host.snapshot();
        assert_eq!(snapshot.active_buddy_id.as_deref(), Some(buddy_id.as_str()));
        assert_eq!(snapshot.connections.len(), 1);
        let restored = &snapshot.connections[0];
        assert_eq!(restored.id, connection_id);
        assert_eq!(restored.name, "DeepSeek");
        assert_eq!(restored.endpoint, "https://api.deepseek.com");
        assert_eq!(restored.endpoint_kind, "service_root");
        assert_eq!(restored.version, 1);
        assert!(!restored.has_api_key);
        assert_eq!(restored.used_by.len(), 1);
        assert!(!snapshot.external_transmission_allowed);
        let settings = snapshot.model_settings.clone().unwrap();
        assert!(!settings.has_api_key);
        assert!(!settings.allow_transmission);
        assert_eq!(
            settings.endpoint,
            "https://api.deepseek.com/chat/completions"
        );
        let usage = snapshot.chat_usage.clone().unwrap();
        assert_eq!(usage.model, "deepseek-flash");
        assert_eq!(usage.parameters.len(), 1);
        assert_eq!(usage.parameters[0].value, serde_json::json!(0.3));

        // 没有本次进程的 Key 就不能授予发送许可；补上 Key 后可以。
        assert_eq!(
            error_code(host.dispatch(bind_usage_command(
                &connection_id,
                host.connection_version(&connection_id),
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                true
            ))),
            "api_key_required"
        );
        assert!(!host.snapshot().external_transmission_allowed);
        assert!(
            host.dispatch(update_connection_command(
                &connection_id,
                1,
                2,
                "DeepSeek",
                "https://api.deepseek.com",
                Some("synthetic-connection-key")
            ))
            .error
            .is_none()
        );
        assert!(host.snapshot().connections[0].has_api_key);
        assert!(
            host.dispatch(bind_usage_command(
                &connection_id,
                host.connection_version(&connection_id),
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                true
            ))
            .error
            .is_none()
        );
        assert!(host.snapshot().external_transmission_allowed);
    }

    #[test]
    fn bound_usage_rejects_legacy_inline_commands_and_validates_parameters() {
        let mut host = TestHost::new();
        assert!(
            host.dispatch(create_connection_command(
                "Shared",
                "https://api.example.com",
                "service_root",
                1,
                Some("synthetic-key")
            ))
            .error
            .is_none()
        );
        let connection_id = host.snapshot().connections[0].id.clone();
        for (parameters, code) in [
            (
                vec![parameter("temperature", "number", serde_json::json!("0.7"))],
                "invalid_parameters",
            ),
            (
                vec![parameter("max_tokens", "integer", serde_json::json!(512))],
                "invalid_parameters",
            ),
            (
                vec![parameter(
                    "seed",
                    "integer",
                    serde_json::json!("9223372036854775808"),
                )],
                "invalid_parameters",
            ),
            (
                vec![parameter("stream", "boolean", serde_json::json!(true))],
                "unsupported_parameter",
            ),
            (
                vec![parameter("temperature", "number", serde_json::json!(2.5))],
                "unsupported_parameter",
            ),
            (
                vec![
                    parameter("top_p", "number", serde_json::json!(0.1)),
                    parameter("top_p", "number", serde_json::json!(0.2)),
                ],
                "invalid_parameters",
            ),
            (
                (0..17)
                    .map(|index| {
                        parameter(&format!("p{index:02}"), "number", serde_json::json!(0.1))
                    })
                    .collect(),
                "invalid_parameters",
            ),
        ] {
            let refused = host.dispatch(bind_usage_command(
                &connection_id,
                host.connection_version(&connection_id),
                "deepseek-flash",
                parameters.clone(),
                C1_PERSONA,
                false,
            ));
            let error = refused.error.expect("invalid usage is rejected");
            assert_eq!(error.code, code, "{parameters:?}");
            assert_eq!(error.disposition, "not_executed");
        }
        assert!(
            host.snapshot().chat_usage.is_none(),
            "被拒绝的绑定不留下用途"
        );
        assert_eq!(
            error_code(host.dispatch(bind_usage_command(
                "conn-missing",
                1,
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                false
            ))),
            "connection_not_found"
        );
        assert_eq!(
            error_code(host.dispatch(bind_usage_command(
                &connection_id,
                host.connection_version(&connection_id),
                "",
                vec![],
                C1_PERSONA,
                false
            ))),
            "model_configuration"
        );

        let bound = host.dispatch(bind_usage_command(
            &connection_id,
            host.connection_version(&connection_id),
            "deepseek-flash",
            vec![parameter(
                "seed",
                "integer",
                serde_json::json!("9007199254740993"),
            )],
            C1_PERSONA,
            false,
        ));
        assert!(bound.error.is_none());
        let usage = host.snapshot().chat_usage.clone().unwrap();
        assert_eq!(usage.parameters[0].kind, "integer");
        assert_eq!(
            usage.parameters[0].value,
            serde_json::json!("9007199254740993")
        );

        // 旧的内联命令不能把连接用途覆盖成内联端点。
        assert_eq!(
            error_code(host.dispatch(configure_command(
                "http://127.0.0.1:9/v1/chat/completions".into(),
                false,
                None
            ))),
            "usage_bound_to_connection"
        );
        assert_eq!(
            error_code(host.dispatch(ChatCommand::SelectPreset {
                id: "offline-echo".into()
            })),
            "usage_bound_to_connection"
        );
        // 重复选择当前连接是空操作，沿用旧版对当前预设的行为。
        assert!(
            host.dispatch(ChatCommand::SelectPreset {
                id: connection_id.clone()
            })
            .error
            .is_none()
        );
        let usage = host.snapshot().chat_usage.clone().unwrap();
        assert_eq!(usage.source, "connection");
        assert_eq!(usage.connection_id.as_deref(), Some(connection_id.as_str()));
    }

    #[test]
    fn connection_usage_sends_to_the_resolved_chat_path_with_the_connection_key() {
        // 服务根地址：宿主解析出唯一的聊天路径，不重复追加。
        let (address, server) = recording_reply_server();
        let mut host = TestHost::new();
        assert!(
            host.dispatch(create_connection_command(
                "Loopback",
                &format!("http://{address}"),
                "service_root",
                1,
                Some("synthetic-connection-key")
            ))
            .error
            .is_none()
        );
        let connection_id = host.snapshot().connections[0].id.clone();
        assert!(
            host.dispatch(bind_usage_command(
                &connection_id,
                host.connection_version(&connection_id),
                "deepseek-flash",
                vec![parameter("temperature", "number", serde_json::json!(0.2))],
                C1_PERSONA,
                true
            ))
            .error
            .is_none()
        );
        host.dispatch(guarded_draft(&host.snapshot(), "synthetic request body"));
        assert!(
            host.dispatch(guarded_send(&host.snapshot()))
                .error
                .is_none()
        );
        let request = settle_external(&mut host, server);
        assert!(
            request.starts_with("POST /chat/completions HTTP/1.1"),
            "{request}"
        );
        assert!(
            request
                .to_ascii_lowercase()
                .contains("authorization: bearer synthetic-connection-key")
        );
        assert!(request.contains(r#""model":"deepseek-flash""#), "{request}");

        // 历史完整端点：原样发送，永不追加路径。
        let (address, server) = recording_reply_server();
        let revision = host.snapshot().connections_revision;
        assert!(
            host.dispatch(ChatCommand::CreateConnection {
                name: "Legacy".into(),
                protocol: "openai-compatible".into(),
                endpoint: format!("http://{address}/v1/chat/completions"),
                endpoint_kind: "complete".into(),
                expected_connections_revision: revision,
                api_key: RequiredNullableString::Present(Some("synthetic-legacy-key".into())),
            })
            .error
            .is_none()
        );
        let legacy = host.snapshot().connections[1].id.clone();
        assert_eq!(host.snapshot().connections[1].endpoint_kind, "complete");
        assert!(
            host.dispatch(bind_usage_command(
                &legacy,
                host.connection_version(&legacy),
                "legacy-model",
                vec![],
                C1_PERSONA,
                true
            ))
            .error
            .is_none()
        );
        assert_eq!(
            host.snapshot().chat_usage.clone().unwrap().endpoint,
            format!("http://{address}/v1/chat/completions")
        );
        assert_eq!(host.snapshot().connections[1].used_by.len(), 1);
        assert!(host.snapshot().connections[0].used_by.is_empty());
        host.dispatch(guarded_draft(&host.snapshot(), "synthetic legacy body"));
        assert!(
            host.dispatch(guarded_send(&host.snapshot()))
                .error
                .is_none()
        );
        let request = settle_external(&mut host, server);
        assert!(
            request.starts_with("POST /v1/chat/completions HTTP/1.1"),
            "{request}"
        );
        assert!(
            request
                .to_ascii_lowercase()
                .contains("authorization: bearer synthetic-legacy-key")
        );
        assert!(request.contains(r#""model":"legacy-model""#), "{request}");
    }

    #[test]
    fn connection_usage_parameters_reach_the_body_and_the_second_round_carries_history() {
        let server = ScriptedLoopback::start(reply_script(2, "synthetic connection reply"));
        let mut host = TestHost::new();
        let connection_id = bind_loopback_usage(
            &mut host,
            server.address,
            "synthetic-connection-key",
            "deepseek-flash",
            vec![
                parameter("frequency_penalty", "number", serde_json::json!(0.5)),
                parameter("max_tokens", "integer", serde_json::json!("512")),
                parameter("presence_penalty", "number", serde_json::json!(-0.5)),
                // 超出 JavaScript 安全整数范围：线格式用十进制字符串，发送时仍是精确整数。
                parameter("seed", "integer", serde_json::json!("9007199254740995")),
                parameter("reasoning_effort", "text", serde_json::json!("low")),
                parameter("temperature", "number", serde_json::json!(0.2)),
                parameter("top_p", "number", serde_json::json!(1)),
            ],
            true,
        );
        assert!(
            send_text(&mut host, "first synthetic question")
                .error
                .is_none()
        );
        assert_eq!(settle(&mut host).chat.status, "ready");
        assert!(
            send_text(&mut host, "second synthetic question")
                .error
                .is_none()
        );
        let snapshot = settle(&mut host);
        let requests = server.finish();
        assert_eq!(requests.len(), 2);
        for request in &requests {
            assert!(
                request.starts_with("POST /chat/completions HTTP/1.1"),
                "{request}"
            );
            assert_eq!(
                request_bearer(request).as_deref(),
                Some("synthetic-connection-key")
            );
            let body = request_json(request);
            assert_eq!(body["model"], "deepseek-flash");
            // 整数按 JSON 整数发送，不沿用线格式里的十进制字符串。
            assert_eq!(body["max_tokens"].as_i64(), Some(512));
            assert_eq!(body["seed"].as_i64(), Some(9_007_199_254_740_995));
            assert_eq!(body["temperature"].as_f64(), Some(0.2));
            assert_eq!(body["top_p"].as_f64(), Some(1.0));
            assert_eq!(body["frequency_penalty"].as_f64(), Some(0.5));
            assert_eq!(body["presence_penalty"].as_f64(), Some(-0.5));
            assert_eq!(body["reasoning_effort"], "low");
            assert_eq!(body["stream"], false);
        }
        // 第一轮只有人设与本轮消息；第二轮携带第一轮的用户消息与回复。
        assert_eq!(
            request_messages(&requests[0]),
            vec![
                ("system".to_owned(), C1_PERSONA.to_owned()),
                ("user".to_owned(), "first synthetic question".to_owned()),
            ]
        );
        assert_eq!(
            request_messages(&requests[1]),
            vec![
                ("system".to_owned(), C1_PERSONA.to_owned()),
                ("user".to_owned(), "first synthetic question".to_owned()),
                (
                    "assistant".to_owned(),
                    "synthetic connection reply".to_owned()
                ),
                ("user".to_owned(), "second synthetic question".to_owned()),
            ]
        );
        assert_eq!(snapshot.chat.messages.len(), 4);
        assert_eq!(snapshot.chat.messages[3].text, "synthetic connection reply");
        // 聊天连接的 Key 只服务于伙伴聊天用途：工作台的凭据投影仍为空。
        assert!(host.worker.active_generation_key().is_none());
        assert!(connection_view(&snapshot, &connection_id).has_api_key);
        assert!(snapshot.model_settings.unwrap().has_api_key);
    }

    #[test]
    fn connection_send_refusals_open_no_connection() {
        let server = ScriptedLoopback::start(Vec::new());
        let mut host = TestHost::new();
        let connection_id = bind_loopback_usage(
            &mut host,
            server.address,
            "synthetic-connection-key",
            "deepseek-flash",
            vec![],
            false,
        );

        // 未授予发送许可：受理前拒绝，草稿保留。
        let refused = send_text(&mut host, "synthetic request body");
        assert_eq!(
            refused.error.expect("no consent").code,
            "transmission_denied"
        );
        assert_eq!(host.snapshot().chat.draft, "synthetic request body");

        // 连接的 Key 被清除：同样在受理前拒绝，不以空 Key 联网。
        assert!(
            host.dispatch(bind_usage_command(
                &connection_id,
                host.connection_version(&connection_id),
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                true
            ))
            .error
            .is_none()
        );
        let snapshot = host.snapshot();
        let cleared = host.dispatch(update_connection_command(
            &connection_id,
            snapshot.connections[0].version,
            snapshot.connections_revision,
            "Loopback",
            &format!("http://{}", server.address),
            Some(""),
        ));
        assert!(cleared.error.is_none());
        let refused = send_text(&mut host, "synthetic request body");
        assert_eq!(
            refused.error.expect("no usable key").code,
            "api_key_required"
        );

        let snapshot = host.snapshot();
        assert_eq!(snapshot.chat.status, "ready");
        assert!(snapshot.chat.messages.is_empty());
        assert_eq!(snapshot.chat.draft, "synthetic request body");
        assert!(host.worker.model_requests.is_empty());
        assert!(server.finish().is_empty());
    }

    #[test]
    fn wrong_key_and_wrong_model_are_locatable_and_each_reaches_the_service_once() {
        let server = ScriptedLoopback::start(vec![
            Some((
                "401 Unauthorized",
                r#"{"error":{"message":"Authentication Fails"}}"#.to_owned(),
            )),
            Some((
                "400 Bad Request",
                r#"{"error":{"message":"Model Not Exist","type":"invalid_request_error"}}"#
                    .to_owned(),
            )),
            Some((
                "200 OK",
                r#"{"choices":[{"message":{"content":"synthetic connection reply"}}]}"#.to_owned(),
            )),
        ]);
        let mut host = TestHost::new();
        let connection_id = bind_loopback_usage(
            &mut host,
            server.address,
            "synthetic-wrong-key",
            "deepseek-flash",
            vec![],
            true,
        );

        // 错误 Key：认证失败是确定失败，提示指向凭据。
        assert!(send_text(&mut host, "synthetic question").error.is_none());
        let snapshot = settle(&mut host);
        assert_eq!(snapshot.chat.status, "failed");
        assert_eq!(snapshot.chat.failure.as_deref(), Some("send_failed"));
        assert!(
            snapshot
                .notice
                .as_deref()
                .is_some_and(|notice| notice.contains("认证失败"))
        );

        // 同址轮换为正确 Key 后由用户显式重发；错误模型：服务以 4xx 拒绝，提示指向模型。
        let snapshot = host.snapshot();
        let rotated = host.dispatch(update_connection_command(
            &connection_id,
            snapshot.connections[0].version,
            snapshot.connections_revision,
            "Loopback",
            &format!("http://{}", server.address),
            Some("synthetic-connection-key"),
        ));
        assert!(rotated.error.is_none());
        assert!(host.snapshot().external_transmission_allowed);
        assert!(send_text(&mut host, "synthetic question").error.is_none());
        let snapshot = settle(&mut host);
        assert_eq!(snapshot.chat.status, "failed");
        assert_eq!(snapshot.chat.failure.as_deref(), Some("send_failed"));
        assert!(
            snapshot
                .notice
                .as_deref()
                .is_some_and(|notice| notice.contains("模型服务拒绝请求"))
        );

        // 改正模型后再次显式重发成功；三次请求各只到达一次，没有自动重发。
        assert!(
            host.dispatch(bind_usage_command(
                &connection_id,
                host.connection_version(&connection_id),
                "deepseek-chat",
                vec![],
                C1_PERSONA,
                true
            ))
            .error
            .is_none()
        );
        assert!(send_text(&mut host, "synthetic question").error.is_none());
        let snapshot = settle(&mut host);
        assert_eq!(snapshot.chat.status, "ready");
        assert!(host.worker.model_requests.is_empty());

        let requests = server.finish();
        assert_eq!(requests.len(), 3);
        let bearers = requests
            .iter()
            .map(|request| request_bearer(request).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            bearers,
            [
                "synthetic-wrong-key",
                "synthetic-connection-key",
                "synthetic-connection-key"
            ]
        );
        let models = requests
            .iter()
            .map(|request| request_json(request)["model"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(
            models,
            ["deepseek-flash", "deepseek-flash", "deepseek-chat"]
        );
        assert!(
            requests
                .iter()
                .all(|request| request.starts_with("POST /chat/completions HTTP/1.1"))
        );
    }

    #[test]
    fn unknown_connection_result_is_reported_once_and_blocks_a_resend() {
        let server =
            ScriptedLoopback::start(vec![Some(("500 Internal Server Error", "{}".to_owned()))]);
        let mut host = TestHost::new();
        bind_loopback_usage(
            &mut host,
            server.address,
            "synthetic-connection-key",
            "deepseek-flash",
            vec![],
            true,
        );
        assert!(send_text(&mut host, "synthetic question").error.is_none());
        let snapshot = settle(&mut host);
        assert_eq!(snapshot.chat.status, "unknown");
        assert_eq!(snapshot.chat.failure.as_deref(), Some("send_unknown"));
        assert!(
            snapshot
                .notice
                .as_deref()
                .is_some_and(|notice| notice.contains("未知"))
        );
        assert!(
            host.worker.model_requests.is_empty(),
            "the unknown result was delivered once"
        );

        // 未知不自动重发：新的发送在受理前被拒绝。
        let blocked = send_text(&mut host, "do not replay");
        assert_eq!(
            blocked.error.expect("unknown blocks a resend").code,
            "send_unknown"
        );
        assert!(host.worker.model_requests.is_empty());
        assert_eq!(server.finish().len(), 1);
    }

    #[test]
    fn unknown_wrong_model_keeps_session_isolated_and_recovers_in_explicit_new_session() {
        let server = ScriptedLoopback::start(vec![
            Some(("500 Internal Server Error", "{}".to_owned())),
            Some((
                "200 OK",
                r#"{"choices":[{"message":{"content":"synthetic isolated recovery reply"}}]}"#
                    .to_owned(),
            )),
        ]);
        let root = isolated_root();
        let mut host = TestHost::with_root(root, 1);
        let connection_id = bind_loopback_usage(
            &mut host,
            server.address,
            "synthetic-connection-key",
            "c4-invalid-model",
            vec![],
            true,
        );
        let first_session = host.snapshot().active_session_id.clone().unwrap();

        // 错误模型遇到 5xx：明确报告服务端错误（5xx）而非误报超时/断连，且原会话进入 Unknown 隔离。
        assert!(send_text(&mut host, "first unknown turn").error.is_none());
        let unknown = settle(&mut host);
        assert_eq!(unknown.chat.status, "unknown");
        assert_eq!(unknown.chat.failure.as_deref(), Some("send_unknown"));
        assert!(unknown.session_isolation_allowed);
        let notice = unknown.notice.as_deref().unwrap_or("");
        assert!(
            notice.contains("服务端错误（5xx）") && notice.contains("不会自动重发"),
            "unexpected unknown notice: {notice}"
        );
        assert!(!notice.contains("超时或连接中断"));

        // 改回合法模型并显式确认许可：不得自动重发，原会话仍保持 Unknown 且禁止发送。
        assert!(
            host.dispatch(bind_usage_command(
                &connection_id,
                host.connection_version(&connection_id),
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                true,
            ))
            .error
            .is_none()
        );
        let after_fix = host.snapshot();
        assert_eq!(
            after_fix
                .chat_usage
                .as_ref()
                .map(|usage| usage.model.as_str()),
            Some("deepseek-flash")
        );
        assert!(after_fix.external_transmission_allowed);
        assert_eq!(after_fix.chat.status, "unknown");
        assert!(after_fix.session_isolation_allowed);
        let still_blocked = send_text(&mut host, "must not resend in unknown session");
        assert_eq!(
            still_blocked
                .error
                .expect("unknown session remains blocked after model fix")
                .code,
            "send_unknown"
        );
        assert!(host.worker.model_requests.is_empty());

        // 显式新建隔离会话：旧会话保留 Unknown，新会话就绪且尚未出站。
        let before_new = host.snapshot();
        let created = host.dispatch(ChatCommand::NewSession {
            expected_session_id: before_new.active_session_id.clone().unwrap(),
            expected_sessions_revision: before_new.sessions_revision,
        });
        assert!(created.error.is_none());
        let isolated = host.snapshot();
        let second_session = isolated.active_session_id.clone().unwrap();
        assert_ne!(second_session, first_session);
        assert_eq!(isolated.chat.status, "ready");
        assert!(
            isolated
                .sessions
                .iter()
                .any(|session| session.id == first_session && session.status == "unknown")
        );

        // 在新隔离会话手动发送：只发出改回后的合法模型且只带新会话消息，不重放旧 Unknown。
        assert!(send_text(&mut host, "recovered turn").error.is_none());
        let recovered = settle(&mut host);
        assert_eq!(recovered.chat.status, "ready");
        assert_eq!(
            recovered
                .chat
                .messages
                .last()
                .map(|message| message.text.as_str()),
            Some("synthetic isolated recovery reply")
        );

        let requests = server.finish();
        assert_eq!(requests.len(), 2);
        assert_eq!(request_json(&requests[0])["model"], "c4-invalid-model");
        assert_eq!(request_json(&requests[1])["model"], "deepseek-flash");
        assert_eq!(
            request_messages(&requests[1]),
            vec![
                ("system".to_owned(), C1_PERSONA.to_owned()),
                ("user".to_owned(), "recovered turn".to_owned()),
            ]
        );

        // 完全重开：新会话恢复对话，旧会话仍保留 Unknown 隔离，连接与模型保留，Key 与许可清空。
        let preserved = host.preserve_root();
        let mut reopened = TestHost::with_root_at(preserved, 2, 1_800_000_060_000);
        let restored = reopened.snapshot();
        assert_eq!(
            restored.active_session_id.as_deref(),
            Some(second_session.as_str())
        );
        assert_eq!(restored.chat.status, "ready");
        assert_eq!(restored.chat.messages.len(), 2);
        assert!(!restored.external_transmission_allowed);
        assert!(!restored.connections[0].has_api_key);
        assert_eq!(
            restored
                .chat_usage
                .as_ref()
                .map(|usage| usage.model.as_str()),
            Some("deepseek-flash")
        );
        assert!(
            restored
                .sessions
                .iter()
                .any(|session| session.id == first_session && session.status == "unknown")
        );
        let switched = reopened.dispatch(ChatCommand::SwitchSession {
            id: first_session,
            expected_session_id: second_session,
            expected_sessions_revision: restored.sessions_revision,
        });
        assert!(switched.error.is_none());
        let original_restored = reopened.snapshot();
        assert_eq!(original_restored.chat.status, "unknown");
        assert!(original_restored.session_isolation_allowed);
        assert_eq!(
            original_restored
                .chat
                .messages
                .iter()
                .map(|message| (message.role.as_str(), message.text.as_str()))
                .collect::<Vec<_>>(),
            vec![("user", "first unknown turn")]
        );
    }

    #[test]
    fn connection_commands_are_rejected_after_revocation() {
        let root = isolated_root();
        let mut host = TestHost::with_root(root.clone(), 1);
        assert!(
            host.dispatch(create_connection_command(
                "DeepSeek",
                "https://api.deepseek.com",
                "service_root",
                1,
                Some("synthetic-key"),
            ))
            .error
            .is_none()
        );
        let before = host.snapshot();
        let connection = before.connections[0].clone();

        // 撤权后应用不再接受任何操作；连接命令不经过应用，由宿主复验。
        assert!(host.dispatch(ChatCommand::Revoke).error.is_none());
        let revoked = host.snapshot();
        assert!(revoked.revoked);
        assert!(revoked.connections.is_empty());
        assert!(revoked.chat_usage.is_none());
        for command in [
            create_connection_command(
                "After revoke",
                "https://api.example.com",
                "service_root",
                before.connections_revision,
                Some("late-key"),
            ),
            update_connection_command(
                &connection.id,
                connection.version,
                before.connections_revision,
                "DeepSeek",
                "https://api.deepseek.com",
                Some("late-key"),
            ),
            delete_connection_command(
                &connection.id,
                connection.version,
                before.connections_revision,
            ),
            bind_usage_command(
                &connection.id,
                connection.version,
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                false,
            ),
        ] {
            let error = host
                .dispatch(command)
                .error
                .expect("a revoked host rejects connection commands");
            assert_eq!(error.code, "authorization_revoked");
            assert_eq!(error.disposition, "not_executed");
        }
        assert!(host.worker.connection_keys.is_empty(), "撤权后不再接收凭据");

        // 存档未被改动：重开后仍只有撤权前的那一条连接，且没有 Key。
        let preserved = host.preserve_root();
        let host = TestHost::with_root(preserved, 2);
        let catalog = host.snapshot().connections.clone();
        assert_eq!(catalog.len(), 1);
        assert_eq!(catalog[0].id, connection.id);
        assert_eq!(catalog[0].name, "DeepSeek");
        assert_eq!(catalog[0].version, connection.version);
        assert!(!catalog[0].has_api_key);
    }

    #[test]
    fn chat_connection_key_is_unavailable_to_workbench_after_binding_and_switching() {
        use crate::generation::protocol::Purpose;
        let mut host = TestHost::new();
        let first = host.snapshot().active_buddy_id.unwrap();
        assert!(
            host.dispatch(configure_command(
                "http://127.0.0.1:9/v1".into(),
                true,
                Some("synthetic-inline")
            ))
            .error
            .is_none()
        );
        assert!(host.worker.active_generation_key().is_some());
        assert!(
            host.dispatch(create_connection_command(
                "Shared",
                "http://127.0.0.1:9/v1",
                "complete",
                1,
                Some("synthetic-chat")
            ))
            .error
            .is_none()
        );
        let connection = host.snapshot().connections[0].clone();
        let binding = |consent| {
            bind_usage_command(
                &connection.id,
                connection.version,
                "synthetic-model",
                vec![],
                C1_PERSONA,
                consent,
            )
        };
        assert!(host.dispatch(binding(true)).error.is_none());
        assert!(host.worker.active_generation_key().is_none());
        let second = host.create_buddy("Second", "Second persona");
        assert!(host.dispatch(binding(false)).error.is_none());
        host.switch_buddy(&first);
        host.switch_buddy(&second);
        assert!(!host.snapshot().external_transmission_allowed);
        assert!(host.snapshot().connections[0].has_api_key);
        assert!(host.worker.buddy_runtime[&first].api_key.is_none());
        let workbench = &host.workbench;
        let state = |revision, command| match workbench.generation_command(revision, command).result
        {
            GenerationIpcResult::Ok { reply, .. } => reply.state,
            other => panic!("{other:?}"),
        };
        let initial = state(None, GenerationCommand::State);
        let attached = state(
            Some(initial.document_revision),
            GenerationCommand::Attach {
                session: "synthetic-session".into(),
            },
        );
        let document = Some(attached.document_revision);
        let project = state(document, GenerationCommand::SyncProject {
            expected_project_revision: workbench.project_view().revision, expected_context: None,
            project_json: r#"{"format":"moe-buddy-workbench-project","version":1,"name":"synthetic","viewport":{"x":0,"y":0,"k":1},"backgroundMode":"lines","nodes":[],"connections":[]}"#.into(),
        });
        let preset = project
            .presets
            .iter()
            .find(|preset| preset.id == connection.id)
            .unwrap();
        assert!(!preset.credential_available);
        let attempt = workbench.generation_command(
            document,
            GenerationCommand::Authorize {
                context: project.context.unwrap(),
                catalog_revision: project.catalog_revision,
                expected_binding_revision: project.binding_epochs.image,
                preset_id: preset.id.clone(),
                purpose: Purpose::Image,
                model: "synthetic-image".into(),
            },
        );
        assert!(matches!(
            attempt.result,
            GenerationIpcResult::Err {
                code: "credential_unavailable",
                ..
            }
        ));
        assert!(attempt.spawn.is_none());
        host.close();
    }

    #[test]
    fn clearing_a_connection_key_revokes_consent_and_requires_a_new_key() {
        let mut host = TestHost::new();
        assert!(
            host.dispatch(create_connection_command(
                "Shared",
                "https://api.example.com",
                "service_root",
                1,
                Some("synthetic-key"),
            ))
            .error
            .is_none()
        );
        let connection = host.snapshot().connections[0].clone();
        assert!(
            host.dispatch(bind_usage_command(
                &connection.id,
                host.connection_version(&connection.id),
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                true
            ))
            .error
            .is_none()
        );
        assert!(host.snapshot().external_transmission_allowed);

        // 同址清除 Key：发送许可以可用 Key 为前提，引用伙伴的许可一并收回。
        let snapshot = host.snapshot();
        let cleared = host.dispatch(update_connection_command(
            &connection.id,
            connection.version,
            snapshot.connections_revision,
            "Shared",
            "https://api.example.com",
            Some(""),
        ));
        assert!(cleared.error.is_none());
        let snapshot = host.snapshot();
        assert!(!snapshot.connections[0].has_api_key);
        assert!(!snapshot.external_transmission_allowed);
        let settings = snapshot.model_settings.clone().unwrap();
        assert!(!settings.has_api_key);
        assert!(!settings.allow_transmission);
        assert_eq!(
            snapshot.buddy_commit.clone().unwrap().kind,
            "update_connection"
        );

        // 没有可用 Key 时发送在受理前被拒绝，不登记本轮。
        host.dispatch(guarded_draft(&host.snapshot(), "synthetic request body"));
        assert_eq!(
            error_code(host.dispatch(guarded_send(&host.snapshot()))),
            "api_key_required"
        );
        let snapshot = host.snapshot();
        assert_eq!(snapshot.chat.status, "ready");
        assert!(snapshot.chat.messages.is_empty());
        assert_eq!(snapshot.chat.draft, "synthetic request body");

        // 重新提供 Key 之后才能再次授予发送许可。
        assert_eq!(
            error_code(host.dispatch(bind_usage_command(
                &connection.id,
                host.connection_version(&connection.id),
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                true
            ))),
            "api_key_required"
        );
        assert!(
            host.dispatch(update_connection_command(
                &connection.id,
                snapshot.connections[0].version,
                snapshot.connections_revision,
                "Shared",
                "https://api.example.com",
                Some("synthetic-key"),
            ))
            .error
            .is_none()
        );
        assert!(host.snapshot().connections[0].has_api_key);
        assert!(!host.snapshot().external_transmission_allowed);
        assert!(
            host.dispatch(bind_usage_command(
                &connection.id,
                host.connection_version(&connection.id),
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                true
            ))
            .error
            .is_none()
        );
        assert!(host.snapshot().external_transmission_allowed);
    }

    #[test]
    fn credentials_only_apply_to_the_address_they_were_entered_for() {
        let mut host = TestHost::new();
        assert!(
            host.dispatch(create_connection_command(
                "Shared",
                "https://api.example.com",
                "service_root",
                1,
                None,
            ))
            .error
            .is_none()
        );
        let connection = host.snapshot().connections[0].clone();
        // 模拟目录已发布而档案未完成的封闭路径：宿主内存里留着按旧地址录入的 Key。
        host.worker.connection_keys.insert(
            connection.id.clone(),
            ConnectionCredential {
                key: "stale-key".into(),
                scope: ConnectionCredentialScope {
                    protocol: "openai-compatible".into(),
                    endpoint: "https://old.example.com".into(),
                    endpoint_kind: moe_agent_runtime::EndpointKind::ServiceRoot,
                },
            },
        );
        host.worker.publish_current_snapshot();
        let snapshot = host.snapshot();
        assert!(
            !snapshot.connections[0].has_api_key,
            "按旧地址录入的 Key 不对当前地址可用"
        );
        assert_eq!(
            error_code(host.dispatch(bind_usage_command(
                &connection.id,
                host.connection_version(&connection.id),
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                true
            ))),
            "api_key_required"
        );
        assert!(
            host.dispatch(bind_usage_command(
                &connection.id,
                host.connection_version(&connection.id),
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                false
            ))
            .error
            .is_none()
        );
        // 发送同样被拦在受理之前：旧 Key 不会随请求发往新地址。
        host.dispatch(guarded_draft(&host.snapshot(), "synthetic request body"));
        assert_eq!(
            error_code(host.dispatch(guarded_send(&host.snapshot()))),
            "api_key_required"
        );
        assert!(host.snapshot().chat.messages.is_empty());
        assert!(
            host.worker.model_requests.is_empty(),
            "没有可用 Key 时不启动传输"
        );
    }

    fn connection_view(snapshot: &Snapshot, id: &str) -> crate::contract::ConnectionView {
        snapshot
            .connections
            .iter()
            .find(|connection| connection.id == id)
            .cloned()
            .expect("connection is in the snapshot")
    }

    #[test]
    fn stale_bind_form_cannot_authorize_a_moved_unreferenced_connection() {
        let root = isolated_root();
        let mut host = TestHost::with_root(root.clone(), 1);
        // 伙伴当前引用另一条连接，并持有这条连接的发送许可。
        assert!(
            host.dispatch(create_connection_command(
                "Current",
                "https://api.example.com",
                "service_root",
                1,
                Some("synthetic-current-key"),
            ))
            .error
            .is_none()
        );
        let current = host.snapshot().connections[0].clone();
        assert!(
            host.dispatch(bind_usage_command(
                &current.id,
                current.version,
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                true
            ))
            .error
            .is_none()
        );

        // 用户在绑定表单里选中一条尚未被引用的连接：记下此刻看到的版本。
        assert!(
            host.dispatch(create_connection_command(
                "Selected",
                "https://selected.example.com",
                "service_root",
                host.snapshot().connections_revision,
                Some("synthetic-selected-key"),
            ))
            .error
            .is_none()
        );
        let selected = host.snapshot().connections[1].clone();
        let form_version = selected.version;
        let before = host.snapshot();
        let registry_bytes = std::fs::read(root.join("buddies.v1")).unwrap();

        // 表单仍打开时，这条连接改址并换了一把新 Key。没有伙伴引用它，伙伴修订
        // 不变：伙伴上下文的栅栏拦不住旧表单，而改址后的连接确实有一把可用的 Key。
        let moved = host.dispatch(update_connection_command(
            &selected.id,
            form_version,
            host.snapshot().connections_revision,
            "Selected",
            "https://selected.example.com/v1",
            Some("synthetic-moved-key"),
        ));
        assert!(
            moved.error.is_none(),
            "{:?}",
            moved.error.map(|error| error.message)
        );
        let after_move = host.snapshot();
        assert_eq!(
            after_move.buddies_revision, before.buddies_revision,
            "未被引用的连接改址不推进伙伴修订"
        );
        let moved_connection = connection_view(&after_move, &selected.id);
        assert_eq!(moved_connection.version, form_version + 1);
        assert!(
            moved_connection.has_api_key,
            "改址时提供的 Key 对改址后的连接可用"
        );

        // 旧表单提交：按选中时的版本绑定并同时申请发送许可。选中时的版本、为 0 或
        // 超前的版本一律拒绝为未执行；原绑定、许可与实际使用的 Key 原样保留。
        for version in [form_version, 0, form_version + 5] {
            let stale = host.dispatch(bind_usage_command(
                &selected.id,
                version,
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                true,
            ));
            let error = stale
                .error
                .unwrap_or_else(|| panic!("stale bind form must be rejected, version {version}"));
            assert_eq!(error.code, "connection_stale", "{version}");
            assert_eq!(error.disposition, "not_executed");
            let snapshot = host.snapshot();
            assert_eq!(snapshot.buddies_revision, before.buddies_revision);
            assert_eq!(
                snapshot.chat_usage.clone().unwrap().endpoint,
                "https://api.example.com/chat/completions",
                "用途仍指向原来那条连接"
            );
            let settings = snapshot.model_settings.clone().unwrap();
            assert_eq!(
                settings.endpoint,
                "https://api.example.com/chat/completions"
            );
            assert!(settings.has_api_key, "{version}");
            assert!(settings.allow_transmission, "{version}");
            assert!(snapshot.external_transmission_allowed, "{version}");
            assert_eq!(
                host.worker.model_key.as_deref(),
                Some("synthetic-current-key"),
                "实际使用的仍是当前连接的 Key"
            );
            assert_eq!(
                serde_json::to_value(&snapshot.buddy_commit).unwrap(),
                serde_json::to_value(&before.buddy_commit).unwrap(),
                "被拒绝的绑定不签发档案回执"
            );
            assert_eq!(
                std::fs::read(root.join("buddies.v1")).unwrap(),
                registry_bytes,
                "被拒绝的绑定不写档案"
            );
        }

        // 刷新后携带当前版本重新选中，才能绑定到改址后的连接并取得许可。
        let fresh = host.dispatch(bind_usage_command(
            &selected.id,
            host.connection_version(&selected.id),
            "deepseek-flash",
            vec![],
            C1_PERSONA,
            true,
        ));
        assert!(
            fresh.error.is_none(),
            "{:?}",
            fresh.error.map(|error| error.message)
        );
        let snapshot = host.snapshot();
        assert_eq!(
            snapshot.chat_usage.clone().unwrap().endpoint,
            "https://selected.example.com/v1/chat/completions"
        );
        assert!(snapshot.external_transmission_allowed);
        assert_eq!(
            host.worker.model_key.as_deref(),
            Some("synthetic-moved-key")
        );
        assert_ne!(
            std::fs::read(root.join("buddies.v1")).unwrap(),
            registry_bytes
        );
    }

    #[test]
    fn non_chat_connections_keep_rotate_and_clear_their_process_key() {
        let mut host = TestHost::new();
        // 合法的非聊天协议加服务根地址：解析不出聊天路径，但连接本身合法。
        let created = host.dispatch(ChatCommand::CreateConnection {
            name: "Relay".into(),
            protocol: "custom-relay".into(),
            endpoint: "https://relay.example.com".into(),
            endpoint_kind: "service_root".into(),
            expected_connections_revision: 1,
            api_key: RequiredNullableString::Present(Some("synthetic-relay-key".into())),
        });
        assert!(
            created.error.is_none(),
            "{:?}",
            created.error.map(|error| error.message)
        );
        let relay = host.snapshot().connections[0].clone();
        assert_eq!(relay.protocol, "custom-relay");
        assert!(
            relay.has_api_key,
            "非聊天连接同样保存本次进程 Key，不因解析不出聊天地址而丢失"
        );
        // 聊天适用性在绑定时单独检查：拒绝为未执行，连接的 Key 不受影响。
        let refused = host.dispatch(bind_usage_command(
            &relay.id,
            relay.version,
            "relay-model",
            vec![],
            C1_PERSONA,
            true,
        ));
        let error = refused
            .error
            .expect("chat usage needs a chat-capable protocol");
        assert_eq!(error.code, "connection_protocol_unsupported");
        assert_eq!(error.disposition, "not_executed");
        assert!(host.snapshot().chat_usage.is_none());
        assert!(connection_view(&host.snapshot(), &relay.id).has_api_key);

        let update = |host: &mut TestHost, name: &str, endpoint: &str, api_key: Option<&str>| {
            let snapshot = host.snapshot();
            let target = connection_view(&snapshot, &relay.id);
            host.dispatch(ChatCommand::UpdateConnection {
                id: target.id,
                expected_version: target.version,
                expected_connections_revision: snapshot.connections_revision,
                name: name.into(),
                protocol: "custom-relay".into(),
                endpoint: endpoint.into(),
                endpoint_kind: "service_root".into(),
                api_key: RequiredNullableString::Present(api_key.map(str::to_owned)),
            })
        };
        // 轮换、清除、重新设置与只改名：Key 只跟随连接自身的协议、地址与地址种类。
        assert!(
            update(
                &mut host,
                "Relay",
                "https://relay.example.com",
                Some("synthetic-rotated-key")
            )
            .error
            .is_none()
        );
        assert!(connection_view(&host.snapshot(), &relay.id).has_api_key);
        assert_eq!(
            connection_view(&host.snapshot(), &relay.id).version,
            relay.version + 1
        );
        assert!(
            update(&mut host, "Relay", "https://relay.example.com", Some(""))
                .error
                .is_none()
        );
        let cleared = connection_view(&host.snapshot(), &relay.id);
        assert!(!cleared.has_api_key);
        assert!(
            update(
                &mut host,
                "Relay Renamed",
                "https://relay.example.com",
                Some("synthetic-relay-key-3")
            )
            .error
            .is_none()
        );
        let renamed = connection_view(&host.snapshot(), &relay.id);
        assert_eq!(renamed.name, "Relay Renamed");
        assert!(renamed.has_api_key);
        assert!(
            update(
                &mut host,
                "Relay Renamed",
                "https://relay.example.com",
                None
            )
            .error
            .is_none(),
            "范围未变时 null 保留本次进程 Key"
        );
        assert!(connection_view(&host.snapshot(), &relay.id).has_api_key);

        // 改址仍须明确替换或清除 Key；清除后改址再以 null 提交，不会凭空恢复旧 Key。
        assert_eq!(
            error_code(update(
                &mut host,
                "Relay Renamed",
                "https://relay.example.com/v1",
                None
            )),
            "api_key_required"
        );
        assert!(
            update(
                &mut host,
                "Relay Renamed",
                "https://relay.example.com/v1",
                Some("")
            )
            .error
            .is_none()
        );
        assert!(
            update(
                &mut host,
                "Relay Renamed",
                "https://relay.example.com/v1",
                None
            )
            .error
            .is_none()
        );
        assert!(!connection_view(&host.snapshot(), &relay.id).has_api_key);
    }

    #[test]
    fn rotated_keys_follow_the_connection_and_old_keys_are_never_sent() {
        let (address, server) = recording_reply_server();
        let mut host = TestHost::new();
        assert!(
            host.dispatch(create_connection_command(
                "Loopback",
                &format!("http://{address}"),
                "service_root",
                1,
                Some("synthetic-first-key"),
            ))
            .error
            .is_none()
        );
        let connection = host.snapshot().connections[0].clone();
        assert!(
            host.dispatch(bind_usage_command(
                &connection.id,
                connection.version,
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                true
            ))
            .error
            .is_none()
        );
        host.dispatch(guarded_draft(&host.snapshot(), "synthetic request body"));
        assert!(
            host.dispatch(guarded_send(&host.snapshot()))
                .error
                .is_none()
        );
        let request = settle_external(&mut host, server);
        assert!(
            request
                .to_ascii_lowercase()
                .contains("authorization: bearer synthetic-first-key"),
            "{request}"
        );

        // 改址并显式提供新 Key：引用伙伴按新地址重新绑定，许可收回。
        let (address, server) = recording_reply_server();
        let snapshot = host.snapshot();
        let moved = host.dispatch(update_connection_command(
            &connection.id,
            snapshot.connections[0].version,
            snapshot.connections_revision,
            "Loopback",
            &format!("http://{address}"),
            Some("synthetic-rotated-key"),
        ));
        assert!(
            moved.error.is_none(),
            "{:?}",
            moved.error.map(|error| error.message)
        );
        let snapshot = host.snapshot();
        assert_eq!(
            snapshot.chat_usage.clone().unwrap().endpoint,
            format!("http://{address}/chat/completions")
        );
        assert!(connection_view(&snapshot, &connection.id).has_api_key);
        assert!(!snapshot.external_transmission_allowed);
        assert!(
            host.dispatch(bind_usage_command(
                &connection.id,
                host.connection_version(&connection.id),
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                true
            ))
            .error
            .is_none()
        );
        host.dispatch(guarded_draft(&host.snapshot(), "synthetic request body"));
        assert!(
            host.dispatch(guarded_send(&host.snapshot()))
                .error
                .is_none()
        );
        let request = settle_external(&mut host, server);
        assert!(
            request.starts_with("POST /chat/completions HTTP/1.1"),
            "{request}"
        );
        assert!(
            request
                .to_ascii_lowercase()
                .contains("authorization: bearer synthetic-rotated-key"),
            "{request}"
        );
        assert!(
            !request.contains("synthetic-first-key"),
            "旧 Key 不随请求发往新地址：{request}"
        );
    }

    /// 档案发布未完成而目录已发布：连接已与录入 Key 时不同，旧 Key 立即失效。
    /// `resolved` 是编辑后的连接解析出的完整请求路径。
    fn assert_partial_edit_invalidates_the_old_key(
        initial: (&'static str, &'static str, &'static str),
        edited: (&'static str, &'static str, &'static str),
        resolved: &'static str,
    ) {
        let root = isolated_root();
        let mut host = TestHost::with_root(root.clone(), 1);
        assert!(
            host.dispatch(ChatCommand::CreateConnection {
                name: "Shared".into(),
                protocol: initial.0.into(),
                endpoint: initial.1.into(),
                endpoint_kind: initial.2.into(),
                expected_connections_revision: 1,
                api_key: RequiredNullableString::Present(Some("synthetic-old-key".into())),
            })
            .error
            .is_none()
        );
        let connection = host.snapshot().connections[0].clone();
        assert!(
            host.dispatch(bind_usage_command(
                &connection.id,
                connection.version,
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                true
            ))
            .error
            .is_none()
        );
        assert!(host.snapshot().external_transmission_allowed);
        assert_eq!(host.worker.model_key.as_deref(), Some("synthetic-old-key"));

        // 档案发布在创建待发布文件时失败：目录已发布，档案保持原样。
        std::fs::write(
            root.join("buddies.pending"),
            b"synthetic interrupted publication",
        )
        .unwrap();
        let snapshot = host.snapshot();
        let partial = host.dispatch(ChatCommand::UpdateConnection {
            id: connection.id.clone(),
            expected_version: connection.version,
            expected_connections_revision: snapshot.connections_revision,
            name: "Shared".into(),
            protocol: edited.0.into(),
            endpoint: edited.1.into(),
            endpoint_kind: edited.2.into(),
            api_key: RequiredNullableString::Present(Some("synthetic-new-key".into())),
        });
        let error = partial
            .error
            .expect("registry publication did not complete");
        assert_eq!(error.code, "buddy_storage_failed");
        assert_eq!(error.disposition, "unknown");
        let after = host.snapshot();
        let published = connection_view(&after, &connection.id);
        assert_eq!(published.protocol, edited.0);
        assert_eq!(published.endpoint, edited.1);
        assert_eq!(published.version, connection.version + 1);
        assert!(
            !published.has_api_key,
            "旧 Key 对变化后的连接失效；随失败命令提交的新 Key 也未被保存"
        );
        assert!(
            !host.worker.connection_keys.contains_key(&connection.id),
            "旧凭据立即作废，而不是留在宿主内存里等待按地址比较"
        );
        assert!(!after.external_transmission_allowed);
        // 投影按已发布的目录重新解析：地址是新的，Key 与许可都已不在，二者不相矛盾。
        assert_eq!(after.chat_usage.clone().unwrap().endpoint, resolved);
        let settings = after.model_settings.clone().unwrap();
        assert_eq!(settings.endpoint, resolved);
        assert!(!settings.has_api_key);
        assert!(!settings.allow_transmission);
        assert!(root.join("buddies.pending").exists(), "现场保留");

        // 旧 Key 不会随请求外发：补上许可与发送都在受理之前被拒绝。
        assert_eq!(
            error_code(host.dispatch(bind_usage_command(
                &connection.id,
                host.connection_version(&connection.id),
                "deepseek-flash",
                vec![],
                C1_PERSONA,
                true
            ))),
            "api_key_required"
        );
        assert_eq!(
            error_code(host.dispatch(guarded_send(&after))),
            "api_key_required"
        );
        assert!(host.worker.model_requests.is_empty());
        assert!(
            host.worker.model_key.is_none(),
            "宿主缓存的 Key 镜像不再保留失效的那把"
        );
    }

    #[test]
    fn an_edit_published_only_to_the_catalog_invalidates_the_old_key() {
        // 改地址：解析出的聊天地址随之变化。
        assert_partial_edit_invalidates_the_old_key(
            (
                "openai-compatible",
                "https://api.example.com",
                "service_root",
            ),
            (
                "openai-compatible",
                "https://api.example.com/v1",
                "service_root",
            ),
            "https://api.example.com/v1/chat/completions",
        );
        // 只改协议：完整端点原样发送，解析出的聊天地址不变，凭据仍必须按连接自身
        // 的协议作废，否则目录已发布而档案未完成时旧 Key 依然可用。
        assert_partial_edit_invalidates_the_old_key(
            (
                "openai-compatible",
                "https://api.example.com/v1/chat/completions",
                "complete",
            ),
            (
                "custom-relay",
                "https://api.example.com/v1/chat/completions",
                "complete",
            ),
            "https://api.example.com/v1/chat/completions",
        );
    }

    fn test_connection_command(
        id: &str,
        expected_version: u64,
        expected_connections_revision: u64,
        model: Option<&str>,
        parameters: Vec<ParameterView>,
    ) -> ChatCommand {
        ChatCommand::TestConnection {
            id: id.into(),
            expected_version,
            expected_connections_revision,
            model: RequiredNullableString::Present(model.map(str::to_owned)),
            parameters,
        }
    }

    /// 只记录请求原文并按给定状态行回复合成响应的回环服务；不预设 Key 或路径。
    fn recording_probe_server(
        status_line: &'static str,
    ) -> (SocketAddr, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let request = read_synthetic_request(&mut stream);
            let body = r#"{"choices":[{"message":{"content":"synthetic probe reply"}}]}"#;
            let response = format!(
                "HTTP/1.1 {status_line}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).unwrap();
            request
        });
        (address, server)
    }

    /// 持住请求直到测试放行的回环服务：在途探测停在请求中，便于单飞与丢弃测试。
    fn gated_probe_server() -> (
        SocketAddr,
        mpsc::Receiver<()>,
        mpsc::Sender<()>,
        thread::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (accepted_tx, accepted_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let _request = read_synthetic_request(&mut stream);
            accepted_tx.send(()).unwrap();
            release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            let body = r#"{"choices":[{"message":{"content":"synthetic probe reply"}}]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(response.as_bytes());
        });
        (address, accepted_rx, release_tx, worker)
    }

    /// 可观测的阻塞回环服务：到达的每个请求都先读完、计入连接数并持住，直到
    /// 测试放行才回复 200；放行后到达的请求立即回复。用来证明在途期间的重测
    /// 不会到达服务，以及结束后显式再测恰好发出一个请求。
    struct BlockingProbeServer {
        address: SocketAddr,
        /// 首个请求已被服务读到并持住。
        arrived: mpsc::Receiver<()>,
        signals: mpsc::Sender<BlockingProbeSignal>,
        /// 服务实际读到的请求数。
        connections: Arc<AtomicUsize>,
        worker: Option<thread::JoinHandle<Vec<String>>>,
    }

    #[derive(Clone, Copy)]
    enum BlockingProbeSignal {
        /// 回复已持住的请求，此后到达的请求立即回复。
        Release,
        /// 停止接受连接并收尾。
        Stop,
    }

    impl BlockingProbeServer {
        fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let address = listener.local_addr().unwrap();
            let (arrived_tx, arrived_rx) = mpsc::channel();
            let (signals_tx, signals_rx) = mpsc::channel();
            let connections = Arc::new(AtomicUsize::new(0));
            let counted = Arc::clone(&connections);
            let worker = thread::spawn(move || {
                let mut held: Vec<(std::net::TcpStream, String)> = Vec::new();
                let mut responding = false;
                let mut stop = false;
                let mut recorded = Vec::new();
                let deadline = Instant::now() + Duration::from_secs(20);
                loop {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            // Windows 上接受的套接字继承监听套接字的非阻塞模式：
                            // 切回阻塞，读超时才有意义。
                            stream.set_nonblocking(false).unwrap();
                            stream
                                .set_read_timeout(Some(Duration::from_secs(5)))
                                .unwrap();
                            let request = read_synthetic_request(&mut stream);
                            counted.fetch_add(1, Ordering::SeqCst);
                            if recorded.is_empty() {
                                arrived_tx.send(()).unwrap();
                            }
                            recorded.push(request.clone());
                            held.push((stream, request));
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {}
                        Err(error) => panic!("blocking probe server accept failed: {error}"),
                    }
                    while let Ok(signal) = signals_rx.try_recv() {
                        match signal {
                            BlockingProbeSignal::Release => responding = true,
                            BlockingProbeSignal::Stop => stop = true,
                        }
                    }
                    if responding {
                        for (mut stream, _) in held.drain(..) {
                            let body =
                                r#"{"choices":[{"message":{"content":"synthetic probe reply"}}]}"#;
                            let response = format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = stream.write_all(response.as_bytes());
                        }
                    }
                    if stop && held.is_empty() {
                        break;
                    }
                    assert!(
                        Instant::now() < deadline,
                        "blocking probe server was never released"
                    );
                    thread::sleep(Duration::from_millis(2));
                }
                recorded
            });
            Self {
                address,
                arrived: arrived_rx,
                signals: signals_tx,
                connections,
                worker: Some(worker),
            }
        }

        /// 等到首个请求被服务持住：此时探测确实在途，响应被阻塞。
        fn wait_until_held(&self) {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                match self.arrived.recv_timeout(Duration::from_millis(100)) {
                    Ok(()) => return,
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        assert!(Instant::now() < deadline, "probe never reached the server");
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        panic!("blocking probe server exited before the probe arrived")
                    }
                }
            }
        }

        fn connection_count(&self) -> usize {
            self.connections.load(Ordering::SeqCst)
        }

        fn release(&self) {
            self.signals.send(BlockingProbeSignal::Release).unwrap();
        }

        /// 停止服务并返回它读到的全部请求原文。
        fn finish(mut self) -> Vec<String> {
            let _ = self.signals.send(BlockingProbeSignal::Stop);
            self.worker.take().unwrap().join().unwrap()
        }
    }

    /// 反复轮询直到在途占位结清：回执已到达、复验并处理完毕。
    fn settle_connection_probe_slot(host: &mut TestHost) {
        let deadline = Instant::now() + Duration::from_secs(8);
        while host.worker.connection_probe.is_some() {
            assert!(
                Instant::now() < deadline,
                "in-flight probe placeholder never settled"
            );
            host.worker.poll_connection_probe();
            thread::sleep(Duration::from_millis(2));
        }
    }

    /// 反复轮询在途探测直到结果离开 pending；返回视图与服务器记录的请求原文。
    fn settle_connection_probe(
        host: &mut TestHost,
        server: thread::JoinHandle<String>,
    ) -> (crate::contract::ConnectionTestView, String) {
        let deadline = Instant::now() + Duration::from_secs(8);
        let view = loop {
            host.worker.poll_connection_probe();
            match host.snapshot().connection_test.clone() {
                Some(view) if view.status != "pending" => break view,
                None => panic!("connection test view disappeared before settling"),
                _ if Instant::now() >= deadline => {
                    panic!(
                        "connection test did not settle: {:?}",
                        host.snapshot().connection_test
                    )
                }
                _ => thread::sleep(Duration::from_millis(5)),
            }
        };
        let request = server.join().unwrap();
        (view, request)
    }

    /// 反复轮询在途探测直到结果离开 pending；不等待服务器线程（限流服务器场景）。
    fn settle_connection_probe_view(host: &mut TestHost) -> crate::contract::ConnectionTestView {
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            host.worker.poll_connection_probe();
            match host.snapshot().connection_test.clone() {
                Some(view) if view.status != "pending" => return view,
                None => panic!("connection test view disappeared before settling"),
                _ if Instant::now() >= deadline => {
                    panic!(
                        "connection test did not settle: {:?}",
                        host.snapshot().connection_test
                    )
                }
                _ => thread::sleep(Duration::from_millis(5)),
            }
        }
    }

    fn make_connection(
        host: &mut TestHost,
        endpoint: String,
        api_key: Option<&str>,
    ) -> crate::contract::ConnectionView {
        assert!(
            host.dispatch(create_connection_command(
                "Probe",
                &endpoint,
                "service_root",
                host.snapshot().connections_revision,
                api_key,
            ))
            .error
            .is_none()
        );
        host.snapshot().connections[0].clone()
    }

    /// 新建一条连接并返回它的目录条目；目录里可以已有其他连接。
    fn add_connection(
        host: &mut TestHost,
        endpoint: String,
        api_key: Option<&str>,
    ) -> crate::contract::ConnectionView {
        let known: Vec<String> = host
            .snapshot()
            .connections
            .iter()
            .map(|connection| connection.id.clone())
            .collect();
        assert!(
            host.dispatch(create_connection_command(
                "Probe",
                &endpoint,
                "service_root",
                host.snapshot().connections_revision,
                api_key,
            ))
            .error
            .is_none()
        );
        host.snapshot()
            .connections
            .into_iter()
            .find(|connection| !known.contains(&connection.id))
            .expect("the new connection is listed")
    }

    /// 在宿主上对已保存连接发起一次只探测连接本身的测试并确认受理。
    fn accept_model_less_test(host: &mut TestHost, connection_id: &str) {
        assert!(
            host.dispatch(test_connection_command(
                connection_id,
                host.connection_version(connection_id),
                host.snapshot().connections_revision,
                None,
                vec![],
            ))
            .error
            .is_none(),
            "the connection test is accepted"
        );
    }

    /// 在途期间的重测：以 `request_pending` 拒绝、未执行，且不发布任何视图。
    fn assert_retest_refused_while_in_flight(host: &mut TestHost, connection_id: &str) {
        let error = host
            .dispatch(test_connection_command(
                connection_id,
                host.connection_version(connection_id),
                host.snapshot().connections_revision,
                None,
                vec![],
            ))
            .error
            .expect("a retest is refused while a probe is in flight");
        assert_eq!(error.code, "request_pending");
        assert_eq!(error.disposition, "not_executed");
        assert!(
            host.snapshot().connection_test.is_none(),
            "被拒的重测不发布视图"
        );
    }

    /// 给错发的第二个请求留出到达服务的时间，再核对连接数没有变化。
    fn assert_connection_count_settled(server: &BlockingProbeServer, expected: usize, what: &str) {
        thread::sleep(Duration::from_millis(150));
        assert_eq!(server.connection_count(), expected, "{what}");
    }

    #[test]
    fn connection_test_probes_the_saved_connection_without_model_or_history() {
        let (address, server) = recording_probe_server("400 Bad Request");
        let mut host = TestHost::new();
        let connection = make_connection(
            &mut host,
            format!("http://{address}"),
            Some("synthetic-probe-key"),
        );

        let accepted = host.dispatch(test_connection_command(
            &connection.id,
            connection.version,
            host.snapshot().connections_revision,
            None,
            vec![],
        ));
        assert!(
            accepted.error.is_none(),
            "{:?}",
            accepted.error.map(|error| error.message)
        );
        let pending = host
            .snapshot()
            .connection_test
            .clone()
            .expect("pending view");
        assert_eq!(pending.connection_id, connection.id);
        assert_eq!(pending.connection_version, connection.version);
        assert_eq!(pending.model, None);
        assert_eq!(pending.status, "pending");
        assert_eq!(pending.http_status, None);
        assert_eq!(pending.elapsed_ms, 0);
        assert_eq!(pending.message, CONNECTION_TEST_PENDING_MESSAGE);

        // 探测不影响任何伙伴状态：用途、许可、回执与管理稿全部原样。
        let before = host.snapshot();
        assert_eq!(before.buddy_commit, None);
        let draft_before = before.management_draft;
        let usage_before = before.chat_usage.clone();
        let transmission_before = before.external_transmission_allowed;

        let (view, request) = settle_connection_probe(&mut host, server);
        // model=None 且 4xx：端点已响应但没有接受这次探测，凭据与模型都还没有
        // 得到证明。按已有的 rejected 如实收口并保留状态码，不写成通过。
        assert_eq!(view.status, "rejected", "{}", view.message);
        assert_eq!(view.http_status, Some(400));
        assert!(
            view.message.contains("端点已响应")
                && view.message.contains("凭据与模型仍待验证")
                && view.message.contains("绑定模型"),
            "固定文案如实说明端点已响应、凭据与模型仍待验证：{}",
            view.message
        );
        assert!(
            !view.message.contains("通过"),
            "被拒绝的探测不得出现通过字样：{}",
            view.message
        );
        // 页面只认快照里的 status 决定标签：线格式写出的就是 rejected。
        let wire = serde_json::to_value(&view).unwrap();
        assert_eq!(wire["status"], "rejected");
        assert_eq!(wire["httpStatus"], 400);
        // 服务器恰好收到一次探测：POST /chat/completions、带 Bearer、无 model 键。
        assert!(
            request.starts_with("POST /chat/completions HTTP/1.1"),
            "{request}"
        );
        assert!(
            request
                .to_ascii_lowercase()
                .contains("authorization: bearer synthetic-probe-key"),
            "{request}"
        );
        let body: serde_json::Value =
            serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert!(body.get("model").is_none(), "{body}");
        assert_eq!(body["stream"], false);
        assert_eq!(body["max_tokens"], 1);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1, "{body}");
        assert_eq!(messages[0]["role"], "user");
        assert!(body.to_string().contains("ping"), "{body}");

        let after = host.snapshot();
        assert_eq!(after.buddy_commit, before.buddy_commit);
        assert_eq!(after.chat_usage, usage_before);
        assert_eq!(after.external_transmission_allowed, transmission_before);
        assert_eq!(after.management_draft.version, draft_before.version);
        assert_eq!(after.management_draft.dirty, draft_before.dirty);
        assert_eq!(after.management_draft.kind, draft_before.kind);
        // 服务器只处理一个连接：重复 accept 会失败，这里以单线程 join 已保证。
    }

    #[test]
    fn connection_test_outcome_uses_existing_statuses_and_never_passes_a_rejected_model_less_probe()
    {
        use moe_desktop_adapters::connection_probe::ProbeVerdict;
        let outcome = |verdict, http_status, with_model, with_key| {
            let (status, message) =
                connection_test_outcome(verdict, http_status, with_model, with_key);
            assert!(
                CONNECTION_TEST_STATUSES.contains(&status),
                "只使用契约里已有的状态：{status}"
            );
            (status, message)
        };
        // 不带模型的探测被 4xx 拒绝：无论是否带了 Key 都不是通过，说明端点
        // 已响应、凭据与模型仍待验证。
        for status_code in [400, 404, 405, 422, 429] {
            for with_key in [true, false] {
                let (status, message) =
                    outcome(ProbeVerdict::Rejected, Some(status_code), false, with_key);
                assert_eq!(status, "rejected", "HTTP {status_code}");
                assert!(
                    message.contains("端点已响应")
                        && message.contains("凭据与模型仍待验证")
                        && message.contains("绑定模型"),
                    "{message}"
                );
            }
        }
        // 不带模型的 3xx：被拒绝，说明是不跟随重定向。
        let (status, message) = outcome(ProbeVerdict::Rejected, Some(302), false, true);
        assert_eq!(status, "rejected");
        assert!(message.contains("重定向"), "{message}");
        // 带模型的 4xx：被拒绝，指向模型或参数。
        let (status, message) = outcome(ProbeVerdict::Rejected, Some(400), true, true);
        assert_eq!(status, "rejected");
        assert!(message.contains("模型或参数"), "{message}");
        // 只有服务接受的 2xx 才是通过；带不带模型都不改变其余结论。
        for with_model in [true, false] {
            assert_eq!(
                outcome(ProbeVerdict::Passed, Some(200), with_model, true).0,
                "passed"
            );
            assert_eq!(
                outcome(ProbeVerdict::ServerError, Some(503), with_model, true).0,
                "server_error"
            );
            assert_eq!(
                outcome(ProbeVerdict::Unreachable, None, with_model, true).0,
                "unreachable"
            );
        }
        assert_eq!(
            outcome(ProbeVerdict::Unauthorized, Some(401), false, true).0,
            "unauthorized"
        );
        assert_eq!(
            outcome(ProbeVerdict::Unauthorized, Some(403), false, false).0,
            "unauthorized"
        );
    }

    #[test]
    fn connection_test_with_model_sends_typed_parameters_and_clamped_max_tokens() {
        let (address, server) = recording_probe_server("200 OK");
        let mut host = TestHost::new();
        let connection = make_connection(
            &mut host,
            format!("http://{address}"),
            Some("synthetic-probe-key"),
        );
        assert!(
            host.dispatch(test_connection_command(
                &connection.id,
                connection.version,
                host.snapshot().connections_revision,
                Some("synthetic-model"),
                vec![
                    parameter("temperature", "number", serde_json::json!(0.3)),
                    parameter("max_tokens", "integer", serde_json::json!("512")),
                ],
            ))
            .error
            .is_none()
        );
        let (view, request) = settle_connection_probe(&mut host, server);
        assert_eq!(view.status, "passed");
        assert_eq!(view.http_status, Some(200));
        assert_eq!(view.model.as_deref(), Some("synthetic-model"));
        assert!(
            request.starts_with("POST /chat/completions HTTP/1.1"),
            "{request}"
        );
        assert!(
            request
                .to_ascii_lowercase()
                .contains("authorization: bearer synthetic-probe-key"),
            "{request}"
        );
        let body: serde_json::Value =
            serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body["model"], "synthetic-model");
        assert_eq!(body["temperature"], serde_json::json!(0.3));
        assert_eq!(body["max_tokens"], 16, "用户给的 512 必须封顶为 16");
        assert_eq!(body["stream"], false);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1, "{body}");
        assert_eq!(messages[0]["role"], "user");
        assert!(!body.to_string().contains("system"), "{body}");
    }

    #[test]
    fn connection_test_acceptance_is_revalidated_before_any_probe() {
        let mut host = TestHost::new();
        assert!(
            host.dispatch(create_connection_command(
                "Probe",
                "https://api.example.com",
                "service_root",
                1,
                Some("synthetic-probe-key"),
            ))
            .error
            .is_none()
        );
        let connection = host.snapshot().connections[0].clone();
        let revision = host.snapshot().connections_revision;
        let model_none: Option<&str> = None;
        // 旧版本、旧目录修订与未知 id。
        assert_eq!(
            error_code(host.dispatch(test_connection_command(
                &connection.id,
                connection.version + 1,
                revision,
                model_none,
                vec![],
            ))),
            "connection_stale"
        );
        assert_eq!(
            error_code(host.dispatch(test_connection_command(
                &connection.id,
                connection.version,
                revision - 1,
                model_none,
                vec![],
            ))),
            "connection_context_stale"
        );
        assert_eq!(
            error_code(host.dispatch(test_connection_command(
                "conn-missing",
                1,
                revision,
                model_none,
                vec![],
            ))),
            "connection_not_found"
        );
        // 非聊天协议的 service_root：解析不出聊天路径。
        assert!(
            host.dispatch(ChatCommand::CreateConnection {
                name: "Relay".into(),
                protocol: "custom-relay".into(),
                endpoint: "https://relay.example.com".into(),
                endpoint_kind: "service_root".into(),
                expected_connections_revision: host.snapshot().connections_revision,
                api_key: RequiredNullableString::Present(Some("synthetic-relay-key".into())),
            })
            .error
            .is_none()
        );
        let relay = host.snapshot().connections[1].clone();
        assert_eq!(
            error_code(host.dispatch(test_connection_command(
                &relay.id,
                relay.version,
                host.snapshot().connections_revision,
                model_none,
                vec![],
            ))),
            "connection_protocol_unsupported"
        );
        // 非法参数与超范围取值。
        assert_eq!(
            error_code(host.dispatch(test_connection_command(
                &connection.id,
                connection.version,
                host.snapshot().connections_revision,
                Some("synthetic-model"),
                vec![parameter("temperature", "number", serde_json::json!(2.5))],
            ))),
            "unsupported_parameter"
        );
        assert_eq!(
            error_code(host.dispatch(test_connection_command(
                &connection.id,
                connection.version,
                host.snapshot().connections_revision,
                Some("synthetic-model"),
                vec![parameter("max_tokens", "integer", serde_json::json!(512))],
            ))),
            "invalid_parameters"
        );
        // model 为 null 时 parameters 必须为空。
        assert_eq!(
            error_code(host.dispatch(test_connection_command(
                &connection.id,
                connection.version,
                host.snapshot().connections_revision,
                None,
                vec![parameter("temperature", "number", serde_json::json!(0.5))],
            ))),
            "invalid_parameters"
        );
        // 空模型名：用途校验拒绝。
        assert_eq!(
            error_code(host.dispatch(test_connection_command(
                &connection.id,
                connection.version,
                host.snapshot().connections_revision,
                Some(""),
                vec![],
            ))),
            "model_configuration"
        );
        // 所有拒绝都未执行、不写结果、不发起探测；陈旧修订仍被 CAS 拦下。
        let snapshot = host.snapshot();
        assert!(snapshot.connection_test.is_none());
        assert!(host.worker.connection_probe.is_none());
        for refused in [
            test_connection_command(
                &connection.id,
                connection.version + 1,
                revision,
                model_none,
                vec![],
            ),
            test_connection_command(
                &connection.id,
                connection.version,
                revision - 1,
                model_none,
                vec![],
            ),
            test_connection_command("conn-missing", 1, revision, model_none, vec![]),
            test_connection_command(
                &connection.id,
                connection.version,
                host.snapshot().connections_revision,
                None,
                vec![parameter("temperature", "number", serde_json::json!(0.5))],
            ),
            test_connection_command(
                &connection.id,
                connection.version,
                host.snapshot().connections_revision,
                Some(""),
                vec![],
            ),
        ] {
            let error = host
                .dispatch(refused)
                .error
                .expect("each refusal carries a typed error");
            assert_eq!(error.disposition, "not_executed", "{}", error.code);
        }
        assert_eq!(
            error_code(host.dispatch(test_connection_command(
                &connection.id,
                connection.version,
                revision,
                model_none,
                vec![],
            ))),
            "connection_context_stale"
        );
        assert!(snapshot.connection_test.is_none());
        assert!(host.worker.connection_probe.is_none());

        // DTO 层：缺 model 键按“未提供”解析，派发入口明确拒绝而不是当作 null。
        let mut without_model = serde_json::to_value(test_connection_command(
            &connection.id,
            connection.version,
            revision,
            None,
            vec![],
        ))
        .unwrap();
        without_model.as_object_mut().unwrap().remove("model");
        let without_model: ChatCommand = serde_json::from_value(without_model).unwrap();
        assert!(matches!(without_model, ChatCommand::TestConnection { .. }));
        assert_eq!(
            error_code(host.dispatch(without_model)),
            "invalid_parameters"
        );
        let missing: ChatCommand = serde_json::from_value(serde_json::json!({
            "kind": "test_connection", "id": connection.id,
            "expectedVersion": connection.version, "expectedConnectionsRevision": revision,
            "parameters": []
        }))
        .unwrap();
        assert!(matches!(missing, ChatCommand::TestConnection { .. }));
        assert_eq!(error_code(host.dispatch(missing)), "invalid_parameters");
    }

    #[test]
    fn connection_test_without_a_usable_key_sends_no_authorization_and_reports_unauthorized() {
        let (address, server) = recording_probe_server("401 Unauthorized");
        let mut host = TestHost::new();
        let connection = make_connection(&mut host, format!("http://{address}"), None);
        let accepted = host.dispatch(test_connection_command(
            &connection.id,
            connection.version,
            host.snapshot().connections_revision,
            None,
            vec![],
        ));
        assert!(accepted.error.is_none());
        let (view, _request) = settle_connection_probe(&mut host, server);
        assert_eq!(view.status, "unauthorized");
        assert_eq!(view.http_status, Some(401));
        assert!(
            view.message.contains("没有可用的 API Key"),
            "{}",
            view.message
        );
        // 请求原文核对在 adapter 单测覆盖；这里核对宿主状态与许可不受影响。
        assert!(!host.snapshot().external_transmission_allowed);
        assert_eq!(host.snapshot().chat.status, "ready");
    }

    #[test]
    fn connection_test_allows_only_one_in_flight_probe_per_process() {
        let (address, accepted_rx, release_tx, server) = gated_probe_server();
        let mut host = TestHost::new();
        let connection = make_connection(
            &mut host,
            format!("http://{address}"),
            Some("synthetic-probe-key"),
        );
        let accepted = host.dispatch(test_connection_command(
            &connection.id,
            connection.version,
            host.snapshot().connections_revision,
            None,
            vec![],
        ));
        assert!(accepted.error.is_none());
        // 等探测真正发出（服务收到请求），仍在途：第二条命令 request_pending。
        let deadline = Instant::now() + Duration::from_secs(5);
        while accepted_rx
            .recv_timeout(Duration::from_millis(100))
            .is_err()
        {
            assert!(Instant::now() < deadline, "probe never reached the server");
        }
        assert_eq!(
            error_code(host.dispatch(test_connection_command(
                &connection.id,
                connection.version,
                host.snapshot().connections_revision,
                None,
                vec![],
            ))),
            "request_pending"
        );
        assert_eq!(
            host.snapshot()
                .connection_test
                .as_ref()
                .expect("first probe still pending")
                .status,
            "pending"
        );
        release_tx.send(()).unwrap();
        let view = settle_connection_probe_view(&mut host);
        assert_eq!(view.status, "passed");
        server.join().unwrap();
        // 完成后再发一条：单飞约束解除。
        let (address, server) = recording_probe_server("200 OK");
        let revision = host.snapshot().connections_revision;
        host.dispatch(update_connection_command(
            &connection.id,
            host.connection_version(&connection.id),
            revision,
            "Probe",
            &format!("http://{address}"),
            Some("synthetic-probe-key"),
        ));
        assert!(
            host.dispatch(test_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                host.snapshot().connections_revision,
                None,
                vec![],
            ))
            .error
            .is_none()
        );
        let (view, _request) = settle_connection_probe(&mut host, server);
        assert_eq!(view.status, "passed");
    }

    #[test]
    fn connection_test_results_are_dropped_when_the_connection_or_authorization_changes() {
        // 在途时改址：迟到的回执按连接变化丢弃，视图清空。
        let (address, accepted_rx, release_tx, server) = gated_probe_server();
        let mut host = TestHost::new();
        let connection = make_connection(
            &mut host,
            format!("http://{address}"),
            Some("synthetic-probe-key"),
        );
        assert!(
            host.dispatch(test_connection_command(
                &connection.id,
                connection.version,
                host.snapshot().connections_revision,
                None,
                vec![],
            ))
            .error
            .is_none()
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while accepted_rx
            .recv_timeout(Duration::from_millis(100))
            .is_err()
        {
            assert!(Instant::now() < deadline, "probe never reached the server");
        }
        let (moved_address, moved_server) = recording_probe_server("400 Bad Request");
        assert!(
            host.dispatch(update_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                host.snapshot().connections_revision,
                "Probe",
                &format!("http://{moved_address}"),
                Some("synthetic-rotated-key"),
            ))
            .error
            .is_none()
        );
        assert!(
            host.snapshot().connection_test.is_none(),
            "编辑成功即隐藏指向该连接的结果"
        );
        assert!(
            host.worker.connection_probe.is_some(),
            "在途探测的占位保留到回执到达"
        );
        release_tx.send(()).unwrap();
        server.join().unwrap();
        // 轮询到迟到回执被处理：视图保持隐藏，占位随之结清。
        settle_connection_probe_slot(&mut host);
        assert!(
            host.snapshot().connection_test.is_none(),
            "迟到回执指向旧地址，被丢弃"
        );
        drop(moved_server);

        // 在途时撤权：清空结果，迟到回执被丢弃且不复活。
        let (address, accepted_rx, release_tx, server) = gated_probe_server();
        let revision = host.snapshot().connections_revision;
        assert!(
            host.dispatch(update_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                revision,
                "Probe",
                &format!("http://{address}"),
                Some("synthetic-probe-key"),
            ))
            .error
            .is_none()
        );
        assert!(
            host.dispatch(test_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                host.snapshot().connections_revision,
                None,
                vec![],
            ))
            .error
            .is_none()
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while accepted_rx
            .recv_timeout(Duration::from_millis(100))
            .is_err()
        {
            assert!(Instant::now() < deadline, "probe never reached the server");
        }
        assert!(host.dispatch(ChatCommand::Revoke).error.is_none());
        let revoked = host.snapshot();
        assert!(revoked.revoked);
        assert!(revoked.connection_test.is_none());
        assert!(
            host.worker.connection_probe.is_some(),
            "撤权只隐藏结果；在途探测的占位保留到回执到达"
        );
        // 撤权后的连接测试命令在宿主守卫被拒，不再发起新探测。
        let error = host
            .dispatch(test_connection_command(&connection.id, 1, 1, None, vec![]))
            .error
            .expect("a revoked host rejects connection tests");
        assert_eq!(error.code, "authorization_revoked");
        assert_eq!(error.disposition, "not_executed");
        release_tx.send(()).unwrap();
        let _ = server.join();
        settle_connection_probe_slot(&mut host);
        assert!(
            host.snapshot().connection_test.is_none(),
            "迟到回执处理后不复活任何视图"
        );
        assert!(host.snapshot().revoked);

        // 已有结果时更新/删除成功：指向该连接的结果立即隐藏。
        let root = isolated_root();
        let mut host = TestHost::with_root(root.clone(), 1);
        let (address, server) = recording_probe_server("400 Bad Request");
        let connection = make_connection(
            &mut host,
            format!("http://{address}"),
            Some("synthetic-probe-key"),
        );
        assert!(
            host.dispatch(test_connection_command(
                &connection.id,
                connection.version,
                host.snapshot().connections_revision,
                None,
                vec![],
            ))
            .error
            .is_none()
        );
        let (view, _request) = settle_connection_probe(&mut host, server);
        assert_eq!(view.status, "rejected", "{}", view.message);
        assert!(
            host.dispatch(update_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                host.snapshot().connections_revision,
                "Renamed",
                &format!("http://{address}"),
                None,
            ))
            .error
            .is_none()
        );
        assert!(
            host.snapshot().connection_test.is_none(),
            "更新后旧结果隐藏"
        );

        let (address, server) = recording_probe_server("400 Bad Request");
        let revision = host.snapshot().connections_revision;
        host.dispatch(update_connection_command(
            &connection.id,
            host.connection_version(&connection.id),
            revision,
            "Renamed",
            &format!("http://{address}"),
            Some("synthetic-probe-key"),
        ));
        assert!(
            host.dispatch(test_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                host.snapshot().connections_revision,
                None,
                vec![],
            ))
            .error
            .is_none()
        );
        let (view, _request) = settle_connection_probe(&mut host, server);
        assert_eq!(view.status, "rejected", "{}", view.message);
        assert!(
            host.dispatch(delete_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                host.snapshot().connections_revision,
            ))
            .error
            .is_none()
        );
        assert!(
            host.snapshot().connection_test.is_none(),
            "删除后旧结果隐藏"
        );
        assert!(host.worker.connection_probe.is_none());
    }

    /// 阻塞回环证明：连接改址后视图立即隐藏，但在途探测的占位保留到被阻塞的
    /// 响应放行；期间的重测被拒绝且服务收不到第二个请求，结束后显式再测才
    /// 向新地址发出恰好一个请求。
    #[test]
    fn connection_test_placeholder_holds_single_flight_across_readdress_until_the_probe_ends() {
        let held = BlockingProbeServer::start();
        let mut host = TestHost::new();
        let connection = make_connection(
            &mut host,
            format!("http://{}", held.address),
            Some("synthetic-probe-key"),
        );
        accept_model_less_test(&mut host, &connection.id);
        held.wait_until_held();
        assert_eq!(held.connection_count(), 1);
        assert_eq!(host.snapshot().connection_test.unwrap().status, "pending");

        // 在途时改址：结果立即隐藏，占位保留。
        let moved = BlockingProbeServer::start();
        assert!(
            host.dispatch(update_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                host.snapshot().connections_revision,
                "Probe",
                &format!("http://{}", moved.address),
                Some("synthetic-rotated-key"),
            ))
            .error
            .is_none()
        );
        assert!(
            host.snapshot().connection_test.is_none(),
            "改址立即隐藏过期结果"
        );
        assert!(host.worker.connection_probe.is_some(), "在途任务的占位保留");

        // 阻塞期间反复重测：一律 request_pending、未执行、不发布视图。
        for _ in 0..3 {
            assert_retest_refused_while_in_flight(&mut host, &connection.id);
            assert!(host.worker.connection_probe.is_some());
        }
        assert_connection_count_settled(&held, 1, "被持住的探测仍是旧地址收到的唯一请求");
        assert_connection_count_settled(&moved, 0, "阻塞期间的重测没有向新地址发出请求");

        // 放行被阻塞的响应：迟到的回执指向旧地址，被丢弃，占位结清。
        held.release();
        settle_connection_probe_slot(&mut host);
        assert!(
            host.snapshot().connection_test.is_none(),
            "迟到回执被丢弃，不复活视图"
        );
        assert!(host.worker.connection_probe.is_none());
        assert_eq!(held.connection_count(), 1);

        // 结束后显式再测：受理为新的一次 pending，新地址恰好收到一个请求。
        accept_model_less_test(&mut host, &connection.id);
        let pending = host.snapshot().connection_test.expect("retest is pending");
        assert_eq!(pending.status, "pending");
        assert_eq!(
            pending.connection_version,
            host.connection_version(&connection.id)
        );
        // 再测的请求到达新地址：此前它一个请求都没收到，现在恰好一个。
        moved.wait_until_held();
        assert_eq!(moved.connection_count(), 1, "结束后的再测只发出一个请求");
        moved.release();
        let view = settle_connection_probe_view(&mut host);
        assert_eq!(view.status, "passed", "{}", view.message);
        assert_eq!(view.http_status, Some(200));
        let moved_requests = moved.finish();
        assert_eq!(moved_requests.len(), 1, "结束后的再测只发出一个请求");
        assert!(
            moved_requests[0]
                .to_ascii_lowercase()
                .contains("authorization: bearer synthetic-rotated-key"),
            "再测使用改址后的凭据：{}",
            moved_requests[0]
        );
        let held_requests = held.finish();
        assert_eq!(held_requests.len(), 1);
        assert!(
            held_requests[0]
                .to_ascii_lowercase()
                .contains("authorization: bearer synthetic-probe-key"),
            "{}",
            held_requests[0]
        );
    }

    /// 阻塞回环证明：删除被测连接后另一条连接的重测同样被占位拦下；回执处理
    /// 后才能显式再测另一条连接。
    #[test]
    fn connection_test_placeholder_holds_single_flight_across_delete_until_the_probe_ends() {
        let held = BlockingProbeServer::start();
        let other_server = BlockingProbeServer::start();
        let mut host = TestHost::new();
        let connection = make_connection(
            &mut host,
            format!("http://{}", held.address),
            Some("synthetic-probe-key"),
        );
        let other = add_connection(
            &mut host,
            format!("http://{}", other_server.address),
            Some("synthetic-other-key"),
        );
        accept_model_less_test(&mut host, &connection.id);
        held.wait_until_held();
        assert_eq!(held.connection_count(), 1);

        // 在途时删除被测连接：结果立即隐藏，占位保留。
        assert!(
            host.dispatch(delete_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                host.snapshot().connections_revision,
            ))
            .error
            .is_none()
        );
        assert_eq!(host.snapshot().connections.len(), 1);
        assert!(
            host.snapshot().connection_test.is_none(),
            "删除立即隐藏过期结果"
        );
        assert!(host.worker.connection_probe.is_some(), "在途任务的占位保留");

        // 期间测试另一条连接：同一进程只允许一个在途探测，拒绝且不发请求。
        assert_retest_refused_while_in_flight(&mut host, &other.id);
        assert_connection_count_settled(&held, 1, "阻塞期间没有第二个请求到达旧地址");
        assert_connection_count_settled(&other_server, 0, "阻塞期间另一条连接的探测没有发出请求");

        // 放行：迟到回执因连接已不在目录被丢弃，占位结清。
        held.release();
        settle_connection_probe_slot(&mut host);
        assert!(host.snapshot().connection_test.is_none());
        assert!(host.worker.connection_probe.is_none());
        assert_eq!(held.finish().len(), 1);

        // 结束后显式再测另一条连接：受理，它指向的服务恰好收到一个请求。
        accept_model_less_test(&mut host, &other.id);
        other_server.wait_until_held();
        assert_eq!(other_server.connection_count(), 1);
        other_server.release();
        settle_connection_probe_slot(&mut host);
        let view = host
            .snapshot()
            .connection_test
            .expect("the retest publishes its own result");
        assert_eq!(view.connection_id, other.id);
        assert_eq!(view.status, "passed", "{}", view.message);
        assert_eq!(other_server.finish().len(), 1);
    }

    /// 阻塞回环证明：撤权与目录提交结果不确定的封闭路径都只隐藏结果，在途
    /// 占位保留到回执到达；期间不接受新的探测。
    #[test]
    fn connection_test_placeholder_outlives_revocation_and_uncertain_commit_until_the_probe_ends() {
        // 在途时撤权：快照不再带任何测试视图，占位保留到回执到达。
        let held = BlockingProbeServer::start();
        let mut host = TestHost::new();
        let connection = make_connection(
            &mut host,
            format!("http://{}", held.address),
            Some("synthetic-probe-key"),
        );
        accept_model_less_test(&mut host, &connection.id);
        held.wait_until_held();
        assert!(host.dispatch(ChatCommand::Revoke).error.is_none());
        let revoked = host.snapshot();
        assert!(revoked.revoked);
        assert!(revoked.connection_test.is_none(), "撤权后必为 null");
        assert!(host.worker.connection_probe.is_some(), "在途任务的占位保留");
        let error = host
            .dispatch(test_connection_command(&connection.id, 1, 1, None, vec![]))
            .error
            .expect("a revoked host rejects connection tests");
        assert_eq!(error.code, "authorization_revoked");
        assert_eq!(error.disposition, "not_executed");
        assert_connection_count_settled(&held, 1, "撤权后没有第二个请求到达服务");
        held.release();
        settle_connection_probe_slot(&mut host);
        assert!(host.worker.connection_probe.is_none());
        assert!(host.snapshot().connection_test.is_none());
        assert!(host.snapshot().revoked);
        assert_eq!(held.finish().len(), 1);

        // 目录提交结果不确定的封闭路径（目录可能已经发布）：改址已经生效但结果
        // 未知时，结果隐藏、占位保留，重测被拒绝且不到达任何地址。
        let held = BlockingProbeServer::start();
        let moved = BlockingProbeServer::start();
        let mut host = TestHost::new();
        let connection = make_connection(
            &mut host,
            format!("http://{}", held.address),
            Some("synthetic-probe-key"),
        );
        accept_model_less_test(&mut host, &connection.id);
        held.wait_until_held();
        assert!(
            host.dispatch(update_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                host.snapshot().connections_revision,
                "Probe",
                &format!("http://{}", moved.address),
                Some("synthetic-rotated-key"),
            ))
            .error
            .is_none()
        );
        host.worker.close_after_uncertain_commit(&[]);
        assert!(
            host.snapshot().connection_test.is_none(),
            "封闭路径立即隐藏过期结果"
        );
        assert!(host.worker.connection_probe.is_some(), "在途任务的占位保留");
        assert_retest_refused_while_in_flight(&mut host, &connection.id);
        assert_connection_count_settled(&held, 1, "封闭路径之后没有第二个请求到达旧地址");
        assert_connection_count_settled(&moved, 0, "封闭路径之后重测没有到达新地址");
        held.release();
        settle_connection_probe_slot(&mut host);
        assert!(host.worker.connection_probe.is_none());
        assert!(
            host.snapshot().connection_test.is_none(),
            "迟到回执指向旧地址，被丢弃"
        );
        // 回执处理后显式再测：受理，新地址恰好收到一个请求。
        accept_model_less_test(&mut host, &connection.id);
        moved.wait_until_held();
        moved.release();
        let view = settle_connection_probe_view(&mut host);
        assert_eq!(view.status, "passed", "{}", view.message);
        assert_eq!(held.finish().len(), 1);
        assert_eq!(moved.finish().len(), 1);
    }

    /// 回执已到达但宿主循环尚未轮询时，显式重测先收走回执再受理，不会被已经
    /// 结束的探测继续挡住。
    #[test]
    fn connection_test_reaps_an_arrived_reply_before_deciding_single_flight() {
        let (address, server) = recording_probe_server("200 OK");
        let mut host = TestHost::new();
        let connection = make_connection(
            &mut host,
            format!("http://{address}"),
            Some("synthetic-probe-key"),
        );
        // 模拟上一条探测已经结束：回执已排在通道里，但宿主循环还没有轮询，
        // 账目仍显示在途。
        let (reply_tx, reply_rx) = mpsc::channel();
        reply_tx
            .send(moe_desktop_adapters::connection_probe::ProbeReply {
                verdict: moe_desktop_adapters::connection_probe::ProbeVerdict::Rejected,
                http_status: Some(400),
                elapsed_ms: 1,
            })
            .unwrap();
        let summary = host
            .worker
            .connection_summary(&connection.id)
            .expect("the connection is in the catalog");
        host.worker.connection_probe = Some(PendingConnectionProbe {
            receiver: reply_rx,
            connection_id: connection.id.clone(),
            connection_version: summary.version,
            scope: ConnectionCredentialScope::of(&summary),
            model: None,
            with_key: true,
        });
        // 显式重测：先收走已到达的回执，再受理新的探测。
        accept_model_less_test(&mut host, &connection.id);
        assert_eq!(host.snapshot().connection_test.unwrap().status, "pending");
        let (view, request) = settle_connection_probe(&mut host, server);
        assert_eq!(view.status, "passed", "{}", view.message);
        assert!(
            request.starts_with("POST /chat/completions HTTP/1.1"),
            "{request}"
        );
        assert!(host.worker.connection_probe.is_none());
    }

    #[test]
    fn bubble_window_cannot_dispatch_connection_test() {
        assert!(dispatch_allowed(
            "main",
            &test_connection_command("conn-x", 1, 1, None, vec![])
        ));
        assert!(!dispatch_allowed(
            "bubble",
            &test_connection_command("conn-x", 1, 1, None, vec![])
        ));
        assert!(!dispatch_allowed(
            "menu",
            &test_connection_command("conn-x", 1, 1, Some("model"), vec![])
        ));
    }

    #[test]
    fn connection_test_maps_unauthorized_server_error_and_unreachable() {
        let mut host = TestHost::new();

        // 401（带了 Key）：服务拒绝凭据。
        let (address, server) = recording_probe_server("401 Unauthorized");
        let connection = make_connection(
            &mut host,
            format!("http://{address}"),
            Some("synthetic-probe-key"),
        );
        assert!(
            host.dispatch(test_connection_command(
                &connection.id,
                connection.version,
                host.snapshot().connections_revision,
                None,
                vec![],
            ))
            .error
            .is_none()
        );
        let (view, _request) = settle_connection_probe(&mut host, server);
        assert_eq!(view.status, "unauthorized");
        assert_eq!(view.http_status, Some(401));
        assert!(view.message.contains("服务拒绝了凭据"), "{}", view.message);

        // 500：服务端出错。改址必须显式带 Key；每次 update 后复验成功。
        let (address, server) = recording_probe_server("500 Internal Server Error");
        let revision = host.snapshot().connections_revision;
        assert!(
            host.dispatch(update_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                revision,
                "Probe",
                &format!("http://{address}"),
                Some("synthetic-probe-key"),
            ))
            .error
            .is_none()
        );
        assert!(
            host.dispatch(test_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                host.snapshot().connections_revision,
                None,
                vec![],
            ))
            .error
            .is_none()
        );
        let (view, _request) = settle_connection_probe(&mut host, server);
        assert_eq!(view.status, "server_error");
        assert_eq!(view.http_status, Some(500));

        // 没有人监听的回环端口：连接拒绝 → unreachable，httpStatus 为 null。
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let refused_address = listener.local_addr().unwrap();
        drop(listener);
        let revision = host.snapshot().connections_revision;
        assert!(
            host.dispatch(update_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                revision,
                "Probe",
                &format!("http://{refused_address}"),
                Some("synthetic-probe-key"),
            ))
            .error
            .is_none()
        );
        assert!(
            host.dispatch(test_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                host.snapshot().connections_revision,
                None,
                vec![],
            ))
            .error
            .is_none()
        );
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            host.worker.poll_connection_probe();
            let view = host.snapshot().connection_test.clone();
            match view {
                Some(view) if view.status == "unreachable" => {
                    assert_eq!(view.http_status, None);
                    break;
                }
                Some(view) if view.status != "pending" => {
                    panic!("expected unreachable, got {view:?}")
                }
                _ if Instant::now() >= deadline => panic!("connection test did not settle"),
                _ => thread::sleep(Duration::from_millis(5)),
            }
        }

        // 3xx 不跟随重定向：model=None 时按 rejected 与固定文案收口。
        let (address, server) = recording_probe_server("302 Found");
        let revision = host.snapshot().connections_revision;
        assert!(
            host.dispatch(update_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                revision,
                "Probe",
                &format!("http://{address}"),
                Some("synthetic-probe-key"),
            ))
            .error
            .is_none()
        );
        assert!(
            host.dispatch(test_connection_command(
                &connection.id,
                host.connection_version(&connection.id),
                host.snapshot().connections_revision,
                None,
                vec![],
            ))
            .error
            .is_none()
        );
        let (view, _request) = settle_connection_probe(&mut host, server);
        assert_eq!(view.status, "rejected");
        assert_eq!(view.http_status, Some(302));
        assert!(view.message.contains("重定向"), "{}", view.message);
        assert!(host.worker.connection_probe.is_none());
    }
}
