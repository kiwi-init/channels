use kiwi_core::ChannelState;
use kiwi_core::base_wire::{base_from_wire, to_wire};
use kiwi_core::state::fold::{fold, fold_with_base};
use kiwi_core::state::fold_on::OpenFold;
use kiwi_core::state::specs::{done_when, tick_done_when};
use kiwi_core::state::types::{FoldBase, Roster};
use kiwi_core::wire::Message;
use serde_json::{Value, json};

const SPAN: i64 = 100_000;

struct Case {
    name: String,
    json: Value,
    messages: Vec<Message>,
}

fn cases() -> (i64, Vec<Case>) {
    let saved: Value = serde_json::from_str(include_str!("../vectors/rules_39.json")).unwrap();
    let cases = saved["cases"].as_array().unwrap().iter().map(|c| Case {
        name: c["name"].as_str().unwrap().to_owned(),
        json: c.clone(),
        messages: serde_json::from_value(c["messages"].clone()).unwrap(),
    });
    (saved["now"].as_i64().unwrap(), cases.collect())
}

impl Case {
    fn roster(&self) -> Roster {
        serde_json::from_value(self.json["roster"].clone()).unwrap()
    }

    fn roster_at(&self, seq: i64, now: i64) -> Roster {
        let mut seats = self.json["roster"].as_array().unwrap().clone();
        for r in &mut seats {
            let joined = &self.json["joined"][r["pk"].as_str().unwrap()];
            if joined.is_i64() {
                r["at"] = joined.clone();
            }
        }
        seats.retain(|r| r["at"].as_i64().unwrap() <= now - SPAN + seq * 1000);
        for r in &mut seats {
            let pk = r["pk"].as_str().unwrap().to_owned();
            if let Some(left) = self.json["left"][&pk].as_i64() {
                r["active"] = json!(left > seq);
            }
            let before = &self.json["personaBefore"][&pk];
            if before["seq"].as_i64().is_some_and(|s| s > seq) {
                r["persona"] = before["persona"].clone();
            }
            let decided = &self.json["decidedBefore"][&pk];
            if decided["seq"].as_i64().is_some_and(|s| s > seq) {
                r["answersDecisions"] = decided["on"].clone();
            }
        }
        serde_json::from_value(Value::Array(seats)).unwrap()
    }

    fn upto(&self, seq: i64) -> Vec<Message> {
        self.messages
            .iter()
            .filter(|m| m.seq <= seq)
            .cloned()
            .collect()
    }

    fn refused(&self) -> Vec<i64> {
        serde_json::from_value(self.json["refused"].clone()).unwrap()
    }

    fn check(&self, s: &ChannelState, at: &str) {
        let name = format!("{}, {at}", self.name);
        assert_eq!(refused_in(s), self.refused(), "{name}");
        assert_eq!(json!(s.lead), self.json["lead"], "{name}");
        if let Some(by) = self.json["approved"].as_str() {
            assert_eq!(s.specs[&1].approved.as_ref().unwrap().by, by, "{name}");
        }
        if self.json["open"].is_array() {
            let open: Vec<i64> = s.open_asks.iter().map(|m| m.seq).collect();
            assert_eq!(json!(open), self.json["open"], "{name}");
        }
        if self.json["asked"].is_array() {
            let asked: Vec<i64> = s.checkpoint_asks.iter().map(|a| a.seq).collect();
            assert_eq!(json!(asked), self.json["asked"], "{name}");
        }
        if self.json.get("home").is_some() {
            assert_eq!(json!(s.home_lead), self.json["home"], "{name}");
        }
        if self.json["checks"].is_array() {
            let checks: Vec<Value> = s
                .checks
                .values()
                .map(|c| {
                    let a = c.answer.as_ref();
                    json!([c.seq, a.map(|a| &a.choice), a.map(|a| &a.by)])
                })
                .collect();
            assert_eq!(json!(checks), self.json["checks"], "{name}");
        }
        if self.json.get("verdict").is_some() {
            let result = s.specs[&1].result.as_ref();
            assert_eq!(
                json!(result.map(|r| r.verdict)),
                self.json["verdict"],
                "{name}"
            );
        }
        for stands in self.json["stands"].as_array().into_iter().flatten() {
            let seq = stands[0].as_i64().unwrap();
            let is = json!([
                seq,
                s.room_of.get(&seq),
                json!(s.place_of.get(&seq))["kind"],
                s.thread_of.get(&seq)
            ]);
            assert_eq!(&is, stands, "{name}");
        }
        if self.json["boxes"].is_array() {
            let boxes: Vec<(String, bool)> = done_when(&s.specs[&1].text)
                .into_iter()
                .map(|b| (b.text, b.done))
                .collect();
            assert_eq!(json!(boxes), self.json["boxes"], "{name}");
        }
    }
}

fn refused_in(s: &ChannelState) -> Vec<i64> {
    let mut refused: Vec<i64> = s.rejected.keys().copied().collect();
    refused.sort_unstable();
    refused
}

fn saved(first: &[Message], roster: &Roster, now: i64) -> FoldBase {
    let mut kept = None;
    let mut keep = |b: FoldBase| kept = Some(b);
    fold_with_base(first, roster, now, None, None, None, Some(&mut keep));
    base_from_wire(&to_wire(&kept.unwrap())).unwrap()
}

