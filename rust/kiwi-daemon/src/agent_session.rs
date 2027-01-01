//! A hosted agent's own session, for the app on this computer: what it said, the tools it ran and
//! what they gave back. Claude Code and Codex keep a transcript, which is read as it grows; every
//! other harness is taped from the events it reports. Nothing here is ever sent to a channel.

use crate::joined_activity::Env;
use crate::loops::claude::claude_dir;
use crate::loops::codex::codex_home;
use crate::loops::files::{json_line, names, tail_lines, uuid7_ms};
use crate::said::book::Mark;
use kiwi_harness::AgentEvent;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const FIRST_READ: u64 = 1024 * 1024;
const MOST_READ: u64 = 64 * 1024 * 1024;
const STEP_READ: u64 = 256 * 1024;
const TEXT_MAX: usize = 20_000;
const BODY_MAX: usize = 60_000;
const ABOUT_MAX: usize = 400;
const TAPE_MAX: u64 = 8 * 1024 * 1024;
const TAPE_KEEP: u64 = 4 * 1024 * 1024;
const TAPE_DAYS: u64 = 30;
const TAPE_EVERY: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Running,
    Done,
    Failed,
    Stopped,
}

impl State {
    fn word(self) -> &'static str {
        match self {
            State::Running => "running",
            State::Done => "done",
            State::Failed => "failed",
            State::Stopped => "stopped",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Tool {
    call: String,
    name: String,
    title: Option<String>,
    input: Value,
    output: Option<String>,
    state: State,
    ended: Option<i64>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    Prompt(String),
    Text(String),
    Thought(String),
    Tool(Tool),
    Failed(String),
    Compacted,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    id: String,
    at: i64,
    kind: Kind,
}

fn clip(text: &str, max: usize) -> (String, bool) {
    match text.char_indices().nth(max) {
        Some((end, _)) => (text[..end].to_owned(), true),
        None => (text.to_owned(), false),
    }
}

fn said<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
}

/// What a tool does, from the name each harness gives it.
fn does(name: &str) -> &'static str {
    let name = name.to_ascii_lowercase();
    match name.as_str() {
        "bash" | "shell" | "exec_command" | "execute" | "exec" | "local_shell"
        | "shell_command" | "run_shell_command" | "powershell" | "write_stdin" => "run",
        "read" | "read_file" | "view" | "view_image" | "readfile" | "notebookread" => "read",
        "edit" | "write" | "multiedit" | "apply_patch" | "notebookedit" | "write_file"
        | "delete" | "move" | "edit_file" | "replace" => "edit",
        "grep" | "glob" | "search" | "find" | "ls" | "list" | "search_files" | "toolsearch" => {
            "search"
        }
        "websearch" | "web_search" | "web_search_call" => "web",
        "webfetch" | "web_fetch" | "fetch" => "fetch",
        "task" | "agent" | "spawn_agent" => "agent",
        "todowrite" | "update_plan" | "taskcreate" | "taskupdate" => "plan",
        "think" => "think",
        _ => "tool",
    }
}

