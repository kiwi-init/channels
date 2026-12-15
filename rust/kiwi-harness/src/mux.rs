//! Many Codex threads on one `codex app-server`. Sans-IO, like the adapters.
//!
//! Each Codex agent is a [`crate::codex::Codex`] lane made with `Codex::shared`. The mux does the
//! `initialize` handshake once for the process, gives every request a lane writes an id unique on the
//! process (and puts the lane's own id back on the reply), and routes each notification and server
//! request to the lane whose thread it names in `params.threadId`.

use crate::protocol::parse;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::hash::Hash;

/// Where a line from the server goes.
#[derive(Debug, PartialEq)]
pub enum Route<A> {
    /// To this lane, as this line.
    Lane(A, String),
    /// The handshake finished: `Ok` with lines to write (`initialized`), or the error.
    Ready(Result<Vec<String>, String>),
    /// Nobody's: write this line back (an error answer to a request no lane can take), or nothing.
    Nobody(Option<String>),
}

pub struct CodexMux<A> {
    next: u64,
    init: Option<u64>,
    ready: bool,
    routes: HashMap<u64, (A, Value)>,
}

impl<A: Clone + Eq + Hash> Default for CodexMux<A> {
    fn default() -> Self {
        Self::new()
    }
}

impl<A: Clone + Eq + Hash> CodexMux<A> {
    pub fn new() -> Self {
        CodexMux {
            next: 1,
            init: None,
            ready: false,
            routes: HashMap::new(),
        }
    }

    /// The handshake to write when the server starts.
    pub fn hello(&mut self) -> String {
        let id = self.next;
        self.next += 1;
        self.init = Some(id);
        json!({ "id": id, "method": "initialize", "params": crate::codex::hello() }).to_string()
    }

    pub fn ready(&self) -> bool {
        self.ready
    }

    /// A line a lane wrote, as the server should see it.
    pub fn outgoing(&mut self, lane: &A, line: String) -> String {
        let Some(mut row) = parse(&line) else {
            return line;
        };
        let ours = row.contains_key("method") && row.get("id").is_some_and(|id| !id.is_null());
        if !ours {
            // A notification, or an answer to the server's own request: its id is the server's.
            return line;
        }
        let id = self.next;
        self.next += 1;
        let local = row.insert("id".into(), json!(id)).unwrap_or(Value::Null);
        self.routes.insert(id, (lane.clone(), local));
        Value::Object(row).to_string()
    }

