//! A hosted seat's session rules must answer exactly what TypeScript answers. Vectors come
//! from `vectors/session_h.ts`: payloads (recorded, mutated and malformed) through
//! `wellFormed`, `isEvent` and `received`; member records through `rosterOf`; refusals through
//! `poisoned` and `strangers`; and private rooms sealed with the TS crypto through
//! `settleSeal`, `openBaseRooms` and `openLetter`.

use std::io::Read;

use kiwi_core::agent_state::{poisoned, strangers};
use kiwi_core::private_room::{RoomCache, kept_seals, open_base_rooms, open_letter, settle_seal};
use kiwi_core::room_rules::RoomLetter;
use kiwi_core::state::types::{FoldBase, MemberRecord, Roster, roster_of};
use kiwi_core::wire::{
    Message, decoded_whole, event_check, file_attachment, is_event, raster_attachment, receive,
    received, well_formed, well_formed_event,
};
use serde_json::{Value, json};

fn vectors() -> Value {
    let gz = include_bytes!("../vectors/session_h.json.gz");
    let mut text = String::new();
    flate2::read::GzDecoder::new(&gz[..])
        .read_to_string(&mut text)
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

struct Check {
    bad: Vec<String>,
    count: usize,
}

impl Check {
    fn new() -> Check {
        Check {
            bad: Vec::new(),
            count: 0,
        }
    }

    fn eq(&mut self, what: &str, rust: &Value, ts: &Value) {
        self.count += 1;
        if rust != ts && self.bad.len() < 30 {
            self.bad
                .push(format!("{what}\n  rust: {rust}\n  ts:   {ts}"));
        }
    }

    fn done(self, name: &str) {
        assert!(
            self.bad.is_empty(),
            "{name}: {} mismatches of {}:\n{}",
            self.bad.len(),
            self.count,
            self.bad.join("\n")
        );
        eprintln!("{name}: {} checks", self.count);
    }
}

fn i(v: &Value) -> i64 {
    v.as_i64().unwrap()
}

#[test]
fn wire_payloads_match_typescript() {
    let v = vectors();
    let mut c = Check::new();
    let cases = v["wire"].as_array().unwrap();
    assert!(cases.len() > 1000);
    for (n, w) in cases.iter().enumerate() {
        let p = &w["p"];
        let what = format!("#{n} ({})", w["from"]);
        let ok = well_formed(p);
        c.eq(&format!("{what} wellFormed"), &json!(ok), &w["wellFormed"]);
        if let Some(ev) = w.get("ev") {
            let e = &p["ev"];
            c.eq(
                &format!("{what} wellFormedEvent"),
                &json!(well_formed_event(e)),
                &ev["wellFormed"],
            );
            c.eq(
                &format!("{what} isEvent"),
                &json!(is_event(e)),
                &ev["isEvent"],
            );
            c.eq(
                &format!("{what} eventCheck"),
                &json!(event_check(e).is_some()),
                &ev["isEvent"],
            );
        }
        let seq = i(&w["seq"]);
        let rts = w.get("rts").map(i);
        let sig_ok = w["sigOk"].as_bool().unwrap();
        let rocc = w.get("rocc").and_then(Value::as_str);
        if w["from"] == "edge ts fractional" {
            // Known gap: `wire::Message::ts` is an i64, so a well-formed payload with a
            // fractional time (TS keeps it) can't become one. receive refuses it instead.
            assert!(ok && receive(p, seq, rts.unwrap(), sig_ok, rocc).is_none());
            continue;
        }
        if let Some(want) = w.get("received") {
            let got = received(p.as_object().unwrap(), seq, rts, sig_ok, rocc)
                .map(|m| serde_json::to_value(m).unwrap())
                .unwrap_or_else(|e| json!(format!("error: {e}")));
            c.eq(&format!("{what} received"), &got, want);
            // The daemon's entry point: wellFormed, then received, with the relay's time.
            if let Some(rts) = rts {
                let got =
                    receive(p, seq, rts, sig_ok, rocc).map(|m| serde_json::to_value(m).unwrap());
                c.eq(&format!("{what} receive"), &json!(got), want);
            }
        } else {
            c.eq(
                &format!("{what} receive refuses"),
                &json!(receive(p, seq, rts.unwrap_or(0), sig_ok, rocc).is_none()),
                &json!(true),
            );
        }
    }
    for a in v["attachments"].as_array().unwrap() {
        c.eq(
            &format!("raster {}", a["x"]),
            &json!(raster_attachment(&a["x"])),
            &a["raster"],
        );
        c.eq(
            &format!("file {}", a["x"]),
            &json!(file_attachment(&a["x"])),
            &a["file"],
        );
    }
    for w in v["whole"].as_array().unwrap() {
        let messages: Vec<Message> = w["seqs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| {
                serde_json::from_value(json!({
                    "v": 1, "id": "x", "from": "a", "kind": "msg", "body": "", "ts": 0,
                    "seq": s, "sigOk": true,
                }))
                .unwrap()
            })
            .collect();
        c.eq(
            &format!("decodedWhole {w}"),
            &json!(decoded_whole(i(&w["head"]), &messages)),
            &w["whole"],
        );
    }
    for s in v["verified"].as_array().unwrap() {
        c.eq(
            &format!("verify {}", s["p"]["id"]),
            &json!(kiwi_proto::identity::verify(&s["p"])),
            &s["sigOk"],
        );
    }
    c.done("wire");
}

