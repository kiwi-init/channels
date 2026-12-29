//! Port of packages/core/src/flow.ts: the runner's rules (the owner's `flow` note) and its
//! plan: which unowned tasks to place on idle agents, which green pull requests to merge or
//! hold, and which stalled tasks to escalate.

use std::collections::HashSet;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

use crate::agent_states::{AgentDoing, agent_states, unplaced_tasks};
use crate::format::js_round;
use crate::js;
use crate::mover::{MoveFor, Mover, mover_of};
use crate::prs::checks_of;
use crate::routing::task_candidates;
use crate::stage::linked_pr;
use crate::state::github::rules_of as repo_rules;
use crate::state::tasks::task_id;
use crate::state::types::{
    ChannelState, GithubPr, MergeMethod, PrState, RoundResult, StepDetector, Task,
};
use crate::steps::current_step;
use crate::wire::TaskState;

const FLOW_NOTE: &str = "flow";
const MINUTE: f64 = 60_000.0;
const MAX_LIMIT: i64 = 10;

/// `FlowRules["mode"]`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FlowMode {
    Off,
    Dry,
    On,
}

/// `FlowRules`. `escalate_ms` is a JavaScript number: minutes the owner wrote (any number,
/// 5 or more) times 60 000, so it may carry a fraction.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowRules {
    pub mode: FlowMode,
    pub place: bool,
    pub limit: i64,
    pub land: bool,
    pub gates: Vec<String>,
    #[serde(serialize_with = "js_number", deserialize_with = "js_number_in")]
    pub escalate_ms: f64,
}

/// `DEFAULTS`.
impl Default for FlowRules {
    fn default() -> Self {
        FlowRules {
            mode: FlowMode::Off,
            place: false,
            limit: 1,
            land: false,
            gates: Vec::new(),
            escalate_ms: 60.0 * MINUTE,
        }
    }
}

/// A number written the way `JSON.stringify` writes it: whole numbers below 1e21 in full
/// without a fraction, infinities as `null`. From 1e21 on JavaScript writes `6e+24` where
/// this writes `6e24` (the same number; only the text differs).
fn js_number<S: Serializer>(x: &f64, s: S) -> Result<S::Ok, S::Error> {
    if x.is_finite() && x.fract() == 0.0 && x.abs() < 1e21 {
        // JavaScript writes the shortest digits that read back, then zeros:
        // 2^63 is 9223372036854776000, not 9223372036854775808.
        let sci = format!("{:e}", x.abs());
        let (mantissa, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
        let digits = mantissa.replace('.', "");
        // A whole number has at least as many places (exp + 1) as significant digits.
        let zeros = (exp.parse::<usize>().unwrap_or(0) + 1).saturating_sub(digits.len());
        let whole: u128 = format!("{digits}{}", "0".repeat(zeros))
            .parse()
            .unwrap_or(0);
        if *x < 0.0 {
            s.serialize_i128(-(whole as i128))
        } else {
            s.serialize_u128(whole)
        }
    } else if x.is_finite() {
        s.serialize_f64(*x)
    } else {
        s.serialize_none()
    }
}

fn js_number_in<'de, D: Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    Ok(Option::<f64>::deserialize(d)?.unwrap_or(f64::INFINITY))
}

/// `FlowAction`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum FlowAction {
    Place {
        task: i64,
        to: String,
        why: String,
    },
    Land {
        task: i64,
        repo: String,
        number: i64,
        head: String,
        method: MergeMethod,
        why: String,
    },
    Held {
        task: i64,
        repo: String,
        number: i64,
        why: String,
    },
    Escalate {
        task: i64,
        key: String,
        why: String,
    },
}

impl FlowAction {
    /// The `kind` field.
    pub fn kind(&self) -> &'static str {
        match self {
            FlowAction::Place { .. } => "place",
            FlowAction::Land { .. } => "land",
            FlowAction::Held { .. } => "held",
            FlowAction::Escalate { .. } => "escalate",
        }
    }

    /// The `task` field.
    pub fn task(&self) -> i64 {
        match self {
            FlowAction::Place { task, .. }
            | FlowAction::Land { task, .. }
            | FlowAction::Held { task, .. }
            | FlowAction::Escalate { task, .. } => *task,
        }
    }
}

/// `Parsed`: the rules and who set them (`""` for the defaults), or why the note is ignored.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Parsed {
    Rules { rules: FlowRules, by: String },
    Error { error: String },
}

/// `GATE_NAME`: `^[a-z0-9][a-z0-9._-]{0,39}$`.
fn gate_name(g: &str) -> bool {
    let b = g.as_bytes();
    !b.is_empty()
        && b.len() <= 40
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b[1..].iter().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'_' | b'-')
        })
}

