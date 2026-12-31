use kiwi_core::private_room::open_letter;
use kiwi_core::room_rules::RoomLetter;
use kiwi_core::wire::well_formed;
use kiwi_proto::crypto::{open_sent, open_text};
use kiwi_proto::halves::too_deep;
use serde_json::Value;

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap()
}

#[test]
fn a_message_nested_too_deeply_is_refused_also_inside_a_letter() {
    let v: Value = serde_json::from_str(include_str!("../vectors/depth.json")).unwrap();
    let (key, room) = (s(&v, "key"), s(&v, "room"));
    for c in v["cases"].as_array().unwrap() {
        let (iv, ct) = (s(c, "iv"), s(c, "ct"));
        let (sent, ad) = match c.get("letter") {
            None => (open_sent(key, room, iv, ct), room.to_string()),
            Some(l) => {
                let letter = RoomLetter {
                    room: s(l, "room").into(),
                    n: l["n"].as_i64().unwrap(),
                    iv: iv.into(),
                    ct: ct.into(),
                };
                let ad = format!("{room}/room/{}/{}", letter.room, letter.n);
                (open_letter(room, &letter, key), ad)
            }
        };
        let read = sent.is_some_and(|s| well_formed(&s.value) && s.verify());
        assert_eq!(read, c["want"].as_bool().unwrap(), "{}", c["name"]);
        let text = open_text(key, &ad, iv, ct).unwrap();
        assert_eq!(too_deep(&text), !read, "{}", c["name"]);
    }
}