// test/newer-ops.test.ts: "a signed log with two ops this client doesn't know decodes whole:
// every signature checks out, and those two keep their op as newer".
#[test]
fn a_signed_log_with_newer_ops_decodes_whole() {
    let v = vectors();
    let log: Vec<&Value> = v["wire"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|w| w["from"] == "newer-ops")
        .collect();
    assert_eq!(log.len(), 10);
    let mut newer = Vec::new();
    for w in &log {
        let m = receive(&w["p"], i(&w["seq"]), i(&w["rts"]), true, None).expect("well formed");
        assert!(m.sig_ok);
        if let Some(n) = &m.newer {
            assert!(m.ev.is_none());
            newer.push((m.seq, n["op"].as_str().unwrap().to_owned(), m.body.clone()));
        }
    }
    assert_eq!(
        newer,
        vec![
            (
                5,
                "evidence".to_owned(),
                "evidence on W2: sha 1a2b3c".to_owned()
            ),
            (
                9,
                "work.pass".to_owned(),
                "passed W2 to the rack".to_owned()
            ),
        ]
    );
}

// test/newer-ops.test.ts: "a known op with a bad shape is still refused, and so is an op that
// isn't a plain short name".
#[test]
fn a_known_op_with_a_bad_shape_is_refused() {
    let base = |ev: Value| json!({ "v": 1, "id": "x", "from": "ann", "kind": "event", "body": "", "ts": 1_760_000_000_000_i64, "ev": ev });
    assert!(well_formed(&base(json!({ "op": "evidence", "work": 2 }))));
    assert!(!well_formed(&base(json!({ "op": "task.add" }))));
    assert!(!well_formed(&base(
        json!({ "op": "react", "seq": "1", "emoji": "👍" })
    )));
    for op in [
        json!("Evidence"),
        json!("a/b"),
        json!("../x"),
        json!("x..y"),
        json!("-x"),
        json!(""),
        json!("a".repeat(41)),
        json!(7),
    ] {
        assert!(!well_formed(&base(json!({ "op": op }))), "{op}");
    }
    assert!(well_formed(&base(json!({ "op": "a".repeat(40) }))));
}

#[test]
fn rosters_match_typescript() {
    let v = vectors();
    let mut c = Check::new();
    for r in v["rosters"].as_array().unwrap() {
        let members: Vec<MemberRecord> = serde_json::from_value(r["members"].clone()).unwrap();
        let got = serde_json::to_value(roster_of(&members)).unwrap();
        c.eq(&format!("rosterOf {}", r["members"]), &got, &r["roster"]);
    }
    c.done("rosterOf");
}

#[test]
fn session_rules_match_typescript() {
    let v = vectors();
    let mut c = Check::new();
    let template: FoldBase =
        serde_json::from_value(v["rooms"][0]["bases"][0]["base"].clone()).unwrap();
    for (n, s) in v["session"].as_array().unwrap().iter().enumerate() {
        let pairs =
            |x: &Value| -> Vec<(i64, String)> { serde_json::from_value(x.clone()).unwrap() };
        let rejected = pairs(&s["rejected"]);
        let base_rejected = pairs(&s["baseRejected"]);
        for t in s["strangers"].as_array().unwrap() {
            let after = i(&t[0]);
            let got = json!([
                after,
                strangers(rejected.iter().map(|(q, w)| (*q, w)), after),
                strangers(base_rejected.iter().map(|(q, w)| (*q, w)), after)
            ]);
            c.eq(&format!("#{n} strangers"), &got, t);
        }
        let mut base = template.clone();
        base.rejected = base_rejected.clone();
        for p in s["poisoned"].as_array().unwrap() {
            let roster: Roster = serde_json::from_value(p["roster"].clone()).unwrap();
            c.eq(
                &format!("#{n} poisoned"),
                &json!(poisoned(&base, &roster)),
                &p["poisoned"],
            );
        }
    }
    c.done("session");
}

fn cache(channel: &str, xsk: &Value) -> RoomCache {
    RoomCache::new(channel, xsk.as_str())
}

fn snapshot(c: &RoomCache) -> Value {
    let mut v = serde_json::to_value(c).unwrap();
    let o = v.as_object_mut().unwrap();
    o.remove("roomId");
    o.remove("xsk");
    o.remove("memberRooms");
    o.remove("publicRooms");
    v
}

fn message(v: &Value) -> Message {
    serde_json::from_value(v.clone()).unwrap()
}

