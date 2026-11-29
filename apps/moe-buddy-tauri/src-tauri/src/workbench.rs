use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::generation::{GenerationCompletion, GenerationCore};

const MAX_REVISION: u64 = 9_007_199_254_740_991;
const MAX_PROJECT_BYTES: usize = 96 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkbenchView {
    pub revision: u64,
    pub dirty: bool,
    pub exit_blocked: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkbenchProjectView {
    pub(crate) revision: u64,
    pub(crate) dirty: bool,
    pub(crate) exit_blocked: bool,
    pub(crate) busy: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveReceipt {
    pub status: String,
    pub expected_revision: u64,
    pub committed_revision: u64,
    pub file_name: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct ProjectReply {
    pub state: WorkbenchProjectView,
    pub receipt: Option<SaveReceipt>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum WorkbenchProjectCommand {
    State,
    BeginEdit {
        expected_revision: u64,
    },
    Replace {
        expected_revision: u64,
    },
    Discard {
        expected_revision: u64,
    },
    ContinueEditing {
        expected_revision: u64,
    },
    Save {
        expected_revision: u64,
        project_json: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SaveTicket {
    expected_revision: u64,
    generation: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum WorkbenchCommand {
    Open,
    State,
    BeginEdit { expected_revision: u64 },
    Discard { expected_revision: u64 },
    ContinueEditing { expected_revision: u64 },
}

pub(crate) struct WorkbenchStatus {
    pub(crate) view: WorkbenchView,
    pub(crate) project: WorkbenchProjectView,
    pub(crate) exit_owner: Option<u64>,
    pub(crate) save_generation: u64,
    pub(crate) save_resource_owner: Option<u64>,
    /// W2b 生成核心：项目身份、授权、任务账本、资源与退出保护
    /// 与 W2a 状态共用同一受信同步边界。
    pub(crate) generation: crate::generation::GenerationCore,
    /// 生成状态自上次通知后是否有可见变化；由拥有方取走并发布失效事件。
    pub(crate) generation_dirty: bool,
    /// 生成侧修改了 W2a 项目状态（attach/adopt_result 推进 revision/dirty）；
    /// 由拥有方取走并发布 prototype://workbench-project 通知。
    pub(crate) generation_project_dirty: bool,
    /// W2c 图工具核心：队列、协作策略、提案与待交付记录，
    /// 与 W2a/W2b 状态共用同一受信同步边界与 GenerationCore 唯一 context。
    pub(crate) tools: crate::workbench_tools::core::ToolsCore,
    /// 工具状态自上次通知后是否有可见变化；由拥有方取走并发布失效事件。
    pub(crate) tools_dirty: bool,
    /// W2c 内置助手：独立发送授权、运行账本与逻辑关注；与 W2a/W2b/W2c
    /// 共用同一受信同步边界。
    pub(crate) assistant: crate::workbench_assistant::core::AssistantCore,
    /// 助手状态自上次通知后是否有可见变化；由拥有方取走并发布失效事件。
    pub(crate) assistant_dirty: bool,
    /// W2c MCP 控制面：默认关闭的回环服务状态与活动记账；与 W2a/W2b/W2c
    /// 共用同一受信同步边界。
    pub(crate) mcp: crate::workbench_mcp::McpCore,
    /// MCP 状态自上次通知后是否有可见变化；由拥有方取走并发布失效事件。
    pub(crate) mcp_dirty: bool,
}

pub(crate) struct WorkbenchState {
    status: Mutex<WorkbenchStatus>,
    /// 生成完成回执通道；启动时由宿主装配，网络在锁外执行后经此交回宿主轮询。
    generation_events: Mutex<Option<std::sync::mpsc::SyncSender<GenerationCompletion>>>,
}

impl Default for WorkbenchState {
    fn default() -> Self {
        Self {
            status: Mutex::new(WorkbenchStatus {
                view: WorkbenchView {
                    revision: 1,
                    dirty: false,
                    exit_blocked: false,
                },
                project: WorkbenchProjectView {
                    revision: 1,
                    dirty: false,
                    exit_blocked: false,
                    busy: false,
                },
                exit_owner: None,
                save_generation: 0,
                save_resource_owner: None,
                generation: GenerationCore::new(),
                generation_dirty: false,
                generation_project_dirty: false,
                tools: crate::workbench_tools::core::ToolsCore::new(),
                tools_dirty: false,
                assistant: crate::workbench_assistant::core::AssistantCore::new(),
                assistant_dirty: false,
                mcp: crate::workbench_mcp::McpCore::new(),
                mcp_dirty: false,
            }),
            generation_events: Mutex::new(None),
        }
    }
}

impl WorkbenchState {
    pub(crate) fn lock(&self) -> std::sync::MutexGuard<'_, WorkbenchStatus> {
        self.status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// 装配生成完成通道；每个进程只装配一次，重复装配忽略。
    pub(crate) fn set_generation_events(
        &self,
        events: std::sync::mpsc::SyncSender<GenerationCompletion>,
    ) {
        let mut guard = self
            .generation_events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.is_none() {
            *guard = Some(events);
        }
    }

    pub(crate) fn generation_events(
        &self,
    ) -> Option<std::sync::mpsc::SyncSender<GenerationCompletion>> {
        self.generation_events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    pub(crate) fn view(&self) -> WorkbenchView {
        self.lock().view
    }

    pub(crate) fn project_view(&self) -> WorkbenchProjectView {
        self.lock().project
    }

    pub(crate) fn begin_save(
        &self,
        expected: u64,
        project_json: &str,
    ) -> Result<SaveTicket, &'static str> {
        validate_project(project_json)?;
        let mut status = self.lock();
        if status.exit_owner.is_some() {
            return Err("application exit already passed");
        }
        // 工具待交付期间冻结保存，保护整组编辑的恢复依据。
        if status.tools.delivery().is_some() {
            return Err("workbench tools delivery is pending");
        }
        let generation = status
            .save_generation
            .checked_add(1)
            .ok_or("save generation exhausted")?;
        if status.save_resource_owner.is_some() {
            return Err("workbench save resource is occupied");
        }
        {
            let project = &mut status.project;
            Self::check_project_revision(project.revision, expected)?;
            if MAX_REVISION.saturating_sub(project.revision) < 3 {
                return Err("workbench revision exhausted");
            }
            if project.busy {
                return Err("workbench project is unavailable");
            }
            Self::advance_project(project)?;
            project.busy = true;
        }
        status.save_generation = generation;
        status.save_resource_owner = Some(generation);
        Ok(SaveTicket {
            expected_revision: expected,
            generation: status.save_generation,
        })
    }

    pub(crate) fn publish_save(
        &self,
        ticket: SaveTicket,
        file_name: String,
        publish: impl FnOnce() -> Result<(), String>,
    ) -> Result<ProjectReply, String> {
        let mut status = self.lock();
        if status.save_generation != ticket.generation
            || !status.project.busy
            || status.exit_owner.is_some()
        {
            return Err("save ticket is stale".to_owned());
        }
        Self::ensure_project_revision(status.project.revision).map_err(str::to_owned)?;
        if let Err(error) = publish() {
            status.project.busy = false;
            Self::advance_project(&mut status.project).map_err(str::to_owned)?;
            return Err(error);
        }
        status.project.busy = false;
        status.project.dirty = false;
        status.project.exit_blocked = false;
        Self::advance_project(&mut status.project).map_err(str::to_owned)?;
        let state = status.project;
        Ok(ProjectReply {
            state,
            receipt: Some(SaveReceipt {
                status: "written".into(),
                expected_revision: ticket.expected_revision,
                committed_revision: state.revision,
                file_name: Some(file_name),
            }),
        })
    }

    pub(crate) fn cancel_save(&self, ticket: SaveTicket) -> Result<ProjectReply, &'static str> {
        let mut status = self.lock();
        if status.save_generation != ticket.generation || !status.project.busy {
            return Err("save ticket is stale");
        }
        Self::ensure_project_revision(status.project.revision)?;
        status.project.busy = false;
        if !status.project.dirty {
            status.project.exit_blocked = false;
        }
        Self::advance_project(&mut status.project)?;
        let state = status.project;
        Ok(ProjectReply {
            state,
            receipt: Some(SaveReceipt {
                status: "cancelled".into(),
                expected_revision: ticket.expected_revision,
                committed_revision: state.revision,
                file_name: None,
            }),
        })
    }

    pub(crate) fn finish_save_resource(&self, ticket: SaveTicket) {
        let mut status = self.lock();
        if status.save_resource_owner == Some(ticket.generation) {
            status.save_resource_owner = None;
            if !status.project.dirty
                && !status.project.busy
                && status.project.exit_blocked
                && Self::ensure_project_revision(status.project.revision).is_ok()
            {
                status.project.exit_blocked = false;
                let _ = Self::advance_project(&mut status.project);
            }
        }
        Self::clear_generation_exit_prompt(&mut status);
    }

    fn clear_generation_exit_prompt(status: &mut WorkbenchStatus) {
        if !status.generation.exit_blocked_by_tasks()
            && status.generation.exit_prompt_active()
            && status.generation.set_exit_prompt(false).is_ok()
        {
            status.generation_dirty = true;
        }
    }

    fn clear_tools_exit_prompt(status: &mut WorkbenchStatus) {
        if !status.tools.blocks_exit()
            && status.tools.exit_prompt_active()
            && status.tools.set_exit_prompt(false).is_ok()
        {
            status.tools_dirty = true;
        }
    }

    pub(crate) fn apply_project(
        &self,
        command: WorkbenchProjectCommand,
    ) -> Result<ProjectReply, &'static str> {
        if let WorkbenchProjectCommand::Save { .. } = command {
            return Err("save requires native writer");
        }
        let mut status = self.lock();
        if let WorkbenchProjectCommand::State = command {
            return Ok(ProjectReply {
                state: status.project,
                receipt: None,
            });
        }
        if status.exit_owner.is_some() {
            return Err("application exit already passed");
        }
        // 工具待交付期间保存/替换/继续编辑拒绝；显式丢弃仍可清除恢复记录。
        if !matches!(command, WorkbenchProjectCommand::Discard { .. })
            && status.tools.delivery().is_some()
        {
            return Err("workbench tools delivery is pending");
        }
        let expected = match command {
            WorkbenchProjectCommand::BeginEdit { expected_revision }
            | WorkbenchProjectCommand::Replace { expected_revision }
            | WorkbenchProjectCommand::Discard { expected_revision }
            | WorkbenchProjectCommand::ContinueEditing { expected_revision } => expected_revision,
            WorkbenchProjectCommand::State | WorkbenchProjectCommand::Save { .. } => unreachable!(),
        };
        Self::check_project_revision(status.project.revision, expected)?;
        let transitions = if matches!(command, WorkbenchProjectCommand::Discard { .. }) {
            1
        } else {
            3
        };
        if MAX_REVISION.saturating_sub(status.project.revision) < transitions {
            return Err("workbench revision exhausted");
        }
        let invalidate = !matches!(command, WorkbenchProjectCommand::BeginEdit { .. });
        let generation_reset = matches!(
            command,
            WorkbenchProjectCommand::Discard { .. } | WorkbenchProjectCommand::Replace { .. }
        );
        let assistant_pending: usize = status
            .assistant
            .runs
            .iter()
            .filter(|run| !run.status.terminal())
            .map(|run| status.tools.pending_for_grant(run.grant_id))
            .sum();
        if generation_reset
            && (status.generation.reserve_project_reset().is_err()
                || status.tools.reserve_project_transition().is_err()
                || status
                    .tools
                    .reserve_steps(assistant_pending as u64)
                    .is_err()
                || status.assistant.reserve(1).is_err()
                || (status.assistant.binding.is_some()
                    && status.assistant.reserve_binding().is_err())
                || status.mcp.reserve_structural_projection().is_err())
        {
            return Err("workbench revision exhausted");
        }
        let generation = if invalidate {
            Some(
                status
                    .save_generation
                    .checked_add(1)
                    .ok_or("save generation exhausted")?,
            )
        } else {
            None
        };
        {
            let project = &mut status.project;
            match command {
                WorkbenchProjectCommand::BeginEdit { .. } => {
                    if project.busy || project.dirty {
                        return Err("workbench project is unavailable");
                    }
                    project.dirty = true;
                    project.exit_blocked = false;
                }
                WorkbenchProjectCommand::Replace { .. } => {
                    if project.busy {
                        return Err("workbench project is busy");
                    }
                    project.dirty = true;
                    project.exit_blocked = false;
                }
                WorkbenchProjectCommand::Discard { .. } => {
                    if project.busy {
                        return Err("workbench project is busy");
                    }
                    project.dirty = false;
                    project.exit_blocked = false;
                }
                WorkbenchProjectCommand::ContinueEditing { .. } => {
                    project.dirty = true;
                    project.exit_blocked = false;
                    project.busy = false;
                }
                _ => unreachable!(),
            }
            Self::advance_project(project)?;
        }
        if let Some(generation) = generation {
            status.save_generation = generation;
        }
        if generation_reset {
            // 同一锁内作废 context、图快照及各用途授权，推进宿主打开代际；
            // 显式新建/丢弃同时清除工具恢复记录并同步工具投影。
            let _ = status.generation.reset_project();
            let snapshot = crate::workbench_tools::core::GenerationSnapshot::of(&status.generation);
            let _ = status.tools.reset_for_new_project(&snapshot);
            let _ = crate::workbench_assistant::observe_assistant(&mut status);
            // 打开代际推进使运行中 MCP 服务自动失效；活动票据由持有方保留。
            let _ = crate::workbench_mcp::observe_mcp(&mut status);
            status.generation_dirty = true;
            status.tools_dirty = true;
            status.assistant_dirty = true;
            status.mcp_dirty = true;
        }
        Ok(ProjectReply {
            state: status.project,
            receipt: None,
        })
    }

    pub(crate) fn source_allowed_project(source: &str) -> bool {
        source == "workbench"
    }

    fn advance_project(project: &mut WorkbenchProjectView) -> Result<(), &'static str> {
        Self::ensure_project_revision(project.revision)?;
        project.revision += 1;
        Ok(())
    }

    fn advance(status: &mut WorkbenchStatus) -> Result<WorkbenchView, &'static str> {
        if status.view.revision >= MAX_REVISION {
            return Err("workbench revision exhausted");
        }
        status.view.revision += 1;
        Ok(status.view)
    }

    pub(crate) fn apply(&self, command: WorkbenchCommand) -> Result<WorkbenchView, &'static str> {
        let mut status = self.lock();
        match command {
            WorkbenchCommand::Open | WorkbenchCommand::State => Ok(status.view),
            WorkbenchCommand::BeginEdit { expected_revision } => {
                Self::check_revision(status.view, expected_revision)?;
                Self::ensure_remaining(status.view, 3)?;
                if status.exit_owner.is_some() {
                    return Err("workbench exit already passed");
                }
                if status.view.dirty {
                    return Err("workbench is already dirty");
                }
                status.view.dirty = true;
                status.view.exit_blocked = false;
                Self::advance(&mut status)
            }
            WorkbenchCommand::Discard { expected_revision } => {
                Self::check_revision(status.view, expected_revision)?;
                Self::ensure_remaining(status.view, 1)?;
                if !status.view.dirty {
                    return Err("workbench has no draft to discard");
                }
                status.view.dirty = false;
                status.view.exit_blocked = false;
                status.exit_owner = None;
                Self::advance(&mut status)
            }
            WorkbenchCommand::ContinueEditing { expected_revision } => {
                Self::check_revision(status.view, expected_revision)?;
                Self::ensure_remaining(status.view, 1)?;
                if !status.view.dirty {
                    return Err("workbench has no draft to continue");
                }
                status.view.exit_blocked = false;
                status.exit_owner = None;
                Self::advance(&mut status)
            }
        }
    }

    pub(crate) fn gate_exit(&self, owner: u64) -> Result<WorkbenchView, &'static str> {
        let mut status = self.lock();
        let generation_blocks = status.generation.exit_blocked_by_tasks();
        // 排队请求与未交付提交纳入同一退出初检；单纯预览不阻止退出。
        let tools_blocks = status.tools.blocks_exit();
        // 助手未终结运行与未确认未知与工具资源同属退出保护；物理票据独立记账。
        let assistant_blocks = status.assistant.blocks_exit();
        if status.view.dirty
            || status.project.dirty
            || status.project.busy
            || status.save_resource_owner.is_some()
            || generation_blocks
            || tools_blocks
            || assistant_blocks
        {
            // Preflight every presentation before changing any of them.
            if status.view.dirty && !status.view.exit_blocked {
                Self::ensure_remaining(status.view, 2)?;
            }
            if (status.project.dirty || status.project.busy) && !status.project.exit_blocked {
                Self::ensure_project_revision(status.project.revision)?;
            }
            if generation_blocks
                && !status.generation.exit_prompt_active()
                && status.generation.revision() >= crate::generation::protocol::MAX_SAFE_INTEGER
            {
                return Err("workbench revision exhausted");
            }
            if tools_blocks && !status.tools.exit_prompt_active() {
                status
                    .tools
                    .reserve_steps(1)
                    .map_err(|_| "workbench revision exhausted")?;
            }
            if status.view.dirty && !status.view.exit_blocked {
                Self::ensure_remaining(status.view, 2)?;
                status.view.exit_blocked = true;
                status.view.revision += 1;
            }
            if (status.project.dirty || status.project.busy || status.save_resource_owner.is_some())
                && !status.project.exit_blocked
                && Self::ensure_project_revision(status.project.revision).is_ok()
            {
                status.project.exit_blocked = true;
                let _ = Self::advance_project(&mut status.project);
            }
            if generation_blocks && !status.generation.exit_prompt_active() {
                status
                    .generation
                    .set_exit_prompt(true)
                    .map_err(|_| "workbench revision exhausted")?;
                status.generation_dirty = true;
            }
            if tools_blocks && !status.tools.exit_prompt_active() {
                status
                    .tools
                    .set_exit_prompt(true)
                    .map_err(|_| "workbench revision exhausted")?;
                status.tools_dirty = true;
            }
            return Err("workbench has unconfirmed edits");
        }
        status.exit_owner = Some(owner);
        Self::clear_generation_exit_prompt(&mut status);
        Self::clear_tools_exit_prompt(&mut status);
        Ok(status.view)
    }

    pub(crate) fn final_exit_check(&self) -> Result<(), &'static str> {
        let status = self.lock();
        if status.exit_owner.is_some()
            && !status.view.dirty
            && !status.project.dirty
            && !status.project.busy
            && status.save_resource_owner.is_none()
            && !status.generation.exit_blocked_by_tasks()
            && !status.tools.blocks_exit()
            && !status.assistant.blocks_exit()
        {
            Ok(())
        } else {
            Err("workbench exit gate is not clear")
        }
    }

    pub(crate) fn release_exit(&self, owner: u64) -> Option<WorkbenchProjectView> {
        let mut status = self.lock();
        if status.exit_owner != Some(owner) {
            return None;
        }
        let before = status.project;
        self.release_exit_owner(&mut status);
        Self::clear_generation_exit_prompt(&mut status);
        Self::clear_tools_exit_prompt(&mut status);
        (before != status.project).then_some(status.project)
    }

    pub(crate) fn release_stale_exit(&self) -> Option<WorkbenchProjectView> {
        let mut status = self.lock();
        status.exit_owner = None;
        let before = status.project;
        if status.project.exit_blocked
            && Self::ensure_project_revision(status.project.revision).is_ok()
        {
            status.project.exit_blocked = false;
            let _ = Self::advance_project(&mut status.project);
        }
        if status.view.exit_blocked && Self::ensure_revision_available(status.view).is_ok() {
            status.view.exit_blocked = false;
            let _ = Self::advance(&mut status);
        }
        Self::clear_generation_exit_prompt(&mut status);
        Self::clear_tools_exit_prompt(&mut status);
        (before != status.project).then_some(status.project)
    }

    pub(crate) fn rebind_exit_owner(&self, owner: u64) {
        let mut status = self.lock();
        if status.exit_owner.is_some() {
            status.exit_owner = Some(owner);
        }
    }

    fn release_exit_owner(&self, status: &mut WorkbenchStatus) {
        status.exit_owner = None;
        if status.project.exit_blocked
            && Self::ensure_project_revision(status.project.revision).is_ok()
        {
            status.project.exit_blocked = false;
            let _ = Self::advance_project(&mut status.project);
        }
        if status.view.exit_blocked {
            if Self::ensure_revision_available(status.view).is_err() {
                return;
            }
            status.view.exit_blocked = false;
            let _ = Self::advance(status);
        }
    }

    pub(crate) fn source_allowed(command: WorkbenchCommand, source: &str) -> bool {
        match command {
            WorkbenchCommand::Open => source == "main",
            WorkbenchCommand::State => source == "main" || source == "workbench",
            WorkbenchCommand::BeginEdit { .. }
            | WorkbenchCommand::Discard { .. }
            | WorkbenchCommand::ContinueEditing { .. } => source == "workbench",
        }
    }

    fn check_project_revision(current: u64, expected: u64) -> Result<(), &'static str> {
        if expected == 0 || expected > MAX_REVISION || expected != current {
            Err("workbench revision is stale")
        } else {
            Ok(())
        }
    }

    fn ensure_revision_available(view: WorkbenchView) -> Result<(), &'static str> {
        if view.revision >= MAX_REVISION {
            Err("workbench revision exhausted")
        } else {
            Ok(())
        }
    }

    pub(crate) fn ensure_project_revision(revision: u64) -> Result<(), &'static str> {
        if revision >= MAX_REVISION {
            Err("workbench revision exhausted")
        } else {
            Ok(())
        }
    }

    fn ensure_remaining(view: WorkbenchView, transitions: u64) -> Result<(), &'static str> {
        if MAX_REVISION.saturating_sub(view.revision) < transitions {
            Err("workbench revision exhausted")
        } else {
            Ok(())
        }
    }

    fn check_revision(view: WorkbenchView, expected: u64) -> Result<(), &'static str> {
        if expected == 0 || expected > MAX_REVISION || expected != view.revision {
            Err("workbench revision is stale")
        } else {
            Ok(())
        }
    }
}

