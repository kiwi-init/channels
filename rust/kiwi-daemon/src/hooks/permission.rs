//! The `permission` hook: port of src/hooks/permission.ts and permission-call.ts. When
//! Claude Code asks to use a tool, the seat's human gets the ask in the app (Allow once /
//! Deny); the hook answers Claude Code with their decision, or steps aside (prints nothing)
//! when the terminal answered first, a newer prompt in the session took over, the session
//! ended, or the wait ran out, and says so under the ask.

use super::here::Here;
use super::procs::{self, Env, Procs};
use super::seats::{Claim, Ctx};
use super::{alias, s};
use crate::Shared;
use crate::session::permission::Asked;
use kiwi_core::permission::{PermissionAnswer, PermissionSettled};
use kiwi_ipc::HookResult;
use serde_json::{Map, Value};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

const POLL_MS: u64 = 500;
/// Without the hosted agent's feed, how often to look at the relay for an answer.
const RELAY_POLL_MS: u64 = 3_000;
pub const PERMISSION_SECONDS: u64 = 1_800;
pub const TERMINAL_WAIT_MS: u64 = 60_000;
const CLOSE_MS: u64 = 3_000;
const WRITING_MS: u128 = 5_000;
const LOOK_BACK_BYTES: u64 = 1024 * 1024;
const READ_MAX_BYTES: u64 = 4 * 1024 * 1024;

/// permissionWaitMs: in a person's own terminal Claude Code shows its prompt only once this
/// hook ends, so the app gets a minute; a session kiwi started, or an SDK host's, waits long.
pub fn permission_wait_ms(env: &Env) -> u64 {
    let entry = env.get("CLAUDE_CODE_ENTRYPOINT").map(String::as_str);
    let terminal = matches!(entry, None | Some("") | Some("cli"));
    let kiwi_started = env.get("KIWI_LOOP").map(String::as_str) == Some("1")
        || super::seats::up_launch(env).is_some();
    if terminal && !kiwi_started {
        TERMINAL_WAIT_MS
    } else {
        (PERMISSION_SECONDS - 60) * 1000
    }
}

/// decisionJson.
pub fn decision_json(d: PermissionAnswer, by: &str) -> String {
    let decision = match d {
        PermissionAnswer::Allow => r#"{"behavior":"allow"}"#.to_string(),
        PermissionAnswer::Deny => format!(
            r#"{{"behavior":"deny","message":{}}}"#,
            Value::String(format!("Denied from the Kiwi app by {by}"))
        ),
    };
    format!(
        r#"{{"hookSpecificOutput":{{"hookEventName":"PermissionRequest","decision":{decision}}}}}"#
    )
}

/// shownCwd: the working directory as the app shows it, under ~ when it's in home.
pub fn shown_cwd(cwd: &Value, mine: Option<&str>) -> Value {
    let (Some(c), Some(mine)) = (cwd.as_str(), mine.filter(|m| !m.is_empty())) else {
        return cwd.clone();
    };
    if c == mine {
        return Value::String("~".into());
    }
    match c.strip_prefix(mine).filter(|r| r.starts_with('/')) {
        Some(rest) => Value::String(format!("~{rest}")),
        None => cwd.clone(),
    }
}

// ---- the call in the transcript (permission-call.ts) ----------------------------------------

/// How the tool call was settled outside the hook.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Settled {
    Result { error: bool, text: String },
    MovedOn,
}

struct Entry {
    kind: String,
    message: Option<String>,
    said: bool,
    blocks: Vec<Map<String, Value>>,
}

fn entry_of(line: &str) -> Option<Entry> {
    if line.trim().is_empty() {
        return None;
    }
    let v: Value = serde_json::from_str(line).ok()?;
    let kind = v.get("type")?.as_str()?;
    if (kind != "user" && kind != "assistant") || v.get("isMeta") == Some(&Value::Bool(true)) {
        return None;
    }
    let content = v.pointer("/message/content");
    let blocks: Vec<Map<String, Value>> = content
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|b| b.as_object().cloned()).collect())
        .unwrap_or_default();
    Some(Entry {
        kind: kind.to_string(),
        message: v
            .pointer("/message/id")
            .and_then(Value::as_str)
            .map(str::to_string),
        said: content.is_some_and(Value::is_string)
            || blocks
                .iter()
                .any(|b| b.get("type").and_then(Value::as_str) == Some("text")),
        blocks,
    })
}

