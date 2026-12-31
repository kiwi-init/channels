use crate::cmds::up::host::OLDER_PANE_WHY;
use crate::hooks::procs::{Env, Procs, System};
use crate::lock::Alive;
use kiwi_core::wake::WakeHarness;
use serde_json::Value;
use std::collections::HashSet;
use std::future::Future;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

const SPINNER: &str = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PromptState {
    Ready,
    Busy,
    Asking,
    Draft,
    Unknown,
    Moving,
    Gone,
}

impl PromptState {
    fn why(self) -> &'static str {
        match self {
            PromptState::Ready => "it's at its prompt",
            PromptState::Busy => "it's in the middle of a turn",
            PromptState::Asking => "it's asking a question on its screen",
            PromptState::Draft => "someone has started typing at its prompt",
            PromptState::Unknown => "its screen isn't an empty prompt Kiwi recognizes",
            PromptState::Moving => "its screen is still changing",
            PromptState::Gone => "its tmux pane is gone",
        }
    }
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn has_phrase(text: &str, phrase: &str) -> bool {
    text.match_indices(phrase).any(|(at, _)| {
        !text[..at].chars().next_back().is_some_and(is_word)
            && !text[at + phrase.len()..]
                .chars()
                .next()
                .is_some_and(is_word)
    })
}

fn starts_phrase(text: &str, phrase: &str) -> bool {
    text.match_indices(phrase)
        .any(|(at, _)| !text[..at].chars().next_back().is_some_and(is_word))
}

fn follows(text: &str, lead: &str, words: &[&str]) -> bool {
    text.match_indices(lead)
        .any(|(at, _)| words.iter().any(|w| text[at + lead.len()..].starts_with(w)))
}

fn is_rule(row: &str) -> bool {
    row.chars().count() >= 3 && row.chars().all(|c| c == '─')
}

fn bottom(screen: &str) -> Vec<&str> {
    let lines: Vec<&str> = screen.trim_end().split('\n').collect();
    lines[lines.len().saturating_sub(12)..].to_vec()
}

fn busy(tail: &str) -> bool {
    follows(tail, "esc to ", &["cancel", "interrupt", "stop"])
        || follows(tail, "ctrl+c to ", &["stop", "cancel", "interrupt"])
        || tail.contains("press esc to")
        || starts_phrase(tail, "working...")
        || starts_phrase(tail, "thinking...")
}

fn first_choice_is_yes(tail: &str) -> bool {
    tail.match_indices("1.").any(|(at, _)| {
        !tail[..at].chars().next_back().is_some_and(is_word)
            && tail[at + 2..]
                .trim_start()
                .strip_prefix("yes")
                .is_some_and(|rest| !rest.chars().next().is_some_and(is_word))
    })
}

fn asking(tail: &str) -> bool {
    const SAID: [&str; 7] = [
        "do you want to",
        "(y/n)",
        "[y/n]",
        "yes, allow",
        "trust this folder",
        "↑/↓ navigate",
        "enter confirm",
    ];
    SAID.iter().any(|s| tail.contains(s))
        || follows(tail, "allow ", &["once", "always", "this", "for"])
        || follows(tail, "approve ", &["this", "once"])
        || follows(
            tail,
            "waiting for ",
            &[
                "approval",
                "confirmation",
                "your approval",
                "your confirmation",
            ],
        )
        || first_choice_is_yes(tail)
}

fn agy_draft(lines: &[&str]) -> bool {
    lines
        .iter()
        .rev()
        .find_map(|l| l.trim_end().strip_prefix('>'))
        .map(str::trim)
        .is_some_and(|typed| !typed.is_empty() && !typed.ends_with("(shift+tab to cycle)"))
}

fn deepcode_status(row: &str) -> Option<&str> {
    let told = |r: &str| r.strip_prefix("status: ").map(str::len);
    let at = told(row).or_else(|| {
        let mut cs = row.chars();
        cs.next().filter(|c| !c.is_whitespace())?;
        told(cs.as_str().strip_prefix(' ')?)
    })?;
    let rest = &row[row.len() - at..];
    let end = rest
        .find(|c: char| !(c.is_ascii_lowercase() || c == '_'))
        .unwrap_or(rest.len());
    let bounded = !rest[end..].chars().next().is_some_and(is_word);
    (end > 0 && bounded).then(|| &rest[..end])
}

fn deepcode_footer(row: &str) -> bool {
    row.strip_prefix("enter send · ")
        .and_then(|r| r.strip_suffix(" · ctrl+d exit"))
        .is_some_and(|between| !between.is_empty())
}

