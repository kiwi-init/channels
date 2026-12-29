//! The record readers must answer exactly what TypeScript answers. Vectors come from
//! `vectors/records_i.ts`: real member records, delegations, settings and sealed snapshots
//! (TypeScript signs and seals them; kiwi-proto checks them here), over the rosters,
//! floors and fold bases recorded in `vectors/fold.json.gz`.

use std::io::Read;
use std::sync::OnceLock;

use kiwi_core::base_wire::{base_from_wire, from_wire, readable_wire, to_wire, well_formed_wire};
use kiwi_core::delegation::{delegated_member, read_delegation};
use kiwi_core::member_record::{
    RecordMember, delegated_record, name_char, newest_record, read_record,
};
use kiwi_core::settings::{guard, rooms};
use kiwi_core::snapshot::{open_snapshot, read_snapshot, well_formed_snapshot};
use kiwi_core::state::types::FoldBase;
use kiwi_proto::halves::Sent;
use kiwi_proto::identity::verify;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

fn gunzip(gz: &[u8]) -> Value {
    let mut text = String::new();
    flate2::read::GzDecoder::new(gz)
        .read_to_string(&mut text)
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

fn vectors() -> &'static Value {
    static V: OnceLock<Value> = OnceLock::new();
    V.get_or_init(|| gunzip(include_bytes!("../vectors/records_i.json.gz")))
}

fn fold_cases() -> &'static Value {
    static V: OnceLock<Value> = OnceLock::new();
    V.get_or_init(|| gunzip(include_bytes!("../vectors/fold.json.gz")))
}

fn list(k: &str) -> &'static Vec<Value> {
    vectors()[k].as_array().unwrap()
}

fn json<T: Serialize>(t: &T) -> Value {
    serde_json::to_value(t).unwrap()
}

/// What TypeScript answered, as the Rust type writes it back: None where it doesn't read
/// as that type at all (Rust gives none of those: see member_record.rs).
fn as_rust<T: Serialize + DeserializeOwned>(ts: &Value) -> Option<Value> {
    if ts.is_null() {
        return None;
    }
    let t: T = serde_json::from_value(ts.clone()).ok()?;
    let back = json(&t);
    (back == *ts).then_some(back)
}

/// A vector's expected base: "base" stands for the fold case's own.
fn expected_base(case: &Value, got: &Value) -> Value {
    if got == "base" {
        fold_cases()[case.as_u64().unwrap() as usize]["base"].clone()
    } else {
        got.clone()
    }
}

fn report(what: &str, n: usize, bad: &[String]) {
    assert!(n > 0, "no {what} vectors");
    assert!(
        bad.is_empty(),
        "{what}: {} of {n} differ:\n{}",
        bad.len(),
        bad.iter().take(20).cloned().collect::<Vec<_>>().join("\n")
    );
}

#[test]
fn names_take_every_letter_and_number_javascript_does() {
    let ranges: Vec<(u32, u32)> = list("nameRanges")
        .iter()
        .map(|r| (r[0].as_u64().unwrap() as u32, r[1].as_u64().unwrap() as u32))
        .collect();
    let mut bad = Vec::new();
    let mut next = 0;
    for c in (0..=0x10ffff).filter_map(char::from_u32) {
        let u = c as u32;
        while next < ranges.len() && ranges[next].1 < u {
            next += 1;
        }
        let js = next < ranges.len() && ranges[next].0 <= u || matches!(c, '_' | '.' | '-');
        if name_char(c) != js {
            bad.push(format!("U+{u:04X}: js {js}"));
        }
    }
    report("name characters", 0x10f800, &bad);
}

