use serde_json::{Map, Value};
use std::fmt;
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::time::{Duration, Instant};

const HEADER_LIMIT: usize = 8 * 1024;
const BODY_LIMIT: usize = 512 * 1024;
const TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HttpMethod {
    Post,
    Get,
    Delete,
}

pub(crate) struct HttpRequest {
    pub method: HttpMethod,
    pub session_id: Option<String>,
    pub protocol_version: Option<String>,
    pub json: Option<Map<String, Value>>,
}

impl fmt::Debug for HttpRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("HttpRequest")
            .field("method", &self.method)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HttpError {
    BadRequest,
    Unauthorized,
    Forbidden,
    NotFound,
    MethodNotAllowed,
    LengthRequired,
    PayloadTooLarge,
    UnsupportedMediaType,
    NotAcceptable,
    RequestTimeout,
    Io,
}

impl HttpError {
    pub(crate) fn status(self) -> u16 {
        match self {
            Self::BadRequest => 400,
            Self::Unauthorized => 401,
            Self::Forbidden => 403,
            Self::NotFound => 404,
            Self::MethodNotAllowed => 405,
            Self::NotAcceptable => 406,
            Self::RequestTimeout => 408,
            Self::LengthRequired => 411,
            Self::PayloadTooLarge => 413,
            Self::UnsupportedMediaType => 415,
            Self::Io => 500,
        }
    }
}

fn remaining(deadline: Instant) -> Result<Duration, HttpError> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|duration| !duration.is_zero())
        .ok_or(HttpError::RequestTimeout)
}

fn read_some(
    stream: &mut TcpStream,
    buffer: &mut [u8],
    deadline: Instant,
) -> Result<usize, HttpError> {
    stream
        .set_read_timeout(Some(remaining(deadline)?))
        .map_err(|_| HttpError::Io)?;
    match stream.read(buffer) {
        Ok(0) => Err(HttpError::BadRequest),
        Ok(size) => Ok(size),
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
            ) =>
        {
            Err(HttpError::RequestTimeout)
        }
        Err(_) => Err(HttpError::Io),
    }
}

fn token_name(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte)
}

fn accepts_json(value: &str) -> bool {
    let mut selected: Option<(u8, f32)> = None;
    for item in value.split(',') {
        let mut parts = item.trim().split(';');
        let media = parts.next().unwrap_or("").trim();
        let specificity = if media.eq_ignore_ascii_case("application/json") {
            2
        } else if media.eq_ignore_ascii_case("application/*") {
            1
        } else if media == "*/*" {
            0
        } else {
            continue;
        };
        let mut quality = 1.0_f32;
        for parameter in parts {
            let Some((name, value)) = parameter.trim().split_once('=') else {
                return false;
            };
            if name.trim().eq_ignore_ascii_case("q") {
                quality = match value.trim().parse::<f32>() {
                    Ok(number) if (0.0..=1.0).contains(&number) => number,
                    _ => return false,
                };
            }
        }
        selected = match selected {
            Some((previous, value)) if previous > specificity => Some((previous, value)),
            Some((previous, value)) if previous == specificity => {
                Some((previous, value.min(quality)))
            }
            _ => Some((specificity, quality)),
        };
    }
    selected.is_some_and(|(_, quality)| quality > 0.0)
}

