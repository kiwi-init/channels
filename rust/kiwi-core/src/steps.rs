//! Port of packages/core/src/steps.ts.
//!
//! A task's landing steps: what's left between "approved" and "done" (merge,
//! release, run, wait), who does each, and what they wait on.

use serde_json::{Map, Value};

use crate::checks::{safe_integer, well_formed_artifact, well_formed_run_id};
use crate::js;
pub use crate::state::types::{
    LandingStep, StepDetector, StepEnd, StepFrom, StepProgress, StepRun, StepRunSpec, StepSeen,
    StepSpec, StepWait, StepWaitSpec,
};

/// The hold on a step, if it's held: (reason, by, seq).
pub fn hold_of(step: &LandingStep) -> Option<(&str, &str, i64)> {
    match &step.wait {
        Some(StepWait::Hold { reason, by, seq }) => Some((reason, by, *seq)),
        _ => None,
    }
}

/// A wait as an older client stored it (before waits had a kind), if it reads as one.
pub fn wait_from_older(wait: &Value) -> Option<StepWait> {
    let w = wait.as_object()?;
    let reason = w.get("reason")?.as_str()?;
    if let Some(kind) = w.get("kind") {
        if kind.as_str() == Some("hold") {
            let by = w.get("by").and_then(Value::as_str);
            return match (by, number(w.get("seq"))) {
                (Some(by), Some(seq)) => Some(StepWait::Hold {
                    reason: reason.into(),
                    by: by.into(),
                    seq,
                }),
                _ => None,
            };
        }
        return if kind.as_str() == Some("timed") {
            timed_from_older(reason, w)
        } else {
            None
        };
    }
    timed_from_older(reason, w)
}

fn number(v: Option<&Value>) -> Option<i64> {
    let v = v?;
    v.as_i64().or_else(|| v.as_f64().map(|f| f as i64))
}

fn timed_from_older(reason: &str, wait: &Map<String, Value>) -> Option<StepWait> {
    let ms = number(wait.get("ms"))?;
    Some(StepWait::Timed {
        reason: reason.into(),
        ms,
        until: number(wait.get("until")),
    })
}

/// The timed wait on a step, if it has one: (reason, ms, until).
pub fn timed_of(step: &LandingStep) -> Option<(&str, i64, Option<i64>)> {
    match &step.wait {
        Some(StepWait::Timed { reason, ms, until }) => Some((reason, *ms, *until)),
        _ => None,
    }
}

/// An edit to a task's steps, as `steps.edit` carries it. Its serde form is the wire's
/// (`kind`-tagged); reading it that way checks only the fields it holds, as the fold's
/// `ev.edit as StepEdit` does.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum StepEdit {
    Add {
        step: StepSpec,
        before: Option<String>,
    },
    Remove {
        id: String,
    },
    Move {
        id: String,
        before: Option<String>,
    },
    By {
        id: String,
        by: Option<String>,
    },
    Skip {
        id: String,
        why: String,
    },
    Wait {
        id: String,
        reason: String,
        ms: i64,
    },
    Hold {
        id: String,
        reason: String,
    },
    Unhold {
        id: String,
    },
    Run {
        id: String,
        run: String,
        expected: Option<i64>,
    },
}

pub const STEPS_MAX: usize = 20;
pub const STEP_WORDS_MAX: usize = 200;
const NAME_MAX: usize = 64;
const REASON_MAX: usize = 300;
const WAIT_MAX_MS: i64 = 366 * 24 * 60 * 60 * 1000;

fn record(x: &Value) -> Option<&Map<String, Value>> {
    x.as_object()
}

/// One line of text, not blank, at most `max` long. A refusal is recorded for
/// `malformationOf` (`missed`).
fn text(x: Option<&Value>, max: usize) -> bool {
    let ok = match x.and_then(Value::as_str) {
        Some(s) => !js::trim(s).is_empty() && js::len(s) <= max && !s.contains(['\r', '\n']),
        None => false,
    };
    ok || crate::text_limit::missed(x, max, true)
}

fn span_of(ms: i64) -> bool {
    ms > 0 && ms <= WAIT_MAX_MS
}

