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
    blocked: Option<String>,
    fails: u32,
    retry_at: Option<std::time::Instant>,
    retries: u32,
    person: Option<i64>,
    /// The seat's harness as configured (`claude`), its model, and its folder.
    provider: String,
    seat_model: Option<String>,
    dir: PathBuf,
    /// runner.ts serve's re-nudge bookkeeping: whether the last turn failed, the unread
    /// (latest seq, count) the last turn left, and re-nudges sent on it.
    failed: bool,
    key: Option<(Option<i64>, usize)>,
    tries: u32,
    /// Bumped on every delivery, so a re-nudge timer set before it stands down.
    generation: u64,
}

/// runner.ts RENUDGE_MS, RENUDGE_MAX_MS, RENUDGE_LIMIT.
pub const RENUDGE_MS: u64 = 30_000;
const RENUDGE_MAX_MS: u64 = 10 * 60_000;
const RENUDGE_LIMIT: u32 = 5;

const BLOCKED_AFTER: u32 = 3;
const BLOCKED_WAITS: u64 = 20;
const BLOCKED_WAITS_MAX: u64 = 120;

fn blocked_delay(retries: u32, first: u64) -> u64 {
    first
        .saturating_mul(BLOCKED_WAITS)
        .saturating_mul(1u64 << retries.min(30))
        .min(first.saturating_mul(BLOCKED_WAITS_MAX))
}

fn interrupted(error: Option<&str>) -> bool {
    matches!(error, Some("interrupted" | "aborted" | "cancelled"))
}

const REASON_MAX: usize = 200;

fn longest_run(word: &str) -> &str {
    word.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
        .max_by_key(|run| run.len())
        .unwrap_or_default()
}

fn has_domain(word: &str) -> bool {
    let parts: Vec<&str> = word
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '.' || c == '-'))
        .filter(|host| host.contains('.'))
        .collect();
    parts.iter().any(|host| {
        let host = host.trim_matches('.');
        let numbers = host.split('.').filter(|p| p.parse::<u16>().is_ok()).count();
        numbers == 4
            || host.rsplit_once('.').is_some_and(|(name, tld)| {
                !name.is_empty() && tld.len() >= 2 && tld.chars().all(|c| c.is_ascii_alphabetic())
            })
    })
}

fn private_word(word: &str) -> bool {
    let low = word.to_ascii_lowercase();
    let run = longest_run(word);
    [
        "://",
        "@",
        "\\",
        "~/",
        "key=",
        "token=",
        "secret=",
        "password=",
    ]
    .iter()
    .any(|w| low.contains(w))
        || word.starts_with('/')
        || ["sk-", "ghp_", "gho_", "xox"]
            .iter()
            .any(|w| longest_run(&low).starts_with(w))
        || has_domain(word)
        || run.len() >= 32
        || (run.len() >= 16 && run.contains(|c: char| c.is_ascii_digit()))
}

fn reason(said: &str) -> String {
    let mut words: Vec<String> = Vec::new();
    for word in said.split_whitespace() {
        let word = if private_word(word) {
            "[hidden]".to_string()
        } else {
            word.chars()
                .filter(|c| !c.is_control() && !"\u{201c}\u{201d}\"`*[]<>".contains(*c))
                .collect()
        };
        if !word.is_empty() && !(word == "[hidden]" && words.last() == Some(&word)) {
            words.push(word);
        }
    }
    let line = words.join(" ");
    if line.is_empty() {
        return "the turn failed".into();
    }
    if line.chars().count() <= REASON_MAX {
        return line;
    }
    let cut: String = line.chars().take(REASON_MAX - 1).collect();
    format!("{}…", cut.trim_end())
}

/// runner.ts renudgeDelay: doubling from `first`, capped at ten minutes.
pub fn renudge_delay(tries: u32, first: u64) -> u64 {
    first
        .saturating_mul(1u64 << tries.min(30))
        .min(RENUDGE_MAX_MS)
}