/// `parseRules`: the owner's note read as rules, or why it can't be. JSON the parser here
/// refuses but JavaScript reads (a number past `f64`) is "isn't JSON" here.
pub fn parse_rules(text: &str) -> Result<FlowRules, String> {
    let Some(raw) = kiwi_proto::halves::parse(text) else {
        // Not JSON: the owner's note is read as rules only when it parses.
        return Err("the flow note isn't JSON".to_owned());
    };
    let Value::Object(r) = raw else {
        return Err("the flow note is a JSON object".to_owned());
    };
    let given = |k: &str| r.get(k).filter(|v| !v.is_null());
    let mode = match given("mode") {
        None => FlowMode::Off,
        Some(Value::String(s)) if s == "off" => FlowMode::Off,
        Some(Value::String(s)) if s == "dry" => FlowMode::Dry,
        Some(Value::String(s)) if s == "on" => FlowMode::On,
        Some(_) => return Err(r#"mode is "off", "dry" or "on""#.to_owned()),
    };
    let limit = match given("limit") {
        None => Some(1),
        Some(v) => v
            .as_f64()
            .filter(|n| n.fract() == 0.0 && *n >= 1.0 && *n <= MAX_LIMIT as f64)
            .map(|n| n as i64),
    };
    let Some(limit) = limit else {
        return Err(format!("limit is a whole number from 1 to {MAX_LIMIT}"));
    };
    let gates = match given("gates") {
        None => Some(Vec::new()),
        Some(Value::Array(gs)) => gs
            .iter()
            .map(|g| g.as_str().filter(|g| gate_name(g)).map(str::to_owned))
            .collect(),
        Some(_) => None,
    };
    let Some(gates) = gates else {
        return Err("gates is a list of gate names".to_owned());
    };
    let escalate = match given("escalate") {
        None => Some(60.0),
        Some(v) => v.as_f64().filter(|n| *n >= 5.0),
    };
    let Some(escalate) = escalate else {
        return Err("escalate is minutes, 5 or more".to_owned());
    };
    for k in ["place", "land"] {
        if r.get(k).is_some_and(|v| !v.is_boolean()) {
            return Err(format!("{k} is true or false"));
        }
    }
    Ok(FlowRules {
        mode,
        place: r.get("place") == Some(&Value::Bool(true)),
        limit,
        land: r.get("land") == Some(&Value::Bool(true)),
        gates,
        escalate_ms: escalate * MINUTE,
    })
}

/// `rulesOf`: the rules the owner's `flow` note sets, the defaults with no note, or why a
/// note is ignored.
pub fn rules_of(state: &ChannelState) -> Parsed {
    let Some(fact) = state.facts.get(FLOW_NOTE) else {
        return Parsed::Rules {
            rules: FlowRules::default(),
            by: String::new(),
        };
    };
    if !state.members.get(&fact.by).is_some_and(|m| m.owner) {
        return Parsed::Error {
            error: format!(
                "the flow note was set by {}, not the owner, so it's ignored",
                fact.by
            ),
        };
    }
    match parse_rules(&fact.value) {
        Ok(rules) => Parsed::Rules {
            rules,
            by: fact.by.clone(),
        },
        Err(error) => Parsed::Error { error },
    }
}

/// A gate note `GATE_NOTE` reads: `(name, passed, head)`.
/// `^gate (\S+) (passed|failed)(?: at ([0-9a-f]{40}))?(?=\s|$)`.
fn gate_note_of(text: &str) -> Option<(&str, bool, Option<&str>)> {
    let rest = text.strip_prefix("gate ")?;
    let end = rest.find(js::is_space).unwrap_or(rest.len());
    let (name, rest) = rest.split_at(end);
    if name.is_empty() {
        return None;
    }
    let rest = rest.strip_prefix(' ')?;
    let (passed, rest) = if let Some(r) = rest.strip_prefix("passed") {
        (true, r)
    } else {
        (false, rest.strip_prefix("failed")?)
    };
    let ends = |r: &str| r.chars().next().is_none_or(js::is_space);
    if let Some(r) = rest.strip_prefix(" at ") {
        let b = r.as_bytes();
        if b.len() >= 40
            && b[..40]
                .iter()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(c))
            && ends(&r[40..])
        {
            return Some((name, passed, Some(&r[..40])));
        }
    }
    ends(rest).then_some((name, passed, None))
}

/// `gateNote`: what `kiwi gate` notes on a task.
pub fn gate_note(name: &str, ok: bool, head: Option<&str>, rest: &str) -> String {
    let said = if ok { "passed" } else { "failed" };
    let at = match head {
        Some(h) if !h.is_empty() => format!(" at {h}"),
        _ => String::new(),
    };
    format!("gate {name} {said}{at}{rest}")
}

/// `gateHead`: the head of the task's open pull request, if it has one.
pub fn gate_head<'a>(state: &'a ChannelState, t: &Task) -> Option<&'a str> {
    linked_pr(state, t)
        .filter(|pr| pr.state == PrState::Open)
        .and_then(|pr| pr.sha.as_deref())
}

/// `builders`: who built the task (its owner, whoever opened a review round other than by
/// approving it in one event, and the pull request's author by handle), and so can't pass
/// its gates.
fn builders<'a>(t: &'a Task, pr: &GithubPr) -> impl Fn(&str) -> bool + 'a {
    let mut names: HashSet<&str> = HashSet::new();
    if let Some(o) = t.owner.as_deref() {
        names.insert(o);
    }
    for r in &t.rounds {
        let one_event = matches!(r.result, RoundResult::Approved { seq, .. } if seq == r.seq);
        if !one_event {
            names.insert(&r.by);
        }
    }
    let author = pr.by.as_deref().map(js::lower);
    move |name: &str| {
        names.contains(name) || author.as_deref().is_some_and(|a| js::lower(name) == a)
    }
}

