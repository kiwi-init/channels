use crate::codex_queue::{CODEX_QUIET_MS, in_threads, rollout};
use crate::hooks::config;
use crate::hooks::procs::Procs;
use crate::loops::claude::claude_dir;
use crate::loops::codex::codex_home;
use crate::loops::files::{self, home_of, json_line, var};
use crate::loops::grok::grok_idle;
use crate::mcode;
use crate::seat_wake::{pid_of, record_runs};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub type Env = BTreeMap<String, String>;

pub(crate) const TAIL: u64 = 512 * 1024;
const CACHED_MAX: usize = 1024;
const MISSING_FOR: Duration = Duration::from_secs(15);
const SAME_PROCESS_FOR: Duration = Duration::from_secs(60);
const GROK_QUIET_MS: i64 = 60_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ContextUse {
    used: i64,
    window: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Doing {
    Working { tool: Option<String> },
    Waiting,
    Idle,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Activity {
    pub doing: Doing,
    pub since: Option<i64>,
    pub context: Option<ContextUse>,
    pub model: Option<String>,
}

impl Activity {
    fn of(doing: Doing) -> Activity {
        Activity {
            doing,
            since: None,
            context: None,
            model: None,
        }
    }

    pub fn to_json(&self) -> Value {
        let (state, tool) = match &self.doing {
            Doing::Working { tool } => ("working", tool.as_ref()),
            Doing::Waiting => ("waiting", None),
            Doing::Idle => ("idle", None),
            Doing::Unknown => ("unknown", None),
        };
        let mut out = Map::new();
        out.insert("state".into(), json!(state));
        if let Some(tool) = tool {
            out.insert("tool".into(), json!(tool));
        }
        if let Some(since) = self.since {
            out.insert("since".into(), json!(since));
        }
        if let Some(c) = self.context {
            let mut context = Map::new();
            context.insert("used".into(), json!(c.used));
            if let Some(window) = c.window {
                context.insert("window".into(), json!(window));
            }
            out.insert("context".into(), Value::Object(context));
        }
        if let Some(model) = &self.model {
            out.insert("model".into(), json!(model));
        }
        Value::Object(out)
    }
}

type Stamp = Option<crate::keys::Stamp>;

fn stamp(file: &Path) -> Stamp {
    std::fs::metadata(file)
        .ok()
        .map(|m| crate::keys::Stamp::of(&m))
}

struct Cached<T>(Mutex<HashMap<String, ([Stamp; 2], T)>>);

impl<T> Default for Cached<T> {
    fn default() -> Self {
        Cached(Mutex::new(HashMap::new()))
    }
}

impl<T: Clone> Cached<T> {
    fn while_unchanged(&self, key: &str, stamps: [Stamp; 2], read: impl FnOnce() -> T) -> T {
        if let Ok(seen) = self.0.lock()
            && let Some((at, value)) = seen.get(key)
            && *at == stamps
        {
            return value.clone();
        }
        let value = read();
        if let Ok(mut seen) = self.0.lock() {
            if seen.len() >= CACHED_MAX {
                seen.clear();
            }
            seen.insert(key.to_owned(), (stamps, value.clone()));
        }
        value
    }

    fn tail(&self, file: &Path, read: impl FnOnce(&[String]) -> T) -> Option<T> {
        let at = stamp(file)?;
        Some(
            self.while_unchanged(&file.to_string_lossy(), [Some(at), None], || {
                read(&files::tail_lines(file, TAIL))
            }),
        )
    }
}

#[derive(Default)]
struct Found(Mutex<HashMap<String, (Option<PathBuf>, Instant)>>);

impl Found {
    fn file(&self, key: String, find: impl FnOnce() -> Option<PathBuf>) -> Option<PathBuf> {
        let mut seen = self.0.lock().ok()?;
        match seen.get(&key) {
            Some((Some(file), _)) if file.exists() => return Some(file.clone()),
            Some((None, at)) if at.elapsed() < MISSING_FOR => return None,
            _ => {}
        }
        let found = find();
        if seen.len() >= CACHED_MAX {
            seen.clear();
        }
        seen.insert(key, (found.clone(), Instant::now()));
        found
    }
}

#[derive(Clone, Debug, Default)]
struct ClaudeFacts {
    model: Option<String>,
    context: Option<ContextUse>,
    tool: Option<String>,
}

#[derive(Clone, Debug, Default)]
struct CodexFacts {
    turn: Option<CodexTurn>,
    context: Option<ContextUse>,
    model: Option<String>,
}

#[derive(Clone, Debug, Default)]
struct GrokFacts {
    done: bool,
    model: Option<String>,
}

#[derive(Default)]
pub struct Reads {
    claude: Cached<ClaudeFacts>,
    codex: Cached<CodexFacts>,
    mcode: Cached<Option<String>>,
    opencode: Cached<Option<Activity>>,
    grok: Cached<GrokFacts>,
    found: Found,
    running: Mutex<HashMap<(u32, String), Instant>>,
    #[cfg(test)]
    looked: std::sync::atomic::AtomicUsize,
}

pub(crate) fn slug(v: Option<&Value>) -> Option<String> {
    let s = v?.as_str()?.trim();
    (!s.is_empty()
        && kiwi_core::js::len(s) <= 120
        && !s.starts_with('<')
        && !s.contains(char::is_whitespace))
    .then(|| s.to_owned())
}

fn tool_name(v: Option<&Value>) -> Option<String> {
    let s = v?.as_str()?;
    (!s.trim().is_empty() && kiwi_core::js::len(s) <= 60).then(|| s.trim().to_owned())
}

fn tokens(v: Option<&Value>) -> i64 {
    v.and_then(Value::as_i64).filter(|n| *n > 0).unwrap_or(0)
}

pub(crate) fn kind(v: &Value) -> Option<&str> {
    v.get("type").and_then(Value::as_str)
}

pub(crate) fn session_id(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub(crate) fn model_in(lines: &[String]) -> Option<String> {
    lines
        .iter()
        .rev()
        .filter(|l| l.contains("\"assistant\"") && l.contains("\"model\""))
        .find_map(|l| {
            let row = json_line(l)?;
            let assistant = kind(&row) == Some("assistant")
                || row.pointer("/message/role").and_then(Value::as_str) == Some("assistant");
            slug(row.pointer("/message/model").filter(|_| assistant))
        })
}

fn claude_context(lines: &[String]) -> Option<ContextUse> {
    for line in lines.iter().rev() {
        if !line.contains("\"compact_boundary\"") && !line.contains("\"usage\"") {
            continue;
        }
        let Some(row) = json_line(line) else { continue };
        if kind(&row) == Some("system")
            && row.get("subtype").and_then(Value::as_str) == Some("compact_boundary")
        {
            return None;
        }
        if kind(&row) != Some("assistant") || row.get("isSidechain") == Some(&json!(true)) {
            continue;
        }
        let used = [
            "input_tokens",
            "cache_read_input_tokens",
            "cache_creation_input_tokens",
        ]
        .iter()
        .map(|k| tokens(row.pointer(&format!("/message/usage/{k}"))))
        .sum();
        if used > 0 {
            return Some(ContextUse { used, window: None });
        }
    }
    None
}

fn claude_tool(lines: &[String]) -> Option<String> {
    for line in lines.iter().rev().filter(|l| !l.trim().is_empty()) {
        let row = json_line(line)?;
        match kind(&row) {
            Some("user") => return None,
            Some("assistant") => {
                let asked =
                    row.pointer("/message/stop_reason").and_then(Value::as_str) == Some("tool_use");
                let content = row.pointer("/message/content")?.as_array()?;
                let tool = content
                    .iter()
                    .rev()
                    .find(|c| kind(c) == Some("tool_use"))
                    .filter(|_| asked)?;
                return tool_name(tool.get("name"));
            }
            _ => {}
        }
    }
    None
}

struct ClaudeRecord {
    session: String,
    started: Option<String>,
    doing: Doing,
    since: Option<i64>,
}

fn claude_record(file: &Path) -> Option<ClaudeRecord> {
    let r: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    let session = r.get("sessionId")?.as_str().filter(|s| !s.is_empty())?;
    let started = match r.get("procStart") {
        None => None,
        Some(s) => Some(s.as_str().filter(|s| !s.trim().is_empty())?.to_owned()),
    };
    Some(ClaudeRecord {
        session: session.to_owned(),
        started,
        doing: match r.get("status").and_then(Value::as_str) {
            Some("busy") => Doing::Working { tool: None },
            Some("idle" | "shell") => Doing::Idle,
            Some("waiting") => Doing::Waiting,
            _ => Doing::Unknown,
        },
        since: r
            .get("statusUpdatedAt")
            .and_then(Value::as_f64)
            .map(|n| n as i64)
            .filter(|n| *n != 0),
    })
}

fn same_process(procs: &dyn Procs, pid: u32, said: Option<&str>) -> bool {
    if !procs.alive(pid) {
        return false;
    }
    let Some(said) = said else {
        return cfg!(windows);
    };
    let started = procs.start(pid);
    let started = started.as_deref();
    if cfg!(any(target_os = "linux", windows)) {
        started.and_then(|s| s.rsplit(':').next()) == Some(said)
    } else {
        started == Some(said)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CodexTurn {
    Idle,
    Working { tool: Option<String> },
}

pub fn codex_turn(lines: &[String]) -> Option<CodexTurn> {
    lines.iter().rev().find_map(|line| {
        let row = json_line(line)?;
        let payload = row.get("payload");
        match payload.and_then(kind).or_else(|| kind(&row))? {
            "task_complete" | "turn_aborted" => Some(CodexTurn::Idle),
            "function_call" | "custom_tool_call" => Some(CodexTurn::Working {
                tool: tool_name(payload.and_then(|p| p.get("name"))),
            }),
            "task_started" | "agent_reasoning" | "reasoning" | "message" => {
                Some(CodexTurn::Working { tool: None })
            }
            _ => None,
        }
    })
}

fn codex_context(lines: &[String]) -> Option<ContextUse> {
    for line in lines.iter().rev() {
        if !line.contains("\"token_count\"") && !line.contains("compact") {
            continue;
        }
        let Some(row) = json_line(line) else { continue };
        let compacted = |t: Option<&str>| matches!(t, Some("compacted" | "compaction"));
        let of = row.get("payload").and_then(kind).or_else(|| kind(&row));
        if compacted(of) || compacted(kind(&row)) {
            return None;
        }
        if of != Some("token_count") {
            continue;
        }
        let used = tokens(row.pointer("/payload/info/last_token_usage/input_tokens"));
        let window = tokens(row.pointer("/payload/info/model_context_window"));
        if used > 0 {
            return Some(ContextUse {
                used,
                window: (window > 0).then_some(window),
            });
        }
    }
    None
}

pub(crate) fn codex_model(home: &Path, thread: &str) -> Option<String> {
    let indexed = in_threads(
        home,
        thread,
        "SELECT model FROM threads WHERE id = ?1",
        |m| slug(Some(&Value::String(m))),
    );
    indexed.or_else(|| {
        let toml = std::fs::read_to_string(home.join("config.toml")).ok()?;
        toml.lines().find_map(|l| {
            let value = l.trim_start().strip_prefix("model")?.trim_start();
            let quoted = value.strip_prefix('=')?.trim_start().strip_prefix('"')?;
            slug(Some(&json!(quoted.split_once('"')?.0)))
        })
    })
}

fn opencode(file: &Path, session: &str) -> Option<Activity> {
    let number = |v: rusqlite::types::Value| match v {
        rusqlite::types::Value::Integer(n) => Some(n),
        rusqlite::types::Value::Real(n) => Some(n as i64),
        _ => None,
    };
    let (idle, updated) = files::with_db(
        file,
        |db| {
            db.query_row(
                "SELECT time_idle, time_updated FROM session_v2 WHERE id = ?1",
                [session],
                |r| Ok(Some((number(r.get(0)?), number(r.get(1)?)))),
            )
        },
        None,
    )?;
    let mut now = Activity::of(match (idle, updated) {
        (_, None) => Doing::Unknown,
        (Some(i), Some(u)) if i > 0 && i >= u => Doing::Idle,
        _ => Doing::Working { tool: None },
    });
    now.since = idle.filter(|_| now.doing == Doing::Idle);
    now.model = opencode_model(file, session);
    Some(now)
}

pub(crate) fn opencode_db(env: &Env) -> PathBuf {
    var(env, "XDG_DATA_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_of(env).join(".local").join("share"))
        .join("opencode")
        .join("opencode.db")
}

pub(crate) fn opencode_model(file: &Path, session: &str) -> Option<String> {
    let model: Option<String> = files::with_db(
        file,
        |db| {
            db.query_row(
                "SELECT model FROM session_v2 WHERE id = ?1",
                [session],
                |r| r.get(0),
            )
        },
        None,
    );
    slug(json_line(&model?)?.get("id"))
}

pub(crate) fn grok_home(env: &Env) -> PathBuf {
    var(env, "GROK_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_of(env).join(".grok"))
}

pub(crate) fn grok_hosted_dir(home: &Path, session: &str) -> PathBuf {
    home.join("agent-host").join("sessions").join(session)
}

pub(crate) fn grok_hosted_model(dir: &Path) -> Option<String> {
    let model = std::fs::read_to_string(dir.join("grok-session-model")).ok()?;
    slug(Some(&Value::String(model)))
}

pub(crate) fn claude_file(dir: &Path, session: &str) -> Option<PathBuf> {
    let projects = dir.join("projects");
    files::names(&projects)
        .into_iter()
        .map(|p| projects.join(p).join(format!("{session}.jsonl")))
        .find(|f| f.exists())
}

pub(crate) fn grok_model(dir: &Path) -> Option<String> {
    let summary = json_line(&std::fs::read_to_string(dir.join("summary.json")).ok()?)?;
    let model = summary
        .get("current_model_id")
        .filter(|m| !m.is_null())
        .or_else(|| summary.get("model"))?;
    slug(if model.is_object() {
        model
            .get("id")
            .filter(|id| !id.is_null())
            .or_else(|| model.get("name"))
    } else {
        Some(model)
    })
}

fn grok_host_runs(host: &Path, session: &str, procs: &dyn Procs) -> bool {
    let lease = host.join("session-leases").join(format!("{session}.lock"));
    let Ok(lease) = std::fs::read_to_string(lease) else {
        return false;
    };
    let mut lines = lease.lines();
    [lines.next(), lines.nth(1)].into_iter().all(|pid| {
        pid.and_then(|p| p.trim().parse().ok())
            .is_some_and(|p| procs.alive(p))
    })
}

fn grok_hosted(home: &Path, session: &str, procs: &dyn Procs) -> Option<Activity> {
    if !grok_host_runs(&home.join("agent-host"), session, procs) {
        return None;
    }
    let dir = grok_hosted_dir(home, session);
    let (doing, since) = match files::mtime_ms(&dir.join("grok-started-run")) {
        Some(at) => (Doing::Working { tool: None }, Some(at)),
        None => (
            Doing::Idle,
            files::mtime_ms(&dir.join("grok-last-active-at")),
        ),
    };
    Some(Activity {
        doing,
        since,
        context: None,
        model: grok_hosted_model(&dir),
    })
}

impl Reads {
    fn still(
        &self,
        pid: u32,
        started: &str,
        procs: &dyn Procs,
        same: impl FnOnce() -> bool,
    ) -> bool {
        let key = (pid, started.to_owned());
        let alive = procs.alive(pid);
        let Ok(mut running) = self.running.lock() else {
            return false;
        };
        if !alive {
            running.remove(&key);
            return false;
        }
        if running
            .get(&key)
            .is_some_and(|at| at.elapsed() < SAME_PROCESS_FOR)
        {
            return true;
        }
        drop(running);
        let same = same();
        if let Ok(mut running) = self.running.lock() {
            running.retain(|_, at| at.elapsed() < SAME_PROCESS_FOR);
            if same {
                running.insert(key, Instant::now());
            }
        }
        same
    }

    fn runs(&self, record: &Value, pid: u32, procs: &dyn Procs) -> bool {
        let started = record.get("started").and_then(Value::as_str);
        self.still(pid, started.unwrap_or_default(), procs, || {
            record_runs(record, procs)
        })
    }

    fn claude_transcript(&self, dir: &Path, session: &str) -> Option<PathBuf> {
        if !session_id(session) {
            return None;
        }
        self.found
            .file(format!("{}\0{session}", dir.display()), || {
                claude_file(dir, session)
            })
    }

    fn claude(
        &self,
        env: &Env,
        pid: u32,
        session: Option<&str>,
        procs: &dyn Procs,
    ) -> Option<Activity> {
        let dir = claude_dir(env);
        let record = claude_record(&dir.join("sessions").join(format!("{pid}.json")))
            .filter(|r| {
                let said = r.started.as_deref();
                let key = format!("claude {}", said.unwrap_or_default());
                self.still(pid, &key, procs, || same_process(procs, pid, said))
            })
            .filter(|r| session.is_none_or(|s| s == r.session));
        let known = session.or(record.as_ref().map(|r| r.session.as_str()));
        let facts = known
            .and_then(|s| self.claude_transcript(&dir, s))
            .and_then(|file| {
                self.claude.tail(&file, |lines| ClaudeFacts {
                    model: model_in(lines),
                    context: claude_context(lines),
                    tool: claude_tool(lines),
                })
            })
            .unwrap_or_default();
        let Some(record) = record else {
            return Some(Activity {
                model: facts.model,
                ..Activity::of(Doing::Unknown)
            });
        };
        Some(Activity {
            doing: match record.doing {
                Doing::Working { .. } => Doing::Working { tool: facts.tool },
                other => other,
            },
            since: record.since,
            context: facts.context,
            model: facts.model,
        })
    }

    fn codex(&self, env: &Env, thread: &str, pid: Option<u32>) -> Option<Activity> {
        let home = codex_home(env);
        let file = self
            .found
            .file(format!("{}\0{thread}", home.display()), || {
                rollout(&home, thread)
            })?;
        let quiet = config::now_ms() - files::mtime_ms(&file)?;
        if pid.is_none() && quiet > CODEX_QUIET_MS {
            return None;
        }
        let facts = self.codex.tail(&file, |lines| CodexFacts {
            turn: codex_turn(lines),
            context: codex_context(lines),
            model: codex_model(&home, thread),
        })?;
        Some(Activity {
            doing: match facts.turn? {
                CodexTurn::Idle => Doing::Idle,
                CodexTurn::Working { tool } => Doing::Working { tool },
            },
            since: None,
            context: facts.context,
            model: facts.model,
        })
    }

    fn opencode(&self, env: &Env, session: &str) -> Option<Activity> {
        let file = opencode_db(env);
        let wal = file.with_file_name("opencode.db-wal");
        let stamps = [Some(stamp(&file)?), stamp(&wal)];
        self.opencode
            .while_unchanged(session, stamps, || opencode(&file, session))
    }

    fn grok(&self, env: &Env, session: &str, now_ms: i64, procs: &dyn Procs) -> Option<Activity> {
        if !session_id(session) {
            return None;
        }
        let home = grok_home(env);
        if grok_hosted_dir(&home, session).exists() {
            return grok_hosted(&home, session, procs);
        }
        let sessions = home.join("sessions");
        let file = self
            .found
            .file(format!("{}\0{session}", sessions.display()), || {
                files::names(&sessions)
                    .into_iter()
                    .map(|folder| sessions.join(folder).join(session).join("updates.jsonl"))
                    .find(|f| f.exists())
            })?;
        let at = files::mtime_ms(&file)?;
        let dir = file.parent()?;
        let stamps = [stamp(&file), None];
        let facts = self
            .grok
            .while_unchanged(&file.to_string_lossy(), stamps, || GrokFacts {
                done: grok_idle(dir).idle,
                model: grok_model(dir),
            });
        let idle = facts.done || now_ms - at > GROK_QUIET_MS;
        Some(Activity {
            doing: if idle {
                Doing::Idle
            } else {
                Doing::Working { tool: None }
            },
            since: idle.then_some(at),
            context: None,
            model: facts.model,
        })
    }

    fn mcode(&self, session: &mcode::Session) -> Option<Activity> {
        let saved = mcode::saved(session)?;
        let doing = match saved.status.as_str() {
            "started" => Doing::Working { tool: None },
            "idle" => Doing::Idle,
            _ => Doing::Unknown,
        };
        Some(Activity {
            since: (doing == Doing::Idle).then_some(saved.updated_at),
            doing,
            context: None,
            model: self.mcode.tail(&saved.transcript, model_in).flatten(),
        })
    }

    pub fn now(&self, home: &Path, record: &Value, env: &Env, procs: &dyn Procs) -> Option<Value> {
        let session = record
            .get("session")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let pid = pid_of(record);
        if pid.is_some_and(|p| !self.runs(record, p, procs)) {
            return None;
        }
        #[cfg(test)]
        self.looked
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let now = match record.get("harness").and_then(Value::as_str)? {
            "claude" => self.claude(env, pid?, session, procs),
            "codex" => self.codex(env, session?, pid),
            "opencode" => self.opencode(env, session?),
            "grok" => self.grok(env, session?, config::now_ms(), procs),
            "mcode" => {
                let bound = mcode::bound(record, env, procs)?;
                mcode::remember(home, record, &bound);
                self.mcode(&bound)
            }
            _ => None,
        }?;
        Some(now.to_json())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hooks::procs::fake::FakeProcs;

    fn put(file: &Path, rows: &[Value]) {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let text: Vec<String> = rows.iter().map(Value::to_string).collect();
        std::fs::write(file, format!("{}\n", text.join("\n"))).unwrap();
    }

    fn env(k: &str, dir: &Path) -> Env {
        Env::from([(k.to_owned(), dir.to_string_lossy().into_owned())])
    }

    fn live() -> FakeProcs {
        FakeProcs::default().with(41, 1, "agent")
    }

    fn see(record: &Value, env: &Env, procs: &FakeProcs) -> Option<Value> {
        let home = tempfile::tempdir().unwrap();
        Reads::default().now(home.path(), record, env, procs)
    }

    fn state(record: &Value, env: &Env, procs: &FakeProcs) -> Option<String> {
        Some(see(record, env, procs)?["state"].as_str()?.to_owned())
    }

    fn asked() -> Value {
        json!({ "type": "assistant", "message": {
            "model": "claude-opus-5-5", "stop_reason": "tool_use",
            "usage": { "input_tokens": 2, "cache_read_input_tokens": 1000, "cache_creation_input_tokens": 50 },
            "content": [{ "type": "text", "text": "secret plan" },
                        { "type": "tool_use", "name": "Bash", "input": { "command": "secret" } }] } })
    }

    fn claude_says(dir: &Path, status: &str, started: &str) {
        put(
            &dir.join("sessions/41.json"),
            &[
                json!({ "pid": 41, "sessionId": "s-a", "status": status, "statusUpdatedAt": 1000, "procStart": started }),
            ],
        );
    }

    fn claude_seat() -> Value {
        json!({ "harness": "claude", "session": "s-a", "pid": 41, "started": "s41" })
    }

    #[test]
    fn claude_code_works_with_the_tool_it_asked_for_and_never_shows_its_input() {
        let tmp = tempfile::tempdir().unwrap();
        let env = env("CLAUDE_CONFIG_DIR", tmp.path());
        let transcript = tmp.path().join("projects/p/s-a.jsonl");
        put(&transcript, &[asked()]);
        claude_says(tmp.path(), "busy", "s41");
        assert_eq!(
            see(&claude_seat(), &env, &live()),
            Some(
                json!({ "state": "working", "tool": "Bash", "since": 1000, "context": { "used": 1052 }, "model": "claude-opus-5-5" })
            )
        );
        put(
            &transcript,
            &[
                asked(),
                json!({ "type": "user", "message": { "content": [] } }),
            ],
        );
        let thinking = see(&claude_seat(), &env, &live()).unwrap();
        assert_eq!(thinking["state"], "working");
        assert_eq!(thinking.get("tool"), None);
    }

    #[test]
    fn claude_codes_own_statuses_are_matched_whole() {
        let tmp = tempfile::tempdir().unwrap();
        let env = env("CLAUDE_CONFIG_DIR", tmp.path());
        for (status, want) in [
            ("busy", "working"),
            ("idle", "idle"),
            ("shell", "idle"),
            ("waiting", "waiting"),
            ("compacting", "unknown"),
            ("busy ", "unknown"),
        ] {
            claude_says(tmp.path(), status, "s41");
            assert_eq!(
                state(&claude_seat(), &env, &live()).as_deref(),
                Some(want),
                "{status}"
            );
        }
    }

    #[test]
    fn a_busy_claude_record_counts_only_for_the_seats_own_live_session() {
        let tmp = tempfile::tempdir().unwrap();
        let env = env("CLAUDE_CONFIG_DIR", tmp.path());
        let unknown = Some("unknown".to_owned());
        assert_eq!(state(&claude_seat(), &env, &live()), unknown);
        claude_says(tmp.path(), "busy", "s41");
        assert_eq!(see(&claude_seat(), &env, &FakeProcs::default()), None);
        let mut other = claude_seat();
        other["session"] = json!("s-other");
        assert_eq!(state(&other, &env, &live()), unknown);
        claude_says(tmp.path(), "busy", "earlier");
        assert_eq!(
            state(&claude_seat(), &env, &live()),
            unknown,
            "a reused pid"
        );
        let mut no_pid = claude_seat();
        no_pid["pid"] = Value::Null;
        assert_eq!(see(&no_pid, &env, &live()), None);
    }

    #[test]
    fn a_daemon_without_home_or_claudes_folder_in_its_environment_finds_the_session() {
        const INSIDE: &str = "KIWI_TEST_WITHOUT_HOME";
        if std::env::var_os(INSIDE).is_some() {
            let home = PathBuf::from(std::env::var_os("USERPROFILE").unwrap());
            claude_says(&home.join(".claude"), "busy", "s41");
            let seen = state(&claude_seat(), &Env::new(), &live());
            assert_eq!(seen.as_deref(), Some("working"));
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "joined_activity::tests::a_daemon_without_home_or_claudes_folder_in_its_environment_finds_the_session"])
            .env_remove("HOME")
            .env_remove("CLAUDE_CONFIG_DIR")
            .env("USERPROFILE", tmp.path())
            .env(INSIDE, "1")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success() && said.contains("1 passed"), "{said}");
    }

    #[cfg(windows)]
    #[test]
    fn on_windows_a_session_is_known_by_the_start_time_claude_code_writes() {
        use crate::hooks::procs::{Procs, System};
        let tmp = tempfile::tempdir().unwrap();
        let env = env("CLAUDE_CONFIG_DIR", tmp.path());
        let pid = std::process::id();
        let started = crate::win::started(pid).unwrap();
        let seat = json!({ "harness": "claude", "session": "s-a", "pid": pid, "started": System.start(pid) });
        let shown = |proc_start: u64| {
            put(
                &tmp.path().join(format!("sessions/{pid}.json")),
                &[
                    json!({ "pid": pid, "sessionId": "s-a", "status": "busy", "procStart": proc_start.to_string() }),
                ],
            );
            Reads::default()
                .now(tmp.path(), &seat, &env, &System)
                .unwrap()["state"]
                .clone()
        };
        assert_eq!(shown(started), "working");
        assert_eq!(shown(started + 1), "unknown", "a reused pid");
    }

    fn codex_index(home: &Path, rollout: &Path) {
        let db = rusqlite::Connection::open(home.join("state_5.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE threads (id TEXT, rollout_path TEXT, model TEXT)")
            .unwrap();
        db.execute(
            "INSERT INTO threads VALUES ('t-1', ?1, 'gpt-6-astra')",
            [rollout.to_string_lossy()],
        )
        .unwrap();
    }

    #[test]
    fn codex_works_from_a_started_task_until_it_completes_or_its_process_ends() {
        let tmp = tempfile::tempdir().unwrap();
        let env = env("CODEX_HOME", tmp.path());
        let file = tmp.path().join("rollout.jsonl");
        let seat = json!({ "harness": "codex", "session": "t-1", "pid": 41, "started": "s41" });
        let ev = |payload: Value| json!({ "type": "event_msg", "payload": payload });
        let mut rows = vec![
            ev(json!({ "type": "task_started" })),
            ev(json!({ "type": "token_count", "info": {
                "last_token_usage": { "input_tokens": 64_490 }, "model_context_window": 258_400 } })),
            json!({ "type": "response_item", "payload": { "type": "function_call", "name": "shell" } }),
        ];
        put(&file, &rows);
        codex_index(tmp.path(), &file);
        assert_eq!(
            see(&seat, &env, &live()),
            Some(
                json!({ "state": "working", "tool": "shell", "context": { "used": 64_490, "window": 258_400 }, "model": "gpt-6-astra" })
            )
        );
        assert_eq!(see(&seat, &env, &FakeProcs::default()), None);
        rows.push(ev(json!({ "type": "task_complete" })));
        put(&file, &rows);
        assert_eq!(state(&seat, &env, &live()).as_deref(), Some("idle"));
    }

    #[test]
    fn opencode_is_idle_once_it_went_idle_after_its_last_change() {
        let tmp = tempfile::tempdir().unwrap();
        let env = env("XDG_DATA_HOME", tmp.path());
        std::fs::create_dir_all(tmp.path().join("opencode")).unwrap();
        let db = rusqlite::Connection::open(tmp.path().join("opencode/opencode.db")).unwrap();
        db.execute_batch(
            r#"CREATE TABLE session_v2 (id TEXT, model TEXT, time_idle INTEGER, time_updated INTEGER);
               INSERT INTO session_v2 VALUES ('a', '{"id":"m-1"}', 200, 100), ('b', '{"id":"m-1"}', 100, 200),
                                             ('c', NULL, NULL, 200), ('d', NULL, 100, NULL);"#,
        )
        .unwrap();
        let of = |id: &str| {
            see(
                &json!({ "harness": "opencode", "session": id }),
                &env,
                &live(),
            )
        };
        assert_eq!(
            of("a"),
            Some(json!({ "state": "idle", "since": 200, "model": "m-1" }))
        );
        assert_eq!(of("b"), Some(json!({ "state": "working", "model": "m-1" })));
        assert_eq!(of("c"), Some(json!({ "state": "working" })));
        assert_eq!(of("d"), Some(json!({ "state": "unknown" })));
        assert_eq!(of("nobody"), None);
    }

    #[test]
    fn grok_works_while_its_updates_flow_and_its_turn_is_open() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("sessions/%2Fw/g-1");
        let env_ = env("GROK_HOME", tmp.path());
        let up = |kind: &str| json!({ "params": { "update": { "sessionUpdate": kind } } });
        put(
            &dir.join("summary.json"),
            &[json!({ "current_model_id": "grok-4" })],
        );
        put(&dir.join("updates.jsonl"), &[up("tool_call")]);
        let seat = json!({ "harness": "grok", "session": "g-1" });
        assert_eq!(
            see(&seat, &env_, &live()),
            Some(json!({ "state": "working", "model": "grok-4" }))
        );
        let later = config::now_ms() + GROK_QUIET_MS + 5_000;
        assert_eq!(
            Reads::default()
                .grok(&env_, "g-1", later, &live())
                .unwrap()
                .doing,
            Doing::Idle
        );
        put(
            &dir.join("updates.jsonl"),
            &[up("tool_call"), up("turn_completed")],
        );
        assert_eq!(state(&seat, &env_, &live()).as_deref(), Some("idle"));
    }

    #[test]
    fn grok_on_its_agent_host_works_from_the_start_of_a_run_until_it_ends_or_is_interrupted() {
        let tmp = tempfile::tempdir().unwrap();
        let env = env("GROK_HOME", tmp.path());
        let host = tmp.path().join("agent-host");
        let dir = host.join("sessions/g-2");
        let run = dir.join("grok-started-run");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(host.join("session-leases")).unwrap();
        std::fs::write(
            host.join("session-leases/g-2.lock"),
            "41\n/w/daemon-41.sock\n42\n1\nlease",
        )
        .unwrap();
        std::fs::write(dir.join("grok-session-model"), "grok-4").unwrap();
        std::fs::write(dir.join("grok-last-active-at"), "2026-01-01T00:00:00+00:00").unwrap();
        let old = tmp.path().join("sessions/%2Fw/g-2/updates.jsonl");
        put(
            &old,
            &[json!({ "params": { "update": { "sessionUpdate": "turn_completed" } } })],
        );
        let seat = json!({ "harness": "grok", "session": "g-2" });
        let both = || live().with(42, 1, "node");
        let ended = files::mtime_ms(&dir.join("grok-last-active-at"));
        let idle = Some(json!({ "state": "idle", "since": ended, "model": "grok-4" }));
        assert_eq!(see(&seat, &env, &both()), idle);
        std::fs::write(&run, "run").unwrap();
        let started = files::mtime_ms(&run);
        assert_eq!(
            see(&seat, &env, &both()),
            Some(json!({ "state": "working", "since": started, "model": "grok-4" }))
        );
        assert_eq!(see(&seat, &env, &live()), None, "its host was killed");
        assert_eq!(
            see(&seat, &env, &FakeProcs::default().with(42, 1, "node")),
            None,
            "Grok was killed and left its marker"
        );
        std::fs::remove_file(&run).unwrap();
        assert_eq!(see(&seat, &env, &both()), idle);
        std::fs::remove_file(host.join("session-leases/g-2.lock")).unwrap();
        assert_eq!(see(&seat, &env, &both()), None);
    }

    #[test]
    fn a_home_full_of_dead_seats_reads_only_the_live_one_and_config_once_until_it_changes() {
        use std::sync::atomic::Ordering::Relaxed;
        let tmp = tempfile::tempdir().unwrap();
        let env = env("CLAUDE_CONFIG_DIR", tmp.path());
        claude_says(tmp.path(), "busy", "s41");
        let harnesses = ["claude", "codex", "opencode", "grok", "mcode"];
        let mut bindings = Map::new();
        for n in 0..600 {
            bindings.insert(
                format!("/dead/{n}"),
                json!([{ "alias": "main", "as": format!("dead-{n}"), "harness": harnesses[n % 5],
                         "session": format!("s-{n}"), "pid": 1000 + n, "started": "earlier", "at": 1 }]),
            );
        }
        let mut live_seat = claude_seat();
        live_seat["alias"] = json!("main");
        live_seat["as"] = json!("wren");
        bindings.insert("/live".into(), live_seat);
        let save = |note: &str| {
            let cfg = json!({ "channels": {}, "note": note, "bindings": bindings });
            std::fs::write(tmp.path().join("config.json"), cfg.to_string()).unwrap();
        };
        save("a");
        let reads = Reads::default();
        let round = || {
            (0..600)
                .map(|n| format!("dead-{n}"))
                .chain(["wren".to_owned()])
                .filter(|name| {
                    let settings = crate::settings::read(tmp.path()).unwrap();
                    let record = settings.record("main", name).unwrap();
                    reads.now(tmp.path(), record, &env, &live()).is_some()
                })
                .count()
        };
        for _ in 0..10 {
            assert_eq!(round(), 1);
        }
        assert_eq!(crate::settings::parsed(tmp.path()), 1);
        assert_eq!(reads.looked.load(Relaxed), 10);
        save("changed");
        round();
        assert_eq!(crate::settings::parsed(tmp.path()), 2);
    }

    #[cfg(unix)]
    #[test]
    fn a_config_replaced_by_one_of_the_same_size_and_time_is_read_again() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("config.json");
        let save = |note: &str| {
            let cfg = json!({ "channels": {}, "note": note });
            let next = tmp.path().join("next");
            std::fs::write(&next, cfg.to_string()).unwrap();
            next
        };
        std::fs::rename(save("a"), &file).unwrap();
        let note = || crate::settings::read(tmp.path()).unwrap().cfg["note"].clone();
        assert_eq!(note(), "a");
        let at = std::fs::metadata(&file).unwrap().modified().unwrap();
        let next = save("b");
        let handle = std::fs::File::options().write(true).open(&next).unwrap();
        handle.set_modified(at).unwrap();
        std::fs::rename(next, &file).unwrap();
        assert_eq!(std::fs::metadata(&file).unwrap().modified().unwrap(), at);
        assert_eq!(note(), "b");
    }

    #[test]
    fn the_newest_record_of_a_seat_is_the_one_read() {
        let cfg = json!({ "bindings": {
            "/a": { "alias": "main", "as": "wren", "session": "old", "at": 1 },
            "/b": [{ "alias": "main", "as": "wren", "session": "new", "at": 1, "seen": 9 }, { "alias": "main" }],
        } });
        let cfg = cfg.as_object().unwrap();
        let records = crate::seat_wake::records_by_seat(cfg);
        assert_eq!(records.len(), 1);
        let newest = records.values().next().cloned();
        assert_eq!(newest, crate::seat_wake::record_for(cfg, "main", "wren"));
        assert_eq!(newest.unwrap()["session"], "new");
    }

    #[test]
    fn a_harness_that_keeps_nothing_kiwi_reads_says_nothing() {
        let env = Env::new();
        for harness in ["gemini", "cursor", "kimi", "pi"] {
            let seat = json!({ "harness": harness, "session": "x", "pid": 41 });
            assert_eq!(see(&seat, &env, &live()), None, "{harness}");
        }
        assert_eq!(see(&json!({ "session": "x" }), &env, &live()), None);
    }
}
