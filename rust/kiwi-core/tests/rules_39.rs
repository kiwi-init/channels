use kiwi_core::ChannelState;
use kiwi_core::base_wire::{base_from_wire, to_wire};
use kiwi_core::state::fold::{fold, fold_with_base};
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
fn a_decision_on_a_spec_from_a_state_saved_before_counts_as_it_did() {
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
