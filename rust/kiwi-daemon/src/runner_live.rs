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
    /// runner.ts serve's re-nudge bookkeeping: whether the last turn failed, the unread
    /// (latest seq, count) the last turn left, re-nudges sent on it, and the quota notice told.
    failed: bool,
    key: Option<(Option<i64>, usize)>,
    tries: u32,
    limit_told: Option<String>,
    /// Bumped on every delivery, so a re-nudge timer set before it stands down.
    generation: u64,
}

/// runner.ts RENUDGE_MS, RENUDGE_MAX_MS, RENUDGE_LIMIT.
pub const RENUDGE_MS: u64 = 30_000;
const RENUDGE_MAX_MS: u64 = 10 * 60_000;
const RENUDGE_LIMIT: u32 = 5;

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
    /// The newest of those unread.
    pub latest: Option<i64>,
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
            l.limit = None;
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
                    l.failed = !*ok;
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
                            *usage,
                        )
                    });
                    Some(activity(l, "idle", None))
                }
                AgentEvent::Compacted => None,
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
        Some(Wanted {
            ended,
            unread: msgs.len(),
            lead,
            latest: msgs.iter().map(|m| m.seq).max(),
            lead_name,
            seqs: msgs.iter().map(|m| m.seq).collect(),
        })
    }

    pub async fn standing(
        &self,
        channel: &str,
        agent: &str,
        lost: LostTrack,
    ) -> Option<kiwi_harness::Reminder> {
        let shared = self.shared()?;
        let seat = shared.session(channel, agent)?;
        let mut s = seat.lock().await;
        s.look_again();
        let now = crate::store::now_ms();
        match s.state(&shared.store, now).await {
            Ok(view) => reminder_of(&view.state, channel, agent, lost, now),
            Err(_) => Some(unread_reminder()),
        }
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
    /// nudged again, doubling the wait each time; after five nudges on the same work, or
    /// at once when the harness is out of quota, Kiwi says so in the channel and waits for
    /// something new. `nudge(unread, lead)` is the text a re-nudge gives.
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
            let (generation, delay) = {
                let mut all = this.live.lock().unwrap();
                let Some(l) = all.get_mut(&id) else { return };
                if l.busy {
                    return;
                }
                if w.unread == 0 {
                    l.key = None;
                    l.tries = 0;
                    if l.limit.is_none() {
                        l.limit_told = None;
                    }
                    return;
                }
                let key = (w.latest, w.unread);
                if l.key != Some(key) {
                    l.key = Some(key);
                    l.tries = 0;
                }
                if let Some(limit) = l.limit.clone() {
                    let told: String = limit
                        .chars()
                        .map(|c| if c.is_ascii_digit() { '#' } else { c })
                        .collect();
                    l.tries = RENUDGE_LIMIT + 1;
                    if l.limit_told.as_deref() != Some(told.as_str()) {
                        l.limit_told = Some(told);
                        let text = format!(
                            "**{me} can't work right now.** Its {} says: \u{201c}{limit}\u{201d} Kiwi stops nudging it until something new comes in.",
                            l.provider
                        );
                        crate::log(format!(
                            "{me} in {channel}: {} is out of quota or rate limited; not nudging it until something new comes in",
                            l.provider
                        ));
                        drop(all);
                        this.tell(&channel, &me, w.lead_name.clone(), text);
                    }
                    return;
                }
                l.limit_told = None;
                if l.tries >= RENUDGE_LIMIT {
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
                (l.generation, renudge_delay(l.tries, first_ms))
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
                    || l.key != Some((now.latest, now.unread))
                {
                    return;
                }
                l.tries += 1;
                let what = if l.failed {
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LostTrack {
    Restarted,
    Fresh,
    Compacted,
}

fn unread_reminder() -> kiwi_harness::Reminder {
    let text = "Kiwi couldn't read the channel just now. See your open work with `kiwi task` and `kiwi status`.";
    kiwi_harness::Reminder {
        text: text.into(),
        if_briefed: text.into(),
    }
}

fn reminder_of(
    state: &kiwi_core::ChannelState,
    channel: &str,
    agent: &str,
    lost: LostTrack,
    now: i64,
) -> Option<kiwi_harness::Reminder> {
    let lead = state.lead.as_deref() == Some(agent);
    let resumed = || {
        let max = kiwi_core::reentry::REENTRY_MAX;
        kiwi_core::reentry::resumed_text(state, agent, now, max, "kiwi").unwrap_or_default()
    };
    match lost {
        LostTrack::Fresh => {
            let brief = kiwi_core::brief::briefing(state, agent, channel, None, now, "kiwi", None);
            Some(kiwi_harness::Reminder {
                text: brief.text,
                if_briefed: brief.standing,
            })
        }
        LostTrack::Restarted => Some(kiwi_harness::Reminder {
            text: if lead { resumed() } else { String::new() },
            if_briefed: resumed(),
        }),
        LostTrack::Compacted => lead.then(|| kiwi_harness::Reminder {
            text: resumed(),
            if_briefed: resumed(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(seq: i64, body: &str) -> kiwi_core::wire::Message {
        serde_json::from_value(json!({
            "v": 1, "id": format!("q{seq}"), "from": "bo", "to": ["cy"], "ts": 1,
            "seq": seq, "rts": 1, "kind": "ask", "body": body, "sigOk": true,
        }))
        .unwrap()
    }

    fn led(lead: &str, asks: Vec<kiwi_core::wire::Message>) -> kiwi_core::ChannelState {
        kiwi_core::ChannelState {
            lead: Some(lead.into()),
            open_asks: asks,
            ..Default::default()
        }
    }

    #[test]
    fn what_a_seat_is_reminded_of_follows_how_it_lost_track_and_whether_it_leads() {
        let of = |lead: &str, asks, lost| reminder_of(&led(lead, asks), "lab", "boss", lost, 2);
        let open = || vec![asked(4, "still open?")];
        let board = "The board you keep as lead:\n#4 question from bo to cy: still open?";
        let both = |text: &str| {
            Some(kiwi_harness::Reminder {
                text: text.into(),
                if_briefed: text.into(),
            })
        };
        for lost in [LostTrack::Restarted, LostTrack::Compacted] {
            assert_eq!(of("boss", open(), lost), both(board));
            assert_eq!(of("boss", vec![], lost), both(""));
        }
        assert_eq!(of("ana", open(), LostTrack::Restarted), both(""));
        assert_eq!(of("ana", open(), LostTrack::Compacted), None);
        let fresh = of("boss", open(), LostTrack::Fresh).unwrap();
        assert_eq!(fresh.if_briefed, board);
        assert!(fresh.text.starts_with("You're boss in the Kiwi Channels"));
        assert!(fresh.text.ends_with(board));
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_lead_that_dies_in_its_first_turn_reads_its_instructions_again_with_the_board_as_it_is_now()
     {
        use kiwi_harness::supervisor::Launch;
        use kiwi_harness::{HarnessKind, Knobs, SessionSpec, SupEvent, Supervisor};
        use std::os::unix::fs::PermissionsExt;
        for now_open in [vec![asked(9, "asked since")], vec![]] {
            let tmp = tempfile::tempdir().unwrap();
            let bin = tmp.path().join("claude");
            let heard = tmp.path().join("heard");
            let script = format!(
                "#!/bin/sh\nread -r line\nprintf '%s\\n' \"$line\" >> '{}'\necho '{}'\nexit 3\n",
                heard.display(),
                json!({ "type": "system", "subtype": "init", "session_id": "s-1", "model": "m" })
            );
            std::fs::write(&bin, script).unwrap();
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            let (sup, mut events) = Supervisor::start(Knobs {
                backoff: std::time::Duration::from_millis(300),
                backoff_max: std::time::Duration::from_millis(300),
                fresh_after: 100,
                ..Knobs::default()
            });
            let spec = SessionSpec::new(HarnessKind::Claude, &bin, tmp.path(), "");
            sup.add("lab/boss", Launch::Headless(spec), None);
            let was = led("boss", vec![asked(4, "closed in turn one")]);
            let brief = kiwi_core::brief::briefing(&was, "boss", "lab", None, 2, "kiwi", None);
            assert!(brief.text.contains("closed in turn one"));
            sup.brief("lab/boss", brief.text, brief.standing);
            let is = led("boss", now_open.clone());
            let mut starts = 0;
            while starts < 3 {
                let e = tokio::time::timeout(std::time::Duration::from_secs(20), events.recv());
                match e.await.expect("an event").expect("the supervisor") {
                    SupEvent::Spawned { .. } => starts += 1,
                    SupEvent::Reviving { run, .. } => sup.remind(
                        "lab/boss",
                        run,
                        reminder_of(&is, "lab", "boss", LostTrack::Restarted, 3).unwrap(),
                    ),
                    _ => {}
                }
            }
            sup.shutdown().await;
            let heard = std::fs::read_to_string(&heard).unwrap();
            let again: Vec<&str> = heard.lines().skip(1).collect();
            assert!(!again.is_empty());
            for text in again {
                let count = |what: &str| text.matches(what).count();
                assert_eq!(count("closed in turn one"), 0, "{text}");
                assert_eq!(count("You're boss in the Kiwi Channels"), 1, "{text}");
                assert_eq!(
                    count("The board you keep as lead"),
                    now_open.len(),
                    "{text}"
                );
                assert_eq!(count("asked since"), now_open.len(), "{text}");
            }
        }
    }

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
