//! The fold must build exactly the state TypeScript builds. Vectors come from
//! `vectors/fold.ts` over real fold() inputs recorded from the TS test suite.

use std::io::Read;

use kiwi_core::ChannelState;
use kiwi_core::wire::Message;
use serde_json::Value;

fn cases() -> Vec<Value> {
    let gz = include_bytes!("../vectors/fold.json.gz");
    let mut text = String::new();
    flate2::read::GzDecoder::new(&gz[..])
        .read_to_string(&mut text)
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

/// Every recorded message reads into kiwi-proto's typed Message, and converts from it to the
/// fold's Message exactly as if read straight from JSON: kiwi-proto keeps odd events whole.
#[test]
fn proto_messages_convert_to_fold_messages() {
    let mut n = 0;
    let mut bad = Vec::new();
    for c in &cases() {
        let test = c["test"].as_str().unwrap_or("?");
        for m in c["messages"].as_array().unwrap() {
            n += 1;
            let direct: Message = serde_json::from_value(m.clone()).unwrap();
            let typed: kiwi_proto::message::Message = match serde_json::from_value(m.clone()) {
                Ok(t) => t,
                Err(e) => {
                    bad.push(format!("{test}: message {}: {e}", m["seq"]));
                    continue;
                }
            };
            match Message::try_from(&typed) {
                Ok(via) if via == direct => {}
                Ok(_) => bad.push(format!("{test}: message {} changes", m["seq"])),
                Err(e) => bad.push(format!("{test}: message {}: {e}", m["seq"])),
            }
        }
    }
    assert!(n > 10_000);
    assert!(bad.is_empty(), "{} of {n}:\n{}", bad.len(), bad.join("\n"));
}

/// Every state TypeScript folds reads into ChannelState and writes back the same JSON,
/// and every message reads as a Message: the types hold everything the fold keeps.
#[test]
fn state_and_message_types_round_trip() {
    let cases = cases();
    assert!(cases.len() > 1000);
    let mut bad = Vec::new();
    for c in &cases {
        let test = c["test"].as_str().unwrap_or("?");
        for m in c["messages"].as_array().unwrap() {
            match serde_json::from_value::<Message>(m.clone()) {
                Ok(read) => {
                    // A `re` that isn't an array reads as none on purpose (hardening tests send one).
                    let odd_re = m.get("re").is_some_and(|r| !r.is_array());
                    if !odd_re && serde_json::to_value(&read).unwrap() != *m {
                        bad.push(format!(
                            "{test}: message {} changes on a round trip",
                            m["seq"]
                        ));
                    }
                }
                Err(e) => bad.push(format!("{test}: message {}: {e}", m["seq"])),
            }
        }
        match serde_json::from_value::<ChannelState>(c["state"].clone()) {
            Ok(s) => {
                let back = serde_json::to_value(&s).unwrap();
                if back != c["state"] {
                    let keys = c["state"].as_object().unwrap();
                    let diff: Vec<&String> = keys
                        .keys()
                        .filter(|k| back.get(k.as_str()) != keys.get(k.as_str()))
                        .collect();
                    bad.push(format!("{test}: state changes on a round trip in {diff:?}"));
                }
            }
            Err(e) => bad.push(format!("{test}: state: {e}")),
        }
    }
    bad.dedup();
    assert!(
        bad.is_empty(),
        "{} problems, first: {:#?}",
        bad.len(),
        &bad[..bad.len().min(15)]
    );
}

/// Where two JSON values first differ, as a path.
fn first_diff(path: &str, a: &Value, b: &Value, out: &mut Vec<String>) {
    if out.len() >= 3 || a == b {
        return;
    }
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            for k in x.keys().chain(y.keys().filter(|k| !x.contains_key(*k))) {
                let (va, vb) = (
                    x.get(k).unwrap_or(&Value::Null),
                    y.get(k).unwrap_or(&Value::Null),
                );
                if x.get(k) != y.get(k) {
                    if x.get(k).is_none() || y.get(k).is_none() {
                        out.push(format!(
                            "{path}.{k}: rust {} / ts {}",
                            short(x.get(k)),
                            short(y.get(k))
                        ));
                    } else {
                        first_diff(&format!("{path}.{k}"), va, vb, out);
                    }
                }
            }
        }
        (Value::Array(x), Value::Array(y)) if x.len() == y.len() => {
            for (i, (va, vb)) in x.iter().zip(y).enumerate() {
                first_diff(&format!("{path}[{i}]"), va, vb, out);
            }
        }
        _ => out.push(format!(
            "{path}: rust {} / ts {}",
            short(Some(a)),
            short(Some(b))
        )),
    }
}

