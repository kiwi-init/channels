use kiwi_core::agent_state::{Delivery, wants_with};
use kiwi_core::base_wire::base_from_wire;
use kiwi_core::state::asks::AskLookup;
use kiwi_core::state::fold::fold_with_base;
use kiwi_core::state::outside::Outside;
use kiwi_core::state::places::unpack_places;
use kiwi_core::state::types::{FoldBase, Roster};
use kiwi_core::wire::Message;
use serde_json::{Value, json};

#[test]
fn which_lines_are_in_a_direct_conversation_of_others() {
    let v: Value = serde_json::from_str(include_str!("../vectors/outside.json")).unwrap();
    let roster: Roster = serde_json::from_value(v["roster"].clone()).unwrap();
    let messages: Vec<Message> = serde_json::from_value(v["messages"].clone()).unwrap();
    let cases = v["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 15);
    for c in cases {
        let base: Option<FoldBase> = c["base"]
            .as_str()
            .map(|name| base_from_wire(&v["bases"][name]).unwrap());
        let read: &[Message] = if base.is_some() { &[] } else { &messages };
        let now = v["now"].as_i64().unwrap();
        let state = fold_with_base(read, &roster, now, None, None, base.as_ref(), None);
        let saved = base.as_ref().and_then(|b| b.older_places.as_ref());
        let older = saved.map(unpack_places).unwrap_or_default();
        let outside = Outside::of(&state, AskLookup::over(&state, &older), c["me"].as_str());
        let of = |which: &dyn Fn(&Message) -> bool| -> Vec<i64> {
            let found = messages.iter().filter(|m| which(m));
            found.map(|m| m.seq).collect()
        };
        let facts = ["answering #1", "answering #15", "colour"];
        let facts: Vec<&str> = facts
            .into_iter()
            .filter(|k| outside.hides_fact(k))
            .collect();
        let all = Delivery {
            all: true,
            ..Delivery::default()
        };
        let hears = |m: &Message| {
            let heard = |me| wants_with(me, m, Some(&state), &all, Some(&older));
            outside.hides(m) && c["me"].as_str().is_some_and(heard)
        };
        let found = json!({
            "base": c["base"],
            "me": c["me"],
            "hidden": of(&|m| outside.surely_hides(m)),
            "unsure": of(&|m| outside.hides(m) && !outside.surely_hides(m)),
            "facts": facts,
            "heard": of(&hears),
        });
        assert_eq!(&found, c);
        let rooms = ["two", "three"].map(|id| outside.hides_room(id));
        assert_eq!(rooms, [c["hidden"] != json!([]), false]);
    }
}
