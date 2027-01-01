//! Port of packages/core/src/base-wire.ts: a fold base as it is stored (in a sealed
//! snapshot and in the daemon's cache), and the checks on one read back.
//!
//! On the wire, `trust`, `threadOf`, `roomOf`, `placeOf` and `oldSent` are columns of
//! deltas, and a GitHub check run drops the job link and lone attempt the fold can rebuild.
//! Both directions work on the JSON, exactly as TypeScript spreads it; `from_wire` then
//! reads the result as a `FoldBase`. Where TypeScript would throw on a malformed column or
//! check (and its callers read that as no base), these give None; on input TypeScript
//! wouldn't throw on but that doesn't read as a `FoldBase` (a step that isn't a whole
//! number, say), they give None too.

use serde_json::{Map, Value};

use crate::checks::safe_integer;
use crate::js;
use crate::state::duty_notes::DUTY_SAID_MAX;
use crate::state::older_edits::edits_end_by;
use crate::state::types::FoldBase;
use crate::steps::well_formed_step_specs;
use crate::wire::{EVENT_OPS_VERSION, truthy};

pub const BASE_WIRE_VERSION: i64 = 8;

/// The lists every base carries (`LISTS`).
const LISTS: [&str; 17] = [
    "members",
    "scopesByKey",
    "scopeSets",
    "roleSets",
    "tasks",
    "facts",
    "leases",
    "reactions",
    "reactSeqs",
    "chatBy",
    "edits",
    "deleted",
    "rejected",
    "asks",
    "answered",
    "threadPeople",
    "rooms",
];

/// `readableWire`: a base this build reads (this wire version or the one before).
pub fn readable_wire(v: &Value) -> bool {
    matches!(v.as_f64(), Some(f) if f == 7.0 || f == BASE_WIRE_VERSION as f64)
}

/// `outgrown`: a base that skipped events this build now knows.
pub fn outgrown(base: &FoldBase) -> bool {
    base.skipped == Some(true) && base.folded.unwrap_or(0) < EVENT_OPS_VERSION
}

/// `String(x)` for a JSON value.
pub(crate) fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => match (n.as_i64(), n.as_u64(), n.as_f64()) {
            (Some(i), _, _) => i.to_string(),
            (_, Some(u), _) => u.to_string(),
            // Whole numbers under 1e21 write as JavaScript writes them; others may differ
            // in form (JavaScript switches to exponents), which no base carries.
            (_, _, Some(f)) => format!("{f}"),
            _ => String::new(),
        },
        Value::Array(a) => a
            .iter()
            .map(|x| match x {
                Value::Null => String::new(),
                x => js_string(x),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `a === b` for JSON values (absent is `undefined`); objects and arrays are never equal.
fn strict_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::Bool(x)), Some(Value::Bool(y))) => x == y,
        (Some(Value::Number(x)), Some(Value::Number(y))) => x.as_f64() == y.as_f64(),
        (Some(Value::String(x)), Some(Value::String(y))) => x == y,
        _ => false,
    }
}

/// `JOB_URL`: `^https://github\.com/([^/]+/[^/]+)/actions/runs/(\d+)/job/(\d+)$`, as
/// (repo, workflow run, job).
fn job_url(url: &str) -> Option<(&str, &str, &str)> {
    let rest = url.strip_prefix("https://github.com/")?;
    let parts: Vec<&str> = rest.split('/').collect();
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    match parts.as_slice() {
        [owner, repo, "actions", "runs", wf, "job", job]
            if !owner.is_empty() && !repo.is_empty() && digits(wf) && digits(job) =>
        {
            let repo_len = owner.len() + 1 + repo.len();
            Some((&rest[..repo_len], wf, job))
        }
        _ => None,
    }
}

/// `String(Number(s)) === s` for a run of digits: the number it reads as, if it writes back
/// the same.
fn exact_number(s: &str) -> Option<Value> {
    let f: f64 = s.parse().ok()?;
    if f >= 1e21 || format!("{f}") != s {
        return None;
    }
    Some(match s.parse::<u64>() {
        Ok(u) => Value::from(u),
        Err(_) => Value::from(f),
    })
}