pub(crate) fn validate_project(text: &str) -> Result<(), &'static str> {
    if text.is_empty() || text.len() > MAX_PROJECT_BYTES {
        return Err("project size is invalid");
    }
    let root: serde_json::Value =
        serde_json::from_str(text).map_err(|_| "project JSON is invalid")?;
    let object = root.as_object().ok_or("project must be an object")?;
    exact_keys(
        object,
        &[
            "format",
            "version",
            "name",
            "viewport",
            "backgroundMode",
            "nodes",
            "connections",
        ],
    )?;
    if object.get("format").and_then(|v| v.as_str()) != Some("moe-buddy-workbench-project")
        || object.get("version").and_then(|v| v.as_f64()) != Some(1.0)
    {
        return Err("project format is unsupported");
    }
    let name = object
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or("project name is invalid")?;
    if name.is_empty() || name.encode_utf16().count() > 64 || name.chars().any(char::is_control) {
        return Err("project name is invalid");
    }
    let viewport = object
        .get("viewport")
        .and_then(|v| v.as_object())
        .ok_or("project viewport is invalid")?;
    exact_keys(viewport, &["x", "y", "k"])?;
    for (key, min, max) in [
        ("x", -1_000_000.0, 1_000_000.0),
        ("y", -1_000_000.0, 1_000_000.0),
        ("k", 0.02, 8.0),
    ] {
        let n = viewport
            .get(key)
            .and_then(|v| v.as_f64())
            .ok_or("project viewport is invalid")?;
        if !n.is_finite() || n < min || n > max {
            return Err("project viewport is invalid");
        }
    }
    if !matches!(
        object.get("backgroundMode").and_then(|v| v.as_str()),
        Some("lines" | "dots" | "blank")
    ) {
        return Err("project background is invalid");
    }
    let nodes = object
        .get("nodes")
        .and_then(|v| v.as_array())
        .ok_or("project nodes are invalid")?;
    let connections = object
        .get("connections")
        .and_then(|v| v.as_array())
        .ok_or("project connections are invalid")?;
    if nodes.len() > 128 || connections.len() > 512 {
        return Err("project capacity exceeded");
    }
    let mut node_ids = std::collections::HashSet::new();
    for node in nodes {
        let node = node.as_object().ok_or("project node is invalid")?;
        exact_keys(
            node,
            &[
                "id", "type", "title", "position", "width", "height", "metadata",
            ],
        )?;
        let id = valid_id(
            node.get("id")
                .and_then(|v| v.as_str())
                .ok_or("project node id is invalid")?,
        )?;
        if !node_ids.insert(id.to_owned()) {
            return Err("duplicate project node id");
        }
        let kind = node
            .get("type")
            .and_then(|v| v.as_str())
            .ok_or("project node type is invalid")?;
        if !matches!(kind, "text" | "image" | "video" | "rule:character-action") {
            return Err("project node type is invalid");
        }
        let title = node
            .get("title")
            .and_then(|v| v.as_str())
            .ok_or("project node title is invalid")?;
        if title.encode_utf16().count() > 64 || title.chars().any(char::is_control) {
            return Err("project node title is invalid");
        }
        let pos = node
            .get("position")
            .and_then(|v| v.as_object())
            .ok_or("project node position is invalid")?;
        exact_keys(pos, &["x", "y"])?;
        for key in ["x", "y"] {
            let n = pos
                .get(key)
                .and_then(|v| v.as_f64())
                .ok_or("project node position is invalid")?;
            if !n.is_finite() || n.abs() > 1_000_000.0 {
                return Err("project node position is invalid");
            }
        }
        for key in ["width", "height"] {
            let n = node
                .get(key)
                .and_then(|v| v.as_f64())
                .ok_or("project node size is invalid")?;
            if !n.is_finite() || !(1.0..=100_000.0).contains(&n) {
                return Err("project node size is invalid");
            }
        }
        let empty_metadata = serde_json::Map::new();
        let metadata = match node.get("metadata").and_then(|v| v.as_object()) {
            Some(metadata) => metadata,
            None if kind == "text" && !node.contains_key("metadata") => &empty_metadata,
            _ => return Err("project node metadata is invalid"),
        };
        exact_keys(
            metadata,
            &[
                "content",
                "status",
                "errorDetails",
                "fontSize",
                "naturalWidth",
                "naturalHeight",
                "bytes",
                "mimeType",
                "freeResize",
                "groupId",
                "rule",
            ],
        )?;
        if let Some(value) = metadata.get("status")
            && !matches!(value.as_str(), Some("idle" | "success" | "error"))
        {
            return Err("project node status is invalid");
        }
        if let Some(value) = metadata.get("errorDetails")
            && value
                .as_str()
                .is_none_or(|text| text.encode_utf16().count() > 500)
        {
            return Err("project node error details are invalid");
        }
        if metadata.contains_key("groupId") {
            return Err("project group references are unsupported");
        }
        match kind {
            "text" => {
                if metadata.contains_key("rule")
                    || [
                        "naturalWidth",
                        "naturalHeight",
                        "bytes",
                        "mimeType",
                        "freeResize",
                    ]
                    .iter()
                    .any(|k| metadata.contains_key(*k))
                {
                    return Err("text node fields are invalid");
                }
                if let Some(content) = metadata.get("content")
                    && content
                        .as_str()
                        .is_none_or(|v| v.encode_utf16().count() > 200_000)
                {
                    return Err("text node content is invalid");
                }
                if let Some(font) = metadata.get("fontSize") {
                    let n = font.as_f64().ok_or("text font size is invalid")?;
                    if !n.is_finite() || n.fract() != 0.0 || !(8.0..=96.0).contains(&n) {
                        return Err("text font size is invalid");
                    }
                }
            }
            "rule:character-action" => {
                if [
                    "content",
                    "fontSize",
                    "naturalWidth",
                    "naturalHeight",
                    "bytes",
                    "mimeType",
                    "freeResize",
                ]
                .iter()
                .any(|key| metadata.contains_key(*key))
                {
                    return Err("rule node fields are invalid");
                }
                let rule = metadata
                    .get("rule")
                    .and_then(|v| v.as_object())
                    .ok_or("character rule is missing")?;
                validate_rule(rule)?;
            }
            "image" | "video" => {
                if metadata.contains_key("fontSize")
                    || metadata.contains_key("rule")
                    || (kind == "video" && metadata.contains_key("freeResize"))
                {
                    return Err("media node fields are invalid");
                }
                if metadata
                    .get("freeResize")
                    .is_some_and(|value| value.as_bool().is_none())
                {
                    return Err("media resize flag is invalid");
                }
                validate_media(metadata, kind == "image")?;
            }
            _ => unreachable!(),
        }
    }
    let mut conn_ids = std::collections::HashSet::new();
    let mut pairs = std::collections::HashSet::new();
    for conn in connections {
        let conn = conn.as_object().ok_or("project connection is invalid")?;
        exact_keys(conn, &["id", "fromNodeId", "toNodeId"])?;
        let id = valid_id(
            conn.get("id")
                .and_then(|v| v.as_str())
                .ok_or("connection id is invalid")?,
        )?;
        if !conn_ids.insert(id.to_owned()) {
            return Err("duplicate connection id");
        }
        let from = valid_id(
            conn.get("fromNodeId")
                .and_then(|v| v.as_str())
                .ok_or("connection reference is invalid")?,
        )?;
        let to = valid_id(
            conn.get("toNodeId")
                .and_then(|v| v.as_str())
                .ok_or("connection reference is invalid")?,
        )?;
        if from == to
            || !node_ids.contains(from)
            || !node_ids.contains(to)
            || !pairs.insert((from.to_owned(), to.to_owned()))
        {
            return Err("connection reference is invalid");
        }
    }
    Ok(())
}

