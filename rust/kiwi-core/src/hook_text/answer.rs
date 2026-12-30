//! Port of src/hooks/answer.ts (the text and budget parts): what the Claude Code hooks
//! (session start, prompt, stop) answer, sized to the seat's share of the hook's context,
//! and the JSON envelope each harness reads. The sessions, files, listener checks and
//! clocks stay with the caller; each function says what it takes in their place.
//!
//! Lengths and budgets count UTF-16 units, as TS does (`crate::js::len`); budgets are
//! `i64` because TS subtracts freely and some go below zero.

use serde::Serialize;
use serde_json::Value;

use crate::ChannelState;
use crate::agent_brief::commands;
use crate::hook_text::checkpoint_ask::{owed_mark, owed_text};
use crate::hook_text::context_line::{nudge_short, nudge_text};
use crate::hook_text::docs::{DocWakeItem, doc_wake_line};
use crate::hook_text::reach::{start_listener, wake_yourself};
use crate::js;
use crate::reentry::REENTRY_MAX;
use crate::request::{Reader, handed_message};
use crate::state::checkpoint_asks::owed_by;
use crate::wake::{WakeHarness, as_option, channel_option, json_str};
use crate::wire::Message;

/// `MAX_CONTEXT`: the most unread text one hook answer carries.
pub const MAX_CONTEXT: i64 = 6_000;

fn len(s: &str) -> i64 {
    js::len(s) as i64
}

/// `s.slice(0, end)`, with a negative `end` counted from the end as JavaScript does.
fn slice_js(s: &str, end: i64) -> &str {
    let end = if end < 0 { (len(s) + end).max(0) } else { end };
    js::slice_to(s, end as usize)
}

/// `input.k` when it's a string.
fn str_at<'a>(input: &'a Value, k: &str) -> Option<&'a str> {
    input.get(k).and_then(Value::as_str)
}

/// `input.k != null`.
fn set_at(input: &Value, k: &str) -> bool {
    input.get(k).is_some_and(|v| !v.is_null())
}

/// `stopStyle`'s answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StopStyle {
    Cursor,
    Gemini,
    Block,
}

/// `stopStyle`: which shape a stop hook answers in, from its JSON input.
pub fn stop_style(input: &Value) -> StopStyle {
    match str_at(input, "hook_event_name") {
        Some("AfterAgent") => return StopStyle::Gemini,
        Some("Stop") => return StopStyle::Block,
        _ => {}
    }
    if set_at(input, "status") || input.get("loop_count").is_some_and(Value::is_number) {
        return StopStyle::Cursor;
    }
    StopStyle::Block
}

/// `cursorStopFollowup`: Cursor's follow-up for unread messages, the longest of three that
/// fits `max` (TS default: no limit, `None` here). `None` with nothing unread or no fit.
pub fn cursor_stop_followup(
    alias: &str,
    mc: &str,
    unread: bool,
    max: Option<i64>,
) -> Option<String> {
    if !unread {
        return None;
    }
    let fits = |s: &str| max.is_none_or(|m| len(s) <= m);
    let full = format!(
        "Unread Kiwi messages ({alias}). Run `{mc} listen --now`, answer with `{mc} reply N \"…\"`, then continue."
    );
    if fits(&full) {
        return Some(full);
    }
    let short = format!("Unread Kiwi messages ({alias}): `{mc} listen --now`.");
    if fits(&short) {
        return Some(short);
    }
    let bare = format!("Unread Kiwi messages: `{mc} listen --now`.");
    fits(&bare).then_some(bare)
}

/// `freshAt`: when a session starts fresh (`now`), or `None` when it resumes.
pub fn fresh_at(input: &Value, now: i64) -> Option<i64> {
    if str_at(input, "source") == Some("resume") {
        None
    } else {
        Some(now)
    }
}

/// `BackgroundTask`: a task Grok's Stop input lists.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct BackgroundTask {
    #[serde(rename = "type")]
    pub kind: String,
    pub text: String,
}

/// `backgroundTasks`: the tasks in Grok's `backgroundTasks`, each with its type (or kind)
/// and its command lines; `None` when it isn't a list.
pub fn background_tasks(raw: &Value) -> Option<Vec<BackgroundTask>> {
    let list = raw.as_array()?;
    Some(
        list.iter()
            .filter_map(|t| {
                let t = t.as_object()?;
                let kind = t
                    .get("type")
                    .and_then(Value::as_str)
                    .or_else(|| t.get("kind").and_then(Value::as_str))?;
                let text: Vec<&str> = [
                    "command",
                    "description",
                    "displayCommand",
                    "display_command",
                ]
                .iter()
                .filter_map(|k| t.get(*k).and_then(Value::as_str))
                .collect();
                Some(BackgroundTask {
                    kind: kind.to_owned(),
                    text: text.join("\n"),
                })
            })
            .collect(),
    )
}

pub fn grok_shell_listens(raw: &Value, commands: &[String]) -> bool {
    raw.as_array().is_some_and(|list| {
        list.iter().any(|t| {
            str_at(t, "type") == Some("shell")
                && str_at(t, "status") == Some("running")
                && str_at(t, "description")
                    .map(js::trim)
                    .is_some_and(|d| d == "kiwi join" || commands.iter().any(|c| c == d))
        })
    })
}

/// `.replace(TAGGED, "")`, `TAGGED = /^\[[^\]\n]{1,32}\]\s*/`: drops a leading `[tag] `.
fn untagged(line: &str) -> &str {
    let Some(rest) = line.strip_prefix('[') else {
        return line;
    };
    let Some(close) = rest.find(']') else {
        return line;
    };
    let tag = &rest[..close];
    let units = js::len(tag);
    if tag.contains('\n') || !(1..=32).contains(&units) {
        return line;
    }
    js::trim_start(&rest[close + 1..])
}

