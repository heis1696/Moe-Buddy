//! Narrow HTTP transport for explicitly authorized image and video generation.
//! This module accepts no chat input and never owns or resolves credentials.
use std::{fmt, time::Duration};

use reqwest::{Method, Url};
use serde_json::{Value, json};

const IMAGE_LIMIT: usize = 12 * 1024 * 1024;
const VIDEO_LIMIT: usize = 32 * 1024 * 1024;
const IMAGE_ENVELOPE_LIMIT: usize = 17 * 1024 * 1024;
const VIDEO_STATE_LIMIT: usize = 64 * 1024;
const MULTIPART_BOUNDARY: &str = "moe-buddy-generation-boundary";

/// Explicit generation request. `endpoint` must come from a resolved preset;
/// the caller retains authorization and task ownership.
#[derive(Clone)]
pub struct GenerationInput {
    pub endpoint: String,
    pub model: String,
    pub prompt: String,
    pub size: String,
    pub seconds: Option<u8>,
    pub purpose: GenerationPurpose,
}

impl fmt::Debug for GenerationInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GenerationInput")
            .field("endpoint", &"[redacted]")
            .field("model", &"[redacted]")
            .field("prompt", &"[redacted]")
            .field("size", &"[redacted]")
            .field("seconds", &self.seconds)
            .field("purpose", &self.purpose)
            .finish()
    }
}

/// Supported generation purpose.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GenerationPurpose {
    /// Text to image.
    Image,
    /// Text to video.
    Video,
}

/// Safe result from a provider operation.
#[derive(PartialEq, Eq)]
pub enum GenerationResponse {
    /// Embedded image bytes and a fixed image MIME type.
    Image {
        mime_type: &'static str,
        bytes: Vec<u8>,
    },
    /// Provider task id and state returned by video submission or refresh.
    VideoState {
        provider_id: String,
        state: VideoState,
    },
    /// Embedded completed video bytes and MIME type.
    VideoContent {
        mime_type: &'static str,
        bytes: Vec<u8>,
    },
}

impl fmt::Debug for GenerationResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Image { mime_type, bytes } => f
                .debug_struct("Image")
                .field("mime_type", mime_type)
                .field("bytes", &format_args!("[redacted; {} bytes]", bytes.len()))
                .finish(),
            Self::VideoState { state, .. } => f
                .debug_struct("VideoState")
                .field("provider_id", &"[redacted]")
                .field("state", state)
                .finish(),
            Self::VideoContent { mime_type, bytes } => f
                .debug_struct("VideoContent")
                .field("mime_type", mime_type)
                .field("bytes", &format_args!("[redacted; {} bytes]", bytes.len()))
                .finish(),
        }
    }
}

/// Provider states accepted by this transport.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VideoState {
    Queued,
    InProgress,
    Completed,
    Failed,
}

/// Transport classification; raw provider messages are intentionally omitted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GenerationTransportError {
    /// HTTP 4xx; the host interprets this according to submit/query stage.
    Rejected,
    /// The request may have been processed, or a response was unusable.
    Unknown,
    /// Input is invalid and no request was sent.
    InvalidInput,
    /// Kept for API compatibility; post-send protocol failures use Unknown.
    InvalidResponse,
}

/// Resolve the fixed generation API root for a trusted preset projection.
/// This performs local validation only and does not authorize network access.
pub fn normalize_api_root(endpoint: &str) -> Result<String, GenerationTransportError> {
    api_root(endpoint).map(|root| root.as_str().trim_end_matches('/').to_owned())
}