/// `mcp__github__get_me` reads as `github get_me`.
fn plain_name(name: &str) -> String {
    match name.strip_prefix("mcp__") {
        Some(rest) => rest.replacen("__", " ", 1),
        None => name.to_owned(),
    }
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The command itself, without the shell it runs in and the folder it first goes to.
fn plain_command(command: &str) -> String {
    let mut said = command.trim();
    for shell in ["/bin/zsh -lc ", "/bin/bash -lc ", "bash -lc ", "zsh -lc "] {
        if let Some(rest) = said.strip_prefix(shell) {
            let rest = rest.trim();
            said = ['\'', '"']
                .iter()
                .find_map(|q| rest.strip_prefix(*q)?.strip_suffix(*q))
                .unwrap_or(rest);
        }
    }
    if let Some((first, rest)) = said.split_once("&&")
        && first.trim_start().starts_with("cd ")
        && !rest.trim().is_empty()
    {
        said = rest.trim();
    }
    one_line(said)
}

fn command_in(input: &Value) -> Option<String> {
    for k in ["command", "cmd"] {
        match input.get(k) {
            Some(Value::String(s)) if !s.trim().is_empty() => return Some(plain_command(s)),
            Some(Value::Array(words)) => {
                let words: Vec<&str> = words.iter().filter_map(Value::as_str).collect();
                let last = words.last()?;
                return Some(plain_command(
                    &if words.len() == 3 && words[1].starts_with('-') {
                        (*last).to_owned()
                    } else {
                        words.join(" ")
                    },
                ));
            }
            _ => {}
        }
    }
    None
}

fn within(path: &str, dir: &str) -> String {
    path.strip_prefix(dir)
        .and_then(|p| p.strip_prefix(['/', '\\']))
        .filter(|p| !p.is_empty())
        .unwrap_or(path)
        .to_owned()
}

fn patched(patch: &str) -> Option<String> {
    let files: Vec<&str> = patch
        .lines()
        .filter_map(|l| {
            ["*** Update File: ", "*** Add File: ", "*** Delete File: "]
                .iter()
                .find_map(|k| l.strip_prefix(k))
        })
        .map(str::trim)
        .collect();
    (!files.is_empty()).then(|| files.join(", "))
}

/// What the tool works on: the command, the file, the pattern.
fn about(does: &str, input: &Value, dir: &str) -> Option<String> {
    if let Some(command) = command_in(input) {
        return Some(command);
    }
    if let Some(text) = input
        .as_str()
        .or_else(|| said(input, "input"))
        .or_else(|| said(input, "patch"))
    {
        return patched(text)
            .map(|p| {
                p.split(", ")
                    .map(|one| within(one, dir))
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .or_else(|| Some(one_line(text)));
    }
    let keys: &[&str] = match does {
        "search" | "web" => &["pattern", "query", "path"],
        "fetch" => &["url"],
        "agent" => &["description", "prompt"],
        "plan" => &["subject"],
        _ => &[
            "file_path",
            "filePath",
            "path",
            "notebook_path",
            "pattern",
            "query",
            "url",
            "subject",
        ],
    };
    keys.iter()
        .find_map(|k| said(input, k))
        .map(|s| within(&one_line(s), dir))
}

impl Tool {
    fn face(&self, dir: &str) -> Map<String, Value> {
        let does = does(&self.name);
        let mut out = Map::new();
        out.insert("does".into(), json!(does));
        out.insert("tool".into(), json!(plain_name(&self.name)));
        out.insert("state".into(), json!(self.state.word()));
        let title = self
            .title
            .as_deref()
            .or_else(|| said(&self.input, "description").filter(|_| does != "agent"));
        if let Some(title) = title {
            out.insert("title".into(), json!(clip(&one_line(title), ABOUT_MAX).0));
        }
        if let Some(about) = about(does, &self.input, dir) {
            out.insert("about".into(), json!(clip(&about, ABOUT_MAX).0));
        }
        if let Some(ended) = self.ended {
            out.insert("ended".into(), json!(ended));
        }
        out
    }

    fn opens(&self) -> bool {
        self.output.is_some() || !(self.input.is_null() || self.input == json!({}))
    }

    fn body(&self) -> Value {
        let input = match &self.input {
            Value::Null => None,
            Value::String(s) => Some(s.clone()),
            v => said(v, "command")
                .or_else(|| said(v, "cmd"))
                .or_else(|| said(v, "input"))
                .map(str::to_owned)
                .or_else(|| changed(v))
                .or_else(|| spelled(v)),
        };
        let mut out = Map::new();
        for (k, text) in [("input", input), ("output", self.output.clone())] {
            if let Some(text) = text {
                let (text, cut) = clip(&text, BODY_MAX);
                out.insert(k.into(), json!(text));
                if cut {
                    out.insert(format!("{k}Cut"), json!(true));
                }
            }
        }
        Value::Object(out)
    }
}

fn changed(input: &Value) -> Option<String> {
    let sign = |sign: char, text: &str| -> Vec<String> {
        text.lines().map(|l| format!("{sign}{l}")).collect()
    };
    let path = said(input, "file_path").or_else(|| said(input, "path"))?;
    let mut out = vec![path.to_owned()];
    if let Some(all) = input.get("content").and_then(Value::as_str) {
        out.extend(sign('+', all));
        return Some(out.join("\n"));
    }
    out.extend(sign('-', input.get("old_string")?.as_str()?));
    out.extend(sign('+', input.get("new_string")?.as_str()?));
    Some(out.join("\n"))
}

fn spelled(input: &Value) -> Option<String> {
    let fields = input.as_object().filter(|o| !o.is_empty())?;
    let lines: Vec<String> = fields
        .iter()
        .map(|(k, v)| match v {
            Value::String(s) => format!("{k}: {s}"),
            v => format!("{k}: {v}"),
        })
        .collect();
    Some(lines.join("\n"))
}

impl Row {
    fn to_json(&self, dir: &str) -> Value {
        let mut out = Map::new();
        out.insert("id".into(), json!(self.id));
        out.insert("at".into(), json!(self.at));
        let mut text = |kind: &str, text: &str| {
            let (text, cut) = clip(text, TEXT_MAX);
            out.insert("kind".into(), json!(kind));
            out.insert("text".into(), json!(text));
            if cut {
                out.insert("cut".into(), json!(true));
            }
        };
        match &self.kind {
            Kind::Prompt(t) => text("prompt", t),
            Kind::Text(t) => text("text", t),
            Kind::Thought(t) => text("thought", t),
            Kind::Failed(t) => text("failed", t),
            Kind::Compacted => {
                out.insert("kind".into(), json!("compacted"));
            }
            Kind::Tool(tool) => {
                out.insert("kind".into(), json!("tool"));
                out.append(&mut tool.face(dir));
                if tool.opens() {
                    out.insert("opens".into(), json!(true));
                }
            }
        }
        Value::Object(out)
    }
}

/// The rows of a session, folded from its records in order.
#[derive(Default)]
pub struct Rows {
    all: Vec<Row>,
    calls: HashMap<String, usize>,
    same_ms: (i64, u32),
}

impl Rows {
    fn push(&mut self, at: i64, kind: Kind) {
        self.same_ms = match self.same_ms {
            (ms, n) if ms == at => (ms, n + 1),
            _ => (at, 0),
        };
        let id = match &kind {
            Kind::Tool(t) if !t.call.is_empty() => format!("{at}:{}", t.call),
            _ => format!("{at}:{}", self.same_ms.1),
        };
        self.all.push(Row { id, at, kind });
    }

    fn text(&mut self, at: i64, text: &str, kind: fn(String) -> Kind) {
        if !text.trim().is_empty() {
            self.push(at, kind(text.trim().to_owned()));
        }
    }

    fn prompt(&mut self, at: i64, text: &str) {
        self.settle();
        self.text(at, text, Kind::Prompt);
    }

    fn settle(&mut self) {
        for (_, i) in self.calls.drain() {
            if let Some(Row {
                kind: Kind::Tool(t),
                ..
            }) = self.all.get_mut(i)
                && t.state == State::Running
            {
                t.state = State::Stopped;
            }
        }
    }

    fn tool(&mut self, at: i64, call: &str, name: &str, input: Value) -> usize {
        self.push(
            at,
            Kind::Tool(Tool {
                call: call.to_owned(),
                name: name.to_owned(),
                title: None,
                input,
                output: None,
                state: State::Running,
                ended: None,
            }),
        );
        let i = self.all.len() - 1;
        self.calls.insert(call.to_owned(), i);
        i
    }

    fn call(&mut self, call: &str) -> Option<&mut Tool> {
        match self.all.get_mut(*self.calls.get(call)?) {
            Some(Row {
                kind: Kind::Tool(t),
                ..
            }) => Some(t),
            _ => None,
        }
    }

    fn result(&mut self, at: i64, call: &str, output: Option<String>, ok: bool) {
        if let Some(t) = self.call(call) {
            if output.is_some() {
                t.output = output.filter(|o| !o.trim().is_empty());
            }
            t.state = if ok { State::Done } else { State::Failed };
            t.ended = Some(at);
        }
    }
}

fn at_of(row: &Value) -> i64 {
    row.get("timestamp")
        .and_then(Value::as_str)
        .and_then(|t| t.parse::<jiff::Timestamp>().ok())
        .map_or(0, |t| t.as_millisecond())
}

fn parts(content: Option<&Value>) -> Option<String> {
    match content? {
        Value::String(s) => Some(s.clone()),
        Value::Array(list) => {
            let texts: Vec<String> = list
                .iter()
                .filter_map(|c| {
                    said(c, "text").map(str::to_owned).or_else(|| {
                        let kind = said(c, "type")?;
                        kind.contains("image").then(|| "[image]".to_owned())
                    })
                })
                .collect();
            Some(texts.join("\n"))
        }
        _ => None,
    }
}

fn without_reminders(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(from) = rest.find("<system-reminder>") {
        out.push_str(&rest[..from]);
        match rest[from..].find("</system-reminder>") {
            Some(to) => rest = &rest[from + to + "</system-reminder>".len()..],
            None => return out,
        }
    }
    out.push_str(rest);
    out
}

fn claude_said(rows: &mut Rows, at: i64, text: &str) {
    let hidden = [
        "<local-command",
        "<command-name>",
        "<command-message>",
        "<task-notification>",
        "[Request interrupted",
    ];
    let text = without_reminders(text);
    if text.trim_start().starts_with("[Request interrupted") {
        rows.settle();
    }
    if !hidden.iter().any(|h| text.trim_start().starts_with(h)) {
        rows.prompt(at, &text);
    }
}

pub fn claude_rows(lines: &[String]) -> Rows {
    let mut rows = Rows::default();
    for row in lines.iter().filter_map(|l| json_line(l)) {
        if row["isSidechain"] == json!(true) || row["isMeta"] == json!(true) {
            continue;
        }
        let at = at_of(&row);
        match said(&row, "type") {
            Some("assistant") => {
                let blocks = row.pointer("/message/content").and_then(Value::as_array);
                for b in blocks.into_iter().flatten() {
                    match said(b, "type") {
                        Some("text") => {
                            let failed = row["isApiErrorMessage"] == json!(true);
                            let kind = if failed { Kind::Failed } else { Kind::Text };
                            rows.text(at, said(b, "text").unwrap_or(""), kind);
                        }
                        Some("thinking") => {
                            rows.text(at, said(b, "thinking").unwrap_or(""), Kind::Thought);
                        }
                        Some("tool_use") => {
                            let input = b.get("input").cloned().unwrap_or(Value::Null);
                            rows.tool(
                                at,
                                said(b, "id").unwrap_or(""),
                                said(b, "name").unwrap_or("tool"),
                                input,
                            );
                        }
                        _ => {}
                    }
                }
            }
            Some("user") if row["isCompactSummary"] != json!(true) => {
                match row.pointer("/message/content") {
                    Some(Value::String(s)) => claude_said(&mut rows, at, s),
                    Some(Value::Array(blocks)) => {
                        for b in blocks {
                            match said(b, "type") {
                                Some("tool_result") => rows.result(
                                    at,
                                    said(b, "tool_use_id").unwrap_or(""),
                                    parts(b.get("content")),
                                    b["is_error"] != json!(true),
                                ),
                                Some("text") => {
                                    claude_said(&mut rows, at, said(b, "text").unwrap_or(""));
                                }
                                _ => {}
                            }
                        }
                    }
                    _ => {}
                }
            }
            Some("attachment") if row["attachment"]["type"] == "queued_command" => {
                if let Some(text) = parts(row["attachment"].get("prompt")) {
                    let text = without_reminders(&text);
                    if !text.trim_start().starts_with("<task-notification>") {
                        rows.text(at, &text, Kind::Prompt);
                    }
                }
            }
            Some("system") if row["subtype"] == "compact_boundary" => {
                rows.push(at, Kind::Compacted)
            }
            _ => {}
        }
    }
    rows
}

fn codex_output(payload: &Value) -> (Option<String>, bool) {
    let given = payload.get("output");
    let inner = given
        .and_then(Value::as_str)
        .and_then(json_line)
        .filter(Value::is_object);
    let ok = payload.pointer("/output/success") != Some(&json!(false));
    if let Some(inner) = inner
        && let Some(text) = inner.get("output").and_then(Value::as_str)
    {
        let code = inner.pointer("/metadata/exit_code").and_then(Value::as_i64);
        return (Some(text.to_owned()), code.is_none_or(|c| c == 0));
    }
    let text = parts(given).or_else(|| parts(given.and_then(|o| o.get("content"))));
    let code = text.as_deref().and_then(|t| {
        t.lines().take(6).find_map(|l| {
            ["Exit code: ", "Process exited with code "]
                .iter()
                .find_map(|k| l.strip_prefix(k)?.trim().parse::<i64>().ok())
        })
    });
    (text, ok && code.is_none_or(|c| c == 0))
}

pub fn codex_rows(lines: &[String]) -> Rows {
    let mut rows = Rows::default();
    for row in lines.iter().filter_map(|l| json_line(l)) {
        let at = at_of(&row);
        let Some(p) = row.get("payload") else {
            continue;
        };
        let call = said(p, "call_id").or_else(|| said(p, "id")).unwrap_or("");
        match (said(&row, "type"), said(p, "type")) {
            (Some("compacted"), _) => rows.push(at, Kind::Compacted),
            (Some("event_msg"), Some("user_message")) => {
                rows.prompt(at, said(p, "message").unwrap_or(""));
            }
            (Some("event_msg"), Some("task_complete" | "turn_aborted")) => rows.settle(),
            (Some("event_msg"), Some("error")) => {
                rows.text(at, said(p, "message").unwrap_or(""), Kind::Failed);
            }
            (Some("response_item"), Some("message")) if p["role"] == "assistant" => {
                let text = parts(p.get("content")).unwrap_or_default();
                rows.text(at, &text, Kind::Text);
            }
            (Some("response_item"), Some("reasoning")) => {
                let text = parts(p.get("summary")).unwrap_or_default();
                rows.text(at, &text.replace("**", ""), Kind::Thought);
            }
            (Some("response_item"), Some("function_call")) => {
                let given = said(p, "arguments").unwrap_or("");
                let input = json_line(given).unwrap_or_else(|| json!(given));
                rows.tool(at, call, said(p, "name").unwrap_or("tool"), input);
            }
            (Some("response_item"), Some("custom_tool_call")) => {
                let input = p.get("input").cloned().unwrap_or(Value::Null);
                rows.tool(at, call, said(p, "name").unwrap_or("tool"), input);
            }
            (Some("response_item"), Some("local_shell_call")) => {
                rows.tool(at, call, "local_shell", p["action"].clone());
            }
            (Some("response_item"), Some("web_search_call")) => {
                rows.tool(at, call, "web_search", p["action"].clone());
                rows.result(at, call, None, true);
            }
            (
                Some("response_item"),
                Some(
                    "function_call_output" | "custom_tool_call_output" | "local_shell_call_output",
                ),
            ) => {
                let (output, ok) = codex_output(p);
                rows.result(at, call, output, ok);
            }
            _ => {}
        }
    }
    rows
}

fn tape_rows(lines: &[String]) -> Rows {
    let mut rows = Rows::default();
    for row in lines.iter().filter_map(|l| json_line(l)) {
        let at = row["at"].as_i64().unwrap_or(0);
        if let Some(text) = said(&row, "prompt") {
            rows.prompt(at, text);
            continue;
        }
        let Ok(event) = serde_json::from_value::<AgentEvent>(row["event"].clone()) else {
            continue;
        };
        match event {
            AgentEvent::Text { text } | AgentEvent::Note { text } => {
                rows.text(at, &text, Kind::Text)
            }
            AgentEvent::Thought { text } => rows.text(at, &text, Kind::Thought),
            AgentEvent::Tool { id, name, summary } => {
                let i = rows.tool(at, &id, &name, Value::Null);
                if let Kind::Tool(t) = &mut rows.all[i].kind {
                    t.title = Some(summary).filter(|s| *s != name);
                }
            }
            AgentEvent::ToolDetail {
                id,
                title,
                input,
                output,
                ok,
            } => {
                if let Some(t) = rows.call(&id) {
                    if let Some(input) = input {
                        if about(does(&t.name), &input, "").is_some() {
                            t.title = None;
                        }
                        t.input = input;
                    }
                    if title.is_some() && t.input.is_null() {
                        t.title = title;
                    }
                    if ok.is_none() && output.is_some() {
                        t.output = output.clone();
                    }
                }
                if let Some(ok) = ok {
                    rows.result(at, &id, output, ok);
                }
            }
            AgentEvent::TurnEnd { ok, error, .. } => {
                rows.settle();
                if !ok {
                    rows.text(at, error.as_deref().unwrap_or(""), Kind::Failed);
                }
            }
            AgentEvent::Compacted => rows.push(at, Kind::Compacted),
            AgentEvent::Exit { .. } => rows.settle(),
            AgentEvent::Started { .. } | AgentEvent::OwnTurn | AgentEvent::Background { .. } => {}
        }
    }
    rows
}

/// Whether the harness keeps a transcript Kiwi reads, so nothing needs taping.
fn keeps_its_own(harness: &str) -> bool {
    matches!(
        crate::cmds::join::canonical_harness(Some(harness)).as_deref(),
        Some("claude-code" | "codex")
    )
}

fn tape_file(home: &Path, id: &str) -> PathBuf {
    let hex: String = Sha256::digest(id.as_bytes())
        .iter()
        .take(16)
        .map(|b| format!("{b:02x}"))
        .collect();
    home.join("agents")
        .join("sessions")
        .join(format!("{hex}.jsonl"))
}

struct Streamed {
    output: String,
    wrote: Instant,
}

/// Writes down the sessions of harnesses that keep no transcript Kiwi reads.
pub struct Tapes {
    home: PathBuf,
    streamed: HashMap<(String, String), Streamed>,
}

impl Tapes {
    pub fn new(home: &Path) -> Tapes {
        let dir = home.join("agents").join("sessions");
        for name in names(&dir) {
            let file = dir.join(name);
            let old = std::fs::metadata(&file)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|at| SystemTime::now().duration_since(at).ok())
                .is_some_and(|age| age > Duration::from_secs(TAPE_DAYS * 24 * 3600));
            if old {
                let _ = std::fs::remove_file(&file);
            }
        }
        Tapes {
            home: home.to_path_buf(),
            streamed: HashMap::new(),
        }
    }

    pub fn event(&mut self, id: &str, harness: &str, event: &AgentEvent) {
        if keeps_its_own(harness)
            || matches!(
                event,
                AgentEvent::Started { .. } | AgentEvent::OwnTurn | AgentEvent::Background { .. }
            )
        {
            return;
        }
        let mut event = event.clone();
        match &mut event {
            AgentEvent::Text { text }
            | AgentEvent::Note { text }
            | AgentEvent::Thought { text } => {
                *text = clip(text, BODY_MAX).0;
            }
            AgentEvent::ToolDetail {
                id: call,
                title,
                input,
                output,
                ok,
            } => {
                if let Some(output) = output {
                    *output = clip(output, BODY_MAX).0;
                }
                if input
                    .as_ref()
                    .is_some_and(|i| i.to_string().len() > BODY_MAX * 4)
                {
                    *input = None;
                }
                let key = (id.to_owned(), call.clone());
                if ok.is_some() {
                    let last = self.streamed.remove(&key);
                    *output = output.take().or(last.map(|s| s.output));
                } else if let Some(now) = output.clone()
                    && input.is_none()
                    && title.is_none()
                {
                    match self.streamed.get_mut(&key) {
                        Some(s) if s.wrote.elapsed() < TAPE_EVERY || s.output == now => {
                            s.output = now;
                            return;
                        }
                        Some(s) => {
                            s.output = now;
                            s.wrote = Instant::now();
                        }
                        None => {
                            self.streamed.insert(
                                key,
                                Streamed {
                                    output: now,
                                    wrote: Instant::now(),
                                },
                            );
                        }
                    }
                }
            }
            AgentEvent::TurnEnd { .. } | AgentEvent::Exit { .. } => {
                self.streamed.retain(|(agent, _), _| agent != id);
            }
            _ => {}
        }
        write(
            &self.home,
            id,
            &json!({ "at": crate::store::now_ms(), "event": event }),
        );
    }
}

/// Writes down what Kiwi told the agent.
pub fn tape_prompt(home: &Path, id: &str, harness: &str, text: &str) {
    if !keeps_its_own(harness) && !text.trim().is_empty() {
        let text = clip(text, BODY_MAX).0;
        write(
            home,
            id,
            &json!({ "at": crate::store::now_ms(), "prompt": text }),
        );
    }
}

fn write(home: &Path, id: &str, row: &Value) {
    let file = tape_file(home, id);
    let put = || -> std::io::Result<u64> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut open = std::fs::OpenOptions::new();
        open.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open.mode(0o600);
        }
        let mut f = open.open(&file)?;
        f.write_all(format!("{row}\n").as_bytes())?;
        Ok(f.metadata()?.len())
    };
    if put().is_ok_and(|len| len > TAPE_MAX) {
        let kept = tail_lines(&file, TAPE_KEEP).join("\n");
        let _ = crate::paths::write_private(&file, kept.as_bytes());
    }
}

