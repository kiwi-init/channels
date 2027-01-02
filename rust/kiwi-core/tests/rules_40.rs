use kiwi_core::ChannelState;
use kiwi_core::base_wire::{base_from_wire, to_wire};
use kiwi_core::format::ask_line;
use kiwi_core::prs::pr_of_task;
use kiwi_core::public_base::public_board;
use kiwi_core::state::asks::unpack_asks;
use kiwi_core::state::authors::unpack_authors;
use kiwi_core::state::fold::fold_with_base;
use kiwi_core::state::older_edits::unpack_edits;
use kiwi_core::state::specs::with_title_only;
use kiwi_core::state::types::{DutyNote, FoldBase, Roster, SecretRoom, Spec};
use kiwi_core::wire::Message;
use serde_json::{Map, Value, json};

const SAVED_AT: i64 = 11_500;

type Titled = (i64, String, Option<String>);

struct Case {
    name: String,
    lands: Vec<Value>,
    first_saved: i64,
    prs: Vec<(i64, Option<i64>)>,
    open: Option<Value>,
    rooms: Vec<(i64, String)>,
    kept: Option<Vec<(i64, String)>>,
    titles: Vec<Titled>,
    texts: Option<Vec<Option<String>>>,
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
        open: c.get("open").cloned(),
        rooms: serde_json::from_value(c["rooms"].clone()).unwrap_or_default(),
        kept: serde_json::from_value(c["kept"].clone()).unwrap(),
        titles: serde_json::from_value(c["titles"].clone()).unwrap_or_default(),
        texts: serde_json::from_value(c["texts"].clone()).unwrap(),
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

fn tasks(s: &ChannelState) -> Value {
    let task = |t: &kiwi_core::state::types::Task| json!([t.id, t.state, t.cancelled.is_some()]);
    s.tasks.values().map(task).collect()
}

fn rooms(s: &ChannelState, case: &Case, after: i64) -> Vec<(i64, String)> {
    let room = |seq: &i64| s.room_of.get(seq).map_or("general", |r| r.as_str());
    let late = case.rooms.iter().filter(|(seq, _)| *seq > after);
    late.map(|(seq, _)| (*seq, room(seq).to_owned())).collect()
}

fn titled(s: &ChannelState, case: &Case) -> Vec<Titled> {
    let one = |id: &i64| {
        let task = &s.tasks[id];
        let head = task.ask.and_then(|ask| s.ask_heads.get(&ask));
        (*id, task.title.clone(), head.and_then(|h| h.words.clone()))
    };
    case.titles.iter().map(|(id, ..)| one(id)).collect()
}

fn written(s: &ChannelState, case: &Case) -> Option<Vec<Option<String>>> {
    case.texts.as_ref()?;
    Some(vec![
        s.charter.as_ref().map(|c| c.text.clone()),
        s.hold.as_ref().and_then(|h| h.note.clone()),
        s.rooms.get("room0001").map(|r| r.name.clone()),
    ])
}

fn as_kept(whole: &ChannelState, state: &ChannelState) -> Vec<Spec> {
    let short = |ask: &i64| state.specs.get(ask).is_some_and(|sp| sp.title_only);
    let kept = |sp: &Spec| match short(&sp.ask) {
        true => with_title_only(sp),
        false => sp.clone(),
    };
    whole.specs.values().map(kept).collect()
}

#[test]
fn with_the_whole_history_as_recorded() {
    let saved = saved();
    for case in &saved.cases {
        let (state, _) = saved.on(&case.messages, None, i64::MAX);
        assert_eq!(landed(&state, case, 0), case.lands, "{}", case.name);
        assert_eq!(picked(&state, case), case.prs, "{}", case.name);
        assert_eq!(rooms(&state, case, 0), case.rooms, "{}", case.name);
        assert_eq!(titled(&state, case), case.titles, "{}", case.name);
        assert_eq!(written(&state, case), case.texts, "{}", case.name);
        if let Some(open) = &case.open {
            assert_eq!(tasks(&state), *open, "{}", case.name);
        }
    }
}

#[test]
fn from_a_saved_state_and_from_one_saved_from_it_at_every_cut() {
    let saved = saved();
    for case in &saved.cases {
        let (whole, _) = saved.on(&case.messages, None, i64::MAX);
        let (_, first) = saved.on(&case.messages, None, case.first_saved);
        if let Some(kept) = &case.kept {
            let specs = first.specs.iter().flatten();
            let texts: Vec<_> = specs.map(|sp| (sp.ask, sp.text.clone())).collect();
            assert_eq!(texts, *kept, "{}", case.name);
        }
        for cut in case
            .messages
            .iter()
            .map(|m| m.seq)
            .filter(|s| *s >= case.first_saved)
        {
            let (_, second) = saved.on(&case.messages, Some(&first), cut);
            let (_, second) = saved.on(&case.messages, Some(&second), cut);
            let (state, _) = saved.on(&case.messages, Some(&second), i64::MAX);
            let later: Vec<Value> = case
                .lands
                .iter()
                .filter(|l| l["seq"].as_i64().unwrap() > cut)
                .cloned()
                .collect();
            assert_eq!(landed(&state, case, cut), later, "{} at {cut}", case.name);
            let specs: Vec<Spec> = state.specs.values().cloned().collect();
            assert_eq!(specs, as_kept(&whole, &state), "{}", case.name);
            assert_eq!(tasks(&state), tasks(&whole), "{}", case.name);
            assert_eq!(rooms(&state, case, cut), rooms(&whole, case, cut));
            assert_eq!(titled(&state, case), case.titles, "{}", case.name);
            assert_eq!(written(&state, case), case.texts, "{}", case.name);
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
fn a_persons_name_that_is_an_agents_today_leaves_no_request_of_its_own() {
    let mut saved = saved();
    let sent = |seq: i64, from: &str, more: Value| -> Message {
        let mut m = json!({
            "v": 1, "id": format!("m{seq}"), "seq": seq, "from": from, "pk": format!("pk-{from}"),
            "sigOk": true, "ops": 37, "kind": "event", "body": "", "ts": seq * 1000, "rts": seq * 1000,
        });
        let fields = m.as_object_mut().unwrap();
        fields.extend(more.as_object().unwrap().clone());
        serde_json::from_value(m).unwrap()
    };
    let add = |title: &str, more: Value| {
        let mut ev = json!({ "op": "task.add", "title": title });
        ev.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        ev
    };
    let issue = json!({ "issue": { "repo": "o/r", "number": 3 } });
    let messages = [
        sent(1, "ana", json!({ "ev": add("on its own", json!({})) })),
        sent(
            2,
            "lead",
            json!({ "ev": add("a part of it", json!({ "from": 1 })) }),
        ),
        sent(3, "ana", json!({ "ev": add("of an issue", issue) })),
        sent(4, "ana", json!({ "kind": "msg", "body": "words" })),
        sent(
            5,
            "lead",
            json!({ "ev": { "op": "spec.set", "ask": 4, "text": "# Its spec" } }),
        ),
        sent(
            6,
            "lead",
            json!({ "re": [4], "ev": add("under the request", json!({})) }),
        ),
        sent(
            7,
            "rui",
            json!({ "re": [4], "ev": add("by a person", json!({})) }),
        ),
    ];
    let (_, base) = saved.on(&messages, None, i64::MAX);
    let mut today = json!(saved.roster);
    let seats = today.as_array_mut().unwrap();
    let ana = seats.iter().position(|m| m["name"] == "ana").unwrap();
    seats[ana]["active"] = json!(false);
    let mut taken = seats[ana].clone();
    taken["active"] = json!(true);
    taken["kind"] = json!("agent");
    taken["pk"] = json!("pk-other");
    taken.as_object_mut().unwrap().remove("sponsor");
    seats.insert(ana + 1, taken);
    saved.roster = serde_json::from_value(today).unwrap();
    let (whole, _) = saved.on(&messages, None, i64::MAX);
    let (later, _) = saved.on(&[], Some(&base), i64::MAX);
    let mine = |s: &ChannelState| {
        let asks: Vec<_> = s.tasks.values().map(|t| (t.id, t.ask)).collect();
        let heads: Vec<_> = s.ask_heads.keys().copied().collect();
        (heads, s.specs.len(), asks)
    };
    let expected = vec![(1, None), (2, None), (3, Some(3)), (6, None), (7, Some(7))];
    assert_eq!(mine(&whole), (vec![3, 7], 0, expected));
    assert_eq!(mine(&later), mine(&whole));
}

#[derive(serde::Deserialize)]
struct HeadBefore {
    #[serde(rename = "words")]
    _words: String,
    #[serde(rename = "at")]
    _at: i64,
}

#[test]
fn a_saved_state_is_readable_for_the_rules_before() {
    let saved = saved();
    for case in &saved.cases {
        let mut from: Option<FoldBase> = None;
        for through in [case.first_saved, i64::MAX, i64::MAX] {
            let (_, base) = saved.on(&case.messages, from.as_ref(), through);
            for base in [&base, &public_board(&base)] {
                let heads = to_wire(base)["askHeads"].clone();
                serde_json::from_value::<Vec<HeadBefore>>(heads).expect(&case.name);
            }
            from = Some(base);
        }
    }
}

#[test]
fn a_request_whose_words_are_gone_is_saved_with_a_mark_of_its_own() {
    let saved = saved();
    let case = &saved.cases[0];
    let (_, first) = saved.on(&case.messages, None, SAVED_AT);
    let (_, again) = saved.on(&case.messages, Some(&first), i64::MAX);
    let head = json!({ "id": 1, "by": "ana", "pk": "pk-ana", "words": "", "at": 0, "room": "general", "lost": true });
    assert_eq!(to_wire(&again)["askHeads"][0], head);
    let read = json!({ "id": 1, "by": "ana", "pk": "pk-ana", "room": "general" });
    assert_eq!(json!(again.ask_heads.unwrap()[0]), read);
}

#[test]
fn a_saved_state_with_a_packed_list_is_kept_or_none_as_recorded() {
    let file: Value = serde_json::from_str(include_str!("../vectors/rules_40.json")).unwrap();
    let lists: Vec<(String, Value, bool)> = serde_json::from_value(file["lists"].clone()).unwrap();
    let saved = saved();
    let (_, base) = saved.on(&saved.cases[3].messages, None, SAVED_AT);
    let wire = to_wire(&base);
    for field in ["authors", "askedBy", "olderAsks", "olderPlaces"] {
        for (name, runs, kept) in &lists {
            let mut wire = wire.clone();
            wire[field] = json!({ "names": ["pk-ana general ana"], "runs": runs });
            assert_eq!(base_from_wire(&wire).is_some(), *kept, "{field}: {name}");
        }
    }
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

type Filed = (i64, String, bool);

fn filed(s: &ChannelState) -> (Vec<Filed>, Option<String>, Value, Value) {
    let heads = s.ask_heads.values();
    (
        heads.map(|h| (h.id, h.by.clone(), h.on_issue)).collect(),
        s.ask_heads.get(&2).and_then(|h| h.words.clone()),
        json!(s.specs.values().collect::<Vec<_>>()),
        json!(s.tasks.values().collect::<Vec<_>>()),
    )
}

#[test]
fn a_state_the_rules_before_saved_keeps_the_requests_an_agent_filed_from_issues() {
    let v: Value = serde_json::from_str(include_str!("../vectors/rules_39_bases.json")).unwrap();
    let messages: Vec<Message> = serde_json::from_value(v["cases"][0]["messages"].clone()).unwrap();
    let base = base_from_wire(&v["cases"][0]["base"]).unwrap();
    assert_eq!(base.rules, Some(39));
    assert!(base.ask_heads.iter().flatten().all(|h| !h.on_issue));
    let older = Saved {
        now: v["now"].as_i64().unwrap(),
        roster: serde_json::from_value(v["roster"].clone()).unwrap(),
        cases: Vec::new(),
    };
    let (all, _) = older.on(&messages, None, i64::MAX);
    for cut in messages.iter().map(|m| m.seq).filter(|seq| *seq >= base.n) {
        let (whole, _) = older.on(&messages, None, cut);
        let told = filed(&whole);
        assert_eq!(told.1.as_deref(), Some("the first title"));
        let marked: Vec<i64> = told.0.iter().filter(|h| h.2).map(|h| h.0).collect();
        assert_eq!(marked, [2, 5]);
        let (on, next) = older.on(&messages, Some(&base), cut);
        assert_eq!(filed(&on), told, "at {cut}");
        let (again, _) = older.on(&messages, Some(&next), cut);
        assert_eq!(filed(&again), told, "saved again at {cut}");
        let (later, _) = older.on(&messages, Some(&next), i64::MAX);
        assert_eq!(filed(&later), filed(&all), "from {cut} to the end");
    }
}

fn board(s: &ChannelState) -> Value {
    let owned = s.lead_owned.iter();
    let answered = owned.filter_map(|(seq, o)| Some([*seq, o.answer.as_ref()?.seq]));
    let checks = s.checks.values();
    let posters = s.tasks[&5].posters.clone();
    json!({
        "open": s.open_asks.iter().map(|m| m.seq).collect::<Vec<_>>(),
        "answered": answered.collect::<Vec<_>>(),
        "checks": checks.flat_map(|c| c.answers.iter().flatten().map(|a| a.seq)).collect::<Vec<_>>(),
        "posters": posters.unwrap_or_default(),
    })
}

#[test]
fn a_reply_from_inside_a_members_only_room_answers_only_what_stands_in_that_room() {
    let all: Value = serde_json::from_str(include_str!("../vectors/rules_40.json")).unwrap();
    let saved = saved();
    let answers = &all["answers"];
    let recorded = |when: &str, who: &str| {
        let mut board = answers[when].clone();
        for field in ["open", "answered"] {
            board[field] = answers[when][field][who].clone();
        }
        board
    };
    for who in ["inside", "outside"] {
        let messages: Vec<Message> = serde_json::from_value(answers[who].clone()).unwrap();
        let (then, _) = saved.on(&messages, None, answers["firstSaved"].as_i64().unwrap());
        assert_eq!(board(&then), recorded("then", who), "{who}");
        let (whole, _) = saved.on(&messages, None, i64::MAX);
        assert_eq!(board(&whole), recorded("now", who), "{who}");
        for cut in messages.iter().map(|m| m.seq) {
            let (_, base) = saved.on(&messages, None, cut);
            for next in messages.iter().map(|m| m.seq).filter(|seq| *seq >= cut) {
                let (_, again) = saved.on(&messages, Some(&base), next);
                let (state, _) = saved.on(&messages, Some(&again), i64::MAX);
                let (mut was, mut now) = (board(&state), board(&whole));
                let kept = was["answered"].take();
                let all = now["answered"].take();
                assert_eq!(was, now, "{who} at {cut}, {next}");
                let all = all.as_array().unwrap();
                assert!(kept.as_array().unwrap().iter().all(|a| all.contains(a)));
                assert!(kept.as_array().unwrap().contains(&json!([3, 12_003])));
                assert_eq!(state.tasks, whole.tasks, "{who} at {cut}, {next}");
            }
        }
    }
}

const TOLD: [&str; 15] = [
    "tasks",
    "checks",
    "specs",
    "asks",
    "answered",
    "askHeads",
    "olderAsks",
    "threadOf",
    "threadPeople",
    "reactions",
    "reactSeqs",
    "deleted",
    "chatBy",
    "authors",
    "askedBy",
];

fn told_outside(base: &FoldBase, letters: &[i64]) -> Value {
    let board = public_board(base);
    let all = serde_json::to_value(&board).unwrap();
    let mut out: Map<String, Value> = TOLD
        .iter()
        .map(|k| ((*k).to_owned(), all.get(*k).cloned().unwrap_or_default()))
        .collect();
    let counts = board.places_before.iter().flatten();
    let counts: Vec<Value> = counts
        .map(|c| json!(c))
        .filter(|c| c[0]["kind"] != "main")
        .collect();
    let places = board.place_of.iter();
    let places: Vec<Value> = places
        .filter(|(seq, _)| !letters.contains(seq))
        .map(|p| json!(p))
        .collect();
    out.insert("counts".to_owned(), json!(counts));
    out.insert("placeOf".to_owned(), json!(places));
    Value::Object(out)
}

#[test]
fn what_is_written_in_a_sealed_room_changes_nothing_outside_it() {
    let all: Value = serde_json::from_str(include_str!("../vectors/rules_40.json")).unwrap();
    let saved = saved();
    let list =
        |who: &str| -> Vec<Message> { serde_json::from_value(all["sealed"][who].clone()).unwrap() };
    let (inside, outside) = (list("inside"), list("outside"));
    let letters = inside.iter().filter(|m| m.sealed.is_some());
    let letters: Vec<i64> = letters.map(|m| m.seq).collect();
    let (whole, _) = saved.on(&inside, None, i64::MAX);
    let refused: Vec<_> = whole.rejected.iter().collect();
    assert_eq!(json!(refused), all["sealed"]["refused"]);
    assert_eq!(whole.edits[&22].seq, 12_001);
    assert_eq!(whole.edits[&4].seq, 12_003);
    assert_eq!(whole.deleted.keys().collect::<Vec<_>>(), [&5]);
    let (waiting, _) = saved.on(&inside, None, 15);
    let open = waiting.open_asks.iter();
    let open: Vec<_> = open.map(|m| (m.seq, m.holds.clone())).collect();
    assert_eq!(open, [(3, Some(vec![2])), (14, Some(vec![2]))]);
    for cut in inside.iter().map(|m| m.seq) {
        let (_, mine) = saved.on(&inside, None, cut);
        let (_, theirs) = saved.on(&outside, None, cut);
        assert_eq!(
            told_outside(&mine, &letters),
            told_outside(&theirs, &letters),
            "at {cut}"
        );
        for next in inside.iter().map(|m| m.seq).filter(|seq| *seq >= cut) {
            let (_, mine) = saved.on(&inside, Some(&mine), next);
            let (_, theirs) = saved.on(&outside, Some(&theirs), next);
            assert_eq!(
                told_outside(&mine, &letters),
                told_outside(&theirs, &letters),
                "at {cut}, {next}"
            );
        }
    }
}

#[test]
fn members_refuse_what_was_sent_in_a_sealed_room_when_it_is_sent_again_in_the_open() {
    let all: Value = serde_json::from_str(include_str!("../vectors/rules_40.json")).unwrap();
    let saved = saved();
    let messages: Vec<Message> = serde_json::from_value(all["copies"]["messages"].clone()).unwrap();
    let refused: Vec<(i64, String)> =
        serde_json::from_value(all["copies"]["refused"].clone()).unwrap();
    let check = |base: Option<(&FoldBase, i64)>, cut: i64| {
        let (state, kept) = saved.on(&messages, base.map(|(kept, _)| kept), cut);
        let known = base.map_or(0, |(_, saved)| saved - 5_000);
        let got: Vec<_> = state.rejected.iter().collect();
        let want: Vec<_> = refused
            .iter()
            .filter(|(seq, _)| *seq > known && *seq <= cut)
            .collect();
        assert_eq!(json!(got), json!(want), "at {cut}");
        assert!(state.deleted.is_empty(), "at {cut}");
        for (seq, why) in &public_board(&kept).rejected {
            let named = [4, 5, 6, 10]
                .iter()
                .any(|n| seq == n || why.contains(&format!("#{n},")));
            assert!(!named, "#{seq} at {cut}: {why}");
        }
        kept
    };
    for cut in messages.iter().map(|m| m.seq) {
        let base = check(None, cut);
        for next in messages.iter().map(|m| m.seq).filter(|seq| *seq >= cut) {
            check(Some((&base, cut)), next);
        }
    }
}

fn open_entries(base: &FoldBase, letters: &[i64]) -> Value {
    let all = serde_json::to_value(base).unwrap();
    let open = |list: &Value| -> Vec<Value> {
        let pairs = list.as_array().cloned().unwrap_or_default();
        let seq = |pair: &Value| pair[0].as_i64().unwrap();
        pairs
            .into_iter()
            .filter(|p| !letters.contains(&seq(p)))
            .collect()
    };
    let lists = [
        "trust", "rejected", "threadOf", "chatBy", "roomOf", "placeOf",
    ];
    let mut out: Map<String, Value> = lists
        .iter()
        .map(|k| ((*k).to_owned(), json!(open(&all[*k]))))
        .collect();
    out.insert("threadPeople".to_owned(), all["threadPeople"].clone());
    for (name, packed) in [("authors", &base.authors), ("askedBy", &base.asked_by)] {
        let by = packed.as_ref().and_then(unpack_authors).unwrap_or_default();
        let by: Vec<Value> = by.iter().map(|pair| json!(pair)).collect();
        out.insert(name.to_owned(), json!(open(&json!(by))));
    }
    Value::Object(out)
}

#[test]
fn what_is_refused_in_the_open_stays_known_outside_next_to_what_is_refused_in_a_sealed_room() {
    let all: Value = serde_json::from_str(include_str!("../vectors/rules_40.json")).unwrap();
    let saved = saved();
    let list =
        |who: &str| -> Vec<Message> { serde_json::from_value(all["noisy"][who].clone()).unwrap() };
    let (inside, outside) = (list("inside"), list("outside"));
    let letters = inside.iter().filter(|m| m.sealed.is_some());
    let letters: Vec<i64> = letters.map(|m| m.seq).collect();
    let check = |mine: &FoldBase, theirs: &FoldBase, at: [i64; 2]| {
        let own = open_entries(theirs, &letters);
        assert_eq!(open_entries(&public_board(theirs), &letters), own, "{at:?}");
        assert_eq!(open_entries(&public_board(mine), &letters), own, "{at:?}");
    };
    for cut in inside.iter().map(|m| m.seq) {
        let (_, mine) = saved.on(&inside, None, cut);
        let (_, theirs) = saved.on(&outside, None, cut);
        check(&mine, &theirs, [0, cut]);
        for next in inside.iter().map(|m| m.seq).filter(|seq| *seq >= cut) {
            let (_, mine) = saved.on(&inside, Some(&mine), next);
            let (_, theirs) = saved.on(&outside, Some(&theirs), next);
            check(&mine, &theirs, [cut, next]);
        }
    }
    let general: Vec<i64> = serde_json::from_value(all["noisy"]["general"].clone()).unwrap();
    for messages in [&inside, &outside] {
        let (state, _) = saved.on(messages, None, i64::MAX);
        for seq in &general {
            assert_eq!(json!(state.trust[seq]), "verified", "#{seq}");
            assert_eq!(state.room_of[seq], "general", "#{seq}");
        }
    }
}

#[test]
fn an_edit_changes_the_words_of_a_request_and_of_an_answer_quoted_to_the_lead() {
    let saved: Value = serde_json::from_str(include_str!("../vectors/rules_40.json")).unwrap();
    let edited = &saved["edited"];
    let roster: Roster = serde_json::from_value(edited["roster"].clone()).unwrap();
    let now = saved["now"].as_i64().unwrap();
    let go = |messages: &[Message], from: Option<&FoldBase>, through: i64| {
        let after = from.map_or(0, |b| b.n);
        let part: Vec<Message> = messages
            .iter()
            .filter(|m| m.seq > after && m.seq <= through)
            .cloned()
            .collect();
        let mut kept = None;
        let mut keep = |b: FoldBase| kept = Some(b);
        let state = fold_with_base(&part, &roster, now, None, None, from, Some(&mut keep));
        (state, base_from_wire(&to_wire(&kept.unwrap())).unwrap())
    };
    let view = |s: &ChannelState| json!([s.ask_heads, s.off_duty, s.tasks]);
    for case in edited["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let messages: Vec<Message> = serde_json::from_value(case["messages"].clone()).unwrap();
        let (whole, _) = go(&messages, None, i64::MAX);
        let refused: Vec<i64> = whole.rejected.keys().copied().collect();
        assert_eq!(json!(refused), case["refused"], "{name}");
        if let Some(words) = case["words"].as_str() {
            let head = &whole.ask_heads[&1];
            assert_eq!(head.words.as_deref(), Some(words), "{name}");
            assert_eq!(head.goal.as_deref(), Some("the goal"), "{name}");
        } else {
            let off = json!(whole.off_duty);
            assert_eq!(off["notes"][0]["said"], case["said"], "{name}");
        }
        for cut in messages.iter().map(|m| m.seq) {
            let (_, base) = go(&messages, None, cut);
            let mut first_words = base.clone();
            let changed: Vec<i64> = base.edits.iter().map(|(seq, _)| *seq).collect();
            for h in first_words.ask_heads.iter_mut().flatten() {
                if changed.contains(&h.id) {
                    h.words = Some("first words".into());
                }
            }
            for n in first_words
                .off_duty
                .iter_mut()
                .flatten()
                .flat_map(|o| &mut o.notes)
            {
                if let DutyNote::Answer { seq, said, .. } = n
                    && changed.contains(seq)
                {
                    *said = "first words".into();
                }
            }
            for rules in [38, 40] {
                first_words.rules = Some(rules);
                let (state, _) = go(&messages, Some(&first_words), i64::MAX);
                assert_eq!(view(&state), view(&whole), "{name}, rules {rules} at {cut}");
            }
            for then in messages.iter().map(|m| m.seq).filter(|s| *s >= cut) {
                let (_, again) = go(&messages, Some(&base), then);
                let (state, _) = go(&messages, Some(&again), i64::MAX);
                assert_eq!(view(&state), view(&whole), "{name} at {cut} and {then}");
            }
        }
    }
}

fn all_edits(s: &ChannelState) -> Vec<(i64, i64)> {
    let late = s.edits.iter().map(|(line, e)| (*line, e.seq));
    let older = s.older_edits.iter().map(|(line, seq)| (*line, *seq));
    let mut all: Vec<(i64, i64)> = older.chain(late).collect();
    all.sort_unstable();
    all
}

#[test]
fn which_edits_were_accepted_stays_known_for_old_messages() {
    let file: Value = serde_json::from_str(include_str!("../vectors/rules_40.json")).unwrap();
    let late = &file["late"];
    let saved = saved();
    let inside: Vec<Message> = serde_json::from_value(late["inside"].clone()).unwrap();
    let edits: Vec<(i64, i64)> = serde_json::from_value(late["edits"].clone()).unwrap();
    let cuts: Vec<i64> = inside.iter().map(|m| m.seq).collect();
    let (whole, base) = saved.on(&inside, None, i64::MAX);
    let refused: Vec<i64> = whole.rejected.keys().copied().collect();
    assert_eq!(json!(refused), late["refused"]);
    assert_eq!(all_edits(&whole), edits);
    assert_eq!(json!(base.older_edits), late["packed"]["inside"]);
    for (i, a) in cuts.iter().enumerate() {
        let (_, first) = saved.on(&inside, None, *a);
        for (j, b) in cuts.iter().enumerate().skip(i) {
            let (_, second) = saved.on(&inside, Some(&first), *b);
            for c in cuts[j..].iter().filter(|seq| **seq > 19) {
                let (_, third) = saved.on(&inside, Some(&second), *c);
                let (state, last) = saved.on(&inside, Some(&third), i64::MAX);
                assert_eq!(all_edits(&state), edits, "{a}, {b} and {c}");
                assert_eq!(last.older_edits, base.older_edits, "{a}, {b} and {c}");
            }
        }
    }
    let (_, mut first) = saved.on(&inside, None, 11_500);
    first.older_edits = None;
    let (state, next) = saved.on(&inside, Some(&first), i64::MAX);
    assert_eq!(next.older_edits, None);
    assert_eq!(all_edits(&state), [(6, 11_501), (7, 11_502)]);
}

#[test]
fn who_is_not_in_a_members_only_room_learns_of_no_edit_there() {
    let file: Value = serde_json::from_str(include_str!("../vectors/rules_40.json")).unwrap();
    let late = &file["late"];
    let saved = saved();
    let list = |who: &str| -> Vec<Message> { serde_json::from_value(late[who].clone()).unwrap() };
    let (inside, outside) = (list("inside"), list("outside"));
    let cuts: Vec<i64> = inside.iter().map(|m| m.seq).collect();
    for (i, a) in cuts.iter().enumerate() {
        let (_, mine) = saved.on(&inside, None, *a);
        let (_, theirs) = saved.on(&outside, None, *a);
        assert_eq!(public_board(&mine).older_edits, theirs.older_edits, "{a}");
        for b in &cuts[i..] {
            let (_, mine) = saved.on(&inside, Some(&mine), *b);
            let (_, theirs) = saved.on(&outside, Some(&theirs), *b);
            let told = public_board(&mine).older_edits;
            assert_eq!(told, theirs.older_edits, "{a} and {b}");
        }
    }
    let (_, last) = saved.on(&inside, None, i64::MAX);
    let told = json!(public_board(&last).older_edits);
    assert_eq!(told, late["packed"]["outside"]);
}

#[test]
fn a_list_of_old_edits_is_read_or_refused_as_recorded() {
    type List = (String, Value, bool, Option<Vec<(i64, i64)>>);
    let file: Value = serde_json::from_str(include_str!("../vectors/rules_40.json")).unwrap();
    let lists: Vec<List> = serde_json::from_value(file["late"]["lists"].clone()).unwrap();
    let inside: Vec<Message> = serde_json::from_value(file["late"]["inside"].clone()).unwrap();
    let (_, base) = saved().on(&inside, None, i64::MAX);
    for (name, packed, kept, read) in lists {
        let mut wire = to_wire(&base);
        wire["olderEdits"] = packed;
        let back = base_from_wire(&wire);
        assert_eq!(back.is_some(), kept, "{name}");
        let got = back.and_then(|b| unpack_edits(b.older_edits.as_ref()));
        let got = got.map(|of| of.into_iter().collect::<Vec<_>>());
        assert_eq!(got, read, "{name}");
    }
}
