use kiwi_core::ChannelState;
use kiwi_core::base_wire::{base_from_wire, to_wire};
use kiwi_core::format::ask_line;
use kiwi_core::prs::pr_of_task;
use kiwi_core::public_base::public_board;
use kiwi_core::state::asks::unpack_asks;
use kiwi_core::state::fold::fold_with_base;
use kiwi_core::state::types::{FoldBase, Roster, SecretRoom};
use kiwi_core::wire::Message;
use serde_json::{Map, Value, json};

const SAVED_AT: i64 = 11_500;

struct Case {
    name: String,
    lands: Vec<Value>,
    first_saved: i64,
    prs: Vec<(i64, Option<i64>)>,
    messages: Vec<Message>,
}

struct Saved {
    now: i64,
    roster: Roster,
    cases: Vec<Case>,
}

fn saved() -> Saved {
    let saved: Value = serde_json::from_str(include_str!("../vectors/rules_40.json")).unwrap();
    let cases = saved["cases"].as_array().unwrap().iter().map(|c| Case {
        name: c["name"].as_str().unwrap().to_owned(),
        lands: c["lands"].as_array().unwrap().clone(),
        first_saved: c["firstSaved"].as_i64().unwrap(),
        prs: serde_json::from_value(c["prs"].clone()).unwrap_or_default(),
        messages: serde_json::from_value(c["messages"].clone()).unwrap(),
    });
    Saved {
        now: saved["now"].as_i64().unwrap(),
        cases: cases.collect(),
        roster: serde_json::from_value(saved["roster"].clone()).unwrap(),
    }
}

impl Saved {
    fn on(
        &self,
        messages: &[Message],
        from: Option<&FoldBase>,
        through: i64,
    ) -> (ChannelState, FoldBase) {
        let after = from.map_or(0, |b| b.n);
        let part: Vec<Message> = messages
            .iter()
            .filter(|m| m.seq > after && m.seq <= through)
            .cloned()
            .collect();
        let mut kept = None;
        let mut keep = |b: FoldBase| kept = Some(b);
        let state = fold_with_base(
            &part,
            &self.roster,
            self.now,
            None,
            None,
            from,
            Some(&mut keep),
        );
        (state, base_from_wire(&to_wire(&kept.unwrap())).unwrap())
    }
}

fn landing(s: &ChannelState, m: &Message) -> Value {
    let mut out = Map::from_iter([("seq".to_owned(), json!(m.seq))]);
    if let Some(why) = s.rejected.get(&m.seq) {
        out.insert("refused".to_owned(), json!(why));
        return Value::Object(out);
    }
    let ev = serde_json::to_value(&m.ev).unwrap();
    let names = ev["op"] == "ask.name";
    let ask = match names {
        true => ev["ask"].as_i64().filter(|_| !ev["name"].is_null()),
        false => s.tasks.get(&m.seq).and_then(|t| t.ask),
    };
    if let Some(ask) = ask {
        out.insert("ask".to_owned(), json!(ask));
        let goal = s.ask_heads.get(&ask).and_then(|h| h.goal.clone());
        if let Some(goal) = goal.filter(|_| names) {
            out.insert("goal".to_owned(), json!(goal));
        }
    }
    Value::Object(out)
}

fn landed(s: &ChannelState, case: &Case, after: i64) -> Vec<Value> {
    let lands = case.lands.iter().map(|l| l["seq"].as_i64().unwrap());
    lands
        .filter(|seq| *seq > after)
        .map(|seq| landing(s, case.messages.iter().find(|m| m.seq == seq).unwrap()))
        .collect()
}

fn picked(s: &ChannelState, case: &Case) -> Vec<(i64, Option<i64>)> {
    let pick = |id: &i64| {
        let pr = pr_of_task(&s.github, s.branch_prefix.as_deref(), &s.tasks[id]);
        (*id, pr.map(|p| p.number))
    };
    case.prs.iter().map(|(id, _)| pick(id)).collect()
}

#[test]
fn with_the_whole_history_as_recorded() {
    let saved = saved();
    for case in &saved.cases {
        let (state, _) = saved.on(&case.messages, None, i64::MAX);
        assert_eq!(landed(&state, case, 0), case.lands, "{}", case.name);
        assert_eq!(picked(&state, case), case.prs, "{}", case.name);
    }
}