/// Codex names the file after the thread, in the folder of the day the thread began.
fn codex_file(home: &Path, thread: &str) -> Option<PathBuf> {
    crate::codex_queue::rollout(home, thread).or_else(|| {
        let began = uuid7_ms(thread)?;
        let end = format!("-{thread}.jsonl");
        [0, -1, 1].iter().find_map(|day| {
            let at = jiff::Timestamp::from_millisecond(began + day * 86_400_000).ok()?;
            let dir = home
                .join("sessions")
                .join(at.strftime("%Y/%m/%d").to_string());
            names(&dir)
                .into_iter()
                .find(|n| n.ends_with(&end))
                .map(|n| dir.join(n))
        })
    })
}

#[derive(Clone, Copy, PartialEq)]
enum Format {
    Claude,
    Codex,
    Tape,
}

impl Format {
    fn rows(self, lines: &[String]) -> Vec<Row> {
        match self {
            Format::Claude => claude_rows(lines),
            Format::Codex => codex_rows(lines),
            Format::Tape => tape_rows(lines),
        }
        .all
    }
}

/// Whose session is asked for, and where it works.
#[derive(Clone, Debug)]
pub struct Seat {
    pub id: String,
    pub harness: String,
    pub session: Option<String>,
    pub dir: String,
}

