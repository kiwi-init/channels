//! TEMPORARY: faithful ports of the functions the text modules (roles, routing, reentry,
//! spec-lines, format, brief) need from modules other threads are porting. Each item names
//! the TS module it comes from; the lead deletes these when merging and switches the imports.

use serde_json::Value;

use crate::js;
use crate::state::{
    AskHead, ChannelState, LandingStep, Member, MemberKind, ReviewRound, RoundResult, SCOPES,
    Scope, Spec, Task, TaskSnapshot,
};
use crate::wire_tmp::{Card, Power, SpecVerdict, TaskState};

// SHIM: from protocol.ts
pub const CHECKPOINT_MAX_LENGTH: usize = 4000;
// SHIM: from protocol.ts
pub const MAX_AREAS: usize = 20;

/// The control and direction characters inlineText and cleanBody strip.
pub fn is_control_or_direction(c: char) -> bool {
    matches!(c,
        '\u{0}'..='\u{1f}'
            | '\u{7f}'..='\u{9f}'
            | '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{2069}'
            | '\u{feff}')
}

/// `s.replace(/\s+/g, " ")`
pub fn collapse_space(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        if js::is_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

// SHIM: from membership.ts
/// `inlineText(s, max)`. TS takes `unknown` and gives "" for a non-string: pass "" for that.
pub fn inline_text(s: &str, max: usize) -> String {
    let flat: String = s
        .chars()
        .map(|c| if is_control_or_direction(c) { ' ' } else { c })
        .collect();
    let flat = collapse_space(&flat);
    let flat = js::trim(&flat);
    if js::len(flat) > max {
        format!("{}…", js::slice_to(flat, max.saturating_sub(1)))
    } else {
        flat.to_owned()
    }
}

/// `inlineText(x, max)` for an optional field.
pub fn inline_opt(s: Option<&str>, max: usize) -> String {
    inline_text(s.unwrap_or(""), max)
}

// SHIM: from needs.ts
const TAG_MAX: usize = 40;

// SHIM: from needs.ts
/// `cleanNeeds(given)` for a list.
pub fn clean_needs<S: AsRef<str>>(given: &[S]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for w in given {
        let w = js::lower(js::trim(w.as_ref()));
        if !w.is_empty() && js::len(&w) <= TAG_MAX && !out.contains(&w) {
            out.push(w);
        }
    }
    out
}

/// `s.split(/[\s,]+/)`, keeping the empty ends JavaScript keeps.
pub fn split_space_comma(s: &str) -> Vec<&str> {
    let sep = |c: char| js::is_space(c) || c == ',';
    let mut out = Vec::new();
    let mut start = 0;
    let mut in_sep = false;
    let mut sep_start = 0;
    for (i, c) in s.char_indices() {
        if sep(c) {
            if !in_sep {
                sep_start = i;
                in_sep = true;
            }
        } else if in_sep {
            out.push(&s[start..sep_start]);
            start = i;
            in_sep = false;
        }
    }
    if in_sep {
        out.push(&s[start..sep_start]);
        out.push("");
    } else {
        out.push(&s[start..]);
    }
    out
}

// SHIM: from needs.ts
/// `cleanNeeds(given)` for a string.
pub fn clean_needs_str(given: &str) -> Vec<String> {
    clean_needs(&split_space_comma(given))
}

// SHIM: from needs.ts
fn has_tags(card: Option<&Card>) -> Vec<String> {
    let Some(card) = card else { return Vec::new() };
    let mut all: Vec<&str> = card
        .tools
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(String::as_str)
        .collect();
    all.push(card.os.as_deref().unwrap_or(""));
    all.push(card.arch.as_deref().unwrap_or(""));
    all.into_iter()
        .map(|t| js::lower(js::trim(t)))
        .filter(|t| !t.is_empty())
        .collect()
}

// SHIM: from needs.ts
/// `fits(card, needs)`: `(ok, missing)`.
pub fn fits<S: AsRef<str>>(card: Option<&Card>, needs: &[S]) -> (bool, Vec<String>) {
    let there = has_tags(card);
    let missing: Vec<String> = clean_needs(needs)
        .into_iter()
        .filter(|n| !there.contains(n))
        .collect();
    (missing.is_empty(), missing)
}

// SHIM: from needs.ts
pub fn missing_for<S: AsRef<str>>(state: &ChannelState, needs: &[S]) -> Vec<String> {
    let wanted = clean_needs(needs);
    if wanted.is_empty() {
        return Vec::new();
    }
    let mut best = wanted.clone();
    for m in state.members.values() {
        if !m.active || is_person(m) || m.kind == Some(MemberKind::Computer) {
            continue;
        }
        let (_, missing) = fits(m.card.as_ref().map(|c| &c.card), &wanted);
        if missing.len() < best.len() {
            best = missing;
        }
        if best.is_empty() {
            break;
        }
    }
    best
}

// SHIM: from state/people.ts
pub fn is_person(m: &Member) -> bool {
    m.kind == Some(MemberKind::Human) || m.owner
}

// SHIM: from state/tasks.ts
pub fn task_id(id: i64) -> String {
    format!("T{id}")
}

// SHIM: from state/tasks.ts
pub fn open_round(task: &Task) -> Option<&ReviewRound> {
    task.rounds
        .last()
        .filter(|r| matches!(r.result, RoundResult::Open))
}

// SHIM: from state/tasks.ts
pub fn lander_of(task: &Task) -> Option<&str> {
    task.lander.as_deref().or(task.owner.as_deref())
}

// SHIM: from state/lead.ts
pub fn lead_checkpoint_key(name: &str) -> String {
    format!("lead checkpoint/{name}")
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// The numbers `/{prefix}(\d+)\b/g` finds; `word_start` adds a `\b` before the prefix.
fn tagged_numbers(s: &str, prefix: char, word_start: bool) -> Vec<f64> {
    let chars: Vec<char> = s.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == prefix && (!word_start || i == 0 || !is_word(chars[i - 1])) {
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_ascii_digit() {
                j += 1;
            }
            if j > i + 1 && (j == chars.len() || !is_word(chars[j])) {
                let digits: String = chars[i + 1..j].iter().collect();
                out.push(digits.parse::<f64>().unwrap_or(f64::NAN));
                i = j;
                continue;
            }
        }
        i += 1;
    }
    out
}

const COMPACT_OPEN: [TaskState; 3] = [TaskState::Todo, TaskState::Doing, TaskState::Review];

// SHIM: from state/compact.ts
pub fn unnamed_tasks<'a>(summary: &str, tasks: impl IntoIterator<Item = &'a Task>) -> Vec<i64> {
    let named = tagged_numbers(summary, 'T', true);
    tasks
        .into_iter()
        .filter(|t| {
            COMPACT_OPEN.contains(&t.state)
                && t.archived != Some(true)
                && !named.contains(&(t.id as f64))
        })
        .map(|t| t.id)
        .collect()
}

