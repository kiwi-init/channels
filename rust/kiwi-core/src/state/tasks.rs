//! Port of packages/core/src/state/tasks.ts.

use indexmap::IndexSet;

use crate::checks::CheckAsk;
use crate::js;
use crate::serde_util::OMap;
use crate::state::landing_steps::StepMark;
use crate::state::types::{
    ChannelState, CheckPhase, CheckState, ReviewRound, RoundResult, Task, TaskNote,
};
use crate::steps::{current_step, then_changed};
use crate::wire::{Landing, TaskState, Verdict};

pub fn task_id(id: i64) -> String {
    format!("T{id}")
}

/// `currentState`: an older state read as today's. `None` for a word no build knows.
pub fn current_state(s: &str) -> Option<TaskState> {
    match s {
        "blocked" => Some(TaskState::Doing),
        "cancelled" => Some(TaskState::Done),
        _ => serde_json::from_value(serde_json::Value::String(s.to_owned())).ok(),
    }
}

/// `parseTaskId`: `^(?:[Tt#])?(\d+)$` on the trimmed text.
pub fn parse_task_id(s: &str) -> Option<i64> {
    let t = js::trim(s);
    let digits = t.strip_prefix(['T', 't', '#']).unwrap_or(t);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(js::digits_number(digits))
}

pub fn worked(task: &mut Task, name: &str) {
    if !task.worked_by.iter().any(|n| n == name) {
        task.worked_by.push(name.to_owned());
    }
}

/// `reviewerTitle`. A missing review reads "undefined", as `String(undefined)` does.
pub fn reviewer_title(review: Option<&str>) -> String {
    match review {
        Some("*") => "someone who hasn't worked on it".to_owned(),
        Some(r) => r.to_owned(),
        None => "undefined".to_owned(),
    }
}

pub fn review_ways_out(id: i64, review: &str, round: i64) -> String {
    let t = task_id(id);
    format!(
        "{} answers kiwi task approve {t} --round {round}; the lead or a person can move the review (kiwi task review {t} --review OTHER) or close the task (kiwi task close {t} \"why\")",
        reviewer_title(Some(review))
    )
}

pub fn open_round(task: &Task) -> Option<&ReviewRound> {
    task.rounds
        .last()
        .filter(|r| matches!(r.result, RoundResult::Open))
}

/// `openRound`, for a caller that changes the round.
pub fn open_round_mut(task: &mut Task) -> Option<&mut ReviewRound> {
    task.rounds
        .last_mut()
        .filter(|r| matches!(r.result, RoundResult::Open))
}

pub fn close_cancelled(task: &mut Task, mark: &StepMark, note: &str) {
    if let Some(open) = open_round_mut(task) {
        open.result = RoundResult::Withdrawn { seq: mark.seq };
    }
    task.state = TaskState::Done;
    task.cancelled = Some(true);
    task.closed_seq = Some(mark.seq);
    (mark.closed)(task, mark.seq);
    task.approved_by = None;
    task.updated_at = mark.at;
    task.notes.push(TaskNote {
        seq: mark.seq,
        by: mark.by.to_owned(),
        ts: mark.at,
        text: note.to_owned(),
        checkpoint: false,
        assign: false,
    });
}

/// The fields of a verdict event `verdictRefusal` reads.
#[derive(Clone, Debug, Default)]
pub struct VerdictEv<'a> {
    pub state: Option<&'a str>,
    pub round: Option<i64>,
    pub at: Option<&'a str>,
    /// `body: "review"`.
    pub body: bool,
}

pub fn verdict_refusal(
    task: &Task,
    verdict: Verdict,
    ev: &VerdictEv,
    may_finish: bool,
    open: Option<&ReviewRound>,
) -> Option<String> {
    let id = task_id(task.id);
    if (verdict == Verdict::Approved && ev.state != Some("done"))
        || (verdict == Verdict::Rejected && ev.state != Some("doing"))
    {
        return Some(
            "an approval finishes the task and a rejection sends it back to doing".to_owned(),
        );
    }
    if task.state == TaskState::Landing {
        return Some(format!("{id} is already approved: it lands next"));
    }
    let Some(round) = ev.round else {
        return ((verdict == Verdict::Approved || ev.body) && !task.rounds.is_empty())
            .then(|| format!("a verdict on {id} names the round it judges"));
    };
    if task.state == TaskState::Done {
        return Some(format!("{id} is already done"));
    }
    if !may_finish {
        return Some(format!(
            "only {} gives {id}'s verdict",
            reviewer_title(task.review.as_deref())
        ));
    }
    let Some(open) = open else {
        return Some(format!("{id} has no review round open"));
    };
    if open.n != round {
        return Some(format!(
            "round {round} of {id} isn't the open one: round {} is",
            open.n
        ));
    }
    if let Some(at) = ev.at {
        let at = js::trim(at);
        if Some(at) != open.at.as_deref() {
            let was = match open.at.as_deref() {
                Some(a) if !a.is_empty() => format!("at {a}"),
                _ => "at no commit".to_owned(),
            };
            return Some(format!("round {} of {id} is {was}, not at {at}", open.n));
        }
    }
    None
}

