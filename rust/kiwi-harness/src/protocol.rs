//! The `Harness` trait: one sans-IO state machine per harness protocol.
//!
//! An adapter never touches a process. It is fed the lines the harness writes, and the commands kiwi
//! gives it, and answers with lines to write back and events to report. The supervisor does the
//! I/O, so the same adapter runs in its own process, or as one thread of a shared Codex app-server,
//! or against a scripted peer in a unit test.

use crate::kind::HarnessKind;
use crate::spec::{AgentEvent, Capabilities, Said};
use crate::telling::Telling;
use serde_json::{Map, Value};
use std::collections::VecDeque;
use std::time::Instant;

#[derive(Debug, Default, PartialEq, Eq)]
pub enum Answered {
    #[default]
    Oldest,
    These(Vec<usize>),
    OldestAtLeast,
}

/// What one step of an adapter produced.
#[derive(Debug, Default)]
pub struct Out {
    /// Lines to write to the harness's stdin, without the newline.
    pub writes: Vec<String>,
    pub events: Vec<AgentEvent>,
    pub answered: Answered,
    /// The session can't go on: end the process.
    pub kill: bool,
    /// The harness showed a sign of life (output, a moving screen): its stall clock restarts.
    pub activity: bool,
    /// Whether the session has its instructions. Every prompt goes past it, and every event.
    pub telling: Telling,
}

impl Out {
    pub fn write(&mut self, line: String) {
        self.writes.push(line);
    }
    pub fn write_json(&mut self, v: Value) {
        self.writes.push(v.to_string());
    }
    pub fn event(&mut self, e: AgentEvent) {
        self.telling.hear(&e);
        self.events.push(e);
    }
    pub fn is_empty(&self) -> bool {
        self.writes.is_empty() && self.events.is_empty() && !self.kill
    }
}

/// One harness session's protocol. See the module docs.
pub trait Harness: Send {
    fn kind(&self) -> HarnessKind;
    fn capabilities(&self) -> Capabilities;
    /// Called once, right after the process starts: the handshake, then the brief.
    fn start(&mut self, out: &mut Out);
    /// A new message for the agent. Harnesses that take one turn at a time queue it.
    fn send(&mut self, text: &str, out: &mut Out);
    fn say(&mut self, said: &Said, out: &mut Out) {
        self.send(&said.text, out);
    }
    /// The daemon has looked whether a refused prompt was kept: what waited for that can go.
    fn go_on(&mut self, _out: &mut Out) {}
    /// Asks the running turn to stop. Returns false if this harness can't.
    fn interrupt(&mut self, out: &mut Out) -> bool;
    /// One line the harness wrote to stdout.
    fn line(&mut self, line: &str, out: &mut Out);
    /// The harness's stdout closed: fail what was waiting on it.
    fn closed(&mut self, _out: &mut Out) {}
    fn waiting_since(&self) -> Option<Instant> {
        None
    }
    fn waits_since(&mut self, _since: Option<Instant>) {}
    /// The harness's own session id, once it has said it.
    fn session_id(&self) -> Option<&str>;
    /// Called on every supervisor tick, for adapters that watch rather than read (a tmux pane).
    fn tick(&mut self, _out: &mut Out) {}
    /// Whether one process can host many sessions (a Codex app-server can; Claude Code can't).
    fn shares_process(&self) -> bool {
        false
    }
}

/// One turn at a time, for harnesses whose protocol takes a prompt and answers when it's done.
/// Same as `Turns` in `src/headless/turns.ts`.
#[derive(Debug, Default)]
pub struct Turns {
    queue: VecDeque<Said>,
    busy: bool,
    ready: bool,
}

impl Turns {
    pub fn push(&mut self, said: impl Into<Said>) {
        self.queue.push_back(said.into());
    }
    pub fn ready(&mut self) {
        self.ready = true;
    }
    pub fn ended(&mut self) {
        self.busy = false;
    }
    pub fn waiting(&self) -> bool {
        !self.queue.is_empty()
    }
    pub fn busy(&self) -> bool {
        self.busy
    }
    /// The next prompt to run, if the harness can take one now.
    pub fn take(&mut self, out: &mut Out) -> Option<Said> {
        if !self.ready || self.busy || out.telling.waits() {
            return None;
        }
        let mut said = self.queue.pop_front()?;
        out.telling.complete(&mut said.text);
        self.busy = true;
        Some(said)
    }
}

const SUMMARY_MAX: usize = 200;

/// Collapses whitespace and clips to 200 characters, with an ellipsis.
pub fn clip(text: &str) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= SUMMARY_MAX {
        return line;
    }
    let mut cut: String = line.chars().take(SUMMARY_MAX - 1).collect();
    cut.push('…');
    cut
}

/// A tool call's one-line summary: its name and what it touches.
pub fn tool_summary(name: &str, input: &Value) -> String {
    let Some(input) = input.as_object() else {
        return name.to_owned();
    };
    let said = [
        "command",
        "file_path",
        "path",
        "pattern",
        "url",
        "description",
    ]
    .iter()
    .find_map(|k| s(input.get(*k)));
    match said {
        Some(said) => clip(&format!("{name} {said}")),
        None => name.to_owned(),
    }
}

/// A non-empty string, or nothing.
pub(crate) fn s(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).filter(|t| !t.is_empty())
}

/// The object at `v`, or an empty one.
pub(crate) fn obj(v: Option<&Value>) -> &Map<String, Value> {
    static EMPTY: std::sync::OnceLock<Map<String, Value>> = std::sync::OnceLock::new();
    v.and_then(Value::as_object)
        .unwrap_or_else(|| EMPTY.get_or_init(Map::new))
}

/// Parses a line as a JSON object, or nothing.
pub(crate) fn parse(line: &str) -> Option<Map<String, Value>> {
    match serde_json::from_str::<Value>(line) {
        Ok(Value::Object(m)) => Some(m),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_tools_summary_names_what_it_touches_clipped() {
        assert_eq!(
            tool_summary("Read", &json!({ "file_path": "src/a.ts" })),
            "Read src/a.ts"
        );
        assert_eq!(tool_summary("Task", &json!({})), "Task");
        assert_eq!(
            tool_summary("Bash", &json!({ "command": "x".repeat(400) }))
                .chars()
                .count(),
            200
        );
    }

    #[test]
    fn turns_run_one_at_a_time_and_only_once_ready() {
        let mut t = Turns::default();
        let out = &mut Out::default();
        t.push("a");
        t.push("b");
        assert_eq!(t.take(out), None);
        t.ready();
        assert_eq!(t.take(out), Some("a".into()));
        assert_eq!(t.take(out), None);
        t.ended();
        assert_eq!(t.take(out), Some("b".into()));
        t.ended();
        assert_eq!(t.take(out), None);
    }
}