// SHIM: from state/compact.ts
pub fn unnamed_asks(summary: &str, asks: impl IntoIterator<Item = i64>) -> Vec<i64> {
    let named = tagged_numbers(summary, '#', false);
    asks.into_iter()
        .filter(|seq| !named.contains(&(*seq as f64)))
        .collect()
}

// SHIM: from task-snapshot.ts
pub fn snapshot_lines(s: &TaskSnapshot) -> Vec<String> {
    let at = format!(
        "{} at {} “{}”",
        match &s.branch {
            Some(b) if !b.is_empty() => format!("branch {}", inline_text(b, 80)),
            _ => "detached HEAD".to_owned(),
        },
        js::slice_to(&s.head, 9),
        inline_text(&s.subject, 100)
    );
    let base = match &s.base {
        Some(b) => format!(
            ", {} ahead and {} behind {}",
            b.ahead,
            b.behind,
            inline_text(&b.name, 60)
        ),
        None => String::new(),
    };
    let files = || {
        let named: Vec<String> = s.dirty.iter().map(|f| inline_text(f, 80)).collect();
        let rest = match s.more {
            Some(n) if n != 0 => format!(" and {n} more"),
            _ => String::new(),
        };
        format!("{}{rest}", named.join(", "))
    };
    vec![
        format!("{at}{base}"),
        if s.dirty.is_empty() {
            "nothing uncommitted in that checkout".to_owned()
        } else {
            format!(
                "uncommitted in that checkout, which may hold others' edits too: {}",
                files()
            )
        },
    ]
}

