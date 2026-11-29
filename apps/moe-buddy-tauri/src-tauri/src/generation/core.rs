//! W2b 生成核心状态机：项目 context、用途授权、任务账本、物理资源与退出保护。
//! 纯状态推进，不做 I/O；所有变更由 WorkbenchState 的受信同步边界串行调用，
//! 任何可见变化都推进单调 revision，溢出拒绝且不留下半状态。

use std::fmt;

use super::catalog::{Catalog, CatalogSource};
use super::protocol::{
    BindingEpochs, BindingView, GenerationError, GenerationResult, GenerationState,
    MAX_SAFE_INTEGER, ProjectContext, Purpose, TaskCode, TaskDelivery, TaskStatus, TaskView,
};
use moe_desktop_adapters::generation::GenerationResponse;

/// 每进程任务累计上限。
pub(crate) const MAX_TASKS: usize = 64;
/// 每进程同时在途物理请求上限。
pub(crate) const MAX_ACTIVE_OPERATIONS: u32 = 2;
/// 内存保留结果总量上限。
pub(crate) const MAX_RESULT_BYTES: u64 = 64 * 1024 * 1024;
/// 单图片结果上限（与传输一致）。
pub(crate) const MAX_IMAGE_RESULT_BYTES: u64 = 12 * 1024 * 1024;
/// 单视频结果上限（与传输一致）。
pub(crate) const MAX_VIDEO_RESULT_BYTES: u64 = 32 * 1024 * 1024;

/// 内置助手只支持现有 openai-compatible Chat 子集；其他协议不自动声明可用。
const ASSISTANT_CHAT_PROTOCOL: &str = "openai-compatible";

/// 助手目录投影：非秘密字段，端点仅显示受信解析后的实际 Chat 根。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AssistantPresetEntry {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) protocol: String,
    pub(crate) endpoint: String,
    pub(crate) default_model: String,
    pub(crate) credential_available: bool,
    pub(crate) supported: bool,
}

/// 出站解析结果；Key 只在内部使用，Debug 明确脱敏。
pub(crate) struct AssistantSend {
    pub(crate) endpoint_root: String,
    pub(crate) model: String,
    pub(crate) catalog_revision: u64,
    pub(crate) key: String,
}

impl fmt::Debug for AssistantSend {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Key、完整端点与模型原文都不进入调试输出。
        formatter
            .debug_struct("AssistantSend")
            .field("endpoint_root", &"[redacted]")
            .field("model", &"[redacted]")
            .field("catalog_revision", &self.catalog_revision)
            .field("key", &"[redacted]")
            .finish()
    }
}

pub(crate) struct GenerationCore {
    revision: u64,
    catalog: Option<Catalog>,
    catalog_revision: u64,
    /// 当前进程 Key（原授权 owner 内解析）；不进入任何投影。
    current_key: Option<String>,
    document_revision: u64,
    document_session: Option<String>,
    context: Option<OwnedContext>,
    open_generation: u64,
    binding_epochs: [u64; 2],
    bindings: [Option<Binding>; 2],
    tasks: Vec<Task>,
    next_task_sequence: u64,
    next_project_sequence: u64,
    next_dispatch_sequence: u64,
    active_operations: u32,
    reserved_result_bytes: u64,
    exit_blocked: bool,
}

impl fmt::Debug for GenerationCore {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 提示词、结果字节、Key 与供应商 id 一律不进入调试输出。
        formatter
            .debug_struct("GenerationCore")
            .field("revision", &self.revision)
            .field("catalog_revision", &self.catalog_revision)
            .field("has_key", &self.current_key.is_some())
            .field("document_revision", &self.document_revision)
            .field("document_session", &self.document_session)
            .field("context", &self.context())
            .field("open_generation", &self.open_generation)
            .field("binding_epochs", &self.binding_epochs)
            .field("tasks", &self.tasks.len())
            .field("active_operations", &self.active_operations)
            .field("reserved_result_bytes", &self.reserved_result_bytes)
            .field("exit_blocked", &self.exit_blocked)
            .finish()
    }
}

#[derive(Clone)]
pub(crate) struct OwnedContext {
    pub(crate) project_id: String,
    pub(crate) open_generation: u64,
    pub(crate) graph_version: u64,
    /// 已通过 v1 校验的本地图快照；仅用于来源复验与恢复读取。
    pub(crate) project_json: String,
}

impl OwnedContext {
    pub(crate) fn view(&self) -> ProjectContext {
        ProjectContext {
            project_id: self.project_id.clone(),
            open_generation: self.open_generation,
            graph_version: self.graph_version,
        }
    }
}

#[derive(Clone)]
pub(crate) struct Binding {
    pub(crate) purpose: Purpose,
    pub(crate) preset_id: String,
    pub(crate) model: String,
    pub(crate) endpoint_root: String,
    /// 授权时解析的原 owner 进程 Key；仅出站适配可见。
    pub(crate) key: String,
    pub(crate) catalog_revision: u64,
    pub(crate) context: ProjectContext,
}

impl Binding {
    fn view(&self, binding_revision: u64, transmission_allowed: bool) -> BindingView {
        BindingView {
            purpose: self.purpose,
            preset_id: self.preset_id.clone(),
            model: self.model.clone(),
            binding_revision,
            catalog_revision: self.catalog_revision,
            transmission_allowed,
        }
    }
}

struct Task {
    id: String,
    request_id: String,
    revision: u64,
    source: ProjectContext,
    source_node_id: Option<String>,
    purpose: Purpose,
    preset_id: String,
    model: String,
    /// 原始提示词；刷新出站需要完整输入，不进入任何投影。
    prompt: String,
    binding_revision: u64,
    status: TaskStatus,
    delivery: TaskDelivery,
    resource_busy: bool,
    can_refresh: bool,
    provider_id: Option<String>,
    result: Option<CachedResult>,
    acknowledged: bool,
    code: Option<TaskCode>,
    /// 在途操作票据；与完成回执匹配，防止迟到/异源完成写错任务。
    /// 取消只失效接纳票据，不丢物理所有权。
    dispatch: Option<u64>,
    /// 物理所有权票据：本任务最后一次出站操作的 dispatch；
    /// 只有携带匹配票据的完成回执才能释放物理资源与结果预留。
    owner_dispatch: Option<u64>,
    /// 本任务在途物理操作的结果预算预留；接纳时转为实际字节，回执时释放。
    reserved_bytes: u64,
    /// 撤权/来源失效后关闭本地结果接纳；已发请求按取消/未知语义保留。
    admission_open: bool,
}

pub(crate) struct CachedResult {
    pub(crate) mime_type: String,
    pub(crate) bytes: Vec<u8>,
    pub(crate) data_url: String,
}

