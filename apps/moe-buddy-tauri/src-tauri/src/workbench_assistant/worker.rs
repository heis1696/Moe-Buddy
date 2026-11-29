//! 内置助手有界 worker：准备读取、最多 4 轮模型调用、最多 8 次图工具请求。
//! HTTP 经共享 assistant 适配在 Tauri async runtime 执行；工具等待用有界本地轮询，
//! 所有图访问只经共用工具队列，不执行自由文本。

use std::{
    collections::HashSet,
    sync::Arc,
    time::{Duration, Instant},
};

use moe_desktop_adapters::assistant::{
    self as transport, AssistantInput, AssistantMessage, ToolDefinition, ToolName,
};

use super::{build_tool_call, core::MAX_MODEL_ROUNDS, protocol::AssistantDelivery};
use crate::generation::core::AssistantSend;
use crate::generation::protocol::ProjectContext;
use crate::workbench::WorkbenchState;
use crate::workbench_tools::activity::ToolActivity;
use crate::workbench_tools::protocol::{
    ReadArguments, ToolCall, ToolOutput, ToolOutputStatus, ToolsError,
};
use crate::workbench_tools::schema;
use crate::workbench_tools::source::ToolCapability;

/// 工具等待上限；超时按未知收口，不重发、不把未服务请求当已执行。
const TOOL_WAIT: Duration = Duration::from_secs(15);
const TOOL_POLL: Duration = Duration::from_millis(20);

/// worker 终结分类；未知保留逻辑关注，取消不回滚已提交图。
pub(crate) enum WorkerStop {
    Succeeded(String),
    Failed(&'static str),
    Cancelled,
    Unknown(&'static str),
    SourceChanged,
}

pub(crate) struct AssistantSpawn {
    pub(crate) run_id: String,
    pub(crate) capability: ToolCapability,
    pub(crate) activity: ToolActivity,
}

pub(crate) fn dispatch_assistant(state: &Arc<WorkbenchState>, spawn: AssistantSpawn) {
    let run_id = spawn.run_id.clone();
    let thread_state = Arc::clone(state);
    let result = std::thread::Builder::new()
        .name("moe-assistant-worker".into())
        .spawn(move || run_worker(&thread_state, spawn));
    if result.is_err() {
        // 线程未启动可证明未出站；票据在闭包丢弃时释放。
        state.assistant_start_failed(&run_id, "start_failed");
    }
}

fn run_worker(state: &Arc<WorkbenchState>, spawn: AssistantSpawn) {
    let AssistantSpawn {
        run_id,
        capability,
        activity,
    } = spawn;
    // 运行时/线程内部异常不得留下永久 resourceBusy；已出站则按结果未知保留关注。
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        run_loop(state, &run_id, &capability)
    }))
    .unwrap_or(WorkerStop::Unknown("transport_unknown"));
    state.assistant_finish(&run_id, outcome);
    // 物理票据只由真实 worker 释放；逻辑取消/撤权都不代持。
    drop(activity);
}