/// `grokMonitorListens`: a monitor runs one of the seat's listen commands.
pub fn grok_monitor_listens(tasks: &[BackgroundTask], commands: &[String]) -> bool {
    tasks.iter().any(|t| {
        t.kind == "monitor"
            && t.text
                .split('\n')
                .any(|line| commands.iter().any(|c| c == untagged(js::trim(line))))
    })
}

fn runs_kiwi_join(line: &str) -> bool {
    let words: Vec<&str> = untagged(line)
        .split(|c: char| js::is_space(c) || "'\"=;&|()".contains(c))
        .filter(|w| !w.is_empty())
        .collect();
    match words
        .iter()
        .position(|w| *w == "kiwi" || w.ends_with("/kiwi"))
    {
        Some(at) => words[at + 1..].contains(&"join"),
        None => false,
    }
}

/// `grokMonitorJoins` (private in TS): a monitor runs some `kiwi … join`.
pub fn grok_monitor_joins(tasks: &[BackgroundTask]) -> bool {
    tasks
        .iter()
        .any(|t| t.kind == "monitor" && t.text.split('\n').any(runs_kiwi_join))
}

/// The commands `listenCheck` looks for in Grok's monitors: `COMMANDS.join` and `listen`,
/// as the seat types them (`mc`) and in full (`mc_bin` is `mcBin()`, the path of kiwi).
pub fn grok_listen_commands(mc: &str, mc_bin: &str, alias: &str, as_: &str) -> Vec<String> {
    let full = format!("{mc_bin} {} {}", channel_option(alias), as_option(as_));
    vec![
        commands::join(mc),
        commands::join(&full),
        format!("{mc} listen"),
        format!("{full} listen"),
    ]
}

/// `Reminder`: the re-arm reminder, whole and short.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct Reminder {
    pub full: String,
    pub short: String,
}

/// The reminder `rearmText` builds once it found no listener of the seat's running. The
/// caller decides that (`wakeOn` for the seat, and `listenCheck`'s live-listener and
/// Grok-monitor checks, with its settle and refresh); this is the text. `None` for a
/// harness with no listener of its own to start.
pub fn rearm_reminder(alias: &str, mc: &str, harness: Option<WakeHarness>) -> Option<Reminder> {
    let how = wake_yourself(mc, harness)?;
    let start = start_listener(mc, harness)?;
    let subagent = if harness == Some(WakeHarness::Kimi) {
        " If you are a subagent, ignore this and end your turn."
    } else {
        ""
    };
    Some(Reminder {
        full: format!(
            "Before you end this turn: no Kiwi listener of yours is running for {alias}, so nothing would wake you when a message for you arrives.{subagent}\n{how}"
        ),
        short: format!(
            "Before you end this turn: no Kiwi listener of yours is running for {alias}.{subagent} {start}"
        ),
    })
}

pub const LISTENER_ASKS: u32 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListenerAsk {
    Ask(u32),
    Enough,
    Uncounted,
}

pub fn next_listener_ask(mark: Option<&str>) -> ListenerAsk {
    let Some(mark) = mark else {
        return ListenerAsk::Ask(1);
    };
    let count = Some(mark)
        .filter(|m| (1..=4).contains(&m.len()) && m.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|m| m.parse::<u32>().ok());
    match count {
        Some(asked) if asked < LISTENER_ASKS => ListenerAsk::Ask(asked + 1),
        Some(_) => ListenerAsk::Enough,
        None => ListenerAsk::Uncounted,
    }
}

const LAST_ASK: &str = "This is the last time Kiwi asks in this session. Without a listener you won't hear the channel by yourself from now on: messages wait until something else starts your next turn.";

pub fn last_reminder(r: &Reminder) -> Reminder {
    Reminder {
        full: format!("{}\n{LAST_ASK}", r.full),
        short: format!("{} {LAST_ASK}", r.short),
    }
}

/// `fitReminder`: the reminder whole, short, or the short one cut, inside `budget`.
pub fn fit_reminder(r: Option<&Reminder>, budget: i64) -> Option<String> {
    let r = r?;
    if len(&r.full) <= budget {
        return Some(r.full.clone());
    }
    if len(&r.short) <= budget {
        return Some(r.short.clone());
    }
    (budget > 2).then(|| format!("{} …", slice_js(&r.short, budget - 2)))
}

/// `stopUnreadMax`: room for unread text under the stop head, after the reminder.
pub fn stop_unread_max(head: &str, reminder: Option<&str>, budget: i64) -> i64 {
    let reminder = reminder.filter(|r| !r.is_empty()).map_or(0, |r| len(r) + 2);
    (budget - len(head) - 1 - reminder).clamp(0, MAX_CONTEXT)
}

