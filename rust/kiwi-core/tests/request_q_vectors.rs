use std::io::Read;

use kiwi_core::ChannelState;
use kiwi_core::reentry::reentry_text;
use kiwi_core::request::{request_lines, start_seqs, start_words, task_words};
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
        for t in a["tasks"].as_array().unwrap() {
            let id = t["id"].as_i64().unwrap();
            let task = &state.tasks[&id];
            let words = task_words(&state, task, me, &known);
            c.eq(at(&format!("T{id} words")), json!(words), &t["words"]);
            let lines = request_lines(&words, &state, me, now, "mc");
            c.eq(at(&format!("T{id} lines")), json!(lines), &t["lines"]);
            let show = format_task(&state, task, now, &known, Some(me));
            c.eq(at(&format!("T{id} show")), json!(show), &t["show"]);
        }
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
    check("written", &v["own"], &v["own"], &maxes, &mut c);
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
