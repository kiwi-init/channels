//! The text modules must say exactly what TypeScript says. Vectors come from
//! `vectors/text_e.ts` over the channel states recorded in `vectors/fold.json.gz`.

use std::io::Read;

use kiwi_core::ChannelState;
use kiwi_core::brief::{
    Given, Seen, brief_text, briefing, next_work, nudge, restarted, role_brief, roles_line,
    scheduled_run, work_name,
};
use kiwi_core::format::{
    Snapshot, ago, card_line, clean_body, describe_event, format_status, left, marked_text,
    proof_label, task_state_word, tokens_word,
};
use kiwi_core::reentry::{REENTRY_MAX, lead_checkpoint_refusal, reentry_text, resumed_text};
use kiwi_core::roles::{
    areas_of_roles, briefs_of_roles, pref_for, ranked, read_areas, read_brief, read_role_pref,
    read_route, role_for_areas, role_models, role_pref_text, roles_of, route_text,
};
use kiwi_core::routing::{areas_of, pick_for, task_areas, task_candidates};
use kiwi_core::routing_text::format_candidates;
use kiwi_core::spec_lines::{comments_line, format_spec, format_specs, planning_text, spec_line};
use kiwi_core::state::{Fact, MemberKind};
use kiwi_core::wire::Message;
use serde_json::{Value, json};

fn fold_cases() -> Vec<Value> {
    let gz = include_bytes!("../vectors/fold.json.gz");
    let mut text = String::new();
    flate2::read::GzDecoder::new(&gz[..])
        .read_to_string(&mut text)
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

/// Puts each `{"s": n}` back as the string it stands for.
fn resolve(v: Value, strings: &[Value]) -> Value {
    match v {
        Value::Object(o) if o.len() == 1 && o.get("s").is_some_and(Value::is_u64) => {
            strings[o["s"].as_u64().unwrap() as usize].clone()
        }
        Value::Object(o) => Value::Object(
            o.into_iter()
                .map(|(k, x)| (k, resolve(x, strings)))
                .collect(),
        ),
        Value::Array(a) => Value::Array(a.into_iter().map(|x| resolve(x, strings)).collect()),
        other => other,
    }
}

fn vectors() -> Value {
    let raw: Value = serde_json::from_str(include_str!("../vectors/text_e.json")).unwrap();
    let strings = raw["strings"].as_array().unwrap().clone();
    resolve(raw, &strings)
}

struct Check {
    bad: Vec<String>,
    count: usize,
}

impl Check {
    fn eq(&mut self, what: impl FnOnce() -> String, got: Value, want: &Value) {
        self.count += 1;
        if got != *want {
            self.bad
                .push(format!("{}\n  got:  {got}\n  want: {want}", what()));
        }
    }
}

fn opt(s: Option<String>) -> Value {
    s.map_or(Value::Null, Value::String)
}

fn str_list(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_str().unwrap().to_owned())
        .collect()
}

#[derive(Clone)]
struct V(String);
impl kiwi_core::schedules::FactLike for V {
    fn value(&self) -> &str {
        &self.0
    }
}

#[test]
fn text_modules_match_typescript() {
    let v = vectors();
    let folds = fold_cases();
    let mut c = Check {
        bad: Vec::new(),
        count: 0,
    };
    check_global(&v["global"], &mut c);
    let cases = v["cases"].as_array().unwrap();
    assert!(cases.len() >= 200);
    for case in cases {
        check_case(case, &folds, &mut c);
    }
    check_events(&v["events"], &folds, &mut c);
    for sc in v["scenarios"].as_array().unwrap() {
        check_scenario(sc, &folds, &mut c);
    }
    println!("{} checks against TypeScript", c.count);
    assert!(c.count > 10_000, "only {} checks", c.count);
    assert!(
        c.bad.is_empty(),
        "{} of {} differ; first:\n{}",
        c.bad.len(),
        c.count,
        c.bad[..c.bad.len().min(12)].join("\n")
    );
}