/// Submit image/video task, query a known video id, or fetch its same-origin content.
/// A caller must never retry `Unknown` automatically.
pub async fn request(
    operation: GenerationOperation,
    input: &GenerationInput,
    key: &str,
) -> Result<GenerationResponse, GenerationTransportError> {
    validate_input(input, &operation, key)?;
    let root = api_root(&input.endpoint)?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(60))
        .connect_timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| GenerationTransportError::InvalidInput)?;
    match operation {
        GenerationOperation::Submit => submit(&client, root, input, key).await,
        GenerationOperation::Refresh { provider_id } => {
            let url = join(&root, &format!("videos/{provider_id}"))?;
            let value = send_json(&client, Method::GET, url, key, None, VIDEO_STATE_LIMIT).await?;
            parse_video_state(value, Some(&provider_id))
        }
        GenerationOperation::Content { provider_id } => {
            let url = join(&root, &format!("videos/{provider_id}/content"))?;
            let response = send(&client, Method::GET, url, key, None).await?;
            let Some(mime) = response_mime(&response) else {
                return Err(GenerationTransportError::Unknown);
            };
            let (mime_type, limit) = match mime {
                "video/mp4" | "video/webm" | "video/ogg" => (mime, VIDEO_LIMIT),
                _ => return Err(GenerationTransportError::Unknown),
            };
            let bytes = bounded_body(response, limit).await?;
            if bytes.is_empty() || detect_media_mime(&bytes) != Some(mime_type) {
                return Err(GenerationTransportError::Unknown);
            }
            Ok(GenerationResponse::VideoContent { mime_type, bytes })
        }
    }
}

/// A single explicit provider operation.
#[derive(Clone, PartialEq, Eq)]
pub enum GenerationOperation {
    Submit,
    Refresh { provider_id: String },
    Content { provider_id: String },
}

impl fmt::Debug for GenerationOperation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Submit => f.write_str("Submit"),
            Self::Refresh { .. } => f.write_str("Refresh { provider_id: [redacted] }"),
            Self::Content { .. } => f.write_str("Content { provider_id: [redacted] }"),
        }
    }
}

async fn submit(
    client: &reqwest::Client,
    root: Url,
    input: &GenerationInput,
    key: &str,
) -> Result<GenerationResponse, GenerationTransportError> {
    match input.purpose {
        GenerationPurpose::Image => {
            let body = json!({"model":input.model,"prompt":input.prompt,"n":1,"size":input.size})
                .to_string();
            let value = send_json(
                client,
                Method::POST,
                join(&root, "images/generations")?,
                key,
                Some(body),
                IMAGE_ENVELOPE_LIMIT,
            )
            .await?;
            let encoded = value
                .pointer("/data/0/b64_json")
                .and_then(Value::as_str)
                .ok_or(GenerationTransportError::Unknown)?;
            let bytes = decode_base64(encoded).ok_or(GenerationTransportError::Unknown)?;
            if bytes.is_empty() || bytes.len() > IMAGE_LIMIT {
                return Err(GenerationTransportError::Unknown);
            }
            let mime_type = detect_media_mime(&bytes)
                .filter(|mime| mime.starts_with("image/"))
                .ok_or(GenerationTransportError::Unknown)?;
            Ok(GenerationResponse::Image { mime_type, bytes })
        }
        GenerationPurpose::Video => {
            let seconds = input
                .seconds
                .ok_or(GenerationTransportError::InvalidInput)?;
            let body = multipart_body(input, seconds)?;
            let response = send(
                client,
                Method::POST,
                join(&root, "videos")?,
                key,
                Some((
                    format!("multipart/form-data; boundary={MULTIPART_BOUNDARY}"),
                    body,
                )),
            )
            .await?;
            let bytes = bounded_body(response, VIDEO_STATE_LIMIT).await?;
            let value =
                serde_json::from_slice(&bytes).map_err(|_| GenerationTransportError::Unknown)?;
            parse_video_state(value, None)
        }
    }
}

fn multipart_body(
    input: &GenerationInput,
    seconds: u8,
) -> Result<Vec<u8>, GenerationTransportError> {
    let seconds = seconds.to_string();
    let fields = [
        ("model", input.model.as_str()),
        ("prompt", input.prompt.as_str()),
        ("size", input.size.as_str()),
        ("seconds", seconds.as_str()),
    ];
    if fields
        .iter()
        .any(|(_, value)| value.contains(MULTIPART_BOUNDARY))
    {
        return Err(GenerationTransportError::InvalidInput);
    }
    let mut body = String::new();
    for (name, value) in fields {
        body.push_str(&format!("--{MULTIPART_BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"));
    }
    body.push_str(&format!("--{MULTIPART_BOUNDARY}--\r\n"));
    Ok(body.into_bytes())
}