#[test]
fn from_a_saved_state_and_from_one_saved_from_it_at_every_cut() {
    let saved = saved();
    for case in &saved.cases {
        let (whole, _) = saved.on(&case.messages, None, i64::MAX);
        let (_, first) = saved.on(&case.messages, None, case.first_saved);
        for cut in case
            .messages
            .iter()
            .map(|m| m.seq)
            .filter(|s| *s >= case.first_saved)
        {
            let (_, second) = saved.on(&case.messages, Some(&first), cut);
            let (state, _) = saved.on(&case.messages, Some(&second), i64::MAX);
            let later: Vec<Value> = case
                .lands
                .iter()
                .filter(|l| l["seq"].as_i64().unwrap() > cut)
                .cloned()
                .collect();
            assert_eq!(landed(&state, case, cut), later, "{} at {cut}", case.name);
            assert_eq!(json!(state.specs), json!(whole.specs), "{}", case.name);
            let known = |s: &ChannelState| s.ask_heads.keys().copied().collect::<Vec<_>>();
            assert_eq!(known(&state), known(&whole), "{}", case.name);
            assert_eq!(picked(&state, case), case.prs, "{} at {cut}", case.name);
        }
    }
}

#[test]
fn a_public_board_as_recorded() {
    let saved: Value = serde_json::from_str(include_str!("../vectors/rules_40.json")).unwrap();
    let base: FoldBase = serde_json::from_value(saved["filtered"]["base"].clone()).unwrap();
    let mut board = json!(public_board(&base));
    let mut expected = saved["filtered"]["board"].clone();
    for field in expected.as_object().unwrap().keys() {
        assert_eq!(board[field], expected[field], "{field}");
    }
    assert_eq!(board.take(), expected.take());
}

#[test]
fn a_request_of_a_name_that_is_an_agents_today_is_none() {
    let saved = saved();
    let case = &saved.cases[0];
    let (_, mut base) = saved.on(&case.messages, None, SAVED_AT);
    base.older_asks.as_mut().unwrap()["names"][1] = json!("pk-rui general dev");
    let (state, _) = saved.on(&[], Some(&base), i64::MAX);
    assert_eq!(state.ask_heads.keys().copied().collect::<Vec<_>>(), [1, 4]);
}

#[test]
fn an_old_request_without_its_words_says_where_they_are() {
    let saved = saved();
    let (state, _) = saved.on(&saved.cases[0].messages, None, SAVED_AT);
    let (_, base) = saved.on(&saved.cases[0].messages, None, SAVED_AT);
    let (later, _) = saved.on(&[], Some(&base), i64::MAX);
    let line = |s: &ChannelState, me| ask_line(s, s.ask_heads.get(&1), me);
    assert_eq!(line(&state, Some("dev")), "#1 ana: “words 1”");
    assert_eq!(
        line(&later, Some("dev")),
        "#1 ana: an old request: `kiwi show 1`"
    );
    assert_eq!(line(&later, None), "#1 ana: (words not shown)");
}

#[test]
fn a_public_board_names_no_old_request_of_a_sealed_room() {
    let saved = saved();
    let case = &saved.cases[0];
    let (_, mut base) = saved.on(&case.messages, None, SAVED_AT);
    let asks = |b: &FoldBase| -> Vec<i64> {
        let packed = b.older_asks.as_ref();
        packed
            .map(unpack_asks)
            .unwrap_or_default()
            .iter()
            .map(|h| h.id)
            .collect()
    };
    assert_eq!(asks(&public_board(&base)), [1, 3, 4]);
    let packed = base.older_asks.as_mut().unwrap();
    packed["names"][0] = json!("pk-ana hutroom1 ana");
    packed["names"][1] = json!("pk-rui  rui");
    let sealed: SecretRoom = serde_json::from_value(json!({ "n": 1, "seals": [] })).unwrap();
    base.secret = Some(vec![("hutroom1".to_owned(), sealed)]);
    assert_eq!(asks(&base), [1, 3, 4]);
    assert_eq!(asks(&public_board(&base)), [4]);

    let (_, mut early) = saved.on(&case.messages, None, 4);
    let heads = early.ask_heads.as_mut().unwrap();
    heads[0].room = Some("hutroom1".to_owned());
    early.secret = base.secret.clone();
    early.room_unknown = Some(vec![4]);
    let told = public_board(&early).ask_heads.unwrap();
    let told: Vec<_> = told.iter().map(|h| (h.id, h.words.as_deref())).collect();
    assert_eq!(told, [(3, Some("#3"))]);
}
