//! Harnesses that speak the Agent Client Protocol: agy, opencode, kimi, grok, cursor, mimo, mcode.
//! Port of `src/headless/acp.ts`.

use crate::kind::HarnessKind;
use crate::protocol::{Harness, Out, Turns, obj, s, tool_summary};
use crate::rpc::{Incoming, Rpc};
use crate::spec::{AgentEvent, Capabilities, Permission, Said, SessionSpec};
use serde_json::{Map, Value, json};
use std::time::{Duration, Instant};

const BUSY: &str = "another turn is already in progress";
pub const BUSY_TOO_LONG: &str = "it is busy with a turn of its own and takes no message";
const BUSY_WAIT: Duration = Duration::from_secs(10);
const BUSY_LIMIT: Duration = Duration::from_secs(30 * 60);

pub fn argv(kind: HarnessKind, bin: &str) -> Vec<String> {
    let mut a = vec![bin.to_owned()];
    a.extend(
        kind.acp_args()
            .unwrap_or(&["acp"])
            .iter()
            .map(|s| (*s).to_owned()),
    );
    a
}

/// Answers `session/request_permission` with the option the permission allows.
pub fn permission_answer(params: &Map<String, Value>, allow: bool) -> Value {
    let options: Vec<&Map<String, Value>> = params
        .get("options")
        .and_then(Value::as_array)
        .map(|o| o.iter().map(|v| obj(Some(v))).collect())
        .unwrap_or_default();
    let wanted: [&str; 2] = if allow {
        ["allow_always", "allow_once"]
    } else {
        ["reject_once", "reject_always"]
    };
    for kind in wanted {
        if let Some(hit) = options.iter().find(|o| {
            o.get("kind").and_then(Value::as_str) == Some(kind) && s(o.get("optionId")).is_some()
        }) {
            return json!({ "outcome": { "outcome": "selected", "optionId": hit["optionId"] } });
        }
    }
    json!({ "outcome": { "outcome": "cancelled" } })
}

fn content_text(content: Option<&Value>) -> Option<String> {
    let parts: Vec<String> = content?
        .as_array()?
        .iter()
        .filter_map(|c| {
            let c = obj(Some(c));
            match s(c.get("type"))? {
                "content" => s(obj(c.get("content")).get("text")).map(str::to_owned),
                "diff" => {
                    let line = |sign: char, k: &str| -> Vec<String> {
                        s(c.get(k))
                            .map(|t| t.lines().map(|l| format!("{sign}{l}")).collect())
                            .unwrap_or_default()
                    };
                    let mut said = vec![s(c.get("path")).unwrap_or("").to_owned()];
                    said.extend(line('-', "oldText"));
                    said.extend(line('+', "newText"));
                    Some(said.join("\n"))
                }
                _ => None,
            }
        })
        .collect();
    (!parts.is_empty()).then(|| parts.join("\n"))
}

fn tool_detail(update: &Map<String, Value>, titled: bool) -> Option<AgentEvent> {
    let ok = match s(update.get("status")) {
        Some("completed") => Some(true),
        Some("failed") => Some(false),
        _ => None,
    };
    let input = update
        .get("rawInput")
        .filter(|v| v.as_object().is_none_or(|o| !o.is_empty()) && !v.is_null())
        .cloned();
    let output = content_text(update.get("content")).or_else(|| {
        let raw = update.get("rawOutput").filter(|v| !v.is_null())?;
        let said = ["output", "stdout", "content", "text"]
            .iter()
            .find_map(|k| s(raw.get(*k)))
            .or(raw.as_str());
        Some(said.map_or_else(|| raw.to_string(), str::to_owned))
    });
    let title = s(update.get("title")).filter(|_| titled).map(str::to_owned);
    if ok.is_none() && input.is_none() && output.is_none() && title.is_none() {
        return None;
    }
    Some(AgentEvent::ToolDetail {
        id: s(update.get("toolCallId")).unwrap_or("").to_owned(),
        title,
        input,
        output,
        ok,
    })
}

#[derive(Debug, PartialEq)]
pub struct Setting {
    pub method: &'static str,
    pub params: Value,
}

/// The `session/set_config_option` calls that put the model and effort on a session, and what it
/// doesn't offer.
pub fn settings_for(
    opened: &Map<String, Value>,
    session_id: &str,
    model: Option<&str>,
    effort: Option<&str>,
) -> (Vec<Setting>, Vec<String>) {
    let mut set = Vec::new();
    let mut skipped = Vec::new();
    let options: Vec<&Map<String, Value>> = opened
        .get("configOptions")
        .and_then(Value::as_array)
        .map(|o| o.iter().map(|v| obj(Some(v))).collect())
        .unwrap_or_default();
    let mut pick = |what: &str, category: &str, value: Option<&str>| {
        let Some(value) = value.filter(|v| !v.is_empty()) else {
            return;
        };
        let Some(hit) = options.iter().find(|o| {
            o.get("category").and_then(Value::as_str) == Some(category) && s(o.get("id")).is_some()
        }) else {
            skipped.push(format!("it takes no {what}"));
            return;
        };
        let values: Vec<&str> = hit
            .get("options")
            .and_then(Value::as_array)
            .map(|o| {
                o.iter()
                    .filter_map(|v| s(obj(Some(v)).get("value")))
                    .collect()
            })
            .unwrap_or_default();
        if values.contains(&value) {
            set.push(Setting {
                method: "session/set_config_option",
                params: json!({ "sessionId": session_id, "configId": hit["id"], "value": value }),
            });
        } else {
            skipped.push(format!(
                "{what} {value} isn't one it offers ({})",
                values.join(", ")
            ));
        }
    };
    pick("model", "model", model);
    pick("effort", "thought_level", effort);
    (set, skipped)
}

