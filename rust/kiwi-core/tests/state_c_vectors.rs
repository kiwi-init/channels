//! The task, place, room, spec, ask, check, reset, clock, landing-step and
//! checkpoint-ask rules must answer exactly what the TypeScript answers. Vectors come
//! from `vectors/state_c.ts` (run with bun from the repo root) over tricky text and over
//! channel states folded from the recorded cases in `fold.json.gz`.

use std::cell::RefCell;
use std::io::Read;

use kiwi_core::ChannelState;
use kiwi_core::checks::CheckArtifact;
use kiwi_core::js;
use kiwi_core::prs::pr_of_task;
use kiwi_core::serde_util::OMap;
use kiwi_core::state::asks::{
    Anchors, AskLookup, Handed, ask_groups, ask_of_message, ask_refusal, decided_on_work,
    direct_thread_start, handed_to, held_by, lead_for_ask, lead_holds_for, open_asks_on_work,
    read_handed_over,
};
use kiwi_core::state::checkpoint_asks::{checkpoint_ask_for, checkpoint_ask_status, owed_by};
use kiwi_core::state::clocks::{
    ClockView, Mark, Nudge, NudgeWho, TickMark, Wake, nudge, party_of_key, rolled, tick,
    timed_step, wait_active, wait_ended_by, wake_got,
};
use kiwi_core::state::landing_steps::{
    Editor, Pause, StepMark, StepView, edit_steps, held_step, landed_refusal, migrate_checks,
    observed_refusal, pausing_step, question_answered, run_sight, step_edit_refusal,
    step_observations, unnoted,
};
use kiwi_core::state::places::{
    Outgoing, ThreadAsk, ThreadChoice, choose_thread, dm_place, in_general, leads_task_of,
    long_for_general, not_direct, place_from_key, place_key, replied_at, summarize,
    tasks_awaiting_people, thread_members, went_to,
};
use kiwi_core::state::reset::{ResetEv, no_reviewer, reset_line, reset_refusal};
use kiwi_core::state::rooms::{find_room, room_name, spec_room};
use kiwi_core::state::specs::{
    changed_since_approval, closes_on_its_own, done_when, free_agents, on_spec, spec_queue,
    spec_stage, spec_title, spec_title_of, task_spec_refusal, tick_done_when, unanswered_comments,
};
use kiwi_core::state::tasks::{
    FromWho, LandingChange, VerdictEv, landing_refusal, landing_reopens, open_round, parse_task_id,
    review_claim_refusal, review_move_refusal, revised_out, similar_open_tasks, titles_look_alike,
    verdict_refusal,
};
use kiwi_core::state::types::{
    AskHead, MemberKind, Place, Room, Spec, SpecApproved, SpecMark, StepSpec, StepWaitSpec, Task,
};
use kiwi_core::steps::StepEdit;
use kiwi_core::task_snapshot::{SnapshotFacts, snapshot_lines, well_formed_snapshot};
use kiwi_core::wire::{Verdict, WakeGot, WakeSeen};
use serde::Serialize;
use serde_json::{Map, Value, json};

const QUIET: i64 = 20 * 60_000;