/// `gateSaid`: the newest verdict on gate `name` at the pull request's head, from someone
/// who didn't build the task (or from the owner).
fn gate_said(state: &ChannelState, t: &Task, pr: &GithubPr, sha: &str, name: &str) -> Option<bool> {
    let built = builders(t, pr);
    for n in t.notes.iter().rev() {
        let Some((gate, passed, head)) = gate_note_of(&n.text) else {
            continue;
        };
        if gate != name || head != Some(sha) {
            continue;
        }
        if built(&n.by) && !state.members.get(&n.by).is_some_and(|m| m.owner) {
            continue;
        }
        return Some(passed);
    }
    None
}

/// `mergeMethod`: squash if the repo allows it, else the first it allows.
pub fn merge_method(allowed: &[MergeMethod]) -> Option<MergeMethod> {
    if allowed.contains(&MergeMethod::Squash) {
        Some(MergeMethod::Squash)
    } else {
        allowed.first().copied()
    }
}

/// `landing`: a `land` or `held` for a landing task whose move is to land its open pull
/// request.
fn landing(state: &ChannelState, t: &Task, rules: &FlowRules, now: i64) -> Option<FlowAction> {
    if t.state != TaskState::Landing || t.archived == Some(true) {
        return None;
    }
    let step = current_step(t.steps.as_deref())?;
    if step.detector != Some(StepDetector::PrMerged) {
        return None;
    }
    match mover_of(state, t, now) {
        Some(Mover::Member(m)) if m.move_ == MoveFor::Land => {}
        _ => return None,
    }
    let pr = linked_pr(state, t)?;
    if pr.state != PrState::Open {
        return None;
    }
    let sha = pr.sha.as_deref().filter(|s| !s.is_empty())?;
    let held = |why: String| {
        Some(FlowAction::Held {
            task: t.id,
            repo: pr.repo.clone(),
            number: pr.number,
            why,
        })
    };
    let Some(repo) = repo_rules(&state.github, &pr.repo) else {
        return held(format!(
            "{}'s merge rules aren't read yet, so the checks that must pass are unknown",
            pr.repo
        ));
    };
    if repo.required.is_empty() {
        return held(format!(
            "{}'s rules require no checks, so green can't mean every check ran",
            pr.repo
        ));
    }
    let Some(method) = merge_method(&repo.merge) else {
        return held(format!("{}'s rules allow no merge method", pr.repo));
    };
    let checks = checks_of(state, pr)?;
    if !checks.failed.is_empty() || checks.running != 0 {
        return None;
    }
    if !rules
        .gates
        .iter()
        .all(|g| gate_said(state, t, pr, sha, g) == Some(true))
    {
        return None;
    }
    let short = js::slice_to(sha, 7);
    let gates = if rules.gates.is_empty() {
        String::new()
    } else {
        format!(" and gates {} passed at {short}", rules.gates.join(", "))
    };
    Some(FlowAction::Land {
        task: t.id,
        repo: pr.repo.clone(),
        number: pr.number,
        head: sha.to_owned(),
        method,
        why: format!("{} checks green at {short}{gates}", checks.passed),
    })
}

/// Whole minutes in `ms`, rounded as `Math.round` does.
fn minutes(ms: i64) -> String {
    format!("{}", js_round(ms as f64 / MINUTE) as i64)
}

/// `stalled`: an `escalate` for an open task held by a decision, or waiting, past the
/// escalation time.
fn stalled(state: &ChannelState, t: &Task, rules: &FlowRules, now: i64) -> Option<FlowAction> {
    if t.state == TaskState::Done || t.archived == Some(true) {
        return None;
    }
    let ask = state
        .open_asks
        .iter()
        .filter(|a| a.holds.as_ref().is_some_and(|h| h.contains(&t.id)))
        .min_by_key(|a| a.seq);
    if let Some(ask) = ask {
        let since = ask.rts.unwrap_or(ask.ts);
        if (now - since) as f64 >= rules.escalate_ms {
            return Some(FlowAction::Escalate {
                task: t.id,
                key: format!("ask:{}", ask.seq),
                why: format!(
                    "{} has waited {}m on #{}",
                    task_id(t.id),
                    minutes(now - since),
                    ask.seq
                ),
            });
        }
        return None;
    }
    let w = t.wait.as_ref()?;
    if (now - w.at) as f64 >= rules.escalate_ms && w.until.is_none_or(|u| u > now) {
        return Some(FlowAction::Escalate {
            task: t.id,
            key: format!("wait:{}", w.seq),
            why: format!(
                "{} has waited {}m on: {}",
                task_id(t.id),
                minutes(now - w.at),
                w.reason
            ),
        });
    }
    None
}