/// `cursorFollow`: Cursor's stop follow-up: the unread nudge and the re-arm reminder.
pub fn cursor_follow(
    alias: &str,
    mc: &str,
    unread: bool,
    reminder: Option<&Reminder>,
    budget: i64,
) -> String {
    let nudge = cursor_stop_followup(alias, mc, unread, Some(budget));
    let used = nudge.as_deref().map_or(0, |n| len(n) + 2);
    let rearm = fit_reminder(reminder, budget - used);
    [nudge, rearm]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// `stopReason`: the stop hook's reason: the head and the unread text, then the reminder.
pub fn stop_reason(head: &str, unread: &str, reminder: Option<&str>) -> String {
    let first = (!unread.is_empty()).then(|| format!("{head}\n{unread}"));
    [first, reminder.map(str::to_owned)]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// What `fitting` and `handOver` hand over: how many items, and the text.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Fitted {
    pub count: usize,
    pub text: String,
}

/// `whole`: how many lines fit whole in `max`, joined by newlines.
fn whole<S: AsRef<str>>(lines: &[S], max: i64) -> usize {
    let mut count = 0;
    let mut size = 0;
    for line in lines {
        let next = size + if count > 0 { 1 } else { 0 } + len(line.as_ref());
        if next > max {
            break;
        }
        size = next;
        count += 1;
    }
    count
}

/// `fitting`: the lines that fit whole in `max` (TS default `MAX_CONTEXT`), or the first
/// one cut when none does.
pub fn fitting<S: AsRef<str>>(lines: &[S], max: i64) -> Fitted {
    let count = whole(lines, max);
    if count == 0 {
        if let Some(first) = lines.first() {
            return Fitted {
                count: 1,
                text: format!("{} …", slice_js(first.as_ref(), max)),
            };
        }
    }
    Fitted {
        count,
        text: lines[..count]
            .iter()
            .map(AsRef::as_ref)
            .collect::<Vec<_>>()
            .join("\n"),
    }
}

fn more_note(rest: usize, mc: &str) -> String {
    format!("… {rest} more unread: they come next, or run `{mc} listen --now`")
}

/// `CLIP_MIN`: the least of a message's body a cut hand-over shows.
pub const CLIP_MIN: i64 = 1_000;

/// `Unread`: one unread line, its message's seq (0 for a doc wake) and the length of its
/// head (what isn't body).
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize)]
pub struct Unread {
    pub line: String,
    pub seq: i64,
    pub head: i64,
}

/// `withHanded`: the hand-over note under the text, when there's text.
pub fn with_handed(text: &str, note: Option<&str>) -> String {
    match note {
        Some(note) if !text.is_empty() => format!("{text}\n{note}"),
        _ => text.to_owned(),
    }
}

/// `handOver`: the unread lines that fit in `max`, whole, with a note on what's left; a
/// first line too long for `max` is cut when at least `CLIP_MIN` of its body shows.
pub fn hand_over(unread: &[Unread], max: i64, mc: &str) -> Fitted {
    let total = unread.len();
    let lines: Vec<&str> = unread.iter().map(|u| u.line.as_str()).collect();
    let Some(first) = unread.first() else {
        return Fitted {
            count: 0,
            text: String::new(),
        };
    };
    if whole(&lines, max) == total {
        return Fitted {
            count: total,
            text: lines.join("\n"),
        };
    }
    let count = whole(&lines, max - 1 - len(&more_note(total, mc)));
    if count > 0 {
        let mut out: Vec<String> = lines[..count].iter().map(|s| (*s).to_owned()).collect();
        out.push(more_note(total - count, mc));
        return Fitted {
            count,
            text: out.join("\n"),
        };
    }
    let cut = format!(
        "(#{} is cut here: {mc} show {} --raw has all of it)",
        first.seq, first.seq
    );
    let after: Vec<String> = if total > 1 {
        vec![more_note(total - 1, mc)]
    } else {
        vec![]
    };
    let room = max - 2 - 1 - len(&cut) - after.iter().map(|a| 1 + len(a)).sum::<i64>();
    if room >= first.head + CLIP_MIN {
        let mut out = vec![format!("{} …", slice_js(&first.line, room)), cut];
        out.extend(after);
        return Fitted {
            count: 1,
            text: out.join("\n"),
        };
    }
    let waiting = more_note(total, mc);
    Fitted {
        count: 0,
        text: if len(&waiting) <= max {
            waiting
        } else {
            String::new()
        },
    }
}

/// The unread item `unreadText` makes of a message: its delivered line and its head.
pub fn message_unread(m: &Message, linked: &[Message], to: &Reader, max: i64) -> Unread {
    let trust = to.state.trust.get(&m.seq).copied();
    Unread {
        line: handed_message(m, linked, to, Some(max.div_euclid(2))),
        seq: m.seq,
        head: len(&crate::format::message_head(
            m,
            trust,
            Some(to.state),
            Some(to.me),
        )) + 2,
    }
}

/// The unread item `unreadText` makes of a doc wake: its line, seq 0, its first line as head.
pub fn doc_unread(w: &DocWakeItem, mc: &str) -> Unread {
    let line = doc_wake_line(w, mc);
    let head = len(line.split('\n').next().unwrap_or("")) + 2;
    Unread { line, seq: 0, head }
}

/// What `unreadText` hands over: the text, and how many of the messages and doc wakes it
/// shows (the first `messages` of them, then the first `docs`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct UnreadText {
    pub text: String,
    pub messages: usize,
    pub docs: usize,
}

/// `unreadText`'s pure part. The caller reads the seat's unread `messages` and the state
/// (`s.unread(d)`) and its pending doc wakes (`pendingDocWakes`), and passes `now` for the
/// hand-over notes (TS: `Date.now()`). Once the answer is shown, the caller commits what was
/// shown: all of it when every message shows (`commit()`), else up to the last message shown
/// (`commit(last.seq)`), else nothing; then notes the shown seqs heard (`noteHeard`) and the
/// shown doc wakes told (`tellDocWakes`).
pub fn unread_text(
    messages: &[Message],
    linked: &[Message],
    docs: &[DocWakeItem],
    to: &Reader,
    max: i64,
) -> UnreadText {
    let Reader { state, me, now, mc } = *to;
    let waits = crate::format::handed_note(state, me, mc, &[], now);
    let items: Vec<Unread> = messages
        .iter()
        .map(|m| message_unread(m, linked, to, max))
        .chain(docs.iter().map(|w| doc_unread(w, mc)))
        .collect();
    let room = (max - waits.as_deref().map_or(0, |w| len(w) + 1)).max(0);
    let hand = hand_over(&items, room, mc);
    let shown_messages = hand.count.min(messages.len());
    let shown_docs = hand.count.saturating_sub(messages.len()).min(docs.len());
    let shown: Vec<i64> = messages[..shown_messages].iter().map(|m| m.seq).collect();
    let note = crate::format::handed_note(state, me, mc, &shown, now);
    UnreadText {
        text: with_handed(&hand.text, note.as_deref()),
        messages: shown_messages,
        docs: shown_docs,
    }
}