fn source(home: &Path, env: &Env, seat: &Seat) -> Option<(PathBuf, Format)> {
    let session = seat
        .session
        .as_deref()
        .filter(|s| crate::joined_activity::session_id(s));
    let harness = crate::cmds::join::canonical_harness(Some(&seat.harness));
    let found = match harness.as_deref() {
        Some("claude-code") => (
            crate::joined_activity::claude_file(&claude_dir(env), session?)?,
            Format::Claude,
        ),
        Some("codex") => (codex_file(&codex_home(env), session?)?, Format::Codex),
        _ => (tape_file(home, &seat.id), Format::Tape),
    };
    found.0.exists().then_some(found)
}

fn mark(file: &Path) -> String {
    let Ok(m) = std::fs::metadata(file) else {
        return String::new();
    };
    let at = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis());
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    format!("{name}:{}:{at}", m.len())
}

fn read_back(file: &Path, format: Format, enough: impl Fn(&[Row]) -> bool) -> (Vec<Row>, bool) {
    let size = std::fs::metadata(file).map_or(0, |m| m.len());
    let mut bytes = FIRST_READ;
    loop {
        let rows = format.rows(&tail_lines(file, bytes));
        let whole = bytes >= size;
        if whole || bytes >= MOST_READ || enough(&rows) {
            return (rows, !whole);
        }
        bytes *= 4;
    }
}