pub(crate) fn read_request(
    stream: &mut TcpStream,
    expected_host: &str,
    bearer_token: &str,
) -> Result<HttpRequest, HttpError> {
    let deadline = Instant::now() + TIMEOUT;
    let mut bytes = Vec::with_capacity(HEADER_LIMIT);
    let header_end = loop {
        if let Some(position) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            break position + 4;
        }
        if bytes.len() == HEADER_LIMIT {
            return Err(HttpError::PayloadTooLarge);
        }
        let mut buffer = [0; 1024];
        let available = (HEADER_LIMIT - bytes.len()).min(buffer.len());
        let size = read_some(stream, &mut buffer[..available], deadline)?;
        bytes.extend_from_slice(&buffer[..size]);
    };
    let header = std::str::from_utf8(&bytes[..header_end]).map_err(|_| HttpError::BadRequest)?;
    let mut lines = header[..header.len() - 4].split("\r\n");
    let mut request_parts = lines.next().ok_or(HttpError::BadRequest)?.split(' ');
    let method = match request_parts.next() {
        Some("POST") => HttpMethod::Post,
        Some("GET") => HttpMethod::Get,
        Some("DELETE") => HttpMethod::Delete,
        _ => return Err(HttpError::MethodNotAllowed),
    };
    if request_parts.next() != Some("/mcp") {
        return Err(HttpError::NotFound);
    }
    if request_parts.next() != Some("HTTP/1.1") || request_parts.next().is_some() {
        return Err(HttpError::BadRequest);
    }
    let mut host = None;
    let mut authorization = None;
    let mut length = None;
    let mut content_type = None;
    let mut accept = None;
    let mut session = None;
    let mut protocol = None;
    for line in lines {
        let (name, value) = line.split_once(':').ok_or(HttpError::BadRequest)?;
        if name.is_empty()
            || !name.bytes().all(token_name)
            || !value
                .bytes()
                .all(|byte| byte == b'\t' || (0x20..=0x7e).contains(&byte))
        {
            return Err(HttpError::BadRequest);
        }
        let value = value.trim_matches([' ', '\t']);
        let slot = match name.to_ascii_lowercase().as_str() {
            "origin" => return Err(HttpError::Forbidden),
            "transfer-encoding" => return Err(HttpError::BadRequest),
            "host" => &mut host,
            "authorization" => &mut authorization,
            "content-length" => &mut length,
            "content-type" => &mut content_type,
            "accept" => &mut accept,
            "mcp-session-id" => &mut session,
            "mcp-protocol-version" => &mut protocol,
            _ => continue,
        };
        if slot.replace(value).is_some() {
            return Err(HttpError::BadRequest);
        }
    }
    if host != Some(expected_host) {
        return Err(HttpError::Forbidden);
    }
    let supplied = authorization.and_then(|value| value.strip_prefix("Bearer "));
    if bearer_token.is_empty() || supplied != Some(bearer_token) {
        return Err(HttpError::Unauthorized);
    }
    let content_length = match length {
        Some(value) if !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()) => {
            value
                .parse::<usize>()
                .map_err(|_| HttpError::PayloadTooLarge)?
        }
        Some(_) => return Err(HttpError::BadRequest),
        None if method == HttpMethod::Post => return Err(HttpError::LengthRequired),
        None => 0,
    };
    if content_length > BODY_LIMIT {
        return Err(HttpError::PayloadTooLarge);
    }
    if method == HttpMethod::Post {
        let media_type = content_type
            .and_then(|value| value.split(';').next())
            .map(str::trim);
        if !media_type.is_some_and(|value| value.eq_ignore_ascii_case("application/json")) {
            return Err(HttpError::UnsupportedMediaType);
        }
        if !accept.is_some_and(accepts_json) {
            return Err(HttpError::NotAcceptable);
        }
    } else if content_length != 0 {
        return Err(HttpError::BadRequest);
    }
    let session = session.map(str::to_owned);
    let protocol = protocol.map(str::to_owned);
    if bytes.len() - header_end > content_length {
        return Err(HttpError::BadRequest);
    }
    while bytes.len() - header_end < content_length {
        let mut buffer = [0; 4096];
        let available = (content_length - (bytes.len() - header_end)).min(buffer.len());
        let size = read_some(stream, &mut buffer[..available], deadline)?;
        bytes.extend_from_slice(&buffer[..size]);
    }
    let json = if method == HttpMethod::Post {
        match serde_json::from_slice(&bytes[header_end..]).map_err(|_| HttpError::BadRequest)? {
            Value::Object(object) => Some(object),
            _ => return Err(HttpError::BadRequest),
        }
    } else {
        None
    };
    Ok(HttpRequest {
        method,
        session_id: session,
        protocol_version: protocol,
        json,
    })
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum ResponseStatus {
    Ok,
    Accepted,
    Error(HttpError),
}