/// `planFlow`: what the runner would do now under `rules`. `online` says whether a seat is
/// listening; `now` is the clock (TS defaults it to `Date.now()`).
pub fn plan_flow(
    state: &ChannelState,
    rules: &FlowRules,
    online: impl Fn(&str) -> bool,
    now: i64,
) -> Vec<FlowAction> {
    if rules.mode == FlowMode::Off {
        return Vec::new();
    }
    let mut out = Vec::new();
    if rules.place {
        let mut idle: HashSet<String> = agent_states(state, online, now)
            .into_iter()
            .filter(|a| a.state == AgentDoing::Idle && Some(&a.name) != state.lead.as_ref())
            .map(|a| a.name)
            .collect();
        for id in unplaced_tasks(state, now) {
            if idle.is_empty() {
                break;
            }
            let ranked: Vec<_> = task_candidates(state, id)
                .into_iter()
                .filter(|c| idle.contains(&c.name) && c.queue < rules.limit)
                .collect();
            let Some(pick) = ranked.iter().find(|c| c.score > 0).or(ranked.first()) else {
                continue;
            };
            idle.remove(&pick.name);
            out.push(FlowAction::Place {
                task: id,
                to: pick.name.clone(),
                why: if pick.score > 0 {
                    format!(
                        "idle, and has the most context on it (score {})",
                        pick.score
                    )
                } else {
                    "idle, and nobody has context on it".to_owned()
                },
            });
        }
    }
    for t in state.tasks.values() {
        if rules.land {
            if let Some(land) = landing(state, t, rules, now) {
                out.push(land);
            }
        }
        if let Some(esc) = stalled(state, t, rules, now) {
            out.push(esc);
        }
    }
    out
}

/// `actionText`: one line saying what an action does.
pub fn action_text(a: &FlowAction) -> String {
    match a {
        FlowAction::Place { task, to, why } => format!("place {} on {to}: {why}", task_id(*task)),
        FlowAction::Land {
            task,
            repo,
            number,
            why,
            ..
        } => format!("merge {repo}#{number} for {}: {why}", task_id(*task)),
        FlowAction::Held {
            task,
            repo,
            number,
            why,
        } => format!("not merging {repo}#{number} for {}: {why}", task_id(*task)),
        FlowAction::Escalate { task, why, .. } => format!("escalate {}: {why}", task_id(*task)),
    }
}

#[cfg(test)]
mod tests {
    //! Ported from test/flow.test.ts.

    use super::*;
    use crate::state::fold::fold;
    use crate::state::types::Roster;
    use crate::wire::Message;
    use serde_json::{Value, json};

    const MIN: i64 = 60_000;
    const S: &str = "1111111111111111111111111111111111111111";
    const S2: &str = "2222222222222222222222222222222222222222";

    struct Channel {
        roster: Roster,
        log: Vec<Message>,
    }

    impl Channel {
        fn new() -> Channel {
            let seats = [
                ("jon", "human", None),
                ("owl", "agent", Some("lead")),
                ("win", "agent", None),
                ("mac", "agent", None),
            ];
            let roster = seats
                .iter()
                .enumerate()
                .map(|(i, (name, kind, role))| {
                    serde_json::from_value(json!({
                        "name": name, "pk": format!("pk-{name}"), "owner": i == 0, "at": i,
                        "active": true, "kind": kind, "role": role,
                    }))
                    .unwrap()
                })
                .collect();
            Channel {
                roster,
                log: Vec::new(),
            }
        }

        fn say(
            &mut self,
            from: &str,
            kind: &str,
            body: &str,
            extra: Value,
            ts: Option<i64>,
        ) -> i64 {
            let seq = self.log.len() as i64 + 1;
            let ts = ts.unwrap_or(seq);
            let mut m = json!({
                "v": 1, "id": format!("s{seq}"), "from": from, "kind": kind, "body": body,
                "ts": ts, "pk": format!("pk-{from}"), "seq": seq, "rts": ts, "sigOk": true,
            });
            for (k, v) in extra.as_object().unwrap() {
                m[k] = v.clone();
            }
            self.log.push(serde_json::from_value(m).unwrap());
            seq
        }

        fn ev(&mut self, from: &str, ev: Value) -> i64 {
            self.say(from, "event", "", json!({ "ev": ev }), None)
        }

        fn ev_at(&mut self, from: &str, ev: Value, ts: i64) -> i64 {
            self.say(from, "event", "", json!({ "ev": ev }), Some(ts))
        }

        fn add(&mut self, owner: Option<&str>) -> i64 {
            let mut ev = json!({ "op": "task.add", "title": "ship" });
            if let Some(o) = owner {
                ev["owner"] = json!(o);
            }
            self.ev("owl", ev)
        }

        fn github(&mut self, items: Value) {
            let at = self.log.len() as i64 + 1;
            let items: Vec<Value> = items
                .as_array()
                .unwrap()
                .iter()
                .map(|i| {
                    let mut x = json!({ "repo": "o/r", "at": at });
                    for (k, v) in i.as_object().unwrap() {
                        x[k] = v.clone();
                    }
                    x
                })
                .collect();
            self.ev("jon", json!({ "op": "github", "items": items }));
        }

        fn state(&self, now: i64) -> ChannelState {
            fold(&self.log, &self.roster, now, None, None)
        }
    }

