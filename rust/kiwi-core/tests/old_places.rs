use kiwi_core::ChannelState;
use kiwi_core::base_wire::{base_from_wire, to_wire};
use kiwi_core::state::asks::AskLookup;
use kiwi_core::state::fold::fold_with_base;
use kiwi_core::state::places::{
    Answered, RoomThen, Whereabouts, open_direct, pack_places, place_key, unpack_places,
};
use kiwi_core::state::types::{FoldBase, Place, Roster};
use kiwi_core::wire::{Message, older_rules};
use serde_json::{Value, json};

struct Case {
    now: i64,
    roster: Roster,
    messages: Vec<Message>,
    lands: Vec<Value>,
    base37: FoldBase,
}

fn case() -> Case {
    let v: Value = serde_json::from_str(include_str!("../vectors/old_places.json")).unwrap();
    Case {
        now: v["now"].as_i64().unwrap(),
        roster: serde_json::from_value(v["roster"].clone()).unwrap(),
        messages: serde_json::from_value(v["messages"].clone()).unwrap(),
        lands: v["lands"].as_array().unwrap().clone(),
        base37: base_from_wire(&v["base37"]).unwrap(),
    }
}

impl Case {
    fn on(&self, from: Option<&FoldBase>, through: i64) -> (ChannelState, FoldBase) {
        let after = from.map_or(0, |b| b.n);
        let within = |m: &&Message| m.seq > after && m.seq <= through;
        let part: Vec<Message> = self.messages.iter().filter(within).cloned().collect();
        let mut base = None;
        let mut keep = |b: FoldBase| base = Some(b);
        let state = fold_with_base(
            &part,
            &self.roster,
            self.now,
            None,
            None,
            from,
            Some(&mut keep),
        );
        (state, base_from_wire(&to_wire(&base.unwrap())).unwrap())
    }

    fn last(&self) -> i64 {
        self.messages.last().unwrap().seq
    }

    fn answers_to(&self, seqs: &[i64]) -> Vec<&Value> {
        let answers = |l: &&Value| {
            let m = self.messages.iter().find(|m| l["seq"] == m.seq).unwrap();
            m.re.iter().flatten().any(|r| seqs.contains(r))
        };
        self.lands.iter().filter(answers).collect()
    }
}

fn landing(s: &ChannelState, want: &Value) -> Value {
    let seq = want["seq"].as_i64().unwrap();
    let ask = s.tasks.get(&seq).and_then(|t| t.ask);
    match (s.rejected.get(&seq), ask) {
        (Some(why), _) => json!({ "seq": seq, "refused": why }),
        (None, Some(ask)) => json!({ "seq": seq, "ask": ask }),
        (None, None) => json!({
            "seq": seq,
            "room": s.room_of[&seq],
            "place": place_key(&s.place_of[&seq]),
            "root": s.thread_of[&seq],
        }),
    }
}

#[test]
fn an_answer_to_an_old_message_lands_as_recorded_with_the_full_history() {
    let c = case();
    let (whole, _) = c.on(None, c.last());
    for want in &c.lands {
        assert_eq!(&landing(&whole, want), want);
    }
}

#[test]
fn it_lands_there_from_a_base_and_from_a_base_saved_after_another() {
    let c = case();
    let (whole, _) = c.on(None, c.last());
    let (_, first) = c.on(None, 6000);
    let cuts = c.messages.iter().map(|m| m.seq);
    for cut in cuts.filter(|s| *s >= 6000 && *s < c.last()) {
        let (_, second) = c.on(Some(&first), cut);
        let (state, _) = c.on(Some(&second), c.last());
        for want in c.lands.iter().filter(|l| l["seq"].as_i64() > Some(cut)) {
            assert_eq!(&landing(&state, want), want, "cut at {cut}");
        }
        assert_eq!(json!(state.specs), json!(whole.specs));
    }
    let (state, _) = c.on(Some(&first), c.last());
    assert!(!state.place_of.contains_key(&5));
    assert_eq!(json!(state.places), json!(whole.places));
}

#[test]
fn a_base_the_rules_37_core_saved_still_finds_a_spec_by_its_request_and_listed_comments() {
    let c = case();
    assert_eq!((c.base37.rules, &c.base37.older_places), (Some(37), &None));
    assert!(older_rules(c.base37.rules));
    let (state, _) = c.on(Some(&c.base37), c.last());
    for want in c.answers_to(&[1, 50, 109, 223]) {
        assert_eq!(&landing(&state, want), want);
    }
    assert_eq!(state.room_of[&12002], "general");
    let cuts = c.messages.iter().map(|m| m.seq);
    for cut in cuts.filter(|s| *s > 6000 && *s < c.last()) {
        let (_, next) = c.on(Some(&c.base37), cut);
        assert_eq!(next.rules, Some(37));
        let (after, _) = c.on(Some(&next), c.last());
        for want in c.lands.iter().filter(|l| l["seq"].as_i64() > Some(cut)) {
            assert_eq!(landing(&after, want), landing(&state, want), "cut at {cut}");
        }
    }
}

#[test]
fn answering_an_old_direct_message_to_a_person_says_who_can_read_it_and_only_there() {
    let notice = Some("Everyone in the channel can read this.");
    let mut c = case();
    let (_, first) = c.on(None, 6000);
    let (agents, base) = c.on(Some(&first), c.last());
    let says = |state: &ChannelState, re: i64, saved: Option<&Value>| {
        let older = saved.map(unpack_places).unwrap_or_default();
        let look = AskLookup::over(state, &older);
        let parent = Answered {
            place: look.place_at(re)?,
            room: look.room_at(re).map(String::as_str),
            re: &[re],
        };
        open_direct(state, &look, "dev", Some(parent), None)
    };
    assert_eq!(says(&agents, 207, base.older_places.as_ref()), None);

    let mut roster = serde_json::to_value(&c.roster).unwrap();
    for member in roster.as_array_mut().unwrap() {
        if member["name"] == "rev" {
            member["kind"] = json!("human");
        }
    }
    c.roster = serde_json::from_value(roster).unwrap();
    let (state, base) = c.on(Some(&first), c.last());
    let saved = base.older_places.as_ref();
    assert!(saved.is_some());
    assert!(!state.place_of.contains_key(&207));
    assert_eq!(says(&state, 207, saved), notice);
    assert_eq!(says(&state, 12012, saved), notice);
    for other in [1, 200, 205, 208, 999] {
        assert_eq!(says(&state, other, saved), None, "{other}");
    }
    assert_eq!(says(&state, 207, None), None);
    for room in [RoomThen::Unknown, RoomThen::Known("design".to_owned())] {
        let at = Whereabouts {
            place: Place::Dm {
                with: ["dev".to_owned(), "rev".to_owned()],
            },
            room,
            root: None,
        };
        let packed = pack_places(&[(207, at)].into_iter().collect());
        let elsewhere = serde_json::to_value(packed).unwrap();
        assert_eq!(says(&state, 207, Some(&elsewhere)), None);
    }
}
