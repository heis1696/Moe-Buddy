//! 连接用途绑定在应用层的端到端行为：解析后的地址、模型与参数进入同一份
//! 请求，历史内联端点原样保留。全部使用合成配置，不访问网络。

use std::collections::BTreeMap;

use moe_agent_runtime::{EventRole, ExtensionValue, ExternalInput, ModelFailure, ModelOutcome};
use moe_chat_app::{
    Action, ChatApplication, ChatStatus, ChatUsageSettings, ExecutionDisposition, PanelKind,
};

fn parameters(entries: &[(&str, ExtensionValue)]) -> BTreeMap<String, ExtensionValue> {
    entries
        .iter()
        .map(|(name, value)| ((*name).to_owned(), value.clone()))
        .collect()
}

/// 请求携带的会话历史：角色与完整正文，按原顺序。
fn conversation(input: &ExternalInput) -> Vec<(EventRole, String)> {
    input
        .conversation()
        .iter()
        .map(|event| (event.role(), event.body().to_owned()))
        .collect()
}

fn connection_usage(connection_id: &str, allow_transmission: bool) -> ChatUsageSettings {
    ChatUsageSettings {
        connection_id: Some(connection_id.to_owned()),
        preset_id: connection_id.to_owned(),
        label: String::from("Synthetic connection"),
        protocol: String::from("openai-compatible"),
        endpoint: String::from("https://api.example.com/chat/completions"),
        model: String::from("deepseek-flash"),
        parameters: parameters(&[
            ("temperature", ExtensionValue::Number(0.3)),
            ("max_tokens", ExtensionValue::Integer(512)),
        ]),
        persona: String::from(
            "离线验收人设：本机离线验收伙伴；回答必须标明离线验收，不冒充真实模型。",
        ),
        allow_transmission,
    }
}

fn reply(text: &str) -> ModelOutcome {
    ModelOutcome::Text {
        text: text.into(),
        presentation: Vec::new(),
    }
}

#[test]
fn connection_usage_binding_carries_the_resolved_address_model_and_parameters() {
    let mut app = ChatApplication::new(301).unwrap();
    app.dispatch(Action::Open(PanelKind::Chat), 0).unwrap();
    app.dispatch(Action::Open(PanelKind::Presets), 0).unwrap();
    assert!(app.chat_usage_settings().is_none());

    let usage = connection_usage("conn-synthetic", true);
    app.configure_usage_binding(&usage, 2, 1).unwrap();
    let snapshot = app.snapshot();
    assert_eq!(snapshot.mode, "online");
    assert_eq!(snapshot.active_preset, "conn-synthetic");
    assert!(snapshot.external_transmission_allowed);
    assert_eq!(snapshot.presets.len(), 1);
    assert_eq!(snapshot.presets[0].label, "Synthetic connection");
    assert_eq!(snapshot.presets[0].provider, "openai-compatible");
    assert_eq!(
        snapshot.presets[0].endpoint,
        "https://api.example.com/chat/completions"
    );
    assert_eq!(snapshot.presets[0].model, "deepseek-flash");
    let effective = app.chat_usage_settings().expect("usage is configured");
    assert_eq!(effective.connection_id.as_deref(), Some("conn-synthetic"));
    assert_eq!(effective.parameters.len(), 2);
    assert!(effective.allow_transmission);

    app.dispatch(Action::SetDraft("synthetic question".into()), 1)
        .unwrap();
    app.dispatch(Action::Send, 2).unwrap();
    let request = app.take_external_request().expect("prepared request");
    assert_eq!(request.connection_id(), Some("conn-synthetic"));
    let (input, ticket) = request.into_parts();
    assert_eq!(input.endpoint(), "https://api.example.com/chat/completions");
    assert_eq!(input.model(), "deepseek-flash");
    assert_eq!(
        input.parameters().get("temperature"),
        Some(&ExtensionValue::Number(0.3))
    );
    assert_eq!(
        input.parameters().get("max_tokens"),
        Some(&ExtensionValue::Integer(512))
    );
    app.complete_external(ticket, reply("synthetic reply"), 3)
        .unwrap();
    assert_eq!(app.snapshot().chat.messages.len(), 2);
}