fn span(x: Option<&Value>) -> bool {
    safe_integer(x).is_some_and(span_of)
}

fn only(r: &Map<String, Value>, keys: &[&str]) -> bool {
    r.keys().all(|k| keys.contains(&k.as_str()))
}

/// `^s[1-9]\d{0,5}$`
fn is_step_id(s: &str) -> bool {
    let b = s.as_bytes();
    (2..=7).contains(&b.len())
        && b[0] == b's'
        && matches!(b[1], b'1'..=b'9')
        && b[2..].iter().all(u8::is_ascii_digit)
}

pub fn well_formed_step_id(x: &Value) -> bool {
    x.as_str().is_some_and(is_step_id)
}

fn well_formed_detector(x: &Value) -> bool {
    let Some(d) = record(x) else { return false };
    match d.get("kind").and_then(Value::as_str) {
        Some("pr-merged") => only(d, &["kind"]),
        Some("answered") => {
            only(d, &["kind", "ask"]) && safe_integer(d.get("ask")).is_some_and(|a| a > 0)
        }
        _ => false,
    }
}

pub fn well_formed_step_spec(x: &Value) -> bool {
    let Some(s) = record(x) else { return false };
    if !only(s, &["words", "by", "detector", "wait", "run"])
        || !text(s.get("words"), STEP_WORDS_MAX)
    {
        return false;
    }
    if s.get("by").is_some() && !text(s.get("by"), NAME_MAX) {
        return false;
    }
    if s.get("detector").is_some_and(|d| !well_formed_detector(d)) {
        return false;
    }
    if let Some(w) = s.get("wait") {
        let ok = record(w).is_some_and(|w| {
            only(w, &["reason", "ms"]) && text(w.get("reason"), REASON_MAX) && span(w.get("ms"))
        });
        if !ok {
            return false;
        }
    }
    if let Some(r) = s.get("run") {
        let ok = record(r).is_some_and(|r| {
            only(r, &["id", "expected"])
                && span(r.get("expected"))
                && r.get("id").is_none_or(well_formed_run_id)
        });
        if !ok {
            return false;
        }
    }
    !(s.get("run").is_some() && s.get("by").is_none())
}

pub fn well_formed_step_specs(x: &Value) -> bool {
    x.as_array().is_some_and(|a| {
        !a.is_empty() && a.len() <= STEPS_MAX && a.iter().all(well_formed_step_spec)
    })
}

pub fn well_formed_step_edit(x: &Value) -> bool {
    let Some(e) = record(x) else { return false };
    let before = e.get("before").is_none_or(well_formed_step_id);
    let id = || e.get("id").is_some_and(well_formed_step_id);
    match e.get("kind").and_then(Value::as_str) {
        Some("add") => {
            only(e, &["kind", "step", "before"])
                && e.get("step").is_some_and(well_formed_step_spec)
                && before
        }
        Some("remove") => only(e, &["kind", "id"]) && id(),
        Some("move") => {
            only(e, &["kind", "id", "before"]) && id() && before && e.get("before") != e.get("id")
        }
        Some("by") => {
            only(e, &["kind", "id", "by"])
                && id()
                && (e.get("by") == Some(&Value::Null) || text(e.get("by"), NAME_MAX))
        }
        Some("skip") => only(e, &["kind", "id", "why"]) && id() && text(e.get("why"), REASON_MAX),
        Some("wait") => {
            only(e, &["kind", "id", "reason", "ms"])
                && id()
                && text(e.get("reason"), REASON_MAX)
                && span(e.get("ms"))
        }
        Some("hold") => {
            only(e, &["kind", "id", "reason"]) && id() && text(e.get("reason"), REASON_MAX)
        }
        Some("unhold") => only(e, &["kind", "id"]) && id(),
        Some("run") => {
            only(e, &["kind", "id", "run", "expected"])
                && id()
                && e.get("run").is_some_and(well_formed_run_id)
                && (e.get("expected").is_none() || span(e.get("expected")))
        }
        _ => false,
    }
}

