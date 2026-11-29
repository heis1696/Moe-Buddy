//! Host-only connection probe: one status-code check per accepted test, with no
//! persona, memory, session history, retries or response-body reads.
use std::collections::BTreeMap;
use std::sync::mpsc::{Receiver, channel};
use std::time::{Duration, Instant};

use moe_agent_runtime::ExtensionValue;
use serde_json::{Value, json};

/// One accepted connection-test target. `endpoint` is already the complete
/// resolved chat request path; `credential` is the connection's current
/// process-only key (`None` or empty sends without `Authorization`). A `None`
/// model only probes the connection itself and never sends a `model` field.
pub struct ProbeTarget {
    /// 已解析的完整聊天请求路径；探测原样发送，不再追加路径。
    pub endpoint: String,
    /// 连接本次进程可用的凭据；`None` 或空串时不带 Authorization。
    pub credential: Option<String>,
    /// 用途模型；`None` 表示只探测连接本身，请求体不含 `model` 键。
    pub model: Option<String>,
    /// 用途参数；仅在 `model` 为 `Some` 时进入请求体。
    pub parameters: BTreeMap<String, ExtensionValue>,
}

/// 终态判定：宿主据此写出快照状态与固定安全文案。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProbeVerdict {
    /// 2xx：服务可达并接受了探测。
    Passed,
    /// 401/403：服务明确拒绝凭据。
    Unauthorized,
    /// 其余 4xx 与所有 3xx：服务可达但拒绝了请求（含要求重定向）。
    Rejected,
    /// 5xx：服务端出错。
    ServerError,
    /// 发送失败、超时、策略不满足或线程无法启动；`http_status` 为 `None`。
    Unreachable,
}

/// 一次探测的终态回执。只携带状态码与耗时；响应正文永不进入返回值。
pub struct ProbeReply {
    pub verdict: ProbeVerdict,
    /// 收到的 HTTP 状态码；没有收到响应时为 `None`。
    pub http_status: Option<u16>,
    /// 线程内围绕请求计得的耗时（毫秒）。
    pub elapsed_ms: u64,
}

/// 在命名工作线程上发起一次探测并立即返回单结果接收端。
///
/// 线程不阻塞等待调用方；宿主循环用 `try_recv` 轮询回执。策略不满足时不发
/// 起任何网络请求，直接返回 [`ProbeVerdict::Unreachable`]。
pub fn start(target: ProbeTarget) -> std::io::Result<Receiver<ProbeReply>> {
    let (sender, receiver) = channel();
    std::thread::Builder::new()
        .name("buddy-connection-probe".into())
        .spawn(move || {
            let started = Instant::now();
            let reply = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime.block_on(request(target, started)),
                Err(_) => ProbeReply {
                    verdict: ProbeVerdict::Unreachable,
                    http_status: None,
                    elapsed_ms: elapsed_ms(started),
                },
            };
            let _ = sender.send(reply);
        })?;
    Ok(receiver)
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64
}

async fn request(target: ProbeTarget, started: Instant) -> ProbeReply {
    let unreachable = || ProbeReply {
        verdict: ProbeVerdict::Unreachable,
        http_status: None,
        elapsed_ms: elapsed_ms(started),
    };
    let Ok(url) = reqwest::Url::parse(&target.endpoint) else {
        return unreachable();
    };
    let loopback = url
        .host_str()
        .is_some_and(|host| host == "127.0.0.1" || host == "[::1]");
    // 与 transport 一致的地址策略；不满足策略时不发请求，不产生任何外发流量。
    if !(url.scheme() == "https" || url.scheme() == "http" && loopback)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return unreachable();
    }
    let client = match reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(20))
        .connect_timeout(Duration::from_secs(10))
        .build()
    {
        Ok(client) => client,
        Err(_) => return unreachable(),
    };
    let mut builder = client
        .post(url)
        .header("content-type", "application/json")
        .body(request_body(&target).to_string());
    if let Some(credential) = target.credential.as_deref().filter(|key| !key.is_empty()) {
        builder = builder.bearer_auth(credential);
    }
    let response = match builder.send().await {
        Ok(response) => response,
        Err(_) => return unreachable(),
    };
    // 只看状态码：不读取响应体，正文不进入内存或返回值。
    let status = response.status().as_u16();
    drop(response);
    let verdict = match status {
        200..=299 => ProbeVerdict::Passed,
        401 | 403 => ProbeVerdict::Unauthorized,
        500..=599 => ProbeVerdict::ServerError,
        _ => ProbeVerdict::Rejected,
    };
    ProbeReply {
        verdict,
        http_status: Some(status),
        elapsed_ms: elapsed_ms(started),
    }
}