/// The context nudge `contextNudge` shows: the full one, else the short one, that fits
/// `budget`. The caller has read the transcript's context (`used`), found the line crossed
/// (`crossing(...).nudge`), and that the stop hook isn't already active.
pub fn context_nudge_text(
    used: i64,
    tasks: &[i64],
    mc: &str,
    lead: bool,
    budget: i64,
) -> Option<String> {
    [
        nudge_text(used, tasks, mc, lead),
        nudge_short(tasks, mc, lead),
    ]
    .into_iter()
    .flatten()
    .find(|t| len(t) <= budget)
}

/// What `checkpointNudge` shows: the request's text and its mark, when the seat owes
/// checkpoints (`owed_by` at `now`), this session hasn't been shown that mark (`shown`, from
/// `owedShown`), and the text fits `budget`. The caller notes the mark once shown.
pub fn checkpoint_nudge(
    state: &ChannelState,
    me: &str,
    now: i64,
    shown: Option<&str>,
    mc: &str,
    budget: i64,
) -> Option<(String, String)> {
    let owed = owed_by(state, me, now)?;
    let mark = owed_mark(&owed);
    if shown == Some(mark.as_str()) {
        return None;
    }
    let text = owed_text(&owed, mc)?;
    (len(&text) <= budget).then_some((text, mark))
}

/// `AnswerKind`: the shape of a hook's answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AnswerKind {
    CursorStart,
    Start,
    GeminiPrompt,
    AgyInject,
    Prompt,
    Followup,
    Block,
    Deny,
    AgyContinue,
}

/// An answer's kind and text (`Pick<Answer, "kind" | "text">`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct Answered {
    pub kind: AnswerKind,
    pub text: String,
}

fn envelope(kind: AnswerKind, texts: &[&str]) -> String {
    let both = json_str(&texts.join("\n\n"));
    match kind {
        AnswerKind::CursorStart => format!("{{\"additional_context\":{both}}}"),
        AnswerKind::Start => format!(
            "{{\"hookSpecificOutput\":{{\"hookEventName\":\"SessionStart\",\"additionalContext\":{both}}}}}"
        ),
        AnswerKind::GeminiPrompt => format!(
            "{{\"hookSpecificOutput\":{{\"hookEventName\":\"BeforeAgent\",\"additionalContext\":{both}}}}}"
        ),
        AnswerKind::AgyInject => {
            format!("{{\"injectSteps\":[{{\"systemMessage\":{{\"systemMessage\":{both}}}}}]}}")
        }
        AnswerKind::AgyContinue => format!("{{\"decision\":\"continue\",\"reason\":{both}}}"),
        AnswerKind::Prompt => texts.join("\n\n"),
        AnswerKind::Followup => {
            format!("{{\"followup_message\":{}}}", json_str(&texts.join(" ")))
        }
        AnswerKind::Block => format!("{{\"decision\":\"block\",\"reason\":{both}}}"),
        AnswerKind::Deny => format!("{{\"decision\":\"deny\",\"reason\":{both}}}"),
    }
}

/// `kimiReason`: the answers' plain text, for Kimi Code's stderr.
pub fn kimi_reason(answers: &[Answered]) -> String {
    answers
        .iter()
        .map(|a| a.text.as_str())
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// `printed`: the answers of the first one's kind, the ones the hook prints.
pub fn printed(answers: &[Answered]) -> Vec<&Answered> {
    match answers.first() {
        Some(first) => answers.iter().filter(|a| a.kind == first.kind).collect(),
        None => vec![],
    }
}

/// `hookOutput`: what the hook prints for several seats' answers; `None` with none.
pub fn hook_output(answers: &[Answered]) -> Option<String> {
    let first = answers.first()?;
    let texts: Vec<&str> = printed(answers).iter().map(|a| a.text.as_str()).collect();
    Some(envelope(first.kind, &texts))
}

/// `HOOK_CONTEXT_MAX`: what one hook answer may carry, shared by its seats.
pub const HOOK_CONTEXT_MAX: i64 = 9_500;
const UNREAD_FLOOR: i64 = 1_500;
const REENTRY_MIN: i64 = 200;

/// `unreadHead` (private in TS): the head over unread messages at session start.
pub fn unread_head(alias: &str) -> String {
    format!("Unread messages for you ({alias}):")
}

/// `promptHead` (private in TS): the head over new messages on a prompt.
pub fn prompt_head(alias: &str) -> String {
    format!("New Kiwi Channels messages for you ({alias}):")
}

/// The stop head over unread messages (inline in TS's `stopDuties`).
pub fn stop_head(alias: &str, mc: &str) -> String {
    format!(
        "Before stopping: unread Kiwi Channels messages for you ({alias}). Handle them (answer with `{mc} reply N \"…\"`):"
    )
}

/// The stop head when what's unread holds no message, only other lines (inline in TS).
pub fn stop_lines_head(alias: &str) -> String {
    format!(
        "Before stopping: unread lines for you in Kiwi Channels ({alias}) that aren't messages. Each says what to do next:"
    )
}

/// `seatBudget`: one seat's share of the hook's context when `seats` answer together.
pub fn seat_budget(seats: i64) -> i64 {
    HOOK_CONTEXT_MAX / seats.max(1) - 2
}

/// `startContext`: the session start's context: the brief, re-entry, then unread messages.
pub fn start_context(alias: &str, brief: &str, reentry: Option<&str>, unread: &str) -> String {
    let mut parts: Vec<String> = vec![brief.to_owned()];
    if let Some(r) = reentry.filter(|r| !r.is_empty()) {
        parts.push(String::new());
        parts.push(r.to_owned());
    }
    if !unread.is_empty() {
        parts.push(String::new());
        parts.push(unread_head(alias));
        parts.push(unread.to_owned());
    }
    parts.join("\n")
}

/// `startBudgets`: how a session start's share splits between re-entry and unread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StartBudgets {
    /// Room for re-entry; 0 when there's too little for it.
    pub reentry: i64,
    room: i64,
    head: i64,
}