fn exact_keys(
    object: &serde_json::Map<String, serde_json::Value>,
    keys: &[&str],
) -> Result<(), &'static str> {
    if object.keys().any(|key| !keys.contains(&key.as_str())) {
        Err("project contains unknown or missing fields")
    } else {
        Ok(())
    }
}

fn validate_rule(rule: &serde_json::Map<String, serde_json::Value>) -> Result<(), &'static str> {
    exact_keys(rule, &["anchor", "background", "grid", "padding", "qc"])?;
    let anchor = rule
        .get("anchor")
        .and_then(|v| v.as_object())
        .ok_or("rule anchor is invalid")?;
    exact_keys(anchor, &["mode", "offsetX", "offsetY", "tolerancePx"])?;
    if !matches!(
        anchor.get("mode").and_then(|v| v.as_str()),
        Some("feet" | "center")
    ) {
        return Err("rule anchor mode is invalid");
    }
    for (key, min, max, integer) in [
        ("offsetX", -100_000.0, 100_000.0, false),
        ("offsetY", -100_000.0, 100_000.0, false),
        ("tolerancePx", 0.0, 512.0, false),
    ] {
        check_rule_number(anchor, key, min, max, integer)?;
    }
    let background = rule
        .get("background")
        .and_then(|v| v.as_object())
        .ok_or("rule background is invalid")?;
    exact_keys(background, &["mode", "color", "tolerance"])?;
    if !matches!(
        background.get("mode").and_then(|v| v.as_str()),
        Some("transparent" | "solid")
    ) {
        return Err("rule background mode is invalid");
    }
    let color = background
        .get("color")
        .and_then(|v| v.as_str())
        .ok_or("rule color is invalid")?;
    if color.len() != 7
        || !color.starts_with('#')
        || !color[1..].bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("rule color is invalid");
    }
    check_rule_number(background, "tolerance", 0.0, 255.0, false)?;
    let grid = rule
        .get("grid")
        .and_then(|v| v.as_object())
        .ok_or("rule grid is invalid")?;
    exact_keys(grid, &["enabled", "columns", "rows", "phaseX", "phaseY"])?;
    if grid.get("enabled").and_then(|v| v.as_bool()).is_none() {
        return Err("rule grid flag is invalid");
    }
    for (key, min, max, integer) in [
        ("columns", 1.0, 64.0, true),
        ("rows", 1.0, 64.0, true),
        ("phaseX", -1.0, 1.0, false),
        ("phaseY", -1.0, 1.0, false),
    ] {
        check_rule_number(grid, key, min, max, integer)?;
    }
    let padding = rule
        .get("padding")
        .and_then(|v| v.as_object())
        .ok_or("rule padding is invalid")?;
    exact_keys(padding, &["top", "right", "bottom", "left"])?;
    for key in ["top", "right", "bottom", "left"] {
        check_rule_number(padding, key, 0.0, 4096.0, false)?;
    }
    let qc = rule
        .get("qc")
        .and_then(|v| v.as_object())
        .ok_or("rule quality settings are invalid")?;
    exact_keys(
        qc,
        &[
            "anchor",
            "background",
            "grid",
            "size",
            "minWidth",
            "minHeight",
            "maxWidth",
            "maxHeight",
        ],
    )?;
    for key in ["anchor", "background", "grid", "size"] {
        if qc.get(key).and_then(|v| v.as_bool()).is_none() {
            return Err("rule quality flag is invalid");
        }
    }
    for key in ["minWidth", "minHeight", "maxWidth", "maxHeight"] {
        check_rule_number(qc, key, 1.0, 100_000.0, true)?;
    }
    if qc["maxWidth"].as_f64().unwrap_or(0.0) < qc["minWidth"].as_f64().unwrap_or(f64::INFINITY)
        || qc["maxHeight"].as_f64().unwrap_or(0.0)
            < qc["minHeight"].as_f64().unwrap_or(f64::INFINITY)
    {
        return Err("rule quality range is invalid");
    }
    Ok(())
}