// ---- state/specs.ts ----

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpecStage {
    Draft,
    Queued,
    Working,
    Delivered,
    Accepted,
    Dropped,
}

/// `/^#\s+\S/`
fn titled(l: &str) -> bool {
    let Some(rest) = l.strip_prefix('#') else {
        return false;
    };
    let after = js::trim_start(rest);
    after.len() < rest.len() && !after.is_empty()
}

// SHIM: from state/specs.ts
pub fn spec_title_of(text: &str) -> Option<String> {
    let line = text.split('\n').find(|l| titled(l))?;
    Some(js::trim(js::trim_start(&line[1..])).to_owned())
}

// SHIM: from state/specs.ts
pub fn spec_title(spec: &Spec, head: Option<&AskHead>) -> String {
    if let Some(t) = spec_title_of(&spec.text) {
        return t;
    }
    if let Some(g) = head.and_then(|h| h.goal.as_ref()) {
        return g.clone();
    }
    match head {
        Some(h) if !h.words.is_empty() => h.words.clone(),
        _ => format!("#{}", spec.ask),
    }
}

/// `.` in a JavaScript regex: anything but a line terminator.
fn no_line_end(s: &str) -> bool {
    !s.chars()
        .any(|c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
}

/// `BOX_RE = /^(\s*[-*+]\s+)\[([ xX])\]\s+(.*)$/`: `(lead, mark, rest)`.
pub fn box_of(line: &str) -> Option<(&str, char, &str)> {
    let a = js::trim_start(line);
    let mut it = a.chars();
    let bullet = it.next()?;
    if !matches!(bullet, '-' | '*' | '+') {
        return None;
    }
    let after_bullet = &a[1..];
    let b = js::trim_start(after_bullet);
    if b.len() == after_bullet.len() {
        return None;
    }
    let lead = &line[..line.len() - b.len()];
    let bytes = b.as_bytes();
    if bytes.len() < 3 || bytes[0] != b'[' || bytes[2] != b']' {
        return None;
    }
    let mark = bytes[1] as char;
    if !matches!(mark, ' ' | 'x' | 'X') {
        return None;
    }
    let after = &b[3..];
    let rest = js::trim_start(after);
    if rest.len() == after.len() {
        return None;
    }
    // `\s+` takes every space (none is a line end `.*` can't cross), and `.*$` the rest.
    if !no_line_end(rest) {
        return None;
    }
    Some((lead, mark, rest))
}

/// `line.replace(BOX_RE, (_, lead, _mark, rest) => `${lead}[${m}] ${rest}`)`
fn box_with(line: &str, m: char) -> String {
    match box_of(line) {
        Some((lead, _, rest)) => format!("{lead}[{m}] {rest}"),
        None => line.to_owned(),
    }
}

fn unticked(text: &str) -> String {
    let lines: Vec<String> = text
        .split('\n')
        .map(|l| js::trim_end(&box_with(l, ' ')).to_owned())
        .collect();
    js::trim(&lines.join("\n")).to_owned()
}

// SHIM: from state/specs.ts
pub fn changed_after_approval(spec: &Spec, seq: i64) -> bool {
    spec.changes.as_ref().is_some_and(|c| c.contains(&seq))
}

// SHIM: from state/specs.ts
pub fn changed_since_approval(spec: &Spec) -> bool {
    spec.approved
        .as_ref()
        .is_some_and(|a| unticked(&spec.text) != unticked(&a.text))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DoneWhen {
    pub text: String,
    pub done: bool,
}

/// `#{1,6}` then `\s`: the heading's level, when the line is one.
fn heading_rest(line: &str) -> Option<&str> {
    let n = line.bytes().take_while(|b| *b == b'#').count();
    if n == 0 || n > 6 {
        return None;
    }
    let rest = &line[n..];
    rest.chars().next().filter(|c| js::is_space(*c))?;
    Some(rest)
}

/// `/^#{1,6}\s+done\b/i`
fn done_heading(line: &str) -> bool {
    let Some(rest) = heading_rest(line) else {
        return false;
    };
    let w = js::trim_start(rest);
    let b = w.as_bytes();
    b.len() >= 4
        && b[..4].eq_ignore_ascii_case(b"done")
        && w[4..].chars().next().is_none_or(|c| !is_word(c))
}

// SHIM: from state/specs.ts
pub fn done_when(text: &str) -> Vec<DoneWhen> {
    let mut under = false;
    let mut all: Vec<(DoneWhen, bool)> = Vec::new();
    for line in text.split('\n') {
        if heading_rest(line).is_some() {
            under = done_heading(line);
            continue;
        }
        if let Some((_, mark, rest)) = box_of(line) {
            all.push((
                DoneWhen {
                    text: js::trim(rest).to_owned(),
                    done: mark != ' ',
                },
                under,
            ));
        }
    }
    let any_under = all.iter().any(|(_, u)| *u);
    all.into_iter()
        .filter(|(_, u)| !any_under || *u)
        .map(|(d, _)| d)
        .collect()
}

// SHIM: from state/specs.ts
pub fn spec_tasks(state: &ChannelState, ask: i64) -> Vec<&Task> {
    let mut out: Vec<&Task> = state
        .tasks
        .values()
        .filter(|t| t.ask == Some(ask))
        .collect();
    out.sort_by_key(|t| t.id);
    out
}

fn spec_working(t: &Task) -> bool {
    t.state != TaskState::Done && t.archived != Some(true) && t.cancelled != Some(true)
}

// SHIM: from state/specs.ts
pub fn spec_stage(state: &ChannelState, spec: &Spec) -> SpecStage {
    if let Some(r) = &spec.result {
        return if r.verdict == SpecVerdict::Accepted {
            SpecStage::Accepted
        } else {
            SpecStage::Dropped
        };
    }
    if spec.approved.is_none() {
        return SpecStage::Draft;
    }
    let work: Vec<&Task> = spec_tasks(state, spec.ask)
        .into_iter()
        .filter(|t| t.cancelled != Some(true))
        .collect();
    if work.iter().any(|t| spec_working(t)) {
        return SpecStage::Working;
    }
    let back = spec.backs.last().map_or(0, |b| b.seq);
    let closed = work
        .iter()
        .map(|t| t.closed_seq.unwrap_or(0))
        .fold(0, i64::max);
    if !work.is_empty() && closed > back && done_when(&spec.text).iter().all(|b| b.done) {
        SpecStage::Delivered
    } else {
        SpecStage::Queued
    }
}

fn queued_since(spec: &Spec) -> i64 {
    spec.approved
        .as_ref()
        .map_or(0, |a| a.seq)
        .max(spec.backs.last().map_or(0, |b| b.seq))
}

// SHIM: from state/specs.ts
pub fn spec_queue(state: &ChannelState) -> Vec<&Spec> {
    let mut out: Vec<&Spec> = state
        .specs
        .values()
        .filter(|s| spec_stage(state, s) == SpecStage::Queued && !changed_since_approval(s))
        .collect();
    out.sort_by_key(|s| queued_since(s));
    out
}

// SHIM: from state/specs.ts
pub fn set_aside_by_spec(state: &ChannelState, task: i64) -> bool {
    let Some(ask) = state.tasks.get(&task).and_then(|t| t.ask) else {
        return false;
    };
    state
        .specs
        .get(&ask)
        .and_then(|s| s.result.as_ref())
        .is_some_and(|r| r.verdict == SpecVerdict::Dropped)
}

// SHIM: from state/specs.ts
pub fn free_agents(state: &ChannelState) -> Vec<String> {
    let mut busy: Vec<&str> = Vec::new();
    for t in state.tasks.values() {
        if t.state == TaskState::Done || t.archived == Some(true) {
            continue;
        }
        if let Some(o) = t.owner.as_deref().filter(|o| !o.is_empty()) {
            busy.push(o);
        }
        if let Some(r) = t.review.as_deref() {
            if !r.is_empty() && r != "*" && open_round(t).is_some() {
                busy.push(r);
            }
        }
    }
    state
        .members
        .values()
        .filter(|m| {
            m.active
                && !is_person(m)
                && m.kind != Some(MemberKind::Computer)
                && Some(m.name.as_str()) != state.lead.as_deref()
                && !busy.contains(&m.name.as_str())
        })
        .map(|m| m.name.clone())
        .collect()
}

// SHIM: from state/specs.ts
pub fn spec_planner(state: &ChannelState, ask: i64) -> Option<&str> {
    state
        .leases
        .get(&format!("spec/{ask}"))
        .and_then(|l| l.holder.as_deref())
}

// SHIM: from state/specs.ts
pub fn on_spec(state: &ChannelState, ask: i64) -> Vec<String> {
    let Some(spec) = state.specs.get(&ask) else {
        return Vec::new();
    };
    let mut named: Vec<Option<&str>> = vec![state.ask_heads.get(&ask).map(|h| h.by.as_str())];
    named.extend(spec.editors.iter().map(|e| Some(e.as_str())));
    named.extend(spec.comments.iter().flatten().map(|c| Some(c.by.as_str())));
    named.extend(spec_tasks(state, ask).iter().map(|t| t.owner.as_deref()));
    named.push(state.lead.as_deref());
    let mut out: Vec<String> = Vec::new();
    for n in named.into_iter().flatten() {
        if !n.is_empty()
            && state.members.get(n).is_some_and(|m| m.active)
            && !out.iter().any(|o| o == n)
        {
            out.push(n.to_owned());
        }
    }
    out
}

// SHIM: from state/specs.ts
pub fn unanswered_comments(spec: &Spec, me: &str) -> Vec<i64> {
    let comments = spec.comments.as_deref().unwrap_or(&[]);
    let answered = |i: usize| {
        let c = &comments[i];
        comments[i + 1..].iter().any(|l| l.by != c.by) || (spec.v > c.seq && spec.by != c.by)
    };
    comments
        .iter()
        .enumerate()
        .filter(|(i, c)| c.by != me && !answered(*i))
        .map(|(_, c)| c.seq)
        .collect()
}

// ---- scopes.ts ----

// SHIM: from scopes.ts
pub fn read_scopes(x: &Value) -> Option<Vec<Scope>> {
    let a = x.as_array()?;
    if a.len() > 32
        || !a
            .iter()
            .all(|s| s.as_str().is_some_and(|s| js::len(s) <= 32))
    {
        return None;
    }
    let names: Vec<&str> = a.iter().filter_map(Value::as_str).collect();
    Some(
        SCOPES
            .into_iter()
            .filter(|s| names.contains(&scope_name(*s)))
            .collect(),
    )
}

fn scope_name(s: Scope) -> &'static str {
    match s {
        Scope::Post => "post",
        Scope::Ask => "ask",
        Scope::Tasks => "tasks",
        Scope::Facts => "facts",
    }
}

// SHIM: from scopes.ts
/// `presetOf`: `Some("read-only")`, `Some("full")` or none.
pub fn preset_of(scopes: &[Scope]) -> Option<&'static str> {
    if scopes.is_empty() {
        return Some("read-only");
    }
    if scopes.len() == SCOPES.len() && SCOPES.iter().all(|s| scopes.contains(s)) {
        return Some("full");
    }
    None
}

