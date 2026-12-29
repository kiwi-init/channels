use kiwi_core::format::ask_line;
use kiwi_core::spec_lines::format_spec;
use kiwi_core::state::fold::fold_with_base;
use kiwi_core::state::types::{FoldBase, Roster};
use kiwi_core::wire::Message;
use serde_json::Value;

#[test]
fn a_requests_words_show_to_those_who_can_open_its_room() {
    let v: Value = serde_json::from_str(include_str!("../vectors/quotes.json")).unwrap();
    let roster: Roster = serde_json::from_value(v["roster"].clone()).unwrap();
    let now = v["now"].as_i64().unwrap();
    let cases = v["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 19);
    for c in cases {
        let name = &c["name"];
        let me = c["me"].as_str();
        let messages: Vec<Message> = serde_json::from_value(c["messages"].clone()).unwrap();
        let base: Option<FoldBase> = c
            .get("base")
            .map(|b| serde_json::from_value(b.clone()).unwrap());
        let state = fold_with_base(&messages, &roster, now, None, None, base.as_ref(), None);
        assert_eq!(
            ask_line(&state, state.ask_heads.get(&2), me),
            c["line"].as_str().unwrap(),
            "{name}"
        );
        let asked = state.specs.get(&2).map(|spec| {
            format_spec(&state, spec, None, me)
                .lines()
                .nth(1)
                .unwrap()
                .to_owned()
        });
        assert_eq!(asked.as_deref(), c["asked"].as_str(), "{name}");
    }
}
