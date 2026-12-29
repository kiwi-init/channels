//! A spec's room goes by the spec's number, from a whole log and from a base an older version saved.

use kiwi_core::ChannelState;
use kiwi_core::state::fold::{fold, fold_with_base};
use kiwi_core::state::rooms::{find_room, no_room};
use kiwi_core::state::types::{FoldBase, Roster};
use kiwi_core::wire::Message;
use serde_json::Value;

fn check(state: &ChannelState, c: &Value, how: &str) {
    let name = &c["name"];
    for r in state.rooms.values() {
        if let Some(ask) = r.spec {
            assert_eq!(r.name, format!("spec-{ask}"), "{name}, {how}");
        }
    }
    for (typed, id) in c["finds"].as_object().unwrap() {
        let found = find_room(state, typed).map(|r| r.id.as_str());
        assert_eq!(found, id.as_str(), "{name}, {how}: {typed}");
    }
    for (typed, said) in c["none"].as_object().unwrap() {
        assert!(find_room(state, typed).is_none(), "{name}, {how}: {typed}");
        assert_eq!(
            no_room(state, typed),
            said.as_str().unwrap(),
            "{name}, {how}"
        );
    }
}

#[test]
fn a_name_an_older_version_gave_a_spec_room_never_leads_to_another_room() {
    let v: Value =
        serde_json::from_str(include_str!("../vectors/spec_rooms_old_base.json")).unwrap();
    let roster: Roster = serde_json::from_value(v["roster"].clone()).unwrap();
    let now = v["now"].as_i64().unwrap();
    let cases = v["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 3);
    for c in cases {
        let messages: Vec<Message> = serde_json::from_value(c["messages"].clone()).unwrap();
        let base: FoldBase = serde_json::from_value(c["base"].clone()).unwrap();
        check(&fold(&messages, &roster, now, None, None), c, "whole log");
        let opened = fold_with_base(&[], &roster, now, None, None, Some(&base), None);
        check(&opened, c, "older base");
    }
}
