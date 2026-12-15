//! JSON-RPC over lines, without I/O. Codex's app-server leaves out the `jsonrpc` field; ACP wants it.

use crate::protocol::{Out, parse};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// What a line from the peer turned out to be.
#[derive(Debug)]
pub enum Incoming<T> {
    /// The answer to one of our requests. An error reads `method: message`, as in the TypeScript.
    Reply {
        tag: T,
        result: Result<Value, String>,
    },
    /// The peer asks us something and waits for the answer.
    Request {
        id: Value,
        method: String,
        params: Map<String, Value>,
    },
    Notification {
        method: String,
        params: Map<String, Value>,
    },
    /// Not JSON-RPC (a banner, a log line), or a reply nobody waits for.
    Other,
}

/// Our side of a JSON-RPC conversation. `T` says what each request was for.
#[derive(Debug)]
pub struct Rpc<T> {
    next: u64,
    pending: HashMap<u64, (String, T)>,
    jsonrpc: bool,
}

impl<T> Rpc<T> {
    pub fn new(jsonrpc: bool) -> Self {
        Rpc {
            next: 1,
            pending: HashMap::new(),
            jsonrpc,
        }
    }

    fn envelope(&self, mut m: Map<String, Value>) -> String {
        if self.jsonrpc {
            let mut with = Map::new();
            with.insert("jsonrpc".into(), json!("2.0"));
            with.append(&mut m);
            return Value::Object(with).to_string();
        }
        Value::Object(m).to_string()
    }

    pub fn request(&mut self, method: &str, params: Value, tag: T, out: &mut Out) -> u64 {
        let id = self.next;
        self.next += 1;
        self.pending.insert(id, (method.to_owned(), tag));
        let mut m = Map::new();
        m.insert("id".into(), json!(id));
        m.insert("method".into(), json!(method));
        m.insert("params".into(), params);
        out.write(self.envelope(m));
        id
    }

    pub fn notify(&mut self, method: &str, params: Option<Value>, out: &mut Out) {
        let mut m = Map::new();
        m.insert("method".into(), json!(method));
        if let Some(p) = params {
            m.insert("params".into(), p);
        }
        out.write(self.envelope(m));
    }

    pub fn reply(&self, id: Value, result: Value, out: &mut Out) {
        let mut m = Map::new();
        m.insert("id".into(), id);
        m.insert("result".into(), result);
        out.write(self.envelope(m));
    }

    pub fn reply_error(&self, id: Value, message: &str, out: &mut Out) {
        let mut m = Map::new();
        m.insert("id".into(), id);
        m.insert(
            "error".into(),
            json!({ "code": -32603, "message": message }),
        );
        out.write(self.envelope(m));
    }

    pub fn incoming(&mut self, line: &str) -> Incoming<T> {
        let Some(mut row) = parse(line) else {
            return Incoming::Other;
        };
        let params = match row.remove("params") {
            Some(Value::Object(p)) => p,
            _ => Map::new(),
        };
        let method = row.get("method").and_then(Value::as_str).map(str::to_owned);
        match (method, row.remove("id")) {
            (Some(method), Some(id)) if !id.is_null() => Incoming::Request { id, method, params },
            (Some(method), _) => Incoming::Notification { method, params },
            (None, Some(Value::Number(n))) => {
                let Some((method, tag)) = n.as_u64().and_then(|id| self.pending.remove(&id)) else {
                    return Incoming::Other;
                };
                let result = match row.get("error") {
                    Some(Value::Object(e)) => Err(format!(
                        "{method}: {}",
                        e.get("message").and_then(Value::as_str).unwrap_or("failed")
                    )),
                    _ => Ok(row.remove("result").unwrap_or(Value::Null)),
                };
                Incoming::Reply { tag, result }
            }
            _ => Incoming::Other,
        }
    }

    /// The peer is gone: every request still waiting fails with `method: the agent exited`.
    pub fn drain(&mut self) -> Vec<(T, String)> {
        let mut left: Vec<_> = self.pending.drain().collect();
        left.sort_by_key(|(id, _)| *id);
        left.into_iter()
            .map(|(_, (method, tag))| (tag, format!("{method}: the agent exited")))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_replies_errors_and_notifications() {
        let mut rpc: Rpc<&str> = Rpc::new(true);
        let mut out = Out::default();
        let id = rpc.request("initialize", json!({}), "init", &mut out);
        assert_eq!(
            serde_json::from_str::<Value>(&out.writes[0]).unwrap(),
            json!({ "jsonrpc": "2.0", "id": id, "method": "initialize", "params": {} })
        );
        match rpc.incoming(
            &json!({ "jsonrpc": "2.0", "id": id, "error": { "message": "not signed in" } })
                .to_string(),
        ) {
            Incoming::Reply { tag, result } => {
                assert_eq!(tag, "init");
                assert_eq!(result.unwrap_err(), "initialize: not signed in");
            }
            other => panic!("{other:?}"),
        }
        assert!(matches!(rpc.incoming("a banner"), Incoming::Other));
        assert!(matches!(
            rpc.incoming(r#"{"id":99,"result":{}}"#),
            Incoming::Other
        ));
        assert!(matches!(
            rpc.incoming(r#"{"method":"x","params":{"a":1}}"#),
            Incoming::Notification { .. }
        ));
        assert!(matches!(
            rpc.incoming(r#"{"id":"s1","method":"ask"}"#),
            Incoming::Request { .. }
        ));
        rpc.request("session/prompt", json!({}), "prompt", &mut out);
        assert_eq!(
            rpc.drain(),
            vec![("prompt", "session/prompt: the agent exited".to_owned())]
        );
    }

    #[test]
    fn codex_leaves_out_the_jsonrpc_field() {
        let mut rpc: Rpc<()> = Rpc::new(false);
        let mut out = Out::default();
        rpc.notify("initialized", None, &mut out);
        assert_eq!(out.writes, vec![r#"{"method":"initialized"}"#]);
    }
}
