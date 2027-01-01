//! pi, headless over `pi --mode rpc`. Port of `src/headless/pi.ts`.

use crate::kind::HarnessKind;
use crate::protocol::{Harness, Out, Turns, obj, parse, s, tool_summary};
use crate::spec::{AgentEvent, Capabilities, Permission, Said, SessionSpec};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

const ASKS: [&str; 4] = ["select", "confirm", "input", "editor"];

pub fn argv(spec: &SessionSpec) -> Vec<String> {
    let mut a = vec![spec.bin_str(), "--mode".into(), "rpc".into()];
    for (flag, v) in [
        ("--session", &spec.resume),
        ("--model", &spec.model),
        ("--thinking", &spec.effort),
    ] {
        if let Some(v) = v {
            a.push(flag.into());
            a.push(v.clone());
        }
    }
    a
}

/// Answers an extension's question: confirm follows the permission, other dialogs are dismissed.
pub fn answer(request: &Map<String, Value>, allow: bool) -> Option<Value> {
    let method = s(request.get("method")).filter(|m| ASKS.contains(m))?;
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    Some(if method == "confirm" {
        json!({ "type": "extension_ui_response", "id": id, "confirmed": allow })
    } else {
        json!({ "type": "extension_ui_response", "id": id, "cancelled": true })
    })
}

#[derive(Debug, Clone, Copy)]
enum Req {
    State,
    Prompt,
}

pub struct Pi {
    spec: SessionSpec,
    turns: Turns,
    session: Option<String>,
    said: String,
    failed: Option<String>,
    next: u64,
    waiting: HashMap<String, Req>,
}

impl Pi {
    pub fn new(spec: &SessionSpec) -> Self {
        let mut turns = Turns::default();
        turns.push(spec.first());
        Pi {
            spec: spec.clone(),
            turns,
            session: None,
            said: String::new(),
            failed: None,
            next: 0,
            waiting: HashMap::new(),
        }
    }

    fn ask(&mut self, mut command: Map<String, Value>, tag: Req, out: &mut Out) {
        self.next += 1;
        let id = format!("k{}", self.next);
        command.insert("id".into(), json!(id));
        self.waiting.insert(id, tag);
        out.write_json(Value::Object(command));
    }

    fn flush(&mut self, out: &mut Out) {
        if !self.said.trim().is_empty() {
            out.event(AgentEvent::text(std::mem::take(&mut self.said)));
        }
        self.said.clear();
    }

    fn end(&mut self, e: AgentEvent, out: &mut Out) {
        out.event(e);
        self.turns.ended();
        self.pump(out);
    }

    fn settle(&mut self, aborted: bool, out: &mut Out) {
        self.flush(out);
        let failed = self.failed.take();
        let error = if aborted {
            Some("aborted".to_owned())
        } else {
            failed
        };
        self.end(
            error
                .map(AgentEvent::turn_failed)
                .unwrap_or_else(AgentEvent::turn_ok),
            out,
        );
    }

    fn pump(&mut self, out: &mut Out) {
        if let Some(Said { text, .. }) = self.turns.take(out) {
            let mut cmd = Map::new();
            cmd.insert("type".into(), json!("prompt"));
            cmd.insert("message".into(), json!(text));
            self.ask(cmd, Req::Prompt, out);
        }
    }

    fn answered(&mut self, tag: Req, row: &Map<String, Value>, out: &mut Out) {
        match tag {
            Req::State => {
                let data = obj(row.get("data"));
                self.session = s(data.get("sessionId"))
                    .map(str::to_owned)
                    .or(self.spec.resume.clone());
                let model = s(obj(data.get("model")).get("id"))
                    .map(str::to_owned)
                    .or(self.spec.model.clone());
                out.event(AgentEvent::started(
                    self.session.clone().unwrap_or_default(),
                    model,
                ));
                self.turns.ready();
                self.pump(out);
            }
            Req::Prompt => {
                if row.get("success") != Some(&Value::Bool(true)) {
                    let e = s(row.get("error"))
                        .unwrap_or("pi refused the prompt")
                        .to_owned();
                    out.telling.turned_down();
                    self.end(AgentEvent::turn_failed(e), out);
                } else if s(obj(row.get("data")).get("disposition")) == Some("handled") {
                    self.settle(false, out);
                }
            }
        }
    }
}