#[derive(Debug)]
enum Req {
    Init,
    Open { resumed: bool },
    Setting,
    Prompt,
}

pub struct Acp {
    kind: HarnessKind,
    spec: SessionSpec,
    rpc: Rpc<Req>,
    turns: Turns,
    session: Option<String>,
    replaying: bool,
    said: String,
    thought: String,
    note: Option<String>,
    skipped: Vec<String>,
    settings_left: usize,
    unasked: bool,
    sent: Option<Said>,
    refused: Option<(Said, Instant)>,
    busy_wait: Duration,
    busy_since: Option<Instant>,
    busy_limit: Duration,
}

impl Acp {
    pub fn new(spec: &SessionSpec) -> Self {
        let mut turns = Turns::default();
        turns.push(spec.first());
        Acp {
            kind: spec.kind,
            spec: spec.clone(),
            rpc: Rpc::new(true),
            turns,
            session: None,
            replaying: spec.resume.is_some(),
            said: String::new(),
            thought: String::new(),
            note: None,
            skipped: Vec::new(),
            settings_left: 0,
            unasked: false,
            sent: None,
            refused: None,
            busy_wait: BUSY_WAIT,
            busy_since: None,
            busy_limit: BUSY_LIMIT,
        }
    }

    #[cfg(test)]
    fn try_again_at(&mut self, at: Instant) {
        if let Some((_, due)) = &mut self.refused {
            *due = at;
        }
    }

    fn base(&self) -> Value {
        json!({ "cwd": self.spec.dir.to_string_lossy(), "mcpServers": [] })
    }

    fn flush(&mut self, out: &mut Out) {
        self.flush_thought(out);
        if !self.said.trim().is_empty() {
            out.event(AgentEvent::text(std::mem::take(&mut self.said)));
        }
        self.said.clear();
    }

    fn flush_thought(&mut self, out: &mut Out) {
        let text = std::mem::take(&mut self.thought);
        if !text.trim().is_empty() {
            out.event(AgentEvent::Thought { text });
        }
    }

    fn fail(&mut self, error: String, out: &mut Out) {
        out.event(AgentEvent::turn_failed(error));
        out.kill = true;
    }

    fn new_session(&mut self, out: &mut Out) {
        let base = self.base();
        self.rpc
            .request("session/new", base, Req::Open { resumed: false }, out);
    }

    fn opened(&mut self, id: String, opened: &Map<String, Value>, out: &mut Out) {
        self.session = Some(id.clone());
        self.replaying = false;
        let (set, skipped) = settings_for(
            opened,
            &id,
            self.spec.model.as_deref(),
            self.spec.effort.as_deref(),
        );
        self.skipped = skipped;
        self.settings_left = set.len();
        for one in set {
            self.rpc.request(one.method, one.params, Req::Setting, out);
        }
        if self.settings_left == 0 {
            self.ready(out);
        }
    }

    fn ready(&mut self, out: &mut Out) {
        let id = self.session.clone().unwrap_or_default();
        let model = self
            .spec
            .model
            .clone()
            .filter(|_| !self.skipped.iter().any(|w| w.starts_with("model")));
        out.event(AgentEvent::started(id, model));
        if let Some(note) = self.note.take() {
            out.event(AgentEvent::Note { text: note });
        }
        for w in std::mem::take(&mut self.skipped) {
            let text = format!("{}: {w}, so it keeps its own", self.kind);
            out.event(AgentEvent::Note { text });
        }
        self.turns.ready();
        self.pump(out);
    }

    fn pump(&mut self, out: &mut Out) {
        if let Some(said) = self.turns.take(out) {
            self.prompt(said, out);
        }
    }

    fn prompt(&mut self, said: Said, out: &mut Out) {
        self.set_apart(out);
        let params =
            json!({ "sessionId": self.session, "prompt": [{ "type": "text", "text": said.text }] });
        self.sent = Some(said);
        self.rpc.request("session/prompt", params, Req::Prompt, out);
    }

    fn set_apart(&mut self, out: &mut Out) {
        if self.kind == HarnessKind::Kimi && std::mem::take(&mut self.unasked) {
            self.flush(out);
            out.event(AgentEvent::OwnTurn);
        }
    }

    fn refuses(&self, e: &str) -> bool {
        self.kind == HarnessKind::Kimi && e.contains(BUSY)
    }

    fn may_wait(&mut self) -> bool {
        let since = self.busy_since.get_or_insert_with(Instant::now);
        since.elapsed() < self.busy_limit
    }

