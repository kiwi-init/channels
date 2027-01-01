//! The seat's card kept current from its hooks: port of refreshCard, refreshSession,
//! refreshWhere and markFresh in src/agent/messaging.ts, with detectWhere and mergeCard
//! from src/card.ts. A card goes out only when something on it changed.

use super::relay_api::Refusal;
use super::send::{Post, SendError};
use super::state::Session;
use crate::Shared;
use crate::hooks::procs::Env;
use crate::store::Store;
use kiwi_core::card::Given;
use kiwi_core::wire::Card;
use kiwi_harness::Quiet;
use kiwi_proto::Identity;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::task::JoinHandle;

/// Where the agent works: its repo (`owner/name`) and branch.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Where {
    pub repo: Option<String>,
    pub branch: Option<String>,
}

/// card.ts repoName: `owner/name` from a remote url.
pub fn repo_name(url: &str) -> Option<String> {
    let url = url.trim_end_matches('/');
    let url = url.strip_suffix(".git").unwrap_or(url);
    let mut parts = url.rsplitn(3, ['/', ':']);
    let name = parts.next().filter(|s| !s.is_empty())?;
    let owner = parts.next().filter(|s| !s.is_empty())?;
    parts.next()?;
    Some(format!("{owner}/{name}"))
}

fn git_dirs(cwd: &Path) -> Option<Option<(PathBuf, PathBuf)>> {
    let mut dir = std::path::absolute(cwd).ok()?;
    loop {
        let dot = dir.join(".git");
        if dot.is_dir() {
            return Some(Some((dot.clone(), dot)));
        }
        if dot.is_file() {
            let text = std::fs::read_to_string(&dot).ok()?;
            let to = text
                .lines()
                .find_map(|l| l.strip_prefix("gitdir:").map(str::trim));
            let Some(to) = to else {
                // TS: a .git file that names no gitdir counts as no repo.
                return Some(None);
            };
            let git = dir.join(to);
            let common_file = git.join("commondir");
            let common = if common_file.is_file() {
                git.join(std::fs::read_to_string(&common_file).ok()?.trim())
            } else {
                git.clone()
            };
            return Some(Some((git, common)));
        }
        if !dir.pop() {
            return Some(None);
        }
    }
}

fn origin_url(config: &str) -> Option<String> {
    let mut in_origin = false;
    for raw in config.split('\n') {
        let line = raw.trim();
        if line.starts_with('[') {
            let inner = line.trim_start_matches('[').trim_end_matches(']');
            let mut w = inner.split_whitespace();
            in_origin = line.ends_with(']')
                && w.next() == Some("remote")
                && w.next() == Some("\"origin\"")
                && w.next().is_none();
        } else if in_origin {
            if let Some(rest) = line.strip_prefix("url") {
                if let Some(v) = rest.trim_start().strip_prefix('=') {
                    return Some(v.trim().to_string());
                }
            }
        }
    }
    None
}

/// git-where.ts readGitFiles: the origin url and branch read from the git folder's files,
/// or None when only git itself can tell (includes, url rewrites, GIT_DIR).
fn read_git_files(cwd: &Path) -> Option<Where> {
    let Some((git, common)) = git_dirs(cwd)? else {
        return Some(Where::default());
    };
    let config = std::fs::read_to_string(common.join("config")).ok()?;
    let lower = config.to_lowercase();
    if lower.contains("insteadof") || lower.contains("includeif") || lower.contains("[include]") {
        return None;
    }
    let head = std::fs::read_to_string(git.join("HEAD")).ok()?;
    Some(Where {
        repo: origin_url(&config).as_deref().and_then(repo_name),
        branch: head
            .trim()
            .strip_prefix("ref: refs/heads/")
            .map(str::to_string),
    })
}

fn git(args: &[&str], cwd: &Path) -> Option<String> {
    let out = std::process::Command::new("git")
        .quiet()
        .args(args)
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    let s = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (out.status.success() && !s.is_empty()).then_some(s)
}

