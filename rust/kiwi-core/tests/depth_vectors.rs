use kiwi_core::private_room::open_letter;
use kiwi_core::room_rules::RoomLetter;
use kiwi_core::wire::{malformation_of, well_formed};
use kiwi_proto::crypto::{open_sent, open_text};
use kiwi_proto::halves::{Sent, whole_json};
use serde_json::{Value, json};

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap()
}

#[test]
fn a_message_only_one_parser_takes_is_refused_also_inside_a_letter() {
    let v: Value = serde_json::from_str(include_str!("../vectors/depth.json")).unwrap();
    let (key, room) = (s(&v, "key"), s(&v, "room"));
    let read = |sent: Option<Sent>| sent.is_some_and(|s| well_formed(&s.value) && s.verify());
    for c in v["cases"].as_array().unwrap() {
        let (m, l) = (&c["message"], &c["letter"]);
        let letter = RoomLetter {
            room: s(l, "room").into(),
            n: l["n"].as_i64().unwrap(),
            iv: s(l, "iv").into(),
            ct: s(l, "ct").into(),
        };
        let (want, name) = (c["want"].as_bool().unwrap(), s(c, "name"));
        assert_eq!(
            read(open_sent(key, room, s(m, "iv"), s(m, "ct"))),
            want,
            "{name}"
        );
        assert_eq!(read(open_letter(room, &letter, key)), want, "{name}");
        let text = open_text(key, room, s(m, "iv"), s(m, "ct")).unwrap();
        assert_eq!(Sent::parse(&text).is_some(), want, "{name}");
        assert!(whole_json(&text), "{name}");
    }
}

#[test]
fn a_message_built_too_deep_is_refused_before_it_is_sent() {
    let built = |depth: usize| {
        let later = (1..depth).fold(json!(1), |inside, _| json!([inside]));
        json!({"v": 1, "id": "m1", "from": "wren", "kind": "msg", "body": "hi", "ts": 1, "later": later})
    };
    assert!(well_formed(&built(127)));
    assert_eq!(malformation_of(&built(127)), None);
    assert!(!well_formed(&built(128)));
    let why = malformation_of(&built(128)).unwrap();
    assert_eq!(why, "it is nested too deeply");
}