    fn on() -> FlowRules {
        FlowRules {
            mode: FlowMode::On,
            place: true,
            limit: 1,
            land: true,
            gates: Vec::new(),
            escalate_ms: (60 * MIN) as f64,
        }
    }

    fn with_gates(gates: &[&str]) -> FlowRules {
        FlowRules {
            gates: gates.iter().map(|g| g.to_string()).collect(),
            ..on()
        }
    }

    fn all(_: &str) -> bool {
        true
    }

    fn of_kind(plan: Vec<FlowAction>, kind: &str) -> Vec<FlowAction> {
        plan.into_iter().filter(|a| a.kind() == kind).collect()
    }

    // ---- flow rules (step 4) ----

    #[test]
    fn rules_are_a_json_object_with_checked_fields_and_defaults_leave_flow_off() {
        assert_eq!(
            parse_rules(r#"{"mode":"dry","place":true,"escalate":30}"#),
            Ok(FlowRules {
                mode: FlowMode::Dry,
                place: true,
                limit: 1,
                land: false,
                gates: Vec::new(),
                escalate_ms: (30 * MIN) as f64,
            })
        );
        assert_eq!(
            parse_rules("mode: on"),
            Err("the flow note isn't JSON".into())
        );
        assert!(parse_rules(r#"{"mode":"dry","about":"a\ud83d"}"#).is_ok());
        assert_eq!(
            parse_rules(r#"{"mode":"fast"}"#),
            Err(r#"mode is "off", "dry" or "on""#.into())
        );
        assert!(parse_rules(r#"{"limit":0}"#).unwrap_err().contains("limit"));
        assert!(
            parse_rules(r#"{"gates":["Bad Name"]}"#)
                .unwrap_err()
                .contains("gates")
        );
        assert!(
            parse_rules(r#"{"escalate":1}"#)
                .unwrap_err()
                .contains("escalate")
        );
    }

    #[test]
    fn only_the_owners_note_counts() {
        let mut c = Channel::new();
        assert!(
            matches!(rules_of(&c.state(100)), Parsed::Rules { rules, .. } if rules.mode == FlowMode::Off)
        );
        c.ev(
            "owl",
            json!({ "op": "fact.set", "key": "flow", "value": r#"{"mode":"on"}"# }),
        );
        assert_eq!(
            rules_of(&c.state(100)),
            Parsed::Error {
                error: "the flow note was set by owl, not the owner, so it's ignored".into()
            }
        );
        c.ev(
            "jon",
            json!({ "op": "fact.set", "key": "flow", "value": r#"{"mode":"on","place":true}"# }),
        );
        assert!(matches!(
            rules_of(&c.state(100)),
            Parsed::Rules { rules, by } if by == "jon" && rules.mode == FlowMode::On && rules.place
        ));
    }

    // ---- the runner's plan (steps 4 to 6) ----

    #[test]
    fn off_plans_nothing_on_places_unowned_work_on_an_idle_agent_never_the_lead_one_task_each() {
        let mut c = Channel::new();
        let a = c.add(None);
        let b = c.add(None);
        let third = c.add(None);
        let s = c.state(100);
        let off = FlowRules {
            mode: FlowMode::Off,
            ..on()
        };
        assert_eq!(plan_flow(&s, &off, all, 100), vec![]);
        let plan = of_kind(plan_flow(&s, &on(), all, 100), "place");
        let placed: Vec<(i64, &str)> = plan
            .iter()
            .map(|x| match x {
                FlowAction::Place { task, to, .. } => (*task, to.as_str()),
                _ => (x.task(), ""),
            })
            .collect();
        assert_eq!(placed, vec![(a, "mac"), (b, "win")]);
        assert!(!plan.iter().any(|x| x.task() == third));
        assert_eq!(
            action_text(&plan[0]),
            format!("place T{a} on mac: idle, and nobody has context on it")
        );
    }

    #[test]
    fn an_agent_away_or_already_busy_isnt_given_work() {
        let mut c = Channel::new();
        let busy = c.add(Some("win"));
        c.ev(
            "win",
            json!({ "op": "task.update", "task": busy, "state": "doing" }),
        );
        c.add(None);
        let plan = plan_flow(&c.state(100), &on(), |n| n != "mac", 100);
        assert_eq!(of_kind(plan, "place"), vec![]);
    }

    #[test]
    fn a_task_held_by_a_decision_past_the_escalation_time_is_escalated_once_per_decision() {
        let mut c = Channel::new();
        let t = c.add(Some("win"));
        c.ev(
            "win",
            json!({ "op": "task.update", "task": t, "state": "doing" }),
        );
        let ask = c.say(
            "win",
            "ask",
            "Which one?",
            json!({ "to": ["jon"], "holds": [t] }),
            Some(1_000),
        );
        let early = plan_flow(&c.state(30 * MIN), &on(), all, 30 * MIN);
        assert_eq!(of_kind(early, "escalate"), vec![]);
        let late = plan_flow(&c.state(120 * MIN), &on(), all, 120 * MIN);
        assert_eq!(
            of_kind(late, "escalate"),
            vec![FlowAction::Escalate {
                task: t,
                key: format!("ask:{ask}"),
                why: format!("T{t} has waited 120m on #{ask}"),
            }]
        );
    }

    #[test]
    fn a_long_wait_is_escalated_and_a_task_with_no_linked_pull_request_is_never_merged() {
        let mut c = Channel::new();
        let t = c.add(Some("mac"));
        c.ev(
            "mac",
            json!({ "op": "task.update", "task": t, "state": "doing" }),
        );
        c.ev_at(
            "mac",
            json!({ "op": "task.wait", "task": t, "reason": "the deploy" }),
            1_000,
        );
        let plan = plan_flow(&c.state(90 * MIN), &on(), all, 90 * MIN);
        let esc = plan.iter().find(|x| x.kind() == "escalate").unwrap();
        assert!(matches!(esc, FlowAction::Escalate { task, why, .. }
            if *task == t && *why == format!("T{t} has waited 90m on: the deploy")));
        assert!(!plan.iter().any(|x| x.kind() == "land"));
    }

    fn lands(state: &ChannelState, rules: &FlowRules) -> bool {
        plan_flow(state, rules, all, 100)
            .iter()
            .any(|x| x.kind() == "land")
    }

    #[test]
    fn a_landing_task_whose_pull_request_is_green_at_its_head_is_merged_and_only_with_every_gate() {
        let mut c = Channel::new();
        c.ev("jon", json!({ "op": "branch.prefix.set", "prefix": "T" }));
        let t = c.ev(
            "owl",
            json!({ "op": "task.add", "title": "ship", "owner": "win", "review": "mac", "then": "merge" }),
        );
        c.ev(
            "win",
            json!({ "op": "task.update", "task": t, "state": "doing" }),
        );
        c.github(json!([{ "event": "pull_request", "action": "opened", "number": 7, "state": "open", "branch": format!("T{t}-x"), "sha": S }]));
        c.github(json!([{ "event": "check_run", "sha": S, "name": "build", "run": 1, "attempt": 1, "status": "in_progress" }]));
        c.ev(
            "win",
            json!({ "op": "task.update", "task": t, "state": "review", "at": S }),
        );
        c.ev(
            "mac",
            json!({ "op": "task.update", "task": t, "state": "done", "verdict": "approved", "round": 1, "at": S }),
        );
        let running = c.state(100);
        assert_eq!(running.tasks.get(&t).unwrap().state, TaskState::Landing);
        assert!(!lands(&running, &on()));
        c.github(json!([{ "event": "check_run", "sha": S, "name": "build", "run": 1, "attempt": 1, "status": "completed", "conclusion": "success" }]));
        c.ev(
            "jon",
            json!({ "op": "github.rules", "repo": "o/r", "branch": "main", "required": ["build"], "merge": ["squash"] }),
        );
        let green = c.state(100);
        assert_eq!(
            of_kind(plan_flow(&green, &on(), all, 100), "land"),
            vec![FlowAction::Land {
                task: t,
                repo: "o/r".into(),
                number: 7,
                head: S.into(),
                method: MergeMethod::Squash,
                why: "1 checks green at 1111111".into(),
            }]
        );
        let no_land = FlowRules {
            land: false,
            ..on()
        };
        assert!(!lands(&green, &no_land));
        assert!(!lands(&green, &with_gates(&["smoke"])));
        c.ev(
            "mac",
            json!({ "op": "task.update", "task": t, "note": format!("gate smoke passed at {S} in 3s (exit 0)") }),
        );
        let plan = plan_flow(&c.state(100), &with_gates(&["smoke"]), all, 100);
        assert_eq!(of_kind(plan, "land").len(), 1);
    }

    // ---- what the runner lands on (#2831) ----

    struct Landing {
        c: Channel,
        t: i64,
    }

    impl Landing {
        fn gate(&mut self, by: &str, text: &str) {
            let t = self.t;
            self.c
                .ev(by, json!({ "op": "task.update", "task": t, "note": text }));
        }

        fn lands_with(&self, rules: &FlowRules) -> bool {
            lands(&self.c.state(100), rules)
        }

        fn lands(&self) -> bool {
            self.lands_with(&with_gates(&["smoke"]))
        }

        fn held(&self) -> Vec<FlowAction> {
            of_kind(plan_flow(&self.c.state(100), &on(), all, 100), "held")
        }

        fn task(&self) -> Task {
            self.c.state(100).tasks.get(&self.t).unwrap().clone()
        }
    }

    /// `opener`: `None` for the builder, `Some(None)` for an approval that opens the round.
    fn landing_with(
        opener: Option<Option<&str>>,
        author: Option<&str>,
        rules: Option<Value>,
    ) -> Landing {
        let mut c = Channel::new();
        c.ev("jon", json!({ "op": "branch.prefix.set", "prefix": "T" }));
        let t = c.ev(
            "owl",
            json!({ "op": "task.add", "title": "ship", "owner": "win", "review": "mac", "then": "merge" }),
        );
        c.ev(
            "win",
            json!({ "op": "task.update", "task": t, "state": "doing" }),
        );
        c.github(json!([{ "event": "pull_request", "action": "opened", "number": 7, "state": "open", "branch": format!("T{t}-x"), "sha": S, "by": author.unwrap_or("win") }]));
        c.github(json!([{ "event": "check_run", "sha": S, "name": "build", "run": 1, "attempt": 1, "status": "completed", "conclusion": "success" }]));
        let rules = rules.unwrap_or(json!({ "required": ["build"], "merge": ["squash"] }));
        if !rules.is_null() {
            let mut ev = json!({ "op": "github.rules", "repo": "o/r", "branch": "main" });
            for (k, v) in rules.as_object().unwrap() {
                ev[k] = v.clone();
            }
            c.ev("jon", ev);
        }
        match opener {
            Some(None) => {
                c.ev(
                    "mac",
                    json!({ "op": "task.update", "task": t, "state": "done", "verdict": "approved", "at": S }),
                );
            }
            o => {
                c.ev(
                    o.flatten().unwrap_or("win"),
                    json!({ "op": "task.update", "task": t, "state": "review", "at": S }),
                );
                c.ev(
                    "mac",
                    json!({ "op": "task.update", "task": t, "state": "done", "verdict": "approved", "round": 1, "at": S }),
                );
            }
        }
        let l = Landing { c, t };
        assert_eq!(l.task().state, TaskState::Landing);
        l
    }

    fn landing() -> Landing {
        landing_with(None, None, None)
    }

    #[test]
    fn the_tasks_builder_cant_pass_its_own_gate_by_kiwi_gate_or_a_plain_note() {
        let mut l = landing();
        l.gate("win", &format!("gate smoke passed at {S} in 3s (exit 0)"));
        assert!(!l.lands());
        l.gate("win", &format!("gate smoke passed at {S}"));
        assert!(!l.lands());
    }

    #[test]
    fn whoever_opened_the_review_round_cant_pass_the_gate_either() {
        let mut l = landing_with(Some(Some("owl")), None, None);
        l.gate("owl", &format!("gate smoke passed at {S} (reported)"));
        assert!(!l.lands());
    }

    #[test]
    fn a_reviewer_who_opened_the_round_and_then_approved_it_cant_pass_the_gate() {
        let mut l = landing_with(Some(Some("mac")), None, None);
        let round = l.task().rounds[0].clone();
        assert_eq!(round.by, "mac");
        assert!(
            matches!(&round.result, RoundResult::Approved { by, seq, .. } if by == "mac" && *seq != round.seq)
        );
        l.gate("mac", &format!("gate smoke passed at {S} (reported)"));
        assert!(!l.lands());
    }

    #[test]
    fn a_reviewer_whose_approval_made_the_round_itself_in_one_event_may_pass_the_gate() {
        let mut l = landing_with(Some(None), None, None);
        let round = l.task().rounds[0].clone();
        assert_eq!(round.by, "mac");
        assert!(
            matches!(&round.result, RoundResult::Approved { by, seq, .. } if by == "mac" && *seq == round.seq)
        );
        l.gate("mac", &format!("gate smoke passed at {S} (reported)"));
        assert!(l.lands());
    }

    #[test]
    fn a_member_whose_handle_is_the_pull_requests_author_cant_pass_the_gate() {
        let mut l = landing_with(None, Some("owl"), None);
        l.gate("owl", &format!("gate smoke passed at {S} (reported)"));
        assert!(!l.lands());
    }

    #[test]
    fn a_gate_passed_at_an_older_head_or_at_no_head_doesnt_land_the_new_one() {
        let mut l = landing();
        l.gate("mac", &format!("gate smoke passed at {S} in 3s (exit 0)"));
        assert!(l.lands());
        let t = l.t;
        l.c.github(json!([{ "event": "pull_request", "action": "synchronize", "number": 7, "state": "open", "branch": format!("T{t}-x"), "sha": S2 }]));
        l.c.github(json!([{ "event": "check_run", "sha": S2, "name": "build", "run": 2, "attempt": 1, "status": "completed", "conclusion": "success" }]));
        l.c.ev(
            "win",
            json!({ "op": "task.update", "task": t, "state": "review", "at": S2 }),
        );
        l.c.ev(
            "mac",
            json!({ "op": "task.update", "task": t, "state": "done", "verdict": "approved", "round": 2, "at": S2 }),
        );
        assert_eq!(l.task().state, TaskState::Landing);
        assert!(!l.lands());
        l.gate("mac", "gate smoke passed in 3s (exit 0)");
        assert!(!l.lands());
        l.gate("mac", &format!("gate smoke passed at {S2} in 3s (exit 0)"));
        assert!(l.lands());
    }

    #[test]
    fn a_gate_passed_at_the_head_by_someone_else_or_by_the_owner_lands_it_a_newer_failure_stops_it()
    {
        let mut by_owner = landing_with(None, Some("jon"), None);
        by_owner.gate("jon", &format!("gate smoke passed at {S} (reported)"));
        assert!(by_owner.lands());
        let mut l = landing();
        l.gate("mac", &format!("gate smoke passed at {S} (reported)"));
        assert!(l.lands());
        l.gate("mac", &format!("gate smoke failed at {S} (exit 1)"));
        assert!(!l.lands());
    }

    #[test]
    fn no_landing_while_the_repos_rules_are_unread_or_require_no_checks_each_with_its_own_reason() {
        let unread = landing_with(None, None, Some(Value::Null));
        assert!(!unread.lands_with(&on()));
        assert_eq!(
            unread.held(),
            vec![FlowAction::Held {
                task: unread.t,
                repo: "o/r".into(),
                number: 7,
                why: "o/r's merge rules aren't read yet, so the checks that must pass are unknown"
                    .into(),
            }]
        );
        let none = landing_with(
            None,
            None,
            Some(json!({ "required": [], "merge": ["squash"] })),
        );
        assert!(!none.lands_with(&on()));
        let held = none.held();
        assert_eq!(
            held,
            vec![FlowAction::Held {
                task: none.t,
                repo: "o/r".into(),
                number: 7,
                why: "o/r's rules require no checks, so green can't mean every check ran".into(),
            }]
        );
        assert_eq!(
            action_text(&held[0]),
            format!(
                "not merging o/r#7 for T{}: o/r's rules require no checks, so green can't mean every check ran",
                none.t
            )
        );
    }

    #[test]
    fn kiwi_gates_note_names_the_head_it_read_before_the_run_and_that_note_lands_it() {
        let mut l = landing();
        let head = gate_head(&l.c.state(100), &l.task()).map(str::to_owned);
        assert_eq!(head.as_deref(), Some(S));
        let note = gate_note("smoke", true, head.as_deref(), " in 3s (exit 0)");
        assert_eq!(note, format!("gate smoke passed at {S} in 3s (exit 0)"));
        let t = l.t;
        l.c.github(json!([{ "event": "pull_request", "action": "synchronize", "number": 7, "state": "open", "branch": format!("T{t}-x"), "sha": S2 }]));
        assert_eq!(gate_head(&l.c.state(100), &l.task()), Some(S2));
        l.gate("mac", &note);
        assert!(
            l.task()
                .notes
                .last()
                .unwrap()
                .text
                .contains(&format!("at {S}"))
        );
        let mut bare = Channel::new();
        let t = bare.add(Some("win"));
        let s = bare.state(100);
        assert_eq!(gate_head(&s, s.tasks.get(&t).unwrap()), None);
        assert_eq!(
            gate_note("smoke", false, None, " (exit 1)"),
            "gate smoke failed (exit 1)"
        );
        let mut fresh = landing();
        let head = gate_head(&fresh.c.state(100), &fresh.task()).map(str::to_owned);
        fresh.gate(
            "mac",
            &gate_note("smoke", true, head.as_deref(), " in 3s (exit 0)"),
        );
        assert!(fresh.lands());
    }

    #[test]
    fn the_merge_method_is_one_the_repo_allows_squash_first_else_the_first_allowed_else_none() {
        use MergeMethod::{Merge, Rebase, Squash};
        assert_eq!(merge_method(&[Merge, Squash, Rebase]), Some(Squash));
        assert_eq!(merge_method(&[Rebase, Merge]), Some(Rebase));
        assert_eq!(merge_method(&[]), None);
        let rebase = landing_with(
            None,
            None,
            Some(json!({ "required": ["build"], "merge": ["rebase"] })),
        );
        let plan = plan_flow(&rebase.c.state(100), &on(), all, 100);
        assert!(matches!(
            plan.iter().find(|x| x.kind() == "land"),
            Some(FlowAction::Land {
                method: MergeMethod::Rebase,
                ..
            })
        ));
        let none = landing_with(
            None,
            None,
            Some(json!({ "required": ["build"], "merge": [] })),
        );
        assert!(!none.lands_with(&on()));
        assert!(matches!(
            none.held().as_slice(),
            [FlowAction::Held { why, .. }] if why == "o/r's rules allow no merge method"
        ));
    }

    // ---- the gate-note reader (GATE_NOTE) ----

    #[test]
    fn gate_notes_read_as_the_regex_does() {
        let h = S;
        assert_eq!(
            gate_note_of(&format!("gate smoke passed at {h}")),
            Some(("smoke", true, Some(h)))
        );
        assert_eq!(
            gate_note_of(&format!("gate smoke failed at {h}\tx")),
            Some(("smoke", false, Some(h)))
        );
        assert_eq!(
            gate_note_of(&format!("gate smoke passed at {h}x")),
            Some(("smoke", true, None))
        );
        assert_eq!(
            gate_note_of("gate smoke passed at abc"),
            Some(("smoke", true, None))
        );
        assert_eq!(
            gate_note_of("gate smoke passed"),
            Some(("smoke", true, None))
        );
        assert_eq!(gate_note_of("gate smoke passedx"), None);
        assert_eq!(gate_note_of("gate smoke\tpassed"), None);
        assert_eq!(gate_note_of("gate  smoke passed"), None);
        assert_eq!(gate_note_of("a gate smoke passed"), None);
        assert_eq!(
            gate_note_of("gate 日本 failed\u{3000}late"),
            Some(("日本", false, None))
        );
    }
}