/// card.ts detectWhere, for a hook's working directory and environment.
pub fn detect_where(cwd: &Path, env: &std::collections::HashMap<String, String>) -> Where {
    if !env.contains_key("GIT_DIR") && !env.contains_key("GIT_WORK_TREE") {
        if let Some(w) = read_git_files(cwd) {
            return w;
        }
    }
    Where {
        repo: git(&["remote", "get-url", "origin"], cwd)
            .as_deref()
            .and_then(repo_name),
        branch: git(&["rev-parse", "--abbrev-ref", "HEAD"], cwd).filter(|b| b != "HEAD"),
    }
}

const CARD_WAIT: Duration = Duration::from_secs(1);

pub enum Detected {
    Whole(Card),
    Late {
        at_hand: Card,
        whole: JoinHandle<Card>,
    },
}

impl Detected {
    pub async fn here(env: Env, dir: Option<PathBuf>, harness: Option<String>) -> Detected {
        let at_hand = Card {
            harness: harness.clone(),
            ..crate::host::facts_at_hand().card()
        };
        let look = move || {
            let place = dir.map_or_else(Where::default, |d| detect_where(&d, &env));
            Card {
                harness,
                repo: place.repo,
                branch: place.branch,
                ..crate::host::host_facts(&env).card()
            }
        };
        Self::within(CARD_WAIT, at_hand, look).await
    }

    async fn within(
        limit: Duration,
        at_hand: Card,
        look: impl FnOnce() -> Card + Send + 'static,
    ) -> Detected {
        let mut whole = tokio::task::spawn_blocking(look);
        match tokio::time::timeout(limit, &mut whole).await {
            Ok(Ok(card)) => Detected::Whole(card),
            Ok(Err(_)) => Detected::Whole(at_hand),
            Err(_) => Detected::Late { at_hand, whole },
        }
    }

    pub fn card(&self) -> &Card {
        match self {
            Detected::Whole(card) | Detected::Late { at_hand: card, .. } => card,
        }
    }

    pub fn is_late(&self) -> bool {
        matches!(self, Detected::Late { .. })
    }

    pub async fn refresh(
        self,
        shared: &Arc<Shared>,
        s: &mut Session,
        given: Given,
        real: Option<&str>,
    ) {
        let now = match &self {
            Detected::Whole(card) => card.clone(),
            Detected::Late { at_hand, .. } => {
                let state = s.state(&shared.store, crate::store::now_ms()).await;
                let held = state
                    .ok()
                    .and_then(|v| v.state.members.get(s.me()).cloned());
                with_facts_of(at_hand, held.and_then(|m| m.card).map(|c| c.card))
            }
        };
        let _ = s.refresh_card(&shared.store, &now, &given, real).await;
        let (alias, seat) = (s.alias.clone(), s.access.id.clone());
        self.follow(shared, &alias, &seat, given);
    }

    pub fn follow(self, shared: &Arc<Shared>, alias: &str, seat: &Identity, given: Given) {
        let Detected::Late { whole, .. } = self else {
            return;
        };
        let (shared, alias, seat) = (shared.clone(), alias.to_string(), seat.clone());
        tokio::spawn(async move {
            let Ok(card) = whole.await else { return };
            let late = LateFacts { card, given, seat };
            if late.fill(&shared, &alias, &LOOK_AGAIN).await == Filled::GaveUp {
                crate::log(format!(
                    "{} in {alias}: couldn't add this computer's facts to its card",
                    late.seat.name
                ));
            }
        });
    }
}

fn with_facts_of(at_hand: &Card, held: Option<Card>) -> Card {
    let Some(held) = held.filter(|h| same_computer(h, at_hand)) else {
        return at_hand.clone();
    };
    Card {
        cpu: held.cpu,
        memory: held.memory,
        tools: held.tools,
        repo: held.repo,
        branch: held.branch,
        ..at_hand.clone()
    }
}

fn same_computer(a: &Card, b: &Card) -> bool {
    let cores = |c: &Card| {
        let cpu = c.cpu.as_deref().unwrap_or_default();
        cpu.split(" · ").next().map(str::to_string)
    };
    a.os == b.os && a.arch == b.arch && cores(a) == cores(b)
}

const LOOK_AGAIN: [Duration; 5] = [
    Duration::from_secs(2),
    Duration::from_secs(10),
    Duration::from_secs(30),
    Duration::from_secs(60),
    Duration::from_secs(300),
];

#[derive(Debug, PartialEq, Eq)]
enum Filled {
    Sent,
    NothingToAdd,
    GaveUp,
}