#[test]
fn second_round_carries_the_first_user_message_and_reply_on_the_same_usage() {
    let mut app = ChatApplication::new(305).unwrap();
    app.dispatch(Action::Open(PanelKind::Chat), 0).unwrap();
    let usage = connection_usage("conn-synthetic", true);
    app.configure_usage_binding(&usage, 2, 1).unwrap();

    app.dispatch(Action::SetDraft("first question".into()), 1)
        .unwrap();
    app.dispatch(Action::Send, 2).unwrap();
    let request = app.take_external_request().expect("prepared request");
    let (input, ticket) = request.into_parts();
    assert_eq!(
        conversation(&input),
        vec![(EventRole::User, "first question".to_owned())]
    );
    app.complete_external(ticket, reply("first reply"), 3)
        .unwrap();

    // 第二轮：第一轮的用户消息与回复按原角色、原正文进入请求，连接、模型与参数不变。
    app.dispatch(Action::SetDraft("second question".into()), 4)
        .unwrap();
    app.dispatch(Action::Send, 5).unwrap();
    let request = app.take_external_request().expect("prepared request");
    assert_eq!(request.connection_id(), Some("conn-synthetic"));
    let (input, ticket) = request.into_parts();
    assert_eq!(
        conversation(&input),
        vec![
            (EventRole::User, "first question".to_owned()),
            (EventRole::Assistant, "first reply".to_owned()),
            (EventRole::User, "second question".to_owned()),
        ]
    );
    assert_eq!(input.endpoint(), "https://api.example.com/chat/completions");
    assert_eq!(input.model(), "deepseek-flash");
    assert_eq!(input.parameters(), &usage.parameters);
    app.complete_external(ticket, reply("second reply"), 6)
        .unwrap();
    let snapshot = app.snapshot();
    assert_eq!(snapshot.chat.messages.len(), 4);
    assert_eq!(snapshot.chat.messages[3].text, "second reply");
}

#[test]
fn a_definite_failure_settles_once_and_leaves_the_session_resendable() {
    let mut app = ChatApplication::new(306).unwrap();
    app.dispatch(Action::Open(PanelKind::Chat), 0).unwrap();
    let usage = connection_usage("conn-synthetic", true);
    app.configure_usage_binding(&usage, 2, 1).unwrap();

    // 错误 Key 或错误模型由传输报告为确定失败：会话停在失败态，不进入未知态。
    app.dispatch(Action::SetDraft("synthetic question".into()), 1)
        .unwrap();
    app.dispatch(Action::Send, 2).unwrap();
    let request = app.take_external_request().expect("prepared request");
    let (input, ticket) = request.into_parts();
    assert_eq!(input.model(), "deepseek-flash");
    let duplicate = ticket.clone();
    app.complete_external(ticket, ModelOutcome::Failed(ModelFailure::Unavailable), 3)
        .unwrap();
    let snapshot = app.snapshot();
    assert_eq!(snapshot.chat.status, ChatStatus::Failed);
    assert_eq!(snapshot.chat.failure.as_deref(), Some("send_failed"));
    assert!(!snapshot.session_isolation_allowed);

    // 同一张票据不能再次交付，也不会把失败改写成未知。
    let rejected = app
        .complete_external(duplicate, ModelOutcome::Unknown, 4)
        .expect_err("duplicate callback is rejected");
    assert_eq!(rejected.public_code(), "no_request");
    assert_eq!(
        rejected.execution_disposition(),
        ExecutionDisposition::NotExecuted
    );
    assert_eq!(app.snapshot().chat.status, ChatStatus::Failed);

    // 失败不锁死会话：用户改正后显式重发才产生新请求，失败轮次不伪造回复。
    app.dispatch(Action::SetDraft("synthetic question".into()), 5)
        .unwrap();
    app.dispatch(Action::Send, 6).unwrap();
    let request = app
        .take_external_request()
        .expect("a failed session accepts an explicit new send");
    let (input, ticket) = request.into_parts();
    assert!(
        conversation(&input)
            .iter()
            .all(|(role, _)| *role == EventRole::User)
    );
    app.complete_external(ticket, reply("synthetic reply"), 7)
        .unwrap();
    assert_eq!(app.snapshot().chat.status, ChatStatus::Ready);
}