async fn send_json(
    client: &reqwest::Client,
    method: Method,
    url: Url,
    key: &str,
    body: Option<String>,
    limit: usize,
) -> Result<Value, GenerationTransportError> {
    let response = send(
        client,
        method,
        url,
        key,
        body.map(|value| ("application/json".to_owned(), value.into_bytes())),
    )
    .await?;
    let bytes = bounded_body(response, limit).await?;
    serde_json::from_slice(&bytes).map_err(|_| GenerationTransportError::Unknown)
}

async fn send(
    client: &reqwest::Client,
    method: Method,
    url: Url,
    key: &str,
    body: Option<(String, Vec<u8>)>,
) -> Result<reqwest::Response, GenerationTransportError> {
    let mut request = client.request(method, url).bearer_auth(key);
    if let Some((content_type, body)) = body {
        request = request
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(body);
    }
    let response = request
        .send()
        .await
        .map_err(|_| GenerationTransportError::Unknown)?;
    if response.status().is_client_error() {
        return Err(GenerationTransportError::Rejected);
    }
    if !response.status().is_success() {
        return Err(GenerationTransportError::Unknown);
    }
    Ok(response)
}

async fn bounded_body(
    mut response: reqwest::Response,
    limit: usize,
) -> Result<Vec<u8>, GenerationTransportError> {
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk))
                if bytes
                    .len()
                    .checked_add(chunk.len())
                    .is_some_and(|size| size <= limit) =>
            {
                bytes.extend_from_slice(&chunk)
            }
            Ok(None) => return Ok(bytes),
            _ => return Err(GenerationTransportError::Unknown),
        }
    }
}

fn response_mime(response: &reqwest::Response) -> Option<&'static str> {
    let raw = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)?
        .to_str()
        .ok()?;
    let token = raw.split(';').next()?.trim();
    match token {
        "video/mp4" => Some("video/mp4"),
        "video/webm" => Some("video/webm"),
        "video/ogg" => Some("video/ogg"),
        _ => None,
    }
}

fn parse_video_state(
    value: Value,
    expected_id: Option<&str>,
) -> Result<GenerationResponse, GenerationTransportError> {
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .ok_or(GenerationTransportError::Unknown)?;
    validate_provider_id(id).map_err(|_| GenerationTransportError::Unknown)?;
    if expected_id.is_some_and(|expected| expected != id) {
        return Err(GenerationTransportError::Unknown);
    }
    let state = match value.get("status").and_then(Value::as_str) {
        Some("queued") => VideoState::Queued,
        Some("in_progress") => VideoState::InProgress,
        Some("completed") => VideoState::Completed,
        Some("failed") => VideoState::Failed,
        _ => return Err(GenerationTransportError::Unknown),
    };
    Ok(GenerationResponse::VideoState {
        provider_id: id.to_owned(),
        state,
    })
}

fn validate_input(
    input: &GenerationInput,
    operation: &GenerationOperation,
    key: &str,
) -> Result<(), GenerationTransportError> {
    if key.is_empty()
        || key.chars().any(char::is_control)
        || input.model.is_empty()
        || input.model.chars().count() > 256
        || input.model.chars().any(char::is_control)
        || input.prompt.is_empty()
        || input.prompt.chars().count() > 4096
        || input
            .prompt
            .chars()
            .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
    {
        return Err(GenerationTransportError::InvalidInput);
    }
    match (input.purpose, operation) {
        (GenerationPurpose::Image, GenerationOperation::Submit)
            if ["1024x1024", "1536x1024", "1024x1536"].contains(&input.size.as_str())
                && input.seconds.is_none() =>
        {
            Ok(())
        }
        (GenerationPurpose::Video, GenerationOperation::Submit)
            if ["1280x720", "720x1280"].contains(&input.size.as_str())
                && [Some(4), Some(8), Some(12)].contains(&input.seconds) =>
        {
            Ok(())
        }
        (
            GenerationPurpose::Video,
            GenerationOperation::Refresh { provider_id }
            | GenerationOperation::Content { provider_id },
        ) => validate_provider_id(provider_id),
        _ => Err(GenerationTransportError::InvalidInput),
    }
}