fn job_link(repo: &str, wf: &Value, job: &Value) -> String {
    format!(
        "https://github.com/{repo}/actions/runs/{}/job/{}",
        js_string(wf),
        js_string(job)
    )
}

/// `onlyAttempt`: the check's lone attempt, when the check itself says all of it.
fn only_attempt(c: &Map<String, Value>) -> Option<&Map<String, Value>> {
    let a = match c.get("attempts").and_then(Value::as_array) {
        Some(list) if list.len() == 1 => list[0].as_object()?,
        _ => return None,
    };
    let one = Value::from(1);
    let attempt = match c.get("attempt") {
        None | Some(Value::Null) => Some(&one),
        x => x,
    };
    if c.get("run").is_none()
        || !strict_eq(a.get("run"), c.get("run"))
        || !strict_eq(a.get("attempt"), attempt)
        || !strict_eq(a.get("conclusion"), c.get("conclusion"))
        || !strict_eq(a.get("completed"), c.get("completedAt"))
    {
        return None;
    }
    a.keys()
        .all(|k| {
            matches!(
                k.as_str(),
                "run" | "attempt" | "started" | "conclusion" | "completed"
            )
        })
        .then_some(a)
}

/// `checkToWire`.
fn check_to_wire(repo: &str, check: &Map<String, Value>) -> Value {
    let mut c = check.clone();
    let url = c.shift_remove("url");
    let attempts = c.shift_remove("attempts");
    let m = url.as_ref().and_then(Value::as_str).and_then(job_url);
    let wf = m.and_then(|(r, wf, job)| {
        let run = c.get("run")?;
        if r != repo || job != js_string(run) {
            return None;
        }
        exact_number(wf)
    });
    match (wf, url) {
        (Some(wf), _) => {
            c.insert("wf".into(), wf);
        }
        (None, Some(url)) => {
            c.insert("url".into(), url);
        }
        (None, None) => {}
    }
    match only_attempt(check) {
        Some(one) => {
            let mut once = Map::new();
            if let Some(s) = one.get("started") {
                once.insert("started".into(), s.clone());
            }
            c.insert("once".into(), Value::Object(once));
        }
        None => {
            if let Some(a) = attempts.filter(|a| truthy(Some(a))) {
                c.insert("attempts".into(), a);
            }
        }
    }
    Value::Object(c)
}

/// `checkFromWire`.
fn check_from_wire(repo: &str, wire: &Value) -> Option<Value> {
    let mut c = wire.as_object()?.clone();
    let wf = c.shift_remove("wf");
    let once = c.shift_remove("once");
    let run = c.get("run").cloned();
    if let (Some(wf), Some(run)) = (&wf, &run) {
        c.insert("url".into(), Value::String(job_link(repo, wf, run)));
    }
    if let (Some(once), Some(run)) = (once.filter(|o| truthy(Some(o))), run) {
        let mut a = Map::new();
        a.insert("run".into(), run);
        let attempt = match c.get("attempt") {
            None | Some(Value::Null) => Value::from(1),
            Some(x) => x.clone(),
        };
        a.insert("attempt".into(), attempt);
        if let Some(s) = once.get("started") {
            a.insert("started".into(), s.clone());
        }
        if let Some(x) = c.get("conclusion") {
            a.insert("conclusion".into(), x.clone());
        }
        if let Some(x) = c.get("completedAt") {
            a.insert("completed".into(), x.clone());
        }
        c.insert("attempts".into(), Value::Array(vec![Value::Object(a)]));
    }
    Some(Value::Object(c))
}

/// `repoOfSha`: "o/r" from "o/r@sha" (`slice(0, lastIndexOf("@"))`, so a key with no `@`
/// loses its last character).
fn repo_of_sha(key: &str) -> &str {
    match key.rfind('@') {
        Some(i) => &key[..i],
        None => key.char_indices().last().map_or("", |(i, _)| &key[..i]),
    }
}