// SHIM: from scopes.ts
pub fn describe_scopes(scopes: &[Scope]) -> String {
    match preset_of(scopes) {
        Some("full") => "member".to_owned(),
        Some("read-only") => "read-only".to_owned(),
        _ => format!(
            "limited (an older setting: {})",
            scopes
                .iter()
                .map(|s| scope_name(*s))
                .collect::<Vec<_>>()
                .join(", ")
        ),
    }
}

// ---- protocol.ts ----

// SHIM: from protocol.ts
/// `powerChange(ev)` over the raw event.
pub fn power_change(ev: &Value) -> (Power, bool) {
    let power = ev
        .get("power")
        .and_then(|p| serde_json::from_value::<Power>(p.clone()).ok())
        .unwrap_or(Power::ManagesAgents);
    let on = match ev.get("on") {
        Some(Value::Bool(b)) => *b,
        Some(v) if !v.is_null() => crate::format::truthy(Some(v)),
        _ => crate::format::truthy(ev.get("managesAgents")),
    };
    (power, on)
}

// SHIM: from protocol.ts
/// `isRunning(item)` over a raw GithubNote.
pub fn is_running(i: &Value) -> bool {
    matches!(
        i.get("event").and_then(Value::as_str),
        Some("check_run" | "workflow_run")
    ) && i.get("conclusion").is_none()
}