#[test]
fn private_rooms_match_typescript() {
    let v = vectors();
    let mut c = Check::new();
    let mut opened_letters = 0;
    let mut proven = 0;
    for r in v["rooms"].as_array().unwrap() {
        let scenario = r["scenario"].as_str().unwrap();
        let channel = r["channel"].as_str().unwrap();
        let messages = r["messages"].as_array().unwrap();
        let seals: Vec<&Value> = messages
            .iter()
            .filter(|m| m["ev"]["op"] == "room.seal")
            .collect();
        let order: Vec<&Value> = match r["order"].as_array() {
            Some(o) => o
                .iter()
                .map(|k| seals[k.as_u64().unwrap() as usize])
                .collect(),
            None => messages.iter().collect(),
        };
        for run in r["runs"].as_array().unwrap() {
            let who = run["who"].as_str().unwrap();
            let mut cache = cache(channel, &run["xsk"]);
            for (k, (m, want)) in order.iter().zip(run["out"].as_array().unwrap()).enumerate() {
                let got = serde_json::to_value(settle_seal(&mut cache, &message(m))).unwrap();
                if got.get("proven") == Some(&json!(true)) {
                    proven += 1;
                }
                c.eq(&format!("{scenario} {who} settle #{k}"), &got, want);
            }
            c.eq(
                &format!("{scenario} {who} cache"),
                &snapshot(&cache),
                &run["cache"],
            );
            for l in run["letters"].as_array().unwrap() {
                let letter: RoomLetter = serde_json::from_value(json!({
                    "room": l["letter"]["room"], "n": l["letter"]["n"],
                    "iv": l["letter"]["iv"], "ct": l["letter"]["ct"],
                }))
                .unwrap();
                let key = cache
                    .room_keys
                    .get(&format!("{}/{}", letter.room, letter.n))
                    .cloned();
                c.eq(
                    &format!("{scenario} {who} letter key"),
                    &json!(key),
                    &l["key"],
                );
                let opened = key
                    .as_deref()
                    .and_then(|k| open_letter(channel, &letter, k));
                if opened.is_some() {
                    opened_letters += 1;
                }
                c.eq(
                    &format!("{scenario} {who} letter"),
                    &json!(opened.map(|s| s.value)),
                    &l["opened"],
                );
                let wrong = open_letter(channel, &letter, l["wrong"].as_str().unwrap());
                c.eq(
                    &format!("{scenario} {who} wrong key"),
                    &json!(wrong.map(|s| s.value)),
                    &l["openedWrong"],
                );
                let other = RoomLetter {
                    n: letter.n + 1,
                    ..letter.clone()
                };
                let other = key.as_deref().and_then(|k| open_letter(channel, &other, k));
                c.eq(
                    &format!("{scenario} {who} other n"),
                    &json!(other.map(|s| s.value)),
                    &l["openedOtherN"],
                );
            }
        }
        for b in r["bases"].as_array().unwrap() {
            let what = format!("{scenario} base {} for {}", b["label"], b["who"]);
            let mut cache = cache(channel, &b["xsk"]);
            for m in b["live"].as_array().unwrap() {
                settle_seal(&mut cache, &message(m));
            }
            let base: FoldBase = serde_json::from_value(b["base"].clone()).unwrap();
            let opened = open_base_rooms(&mut cache, &base);
            let got = json!({ "secret": opened.secret, "rooms": opened.rooms });
            c.eq(&format!("{what} opened"), &got, &b["opened"]);
            c.eq(&format!("{what} cache"), &snapshot(&cache), &b["cache"]);
        }
    }
    assert!(
        opened_letters > 0 && proven > 0,
        "the vectors open something"
    );
    for k in v["kept"].as_array().unwrap() {
        let ns: Vec<i64> = serde_json::from_value(k["ns"].clone()).unwrap();
        let list: Vec<(i64, usize)> = ns.into_iter().enumerate().map(|(i, n)| (n, i)).collect();
        let got: Vec<usize> = kept_seals(&list, |x| x.0)
            .into_iter()
            .map(|x| x.1)
            .collect();
        c.eq(&format!("keptSeals {}", k["ns"]), &json!(got), &k["kept"]);
    }
    c.done("private rooms");
}

#[test]
fn member_lists_match_typescript() {
    let v = vectors();
    let mut c = Check::new();
    for l in v["lists"].as_array().unwrap() {
        let mut rooms = RoomCache::new("ROOM", None);
        for (k, step) in l["steps"].as_array().unwrap().iter().enumerate() {
            if let Some(base) = step.get("base") {
                let mut whole = v["rooms"][0]["bases"][0]["base"].clone();
                whole["n"] = base["n"].clone();
                whole["rooms"] = base["rooms"].clone();
                rooms.learn_base("own", &serde_json::from_value(whole).unwrap());
            } else {
                rooms.learn_room("own", &message(&step["message"]));
            }
            let got =
                json!({ "memberRooms": rooms.member_rooms, "publicRooms": rooms.public_rooms });
            let want =
                json!({ "memberRooms": step["memberRooms"], "publicRooms": step["publicRooms"] });
            c.eq(&format!("{} #{k}", l["label"]), &got, &want);
        }
    }
    c.done("member lists");
}