/// `githubToWire` / `githubFromWire`: each check run under its `repo@sha` key.
fn github_checks(g: &Value, each: impl Fn(&str, &Value) -> Option<Value>) -> Option<Value> {
    let mut g = g.as_object()?.clone();
    let checks = g
        .get("checks")?
        .as_array()?
        .iter()
        .map(|entry| {
            let e = entry.as_array()?;
            let key = e.first()?.as_str()?;
            let repo = repo_of_sha(key);
            let runs = e
                .get(1)?
                .as_array()?
                .iter()
                .map(|c| each(repo, c))
                .collect::<Option<Vec<_>>>()?;
            Some(Value::Array(vec![
                Value::String(key.into()),
                Value::Array(runs),
            ]))
        })
        .collect::<Option<Vec<_>>>()?;
    g.insert("checks".into(), Value::Array(checks));
    Some(Value::Object(g))
}

/// `column`: `[k, v]` pairs as the steps between keys and the values.
fn column(pairs: &[(i64, Value)]) -> Value {
    let mut last = 0;
    let d: Vec<Value> = pairs
        .iter()
        .map(|(k, _)| {
            let step = k - last;
            last = *k;
            Value::from(step)
        })
        .collect();
    let v: Vec<Value> = pairs.iter().map(|(_, v)| v.clone()).collect();
    let mut c = Map::new();
    c.insert("d".into(), Value::Array(d));
    c.insert("v".into(), Value::Array(v));
    Value::Object(c)
}

/// `pairs`: a column back as `[k, v]` pairs.
fn pairs(c: Option<&Value>) -> Option<Vec<(i64, Value)>> {
    let c = c?;
    let d = c.get("d")?.as_array()?;
    let v = c.get("v")?.as_array()?;
    if d.len() != v.len() {
        return None;
    }
    let mut last: i64 = 0;
    d.iter()
        .zip(v)
        .map(|(step, v)| {
            last = last.checked_add(step.as_i64()?)?;
            Some((last, v.clone()))
        })
        .collect()
}

/// JSON `[k, v]` pairs as they are.
fn read_pairs(v: Option<&Value>) -> Option<Vec<(i64, Value)>> {
    v?.as_array()?
        .iter()
        .map(|p| {
            let p = p.as_array()?;
            Some((p.first()?.as_i64()?, p.get(1)?.clone()))
        })
        .collect()
}

fn write_pairs(pairs: Vec<(i64, Value)>) -> Value {
    Value::Array(
        pairs
            .into_iter()
            .map(|(k, v)| Value::Array(vec![Value::from(k), v]))
            .collect(),
    )
}

fn head_to_wire(head: &mut Value) {
    let Some(h) = head.as_object_mut() else {
        return;
    };
    if h.contains_key("words") && h.contains_key("at") {
        return;
    }
    h.entry("words").or_insert_with(|| Value::from(""));
    h.entry("at").or_insert_with(|| Value::from(0));
    h.insert("lost".into(), Value::Bool(true));
}

fn head_from_wire(head: &mut Value) {
    let Some(h) = head.as_object_mut() else {
        return;
    };
    if !truthy(h.shift_remove("lost").as_ref()) {
        return;
    }
    h.shift_remove("at");
    if h.get("words").and_then(Value::as_str) == Some("") {
        h.shift_remove("words");
    }
}

/// `toWire`: the base as it is stored.
pub fn to_wire(base: &FoldBase) -> Value {
    let Ok(Value::Object(mut b)) = serde_json::to_value(base) else {
        unreachable!("a FoldBase writes as an object")
    };
    let old_sent = b.shift_remove("oldSent");
    let github = b.shift_remove("github");
    if let Some(g) = github {
        let wire = github_checks(&g, |repo, c| Some(check_to_wire(repo, c.as_object()?)));
        b.insert("github".into(), wire.unwrap_or(g));
    }
    if let Some(Value::Array(heads)) = b.get_mut("askHeads") {
        heads.iter_mut().for_each(head_to_wire);
    }
    let col = |b: &Map<String, Value>, k: &str| column(&read_pairs(b.get(k)).unwrap_or_default());
    let trust = col(&b, "trust");
    b.insert("trust".into(), trust);
    let thread_of: Vec<(i64, Value)> = read_pairs(b.get("threadOf"))
        .unwrap_or_default()
        .into_iter()
        .map(|(seq, root)| (seq, Value::from(seq - root.as_i64().unwrap_or(0))))
        .collect();
    b.insert("threadOf".into(), column(&thread_of));
    let room_of = col(&b, "roomOf");
    b.insert("roomOf".into(), room_of);
    let place_of = col(&b, "placeOf");
    b.insert("placeOf".into(), place_of);
    if let Some(o) = old_sent {
        b.insert(
            "oldSent".into(),
            column(&read_pairs(Some(&o)).unwrap_or_default()),
        );
    }
    Value::Object(b)
}

