//! What a hosted headless agent's harness is doing, as `kiwi run` reported it (port of the
//! `Live` bookkeeping in src/headless/runner.ts): its activity in the daemon's `listening`
//! (working mid-turn, idle between turns, a quota or rate limit it hit), and a quiet `turn`
//! event in the room for each finished turn, with its session and the folder's HEAD commit.

use crate::Shared;
use crate::session::send::Post;
use kiwi_harness::AgentEvent;
use kiwi_harness::spec::TurnUsage;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};

/// runner.ts LIMIT_RE.
const LIMIT_WORDS: &[&str] = &[
    "quota",
    "usage limit",
    "rate limit",
    "limit reached",
    "out of credits",
    "insufficient credits",
    "credit balance",
    "upgrade your plan",
    "upgrade your subscription",
];
const LIMIT_MAX: usize = 300;

/// runner.ts limitOf: what the harness said when it is out of quota, else None.
pub fn limit_of(said: Option<&str>) -> Option<String> {
    let text = said?.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() || text.chars().count() > LIMIT_MAX {
        return None;
    }
    let low = text.to_lowercase();
    let word = |c: Option<char>| c.is_some_and(|c| c.is_alphanumeric() || c == '_');
    let hit = LIMIT_WORDS.iter().any(|w| {
        low.match_indices(w).any(|(i, _)| {
            !word(low[..i].chars().next_back()) && !word(low[i + w.len()..].chars().next())
        })
    });
    hit.then_some(text)
}

/// A finished turn: session, ok, harness, model, folder, usage.
type Turn = (
    String,
    bool,
    String,
    Option<String>,
    PathBuf,
    Option<TurnUsage>,
);

#[derive(Default)]
struct Live {
    busy: bool,
    session: Option<String>,
    model: Option<String>,
    said: Option<String>,
    tools: u32,
    limit: Option<String>,
    /// The seat's harness as configured (`claude`), its model, and its folder.
    provider: String,
    seat_model: Option<String>,
    dir: PathBuf,
}

/// Per hosted agent (`<channel>/<agent>`), what its harness is doing.
#[derive(Clone, Default)]
pub struct Runners {
    live: Arc<Mutex<HashMap<String, Live>>>,
    pub shared: Arc<OnceLock<Weak<Shared>>>,
}

fn split(id: &str) -> Option<(&str, &str)> {
    id.split_once('/')
}

fn git_line(dir: &Path, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new("git")
        .args(args)
        .current_dir(dir)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    let line = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && !line.is_empty()).then_some(line)
}

impl Runners {
    /// The harness was handed work: it is busy until its turn ends.
    pub fn delivered(&self, id: &str, provider: &str, model: Option<&str>, dir: &Path) {
        let act = {
            let mut all = self.live.lock().unwrap();
            let l = all.entry(id.to_string()).or_default();
            l.provider = provider.to_string();
            l.seat_model = model.map(str::to_string);
            l.dir = dir.to_path_buf();
            l.busy = true;
            l.said = None;
            l.tools = 0;
            l.limit = None;
            activity(l, "working", None)
        };
        self.report(id, act);
    }

    /// One event from the agent's harness.
    pub fn event(&self, id: &str, e: &AgentEvent) {
        let mut turn = None;
        let act = {
            let mut all = self.live.lock().unwrap();
            let l = all.entry(id.to_string()).or_default();
            match e {
                AgentEvent::Tool { name, .. } => {
                    l.tools += 1;
                    Some(activity(l, "working", Some(name)))
                }
                AgentEvent::Text { text } => {
                    l.said = Some(text.clone());
                    None
                }
                AgentEvent::Started { session_id, model } => {
                    l.session = Some(session_id.clone()).filter(|s| !s.is_empty());
                    if let Some(m) = model.as_ref().filter(|m| !m.is_empty()) {
                        l.model = Some(m.clone());
                    }
                    let state = if l.busy { "working" } else { "idle" };
                    Some(activity(l, state, None))
                }
                AgentEvent::TurnEnd { ok, usage, .. } => {
                    l.busy = false;
                    l.limit = if l.tools > 0 {
                        None
                    } else {
                        limit_of(l.said.as_deref())
                    };
                    turn = l.session.clone().map(|s| {
                        (
                            s,
                            *ok,
                            l.provider.clone(),
                            l.model.clone().or(l.seat_model.clone()),
                            l.dir.clone(),
                            usage.clone(),
                        )
                    });
                    Some(activity(l, "idle", None))
                }
                AgentEvent::Exit { .. } => {
                    l.busy = false;
                    Some(activity(l, "unknown", None))
                }
            }
        };
        if let Some(a) = act {
            self.report(id, a);
        }
        if let Some(t) = turn {
            self.post_turn(id, t);
        }
    }

    /// runner.ts look: how many unread messages the seat wants now (all of them for the
    /// lead, only those for it otherwise), and whether it leads. None when its session
    /// can't be read: the wake then goes ahead as asked.
    pub async fn wanted(&self, channel: &str, agent: &str) -> Option<(usize, bool)> {
        let shared = self.shared()?;
        let seat = shared.session(channel, agent)?;
        let mut s = seat.lock().await;
        let now = crate::store::now_ms();
        let view = s.state(&shared.store, now).await.ok()?;
        let lead = view.state.lead.as_deref() == Some(agent);
        let d = kiwi_core::agent_state::Delivery {
            for_me: !lead,
            ..Default::default()
        };
        let n = s.unread(&shared.store, now, &d).await.ok()?.messages.len();
        Some((n, lead))
    }

