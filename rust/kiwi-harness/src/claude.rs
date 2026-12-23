//! Claude Code, headless over stream-json, the way the Agent SDK runs it. Port of `src/headless/claude.ts`.

use crate::kind::HarnessKind;
use crate::protocol::{Answered, Harness, Out, clip, obj, parse, s, tool_summary};
use crate::spec::{AgentEvent, Capabilities, SessionSpec, TurnUsage};
use serde_json::{Map, Value, json};
use std::collections::VecDeque;

const DESCRIBED_MAX: usize = 256;
pub const UNDESCRIBED: &str = "a background command";

fn descriptions(line: &str) -> Vec<String> {
    let row = parse(line).unwrap_or_default();
    let blocks = obj(row.get("message")).get("content").cloned();
    let blocks = blocks.as_ref().and_then(Value::as_array);
    blocks
        .into_iter()
        .flatten()
        .filter_map(|block| {
            let input = block.get("input")?;
            let said = s(input.get("description"))?;
            let said = clip(said);
            let command = s(input.get("command")).map(clip);
            (command.as_ref() != Some(&said)).then_some(said)
        })
        .collect()
}

pub fn argv(spec: &SessionSpec) -> Vec<String> {
    let mut a: Vec<String> = [
        &spec.bin_str()[..],
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
    ]
    .map(str::to_owned)
    .to_vec();
    let mut flag = |f: &str, v: &str| {
        a.push(f.to_owned());
        a.push(v.to_owned());
    };
    if let Some(r) = &spec.resume {
        flag("--resume", r);
    }
    if let Some(m) = &spec.model {
        flag("--model", m);
    }
    if let Some(e) = &spec.effort {
        flag("--effort", e);
    }
    if let Some(mode) = spec.permission.claude_mode() {
        flag("--permission-mode", mode);
    }
    if let Some(mcp) = spec
        .mcp
        .as_ref()
        .filter(|m| m.as_object().is_some_and(|o| !o.is_empty()))
    {
        flag("--mcp-config", &json!({ "mcpServers": mcp }).to_string());
    }
    if let Some(tool) = &spec.approval_tool {
        flag("--permission-prompt-tool", tool);
    }
    a
}

pub fn user_line(text: &str, id: &str) -> String {
    json!({ "type": "user", "uuid": id, "message": { "role": "user", "content": text } })
        .to_string()
}

fn new_id() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::fill(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    [
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..],
    ]
    .join("-")
}

fn count(v: Option<&Value>) -> f64 {
    v.and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n > 0.0)
        .unwrap_or(0.0)
}

pub fn usage_of(row: &Map<String, Value>) -> Option<TurnUsage> {
    if let Some(Value::Object(since)) = row.get("model_usage_since_last_result") {
        let models: Vec<_> = since.values().filter_map(Value::as_object).collect();
        if !models.is_empty() {
            let cost = models.iter().map(|m| count(m.get("costUSD"))).sum();
            let tokens: f64 = models
                .iter()
                .map(|m| {
                    count(m.get("inputTokens"))
                        + count(m.get("outputTokens"))
                        + count(m.get("cacheReadInputTokens"))
                        + count(m.get("cacheCreationInputTokens"))
                })
                .sum();
            return Some(TurnUsage {
                cost: Some(cost),
                tokens: Some(tokens.round() as u64),
            });
        }
    }
    let u = row.get("usage")?.as_object()?;
    let tokens = count(u.get("input_tokens"))
        + count(u.get("output_tokens"))
        + count(u.get("cache_read_input_tokens"))
        + count(u.get("cache_creation_input_tokens"));
    (tokens > 0.0).then(|| TurnUsage {
        cost: None,
        tokens: Some(tokens.round() as u64),
    })
}