/// `LandingChange`: what an event would change about how a task lands.
/// `lander`/`owner`: `None` leaves it, `Some(None)` is `null`.
#[derive(Clone, Debug, Default)]
pub struct LandingChange<'a> {
    pub state: Option<&'a str>,
    pub verdict: Option<Verdict>,
    pub close: Option<&'a str>,
    pub then: Option<&'a Landing>,
    pub lander: Option<Option<&'a str>>,
    pub owner: Option<Option<&'a str>>,
    /// `run.id`.
    pub run: Option<&'a str>,
}

/// Who a person or the lead is, for the refusals that ask.
#[derive(Clone, Copy, Debug, Default)]
pub struct FromWho {
    pub person: bool,
    pub lead: bool,
}

pub fn lander_of(task: &Task) -> Option<&str> {
    task.lander.as_deref().or(task.owner.as_deref())
}

pub fn new_run(task: &Task, run: Option<&str>) -> bool {
    match (run, &task.run) {
        (Some(r), Some(t)) => t.id != r,
        _ => false,
    }
}

/// `runRefusal`: `run` is (id, started).
pub fn run_refusal(run: Option<(&str, Option<i64>)>, received: Option<i64>) -> Option<String> {
    let (id, Some(started)) = run? else {
        return None;
    };
    match received {
        Some(r) if started <= r => None,
        _ => Some(format!(
            "run {id} can't have started after its proof arrived"
        )),
    }
}

fn some_text(x: Option<&str>) -> Option<&str> {
    x.filter(|s| !s.is_empty())
}

fn lander_after<'a>(task: &'a Task, ev: &LandingChange<'a>) -> Option<&'a str> {
    let lander = match ev.lander {
        None => task.lander.as_deref(),
        Some(l) => some_text(l),
    };
    let owner = match ev.owner {
        None => task.owner.as_deref(),
        Some(o) => some_text(o),
    };
    lander.or(owner)
}

const LINKS_MAX: usize = 50;

pub fn link_refusal(task: &Task, link: i64, next: i64, from: FromWho) -> Option<String> {
    let id = task_id(task.id);
    if !from.person && !from.lead {
        return Some(format!(
            "only a person or the lead links a message to {id}: ask the lead to link #{link}"
        ));
    }
    if link >= next {
        return Some(format!("there is no message #{link} yet"));
    }
    let links = task.links.as_deref().unwrap_or_default();
    (links.len() >= LINKS_MAX && !links.contains(&link))
        .then(|| format!("{id} has {LINKS_MAX} linked messages, the most it takes"))
}

pub fn landing_refusal(task: &Task, ev: &LandingChange, from: FromWho) -> Option<String> {
    let id = task_id(task.id);
    let trusted = from.person || from.lead;
    if ev.close.is_some() {
        return if trusted {
            (task.state == TaskState::Done).then(|| format!("{id} is already done"))
        } else {
            Some(format!(
                "only a person or the lead closes {id} with a reason"
            ))
        };
    }
    if (ev.then.is_some() || ev.lander.is_some()) && !trusted {
        return Some(format!("only a person or the lead changes how {id} lands"));
    }
    if task.state == TaskState::Landing && lander_after(task, ev) != lander_of(task) && !trusted {
        return Some(format!("only a person or the lead changes who lands {id}"));
    }
    let step = current_step(task.steps.as_deref());
    if ev.state == Some("landing") && step.is_none() {
        return Some(format!("{id} has no landing step: it finishes on approval"));
    }
    if ev.state == Some("done")
        && ev.verdict != Some(Verdict::Approved)
        && task.state != TaskState::Done
    {
        if let Some(step) = step {
            return Some(format!(
                "{id} lands by its step ({}): approve it, or close it with a reason",
                step.words
            ));
        }
    }
    if task.state == TaskState::Landing && new_run(task, ev.run) && !trusted {
        return Some(format!(
            "only a person or the lead declares another run for {id} once it's approved"
        ));
    }
    None
}