fn check_rule_number(
    section: &serde_json::Map<String, serde_json::Value>,
    key: &str,
    min: f64,
    max: f64,
    integer: bool,
) -> Result<(), &'static str> {
    let value = section
        .get(key)
        .and_then(|v| v.as_f64())
        .ok_or("rule number is invalid")?;
    if !value.is_finite() || value < min || value > max || (integer && value.fract() != 0.0) {
        return Err("rule number is invalid");
    }
    Ok(())
}
fn valid_id(id: &str) -> Result<&str, &'static str> {
    if id.len() > 128
        || id.is_empty()
        || !id
            .bytes()
            .enumerate()
            .all(|(i, b)| b.is_ascii_alphanumeric() || (i > 0 && matches!(b, b':' | b'_' | b'-')))
    {
        Err("project id is invalid")
    } else {
        Ok(id)
    }
}
fn validate_media(
    metadata: &serde_json::Map<String, serde_json::Value>,
    image: bool,
) -> Result<(), &'static str> {
    let content = metadata
        .get("content")
        .and_then(|v| v.as_str())
        .ok_or("media content is missing")?;
    let (max, mimes) = if image {
        (
            12 * 1024 * 1024,
            &[
                "image/png",
                "image/jpeg",
                "image/webp",
                "image/gif",
                "image/avif",
            ] as &[&str],
        )
    } else {
        (
            32 * 1024 * 1024,
            &["video/mp4", "video/webm", "video/ogg"] as &[&str],
        )
    };
    let (header, encoded) = content.split_once(",").ok_or("media content is invalid")?;
    let mime = header
        .strip_prefix("data:")
        .and_then(|v| v.strip_suffix(";base64"))
        .ok_or("media content is invalid")?;
    if !mimes.contains(&mime) || metadata.get("mimeType").and_then(|v| v.as_str()) != Some(mime) {
        return Err("media type is invalid");
    }
    let bytes = decode_base64(encoded)?;
    if bytes.is_empty()
        || bytes.len() > max
        || metadata
            .get("bytes")
            .and_then(|v| v.as_f64())
            .is_none_or(|size| size.fract() != 0.0 || size != bytes.len() as f64)
    {
        return Err("media size is invalid");
    }
    let width = metadata
        .get("naturalWidth")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let height = metadata
        .get("naturalHeight")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    if !width.is_finite()
        || !height.is_finite()
        || width.fract() != 0.0
        || height.fract() != 0.0
        || !(1.0..=100_000.0).contains(&width)
        || !(1.0..=100_000.0).contains(&height)
    {
        return Err("media dimensions are invalid");
    }
    let signature = if mime == "image/png" {
        bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10])
    } else if mime == "image/jpeg" {
        bytes.starts_with(&[255, 216, 255])
    } else if mime == "image/webp" {
        bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP"
    } else if mime == "image/gif" {
        bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")
    } else if mime == "image/avif" {
        bytes.len() >= 12
            && &bytes[4..8] == b"ftyp"
            && (&bytes[8..12] == b"avif" || &bytes[8..12] == b"avis")
    } else if mime == "video/mp4" {
        let brand = bytes.get(8..12).unwrap_or_default();
        bytes.len() >= 12
            && &bytes[4..8] == b"ftyp"
            && [
                b"isom".as_slice(),
                b"iso2",
                b"iso5",
                b"iso6",
                b"mp41",
                b"mp42",
                b"M4V ",
                b"avc1",
                b"dash",
                b"msdh",
                b"msix",
            ]
            .contains(&brand)
    } else if mime == "video/ogg" {
        bytes.starts_with(b"OggS")
    } else {
        bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3])
    };
    if !signature {
        return Err("media signature is invalid");
    }
    Ok(())
}
fn decode_base64(encoded: &str) -> Result<Vec<u8>, &'static str> {
    if encoded.is_empty()
        || !encoded.len().is_multiple_of(4)
        || encoded.len() > (32_usize * 1024 * 1024).div_ceil(3) * 4
    {
        return Err("media encoding is invalid");
    }
    let mut out = Vec::with_capacity(encoded.len() / 4 * 3);
    let mut chunk = [0_u8; 4];
    let (quartets, _) = encoded.as_bytes().as_chunks::<4>();
    for (i, quartet) in quartets.iter().enumerate() {
        let last = i + 1 == quartets.len();
        for j in 0..4 {
            chunk[j] = match quartet[j] {
                b'A'..=b'Z' => quartet[j] - b'A',
                b'a'..=b'z' => quartet[j] - b'a' + 26,
                b'0'..=b'9' => quartet[j] - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                b'=' if last && j >= 2 => 64,
                _ => return Err("media encoding is invalid"),
            };
        }
        if chunk[0] >= 64 || chunk[1] >= 64 || (chunk[2] == 64 && chunk[3] != 64) {
            return Err("media encoding is invalid");
        }
        out.push((chunk[0] << 2) | (chunk[1] >> 4));
        if chunk[2] != 64 {
            out.push((chunk[1] << 4) | (chunk[2] >> 2));
        }
        if chunk[3] != 64 {
            out.push((chunk[2] << 6) | chunk[3]);
        }
    }
    Ok(out)
}