struct LateFacts {
    card: Card,
    given: Given,
    seat: Identity,
}

impl LateFacts {
    async fn fill(&self, shared: &Arc<Shared>, alias: &str, again: &[Duration]) -> Filled {
        let mut again = again.iter();
        loop {
            if let Some(done) = self.fill_now(shared, alias).await {
                return done;
            }
            let Some(wait) = again.next() else {
                return Filled::GaveUp;
            };
            tokio::time::sleep(*wait).await;
        }
    }

    async fn fill_now(&self, shared: &Arc<Shared>, alias: &str) -> Option<Filled> {
        let seat = shared.session(alias, &self.seat.name)?;
        let mut s = seat.lock().await;
        if s.access.id.pk != self.seat.pk {
            return Some(Filled::NothingToAdd);
        }
        s.look_again();
        let state = match s.state(&shared.store, crate::store::now_ms()).await {
            Ok(view) => view.state,
            Err(Refusal::Gone(_)) => return Some(Filled::NothingToAdd),
            Err(_) => return None,
        };
        let me = state.members.get(&self.seat.name)?;
        if kiwi_core::finished::is_ended(&state, &self.seat.name)
            || !me.active
            || me.pk != self.seat.pk
            || kiwi_core::state::people::is_person(me)
            || !kiwi_core::scopes::can_post(&me.scopes)
        {
            return Some(Filled::NothingToAdd);
        }
        if state.hold.is_some() {
            return None;
        }
        let held = me.card.as_ref().map(|c| &c.card);
        let runs = me.runs.is_some();
        let Some(mut card) = self.added_to(held) else {
            return Some(Filled::NothingToAdd);
        };
        if runs {
            card.harness = None;
            card.model = None;
        }
        if same_card(held, &card) {
            return Some(Filled::NothingToAdd);
        }
        match s.send_card(&shared.store, &card, runs).await {
            Ok(_) => Some(Filled::Sent),
            Err(SendError::Rejected(_) | SendError::Refused(Refusal::Gone(_))) => {
                Some(Filled::NothingToAdd)
            }
            Err(SendError::Refused(_)) => None,
        }
    }

    fn added_to(&self, held: Option<&Card>) -> Option<Card> {
        let Some(held) = held else {
            return Some(kiwi_core::card::merge_card(&self.card, None, &self.given));
        };
        if !same_computer(held, &self.card) {
            return None;
        }
        let chip_missing = held.cpu.as_ref().is_some_and(|c| !c.contains(" · "));
        let cpu = if chip_missing { &self.card } else { held };
        let nowhere = held.repo.is_none() && held.branch.is_none();
        let place = if nowhere { &self.card } else { held };
        let held_tools = held.tools.clone().filter(|t| !t.is_empty());
        Some(Card {
            cpu: cpu.cpu.clone(),
            memory: held.memory.clone().or_else(|| self.card.memory.clone()),
            tools: held_tools.or_else(|| self.card.tools.clone()),
            repo: place.repo.clone(),
            branch: place.branch.clone(),
            ..held.clone()
        })
    }
}

/// session-print.ts sessionFingerprint: what a card shows of a harness session id.
pub fn session_fingerprint(room_id: &str, session: &str) -> String {
    let d = Sha256::digest(format!("kiwi-session:{room_id}:{session}").as_bytes());
    kiwi_proto::b64::b64url(&d[..12])
}

/// card.ts sameCard.
pub fn same_card(a: Option<&Card>, b: &Card) -> bool {
    let Some(a) = a else { return false };
    let keys = |c: &Card| {
        [
            c.os.clone(),
            c.arch.clone(),
            c.harness.clone(),
            c.model.clone(),
            c.cpu.clone(),
            c.memory.clone(),
            c.repo.clone(),
            c.branch.clone(),
            c.note.clone(),
            c.fresh.map(|f| f.to_string()),
            c.session.clone(),
        ]
    };
    if keys(a) != keys(b) {
        return false;
    }
    let mut ta = a.tools.clone().unwrap_or_default();
    let mut tb: Vec<String> = b
        .tools
        .clone()
        .unwrap_or_default()
        .iter()
        .map(|t| t.to_lowercase())
        .collect();
    ta.sort();
    tb.sort();
    ta == tb
}