#[test]
fn posts_handovers_and_decisions_are_judged_by_who_was_what_when_they_were_sent() {
    let (now, cases) = cases();
    assert!(cases.len() >= 44);
    for c in &cases {
        let roster = c.roster();
        c.check(&fold(&c.messages, &roster, now, None, None), "whole");
        for seq in c.messages.iter().map(|m| m.seq) {
            let (first, then) = (c.upto(seq), c.roster_at(seq, now));
            let so_far = fold(&first, &then, now, None, None);
            let mut refused = c.refused();
            refused.retain(|r| *r <= seq);
            assert_eq!(refused_in(&so_far), refused, "{} as of #{seq}", c.name);
            let rest: Vec<Message> = c.messages.iter().filter(|m| m.seq > seq).cloned().collect();
            let base = saved(&first, &then, now);
            let on = fold_with_base(&rest, &roster, now, None, None, Some(&base), None);
            c.check(&on, &format!("from a state saved after #{seq}"));
        }
    }
}

#[test]
fn one_state_that_goes_on_line_by_line_says_the_same() {
    let (now, cases) = cases();
    let mut went = 0;
    for c in &cases {
        let mut open: Option<OpenFold> = None;
        let mut people = Roster::default();
        let last = c.messages.len() - 1;
        for (i, m) in c.messages.iter().enumerate() {
            let held = &c.messages[..=i];
            let here = if i == last {
                c.roster()
            } else {
                c.roster_at(m.seq, now)
            };
            let same = here == people;
            people = here;
            let on = open
                .as_mut()
                .filter(|_| same)
                .and_then(|o| o.step(std::slice::from_ref(m), now));
            went += i32::from(on.is_some());
            let state = on.unwrap_or_else(|| {
                let (o, state) = OpenFold::start(held, &people, now, None, None, None);
                open = Some(o);
                state
            });
            let fresh = fold(held, &people, now, None, None);
            let at = format!("{}, live at #{}", c.name, m.seq);
            let mut refused = c.refused();
            refused.retain(|r| *r <= m.seq);
            assert_eq!(refused_in(&state), refused, "{at}");
            assert!(state == fresh, "{at}");
            if i == last {
                c.check(&state, "live");
            }
        }
    }
    assert!(went > 200, "{went}");
}

struct GoesOn {
    on: ChannelState,
    whole: ChannelState,
    next: FoldBase,
}

fn goes_on(name: &str) -> GoesOn {
    let saved: Value =
        serde_json::from_str(include_str!("../vectors/rules_38_bases.json")).unwrap();
    let now = saved["now"].as_i64().unwrap();
    let cases = saved["cases"].as_array().unwrap();
    let c = cases.iter().find(|c| c["name"] == name).unwrap();
    let messages: Vec<Message> = serde_json::from_value(c["messages"].clone()).unwrap();
    let roster: Roster = serde_json::from_value(c["roster"].clone()).unwrap();
    let base: FoldBase = serde_json::from_value(c["base"].clone()).unwrap();
    let rest: Vec<Message> = messages
        .iter()
        .filter(|m| m.seq > base.n)
        .cloned()
        .collect();
    let mut next = None;
    let mut keep = |b: FoldBase| next = Some(b);
    GoesOn {
        on: fold_with_base(
            &rest,
            &roster,
            now,
            None,
            None,
            Some(&base),
            Some(&mut keep),
        ),
        whole: fold(&messages, &roster, now, None, None),
        next: next.unwrap(),
    }
}

#[test]
fn a_duty_saved_by_rules_38_stays_with_the_key_that_had_it() {
    let first = goes_on("saved while the first of two with one name was on duty");
    assert_eq!(refused_in(&first.whole), [5, 9, 12]);
    assert_eq!(refused_in(&first.on), [5, 9, 12]);
    assert_eq!(first.on.duty, first.whole.duty);
    assert_eq!(first.on.duty.unwrap().pk.as_deref(), Some("pk-win2"));
    assert_eq!(first.next.rules, Some(38));

    let second = goes_on("saved after both had written, the second on duty");
    assert_eq!(refused_in(&second.whole), [5, 9, 12]);
    assert_eq!(refused_in(&second.on), [4, 9, 12]);
    for s in [&second.on, &second.whole] {
        assert_eq!((s.lead.as_deref(), s.duty_seq), (Some("owl"), 14));
    }
}

#[test]
fn a_decision_on_a_spec_saved_by_rules_38_counts() {
    let f = goes_on("a decision on a spec saved before the rules knew its words");
    for s in [&f.on, &f.whole] {
        assert!(refused_in(s).is_empty());
        assert_eq!(json!(s.specs[&1].result)["verdict"], "accepted");
    }
}

#[test]
fn a_decision_older_than_the_words_of_a_saved_spec_counts_as_it_did() {
    let (now, cases) = cases();
    let c = cases
        .iter()
        .find(|c| c.name == "accepted, and the words changed meanwhile")
        .unwrap();
    let mut base = saved(&c.upto(4), &c.roster(), now);
    base.rules = Some(38);
    for spec in base.specs.iter_mut().flatten() {
        spec.words_at = None;
    }
    let rest: Vec<Message> = c.messages.iter().filter(|m| m.seq > 4).cloned().collect();
    let s = fold_with_base(&rest, &c.roster(), now, None, None, Some(&base), None);
    assert!(refused_in(&s).is_empty());
    assert!(s.specs[&1].result.is_some());
}

#[test]
fn a_tick_keeps_the_line_end_of_its_line() {
    assert_eq!(
        tick_done_when("- [ ] green\r\n- [ ] dry\r\n", "green", true).unwrap(),
        "- [x] green\r\n- [ ] dry\r\n"
    );
    assert_eq!(
        tick_done_when("- [ ]\r\n- [ ] dry\n- [x] gate\r", "gate", false).unwrap(),
        "- [ ]\r\n- [ ] dry\n- [ ] gate\r"
    );
}