#[cfg(windows)]
pub(crate) fn choose_project_path(owner: isize) -> Result<Option<std::path::PathBuf>, String> {
    use windows_sys::Win32::UI::Controls::Dialogs::{
        CommDlgExtendedError, GetSaveFileNameW, OFN_EXPLORER, OFN_NOCHANGEDIR, OFN_OVERWRITEPROMPT,
        OPENFILENAMEW,
    };
    let filter: Vec<u16> = "Moe Buddy 工作台项目 (*.json)\0*.json\0所有文件 (*.*)\0*.*\0\0"
        .encode_utf16()
        .collect();
    let title: Vec<u16> = "保存工作台项目".encode_utf16().chain([0]).collect();
    let extension: Vec<u16> = "json\0".encode_utf16().collect();
    let mut file = vec![0_u16; 32_768];
    let mut dialog = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: owner as _,
        lpstrFilter: filter.as_ptr(),
        nFilterIndex: 1,
        lpstrFile: file.as_mut_ptr(),
        nMaxFile: file.len() as u32,
        lpstrTitle: title.as_ptr(),
        Flags: OFN_EXPLORER | OFN_NOCHANGEDIR | OFN_OVERWRITEPROMPT,
        lpstrDefExt: extension.as_ptr(),
        ..unsafe { std::mem::zeroed() }
    };
    let accepted = unsafe { GetSaveFileNameW(&mut dialog) };
    if accepted == 0 {
        let code = unsafe { CommDlgExtendedError() };
        return if code == 0 {
            Ok(None)
        } else {
            Err(format!("native save dialog failed: {code}"))
        };
    }
    let length = file
        .iter()
        .position(|unit| *unit == 0)
        .ok_or_else(|| "save path is invalid".to_owned())?;
    let path =
        String::from_utf16(&file[..length]).map_err(|_| "save path is invalid".to_owned())?;
    if path.is_empty() {
        return Err("save path is invalid".to_owned());
    }
    Ok(Some(std::path::PathBuf::from(path)))
}