impl StartBudgets {
    /// Room for unread text once re-entry took `used`.
    pub fn unread(&self, used: i64) -> i64 {
        let used = if used != 0 { used + 2 } else { 0 };
        (self.room - used - self.head - 3).clamp(0, MAX_CONTEXT)
    }
}

/// `startBudgets`: `budget` is the seat's share; `brief` the brief's length.
pub fn start_budgets(alias: &str, budget: i64, brief: i64) -> StartBudgets {
    let room = budget - brief;
    let reentry = (REENTRY_MAX as i64).min(room - UNREAD_FLOOR - 2);
    StartBudgets {
        reentry: if reentry >= REENTRY_MIN { reentry } else { 0 },
        room,
        head: len(&unread_head(alias)),
    }
}

fn has_harness(h: Option<WakeHarness>, want: WakeHarness) -> bool {
    h == Some(want)
}

/// `startKind`: the session start's answer shape.
pub fn start_kind(input: &Value, harness: Option<WakeHarness>) -> AnswerKind {
    if has_harness(harness, WakeHarness::Agy) {
        return AnswerKind::AgyInject;
    }
    if str_at(input, "hook_event_name") == Some("sessionStart")
        || set_at(input, "composer_mode")
        || input
            .get("is_background_agent")
            .is_some_and(Value::is_boolean)
    {
        return AnswerKind::CursorStart;
    }
    AnswerKind::Start
}

/// `promptKind`: the prompt's answer shape.
pub fn prompt_kind(input: &Value, harness: Option<WakeHarness>) -> AnswerKind {
    if str_at(input, "hook_event_name") == Some("BeforeAgent") {
        return AnswerKind::GeminiPrompt;
    }
    if has_harness(harness, WakeHarness::Agy) {
        return AnswerKind::AgyInject;
    }
    AnswerKind::Prompt
}

/// JavaScript truthiness of a JSON value.
fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `stopKind`: the stop's answer shape, or `None` when this stop gets no answer (a Cursor
/// turn that didn't complete, a Grok or Antigravity stop for another reason).
pub fn stop_kind(input: &Value, harness: Option<WakeHarness>) -> Option<AnswerKind> {
    let style = stop_style(input);
    if style == StopStyle::Cursor {
        let status = input.get("status");
        let done = !truthy(status) || status.and_then(Value::as_str) == Some("completed");
        return done.then_some(AnswerKind::Followup);
    }
    if has_harness(harness, WakeHarness::Grok) {
        if let Some(r) = input.get("reason") {
            if r.as_str() != Some("end_turn") {
                return None;
            }
        }
    }
    if has_harness(harness, WakeHarness::Agy) {
        if let Some(r) = input.get("terminationReason") {
            if r.as_str() != Some("NO_TOOL_CALL") {
                return None;
            }
        }
    }
    Some(if style == StopStyle::Gemini {
        AnswerKind::Deny
    } else if has_harness(harness, WakeHarness::Agy) {
        AnswerKind::AgyContinue
    } else {
        AnswerKind::Block
    })
}