/// The events one stream-json line carries. Anything kiwi doesn't read is dropped.
pub fn events(line: &str) -> Vec<AgentEvent> {
    let Some(row) = parse(line) else {
        return vec![];
    };
    let kind = row.get("type").and_then(Value::as_str);
    match kind {
        Some("system") if row.get("subtype").and_then(Value::as_str) == Some("init") => {
            match s(row.get("session_id")) {
                Some(id) => vec![AgentEvent::started(
                    id,
                    s(row.get("model")).map(str::to_owned),
                )],
                None => vec![],
            }
        }
        Some("system")
            if row.get("subtype").and_then(Value::as_str) == Some("compact_boundary") =>
        {
            vec![AgentEvent::Compacted]
        }
        Some("system")
            if row.get("subtype").and_then(Value::as_str) == Some("background_tasks_changed") =>
        {
            let tasks = row.get("tasks").and_then(Value::as_array);
            let running = tasks
                .into_iter()
                .flatten()
                .map(|t| clip(s(t.get("description")).unwrap_or(UNDESCRIBED)))
                .collect();
            vec![AgentEvent::Background { running }]
        }
        Some("assistant") => {
            let Some(content) = obj(row.get("message"))
                .get("content")
                .and_then(Value::as_array)
            else {
                return vec![];
            };
            content
                .iter()
                .filter_map(|block| {
                    let b = block.as_object()?;
                    match b.get("type").and_then(Value::as_str)? {
                        "text" => s(b.get("text")).map(AgentEvent::text),
                        "tool_use" => {
                            let name = s(b.get("name")).unwrap_or("tool");
                            Some(AgentEvent::tool(
                                s(b.get("id")).unwrap_or(""),
                                name,
                                tool_summary(name, b.get("input").unwrap_or(&Value::Null)),
                            ))
                        }
                        _ => None,
                    }
                })
                .collect()
        }
        Some("result") => {
            let ok = row.get("is_error") != Some(&Value::Bool(true));
            let result = s(row.get("result")).map(str::to_owned);
            let errors: Vec<&str> = row
                .get("errors")
                .and_then(Value::as_array)
                .map(|e| e.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let subtype = s(row.get("subtype"));
            let error = if ok {
                None
            } else if !errors.is_empty() {
                Some(errors.join("; "))
            } else {
                Some(
                    subtype
                        .filter(|s| *s != "success")
                        .map(str::to_owned)
                        .or_else(|| result.clone())
                        .unwrap_or_else(|| "the turn failed".into()),
                )
            };
            vec![AgentEvent::TurnEnd {
                ok,
                result,
                error,
                usage: usage_of(&row),
            }]
        }
        _ => vec![],
    }
}

pub struct Claude {
    brief: String,
    session: Option<String>,
    open: VecDeque<String>,
    names_answered: bool,
    described: VecDeque<String>,
}

impl Claude {
    pub fn new(spec: &SessionSpec) -> Self {
        Claude {
            brief: spec.brief.clone(),
            session: spec.resume.clone(),
            open: VecDeque::new(),
            names_answered: false,
            described: VecDeque::new(),
        }
    }

    fn say(&mut self, text: &str, out: &mut Out) {
        let id = new_id();
        out.write(user_line(text, &id));
        self.open.push_back(id);
    }

    fn answered(&mut self, result: &str) -> Answered {
        let row = parse(result).unwrap_or_default();
        let named = row.get("user_message_uuids").and_then(Value::as_array);
        self.names_answered |= named.is_some();
        let origin = s(obj(row.get("origin")).get("kind"));
        if named.is_none() && origin == Some("task-notification") {
            return Answered::These(vec![]);
        }
        if !self.names_answered {
            self.open.pop_front();
            return Answered::OldestAtLeast;
        }
        let named: Vec<&str> = named
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let is_named = |id: &String| named.contains(&id.as_str());
        let these = (0..self.open.len())
            .filter(|n| is_named(&self.open[*n]))
            .collect();
        self.open.retain(|id| !is_named(id));
        Answered::These(these)
    }
}

impl Harness for Claude {
    fn kind(&self) -> HarnessKind {
        HarnessKind::Claude
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            queue: true,
            interrupt: false,
            resume: true,
        }
    }
    fn start(&mut self, out: &mut Out) {
        let brief = std::mem::take(&mut self.brief);
        self.say(&brief, out);
    }
    fn send(&mut self, text: &str, out: &mut Out) {
        self.say(text, out);
    }
    /// Claude Code in headless mode can't interrupt a turn: stop the session and resume it.
    fn interrupt(&mut self, _out: &mut Out) -> bool {
        false
    }
    fn line(&mut self, line: &str, out: &mut Out) {
        for mut e in events(line) {
            if matches!(e, AgentEvent::Tool { .. }) {
                self.described.extend(descriptions(line));
                let over = self.described.len().saturating_sub(DESCRIBED_MAX);
                self.described.drain(..over);
            }
            if let AgentEvent::Background { running } = &mut e {
                for what in running.iter_mut().filter(|w| !self.described.contains(w)) {
                    *what = UNDESCRIBED.to_owned();
                }
            }
            if let AgentEvent::Started { session_id, .. } = &e {
                self.session = Some(session_id.clone());
            }
            if matches!(e, AgentEvent::TurnEnd { .. }) {
                out.answered = self.answered(line);
            }
            out.event(e);
        }
    }
    fn session_id(&self) -> Option<&str> {
        self.session.as_deref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::spec::Permission;

    fn spec() -> SessionSpec {
        SessionSpec::new(
            HarnessKind::Claude,
            "/usr/bin/claude",
            "/work",
            "fix the flaky test",
        )
    }

    #[test]
    fn the_argv_asks_for_stream_json_both_ways_and_carries_model_effort_mode_resume_and_mcp() {
        assert_eq!(
            argv(&spec()),
            [
                "/usr/bin/claude",
                "-p",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose"
            ]
        );
        let mut sp = spec();
        sp.model = Some("opus".into());
        sp.effort = Some("high".into());
        sp.permission = Permission::AcceptEdits;
        sp.resume = Some("s-1".into());
        sp.mcp = Some(json!({ "kiwi": { "command": "kiwi", "args": ["mcp"] } }));
        sp.approval_tool = Some("mcp__kiwi__approve".into());
        let a = argv(&sp);
        let mcp =
            json!({ "mcpServers": { "kiwi": { "command": "kiwi", "args": ["mcp"] } } }).to_string();
        assert_eq!(
            a[7..],
            [
                "--resume",
                "s-1",
                "--model",
                "opus",
                "--effort",
                "high",
                "--permission-mode",
                "acceptEdits",
                "--mcp-config",
                &mcp,
                "--permission-prompt-tool",
                "mcp__kiwi__approve"
            ]
        );
        let mut d = spec();
        d.permission = Permission::Default;
        assert!(!argv(&d).iter().any(|w| w == "--permission-mode"));
    }

    #[test]
    fn a_background_command_is_named_only_by_a_description_the_agent_gave() {
        let mut h = Claude::new(&spec());
        let mut out = Out::default();
        let calls = json!({ "type": "assistant", "message": { "content": [
            { "type": "tool_use", "id": "t1", "name": "Bash", "input": { "command": "curl -H token=x api", "description": "Fetch\nthe report" } },
            { "type": "tool_use", "id": "t2", "name": "Bash", "input": { "command": "cat /home/me/key" } },
            { "type": "tool_use", "id": "t3", "name": "Bash", "input": { "command": "sleep 9", "description": "sleep 9" } },
        ] } });
        h.line(&calls.to_string(), &mut out);
        let tasks = json!({ "type": "system", "subtype": "background_tasks_changed", "tasks": [
            { "task_id": "b1", "description": "Fetch\nthe report" },
            { "task_id": "b2", "description": "cat /home/me/key" },
            { "task_id": "b3", "description": "sleep 9" },
        ] });
        h.line(&tasks.to_string(), &mut out);
        assert_eq!(
            out.events.pop(),
            Some(AgentEvent::Background {
                running: vec![
                    "Fetch the report".into(),
                    UNDESCRIBED.into(),
                    UNDESCRIBED.into()
                ]
            })
        );
    }

    #[test]
    fn a_user_message_is_one_json_line() {
        assert_eq!(
            serde_json::from_str::<Value>(&user_line("hi", "u-1")).unwrap(),
            json!({ "type": "user", "uuid": "u-1", "message": { "role": "user", "content": "hi" } })
        );
    }

    #[test]
    fn init_assistant_text_tool_use_and_the_result_become_events_anything_else_is_dropped() {
        assert_eq!(
            events(&json!({ "type": "system", "subtype": "init", "session_id": "s-9", "model": "claude-opus-5-5" }).to_string()),
            [AgentEvent::started("s-9", Some("claude-opus-5-5".into()))]
        );
        assert_eq!(
            events(&json!({ "type": "system", "subtype": "compact_boundary", "session_id": "s-9", "compact_metadata": { "trigger": "auto", "pre_tokens": 150_000 } }).to_string()),
            [AgentEvent::Compacted]
        );
        let assistant = json!({ "type": "assistant", "message": { "content": [
            { "type": "thinking", "thinking": "…" },
            { "type": "text", "text": "Looking." },
            { "type": "tool_use", "id": "t1", "name": "Bash", "input": { "command": "bun test" } },
        ] } });
        assert_eq!(
            events(&assistant.to_string()),
            [
                AgentEvent::text("Looking."),
                AgentEvent::tool("t1", "Bash", "Bash bun test")
            ]
        );
        assert_eq!(
            events(&json!({ "type": "result", "subtype": "success", "is_error": false, "result": "Fixed." }).to_string()),
            [AgentEvent::TurnEnd { ok: true, result: Some("Fixed.".into()), error: None, usage: None }]
        );
        assert_eq!(events(&json!({ "type": "result", "subtype": "error_max_turns", "is_error": true, "errors": ["max turns"] }).to_string()), [AgentEvent::turn_failed("max turns")]);
        assert_eq!(
            events(&json!({ "type": "result", "subtype": "success", "is_error": true, "result": "Not signed in" }).to_string()),
            [AgentEvent::TurnEnd { ok: false, result: Some("Not signed in".into()), error: Some("Not signed in".into()), usage: None }]
        );
        let background = |tasks: Value| {
            let row =
                json!({ "type": "system", "subtype": "background_tasks_changed", "tasks": tasks });
            events(&row.to_string())
        };
        assert_eq!(
            background(
                json!([{ "task_id": "b1", "description": "npm test" }, { "task_id": "b2" }])
            ),
            [AgentEvent::Background {
                running: vec!["npm test".into(), UNDESCRIBED.into()]
            }]
        );
        assert_eq!(
            background(json!([])),
            [AgentEvent::Background { running: vec![] }]
        );
        assert!(events(r#"{"type":"stream_event"}"#).is_empty());
        assert!(events("not json").is_empty());
    }

    #[test]
    fn usage_sums_every_model_since_the_last_result() {
        let row = parse(
            &json!({ "type": "result", "model_usage_since_last_result": {
                "a": { "costUSD": 0.5, "inputTokens": 10, "outputTokens": 5 },
                "b": { "costUSD": 0.25, "cacheReadInputTokens": 100 },
            } })
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            usage_of(&row),
            Some(TurnUsage {
                cost: Some(0.75),
                tokens: Some(115)
            })
        );
        let row = parse(r#"{"usage":{"input_tokens":3,"output_tokens":4}}"#).unwrap();
        assert_eq!(
            usage_of(&row),
            Some(TurnUsage {
                cost: None,
                tokens: Some(7)
            })
        );
    }

    #[test]
    fn a_result_says_which_of_the_messages_given_so_far_it_answered() {
        let mut c = Claude::new(&spec());
        let mut out = Out::default();
        c.start(&mut out);
        c.send("two", &mut out);
        c.send("three", &mut out);
        let ids: Vec<String> = out
            .writes
            .iter()
            .map(|l| {
                let row = serde_json::from_str::<Value>(l).unwrap();
                row["uuid"].as_str().unwrap().to_owned()
            })
            .collect();
        assert!(ids.iter().all(|id| kiwi_id(id)), "{ids:?}");
        assert!(ids[0] != ids[1] && ids[1] != ids[2]);
        let mut ends = |list: Option<Vec<&str>>| {
            let mut out = Out::default();
            let mut row = json!({ "type": "result", "subtype": "success", "result": "ok" });
            if let Some(list) = list {
                row["user_message_uuids"] = json!(list);
            }
            c.line(&row.to_string(), &mut out);
            out.answered
        };
        assert_eq!(ends(None), Answered::OldestAtLeast);
        assert_eq!(
            ends(Some(vec!["not-ours", &ids[2]])),
            Answered::These(vec![1])
        );
        assert_eq!(ends(None), Answered::These(vec![]));
        assert_eq!(ends(Some(vec![&ids[1]])), Answered::These(vec![0]));
        assert_eq!(ends(Some(vec![&ids[1]])), Answered::These(vec![]));
    }

    fn kiwi_id(id: &str) -> bool {
        let parts: Vec<&str> = id.split('-').collect();
        parts.iter().map(|p| p.len()).eq([8, 4, 4, 4, 12]) && parts[2].starts_with('4')
    }

    #[test]
    fn a_session_sends_its_brief_first_and_keeps_the_session_id_it_starts_with() {
        let mut c = Claude::new(&spec());
        let mut out = Out::default();
        c.start(&mut out);
        c.send("and add a test", &mut out);
        let said: Vec<String> = out
            .writes
            .iter()
            .map(|l| {
                serde_json::from_str::<Value>(l).unwrap()["message"]["content"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect();
        assert_eq!(said, ["fix the flaky test", "and add a test"]);
        c.line(
            r#"{"type":"system","subtype":"init","session_id":"s-2"}"#,
            &mut out,
        );
        assert_eq!(c.session_id(), Some("s-2"));
        assert_eq!(
            c.capabilities(),
            Capabilities {
                queue: true,
                interrupt: false,
                resume: true
            }
        );
        assert!(!c.interrupt(&mut out));
    }
}