const MARK_SLACK_MS: i64 = 5_000;

fn message_ids<'a>(rows: &[Row], marks: &'a [Mark]) -> Vec<Option<&'a str>> {
    let mut ids: Vec<Option<&str>> = vec![None; rows.len()];
    for m in marks.iter().rev() {
        let said = clip(m.text.trim(), BODY_MAX).0;
        let found = if m.prompt {
            rows.iter().enumerate().position(|(i, r)| {
                let same = matches!(&r.kind, Kind::Prompt(t) if told(t, &said));
                same && ids[i].is_none() && r.at >= m.at - MARK_SLACK_MS
            })
        } else {
            rows.iter().enumerate().rposition(|(i, r)| {
                let same = matches!(&r.kind, Kind::Text(t) if said.ends_with(t.as_str()));
                same && ids[i].is_none() && r.at <= m.at + MARK_SLACK_MS
            })
        };
        if let Some(i) = found {
            ids[i] = Some(&m.id);
        }
    }
    ids
}

/// Whether `prompt` is `said` (trimmed), or ends with it as a part of its own. Spaces that `said`
/// began with are still there, behind the empty line that parts them.
fn told(prompt: &str, said: &str) -> bool {
    let words = prompt.replace("[image]", "");
    let Some(before) = words.trim().strip_suffix(said) else {
        return false;
    };
    let gap = &before[before.trim_end().len()..];
    before.is_empty() || (!said.is_empty() && gap.contains("\n\n"))
}

