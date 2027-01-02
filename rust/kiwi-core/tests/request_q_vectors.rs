use std::io::Read;

use kiwi_core::ChannelState;
use kiwi_core::format::{Snapshot, format_message, format_status};
use kiwi_core::public_base::public_board;
use kiwi_core::reentry::reentry_text;
use kiwi_core::request::{
    Reader, handed_message, in_thread, linked_line, linked_seqs, request_lines, start_seqs,
    start_words, task_words,
};
use kiwi_core::room_rules::RoomMember;
use kiwi_core::serde_util::OMap;
use kiwi_core::state::fold::{fold, fold_with_base};
use kiwi_core::state::older_edits::edits_among;
use kiwi_core::state::types::Roster;
use kiwi_core::task_show::format_task;
use kiwi_core::wire::Message;
use serde_json::{Value, json};

fn gunzip(gz: &[u8]) -> Value {
    let mut text = String::new();
    flate2::read::GzDecoder::new(gz)
        .read_to_string(&mut text)
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

struct Check {
    bad: Vec<String>,
    count: usize,
}

impl Check {
    fn eq(&mut self, what: String, got: Value, want: &Value) {
        self.count += 1;
        if got != *want {
            self.bad
                .push(format!("{what}\n  got:  {got}\n  want: {want}"));
        }
    }
}

fn check(name: &str, from: &Value, case: &Value, maxes: &[usize], c: &mut Check) {
    let state: ChannelState = serde_json::from_value(from["state"].clone()).unwrap();
    let all: Vec<Message> = serde_json::from_value(from["messages"].clone()).unwrap();
    let now = case["now"].as_i64().unwrap();
    for a in case["answers"].as_array().unwrap() {
        let me = a["me"].as_str().unwrap();
        let held = a["held"].as_str().unwrap();
        let known: Vec<Message> = all
            .iter()
            .filter(|m| held == "all" || (held == "odd" && m.seq % 2 == 1))
            .cloned()
            .collect();
        let at = |what: &str| format!("{name}, {me} holding {held}: {what}");
        c.eq(at("seqs"), json!(start_seqs(&state, me)), &a["seqs"]);
        let start: Vec<_> = maxes
            .iter()
            .map(|max| start_words(&state, me, &known, now, *max, "mc"))
            .collect();
        c.eq(at("start"), json!(start), &a["start"]);
        let reentry: Vec<_> = maxes
            .iter()
            .map(|max| reentry_text(&state, me, now, *max, "kiwi", Some(&known)))
            .collect();
        c.eq(at("reentry"), json!(reentry), &a["reentry"]);
        let bare: Vec<_> = maxes
            .iter()
            .map(|max| reentry_text(&state, me, now, *max, "kiwi", None))
            .collect();
        c.eq(at("bare"), json!(bare), &a["bare"]);
        for ((told, work), max) in reentry.iter().zip(&bare).zip(maxes) {
            assert_eq!(told.is_some(), work.is_some());
            let (told, work) = (told.as_deref(), work.as_deref());
            assert!(told.unwrap_or("").starts_with(work.unwrap_or("")));
            assert!(told.unwrap_or("").encode_utf16().count() <= *max);
        }
        for t in a["tasks"].as_array().unwrap() {
            let id = t["id"].as_i64().unwrap();
            let task = &state.tasks[&id];
            let words = task_words(&state, task, me, &known);
            c.eq(at(&format!("T{id} words")), json!(words), &t["words"]);
            let thread = in_thread(&state, id, &known);
            c.eq(at(&format!("T{id} thread")), json!(thread), &t["thread"]);
            let lines = request_lines(&words, &state, me, now, "mc");
            c.eq(at(&format!("T{id} lines")), json!(lines), &t["lines"]);
            let show = format_task(&state, task, now, &known, Some(me));
            c.eq(at(&format!("T{id} show")), json!(show), &t["show"]);
        }
    }
}

fn check_fold(one: &Value, roster: &Value, c: &mut Check) {
    let messages: Vec<Message> = serde_json::from_value(one["messages"].clone()).unwrap();
    let mut odd = messages.clone();
    for ev in odd.iter_mut().filter_map(|m| m.ev.as_mut()) {
        if let Some(link) = ev.get("link").and_then(Value::as_f64) {
            ev["link"] = json!(link);
        }
    }
    let roster: Roster = serde_json::from_value(roster.clone()).unwrap();
    for (written, log) in [("whole", &messages), ("with a point", &odd)] {
        let state = fold(log, &roster, one["now"].as_i64().unwrap(), None, None);
        let state = serde_json::to_value(&state).unwrap();
        for part in ["tasks", "rejected"] {
            c.eq(
                format!("fold {part}, links written {written}"),
                state[part].clone(),
                &one["state"][part],
            );
        }
    }
}

fn check_aged(aged: &Value, roster: &Value, c: &mut Check) {
    let messages: Vec<Message> = serde_json::from_value(aged["messages"].clone()).unwrap();
    let roster: Roster = serde_json::from_value(roster.clone()).unwrap();
    let now = aged["now"].as_i64().unwrap();
    let mut base = None;
    let mut keep = |b| base = Some(b);
    fold_with_base(&messages, &roster, now, None, None, None, Some(&mut keep));
    let base = base.unwrap();
    c.eq("kept edits".into(), json!(base.edits), &aged["edits"]);
    let mut last = messages.last().unwrap().clone();
    last.seq += 1;
    last.id = "m9001".into();
    let state = fold_with_base(&[last], &roster, now, None, None, Some(&base), None);
    for (i, read) in aged["reads"].as_array().unwrap().iter().enumerate() {
        let messages: Vec<Message> = serde_json::from_value(read["messages"].clone()).unwrap();
        let words: Vec<_> = state
            .tasks
            .values()
            .map(|t| {
                let words = task_words(&state, t, "ann", &messages);
                request_lines(&words, &state, "ann", now, "mc")
            })
            .collect();
        c.eq(format!("aged words {i}"), json!(words), &read["words"]);
        let mut state = state.clone();
        state.edits = edits_among(&state, &messages);
        let shown: Vec<_> = messages
            .iter()
            .map(|m| {
                let trust = state.trust.get(&m.seq).copied();
                format_message(m, trust, Some(&state), Some("ann"))
            })
            .collect();
        c.eq(format!("aged lines {i}"), json!(shown), &read["shown"]);
    }
}

fn check_unopened(v: &Value, c: &mut Check) {
    let messages: Vec<Message> = serde_json::from_value(v["aged"]["messages"].clone()).unwrap();
    let roster: Roster = serde_json::from_value(v["roster"].clone()).unwrap();
    let now = v["aged"]["now"].as_i64().unwrap();
    let mut base = None;
    let mut keep = |b| base = Some(b);
    fold_with_base(&messages, &roster, now, None, None, None, Some(&mut keep));
    let board = public_board(&base.unwrap());
    let mut last = messages.last().unwrap().clone();
    last.seq += 1;
    last.id = "m9001".into();
    let state = fold_with_base(&[last], &roster, now, None, None, Some(&board), None);
    assert!(state.chat_by.values().any(|by| by == "bob"));
    let words: Vec<_> = state
        .tasks
        .values()
        .map(|t| {
            let words = task_words(&state, t, "ann", &[]);
            request_lines(&words, &state, "ann", now, "mc")
        })
        .collect();
    c.eq("unopened words".into(), json!(words), &v["unopened"]);
}

fn check_links(one: &Value, c: &mut Check) {
    let state: ChannelState = serde_json::from_value(one["state"].clone()).unwrap();
    let messages: Vec<Message> = serde_json::from_value(one["messages"].clone()).unwrap();
    let jon: RoomMember =
        serde_json::from_value(json!({ "name": "jon", "pk": "j".repeat(43) })).unwrap();
    let mut shut = state.clone();
    for room in shut.rooms.values_mut() {
        room.members = Some(vec![jon.clone()]);
    }
    for h in one["handed"].as_array().unwrap() {
        let me = h["me"].as_str().unwrap();
        let to = Reader {
            state: &state,
            me,
            now: one["now"].as_i64().unwrap(),
            mc: "mc",
        };
        c.eq(
            format!("{me} linked"),
            json!(linked_seqs(&state, me, &messages)),
            &h["seqs"],
        );
        for line in h["lines"].as_array().unwrap() {
            let seq = line["seq"].as_i64().unwrap();
            let m = messages.iter().find(|m| m.seq == seq).unwrap();
            let full = handed_message(m, &messages, &to, None);
            c.eq(format!("{me} #{seq}"), json!(full), &line["full"]);
            let mut odd = m.clone();
            let ev = odd.ev.as_mut().unwrap();
            for part in ["link", "task"] {
                ev[part] = json!(ev[part].as_f64().unwrap());
            }
            let full = handed_message(&odd, &messages, &to, None);
            c.eq(format!("{me} #{seq} odd"), json!(full), &line["full"]);
            let cut = [3000, 300, 40].map(|max| handed_message(m, &messages, &to, Some(max)));
            c.eq(format!("{me} #{seq} cut"), json!(cut), &line["cut"]);
            let bare = handed_message(m, &[], &to, None);
            c.eq(format!("{me} #{seq} bare"), json!(bare), &line["bare"]);
        }
        let said: Vec<_> = state
            .tasks
            .values()
            .map(|t| [&state, &shut].map(|s| linked_line(s, t, me, &messages[0])))
            .collect();
        c.eq(format!("{me} said"), json!(said), &h["said"]);
        let inside = messages.iter().find(|m| m.room.is_some()).unwrap();
        let hut: Vec<_> = state
            .tasks
            .values()
            .map(|t| linked_line(&state, t, me, inside))
            .collect();
        c.eq(format!("{me} hut"), json!(hut), &h["hut"]);
    }
}

fn check_lists(one: &Value, c: &mut Check) {
    let state: ChannelState = serde_json::from_value(one["state"].clone()).unwrap();
    let now = one["now"].as_i64().unwrap();
    for list in one["lists"].as_array().unwrap() {
        let me = list["me"].as_str().unwrap();
        let status = format_status(&Snapshot {
            alias: "dev",
            check: "kiwi/review/test",
            me,
            state: &state,
            online: &OMap::new(),
            local_seat_notes: None,
            unread: 0,
            now,
            all: false,
        });
        c.eq(format!("{me} status"), json!(status), &list["status"]);
        let board = reentry_text(&state, me, now, 6000, "kiwi", None);
        c.eq(format!("{me} board"), json!(board), &list["board"]);
    }
}

#[test]
fn peoples_words_match_typescript() {
    let v = gunzip(include_bytes!("../vectors/request_q.json.gz"));
    let folds = gunzip(include_bytes!("../vectors/fold.json.gz"));
    let maxes: Vec<usize> = serde_json::from_value(v["maxes"].clone()).unwrap();
    let mut c = Check {
        bad: Vec::new(),
        count: 0,
    };
    check_aged(&v["aged"], &v["roster"], &mut c);
    check_unopened(&v, &mut c);
    let own = v["own"].as_array().unwrap();
    assert_eq!(own.len(), 4);
    for one in own {
        check(one["name"].as_str().unwrap(), one, one, &maxes, &mut c);
        check_fold(one, &v["roster"], &mut c);
        check_links(one, &mut c);
        check_lists(one, &mut c);
    }
    let recorded = v["recorded"].as_array().unwrap();
    assert!(recorded.len() >= 50);
    for case in recorded {
        let i = case["case"].as_u64().unwrap() as usize;
        check(&format!("case {i}"), &folds[i], case, &maxes, &mut c);
    }
    assert!(
        c.bad.is_empty(),
        "{} of {} differ:\n{}",
        c.bad.len(),
        c.count,
        c.bad[..c.bad.len().min(8)].join("\n")
    );
}