    /// A line the server wrote. `owner` finds the lane serving a thread id; `only` is the one lane,
    /// when there is exactly one, for lines that name no thread.
    pub fn incoming(
        &mut self,
        line: &str,
        owner: impl Fn(&str) -> Option<A>,
        only: Option<A>,
    ) -> Route<A> {
        let Some(mut row) = parse(line) else {
            return Route::Nobody(None);
        };
        let method = row.get("method").and_then(Value::as_str).map(str::to_owned);
        let id = row.get("id").cloned().filter(|v| !v.is_null());
        if method.is_none() {
            let Some(n) = id.as_ref().and_then(Value::as_u64) else {
                return Route::Nobody(None);
            };
            if Some(n) == self.init {
                self.init = None;
                return match row.get("error") {
                    Some(Value::Object(e)) => Route::Ready(Err(format!(
                        "initialize: {}",
                        e.get("message").and_then(Value::as_str).unwrap_or("failed")
                    ))),
                    _ => {
                        self.ready = true;
                        Route::Ready(Ok(vec![json!({ "method": "initialized" }).to_string()]))
                    }
                };
            }
            let Some((lane, local)) = self.routes.remove(&n) else {
                return Route::Nobody(None);
            };
            row.insert("id".into(), local);
            return Route::Lane(lane, Value::Object(row).to_string());
        }
        let thread = row
            .get("params")
            .and_then(|p| p.get("threadId"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let lane = match thread {
            Some(t) => owner(&t),
            None => only,
        };
        match (lane, id) {
            (Some(lane), _) => Route::Lane(lane, line.to_owned()),
            (None, Some(id)) => Route::Nobody(Some(json!({ "id": id, "error": { "code": -32603, "message": "no kiwi agent serves this thread" } }).to_string())),
            (None, None) => Route::Nobody(None),
        }
    }

    /// Forgets a lane's requests still in flight (it was parked or ended).
    pub fn forget(&mut self, lane: &A) {
        self.routes.retain(|_, (a, _)| a != lane);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codex::Codex;
    use crate::kind::HarnessKind;
    use crate::protocol::{Harness, Out};
    use crate::spec::{AgentEvent, SessionSpec};

    /// Two Codex agents on one scripted app-server: one handshake, each turn's notifications
    /// reach only the lane whose thread they name.
    #[test]
    fn two_threads_share_one_server() {
        let mut mux: CodexMux<&str> = CodexMux::new();
        let mut lanes: Vec<(&str, Codex)> = ["wren", "otter"]
            .into_iter()
            .map(|a| {
                (
                    a,
                    Codex::shared(&SessionSpec::new(
                        HarnessKind::Codex,
                        "/bin/codex",
                        "/w",
                        format!("brief for {a}"),
                    )),
                )
            })
            .collect();
        let mut events: HashMap<&str, Vec<AgentEvent>> = HashMap::new();
        let mut wire: Vec<String> = vec![mux.hello()];
        let mut threads = 0;
        let mut seen: Vec<Value> = Vec::new();
        let mut started = false;
        for _ in 0..50 {
            let mut said: Vec<String> = Vec::new();
            for w in wire.drain(..) {
                let row: Value = serde_json::from_str(&w).unwrap();
                seen.push(row.clone());
                let id = row["id"].clone();
                let reply = |result: Value| json!({ "id": id, "result": result }).to_string();
                match row["method"].as_str() {
                    Some("initialize") => said.push(reply(json!({}))),
                    Some("thread/start") => {
                        threads += 1;
                        said.push(reply(
                            json!({ "thread": { "id": format!("th-{threads}") } }),
                        ));
                    }
                    Some("turn/start") => {
                        let th = row["params"]["threadId"].as_str().unwrap().to_owned();
                        said.push(reply(json!({ "turn": { "id": "tu" } })));
                        said.push(json!({ "method": "item/completed", "params": { "threadId": th, "item": { "type": "agentMessage", "text": format!("hi from {th}") } } }).to_string());
                        said.push(json!({ "method": "turn/completed", "params": { "threadId": th, "turn": { "id": "tu", "status": "completed" } } }).to_string());
                    }
                    _ => {}
                }
            }
            if said.is_empty() && started {
                break;
            }
            for line in said {
                let owner = |t: &str| {
                    lanes
                        .iter()
                        .find(|(_, c)| c.session_id() == Some(t))
                        .map(|(a, _)| *a)
                };
                match mux.incoming(&line, owner, None) {
                    Route::Ready(Ok(more)) => {
                        wire.extend(more);
                        started = true;
                        for (a, c) in lanes.iter_mut() {
                            let mut out = Out::default();
                            c.start(&mut out);
                            for w in out.writes {
                                wire.push(mux.outgoing(a, w));
                            }
                        }
                    }
                    Route::Lane(a, line) => {
                        let (_, c) = lanes.iter_mut().find(|(x, _)| *x == a).unwrap();
                        let mut out = Out::default();
                        c.line(&line, &mut out);
                        events.entry(a).or_default().extend(out.events);
                        for w in out.writes {
                            wire.push(mux.outgoing(&a, w));
                        }
                    }
                    other => panic!("{other:?}"),
                }
            }
        }
        assert_eq!(
            seen.iter().filter(|r| r["method"] == "initialize").count(),
            1
        );
        assert_eq!(
            events["wren"],
            [
                AgentEvent::started("th-1", None),
                AgentEvent::text("hi from th-1"),
                AgentEvent::turn_ok()
            ]
        );
        assert_eq!(
            events["otter"],
            [
                AgentEvent::started("th-2", None),
                AgentEvent::text("hi from th-2"),
                AgentEvent::turn_ok()
            ]
        );
        let ids: Vec<u64> = seen.iter().filter_map(|r| r["id"].as_u64()).collect();
        let mut unique = ids.clone();
        unique.sort();
        unique.dedup();
        assert_eq!(
            ids.len(),
            unique.len(),
            "every request on the process has its own id"
        );
    }

    #[test]
    fn a_request_for_a_thread_nobody_serves_is_refused_and_a_failed_handshake_says_why() {
        let mut mux: CodexMux<&str> = CodexMux::new();
        let hello: Value = serde_json::from_str(&mux.hello()).unwrap();
        let r = mux.incoming(
            &json!({ "id": hello["id"], "error": { "message": "not signed in" } }).to_string(),
            |_| None,
            None,
        );
        assert_eq!(r, Route::Ready(Err("initialize: not signed in".into())));
        let r = mux.incoming(r#"{"id":9,"method":"item/commandExecution/requestApproval","params":{"threadId":"gone"}}"#, |_| None, None);
        assert!(matches!(r, Route::Nobody(Some(line)) if line.contains("no kiwi agent")));
        assert_eq!(
            mux.incoming(r#"{"method":"x","params":{}}"#, |_| None, Some("only")),
            Route::Lane("only", r#"{"method":"x","params":{}}"#.into())
        );
    }
}