/// canonical: JSON with object keys sorted, to compare tool inputs.
pub fn canonical(v: &Value) -> String {
    match v {
        Value::Array(a) => format!(
            "[{}]",
            a.iter().map(canonical).collect::<Vec<_>>().join(",")
        ),
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort();
            format!(
                "{{{}}}",
                keys.iter()
                    .map(|k| format!("{}:{}", Value::String((*k).clone()), canonical(&o[*k])))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        other => other.to_string(),
    }
}

fn text_of(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|c| c.get("text").and_then(Value::as_str).unwrap_or(""))
            .collect(),
        _ => String::new(),
    }
}

/// wholeLines: the whole lines between `from` and `to` (at most 4 MB), and where the next
/// read starts.
fn whole_lines(file: &Path, from: u64, to: u64) -> (Vec<String>, u64) {
    let len = to.saturating_sub(from).min(READ_MAX_BYTES);
    if len == 0 {
        return (vec![], from);
    }
    let mut buf = vec![0u8; len as usize];
    let read = std::fs::File::open(file).and_then(|mut f| {
        f.seek(SeekFrom::Start(from))?;
        f.read_exact(&mut buf)
    });
    if read.is_err() {
        return (vec![], from);
    }
    let Some(end) = buf.iter().rposition(|b| *b == b'\n').map(|i| i + 1) else {
        return (
            vec![],
            if len == READ_MAX_BYTES {
                from + len
            } else {
                from
            },
        );
    };
    let text = String::from_utf8_lossy(&buf[..end]);
    (
        text.split('\n').map(str::to_string).collect(),
        from + end as u64,
    )
}

/// The tool call the prompt is about: the newest open call of that tool with that input.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingCall {
    pub id: String,
    pub message: Option<String>,
    pub offset: u64,
}

pub fn pending_call(file: &Path, tool: &str, input: &Value) -> Option<PendingCall> {
    let size = std::fs::metadata(file).ok()?.len();
    let (lines, next) = whole_lines(file, size.saturating_sub(LOOK_BACK_BYTES), size);
    let want = canonical(input);
    let mut open: Vec<(String, Option<String>)> = vec![];
    for line in lines {
        let Some(e) = entry_of(&line) else { continue };
        if e.kind == "user" && e.said {
            open.clear();
        }
        for b in &e.blocks {
            let ty = b.get("type").and_then(Value::as_str);
            if ty == Some("tool_use")
                && b.get("name").and_then(Value::as_str) == Some(tool)
                && canonical(b.get("input").unwrap_or(&Value::Null)) == want
            {
                if let Some(id) = b.get("id").and_then(Value::as_str) {
                    open.push((id.to_string(), e.message.clone()));
                }
            }
            if ty == Some("tool_result") {
                if let Some(id) = b.get("tool_use_id").and_then(Value::as_str) {
                    if let Some(at) = open.iter().position(|o| o.0 == id) {
                        open.remove(at);
                    }
                }
            }
        }
    }
    let (id, message) = open.pop()?;
    Some(PendingCall {
        id,
        message,
        offset: next,
    })
}

/// watchCall: reads on from the call, for its result or a later turn.
pub struct CallWatch {
    file: PathBuf,
    call: PendingCall,
    offset: u64,
    found: Option<Settled>,
}

impl CallWatch {
    pub fn new(file: &Path, call: PendingCall) -> CallWatch {
        CallWatch {
            file: file.to_path_buf(),
            offset: call.offset,
            call,
            found: None,
        }
    }

    pub fn settled(&mut self) -> Option<Settled> {
        if self.found.is_some() {
            return self.found.clone();
        }
        let size = std::fs::metadata(&self.file).ok()?.len();
        if size <= self.offset {
            return None;
        }
        let (lines, next) = whole_lines(&self.file, self.offset, size);
        self.offset = next;
        for line in lines {
            let Some(e) = entry_of(&line) else { continue };
            let result = e.blocks.iter().find(|b| {
                b.get("type").and_then(Value::as_str) == Some("tool_result")
                    && b.get("tool_use_id").and_then(Value::as_str) == Some(self.call.id.as_str())
            });
            if let Some(r) = result {
                self.found = Some(Settled::Result {
                    error: r.get("is_error") == Some(&Value::Bool(true)),
                    text: text_of(r.get("content")),
                });
            } else if (e.kind == "user" && e.said)
                || (e.kind == "assistant" && e.message != self.call.message)
            {
                self.found = Some(Settled::MovedOn);
            }
            if self.found.is_some() {
                return self.found.clone();
            }
        }
        None
    }
}

// ---- one prompt at a time per session (holdSession) ----------------------------------------