impl Task {
    fn view(&self) -> TaskView {
        TaskView {
            id: self.id.clone(),
            request_id: self.request_id.clone(),
            revision: self.revision,
            source: self.source.clone(),
            source_node_id: self.source_node_id.clone(),
            purpose: self.purpose,
            preset_id: self.preset_id.clone(),
            model: self.model.clone(),
            binding_revision: self.binding_revision,
            status: self.status,
            delivery: self.delivery,
            progress: None,
            resource_busy: self.resource_busy,
            can_refresh: self.can_refresh
                && self.admission_open
                && !self.acknowledged
                && !self.resource_busy
                && matches!(self.status, TaskStatus::Running | TaskStatus::Unknown),
            result_available: self.result.is_some(),
            acknowledged: self.acknowledged,
            code: self.code.map(TaskCode::as_str),
        }
    }

    fn terminal(&self) -> bool {
        matches!(
            self.status,
            TaskStatus::Succeeded | TaskStatus::Failed | TaskStatus::Cancelled
        )
    }
}

/// 网络完成回执；宿主轮询后在同一同步边界内接纳。
pub(crate) struct GenerationCompletion {
    pub(crate) task_id: String,
    pub(crate) dispatch: u64,
    pub(crate) outcome:
        Result<GenerationResponse, moe_desktop_adapters::generation::GenerationTransportError>,
    /// true 表示预检拒绝或执行线程未启动：可证明未出站。
    pub(crate) not_started: bool,
    /// 级联前响应已受理的视频 provider id；终态裁决前登记为阶段证据。
    pub(crate) accepted_video_state: Option<String>,
}

/// 采用裁决通过后交给 glue 层的构造信息。
pub(crate) struct AdoptInfo {
    pub(crate) task_index: usize,
    pub(crate) purpose: Purpose,
    pub(crate) mime_type: String,
    pub(crate) bytes_len: u64,
    pub(crate) data_url: String,
}

/// 提交受理后的出站载荷；网络在锁外执行。
pub(crate) struct SubmitPlan {
    pub(crate) task_id: String,
    pub(crate) dispatch: u64,
    pub(crate) purpose: Purpose,
    pub(crate) endpoint_root: String,
    pub(crate) model: String,
    pub(crate) key: String,
}

pub(crate) struct RefreshPlan {
    pub(crate) task_id: String,
    pub(crate) dispatch: u64,
    pub(crate) endpoint_root: String,
    pub(crate) model: String,
    pub(crate) key: String,
    pub(crate) prompt: String,
    pub(crate) provider_id: String,
}

impl GenerationCore {
    pub(crate) fn new() -> Self {
        Self {
            revision: 1,
            catalog: None,
            catalog_revision: 1,
            current_key: None,
            document_revision: 1,
            document_session: None,
            context: None,
            open_generation: 1,
            binding_epochs: [1, 1],
            bindings: [None, None],
            tasks: Vec::new(),
            next_task_sequence: 1,
            next_project_sequence: 1,
            next_dispatch_sequence: 1,
            active_operations: 0,
            reserved_result_bytes: 0,
            exit_blocked: false,
        }
    }

    fn ensure_revision_available(&self) -> Result<(), GenerationError> {
        if self.revision >= MAX_SAFE_INTEGER {
            return Err(GenerationError::BridgeUnavailable);
        }
        Ok(())
    }

    fn bump(&mut self) -> Result<(), GenerationError> {
        self.ensure_revision_available()?;
        self.revision += 1;
        Ok(())
    }

    pub(crate) fn revision(&self) -> u64 {
        self.revision
    }

    /// 当前受信预设目录修订；助手目录/绑定只按它复验来源，不比较端点字符串。
    pub(crate) fn catalog_revision(&self) -> u64 {
        self.catalog_revision
    }

    pub(crate) fn document_revision(&self) -> u64 {
        self.document_revision
    }

    pub(crate) fn document_session(&self) -> Option<&str> {
        self.document_session.as_deref()
    }

    pub(crate) fn open_generation(&self) -> u64 {
        self.open_generation
    }

    #[cfg(test)]
    pub(crate) fn exhaust_graph_version_for_test(&mut self) {
        self.context.as_mut().expect("test context").graph_version = MAX_SAFE_INTEGER;
    }

    pub(crate) fn context(&self) -> Option<ProjectContext> {
        self.context.as_ref().map(OwnedContext::view)
    }

    pub(crate) fn context_parts(&self) -> Option<(ProjectContext, &str)> {
        self.context
            .as_ref()
            .map(|context| (context.view(), context.project_json.as_str()))
    }

    pub(crate) fn exit_blocked_by_tasks(&self) -> bool {
        self.tasks.iter().any(|task| match task.status {
            TaskStatus::Queued | TaskStatus::Running => true,
            TaskStatus::Unknown => !task.acknowledged,
            TaskStatus::Succeeded => !task.acknowledged && task.result.is_some(),
            TaskStatus::Failed | TaskStatus::Cancelled => false,
        }) || self.active_operations > 0
    }

    pub(crate) fn set_exit_prompt(&mut self, blocked: bool) -> Result<bool, GenerationError> {
        if self.exit_blocked == blocked {
            return Ok(false);
        }
        self.ensure_revision_available()?;
        self.exit_blocked = blocked;
        self.bump()?;
        Ok(true)
    }

    pub(crate) fn generation_state(&self) -> GenerationState {
        GenerationState {
            revision: self.revision,
            context: self.context(),
            catalog_revision: self.catalog_revision,
            document_revision: self.document_revision,
            document_session: self.document_session.clone(),
            binding_epochs: BindingEpochs {
                image: self.binding_epochs[Purpose::Image.index()],
                video: self.binding_epochs[Purpose::Video.index()],
            },
            presets: self
                .catalog
                .as_ref()
                .map(|catalog| {
                    catalog
                        .entries
                        .iter()
                        .map(|entry| entry.summary.clone())
                        .collect()
                })
                .unwrap_or_default(),
            bindings: self
                .bindings
                .iter()
                .zip(self.binding_epochs.iter())
                .filter_map(|(binding, epoch)| {
                    binding
                        .as_ref()
                        .map(|binding| binding.view(*epoch, self.binding_valid(binding)))
                })
                .collect(),
            tasks: self.tasks.iter().map(Task::view).collect(),
            exit_blocked: self.exit_blocked,
            active_resources: self.active_operations,
        }
    }

    fn binding_valid(&self, binding: &Binding) -> bool {
        self.catalog.as_ref().is_some_and(|catalog| {
            catalog.credential_available && binding.catalog_revision == self.catalog_revision
        })
    }

    // ---- 内置助手窄只读目录与出站解析 ----
    // 只读取原授权 owner 已发布的实际目录与进程 Key；不扫描存档、不读环境。