fn check_global(g: &Value, c: &mut Check) {
    const T: i64 = 1_000_000_000_000;
    for x in g["agentBriefs"].as_array().unwrap() {
        let b: kiwi_core::agent_brief::Brief = serde_json::from_value(x[0].clone()).unwrap();
        c.eq(
            || format!("agent briefText {}", x[0]),
            json!(kiwi_core::agent_brief::brief_text(&b)),
            &x[1],
        );
    }
    for x in g["ago"].as_array().unwrap() {
        let s = x[0].as_f64().unwrap() as i64;
        c.eq(|| format!("ago {s}"), json!(ago(T, T + s)), &x[1]);
    }
    for x in g["left"].as_array().unwrap() {
        let s = x[0].as_f64().unwrap() as i64;
        c.eq(|| format!("left {s}"), json!(left(T + s, T)), &x[1]);
    }
    for x in g["tokens"].as_array().unwrap() {
        let n = x[0].as_f64().unwrap();
        c.eq(|| format!("tokens {n}"), json!(tokens_word(n)), &x[1]);
    }
    for r in g["roles"].as_array().unwrap() {
        let text = r["text"].as_str().unwrap();
        let pref = read_role_pref(text);
        c.eq(|| format!("readRolePref {text:?}"), json!(pref), &r["pref"]);
        c.eq(
            || format!("rolePrefText {text:?}"),
            json!(pref.as_ref().map(role_pref_text)),
            &r["back"],
        );
        let models = pref.as_ref().map(role_models);
        c.eq(
            || format!("roleModels {text:?}"),
            json!(models),
            &r["models"],
        );
        let first = models.as_ref().and_then(|m| {
            ranked(m, |_| true, |_| 0)
                .first()
                .map(|m| m.harness.clone())
        });
        c.eq(
            || format!("first of ranked {text:?}"),
            json!(first),
            &r["first"],
        );
    }
    for x in g["routes"].as_array().unwrap() {
        let r = x[0].as_str().unwrap();
        c.eq(|| format!("readRoute {r:?}"), json!(read_route(r)), &x[1]);
        let parts: Vec<&str> = r.split(' ').collect();
        c.eq(
            || format!("routeText {r:?}"),
            json!(route_text(&parts)),
            &x[2],
        );
    }
    for x in g["areas"].as_array().unwrap() {
        let a = x[0].as_str().unwrap();
        c.eq(|| format!("readAreas {a:?}"), json!(read_areas(a)), &x[1]);
    }
    for x in g["briefs"].as_array().unwrap() {
        let b = x[0].as_str().unwrap();
        c.eq(|| format!("readBrief {b:?}"), json!(read_brief(b)), &x[1]);
    }
    for x in g["areasOf"].as_array().unwrap() {
        let files = str_list(&x[0]);
        c.eq(
            || format!("areasOf {files:?}"),
            json!(areas_of(&files)),
            &x[1],
        );
    }
    let pairs: Vec<(&str, &str)> = vec![
        ("role.default", "claude"),
        ("role.security", "codex gpt-6 high max=1 | claude opus p=2"),
        ("route.security", "sumi"),
        ("route.Odd", "@x"),
        ("brief.security", "  checks auth "),
        ("areas.security", "src/auth src/payments"),
        ("areas.mobile", "ios android"),
        ("areas.relay-perf", "src/relay/worker"),
        ("brief.docs", "keeps the docs in step"),
        ("role.Bad", "claude"),
    ];
    let facts: indexmap::IndexMap<String, V> = pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), V((*v).to_owned())))
        .collect();
    let roles = roles_of(&facts);
    c.eq(|| "rolesOf".into(), json!(roles), &g["rolesOf"]);
    let prefs: Vec<Option<String>> = [Some("security"), Some("nope"), None]
        .into_iter()
        .map(|r| pref_for(&roles, r).map(|p| p.model.harness.clone()))
        .collect();
    c.eq(|| "prefFor".into(), json!(prefs), &g["prefFor"]);
    c.eq(
        || "briefsOfRoles".into(),
        json!(briefs_of_roles(&facts)),
        &g["briefsOfRoles"],
    );
    let by_role = areas_of_roles(&facts);
    c.eq(|| "areasOfRoles".into(), json!(by_role), &g["areasOfRoles"]);
    for x in g["roleForAreas"].as_array().unwrap() {
        let t = str_list(&x[0]);
        c.eq(
            || format!("roleForAreas {t:?}"),
            json!(role_for_areas(&by_role, &t)),
            &x[1],
        );
    }
    let mut state = ChannelState::default();
    for (k, v) in &pairs {
        state.facts.insert(
            (*k).to_owned(),
            Fact {
                key: (*k).to_owned(),
                value: (*v).to_owned(),
                by: "x".into(),
                ts: 0,
                seq: 1,
                expires: None,
            },
        );
    }
    c.eq(
        || "rolesLine".into(),
        json!(roles_line(&state, "mc")),
        &g["rolesLine"],
    );
    let briefs: Vec<String> = ["security", "docs", "coder", "mobile"]
        .into_iter()
        .map(|r| role_brief(&state, Some(r)))
        .collect();
    c.eq(|| "roleBrief".into(), json!(briefs), &g["roleBriefs"]);
    for x in g["proofs"].as_array().unwrap() {
        let u = x[0].as_str().unwrap();
        c.eq(
            || format!("proofLabel {u:?}"),
            json!(proof_label(u, None)),
            &x[1],
        );
    }
    for x in g["bodies"].as_array().unwrap() {
        let b = x[0].as_str().unwrap();
        c.eq(|| format!("cleanBody {b:?}"), json!(clean_body(b)), &x[1]);
        c.eq(|| format!("markedText {b:?}"), json!(marked_text(b)), &x[2]);
    }
    let lines: Vec<String> = [vec![5], vec![1, 2], vec![1, 2, 3, 4, 5, 6, 7]]
        .iter()
        .map(|s| comments_line(9, s, "mc"))
        .collect();
    c.eq(|| "commentsLine".into(), json!(lines), &g["comments"]);
    let runs: Vec<Value> = [
        "sched:triage@2026-12-14T09:00",
        "sched:x",
        "sched:@y",
        "coding:T7",
        "sched:a@b@c",
    ]
    .into_iter()
    .map(|k| match scheduled_run(Some(k)) {
        Some((name, id)) => json!({"name": name, "id": id}),
        None => Value::Null,
    })
    .collect();
    c.eq(|| "scheduledRun".into(), json!(runs), &g["scheduled"]);
    c.eq(
        || "RESTARTED".into(),
        json!([restarted(true, "kiwi"), restarted(false, "mc")]),
        &g["restarted"],
    );
}