fn short(v: Option<&Value>) -> String {
    match v {
        None => "(absent)".to_owned(),
        Some(v) => {
            let s = v.to_string();
            if s.len() > 160 {
                format!("{}…", s.chars().take(160).collect::<String>())
            } else {
                s
            }
        }
    }
}

/// Fold one recorded case the way TypeScript did.
fn fold_case(c: &Value) -> Value {
    use kiwi_core::state::fold::fold;
    use kiwi_core::state::types::{GuardFloor, RoomsFloor, Roster};
    let messages: Vec<Message> = serde_json::from_value(c["messages"].clone()).unwrap();
    let roster: Roster = serde_json::from_value(c["roster"].clone()).unwrap();
    // A floor TS reads only through `.since`: one that doesn't parse reads as none.
    let rooms: Option<RoomsFloor> = serde_json::from_value(c["roomsFloor"].clone())
        .ok()
        .flatten();
    let guard: Option<GuardFloor> = serde_json::from_value(c["guardFloor"].clone())
        .ok()
        .flatten();
    let now = c["now"].as_i64().unwrap();
    let state = fold(&messages, &roster, now, rooms.as_ref(), guard.as_ref());
    serde_json::to_value(&state).unwrap()
}

/// A case with a message whose `re` isn't an array.
fn odd_re(c: &Value) -> bool {
    c["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m.get("re").is_some_and(|r| !r.is_array()))
}

/// The Rust fold builds the state TypeScript recorded, case by case.
#[test]
fn fold_matches_typescript() {
    let cases = cases();
    let only = std::env::var("FOLD_CASE").ok();
    let mut matched = 0;
    let mut outside: Vec<String> = Vec::new();
    let mut bad: Vec<String> = Vec::new();
    let mut by_key: std::collections::BTreeMap<String, usize> = Default::default();
    for (i, c) in cases.iter().enumerate() {
        if only.as_deref().is_some_and(|o| o != i.to_string()) {
            continue;
        }
        let test = c["test"].as_str().unwrap_or("?");
        let got = std::panic::catch_unwind(|| fold_case(c));
        let got = match got {
            Ok(g) => g,
            Err(e) => {
                let why = e
                    .downcast_ref::<String>()
                    .cloned()
                    .or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string()))
                    .unwrap_or_default();
                *by_key.entry("PANIC".to_owned()).or_default() += 1;
                bad.push(format!("#{i} {test}: panicked: {why}"));
                continue;
            }
        };
        if got == c["state"] {
            matched += 1;
            continue;
        }
        if odd_re(c) {
            // TS throws on `(m.re ?? []).filter` for a `re` that isn't an array and marks the
            // message "malformed message"; `Message` reads such a `re` as none, so the fold
            // never sees it. Outside the fold: the wire type decides.
            outside.push(format!("#{i} {test}"));
            continue;
        }
        let mut diffs = Vec::new();
        first_diff("", &got, &c["state"], &mut diffs);
        if let (Some(g), Some(t)) = (got.as_object(), c["state"].as_object()) {
            for k in t.keys().chain(g.keys()) {
                if g.get(k) != t.get(k) {
                    *by_key.entry(k.clone()).or_default() += 1;
                }
            }
        }
        bad.push(format!("#{i} {test}: {}", diffs.join(" | ")));
    }
    let total = if only.is_some() { 1 } else { cases.len() };
    eprintln!("fold: {matched} of {total} cases match");
    eprintln!("differ for a reason outside the fold (a `re` that isn't an array): {outside:?}");
    eprintln!("differing keys (cases): {by_key:?}");
    for b in bad.iter().take(40) {
        eprintln!("  {b}");
    }
    assert!(
        outside.len() <= 1,
        "more odd-`re` cases than the one hardening test"
    );
    assert_eq!(matched + outside.len(), total, "{} cases differ", bad.len());
}