pub fn landing_reopens(task: &Task, ev: &LandingChange) -> bool {
    if task.state != TaskState::Landing {
        return false;
    }
    ev.then
        .is_some_and(|then| then_changed(task.steps.as_deref(), then))
        || lander_after(task, ev) != lander_of(task)
        || new_run(task, ev.run)
}

fn landing_held<'a>(tasks: &'a OMap<i64, Task>, phase: CheckPhase, holds: &[i64]) -> Vec<&'a Task> {
    if phase != CheckPhase::PreShip {
        return vec![];
    }
    holds
        .iter()
        .filter_map(|id| tasks.get(id))
        .filter(|t| t.state == TaskState::Landing)
        .collect()
}

fn live_check(checks: &OMap<i64, CheckState>, id: i64) -> Option<&CheckState> {
    checks
        .get(&id)
        .filter(|c| c.closed.is_none() && c.superseded_by.is_none())
}

fn unique<'a>(tasks: impl IntoIterator<Item = &'a Task>) -> Vec<&'a Task> {
    let mut seen = IndexSet::new();
    tasks
        .into_iter()
        .filter(|t| seen.insert(*t as *const Task))
        .collect()
}

/// `landingTouchedByAsk`: `m` as its check, choices and holds.
pub fn landing_touched_by_ask<'a>(
    tasks: &'a OMap<i64, Task>,
    checks: &OMap<i64, CheckState>,
    check: Option<&CheckAsk>,
    choices: Option<&[String]>,
    holds: Option<&[i64]>,
) -> Vec<&'a Task> {
    let Some(check) = check else {
        return vec![];
    };
    if choices.is_none_or(|c| c.is_empty()) {
        return vec![];
    }
    let was = check.replaces.and_then(|r| live_check(checks, r));
    let mut all = landing_held(tasks, check.phase, holds.unwrap_or(&[]));
    if let Some(was) = was {
        all.extend(landing_held(tasks, was.phase, &was.holds));
    }
    unique(all)
}

pub fn landing_touched_by_close<'a>(
    tasks: &'a OMap<i64, Task>,
    checks: &OMap<i64, CheckState>,
    ask: i64,
) -> Vec<&'a Task> {
    match live_check(checks, ask) {
        Some(c) => landing_held(tasks, c.phase, &c.holds),
        None => vec![],
    }
}

/// `change` is "adds a check to", "replaces a check on" or "closes a check on".
pub fn check_change_refusal(touched: &[&Task], from: FromWho, change: &str) -> Option<String> {
    if touched.is_empty() || from.person || from.lead {
        return None;
    }
    let ids: Vec<String> = touched.iter().map(|t| task_id(t.id)).collect();
    Some(format!(
        "only a person or the lead {change} {} once it's approved",
        ids.join(", ")
    ))
}

/// The mark `backToReview` stamps.
#[derive(Clone, Debug)]
pub struct ReviewMark<'a> {
    pub seq: i64,
    pub by: &'a str,
    pub ts: i64,
    pub rts: Option<i64>,
}

pub fn back_to_review(task: &mut Task, mark: &ReviewMark, why: &str) {
    let last = task.rounds.last();
    let n = last.map_or(0, |l| l.n) + 1;
    let at = last.and_then(|l| l.at.clone()).filter(|a| !a.is_empty());
    task.rounds.push(ReviewRound {
        n,
        at,
        summary: None,
        by: mark.by.to_owned(),
        seq: mark.seq,
        ts: mark.ts,
        rts: mark.rts,
        result: RoundResult::Open,
        stale: None,
        kept: None,
    });
    task.state = TaskState::Review;
    task.approved_by = None;
    task.updated_at = mark.ts;
    task.notes.push(TaskNote {
        seq: mark.seq,
        by: mark.by.to_owned(),
        ts: mark.ts,
        text: format!("{why}: back to review"),
        checkpoint: false,
        assign: false,
    });
}