fn run_loop(state: &Arc<WorkbenchState>, run_id: &str, capability: &ToolCapability) -> WorkerStop {
    let plan = match state.assistant_start(run_id) {
        Ok(plan) => plan,
        Err(stop) => return stop,
    };
    // 初始图与节点目录也必须经同一工具队列取得。
    let read = match execute_tool(state, run_id, capability, prep_read_call(run_id)) {
        Ok(output) => output,
        Err(stop) => return stop,
    };
    if read.status != ToolOutputStatus::Read || read.graph.is_none() {
        return WorkerStop::Failed("editor_unavailable");
    }
    if let Err(stop) = state.assistant_note_tool(
        run_id,
        read.status,
        read.context.clone(),
        read.proposal_id.clone(),
    ) {
        return stop;
    }
    let node_types = match execute_tool(state, run_id, capability, prep_list_call(run_id)) {
        Ok(output) if output.status == ToolOutputStatus::Read => output,
        Ok(_) => return WorkerStop::Failed("editor_unavailable"),
        Err(stop) => return stop,
    };
    if let Err(stop) = state.assistant_note_tool(
        run_id,
        node_types.status,
        node_types.context.clone(),
        node_types.proposal_id.clone(),
    ) {
        return stop;
    }
    // 初始 system context 取实际 read_graph 同步后的身份，而不是 submit 时旧快照。
    let synced_context = read.context.as_ref().unwrap_or(&plan.context);
    let system = match build_system(synced_context, &read, &node_types) {
        Ok(system) => system,
        Err(stop) => return stop,
    };
    let tools = match tool_definitions() {
        Ok(tools) => tools,
        Err(stop) => return stop,
    };
    let mut messages = vec![
        AssistantMessage::System { content: system },
        AssistantMessage::User {
            content: plan.prompt.clone(),
        },
    ];
    let mut seen_calls = HashSet::new();
    loop {
        let outbound = match state.assistant_outbound(run_id) {
            Ok(outbound) => outbound,
            Err(stop) => return stop,
        };
        let rounds = match state.assistant_note_round(run_id) {
            Ok(rounds) => rounds,
            Err(stop) => return stop,
        };
        let input = AssistantInput {
            endpoint: outbound.endpoint_root.clone(),
            model: outbound.model.clone(),
            messages: messages.clone(),
            tools: tools.clone(),
        };
        let response = request(&input, &outbound);
        match response {
            Err(transport::AssistantError::InvalidInput) => {
                // 本地校验失败可证明未出站；但绝不能把已发生的出站证据回退成未发送。
                return WorkerStop::Failed("invalid_tool");
            }
            Err(transport::AssistantError::Rejected) => {
                let _ = state.assistant_note_delivery(run_id, AssistantDelivery::ResponseReceived);
                return WorkerStop::Failed("provider_rejected");
            }
            Err(transport::AssistantError::Unknown) => {
                let _ = state.assistant_note_delivery(run_id, AssistantDelivery::Unconfirmed);
                return WorkerStop::Unknown("transport_unknown");
            }
            Err(transport::AssistantError::MalformedResponse) => {
                // 已收到 HTTP 响应但正文不可用：保留 response_received 证据，
                // 业务结果仍未知，不重发。
                let _ = state.assistant_note_delivery(run_id, AssistantDelivery::ResponseReceived);
                return WorkerStop::Unknown("transport_unknown");
            }
            Ok(response) => {
                if let Err(stop) =
                    state.assistant_note_delivery(run_id, AssistantDelivery::ResponseReceived)
                {
                    return stop;
                }
                if response.tool_calls.is_empty() {
                    return WorkerStop::Succeeded(response.content.unwrap_or_default());
                }
                if rounds >= MAX_MODEL_ROUNDS {
                    return WorkerStop::Failed("limit_reached");
                }
                for call in &response.tool_calls {
                    if !seen_calls.insert(call.id.clone()) {
                        return WorkerStop::Failed("invalid_tool");
                    }
                }
                messages.push(AssistantMessage::Assistant {
                    content: response.content.clone(),
                    tool_calls: response.tool_calls.clone(),
                });
                for call in &response.tool_calls {
                    let pin = match state.assistant_pin(run_id) {
                        Ok(pin) => pin,
                        Err(stop) => return stop,
                    };
                    let tool_call = match build_tool_call(&pin, call) {
                        Ok(call) => call,
                        Err(()) => return WorkerStop::Failed("invalid_tool"),
                    };
                    let output = match execute_tool(state, run_id, capability, tool_call) {
                        Ok(output) => output,
                        Err(stop) => return stop,
                    };
                    let content = match tool_result(&output) {
                        Ok(content) => content,
                        Err(stop) => return stop,
                    };
                    messages.push(AssistantMessage::Tool {
                        tool_call_id: call.id.clone(),
                        content,
                    });
                }
            }
        }
    }
}

fn request(
    input: &AssistantInput,
    outbound: &AssistantSend,
) -> Result<
    moe_desktop_adapters::assistant::AssistantResponse,
    moe_desktop_adapters::assistant::AssistantError,
> {
    tauri::async_runtime::block_on(transport::request(input, &outbound.key))
}

fn prep_read_call(run_id: &str) -> ToolCall {
    ToolCall::ReadGraph {
        arguments: ReadArguments {
            context: None,
            batch_id: format!("prep-read-{run_id}"),
        },
    }
}

fn prep_list_call(run_id: &str) -> ToolCall {
    ToolCall::ListNodeTypes {
        arguments: ReadArguments {
            context: None,
            batch_id: format!("prep-list-{run_id}"),
        },
    }
}

