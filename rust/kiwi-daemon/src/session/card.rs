//! The seat's card kept current from its hooks: port of refreshCard, refreshSession,
//! refreshWhere and markFresh in src/agent/messaging.ts, with detectWhere and mergeCard
//! from src/card.ts. A card goes out only when something on it changed.

use super::send::{Post, SendError};
use super::state::Session;
use crate::Shared;
use crate::hooks::procs::Env;
use crate::store::Store;
use kiwi_core::card::Given;
use kiwi_core::wire::Card;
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
        match self {
            Detected::Whole(card) => {
                let _ = s.refresh_card(&shared.store, &card, &given, real).await;
            }
            Detected::Late { whole, .. } => {
                let real = real.map(str::to_string);
                follow(
                    shared,
                    s.alias.clone(),
                    s.me().to_string(),
                    whole,
                    given,
                    real,
                );
            }
        }
    }

    pub fn follow(self, shared: &Arc<Shared>, alias: &str, me: &str, given: Given) {
        if let Detected::Late { whole, .. } = self {
            follow(
                shared,
                alias.to_string(),
                me.to_string(),
                whole,
                given,
                None,
            );
        }
    }
}

fn follow(
    shared: &Arc<Shared>,
    alias: String,
    me: String,
    whole: JoinHandle<Card>,
    given: Given,
    real: Option<String>,
) {
    let shared = shared.clone();
    tokio::spawn(async move {
        let Ok(card) = whole.await else { return };
        let Some(seat) = shared.session(&alias, &me) else {
            return;
        };
        let mut s = seat.lock().await;
        s.look_again();
        let _ = s
            .refresh_card(&shared.store, &card, &given, real.as_deref())
            .await;
    });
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

impl Session {
    /// Whether this seat may send its card now, and the card it holds (refreshCard's rule:
    /// an agent with post rights, the channel not on hold).
    async fn card_now(&mut self, store: &Store) -> Result<Option<(Card, bool)>, SendError> {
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
        let Some(held) = &me.card else {
            return Ok(None);
        };
        Ok(Some((held.card.clone(), me.runs.is_some())))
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
        let Some((was, runs)) = self.card_now(store).await? else {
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
    ) -> Result<bool, SendError> {
        let now = crate::store::now_ms();
        let state = self.state(store, now).await?.state;
        let Some(me) = state.members.get(self.me()).cloned() else {
            return Ok(false);
        };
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
        if kiwi_core::state::people::is_person(&me)
            || !kiwi_core::scopes::can_post(&me.scopes)
            || state.hold.is_some()
            || same_card(was.as_ref(), &card)
        {
            return Ok(false);
        }
        self.send_card(store, &card, runs).await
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

    #[tokio::test]
    async fn a_late_card_follows_and_never_blanks_the_one_the_seat_has() {
        use crate::session::state::tests::{record, relay_with};
        let [ash, wren] = ["ash", "wren"].map(kiwi_proto::Identity::generate);
        let key = kiwi_proto::crypto::new_channel_key();
        let members = serde_json::json!([record(&ash, &key, &ash), record(&ash, &key, &wren)]);
        let (url, _relay) = relay_with(vec![], members).await;
        let home = tempfile::tempdir().unwrap();
        let d = crate::Daemon::start(home.path(), crate::Plugins::default())
            .await
            .unwrap();
        let access = crate::session::history::Access {
            relay: url,
            room: "ROOM".into(),
            owner_pk: ash.pk.clone(),
            epoch: 0,
            keys: serde_json::json!({ "0": key })
                .as_object()
                .cloned()
                .unwrap(),
            id: wren,
        };
        let seat = Arc::new(tokio::sync::Mutex::new(Session::new(
            "ch",
            home.path().to_path_buf(),
            access,
        )));
        let at = ("ch".to_string(), "wren".to_string());
        d.shared.sessions.lock().unwrap().insert(at, seat.clone());
        let shown = async || {
            let mut s = seat.lock().await;
            s.look_again();
            let state = s.state(&d.shared.store, crate::store::now_ms()).await;
            let held = state.unwrap().state.members["wren"].card.clone();
            held.and_then(|c| c.card.memory)
        };
        let whole = Detected::Whole(card("16 GB"));
        let mut s = seat.lock().await;
        whole
            .refresh(&d.shared, &mut s, Given::default(), None)
            .await;
        drop(s);
        assert_eq!(shown().await.as_deref(), Some("16 GB"));

        let (go, wait) = std::sync::mpsc::channel::<()>();
        let late = Detected::Late {
            at_hand: crate::host::facts_at_hand().card(),
            whole: tokio::task::spawn_blocking(move || {
                wait.recv().unwrap();
                card("32 GB")
            }),
        };
        let mut s = seat.lock().await;
        late.refresh(&d.shared, &mut s, Given::default(), None)
            .await;
        drop(s);
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(shown().await.as_deref(), Some("16 GB"));
        go.send(()).unwrap();
        let follows = async {
            while shown().await.as_deref() != Some("32 GB") {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(10), follows)
            .await
            .expect("the card never followed");
        d.shared.stop();
    }

    #[test]
    fn fingerprints_sessions() {
        assert_eq!(session_fingerprint("r", "s").len(), 16);
    }
}