/// `reviewMoveRefusal`: `review` is `None` when the event leaves the review alone.
pub fn review_move_refusal(
    task: &Task,
    name: &str,
    from: FromWho,
    review: Option<Option<&str>>,
) -> Option<String> {
    let current = task.review.as_deref().filter(|r| !r.is_empty());
    let (Some(_), Some(current)) = (review, current) else {
        return None;
    };
    if from.person || from.lead || name == current {
        return None;
    }
    let who = if current == "*" {
        "a reviewer"
    } else {
        current
    };
    Some(format!(
        "only a person, the lead or {who} changes who reviews {}",
        task_id(task.id)
    ))
}

pub fn review_claim_refusal(task: &Task, from: &str, review: Option<&str>) -> Option<String> {
    let id = task_id(task.id);
    if review != Some(from) {
        return Some(format!(
            "a claim takes {id}'s review for the one claiming it"
        ));
    }
    if task.review.as_deref() != Some("*") {
        return Some(match task.review.as_deref().filter(|r| !r.is_empty()) {
            Some(r) => format!("{id}'s review isn't open to anyone: {r} reviews it"),
            None => format!("{id} has no review to take"),
        });
    }
    if task.owner.as_deref() == Some(from) || task.worked_by.iter().any(|n| n == from) {
        return Some(format!(
            "{from} has worked on {id}, so someone else reviews it"
        ));
    }
    None
}

pub fn revised_out(task: &Task, from: &str, open: Option<&ReviewRound>) -> Option<i64> {
    let last = task.rounds.last()?;
    (open.is_none()
        && matches!(last.result, RoundResult::Rejected { .. })
        && (task.owner.as_deref() == Some(from) || task.created_by == from))
        .then_some(last.n)
}

fn open_for_title(s: TaskState) -> bool {
    matches!(
        s,
        TaskState::Todo | TaskState::Doing | TaskState::Review | TaskState::Landing
    )
}

fn alnum(c: char) -> bool {
    c.is_ascii_lowercase() || c.is_ascii_digit()
}

/// `normTitle`: lower case, `v2` as `2`, `a-2` as `a2`, everything else but [a-z0-9] a space.
fn norm_title(s: &str) -> String {
    let lower: Vec<char> = js::lower(s).chars().collect();
    // .replace(/(?<![a-z0-9])v(\d)/g, "$1")
    let mut a = Vec::with_capacity(lower.len());
    let mut i = 0;
    while i < lower.len() {
        let c = lower[i];
        if c == 'v'
            && (i == 0 || !alnum(lower[i - 1]))
            && lower.get(i + 1).is_some_and(|d| d.is_ascii_digit())
        {
            a.push(lower[i + 1]);
            i += 2;
        } else {
            a.push(c);
            i += 1;
        }
    }
    // .replace(/([a-z])-(\d)/g, "$1$2")
    let mut b = Vec::with_capacity(a.len());
    let mut i = 0;
    while i < a.len() {
        let c = a[i];
        if c.is_ascii_lowercase()
            && a.get(i + 1) == Some(&'-')
            && a.get(i + 2).is_some_and(|d| d.is_ascii_digit())
        {
            b.push(c);
            b.push(a[i + 2]);
            i += 3;
        } else {
            b.push(c);
            i += 1;
        }
    }
    // .replace(/[^a-z0-9]+/g, " ").trim()
    let mut out = String::with_capacity(b.len());
    let mut gap = false;
    for c in b {
        if alnum(c) {
            if gap && !out.is_empty() {
                out.push(' ');
            }
            gap = false;
            out.push(c);
        } else {
            gap = true;
        }
    }
    out
}

fn has_digit(w: &str) -> bool {
    w.bytes().any(|b| b.is_ascii_digit())
}

fn title_words(norm: &str) -> Vec<&str> {
    let mut seen = IndexSet::new();
    for w in norm.split(' ') {
        if w.len() > 2 || has_digit(w) {
            seen.insert(w);
        }
    }
    seen.into_iter().collect()
}

/// The rest of TITLE_ID from `q`: `\d+(?:[.-]\d+)*[a-z]*(?![a-z0-9])`, with backtracking.
fn title_id_rest(cs: &[char], q: usize) -> Option<usize> {
    let digits = |from: usize| {
        let mut e = from;
        while e < cs.len() && cs[e].is_ascii_digit() {
            e += 1;
        }
        e
    };
    let first = digits(q);
    if first == q {
        return None;
    }
    let mut ends = vec![first];
    loop {
        let e = *ends.last().unwrap_or(&first);
        if e < cs.len() && (cs[e] == '.' || cs[e] == '-') {
            let d = digits(e + 1);
            if d > e + 1 {
                ends.push(d);
                continue;
            }
        }
        break;
    }
    for &e in ends.iter().rev() {
        let mut l = e;
        while l < cs.len() && cs[l].is_ascii_lowercase() {
            l += 1;
        }
        if l >= cs.len() || !alnum(cs[l]) {
            return Some(l);
        }
    }
    None
}