/// 单次工具请求：预算预检 → 共用入队 → 有界等待终态（committed 继续等 applied）。
fn execute_tool(
    state: &Arc<WorkbenchState>,
    run_id: &str,
    capability: &ToolCapability,
    call: ToolCall,
) -> Result<ToolOutput, WorkerStop> {
    let client_request_id = state.assistant_reserve_tool(run_id)?;
    let reply = match state.enqueue_tool_call(capability, client_request_id, call) {
        Ok(reply) => reply,
        Err(error) => return Err(map_enqueue_error(error)),
    };
    let request_id = reply
        .receipt
        .and_then(|receipt| receipt.request_id)
        .ok_or(WorkerStop::Failed("editor_unavailable"))?;
    if let Err(stop) = state.assistant_mark_waiting(run_id) {
        let _ = state.cancel_tool_request(capability, &request_id);
        return Err(stop);
    }
    let deadline = Instant::now() + TOOL_WAIT;
    loop {
        if let Err(stop) = state.assistant_wait_gate(run_id) {
            let _ = state.cancel_tool_request(capability, &request_id);
            return Err(stop);
        }
        match state.tool_output(capability, &request_id) {
            Err(ToolsError::StaleSession) => {
                return Err(WorkerStop::SourceChanged);
            }
            Err(_) => {}
            Ok(Some(output)) => match output.status {
                // committed 只表示宿主已提交；必须等到前端 applied 才能告诉模型已应用。
                ToolOutputStatus::Committed => {}
                ToolOutputStatus::Rejected => {
                    if matches!(
                        output.code,
                        Some(ToolsError::EditorUnavailable) | Some(ToolsError::StaleSession)
                    ) {
                        return Err(WorkerStop::Failed("editor_unavailable"));
                    }
                    if matches!(output.code, Some(ToolsError::StaleContext)) {
                        return Err(WorkerStop::SourceChanged);
                    }
                    state.assistant_note_tool(
                        run_id,
                        output.status,
                        output.context.clone(),
                        output.proposal_id.clone(),
                    )?;
                    return Ok(output);
                }
                _ => {
                    state.assistant_note_tool(
                        run_id,
                        output.status,
                        output.context.clone(),
                        output.proposal_id.clone(),
                    )?;
                    return Ok(output);
                }
            },
            Ok(None) => {}
        }
        if Instant::now() >= deadline {
            // 未服务请求本地终结；结果未知保留关注，不重发。
            let _ = state.cancel_tool_request(capability, &request_id);
            return Err(WorkerStop::Unknown("transport_unknown"));
        }
        std::thread::sleep(TOOL_POLL);
    }
}

fn map_enqueue_error(error: ToolsError) -> WorkerStop {
    match error {
        ToolsError::StaleSession | ToolsError::StaleContext | ToolsError::StalePolicy => {
            WorkerStop::SourceChanged
        }
        ToolsError::CapacityExceeded => WorkerStop::Failed("limit_reached"),
        ToolsError::DuplicateRequest
        | ToolsError::DuplicateBatch
        | ToolsError::InvalidCommand
        | ToolsError::InvalidPatch
        | ToolsError::InvalidProject => WorkerStop::Failed("invalid_tool"),
        ToolsError::CollaborationDenied
        | ToolsError::RecoveryRequired
        | ToolsError::BridgeBusy
        | ToolsError::EditorUnavailable
        | ToolsError::ExitInProgress
        | ToolsError::BridgeUnavailable
        | ToolsError::InvalidReply
        | ToolsError::UnknownResult
        | ToolsError::RequestTimeout
        | ToolsError::StaleRequest => WorkerStop::Failed("editor_unavailable"),
    }
}

fn tool_result(output: &ToolOutput) -> Result<String, WorkerStop> {
    let mut value =
        serde_json::to_value(output).map_err(|_| WorkerStop::Failed("editor_unavailable"))?;
    if let Some(object) = value.as_object_mut() {
        // 内部请求/批次身份不喂给模型；保留 context，让后续轮次拿到可用图版本。
        object.remove("requestId");
        object.remove("batchId");
    }
    serde_json::to_string(&value).map_err(|_| WorkerStop::Failed("editor_unavailable"))
}

fn tool_definitions() -> Result<Vec<ToolDefinition>, WorkerStop> {
    let mut definitions = Vec::new();
    for value in schema::definitions() {
        let name = match value.get("name").and_then(serde_json::Value::as_str) {
            Some("read_graph") => ToolName::ReadGraph,
            Some("list_node_types") => ToolName::ListNodeTypes,
            Some("validate_patch") => ToolName::ValidatePatch,
            Some("edit_graph") => ToolName::EditGraph,
            _ => return Err(WorkerStop::Failed("start_failed")),
        };
        let parameters = value
            .get("inputSchema")
            .cloned()
            .ok_or(WorkerStop::Failed("start_failed"))?;
        definitions.push(ToolDefinition { name, parameters });
    }
    Ok(definitions)
}

fn build_system(
    context: &ProjectContext,
    read: &ToolOutput,
    node_types: &ToolOutput,
) -> Result<String, WorkerStop> {
    let context = serde_json::to_string(context).map_err(|_| WorkerStop::Failed("start_failed"))?;
    let graph = serde_json::to_string(
        read.graph
            .as_ref()
            .ok_or(WorkerStop::Failed("editor_unavailable"))?,
    )
    .map_err(|_| WorkerStop::Failed("editor_unavailable"))?;
    let types = serde_json::to_string(
        node_types
            .node_types
            .as_ref()
            .ok_or(WorkerStop::Failed("editor_unavailable"))?,
    )
    .map_err(|_| WorkerStop::Failed("editor_unavailable"))?;
    Ok(format!(
        "You are the built-in Moe Buddy workbench assistant. Operate only through the provided graph tools; never invent executable commands. \
         The current trusted project context is {context}. All graph reads and edits are validated by the host; default edit_graph is a preview. \
         Only report an edit as applied after the tool result says applied. Do not inject media content, URLs, paths, bytes or credentials. \
         Use a fresh unique batchId for every call. Current graph summary: {graph}. Node type catalog: {types}."
    ))
}