/// `folded` publishes the state `fold` builds, and stepping on with the second half of
/// a log (when it can) lands on the same state as folding all of it.
#[test]
fn folded_steps_on_like_fold() {
    use kiwi_core::state::fold_on::folded;
    use kiwi_core::state::types::{GuardFloor, RoomsFloor, Roster};
    let cases = cases();
    let (mut whole, mut stepped, mut declined) = (0, 0, 0);
    let mut bad: Vec<String> = Vec::new();
    for (i, c) in cases.iter().enumerate() {
        if odd_re(c) {
            continue;
        }
        let test = c["test"].as_str().unwrap_or("?");
        let messages: Vec<Message> = serde_json::from_value(c["messages"].clone()).unwrap();
        let roster: Roster = serde_json::from_value(c["roster"].clone()).unwrap();
        let rooms: Option<RoomsFloor> = serde_json::from_value(c["roomsFloor"].clone())
            .ok()
            .flatten();
        let guard: Option<GuardFloor> = serde_json::from_value(c["guardFloor"].clone())
            .ok()
            .flatten();
        let now = c["now"].as_i64().unwrap();
        let all = folded(
            &messages,
            &roster,
            now,
            rooms.as_ref(),
            guard.as_ref(),
            None,
            false,
        );
        if serde_json::to_value(all.state()).unwrap() == c["state"] {
            whole += 1;
        } else {
            bad.push(format!("#{i} {test}: folded(all) differs"));
        }
        let half = messages.len() / 2;
        let mut on = folded(
            &messages[..half],
            &roster,
            now,
            rooms.as_ref(),
            guard.as_ref(),
            None,
            false,
        );
        match on.next(&messages[half..], now) {
            None => declined += 1,
            Some(s) => {
                let got = serde_json::to_value(s).unwrap();
                if got == c["state"] {
                    stepped += 1;
                } else {
                    let mut diffs = Vec::new();
                    first_diff("", &got, &c["state"], &mut diffs);
                    bad.push(format!(
                        "#{i} {test}: stepped on differs: {}",
                        diffs.join(" | ")
                    ));
                }
            }
        }
    }
    eprintln!(
        "folded: {whole} whole match; {stepped} stepped on and match; {declined} declined to step on"
    );
    for b in bad.iter().take(30) {
        eprintln!("  {b}");
    }
    assert!(bad.is_empty(), "{} folded cases differ", bad.len());
}

#[test]
fn a_base_that_still_holds_deleted_words_loses_them() {
    use kiwi_core::state::fold::fold_with_base;
    use kiwi_core::state::types::{DutyNote, FoldBase, Roster};
    let (mut heads, mut answers, mut rooms) = (0, 0, 0);
    for c in cases()
        .iter()
        .filter(|c| c["test"] == "deleted-words.test.ts")
    {
        let messages: Vec<Message> = serde_json::from_value(c["messages"].clone()).unwrap();
        let roster: Roster = serde_json::from_value(c["roster"].clone()).unwrap();
        let mut base: FoldBase = serde_json::from_value(c["base"].clone()).unwrap();
        let gone: Vec<i64> = base.deleted.iter().map(|(seq, _)| *seq).collect();
        for h in base.ask_heads.iter_mut().flatten() {
            if gone.contains(&h.id) {
                h.words = "code 4711".into();
                heads += 1;
            }
        }
        for n in base
            .off_duty
            .iter_mut()
            .flatten()
            .flat_map(|o| &mut o.notes)
        {
            if let DutyNote::Answer { seq, said, .. } = n
                && gone.contains(seq)
            {
                *said = "code 4711".into();
                answers += 1;
            }
        }
        for r in &mut base.rooms {
            if r.spec.is_some_and(|ask| gone.contains(&ask)) {
                r.name = "paint-code-4711".into();
                rooms += 1;
            }
        }
        let state = fold_with_base(
            &messages[messages.len() / 2..],
            &roster,
            c["now"].as_i64().unwrap(),
            None,
            None,
            Some(&base),
            None,
        );
        let got = serde_json::to_value(state).unwrap();
        assert_eq!(got["askHeads"], c["state"]["askHeads"]);
        assert_eq!(got["rooms"], c["state"]["rooms"]);
        assert_eq!(got["offDuty"], c["state"]["offDuty"]);
    }
    assert!(
        heads > 0 && answers > 0 && rooms > 0,
        "{heads} heads, {answers} answers, {rooms} rooms"
    );
}