/// The session's prompt lock: `<home>/permission/<session>.pid`, holding the hook's pid,
/// and a `.newer` marker a later prompt leaves for the one it overtook.
pub struct HeldSession {
    file: PathBuf,
    marker: PathBuf,
    since: i64,
    pid: u32,
}

fn lock_held(path: &Path) -> Option<bool> {
    let text = std::fs::read_to_string(path).ok()?;
    let fresh = std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|e| e.as_millis() < WRITING_MS);
    let pid: Option<u32> = text.trim().parse().ok();
    Some(match pid {
        Some(0) => fresh,
        Some(p) => procs::System.alive(p),
        None => false,
    })
}

impl HeldSession {
    /// holdSession: take the session's lock, or mark a live holder overtaken and step aside.
    /// `pid` is the hook process the lock names.
    pub fn take(home: &Path, session: &str, pid: u32) -> Option<HeldSession> {
        let dir = home.join("permission");
        let mut b = std::fs::DirBuilder::new();
        b.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
        let _ = b.create(&dir);
        let safe: String = session
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let file = dir.join(format!("{safe}.pid"));
        let marker = dir.join(format!("{safe}.pid.newer"));
        let since = crate::store::now_ms();
        let overtaken = || {
            let _ =
                crate::paths::write_note(&marker, crate::store::now_ms().to_string().as_bytes());
            None
        };
        for _ in 0..2 {
            let mut o = std::fs::OpenOptions::new();
            o.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
            match o.open(&file) {
                Ok(mut f) => {
                    use std::io::Write;
                    let _ = f.write_all(pid.to_string().as_bytes());
                    return Some(HeldSession {
                        file,
                        marker,
                        since,
                        pid,
                    });
                }
                Err(_) => {
                    let Some(held) = lock_held(&file) else {
                        continue;
                    };
                    if held {
                        return overtaken();
                    }
                    let aside = dir.join(format!("{safe}.pid.{}", crate::session::send::uuid()));
                    if std::fs::rename(&file, &aside).is_err() {
                        continue;
                    }
                    if lock_held(&aside) == Some(true) {
                        let _ = std::fs::hard_link(&aside, &file);
                        let _ = std::fs::remove_file(&aside);
                        return overtaken();
                    }
                    let _ = std::fs::remove_file(&aside);
                }
            }
        }
        None
    }

    /// A later prompt in this session started.
    pub fn newer(&self) -> bool {
        std::fs::read_to_string(&self.marker)
            .ok()
            .and_then(|t| t.trim().parse::<i64>().ok())
            .is_some_and(|at| at >= self.since)
    }
}

impl Drop for HeldSession {
    fn drop(&mut self) {
        if std::fs::read_to_string(&self.file).ok().as_deref()
            != Some(self.pid.to_string().as_str())
        {
            return;
        }
        let _ = std::fs::remove_file(&self.marker);
        let _ = std::fs::remove_file(&self.file);
    }
}

// ---- the hook ----------------------------------------------------------------------------

/// What the blocking side found: the seat, the call, and the facts the wait needs.
pub struct Ask {
    pub alias: String,
    pub agent: String,
    pub input: Value,
    pub transcript: PathBuf,
    pub call: PendingCall,
    pub claude_pid: Option<u32>,
    pub wait_ms: u64,
    pub home_dir: Option<String>,
}

/// runPermission's checks: a main-agent prompt, in a session that holds exactly one seat,
/// for a call the transcript shows.
pub fn plan(ctx: &Ctx, env: &Env, input: &Map<String, Value>) -> Option<Ask> {
    if input.contains_key("agent_id") {
        return None;
    }
    let session = input.get("session_id")?.as_str()?;
    let transcript = input.get("transcript_path")?.as_str()?;
    let tool = input.get("tool_name")?.as_str()?;
    let who = Here {
        harness: Some("claude".into()),
        session: Some(session.to_string()),
        pid: None,
        model: None,
    };
    let mut seats = super::seats::seats_held_anywhere(ctx, &who, Claim::No);
    seats.dedup_by(|a, b| super::config::same_seat(a, b));
    let mut uniq: Vec<super::Binding> = vec![];
    for b in seats {
        if !uniq.iter().any(|o| super::config::same_seat(o, &b)) {
            uniq.push(b);
        }
    }
    let [seat] = uniq.as_slice() else { return None };
    let cfg = super::config::load(ctx.home).ok()?;
    super::config::channel(&cfg, alias(seat))?;
    let call = pending_call(
        Path::new(transcript),
        tool,
        input.get("tool_input").unwrap_or(&Value::Null),
    )?;
    Some(Ask {
        alias: alias(seat).to_string(),
        agent: s(seat, "as")?.to_string(),
        input: Value::Object(input.clone()),
        transcript: PathBuf::from(transcript),
        call,
        claude_pid: env
            .get("CLAUDE_PID")
            .and_then(|p| p.trim().parse().ok())
            .filter(|p| *p > 0),
        wait_ms: permission_wait_ms(env),
        home_dir: crate::loops::files::home_named(|k| env.get(k).cloned()),
    })
}