// ---- steps.ts ----

const UNIT_M: i64 = 60_000;
const UNIT_H: i64 = 3_600_000;
const UNIT_D: i64 = 86_400_000;

// SHIM: from steps.ts
pub fn span_text(ms: f64) -> String {
    let d = UNIT_D as f64;
    let h = UNIT_H as f64;
    let m = UNIT_M as f64;
    if ms % d == 0.0 {
        return format!("{}d", crate::format::num_text(ms / d));
    }
    if ms % h == 0.0 {
        return format!("{}h", crate::format::num_text(ms / h));
    }
    if ms >= 2.0 * d {
        return format!(
            "{}d",
            crate::format::num_text(crate::format::js_round(ms / d))
        );
    }
    if ms >= 2.0 * h {
        return format!(
            "{}h",
            crate::format::num_text(crate::format::js_round(ms / h))
        );
    }
    format!(
        "{}m",
        crate::format::num_text(crate::format::js_round(ms / m).max(1.0))
    )
}

// SHIM: from steps.ts
pub fn step_by_id<'a>(t: &'a Task, id: &str) -> Option<&'a LandingStep> {
    t.steps.as_ref()?.iter().find(|s| s.id == id)
}

// ---- state/landing-steps.ts ----

// SHIM: from state/landing-steps.ts
/// `artifactWords(a)` over a raw CheckArtifact.
pub fn artifact_words(a: &Value) -> String {
    let s = |k: &str| crate::format::tpl(a.get(k));
    match a.get("kind").and_then(Value::as_str) {
        Some("pr") => format!(
            "{}#{} at {}",
            s("repo"),
            s("pr"),
            js::slice_to(a.get("sha").and_then(Value::as_str).unwrap_or(""), 7)
        ),
        Some("run") => format!("run {}", s("id")),
        _ => format!("{}@{}", s("pkg"), s("version")),
    }
}