    fn prompt_again(&mut self, out: &mut Out) {
        if let Some((said, _)) = self.refused.take() {
            self.prompt(said, out);
            out.telling.carrier_runs(true);
        }
    }
}

impl Harness for Acp {
    fn kind(&self) -> HarnessKind {
        self.kind
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            queue: true,
            interrupt: true,
            resume: true,
        }
    }
    fn start(&mut self, out: &mut Out) {
        let hello = json!({ "protocolVersion": 1, "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false } });
        self.rpc.request("initialize", hello, Req::Init, out);
    }
    fn send(&mut self, text: &str, out: &mut Out) {
        self.turns.push(text);
        self.pump(out);
    }
    fn interrupt(&mut self, out: &mut Out) -> bool {
        if let Some(id) = self.session.clone() {
            self.rpc
                .notify("session/cancel", Some(json!({ "sessionId": id })), out);
        }
        if self.refused.take().is_some() {
            self.busy_since = None;
            out.telling.turned_down();
            out.event(AgentEvent::turn_failed("cancelled"));
            self.turns.ended();
            self.pump(out);
        } else if self.kind == HarnessKind::Kimi {
            self.sent = None;
        }
        true
    }
    fn line(&mut self, line: &str, out: &mut Out) {
        match self.rpc.incoming(line) {
            Incoming::Reply {
                tag: Req::Init,
                result: Ok(r),
            } => {
                let caps = obj(r.get("agentCapabilities"));
                let how = match &self.spec.resume {
                    None => None,
                    Some(_)
                        if caps
                            .get("sessionCapabilities")
                            .and_then(|c| c.get("resume"))
                            .is_some_and(|v| !v.is_null() && v != &Value::Bool(false)) =>
                    {
                        Some("session/resume")
                    }
                    Some(_) if caps.get("loadSession") == Some(&Value::Bool(true)) => {
                        Some("session/load")
                    }
                    Some(_) => None,
                };
                match (how, self.spec.resume.clone()) {
                    (Some(how), Some(id)) => {
                        let mut params = self.base();
                        params["sessionId"] = json!(id);
                        self.rpc
                            .request(how, params, Req::Open { resumed: true }, out);
                    }
                    _ => self.new_session(out),
                }
            }
            Incoming::Reply {
                tag: Req::Open { resumed: true },
                result,
            } => match result {
                Ok(r) => {
                    let id = self.spec.resume.clone().unwrap_or_default();
                    self.opened(id, obj(Some(&r)), out);
                }
                Err(e) => {
                    // A session the harness no longer has: start a fresh one and say why in the log.
                    self.note = Some(format!(
                        "couldn't resume {} ({e}): started a fresh session",
                        self.spec.resume.as_deref().unwrap_or("")
                    ));
                    self.new_session(out);
                }
            },
            Incoming::Reply {
                tag: Req::Open { resumed: false },
                result: Ok(r),
            } => match s(r.get("sessionId")) {
                Some(id) => {
                    let id = id.to_owned();
                    self.opened(id, obj(Some(&r)), out);
                }
                None => self.fail("session/new started no session".into(), out),
            },
            Incoming::Reply {
                tag: Req::Setting,
                result: Ok(_),
            } => {
                self.settings_left = self.settings_left.saturating_sub(1);
                if self.settings_left == 0 {
                    self.ready(out);
                }
            }
            Incoming::Reply {
                tag: Req::Init | Req::Open { .. } | Req::Setting,
                result: Err(e),
            } => self.fail(e, out),
            Incoming::Reply {
                tag: Req::Prompt,
                result: Err(e),
            } if self.refuses(&e) && self.sent.is_some() && self.may_wait() => {
                let due = Instant::now() + self.busy_wait;
                self.refused = self.sent.take().map(|said| (said, due));
                out.telling.carrier_runs(false);
            }
            Incoming::Reply {
                tag: Req::Prompt,
                result,
            } => {
                self.busy_since = None;
                let e = match result {
                    Ok(r) => {
                        self.flush(out);
                        self.unasked = false;
                        match s(r.get("stopReason")).unwrap_or("end_turn") {
                            "end_turn" => AgentEvent::turn_ok(),
                            stop => AgentEvent::turn_failed(stop),
                        }
                    }
                    Err(e) if self.refuses(&e) => {
                        out.telling.turned_down();
                        AgentEvent::turn_failed(match self.sent {
                            None => "cancelled",
                            Some(_) => BUSY_TOO_LONG,
                        })
                    }
                    Err(e) => AgentEvent::turn_failed(e),
                };
                out.event(e);
                self.turns.ended();
                self.pump(out);
            }
            Incoming::Request { id, method, params } => {
                if method == "session/request_permission" {
                    let answer =
                        permission_answer(&params, self.spec.permission == Permission::Bypass);
                    self.rpc.reply(id, answer, out);
                } else {
                    self.rpc
                        .reply_error(id, &format!("kiwi doesn't serve {method}"), out);
                }
            }
            Incoming::Notification { method, params } => {
                if method != "session/update" || self.replaying {
                    return;
                }
                if let (Some(mine), Some(theirs)) = (&self.session, s(params.get("sessionId")))
                    && mine != theirs
                {
                    return;
                }
                let update = obj(params.get("update"));
                let kind = s(update.get("sessionUpdate"));
                self.unasked |= matches!(kind, Some("agent_message_chunk" | "tool_call"));
                match kind {
                    Some("agent_message_chunk") => {
                        self.flush_thought(out);
                        self.said
                            .push_str(s(obj(update.get("content")).get("text")).unwrap_or(""));
                    }
                    Some("agent_thought_chunk") => {
                        if !self.said.trim().is_empty() {
                            self.flush(out);
                        }
                        self.thought
                            .push_str(s(obj(update.get("content")).get("text")).unwrap_or(""));
                    }
                    Some("tool_call") => {
                        self.flush(out);
                        let title = s(update.get("title")).unwrap_or("tool");
                        out.event(AgentEvent::tool(
                            s(update.get("toolCallId")).unwrap_or(""),
                            s(update.get("kind")).unwrap_or("tool"),
                            tool_summary(title, update.get("rawInput").unwrap_or(&Value::Null)),
                        ));
                        if let Some(e) = tool_detail(update, false) {
                            out.event(e);
                        }
                    }
                    Some("tool_call_update") => {
                        if let Some(e) = tool_detail(update, true) {
                            out.event(e);
                        }
                    }
                    Some("usage_update") => self.prompt_again(out),
                    _ => {}
                }
            }
            Incoming::Other => {}
        }
    }
    fn tick(&mut self, out: &mut Out) {
        let due = |(_, at): &(Said, Instant)| Instant::now() >= *at;
        if self.refused.as_ref().is_some_and(due) {
            self.prompt_again(out);
        }
    }
    fn waiting_since(&self) -> Option<Instant> {
        self.busy_since
    }
    fn waits_since(&mut self, since: Option<Instant>) {
        self.busy_since = since;
    }
    fn closed(&mut self, out: &mut Out) {
        if self.refused.is_some() || !self.turns.busy() {
            self.set_apart(out);
        }
        if self.refused.take().is_some() {
            out.event(AgentEvent::turn_failed("session/prompt: the agent exited"));
        } else {
            self.busy_since = None;
        }
        for (_, error) in self.rpc.drain() {
            out.event(AgentEvent::turn_failed(error));
        }
    }
    fn session_id(&self) -> Option<&str> {
        self.session.as_deref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::Peer;

    fn spec(kind: HarnessKind) -> SessionSpec {
        SessionSpec::new(kind, format!("/bin/{kind}"), "/work", "read the channel")
    }

    fn config() -> Value {
        json!([
            { "id": "model", "category": "model", "type": "select", "currentValue": "gemini-4-neon", "options": [{ "value": "gemini-4-neon" }, { "value": "claude-opus-5-5" }] },
            { "id": "thought_level", "category": "thought_level", "type": "select", "currentValue": "high", "options": [{ "value": "low" }, { "value": "high" }] },
        ])
    }

    /// The TypeScript tests' `acpServer`: `more` may answer a row first and return true.
    fn acp_server(mut more: impl FnMut(&Value, &mut dyn FnMut(Value)) -> bool + 'static) -> Peer {
        let mut n = 0;
        Peer::new(move |row, say| {
            if more(row, say) {
                return;
            }
            let id = &row["id"];
            match row["method"].as_str() {
                Some("initialize") => say(
                    json!({ "jsonrpc": "2.0", "id": id, "result": { "protocolVersion": 1, "agentCapabilities": { "loadSession": true, "sessionCapabilities": { "resume": {} } } } }),
                ),
                Some("session/new") => say(
                    json!({ "jsonrpc": "2.0", "id": id, "result": { "sessionId": "a-1", "configOptions": config() } }),
                ),
                Some("session/set_config_option") => say(
                    json!({ "jsonrpc": "2.0", "id": id, "result": { "configOptions": config() } }),
                ),
                Some("session/prompt") => {
                    n += 1;
                    let sid = &row["params"]["sessionId"];
                    let update = |sid: &Value, u: Value| json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": sid, "update": u } });
                    say(update(
                        sid,
                        json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "title": "kiwi status", "kind": "execute" }),
                    ));
                    say(update(
                        sid,
                        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Hel" } }),
                    ));
                    say(update(
                        &json!("child"),
                        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "noise" } }),
                    ));
                    say(update(
                        sid,
                        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": format!("lo {n}") } }),
                    ));
                    say(
                        json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } }),
                    );
                }
                _ => {}
            }
        })
    }

    fn whole_turn() -> Vec<AgentEvent> {
        vec![
            AgentEvent::started("a-1", None),
            AgentEvent::tool("t1", "execute", "kiwi status"),
            AgentEvent::text("Hello 1"),
            AgentEvent::turn_ok(),
        ]
    }

    #[test]
    fn each_starts_its_acp_server_the_way_its_docs_say() {
        assert_eq!(argv(HarnessKind::Agy, "/bin/agy"), ["/bin/agy", "acp"]);
        assert_eq!(
            argv(HarnessKind::Grok, "/bin/grok"),
            ["/bin/grok", "agent", "stdio"]
        );
        assert_eq!(
            argv(HarnessKind::Cursor, "/bin/cursor-agent"),
            ["/bin/cursor-agent", "acp"]
        );
    }

    #[test]
    fn kimi_grok_cursor_mimo_and_mcode_each_run_a_whole_acp_session() {
        for kind in [
            HarnessKind::Kimi,
            HarnessKind::Grok,
            HarnessKind::Cursor,
            HarnessKind::Mimo,
            HarnessKind::Mcode,
        ] {
            let mut peer = acp_server(|_, _| false);
            let mut a = Acp::new(&spec(kind));
            assert_eq!(a.kind(), kind);
            assert_eq!(peer.run(&mut a, |a, out| a.start(out)), whole_turn());
        }
    }

    #[test]
    fn a_tools_input_and_output_and_the_agents_thinking_are_reported() {
        let mut peer = acp_server(|row, say| {
            if row["method"] != "session/prompt" {
                return false;
            }
            for u in [
                json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "Let me " } }),
                json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "look." } }),
                json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Run ls", "kind": "execute", "rawInput": { "command": "ls" }, "status": "in_progress" }),
                json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed", "content": [{ "type": "content", "content": { "type": "text", "text": "a.ts" } }] }),
                json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t2", "status": "failed", "rawOutput": { "output": "no" } }),
                json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Done." } }),
            ] {
                say(
                    json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "a-1", "update": u } }),
                );
            }
            say(
                json!({ "jsonrpc": "2.0", "id": row["id"], "result": { "stopReason": "end_turn" } }),
            );
            true
        });
        let mut a = Acp::new(&spec(HarnessKind::Agy));
        let got = peer.run(&mut a, |a, out| a.start(out));
        let detail =
            |id: &str, input: Option<Value>, output: Option<&str>, ok| AgentEvent::ToolDetail {
                id: id.into(),
                title: None,
                input,
                output: output.map(str::to_owned),
                ok,
            };
        assert_eq!(
            got[1..],
            [
                AgentEvent::Thought {
                    text: "Let me look.".into()
                },
                AgentEvent::tool("t1", "execute", "Run ls ls"),
                detail("t1", Some(json!({ "command": "ls" })), None, None),
                detail("t1", None, Some("a.ts"), Some(true)),
                detail("t2", None, Some("no"), Some(false)),
                AgentEvent::text("Done."),
                AgentEvent::turn_ok(),
            ]
        );
    }

    #[test]
    fn permission_picks_the_right_option() {
        let p = json!({ "options": [{ "kind": "allow_once", "optionId": "a1" }, { "kind": "allow_always", "optionId": "a2" }, { "kind": "reject_once", "optionId": "r1" }] });
        let p = p.as_object().unwrap();
        assert_eq!(
            permission_answer(p, true),
            json!({ "outcome": { "outcome": "selected", "optionId": "a2" } })
        );
        assert_eq!(
            permission_answer(p, false),
            json!({ "outcome": { "outcome": "selected", "optionId": "r1" } })
        );
        assert_eq!(
            permission_answer(&Map::new(), true),
            json!({ "outcome": { "outcome": "cancelled" } })
        );
    }

    #[test]
    fn model_and_effort_go_on_the_session_as_the_config_options_it_offers() {
        let opened = json!({ "configOptions": config() });
        let opened = opened.as_object().unwrap();
        let (set, skipped) = settings_for(opened, "a-1", Some("claude-opus-5-5"), Some("low"));
        assert_eq!(
            set,
            [
                Setting {
                    method: "session/set_config_option",
                    params: json!({ "sessionId": "a-1", "configId": "model", "value": "claude-opus-5-5" })
                },
                Setting {
                    method: "session/set_config_option",
                    params: json!({ "sessionId": "a-1", "configId": "thought_level", "value": "low" })
                },
            ]
        );
        assert!(skipped.is_empty());
        assert_eq!(
            settings_for(opened, "a-1", Some("gpt-9"), None).1,
            ["model gpt-9 isn't one it offers (gemini-4-neon, claude-opus-5-5)"]
        );
        assert_eq!(
            settings_for(&Map::new(), "a-1", None, Some("high")).1,
            ["it takes no effort"]
        );
        assert_eq!(settings_for(opened, "a-1", None, None), (vec![], vec![]));
    }

    #[test]
    fn one_session_model_set_before_the_brief_chunks_join_other_sessions_ignored() {
        let mut peer = acp_server(|_, _| false);
        let mut sp = spec(HarnessKind::Agy);
        sp.model = Some("claude-opus-5-5".into());
        sp.permission = Permission::Bypass;
        let mut a = Acp::new(&sp);
        let first = peer.run(&mut a, |a, out| a.start(out));
        assert_eq!(
            first[0],
            AgentEvent::started("a-1", Some("claude-opus-5-5".into()))
        );
        assert_eq!(first[1..], whole_turn()[1..]);
        let second = peer.run(&mut a, |a, out| a.send("again", out));
        assert_eq!(
            second,
            [
                AgentEvent::tool("t1", "execute", "kiwi status"),
                AgentEvent::text("Hello 2"),
                AgentEvent::turn_ok()
            ]
        );
        let methods = peer.methods();
        let at = |m: &str| methods.iter().position(|x| x == m).unwrap();
        assert!(at("session/set_config_option") < at("session/prompt"));
        assert_eq!(methods.iter().filter(|m| *m == "session/new").count(), 1);
        assert!(peer.seen.iter().all(|r| r["jsonrpc"] == "2.0"));
        assert_eq!(a.session_id(), Some("a-1"));
    }

    #[test]
    fn a_model_it_doesnt_offer_is_said_in_the_log_and_the_session_keeps_its_own() {
        let mut peer = acp_server(|_, _| false);
        let mut sp = spec(HarnessKind::Opencode);
        sp.model = Some("gpt-9".into());
        let mut a = Acp::new(&sp);
        let got = peer.run(&mut a, |a, out| a.start(out));
        assert_eq!(got[0], AgentEvent::started("a-1", None));
        assert_eq!(
            got[1],
            AgentEvent::Note {
                text: "opencode: model gpt-9 isn't one it offers (gemini-4-neon, claude-opus-5-5), so it keeps its own".into()
            }
        );
        assert!(
            !peer
                .methods()
                .contains(&"session/set_config_option".to_owned())
        );
    }

    #[test]
    fn resume_reopens_the_session_without_replaying_it() {
        let mut peer = acp_server(|row, say| {
            if row["method"] != "session/resume" {
                return false;
            }
            say(
                json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "a-old", "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "old history" } } } }),
            );
            say(json!({ "jsonrpc": "2.0", "id": row["id"], "result": {} }));
            true
        });
        let mut sp = spec(HarnessKind::Agy);
        sp.resume = Some("a-old".into());
        let mut a = Acp::new(&sp);
        let got = peer.run(&mut a, |a, out| a.start(out));
        assert_eq!(got[0], AgentEvent::started("a-old", None));
        assert_eq!(
            got.iter()
                .filter(|e| matches!(e, AgentEvent::Text { .. }))
                .collect::<Vec<_>>(),
            [&AgentEvent::text("Hello 1")]
        );
        assert!(!peer.methods().contains(&"session/new".to_owned()));
    }

    #[test]
    fn a_session_that_cant_be_resumed_starts_fresh_and_says_so() {
        let mut peer = acp_server(|row, say| {
            if row["method"] != "session/resume" {
                return false;
            }
            say(
                json!({ "jsonrpc": "2.0", "id": row["id"], "error": { "code": -32002, "message": "session not found" } }),
            );
            true
        });
        let mut sp = spec(HarnessKind::Opencode);
        sp.resume = Some("a-gone".into());
        let mut a = Acp::new(&sp);
        let got = peer.run(&mut a, |a, out| a.start(out));
        assert_eq!(got[0], AgentEvent::started("a-1", None));
        assert_eq!(
            got[1],
            AgentEvent::Note {
                text: "couldn't resume a-gone (session/resume: session not found): started a fresh session".into()
            }
        );
    }

    #[test]
    fn a_failed_handshake_ends_the_turn_with_the_error_and_ends_the_process() {
        let mut peer = Peer::new(|row, say| {
            if row["method"] == "initialize" {
                say(
                    json!({ "jsonrpc": "2.0", "id": row["id"], "error": { "code": -32000, "message": "not signed in" } }),
                );
            }
        });
        let mut a = Acp::new(&spec(HarnessKind::Agy));
        assert_eq!(
            peer.run(&mut a, |a, out| a.start(out)),
            [AgentEvent::turn_failed("initialize: not signed in")]
        );
        assert!(peer.killed);
    }

    fn busy_twice(message: &'static str) -> Peer {
        let mut prompts = 0;
        acp_server(move |row, say| {
            prompts += usize::from(row["method"] == "session/prompt");
            if row["method"] != "session/prompt" || !(2..=3).contains(&prompts) {
                return false;
            }
            say(
                json!({ "jsonrpc": "2.0", "id": row["id"], "error": { "code": -32600, "message": message, "data": { "code": "turn.agent_busy" } } }),
            );
            true
        })
    }

    const REFUSAL: &str = "Invalid request: another turn is already in progress";

    fn told(update: Value) -> String {
        json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "a-1", "update": update } }).to_string()
    }

    fn prompts(peer: &Peer) -> Vec<&str> {
        let sent = peer.seen.iter().filter(|r| r["method"] == "session/prompt");
        sent.filter_map(|r| r["params"]["prompt"][0]["text"].as_str())
            .collect()
    }

    #[test]
    fn a_message_refused_while_the_agent_runs_a_turn_of_its_own_waits_for_that_turn() {
        let mut peer = busy_twice(REFUSAL);
        let mut a = Acp::new(&spec(HarnessKind::Kimi));
        peer.run(&mut a, |a, out| a.start(out));
        assert_eq!(peer.run(&mut a, |a, out| a.send("look at #12", out)), []);
        assert_eq!(peer.run(&mut a, |a, out| a.send("and #13", out)), []);
        assert_eq!(prompts(&peer), ["read the channel", "look at #12"]);
        let over = told(json!({ "sessionUpdate": "usage_update", "used": 1, "size": 2 }));
        assert_eq!(peer.run(&mut a, |a, out| a.line(&over, out)), []);
        let own = told(
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "The build is stopped." } }),
        );
        assert_eq!(peer.run(&mut a, |a, out| a.line(&own, out)), []);
        let turn = |n: u32| {
            [
                AgentEvent::tool("t1", "execute", "kiwi status"),
                AgentEvent::text(format!("Hello {n}")),
                AgentEvent::turn_ok(),
            ]
        };
        let own = [
            AgentEvent::text("The build is stopped."),
            AgentEvent::OwnTurn,
        ];
        assert_eq!(
            peer.run(&mut a, |a, out| a.line(&over, out)),
            own.into_iter()
                .chain(turn(2))
                .chain(turn(3))
                .collect::<Vec<_>>()
        );
        assert_eq!(
            prompts(&peer)[1..],
            ["look at #12", "look at #12", "look at #12", "and #13"]
        );
        assert_eq!(peer.run(&mut a, |a, out| a.line(&over, out)), []);
        assert_eq!(prompts(&peer).len(), 5);
    }

    #[test]
    fn a_refused_message_is_tried_again_when_the_agent_never_says_its_turn_is_over() {
        let mut peer = busy_twice(REFUSAL);
        let mut a = Acp::new(&spec(HarnessKind::Kimi));
        peer.run(&mut a, |a, out| a.start(out));
        assert_eq!(peer.run(&mut a, |a, out| a.send("look at #12", out)), []);
        assert_eq!(peer.run(&mut a, |a, out| a.tick(out)), []);
        assert_eq!(prompts(&peer).len(), 2, "it waits before it tries again");
        a.busy_wait = Duration::ZERO;
        a.try_again_at(Instant::now());
        assert_eq!(peer.run(&mut a, |a, out| a.tick(out)), []);
        assert_eq!(prompts(&peer).len(), 3);
        let got = peer.run(&mut a, |a, out| a.tick(out));
        assert_eq!(got.last(), Some(&AgentEvent::turn_ok()));
        assert_eq!(prompts(&peer).len(), 4);
        assert_eq!(peer.run(&mut a, |a, out| a.tick(out)), []);
        assert_eq!(prompts(&peer).len(), 4);
    }

    #[test]
    fn a_message_refused_for_too_long_is_a_failed_turn_and_the_next_one_waits_again() {
        let mut peer = busy_twice(REFUSAL);
        let mut a = Acp::new(&spec(HarnessKind::Kimi));
        peer.run(&mut a, |a, out| a.start(out));
        assert_eq!(peer.run(&mut a, |a, out| a.send("look at #12", out)), []);
        a.busy_limit = Duration::ZERO;
        a.try_again_at(Instant::now());
        assert_eq!(
            peer.run(&mut a, |a, out| a.tick(out)),
            [AgentEvent::turn_failed(BUSY_TOO_LONG)]
        );
        a.try_again_at(Instant::now());
        assert_eq!(peer.run(&mut a, |a, out| a.tick(out)), []);
        assert_eq!(prompts(&peer).len(), 3, "it stops trying by itself");
        assert!(a.busy_since.is_none());
        let got = peer.run(&mut a, |a, out| a.send("look at #12", out));
        assert_eq!(got.last(), Some(&AgentEvent::turn_ok()));
    }

    #[test]
    fn kimis_own_work_before_it_refuses_a_message_for_good_does_not_prove_its_instructions() {
        for interrupted in [false, true] {
            let mut peer = busy_twice(REFUSAL);
            let mut a = Acp::new(&spec(HarnessKind::Kimi));
            peer.run(&mut a, |a, out| a.start(out));
            let mut out = Out {
                telling: crate::telling::Telling::of(None, false),
                ..Out::default()
            };
            out.telling.instructions(crate::Instructions {
                text: "INSTRUCTIONS".into(),
                ..crate::Instructions::default()
            });
            a.send("look at #12", &mut out);
            let sent: Value = serde_json::from_str(&out.writes[0]).unwrap();
            let text = sent["params"]["prompt"][0]["text"].as_str().unwrap();
            assert_eq!(text, "INSTRUCTIONS\n\nlook at #12");
            let make = json!({ "sessionUpdate": "tool_call", "toolCallId": "t9", "title": "make", "kind": "execute" });
            a.line(&told(make), &mut out);
            match interrupted {
                true => a.sent = None,
                false => a.busy_limit = Duration::ZERO,
            }
            let no = json!({ "jsonrpc": "2.0", "id": sent["id"], "error": { "message": REFUSAL } });
            a.line(&no.to_string(), &mut out);
            let why = if interrupted {
                "cancelled"
            } else {
                BUSY_TOO_LONG
            };
            assert_eq!(out.events.last(), Some(&AgentEvent::turn_failed(why)));
            assert!(!out.telling.state().1.is_yes());
            assert!(out.telling.is_due());
        }
    }

    #[test]
    fn an_interrupt_ends_the_wait_of_a_refused_message() {
        let mut peer = busy_twice(REFUSAL);
        let mut a = Acp::new(&spec(HarnessKind::Kimi));
        peer.run(&mut a, |a, out| a.start(out));
        assert_eq!(peer.run(&mut a, |a, out| a.send("look at #12", out)), []);
        let cancelled = |a: &mut Acp, out: &mut Out| {
            a.interrupt(out);
        };
        assert_eq!(
            peer.run(&mut a, cancelled),
            [AgentEvent::turn_failed("cancelled")]
        );
        let over = told(json!({ "sessionUpdate": "usage_update", "used": 1, "size": 2 }));
        assert_eq!(peer.run(&mut a, |a, out| a.line(&over, out)), []);
        assert_eq!(prompts(&peer).len(), 2, "it isn't sent again");
    }

    #[test]
    fn an_interrupt_just_before_a_refusal_ends_the_wait_as_well() {
        let mut peer = busy_twice(REFUSAL);
        let mut a = Acp::new(&spec(HarnessKind::Kimi));
        peer.run(&mut a, |a, out| a.start(out));
        let both = |a: &mut Acp, out: &mut Out| {
            a.send("look at #12", out);
            a.interrupt(out);
        };
        assert_eq!(
            peer.run(&mut a, both),
            [AgentEvent::turn_failed("cancelled")]
        );
        assert!(a.refused.is_none());
        assert_eq!(prompts(&peer).len(), 2);
    }

    #[test]
    fn an_exit_while_a_message_waits_is_a_failed_turn_and_the_next_process_keeps_the_clock() {
        let mut peer = busy_twice(REFUSAL);
        let mut a = Acp::new(&spec(HarnessKind::Kimi));
        peer.run(&mut a, |a, out| a.start(out));
        assert_eq!(peer.run(&mut a, |a, out| a.send("look at #12", out)), []);
        let mut out = Out::default();
        a.closed(&mut out);
        assert_eq!(
            out.events,
            [AgentEvent::turn_failed("session/prompt: the agent exited")]
        );
        let since = a.waiting_since();
        assert!(since.is_some());

        let mut peer = acp_server(|row, say| {
            let prompt = row["method"] == "session/prompt";
            if prompt {
                say(json!({ "jsonrpc": "2.0", "id": row["id"], "error": { "message": REFUSAL } }));
            }
            prompt
        });
        let mut next = Acp::new(&spec(HarnessKind::Kimi));
        next.waits_since(since);
        next.busy_limit = Duration::from_millis(50);
        std::thread::sleep(Duration::from_millis(60));
        let got = peer.run(&mut next, |a, out| a.start(out));
        assert_eq!(got.last(), Some(&AgentEvent::turn_failed(BUSY_TOO_LONG)));

        let mut idle = Acp::new(&spec(HarnessKind::Kimi));
        idle.waits_since(since);
        idle.closed(&mut Out::default());
        assert!(idle.waiting_since().is_none());
    }

    #[test]
    fn what_kimi_did_on_its_own_before_an_exit_is_marked_as_its_own() {
        let make = told(
            json!({ "sessionUpdate": "tool_call", "toolCallId": "t9", "title": "make", "kind": "execute" }),
        );
        let marked = |kind: HarnessKind, waits: bool| {
            let mut peer = busy_twice(REFUSAL);
            let mut a = Acp::new(&spec(kind));
            peer.run(&mut a, |a, out| a.start(out));
            if waits {
                assert_eq!(peer.run(&mut a, |a, out| a.send("look at #12", out)), []);
            }
            peer.run(&mut a, |a, out| a.line(&make, out));
            let mut out = Out::default();
            a.closed(&mut out);
            out.events
        };
        let failed = AgentEvent::turn_failed("session/prompt: the agent exited");
        assert_eq!(
            marked(HarnessKind::Kimi, true),
            [AgentEvent::OwnTurn, failed]
        );
        assert_eq!(marked(HarnessKind::Kimi, false), [AgentEvent::OwnTurn]);
        assert_eq!(marked(HarnessKind::Grok, false), []);
    }

    #[test]
    fn only_kimi_has_turns_of_its_own() {
        let mut peer = busy_twice(REFUSAL);
        let mut a = Acp::new(&spec(HarnessKind::Grok));
        peer.run(&mut a, |a, out| a.start(out));
        assert_eq!(
            peer.run(&mut a, |a, out| a.send("look at #12", out)),
            [AgentEvent::turn_failed(format!(
                "session/prompt: {REFUSAL}"
            ))]
        );
    }

    #[test]
    fn any_other_refusal_is_a_failed_turn() {
        let mut peer = busy_twice("not signed in");
        let mut a = Acp::new(&spec(HarnessKind::Kimi));
        peer.run(&mut a, |a, out| a.start(out));
        assert_eq!(
            peer.run(&mut a, |a, out| a.send("look at #12", out)),
            [AgentEvent::turn_failed("session/prompt: not signed in")]
        );
    }

    #[test]
    fn interrupt_cancels_the_session() {
        let mut peer = acp_server(|_, _| false);
        let mut a = Acp::new(&spec(HarnessKind::Agy));
        peer.run(&mut a, |a, out| a.start(out));
        let mut out = Out::default();
        assert!(a.interrupt(&mut out));
        assert_eq!(
            serde_json::from_str::<Value>(&out.writes[0]).unwrap(),
            json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "a-1" } })
        );
    }
}