/// 探测请求体：无模型时是最小连接探测；有模型时带上模型与受支持参数，
/// 并把 `max_tokens` 封顶为 16。任何形状都没有 system 消息。
fn request_body(target: &ProbeTarget) -> Value {
    let mut body = serde_json::Map::new();
    let Some(model) = &target.model else {
        body.insert("messages".into(), json!([{"role":"user","content":"ping"}]));
        body.insert("stream".into(), json!(false));
        body.insert("max_tokens".into(), json!(1));
        return Value::Object(body);
    };
    body.insert("model".into(), json!(model));
    body.insert(
        "messages".into(),
        json!([{"role":"user","content":"Reply with the single word OK."}]),
    );
    body.insert("stream".into(), json!(false));
    for (name, value) in &target.parameters {
        let json_value = match value {
            ExtensionValue::Number(number) => json!(number),
            ExtensionValue::Integer(integer) => json!(integer),
            ExtensionValue::Boolean(flag) => json!(flag),
            ExtensionValue::Text(text) => json!(text),
        };
        body.insert(name.clone(), json_value);
    }
    let given = target
        .parameters
        .get("max_tokens")
        .and_then(|value| match value {
            ExtensionValue::Integer(integer) => Some(*integer),
            ExtensionValue::Number(number) if *number >= 1.0 => Some(*number as i64),
            _ => None,
        });
    body.insert(
        "max_tokens".into(),
        json!(given.map_or(16, |given| given.min(16))),
    );
    Value::Object(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpListener};
    use std::thread;

    fn elapsed_ms_of(reply: &ProbeReply) -> u64 {
        reply.elapsed_ms
    }

    /// 只记录请求原文并按给定状态行回复合成响应的回环服务；不预设 Key。
    fn probe_server(status_line: &'static str) -> (SocketAddr, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let request = read_request(&mut stream);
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

    fn read_request(stream: &mut std::net::TcpStream) -> String {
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
                    .expect("probe request has a bounded content length");
                if body.len() >= length {
                    return text.into_owned();
                }
            }
            assert!(bytes.len() < 32_768);
        }
    }

    fn exchange(
        endpoint: String,
        credential: Option<&str>,
        model: Option<&str>,
        parameters: BTreeMap<String, ExtensionValue>,
    ) -> (ProbeReply, String) {
        let (address, server) = probe_server("400 Bad Request");
        let endpoint = if endpoint.is_empty() {
            format!("http://{address}/chat/completions")
        } else {
            endpoint
        };
        let receiver = start(ProbeTarget {
            endpoint,
            credential: credential.map(str::to_owned),
            model: model.map(str::to_owned),
            parameters,
        })
        .unwrap();
        let reply = receiver
            .recv_timeout(Duration::from_secs(8))
            .expect("probe reply");
        let request = server.join().unwrap();
        (reply, request)
    }

    fn parameters(entries: &[(&str, ExtensionValue)]) -> BTreeMap<String, ExtensionValue> {
        entries
            .iter()
            .map(|(name, value)| ((*name).to_owned(), value.clone()))
            .collect()
    }

    #[test]
    fn model_less_probe_sends_ping_without_a_model_key_or_system_message() {
        let (reply, request) = exchange(
            String::new(),
            Some("synthetic-probe-key"),
            None,
            Default::default(),
        );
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
        assert!(
            request
                .to_ascii_lowercase()
                .contains("content-type: application/json")
        );
        let body: Value = serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert!(body.get("model").is_none(), "{body}");
        assert_eq!(body["stream"], false);
        assert_eq!(body["max_tokens"], 1);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["role"], "user");
        assert_eq!(messages[0]["content"], "ping");
        assert_eq!(reply.verdict, ProbeVerdict::Rejected);
        assert_eq!(reply.http_status, Some(400));
        assert!(request.to_ascii_lowercase().contains("host: 127.0.0.1"));
        assert!(elapsed_ms_of(&reply) < 8_000);
    }

    #[test]
    fn model_probe_sends_model_clamped_max_tokens_and_typed_parameters() {
        let (reply, request) = exchange(
            String::new(),
            None,
            Some("synthetic-model"),
            parameters(&[
                ("temperature", ExtensionValue::Number(0.3)),
                ("max_tokens", ExtensionValue::Integer(512)),
                ("seed", ExtensionValue::Integer(900_719_925_474_093i64)),
                ("reasoning_effort", ExtensionValue::Text("low".into())),
                ("store", ExtensionValue::Boolean(false)),
            ]),
        );
        assert!(
            !request.to_ascii_lowercase().contains("authorization:"),
            "无凭据时不得带 Authorization：{request}"
        );
        let body: Value = serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body["model"], "synthetic-model");
        assert_eq!(body["temperature"], serde_json::json!(0.3));
        assert_eq!(body["max_tokens"], 16, "用户给的 512 必须封顶为 16");
        assert_eq!(body["seed"], serde_json::json!(900_719_925_474_093i64));
        assert_eq!(body["reasoning_effort"], "low");
        assert_eq!(body["store"], false);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["role"], "user");
        assert_eq!(messages[0]["content"], "Reply with the single word OK.");
        assert_eq!(reply.http_status, Some(400));
        // 用户给的小于 16 的 max_tokens 原样保留。
        let (address, server) = probe_server("400 Bad Request");
        let receiver = start(ProbeTarget {
            endpoint: format!("http://{address}/chat/completions"),
            credential: None,
            model: Some("synthetic-model".into()),
            parameters: parameters(&[("max_tokens", ExtensionValue::Integer(4))]),
        })
        .unwrap();
        let reply = receiver.recv_timeout(Duration::from_secs(8)).unwrap();
        let request = server.join().unwrap();
        let body: Value = serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body["max_tokens"], 4);
        assert_eq!(reply.http_status, Some(400));
    }

    #[test]
    fn statuses_map_to_passed_unauthorized_rejected_and_server_error() {
        let exchange_at = |status_line: &'static str| {
            let (address, server) = probe_server(status_line);
            let receiver = start(ProbeTarget {
                endpoint: format!("http://{address}/chat/completions"),
                credential: Some("synthetic-probe-key".into()),
                model: None,
                parameters: Default::default(),
            })
            .unwrap();
            let reply = receiver.recv_timeout(Duration::from_secs(8)).unwrap();
            let request = server.join().unwrap();
            assert!(request.starts_with("POST /chat/completions HTTP/1.1"));
            reply
        };
        let passed = exchange_at("200 OK");
        assert_eq!(passed.verdict, ProbeVerdict::Passed);
        assert_eq!(passed.http_status, Some(200));
        let unauthorized = exchange_at("401 Unauthorized");
        assert_eq!(unauthorized.verdict, ProbeVerdict::Unauthorized);
        assert_eq!(unauthorized.http_status, Some(401));
        let rejected_client = exchange_at("400 Bad Request");
        assert_eq!(rejected_client.verdict, ProbeVerdict::Rejected);
        assert_eq!(rejected_client.http_status, Some(400));
        let redirected = exchange_at("302 Found");
        assert_eq!(redirected.verdict, ProbeVerdict::Rejected);
        assert_eq!(redirected.http_status, Some(302));
        let failed = exchange_at("500 Internal Server Error");
        assert_eq!(failed.verdict, ProbeVerdict::ServerError);
        assert_eq!(failed.http_status, Some(500));
    }

    #[test]
    fn policy_violations_are_unreachable_without_any_network_request() {
        for endpoint in [
            // 非回环 HTTP：策略不允许，不联网。
            "http://192.0.2.1:1/chat/completions",
            // 主机名形式的回环也不是字面回环地址。
            "http://localhost:1/chat/completions",
            // URL 内凭据与查询参数都被拒绝。
            "https://user:pass@api.example.com/chat/completions",
            "https://api.example.com/chat/completions?model=x",
        ] {
            let receiver = start(ProbeTarget {
                endpoint: endpoint.to_owned(),
                credential: Some("synthetic-probe-key".into()),
                model: None,
                parameters: Default::default(),
            })
            .unwrap();
            let reply = receiver
                .recv_timeout(Duration::from_secs(8))
                .expect("policy failure is a terminal reply");
            assert_eq!(reply.verdict, ProbeVerdict::Unreachable, "{endpoint}");
            assert_eq!(reply.http_status, None, "{endpoint}");
        }
    }
}
