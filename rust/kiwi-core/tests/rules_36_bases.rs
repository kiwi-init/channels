use kiwi_core::ChannelState;
use kiwi_core::base_wire::{base_from_wire, to_wire};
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

struct Saved {
    messages: Vec<Message>,
    base: FoldBase,
    roster: Roster,
    now: i64,
}

fn saved(name: &str) -> Saved {
    saved_in(include_str!("../vectors/rules_36_bases.json"), name)
}

fn saved_in(file: &str, name: &str) -> Saved {
    let v: Value = serde_json::from_str(file).unwrap();
    let cases = v["cases"].as_array().unwrap();
    let c = cases.iter().find(|c| c["name"] == name).unwrap();
    Saved {
        messages: serde_json::from_value(c["messages"].clone()).unwrap(),
        base: serde_json::from_value(c["base"].clone()).unwrap(),
        roster: serde_json::from_value(v["roster"].clone()).unwrap(),
        now: v["now"].as_i64().unwrap(),
    }
}

fn folded(name: &str) -> Folded {
    folded_from(saved(name))
}

fn folded_from(saved: Saved) -> Folded {
    let Saved {
        messages,
        base,
        roster,
        now,
    } = saved;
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

#[test]
fn the_words_stay_hidden_when_another_base_is_saved_before_the_answer() {
    for name in [
        "a clarification in between, after one base of 36",
        "a clarification in between, after two bases of 36",
    ] {
        let c = saved(name);
        for cut in c.base.n..6003 {
            let part = |from: i64, to: i64| -> Vec<Message> {
                let within = |m: &&Message| m.seq > from && m.seq <= to;
                c.messages.iter().filter(within).cloned().collect()
            };
            let on =
                |messages: &[Message], base: &FoldBase, keep: Option<&mut dyn FnMut(FoldBase)>| {
                    fold_with_base(messages, &c.roster, c.now, None, None, Some(base), keep)
                };
            let mut next = None;
            let mut keep = |b: FoldBase| next = Some(b);
            on(&part(c.base.n, cut), &c.base, Some(&mut keep));
            let next = base_from_wire(&to_wire(&next.unwrap())).unwrap();
            if c.base.n == 6000 && cut == 6001 {
                assert_eq!(next.room_unknown, Some(vec![6001]));
            }
            let s = on(&part(cut, 6003), &next, None);
            for me in ["spare", "zed"] {
                let said = off_duty_lines(&s, me, 5, 6003).join("\n");
                assert!(said.contains("#3, answered by spare (#6002)"), "{said}");
                assert!(!said.contains("blue pot"), "{said}");
            }
        }
    }
}

#[test]
fn a_landing_closed_without_its_step_is_kept_only_by_a_base_saved_after_it() {
    let of_37 = |name: &str| {
        let c = saved_in(include_str!("../vectors/rules_37_bases.json"), name);
        assert_eq!(c.base.rules, Some(37));
        folded_from(c)
    };
    let before = of_37("a landing task closed without naming its step, base saved before it");
    let after = of_37("a landing task closed without naming its step, base saved after it");
    for s in [&before.whole, &before.older, &before.own, &after.whole] {
        assert_eq!(json!(s.tasks[&2])["state"], "landing");
        assert!(s.rejected[&6].contains("this command names no step"));
    }
    assert_eq!(json!(after.own.tasks[&2])["state"], "landing");
    assert_eq!(json!(after.older.tasks[&2])["state"], "done");
}