/// The card refreshCard sends for a card that moved to `where` (movedCard, then mergeCard
/// with the card it had, `fresh` given), before the session and `runs` rules.
fn moved(was: &Card, w: &Where, fresh: Option<i64>) -> Card {
    let mut c = was.clone();
    c.repo = w.repo.clone();
    c.branch = w.branch.clone();
    if let Some(tools) = &c.tools {
        let mut seen = std::collections::HashSet::new();
        let tools: Vec<String> = tools.iter().filter(|t| seen.insert(*t)).cloned().collect();
        c.tools = (!tools.is_empty()).then_some(tools);
    }
    if fresh.is_some() {
        c.fresh = fresh;
    }
    c
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refreshed {
    Sent,
    Unchanged,
    Kept(&'static str),
}

impl Session {
    /// Whether this seat may send its card now, and the card it holds (refreshCard's rule:
    /// an agent with post rights, the channel not on hold).
    async fn card_now(&mut self, store: &Store) -> Result<Option<(Option<Card>, bool)>, SendError> {
        let now = crate::store::now_ms();
        let state = self.state(store, now).await?.state;
        let Some(me) = state.members.get(self.me()) else {
            return Ok(None);
        };
        if kiwi_core::state::people::is_person(me)
            || !kiwi_core::scopes::can_post(&me.scopes)
            || state.hold.is_some()
        {
            return Ok(None);
        }
        Ok(Some((
            me.card.as_ref().map(|held| held.card.clone()),
            me.runs.is_some(),
        )))
    }

    async fn send_card(
        &mut self,
        store: &Store,
        card: &Card,
        runs: bool,
    ) -> Result<bool, SendError> {
        let body = format!(
            "card: {}",
            kiwi_core::format::card_line(Some(card), runs, true)
        );
        let mut ev = serde_json::to_value(card).unwrap_or(Value::Null);
        if let Some(o) = ev.as_object_mut() {
            o.remove("at");
            o.insert("op".into(), Value::String("card".into()));
        }
        self.event(store, ev, &body, &[], None, &Post::default())
            .await?;
        Ok(true)
    }

    /// messaging.ts refreshWhere and markFresh: the card names where the agent works now
    /// (and, from a fresh session start, when it started fresh). `real` is the harness
    /// session the hook runs in, if it has a real one.
    pub async fn refresh_where(
        &mut self,
        store: &Store,
        w: &Where,
        fresh: Option<i64>,
        real: Option<&str>,
    ) -> Result<bool, SendError> {
        let Some((Some(was), runs)) = self.card_now(store).await? else {
            return Ok(false);
        };
        let mut card = moved(&was, w, fresh);
        if let Some(real) = real {
            card.session = Some(session_fingerprint(&self.access.room, real));
        }
        if runs {
            card.harness = None;
            card.model = None;
        }
        if same_card(Some(&was), &card) {
            return Ok(false);
        }
        self.send_card(store, &card, runs).await
    }

    /// messaging.ts refreshCard: the card `detected` here, merged with the one held and what
    /// was `given` by hand, with the harness session's fingerprint when `real` names one.
    /// A seat whose `runs` the owner signed doesn't send harness and model again. Sent only
    /// by an agent that may post, off hold, when it says something new.
    pub async fn refresh_card(
        &mut self,
        store: &Store,
        detected: &Card,
        given: &Given,
        real: Option<&str>,
    ) -> Result<Refreshed, SendError> {
        let now = crate::store::now_ms();
        let state = self.state(store, now).await?.state;
        let Some(me) = state.members.get(self.me()).cloned() else {
            return Ok(Refreshed::Kept(
                "the channel doesn't have you as a member yet",
            ));
        };
        if kiwi_core::state::people::is_person(&me) {
            return Ok(Refreshed::Kept(
                "only an agent has one, and this seat is a person's",
            ));
        }
        let was = me.card.as_ref().map(|c| c.card.clone());
        let mut card = kiwi_core::card::merge_card(detected, was.as_ref(), given);
        let session = real
            .map(|r| session_fingerprint(&self.access.room, r))
            .or_else(|| was.as_ref().and_then(|w| w.session.clone()));
        if session.is_some() {
            card.session = session;
        }
        let runs = me.runs.is_some();
        if runs {
            card.harness = None;
            card.model = None;
        }
        if same_card(was.as_ref(), &card) {
            return Ok(Refreshed::Unchanged);
        }
        if !kiwi_core::scopes::can_post(&me.scopes) {
            return Ok(Refreshed::Kept("the owner lets you only read this channel"));
        }
        if state.hold.is_some() {
            return Ok(Refreshed::Kept("the channel is on hold"));
        }
        self.send_card(store, &card, runs).await?;
        Ok(Refreshed::Sent)
    }

    /// messaging.ts refreshSession: the card names the harness session the seat runs in.
    pub async fn refresh_session(
        &mut self,
        store: &Store,
        real: Option<&str>,
    ) -> Result<bool, SendError> {
        let Some(real) = real else { return Ok(false) };
        let Some((was, runs)) = self.card_now(store).await? else {
            return Ok(false);
        };
        let was = was.unwrap_or_default();
        let session = session_fingerprint(&self.access.room, real);
        if was.session.as_deref() == Some(session.as_str()) {
            return Ok(false);
        }
        let card = Card {
            session: Some(session),
            ..was
        };
        self.send_card(store, &card, runs).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_member_without_a_card_gets_one_with_its_session() {
        let ch = crate::session::behind::tests::Channel::new(1, |_| ("ash", "hi".into())).await;
        let (_home, d) = ch.daemon().await;
        let seat = d.shared.session("main", "wren").unwrap();
        let mut wren = seat.lock().await;
        let store = &d.shared.store;
        let now = crate::store::now_ms();
        let before = wren.state(store, now).await.unwrap().state;
        assert!(before.members["wren"].card.is_none());
        assert!(wren.refresh_session(store, Some("new")).await.unwrap());
        let after = wren.state(store, now).await.unwrap().state;
        let card = &after.members["wren"].card.as_ref().unwrap().card;
        assert_eq!(card.session, Some(session_fingerprint("ROOM", "new")));
        assert!(!wren.refresh_session(store, Some("new")).await.unwrap());
    }

    #[test]
    fn names_repos() {
        assert_eq!(
            repo_name("git@github.com:kiwi-init/channels.git").as_deref(),
            Some("kiwi-init/channels")
        );
        assert_eq!(
            repo_name("https://github.com/kiwi-init/channels/").as_deref(),
            Some("kiwi-init/channels")
        );
        assert_eq!(repo_name("channels"), None);
    }

    #[test]
    fn reads_origin_and_branch_from_files() {
        let dir = std::env::temp_dir().join(format!("kiwi-where-{}", std::process::id()));
        let git = dir.join(".git");
        std::fs::create_dir_all(git.join("refs")).unwrap();
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(
            git.join("config"),
            "[core]\n\tbare = false\n[remote \"origin\"]\n\turl = git@github.com:a/b.git\n",
        )
        .unwrap();
        std::fs::write(git.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        let w = detect_where(&dir.join("sub"), &Default::default());
        assert_eq!(
            w,
            Where {
                repo: Some("a/b".into()),
                branch: Some("main".into())
            }
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn same_cards_ignore_tool_order() {
        let a = Card {
            tools: Some(vec!["git".into(), "bun".into()]),
            ..Card::default()
        };
        let b = Card {
            tools: Some(vec!["Bun".into(), "git".into()]),
            ..Card::default()
        };
        assert!(same_card(Some(&a), &b));
        assert!(!same_card(None, &b));
        let c = Card {
            fresh: Some(1),
            ..a.clone()
        };
        assert!(!same_card(Some(&a), &c));
    }

    fn card(memory: &str) -> Card {
        Card {
            os: Some("linux".into()),
            memory: Some(memory.into()),
            ..Card::default()
        }
    }

    #[tokio::test]
    async fn a_look_that_hangs_gives_what_is_at_hand_and_the_whole_card_later() {
        let (go, wait) = std::sync::mpsc::channel::<()>();
        let at_hand = crate::host::facts_at_hand().card();
        assert!(at_hand.os.is_some() && at_hand.memory.is_none());
        let limit = Duration::from_millis(50);
        let look = move || {
            wait.recv().unwrap();
            card("16 GB")
        };
        let late = Detected::within(limit, at_hand.clone(), look).await;
        assert!(late.is_late());
        assert_eq!(late.card(), &at_hand);
        go.send(()).unwrap();
        let Detected::Late { whole, .. } = late else {
            panic!("not late");
        };
        assert_eq!(whole.await.unwrap(), card("16 GB"));
        let quick = Detected::within(CARD_WAIT, at_hand, || card("8 GB")).await;
        assert!(!quick.is_late());
        assert_eq!(quick.card(), &card("8 GB"));
    }

    struct Scene {
        d: crate::Daemon,
        seat: crate::SeatSession,
        url: String,
        _home: tempfile::TempDir,
    }

    const SOON: [Duration; 3] = [Duration::from_millis(100); 3];

    impl Scene {
        async fn new(may_post: bool) -> Scene {
            Scene::joined(1, may_post).await
        }

        async fn joined(at: i64, may_post: bool) -> Scene {
            use crate::session::state::tests::{record, relay_with};
            let [ash, wren] = ["ash", "wren"].map(Identity::generate);
            let key = kiwi_proto::crypto::new_channel_key();
            let mut row = record(&ash, &key, &wren);
            let mut rec = serde_json::json!({
                "room": "ROOM", "member": wren.pk, "mxpk": wren.xpk, "name": "wren",
                "kind": "agent", "at": at
            });
            if !may_post {
                rec["scopes"] = serde_json::json!([]);
            }
            let signed = ash.sign(rec.as_object().unwrap()).unwrap();
            let ad = kiwi_core::member_record::record_ad("ROOM");
            let text = Value::Object(signed).to_string();
            row["rec"] =
                serde_json::json!(kiwi_proto::crypto::seal_with(&key, &text, &ad).unwrap());
            let members = serde_json::json!([record(&ash, &key, &ash), row]);
            let (url, _) = relay_with(vec![], members).await;
            let home = tempfile::tempdir().unwrap();
            let d = crate::Daemon::start(home.path(), crate::Plugins::default())
                .await
                .unwrap();
            let access = crate::session::history::Access {
                relay: url.clone(),
                room: "ROOM".into(),
                owner_pk: ash.pk.clone(),
                epoch: 0,
                keys: serde_json::json!({ "0": key })
                    .as_object()
                    .cloned()
                    .unwrap(),
                id: wren,
            };
            let seat = Session::without_key_file("ch", home.path().to_path_buf(), access);
            let seat = Arc::new(tokio::sync::Mutex::new(seat));
            let at = ("ch".to_string(), "wren".to_string());
            d.shared.sessions.lock().unwrap().insert(at, seat.clone());
            Scene {
                d,
                seat,
                url,
                _home: home,
            }
        }

        async fn shown(&self) -> Option<Card> {
            let mut s = self.seat.lock().await;
            s.look_again();
            let state = s.state(&self.d.shared.store, crate::store::now_ms()).await;
            let held = state.unwrap().state.members["wren"].card.clone();
            held.map(|c| c.card)
        }

        async fn refresh(&self, detected: Detected, real: Option<&str>) {
            let mut s = self.seat.lock().await;
            s.look_again();
            let given = Given::default();
            detected.refresh(&self.d.shared, &mut s, given, real).await;
        }

        async fn say(&self, ev: Value) {
            let mut s = self.seat.lock().await;
            s.event(&self.d.shared.store, ev, "", &[], None, &Post::default())
                .await
                .unwrap();
        }

        async fn late(&self) -> LateFacts {
            LateFacts {
                card: here("32 GB", "late/place"),
                given: Given::default(),
                seat: self.seat.lock().await.access.id.clone(),
            }
        }

        async fn fill(&self, late: &LateFacts) -> Filled {
            late.fill(&self.d.shared, "ch", &SOON).await
        }
    }

    fn at_hand() -> Card {
        crate::host::facts_at_hand().card()
    }

    fn here(memory: &str, repo: &str) -> Card {
        Card {
            memory: Some(memory.into()),
            tools: Some(vec!["git".into()]),
            repo: Some(repo.into()),
            ..at_hand()
        }
    }

    fn hanging(memory: &'static str) -> (std::sync::mpsc::Sender<()>, Detected) {
        let (go, wait) = std::sync::mpsc::channel::<()>();
        let late = Detected::Late {
            at_hand: at_hand(),
            whole: tokio::task::spawn_blocking(move || {
                let _ = wait.recv();
                here(memory, "late/place")
            }),
        };
        (go, late)
    }

    #[tokio::test]
    async fn a_first_card_goes_out_at_once_and_its_facts_follow() {
        let scene = Scene::new(true).await;
        let (go, late) = hanging("32 GB");
        scene.refresh(late, Some("session a")).await;
        let first = scene.shown().await.unwrap();
        assert!(first.memory.is_none() && first.session.is_some());
        go.send(()).unwrap();
        let follows = async {
            loop {
                let now = scene.shown().await.unwrap();
                if now.memory.is_some() {
                    return now;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        let now = tokio::time::timeout(Duration::from_secs(10), follows)
            .await
            .expect("the facts never followed");
        assert_eq!(now.memory.as_deref(), Some("32 GB"));
        assert_eq!(now.repo.as_deref(), Some("late/place"));
        assert_eq!(now.session, first.session);
        scene.d.shared.stop();
    }

    #[tokio::test]
    async fn late_facts_change_nothing_a_newer_join_said() {
        let scene = Scene::new(true).await;
        let (_go, late) = hanging("32 GB");
        scene.refresh(late, Some("session a")).await;
        let old = scene.late().await;

        let newer = Detected::Whole(here("16 GB", "newer/place"));
        scene.refresh(newer, Some("session b")).await;
        let shown = scene.shown().await;
        assert_eq!(scene.fill(&old).await, Filled::NothingToAdd);
        assert_eq!(scene.shown().await, shown);

        let (_go, slow_too) = hanging("32 GB");
        scene.refresh(slow_too, Some("session c")).await;
        let now = scene.shown().await.unwrap();
        let print = |real| Some(session_fingerprint("ROOM", real));
        assert_eq!(now.session, print("session c"));
        assert_eq!(now.memory.as_deref(), Some("16 GB"), "it was blanked");
        assert_eq!(now.repo.as_deref(), Some("newer/place"));
        scene.d.shared.stop();
    }

    #[tokio::test]
    async fn late_facts_keep_the_place_a_newer_card_names() {
        let scene = Scene::new(true).await;
        let old = scene.late().await;
        let moved = Card {
            repo: Some("newer/place".into()),
            ..at_hand()
        };
        scene
            .refresh(Detected::Whole(moved), Some("session b"))
            .await;
        assert_eq!(scene.fill(&old).await, Filled::Sent);
        let now = scene.shown().await.unwrap();
        assert_eq!(now.memory.as_deref(), Some("32 GB"));
        assert_eq!(now.repo.as_deref(), Some("newer/place"));
        assert_eq!(now.session, Some(session_fingerprint("ROOM", "session b")));
        assert_eq!(scene.fill(&old).await, Filled::NothingToAdd);
        scene.d.shared.stop();
    }

    fn with_chip(chip: &str) -> Option<String> {
        Some(format!("{} · {chip}", at_hand().cpu.unwrap()))
    }

    #[tokio::test]
    async fn late_facts_keep_the_chip_and_tools_of_a_newer_card_without_memory() {
        let scene = Scene::new(true).await;
        let mut old = scene.late().await;
        old.card.cpu = with_chip("A");
        let newer = Card {
            cpu: with_chip("B"),
            tools: Some(vec!["git".into(), "docker".into()]),
            ..at_hand()
        };
        scene
            .refresh(Detected::Whole(newer.clone()), Some("session b"))
            .await;
        assert_eq!(scene.fill(&old).await, Filled::Sent);
        let now = scene.shown().await.unwrap();
        assert_eq!(now.cpu, newer.cpu);
        assert_eq!(now.tools, newer.tools);
        assert_eq!(now.memory.as_deref(), Some("32 GB"));
        assert_eq!(now.repo.as_deref(), Some("late/place"));
        assert_eq!(now.session, Some(session_fingerprint("ROOM", "session b")));
        scene.d.shared.stop();
    }

    #[tokio::test]
    async fn late_facts_fill_what_a_card_with_memory_lacks() {
        let scene = Scene::new(true).await;
        let before = Card {
            memory: Some("16 GB".into()),
            ..at_hand()
        };
        scene.refresh(Detected::Whole(before), None).await;
        let (_go, late) = hanging("32 GB");
        scene.refresh(late, None).await;
        let mut found = scene.late().await;
        found.card.cpu = with_chip("A");
        found.card.branch = Some("main".into());
        assert_eq!(scene.fill(&found).await, Filled::Sent);
        let now = scene.shown().await.unwrap();
        assert_eq!(now.memory.as_deref(), Some("16 GB"));
        assert_eq!(now.cpu, with_chip("A"));
        assert_eq!(now.tools, Some(vec!["git".into()]));
        assert_eq!(now.repo.as_deref(), Some("late/place"));
        assert_eq!(now.branch.as_deref(), Some("main"));
        assert_eq!(scene.fill(&found).await, Filled::NothingToAdd);
        scene.d.shared.stop();
    }

    #[tokio::test]
    async fn late_facts_are_not_for_a_card_from_another_computer() {
        let scene = Scene::new(true).await;
        let old = scene.late().await;
        let elsewhere = Card {
            os: Some("plan9".into()),
            ..at_hand()
        };
        scene.refresh(Detected::Whole(elsewhere), None).await;
        let shown = scene.shown().await;
        assert_eq!(scene.fill(&old).await, Filled::NothingToAdd);
        assert_eq!(scene.shown().await, shown);
        scene.d.shared.stop();
    }

    #[tokio::test]
    async fn late_facts_are_not_for_another_seat_of_that_name() {
        let scene = Scene::new(true).await;
        let old = LateFacts {
            seat: Identity::generate("wren"),
            ..scene.late().await
        };
        assert_eq!(scene.fill(&old).await, Filled::NothingToAdd);
        assert!(scene.shown().await.is_none());
        scene.d.shared.stop();
    }

    #[tokio::test]
    async fn late_facts_are_not_sent_for_an_agent_that_ended_left_or_may_not_post() {
        let ended = Scene::new(true).await;
        let fact = serde_json::json!({ "op": "fact.set", "key": "ended.wren", "value": "done" });
        ended.say(fact).await;
        let late = ended.late().await;
        assert_eq!(ended.fill(&late).await, Filled::NothingToAdd);
        assert!(ended.shown().await.is_none());

        let left = Scene::new(true).await;
        let late = left.late().await;
        let gone = serde_json::json!({ "op": "member.gone", "member": "wren", "pk": late.seat.pk });
        left.say(gone).await;
        assert_eq!(left.fill(&late).await, Filled::NothingToAdd);

        let muted = Scene::new(false).await;
        let late = muted.late().await;
        assert_eq!(muted.fill(&late).await, Filled::NothingToAdd);
        assert!(muted.shown().await.is_none());
    }

    #[tokio::test]
    async fn late_facts_reach_an_agent_that_joined_after_one_of_its_name_ended() {
        let later = crate::store::now_ms() + 60_000;
        let scene = Scene::joined(later, true).await;
        let fact = serde_json::json!({ "op": "fact.set", "key": "ended.wren", "value": "done" });
        scene.say(fact).await;
        let late = scene.late().await;
        assert_eq!(scene.fill(&late).await, Filled::Sent);
        let now = scene.shown().await.unwrap();
        assert_eq!(now.memory.as_deref(), Some("32 GB"));
        scene.d.shared.stop();
    }

    #[tokio::test]
    async fn late_facts_wait_for_a_relay_that_is_away_but_not_for_ever() {
        let scene = Scene::new(true).await;
        let late = scene.late().await;
        scene.seat.lock().await.access.relay = "http://127.0.0.1:9".into();
        assert_eq!(scene.fill(&late).await, Filled::GaveUp);
        let back = async {
            tokio::time::sleep(Duration::from_millis(150)).await;
            scene.seat.lock().await.access.relay = scene.url.clone();
        };
        let (filled, ()) = tokio::join!(scene.fill(&late), back);
        assert_eq!(filled, Filled::Sent);
        let now = scene.shown().await.unwrap();
        assert_eq!(now.memory.as_deref(), Some("32 GB"));
        scene.d.shared.stop();
    }

    #[test]
    fn fingerprints_sessions() {
        assert_eq!(session_fingerprint("r", "s").len(), 16);
    }
}