fn api_root(endpoint: &str) -> Result<Url, GenerationTransportError> {
    // Validate the raw spelling before URL normalization can turn shorthand IPs,
    // backslashes or whitespace into a different, apparently valid endpoint.
    moe_agent_runtime::PresetConfig::new(
        "Generation",
        "openai-compatible",
        endpoint,
        None,
        "generation",
        Default::default(),
    )
    .map_err(|_| GenerationTransportError::InvalidInput)?;
    let url = Url::parse(endpoint).map_err(|_| GenerationTransportError::InvalidInput)?;
    let loopback = url
        .host_str()
        .is_some_and(|host| host == "127.0.0.1" || host == "[::1]");
    if !(url.scheme() == "https" || url.scheme() == "http" && loopback)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(GenerationTransportError::InvalidInput);
    }
    let path = url.path().trim_end_matches('/').to_owned();
    let root_path = if path.ends_with("/chat/completions") {
        path.trim_end_matches("/chat/completions").to_owned()
    } else if path.ends_with("/v1") {
        path
    } else {
        return Err(GenerationTransportError::InvalidInput);
    };
    let mut root = url;
    root.set_path(&root_path);
    Ok(root)
}

fn join(root: &Url, path: &str) -> Result<Url, GenerationTransportError> {
    let mut url = root.clone();
    let prefix = root.path().trim_end_matches('/');
    url.set_path(&format!("{prefix}/{path}"));
    if url.origin() != root.origin() {
        return Err(GenerationTransportError::InvalidInput);
    }
    Ok(url)
}

fn validate_provider_id(id: &str) -> Result<(), GenerationTransportError> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        Err(GenerationTransportError::InvalidInput)
    } else {
        Ok(())
    }
}

fn detect_media_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.len() >= 12
        && &bytes[4..8] == b"ftyp"
        && (&bytes[8..12] == b"avif" || &bytes[8..12] == b"avis")
    {
        Some("image/avif")
    } else if bytes.len() >= 12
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
        .contains(&&bytes[8..12])
    {
        Some("video/mp4")
    } else if bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        Some("video/webm")
    } else if bytes.starts_with(b"OggS") {
        Some("video/ogg")
    } else {
        None
    }
}