    /// The agent is gone from the supervisor.
    pub fn forget(&self, id: &str) {
        self.live.lock().unwrap().remove(id);
    }

    fn shared(&self) -> Option<Arc<Shared>> {
        self.shared.get()?.upgrade()
    }

    fn report(&self, id: &str, act: Value) {
        let Some((channel, agent)) = split(id) else {
            return;
        };
        if let Some(h) = self.shared().and_then(|s| s.agent(channel, agent)) {
            h.state.lock().unwrap().activity = Some(act);
        }
    }

    /// runner.ts recordTurns: post the turn as a quiet event from the agent's seat.
    fn post_turn(&self, id: &str, t: Turn) {
        let Some((channel, agent)) = split(id) else {
            return;
        };
        let Some(shared) = self.shared() else {
            return;
        };
        let (channel, agent) = (channel.to_string(), agent.to_string());
        tokio::spawn(async move {
            let (session, ok, provider, model, dir, usage) = t;
            let Ok(ev) = tokio::task::spawn_blocking(move || {
                turn_record(&session, ok, &provider, model, &dir, usage.as_ref())
            })
            .await
            else {
                return;
            };
            let session = ev["session"].as_str().unwrap_or_default();
            let short: String = session.chars().take(8).collect();
            let body = match ev["commit"].as_str() {
                Some(c) => format!(
                    "finished a turn in session {short} at {}",
                    c.chars().take(7).collect::<String>()
                ),
                None => format!("finished a turn in session {short}"),
            };
            let Some(seat) = shared.session(&channel, &agent) else {
                return;
            };
            for _ in 0..3 {
                let sent = seat
                    .lock()
                    .await
                    .event(
                        &shared.store,
                        ev.clone(),
                        &body,
                        &[],
                        None,
                        &Post::default(),
                    )
                    .await;
                match sent {
                    Ok(_) => return,
                    Err(e) => {
                        crate::log(format!(
                            "{agent} in {channel}: couldn't record a turn: {}",
                            e.text()
                        ));
                        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    }
                }
            }
        });
    }
}

fn activity(l: &Live, state: &str, tool: Option<&str>) -> Value {
    let harness = crate::cmds::join::canonical_harness(Some(&l.provider))
        .unwrap_or_else(|| l.provider.clone());
    let mut a = Map::new();
    a.insert("state".into(), json!(state));
    a.insert("since".into(), json!(crate::store::now_ms()));
    a.insert("harness".into(), json!(harness));
    if let Some(t) = tool {
        a.insert("tool".into(), json!(t));
    }
    if let Some(m) = &l.model {
        a.insert("model".into(), json!(m));
    }
    if let Some(lim) = &l.limit {
        a.insert("limit".into(), json!(lim));
    }
    Value::Object(a)
}

/// runner.ts turnEnded: the `turn` event of a finished turn.
fn turn_record(
    session: &str,
    ok: bool,
    provider: &str,
    model: Option<String>,
    dir: &Path,
    usage: Option<&TurnUsage>,
) -> Value {
    let commit = git_line(dir, &["rev-parse", "HEAD"]);
    let branch = commit
        .as_ref()
        .and_then(|_| git_line(dir, &["rev-parse", "--abbrev-ref", "HEAD"]))
        .filter(|b| b != "HEAD");
    let mut ev = Map::new();
    ev.insert("op".into(), json!("turn"));
    ev.insert("session".into(), json!(session));
    ev.insert("at".into(), json!(crate::store::now_ms()));
    ev.insert("ok".into(), json!(ok));
    ev.insert("harness".into(), json!(provider));
    if let Some(m) = model {
        ev.insert("model".into(), json!(m));
    }
    if let Some(c) = commit {
        ev.insert("commit".into(), json!(c));
    }
    if let Some(b) = branch {
        ev.insert("branch".into(), json!(b));
    }
    if let Some(u) = usage {
        if let Some(c) = u.cost {
            ev.insert("cost".into(), json!(c));
        }
        if let Some(t) = u.tokens {
            ev.insert("tokens".into(), json!(t));
        }
    }
    Value::Object(ev)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_are_read_from_what_the_harness_said() {
        let said = "⚠ Individual quota reached. Please upgrade your subscription. Resets in 72h.";
        assert_eq!(limit_of(Some(said)).as_deref(), Some(said));
        assert_eq!(limit_of(Some("ok")), None);
        assert_eq!(limit_of(Some("quotation marks")), None);
        assert_eq!(limit_of(Some(&"rate limit ".repeat(40))), None);
        assert_eq!(limit_of(None), None);
    }

    #[test]
    fn a_turn_record_carries_the_session_and_harness() {
        let ev = turn_record(
            "s1",
            true,
            "claude",
            Some("m".into()),
            Path::new("/nonexistent-dir"),
            None,
        );
        assert_eq!(ev["op"], "turn");
        assert_eq!(ev["session"], "s1");
        assert_eq!(ev["harness"], "claude");
        assert_eq!(ev["model"], "m");
        assert!(ev.get("commit").is_none());
    }
}
