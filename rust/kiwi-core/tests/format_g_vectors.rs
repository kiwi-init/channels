//! The message, lead, hold, charter and hand-over lines must say exactly what TypeScript
//! says. Vectors come from `vectors/format_g.ts` (run with bun from the repo root) over the
//! messages and channel states recorded in `vectors/fold.json.gz`, patched states, and
//! made-up messages.

use std::io::Read;

use kiwi_core::ChannelState;
use kiwi_core::format::{
    charter_lines, delivered_message, handed_note, hold_line, lead_line, message_head,
};
use kiwi_core::state::asks::handed_to;
use kiwi_core::wire::{Message, Trust};
use serde_json::Value;

const THROWS: &str = "(throws)";
const MIN: i64 = 60_000;

fn gunzip(gz: &[u8]) -> Value {
    let mut text = String::new();
    flate2::read::GzDecoder::new(gz)
        .read_to_string(&mut text)
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

struct Check {
    bad: Vec<String>,
    count: usize,
}

impl Check {
    fn eq(&mut self, what: impl FnOnce() -> String, got: Option<String>, want: &Value) {
        if want.as_str() == Some(THROWS) {
            return;
        }
        self.count += 1;
        let got = got.map_or(Value::Null, Value::String);
        if got != *want {
            self.bad
                .push(format!("{}\n  got:  {got}\n  want: {want}", what()));
        }
    }
}

fn state_of(v: &Value) -> ChannelState {
    serde_json::from_value(v.clone()).unwrap()
}

fn message(v: &Value) -> Message {
    serde_json::from_value(v.clone()).unwrap()
}

fn trust(v: &Value) -> Option<Trust> {
    serde_json::from_value(v.clone()).unwrap()
}

fn names(v: &Value) -> Vec<Option<String>> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_str().map(str::to_owned))
        .collect()
}

/// `lines(state, named, now)` in format_g.ts.
fn check_lines(ck: &mut Check, at: &str, state: &ChannelState, want: &Value) {
    let now = want["now"].as_i64().unwrap();
    let named: Vec<String> = names(&want["named"]).into_iter().flatten().collect();
    for (k, me) in named.iter().enumerate() {
        ck.eq(
            || format!("{at}: leadLine({me})"),
            lead_line(state, me),
            &want["lead"][k],
        );
        let first = handed_to(state, me).first().map(|h| h.ask.seq);
        let shown: Vec<i64> = first.into_iter().collect();
        ck.eq(
            || format!("{at}: handedNote({me})"),
            handed_note(state, me, "kiwi", &[], now),
            &want["handed"][k][0],
        );
        ck.eq(
            || format!("{at}: handedNote({me}, shown {shown:?})"),
            handed_note(state, me, "mc -c x", &shown, now + 7 * MIN),
            &want["handed"][k][1],
        );
    }
    ck.eq(
        || format!("{at}: holdLine"),
        hold_line(state, now),
        &want["hold"][0],
    );
    ck.eq(
        || format!("{at}: holdLine 3d later"),
        hold_line(state, now + 3 * 24 * 60 * MIN),
        &want["hold"][1],
    );
    ck.eq(
        || format!("{at}: charterLines"),
        charter_lines(state),
        &want["charter"],
    );
}

#[test]
fn format_g_matches_typescript() {
    let cases = gunzip(include_bytes!("../vectors/fold.json.gz"));
    let cases = cases.as_array().unwrap();
    let v = gunzip(include_bytes!("../vectors/format_g.json.gz"));
    let mut ck = Check {
        bad: Vec::new(),
        count: 0,
    };

    // Every recorded message, delivered to a few seats.
    let recorded = v["recorded"].as_array().unwrap();
    assert!(recorded.len() > 1000);
    for r in recorded {
        let i = r["case"].as_u64().unwrap() as usize;
        let c = &cases[i];
        let test = c["test"].as_str().unwrap_or("?");
        let state = state_of(&c["state"]);
        let mes = names(&r["mes"]);
        for x in r["msgs"].as_array().unwrap() {
            if x.is_null() {
                continue;
            }
            let at = x["at"].as_u64().unwrap() as usize;
            let m = message(&c["messages"][at]);
            let t = trust(&x["trust"]);
            for (k, me) in mes.iter().enumerate() {
                ck.eq(
                    || format!("{test} (case {i}) #{} to {me:?}", m.seq),
                    Some(delivered_message(
                        &m,
                        "kiwi",
                        t,
                        Some(&state),
                        me.as_deref(),
                    )),
                    &x["seen"][k],
                );
            }
            ck.eq(
                || format!("{test} (case {i}) #{} bare", m.seq),
                Some(delivered_message(&m, "mc", None, None, None)),
                &x["bare"],
            );
            if !x["odd"].is_null() {
                let odd = trust(&x["odd"][0]);
                ck.eq(
                    || format!("{test} (case {i}) #{} head as {odd:?}", m.seq),
                    Some(message_head(&m, odd, Some(&state), mes[1].as_deref())),
                    &x["odd"][1],
                );
            }
        }
        check_lines(&mut ck, &format!("{test} (case {i})"), &state, &r["lines"]);
    }

    // Recorded states with fields patched in.
    let patched = v["patched"].as_array().unwrap();
    assert!(!patched.is_empty());
    for p in patched {
        let i = p["case"].as_u64().unwrap() as usize;
        let mut json = cases[i]["state"].clone();
        for (k, x) in p["patch"].as_object().unwrap() {
            json[k] = x.clone();
        }
        let state = state_of(&json);
        let at = format!("case {i} patched {}", p["patch"]);
        check_lines(&mut ck, &at, &state, &p["lines"]);
        for r in p["replies"].as_array().unwrap() {
            let m = message(&r["m"]);
            for pair in r["seen"].as_array().unwrap() {
                let me = pair[0].as_str().unwrap();
                ck.eq(
                    || format!("{at}: reply #{} to {me}", m.seq),
                    Some(delivered_message(&m, "kiwi", None, Some(&state), Some(me))),
                    &pair[1],
                );
            }
        }
    }

    // Made-up messages, with no state and over a few recorded ones.
    let synth = v["synth"].as_array().unwrap();
    assert!(synth.len() > 1);
    for s in synth {
        let state = s["case"]
            .as_u64()
            .map(|i| state_of(&cases[i as usize]["state"]));
        let mes = names(&s["mes"]);
        for x in s["msgs"].as_array().unwrap() {
            let m = message(&x["m"]);
            let t = state.as_ref().and_then(|st| st.trust.get(&m.seq).copied());
            for (k, me) in mes.iter().enumerate() {
                ck.eq(
                    || format!("made-up #{} in case {} to {me:?}", m.seq, s["case"]),
                    Some(delivered_message(
                        &m,
                        "kiwi -c pics --as eye",
                        t,
                        state.as_ref(),
                        me.as_deref(),
                    )),
                    &x["seen"][k],
                );
            }
            for (k, odd) in [Trust::Forged, Trust::Refused, Trust::Verified]
                .into_iter()
                .enumerate()
            {
                ck.eq(
                    || format!("made-up #{} head as {odd:?}", m.seq),
                    Some(message_head(
                        &m,
                        Some(odd),
                        state.as_ref(),
                        mes[1].as_deref(),
                    )),
                    &x["heads"][k],
                );
            }
        }
    }

    assert!(ck.count > 50_000, "only {} checks", ck.count);
    assert!(
        ck.bad.is_empty(),
        "{} of {} differ, first: {:#?}",
        ck.bad.len(),
        ck.count,
        &ck.bad[..ck.bad.len().min(12)]
    );
}
