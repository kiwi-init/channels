//! What `send()` builds or refuses before signing (`send::payload`), `malformation_of` and
//! `well_formed` over good and broken payloads, `well_formed_after`, `well_formed_send_id`,
//! `decision_needs_step`, the session's `may_i` and `not_accepted` must answer exactly what
//! TypeScript does. Vectors come from `vectors/send_l.ts` (run with bun from the repo root)
//! over the messages and channel states recorded in `vectors/fold.json.gz`, broken copies of
//! them, and a seeded sweep over every send option.

use std::io::Read;

use kiwi_core::ChannelState;
use kiwi_core::send::{
    SendAfter, SendOptions, decision_needs_step, malformation_of, may_i, not_accepted, payload,
    well_formed_after, well_formed_send_id,
};
use kiwi_core::wire::well_formed;
use serde_json::{Map, Value, json};

const ID: &str = "00000000-0000-4000-8000-000000000000";
const TS: i64 = 1_765_000_000_000;

fn gunzip(gz: &[u8]) -> Value {
    let mut text = String::new();
    flate2::read::GzDecoder::new(gz)
        .read_to_string(&mut text)
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

#[derive(Default)]
struct Check {
    bad: Vec<String>,
    count: usize,
}

impl Check {
    fn eq(&mut self, what: impl FnOnce() -> String, got: Value, want: &Value) {
        self.count += 1;
        // Field order matters on the wire, so compare the text.
        if serde_json::to_string(&got).unwrap() != serde_json::to_string(want).unwrap() {
            self.bad
                .push(format!("{}\n  got:  {got}\n  want: {want}", what()));
        }
    }
}

/// What `send()` answers, in the vectors' shape.
fn sent(me: &str, body: &str, opts: &SendOptions, ck: &mut Check, at: &str) -> Value {
    match payload(me, body, opts, ID, TS) {
        Ok(p) => {
            let p = Value::Object(p);
            ck.count += 1;
            if !well_formed(&p) {
                ck.bad
                    .push(format!("{at}: built a payload well_formed refuses: {p}"));
            }
            json!({ "payload": p })
        }
        Err(why) => json!({ "rejected": why }),
    }
}

const FIELDS: [&str; 23] = [
    "to",
    "kind",
    "re",
    "ev",
    "files",
    "room",
    "esc",
    "handoff",
    "choices",
    "holds",
    "decision",
    "area",
    "step",
    "stepReply",
    "check",
    "permission",
    "perm",
    "settled",
    "task",
    "dm",
    "side",
    "pick",
    "block",
];

/// `derive(m, withId)` and the variation named in send_l.ts.
fn recorded_options(m: &Value, with_id: bool, variant: &str) -> SendOptions {
    let mut o = Map::new();
    for k in FIELDS {
        if let Some(v) = m.get(k) {
            o.insert(k.into(), v.clone());
        }
    }
    if with_id {
        if let Some(id) = m.get("id") {
            o.insert("id".into(), id.clone());
        }
    }
    match variant {
        "as" => {}
        "esc" => {
            o.insert("esc".into(), true.into());
        }
        "nokind" => {
            o.shift_remove("kind");
        }
        "noev" => {
            o.shift_remove("ev");
        }
        "nore" => {
            o.shift_remove("re");
        }
        other => panic!("unknown variant {other}"),
    }
    serde_json::from_value(Value::Object(o)).unwrap()
}

/// A recorded message with one value replaced, as `mutate` in send_l.ts.
fn mutate(cases: &[Value], m: &Value) -> Value {
    let at = m["at"].as_array().unwrap();
    let mut p = cases[at[0].as_u64().unwrap() as usize]["messages"]
        [at[1].as_u64().unwrap() as usize]
        .clone();
    let path = m["path"].as_array().unwrap();
    let to = match m.get("long") {
        Some(n) => Value::String("x".repeat(n.as_u64().unwrap() as usize)),
        None => m["to"].clone(),
    };
    let mut x = &mut p;
    for k in &path[..path.len() - 1] {
        x = match k {
            Value::String(k) => &mut x[k.as_str()],
            k => &mut x[k.as_u64().unwrap() as usize],
        };
    }
    match path.last().unwrap() {
        Value::String(k) => x[k.as_str()] = to,
        k => x[k.as_u64().unwrap() as usize] = to,
    }
    p
}

fn why_of(p: &Value) -> Value {
    json!({ "why": malformation_of(p), "ok": well_formed(p) })
}

/// The patches `mays` applies in send_l.ts, on the recorded state's JSON.
fn patched(state: &Value, patch: &str) -> ChannelState {
    let mut s = state.clone();
    let scopes = |s: &mut Value, to: Value| {
        for entry in s["members"].as_array_mut().unwrap() {
            entry[1]["scopes"] = to.clone();
        }
    };
    match patch {
        "none" => {}
        "hold" => s["hold"] = json!({ "by": "jon", "at": 1 }),
        "hold with note" => s["hold"] = json!({ "by": "jon", "at": 1, "note": "release day" }),
        "read-only" => scopes(&mut s, json!([])),
        "limited" => scopes(&mut s, json!(["post", "facts"])),
        "limited, hold" => {
            scopes(&mut s, json!(["ask", "tasks"]));
            s["hold"] = json!({ "by": "jon", "at": 1 });
        }
        other => panic!("unknown patch {other}"),
    }
    serde_json::from_value(s).unwrap()
}

#[test]
fn send_l_matches_typescript() {
    let cases = gunzip(include_bytes!("../vectors/fold.json.gz"));
    let cases = cases.as_array().unwrap();
    let v = gunzip(include_bytes!("../vectors/send_l.json.gz"));
    let mut ck = Check::default();

    // send() over made-up options.
    let sends = v["sends"].as_array().unwrap();
    assert!(sends.len() > 1000);
    for (i, s) in sends.iter().enumerate() {
        let me = s["me"].as_str().unwrap();
        let body = s["body"].as_str().unwrap();
        let opts: SendOptions = serde_json::from_value(s["opts"].clone()).unwrap();
        let at = format!("send {i} {}", s["opts"]);
        let got = sent(me, body, &opts, &mut ck, &at);
        ck.eq(|| at, got, &s["out"]);
    }

    // send() over every recorded message as options.
    let recorded = v["recorded"].as_array().unwrap();
    assert!(recorded.len() > 10_000);
    for r in recorded {
        let at = r["at"].as_array().unwrap();
        let (ci, mi) = (
            at[0].as_u64().unwrap() as usize,
            at[1].as_u64().unwrap() as usize,
        );
        let m = &cases[ci]["messages"][mi];
        let me = m["from"].as_str().unwrap_or("dev");
        let variant = r["variant"].as_str().unwrap();
        let opts = recorded_options(m, r["withId"].as_bool().unwrap(), variant);
        let what = format!("case {ci} message {mi} ({variant})");
        let got = sent(me, m["body"].as_str().unwrap(), &opts, &mut ck, &what);
        ck.eq(|| what, got, &r["out"]);
    }

    // malformationOf and wellFormed.
    for (i, x) in v["malformed"].as_array().unwrap().iter().enumerate() {
        let want = json!({ "why": x["why"], "ok": x["ok"] });
        ck.eq(
            || format!("malformed {i}: {}", x["p"]),
            why_of(&x["p"]),
            &want,
        );
    }
    for (ci, ms) in v["arrived"].as_array().unwrap().iter().enumerate() {
        for (mi, want) in ms.as_array().unwrap().iter().enumerate() {
            let m = &cases[ci]["messages"][mi];
            ck.eq(
                || format!("arrived case {ci} message {mi}: {m}"),
                why_of(m),
                want,
            );
        }
    }
    let mutated = v["mutated"].as_array().unwrap();
    assert!(mutated.len() > 10_000);
    for m in mutated {
        let p = mutate(cases, m);
        let want = json!({ "why": m["why"], "ok": m["ok"] });
        ck.eq(
            || {
                format!(
                    "mutated {} {} to {}",
                    m["at"],
                    m["path"],
                    m.get("long")
                        .map_or_else(|| m["to"].to_string(), |n| format!("x * {n}"))
                )
            },
            why_of(&p),
            &want,
        );
    }

    // The small rules.
    for a in v["afters"].as_array().unwrap() {
        let after = SendAfter {
            head: a["head"].as_f64().unwrap() as i64,
            at: a["at"].as_f64().unwrap() as i64,
        };
        ck.eq(
            || format!("wellFormedAfter {a}"),
            well_formed_after(&after).into(),
            &a["ok"],
        );
    }
    for s in v["sendIds"].as_array().unwrap() {
        let id = s["s"].as_str().unwrap();
        ck.eq(
            || format!("wellFormedSendId {id:?}"),
            well_formed_send_id(id).into(),
            &s["ok"],
        );
    }
    for d in v["decisions"].as_array().unwrap() {
        let choices: Vec<String> = serde_json::from_value(d["choices"].clone()).unwrap();
        ck.eq(
            || format!("decisionNeedsStep {choices:?}"),
            decision_needs_step(Some(&choices)).into(),
            &d["needs"],
        );
    }

    // mayI, over recorded states patched with holds and scopes.
    let asks = v["mayAsks"].as_array().unwrap();
    let mays = v["mays"].as_array().unwrap();
    assert!(mays.len() > 500);
    for m in mays {
        let ci = m["case"].as_u64().unwrap() as usize;
        let patch = m["patch"].as_str().unwrap();
        let state = patched(&cases[ci]["state"], patch);
        let me = m["me"].as_str().unwrap();
        let names: Vec<String> = state.members.keys().cloned().collect();
        let people: Vec<String> = names
            .iter()
            .filter(|n| {
                state
                    .members
                    .get(*n)
                    .is_some_and(kiwi_core::state::people::is_person)
            })
            .cloned()
            .collect();
        let mut all: Vec<Value> = asks.clone();
        all.push(json!({ "kind": "msg", "to": people.iter().take(2).collect::<Vec<_>>() }));
        all.push(json!({
            "kind": "msg",
            "to": people.iter().take(1).chain(names.iter().take(2)).collect::<Vec<_>>(),
        }));
        let want = m["asks"].as_array().unwrap();
        assert_eq!(want.len(), all.len());
        for (a, w) in all.iter().zip(want) {
            let to: Vec<String> = a
                .get("to")
                .map(|t| serde_json::from_value(t.clone()).unwrap())
                .unwrap_or_default();
            let got = may_i(&state, me, a["kind"].as_str().unwrap(), a.get("ev"), &to);
            ck.eq(
                || format!("mayI case {ci} ({patch}) as {me}: {a}"),
                got.map_or(Value::Null, Value::String),
                w,
            );
        }
    }
    for n in v["notAccepted"].as_array().unwrap() {
        let seq = n["seq"].as_i64().unwrap();
        ck.eq(
            || format!("not accepted #{seq}"),
            not_accepted(seq).into(),
            &n["text"],
        );
    }

    let shown: Vec<&String> = ck.bad.iter().take(25).collect();
    assert!(
        ck.bad.is_empty(),
        "{} of {} checks differ from TypeScript:\n{}",
        ck.bad.len(),
        ck.count,
        shown
            .iter()
            .map(|s| s.as_str())
            .collect::<Vec<_>>()
            .join("\n")
    );
    println!("send_l: {} checks match TypeScript", ck.count);
}