/// `fromWire` as JSON: the base in the shape the fold keeps, or None where TypeScript
/// throws (a column whose lengths don't match, a check that isn't one).
pub fn from_wire_json(wire: &Value) -> Option<Value> {
    let mut w = wire.as_object()?.clone();
    let old_sent = w.shift_remove("oldSent");
    let github = w.shift_remove("github");
    if let Some(g) = github.filter(|g| truthy(Some(g))) {
        w.insert("github".into(), github_checks(&g, check_from_wire)?);
    }
    if let Some(Value::Array(heads)) = w.get_mut("askHeads") {
        heads.iter_mut().for_each(head_from_wire);
    }
    let trust = pairs(w.get("trust"))?;
    let thread_of = pairs(w.get("threadOf"))?
        .into_iter()
        .map(|(seq, back)| Some((seq, Value::from(seq.checked_sub(back.as_i64()?)?))))
        .collect::<Option<Vec<_>>>()?;
    let room_of = pairs(w.get("roomOf"))?;
    let place_of = pairs(w.get("placeOf"))?;
    w.insert("trust".into(), write_pairs(trust));
    w.insert("threadOf".into(), write_pairs(thread_of));
    w.insert("roomOf".into(), write_pairs(room_of));
    w.insert("placeOf".into(), write_pairs(place_of));
    if let Some(o) = old_sent.filter(|o| truthy(Some(o))) {
        w.insert("oldSent".into(), write_pairs(pairs(Some(&o))?));
    }
    Some(Value::Object(w))
}

/// `fromWire`: the base, if it reads as one.
pub fn from_wire(wire: &Value) -> Option<FoldBase> {
    serde_json::from_value(from_wire_json(wire)?).ok()
}

fn seq_ok(x: Option<&Value>) -> bool {
    safe_integer(x).is_some_and(|n| n >= 0)
}

fn name_ok(x: Option<&Value>) -> bool {
    x.and_then(Value::as_str)
        .is_some_and(|s| (1..=64).contains(&js::len(s)))
}

/// `typeof x === "object"` for a value that isn't null.
fn is_object(x: &Value) -> bool {
    matches!(x, Value::Object(_) | Value::Array(_))
}

fn is_number(x: Option<&Value>) -> bool {
    x.is_some_and(Value::is_number)
}

fn is_text(x: Option<&Value>) -> bool {
    x.is_some_and(Value::is_string)
}

fn is_bool(x: Option<&Value>) -> bool {
    x.is_some_and(Value::is_boolean)
}

fn well_formed_duty(x: Option<&Value>) -> bool {
    let d = match x {
        None | Some(Value::Null) => return true,
        Some(d) if !is_object(d) => return false,
        Some(d) => d,
    };
    name_ok(d.get("lead"))
        && seq_ok(d.get("since"))
        && name_ok(d.get("by"))
        && (d.get("at").is_none() || is_number(d.get("at")))
        && (d.get("pk").is_none()
            || d.get("pk")
                .and_then(Value::as_str)
                .is_some_and(|pk| !pk.is_empty()))
}

fn well_formed_checkpoint(x: Option<&Value>) -> bool {
    let c = match x {
        None | Some(Value::Null) => return true,
        Some(c) if !is_object(c) => return false,
        Some(c) => c,
    };
    c.get("text")
        .and_then(Value::as_str)
        .is_some_and(|t| !t.is_empty())
        && name_ok(c.get("by"))
        && seq_ok(c.get("seq"))
        && is_number(c.get("at"))
}