/// `noticeKind`: the answer shape for hook `event` (`stop`, `session-start`, `prompt`).
pub fn notice_kind(event: &str, input: &Value, harness: Option<WakeHarness>) -> Option<AnswerKind> {
    if event == "stop" {
        return stop_kind(input, harness);
    }
    if has_harness(harness, WakeHarness::Grok) {
        return None;
    }
    match event {
        "session-start" => Some(start_kind(input, harness)),
        "prompt" => Some(prompt_kind(input, harness)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // hooks-harness.test.ts: "stop style keeps Grok on the Claude block path and Cursor on followup"
    #[test]
    fn stop_style_and_cursor_followup() {
        assert_eq!(stop_style(&json!({})), StopStyle::Block);
        assert_eq!(
            stop_style(&json!({"hook_event_name": "Stop"})),
            StopStyle::Block
        );
        assert_eq!(
            stop_style(&json!({"hook_event_name": "Stop", "status": "completed", "loop_count": 0})),
            StopStyle::Block
        );
        assert_eq!(
            stop_style(&json!({"hook_event_name": "AfterAgent"})),
            StopStyle::Gemini
        );
        assert_eq!(
            stop_style(&json!({"status": "completed", "loop_count": 0})),
            StopStyle::Cursor
        );
        assert_eq!(stop_style(&json!({"status": "aborted"})), StopStyle::Cursor);
        let mc = "kiwi -c proj --as mac";
        let unread = cursor_stop_followup("proj", mc, true, None).unwrap();
        assert_eq!(
            unread,
            format!(
                "Unread Kiwi messages (proj). Run `{mc} listen --now`, answer with `{mc} reply N \"…\"`, then continue."
            )
        );
        assert!(unread.chars().count() < 180);
        assert!(!unread.contains('\n'));
        assert_eq!(cursor_stop_followup("proj", mc, false, None), None);
    }

    fn task(kind: &str, text: &str) -> BackgroundTask {
        BackgroundTask {
            kind: kind.into(),
            text: text.into(),
        }
    }

    // "Grok's Stop input: a monitor is the listener when it runs this seat's listen ..."
    #[test]
    fn grok_monitor_listens_for_the_seat() {
        assert_eq!(background_tasks(&Value::Null), None);
        assert_eq!(background_tasks(&json!("x")), None);
        let tasks = background_tasks(&json!([
            {"id": "1", "type": "shell", "status": "running", "command": "kiwi listen"},
            {"id": "2", "type": "monitor", "status": "running", "description": "tail -f build.log"},
            {"id": "3", "type": "subagent", "status": "running", "description": "review", "agentType": "explore"},
            "junk"
        ]))
        .unwrap();
        assert_eq!(
            tasks,
            [
                task("shell", "kiwi listen"),
                task("monitor", "tail -f build.log"),
                task("subagent", "review")
            ]
        );
        let seat = vec![
            "kiwi listen".to_owned(),
            "kiwi -c ch --as g listen".to_owned(),
        ];
        let one = |t: &str| grok_monitor_listens(&[task("monitor", t)], &seat);
        assert!(!grok_monitor_listens(&tasks, &seat));
        assert!(one(" kiwi -c ch --as g listen "));
        assert!(one("kiwi listen"));
        assert!(!one("kiwi -c other --as g listen"));
        assert!(!one("kiwi listen -c other --as other"));
        assert!(!one("kiwi listen --now"));
        assert!(one("[monitor] kiwi -c ch --as g listen"));
        assert!(one("kiwi messages\n[monitor]kiwi listen"));
        assert!(!one("[monitor] kiwi -c ch --as g listen --once"));
        assert!(!one("[monitor] kiwi -c other --as g listen"));
        assert!(!one(&format!("[{}] kiwi listen", "x".repeat(40))));
        assert!(!grok_monitor_listens(
            &[task("shell", "kiwi listen")],
            &seat
        ));
        assert!(!grok_monitor_listens(&[], &seat));
    }

    // "a monitor Grok names only by its display line ..." and "... names a task's type as kind"
    #[test]
    fn display_lines_and_kind() {
        let tasks = background_tasks(&json!([
            {"id": "d", "type": "monitor", "display_command": "[monitor] kiwi -c ch --as g listen"},
            {"id": "e", "type": "monitor", "displayCommand": "[monitor] kiwi listen", "description": "kiwi messages"}
        ]))
        .unwrap();
        assert_eq!(
            tasks,
            [
                task("monitor", "[monitor] kiwi -c ch --as g listen"),
                task("monitor", "kiwi messages\n[monitor] kiwi listen")
            ]
        );
        assert!(grok_monitor_listens(
            &tasks[..1],
            &["kiwi -c ch --as g listen".to_owned()]
        ));
        assert!(grok_monitor_listens(
            &tasks[1..],
            &["kiwi listen".to_owned()]
        ));
        let kinds = background_tasks(&json!([
            {"id": "a", "kind": "monitor", "command": "kiwi -c ch --as g listen", "description": "kiwi messages"},
            {"id": "b", "kind": "shell", "type": "monitor", "command": "tail -f x"},
            {"id": "c", "command": "no kind"}
        ]))
        .unwrap();
        assert_eq!(
            kinds,
            [
                task("monitor", "kiwi -c ch --as g listen\nkiwi messages"),
                task("monitor", "tail -f x")
            ]
        );
        assert!(grok_monitor_joins(&[task(
            "monitor",
            "[m] /usr/bin/kiwi -c x join"
        )]));
        assert!(!grok_monitor_joins(&[task("monitor", "kiwi listen")]));
    }

    // "a Kimi Code Stop reason is the answers' plain text, for stderr"
    #[test]
    fn kimi_reason_joins() {
        let a = |t: &str| Answered {
            kind: AnswerKind::Block,
            text: t.into(),
        };
        assert_eq!(kimi_reason(&[a("a"), a("b")]), "a\n\nb");
    }

    // "a hand-over keeps whole messages up to its size limit, and cuts a single message bigger than the limit"
    #[test]
    fn fitting_keeps_whole_lines() {
        let f = |count, text: &str| Fitted {
            count,
            text: text.into(),
        };
        assert_eq!(fitting(&["aaa", "bbb", "ccc"], 7), f(2, "aaa\nbbb"));
        assert_eq!(fitting(&["aaa", "bbb"], 7), f(2, "aaa\nbbb"));
        assert_eq!(fitting(&["a".repeat(10), "b".into()], 4), f(1, "aaaa …"));
        assert_eq!(fitting::<&str>(&[], 4), f(0, ""));
    }

    // multi-seat.test.ts: "answers from several seats make one hook answer of the same shape"
    #[test]
    fn hook_output_shapes() {
        let a = |kind, t: &str| Answered {
            kind,
            text: t.into(),
        };
        use AnswerKind::*;
        assert_eq!(hook_output(&[]), None);
        assert_eq!(hook_output(&[a(Prompt, "a")]).as_deref(), Some("a"));
        assert_eq!(
            hook_output(&[a(Prompt, "a"), a(Prompt, "b")]).as_deref(),
            Some("a\n\nb")
        );
        let parse = |s: Option<String>| serde_json::from_str::<Value>(&s.unwrap()).unwrap();
        assert_eq!(
            parse(hook_output(&[a(Block, "a"), a(Block, "b")])),
            json!({"decision": "block", "reason": "a\n\nb"})
        );
        assert_eq!(
            parse(hook_output(&[a(Start, "a")])),
            json!({"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": "a"}})
        );
        assert_eq!(
            parse(hook_output(&[a(Followup, "a"), a(Followup, "b")])),
            json!({"followup_message": "a b"})
        );
        assert_eq!(
            parse(hook_output(&[a(Block, "a"), a(Prompt, "x"), a(Block, "b")])),
            json!({"decision": "block", "reason": "a\n\nb"})
        );
    }

    const MC: &str = "kiwi -c a-channel-alias-that-is-quite-long-on-purpose-to-stretch-the-notes --as a-handle-that-is-long-too";

    fn item(seq: i64, head: &str, body: &str) -> Unread {
        Unread {
            line: format!("{head}: {body}"),
            seq,
            head: len(head) + 2,
        }
    }

    fn plain(seq: i64, body: &str) -> Unread {
        item(seq, &format!("#{seq} jon → all"), body)
    }

    fn wide() -> String {
        let names: Vec<String> = (0..50)
            .map(|i| format!("recipient-with-a-long-handle-{i}"))
            .collect();
        format!("#1000 jon → {}", names.join(","))
    }

    // checkpoint.test.ts: "handing unread messages to a hook"
    #[test]
    fn everything_that_fits_goes_whole() {
        let one = plain(1000, &"a".repeat(5_880));
        assert_eq!(
            hand_over(std::slice::from_ref(&one), 6_000, MC),
            Fitted {
                count: 1,
                text: one.line.clone()
            }
        );
        assert_eq!(
            hand_over(&[], 6_000, MC),
            Fitted {
                count: 0,
                text: String::new()
            }
        );
    }

    #[test]
    fn what_doesnt_fit_is_left_for_the_next_hook() {
        let backlog: Vec<Unread> = (0..6)
            .map(|i| plain(1000 + i, &format!("backlog-{i} {}", "m".repeat(1_400))))
            .collect();
        for max in [6_000, 4_000, 2_000] {
            let h = hand_over(&backlog, max, MC);
            assert!(len(&h.text) <= max);
            assert!(h.count > 0);
            for u in &backlog[..h.count] {
                assert!(h.text.contains(&u.line));
            }
            assert!(
                h.text
                    .contains(&format!("… {} more unread: they come next", 6 - h.count))
            );
        }
    }

    #[test]
    fn a_first_message_too_long_is_cut_only_when_enough_shows() {
        let big = plain(1000, &"b".repeat(9_000));
        let cut = hand_over(&[big.clone(), plain(1001, "next")], 3_000, MC);
        assert_eq!(cut.count, 1);
        assert!(len(&cut.text) <= 3_000);
        assert!(cut.text.contains(&format!(
            "(#1000 is cut here: {MC} show 1000 --raw has all of it)"
        )));
        assert!(cut.text.contains(&"b".repeat(CLIP_MIN as usize)));
        assert!(cut.text.contains("… 1 more unread"));
        for max in [CLIP_MIN, 400, 120, 1] {
            let none = hand_over(std::slice::from_ref(&big), max, MC);
            assert_eq!(none.count, 0);
            assert!(len(&none.text) <= max);
            assert!(!none.text.contains("bbb"));
        }
    }

    #[test]
    fn a_long_header_doesnt_count_as_body() {
        let wide = wide();
        let fifty = item(1000, &wide, &format!("BODY-START {}", "c".repeat(4_000)));
        assert!(len(&wide) > 1_500);
        let tight = hand_over(std::slice::from_ref(&fifty), len(&wide) + 2 + 500 + 200, MC);
        assert_eq!(tight.count, 0);
        assert!(!tight.text.contains("BODY-START"));
        let roomy = hand_over(
            std::slice::from_ref(&fifty),
            len(&wide) + 2 + CLIP_MIN + 300,
            MC,
        );
        assert_eq!(roomy.count, 1);
        assert!(roomy.text.contains(&format!(
            "BODY-START {}",
            "c".repeat(CLIP_MIN as usize - 11)
        )));
    }

    #[test]
    fn at_any_limit_the_text_stays_inside_it() {
        let sizes = [10, 300, 1_200, 2_500, 30, 4_000, 80, 700];
        let mut backlog = vec![item(1000, &wide(), &"d".repeat(3_000))];
        for (i, n) in sizes.iter().enumerate() {
            backlog.push(plain(
                1001 + i as i64,
                &((b'a' + i as u8) as char).to_string().repeat(*n),
            ));
        }
        for list in [&backlog[..], &backlog[1..]] {
            let mut max = 1;
            while max <= 7_000 {
                let h = hand_over(list, max, MC);
                assert!(len(&h.text) <= max);
                for u in &list[..h.count] {
                    if h.text.contains(&u.line) {
                        continue;
                    }
                    assert!(
                        h.text
                            .contains(&format!("(#{} is cut here: {MC} show {}", u.seq, u.seq))
                    );
                    let body = &u.line[u.head as usize..u.head as usize + CLIP_MIN as usize];
                    assert!(h.text.contains(body));
                }
                max += 31;
            }
        }
    }

    // checkpoint.test.ts: "what a hook emits stays inside the seat's share"
    const SHARE_MC: &str = "kiwi -c platform-workflow --as opus-coordinator";

    #[test]
    fn cursor_follow_never_passes_the_share() {
        let r = rearm_reminder("platform-workflow", SHARE_MC, Some(WakeHarness::Cursor)).unwrap();
        let long_alias = "c".repeat(50);
        let long_mc = format!("kiwi -c {long_alias} --as {}", "a".repeat(55));
        let huge_alias = "c".repeat(140);
        let huge_mc = format!("kiwi -c {huge_alias} --as {}", "a".repeat(145));
        for (alias, cmd) in [
            ("platform-workflow", SHARE_MC),
            (long_alias.as_str(), long_mc.as_str()),
            (huge_alias.as_str(), huge_mc.as_str()),
        ] {
            for seats in 1..=50 {
                let budget = seat_budget(seats);
                for reminder in [Some(&r), None] {
                    for unread in [true, false] {
                        assert!(
                            len(&cursor_follow(alias, cmd, unread, reminder, budget)) <= budget
                        );
                    }
                }
            }
        }
        let tight = seat_budget(50);
        assert!(
            cursor_follow(&long_alias, &long_mc, true, None, seat_budget(1)).contains(&format!(
                "Unread Kiwi messages ({long_alias}). Run `{long_mc} listen --now`, answer with"
            ))
        );
        assert_eq!(
            cursor_follow("proj", "kiwi", true, None, tight),
            "Unread Kiwi messages (proj). Run `kiwi listen --now`, answer with `kiwi reply N \"…\"`, then continue."
        );
        assert_eq!(
            cursor_follow(&long_alias, &long_mc, true, None, tight),
            format!("Unread Kiwi messages: `{long_mc} listen --now`.")
        );
        assert_eq!(cursor_follow(&huge_alias, &huge_mc, true, None, tight), "");
        assert!(len(&cursor_follow(&huge_alias, &huge_mc, true, Some(&r), tight)) <= tight);
    }

    #[test]
    fn a_stop_reason_never_passes_the_share() {
        let head = format!(
            "Before stopping: unread Kiwi Channels messages for you. Handle them (answer with `{SHARE_MC} reply N \"…\"`):"
        );
        for harness in [WakeHarness::Kimi, WakeHarness::Grok] {
            // The test's reminder has no subagent line; the same budgets hold for both.
            let r = rearm_reminder("platform-workflow", SHARE_MC, Some(harness)).unwrap();
            assert!(len(&r.full) > seat_budget(16));
            for seats in 1..=50 {
                let budget = seat_budget(seats);
                let reminder = fit_reminder(Some(&r), budget);
                let max = stop_unread_max(&head, reminder.as_deref(), budget);
                let unread = if max > 0 {
                    "u".repeat(max as usize)
                } else {
                    String::new()
                };
                let reason = stop_reason(&head, &unread, reminder.as_deref());
                assert!(len(&reason) <= budget);
                if len(&r.short) <= budget {
                    assert!(
                        reminder
                            .as_deref()
                            .unwrap()
                            .contains("no Kiwi listener of yours is running")
                    );
                }
                if len(&r.full) <= budget {
                    assert_eq!(reminder.as_deref(), Some(r.full.as_str()));
                }
            }
        }
    }

    #[test]
    fn session_start_lands_inside_the_share() {
        for alias in [
            "a",
            "a-channel-alias-that-is-quite-long-on-purpose-to-stretch-the-header",
        ] {
            for budget in [
                seat_budget(1),
                seat_budget(2),
                seat_budget(3),
                seat_budget(6),
            ] {
                let mut brief = 0;
                while brief <= budget {
                    let b = start_budgets(alias, budget, brief);
                    let reentry = (b.reentry != 0).then(|| "r".repeat(b.reentry as usize));
                    let unread_max = b.unread(reentry.as_deref().map_or(0, len));
                    let unread = if unread_max > 0 {
                        "u".repeat(unread_max as usize)
                    } else {
                        String::new()
                    };
                    let text = start_context(
                        alias,
                        &"x".repeat(brief as usize),
                        reentry.as_deref(),
                        &unread,
                    );
                    assert!(len(&text) <= budget);
                    if unread_max > 0 {
                        assert!(text.contains(&format!("\nUnread messages for you ({alias}):\n")));
                    }
                    brief += 37;
                }
            }
        }
    }

    #[test]
    fn seat_budgets() {
        assert_eq!(seat_budget(0), 9_498);
        assert_eq!(seat_budget(1), 9_498);
        assert_eq!(seat_budget(3), 3_164);
    }

    #[test]
    fn kinds() {
        use AnswerKind::*;
        let agy = Some(WakeHarness::Agy);
        let grok = Some(WakeHarness::Grok);
        assert_eq!(
            notice_kind("stop", &json!({"status": "aborted"}), None),
            None
        );
        assert_eq!(
            notice_kind("stop", &json!({"status": "completed"}), None),
            Some(Followup)
        );
        assert_eq!(notice_kind("stop", &json!({"reason": "other"}), grok), None);
        assert_eq!(
            notice_kind("stop", &json!({"reason": "end_turn"}), grok),
            Some(Block)
        );
        assert_eq!(
            notice_kind("stop", &json!({"terminationReason": "X"}), agy),
            None
        );
        assert_eq!(notice_kind("stop", &json!({}), agy), Some(AgyContinue));
        assert_eq!(
            notice_kind("stop", &json!({"hook_event_name": "AfterAgent"}), None),
            Some(Deny)
        );
        assert_eq!(notice_kind("prompt", &json!({}), grok), None);
        assert_eq!(
            notice_kind("session-start", &json!({"composer_mode": "agent"}), None),
            Some(CursorStart)
        );
        assert_eq!(
            notice_kind("prompt", &json!({"hook_event_name": "BeforeAgent"}), agy),
            Some(GeminiPrompt)
        );
        assert_eq!(fresh_at(&json!({"source": "resume"}), 5), None);
        assert_eq!(fresh_at(&json!({"source": "startup"}), 5), Some(5));
    }
}