/// What the app would show of the prompt (`permissionShown`), or None when it can't be
/// shown safely: then Claude Code asks in the terminal as before.
fn shown_of(input: &Value, nonce: &str, expires_at: i64) -> Option<Value> {
    serde_json::to_value(kiwi_core::permission::permission_shown(
        input, nonce, expires_at,
    )?)
    .ok()
}

/// Whether the feed brought anything since the last look; it is emptied.
fn drained(f: &mut tokio::sync::broadcast::Receiver<std::sync::Arc<Value>>) -> bool {
    use tokio::sync::broadcast::error::TryRecvError;
    let mut got = false;
    loop {
        match f.try_recv() {
            Ok(_) | Err(TryRecvError::Lagged(_)) => got = true,
            Err(_) => return got,
        }
    }
}

async fn alive(pid: Option<u32>) -> bool {
    match pid {
        Some(p) => procs::alive_off_thread(p).await,
        None => true,
    }
}

/// askPermission: send the ask, wait for the answer or for the prompt to be settled
/// elsewhere, and answer Claude Code. `peer` is the hook process: when it's gone, Claude Code
/// cancelled the hook.
pub async fn run(shared: &Arc<Shared>, ask: Ask, peer: Option<u32>) -> HookResult {
    let session_id = ask
        .input
        .get("session_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    let taking = (shared.home.clone(), session_id.to_string());
    let Ok(Some(held)) = crate::codex_queue::on_blocking_pool(move || {
        HeldSession::take(&taking.0, &taking.1, peer.unwrap_or(0))
    })
    .await
    else {
        return HookResult::default();
    };
    let Some(seat) = shared.session(&ask.alias, &ask.agent) else {
        return HookResult::default();
    };
    let expires_at = crate::store::now_ms() + ask.wait_ms as i64;
    // Only what permission.ts hands permissionShown.
    let mut cut = serde_json::Map::new();
    for k in ["tool_name", "tool_input", "mcp_server"] {
        if let Some(v) = ask.input.get(k) {
            cut.insert(k.into(), v.clone());
        }
    }
    if let Some(cwd) = ask.input.get("cwd") {
        cut.insert("cwd".into(), shown_cwd(cwd, ask.home_dir.as_deref()));
    }
    let cut = Value::Object(cut);
    let nonce = crate::session::send::random_b64(18);
    let Some(mut shown) = shown_of(&cut, &nonce, expires_at) else {
        return HookResult::default();
    };
    if let Some(o) = shown.as_object_mut() {
        o.insert("call".into(), Value::String(ask.call.id.clone()));
    }
    let tool = shown
        .get("tool")
        .and_then(Value::as_str)
        .unwrap_or("a tool")
        .to_string();
    let command = shown
        .get("command")
        .and_then(Value::as_str)
        .map(str::to_string);
    let body = match command {
        Some(c) => format!("Claude Code asks to use {tool}: {c}"),
        None => format!("Claude Code asks to use {tool}"),
    };
    let store = &shared.store;
    let asked = {
        let mut s = seat.lock().await;
        s.look_again();
        let now = crate::store::now_ms();
        let Ok(view) = s.state(store, now).await else {
            return HookResult::default();
        };
        let me = s.me().to_string();
        if view.state.hold.is_some()
            || kiwi_core::state::people::human_of(&view.state.members, &me).is_none()
        {
            return HookResult::default();
        }
        let id = crate::session::send::uuid();
        match s.ask_permission(store, &body, shown, &id).await {
            Ok(a) => a,
            Err(_) => return HookResult::default(),
        }
    };
    let mut watch = CallWatch::new(&ask.transcript, ask.call.clone());
    let _hold = shared.door.hold(&ask.alias, &ask.agent);
    let mut feed = shared
        .seat_for(&ask.alias, &ask.agent)
        .map(|h| h.feed.subscribe());
    let mut last_look = Instant::now();
    let settled = loop {
        if watch.settled().is_some() || held.newer() {
            break Some(PermissionSettled::Terminal);
        }
        if !alive(ask.claude_pid).await {
            break Some(PermissionSettled::Ended);
        }
        if !alive(peer).await {
            break Some(if ask.claude_pid.is_some() && alive(ask.claude_pid).await {
                PermissionSettled::Terminal
            } else {
                PermissionSettled::Ended
            });
        }
        if crate::store::now_ms() >= expires_at {
            break Some(PermissionSettled::Timeout);
        }
        let heard = match feed.as_mut() {
            Some(f) => drained(f),
            None => last_look.elapsed() >= Duration::from_millis(RELAY_POLL_MS),
        };
        if heard {
            last_look = Instant::now();
            let peer_up = alive(peer).await;
            let mut s = seat.lock().await;
            s.look_again();
            if let Some((d, by)) = s.permission_decided(store, &asked).await {
                let late = !peer_up || watch.settled().is_some() || held.newer();
                if late {
                    drop(s);
                    break Some(PermissionSettled::Terminal);
                }
                if d == PermissionAnswer::Allow
                    && s.state(store, crate::store::now_ms())
                        .await
                        .is_ok_and(|v| v.state.hold.is_some())
                {
                    return HookResult::default();
                }
                return HookResult {
                    stdout: Some(decision_json(d, &by)),
                    ..HookResult::default()
                };
            }
        }
        tokio::time::sleep(Duration::from_millis(POLL_MS)).await;
    };
    if let Some(settled) = settled {
        close(shared, &seat, &asked, settled).await;
    }
    drop(held);
    HookResult::default()
}

async fn close(
    shared: &Shared,
    seat: &crate::SeatSession,
    asked: &Asked,
    settled: PermissionSettled,
) {
    let closing = async {
        let mut s = seat.lock().await;
        let _ = s.close_permission(&shared.store, asked, settled).await;
    };
    let _ = tokio::time::timeout(Duration::from_millis(CLOSE_MS), closing).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Env {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn waits_a_minute_in_a_terminal() {
        assert_eq!(permission_wait_ms(&env(&[])), TERMINAL_WAIT_MS);
        assert_eq!(
            permission_wait_ms(&env(&[("CLAUDE_CODE_ENTRYPOINT", "sdk-ts")])),
            1_740_000
        );
        assert_eq!(permission_wait_ms(&env(&[("KIWI_LOOP", "1")])), 1_740_000);
    }

    #[test]
    fn decisions_read_as_claude_code_wants() {
        assert_eq!(
            decision_json(PermissionAnswer::Allow, "ana"),
            r#"{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}"#
        );
        assert!(
            decision_json(PermissionAnswer::Deny, "ana")
                .contains("Denied from the Kiwi app by ana")
        );
    }

    #[test]
    fn cwd_shows_under_home() {
        assert_eq!(
            shown_cwd(&Value::from("/home/a/x"), Some("/home/a")),
            Value::from("~/x")
        );
        assert_eq!(
            shown_cwd(&Value::from("/home/a"), Some("/home/a")),
            Value::from("~")
        );
        assert_eq!(
            shown_cwd(&Value::from("/home/ab"), Some("/home/a")),
            Value::from("/home/ab")
        );
    }

    #[test]
    fn finds_and_watches_the_call() {
        let dir = std::env::temp_dir().join(format!("kiwi-perm-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let t = dir.join("t.jsonl");
        let use_ = r#"{"type":"assistant","message":{"id":"m1","content":[{"type":"tool_use","id":"tu1","name":"Bash","input":{"command":"ls","description":"list"}}]}}"#;
        std::fs::write(&t, format!("{use_}\n")).unwrap();
        let input = serde_json::json!({ "description": "list", "command": "ls" });
        let call = pending_call(&t, "Bash", &input).unwrap();
        assert_eq!(call.id, "tu1");
        assert!(pending_call(&t, "Bash", &serde_json::json!({ "command": "rm" })).is_none());
        let mut w = CallWatch::new(&t, call);
        assert_eq!(w.settled(), None);
        let result = r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu1","content":"ok"}]}}"#;
        std::fs::write(&t, format!("{use_}\n{result}\n")).unwrap();
        assert_eq!(
            w.settled(),
            Some(Settled::Result {
                error: false,
                text: "ok".into()
            })
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn one_prompt_holds_a_session() {
        let home = std::env::temp_dir().join(format!("kiwi-perm-hold-{}", std::process::id()));
        let me = std::process::id();
        let first = HeldSession::take(&home, "s/1", me).unwrap();
        assert!(!first.newer());
        assert!(HeldSession::take(&home, "s/1", me).is_none());
        assert!(first.newer());
        drop(first);
        assert!(HeldSession::take(&home, "s/1", me).is_some());
        let _ = std::fs::remove_dir_all(&home);
    }
}