    /// 投影助手可用的 Chat 预设子集；offline-fixture 与无受信根一律不可发送。
    pub(crate) fn assistant_catalog(&self) -> (u64, Vec<AssistantPresetEntry>) {
        let credential_available = self
            .catalog
            .as_ref()
            .is_some_and(|catalog| catalog.credential_available);
        let entries = self
            .catalog
            .as_ref()
            .map(|catalog| {
                catalog
                    .entries
                    .iter()
                    .map(|entry| {
                        let supported = entry.summary.protocol == ASSISTANT_CHAT_PROTOCOL
                            && entry.endpoint_root.is_some();
                        AssistantPresetEntry {
                            id: entry.summary.id.clone(),
                            label: entry.summary.label.clone(),
                            protocol: entry.summary.protocol.clone(),
                            endpoint: entry
                                .endpoint_root
                                .clone()
                                .unwrap_or_else(|| entry.summary.endpoint.clone()),
                            default_model: entry.summary.default_model.clone(),
                            credential_available,
                            supported,
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        (self.catalog_revision, entries)
    }

    /// 出站前解析：目录修订、原 owner 预设、Chat 子集、模型与进程 Key 一并复验。
    /// 返回的 Key 只由内部绑定/worker 使用，不进入任何 DTO 或 Debug。
    pub(crate) fn resolve_assistant_send(
        &self,
        catalog_revision: u64,
        preset_id: &str,
        model: &str,
    ) -> Result<AssistantSend, GenerationError> {
        if catalog_revision != self.catalog_revision {
            return Err(GenerationError::StaleCatalog);
        }
        let Some(catalog) = self.catalog.as_ref() else {
            return Err(GenerationError::UnsupportedPreset);
        };
        let Some(entry) = catalog
            .entries
            .iter()
            .find(|entry| entry.summary.id == preset_id)
        else {
            return Err(GenerationError::UnsupportedPreset);
        };
        if entry.summary.protocol != ASSISTANT_CHAT_PROTOCOL {
            return Err(GenerationError::UnsupportedPreset);
        }
        let Some(endpoint_root) = entry.endpoint_root.clone() else {
            return Err(GenerationError::UnsupportedPreset);
        };
        if !catalog.credential_available {
            return Err(GenerationError::CredentialUnavailable);
        }
        let Some(key) = self.current_key.as_ref().filter(|key| !key.is_empty()) else {
            return Err(GenerationError::CredentialUnavailable);
        };
        if !super::protocol::valid_model(model) {
            return Err(GenerationError::InvalidParameters);
        }
        Ok(AssistantSend {
            endpoint_root,
            model: model.to_owned(),
            catalog_revision: self.catalog_revision,
            key: key.clone(),
        })
    }

    fn find_task_index(&self, task_id: &str) -> Option<usize> {
        self.tasks.iter().position(|task| task.id == task_id)
    }

    fn advance_epoch(&mut self, index: usize) -> Result<(), GenerationError> {
        if self.binding_epochs[index] >= MAX_SAFE_INTEGER {
            return Err(GenerationError::BridgeUnavailable);
        }
        self.binding_epochs[index] += 1;
        Ok(())
    }

    // ---- 目录与凭据 ----

    /// 目录刷新：来源未变则不动；变化则推进修订、作废全部授权并推进双用途水位，
    /// 同时关闭在途任务的结果接纳。
    pub(crate) fn refresh_catalog(
        &mut self,
        source: CatalogSource,
        catalog: Catalog,
        key: Option<String>,
    ) -> Result<bool, GenerationError> {
        if self
            .catalog
            .as_ref()
            .is_some_and(|current| current.source == source)
        {
            return Ok(false);
        }
        if self.catalog_revision >= MAX_SAFE_INTEGER {
            return Err(GenerationError::BridgeUnavailable);
        }
        self.ensure_revision_available()?;
        if catalog.entries.len() > 32 {
            return Err(GenerationError::CapacityExceeded);
        }
        self.invalidate_authorizations()?;
        self.catalog_revision += 1;
        self.current_key = key;
        self.catalog = Some(catalog);
        self.bump()?;
        Ok(true)
    }

    /// 作废全部用途授权并关闭在途结果接纳；调用方保证水位余量。
    fn invalidate_authorizations(&mut self) -> Result<(), GenerationError> {
        if self
            .binding_epochs
            .iter()
            .any(|epoch| *epoch >= MAX_SAFE_INTEGER)
        {
            return Err(GenerationError::BridgeUnavailable);
        }
        for index in 0..2 {
            self.bindings[index] = None;
            self.advance_epoch(index)?;
        }
        for task in &mut self.tasks {
            if !task.terminal() {
                task.admission_open = false;
            }
        }
        Ok(())
    }

    // ---- document 装载围栏 ----

    /// attach 前的完整水位预检，避免留下半状态。
    pub(crate) fn reserve_attach(&self) -> Result<(), GenerationError> {
        self.ensure_revision_available()?;
        if self.document_revision >= MAX_SAFE_INTEGER
            || self.open_generation >= MAX_SAFE_INTEGER
            || self
                .binding_epochs
                .iter()
                .any(|epoch| *epoch >= MAX_SAFE_INTEGER)
        {
            return Err(GenerationError::BridgeUnavailable);
        }
        Ok(())
    }

    /// reload 恢复重建：attach 之外还需用保留图建立新 context；
    /// 两步推进与项目序列在副作用前一并预检，避免 attach 后重建失败留半状态。
    pub(crate) fn reserve_attach_with_recovery(&self) -> Result<(), GenerationError> {
        self.reserve_attach()?;
        if MAX_SAFE_INTEGER.saturating_sub(self.revision) < 2
            || self.next_project_sequence >= MAX_SAFE_INTEGER
        {
            return Err(GenerationError::BridgeUnavailable);
        }
        Ok(())
    }

    /// attach：CAS 当前 documentRevision；同 session 已登记时仅幂等确认。
    /// 推进装载代际、作废 context 与全部授权；保留 dirty、物理资源与全部任务。
    /// 返回 (新 documentRevision, 是否发生实际转换)。
    pub(crate) fn attach(
        &mut self,
        session: &str,
        expected_document_revision: u64,
    ) -> Result<(u64, bool), GenerationError> {
        if expected_document_revision != self.document_revision {
            return Err(GenerationError::StaleSession);
        }
        if self.document_session.as_deref() == Some(session) {
            return Ok((self.document_revision, false));
        }
        self.reserve_attach()?;
        self.document_session = Some(session.to_owned());
        self.document_revision += 1;
        self.context = None;
        self.open_generation += 1;
        self.invalidate_authorizations()?;
        self.bump()?;
        Ok((self.document_revision, true))
    }

    // ---- 项目 context ----

    pub(crate) fn reserve_project_sequence(&self) -> Result<(), GenerationError> {
        self.ensure_revision_available()?;
        if self.next_project_sequence >= MAX_SAFE_INTEGER {
            return Err(GenerationError::BridgeUnavailable);
        }
        Ok(())
    }

    /// 首次接纳：分配 opaque 项目 id 并建立 context。
    pub(crate) fn establish_context(
        &mut self,
        project_json: String,
    ) -> Result<ProjectContext, GenerationError> {
        if self.context.is_some() {
            return Err(GenerationError::StaleContext);
        }
        self.reserve_project_sequence()?;
        let sequence = self.next_project_sequence;
        self.next_project_sequence += 1;
        let context = OwnedContext {
            project_id: format!("wp-{sequence:x}"),
            open_generation: self.open_generation,
            graph_version: 1,
            project_json,
        };
        let view = context.view();
        self.context = Some(context);
        self.bump()?;
        Ok(view)
    }

    pub(crate) fn verify_context(&self, expected: &ProjectContext) -> Result<(), GenerationError> {
        if self.context().as_ref() != Some(expected) {
            return Err(GenerationError::StaleContext);
        }
        Ok(())
    }

    /// 图快照替换：节点/连线定义实际变化才推进 graphVersion；视口平移缩放不推进。
    pub(crate) fn accept_project_graph(
        &mut self,
        expected: &ProjectContext,
        project_json: String,
        definitions_changed: bool,
    ) -> Result<ProjectContext, GenerationError> {
        self.ensure_revision_available()?;
        {
            let Some(context) = self.context.as_ref() else {
                return Err(GenerationError::StaleContext);
            };
            if context.view() != *expected {
                return Err(GenerationError::StaleContext);
            }
            if definitions_changed && context.graph_version >= MAX_SAFE_INTEGER {
                return Err(GenerationError::BridgeUnavailable);
            }
        }
        let Some(context) = self.context.as_mut() else {
            return Err(GenerationError::StaleContext);
        };
        if definitions_changed {
            context.graph_version += 1;
        }
        context.project_json = project_json;
        let view = context.view();
        self.bump()?;
        Ok(view)
    }

    /// 判定两次项目 JSON 的节点/连线定义是否实际变化（视口与名称等不推进图版本）。
    pub(crate) fn definitions_changed(previous: &str, next: &str) -> bool {
        let extract = |text: &str| -> serde_json::Value {
            serde_json::from_str::<serde_json::Value>(text)
                .map(|value| {
                    serde_json::json!({
                        "nodes": value.get("nodes").cloned().unwrap_or(serde_json::Value::Null),
                        "connections": value.get("connections").cloned().unwrap_or(serde_json::Value::Null),
                    })
                })
                .unwrap_or(serde_json::Value::Null)
        };
        extract(previous) != extract(next)
    }

    // ---- 授权 ----

    pub(crate) fn authorize(
        &mut self,
        context: &ProjectContext,
        catalog_revision: u64,
        expected_binding_revision: u64,
        preset_id: &str,
        purpose: Purpose,
        model: &str,
    ) -> Result<(), GenerationError> {
        self.ensure_revision_available()?;
        self.verify_context(context)?;
        let Some(catalog) = self.catalog.as_ref() else {
            return Err(GenerationError::UnsupportedPreset);
        };
        if catalog_revision != self.catalog_revision {
            return Err(GenerationError::StaleCatalog);
        }
        let index = purpose.index();
        if expected_binding_revision != self.binding_epochs[index] {
            return Err(GenerationError::StaleBinding);
        }
        let Some(entry) = catalog
            .entries
            .iter()
            .find(|entry| entry.summary.id == preset_id)
        else {
            return Err(GenerationError::UnsupportedPreset);
        };
        if !entry.summary.supported_purposes.contains(&purpose) || entry.endpoint_root.is_none() {
            return Err(GenerationError::UnsupportedPreset);
        }
        if !super::protocol::valid_model(model) {
            return Err(GenerationError::InvalidParameters);
        }
        let Some(key) = self.current_key.as_ref().filter(|key| !key.is_empty()) else {
            return Err(GenerationError::CredentialUnavailable);
        };
        if self.binding_epochs[index] >= MAX_SAFE_INTEGER {
            return Err(GenerationError::BridgeUnavailable);
        }
        self.bindings[index] = Some(Binding {
            purpose,
            preset_id: preset_id.to_owned(),
            model: model.to_owned(),
            endpoint_root: entry.endpoint_root.clone().expect("checked endpoint root"),
            key: key.clone(),
            catalog_revision: self.catalog_revision,
            context: context.clone(),
        });
        self.advance_epoch(index)?;
        self.bump()?;
        Ok(())
    }

    pub(crate) fn revoke(
        &mut self,
        context: &ProjectContext,
        purpose: Purpose,
        expected_binding_revision: u64,
    ) -> Result<(), GenerationError> {
        self.ensure_revision_available()?;
        self.verify_context(context)?;
        let index = purpose.index();
        if expected_binding_revision != self.binding_epochs[index] {
            return Err(GenerationError::StaleBinding);
        }
        if self.binding_epochs[index] >= MAX_SAFE_INTEGER {
            return Err(GenerationError::BridgeUnavailable);
        }
        self.bindings[index] = None;
        for task in &mut self.tasks {
            if task.purpose == purpose && !task.terminal() {
                task.admission_open = false;
            }
        }
        self.advance_epoch(index)?;
        self.bump()?;
        Ok(())
    }

    fn binding_for(&self, purpose: Purpose) -> Option<&Binding> {
        self.bindings[purpose.index()].as_ref()
    }

    /// 纯检查：预留 size 后结果预算仍在上限内；提交在全部校验通过后才实际记账。
    fn result_budget_fits(&self, size: u64) -> bool {
        self.reserved_result_bytes
            .checked_add(size)
            .is_some_and(|total| total <= MAX_RESULT_BYTES)
    }

    // ---- 提交 ----

    /// 受理提交：校验授权、来源、图版本、参数和容量，登记任务并返回出站载荷。
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn submit(
        &mut self,
        context: &ProjectContext,
        binding_revision: u64,
        request_id: &str,
        purpose: Purpose,
        source_node_id: Option<&str>,
        prompt: &str,
        size: &str,
        seconds: Option<u8>,
    ) -> Result<SubmitPlan, GenerationError> {
        self.ensure_revision_available()?;
        self.verify_context(context)?;
        let index = purpose.index();
        // 授权复验只在绑定数据快照上进行，避免后续账本变更的借位冲突。
        let (preset_id, model, endpoint_root, key) = {
            let Some(binding) = self.binding_for(purpose) else {
                return Err(GenerationError::StaleBinding);
            };
            if self.binding_epochs[index] != binding_revision {
                return Err(GenerationError::StaleBinding);
            }
            if binding.context.project_id != context.project_id
                || binding.context.open_generation != context.open_generation
                || !self.binding_valid(binding)
            {
                return Err(GenerationError::StaleCatalog);
            }
            (
                binding.preset_id.clone(),
                binding.model.clone(),
                binding.endpoint_root.clone(),
                binding.key.clone(),
            )
        };
        if !super::protocol::valid_identifier(request_id)
            || !super::protocol::valid_prompt(prompt)
            || !super::protocol::valid_size(purpose, size)
            || !super::protocol::valid_seconds(purpose, seconds)
        {
            return Err(GenerationError::InvalidParameters);
        }
        if let Some(node_id) = source_node_id
            && !self.node_text_matches(&context.project_id, node_id, prompt)
        {
            return Err(GenerationError::InvalidParameters);
        }
        if self.tasks.iter().any(|task| {
            task.request_id == request_id
                && task.source.project_id == context.project_id
                && task.source.open_generation == context.open_generation
        }) {
            return Err(GenerationError::DuplicateRequest);
        }
        if self.tasks.len() >= MAX_TASKS {
            return Err(GenerationError::CapacityExceeded);
        }
        // 结果预算在出站前按该用途单结果上限预留；取消后未释放的物理资源仍占用预算。
        let result_cap = match purpose {
            Purpose::Image => MAX_IMAGE_RESULT_BYTES,
            Purpose::Video => MAX_VIDEO_RESULT_BYTES,
        };
        if !self.result_budget_fits(result_cap) {
            return Err(GenerationError::CapacityExceeded);
        }
        if self.active_operations >= MAX_ACTIVE_OPERATIONS {
            return Err(GenerationError::ResourceBusy);
        }
        if self.next_task_sequence >= MAX_SAFE_INTEGER
            || self.next_dispatch_sequence >= MAX_SAFE_INTEGER
        {
            return Err(GenerationError::BridgeUnavailable);
        }
        let task_id = format!("gtask-{:x}", self.next_task_sequence);
        self.next_task_sequence += 1;
        let dispatch = self.next_dispatch_sequence;
        self.next_dispatch_sequence += 1;
        self.tasks.push(Task {
            id: task_id.clone(),
            request_id: request_id.to_owned(),
            revision: 1,
            source: context.clone(),
            source_node_id: source_node_id.map(str::to_owned),
            purpose,
            preset_id: preset_id.clone(),
            model: model.clone(),
            prompt: prompt.to_owned(),
            binding_revision,
            status: TaskStatus::Queued,
            delivery: TaskDelivery::NotSent,
            resource_busy: true,
            can_refresh: false,
            provider_id: None,
            result: None,
            acknowledged: false,
            code: None,
            dispatch: Some(dispatch),
            owner_dispatch: Some(dispatch),
            reserved_bytes: result_cap,
            admission_open: true,
        });
        self.reserved_result_bytes = self
            .reserved_result_bytes
            .checked_add(result_cap)
            .ok_or(GenerationError::CapacityExceeded)?;
        self.active_operations += 1;
        self.bump()?;
        Ok(SubmitPlan {
            task_id,
            dispatch,
            purpose,
            endpoint_root,
            model,
            key,
        })
    }

    /// sourceNodeId 必须指向已接纳图中的文本节点，提示词等于该节点文本内容。
    fn node_text_matches(&self, project_id: &str, node_id: &str, prompt: &str) -> bool {
        let Some(context) = self.context.as_ref() else {
            return false;
        };
        if context.project_id != project_id {
            return false;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&context.project_json) else {
            return false;
        };
        value
            .get("nodes")
            .and_then(serde_json::Value::as_array)
            .and_then(|nodes| {
                nodes.iter().find_map(|node| {
                    let id = node.get("id").and_then(serde_json::Value::as_str)?;
                    if id != node_id {
                        return None;
                    }
                    let kind = node.get("type").and_then(serde_json::Value::as_str)?;
                    if kind != "text" {
                        return None;
                    }
                    let content = node
                        .get("metadata")
                        .and_then(|metadata| metadata.get("content"))
                        .and_then(serde_json::Value::as_str)?;
                    (content == prompt).then_some(())
                })
            })
            .is_some()
    }

    // ---- 出站前预检 ----

    /// 实际出站前复验来源。提交把 queued 推进为 running/unconfirmed；
    /// 刷新只复验授权与来源，不改写 unknown 等任务状态。
    pub(crate) fn preflight(&mut self, task_id: &str, dispatch: u64, submit: bool) -> bool {
        if self.ensure_revision_available().is_err() {
            return false;
        }
        let Some(index) = self.find_task_index(task_id) else {
            return false;
        };
        let (purpose, binding_revision, eligible) = {
            let task = &self.tasks[index];
            let eligible = task.dispatch == Some(dispatch)
                && task.admission_open
                && if submit {
                    task.status == TaskStatus::Queued && task.delivery == TaskDelivery::NotSent
                } else {
                    task.can_refresh
                };
            (task.purpose, task.binding_revision, eligible)
        };
        if !eligible {
            return false;
        }
        let Some(binding) = self.binding_for(purpose) else {
            return false;
        };
        if !self.binding_valid(binding) || self.binding_epochs[purpose.index()] != binding_revision
        {
            return false;
        }
        let Some(task) = self.tasks.get_mut(index) else {
            return false;
        };
        if task.revision >= MAX_SAFE_INTEGER {
            return false;
        }
        if submit {
            task.status = TaskStatus::Running;
            task.delivery = TaskDelivery::Unconfirmed;
            task.revision += 1;
        }
        self.bump().is_ok()
    }

    /// 视频级联取 content 前的再复验：任务未被取消、接纳仍开放、授权仍有效。
    /// 任一失效即停止后续出站；已收到的 provider id 由完成回执保留为阶段证据。
    pub(crate) fn content_admitted(&self, task_id: &str, dispatch: u64) -> bool {
        let Some(index) = self.find_task_index(task_id) else {
            return false;
        };
        let task = &self.tasks[index];
        if task.dispatch != Some(dispatch) || task.owner_dispatch != Some(dispatch) {
            return false;
        }
        if !task.admission_open {
            return false;
        }
        let Some(binding) = self.binding_for(task.purpose) else {
            return false;
        };
        self.binding_valid(binding)
            && self.binding_epochs[task.purpose.index()] == task.binding_revision
    }

    // ---- 取消 / 查询 / 确认 ----

    pub(crate) fn cancel(
        &mut self,
        task_id: &str,
        expected_task_revision: u64,
    ) -> Result<(), GenerationError> {
        self.ensure_revision_available()?;
        let Some(index) = self.find_task_index(task_id) else {
            return Err(GenerationError::TaskUnavailable);
        };
        let task = &mut self.tasks[index];
        if task.revision != expected_task_revision {
            return Err(GenerationError::StaleTask);
        }
        if task.revision >= MAX_SAFE_INTEGER {
            return Err(GenerationError::BridgeUnavailable);
        }
        match task.status {
            TaskStatus::Queued | TaskStatus::Running | TaskStatus::Unknown => {
                if task.status != TaskStatus::Unknown {
                    task.status = TaskStatus::Cancelled;
                }
                task.code = Some(TaskCode::CancelledLocally);
                task.dispatch = None;
                task.admission_open = false;
                task.can_refresh = false;
                task.revision += 1;
                self.bump()?;
                Ok(())
            }
            TaskStatus::Succeeded | TaskStatus::Failed | TaskStatus::Cancelled => {
                Err(GenerationError::StaleTask)
            }
        }
    }

    pub(crate) fn refresh(
        &mut self,
        task_id: &str,
        expected_task_revision: u64,
    ) -> Result<RefreshPlan, GenerationError> {
        self.ensure_revision_available()?;
        if self.active_operations >= MAX_ACTIVE_OPERATIONS {
            return Err(GenerationError::ResourceBusy);
        }
        // 视频结果下载同样在出站前预留预算。
        if !self.result_budget_fits(MAX_VIDEO_RESULT_BYTES) {
            return Err(GenerationError::CapacityExceeded);
        }
        let Some(index) = self.find_task_index(task_id) else {
            return Err(GenerationError::TaskUnavailable);
        };
        let (binding_revision, provider_id, prompt) = {
            let task = &self.tasks[index];
            if task.revision != expected_task_revision {
                return Err(GenerationError::StaleTask);
            }
            if task.purpose != Purpose::Video
                || !task.can_refresh
                || !task.admission_open
                || task.acknowledged
            {
                return Err(GenerationError::TaskUnavailable);
            }
            if task.revision >= MAX_SAFE_INTEGER {
                return Err(GenerationError::BridgeUnavailable);
            }
            if !matches!(task.status, TaskStatus::Running | TaskStatus::Unknown) {
                return Err(GenerationError::TaskUnavailable);
            }
            if task.dispatch.is_some() {
                return Err(GenerationError::ResourceBusy);
            }
            let Some(provider_id) = task.provider_id.clone() else {
                return Err(GenerationError::TaskUnavailable);
            };
            (task.binding_revision, provider_id, task.prompt.clone())
        };
        let Some(binding) = self.binding_for(Purpose::Video) else {
            return Err(GenerationError::StaleBinding);
        };
        if self.binding_epochs[Purpose::Video.index()] != binding_revision
            || !self.binding_valid(binding)
        {
            return Err(GenerationError::StaleCatalog);
        }
        if self.next_dispatch_sequence >= MAX_SAFE_INTEGER {
            return Err(GenerationError::BridgeUnavailable);
        }
        let (endpoint_root, model, key) = (
            binding.endpoint_root.clone(),
            binding.model.clone(),
            binding.key.clone(),
        );
        let dispatch = self.next_dispatch_sequence;
        self.next_dispatch_sequence += 1;
        let task = &mut self.tasks[index];
        task.dispatch = Some(dispatch);
        task.owner_dispatch = Some(dispatch);
        task.reserved_bytes = MAX_VIDEO_RESULT_BYTES;
        task.resource_busy = true;
        task.revision += 1;
        self.reserved_result_bytes = self
            .reserved_result_bytes
            .checked_add(MAX_VIDEO_RESULT_BYTES)
            .ok_or(GenerationError::CapacityExceeded)?;
        self.active_operations += 1;
        self.bump()?;
        Ok(RefreshPlan {
            task_id: task_id.to_owned(),
            dispatch,
            endpoint_root,
            model,
            key,
            prompt,
            provider_id,
        })
    }

    pub(crate) fn acknowledge(
        &mut self,
        task_id: &str,
        expected_task_revision: u64,
    ) -> Result<(), GenerationError> {
        self.ensure_revision_available()?;
        let Some(index) = self.find_task_index(task_id) else {
            return Err(GenerationError::TaskUnavailable);
        };
        let mut released = 0_u64;
        let changed = {
            let task = &mut self.tasks[index];
            if task.revision != expected_task_revision {
                return Err(GenerationError::StaleTask);
            }
            if task.revision >= MAX_SAFE_INTEGER {
                return Err(GenerationError::BridgeUnavailable);
            }
            if matches!(task.status, TaskStatus::Queued | TaskStatus::Running) {
                return Err(GenerationError::TaskUnavailable);
            }
            let mut changed = false;
            if !task.acknowledged {
                task.acknowledged = true;
                task.admission_open = false;
                task.can_refresh = false;
                task.dispatch = None;
                changed = true;
            }
            if let Some(result) = task.result.take() {
                released = result.bytes.len() as u64;
                changed = true;
            }
            changed
        };
        if changed {
            self.reserved_result_bytes = self.reserved_result_bytes.saturating_sub(released);
            self.tasks[index].revision += 1;
            self.bump()?;
        }
        Ok(())
    }

    /// 结果读取仅提供预览/解码候选，不签发可延后使用的采用许可；
    /// 同项目/打开代际内的旧图结果可预览。
    pub(crate) fn result(
        &self,
        context: &ProjectContext,
        task_id: &str,
        expected_task_revision: u64,
    ) -> Result<GenerationResult, GenerationError> {
        let Some(index) = self.find_task_index(task_id) else {
            return Err(GenerationError::TaskUnavailable);
        };
        let task = &self.tasks[index];
        if task.revision != expected_task_revision {
            return Err(GenerationError::StaleTask);
        }
        if task.source.project_id != context.project_id
            || task.source.open_generation != context.open_generation
        {
            return Err(GenerationError::StaleContext);
        }
        self.verify_context(context)?;
        let Some(current) = self.context.as_ref().map(OwnedContext::view) else {
            return Err(GenerationError::StaleContext);
        };
        if current.project_id != context.project_id
            || current.open_generation != context.open_generation
        {
            return Err(GenerationError::StaleContext);
        }
        let Some(result) = task.result.as_ref() else {
            return Err(GenerationError::ResultUnavailable);
        };
        Ok(GenerationResult {
            task_id: task.id.clone(),
            source: task.source.clone(),
            purpose: task.purpose,
            mime_type: result.mime_type.clone(),
            bytes: result.bytes.len() as u64,
            data_url: result.data_url.clone(),
        })
    }

    // ---- 完成接纳 ----

    /// 网络完成回执在同一同步边界内接纳；异源完成不释放资源，
    /// 取消只失效接纳票据（物理所有权由 owner_dispatch 保留直至真实回执）。
    pub(crate) fn complete(
        &mut self,
        completion: GenerationCompletion,
    ) -> Result<bool, GenerationError> {
        let GenerationCompletion {
            task_id,
            dispatch,
            outcome,
            not_started,
            accepted_video_state,
        } = completion;
        let Some(index) = self.find_task_index(&task_id) else {
            return Ok(false);
        };
        if self.tasks[index].owner_dispatch != Some(dispatch) {
            // 非本任务物理操作的回执：不释放资源、不改写状态、不动预算。
            return Ok(false);
        }
        if self.revision >= MAX_SAFE_INTEGER || self.tasks[index].revision >= MAX_SAFE_INTEGER {
            return Err(GenerationError::BridgeUnavailable);
        }
        // 匹配的物理回执：消耗接纳票据、释放物理所有权、在途计数与结果预留。
        let released_reservation = {
            let task = &mut self.tasks[index];
            task.dispatch = None;
            task.owner_dispatch = None;
            task.resource_busy = false;
            let reserved = task.reserved_bytes;
            task.reserved_bytes = 0;
            reserved
        };
        self.reserved_result_bytes = self
            .reserved_result_bytes
            .saturating_sub(released_reservation);
        self.active_operations = self.active_operations.saturating_sub(1);
        let cancelled = self.tasks[index].status == TaskStatus::Cancelled;
        let admission_open = self.tasks[index].admission_open;
        if cancelled {
            // 迟到完成不覆盖 cancelled，只释放资源并推进水位。
            self.tasks[index].revision += 1;
            return self.bump().map(|_| true);
        }
        if not_started {
            // 未开始本次查询不能洗掉此前已受理/未知的远端任务。
            let task = &mut self.tasks[index];
            if task.status == TaskStatus::Unknown || task.provider_id.is_some() {
                task.status = TaskStatus::Unknown;
            } else {
                task.status = TaskStatus::Failed;
                task.code = Some(TaskCode::StartFailed);
            }
            task.revision += 1;
            return self.bump().map(|_| true);
        }
        // 阶段证据：级联前响应已受理的 provider id 在终态裁决前登记；
        // 取消路径不改写，撤权路径保留证据并转 unknown。
        if let Some(provider_id) = accepted_video_state {
            let task = &mut self.tasks[index];
            if task.provider_id.is_none() {
                task.provider_id = Some(provider_id);
                task.can_refresh = task.admission_open && !task.acknowledged;
                task.delivery = TaskDelivery::ResponseReceived;
            }
        }
        if !admission_open {
            let task = &mut self.tasks[index];
            task.status = TaskStatus::Unknown;
            if task.code != Some(TaskCode::CancelledLocally) {
                task.code = Some(TaskCode::SourceChanged);
            }
            task.revision += 1;
            return self.bump().map(|_| true);
        }
        match outcome {
            Err(error) => {
                let task = &mut self.tasks[index];
                match error {
                    moe_desktop_adapters::generation::GenerationTransportError::Rejected
                        if task.provider_id.is_none() =>
                    {
                        // 提交 POST 的 4xx 证明本次请求被拒：确定失败。
                        // 已受理 provider id（can_refresh）后的 4xx 属查询/content 阶段。
                        task.status = TaskStatus::Failed;
                        task.code = Some(TaskCode::ProviderRejected);
                        task.delivery = TaskDelivery::ResponseReceived;
                    }
                    _ => {
                        // 已有 id 的视频查询/content 4xx、5xx、断连、坏包、超限
                        // 只证明本次读取失败；任务转 unknown 并保留原 id。
                        task.status = TaskStatus::Unknown;
                        task.code = Some(TaskCode::TransportUnknown);
                    }
                }
                task.revision += 1;
                self.bump().map(|_| true)
            }
            Ok(response) => match response {
                GenerationResponse::VideoState { provider_id, state } => {
                    let task = &mut self.tasks[index];
                    if task.provider_id.is_none() {
                        task.provider_id = Some(provider_id);
                        task.can_refresh = true;
                        task.delivery = TaskDelivery::ResponseReceived;
                    }
                    match state {
                        moe_desktop_adapters::generation::VideoState::Failed => {
                            task.status = TaskStatus::Failed;
                            task.code = Some(TaskCode::ProviderRejected);
                        }
                        _ => task.status = TaskStatus::Running,
                    }
                    task.revision += 1;
                    self.bump().map(|_| true)
                }
                GenerationResponse::Image { mime_type, bytes }
                | GenerationResponse::VideoContent { mime_type, bytes } => {
                    // 媒体接纳推进总 revision；水位余量已在匹配回执前确认。
                    let changed = Self::admit_media(
                        &mut self.reserved_result_bytes,
                        &mut self.tasks[index],
                        mime_type,
                        bytes,
                    )?;
                    if changed {
                        self.bump()?;
                    }
                    Ok(changed)
                }
            },
        }
    }

    fn admit_media(
        reserved: &mut u64,
        task: &mut Task,
        mime_type: &'static str,
        bytes: Vec<u8>,
    ) -> Result<bool, GenerationError> {
        let size = bytes.len() as u64;
        if bytes.is_empty() {
            task.status = TaskStatus::Unknown;
            task.code = Some(TaskCode::InvalidMedia);
            task.revision += 1;
            return Ok(true);
        }
        let single_cap = match task.purpose {
            Purpose::Image => MAX_IMAGE_RESULT_BYTES,
            Purpose::Video => MAX_VIDEO_RESULT_BYTES,
        };
        let fits = size <= single_cap
            && reserved
                .checked_add(size)
                .is_some_and(|total| total <= MAX_RESULT_BYTES);
        if !fits {
            // 超预算保守为 unknown，不伪造失败也不淘汰未确认结果。
            task.status = TaskStatus::Unknown;
            task.code = Some(TaskCode::CapacityExceeded);
            task.revision += 1;
            return Ok(true);
        }
        *reserved += size;
        let data_url = format!(
            "data:{mime_type};base64,{}",
            super::net::encode_base64(&bytes)
        );
        task.status = TaskStatus::Succeeded;
        task.delivery = TaskDelivery::ResponseReceived;
        task.code = None;
        task.result = Some(CachedResult {
            mime_type: mime_type.to_owned(),
            bytes,
            data_url,
        });
        task.revision += 1;
        Ok(true)
    }

    // ---- 采用与恢复 ----

    /// 采用裁决前置复验：document/context、原来源/预设/凭据及绑定版本、任务修订。
    pub(crate) fn adopt_validate(
        &self,
        context: &ProjectContext,
        task_id: &str,
        expected_task_revision: u64,
    ) -> Result<AdoptInfo, GenerationError> {
        self.verify_context(context)?;
        let Some(index) = self.find_task_index(task_id) else {
            return Err(GenerationError::TaskUnavailable);
        };
        let task = &self.tasks[index];
        if task.revision != expected_task_revision {
            return Err(GenerationError::StaleTask);
        }
        if task.source != *context {
            return Err(GenerationError::StaleContext);
        }
        if task.status != TaskStatus::Succeeded || task.result.is_none() || task.acknowledged {
            return Err(GenerationError::ResultUnavailable);
        }
        let purpose_index = task.purpose.index();
        if task.binding_revision != self.binding_epochs[purpose_index] {
            return Err(GenerationError::StaleBinding);
        }
        let Some(binding) = self.binding_for(task.purpose) else {
            return Err(GenerationError::StaleBinding);
        };
        if binding.preset_id != task.preset_id
            || binding.model != task.model
            || !self.binding_valid(binding)
        {
            return Err(GenerationError::StaleBinding);
        }
        let result = task.result.as_ref().expect("checked cached result");
        Ok(AdoptInfo {
            task_index: index,
            purpose: task.purpose,
            mime_type: result.mime_type.clone(),
            bytes_len: result.bytes.len() as u64,
            data_url: result.data_url.clone(),
        })
    }

    /// 原子入图的收尾：推进图版本、更新快照、标记任务已采用并释放独立结果缓存。
    pub(crate) fn adopt_commit(
        &mut self,
        info: AdoptInfo,
        project_json: String,
    ) -> Result<ProjectContext, GenerationError> {
        if self.revision >= MAX_SAFE_INTEGER
            || self.tasks[info.task_index].revision >= MAX_SAFE_INTEGER
            || self
                .context
                .as_ref()
                .is_none_or(|context| context.graph_version >= MAX_SAFE_INTEGER)
        {
            return Err(GenerationError::BridgeUnavailable);
        }
        let task = &mut self.tasks[info.task_index];
        if let Some(result) = task.result.take() {
            self.reserved_result_bytes = self
                .reserved_result_bytes
                .saturating_sub(result.bytes.len() as u64);
        }
        task.acknowledged = true;
        task.revision += 1;
        let context = self.context.as_mut().expect("checked above");
        context.graph_version += 1;
        context.project_json = project_json;
        let view = context.view();
        self.bump()?;
        Ok(view)
    }

    /// 为结果节点分配不冲突的宿主节点 id。
    pub(crate) fn allocate_node_id(&self, project_json: &str) -> String {
        let existing = serde_json::from_str::<serde_json::Value>(project_json)
            .ok()
            .and_then(|value| {
                value
                    .get("nodes")
                    .and_then(serde_json::Value::as_array)
                    .map(|nodes| {
                        nodes
                            .iter()
                            .filter_map(|node| node.get("id").and_then(serde_json::Value::as_str))
                            .map(str::to_owned)
                            .collect::<Vec<_>>()
                    })
            })
            .unwrap_or_default();
        let mut sequence = self.next_task_sequence;
        loop {
            let candidate = format!("gen-{sequence:x}");
            if !existing.contains(&candidate) {
                return candidate;
            }
            sequence += 1;
        }
    }

    // ---- 供宿主 glue 层的窄只读辅助 ----

    pub(crate) fn task_source(&self, task_id: &str) -> Option<ProjectContext> {
        self.tasks
            .iter()
            .find(|task| task.id == task_id)
            .map(|task| task.source.clone())
    }

    pub(crate) fn exit_prompt_active(&self) -> bool {
        self.exit_blocked
    }

    /// W2a discard/replace 成功前的水位预检。
    pub(crate) fn reserve_project_reset(&self) -> Result<(), GenerationError> {
        self.ensure_revision_available()?;
        if self.open_generation >= MAX_SAFE_INTEGER
            || self
                .binding_epochs
                .iter()
                .any(|epoch| *epoch >= MAX_SAFE_INTEGER)
        {
            return Err(GenerationError::BridgeUnavailable);
        }
        Ok(())
    }

    /// W2a discard/replace 成功时的同锁作废：作废 context 与全部授权并推进打开代际。
    pub(crate) fn reset_project(&mut self) -> Result<(), GenerationError> {
        self.reserve_project_reset()?;
        self.context = None;
        self.open_generation += 1;
        self.invalidate_authorizations()?;
        self.bump()
    }
}

#[cfg(test)]
mod boundary_tests {
    use super::*;

    fn initialized() -> (GenerationCore, ProjectContext) {
        let mut core = GenerationCore::new();
        let source = CatalogSource {
            owner: "synthetic-owner".into(),
            selection_generation: 1,
            host_generation: 1,
        };
        let preset = moe_chat_app::PresetSnapshot {
            id: "synthetic".into(),
            label: "synthetic".into(),
            provider: "openai-compatible".into(),
            endpoint: "http://127.0.0.1:9/v1".into(),
            model: "synthetic".into(),
        };
        core.refresh_catalog(
            source.clone(),
            super::super::catalog::project_catalog(source, &[preset], true),
            Some("synthetic-key".into()),
        )
        .unwrap();
        core.attach("synthetic-session", 1).unwrap();
        let context = core.establish_context("{}".into()).unwrap();
        core.authorize(
            &context,
            core.catalog_revision,
            core.binding_epochs[0],
            "synthetic",
            Purpose::Image,
            "synthetic",
        )
        .unwrap();
        (core, context)
    }

    #[test]
    fn review_exhausted_revision_rejects_mutations_without_half_state() {
        for operation in [
            "submit",
            "authorize",
            "revoke",
            "attach",
            "sync",
            "reset",
            "exit",
        ] {
            let (mut core, context) = initialized();
            core.revision = MAX_SAFE_INTEGER;
            let before = core.generation_state();
            let counters = (
                core.next_task_sequence,
                core.next_dispatch_sequence,
                core.reserved_result_bytes,
            );
            let outcome = match operation {
                "submit" => core
                    .submit(
                        &context,
                        core.binding_epochs[0],
                        "synthetic-request",
                        Purpose::Image,
                        None,
                        "synthetic",
                        "1024x1024",
                        None,
                    )
                    .map(|_| ()),
                "authorize" => core.authorize(
                    &context,
                    core.catalog_revision,
                    core.binding_epochs[0],
                    "synthetic",
                    Purpose::Image,
                    "synthetic",
                ),
                "revoke" => core.revoke(&context, Purpose::Image, core.binding_epochs[0]),
                "attach" => core
                    .attach("new-session", core.document_revision)
                    .map(|_| ()),
                "sync" => core
                    .accept_project_graph(&context, "{\"nodes\":[]}".into(), true)
                    .map(|_| ()),
                "reset" => core.reset_project(),
                "exit" => core.set_exit_prompt(true).map(|_| ()),
                _ => unreachable!(),
            };
            assert!(
                matches!(outcome, Err(GenerationError::BridgeUnavailable)),
                "{operation}"
            );
            assert_eq!(core.generation_state(), before, "{operation}");
            assert_eq!(
                (
                    core.next_task_sequence,
                    core.next_dispatch_sequence,
                    core.reserved_result_bytes
                ),
                counters,
                "{operation}"
            );
        }
    }

    #[test]
    fn assistant_send_debug_redacts_endpoint_model_and_key() {
        let (core, _context) = initialized();
        let send = core
            .resolve_assistant_send(core.catalog_revision, "synthetic", "synthetic")
            .expect("send");
        let rendered = format!("{send:?}");
        // 端点、模型与 Key 都不进入调试输出；只有目录水位可定位。
        assert!(!rendered.contains("127.0.0.1"));
        assert!(!rendered.contains("synthetic-key"));
        assert!(!rendered.contains("\"synthetic\""));
        assert!(rendered.contains(&core.catalog_revision.to_string()));
    }
}