pub fn was_told(home: &Path, env: &Env, seat: &Seat, said: &str, since: i64) -> bool {
    let Some((file, format)) = source(home, env, seat) else {
        return false;
    };
    let said = clip(said.trim(), BODY_MAX).0;
    let old = |rows: &[Row]| rows.first().is_some_and(|r| r.at < since - MARK_SLACK_MS);
    let (rows, _) = read_back(&file, format, old);
    rows.iter().any(|r| {
        r.at >= since - MARK_SLACK_MS && matches!(&r.kind, Kind::Prompt(t) if told(t, &said))
    })
}

/// Whether the program itself kept these words in its session. What only Kiwi wrote down is
/// no proof of that.
pub fn program_kept(home: &Path, env: &Env, seat: &Seat, said: &str, since: i64) -> bool {
    let own = source(home, env, seat).is_some_and(|(_, format)| format != Format::Tape);
    own && was_told(home, env, seat, said, since)
}

/// The newest `limit` rows of the session, or `same` while nothing was added since `seen`.
pub fn read(
    home: &Path,
    env: &Env,
    seat: &Seat,
    limit: usize,
    seen: Option<&str>,
    marks: &[Mark],
) -> Value {
    let Some((file, format)) = source(home, env, seat) else {
        return json!({ "rows": [], "more": false });
    };
    let mut at = format!("{}:{limit}", mark(&file));
    if let Some(newest) = marks.first() {
        at.push_str(&format!(":{}:{}", marks.len(), newest.id));
    }
    if seen == Some(at.as_str()) {
        return json!({ "same": true, "seen": at });
    }
    let (rows, cut) = read_back(&file, format, |rows| rows.len() >= limit);
    let from = rows.len().saturating_sub(limit);
    let ids = message_ids(&rows[from..], marks);
    let shown: Vec<Value> = rows[from..]
        .iter()
        .zip(ids)
        .map(|(r, id)| {
            let mut row = r.to_json(&seat.dir);
            if let Some(id) = id {
                row["message"] = json!(id);
            }
            row
        })
        .collect();
    json!({ "rows": shown, "more": cut || from > 0, "seen": at })
}