fn deepcode_empty(row: &str) -> bool {
    row.strip_prefix('>')
        .is_some_and(|r| r.starts_with(char::is_whitespace) && r.trim() == "Type your message...")
}

fn deepcode_state(lines: &[&str]) -> PromptState {
    let rows: Vec<&str> = lines.iter().map(|l| l.trim_end()).collect();
    let question = |r: &&str| {
        *r == "Permission required"
            || r.contains("Enter submit/next")
            || r.contains("Enter select · Esc interrupt")
    };
    if rows.iter().any(question) {
        return PromptState::Asking;
    }
    match rows.iter().rev().find_map(|r| deepcode_status(r)) {
        None | Some("completed" | "interrupted" | "failed" | "permission_denied") => {}
        Some("pending" | "processing") => return PromptState::Busy,
        Some("ask_permission" | "waiting_for_user") => return PromptState::Asking,
        Some(_) => return PromptState::Unknown,
    }
    let [above @ .., close, footer] = rows.as_slice() else {
        return PromptState::Unknown;
    };
    let Some(open) = above.iter().rposition(|r| is_rule(r)) else {
        return PromptState::Unknown;
    };
    if !deepcode_footer(footer) || !is_rule(close) {
        return PromptState::Unknown;
    }
    match &above[open + 1..] {
        [only] if deepcode_empty(only) => PromptState::Ready,
        [first, ..] if first.starts_with('>') => PromptState::Draft,
        _ => PromptState::Unknown,
    }
}

fn mcode_live(row: &str) -> bool {
    let mut cs = row.trim_start().chars();
    let spins = cs.next().is_some_and(|c| SPINNER.contains(c))
        && cs.next().is_some_and(char::is_whitespace);
    let low = row.to_lowercase();
    spins
        || [
            "alt+enter queue",
            "enter steer",
            "ctrl+o details",
            "esc stop",
        ]
        .iter()
        .any(|hint| has_phrase(&low, hint))
}

fn mcode_typed(row: &str) -> Option<&str> {
    row.trim_start()
        .strip_prefix('›')
        .filter(|r| r.is_empty() || r.starts_with(char::is_whitespace))
        .map(str::trim)
}

fn mcode_suggested(row: &str) -> bool {
    let row = row.trim();
    let label = row
        .strip_prefix("Suggested next message · ")
        .or_else(|| row.strip_prefix("Suggestion · "))
        .unwrap_or(row);
    label
        .strip_suffix(" accept")
        .is_some_and(|key| !key.is_empty() && !key.contains(char::is_whitespace))
}

fn mcode_dialog(row: &str) -> bool {
    row.trim()
        .strip_prefix('│')
        .and_then(|r| r.strip_suffix('│'))
        .is_some_and(|r| r.contains("↑/↓ choose"))
}

fn mcode_state(screen: &str) -> PromptState {
    let rows: Vec<&str> = screen.split('\n').map(str::trim_end).collect();
    if rows.iter().any(|r| mcode_dialog(r)) {
        return PromptState::Asking;
    }
    let ruled = |r: &&str| is_rule(r.trim());
    let Some(close) = rows.iter().rposition(ruled) else {
        return PromptState::Unknown;
    };
    let Some(open) = rows[..close].iter().rposition(ruled) else {
        return PromptState::Unknown;
    };
    let below = &rows[close + 1..rows.len().min(close + 4)];
    let mut chrome = rows[open.saturating_sub(6)..open].iter().chain(below);
    if chrome.any(|r| mcode_live(r)) {
        return PromptState::Busy;
    }
    let input = &rows[open + 1..close];
    let Some(typed) = input.first().and_then(|r| mcode_typed(r)) else {
        return PromptState::Unknown;
    };
    let empty = typed.is_empty() || typed == "Ask Mcode to do anything";
    let suggested = || open > 0 && mcode_suggested(rows[open - 1]);
    if input.len() == 1 && (empty || suggested()) {
        PromptState::Ready
    } else {
        PromptState::Draft
    }
}

pub fn prompt_state(
    before: Option<&str>,
    after: Option<&str>,
    harness: Option<WakeHarness>,
) -> PromptState {
    let (Some(before), Some(after)) = (before, after) else {
        return PromptState::Gone;
    };
    let lines = bottom(after);
    let tail = lines.join("\n").to_lowercase();
    if asking(&tail) {
        return PromptState::Asking;
    }
    if busy(&tail) {
        return PromptState::Busy;
    }
    let own = match harness {
        Some(WakeHarness::Agy) if agy_draft(&lines) => PromptState::Draft,
        Some(WakeHarness::Deepcode) => deepcode_state(&lines),
        Some(WakeHarness::Mcode) => mcode_state(after),
        _ => PromptState::Ready,
    };
    if own == PromptState::Ready && before != after {
        return PromptState::Moving;
    }
    own
}