/// A well-formed step edit as its typed shape. Call after `well_formed_step_edit`.
pub fn read_step_edit(x: &Value) -> Option<StepEdit> {
    if !well_formed_step_edit(x) {
        return None;
    }
    let e = record(x)?;
    let s = |k: &str| e.get(k).and_then(Value::as_str).map(String::from);
    let id = || s("id").unwrap_or_default();
    Some(match e.get("kind")?.as_str()? {
        "add" => StepEdit::Add {
            step: serde_json::from_value(e.get("step")?.clone()).ok()?,
            before: s("before"),
        },
        "remove" => StepEdit::Remove { id: id() },
        "move" => StepEdit::Move {
            id: id(),
            before: s("before"),
        },
        "by" => StepEdit::By {
            id: id(),
            by: s("by"),
        },
        "skip" => StepEdit::Skip {
            id: id(),
            why: s("why")?,
        },
        "wait" => StepEdit::Wait {
            id: id(),
            reason: s("reason")?,
            ms: safe_integer(e.get("ms"))?,
        },
        "hold" => StepEdit::Hold {
            id: id(),
            reason: s("reason")?,
        },
        "unhold" => StepEdit::Unhold { id: id() },
        "run" => StepEdit::Run {
            id: id(),
            run: s("run")?,
            expected: safe_integer(e.get("expected")),
        },
        _ => return None,
    })
}

/// `^https:\/\/[^\s]+$`
fn is_https_link(s: &str) -> bool {
    s.strip_prefix("https://")
        .is_some_and(|rest| !rest.is_empty() && !rest.chars().any(js::is_space))
}

/// Whether a `step.landed` event's fields read: a step id, and an artifact or a link and note.
pub fn well_formed_step_landed(e: &Map<String, Value>) -> bool {
    if !e.get("step").is_some_and(well_formed_step_id) {
        return false;
    }
    if let Some(a) = e.get("artifact") {
        return e.get("link").is_none() && e.get("note").is_none() && well_formed_artifact(a);
    }
    let link = match e.get("link") {
        None => true,
        Some(Value::String(l)) => js::len(l) <= 500 && is_https_link(l),
        Some(_) => false,
    };
    link && (e.get("note").is_none() || text(e.get("note"), 500))
}

fn merge() -> StepSpec {
    StepSpec {
        words: "merge".into(),
        by: None,
        detector: Some(StepDetector::PrMerged),
        wait: None,
        run: None,
    }
}

fn words(w: impl Into<String>) -> StepSpec {
    StepSpec {
        words: w.into(),
        by: None,
        detector: None,
        wait: None,
        run: None,
    }
}

/// The steps a task's `then` (how it lands) stands for.
pub fn steps_of_then(then: &str) -> Vec<StepSpec> {
    if then == "merge" {
        return vec![merge()];
    }
    if then == "release:tag" {
        return vec![merge(), words("release")];
    }
    if let Some(what) = then.strip_prefix("release:npm:") {
        return vec![merge(), words(format!("publish {what}"))];
    }
    if then == "run" {
        return vec![words("run")];
    }
    vec![]
}

/// Whether the steps a task got from its `then` differ from what `then` says now.
pub fn then_changed(steps: Option<&[LandingStep]>, then: &str) -> bool {
    let have: Vec<&str> = steps
        .unwrap_or(&[])
        .iter()
        .filter(|s| s.from == Some(StepFrom::Then))
        .map(|s| s.words.as_str())
        .collect();
    let want = steps_of_then(then);
    have.len() != want.len() || have.iter().zip(&want).any(|(h, w)| *h != w.words)
}

/// The index of the first step still open (`currentStep`, for callers that change it).
pub fn current_step_index(steps: Option<&[LandingStep]>) -> Option<usize> {
    steps?
        .iter()
        .position(|s| matches!(s.progress, StepProgress::Open { .. }))
}

/// The first step still open.
pub fn current_step(steps: Option<&[LandingStep]>) -> Option<&LandingStep> {
    steps?
        .iter()
        .find(|s| matches!(s.progress, StepProgress::Open { .. }))
}

pub fn step_by_id<'a>(steps: Option<&'a [LandingStep]>, id: &str) -> Option<&'a LandingStep> {
    steps?.iter().find(|s| s.id == id)
}