fn well_formed_duty_note(n: &Value) -> bool {
    if !is_object(n) || !seq_ok(n.get("seq")) {
        return false;
    }
    match n.get("kind").and_then(Value::as_str) {
        Some("answer") => {
            seq_ok(n.get("ask"))
                && name_ok(n.get("by"))
                && n.get("said")
                    .and_then(Value::as_str)
                    .is_some_and(|s| js::len(s) <= DUTY_SAID_MAX)
                && n.get("room").is_none_or(Value::is_string)
        }
        Some("hold") => {
            seq_ok(n.get("task"))
                && is_text(n.get("step"))
                && name_ok(n.get("by"))
                && is_text(n.get("reason"))
        }
        Some("unhold") => seq_ok(n.get("task")) && is_text(n.get("step")) && name_ok(n.get("by")),
        Some("closed") => seq_ok(n.get("task")) && is_text(n.get("title")),
        Some("ticked") => {
            seq_ok(n.get("ask")) && safe_integer(n.get("boxes")).is_some_and(|b| b > 0)
        }
        _ => false,
    }
}

fn well_formed_off_duty(x: Option<&Value>) -> bool {
    let o = match x {
        None | Some(Value::Null) => return true,
        Some(o) if !is_object(o) => return false,
        Some(o) => o,
    };
    let left_ok = o.get("left").and_then(Value::as_array).is_some_and(|l| {
        !l.is_empty()
            && l.iter().all(|e| {
                e.as_array()
                    .is_some_and(|e| e.len() == 2 && name_ok(e.first()) && seq_ok(e.get(1)))
            })
    });
    left_ok
        && o.get("notes")
            .and_then(Value::as_array)
            .is_some_and(|n| n.iter().all(well_formed_duty_note))
}

fn well_formed_standbys(x: Option<&Value>) -> bool {
    let Some(x) = x else { return true };
    x.as_array().is_some_and(|list| {
        list.iter().all(|e| {
            let Some(e) = e.as_array() else { return false };
            if e.len() != 2 || !name_ok(e.first()) {
                return false;
            }
            let s = &e[1];
            truthy(Some(s)) && is_object(s) && seq_ok(s.get("since")) && name_ok(s.get("by"))
        })
    })
}

fn well_formed_pairs(x: Option<&Value>, value: impl Fn(&Value) -> bool) -> bool {
    let Some(x) = x else { return true };
    x.as_array().is_some_and(|list| {
        list.iter().all(|e| {
            e.as_array().is_some_and(|e| {
                e.len() == 2
                    && seq_ok(e.first())
                    && truthy(Some(&e[1]))
                    && is_object(&e[1])
                    && value(&e[1])
            })
        })
    })
}

/// `answer` absent, or an object whose `by` and `seq` (and `to`, if `to` is asked) read.
fn answer_ok(a: Option<&Value>, to: bool) -> bool {
    let Some(a) = a else { return true };
    truthy(Some(a))
        && is_object(a)
        && name_ok(a.get("by"))
        && seq_ok(a.get("seq"))
        && (!to || name_ok(a.get("to")))
}

fn well_formed_lead_ask(a: &Value) -> bool {
    name_ok(a.get("sentTo"))
        && name_ok(a.get("from"))
        && is_bool(a.get("plain"))
        && answer_ok(a.get("answer"), false)
}

fn well_formed_lead_owned(o: &Value) -> bool {
    name_ok(o.get("author"))
        && o.get("to")
            .and_then(Value::as_array)
            .is_some_and(|to| !to.is_empty() && to.iter().all(|t| name_ok(Some(t))))
        && is_bool(o.get("esc"))
        && is_bool(o.get("plain"))
        && answer_ok(o.get("answer"), true)
}

/// `quietMinutes(ms / 60_000)`.
fn quiet_ms_ok(ms: &Value) -> bool {
    let Some(ms) = ms.as_f64() else { return false };
    let m = ms / 60_000.0;
    m.is_finite()
        && m.trunc() == m
        && m >= 1.0
        && m <= kiwi_proto::message::MAX_QUIET_MINUTES as f64
}