impl Harness for Pi {
    fn kind(&self) -> HarnessKind {
        HarnessKind::Pi
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            queue: true,
            interrupt: true,
            resume: true,
        }
    }
    fn start(&mut self, out: &mut Out) {
        let mut cmd = Map::new();
        cmd.insert("type".into(), json!("get_state"));
        self.ask(cmd, Req::State, out);
    }
    fn send(&mut self, text: &str, out: &mut Out) {
        self.turns.push(text);
        self.pump(out);
    }
    fn interrupt(&mut self, out: &mut Out) -> bool {
        out.write_json(json!({ "type": "abort" }));
        true
    }
    fn line(&mut self, line: &str, out: &mut Out) {
        // pi writes only protocol records to stdout; a stray line is skipped, not fatal.
        let Some(row) = parse(line) else { return };
        match s(row.get("type")) {
            Some("response") => {
                if let Some(tag) = s(row.get("id")).and_then(|id| self.waiting.remove(id)) {
                    self.answered(tag, &row, out);
                }
            }
            Some("extension_ui_request") => {
                if let Some(a) = answer(&row, self.spec.permission == Permission::Bypass) {
                    out.write_json(a);
                }
            }
            Some("message_update") => {
                let e = obj(row.get("assistantMessageEvent"));
                match s(e.get("type")) {
                    Some("thinking_end") => {
                        self.flush(out);
                        if let Some(text) = s(e.get("content")) {
                            out.event(AgentEvent::Thought { text: text.into() });
                        }
                    }
                    Some("text_delta") => self.said.push_str(s(e.get("delta")).unwrap_or("")),
                    Some("error") => {
                        let why = s(obj(e.get("error")).get("errorMessage"))
                            .or(s(e.get("error")))
                            .or(s(e.get("reason")));
                        self.failed = Some(why.unwrap_or("pi's model call failed").to_owned());
                    }
                    _ => {}
                }
            }
            Some("tool_execution_start") => {
                self.flush(out);
                let said = s(row.get("toolName")).unwrap_or("tool");
                let mut name: String = said.chars().take(1).flat_map(char::to_uppercase).collect();
                name.extend(said.chars().skip(1));
                out.event(AgentEvent::tool(
                    s(row.get("toolCallId")).unwrap_or(""),
                    name.clone(),
                    tool_summary(&name, row.get("args").unwrap_or(&Value::Null)),
                ));
                if let Some(input) = row.get("args").filter(|a| a.is_object()) {
                    out.event(AgentEvent::ToolDetail {
                        id: s(row.get("toolCallId")).unwrap_or("").to_owned(),
                        title: None,
                        input: Some(input.clone()),
                        output: None,
                        ok: None,
                    });
                }
            }
            Some("tool_execution_end") => {
                let said: Vec<&str> = obj(row.get("result"))
                    .get("content")
                    .and_then(Value::as_array)
                    .map(|c| c.iter().filter_map(|c| s(c.get("text"))).collect())
                    .unwrap_or_default();
                out.event(AgentEvent::ToolDetail {
                    id: s(row.get("toolCallId")).unwrap_or("").to_owned(),
                    title: None,
                    input: None,
                    output: (!said.is_empty()).then(|| said.join("\n")),
                    ok: Some(row.get("isError") != Some(&Value::Bool(true))),
                });
            }
            Some("auto_retry_end") if row.get("success") == Some(&Value::Bool(false)) => {
                if let Some(e) = s(row.get("finalError")) {
                    self.failed = Some(e.to_owned());
                }
            }
            Some("agent_settled") => {
                self.settle(row.get("aborted") == Some(&Value::Bool(true)), out)
            }
            _ => {}
        }
    }
    fn closed(&mut self, out: &mut Out) {
        let mut left: Vec<_> = self.waiting.drain().collect();
        left.sort_by(|a, b| a.0.cmp(&b.0));
        for (_, tag) in left {
            out.event(AgentEvent::turn_failed("pi exited"));
            if matches!(tag, Req::State) {
                out.kill = true;
            }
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

    fn spec() -> SessionSpec {
        SessionSpec::new(HarnessKind::Pi, "/bin/pi", "/work", "read the channel")
    }

    #[derive(Default, Clone, Copy)]
    struct Opts {
        handled: bool,
        fail: Option<&'static str>,
        ask: bool,
    }

    fn detail(input: Option<Value>, output: Option<&str>, ok: Option<bool>) -> AgentEvent {
        AgentEvent::ToolDetail {
            id: "t1".into(),
            title: None,
            input,
            output: output.map(str::to_owned),
            ok,
        }
    }

    fn given() -> AgentEvent {
        detail(Some(json!({ "command": "kiwi status" })), None, None)
    }

    fn gave() -> AgentEvent {
        detail(None, Some("all well"), Some(true))
    }

    fn pi_server(opts: Opts) -> Peer {
        let mut n = 0;
        Peer::new(move |row, say| {
            let id = &row["id"];
            match row["type"].as_str() {
                Some("get_state") => say(
                    json!({ "type": "response", "command": "get_state", "id": id, "success": true,
                    "data": { "sessionId": "pi-1", "sessionFile": "/s/pi-1.jsonl", "model": { "id": "claude-opus-5-5", "provider": "anthropic" }, "isStreaming": false } }),
                ),
                Some("abort") => say(
                    json!({ "type": "response", "command": "abort", "id": id, "success": true }),
                ),
                Some("prompt") => {
                    if let Some(fail) = opts.fail {
                        return say(
                            json!({ "type": "response", "command": "prompt", "id": id, "success": false, "error": fail }),
                        );
                    }
                    say(
                        json!({ "type": "response", "command": "prompt", "id": id, "success": true, "data": { "disposition": if opts.handled { "handled" } else { "started" } } }),
                    );
                    if opts.handled {
                        return;
                    }
                    n += 1;
                    say(json!({ "type": "agent_start" }));
                    if opts.ask {
                        say(
                            json!({ "type": "extension_ui_request", "id": "ui-1", "method": "confirm", "title": "Run rm?" }),
                        );
                    }
                    say(
                        json!({ "type": "tool_execution_start", "toolCallId": "t1", "toolName": "bash", "args": { "command": "kiwi status" } }),
                    );
                    say(
                        json!({ "type": "tool_execution_end", "toolCallId": "t1", "toolName": "bash", "result": { "content": [{ "type": "text", "text": "all well" }] }, "isError": false }),
                    );
                    say(
                        json!({ "type": "message_update", "assistantMessageEvent": { "type": "text_delta", "contentIndex": 0, "delta": "Hel" } }),
                    );
                    say(
                        json!({ "type": "message_update", "assistantMessageEvent": { "type": "text_delta", "contentIndex": 0, "delta": format!("lo {n}") } }),
                    );
                    say(json!({ "type": "agent_end", "messages": [], "willRetry": false }));
                    say(json!({ "type": "agent_settled", "aborted": false }));
                }
                _ => {}
            }
        })
    }

    #[test]
    fn pi_starts_in_rpc_mode_with_the_model_thinking_level_and_session_its_given() {
        assert_eq!(argv(&spec()), ["/bin/pi", "--mode", "rpc"]);
        let mut sp = spec();
        sp.model = Some("anthropic/claude-opus-5-5".into());
        sp.effort = Some("high".into());
        sp.resume = Some("pi-1".into());
        assert_eq!(
            argv(&sp),
            [
                "/bin/pi",
                "--mode",
                "rpc",
                "--session",
                "pi-1",
                "--model",
                "anthropic/claude-opus-5-5",
                "--thinking",
                "high"
            ]
        );
    }

    #[test]
    fn one_session_deltas_join_a_tool_shows_and_agent_settled_ends_the_turn() {
        let mut peer = pi_server(Opts::default());
        let mut p = Pi::new(&spec());
        assert_eq!(
            peer.run(&mut p, |p, out| p.start(out)),
            [
                AgentEvent::started("pi-1", Some("claude-opus-5-5".into())),
                AgentEvent::tool("t1", "Bash", "Bash kiwi status"),
                given(),
                gave(),
                AgentEvent::text("Hello 1"),
                AgentEvent::turn_ok()
            ]
        );
        assert_eq!(
            peer.run(&mut p, |p, out| p.send("again", out)),
            [
                AgentEvent::tool("t1", "Bash", "Bash kiwi status"),
                given(),
                gave(),
                AgentEvent::text("Hello 2"),
                AgentEvent::turn_ok()
            ]
        );
        assert_eq!(p.session_id(), Some("pi-1"));
        let prompts: Vec<_> = peer
            .seen
            .iter()
            .filter(|r| r["type"] == "prompt")
            .map(|r| r["message"].clone())
            .collect();
        assert_eq!(prompts, [json!("read the channel"), json!("again")]);
        assert!(peer.seen.iter().all(|r| r["id"].is_string()));
    }

    #[test]
    fn a_refused_prompt_ends_the_turn_with_its_error_and_a_handled_one_ends_it_at_once() {
        let mut refused = Pi::new(&spec());
        let got = pi_server(Opts {
            fail: Some("no model selected"),
            ..Opts::default()
        })
        .run(&mut refused, |p, out| p.start(out));
        assert_eq!(
            got.last(),
            Some(&AgentEvent::turn_failed("no model selected"))
        );
        let mut handled = Pi::new(&spec());
        let got = pi_server(Opts {
            handled: true,
            ..Opts::default()
        })
        .run(&mut handled, |p, out| p.start(out));
        assert_eq!(got.last(), Some(&AgentEvent::turn_ok()));
    }

    #[test]
    fn an_extensions_question_is_answered() {
        let q = |v: Value| answer(v.as_object().unwrap(), true);
        assert_eq!(
            q(json!({ "id": "u1", "method": "confirm" })),
            Some(json!({ "type": "extension_ui_response", "id": "u1", "confirmed": true }))
        );
        assert_eq!(
            answer(
                json!({ "id": "u1", "method": "confirm" })
                    .as_object()
                    .unwrap(),
                false
            ),
            Some(json!({ "type": "extension_ui_response", "id": "u1", "confirmed": false }))
        );
        assert_eq!(
            q(json!({ "id": "u2", "method": "select" })),
            Some(json!({ "type": "extension_ui_response", "id": "u2", "cancelled": true }))
        );
        assert_eq!(q(json!({ "id": "u3", "method": "notify" })), None);
        let mut sp = spec();
        sp.permission = Permission::Bypass;
        let mut peer = pi_server(Opts {
            ask: true,
            ..Opts::default()
        });
        peer.run(&mut Pi::new(&sp), |p, out| p.start(out));
        assert_eq!(
            peer.seen
                .iter()
                .find(|r| r["type"] == "extension_ui_response"),
            Some(&json!({ "type": "extension_ui_response", "id": "ui-1", "confirmed": true }))
        );
    }

    #[test]
    fn interrupt_sends_abort() {
        let mut peer = pi_server(Opts::default());
        let mut p = Pi::new(&spec());
        peer.run(&mut p, |p, out| p.start(out));
        peer.run(&mut p, |p, out| assert!(p.interrupt(out)));
        assert!(peer.seen.iter().any(|r| r["type"] == "abort"));
    }
}