/// New steps for `specs`, numbered on from the task's count (which this moves on).
pub fn mint_steps(step_count: &mut Option<i64>, specs: &[StepSpec]) -> Vec<LandingStep> {
    specs
        .iter()
        .map(|spec| {
            let n = step_count.unwrap_or(0) + 1;
            *step_count = Some(n);
            LandingStep {
                id: format!("s{n}"),
                words: spec.words.clone(),
                by: spec.by.clone(),
                detector: spec.detector.clone(),
                // TS spreads the spec, so a spec that carries `until` or `due` keeps it.
                wait: spec.wait.as_ref().map(|w| StepWait::Timed {
                    reason: w.reason.clone(),
                    ms: w.ms,
                    until: w.until,
                }),
                run: spec.run.as_ref().map(|r| StepRun {
                    id: r.id.clone(),
                    expected: r.expected,
                    due: r.due,
                }),
                hold: None,
                from: None,
                progress: StepProgress::Open { seen: None },
            }
        })
        .collect()
}

/// Starts a step's clocks: its timed wait and its run's deadline, from `at`.
pub fn arm(step: &mut LandingStep, at: i64) {
    if let Some(StepWait::Timed { ms, until, .. }) = &mut step.wait {
        if until.is_none() {
            *until = Some(at + *ms);
        }
    }
    if let Some(run) = &mut step.run {
        if run.due.is_none() {
            run.due = Some(at + run.expected);
        }
    }
}

/// What can be seen of a step's run.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RunSight {
    #[default]
    Blind,
    Unseen,
    Running,
    Failed,
    Succeeded,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MoveWhy {
    RunFailed,
    RunCantBeSeen,
    RunOverran,
}

impl MoveWhy {
    pub fn as_str(self) -> &'static str {
        match self {
            MoveWhy::RunFailed => "run failed",
            MoveWhy::RunCantBeSeen => "run can't be seen",
            MoveWhy::RunOverran => "run overran",
        }
    }
}

/// Who or what a step waits on now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StepMove {
    Member { name: String, why: Option<MoveWhy> },
    Run { behind: String, due: i64 },
    Waiting { until: i64, reason: String },
    Held { by: String, reason: String },
    Nobody,
}

/// Who or what a step waits on now. (TS default for `run`: "blind".)
pub fn step_move(step: &LandingStep, lander: Option<&str>, now: i64, run: RunSight) -> StepMove {
    if let Some(StepWait::Hold { by, reason, .. }) = &step.wait {
        return StepMove::Held {
            by: by.clone(),
            reason: reason.clone(),
        };
    }
    if let Some(StepWait::Timed {
        until: Some(until),
        reason,
        ..
    }) = &step.wait
    {
        if now < *until {
            return StepMove::Waiting {
                until: *until,
                reason: reason.clone(),
            };
        }
    }
    let by = step.by.as_deref().filter(|b| !b.is_empty());
    if let (Some(r), Some(by)) = (&step.run, by) {
        let member = |why| StepMove::Member {
            name: by.to_string(),
            why: Some(why),
        };
        if run == RunSight::Failed {
            return member(MoveWhy::RunFailed);
        }
        if run == RunSight::Blind || r.id.is_none() {
            return member(MoveWhy::RunCantBeSeen);
        }
        if let Some(due) = r.due {
            if now >= due {
                return member(MoveWhy::RunOverran);
            }
            return StepMove::Run {
                behind: by.to_string(),
                due,
            };
        }
    }
    // `step.by ?? lander`: an empty `by` stays, and reads as nobody.
    match step.by.as_deref().or(lander) {
        Some(name) if !name.is_empty() => StepMove::Member {
            name: name.to_string(),
            why: None,
        },
        _ => StepMove::Nobody,
    }
}

/// `s2 “release”`, or just the id for a step with no words.
pub fn step_text(id: &str, words: &str) -> String {
    if words.is_empty() {
        id.to_string()
    } else {
        format!("{id} “{words}”")
    }
}

fn text_of(step: &LandingStep) -> String {
    step_text(&step.id, &step.words)
}