// ---- prs.ts ----

// SHIM: from prs.ts
pub fn rules_text(required: &[String], merge: &[String]) -> String {
    let checks = if required.is_empty() {
        "no required checks".to_owned()
    } else {
        format!(
            "{} must pass",
            required
                .iter()
                .map(|c| inline_text(c, 60))
                .collect::<Vec<_>>()
                .join(", ")
        )
    };
    format!(
        "{checks}; merges by {}",
        if merge.is_empty() {
            "no method GitHub allows".to_owned()
        } else {
            merge.join(" or ")
        }
    )
}

// ---- personality.ts ----

/// `UNSAFE` in personality.ts.
fn persona_unsafe(c: char) -> bool {
    matches!(c,
        '\u{0}'..='\u{8}'
            | '\u{b}'..='\u{1f}'
            | '\u{7f}'..='\u{9f}'
            | '\u{200b}'..='\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2060}'..='\u{2069}'
            | '\u{feff}')
}

fn one_line(s: &str) -> String {
    let spaced: String = s
        .chars()
        .map(|c| if persona_unsafe(c) { ' ' } else { c })
        .collect();
    js::trim(&collapse_space(&spaced)).to_owned()
}

fn capability_label(c: crate::state::Capability) -> &'static str {
    use crate::state::Capability as C;
    match c {
        C::Write => "write and ask",
        C::Tasks => "work tasks",
        C::Prs => "open pull requests",
        C::Merge => "merge pull requests when the project's checks allow",
        C::Review => "review others' rounds",
        C::Release => "release",
        C::Assign => "assign work",
        C::Notes => "set notes",
    }
}

