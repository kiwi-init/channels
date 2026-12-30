use kiwi_core::member_record::{name_char, open_record};
use kiwi_core::private_room::open_letter;
use kiwi_core::room_rules::RoomLetter;
use kiwi_core::snapshot::open_snapshot;
use kiwi_core::wire::well_formed;
use kiwi_proto::crypto::{open_sent, open_with};
use kiwi_proto::halves::{Sent, parse};
use serde_json::{Value, json};

fn vectors() -> Value {
    serde_json::from_str(include_str!("../vectors/halves.json")).unwrap()
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap()
}

#[test]
fn a_message_is_checked_as_it_was_sent_and_read_with_whole_characters() {
    let v = vectors();
    for c in v["messages"].as_array().unwrap() {
        let sent = open_sent(s(&v, "key"), s(&v, "room"), s(c, "iv"), s(c, "ct")).unwrap();
        let name = s(c, "name");
        assert!(well_formed(&sent.value), "{name}");
        assert_eq!(sent.value.pointer(s(c, "path")), Some(&c["want"]), "{name}");
        assert_eq!(json!(sent.verify()), c["sigOk"], "{name}");
    }
}

#[test]
fn a_letter_in_a_members_only_room_reads_the_same_way() {
    let v = vectors();
    for c in v["letters"].as_array().unwrap() {
        let letter = RoomLetter {
            room: s(c, "room").into(),
            n: c["n"].as_i64().unwrap(),
            iv: s(c, "iv").into(),
            ct: s(c, "ct").into(),
        };
        let sent = open_letter(s(&v, "room"), &letter, s(&v, "key")).unwrap();
        assert_eq!(sent.value["body"], c["want"], "{}", c["name"]);
        assert!(sent.verify(), "{}", c["name"]);
    }
}

#[test]
fn a_member_record_reads_the_same_way_and_no_half_ever_makes_a_name() {
    let v = vectors();
    let room = s(&v, "room");
    for c in v["records"].as_array().unwrap() {
        let raw = open_with(s(&v, "key"), s(c, "box"), &format!("mc-member\n{room}")).unwrap();
        let read = open_record(&raw, room, s(&v, "owner"), s(&v, "member"), Sent::verify);
        let about = read.and_then(|m| serde_json::to_value(m).unwrap().get("about").cloned());
        assert_eq!(about.unwrap_or_default(), c["want"], "{}", c["name"]);
    }
    assert!(!name_char('\u{fffd}'));
}

#[test]
fn a_saved_base_and_an_old_cache_line_read_the_same_way() {
    let v = vectors();
    let keys = json!({ "0": v["key"] });
    let snapshot = &v["snapshot"];
    let base = open_snapshot(
        s(&v, "room"),
        s(&v, "owner"),
        keys.as_object().unwrap(),
        &snapshot["env"],
    )
    .unwrap();
    let base = serde_json::to_value(base).unwrap();
    assert_eq!(base["tasks"][0]["title"], snapshot["want"]);
    let line = parse(s(&v["cache"], "text")).unwrap();
    assert_eq!(line["body"], v["cache"]["want"]);
}