/// Why a `step.landed` for step `id` of task `task_id` can't end it, or None when it can.
pub fn landed_step_refusal(
    task_id: i64,
    steps: Option<&[LandingStep]>,
    id: &str,
) -> Option<String> {
    let step = step_by_id(steps, id);
    let current = current_step(steps);
    let now = match current {
        Some(c) => format!("its current step is {}", text_of(c)),
        None => "it has no step left".to_string(),
    };
    let Some(step) = step else {
        return Some(format!("T{task_id} has no step {id}: {now}"));
    };
    if matches!(step.progress, StepProgress::Ended { .. }) {
        return None;
    }
    if let Some((reason, by, _)) = hold_of(step) {
        return Some(held_text(task_id, step, by, reason));
    }
    if current.is_some_and(|c| std::ptr::eq(c, step)) {
        return None;
    }
    Some(format!(
        "step {} of T{task_id} isn't the current one: {now}. A retry resends the step id it first carried; to end another step, name that one with --step",
        text_of(step)
    ))
}

fn held_text(task_id: i64, step: &LandingStep, by: &str, reason: &str) -> String {
    format!(
        "step {} of T{task_id} is held by {by}: {reason}",
        text_of(step)
    )
}

const UNIT_M: i64 = 60_000;
const UNIT_H: i64 = 3_600_000;
const UNIT_D: i64 = 86_400_000;

/// A span as typed: `90m`, `6h`, `2d` (`^(\d{1,4})(m|h|d)$`), within a year and a day.
pub fn parse_span(said: &str) -> Option<i64> {
    let t = js::trim(said);
    let (last, _) = t.char_indices().last()?;
    let (num, unit) = t.split_at(last);
    if num.is_empty() || num.len() > 4 || !num.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let unit = match unit {
        "m" => UNIT_M,
        "h" => UNIT_H,
        "d" => UNIT_D,
        _ => return None,
    };
    let ms = num.parse::<i64>().ok()? * unit;
    span_of(ms).then_some(ms)
}

/// A span as short text: `2d`, `6h`, `90m`.
pub fn span_text(ms: i64) -> String {
    span_text_of(ms as f64)
}

/// `spanText(ms)` over any JavaScript number (an event's raw `ms` may be fractional or NaN).
pub fn span_text_of(ms: f64) -> String {
    use crate::format::{js_round, num_text};
    let d = UNIT_D as f64;
    let h = UNIT_H as f64;
    let m = UNIT_M as f64;
    if ms % d == 0.0 {
        return format!("{}d", num_text(ms / d));
    }
    if ms % h == 0.0 {
        return format!("{}h", num_text(ms / h));
    }
    if ms >= 2.0 * d {
        return format!("{}d", num_text(js_round(ms / d)));
    }
    if ms >= 2.0 * h {
        return format!("{}h", num_text(js_round(ms / h)));
    }
    format!("{}m", num_text(js_round(ms / m).max(1.0)))
}

#[cfg(test)]
mod tests {
    //! Ported from test/landing-steps.test.ts (the pure parts), and written from steps.ts.
    use super::*;
    use serde_json::json;