fn decode_base64(value: &str) -> Option<Vec<u8>> {
    if value.len() > IMAGE_ENVELOPE_LIMIT || !value.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity(value.len() / 4 * 3);
    let (chunks, tail) = value.as_bytes().as_chunks::<4>();
    if !tail.is_empty() {
        return None;
    }
    for (index, chunk) in chunks.iter().enumerate() {
        let final_chunk = index + 1 == chunks.len();
        if chunk[2] == b'=' && (!final_chunk || chunk[3] != b'=')
            || chunk[3] == b'=' && !final_chunk
        {
            return None;
        }
        let sextet = |byte| match byte {
            b'A'..=b'Z' => Some(byte - b'A'),
            b'a'..=b'z' => Some(byte - b'a' + 26),
            b'0'..=b'9' => Some(byte - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        };
        let a = sextet(chunk[0])? as u32;
        let b = sextet(chunk[1])? as u32;
        let c = if chunk[2] == b'=' {
            0
        } else {
            sextet(chunk[2])? as u32
        };
        let d = if chunk[3] == b'=' {
            0
        } else {
            sextet(chunk[3])? as u32
        };
        let bits = (a << 18) | (b << 12) | (c << 6) | d;
        out.push((bits >> 16) as u8);
        if chunk[2] != b'=' {
            out.push((bits >> 8) as u8);
        }
        if chunk[3] != b'=' {
            out.push(bits as u8);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
    };

    type FixtureResponse = (u16, Vec<(String, String)>, Vec<u8>);
    type CapturedRequest = (String, Vec<u8>);

    #[test]
    fn normalization_cannot_admit_raw_endpoints_rejected_by_presets() {
        for endpoint in [
            "http://127.1/v1",
            "http://2130706433/v1",
            "https://example.test\\v1",
            "https://example.test/v1\n",
        ] {
            assert_eq!(
                normalize_api_root(endpoint),
                Err(GenerationTransportError::InvalidInput)
            );
        }
    }

    #[test]
    fn debug_also_redacts_unvalidated_size_text() {
        let mut request = input("http://127.0.0.1:1/v1".into(), GenerationPurpose::Image);
        request.size = "synthetic-private-input".into();
        assert!(!format!("{request:?}").contains("synthetic-private-input"));
    }

    fn input(endpoint: String, purpose: GenerationPurpose) -> GenerationInput {
        GenerationInput {
            endpoint,
            model: "synthetic-model".into(),
            prompt: "two lines\nsecond line\tend".into(),
            size: if purpose == GenerationPurpose::Image {
                "1024x1024"
            } else {
                "1280x720"
            }
            .into(),
            seconds: (purpose == GenerationPurpose::Video).then_some(4),
            purpose,
        }
    }

    fn serve(
        responses: Vec<FixtureResponse>,
    ) -> (String, thread::JoinHandle<Vec<CapturedRequest>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let handle = thread::spawn(move || {
            let mut requests = Vec::new();
            for (status, headers, body) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let mut bytes = Vec::new();
                let mut buffer = [0; 4096];
                loop {
                    let count = stream.read(&mut buffer).unwrap();
                    if count == 0 {
                        break;
                    }
                    bytes.extend_from_slice(&buffer[..count]);
                    let text = String::from_utf8_lossy(&bytes);
                    if let Some(end) = text.find("\r\n\r\n") {
                        let length = text[..end]
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length: ")
                                    .and_then(|s| s.parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if bytes.len() >= end + 4 + length {
                            break;
                        }
                    }
                }
                let header_end = bytes.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
                let head = String::from_utf8_lossy(&bytes[..header_end]).into_owned();
                let declared_len = if status == 599 {
                    body.len() + 16
                } else {
                    body.len()
                };
                let wire_status = if status == 599 { 200 } else { status };
                let mut response = format!(
                    "HTTP/1.1 {wire_status} Test\r\nContent-Length: {declared_len}\r\nConnection: close\r\n"
                );
                for (name, value) in headers {
                    response.push_str(&format!("{name}: {value}\r\n"));
                }
                response.push_str("\r\n");
                stream.write_all(response.as_bytes()).unwrap();
                stream.write_all(&body).unwrap();
                requests.push((head, bytes));
            }
            requests
        });
        (format!("http://{address}/prefix//v1"), handle)
    }

    fn b64(bytes: &[u8]) -> String {
        const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::new();
        for c in bytes.chunks(3) {
            let a = c[0] as u32;
            let b = c.get(1).copied().unwrap_or(0) as u32;
            let d = c.get(2).copied().unwrap_or(0) as u32;
            let n = (a << 16) | (b << 8) | d;
            out.push(T[((n >> 18) & 63) as usize] as char);
            out.push(T[((n >> 12) & 63) as usize] as char);
            out.push(if c.len() > 1 {
                T[((n >> 6) & 63) as usize] as char
            } else {
                '='
            });
            out.push(if c.len() > 2 {
                T[(n & 63) as usize] as char
            } else {
                '='
            });
        }
        out
    }

    #[test]
    fn image_posts_exact_request_and_accepts_supported_signed_media() {
        runtime().block_on(async {
            let png = b"\x89PNG\r\n\x1a\nsynthetic";
            let body = format!("{{\"data\":[{{\"b64_json\":\"{}\"}}]}}", b64(png)).into_bytes();
            let (endpoint, server) = serve(vec![(200, vec![], body)]);
            let result = request(
                GenerationOperation::Submit,
                &input(endpoint, GenerationPurpose::Image),
                "synthetic-key",
            )
            .await
            .unwrap();
            assert_eq!(
                result,
                GenerationResponse::Image {
                    mime_type: "image/png",
                    bytes: png.to_vec()
                }
            );
            let requests = server.join().unwrap();
            let (head, raw) = &requests[0];
            assert!(head.starts_with("POST /prefix//v1/images/generations HTTP/1.1"));
            assert!(
                head.to_ascii_lowercase()
                    .contains("authorization: bearer synthetic-key")
            );
            let sent = String::from_utf8_lossy(raw);
            assert!(sent.contains("\"n\":1") && sent.contains("\"model\":\"synthetic-model\""));
            assert!(sent.contains("two lines\\nsecond line\\tend"));
        });
    }

    #[test]
    fn video_posts_fields_then_refreshes_and_fetches_same_origin_bytes() {
        runtime().block_on(async {
        let state = br#"{"id":"vid_123","status":"queued"}"#.to_vec();
        let media = [0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3];
        let (endpoint, server) = serve(vec![
            (200, vec![], state.clone()),
            (200, vec![], state),
            (
                200,
                vec![("Content-Type".into(), "video/webm".into())],
                media.to_vec(),
            ),
        ]);
        let input = input(endpoint, GenerationPurpose::Video);
        assert!(
            matches!(request(GenerationOperation::Submit,&input,"synthetic-key").await.unwrap(), GenerationResponse::VideoState { provider_id, .. } if provider_id == "vid_123")
        );
        request(
            GenerationOperation::Refresh {
                provider_id: "vid_123".into(),
            },
            &input,
            "synthetic-key",
        )
        .await
        .unwrap();
        assert_eq!(
            request(
                GenerationOperation::Content {
                    provider_id: "vid_123".into()
                },
                &input,
                "synthetic-key"
            )
            .await
            .unwrap(),
            GenerationResponse::VideoContent {
                mime_type: "video/webm",
                bytes: media.to_vec()
            }
        );
        let requests = server.join().unwrap();
        assert!(
            requests[0]
                .0
                .starts_with("POST /prefix//v1/videos HTTP/1.1")
        );
        assert!(
            requests[0].0.to_ascii_lowercase().contains(
                "content-type: multipart/form-data; boundary=moe-buddy-generation-boundary"
            )
        );
        let post = String::from_utf8_lossy(&requests[0].1);
        for field in ["model", "prompt", "size", "seconds"] {
            assert!(post.contains(&format!("name=\"{field}\"")));
        }
        assert!(
            requests[1]
                .0
                .starts_with("GET /prefix//v1/videos/vid_123 HTTP/1.1")
        );
        assert!(
            requests[2]
                .0
                .starts_with("GET /prefix//v1/videos/vid_123/content HTTP/1.1")
        );
        });
    }

    #[test]
    fn rejects_injection_wrong_purpose_empty_key_and_bad_ids_before_sending() {
        runtime().block_on(async {
            let (endpoint, server) = serve(vec![]);
            let mut value = input(endpoint, GenerationPurpose::Video);
            value.prompt = format!("before--{MULTIPART_BOUNDARY}--after");
            assert_eq!(
                request(GenerationOperation::Submit, &value, "key").await,
                Err(GenerationTransportError::InvalidInput)
            );
            value.prompt = "good\nmultiline".into();
            assert_eq!(
                request(GenerationOperation::Submit, &value, "").await,
                Err(GenerationTransportError::InvalidInput)
            );
            assert_eq!(
                request(
                    GenerationOperation::Content {
                        provider_id: "../x".into()
                    },
                    &value,
                    "key"
                )
                .await,
                Err(GenerationTransportError::InvalidInput)
            );
            let mut image = input("http://127.0.0.1:9/v1".into(), GenerationPurpose::Image);
            assert_eq!(
                request(
                    GenerationOperation::Refresh {
                        provider_id: "id".into()
                    },
                    &image,
                    "key"
                )
                .await,
                Err(GenerationTransportError::InvalidInput)
            );
            image.model = "bad\r\nheader".into();
            assert_eq!(
                request(GenerationOperation::Submit, &image, "key").await,
                Err(GenerationTransportError::InvalidInput)
            );
            assert!(server.join().unwrap().is_empty());
        });
    }

    #[test]
    fn post_send_failures_are_unknown_and_no_redirect_or_retry_occurs() {
        runtime().block_on(async {
            for (status, headers, body) in [
                (
                    302,
                    vec![("Location".into(), "http://127.0.0.1:1/elsewhere".into())],
                    vec![],
                ),
                (200, vec![], b"broken".to_vec()),
                (
                    200,
                    vec![("Content-Type".into(), "video/mp4evil".into())],
                    b"not-media".to_vec(),
                ),
            ] {
                let (endpoint, server) = serve(vec![(status, headers, body)]);
                let value = input(endpoint, GenerationPurpose::Video);
                assert_eq!(
                    request(GenerationOperation::Submit, &value, "key").await,
                    Err(GenerationTransportError::Unknown)
                );
                assert_eq!(server.join().unwrap().len(), 1);
            }
            let (endpoint, server) = serve(vec![(400, vec![], b"rejected".to_vec())]);
            assert_eq!(
                request(
                    GenerationOperation::Submit,
                    &input(endpoint, GenerationPurpose::Video),
                    "key"
                )
                .await,
                Err(GenerationTransportError::Rejected)
            );
            assert_eq!(server.join().unwrap().len(), 1);
        });
    }

    #[test]
    fn refresh_id_mismatch_and_debug_are_redacted() {
        runtime().block_on(async {
            let (endpoint, server) = serve(vec![(
                200,
                vec![],
                br#"{"id":"other-id","status":"completed"}"#.to_vec(),
            )]);
            let value = input(endpoint.clone(), GenerationPurpose::Video);
            assert_eq!(
                request(
                    GenerationOperation::Refresh {
                        provider_id: "secret-provider-id".into()
                    },
                    &value,
                    "key"
                )
                .await,
                Err(GenerationTransportError::Unknown)
            );
            server.join().unwrap();
            let input_debug = format!("{value:?}");
            let op_debug = format!(
                "{:?}",
                GenerationOperation::Content {
                    provider_id: "secret-provider-id".into()
                }
            );
            assert!(
                !input_debug.contains("secret-provider-id")
                    && !input_debug.contains("synthetic-model")
                    && !input_debug.contains("prefix")
            );
            assert!(!op_debug.contains("secret-provider-id"));
            let response_debug = format!(
                "{:?}",
                GenerationResponse::VideoState {
                    provider_id: "secret-provider-id".into(),
                    state: VideoState::Completed
                }
            );
            assert!(!response_debug.contains("secret-provider-id"));
            let media_debug = format!(
                "{:?}",
                GenerationResponse::VideoContent {
                    mime_type: "video/webm",
                    bytes: b"secret-media".to_vec()
                }
            );
            assert!(!media_debug.contains("secret-media"));
        });
    }

    #[test]
    fn truncated_oversized_and_mime_spoofed_responses_are_unknown() {
        runtime().block_on(async {
            let (endpoint, server) = serve(vec![(
                599,
                vec![],
                br#"{"id":"vid","status":"queued"}"#.to_vec(),
            )]);
            let video = input(endpoint, GenerationPurpose::Video);
            assert_eq!(
                request(GenerationOperation::Submit, &video, "key").await,
                Err(GenerationTransportError::Unknown)
            );
            server.join().unwrap();

            let (endpoint, server) = serve(vec![(200, vec![], vec![b'x'; VIDEO_STATE_LIMIT + 1])]);
            let video = input(endpoint, GenerationPurpose::Video);
            assert_eq!(
                request(GenerationOperation::Submit, &video, "key").await,
                Err(GenerationTransportError::Unknown)
            );
            server.join().unwrap();

            let (endpoint, server) = serve(vec![(
                200,
                vec![("Content-Type".into(), "video/mp4evil".into())],
                b"\x1a\x45\xdf\xa3".to_vec(),
            )]);
            let video = input(endpoint, GenerationPurpose::Video);
            assert_eq!(
                request(
                    GenerationOperation::Content {
                        provider_id: "vid".into()
                    },
                    &video,
                    "key"
                )
                .await,
                Err(GenerationTransportError::Unknown)
            );
            server.join().unwrap();
        });
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    #[test]
    fn url_and_mime_validation_preserve_origin_and_require_exact_tokens() {
        let root = api_root("http://127.0.0.1:9000//prefix/v1").unwrap();
        let derived = join(&root, "videos/id").unwrap();
        assert_eq!(derived.host_str(), root.host_str());
        assert_eq!(derived.path(), "//prefix/v1/videos/id");
        assert_eq!(
            normalize_api_root("http://127.0.0.1:9000//prefix/v1").unwrap(),
            "http://127.0.0.1:9000//prefix/v1"
        );
        assert_eq!(detect_media_mime(b"GIF89aX"), Some("image/gif"));
        assert_eq!(detect_media_mime(b"\x1a\x45\xdf\xa3"), Some("video/webm"));
        assert_eq!(decode_base64("a==="), None);
    }
}