fn gunzip(gz: &[u8]) -> Value {
    let mut text = String::new();
    flate2::read::GzDecoder::new(gz)
        .read_to_string(&mut text)
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

fn vectors() -> Value {
    gunzip(include_bytes!("../vectors/state_c.json.gz"))
}

fn fold_cases() -> Value {
    gunzip(include_bytes!("../vectors/fold.json.gz"))
}

fn j<T: Serialize>(x: T) -> Value {
    serde_json::to_value(x).unwrap()
}

/// Collects mismatches, so one run reports them all.
#[derive(Default)]
struct Diffs(Vec<String>);

impl Diffs {
    fn eq(&mut self, at: &str, got: Value, want: &Value) {
        if let Some(diff) = first_diff(&got, want, String::new()) {
            self.0.push(format!("{at}: {diff}"));
        }
    }

    fn done(self) {
        assert!(
            self.0.is_empty(),
            "{} mismatches, first:\n{}",
            self.0.len(),
            self.0[..self.0.len().min(12)].join("\n")
        );
    }
}

/// Where two JSON values first differ, and how.
fn first_diff(got: &Value, want: &Value, path: String) -> Option<String> {
    match (got, want) {
        (Value::Array(a), Value::Array(b)) if a.len() == b.len() => a
            .iter()
            .zip(b)
            .enumerate()
            .find_map(|(i, (x, y))| first_diff(x, y, format!("{path}[{i}]"))),
        (Value::Object(a), Value::Object(b)) => {
            let keys: indexmap::IndexSet<&String> = a.keys().chain(b.keys()).collect();
            keys.into_iter().find_map(|k| {
                first_diff(
                    a.get(k).unwrap_or(&Value::Null),
                    b.get(k).unwrap_or(&Value::Null),
                    format!("{path}.{k}"),
                )
                .or_else(|| {
                    (a.contains_key(k) != b.contains_key(k))
                        .then(|| format!("{path}.{k} present in one only"))
                })
            })
        }
        _ if got == want => None,
        _ => {
            let cut = |v: &Value| {
                let t = v.to_string();
                if t.len() > 400 {
                    format!(
                        "{}…",
                        &t[..t.char_indices().nth(400).map_or(t.len(), |(i, _)| i)]
                    )
                } else {
                    t
                }
            };
            Some(format!(
                "{path}\n    rust: {}\n    ts:   {}",
                cut(got),
                cut(want)
            ))
        }
    }
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap()
}

#[test]
fn titles_and_ids() {
    let v = vectors();
    let mut d = Diffs::default();
    let titles = v["titles"].as_array().unwrap();
    assert!(titles.len() > 1000);
    for t in titles {
        d.eq(
            &format!("titlesLookAlike({}, {})", t[0], t[1]),
            json!(titles_look_alike(s(&t[0]), s(&t[1]))),
            &t[2],
        );
    }
    for p in v["parse"].as_array().unwrap() {
        d.eq(
            &format!("parseTaskId({})", p[0]),
            json!(parse_task_id(s(&p[0]))),
            &p[1],
        );
    }
    for p in v["places"].as_array().unwrap() {
        let place = place_from_key(s(&p[0]));
        d.eq(&format!("placeFromKey({})", p[0]), j(&place), &p[1]);
        d.eq(
            &format!("placeKey({})", p[0]),
            json!(place.as_ref().map(place_key)),
            &p[2],
        );
    }
    for p in v["dms"].as_array().unwrap() {
        d.eq(
            &format!("dmPlace({}, {})", p[0], p[1]),
            j(dm_place(s(&p[0]), s(&p[1]))),
            &p[2],
        );
    }
    for r in v["rooms"].as_array().unwrap() {
        d.eq(
            &format!("roomName({})", r[0]),
            json!(room_name(&r[0])),
            &r[1],
        );
    }
    d.done();
}

fn dummy_head(words: Option<&str>, goal: Option<&str>) -> AskHead {
    AskHead {
        id: 1,
        by: "x".into(),
        words: words.unwrap_or("").into(),
        at: 0,
        goal: goal.map(Into::into),
        goal_by: None,
    }
}

fn approved_spec(text: &str, approved: &str) -> Spec {
    Spec {
        ask: 1,
        text: text.into(),
        v: 1,
        by: "x".into(),
        at: 0,
        started: SpecMark {
            seq: 1,
            by: "x".into(),
            at: 0,
        },
        edits: 1,
        editors: vec![],
        ready: None,
        approved: Some(SpecApproved {
            seq: 1,
            by: "x".into(),
            at: 0,
            v: 1,
            text: approved.into(),
        }),
        result: None,
        backs: vec![],
        comments: None,
        changes: None,
        room: None,
    }
}

fn tick_json(r: Result<String, String>) -> Value {
    match r {
        Ok(text) => json!({ "text": text }),
        Err(why) => json!({ "why": why }),
    }
}

#[test]
fn spec_text_rules() {
    let v = vectors();
    let mut d = Diffs::default();
    let specs = v["specText"].as_array().unwrap();
    let texts: Vec<&str> = specs.iter().map(|x| s(&x["text"])).collect();
    for (i, x) in specs.iter().enumerate() {
        let text = s(&x["text"]);
        let ask = 100 + i as i64;
        d.eq(
            &format!("specTitleOf #{i}"),
            json!(spec_title_of(text)),
            &x["title"],
        );
        let head = match i % 3 {
            0 => None,
            1 => Some(dummy_head(Some(&format!("words {i}")), None)),
            _ => Some(dummy_head(Some("w"), Some(&format!("goal {i}")))),
        };
        d.eq(
            &format!("specTitle #{i}"),
            json!(spec_title(ask, text, head.as_ref())),
            &x["titled"],
        );
        d.eq(&format!("doneWhen #{i}"), j(done_when(text)), &x["done"]);
        for t in x["ticks"].as_array().unwrap() {
            let w = s(&t[0]);
            d.eq(
                &format!("tickDoneWhen #{i} {w:?} done"),
                tick_json(tick_done_when(text, w, true)),
                &t[1],
            );
            d.eq(
                &format!("tickDoneWhen #{i} {w:?} undone"),
                tick_json(tick_done_when(text, w, false)),
                &t[2],
            );
        }
        let changed: Vec<bool> = texts
            .iter()
            .map(|other| changed_since_approval(&approved_spec(text, other)))
            .collect();
        d.eq(
            &format!("changedSinceApproval #{i}"),
            json!(changed),
            &x["changed"],
        );
        let head = (i % 2 == 1).then(|| dummy_head(Some("the words"), None));
        let room = spec_room(&OMap::new(), ask, text, head.as_ref(), "jo", 5);
        d.eq(&format!("specRoom #{i}"), j(&room), &x["room"]);
        let mut rooms = OMap::new();
        let plain = spec_room(&OMap::new(), ask, text, None, "jo", 5);
        rooms.insert(
            "r".to_owned(),
            Room {
                id: "r".into(),
                name: plain.name,
                created_by: Some("x".into()),
                at: 1,
                posters: None,
                members: None,
                dm: false,
                self_: false,
                spec: None,
                forked_from: None,
            },
        );
        d.eq(
            &format!("specRoom taken #{i}"),
            j(spec_room(&rooms, ask, text, None, "jo", 5)),
            &x["roomTaken"],
        );
    }
    d.done();
}

fn handed_json(h: &Handed) -> Value {
    let mut m = Map::new();
    m.insert("from".into(), json!(h.from));
    m.insert("question".into(), json!(h.question));
    m.insert("choices".into(), json!(h.choices));
    m.insert("holds".into(), json!(h.holds));
    if let Some(x) = &h.decision {
        m.insert("decision".into(), json!(x));
    }
    if let Some(x) = &h.area {
        m.insert("area".into(), json!(x));
    }
    if let Some(x) = &h.step {
        m.insert("step".into(), j(x));
    }
    Value::Object(m)
}

#[test]
fn handed_over_and_snapshots() {
    let v = vectors();
    let mut d = Diffs::default();
    for h in v["handed"].as_array().unwrap() {
        let got = read_handed_over(s(&h[0])).map_or(Value::Null, |x| handed_json(&x));
        d.eq(&format!("readHandedOver({})", h[0]), got, &h[1]);
    }
    for x in v["snapshots"].as_array().unwrap() {
        let e = x[0].as_object().unwrap();
        let ok = well_formed_snapshot(e);
        d.eq(&format!("wellFormedSnapshot({})", x[0]), json!(ok), &x[1]);
        if ok {
            let facts = SnapshotFacts {
                path: s(&e["path"]).into(),
                branch: e["branch"].as_str().map(Into::into),
                head: s(&e["head"]).into(),
                subject: s(&e["subject"]).into(),
                dirty: serde_json::from_value(e["dirty"].clone()).unwrap(),
                more: e.get("more").and_then(Value::as_i64),
                base: e
                    .get("base")
                    .map(|b| serde_json::from_value(b.clone()).unwrap()),
            };
            d.eq(
                &format!("snapshotLines({})", x[0]),
                json!(snapshot_lines(&facts)),
                &x[2],
            );
        }
    }
    d.done();
}

fn choice_json(c: &Result<ThreadChoice, String>) -> (Value, Value) {
    match c {
        Err(why) => (json!(why), Value::Null),
        Ok(c) => {
            let mut m = Map::new();
            if let Some(x) = c.task {
                m.insert("task".into(), json!(x));
            }
            if let Some(x) = &c.room {
                m.insert("room".into(), json!(x));
            }
            if c.dm {
                m.insert("dm".into(), json!(true));
            }
            if let Some(x) = &c.to {
                m.insert("to".into(), json!(x));
            }
            if let Some(x) = c.doing {
                m.insert("doing".into(), json!(x));
            }
            if let Some(x) = &c.several {
                m.insert("several".into(), json!(x));
            }
            if let Some(x) = c.briefs {
                m.insert("briefs".into(), json!(x));
            }
            if c.undm {
                m.insert("undm".into(), json!(true));
            }
            if let Some(x) = c.about {
                m.insert("about".into(), json!(x));
            }
            (Value::Object(m), json!(went_to(c)))
        }
    }
}

fn pause_json(p: Option<Pause>) -> Value {
    match p {
        None => Value::Null,
        Some(Pause::Hold {
            step,
            until,
            reason,
        }) => json!({ "kind": "hold", "step": step.id, "until": until, "reason": reason }),
        Some(Pause::Run { step, due, behind }) => {
            json!({ "kind": "run", "step": step.id, "due": due, "behind": behind })
        }
    }
}

fn task_facts(st: &ChannelState, now: i64, t: &Task, want: &Value, d: &mut Diffs, at: &str) {
    let head = st.head + 1;
    let open = open_round(t);
    let lead = st.lead.as_deref();
    let owner = t.owner.as_deref();
    let at = format!("{at} T{}", t.id);
    let at = at.as_str();
    let mut eq = |k: &str, got: Value| d.eq(&format!("{at} {k}"), got, &want[k]);

    eq(
        "rolled",
        json!([now, now + 3 * QUIET, t.created_at].map(|x| j(rolled(
            &ClockView::of(st),
            t,
            x,
            None
        )))),
    );
    eq(
        "tick",
        json!([None, owner, lead, t.review.as_deref()].map(|by| {
            let mut c = t.clone();
            tick(
                &ClockView::of(st),
                &mut c,
                TickMark {
                    seq: head,
                    at: now,
                    by,
                },
            );
            j(c.clock)
        })),
    );
    eq("timed", json!(timed_step(t)));
    eq(
        "waitActive",
        json!([now, now + 10 * QUIET].map(|x| wait_active(t, x))),
    );
    eq(
        "waitEnded",
        json!([owner, lead, Some("nobody")].map(|by| wait_ended_by(
            &ClockView::of(st),
            t,
            by.unwrap_or("x"),
            now,
            lead
        ))),
    );
    eq(
        "pause",
        json!([now, now + 10 * QUIET].map(|x| pause_json(pausing_step(&st.github, t, x)))),
    );
    eq("held", json!(held_step(t).map(|s| &s.id)));
    eq(
        "sight",
        j(t.steps
            .iter()
            .flatten()
            .map(|s| format!("{:?}", run_sight(&st.github, t, s)).to_lowercase())
            .collect::<Vec<_>>()),
    );
    eq(
        "similar",
        json!(
            similar_open_tasks(st, &t.title)
                .iter()
                .map(|x| x.id)
                .collect::<Vec<_>>()
        ),
    );
    eq(
        "members",
        json!(thread_members(st, &Place::Task { task: t.id })),
    );
    eq("noReviewer", json!(no_reviewer(&st.members, t)));

    let open_n = open.map_or(1, |o| o.n);
    let open_at = open
        .and_then(|o| o.at.as_deref())
        .filter(|a| !a.is_empty())
        .map(|a| format!(" {a} "));
    let verdicts = [
        verdict_refusal(
            t,
            Verdict::Approved,
            &VerdictEv {
                state: Some("done"),
                round: Some(open_n),
                at: open_at.as_deref(),
                body: false,
            },
            true,
            open,
        ),
        verdict_refusal(
            t,
            Verdict::Rejected,
            &VerdictEv {
                state: Some("doing"),
                round: Some(open_n),
                at: Some("deadbeef"),
                body: false,
            },
            true,
            open,
        ),
        verdict_refusal(
            t,
            Verdict::Approved,
            &VerdictEv {
                state: Some("done"),
                ..Default::default()
            },
            false,
            open,
        ),
        verdict_refusal(
            t,
            Verdict::Rejected,
            &VerdictEv {
                state: Some("doing"),
                body: true,
                ..Default::default()
            },
            true,
            open,
        ),
        verdict_refusal(
            t,
            Verdict::Approved,
            &VerdictEv {
                state: Some("doing"),
                round: Some(2),
                ..Default::default()
            },
            true,
            open,
        ),
        verdict_refusal(
            t,
            Verdict::Approved,
            &VerdictEv {
                state: Some("done"),
                round: Some(99),
                ..Default::default()
            },
            true,
            open,
        ),
        verdict_refusal(
            t,
            Verdict::Approved,
            &VerdictEv {
                state: Some("done"),
                round: Some(1),
                ..Default::default()
            },
            false,
            open,
        ),
    ];
    eq("verdict", json!(verdicts));

    let merge = "merge".to_owned();
    let tag = "release:tag".to_owned();
    let evs = [
        LandingChange {
            state: Some("landing"),
            ..Default::default()
        },
        LandingChange {
            state: Some("done"),
            ..Default::default()
        },
        LandingChange {
            state: Some("done"),
            verdict: Some(Verdict::Approved),
            ..Default::default()
        },
        LandingChange {
            close: Some("x"),
            ..Default::default()
        },
        LandingChange {
            then: Some(&merge),
            ..Default::default()
        },
        LandingChange {
            then: Some(&tag),
            ..Default::default()
        },
        LandingChange {
            lander: Some(None),
            ..Default::default()
        },
        LandingChange {
            lander: Some(Some("z")),
            ..Default::default()
        },
        LandingChange {
            owner: Some(Some("")),
            ..Default::default()
        },
        LandingChange {
            run: Some("r2"),
            ..Default::default()
        },
    ];
    let nobody = FromWho {
        person: false,
        lead: false,
    };
    let person = FromWho {
        person: true,
        lead: false,
    };
    eq(
        "landing",
        json!(
            evs.iter()
                .map(|ev| json!([
                    landing_refusal(t, ev, nobody),
                    landing_refusal(t, ev, person),
                    landing_reopens(t, ev)
                ]))
                .collect::<Vec<_>>()
        ),
    );
    eq(
        "claim",
        json!([owner.unwrap_or("x"), "x", "reviewer"].map(|w| review_claim_refusal(t, w, Some(w)))),
    );
    eq("claimOther", json!(review_claim_refusal(t, "x", Some("y"))));
    eq(
        "move",
        json!([
            review_move_refusal(t, "x", nobody, Some(Some("y"))),
            review_move_refusal(t, "x", nobody, None),
            review_move_refusal(t, t.review.as_deref().unwrap_or("q"), nobody, Some(None)),
        ]),
    );
    eq(
        "revised",
        json!([owner.unwrap_or("x"), t.created_by.as_str(), "x"].map(|w| revised_out(t, w, open))),
    );
    let review = t.review.as_deref();
    let state = Some(t.state.as_str());
    let moved = format!(" {} ", review.unwrap_or("q"));
    eq(
        "reset",
        json!([
            reset_refusal(
                &st.members,
                t,
                ResetEv {
                    judging: true,
                    ..Default::default()
                },
                review.unwrap_or("x"),
                review,
                state
            ),
            reset_refusal(
                &st.members,
                t,
                ResetEv {
                    claim: true,
                    ..Default::default()
                },
                owner.unwrap_or("x"),
                review,
                state
            ),
            reset_refusal(
                &st.members,
                t,
                ResetEv {
                    review: Some(Some(&moved)),
                    ..Default::default()
                },
                "x",
                review,
                Some("review")
            ),
        ]),
    );

    if let Some(clock) = rolled(&ClockView::of(st), t, now, None) {
        let party = party_of_key(&clock.key);
        let agent_queue = |n: &str| {
            st.members
                .get(n)
                .is_some_and(|m| m.kind == Some(MemberKind::Agent))
        };
        let lead_of = || lead.map(str::to_owned);
        let stands = |n: &str| {
            st.members
                .get(n)
                .is_some_and(|m| m.active)
                .then(|| n.to_owned())
        };
        let who = NudgeWho {
            agent_queue: &agent_queue,
            lead: &lead_of,
            stands: &stands,
        };
        let mut nudges = Vec::new();
        let first = if party == "@lead" {
            lead.unwrap_or("x").to_owned()
        } else {
            party.clone()
        };
        for step in [0u8, 1, 2, 3] {
            for k in [0i64, 1, 2, 4, 30, 80] {
                for by in [first.as_str(), "x"] {
                    let mut c = t.clone();
                    let at = clock.at + k * QUIET + 1;
                    let ev = Nudge {
                        mover: &party,
                        since: clock.seq,
                        step,
                        day: Some(if k > 40 { 1 } else { 0 }),
                        wake: (k == 2).then_some(WakeSeen::None),
                    };
                    let why = nudge(
                        &ClockView::of(st),
                        &mut c,
                        &ev,
                        Mark { seq: head, at, by },
                        &who,
                    );
                    nudges.push(json!([step, k, by, why, j(&c.clock)]));
                    if why.is_none() && step == 1 {
                        let mut w = c.clone();
                        let got = wake_got(
                            &ClockView::of(st),
                            &mut w,
                            Wake {
                                mover: &party,
                                since: clock.seq,
                                got: WakeGot::Read,
                            },
                            Mark {
                                seq: head + 1,
                                at: at + 1,
                                by,
                            },
                        );
                        nudges.push(json!(["wake", got, j(&w.clock)]));
                    }
                }
            }
        }
        let mut c = t.clone();
        let ev = Nudge {
            mover: &party,
            since: clock.seq + 1,
            step: 1,
            day: None,
            wake: None,
        };
        let why = nudge(
            &ClockView::of(st),
            &mut c,
            &ev,
            Mark {
                seq: head,
                at: now,
                by: "x",
            },
            &who,
        );
        nudges.push(json!(["moved", why]));
        eq("nudges", json!(nudges));
    }

    let steps = t.steps.as_deref().unwrap_or(&[]);
    if !steps.is_empty() {
        let sid = steps
            .iter()
            .find(|x| {
                matches!(
                    x.progress,
                    kiwi_core::state::types::StepProgress::Open { .. }
                )
            })
            .unwrap_or(&steps[0])
            .id
            .clone();
        let last = steps[steps.len() - 1].id.clone();
        let edits = vec![
            StepEdit::Skip {
                id: sid.clone(),
                why: "no".into(),
            },
            StepEdit::Wait {
                id: sid.clone(),
                reason: "later".into(),
                ms: 60_000,
            },
            StepEdit::Hold {
                id: sid.clone(),
                reason: "hold it".into(),
            },
            StepEdit::Unhold { id: sid.clone() },
            StepEdit::Run {
                id: sid.clone(),
                run: "ci".into(),
                expected: Some(600_000),
            },
            StepEdit::Run {
                id: sid.clone(),
                run: "ci".into(),
                expected: None,
            },
            StepEdit::By {
                id: sid.clone(),
                by: None,
            },
            StepEdit::By {
                id: sid.clone(),
                by: Some("zed".into()),
            },
            StepEdit::Move {
                id: sid.clone(),
                before: None,
            },
            StepEdit::Move {
                id: last,
                before: Some(sid.clone()),
            },
            StepEdit::Remove { id: sid.clone() },
            StepEdit::Add {
                step: StepSpec {
                    words: "extra".into(),
                    by: Some("zed".into()),
                    detector: None,
                    wait: None,
                    run: None,
                },
                before: Some(sid.clone()),
            },
            StepEdit::Add {
                step: StepSpec {
                    words: "timed".into(),
                    by: None,
                    detector: None,
                    wait: Some(StepWaitSpec {
                        reason: "r".into(),
                        ms: 5000,
                        until: None,
                    }),
                    run: None,
                },
                before: None,
            },
            StepEdit::Skip {
                id: "s999".into(),
                why: "x".into(),
            },
        ];
        let notes = RefCell::new(Vec::<String>::new());
        let closed =
            |task: &Task, _seq: i64| notes.borrow_mut().push(format!("closed T{}", task.id));
        let mark = StepMark {
            seq: head,
            by: "x",
            at: now,
            closed: &closed,
        };
        let out: Vec<Value> = edits
            .iter()
            .map(|e| {
                let refusals = [
                    step_edit_refusal(
                        t,
                        e,
                        Editor {
                            name: owner.unwrap_or("x"),
                            person: false,
                            lead: false,
                        },
                    ),
                    step_edit_refusal(
                        t,
                        e,
                        Editor {
                            name: "x",
                            person: true,
                            lead: false,
                        },
                    ),
                ];
                if refusals[1].is_some() {
                    return json!([refusals]);
                }
                let mut c = t.clone();
                notes.borrow_mut().clear();
                edit_steps(&mut c, e, &mark);
                json!([refusals, j(&c), *notes.borrow()])
            })
            .collect();
        eq("edits", json!(out));
    }

    let pr_of = |x: &Task| pr_of_task(&st.github, st.branch_prefix.as_deref(), x);
    let view = StepView {
        github: &st.github,
        pr_of: &pr_of,
    };
    let mut artifacts = vec![
        CheckArtifact::Run {
            id: t.run.as_ref().map_or("r1", |r| r.id.as_str()).to_owned(),
        },
        CheckArtifact::Npm {
            pkg: "pkg".into(),
            version: "1.0.0".into(),
        },
    ];
    if let Some(pr) = pr_of(t) {
        if let Some(sha) = pr.sha.as_deref().filter(|s| !s.is_empty()) {
            artifacts.push(CheckArtifact::Pr {
                repo: pr.repo.to_uppercase(),
                pr: pr.number,
                sha: sha.to_owned(),
            });
            artifacts.push(CheckArtifact::Pr {
                repo: pr.repo.clone(),
                pr: pr.number + 1,
                sha: sha.to_owned(),
            });
        }
    }
    eq(
        "landed",
        json!(
            artifacts
                .iter()
                .map(|a| json!([
                    a,
                    landed_refusal(&view, t, a),
                    steps
                        .iter()
                        .map(|st| observed_refusal(&view, t, st, a))
                        .collect::<Vec<_>>()
                ]))
                .collect::<Vec<_>>()
        ),
    );
}

fn state_facts(st: &ChannelState, now: i64, want: &Value, d: &mut Diffs, at: &str) {
    let names: Vec<&str> = st.members.keys().map(String::as_str).collect();
    let head = st.head + 1;
    let mut eq = |k: &str, got: Value| d.eq(&format!("{at} {k}"), got, &want[k]);
    eq("free", json!(free_agents(st, None)));
    eq(
        "queue",
        json!(spec_queue(st).iter().map(|x| x.ask).collect::<Vec<_>>()),
    );
    eq(
        "specs",
        json!(
            st.specs
                .values()
                .map(|sp| json!({
                    "ask": sp.ask,
                    "stage": spec_stage(&st.tasks, sp),
                    "on": on_spec(st, sp.ask),
                    "closes": closes_on_its_own(&st.tasks, sp),
                    "unanswered": names.iter().map(|n| unanswered_comments(sp, n)).collect::<Vec<_>>(),
                }))
                .collect::<Vec<_>>()
        ),
    );
    eq("awaiting", json!(tasks_awaiting_people(st)));
    let mut seqs = indexmap::IndexSet::new();
    seqs.extend(st.place_of.keys().copied());
    seqs.extend(st.thread_of.keys().copied());
    seqs.extend(st.ask_heads.keys().copied());
    seqs.extend(st.open_asks.iter().map(|m| m.seq));
    seqs.insert(999_999);
    eq(
        "askOf",
        json!(
            seqs.iter()
                .map(|q| ask_of_message(&AskLookup::of(st), *q))
                .collect::<Vec<_>>()
        ),
    );
    eq(
        "general",
        json!(seqs.iter().map(|q| in_general(st, *q)).collect::<Vec<_>>()),
    );
    eq(
        "dmStart",
        json!(
            seqs.iter()
                .map(|q| direct_thread_start(st, *q))
                .collect::<Vec<_>>()
        ),
    );
    eq(
        "specRefusal",
        json!(
            seqs.iter()
                .map(|q| task_spec_refusal(st, Some(*q), None))
                .collect::<Vec<_>>()
        ),
    );
    let first = seqs[0];
    eq(
        "askRefusal",
        json!(
            names
                .iter()
                .flat_map(|n| [
                    ask_refusal(
                        st,
                        n,
                        Anchors {
                            re: Some(first),
                            ..Default::default()
                        },
                        "fix"
                    ),
                    ask_refusal(st, n, Anchors::default(), "fix"),
                    ask_refusal(
                        st,
                        n,
                        Anchors {
                            re: Some(999_999),
                            ..Default::default()
                        },
                        "fix"
                    ),
                ])
                .collect::<Vec<_>>()
        ),
    );
    eq(
        "handedTo",
        json!(
            names
                .iter()
                .map(|n| handed_to(st, n)
                    .iter()
                    .map(|h| json!([h.ask.seq, handed_json(&h.handed)]))
                    .collect::<Vec<_>>())
                .collect::<Vec<_>>()
        ),
    );
    eq(
        "leadFor",
        json!(
            names
                .iter()
                .map(|n| lead_for_ask(st, n))
                .collect::<Vec<_>>()
        ),
    );
    eq(
        "leadHolds",
        json!(
            names
                .iter()
                .map(|n| lead_holds_for(st, n))
                .collect::<Vec<_>>()
        ),
    );
    eq("mainMembers", json!(thread_members(st, &Place::Main)));
    eq(
        "dmMembers",
        json!(if names.len() > 1 {
            thread_members(st, &dm_place(names[0], names[1]))
        } else {
            vec![]
        }),
    );
    eq(
        "cpFor",
        j(checkpoint_ask_for(st, &|n: &str| js::len(n) % 2 == 0)),
    );
    eq(
        "cpStatus",
        json!(
            st.checkpoint_asks
                .iter()
                .map(|a| checkpoint_ask_status(st, a))
                .collect::<Vec<_>>()
        ),
    );
    eq(
        "owed",
        json!(
            names
                .iter()
                .map(|n| owed_by(st, n, now)
                    .map(|o| json!({ "ask": o.ask.seq, "tasks": o.tasks, "lead": o.lead })))
                .collect::<Vec<_>>()
        ),
    );
    let all: Vec<&Task> = st.tasks.values().collect();
    eq(
        "groups",
        json!(
            ask_groups(st, &all)
                .iter()
                .map(|g| json!([
                    g.head.map(|h| h.id),
                    g.tasks.iter().map(|t| t.id).collect::<Vec<_>>()
                ]))
                .collect::<Vec<_>>()
        ),
    );
    eq(
        "heldBy",
        json!(
            st.open_asks
                .iter()
                .map(|m| held_by(st, m.task, m.holds.as_deref()))
                .collect::<Vec<_>>()
        ),
    );
    let holds: Vec<i64> = st.tasks.keys().copied().collect();
    eq(
        "onWork",
        json!(
            open_asks_on_work(st, &holds)
                .iter()
                .map(|m| m.seq)
                .collect::<Vec<_>>()
        ),
    );
    eq(
        "decided",
        json!(
            decided_on_work(st, &st.open_asks, &holds, 3)
                .iter()
                .map(|x| json!([x.ask.seq, x.answer.seq]))
                .collect::<Vec<_>>()
        ),
    );
    eq(
        "resetLine",
        json!(
            names
                .iter()
                .map(|n| reset_line(st.review_reset, &st.members, n))
                .collect::<Vec<_>>()
        ),
    );
    let pr_of = |x: &Task| pr_of_task(&st.github, st.branch_prefix.as_deref(), x);
    let view = StepView {
        github: &st.github,
        pr_of: &pr_of,
    };
    eq(
        "obs",
        json!(
            step_observations(&view, &st.tasks)
                .iter()
                .map(|o| json!([o.task.id, o.step.id, o.artifact, o.key]))
                .collect::<Vec<_>>()
        ),
    );
    let mut bodies = vec![String::new()];
    for n in &names {
        bodies.push(format!(
            "@{n} keep T{}",
            holds.first().copied().unwrap_or(1)
        ));
    }
    bodies.push(
        names
            .iter()
            .map(|n| format!("@{n}"))
            .collect::<Vec<_>>()
            .join(" "),
    );
    bodies.push(format!(
        "@{} > quoted\nT{} next",
        names.first().copied().unwrap_or("x"),
        holds.get(1).copied().unwrap_or(2)
    ));
    bodies.push("x\n".repeat(7));
    bodies.push("y".repeat(601));
    eq(
        "leads",
        json!(
            bodies
                .iter()
                .map(|b| leads_task_of(st, b))
                .collect::<Vec<_>>()
        ),
    );
    let dm = names.get(1).copied().unwrap_or("x");
    let mut chosen = Vec::new();
    for me in &names {
        for body in &bodies[..3.min(bodies.len())] {
            let body = Some(body.as_str());
            let asks = [
                ThreadAsk {
                    body,
                    ..Default::default()
                },
                ThreadAsk {
                    body,
                    main: true,
                    ..Default::default()
                },
                ThreadAsk {
                    body,
                    dm: Some(dm),
                    ..Default::default()
                },
                ThreadAsk {
                    body,
                    dm: Some(dm),
                    direct: true,
                    ..Default::default()
                },
                ThreadAsk {
                    body,
                    task: Some(5),
                    room: Some("r"),
                    ..Default::default()
                },
                ThreadAsk {
                    body,
                    room: Some("r"),
                    ..Default::default()
                },
                ThreadAsk {
                    body,
                    reply: true,
                    ..Default::default()
                },
            ];
            for a in &asks {
                let (c, w) = choice_json(&choose_thread(st, me, a));
                chosen.push(json!([c, w]));
            }
        }
    }
    eq("choose", json!(chosen));
    let mut said: Vec<i64> = st.place_of.keys().copied().collect();
    said.drain(..said.len().saturating_sub(2));
    said.push(987654);
    let mut replied = Vec::new();
    let mut direct = Vec::new();
    for me in names.iter().take(2) {
        replied.extend(said.iter().map(|seq| replied_at(st, me, *seq)));
        for name in names.iter().take(2) {
            let to = [name.to_string()];
            let dm = Outgoing {
                to: Some(&to),
                dm: true,
                ..Default::default()
            };
            let mut asked: Vec<Outgoing> = said
                .iter()
                .map(|re| Outgoing {
                    re: std::slice::from_ref(re),
                    ..dm
                })
                .collect();
            asked.extend([
                Outgoing {
                    re: &said[..said.len() - 1],
                    ..dm
                },
                dm,
                Outgoing { dm: false, ..dm },
                Outgoing {
                    task: Some(5),
                    ..dm
                },
                Outgoing {
                    room: Some("r"),
                    ..dm
                },
                Outgoing { to: None, ..dm },
            ]);
            direct.extend(asked.iter().map(|m| not_direct(st, me, name, m)));
        }
    }
    let mut answering = Vec::new();
    for me in &names {
        for direct in [false, true] {
            let a = ThreadAsk {
                dm: Some(dm),
                direct,
                reply: true,
                ..Default::default()
            };
            answering.push(choice_json(&choose_thread(st, me, &a)).0);
        }
    }
    eq("answering", json!(answering));
    eq("replied", json!(replied));
    eq("direct", json!(direct));
    eq(
        "long",
        json!(
            names
                .iter()
                .flat_map(|me| bodies.iter().map(|b| long_for_general(st, me, b)))
                .collect::<Vec<_>>()
        ),
    );
    let before = [(Place::Task { task: 999 }, 3, 1), (Place::Main, 2, 2)];
    eq(
        "summarize",
        j(summarize(&st.place_of, &st.tasks, &st.trust, &before)),
    );
    eq(
        "rooms",
        json!(
            st.rooms
                .values()
                .map(|r| json!([
                    r.name,
                    find_room(st, &format!(" #{} ", r.name.to_uppercase())).map(|x| &x.id),
                    find_room(st, &r.id).map(|x| &x.id)
                ]))
                .collect::<Vec<_>>()
        ),
    );
    let mut migrated = st.tasks.clone();
    migrate_checks(&mut migrated, &st.checks);
    eq(
        "migrated",
        json!(
            migrated
                .values()
                .filter(|t| j(t) != j(&st.tasks[&t.id]))
                .map(j)
                .collect::<Vec<_>>()
        ),
    );
    let answered: Vec<Value> = st
        .open_asks
        .iter()
        .map(|m| {
            let mut tasks = st.tasks.clone();
            let mark = StepMark {
                seq: head,
                by: "x",
                at: now,
                closed: &unnoted,
            };
            let ids = question_answered(&mut tasks, m.seq, "A: yes", &mark);
            let got: Vec<Value> = ids.iter().map(|id| j(&tasks[id])).collect();
            json!([m.seq, ids, got])
        })
        .collect();
    eq("answered", json!(answered));
}

#[test]
fn rules_over_folded_states() {
    let v = vectors();
    let cases = fold_cases();
    let cases = cases.as_array().unwrap();
    let states = v["states"].as_array().unwrap();
    assert!(states.len() > 300);
    let mut d = Diffs::default();
    let mut tasks = 0;
    for want in states {
        let i = want["case"].as_u64().unwrap() as usize;
        let case = &cases[i];
        assert_eq!(
            case["test"], want["test"],
            "fold.json.gz changed: rerun state_c.ts"
        );
        let st: ChannelState = serde_json::from_value(case["state"].clone()).unwrap();
        let now = want["now"].as_i64().unwrap();
        let at = format!("#{i} {}", s(&want["test"]));
        state_facts(&st, now, want, &mut d, &at);
        let wt = want["tasks"].as_array().unwrap();
        assert_eq!(wt.len(), st.tasks.len());
        for (t, w) in st.tasks.values().zip(wt) {
            task_facts(&st, now, t, w, &mut d, &at);
            tasks += 1;
        }
    }
    assert!(tasks > 500, "{tasks} tasks");
    d.done();
}