#[test]
fn member_records_read_as_typescript_reads_them() {
    let mut bad = Vec::new();
    let mut read_some = 0;
    let mut delegated = 0;
    for (i, c) in list("records").iter().enumerate() {
        let s = |k: &str| c[k].as_str().unwrap();
        let got = read_record(s("raw"), s("room"), s("pk"), s("ownerPk"), Sent::verify);
        let want = c["out"]
            .get("member")
            .and_then(as_rust::<RecordMember>)
            .map(|member| {
                (
                    member,
                    c["out"]["signer"].clone(),
                    c["out"]["fields"].clone(),
                )
            });
        let got_json = got.as_ref().map(|r| {
            (
                json(&r.member),
                Value::from(r.signer.clone()),
                json(&r.fields),
            )
        });
        if got_json != want {
            bad.push(format!(
                "record {i}: {}\n  got  {got_json:?}\n  want {:?}",
                s("raw"),
                c["out"]
            ));
            continue;
        }
        let Some(read) = got else { continue };
        read_some += 1;
        for d in c["delegated"].as_array().into_iter().flatten() {
            delegated += 1;
            let room = s("room");
            let Some(del) = read_delegation(&d["d"], room, s("ownerPk"), verify) else {
                bad.push(format!("record {i}: delegation doesn't read"));
                continue;
            };
            if delegated_member(&read, &del) != d["ok"].as_bool().unwrap() {
                bad.push(format!("record {i}: delegatedMember differs"));
            }
            let rec = delegated_record(&read, Some(&del)).map(|m| json(&m));
            if rec != as_rust::<RecordMember>(&d["record"]) {
                bad.push(format!(
                    "record {i}: delegatedRecord {rec:?} vs {}",
                    d["record"]
                ));
            }
        }
    }
    assert!(
        read_some > 700 && delegated > 20,
        "{read_some} read, {delegated} delegated"
    );
    report("member records", list("records").len(), &bad);
}

#[test]
fn delegations_read_as_typescript_reads_them() {
    let mut bad = Vec::new();
    for (i, c) in list("delegations").iter().enumerate() {
        let got = read_delegation(
            &c["x"],
            c["room"].as_str().unwrap(),
            c["ownerPk"].as_str().unwrap(),
            verify,
        )
        .map(|d| json(&d));
        let want = (!c["out"].is_null()).then(|| c["out"].clone());
        if got != want {
            bad.push(format!("delegation {i}: {}: got {got:?}", c["x"]));
        }
    }
    report("delegations", list("delegations").len(), &bad);
}

#[test]
fn the_newest_record_is_the_one_typescript_keeps() {
    let mut bad = Vec::new();
    for (i, c) in list("newest").iter().enumerate() {
        let read = |v: &Value| -> Option<RecordMember> {
            (!v.is_null()).then(|| serde_json::from_value(v.clone()).unwrap())
        };
        let seen = read(&c["seen"]);
        let served = read(&c["served"]).unwrap();
        let got = newest_record(seen.as_ref(), &served, c["leaving"].as_bool().unwrap());
        let after = got.remember.clone().or(seen);
        if json(&got.member) != c["member"]
            || after.map(|m| json(&m)) != read(&c["after"]).map(|m| json(&m))
        {
            bad.push(format!("newest {i}: {c}\n  got {got:?}"));
        }
    }
    report("newest records", list("newest").len(), &bad);
}

#[test]
fn settings_floors_read_as_typescript_reads_them() {
    let mut bad = Vec::new();
    for (i, c) in list("settings").iter().enumerate() {
        let r = rooms(&c["settings"])
            .map(|r| json(&r))
            .unwrap_or(Value::Null);
        let g = guard(&c["settings"])
            .map(|g| json(&g))
            .unwrap_or(Value::Null);
        if r != c["rooms"] {
            bad.push(format!(
                "settings {i} rooms: {}\n  got {r}\n  want {}",
                c["settings"], c["rooms"]
            ));
        }
        if g != c["guard"] {
            bad.push(format!(
                "settings {i} guard: {}\n  got {g}\n  want {}",
                c["settings"], c["guard"]
            ));
        }
    }
    report("settings", list("settings").len(), &bad);
}

/// Every recorded base reads as a FoldBase and writes back the same JSON, goes on the wire
/// as TypeScript puts it, and comes back.
#[test]
fn fold_bases_go_on_the_wire_and_back_as_typescript_does() {
    let mut bad = Vec::new();
    for c in list("wires") {
        let k = &c["case"];
        let base_json = &fold_cases()[k.as_u64().unwrap() as usize]["base"];
        let base: FoldBase = match serde_json::from_value(base_json.clone()) {
            Ok(b) => b,
            Err(e) => {
                bad.push(format!("case {k}: base doesn't read: {e}"));
                continue;
            }
        };
        if json(&base) != *base_json {
            bad.push(format!("case {k}: base changes on a round trip"));
        }
        let wire = to_wire(&base);
        if wire != c["wire"] {
            bad.push(format!("case {k}: toWire differs"));
        }
        let from = from_wire(&c["wire"]).map(|b| json(&b));
        if from.as_ref() != Some(&expected_base(k, &c["from"])) {
            bad.push(format!("case {k}: fromWire differs"));
        }
        let kept = base_from_wire(&c["wire"]).map(|b| json(&b));
        let want = (!c["kept"].is_null()).then(|| expected_base(k, &c["kept"]));
        if kept != want {
            bad.push(format!("case {k}: baseFromWire differs"));
        }
    }
    report("wires", list("wires").len(), &bad);
}