/// The base a fold hands to `keep` is the one TypeScript hands over, and a fold that
/// resumes from the recorded base builds the state TypeScript built from it.
#[test]
fn fold_base_matches_typescript() {
    use kiwi_core::state::fold::fold_with_base;
    use kiwi_core::state::types::{FoldBase, GuardFloor, RoomsFloor, Roster};
    let cases = cases();
    let (mut kept_ok, mut based_ok, mut outside) = (0, 0, 0);
    let mut bad: Vec<String> = Vec::new();
    for (i, c) in cases.iter().enumerate() {
        let test = c["test"].as_str().unwrap_or("?");
        let messages: Vec<Message> = serde_json::from_value(c["messages"].clone()).unwrap();
        let roster: Roster = serde_json::from_value(c["roster"].clone()).unwrap();
        let rooms: Option<RoomsFloor> = serde_json::from_value(c["roomsFloor"].clone())
            .ok()
            .flatten();
        let guard: Option<GuardFloor> = serde_json::from_value(c["guardFloor"].clone())
            .ok()
            .flatten();
        let now = c["now"].as_i64().unwrap();
        let half = messages.len() / 2;
        let mut base: Option<FoldBase> = None;
        let mut keep = |b: FoldBase| base = Some(b);
        fold_with_base(
            &messages[..half],
            &roster,
            now,
            rooms.as_ref(),
            guard.as_ref(),
            None,
            Some(&mut keep),
        );
        let got = serde_json::to_value(base.unwrap()).unwrap();
        let odd = odd_re(c);
        if got == c["base"] {
            kept_ok += 1;
        } else if odd
            && half > 0
            && c["messages"].as_array().unwrap()[..half]
                .iter()
                .any(|m| m.get("re").is_some_and(|r| !r.is_array()))
        {
            outside += 1;
        } else {
            let mut diffs = Vec::new();
            first_diff("", &got, &c["base"], &mut diffs);
            bad.push(format!(
                "#{i} {test}: kept base differs: {}",
                diffs.join(" | ")
            ));
        }
        let given: FoldBase = match serde_json::from_value(c["base"].clone()) {
            Ok(b) => b,
            Err(e) => {
                bad.push(format!("#{i} {test}: recorded base doesn't read: {e}"));
                continue;
            }
        };
        let want = c.get("based").unwrap_or(&c["state"]);
        let state = fold_with_base(
            &messages,
            &roster,
            now,
            rooms.as_ref(),
            guard.as_ref(),
            Some(&given),
            None,
        );
        let got = serde_json::to_value(state).unwrap();
        if got == *want {
            based_ok += 1;
        } else if odd {
            outside += 1;
        } else {
            let mut diffs = Vec::new();
            first_diff("", &got, want, &mut diffs);
            bad.push(format!(
                "#{i} {test}: resumed state differs: {}",
                diffs.join(" | ")
            ));
        }
    }
    eprintln!(
        "fold base: {kept_ok} of {} kept bases match; {based_ok} resumed states match; {outside} odd-`re` differences",
        cases.len()
    );
    for b in bad.iter().take(30) {
        eprintln!("  {b}");
    }
    assert!(bad.is_empty(), "{} base cases differ", bad.len());
}