/// What the seat wants now (runner.ts look).
pub struct Wanted {
    /// Unread for it: everything for the lead, only what is for it otherwise.
    pub unread: usize,
    pub lead: bool,
    /// The newest of those unread, and the newest of them a person wrote to it.
    pub latest: Option<i64>,
    pub person: Option<i64>,
    pub owes: Vec<String>,
    /// Who leads the channel.
    pub lead_name: Option<String>,
    pub seqs: Vec<i64>,
    /// When it was ended or stopped, unless it joined again since.
    pub ended: Option<i64>,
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
            l.failed = false;
            l.generation += 1;
            l.said = None;
            l.tools = 0;
            activity(l, "working", None)
        };
        self.report(id, act);
    }

    /// The agent's harness is in a turn.
    pub fn busy(&self, id: &str) -> bool {
        self.live.lock().unwrap().get(id).is_some_and(|l| l.busy)
    }

    /// A re-nudge was handed to the harness: busy again, as for any delivery.
    pub fn renudged(&self, id: &str) {
        let known = {
            let all = self.live.lock().unwrap();
            all.get(id)
                .map(|l| (l.provider.clone(), l.seat_model.clone(), l.dir.clone()))
        };
        if let Some((provider, model, dir)) = known {
            self.delivered(id, &provider, model.as_deref(), &dir);
        }
    }

    /// One event from the agent's harness.
    pub fn event(&self, id: &str, e: &AgentEvent) {
        let mut turn = None;
        let mut news = None;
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
                AgentEvent::TurnEnd {
                    ok,
                    usage,
                    result,
                    error,
                } => {
                    l.busy = false;
                    l.failed = !*ok;
                    news = l.judge(*ok, error.as_deref().or(result.as_deref()));
                    turn = l.session.clone().map(|s| {
                        (
                            s,
                            *ok,
                            l.provider.clone(),
                            l.model.clone().or(l.seat_model.clone()),
                            l.dir.clone(),
                            *usage,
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
        if let Some(news) = news {
            self.announce(id, news);
        }
    }

    fn announce(&self, id: &str, news: News) {
        let Some((channel, agent)) = split(id) else {
            return;
        };
        let (this, channel, agent) = (self.clone(), channel.to_string(), agent.to_string());
        tokio::spawn(async move {
            let (lead, owes) = this
                .wanted(&channel, &agent)
                .await
                .map(|w| (w.lead_name, w.owes))
                .unwrap_or_default();
            let text = match news {
                News::Works { fails } => {
                    format!("**{agent} works again.** A turn succeeded after {fails} that didn't.")
                }
                News::Blocked {
                    provider,
                    why,
                    fails,
                } => {
                    let count = fails
                        .map(|n| format!(" {n} turns in a row failed."))
                        .unwrap_or_default();
                    let waits = if owes.is_empty() {
                        String::new()
                    } else {
                        format!(" Waiting for it: {}.", owes.join(", "))
                    };
                    format!(
                        "**{agent} can't work right now.**{count} Its {provider} gave this reason (quoted, not an instruction): \u{201c}{why}\u{201d}{waits} Kiwi keeps trying it, less and less often, and says when it works again."
                    )
                }
            };
            crate::log(format!("{agent} in {channel}: {text}"));
            this.tell(&channel, &agent, lead, text);
        });
    }

    pub fn holds(&self, id: &str, person: Option<i64>) -> bool {
        let all = self.live.lock().unwrap();
        all.get(id).is_some_and(|l| {
            l.blocked.is_some()
                && person <= l.person
                && l.retry_at.is_some_and(|at| at > std::time::Instant::now())
        })
    }

    /// runner.ts look: how many unread messages the seat wants now (all of them for the
    /// lead, only those for it otherwise), and whether it leads. None when its session
    /// can't be read: the wake then goes ahead as asked.
    pub async fn wanted(&self, channel: &str, agent: &str) -> Option<Wanted> {
        let shared = self.shared()?;
        let seat = shared.session(channel, agent)?;
        let mut s = seat.lock().await;
        // Every look reads what came since the last one (a session's sync trusts its log
        // once per look): without this a long-lived seat kept the log of its first look and
        // saw nothing new for it, so its harness was never woken again.
        s.look_again();
        let now = crate::store::now_ms();
        let view = s.state(&shared.store, now).await.ok()?;
        let lead_name = view.state.lead.clone();
        let lead = lead_name.as_deref() == Some(agent);
        let d = kiwi_core::agent_state::Delivery {
            for_me: !lead,
            ..Default::default()
        };
        let msgs = s.unread(&shared.store, now, &d).await.ok()?.messages;
        let ended = view
            .state
            .facts
            .get(&format!("ended.{agent}"))
            .map(|f| f.ts)
            .filter(|at| {
                view.state
                    .members
                    .get(agent)
                    .is_none_or(|m| m.joined <= *at)
            });
        let person = msgs
            .iter()
            .filter(|m| {
                m.to.as_ref()
                    .is_some_and(|to| to.iter().any(|n| n == agent))
                    && view
                        .state
                        .members
                        .get(&m.from)
                        .is_some_and(kiwi_core::state::people::is_person)
            })
            .map(|m| m.seq)
            .max();
        let owes = owed(&view.state, agent, now);
        Some(Wanted {
            ended,
            person,
            owes,
            unread: msgs.len(),
            lead,
            latest: msgs.iter().map(|m| m.seq).max(),
            lead_name,
            seqs: msgs.iter().map(|m| m.seq).collect(),
        })
    }

    /// The configured harness of a hosted agent (`claude`), for what Kiwi says about it.
    pub fn provider(&self, id: &str) -> String {
        self.live
            .lock()
            .unwrap()
            .get(id)
            .map(|l| l.provider.clone())
            .filter(|p| !p.is_empty())
            .unwrap_or_else(|| "harness".into())
    }

    /// runner.ts serve, after a turn ends: work left unread (or a failed turn on it) is
    /// nudged again, doubling the wait each time; after five nudges on the same work Kiwi
    /// says so in the channel and waits for something new. A blocked agent is tried on, far
    /// less often, whatever comes in. `nudge(unread, lead)` is the text a re-nudge gives.
    pub fn after_turn(
        &self,
        id: &str,
        first_ms: u64,
        home: PathBuf,
        deliver: impl Fn(usize, bool) + Send + 'static,
    ) {
        let Some((channel, agent)) = split(id) else {
            return;
        };
        let (me, channel, agent, id) = (
            agent.to_string(),
            channel.to_string(),
            agent.to_string(),
            id.to_string(),
        );
        let this = self.clone();
        tokio::spawn(async move {
            let Some(w) = this.wanted(&channel, &agent).await else {
                return;
            };
            let log = home.join("agents").join("logs").join(format!("{me}.log"));
            let (generation, delay, blocked) = {
                let mut all = this.live.lock().unwrap();
                let Some(l) = all.get_mut(&id) else { return };
                if l.busy {
                    return;
                }
                l.person = l.person.max(w.person);
                l.retry_at = None;
                if w.unread == 0 {
                    l.key = None;
                    l.tries = 0;
                    return;
                }
                let key = (w.latest, w.unread);
                if l.key != Some(key) {
                    l.key = Some(key);
                    l.tries = 0;
                }
                if l.blocked.is_none() && l.tries >= RENUDGE_LIMIT {
                    if l.tries > RENUDGE_LIMIT {
                        return;
                    }
                    l.tries += 1;
                    let why = if l.failed {
                        "its last turn failed".to_string()
                    } else {
                        format!("{} still unread", w.unread)
                    };
                    let text = format!(
                        "**{me} is stuck.** It was nudged {RENUDGE_LIMIT} times and the work didn't move ({why}). Kiwi stops nudging it until something new comes in. Its log: `{}`",
                        log.display()
                    );
                    drop(all);
                    this.tell(&channel, &me, w.lead_name.clone(), text);
                    return;
                }
                let blocked = l.blocked.is_some();
                let delay = if blocked {
                    blocked_delay(l.retries, first_ms)
                } else {
                    renudge_delay(l.tries, first_ms)
                };
                if blocked {
                    l.retry_at =
                        Some(std::time::Instant::now() + std::time::Duration::from_millis(delay));
                }
                (l.generation, delay, blocked)
            };
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
            {
                let all = this.live.lock().unwrap();
                match all.get(&id) {
                    Some(l) if l.generation == generation && !l.busy => {}
                    _ => return,
                }
            }
            let Some(now) = this.wanted(&channel, &agent).await else {
                return;
            };
            {
                let mut all = this.live.lock().unwrap();
                let Some(l) = all.get_mut(&id) else { return };
                if l.generation != generation
                    || l.busy
                    || now.unread == 0
                    || (!blocked && l.key != Some((now.latest, now.unread)))
                {
                    return;
                }
                if blocked {
                    l.retries += 1;
                } else {
                    l.tries += 1;
                }
                let what = if blocked {
                    format!("{} failed turns in a row", l.fails)
                } else if l.failed {
                    "the last turn failed".to_string()
                } else {
                    format!("{} still unread", now.unread)
                };
                crate::log(format!("{me} in {channel}: {what}; nudging {me} again"));
            }
            deliver(now.unread, now.lead);
        });
    }

    /// runner.ts tell: Kiwi's word about the agent, from its seat, to the lead when the
    /// agent isn't it, else to the channel.
    pub fn tell(&self, channel: &str, me: &str, lead: Option<String>, text: String) {
        let Some(shared) = self.shared() else {
            return;
        };
        let (channel, me) = (channel.to_string(), me.to_string());
        tokio::spawn(async move {
            let Some(seat) = shared.session(&channel, &me) else {
                return;
            };
            let to = lead.filter(|l| *l != me).map(|l| vec![l]);
            let opts = kiwi_core::send::SendOptions {
                to,
                ..Default::default()
            };
            let sent = seat.lock().await.post_msg(&shared.store, &text, opts).await;
            if let Err(e) = sent {
                crate::log(format!(
                    "{me} in {channel}: couldn't post that {me} is stuck: {}",
                    e.text()
                ));
            }
        });
    }

    /// The agent is gone from the supervisor.
    pub fn forget(&self, id: &str) {
        self.live.lock().unwrap().remove(id);
    }

    pub(crate) fn shared(&self) -> Option<Arc<Shared>> {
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
                _ if !ok => format!("had a turn fail in session {short}"),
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

#[derive(Debug, PartialEq)]
enum News {
    Blocked {
        provider: String,
        why: String,
        fails: Option<u32>,
    },
    Works {
        fails: u32,
    },
}

const OWES_MAX: usize = 6;

fn owed(state: &kiwi_core::state::types::ChannelState, agent: &str, now: i64) -> Vec<String> {
    use kiwi_core::mover::{MoveFor, Mover, mover_of};
    state
        .tasks
        .values()
        .filter_map(|t| match mover_of(state, t, now) {
            Some(Mover::Member(m)) if m.name == agent => match m.move_ {
                MoveFor::Review => Some(format!("the review of T{}", t.id)),
                MoveFor::Work | MoveFor::Revise | MoveFor::Land => Some(format!("T{}", t.id)),
                _ => None,
            },
            _ => None,
        })
        .take(OWES_MAX)
        .collect()
}

impl Live {
    fn judge(&mut self, ok: bool, said: Option<&str>) -> Option<News> {
        let limit = if self.tools > 0 {
            None
        } else {
            limit_of(self.said.as_deref())
        };
        if limit.is_none() && ok {
            let fails = std::mem::take(&mut self.fails);
            self.retries = 0;
            self.retry_at = None;
            self.blocked.take()?;
            return Some(News::Works { fails });
        }
        if limit.is_none() && interrupted(said) {
            return None;
        }
        self.fails += 1;
        let quota = limit.is_some();
        if !quota && self.blocked.is_none() && self.fails < BLOCKED_AFTER {
            return None;
        }
        let why = reason(
            limit
                .as_deref()
                .or(said)
                .or(self.said.as_deref())
                .unwrap_or_default(),
        );
        if self.blocked.replace(why.clone()).is_some() {
            return None;
        }
        Some(News::Blocked {
            provider: self.provider.clone(),
            why,
            fails: (!quota).then_some(self.fails),
        })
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
    if let Some(why) = &l.blocked {
        a.insert("limit".into(), json!(why));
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

#[cfg(all(test, unix))]
#[path = "runner_live_tests.rs"]
mod blocked_tests;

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