#[test]
fn odd_stored_bases_are_checked_as_typescript_checks_them() {
    let mut bad = Vec::new();
    for c in list("wireChecks") {
        let n = c["n"].as_i64().unwrap();
        if well_formed_wire(&c["wire"], n) != c["wellFormed"].as_bool().unwrap() {
            bad.push(format!(
                "{} (case {}): wellFormedWire differs",
                c["name"], c["case"]
            ));
        }
        let kept = base_from_wire(&c["wire"]).map(|b| json(&b));
        let want = (!c["kept"].is_null()).then(|| expected_base(&c["case"], &c["kept"]));
        if kept != want.and_then(|w| as_rust::<FoldBase>(&w)) {
            bad.push(format!(
                "{} (case {}): baseFromWire differs",
                c["name"], c["case"]
            ));
        }
    }
    report("wire checks", list("wireChecks").len(), &bad);
}

#[test]
fn sealed_snapshots_open_as_typescript_opens_them() {
    let v = vectors();
    let owner = v["ownerPk"].as_str().unwrap();
    let keys = v["keys"].as_object().unwrap();
    let room = "ab".repeat(16);
    let mut bad = Vec::new();
    let mut opened = 0;
    for c in list("snapshots") {
        let name = c["name"].as_str().unwrap_or("sealed");
        let want = (!c["opened"].is_null())
            .then(|| expected_base(&c["case"], &c["opened"]))
            .and_then(|w| as_rust::<FoldBase>(&w));
        opened += usize::from(want.is_some());
        if well_formed_snapshot(&c["env"]) != c["wellFormed"].as_bool().unwrap() {
            bad.push(format!(
                "{name} (case {}): wellFormedSnapshot differs",
                c["case"]
            ));
        }
        let read = read_snapshot(
            c["plain"].as_str().unwrap(),
            &room,
            c["n"].as_i64().unwrap(),
        )
        .map(|b| json(&b));
        if read != want {
            bad.push(format!(
                "{name} (case {}): read_snapshot differs",
                c["case"]
            ));
        }
        let got = open_snapshot(&room, owner, keys, &c["env"]).map(|b| json(&b));
        if got != want {
            bad.push(format!(
                "{name} (case {}): open_snapshot differs",
                c["case"]
            ));
        }
    }
    assert!(opened > 20, "{opened} opened");
    for c in list("sealedCases") {
        let want = (!c["opened"].is_null())
            .then(|| expected_base(&c["case"], &c["opened"]))
            .and_then(|w| as_rust::<FoldBase>(&w));
        let got = open_snapshot(
            &room,
            c["ownerPk"].as_str().unwrap(),
            c["keys"].as_object().unwrap(),
            &c["env"],
        )
        .map(|b| json(&b));
        if got != want {
            bad.push(format!(
                "{}: open_snapshot {} where TypeScript {}",
                c["name"],
                if got.is_some() { "opens" } else { "refuses" },
                if want.is_some() { "opens" } else { "refuses" }
            ));
        }
    }
    report(
        "snapshots",
        list("snapshots").len() + list("sealedCases").len(),
        &bad,
    );
}

#[test]
fn snapshot_envelopes_and_wire_versions_read_as_typescript_reads_them() {
    let mut bad = Vec::new();
    for c in list("envelopes") {
        if well_formed_snapshot(&c["x"]) != c["wellFormed"].as_bool().unwrap() {
            bad.push(format!("envelope differs: {:.200}", c["x"].to_string()));
        }
    }
    for c in list("readable") {
        if readable_wire(&c["v"]) != c["ok"].as_bool().unwrap() {
            bad.push(format!("readableWire({}) differs", c["v"]));
        }
    }
    report("envelopes", list("envelopes").len(), &bad);
}

#[test]
fn record_members_feed_the_roster() {
    let m: kiwi_core::member_record::RecordMember = serde_json::from_value(serde_json::json!({
        "pk": "pk1", "xpk": "x1", "name": "ana", "owner": true, "at": 5, "active": true, "role": "lead"
    }))
    .unwrap();
    let rec: kiwi_core::state::types::MemberRecord = (&m).into();
    assert_eq!(
        serde_json::to_value(&rec).unwrap(),
        serde_json::to_value(&m).unwrap()
    );
    let roster = kiwi_core::member_record::roster_of_records(std::slice::from_ref(&m));
    assert_eq!(roster, kiwi_core::state::types::roster_of(&[rec]));
}
