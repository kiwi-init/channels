//! The schedule math must answer exactly what the TypeScript answers.
//! Vectors come from `vectors/schedules.ts` (run with bun from the repo root).

use indexmap::IndexMap;
use kiwi_core::checkpoint_schedule::{
    CheckpointDaily, Occurrence, due_on, next_occurrence, read_checkpoint_view, within_window,
};
use kiwi_core::js;
use kiwi_core::schedules::{
    FactLike, Run, When, due_schedules, last_run, next_run, read_schedule, read_when,
    schedule_name_of, when_text,
};
use serde::Deserialize;
use serde_json::{Value, json};

fn vectors() -> Value {
    serde_json::from_str(include_str!("../vectors/schedules.json")).unwrap()
}

#[derive(Deserialize, Clone)]
struct F {
    value: String,
    ts: Option<i64>,
}
impl FactLike for F {
    fn value(&self) -> &str {
        &self.value
    }
    fn ts(&self) -> Option<i64> {
        self.ts
    }
}

#[test]
fn due_on_matches_typescript() {
    let v = vectors();
    let cases = v["due"].as_array().unwrap();
    assert!(cases.len() > 1000);
    for c in cases {
        let (date, at, tz) = (
            c[0].as_str().unwrap(),
            c[1].as_str().unwrap(),
            c[2].as_str().unwrap(),
        );
        assert_eq!(
            due_on(date, at, tz),
            c[3].as_i64(),
            "dueOn({date}, {at}, {tz})"
        );
    }
}

#[test]
fn last_and_next_runs_match_typescript() {
    let v = vectors();
    for c in v["runs"].as_array().unwrap() {
        let when: When = serde_json::from_value(c[0].clone()).unwrap();
        let now = c[1].as_i64().unwrap();
        let last: Option<Run> = serde_json::from_value(c[2].clone()).unwrap();
        let next: Option<Run> = serde_json::from_value(c[3].clone()).unwrap();
        assert_eq!(last_run(&when, now), last, "lastRun({when:?}, {now})");
        assert_eq!(next_run(&when, now), next, "nextRun({when:?}, {now})");
    }
}

#[test]
fn checkpoint_occurrences_match_typescript() {
    let v = vectors();
    for c in v["occurrences"].as_array().unwrap() {
        let daily: CheckpointDaily = serde_json::from_value(c[0].clone()).unwrap();
        let after = c[1].as_i64().unwrap();
        let want: Occurrence = serde_json::from_value(c[2].clone()).unwrap();
        let got = next_occurrence(&daily, after);
        assert_eq!(got, want, "nextOccurrence({daily:?}, {after})");
        assert_eq!(
            within_window(&daily, &got.id, got.due),
            c[3].as_bool().unwrap()
        );
        assert_eq!(
            within_window(&daily, &got.id, got.due + 300_000),
            c[4].as_bool().unwrap()
        );
    }
}

#[test]
fn when_text_reads_and_writes_like_typescript() {
    let v = vectors();
    for c in v["whenTexts"].as_array().unwrap() {
        let text = c[0].as_str().unwrap();
        let got = read_when(text, "UTC");
        assert_eq!(
            got.as_ref()
                .map(|w| serde_json::to_value(w).unwrap())
                .unwrap_or(Value::Null),
            c[1],
            "readWhen({text:?})"
        );
        assert_eq!(
            got.as_ref()
                .map(when_text)
                .map(Value::from)
                .unwrap_or(Value::Null),
            c[2]
        );
    }
}

#[test]
fn schedules_read_like_typescript() {
    let v = vectors();
    for c in v["scheduleValues"].as_array().unwrap() {
        let (name, value) = (c[0].as_str().unwrap(), c[1].as_str().unwrap());
        let got = read_schedule(name, value);
        assert_eq!(
            got.as_ref().map(|s| js::len(&s.prompt) as i64),
            c[2].as_i64(),
            "{name} {}",
            js::slice_to(value, 60)
        );
        let shown = got.map(|mut s| {
            s.prompt = js::slice_to(&s.prompt, 40).to_owned();
            serde_json::to_value(s).unwrap()
        });
        assert_eq!(
            shown.unwrap_or(Value::Null),
            if c[3].is_null() || c[3] == json!(false) {
                Value::Null
            } else {
                c[3].clone()
            }
        );
    }
    for c in v["names"].as_array().unwrap() {
        assert_eq!(
            schedule_name_of(c[0].as_str().unwrap()),
            c[1].as_str().unwrap()
        );
    }
}

#[test]
fn due_schedules_match_typescript() {
    let v = vectors();
    for c in v["dues"].as_array().unwrap() {
        let facts: IndexMap<String, F> = c[0]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| {
                (
                    p[0].as_str().unwrap().to_owned(),
                    serde_json::from_value(p[1].clone()).unwrap(),
                )
            })
            .collect();
        let now = c[1].as_i64().unwrap();
        let got: Vec<Value> = due_schedules(&facts, now)
            .into_iter()
            .map(|d| json!([d.schedule.name, d.run]))
            .collect();
        assert_eq!(Value::from(got), c[2]);
    }
}

#[test]
fn checkpoint_views_read_like_typescript() {
    let v = vectors();
    for c in v["views"].as_array().unwrap() {
        let got = read_checkpoint_view(&c[0])
            .map(|v| serde_json::to_value(v).unwrap())
            .unwrap_or(Value::Null);
        assert_eq!(got, c[1], "readCheckpointView({})", c[0]);
    }
}
