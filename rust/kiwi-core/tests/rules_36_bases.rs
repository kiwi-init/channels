use kiwi_core::ChannelState;
use kiwi_core::duty::off_duty_lines;
use kiwi_core::state::fold::{fold, fold_with_base};
use kiwi_core::state::types::{FoldBase, Roster};
use kiwi_core::wire::Message;
use serde_json::{Value, json};

struct Folded {
    whole: ChannelState,
    older: ChannelState,
    own: ChannelState,
}

fn folded(name: &str) -> Folded {
    let v: Value = serde_json::from_str(include_str!("../vectors/rules_36_bases.json")).unwrap();
    let roster: Roster = serde_json::from_value(v["roster"].clone()).unwrap();
    let now = v["now"].as_i64().unwrap();
    let cases = v["cases"].as_array().unwrap();
    let c = cases.iter().find(|c| c["name"] == name).unwrap();
    let messages: Vec<Message> = serde_json::from_value(c["messages"].clone()).unwrap();
    let base: FoldBase = serde_json::from_value(c["base"].clone()).unwrap();
    let (before, rest): (Vec<Message>, Vec<Message>) =
        messages.iter().cloned().partition(|m| m.seq <= base.n);
    let mut own = None;
    let mut keep = |b: FoldBase| own = Some(b);
    fold_with_base(&before, &roster, now, None, None, None, Some(&mut keep));
    let on = |b: &FoldBase| fold_with_base(&rest, &roster, now, None, None, Some(b), None);
    Folded {
        whole: fold(&messages, &roster, now, None, None),
        older: on(&base),
        own: on(&own.unwrap()),
    }
}

#[test]
fn a_run_a_rules_36_base_saw_succeed_still_ends_its_step() {
    let f = folded("a run that succeeded before the base still ends its step");
    let task = json!(f.whole.tasks[&3]);
    assert_eq!(task["steps"][0]["progress"]["kind"], "ended");
    for s in [&f.older, &f.own] {
        assert!(s.rejected.is_empty(), "{:?}", s.rejected);
        assert_eq!(json!(s.tasks[&3]), task);
    }
}

#[test]
fn an_answer_whose_question_lost_its_room_shows_only_its_number() {
    let f = folded("a question asked in a members-only room long before the base");
    let said = |s: &ChannelState, me: &str| off_duty_lines(s, me, 5, 6003).join("\n");
    for me in ["spare", "zed"] {
        let older = said(&f.older, me);
        assert!(older.contains("#3, answered by spare (#6001)"), "{older}");
        assert!(!older.contains("blue pot"), "{older}");
        assert_eq!(said(&f.own, me), said(&f.whole, me));
    }
    assert!(said(&f.own, "spare").contains("(#6001): under the blue pot"));
    assert!(said(&f.own, "zed").contains("(#6001): from a room you are not in"));
    assert!(said(&f.own, "zed").contains("(#6002): eu-west-3"));
}