pub fn paste_shown(before: &str, now: &str, prompt: &str, harness: Option<WakeHarness>) -> bool {
    if prompt_state(Some(now), Some(now), harness) == PromptState::Draft {
        return true;
    }
    let count = |text: &str, part: &str| {
        if part.is_empty() {
            0
        } else {
            text.matches(part).count()
        }
    };
    let (was, is) = (bottom(before).join("\n"), bottom(now).join("\n"));
    let head = kiwi_core::js::slice_to(prompt.split('\n').next().unwrap_or_default().trim(), 30);
    let collapsed = |text: &str| count(&text.to_lowercase(), "[pasted text");
    count(&is, head) > count(&was, head) || collapsed(&is) > collapsed(&was)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Next {
    GiveUp,
    Again,
    PaneGone,
    SessionEnded,
    Unanswered,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Untyped {
    pub why: String,
    pub next: Next,
}

pub type Typed = Result<(), Untyped>;

pub(crate) fn untyped(why: impl Into<String>, retry: bool) -> Typed {
    Err(Untyped {
        why: why.into(),
        next: if retry { Next::Again } else { Next::GiveUp },
    })
}

pub(crate) fn gone() -> Typed {
    Err(Untyped {
        why: PromptState::Gone.why().into(),
        next: Next::PaneGone,
    })
}

pub(crate) const PANE_ENDED: &str = "the session it ran in has ended";

pub(crate) fn ended() -> Typed {
    Err(Untyped {
        why: PANE_ENDED.into(),
        next: Next::SessionEnded,
    })
}

fn unclear(why: impl Into<String>) -> Typed {
    Err(Untyped {
        why: why.into(),
        next: Next::Unanswered,
    })
}

pub(crate) fn unanswered() -> Typed {
    unclear("tmux didn't answer clearly about its pane")
}

const OTHER_SERVER: &str = "another tmux server answers where its pane was";
const LIFE_UNKNOWN: &str = "Kiwi can't tell whether the process in its pane still runs";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Answer {
    Holds(String),
    NoPane(String),
    Unclear,
}

fn answer(said: &str, pane: &str) -> Answer {
    let Some((id, server)) = said
        .strip_suffix('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .and_then(|line| line.split_once('\t'))
    else {
        return Answer::Unclear;
    };
    if !(1..=20).contains(&server.len()) || !server.bytes().all(|b| b.is_ascii_digit()) {
        return Answer::Unclear;
    }
    match id {
        "" => Answer::NoPane(server.to_owned()),
        id if id == pane => Answer::Holds(server.to_owned()),
        _ => Answer::Unclear,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Life {
    Runs,
    Ended,
    Unknown,
}

pub(crate) fn life(procs: &dyn Procs, pid: u32, started: Option<&str>) -> Life {
    match procs.state(pid) {
        Alive::Gone => return Life::Ended,
        Alive::Unknown => return Life::Unknown,
        Alive::Runs => {}
    }
    let Some(started) = started else {
        return Life::Runs;
    };
    match procs.start(pid) {
        Some(now) if now == started => Life::Runs,
        Some(_) => Life::Ended,
        None => Life::Unknown,
    }
}

async fn life_within(look: impl FnOnce() -> Life + Send + 'static) -> Life {
    crate::codex_queue::off_thread(look)
        .await
        .unwrap_or(Life::Unknown)
}

pub(crate) fn server_of(record: &Value) -> Option<&str> {
    record.get("tmux")?.get("where")?.get("server")?.as_str()
}

pub(crate) fn older_pane() -> String {
    format!("{OLDER_PANE_WHY}; rejoin from the agent's session to refresh it")
}

pub(crate) trait Pane: Sync {
    fn screen(&self) -> impl Future<Output = Option<String>> + Send;
    fn paste(&self, text: &str) -> impl Future<Output = bool> + Send;
    fn enter(&self) -> impl Future<Output = bool> + Send;
    fn server(&self) -> impl Future<Output = Answer> + Send;
    fn process(&self) -> impl Future<Output = Life> + Send;
}

#[derive(Clone, Copy, Debug)]
pub struct Waits {
    pub still: Duration,
    pub paste: Duration,
    pub poll: Duration,
}

pub const WAITS: Waits = Waits {
    still: Duration::from_millis(700),
    paste: Duration::from_secs(3),
    poll: Duration::from_millis(100),
};

async fn still_own<P: Pane>(pane: &P, server: &str) -> Typed {
    match pane.server().await {
        Answer::Unclear => unanswered(),
        Answer::Holds(now) | Answer::NoPane(now) if now != server => unclear(OTHER_SERVER),
        Answer::NoPane(_) => gone(),
        Answer::Holds(_) => match pane.process().await {
            Life::Runs => Ok(()),
            Life::Ended => ended(),
            Life::Unknown => unclear(LIFE_UNKNOWN),
        },
    }
}

async fn paste_landed<P: Pane>(
    pane: &P,
    before: &str,
    prompt: &str,
    harness: Option<WakeHarness>,
    waits: Waits,
) {
    let until = tokio::time::Instant::now() + waits.paste;
    while tokio::time::Instant::now() < until {
        if let Some(now) = pane.screen().await
            && paste_shown(before, &now, prompt, harness)
        {
            return;
        }
        tokio::time::sleep(waits.poll).await;
    }
}

pub(crate) async fn type_seat_pane<P: Pane>(
    pane: &P,
    record: &Value,
    prompt: &str,
    waits: Waits,
) -> Typed {
    let Some(server) = server_of(record) else {
        return unclear(older_pane());
    };
    let harness = record
        .get("harness")
        .and_then(Value::as_str)
        .and_then(WakeHarness::parse);
    still_own(pane, server).await?;
    let before = pane.screen().await;
    tokio::time::sleep(waits.still).await;
    let ready = pane.screen().await;
    still_own(pane, server).await?;
    let state = prompt_state(before.as_deref(), ready.as_deref(), harness);
    if state == PromptState::Gone {
        return unanswered();
    }
    if state != PromptState::Ready {
        return untyped(state.why(), true);
    }
    if !pane.paste(prompt).await {
        return untyped("tmux didn't type into its pane", true);
    }
    paste_landed(
        pane,
        ready.as_deref().unwrap_or_default(),
        prompt,
        harness,
        waits,
    )
    .await;
    still_own(pane, server).await?;
    if pane.enter().await {
        Ok(())
    } else {
        untyped("tmux didn't press Enter in its pane", true)
    }
}

static TYPING: Mutex<Option<HashSet<(String, String)>>> = Mutex::new(None);

struct Claim((String, String));

impl Claim {
    fn take(socket: &str, pane: &str) -> Option<Claim> {
        let at = (socket.to_owned(), pane.to_owned());
        let mut typing = TYPING.lock().ok()?;
        let free = typing.get_or_insert_default().insert(at.clone());
        free.then(|| Claim(at))
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        if let Ok(mut typing) = TYPING.lock()
            && let Some(panes) = typing.as_mut()
        {
            panes.remove(&self.0);
        }
    }
}

struct TmuxPane {
    bin: String,
    socket: String,
    pane: String,
    pid: Option<u32>,
    started: Option<String>,
}

impl TmuxPane {
    async fn tmux(&self, args: &[&str]) -> Option<String> {
        let mut all = vec!["-u", "-S", self.socket.as_str()];
        all.extend_from_slice(args);
        crate::codex_queue::probe(&self.bin, &all, &[]).await
    }
}

impl Pane for TmuxPane {
    async fn screen(&self) -> Option<String> {
        self.tmux(&["capture-pane", "-p", "-J", "-t", &self.pane])
            .await
    }

    async fn paste(&self, text: &str) -> bool {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let buffer = format!("kiwi-type-{}-{n}", std::process::id());
        let pasted = self
            .tmux(&["set-buffer", "-b", &buffer, "--", text])
            .await
            .is_some()
            && self
                .tmux(&["paste-buffer", "-p", "-d", "-b", &buffer, "-t", &self.pane])
                .await
                .is_some();
        if !pasted {
            self.tmux(&["delete-buffer", "-b", &buffer]).await;
        }
        pasted
    }

    async fn enter(&self) -> bool {
        self.tmux(&["send-keys", "-t", &self.pane, "Enter"])
            .await
            .is_some()
    }

    async fn server(&self) -> Answer {
        let format = "#{pane_id}\t#{start_time}";
        self.tmux(&["display-message", "-p", "-t", &self.pane, format])
            .await
            .map_or(Answer::Unclear, |said| answer(&said, &self.pane))
    }

    async fn process(&self) -> Life {
        let Some(pid) = self.pid else {
            return Life::Runs;
        };
        let started = self.started.clone();
        life_within(move || life(&System, pid, started.as_deref())).await
    }
}

pub(crate) async fn type_in(env: &Env, record: &Value, prompt: &str) -> Typed {
    let place = |k: &str| {
        record
            .get("tmux")
            .and_then(|t| t.get(k))
            .and_then(Value::as_str)
    };
    let (Some(socket), Some(at)) = (place("socket"), place("pane")) else {
        return unclear(older_pane());
    };
    let Some(_claim) = Claim::take(socket, at) else {
        return untyped("Kiwi is typing another wake into its pane", true);
    };
    let pane = TmuxPane {
        bin: env
            .get("KIWI_TMUX")
            .filter(|b| !b.is_empty())
            .cloned()
            .unwrap_or_else(|| "tmux".into()),
        socket: socket.to_owned(),
        pane: at.to_owned(),
        pid: record
            .get("pid")
            .and_then(Value::as_u64)
            .and_then(|p| u32::try_from(p).ok())
            .filter(|p| *p > 0),
        started: record
            .get("started")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
    };
    type_seat_pane(&pane, record, prompt, WAITS).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hooks::procs::fake::FakeProcs;
    use PromptState::*;
    use serde_json::json;
    use std::collections::VecDeque;

    const AGY: Option<WakeHarness> = Some(WakeHarness::Agy);
    const DEEPCODE: Option<WakeHarness> = Some(WakeHarness::Deepcode);
    const MCODE: Option<WakeHarness> = Some(WakeHarness::Mcode);
    const PROMPT: &str = "You have new messages";
    const QUICK: Waits = Waits {
        still: Duration::ZERO,
        paste: Duration::from_millis(200),
        poll: Duration::from_millis(10),
    };

    fn screen(of: &str, name: &str) -> String {
        let at = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../test/fixtures")
            .join(format!("{of}-screens/{name}.txt"));
        std::fs::read_to_string(at).unwrap()
    }

    fn still(text: &str, harness: Option<WakeHarness>) -> PromptState {
        prompt_state(Some(text), Some(text), harness)
    }

    #[test]
    fn a_screen_reads_the_same_whatever_the_harness_calls_its_keys() {
        for (text, want) in [
            ("> \n", Ready),
            ("\u{280b} Thinking (esc to cancel, 4s)", Busy),
            ("\u{273b} Working\u{2026} (Esc to interrupt)", Busy),
            ("Generating \u{b7} ctrl+c to stop", Busy),
            ("thinking...", Busy),
            ("rethinking...", Ready),
            ("Do you want to proceed?\n\u{276f} 1. Yes\n  2. No", Asking),
            ("\u{276f} 1. Yes\n  2. No", Asking),
            ("11. Yes", Ready),
            ("1. Yesterday", Ready),
            ("Allow once  Allow always  Deny", Asking),
            ("Apply this change? (y/n)", Asking),
            ("Trust this folder?", Asking),
            ("Waiting for your approval", Asking),
        ] {
            assert_eq!(still(text, None), want, "{text}");
        }
        assert_eq!(prompt_state(Some("a\n> "), Some("a\n> b"), None), Moving);
        assert_eq!(prompt_state(None, Some("> "), None), Gone);
        assert_eq!(prompt_state(Some("> "), None, None), Gone);
        let old = format!("Do you want to proceed? 1. Yes\n{}> ", "line\n".repeat(20));
        assert_eq!(still(&old, None), Ready);
    }

    #[test]
    fn antigravitys_own_screens() {
        for (name, want) in [
            ("idle", Ready),
            ("busy", Busy),
            ("trust", Asking),
            ("draft", Draft),
        ] {
            assert_eq!(still(&screen("agy", name), AGY), want, "{name}");
        }
        assert_eq!(still(&screen("agy", "draft"), None), Ready);
        let hinted = format!(
            "{}\n> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
            screen("agy", "idle")
        );
        assert_eq!(still(&hinted, AGY), Ready);
    }

    #[test]
    fn deep_codes_own_screens() {
        for (names, want) in [
            (
                &["idle", "interrupted", "custom-status", "0.7.0-idle"][..],
                Ready,
            ),
            (
                &[
                    "thinking",
                    "process",
                    "processing-quiet",
                    "live-command",
                    "live-thinking",
                    "status-message",
                ],
                Busy,
            ),
            (&["permission", "question", "waiting"], Asking),
            (&["draft", "draft-multiline"], Draft),
            (&["unrecognized"], Unknown),
        ] {
            for name in names {
                assert_eq!(still(&screen("deepcode", name), DEEPCODE), want, "{name}");
            }
        }
        let idle = screen("deepcode", "idle");
        for (text, want) in [
            ("> \n".to_owned(), Unknown),
            (String::new(), Unknown),
            (
                idle.replace("status: completed", "status: compacting"),
                Unknown,
            ),
            (idle.replace("ctrl+d exit", "ctrl+d leave"), Unknown),
        ] {
            assert_eq!(still(&text, DEEPCODE), want, "{text}");
        }
        let busy = screen("deepcode", "thinking");
        assert_eq!(prompt_state(Some(&busy), Some(&idle), DEEPCODE), Moving);
    }

    #[test]
    fn minimax_codes_own_screens() {
        for (name, want) in [
            ("idle", Ready),
            ("suggestion", Ready),
            ("working", Busy),
            ("asking", Asking),
            ("draft", Draft),
            ("draft-multiline", Draft),
            ("draft-wake", Draft),
        ] {
            assert_eq!(still(&screen("mcode", name), MCODE), want, "{name}");
        }
        let label = "Suggested next message \u{b7} Tab accept";
        let suggestion = screen("mcode", "suggestion");
        assert!(suggestion.contains(label));
        let typed = suggestion.replace(label, "Prompt \u{b7} Enter send \u{b7} Ctrl+J newline");
        assert_eq!(still(&typed, MCODE), Draft);
        let apart = suggestion.replace(label, &format!("{label}\n"));
        assert_eq!(still(&apart, MCODE), Draft);
        assert_eq!(still("> ", MCODE), Unknown);
    }

    #[test]
    fn a_paste_shows_as_one_more_copy_of_its_text_or_a_placeholder() {
        let idle = screen("agy", "idle");
        let ticked = idle.replace("low", "low \u{b7} 09:41");
        assert!(!paste_shown(&idle, &ticked, PROMPT, AGY));
        assert!(paste_shown(
            &idle,
            &format!("{idle}\n> {PROMPT}"),
            PROMPT,
            AGY
        ));
        let old = format!("earlier: {PROMPT}\n$ ");
        assert!(!paste_shown(&old, &format!("{old}\n09:41"), PROMPT, None));
        assert!(paste_shown(&old, &format!("{old}{PROMPT}"), PROMPT, None));
        let collapsed = format!("{old}[Pasted text #1 +3 lines]");
        assert!(paste_shown(&old, &collapsed, PROMPT, None));
    }

    #[derive(Default)]
    struct St {
        screens: VecDeque<Option<String>>,
        server: Option<Answer>,
        life: Option<Life>,
        ends_after_paste: bool,
        did: Vec<String>,
    }

    struct FakePane(Mutex<St>);

    impl FakePane {
        fn showing(screens: &[Option<String>]) -> FakePane {
            FakePane(Mutex::new(St {
                screens: screens.iter().cloned().collect(),
                server: Some(Answer::Holds("17".into())),
                ..St::default()
            }))
        }

        fn did(&self) -> Vec<String> {
            self.0.lock().unwrap().did.clone()
        }
    }

    impl Pane for FakePane {
        async fn screen(&self) -> Option<String> {
            let mut st = self.0.lock().unwrap();
            if st.screens.len() > 1 {
                st.screens.pop_front().flatten()
            } else {
                st.screens.front().cloned().flatten()
            }
        }
        async fn paste(&self, text: &str) -> bool {
            let mut st = self.0.lock().unwrap();
            st.did.push(text.to_owned());
            if st.ends_after_paste {
                st.life = Some(Life::Ended);
            }
            let base = st.screens.back().cloned().flatten().unwrap_or_default();
            st.screens = [Some(base.clone()), Some(format!("{base}\n> {text}"))].into();
            true
        }
        async fn enter(&self) -> bool {
            self.0.lock().unwrap().did.push("Enter".into());
            true
        }
        async fn server(&self) -> Answer {
            let st = self.0.lock().unwrap();
            st.server.clone().unwrap_or(Answer::Unclear)
        }
        async fn process(&self) -> Life {
            self.0.lock().unwrap().life.unwrap_or(Life::Runs)
        }
    }

    fn agy_seat() -> Value {
        json!({ "harness": "agy", "tmux": { "socket": "/t", "pane": "%4", "where": { "server": "17", "address": "a:0.0" } } })
    }

    #[tokio::test(flavor = "current_thread")]
    async fn an_idle_prompt_gets_the_paste_then_enter() {
        let pane = FakePane::showing(&[Some(screen("agy", "idle"))]);
        assert_eq!(
            type_seat_pane(&pane, &agy_seat(), PROMPT, QUICK).await,
            Ok(())
        );
        assert_eq!(pane.did(), [PROMPT, "Enter"]);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_pane_that_isnt_at_an_empty_prompt_is_never_typed_into() {
        let shot = |name| Some(screen("agy", name));
        let not = |why: &str| untyped(why, true);
        for (screens, want) in [
            (vec![shot("busy")], not("it's in the middle of a turn")),
            (
                vec![shot("trust")],
                not("it's asking a question on its screen"),
            ),
            (
                vec![shot("draft")],
                not("someone has started typing at its prompt"),
            ),
            (
                vec![shot("busy"), shot("idle")],
                not("its screen is still changing"),
            ),
            (vec![None], unanswered()),
        ] {
            let pane = FakePane::showing(&screens);
            let said = type_seat_pane(&pane, &agy_seat(), PROMPT, QUICK).await;
            assert_eq!(said, want);
            assert!(pane.did().is_empty());
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_pane_that_is_no_longer_the_seats_gets_no_text_and_no_enter() {
        let idle = || FakePane::showing(&[Some(screen("agy", "idle"))]);
        let (ours, other) = (|| "17".to_owned(), || "99".to_owned());
        for (server, life, want) in [
            (Answer::NoPane(ours()), Life::Runs, gone()),
            (Answer::Holds(ours()), Life::Ended, ended()),
            (Answer::Holds(ours()), Life::Unknown, unclear(LIFE_UNKNOWN)),
            (Answer::Holds(other()), Life::Runs, unclear(OTHER_SERVER)),
            (Answer::NoPane(other()), Life::Runs, unclear(OTHER_SERVER)),
            (Answer::Unclear, Life::Runs, unanswered()),
            (Answer::Unclear, Life::Ended, unanswered()),
        ] {
            let pane = idle();
            pane.0.lock().unwrap().server = Some(server.clone());
            pane.0.lock().unwrap().life = Some(life);
            let said = type_seat_pane(&pane, &agy_seat(), PROMPT, QUICK).await;
            assert_eq!(said, want, "{server:?} {life:?}");
            assert!(pane.did().is_empty(), "{server:?} {life:?}");
        }
        let left = idle();
        left.0.lock().unwrap().ends_after_paste = true;
        assert_eq!(
            type_seat_pane(&left, &agy_seat(), PROMPT, QUICK).await,
            ended()
        );
        assert_eq!(left.did(), [PROMPT]);
        let older = idle();
        let record = json!({ "harness": "agy", "tmux": { "socket": "/t", "pane": "%4" } });
        let said = type_seat_pane(&older, &record, PROMPT, QUICK).await;
        let why = said.unwrap_err();
        assert!(why.why.contains("older Kiwi") && why.why.contains("rejoin"));
        assert_eq!(why.next, Next::Unanswered);
        assert!(older.did().is_empty());
    }

    #[test]
    fn a_pane_is_closed_only_when_tmux_clearly_says_so() {
        let holds = Answer::Holds("1798682260".into());
        let none = Answer::NoPane("1798682260".into());
        for (said, want) in [
            ("%4\t1798682260\n", holds.clone()),
            ("%4\t1798682260\r\n", holds),
            ("\t1798682260\n", none.clone()),
            ("\t1798682260\r\n", none),
            ("", Answer::Unclear),
            ("\n", Answer::Unclear),
            ("\t\n", Answer::Unclear),
            ("%4\n", Answer::Unclear),
            ("%4\t\n", Answer::Unclear),
            ("%4\t17986", Answer::Unclear),
            ("\t17986", Answer::Unclear),
            ("%4_1798682260\n", Answer::Unclear),
            ("_1798682260\n", Answer::Unclear),
            ("1798682260\n", Answer::Unclear),
            ("%4\t#{start_time}\n", Answer::Unclear),
            ("\tsoon\n", Answer::Unclear),
            ("\t-1798682260\n", Answer::Unclear),
            ("\t179868226017986822601\n", Answer::Unclear),
            ("\t1798682260\textra\n", Answer::Unclear),
            ("\t1798682260\n\n", Answer::Unclear),
            ("%7\t1798682260\n", Answer::Unclear),
            ("%44\t1798682260\n", Answer::Unclear),
            (" \t1798682260\n", Answer::Unclear),
            ("no server running on /t\n", Answer::Unclear),
        ] {
            assert_eq!(answer(said, "%4"), want, "{said:?}");
        }
    }

    #[test]
    fn a_recorded_process_has_ended_only_when_that_is_certain() {
        let mut procs = FakeProcs::default().with(41, 1, "agy").with(43, 1, "agy");
        procs.table.get_mut(&43).unwrap().3 = None;
        for (pid, started, want) in [
            (41, Some("s41"), Life::Runs),
            (41, None, Life::Runs),
            (41, Some("earlier"), Life::Ended),
            (42, None, Life::Ended),
            (43, Some("s43"), Life::Unknown),
            (43, None, Life::Runs),
        ] {
            assert_eq!(life(&procs, pid, started), want, "{pid} {started:?}");
        }
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_process_check_that_takes_too_long_says_nothing() {
        let (go, wait) = std::sync::mpsc::channel::<()>();
        let look = tokio::spawn(life_within(move || {
            let _ = wait.recv();
            Life::Ended
        }));
        tokio::task::yield_now().await;
        tokio::time::advance(crate::codex_queue::OFF_THREAD_WAIT + Duration::from_secs(1)).await;
        assert_eq!(look.await.unwrap(), Life::Unknown);
        drop(go);
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_tmux_that_hangs_or_fails_says_nothing_about_the_pane() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        for (name, script) in [
            ("hangs", "exec sleep 60"),
            ("fails", "printf '\\t17\\n'; exit 1"),
        ] {
            let bin = dir.path().join(name);
            std::fs::write(&bin, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&bin, PermissionsExt::from_mode(0o755)).unwrap();
            let env = [("KIWI_TMUX".to_owned(), bin.to_string_lossy().into_owned())].into();
            assert_eq!(
                type_in(&env, &agy_seat(), PROMPT).await,
                unanswered(),
                "{name}"
            );
        }
    }

    #[test]
    fn one_wake_at_a_time_is_typed_into_a_pane() {
        let held = Claim::take("/one", "%1");
        assert!(held.is_some());
        assert!(Claim::take("/one", "%1").is_none());
        assert!(Claim::take("/one", "%2").is_some());
        drop(held);
        assert!(Claim::take("/one", "%1").is_some());
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_real_tmux_pane_takes_the_prompt_and_enter() {
        let tmux = |args: &[&str]| {
            let out = std::process::Command::new("tmux")
                .args(args)
                .output()
                .ok()?;
            out.status
                .success()
                .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
        };
        if tmux(&["-V"]).is_none() {
            eprintln!("no tmux here: skipped");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("t.sock").to_string_lossy().into_owned();
        let got = dir.path().join("got");
        let run = format!(
            "printf '> '; IFS= read -r l; printf %s \"$l\" > '{}'; sleep 30",
            got.display()
        );
        let format = "#{pane_id} #{pane_pid} #{start_time}";
        let said = tmux(&[
            "-S",
            &socket,
            "new-session",
            "-d",
            "-P",
            "-F",
            format,
            "sh",
            "-c",
            &run,
        ])
        .unwrap();
        let facts: Vec<&str> = said.split(' ').collect();
        let pid: u32 = facts[1].parse().unwrap();
        let record = json!({ "harness": "gemini", "pid": pid, "started": System.start(pid),
            "tmux": { "socket": socket, "pane": facts[0], "where": { "server": facts[2], "address": "0:0.0" } } });
        let mut said = type_in(&Env::new(), &record, PROMPT).await;
        for _ in 0..5 {
            if said.is_ok() {
                break;
            }
            said = type_in(&Env::new(), &record, PROMPT).await;
        }
        let until = std::time::Instant::now() + Duration::from_secs(5);
        let mut read = std::fs::read_to_string(&got);
        while !matches!(&read, Ok(text) if text == PROMPT) && std::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(50)).await;
            read = std::fs::read_to_string(&got);
        }
        let more = ["-S", &socket, "new-window", "-d", "-P", "-F", "#{pane_id}"];
        let second = tmux(&[&more[..], &["sleep 30"]].concat()).unwrap();
        let mut other = record.clone();
        other["tmux"]["pane"] = json!(second);
        let _ = tmux(&["-S", &socket, "kill-pane", "-t", &second]);
        let after_close = type_in(&Env::new(), &other, PROMPT).await;
        let broken = [("KIWI_TMUX".to_owned(), "/nonexistent/tmux".to_owned())].into();
        let not_asked = type_in(&broken, &record, PROMPT).await;
        let _ = tmux(&["-S", &socket, "kill-server"]);
        assert_eq!(after_close, gone());
        assert_eq!(not_asked, unanswered());
        assert_eq!(said, Ok(()));
        assert_eq!(read.unwrap(), PROMPT);
        assert_eq!(type_in(&Env::new(), &record, PROMPT).await, unanswered());
    }
}