fn role_label(r: crate::state::Role) -> &'static str {
    use crate::state::Role as R;
    match r {
        R::Builder => "Builder",
        R::Reviewer => "Reviewer",
        R::BugHunter => "Bug hunter",
        R::Explorer => "Explorer",
        R::Releaser => "Releaser",
        R::Lead => "Lead",
    }
}

// SHIM: from personality.ts
pub fn asks_people(p: &crate::state::Persona) -> bool {
    use crate::state::{Capability, Role};
    p.capabilities.contains(&Capability::Write)
        && p.ask_people.unwrap_or(matches!(
            p.role,
            Role::Explorer | Role::Releaser | Role::Lead
        ))
}

// SHIM: from personality.ts
pub fn persona_lines(p: &crate::state::Persona, now: bool) -> Vec<String> {
    use crate::state::Capability;
    let may: Vec<&str> = p
        .capabilities
        .iter()
        .flat_map(|c| {
            if *c == Capability::Write && asks_people(p) {
                vec![capability_label(*c), "ask people"]
            } else {
                vec![capability_label(*c)]
            }
        })
        .collect();
    let unix = p
        .instructions
        .replace("\r\n", "\n")
        .replace(['\r', '\u{2028}', '\u{2029}'], "\n");
    let clean: String = unix.chars().filter(|c| !persona_unsafe(*c)).collect();
    let told = clean
        .split('\n')
        .map(js::trim_end)
        .collect::<Vec<_>>()
        .join("\n  │ ");
    let told = js::trim(&told);
    let label = if p.name == role_label(p.role) {
        p.name.clone()
    } else {
        format!("{} ({})", p.name, role_label(p.role))
    };
    let mut out = vec![format!(
        "You {} {}.{}{}",
        if now { "are now" } else { "join as" },
        one_line(&label),
        if may.is_empty() {
            " You may only read.".to_owned()
        } else {
            format!(" You may {}.", may.join(", "))
        },
        if p.areas.is_empty() {
            String::new()
        } else {
            format!(
                " You work in {}.",
                p.areas
                    .iter()
                    .map(|a| one_line(a))
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        }
    )];
    if !told.is_empty() {
        out.push(format!("Your instructions: {told}"));
    }
    out
}

// SHIM: from memory.ts
pub fn memory_rule(mc: &str) -> String {
    format!(
        "Project memory outlives sessions: read the notes in `{mc} memory` that bear on your work first, and save what a later agent would otherwise ask a person (a decision, a preference, a trap) with `{mc} memory TOPIC --append \"…\"`, one note per subject."
    )
}

// SHIM: from scopes.ts
pub fn can_post(scopes: &[Scope]) -> bool {
    !scopes.is_empty()
}

// SHIM: from scopes.ts
pub fn scope_label(s: Scope) -> &'static str {
    match s {
        Scope::Post => "write messages",
        Scope::Ask => "ask questions and say they're blocked",
        Scope::Tasks => "add, claim and update tasks",
        Scope::Facts => "set and unset facts",
    }
}