/// `titleIds`: the ids a title names (v2, rfc-12, 1.2.3, 7b), keyed as TITLE_ID's matches are.
fn title_ids(title: &str) -> IndexSet<String> {
    let cs: Vec<char> = js::lower(title).chars().collect();
    let mut out = IndexSet::new();
    let mut p = 0;
    while p < cs.len() {
        if p > 0 && alnum(cs[p - 1]) {
            p += 1;
            continue;
        }
        // (?:([a-z]+)-?)? then the rest; the group first, as the regex tries it.
        let mut letters = p;
        while letters < cs.len() && cs[letters].is_ascii_lowercase() {
            letters += 1;
        }
        let mut hit: Option<(Option<String>, usize, usize)> = None;
        if letters > p {
            let prefix: String = cs[p..letters].iter().collect();
            if cs.get(letters) == Some(&'-') {
                if let Some(e) = title_id_rest(&cs, letters + 1) {
                    hit = Some((Some(prefix.clone()), letters + 1, e));
                }
            }
            if hit.is_none() {
                if let Some(e) = title_id_rest(&cs, letters) {
                    hit = Some((Some(prefix), letters, e));
                }
            }
        }
        if hit.is_none() {
            if let Some(e) = title_id_rest(&cs, p) {
                hit = Some((None, p, e));
            }
        }
        match hit {
            Some((prefix, start, end)) => {
                let digits: String = cs[start..end].iter().collect();
                let prefix = prefix.filter(|p| p != "v").unwrap_or_default();
                out.insert(format!("{prefix}{digits}"));
                p = end;
            }
            None => p += 1,
        }
    }
    out
}

fn ids_differ(a: &str, b: &str) -> bool {
    let ia = title_ids(a);
    let ib = title_ids(b);
    !ia.is_empty()
        && !ib.is_empty()
        && (ia.len() != ib.len() || ia.iter().any(|id| !ib.contains(id)))
}

pub fn titles_look_alike(a: &str, b: &str) -> bool {
    let na = norm_title(a);
    let nb = norm_title(b);
    if na.is_empty() || nb.is_empty() {
        return false;
    }
    if na == nb {
        return true;
    }
    if ids_differ(a, b) {
        return false;
    }
    let wa = title_words(&na);
    let wb = title_words(&nb);
    let (shorter, longer) = if na.len() <= nb.len() {
        (&na, &nb)
    } else {
        (&nb, &na)
    };
    if shorter.len() >= 8 && longer.contains(shorter.as_str()) {
        return true;
    }
    if wa.is_empty() || wb.is_empty() {
        return false;
    }
    let shared = wa.iter().filter(|w| wb.contains(w)).count();
    shared >= 2 && shared as f64 / wa.len().min(wb.len()) as f64 >= 0.6
}

pub fn similar_open_tasks<'a>(state: &'a ChannelState, title: &str) -> Vec<&'a Task> {
    let mut out: Vec<&Task> = state
        .tasks
        .values()
        .filter(|t| open_for_title(t.state) && titles_look_alike(title, &t.title))
        .collect();
    out.sort_by_key(|t| t.id);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_task_ids() {
        assert_eq!(parse_task_id(" T12 "), Some(12));
        assert_eq!(parse_task_id("#7"), Some(7));
        assert_eq!(parse_task_id("t0"), Some(0));
        assert_eq!(parse_task_id("TT1"), None);
        assert_eq!(parse_task_id("12a"), None);
        assert_eq!(parse_task_id(""), None);
    }

    #[test]
    fn title_ids_match_the_regex() {
        let ids = |s: &str| title_ids(s).into_iter().collect::<Vec<_>>();
        assert_eq!(ids("Ship v2 and rfc-12"), ["2", "rfc12"]);
        assert_eq!(ids("bump 1.2.3"), ["1.2.3"]);
        assert_eq!(ids("1.2a3"), ["1"]);
        assert_eq!(ids("abc"), Vec::<String>::new());
    }
}