    fn step(v: Value) -> LandingStep {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn then_stands_for_its_steps() {
        let w =
            |t: &str| -> Vec<String> { steps_of_then(t).into_iter().map(|s| s.words).collect() };
        assert_eq!(w("merge"), ["merge"]);
        assert_eq!(w("release:tag"), ["merge", "release"]);
        assert_eq!(
            w("release:npm:@kiwi/cli@^1.2.0"),
            ["merge", "publish @kiwi/cli@^1.2.0"]
        );
        assert_eq!(w("run"), ["run"]);
        assert!(w("none").is_empty());
        assert_eq!(
            steps_of_then("merge")[0].detector,
            Some(StepDetector::PrMerged)
        );
    }

    #[test]
    fn minted_steps_number_on_and_arm_their_clocks() {
        let mut count = Some(2);
        let specs: Vec<StepSpec> = serde_json::from_value(json!([
            {"words": "soak", "wait": {"reason": "soak in hml", "ms": 600}},
            {"words": "deploy", "by": "jow", "run": {"id": "d-1", "expected": 100}},
        ]))
        .unwrap();
        let mut steps = mint_steps(&mut count, &specs);
        assert_eq!(count, Some(4));
        assert_eq!(steps[0].id, "s3");
        assert_eq!(steps[1].id, "s4");
        for s in &mut steps {
            arm(s, 1000);
        }
        assert_eq!(timed_of(&steps[0]), Some(("soak in hml", 600, Some(1600))));
        assert_eq!(steps[1].run.as_ref().unwrap().due, Some(1100));
        assert_eq!(
            step_move(&steps[0], Some("ann"), 1500, RunSight::Blind),
            StepMove::Waiting {
                until: 1600,
                reason: "soak in hml".into()
            }
        );
        assert_eq!(
            step_move(&steps[0], Some("ann"), 1600, RunSight::Blind),
            StepMove::Member {
                name: "ann".into(),
                why: None
            }
        );
        let jow = |why| StepMove::Member {
            name: "jow".into(),
            why,
        };
        assert_eq!(
            step_move(&steps[1], Some("ann"), 1050, RunSight::Blind),
            jow(Some(MoveWhy::RunCantBeSeen))
        );
        assert_eq!(
            step_move(&steps[1], Some("ann"), 1050, RunSight::Failed),
            jow(Some(MoveWhy::RunFailed))
        );
        assert_eq!(
            step_move(&steps[1], Some("ann"), 1100, RunSight::Running),
            jow(Some(MoveWhy::RunOverran))
        );
        assert_eq!(
            step_move(&steps[1], Some("ann"), 1050, RunSight::Running),
            StepMove::Run {
                behind: "jow".into(),
                due: 1100
            }
        );
        assert_eq!(
            step_move(&steps[0], None, 2000, RunSight::Blind),
            StepMove::Nobody
        );
        assert!(then_changed(Some(&steps), "merge"));
        assert!(!then_changed(Some(&steps), "none"));
    }

    #[test]
    fn a_landed_step_must_be_the_current_one_and_not_held() {
        let steps = vec![
            step(
                json!({"id": "s1", "words": "merge", "progress": {"kind": "ended", "end": {"how": "landed", "by": "a", "seq": 1, "ts": 1}}}),
            ),
            step(json!({"id": "s2", "words": "release", "progress": {"kind": "open"}})),
            step(
                json!({"id": "s3", "words": "", "wait": {"kind": "hold", "reason": "not yet", "by": "jow", "seq": 4}, "progress": {"kind": "open"}}),
            ),
        ];
        let s = Some(steps.as_slice());
        assert_eq!(landed_step_refusal(7, s, "s1"), None);
        assert_eq!(landed_step_refusal(7, s, "s2"), None);
        assert_eq!(
            landed_step_refusal(7, s, "s9").as_deref(),
            Some("T7 has no step s9: its current step is s2 “release”")
        );
        assert_eq!(
            landed_step_refusal(7, s, "s3").as_deref(),
            Some("step s3 of T7 is held by jow: not yet")
        );
        let later = vec![
            steps[0].clone(),
            steps[1].clone(),
            step(json!({"id": "s4", "words": "x", "progress": {"kind": "open"}})),
        ];
        assert!(
            landed_step_refusal(7, Some(&later), "s4")
                .unwrap()
                .starts_with(
                    "step s4 “x” of T7 isn't the current one: its current step is s2 “release”."
                )
        );
        assert_eq!(
            landed_step_refusal(7, Some(&steps[..1]), "s2").as_deref(),
            Some("T7 has no step s2: it has no step left")
        );
        assert_eq!(
            step_move(&steps[2], Some("ann"), 0, RunSight::Blind),
            StepMove::Held {
                by: "jow".into(),
                reason: "not yet".into()
            }
        );
        assert!(hold_of(&steps[2]).is_some());
        assert_eq!(current_step(s).map(|s| s.id.as_str()), Some("s2"));
        assert_eq!(step_by_id(s, "s3").map(|s| s.id.as_str()), Some("s3"));
    }

    #[test]
    fn spans_read_and_print() {
        assert_eq!(parse_span(" 90m "), Some(90 * UNIT_M));
        assert_eq!(parse_span("2d"), Some(2 * UNIT_D));
        assert_eq!(parse_span("0m"), None);
        assert_eq!(parse_span("367d"), None);
        assert_eq!(parse_span("12345m"), None);
        assert_eq!(parse_span("h"), None);
        assert_eq!(parse_span(""), None);
        assert_eq!(span_text(2 * UNIT_D), "2d");
        assert_eq!(span_text(6 * UNIT_H), "6h");
        assert_eq!(span_text(90 * UNIT_M), "90m");
        assert_eq!(span_text(2 * UNIT_D + UNIT_D / 2), "60h");
        assert_eq!(span_text(2 * UNIT_D + UNIT_D / 2 + UNIT_M), "3d");
        assert_eq!(span_text(2 * UNIT_H + UNIT_H / 2), "3h");
        assert_eq!(span_text(UNIT_H + UNIT_H / 2), "90m");
        assert_eq!(span_text(2 * UNIT_H + UNIT_H / 2 - 1), "2h");
        assert_eq!(span_text(1), "1m");
    }

    #[test]
    fn step_shapes_are_checked_field_by_field() {
        assert!(well_formed_step_spec(
            &json!({"words": "merge", "detector": {"kind": "pr-merged"}})
        ));
        assert!(!well_formed_step_spec(&json!({"words": "a\nb"})));
        assert!(!well_formed_step_spec(
            &json!({"words": "run", "run": {"expected": 5}})
        ));
        assert!(well_formed_step_spec(
            &json!({"words": "run", "by": "jow", "run": {"expected": 5, "id": "x"}})
        ));
        assert!(!well_formed_step_spec(&json!({"words": "x", "extra": 1})));
        assert!(well_formed_step_specs(&json!([{"words": "x"}])));
        assert!(!well_formed_step_specs(&json!([])));
        assert!(well_formed_step_edit(
            &json!({"kind": "move", "id": "s1", "before": "s2"})
        ));
        assert!(!well_formed_step_edit(
            &json!({"kind": "move", "id": "s1", "before": "s1"})
        ));
        assert!(well_formed_step_edit(
            &json!({"kind": "by", "id": "s1", "by": null})
        ));
        assert!(!well_formed_step_edit(&json!({"kind": "by", "id": "s1"})));
        assert!(!well_formed_step_edit(
            &json!({"kind": "remove", "id": "s0"})
        ));
        assert_eq!(
            read_step_edit(&json!({"kind": "wait", "id": "s1", "reason": "soak", "ms": 60000})),
            Some(StepEdit::Wait {
                id: "s1".into(),
                reason: "soak".into(),
                ms: 60000
            })
        );
        let landed = |v: Value| well_formed_step_landed(v.as_object().unwrap());
        assert!(landed(
            json!({"step": "s1", "link": "https://x.y/z", "note": "ok"})
        ));
        assert!(!landed(json!({"step": "s1", "link": "http://x.y/z"})));
        assert!(!landed(json!({"step": "s1", "link": "https://x y"})));
        assert!(!landed(
            json!({"step": "s1", "artifact": {"kind": "run", "id": "x"}, "note": "n"})
        ));
        assert!(landed(
            json!({"step": "s1", "artifact": {"kind": "run", "id": "x"}})
        ));
        assert_eq!(
            wait_from_older(&json!({"reason": "r", "ms": 5})),
            Some(StepWait::Timed {
                reason: "r".into(),
                ms: 5,
                until: None
            })
        );
        assert_eq!(
            wait_from_older(&json!({"kind": "hold", "reason": "r", "by": "a", "seq": 3})),
            Some(StepWait::Hold {
                reason: "r".into(),
                by: "a".into(),
                seq: 3
            })
        );
        assert_eq!(
            wait_from_older(&json!({"kind": "hold", "reason": "r"})),
            None
        );
        assert_eq!(
            wait_from_older(&json!({"kind": "other", "reason": "r", "ms": 5})),
            None
        );
    }
}