fn ends_by(packed: Option<&Value>, n: i64) -> bool {
    let Some(runs) = packed.and_then(|p| p.get("runs")).and_then(Value::as_array) else {
        return true;
    };
    let mut end = 0i64;
    runs.iter().enumerate().all(|(i, x)| {
        let part = i as i64 % 3;
        if part == 2 || !x.is_number() {
            return true;
        }
        let Some(x) = safe_integer(Some(x)) else {
            return false;
        };
        end = end.saturating_add((x - part).max(0));
        end <= n
    })
}

/// `wellFormedWire`: a stored base for log position `n`, in the shape this build reads.
pub fn well_formed_wire(x: &Value, n: i64) -> bool {
    let Some(b) = x.as_object() else { return false };
    let get = |k: &str| b.get(k);
    let absent_or = |k: &str, ok: &dyn Fn(&Value) -> bool| get(k).is_none_or(ok);
    let absent_null_or =
        |k: &str, ok: &dyn Fn(&Value) -> bool| get(k).is_none_or(|v| v.is_null() || ok(v));
    get("n").and_then(Value::as_f64) == Some(n as f64)
        && LISTS.iter().all(|k| get(k).is_some_and(Value::is_array))
        && ["authors", "askedBy", "olderAsks", "olderPlaces"]
            .iter()
            .all(|k| ends_by(get(k), n))
        && edits_end_by(get("olderEdits"), n)
        && get("lead").is_some_and(|l| l.is_null() || l.is_string())
        && get("charter").is_some_and(|c| c.is_null() || is_object(c))
        && absent_or("repos", &Value::is_array)
        && get("hold").is_some_and(|h| h.is_null() || is_object(h))
        && absent_or("voice", &Value::is_boolean)
        && absent_or("rules", &Value::is_number)
        && absent_null_or("githubWrite", &Value::is_number)
        && absent_null_or("branchPrefix", &Value::is_string)
        && absent_or("quietMs", &quiet_ms_ok)
        && absent_null_or("landing", &|l| {
            l.as_str().is_some_and(kiwi_proto::wire::is_landing)
        })
        && absent_null_or("landingSteps", &well_formed_step_specs)
        && well_formed_duty(get("duty"))
        && well_formed_checkpoint(get("checkpoint"))
        && well_formed_off_duty(get("offDuty"))
        && well_formed_standbys(get("standbys"))
        && absent_or("roomUnknown", &|x| {
            x.as_array().is_some_and(|l| {
                l.iter()
                    .all(|s| safe_integer(Some(s)).is_some_and(|s| s >= 0))
            })
        })
        && well_formed_pairs(get("leadAsks"), well_formed_lead_ask)
        && well_formed_pairs(get("leadOwned"), well_formed_lead_owned)
}

/// `baseFromWire`: a stored base (the daemon's cache), if it is well formed, reads, and
/// hasn't been outgrown by this build.
pub fn base_from_wire(x: &Value) -> Option<FoldBase> {
    let n = safe_integer(x.as_object()?.get("n")).filter(|n| *n >= 0)?;
    if !well_formed_wire(x, n) {
        return None;
    }
    from_wire(x).filter(|b| !outgrown(b))
}

#[cfg(test)]
mod tests {
    //! Ported from test/base-wire.test.ts ("the fold base on the wire"), over JSON checks.
    use super::*;
    use serde_json::json;

    const T0: i64 = 1_700_000_000_000;

    fn job(repo: &str, wf: i64, run: i64) -> String {
        format!("https://github.com/{repo}/actions/runs/{wf}/job/{run}")
    }

    fn plain() -> Value {
        json!({
            "name": "ci-ok", "at": T0 + 9, "status": "completed", "conclusion": "success",
            "url": job("o/r", 42, 4_242), "run": 4_242, "completedAt": T0 + 8,
            "attempts": [{"run": 4_242, "attempt": 1, "started": T0 + 1, "conclusion": "success", "completed": T0 + 8}],
        })
    }

    fn with(base: &Value, k: &str, v: Value) -> Value {
        let mut b = base.clone();
        b[k] = v;
        b
    }

    fn to(c: &Value) -> Value {
        check_to_wire("o/r", c.as_object().unwrap())
    }