struct BoundedBody(Vec<u8>);
impl Write for BoundedBody {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > BODY_LIMIT - self.0.len() {
            return Err(io::Error::other("response too large"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(crate) fn write_response(
    stream: &mut TcpStream,
    status: ResponseStatus,
    session_id: Option<&str>,
    body: Option<&Value>,
) -> Result<(), HttpError> {
    let result = (|| {
        let deadline = Instant::now() + TIMEOUT;
        let (code, reason) = match status {
            ResponseStatus::Ok => (200, "OK"),
            ResponseStatus::Accepted => (202, "Accepted"),
            ResponseStatus::Error(error) => (
                error.status(),
                match error {
                    HttpError::BadRequest => "Bad Request",
                    HttpError::Unauthorized => "Unauthorized",
                    HttpError::Forbidden => "Forbidden",
                    HttpError::NotFound => "Not Found",
                    HttpError::MethodNotAllowed => "Method Not Allowed",
                    HttpError::NotAcceptable => "Not Acceptable",
                    HttpError::RequestTimeout => "Request Timeout",
                    HttpError::LengthRequired => "Length Required",
                    HttpError::PayloadTooLarge => "Payload Too Large",
                    HttpError::UnsupportedMediaType => "Unsupported Media Type",
                    HttpError::Io => "Internal Server Error",
                },
            ),
        };
        if session_id.is_some_and(|value| {
            value.is_empty()
                || value.len() > HEADER_LIMIT - 256
                || !value.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
        }) {
            return Err(HttpError::BadRequest);
        }
        let mut body_bytes = BoundedBody(Vec::new());
        if let Some(value) = body {
            serde_json::to_writer(&mut body_bytes, value)
                .map_err(|_| HttpError::PayloadTooLarge)?;
        }
        let mut header = format!(
            "HTTP/1.1 {code} {reason}\r\nConnection: close\r\nContent-Length: {}\r\n",
            body_bytes.0.len()
        );
        if body.is_some() {
            header.push_str("Content-Type: application/json\r\n");
        }
        if let Some(session) = session_id {
            header.push_str("Mcp-Session-Id: ");
            header.push_str(session);
            header.push_str("\r\n");
        }
        header.push_str("\r\n");
        if header.len() > HEADER_LIMIT {
            return Err(HttpError::PayloadTooLarge);
        }
        for mut slice in [header.as_bytes(), body_bytes.0.as_slice()] {
            while !slice.is_empty() {
                stream
                    .set_write_timeout(Some(remaining(deadline)?))
                    .map_err(|_| HttpError::Io)?;
                match stream.write(slice) {
                    Ok(0) => return Err(HttpError::Io),
                    Ok(size) => slice = &slice[size..],
                    Err(error)
                        if matches!(
                            error.kind(),
                            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
                        ) =>
                    {
                        return Err(HttpError::RequestTimeout);
                    }
                    Err(_) => return Err(HttpError::Io),
                }
            }
        }
        Ok(())
    })();
    let _ = stream.shutdown(Shutdown::Both);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    const HOST: &str = "127.0.0.1:1234";
    const TOKEN: &str = "synthetic-token";

    fn request(headers: &str, body: &str) -> String {
        format!(
            "POST /mcp HTTP/1.1\r\nHost: {HOST}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {}\r\n{headers}\r\n{body}",
            body.len()
        )
    }

    fn parse(input: String) -> Result<HttpRequest, HttpError> {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let client = thread::spawn(move || {
            let mut stream = TcpStream::connect(address).unwrap();
            stream.write_all(input.as_bytes()).unwrap();
            stream.shutdown(Shutdown::Write).unwrap();
        });
        let (mut stream, _) = listener.accept().unwrap();
        let result = read_request(&mut stream, HOST, TOKEN);
        client.join().unwrap();
        result
    }

    #[test]
    fn valid_and_redacted() {
        let body = serde_json::json!({"secret": 1}).to_string();
        let parsed = parse(request(
            "Mcp-Session-Id: session\r\nMcp-Protocol-Version: 2025-03-26\r\n",
            &body,
        ))
        .unwrap();
        assert_eq!(parsed.method, HttpMethod::Post);
        assert_eq!(parsed.session_id.as_deref(), Some("session"));
        assert_eq!(parsed.protocol_version.as_deref(), Some("2025-03-26"));
        assert_eq!(parsed.json.unwrap()["secret"], 1);
        let parsed = parse(request("", &body)).unwrap();
        let debug = format!("{parsed:?}");
        assert!(!debug.contains("secret") && !debug.contains(TOKEN));
        for method in ["GET", "DELETE"] {
            let input = format!(
                "{method} /mcp HTTP/1.1\r\nHost: {HOST}\r\nAuthorization: Bearer {TOKEN}\r\n\r\n"
            );
            assert!(parse(input).unwrap().json.is_none());
        }
    }

    #[test]
    fn rejects_invalid_requests() {
        let good = request("", "{}");
        let cases = [
            (good.replace(TOKEN, "wrong"), HttpError::Unauthorized),
            (good.replace(HOST, "localhost:1234"), HttpError::Forbidden),
            (request("Origin: null\r\n", "{}"), HttpError::Forbidden),
            (request("host: duplicate\r\n", "{}"), HttpError::BadRequest),
            (
                request("Content-Length: 2\r\n", "{}"),
                HttpError::BadRequest,
            ),
            (
                request("Transfer-Encoding: chunked\r\n", "{}"),
                HttpError::BadRequest,
            ),
            (
                good.replace("Content-Length: 2\r\n", ""),
                HttpError::LengthRequired,
            ),
            (
                good.replace("Content-Length: 2", "Content-Length: -1"),
                HttpError::BadRequest,
            ),
            (
                good.replace("Content-Length: 2", "Content-Length: 524289"),
                HttpError::PayloadTooLarge,
            ),
            (request("", "[]"), HttpError::BadRequest),
            (request("", "{broken}"), HttpError::BadRequest),
            (
                good.replace("application/json\r\nAccept", "text/plain\r\nAccept"),
                HttpError::UnsupportedMediaType,
            ),
            (
                good.replace("Accept: application/json", "Accept: application/json;q=0"),
                HttpError::NotAcceptable,
            ),
            (good.replace("/mcp", "/mcp?x"), HttpError::NotFound),
            (good.replace("POST ", "PUT "), HttpError::MethodNotAllowed),
            (
                good.replace("Content-Length: 2", "Content-Length: 3"),
                HttpError::BadRequest,
            ),
            (
                request(&format!("X-Large: {}\r\n", "x".repeat(HEADER_LIMIT)), "{}"),
                HttpError::PayloadTooLarge,
            ),
        ];
        for (input, expected) in cases {
            assert_eq!(parse(input).unwrap_err(), expected);
        }
    }

    #[test]
    fn response_shape_and_close() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let client = thread::spawn(move || {
            let mut stream = TcpStream::connect(address).unwrap();
            let mut response = String::new();
            stream.read_to_string(&mut response).unwrap();
            response
        });
        let (mut stream, _) = listener.accept().unwrap();
        write_response(
            &mut stream,
            ResponseStatus::Ok,
            Some("session"),
            Some(&serde_json::json!({"ok":true})),
        )
        .unwrap();
        let response = client.join().unwrap();
        let (header, body) = response.split_once("\r\n\r\n").unwrap();
        assert_eq!(
            header,
            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 11\r\nContent-Type: application/json\r\nMcp-Session-Id: session"
        );
        assert_eq!(
            serde_json::from_str::<Value>(body).unwrap(),
            serde_json::json!({"ok":true})
        );
    }

    #[test]
    fn total_read_deadline_is_not_extended_by_progress() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let client = thread::spawn(move || {
            let mut stream = TcpStream::connect(address).unwrap();
            for _ in 0..7 {
                if stream.write_all(b"x").is_err() {
                    break;
                }
                thread::sleep(Duration::from_secs(1));
            }
        });
        let (mut stream, _) = listener.accept().unwrap();
        let start = Instant::now();
        assert_eq!(
            read_request(&mut stream, HOST, TOKEN).unwrap_err(),
            HttpError::RequestTimeout
        );
        assert!(start.elapsed() < Duration::from_secs(7));
        drop(stream);
        client.join().unwrap();
    }
}