#[test]
fn rebinding_without_consent_keeps_the_usage_but_denies_transmission() {
    let mut app = ChatApplication::new(302).unwrap();
    app.dispatch(Action::Open(PanelKind::Chat), 0).unwrap();
    app.dispatch(Action::Open(PanelKind::Presets), 0).unwrap();
    app.configure_usage_binding(&connection_usage("conn-synthetic", true), 2, 1)
        .unwrap();
    let mut changed = connection_usage("conn-synthetic", false);
    changed.model = String::from("deepseek-pro");
    app.configure_usage_binding(&changed, 3, 1).unwrap();
    let snapshot = app.snapshot();
    assert!(!snapshot.external_transmission_allowed);
    assert_eq!(snapshot.presets[0].model, "deepseek-pro");
    assert!(!app.chat_usage_settings().unwrap().allow_transmission);

    app.dispatch(Action::SetDraft("synthetic question".into()), 1)
        .unwrap();
    let denied = app.dispatch(Action::Send, 2).unwrap_err();
    assert_eq!(denied.public_code(), "transmission_denied");
    assert_eq!(
        denied.execution_disposition(),
        ExecutionDisposition::NotExecuted
    );
    assert!(app.take_external_request().is_none());
}

#[test]
fn legacy_inline_binding_keeps_its_complete_endpoint_and_reports_no_connection() {
    let mut app = ChatApplication::new(303).unwrap();
    app.dispatch(Action::Open(PanelKind::Chat), 0).unwrap();
    let legacy = "http://127.0.0.1:9/v1/chat/completions";
    app.configure_model_binding(
        &moe_chat_app::ModelSettings {
            endpoint: legacy.into(),
            model: String::from("legacy-model"),
            persona: String::from(
                "离线验收人设：本机离线验收伙伴；回答必须标明离线验收，不冒充真实模型。",
            ),
            allow_transmission: true,
        },
        2,
        1,
        "legacy-preset",
    )
    .unwrap();
    let effective = app.chat_usage_settings().expect("usage is configured");
    assert_eq!(effective.connection_id, None);
    assert_eq!(effective.preset_id, "legacy-preset");
    assert_eq!(effective.endpoint, legacy);

    app.dispatch(Action::SetDraft("synthetic question".into()), 1)
        .unwrap();
    app.dispatch(Action::Send, 2).unwrap();
    let request = app.take_external_request().expect("prepared request");
    assert_eq!(request.connection_id(), None);
    let (input, _ticket) = request.into_parts();
    // 历史完整端点原样进入请求，不被追加聊天路径。
    assert_eq!(input.endpoint(), legacy);
    assert_eq!(input.model(), "legacy-model");
    assert!(input.parameters().is_empty());
}

#[test]
fn usage_binding_rejects_stale_versions_and_unsupported_parameters_before_any_change() {
    let mut app = ChatApplication::new(304).unwrap();
    app.dispatch(Action::Open(PanelKind::Chat), 0).unwrap();
    let usage = connection_usage("conn-synthetic", true);
    let stale = app
        .configure_usage_binding(&usage, 1, 1)
        .expect_err("model revision must advance");
    assert_eq!(stale.public_code(), "stale_buddy_configuration");
    assert_eq!(
        stale.execution_disposition(),
        ExecutionDisposition::NotExecuted
    );
    let mut unsupported = usage.clone();
    unsupported.parameters = parameters(&[("stream", ExtensionValue::Boolean(true))]);
    let rejected = app
        .configure_usage_binding(&unsupported, 2, 1)
        .expect_err("unsupported parameters never bind");
    assert_eq!(rejected.public_code(), "gateway_rejected");
    assert_eq!(
        rejected.execution_disposition(),
        ExecutionDisposition::NotExecuted
    );
    assert_eq!(app.snapshot().mode, "offline");
    assert!(app.chat_usage_settings().is_none());

    app.configure_usage_binding(&usage, 2, 1).unwrap();
    app.dispatch(Action::SetDraft("synthetic question".into()), 1)
        .unwrap();
    app.dispatch(Action::Send, 2).unwrap();
    let mut next = usage.clone();
    next.model = String::from("other-model");
    let pending = app
        .configure_usage_binding(&next, 3, 1)
        .expect_err("in-flight request blocks rebinding");
    assert_eq!(pending.public_code(), "request_pending");
    assert_eq!(app.chat_usage_settings().unwrap().model, "deepseek-flash");
}
