//! Single-request, host-authorized assistant HTTP transport.
use serde_json::{Value, json};
use std::{collections::HashSet, fmt, time::Duration};

const REQUEST_LIMIT: usize = 1024 * 1024;
const RESPONSE_LIMIT: usize = 512 * 1024;
const ARGUMENT_LIMIT: usize = 256 * 1024;

/// Input from a trusted host; this does not convey authorization.
#[derive(Clone)]
pub struct AssistantInput {
    pub endpoint: String,
    pub model: String,
    pub messages: Vec<AssistantMessage>,
    pub tools: Vec<ToolDefinition>,
}
/// Supported graph tools, not executable capabilities.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ToolName {
    ReadGraph,
    ListNodeTypes,
    ValidatePatch,
    EditGraph,
}
impl ToolName {
    fn as_str(self) -> &'static str {
        match self {
            Self::ReadGraph => "read_graph",
            Self::ListNodeTypes => "list_node_types",
            Self::ValidatePatch => "validate_patch",
            Self::EditGraph => "edit_graph",
        }
    }
    fn parse(name: &str) -> Option<Self> {
        match name {
            "read_graph" => Some(Self::ReadGraph),
            "list_node_types" => Some(Self::ListNodeTypes),
            "validate_patch" => Some(Self::ValidatePatch),
            "edit_graph" => Some(Self::EditGraph),
            _ => None,
        }
    }
}
/// A host-provided function schema.
#[derive(Clone, PartialEq)]
pub struct ToolDefinition {
    pub name: ToolName,
    pub parameters: Value,
}
/// A typed model proposal; arguments must be a JSON object.
#[derive(Clone, PartialEq)]
pub struct ModelToolCall {
    pub id: String,
    pub name: ToolName,
    pub arguments: Value,
}
/// Closed message subset; tool results must resolve preceding calls.
#[derive(Clone, PartialEq)]
pub enum AssistantMessage {
    System {
        content: String,
    },
    User {
        content: String,
    },
    Assistant {
        content: Option<String>,
        tool_calls: Vec<ModelToolCall>,
    },
    Tool {
        tool_call_id: String,
        content: String,
    },
}
/// Parsed proposal; the host must reauthorize and validate every tool call.
#[derive(Clone, PartialEq)]
pub struct AssistantResponse {
    pub content: Option<String>,
    pub tool_calls: Vec<ModelToolCall>,
}
macro_rules! redacted_debug {
    ($($name:ty),+ $(,)?) => { $(impl fmt::Debug for $name {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str(concat!(stringify!($name), " [redacted]")) }
    })+ };
}
redacted_debug!(
    AssistantInput,
    ToolDefinition,
    ModelToolCall,
    AssistantMessage,
    AssistantResponse
);
/// Failure classification without provider details.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AssistantError {
    /// Local validation failed before sending.
    InvalidInput,
    /// Provider returned HTTP 4xx.
    Rejected,
    /// Delivery or response is unknown; do not automatically retry.
    Unknown,
    /// An HTTP response was observed but its body could not be accepted; the
    /// business outcome is still unknown and the request must never be retried.
    MalformedResponse,
}
fn valid_call(call: &ModelToolCall) -> bool {
    !call.id.trim().is_empty()
        && call.id.len() <= 128
        && !call.id.chars().any(char::is_control)
        && call.arguments.is_object()
        && serde_json::to_vec(&call.arguments).is_ok_and(|bytes| bytes.len() <= ARGUMENT_LIMIT)
}
fn call_json(call: &ModelToolCall) -> Value {
    json!({"id":call.id,"type":"function","function":{"name":call.name.as_str(),"arguments":call.arguments.to_string()}})
}
fn body(input: &AssistantInput, key: &str) -> Result<Vec<u8>, AssistantError> {
    if key.trim().is_empty()
        || key.chars().any(char::is_control)
        || input.model.trim().is_empty()
        || input.model.chars().count() > 256
        || input.model.chars().any(char::is_control)
        || input.messages.is_empty()
        || input.messages.len() > 32
        || input.tools.len() > 4
    {
        return Err(AssistantError::InvalidInput);
    }
    let mut names = HashSet::new();
    let mut tools = Vec::new();
    for tool in &input.tools {
        if !names.insert(tool.name) || !tool.parameters.is_object() {
            return Err(AssistantError::InvalidInput);
        }
        tools.push(json!({"type":"function","function":{"name":tool.name.as_str(),"parameters":tool.parameters}}));
    }
    let mut pending = HashSet::new();
    let mut ids = HashSet::new();
    let mut messages = Vec::new();
    for message in &input.messages {
        let value = match message {
            AssistantMessage::System { content } if pending.is_empty() => {
                json!({"role":"system","content":content})
            }
            AssistantMessage::User { content } if pending.is_empty() => {
                json!({"role":"user","content":content})
            }
            AssistantMessage::Assistant {
                content,
                tool_calls,
            } if pending.is_empty() => {
                if tool_calls.len() > 4 || (content.is_none() && tool_calls.is_empty()) {
                    return Err(AssistantError::InvalidInput);
                }
                for call in tool_calls {
                    if !valid_call(call)
                        || !names.contains(&call.name)
                        || !ids.insert(call.id.clone())
                    {
                        return Err(AssistantError::InvalidInput);
                    }
                    pending.insert(call.id.clone());
                }
                let mut value = json!({"role":"assistant","content":content});
                if !tool_calls.is_empty() {
                    value["tool_calls"] = Value::Array(tool_calls.iter().map(call_json).collect());
                }
                value
            }
            AssistantMessage::Tool {
                tool_call_id,
                content,
            } if pending.remove(tool_call_id) => {
                json!({"role":"tool","tool_call_id":tool_call_id,"content":content})
            }
            _ => return Err(AssistantError::InvalidInput),
        };
        messages.push(value);
    }
    if !pending.is_empty() {
        return Err(AssistantError::InvalidInput);
    }
    let bytes = serde_json::to_vec(&json!({"model":input.model,"messages":messages,"tools":tools,"tool_choice":"auto","parallel_tool_calls":false,"stream":false,"max_tokens":2048})).map_err(|_| AssistantError::InvalidInput)?;
    if bytes.len() > REQUEST_LIMIT {
        return Err(AssistantError::InvalidInput);
    }
    Ok(bytes)
}
fn parse_response(
    bytes: &[u8],
    tools: &[ToolDefinition],
) -> Result<AssistantResponse, AssistantError> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| AssistantError::Unknown)?;
    let choices = value
        .get("choices")
        .and_then(Value::as_array)
        .filter(|v| v.len() == 1)
        .ok_or(AssistantError::Unknown)?;
    let choice = &choices[0];
    let message = choice
        .get("message")
        .filter(|v| v.is_object())
        .ok_or(AssistantError::Unknown)?;
    if message.get("role").and_then(Value::as_str) != Some("assistant") {
        return Err(AssistantError::Unknown);
    }
    let content = match message.get("content") {
        Some(Value::String(text)) if text.chars().count() <= 8000 => Some(text.clone()),
        Some(Value::Null) | None => None,
        _ => return Err(AssistantError::Unknown),
    };
    let calls = match message.get("tool_calls") {
        None | Some(Value::Null) => &[][..],
        Some(Value::Array(calls)) if calls.len() <= 4 => calls.as_slice(),
        _ => return Err(AssistantError::Unknown),
    };
    let mut ids = HashSet::new();
    let mut parsed = Vec::new();
    for call in calls {
        if call.get("type").and_then(Value::as_str) != Some("function") {
            return Err(AssistantError::Unknown);
        }
        let function = call.get("function").ok_or(AssistantError::Unknown)?;
        let name = function
            .get("name")
            .and_then(Value::as_str)
            .and_then(ToolName::parse)
            .filter(|name| tools.iter().any(|tool| tool.name == *name))
            .ok_or(AssistantError::Unknown)?;
        let raw = function
            .get("arguments")
            .and_then(Value::as_str)
            .filter(|s| s.len() <= ARGUMENT_LIMIT)
            .ok_or(AssistantError::Unknown)?;
        let call = ModelToolCall {
            id: call
                .get("id")
                .and_then(Value::as_str)
                .ok_or(AssistantError::Unknown)?
                .to_owned(),
            name,
            arguments: serde_json::from_str(raw).map_err(|_| AssistantError::Unknown)?,
        };
        if !valid_call(&call) || !ids.insert(call.id.clone()) {
            return Err(AssistantError::Unknown);
        }
        parsed.push(call);
    }
    let finish = choice.get("finish_reason").and_then(Value::as_str);
    if (parsed.is_empty()
        && (finish != Some("stop") || content.as_deref().is_none_or(|text| text.trim().is_empty())))
        || (!parsed.is_empty() && finish != Some("tool_calls"))
    {
        return Err(AssistantError::Unknown);
    }
    Ok(AssistantResponse {
        content,
        tool_calls: parsed,
    })
}
/// Sends one request. The host owns authorization, cancellation and retry decisions.
pub async fn request(
    input: &AssistantInput,
    key: &str,
) -> Result<AssistantResponse, AssistantError> {
    let bytes = body(input, key)?;
    let root = crate::generation::normalize_api_root(&input.endpoint)
        .map_err(|_| AssistantError::InvalidInput)?;
    let url = reqwest::Url::parse(&format!("{root}/chat/completions"))
        .map_err(|_| AssistantError::InvalidInput)?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|_| AssistantError::InvalidInput)?;
    let request = client
        .post(url)
        .bearer_auth(key)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(bytes)
        .build()
        .map_err(|_| AssistantError::InvalidInput)?;
    let mut response = client
        .execute(request)
        .await
        .map_err(|_| AssistantError::Unknown)?;
    if response.status().is_client_error() {
        return Err(AssistantError::Rejected);
    }
    if !response.status().is_success() {
        return Err(AssistantError::Unknown);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| AssistantError::MalformedResponse)?
    {
        if bytes
            .len()
            .checked_add(chunk.len())
            .is_none_or(|len| len > RESPONSE_LIMIT)
        {
            // The status line and headers already arrived: the delivery evidence is
            // "response received", but the body is unusable.
            return Err(AssistantError::MalformedResponse);
        }
        bytes.extend_from_slice(&chunk);
    }
    parse_response(&bytes, &input.tools).map_err(|_| AssistantError::MalformedResponse)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
    };

    fn input(endpoint: String) -> AssistantInput {
        AssistantInput {
            endpoint,
            model: "model-secret".into(),
            messages: vec![AssistantMessage::User {
                content: "body-secret".into(),
            }],
            tools: [
                ToolName::ReadGraph,
                ToolName::ListNodeTypes,
                ToolName::ValidatePatch,
                ToolName::EditGraph,
            ]
            .into_iter()
            .map(|name| ToolDefinition {
                name,
                parameters: json!({"type":"object"}),
            })
            .collect(),
        }
    }
    fn run(input: &AssistantInput, key: &str) -> Result<AssistantResponse, AssistantError> {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(request(input, key))
    }
    fn server(response: Option<String>) -> (String, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut buf = [0; 8192];
            loop {
                let count = stream.read(&mut buf).unwrap();
                if count == 0 {
                    break;
                }
                bytes.extend_from_slice(&buf[..count]);
                if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&bytes[..end]);
                    let len: usize = headers
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length: ")
                                .and_then(|v| v.parse().ok())
                        })
                        .unwrap();
                    if bytes.len() >= end + 4 + len {
                        break;
                    }
                }
            }
            if let Some(response) = response {
                stream.write_all(response.as_bytes()).unwrap();
            }
            String::from_utf8(bytes).unwrap()
        });
        (endpoint, handle)
    }
    fn http(status: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }
    fn reply(message: Value, finish: &str) -> String {
        json!({"choices":[{"message":message,"finish_reason":finish}]}).to_string()
    }
    #[test]
    fn text_and_fixed_request() {
        let (endpoint, server) = server(Some(http(
            "200 OK",
            &reply(json!({"role":"assistant","content":"hello"}), "stop"),
        )));
        let input = input(endpoint);
        assert_eq!(
            run(&input, "key-secret").unwrap().content.as_deref(),
            Some("hello")
        );
        let wire = server.join().unwrap();
        assert!(wire.starts_with("POST /v1/chat/completions HTTP/1.1\r\n"));
        assert!(
            wire.to_lowercase()
                .contains("authorization: bearer key-secret")
        );
        let body: Value = serde_json::from_str(wire.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(
            body,
            json!({"model":"model-secret","messages":[{"role":"user","content":"body-secret"}],"tools":input.tools.iter().map(|tool| json!({"type":"function","function":{"name":tool.name.as_str(),"parameters":tool.parameters}})).collect::<Vec<_>>(),"tool_choice":"auto","parallel_tool_calls":false,"stream":false,"max_tokens":2048})
        );
        assert!(!format!("{input:?}").contains("secret"));
    }
    #[test]
    fn four_calls_and_results_round_trip() {
        let names = [
            "read_graph",
            "list_node_types",
            "validate_patch",
            "edit_graph",
        ];
        let calls: Vec<_> = names.iter().enumerate().map(|(index, name)| json!({"id":format!("call{index}"),"type":"function","function":{"name":name,"arguments":json!({"x":1}).to_string()}})).collect();
        let (endpoint, server) = server(Some(http(
            "200 OK",
            &reply(
                json!({"role":"assistant","content":null,"tool_calls":calls}),
                "tool_calls",
            ),
        )));
        let mut input = input(endpoint);
        let response = run(&input, "key").unwrap();
        server.join().unwrap();
        assert_eq!(response.tool_calls.len(), 4);
        input.messages.push(AssistantMessage::Assistant {
            content: None,
            tool_calls: response.tool_calls.clone(),
        });
        for call in &response.tool_calls {
            input.messages.push(AssistantMessage::Tool {
                tool_call_id: call.id.clone(),
                content: "result".into(),
            });
        }
        let (endpoint, server) = self::server(Some(http(
            "200 OK",
            &reply(json!({"role":"assistant","content":"done"}), "stop"),
        )));
        input.endpoint = endpoint;
        run(&input, "key").unwrap();
        let wire = server.join().unwrap();
        let value: Value = serde_json::from_str(wire.split_once("\r\n\r\n").unwrap().1).unwrap();
        for (index, _) in names.iter().enumerate() {
            assert_eq!(
                value["messages"][index + 2]["tool_call_id"],
                format!("call{index}")
            );
        }
    }
    #[test]
    fn failures_and_budgets() {
        for (status, body, expected) in [
            (
                "400 Bad Request",
                "secret".to_owned(),
                AssistantError::Rejected,
            ),
            ("500 Error", "secret".to_owned(), AssistantError::Unknown),
            (
                "200 OK",
                "bad".to_owned(),
                AssistantError::MalformedResponse,
            ),
            (
                "200 OK",
                "x".repeat(RESPONSE_LIMIT + 1),
                AssistantError::MalformedResponse,
            ),
        ] {
            let (endpoint, server) = server(Some(http(status, &body)));
            assert_eq!(run(&input(endpoint), "key"), Err(expected));
            server.join().unwrap();
        }
        let (endpoint, server) = server(None);
        assert_eq!(run(&input(endpoint), "key"), Err(AssistantError::Unknown));
        server.join().unwrap();
        for call in [
            json!({"id":"x","type":"function","function":{"name":"unknown","arguments":"{}"}}),
            json!({"id":"x","type":"function","function":{"name":"read_graph","arguments":"[]"}}),
        ] {
            let (endpoint, server) = self::server(Some(http(
                "200 OK",
                &reply(
                    json!({"role":"assistant","tool_calls":[call]}),
                    "tool_calls",
                ),
            )));
            assert_eq!(
                run(&input(endpoint), "key"),
                Err(AssistantError::MalformedResponse)
            );
            server.join().unwrap();
        }
        let call =
            json!({"id":"x","type":"function","function":{"name":"read_graph","arguments":"{}"}});
        let (endpoint, server) = self::server(Some(http(
            "200 OK",
            &reply(
                json!({"role":"assistant","tool_calls":[call,call]}),
                "tool_calls",
            ),
        )));
        assert_eq!(
            run(&input(endpoint), "key"),
            Err(AssistantError::MalformedResponse)
        );
        server.join().unwrap();
    }
    #[test]
    fn unusable_body_is_distinct_from_missing_response() {
        // 已收到 HTTP 响应但正文坏包：可与“根本没收到响应”区分，业务结果仍未知。
        let (endpoint, server) = server(Some(http("200 OK", "{not-json")));
        assert_eq!(
            run(&input(endpoint), "key"),
            Err(AssistantError::MalformedResponse)
        );
        server.join().unwrap();
        // 连接在响应前关闭：没有任何响应证据，仍是 Unknown。
        let (endpoint, server) = self::server(None);
        assert_eq!(run(&input(endpoint), "key"), Err(AssistantError::Unknown));
        server.join().unwrap();
    }

    #[test]
    fn invalid_input_never_connects() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let mut input = input(format!("http://{}/v1", listener.local_addr().unwrap()));
        assert_eq!(run(&input, ""), Err(AssistantError::InvalidInput));
        input.messages.push(AssistantMessage::Tool {
            tool_call_id: "missing".into(),
            content: "x".into(),
        });
        assert_eq!(run(&input, "key"), Err(AssistantError::InvalidInput));
        input.messages.pop();
        input.endpoint = "http://example.com/v1".into();
        assert_eq!(run(&input, "key"), Err(AssistantError::InvalidInput));
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    #[test]
    fn pending_calls_and_sensitive_debug_are_closed() {
        let mut input = input("http://127.0.0.1:9/v1".into());
        let call = ModelToolCall {
            id: "secret-id".into(),
            name: ToolName::ReadGraph,
            arguments: json!({"secret":"value"}),
        };
        input.messages.push(AssistantMessage::Assistant {
            content: None,
            tool_calls: vec![call.clone()],
        });
        assert_eq!(body(&input, "key"), Err(AssistantError::InvalidInput));
        input.messages.push(AssistantMessage::User {
            content: "secret".into(),
        });
        assert_eq!(body(&input, "key"), Err(AssistantError::InvalidInput));
        input.messages.pop();
        input.messages.push(AssistantMessage::Tool {
            tool_call_id: "secret-id".into(),
            content: "secret-result".into(),
        });
        assert!(body(&input, "key").is_ok());
        input.messages.push(AssistantMessage::Tool {
            tool_call_id: "secret-id".into(),
            content: "secret-result".into(),
        });
        assert_eq!(body(&input, "key"), Err(AssistantError::InvalidInput));
        let response = AssistantResponse {
            content: Some("secret-response".into()),
            tool_calls: vec![call.clone()],
        };
        for text in [
            format!("{call:?}"),
            format!("{response:?}"),
            format!("{:?}", input.messages),
            format!("{:?}", input.tools),
        ] {
            assert!(!text.contains("secret"));
        }
    }

    #[test]
    fn review_rejects_unusable_and_oversized_model_fields() {
        let definitions = input("http://127.0.0.1:9/v1".into());
        for content in ["".to_owned(), " \n\t".to_owned(), "x".repeat(8001)] {
            let response = reply(json!({"role":"assistant","content":content}), "stop");
            assert_eq!(
                parse_response(response.as_bytes(), &definitions.tools),
                Err(AssistantError::Unknown)
            );
        }
        for (id, arguments) in [
            ("call".to_owned(), "{".to_owned()),
            ("x".repeat(129), "{}".to_owned()),
            (
                "call".to_owned(),
                json!({"text":"x".repeat(ARGUMENT_LIMIT)}).to_string(),
            ),
        ] {
            let response = reply(
                json!({"role":"assistant","tool_calls":[{"id":id,"type":"function","function":{"name":"read_graph","arguments":arguments}}]}),
                "tool_calls",
            );
            assert_eq!(
                parse_response(response.as_bytes(), &definitions.tools),
                Err(AssistantError::Unknown)
            );
        }
        let mut oversized = definitions;
        oversized.model = "x".repeat(257);
        assert_eq!(
            body(&oversized, "synthetic-key"),
            Err(AssistantError::InvalidInput)
        );
    }

    #[test]
    fn review_redirect_never_sends_to_the_location_target() {
        let destination = TcpListener::bind("127.0.0.1:0").unwrap();
        destination.set_nonblocking(true).unwrap();
        let response = format!(
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{}/stolen\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            destination.local_addr().unwrap()
        );
        let (endpoint, server) = server(Some(response));
        assert_eq!(
            run(&input(endpoint), "synthetic-key"),
            Err(AssistantError::Unknown)
        );
        server.join().unwrap();
        assert_eq!(
            destination.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    #[test]
    fn review_unknown_post_is_never_retried() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
        let observer = listener.try_clone().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut buffer = [0; 4096];
            loop {
                let count = stream.read(&mut buffer).unwrap();
                assert_ne!(count, 0);
                request.extend_from_slice(&buffer[..count]);
                if let Some(end) = request.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
                    let length: usize = String::from_utf8_lossy(&request[..end])
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length: ")
                                .and_then(|value| value.parse().ok())
                        })
                        .unwrap();
                    if request.len() >= end + 4 + length {
                        break;
                    }
                }
            }
            stream
                .write_all(http("503 Service Unavailable", "synthetic-error").as_bytes())
                .unwrap();
        });
        assert_eq!(
            run(&input(endpoint), "synthetic-key"),
            Err(AssistantError::Unknown)
        );
        server.join().unwrap();
        observer.set_nonblocking(true).unwrap();
        assert_eq!(
            observer.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }
}
