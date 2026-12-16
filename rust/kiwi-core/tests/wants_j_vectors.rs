//! Which messages reach a seat (`wants`, with `narrows` and `waiting_task`) and the helpers
//! it leans on (`is_directed_at`, `is_for_agent`, `names_off_duty_lead`, `off_duty_leads`)
//! must answer exactly what TypeScript does. Vectors come from `vectors/wants_j.ts` (run with
//! bun from the repo root) over the messages and channel states recorded in
//! `vectors/fold.json.gz`, patched states, and made-up messages.

use std::io::Read;

use kiwi_core::ChannelState;
use kiwi_core::agent_state::{Delivery, narrows, waiting_task, wants};
use kiwi_core::client::{is_directed_at, is_for_agent};
use kiwi_core::duty::{names_off_duty_lead, off_duty_leads};
use kiwi_core::wire::Message;
use serde_json::Value;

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
    /// One character of a TS bit string: "1", "0", or "x" where TS threw (skipped).
    fn bit(&mut self, what: impl FnOnce() -> String, got: bool, want: Option<char>) {
        let want = match want {
            Some('1') => true,
            Some('0') => false,
            Some('x') => return,
            other => panic!("bad bit {other:?}: {}", what()),
        };
        self.count += 1;
        if got != want {
            self.bad.push(format!("{}: got {got}, want {want}", what()));
        }
    }

    fn eq(&mut self, what: impl FnOnce() -> String, got: Value, want: &Value) {
        self.count += 1;
        if got != *want {
            self.bad
                .push(format!("{}\n  got:  {got}\n  want: {want}", what()));
        }
    }
}

fn from<T: serde::de::DeserializeOwned>(v: &Value) -> T {
    serde_json::from_value(v.clone()).unwrap()
}

fn strings(v: &Value) -> Vec<String> {
    from(v)
}

/// `view(m, mes, ds, state)` in wants_j.ts: seat-major, a character per delivery.
fn check_view(
    ck: &mut Check,
    at: &str,
    m: &Message,
    mes: &[String],
    ds: &[Delivery],
    state: Option<&ChannelState>,
    want: &Value,
) {
    let want: Vec<char> = want.as_str().unwrap().chars().collect();
    assert_eq!(want.len(), mes.len() * ds.len(), "{at}");
    for (k, me) in mes.iter().enumerate() {
        for (j, d) in ds.iter().enumerate() {
            ck.bit(
                || format!("{at} #{} to {me} with {d:?}", m.seq),
                wants(me, m, state, d),
                want.get(k * ds.len() + j).copied(),
            );
        }
    }
}

/// `caseView(state, messages, withNull)` in wants_j.ts.
fn check_case(ck: &mut Check, at: &str, state: &ChannelState, messages: &Value, v: &Value) {
    let mes = strings(&v["mes"]);
    let ds: Vec<Delivery> = from(&v["ds"]);
    for (k, me) in mes.iter().enumerate() {
        ck.eq(
            || format!("{at}: waitingTask({me})"),
            waiting_task(state, me).map_or(Value::Null, Value::from),
            &v["waiting"][k],
        );
    }
    ck.eq(
        || format!("{at}: offDutyLeads"),
        Value::from(off_duty_leads(state)),
        &v["offDuty"],
    );
    for x in v["msgs"].as_array().unwrap() {
        if x.is_null() {
            continue;
        }
        let i = x["at"].as_u64().unwrap() as usize;
        let m: Message = from(&messages[i]);
        check_view(ck, at, &m, &mes, &ds, Some(state), &x["s"]);
        if let Some(n) = x.get("n") {
            check_view(ck, &format!("{at} (no state)"), &m, &mes, &ds, None, n);
            let dir: Vec<char> = x["dir"].as_str().unwrap().chars().collect();
            let for_: Vec<char> = x["for"].as_str().unwrap().chars().collect();
            for (k, me) in mes.iter().enumerate() {
                ck.bit(
                    || format!("{at} #{}: isDirectedAt({me})", m.seq),
                    is_directed_at(&m, me),
                    dir.get(k).copied(),
                );
                ck.bit(
                    || format!("{at} #{}: isForAgent({me})", m.seq),
                    is_for_agent(&m, me),
                    for_.get(k).copied(),
                );
            }
        }
        if !x["off"].is_null() {
            ck.eq(
                || format!("{at} #{}: namesOffDutyLead", m.seq),
                Value::Bool(names_off_duty_lead(state, &m)),
                &x["off"],
            );
        }
    }
}

#[test]
fn wants_j_matches_typescript() {
    let cases = gunzip(include_bytes!("../vectors/fold.json.gz"));
    let cases = cases.as_array().unwrap();
    let v = gunzip(include_bytes!("../vectors/wants_j.json.gz"));
    let mut ck = Check::default();

    // Every recorded message, over its recorded state and with none.
    let recorded = v["recorded"].as_array().unwrap();
    assert!(recorded.len() > 1000);
    for r in recorded {
        let i = r["case"].as_u64().unwrap() as usize;
        let c = &cases[i];
        let state: ChannelState = from(&c["state"]);
        let at = format!("{} (case {i})", c["test"].as_str().unwrap_or("?"));
        check_case(&mut ck, &at, &state, &c["messages"], r);
    }

    // Recorded states with a lead hand-over patched in.
    let patched = v["patched"].as_array().unwrap();
    assert!(!patched.is_empty());
    for p in patched {
        let i = p["case"].as_u64().unwrap() as usize;
        let mut json = cases[i]["state"].clone();
        for (k, x) in p["patch"].as_object().unwrap() {
            json[k] = x.clone();
        }
        let state: ChannelState = from(&json);
        let at = format!("case {i} patched {}", p["patch"]);
        check_case(&mut ck, &at, &state, &cases[i]["messages"], p);
    }

    // Made-up messages, with no state and over a few recorded ones.
    let made = v["made"].as_array().unwrap();
    assert!(made.len() > 1);
    for s in made {
        let state: Option<ChannelState> = s["case"]
            .as_u64()
            .map(|i| from(&cases[i as usize]["state"]));
        let mes = strings(&s["mes"]);
        let ds: Vec<Delivery> = from(&s["ds"]);
        let at = format!("made-up in case {}", s["case"]);
        for x in s["msgs"].as_array().unwrap() {
            let m: Message = from(&x["m"]);
            check_view(&mut ck, &at, &m, &mes, &ds, state.as_ref(), &x["s"]);
            if let (Some(st), false) = (&state, x["off"].is_null()) {
                ck.eq(
                    || format!("{at} #{}: namesOffDutyLead", m.seq),
                    Value::Bool(names_off_duty_lead(st, &m)),
                    &x["off"],
                );
            }
        }
    }

    for pair in v["narrowed"].as_array().unwrap() {
        let d: Delivery = from(&pair[0]);
        ck.eq(
            || format!("narrows({d:?})"),
            Value::Bool(narrows(&d)),
            &pair[1],
        );
    }

    assert!(ck.count > 1_000_000, "only {} checks", ck.count);
    assert!(
        ck.bad.is_empty(),
        "{} of {} differ, first: {:#?}",
        ck.bad.len(),
        ck.count,
        &ck.bad[..ck.bad.len().min(12)]
    );
}