/// What one tool call was given and gave back.
pub fn body(home: &Path, env: &Env, seat: &Seat, row: &str) -> Option<Value> {
    let (file, format) = source(home, env, seat)?;
    let (rows, _) = read_back(&file, format, |rows| rows.iter().any(|r| r.id == row));
    rows.iter()
        .find(|r| r.id == row)
        .and_then(|r| match &r.kind {
            Kind::Tool(t) => Some(t.body()),
            _ => None,
        })
}

/// The agent's newest step: the tool that still runs, else the last thing it did.
pub fn step(home: &Path, env: &Env, seat: &Seat) -> Option<Value> {
    let (file, format) = source(home, env, seat)?;
    let rows = format.rows(&tail_lines(&file, STEP_READ));
    let running = rows
        .iter()
        .rev()
        .take_while(|r| !matches!(r.kind, Kind::Prompt(_)))
        .find(|r| matches!(&r.kind, Kind::Tool(t) if t.state == State::Running));
    let row = running.or(rows.last())?;
    let mut said = row.to_json(&seat.dir);
    if let Some(o) = said.as_object_mut() {
        o.remove("text");
        o.remove("cut");
        o.remove("opens");
    }
    Some(said)
}

#[cfg(test)]
#[path = "agent_session_tests.rs"]
mod tests;