#[cfg(not(windows))]
pub(crate) fn choose_project_path(_owner: isize) -> Result<Option<std::path::PathBuf>, String> {
    Err("native project saving is available on Windows only".into())
}

pub(crate) fn stage_project_file(
    target: &std::path::Path,
    content: &[u8],
) -> Result<std::path::PathBuf, String> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let parent = target
        .parent()
        .ok_or_else(|| "save target has no parent".to_owned())?;
    let name = target
        .file_name()
        .ok_or_else(|| "save target has no file name".to_owned())?;
    for _ in 0..16 {
        let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
        let temp = parent.join(format!(
            ".{}.{}.{}.tmp",
            name.to_string_lossy(),
            std::process::id(),
            sequence
        ));
        let mut file = match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
        {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        };
        if let Err(error) = file.write_all(content).and_then(|_| file.sync_all()) {
            drop(file);
            let _ = std::fs::remove_file(&temp);
            return Err(error.to_string());
        }
        return Ok(temp);
    }
    Err("unable to allocate temporary project file".into())
}

pub(crate) fn publish_staged_file(
    staged: &std::path::Path,
    target: &std::path::Path,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
        };
        let source: Vec<u16> = staged.as_os_str().encode_wide().chain([0]).collect();
        let destination: Vec<u16> = target.as_os_str().encode_wide().chain([0]).collect();
        if unsafe {
            MoveFileExW(
                source.as_ptr(),
                destination.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        } == 0
        {
            let _ = std::fs::remove_file(staged);
            return Err(std::io::Error::last_os_error().to_string());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        std::fs::rename(staged, target).map_err(|error| {
            let _ = std::fs::remove_file(staged);
            error.to_string()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EMPTY_PROJECT: &str = r#"{"format":"moe-buddy-workbench-project","version":1,"name":"synthetic","viewport":{"x":0,"y":0,"k":1},"backgroundMode":"lines","nodes":[],"connections":[]}"#;

    fn project_dirty(state: &WorkbenchState) -> u64 {
        state
            .apply_project(WorkbenchProjectCommand::BeginEdit {
                expected_revision: state.project_view().revision,
            })
            .unwrap()
            .state
            .revision
    }

    #[test]
    fn project_commands_reject_wrong_source_extra_fields_and_bad_project_shape() {
        assert!(WorkbenchState::source_allowed_project("workbench"));
        for source in ["main", "pet", "bubble", "menu", "unknown"] {
            assert!(!WorkbenchState::source_allowed_project(source));
        }
        assert!(
            serde_json::from_str::<WorkbenchProjectCommand>(
                r#"{"type":"begin_edit","expectedRevision":1,"extra":true}"#
            )
            .is_err()
        );
        assert!(
            serde_json::from_str::<WorkbenchProjectCommand>(
                r#"{"type":"save","expectedRevision":1,"projectJson":"{}","path":"C:\\x"}"#
            )
            .is_err()
        );
        assert!(validate_project(EMPTY_PROJECT).is_ok());
        let extra = EMPTY_PROJECT.replace("\"nodes\":[]", "\"nodes\":[],\"extra\":true");
        assert!(validate_project(&extra).is_err());
    }

    #[test]
    fn project_validation_checks_references_and_embedded_media_without_path_access() {
        let image = r##"{"format":"moe-buddy-workbench-project","version":1,"name":"synthetic","viewport":{"x":0,"y":0,"k":1},"backgroundMode":"lines","nodes":[{"id":"image-1","type":"image","title":"fixture","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"content":"data:image/png;base64,iVBORw0KGgo=","status":"idle","naturalWidth":1,"naturalHeight":1,"bytes":8,"mimeType":"image/png"}}],"connections":[]}"##;
        assert!(validate_project(image).is_ok());
        assert!(validate_project(&image.replace("image/png;base64", "image/jpeg;base64")).is_err());
        assert!(
            validate_project(&image.replace(
                "data:image/png;base64,iVBORw0KGgo=",
                "file:///tmp/image.png"
            ))
            .is_err()
        );
        let dangling = EMPTY_PROJECT.replace(
            "\"nodes\":[]",
            "\"nodes\":[{\"id\":\"a\",\"type\":\"text\",\"title\":\"a\",\"position\":{\"x\":0,\"y\":0},\"width\":1,\"height\":1,\"metadata\":{} }]",
        ).replace("\"connections\":[]", "\"connections\":[{\"id\":\"c\",\"fromNodeId\":\"a\",\"toNodeId\":\"missing\"}]");
        assert!(validate_project(&dangling).is_err());
    }

    #[test]
    fn both_drafts_and_save_busy_block_quit_without_clearing_legacy_projection() {
        let state = WorkbenchState::default();
        let old = state
            .apply(WorkbenchCommand::BeginEdit {
                expected_revision: 1,
            })
            .unwrap();
        project_dirty(&state);
        assert!(state.gate_exit(8).is_err());
        assert!(state.final_exit_check().is_err());
        assert!(state.view().dirty);
        assert_eq!(state.view().revision, old.revision + 1);
        let ticket = state
            .begin_save(state.project_view().revision, EMPTY_PROJECT)
            .unwrap();
        assert!(state.gate_exit(9).is_err());
        assert!(state.project_view().busy);
        assert!(state.final_exit_check().is_err());
        assert_eq!(
            state.cancel_save(ticket).unwrap().receipt.unwrap().status,
            "cancelled"
        );
        assert!(state.view().dirty);
    }

    #[test]
    fn media_only_exit_prompt_does_not_change_legacy_vue_draft_projection() {
        let state = WorkbenchState::default();
        project_dirty(&state);
        let old = state.view();
        assert!(state.gate_exit(2).is_err());
        assert_eq!(state.view(), old);
        assert!(state.project_view().exit_blocked);
    }

    #[test]
    fn quit_owner_blocks_both_editors_and_revision_exhaustion_never_fakes_transition() {
        let state = WorkbenchState::default();
        state.gate_exit(17).unwrap();
        assert!(
            state
                .apply(WorkbenchCommand::BeginEdit {
                    expected_revision: 1
                })
                .is_err()
        );
        assert!(
            state
                .apply_project(WorkbenchProjectCommand::BeginEdit {
                    expected_revision: 1
                })
                .is_err()
        );
        state.release_exit(17);
        project_dirty(&state);
        {
            let mut status = state.lock();
            status.project.revision = MAX_REVISION;
        }
        assert!(
            state
                .apply_project(WorkbenchProjectCommand::ContinueEditing {
                    expected_revision: MAX_REVISION
                })
                .is_err()
        );
        assert_eq!(state.project_view().revision, MAX_REVISION);
    }

    #[test]
    fn save_success_cancel_failure_and_late_ticket_have_consistent_file_effects() {
        let root = std::env::temp_dir().join(format!(
            "moe-workbench-project-test-{}-{}",
            std::process::id(),
            MAX_REVISION - 1
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let target = root.join("project.json");
        std::fs::write(&target, b"old project").unwrap();
        let state = WorkbenchState::default();
        let revision = project_dirty(&state);
        let ticket = state.begin_save(revision, EMPTY_PROJECT).unwrap();
        let staged = stage_project_file(&target, EMPTY_PROJECT.as_bytes()).unwrap();
        let committed = state
            .publish_save(ticket, "project.json".into(), || {
                publish_staged_file(&staged, &target)
            })
            .unwrap();
        state.finish_save_resource(ticket);
        assert_eq!(committed.receipt.unwrap().status, "written");
        assert_eq!(std::fs::read(&target).unwrap(), EMPTY_PROJECT.as_bytes());
        assert!(!committed.state.dirty);

        let revision = project_dirty(&state);
        let cancelled_ticket = state.begin_save(revision, EMPTY_PROJECT).unwrap();
        let cancelled_reply = state.cancel_save(cancelled_ticket).unwrap();
        state.finish_save_resource(cancelled_ticket);
        let receipt = cancelled_reply.receipt.as_ref().unwrap();
        assert_eq!(receipt.status, "cancelled");
        assert_eq!(receipt.expected_revision, revision);
        assert_eq!(receipt.committed_revision, cancelled_reply.state.revision);
        assert!(receipt.file_name.is_none());
        let cancelled = cancelled_reply.state;
        assert!(cancelled.dirty);
        assert_eq!(std::fs::read(&target).unwrap(), EMPTY_PROJECT.as_bytes());

        let revision = cancelled.revision;
        let failed_ticket = state.begin_save(revision, EMPTY_PROJECT).unwrap();
        let staged = stage_project_file(&target, b"partial replacement").unwrap();
        let failed = state.publish_save(failed_ticket, "project.json".into(), || {
            Err("synthetic publish failure".into())
        });
        assert!(failed.is_err());
        assert!(!state.project_view().busy);
        assert!(state.project_view().dirty);
        assert_eq!(std::fs::read(&target).unwrap(), EMPTY_PROJECT.as_bytes());
        let _ = std::fs::remove_file(&staged);
        let active = state.project_view();
        state
            .apply_project(WorkbenchProjectCommand::ContinueEditing {
                expected_revision: active.revision,
            })
            .unwrap();
        assert!(
            state
                .publish_save(
                    failed_ticket,
                    "project.json".into(),
                    || publish_staged_file(&staged, &target)
                )
                .is_err()
        );
        state.finish_save_resource(failed_ticket);
        assert_eq!(std::fs::read(&target).unwrap(), EMPTY_PROJECT.as_bytes());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn explicit_clean_and_empty_saves_and_repeated_save_as_are_allowed() {
        let state = WorkbenchState::default();
        let first = state.begin_save(1, EMPTY_PROJECT).unwrap();
        let first_reply = state
            .publish_save(first, "empty-one.json".into(), || Ok(()))
            .unwrap();
        state.finish_save_resource(first);
        assert_eq!(first_reply.receipt.unwrap().status, "written");
        assert!(!first_reply.state.dirty);

        let second = state
            .begin_save(first_reply.state.revision, EMPTY_PROJECT)
            .unwrap();
        let second_reply = state
            .publish_save(second, "empty-two.json".into(), || Ok(()))
            .unwrap();
        state.finish_save_resource(second);
        assert_eq!(
            second_reply.receipt.unwrap().file_name.as_deref(),
            Some("empty-two.json")
        );
        assert!(!second_reply.state.busy && !second_reply.state.dirty);
    }

    #[test]
    fn cancelling_clean_save_and_replacing_dirty_project_clear_obsolete_exit_prompts() {
        let state = WorkbenchState::default();
        let ticket = state.begin_save(1, EMPTY_PROJECT).unwrap();
        assert!(state.gate_exit(1).is_err());
        let cancelled = state.cancel_save(ticket).unwrap();
        state.finish_save_resource(ticket);
        assert!(!cancelled.state.dirty && !cancelled.state.busy);
        assert!(!cancelled.state.exit_blocked);

        project_dirty(&state);
        assert!(state.gate_exit(2).is_err());
        let replaced = state
            .apply_project(WorkbenchProjectCommand::Replace {
                expected_revision: state.project_view().revision,
            })
            .unwrap();
        assert!(replaced.state.dirty);
        assert!(!replaced.state.exit_blocked);
    }

    #[test]
    fn exit_prompt_revision_does_not_invalidate_an_accepted_save() {
        let state = WorkbenchState::default();
        project_dirty(&state);
        assert!(state.gate_exit(41).is_err());
        let before_save = state.project_view();
        assert!(before_save.exit_blocked);
        let ticket = state
            .begin_save(before_save.revision, EMPTY_PROJECT)
            .unwrap();

        assert!(state.gate_exit(42).is_err());
        let during_selection = state.project_view();
        assert!(during_selection.exit_blocked && during_selection.busy);
        let reply = state
            .publish_save(ticket, "after-prompt.json".into(), || Ok(()))
            .unwrap();
        state.finish_save_resource(ticket);
        assert!(!reply.state.dirty && !reply.state.busy && !reply.state.exit_blocked);
        assert_eq!(
            reply.receipt.unwrap().expected_revision,
            before_save.revision
        );
    }

    #[test]
    fn continue_editing_invalidates_logic_ticket_but_keeps_old_io_resource_reserved() {
        let state = WorkbenchState::default();
        let revision = project_dirty(&state);
        let old_ticket = state.begin_save(revision, EMPTY_PROJECT).unwrap();
        let busy_revision = state.project_view().revision;
        let continued = state
            .apply_project(WorkbenchProjectCommand::ContinueEditing {
                expected_revision: busy_revision,
            })
            .unwrap()
            .state;
        assert!(continued.dirty && !continued.busy);
        assert!(state.begin_save(continued.revision, EMPTY_PROJECT).is_err());

        let mut published = false;
        assert!(
            state
                .publish_save(old_ticket, "stale.json".into(), || {
                    published = true;
                    Ok(())
                })
                .is_err()
        );
        assert!(!published);
        state.finish_save_resource(old_ticket);

        let next = state.begin_save(continued.revision, EMPTY_PROJECT).unwrap();
        let reply = state
            .publish_save(next, "current.json".into(), || Ok(()))
            .unwrap();
        state.finish_save_resource(next);
        assert!(!reply.state.dirty && !reply.state.busy);
    }

    #[test]
    fn exit_waits_for_invalidated_save_resource_after_draft_discard() {
        let state = WorkbenchState::default();
        let revision = project_dirty(&state);
        let ticket = state.begin_save(revision, EMPTY_PROJECT).unwrap();
        state
            .apply_project(WorkbenchProjectCommand::ContinueEditing {
                expected_revision: state.project_view().revision,
            })
            .unwrap();
        state
            .apply_project(WorkbenchProjectCommand::Discard {
                expected_revision: state.project_view().revision,
            })
            .unwrap();
        assert!(!state.project_view().busy && !state.project_view().dirty);
        assert!(state.gate_exit(9).is_err());
        assert!(state.project_view().exit_blocked);
        state.lock().exit_owner = Some(9);
        assert!(state.final_exit_check().is_err());
        state.release_exit(9);
        state.finish_save_resource(ticket);
        assert!(!state.project_view().exit_blocked);
        state.gate_exit(10).unwrap();
        assert!(state.final_exit_check().is_ok());
    }

    #[test]
    fn cancellation_and_publish_failure_release_busy_without_clearing_either_draft() {
        let state = WorkbenchState::default();
        state
            .apply(WorkbenchCommand::BeginEdit {
                expected_revision: 1,
            })
            .unwrap();
        let revision = project_dirty(&state);
        let cancelled = state.begin_save(revision, EMPTY_PROJECT).unwrap();
        assert!(state.gate_exit(77).is_err());
        let cancelled_reply = state.cancel_save(cancelled).unwrap();
        state.finish_save_resource(cancelled);
        assert!(!cancelled_reply.state.busy && cancelled_reply.state.dirty);
        assert!(cancelled_reply.state.exit_blocked);
        assert!(state.view().dirty);

        let retry = state
            .begin_save(cancelled_reply.state.revision, EMPTY_PROJECT)
            .unwrap();
        let failed = state.publish_save(retry, "failed.json".into(), || {
            Err("synthetic I/O failure".into())
        });
        state.finish_save_resource(retry);
        assert!(failed.is_err());
        assert!(!state.project_view().busy && state.project_view().dirty);
        assert!(state.view().dirty);
    }

    #[test]
    fn edit_blocks_exit_and_continue_or_discard_is_versioned() {
        let state = WorkbenchState::default();
        let begun = state
            .apply(WorkbenchCommand::BeginEdit {
                expected_revision: 1,
            })
            .unwrap();
        assert_eq!(
            begun,
            WorkbenchView {
                revision: 2,
                dirty: true,
                exit_blocked: false
            }
        );
        assert!(state.gate_exit(1).is_err());
        let blocked = state.view();
        assert_eq!(
            blocked,
            WorkbenchView {
                revision: 3,
                dirty: true,
                exit_blocked: true
            }
        );
        let continued = state
            .apply(WorkbenchCommand::ContinueEditing {
                expected_revision: blocked.revision,
            })
            .unwrap();
        assert_eq!(
            continued,
            WorkbenchView {
                revision: 4,
                dirty: true,
                exit_blocked: false
            }
        );
        let discarded = state
            .apply(WorkbenchCommand::Discard {
                expected_revision: continued.revision,
            })
            .unwrap();
        assert_eq!(
            discarded,
            WorkbenchView {
                revision: 5,
                dirty: false,
                exit_blocked: false
            }
        );
        assert!(state.gate_exit(2).is_ok());
        assert!(
            state
                .apply(WorkbenchCommand::BeginEdit {
                    expected_revision: discarded.revision
                })
                .is_err()
        );
        assert!(state.final_exit_check().is_ok());
    }

    #[test]
    fn stale_and_exhausted_revisions_never_report_a_discard() {
        let state = WorkbenchState::default();
        assert!(
            state
                .apply(WorkbenchCommand::BeginEdit {
                    expected_revision: 0
                })
                .is_err()
        );
        let begun = state
            .apply(WorkbenchCommand::BeginEdit {
                expected_revision: 1,
            })
            .unwrap();
        assert!(
            state
                .apply(WorkbenchCommand::Discard {
                    expected_revision: 1
                })
                .is_err()
        );
        assert!(state.view().dirty);
        {
            let mut status = state.lock();
            status.view.revision = MAX_REVISION;
        }
        assert!(
            state
                .apply(WorkbenchCommand::Discard {
                    expected_revision: MAX_REVISION
                })
                .is_err()
        );
        assert!(state.view().dirty);
        assert_eq!(begun.revision, 2);
    }

    #[test]
    fn command_sources_are_narrow_and_unknown_fields_are_rejected() {
        assert!(WorkbenchState::source_allowed(
            WorkbenchCommand::Open,
            "main"
        ));
        assert!(!WorkbenchState::source_allowed(
            WorkbenchCommand::Open,
            "workbench"
        ));
        assert!(WorkbenchState::source_allowed(
            WorkbenchCommand::State,
            "workbench"
        ));
        assert!(!WorkbenchState::source_allowed(
            WorkbenchCommand::BeginEdit {
                expected_revision: 1
            },
            "main"
        ));
        assert!(
            serde_json::from_str::<WorkbenchCommand>(
                r#"{"type":"begin_edit","expectedRevision":1,"extra":true}"#
            )
            .is_err()
        );
        assert_eq!(
            serde_json::to_value(WorkbenchView {
                revision: 2,
                dirty: true,
                exit_blocked: false
            })
            .unwrap(),
            serde_json::json!({ "revision": 2, "dirty": true, "exitBlocked": false })
        );
    }

    #[test]
    fn reopening_returns_the_existing_dirty_state() {
        let state = WorkbenchState::default();
        let dirty = state
            .apply(WorkbenchCommand::BeginEdit {
                expected_revision: 1,
            })
            .unwrap();
        assert_eq!(state.apply(WorkbenchCommand::Open).unwrap(), dirty);
        assert_eq!(state.apply(WorkbenchCommand::State).unwrap(), dirty);
    }

    #[test]
    fn exit_gate_and_edit_are_serialized() {
        let state = WorkbenchState::default();
        let revision = state.view().revision;
        state.gate_exit(7).unwrap();
        assert!(
            state
                .apply(WorkbenchCommand::BeginEdit {
                    expected_revision: revision
                })
                .is_err()
        );
        assert!(state.final_exit_check().is_ok());
    }

    #[test]
    fn racing_first_edit_with_exit_never_passes_a_dirty_workbench() {
        use std::sync::{Arc, Barrier};
        use std::thread;

        let state = Arc::new(WorkbenchState::default());
        let barrier = Arc::new(Barrier::new(3));
        let edit_state = state.clone();
        let edit_barrier = barrier.clone();
        let edit = thread::spawn(move || {
            edit_barrier.wait();
            edit_state.apply(WorkbenchCommand::BeginEdit {
                expected_revision: 1,
            })
        });
        let exit_state = state.clone();
        let exit_barrier = barrier.clone();
        let exit = thread::spawn(move || {
            exit_barrier.wait();
            exit_state.gate_exit(9)
        });
        barrier.wait();
        let edit_result = edit.join().unwrap();
        let exit_result = exit.join().unwrap();
        let final_state = state.view();
        if edit_result.is_ok() {
            assert!(exit_result.is_err());
            assert!(final_state.dirty && final_state.exit_blocked);
            assert!(state.final_exit_check().is_err());
        } else {
            assert!(exit_result.is_ok());
            assert!(!final_state.dirty);
            assert!(state.final_exit_check().is_ok());
        }
    }

    #[test]
    fn continue_editing_recovers_any_matching_dirty_revision_and_invalidates_discard() {
        for blocked in [false, true] {
            let state = WorkbenchState::default();
            let dirty = state
                .apply(WorkbenchCommand::BeginEdit {
                    expected_revision: 1,
                })
                .unwrap();
            let expected = if blocked {
                assert!(state.gate_exit(10).is_err());
                state.view().revision
            } else {
                dirty.revision
            };
            let restored = state
                .apply(WorkbenchCommand::ContinueEditing {
                    expected_revision: expected,
                })
                .unwrap();
            assert_eq!(
                restored,
                WorkbenchView {
                    revision: expected + 1,
                    dirty: true,
                    exit_blocked: false,
                }
            );
            assert!(
                state
                    .apply(WorkbenchCommand::Discard {
                        expected_revision: expected,
                    })
                    .is_err()
            );
            assert_eq!(state.view(), restored);
        }
    }

    #[test]
    fn continue_and_discard_competing_on_one_revision_only_allow_one_transition() {
        use std::sync::{Arc, Barrier};
        use std::thread;

        let state = Arc::new(WorkbenchState::default());
        let dirty = state
            .apply(WorkbenchCommand::BeginEdit {
                expected_revision: 1,
            })
            .unwrap();
        let barrier = Arc::new(Barrier::new(3));
        let continue_state = state.clone();
        let continue_barrier = barrier.clone();
        let continue_thread = thread::spawn(move || {
            continue_barrier.wait();
            continue_state.apply(WorkbenchCommand::ContinueEditing {
                expected_revision: dirty.revision,
            })
        });
        let discard_state = state.clone();
        let discard_barrier = barrier.clone();
        let discard_thread = thread::spawn(move || {
            discard_barrier.wait();
            discard_state.apply(WorkbenchCommand::Discard {
                expected_revision: dirty.revision,
            })
        });
        barrier.wait();
        let continued = continue_thread.join().unwrap();
        let discarded = discard_thread.join().unwrap();
        assert_ne!(continued.is_ok(), discarded.is_ok());
        let final_state = state.view();
        assert_eq!(final_state.revision, dirty.revision + 1);
        match (continued, discarded) {
            (Ok(continued), Err(_)) => {
                assert_eq!(final_state, continued);
                assert!(final_state.dirty);
            }
            (Err(_), Ok(discarded)) => {
                assert_eq!(final_state, discarded);
                assert!(!final_state.dirty);
            }
            _ => unreachable!("matching revisions allow exactly one racing command"),
        }
    }

    #[test]
    fn exit_gate_is_owned_by_the_valid_quit_token() {
        let state = WorkbenchState::default();
        state.gate_exit(11).unwrap();
        state.release_exit(10);
        assert!(state.final_exit_check().is_ok());
        state.release_exit(11);
        assert!(state.final_exit_check().is_err());
    }
}