fn nudge_json(n: &kiwi_core::brief::Nudge) -> Value {
    json!({"key": n.key, "text": n.text})
}

fn check_case(case: &Value, folds: &[Value], c: &mut Check) {
    let i = case["case"].as_u64().unwrap() as usize;
    let test = case["test"].as_str().unwrap();
    let fc = &folds[i];
    let state: ChannelState = serde_json::from_value(fc["state"].clone()).unwrap();
    let messages: Vec<Message> = fc["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| serde_json::from_value(m.clone()).unwrap())
        .collect();
    let at = |what: &str| format!("case {i} ({test}): {what}");

    for t in case["tasks"].as_array().unwrap() {
        let id = t["id"].as_i64().unwrap();
        let task = &state.tasks[&id];
        let cs = task_candidates(&state, id);
        c.eq(
            || at(&format!("taskCandidates T{id}")),
            json!(cs),
            &t["candidates"],
        );
        c.eq(
            || at(&format!("pickFor T{id}")),
            json!(pick_for(&cs).map(|p| p.name.clone())),
            &t["pick"],
        );
        c.eq(
            || at(&format!("formatCandidates T{id}")),
            json!(format_candidates(task, &cs, Some(&state))),
            &t["text"],
        );
        if !t["bare"].is_null() {
            c.eq(
                || at(&format!("formatCandidates bare T{id}")),
                json!(format_candidates(task, &cs, None)),
                &t["bare"],
            );
        }
        c.eq(
            || at(&format!("taskAreas T{id}")),
            json!(task_areas(&state, task)),
            &t["areas"],
        );
    }

    let base = messages
        .iter()
        .map(|m| m.ts)
        .chain(state.tasks.values().map(|t| t.updated_at))
        .fold(0, i64::max);
    const HOUR: i64 = 3_600_000;
    let nows = [
        base + 30_000,
        base + 2 * HOUR + 17_000,
        base + 3 * 24 * HOUR + 5,
    ];
    for (k, w) in case["who"].as_array().unwrap().iter().enumerate() {
        let me = w["me"].as_str().unwrap();
        let now = nows[k % nows.len()];
        c.eq(|| at(&format!("now for {me}")), json!(now), &w["now"]);
        c.eq(
            || at(&format!("reentryText {me}")),
            opt(reentry_text(&state, me, now, REENTRY_MAX, "kiwi", None)),
            &w["reentry"],
        );
        let short: Vec<Value> = [400, 120, 60]
            .into_iter()
            .map(|max| opt(reentry_text(&state, me, now, max, "mc", None)))
            .collect();
        c.eq(
            || at(&format!("reentryText short {me}")),
            json!(short),
            &w["short"],
        );
        c.eq(
            || at(&format!("nextWork {me}")),
            opt(next_work(&state, me, 0, &[]).map(|w| work_name(&w))),
            &w["work"],
        );
        let n1 = nudge(
            &Seen {
                state: &state,
                for_me: 0,
                latest: None,
            },
            me,
            None,
            "kiwi",
            now,
        );
        let n2 = nudge(
            &Seen {
                state: &state,
                for_me: 2,
                latest: Some(7),
            },
            me,
            None,
            "mc",
            now,
        );
        let n3 = nudge(
            &Seen {
                state: &state,
                for_me: 1,
                latest: None,
            },
            me,
            n1.key.as_deref(),
            "kiwi",
            now,
        );
        c.eq(
            || at(&format!("nudge {me}")),
            json!([nudge_json(&n1), nudge_json(&n2), nudge_json(&n3)]),
            &w["nudges"],
        );
    }

    let lead = case["lead"].as_str().unwrap();
    let all_named = format!(
        "{} {}",
        state
            .tasks
            .keys()
            .map(|id| format!("T{id}"))
            .collect::<Vec<_>>()
            .join(" "),
        state
            .open_asks
            .iter()
            .map(|m| format!("#{}", m.seq))
            .collect::<Vec<_>>()
            .join(" ")
    );
    let texts = [
        String::new(),
        "  ".into(),
        "T1 #2".into(),
        all_named.clone(),
        format!("x{all_named}"),
        "T1a #3b T2_ (T3) #4.".into(),
    ];
    let refusals: Vec<Value> = texts
        .iter()
        .map(|t| opt(lead_checkpoint_refusal(&state, lead, t)))
        .collect();
    c.eq(
        || at("leadCheckpointRefusal"),
        json!(refusals),
        &case["refusals"],
    );

    let mut briefs = vec![brief_text(
        &state,
        lead,
        "alias",
        nows[0],
        "kiwi",
        Given::default(),
    )];
    let agent = state
        .members
        .values()
        .find(|m| {
            m.kind == Some(MemberKind::Agent) && Some(m.name.as_str()) != state.lead.as_deref()
        })
        .map(|m| m.name.clone());
    c.eq(|| at("agent"), json!(agent), &case["agent"]);
    if let Some(a) = &agent {
        briefs.push(brief_text(
            &state,
            a,
            "proj",
            nows[1],
            "mc",
            Given {
                first: Some("First."),
                role: Some("coder"),
                ..Given::default()
            },
        ));
    }
    let want = case["briefs"].as_array().unwrap();
    for (k, b) in briefs.into_iter().enumerate() {
        c.eq(|| at(&format!("briefText {k}")), json!(b), &want[k]);
    }
    c.eq(
        || at("rolesLine"),
        json!(roles_line(&state, "kiwi")),
        &case["rolesLine"],
    );
    let rb: Vec<String> = ["coder", "security", "docs"]
        .into_iter()
        .map(|r| role_brief(&state, Some(r)))
        .collect();
    c.eq(|| at("roleBrief"), json!(rb), &case["roleBriefs"]);

    let short = |n: &str| n.encode_utf16().count() % 2 == 1;
    for (s, want) in state
        .specs
        .values()
        .take(4)
        .zip(case["specs"].as_array().unwrap())
    {
        c.eq(
            || at(&format!("specLine #{}", s.ask)),
            json!([
                spec_line(&state, s, None),
                spec_line(&state, s, Some(&short))
            ]),
            &want["line"],
        );
        c.eq(
            || at(&format!("formatSpec #{}", s.ask)),
            json!(format_spec(&state, s, Some(&short), Some(lead))),
            &want["full"],
        );
        c.eq(
            || at(&format!("planningText #{}", s.ask)),
            json!([
                planning_text(&state, s, "mc", false),
                planning_text(&state, s, "mc", true)
            ]),
            &want["planning"],
        );
    }
    c.eq(
        || at("formatSpecs"),
        json!([
            format_specs(&state, false, None),
            format_specs(&state, true, Some(&short))
        ]),
        &case["formatSpecs"],
    );
    let words: Vec<String> = state.tasks.values().take(20).map(task_state_word).collect();
    c.eq(|| at("taskStateWord"), json!(words), &case["words"]);
    let cards: Vec<Value> = state
        .members
        .values()
        .map(|m| {
            let card = m.card.as_ref().map(|h| &h.card);
            json!([
                card_line(card, false, true),
                card_line(card, m.runs.is_some(), false)
            ])
        })
        .collect();
    c.eq(|| at("cardLine"), json!(cards), &case["cards"]);

    let tail = &messages[messages.len().saturating_sub(40)..];
    for (m, want) in tail.iter().zip(case["events"].as_array().unwrap()) {
        c.eq(
            || at(&format!("describeEvent #{} {:?}", m.seq, m.op())),
            opt(describe_event(m, Some(&state))),
            &want["with"],
        );
        c.eq(
            || at(&format!("describeEvent bare #{} {:?}", m.seq, m.op())),
            opt(describe_event(m, None)),
            &want["without"],
        );
    }
}

fn state_of(folds: &[Value], i: usize) -> ChannelState {
    serde_json::from_value(folds[i]["state"].clone()).unwrap()
}

/// describeEvent over up to two messages of every op and shape the recorded logs hold.
fn check_events(events: &Value, folds: &[Value], c: &mut Check) {
    let events = events.as_array().unwrap();
    assert!(events.len() > 300);
    let mut states: std::collections::HashMap<usize, ChannelState> = Default::default();
    for e in events {
        let i = e["case"].as_u64().unwrap() as usize;
        let k = e["at"].as_u64().unwrap() as usize;
        let state = states.entry(i).or_insert_with(|| state_of(folds, i));
        let m: Message = serde_json::from_value(folds[i]["messages"][k].clone()).unwrap();
        c.eq(
            || format!("case {i}: describeEvent #{} {:?}", m.seq, m.ev),
            opt(describe_event(&m, Some(state))),
            &e["with"],
        );
        c.eq(
            || format!("case {i}: describeEvent bare #{} {:?}", m.seq, m.ev),
            opt(describe_event(&m, None)),
            &e["without"],
        );
    }
}

/// The patch text_e.ts applied to a recorded state, on its JSON: set the lead, set facts
/// (in place, or last when new) and merge fields into tasks.
fn patched(folds: &[Value], i: usize, patch: &Value) -> ChannelState {
    let mut s = folds[i]["state"].clone();
    if let Some(lead) = patch.get("lead") {
        s["lead"] = lead.clone();
    }
    let set = |entries: &mut Value, key: &Value, val: Value| {
        let a = entries.as_array_mut().unwrap();
        match a.iter_mut().find(|e| e[0] == *key) {
            Some(e) => e[1] = val,
            None => a.push(json!([key, val])),
        }
    };
    for f in patch["facts"].as_array().into_iter().flatten() {
        set(&mut s["facts"], &f[0], f[1].clone());
    }
    for t in patch["tasks"].as_array().into_iter().flatten() {
        let tasks = s["tasks"].as_array_mut().unwrap();
        let task = tasks.iter_mut().find(|e| e[0] == t[0]).unwrap();
        for (k, v) in t[1].as_object().unwrap() {
            task[1][k] = v.clone();
        }
    }
    serde_json::from_value(s).unwrap()
}

const SET: i64 = 1_796_083_200_000;

fn crowded(state: &ChannelState, size: i64, owner: &str) -> ChannelState {
    let mut s = serde_json::to_value(state).unwrap();
    let first = s["tasks"][0][1].clone();
    let states = ["todo", "doing", "review", "landing", "done"];
    for n in 0..size {
        let id = 20_000 + n;
        let mut t = first.clone();
        t["id"] = json!(id);
        t["title"] = json!(format!("Item {n} é{}", "t".repeat(n as usize)));
        t["owner"] = if n % 7 == 6 {
            Value::Null
        } else {
            json!(owner)
        };
        t["state"] = json!(states[n as usize % 5]);
        t["notes"] = json!([]);
        s["tasks"].as_array_mut().unwrap().push(json!([id, t]));
        s["openAsks"].as_array_mut().unwrap().push(json!({
            "v": 1, "id": format!("q{n}"), "from": owner, "to": ["worker-z"], "ts": SET,
            "seq": 30_000 + n, "rts": SET, "kind": "ask", "body": format!("Question {n}?"), "sigOk": true,
        }));
    }
    serde_json::from_value(s).unwrap()
}

fn check_scenario(sc: &Value, folds: &[Value], c: &mut Check) {
    let i = sc["case"].as_u64().unwrap() as usize;
    let state = patched(folds, i, &sc["patch"]);
    let lead = sc["lead"].as_str().unwrap();
    let other = sc["other"].as_str().unwrap();
    let nows: Vec<i64> = sc["nows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n.as_i64().unwrap())
        .collect();
    let mut nudges = Vec::new();
    for &now in &nows {
        let seen = |for_me, latest| Seen {
            state: &state,
            for_me,
            latest,
        };
        let a = nudge(&seen(0, None), lead, None, "kiwi", now);
        let b = nudge(&seen(0, None), lead, a.key.as_deref(), "kiwi", now);
        let o = nudge(&seen(3, Some(4)), other, None, "kiwi", now);
        nudges.extend([nudge_json(&a), nudge_json(&b), nudge_json(&o)]);
    }
    c.eq(
        || format!("scenario {i}: nudges"),
        json!(nudges),
        &sc["nudges"],
    );
    let briefs = [
        brief_text(
            &state,
            lead,
            "c",
            nows[0],
            "kiwi",
            Given {
                first: Some("Go."),
                ..Given::default()
            },
        ),
        brief_text(
            &state,
            other,
            "c",
            nows[0],
            "mc",
            Given {
                role: Some("security"),
                ..Given::default()
            },
        ),
    ];
    let want = sc["briefs"].as_array().unwrap();
    for (k, b) in briefs.into_iter().enumerate() {
        c.eq(
            || format!("scenario {i}: briefText {k}"),
            json!(b),
            &want[k],
        );
    }
    let reentry: Vec<Value> = [lead, other]
        .into_iter()
        .flat_map(|me| {
            [4000, 2500, 900, 300, 100, 30]
                .into_iter()
                .map(|max| opt(reentry_text(&state, me, nows[0], max, "kiwi", None)))
                .collect::<Vec<_>>()
        })
        .collect();
    c.eq(
        || format!("scenario {i}: reentryText"),
        json!(reentry),
        &sc["reentry"],
    );
    let asked = format_status(&Snapshot {
        alias: "c",
        check: "x",
        me: lead,
        state: &crowded(&state, 40, other),
        online: &Default::default(),
        local_seat_notes: None,
        unread: 0,
        now: nows[0],
        all: false,
    });
    for n in 30_000..30_040 {
        assert!(
            asked.contains(&format!("  #{n} ")),
            "#{n} isn't in: {asked}"
        );
    }
    c.eq(
        || format!("scenario {i}: status with questions between others"),
        json!(asked),
        &sc["asked"],
    );
    let boards: Vec<Value> = [1, 13, 40, 150]
        .into_iter()
        .flat_map(|size| {
            let state = crowded(&state, size, other);
            [9000, 4000, 1500, 400, 150]
                .into_iter()
                .map(|max| opt(reentry_text(&state, lead, nows[0], max, "kiwi", None)))
                .collect::<Vec<_>>()
        })
        .collect();
    c.eq(
        || format!("scenario {i}: boards"),
        json!(boards),
        &sc["boards"],
    );
    let whole = |text: Option<String>| text.unwrap().split_once('\n').unwrap().1.to_owned();
    let (at, room) = (nows[0], 100_000);
    let resumed = resumed_text(&state, lead, at, room, "kiwi", None);
    assert!(
        resumed.as_deref().unwrap().starts_with(
            "Where your work stands now, from the channel:\nThe board you keep as lead:"
        )
    );
    assert_eq!(
        whole(resumed),
        whole(reentry_text(&state, lead, at, room, "kiwi", None))
    );
    let first = briefing(
        &state,
        lead,
        "c",
        at,
        "kiwi",
        Given {
            first: Some("Go."),
            ..Given::default()
        },
    );
    assert!(
        first
            .standing
            .starts_with("Where your work stands, from the channel")
    );
    assert_eq!(
        first.text.matches(&first.standing).count(),
        1,
        "the standing is one part of the brief"
    );
    assert!(first.text.ends_with("\n\nGo."));
}