    fn back(c: &Value) -> Value {
        check_from_wire("o/r", c).unwrap()
    }

    #[test]
    fn a_check_run_whose_link_and_only_attempt_the_fold_can_rebuild_is_stored_without_them_and_comes_back_whole()
     {
        let first = to(&plain());
        assert_eq!(
            first,
            json!({"name": "ci-ok", "at": T0 + 9, "status": "completed", "conclusion": "success", "run": 4_242, "completedAt": T0 + 8, "wf": 42, "once": {"started": T0 + 1}})
        );
        assert_eq!(back(&first), plain());
        let mut queued = plain();
        let q = queued.as_object_mut().unwrap();
        q.insert("name".into(), json!("queued"));
        q.insert("status".into(), json!("queued"));
        q.shift_remove("conclusion");
        q.shift_remove("completedAt");
        q.insert("attempts".into(), json!([{"run": 4_242, "attempt": 1}]));
        let second = to(&queued);
        assert_eq!(
            second,
            json!({"name": "queued", "at": T0 + 9, "status": "queued", "run": 4_242, "wf": 42, "once": {}})
        );
        assert_eq!(back(&second), queued);
    }

    #[test]
    fn a_link_or_attempts_the_fold_cant_rebuild_are_kept_as_they_were() {
        let p = plain();
        let odd = [
            with(&p, "url", json!(job("O/R", 42, 4_242))),
            with(&p, "url", json!(job("o/r", 42, 9_999))),
            with(&p, "url", json!("https://example.com/build/7")),
            with(
                &with(&p, "attempt", json!(2)),
                "attempts",
                json!([p["attempts"][0], {"run": 4_242, "attempt": 2, "started": T0 + 20}]),
            ),
            with(
                &p,
                "attempts",
                json!([{"run": 4_242, "attempt": 1, "conclusion": "failure", "completed": T0 + 5}]),
            ),
            json!({"name": "no run", "at": T0, "status": "in_progress", "url": "https://github.com/o/r/actions/runs/42"}),
        ];
        let once = json!({"started": T0 + 1});
        let want = [
            (Some(odd[0]["url"].clone()), None, None, Some(once.clone())),
            (Some(odd[1]["url"].clone()), None, None, Some(once.clone())),
            (Some(odd[2]["url"].clone()), None, None, Some(once)),
            (
                None,
                Some(json!(42)),
                Some(odd[3]["attempts"].clone()),
                None,
            ),
            (
                None,
                Some(json!(42)),
                Some(odd[4]["attempts"].clone()),
                None,
            ),
            (Some(odd[5]["url"].clone()), None, None, None),
        ];
        for (c, (url, wf, attempts, once)) in odd.iter().zip(want) {
            let w = to(c);
            let got = |k: &str| w.get(k).cloned();
            assert_eq!(
                (got("url"), got("wf"), got("attempts"), got("once")),
                (url, wf, attempts, once)
            );
            assert_eq!(back(&w), *c);
        }
    }

    #[test]
    fn a_base_kept_by_the_previous_wire_version_still_reads() {
        assert!(readable_wire(&json!(7)));
        assert!(readable_wire(&json!(BASE_WIRE_VERSION)));
        assert!(!readable_wire(&json!(6)));
        assert!(!readable_wire(&json!("8")));
        // A v7 base kept its checks whole: reading them as wire leaves them so.
        assert_eq!(back(&plain()), plain());
    }

    #[test]
    fn columns_are_steps_and_values_of_the_same_length() {
        let pairs_in = vec![(3, json!("a")), (7, json!("b")), (7, json!("c"))];
        let c = column(&pairs_in);
        assert_eq!(c, json!({"d": [3, 4, 0], "v": ["a", "b", "c"]}));
        assert_eq!(pairs(Some(&c)), Some(pairs_in));
        assert_eq!(pairs(Some(&json!({"d": [1], "v": []}))), None);
        assert_eq!(pairs(None), None);
        assert_eq!(repo_of_sha("o/r@abc"), "o/r");
        assert_eq!(repo_of_sha("o/r"), "o/");
    }
}
