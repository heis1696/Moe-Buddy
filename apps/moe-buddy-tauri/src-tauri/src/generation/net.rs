//! W2b 出站执行：网络在 WorkbenchState 锁外的 Tauri async runtime 中执行，
//! 复用共享 generation 传输；出站前在同一同步边界内复验来源，
//! 完成回执经有界通道交回宿主轮询接纳。

use std::fmt;
use std::sync::mpsc::SyncSender;

use moe_desktop_adapters::generation::{
    self as transport, GenerationInput, GenerationOperation, GenerationPurpose, VideoState,
};

use super::core::{GenerationCompletion, RefreshPlan, SubmitPlan};
use super::protocol::Purpose;

/// 完成通道容量；在途物理请求最多 2，余量覆盖取消与迟到完成。
pub(crate) const COMPLETION_CHANNEL_CAPACITY: usize = 8;

pub(crate) struct SpawnRequest {
    pub(crate) task_id: String,
    pub(crate) dispatch: u64,
    pub(crate) operation: GenerationOperation,
    pub(crate) input: GenerationInput,
    pub(crate) key: String,
}

impl PartialEq for SpawnRequest {
    fn eq(&self, other: &Self) -> bool {
        self.task_id == other.task_id && self.dispatch == other.dispatch
    }
}

impl fmt::Debug for SpawnRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SpawnRequest")
            .field("task_id", &self.task_id)
            .field("dispatch", &self.dispatch)
            .field("operation", &self.operation)
            .field("input", &"[redacted]")
            .field("key", &"[redacted]")
            .finish()
    }
}

/// 组装提交出站；提示词与参数已在受理时完成校验。
pub(crate) fn submit_request(
    plan: &SubmitPlan,
    prompt: &str,
    size: &str,
    seconds: Option<u8>,
) -> SpawnRequest {
    SpawnRequest {
        task_id: plan.task_id.clone(),
        dispatch: plan.dispatch,
        operation: GenerationOperation::Submit,
        input: GenerationInput {
            endpoint: plan.endpoint_root.clone(),
            model: plan.model.clone(),
            prompt: prompt.to_owned(),
            size: size.to_owned(),
            seconds,
            purpose: transport_purpose(plan.purpose),
        },
        key: plan.key.clone(),
    }
}

pub(crate) fn refresh_request(plan: &RefreshPlan) -> SpawnRequest {
    SpawnRequest {
        task_id: plan.task_id.clone(),
        dispatch: plan.dispatch,
        operation: GenerationOperation::Refresh {
            provider_id: plan.provider_id.clone(),
        },
        input: GenerationInput {
            endpoint: plan.endpoint_root.clone(),
            model: plan.model.clone(),
            prompt: plan.prompt.clone(),
            size: "1280x720".to_owned(),
            seconds: Some(4),
            purpose: GenerationPurpose::Video,
        },
        key: plan.key.clone(),
    }
}

fn transport_purpose(purpose: Purpose) -> GenerationPurpose {
    match purpose {
        Purpose::Image => GenerationPurpose::Image,
        Purpose::Video => GenerationPurpose::Video,
    }
}

fn completion(
    request: &SpawnRequest,
    outcome: Result<transport::GenerationResponse, transport::GenerationTransportError>,
    not_started: bool,
    accepted_video_state: Option<String>,
) -> GenerationCompletion {
    GenerationCompletion {
        task_id: request.task_id.clone(),
        dispatch: request.dispatch,
        outcome,
        not_started,
        accepted_video_state,
    }
}

/// 单次出站的完整执行链：预检 → 传输 → 视频完成后同源 content。
/// 由 spawn_operation 在 Tauri runtime 中调用；测试经同一入口驱动生产路径。
pub(crate) async fn execute_outbound(
    workbench: std::sync::Arc<crate::workbench::WorkbenchState>,
    request: SpawnRequest,
) -> GenerationCompletion {
    let submit = matches!(request.operation, GenerationOperation::Submit);
    if !workbench.generation_preflight(&request.task_id, request.dispatch, submit) {
        return completion(
            &request,
            Err(transport::GenerationTransportError::InvalidInput),
            true,
            None,
        );
    }
    let mut outcome =
        transport::request(request.operation.clone(), &request.input, &request.key).await;
    // 刷新取得 completed：级联前在同一同步边界内复验取消/撤权，
    // 已受理的 provider id 作为阶段证据随回执交回，不再向失效来源发起新出站。
    let mut accepted_video_state = None;
    if let Ok(transport::GenerationResponse::VideoState {
        state: VideoState::Completed,
        provider_id,
    }) = &outcome
    {
        accepted_video_state = Some(provider_id.clone());
        if workbench.generation_content_admitted(&request.task_id, request.dispatch) {
            outcome = transport::request(
                GenerationOperation::Content {
                    provider_id: provider_id.clone(),
                },
                &request.input,
                &request.key,
            )
            .await;
        }
    }
    completion(&request, outcome, false, accepted_video_state)
}

pub(crate) fn spawn_operation(
    workbench: std::sync::Arc<crate::workbench::WorkbenchState>,
    request: SpawnRequest,
    events: SyncSender<GenerationCompletion>,
) {
    let fallback = completion(
        &request,
        Err(transport::GenerationTransportError::InvalidInput),
        true,
        None,
    );
    let task_events = events.clone();
    let execute = move || {
        tauri::async_runtime::spawn(async move {
            let completion = execute_outbound(workbench, request).await;
            let _ = task_events.send(completion);
        })
    };
    // 运行时未就绪时 spawn 会 panic；线程未启动可证明 not_sent。
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(execute)).is_err() {
        let _ = events.send(fallback);
    }
}

/// 与传输一致的确定性 base64 编码，仅用于结果 dataUrl。
pub(crate) fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let a = chunk[0] as u32;
        let b = chunk.get(1).copied().unwrap_or(0) as u32;
        let d = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (a << 16) | (b << 8) | d;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_transport_decoding_expectations() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"\x89PNG\r\n\x1a\n"), "iVBORw0KGgo=");
    }

    #[test]
    fn spawn_requests_never_leak_keys_or_prompts_in_debug() {
        let plan = SubmitPlan {
            task_id: "gtask-1".into(),
            dispatch: 1,
            purpose: Purpose::Image,
            endpoint_root: "http://127.0.0.1:9/v1".into(),
            model: "synthetic-model".into(),
            key: "synthetic-key".into(),
        };
        let request = submit_request(&plan, "synthetic-private-prompt", "1024x1024", None);
        let debug = format!("{request:?}");
        assert!(!debug.contains("synthetic-key"));
        assert!(!debug.contains("synthetic-private-prompt"));
        assert!(debug.contains("gtask-1"));
    }
}
