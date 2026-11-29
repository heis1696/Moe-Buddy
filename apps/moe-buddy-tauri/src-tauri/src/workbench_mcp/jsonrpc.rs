//! 固定 2025-03-26 JSON-RPC 子集编解码。
//! 结构性协议错误使用固定 JSON-RPC 码与固定文案；不回显请求正文，
//! 不泄露内部错误。单请求单响应，无批量、无 SSE。

use serde_json::{Map, Value, json};

pub(crate) const INVALID_REQUEST: i64 = -32600;
pub(crate) const METHOD_NOT_FOUND: i64 = -32601;
pub(crate) const INVALID_PARAMS: i64 = -32602;
pub(crate) const INTERNAL_ERROR: i64 = -32603;

/// 一次已解析的 JSON-RPC 调用；`id` 为 None 表示通知。
#[derive(Debug)]
pub(crate) struct RpcCall {
    pub(crate) id: Option<Value>,
    pub(crate) method: String,
    pub(crate) params: Option<Map<String, Value>>,
}

impl RpcCall {
    pub(crate) fn param(&self, name: &str) -> Option<&Value> {
        self.params.as_ref().and_then(|params| params.get(name))
    }
}

/// 解析单个 JSON-RPC 调用；结构性违规返回固定错误响应（id 为 null）。
pub(crate) fn parse_call(object: &Map<String, Value>) -> Result<RpcCall, Value> {
    let id = match object.get("id") {
        None => None,
        Some(Value::String(_) | Value::Number(_)) => Some(object["id"].clone()),
        Some(_) => return Err(invalid_request_response(Value::Null)),
    };
    let jsonrpc_ok = object.get("jsonrpc").and_then(Value::as_str) == Some("2.0");
    let method_ok = object
        .get("method")
        .and_then(Value::as_str)
        .is_some_and(|method| !method.is_empty());
    if !jsonrpc_ok || !method_ok {
        return Err(invalid_request_response(id.unwrap_or(Value::Null)));
    }
    let params = match object.get("params") {
        None => None,
        Some(Value::Object(params)) => Some(params.clone()),
        Some(_) => {
            return Err(error_response(
                id.unwrap_or(Value::Null),
                INVALID_PARAMS,
                "invalid params",
            ));
        }
    };
    Ok(RpcCall {
        id,
        method: object["method"].as_str().unwrap_or_default().to_owned(),
        params,
    })
}

pub(crate) fn invalid_request_response(id: Value) -> Value {
    error_response(id, INVALID_REQUEST, "invalid request")
}

pub(crate) fn error_response(id: Value, code: i64, message: &'static str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

pub(crate) fn result_response(id: &Value, result: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"result":result})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> Result<RpcCall, Value> {
        let value: Value = serde_json::from_str(text).unwrap();
        parse_call(value.as_object().unwrap())
    }

    #[test]
    fn accepts_requests_notifications_and_rejects_structural_errors() {
        let call = parse(r#"{"jsonrpc":"2.0","id":7,"method":"ping"}"#).unwrap();
        assert_eq!(call.id, Some(json!(7)));
        assert_eq!(call.method, "ping");
        assert!(call.params.is_none());
        let call = parse(
            r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":3}}"#,
        )
        .unwrap();
        assert!(call.id.is_none());
        assert_eq!(call.param("requestId"), Some(&json!(3)));
        for text in [
            r#"{"jsonrpc":"1.0","id":1,"method":"ping"}"#,
            r#"{"id":1,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","method":""}"#,
            r#"{"jsonrpc":"2.0","method":42}"#,
            r#"{"jsonrpc":"2.0","id":true,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":null,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":[1],"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"ping","params":[1]}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"ping","params":"x"}"#,
        ] {
            let error = parse(text).unwrap_err();
            assert_eq!(error["jsonrpc"], json!("2.0"));
            assert!(error["error"]["code"].as_i64().unwrap() < -32600 + 1);
        }
    }

    #[test]
    fn responses_carry_fixed_shapes() {
        let error = error_response(json!("a"), INVALID_PARAMS, "invalid params");
        assert_eq!(
            error,
            json!({"jsonrpc":"2.0","id":"a","error":{"code":-32602,"message":"invalid params"}})
        );
        let result = result_response(&json!(1), json!({"ok":true}));
        assert_eq!(result, json!({"jsonrpc":"2.0","id":1,"result":{"ok":true}}));
    }
}
