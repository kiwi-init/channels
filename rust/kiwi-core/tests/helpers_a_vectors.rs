//! The text and shape rules must answer exactly what the TypeScript answers.
//! Vectors come from `vectors/helpers_a.ts` (run with bun from the repo root).

use kiwi_core::checks::{choice_in, parse_artifact, well_formed_artifact, well_formed_check};
use kiwi_core::membership::{inline_text, read_runs, runs_line};
use kiwi_core::memory::{
    is_memory_key, is_setting_key, is_topic, memory_index, memory_of, near_topics, summary_of,
    topic_of,
};
use kiwi_core::needs::{clean_needs, clean_needs_text, fits};
use kiwi_core::personality::{
    Persona, asks_people, carried_persona, clean_persona, persona_answers, persona_lines,
    persona_scopes,
};
use kiwi_core::schedules::FactLike;
use kiwi_core::scopes::{
    Scope, describe_scopes, parse_scopes, preset_of, read_scopes, refusal_for, wire_scopes,
};
use kiwi_core::serde_util::OMap;
use kiwi_core::steps::{
    parse_span, span_text, wait_from_older, well_formed_step_edit, well_formed_step_landed,
    well_formed_step_spec, well_formed_step_specs,
};
use kiwi_core::task_place::is_task_place;
use kiwi_core::task_snapshot::{SnapshotFacts, same_facts, well_formed_snapshot};
use kiwi_core::wire::{Card, Kind};
use serde::Deserialize;
use serde_json::{Value, json};

fn vectors() -> &'static Value {
    static V: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    V.get_or_init(|| serde_json::from_str(include_str!("../vectors/helpers_a.json")).unwrap())
}

fn cases(key: &str) -> &'static Vec<Value> {
    let c = vectors()[key].as_array().unwrap();
    assert!(!c.is_empty(), "no {key} vectors");
    c
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap()
}

fn strings(v: &Value) -> Vec<String> {
    serde_json::from_value(v.clone()).unwrap()
}

fn opt<T: serde::Serialize>(x: Option<T>) -> Value {
    serde_json::to_value(x).unwrap()
}

#[test]
fn inline_text_matches_typescript() {
    let maxes = [-1, 0, 2, 40, 120, 500];
    for c in cases("inline") {
        let input = s(&c[0]);
        for (i, max) in maxes.iter().enumerate() {
            assert_eq!(
                inline_text(input, *max),
                s(&c[1][i]),
                "inlineText({input:?}, {max})"
            );
        }
    }
}

#[test]
fn runs_match_typescript() {
    for c in cases("runs") {
        let runs = read_runs(&c[0]);
        assert_eq!(opt(runs.as_ref()), c[1], "readRuns({})", c[0]);
        if runs.is_some() {
            assert_eq!(runs_line(runs.as_ref()), s(&c[2]));
        }
    }
}

#[test]
fn topics_match_typescript() {
    for c in cases("topics") {
        let input = s(&c[0]);
        assert_eq!(topic_of(input), s(&c[1]), "topicOf({input:?})");
        assert_eq!(is_topic(input), c[2], "isTopic({input:?})");
        assert_eq!(is_setting_key(input), c[3], "isSettingKey({input:?})");
        assert_eq!(is_memory_key(input), c[4], "isMemoryKey({input:?})");
        assert_eq!(summary_of(input), s(&c[5]), "summaryOf({input:?})");
    }
}

#[test]
fn near_topics_match_typescript() {
    for c in cases("near") {
        let topics = strings(&c[1]);
        let most = c[2].as_u64().unwrap() as usize;
        assert_eq!(
            near_topics(s(&c[0]), &topics, most),
            strings(&c[3]),
            "nearTopics({}, {topics:?}, {most})",
            c[0]
        );
    }
}

#[derive(Deserialize)]
struct F {
    value: String,
    by: Option<String>,
    ts: Option<i64>,
}
impl FactLike for F {
    fn value(&self) -> &str {
        &self.value
    }
    fn ts(&self) -> Option<i64> {
        self.ts
    }
    fn by(&self) -> Option<&str> {
        self.by.as_deref()
    }
}

#[test]
fn memory_matches_typescript() {
    for c in cases("memory") {
        let facts: OMap<String, F> = serde_json::from_value(c[0].clone()).unwrap();
        let notes = memory_of(&facts);
        let got: Vec<Value> = notes
            .iter()
            .map(
                |n| json!({"topic": n.topic, "key": n.key, "text": n.text, "by": n.by, "ts": n.ts}),
            )
            .collect();
        assert_eq!(Value::from(got), c[1], "memoryOf({})", c[0]);
        let index = c[2].as_array().unwrap();
        let mc = if index.first().is_some_and(|l| s(l).contains("`kw memory")) {
            "kw"
        } else {
            "kiwi"
        };
        assert_eq!(memory_index(&notes, mc), strings(&c[2]));
    }
}

#[test]
fn needs_match_typescript() {
    for c in cases("needs") {
        let got = if c[0] == "text" {
            clean_needs_text(s(&c[1]))
        } else {
            clean_needs(&strings(&c[1]))
        };
        assert_eq!(got, strings(&c[2]), "cleanNeeds({})", c[1]);
    }
    for c in cases("fits") {
        let card: Option<Card> = serde_json::from_value(c[0].clone()).unwrap();
        let f = fits(card.as_ref(), &strings(&c[1]));
        assert_eq!(
            json!({"ok": f.ok, "missing": f.missing}),
            c[2],
            "fits({}, {})",
            c[0],
            c[1]
        );
    }
}

#[test]
fn clean_persona_matches_typescript() {
    for c in cases("persona") {
        assert_eq!(opt(clean_persona(&c[0])), c[1], "cleanPersona({})", c[0]);
    }
    let small = json!({"name": "B", "role": "builder", "capabilities": ["write"], "areas": [], "instructions": "i"});
    for c in cases("personaField") {
        let (field, text) = (s(&c[0]), &c[1]);
        let mut x = small.clone();
        let v = if field == "areas" {
            json!([text, " web/ ", text])
        } else {
            text.clone()
        };
        x.as_object_mut().unwrap().insert(field.into(), v);
        assert_eq!(opt(clean_persona(&x)), c[2], "cleanPersona({x})");
    }
}

#[test]
fn persona_lines_match_typescript() {
    for c in cases("personaLines") {
        let p: Persona = serde_json::from_value(c[0].clone()).unwrap();
        let now = c[1].as_bool().unwrap();
        assert_eq!(
            persona_lines(&p, now),
            strings(&c[2]),
            "personaLines({})",
            c[0]
        );
        assert_eq!(asks_people(&p), c[3]);
        assert_eq!(opt(Some(persona_scopes(&p.capabilities))), c[4]);
        assert_eq!(
            persona_answers(Some((&p.name, p.role)), s(&c[5])),
            c[6],
            "personaAnswers({}, {})",
            c[0],
            c[5]
        );
    }
    for c in cases("carried") {
        let scopes: Vec<Scope> = serde_json::from_value(c[3].clone()).unwrap();
        let got = carried_persona(
            c[0].as_bool().unwrap(),
            c[1].as_str(),
            c[2].as_str(),
            &scopes,
        );
        assert_eq!(opt(got), c[4], "carriedPersona({c})");
    }
}

#[test]
fn scopes_match_typescript() {
    for c in cases("readScopes") {
        assert_eq!(opt(read_scopes(&c[0])), c[1], "readScopes({})", c[0]);
    }
    for c in cases("parseScopes") {
        assert_eq!(opt(parse_scopes(s(&c[0]))), c[1], "parseScopes({})", c[0]);
    }
    for c in cases("scopeSets") {
        let scopes: Vec<Scope> = serde_json::from_value(c[0].clone()).unwrap();
        assert_eq!(opt(preset_of(&scopes).map(|p| p.as_str())), c[1]);
        assert_eq!(describe_scopes(&scopes), s(&c[2]));
        assert_eq!(opt(wire_scopes(Some(&scopes))), c[3]);
    }
    let sets: [&[Scope]; 6] = [
        &[],
        &[Scope::Post],
        &[Scope::Ask],
        &[Scope::Tasks],
        &[Scope::Facts],
        &[Scope::Post, Scope::Ask, Scope::Tasks, Scope::Facts],
    ];
    for c in cases("refusal") {
        let kind: Kind = serde_json::from_value(c[0].clone()).unwrap();
        for (i, scopes) in sets.iter().enumerate() {
            assert_eq!(
                opt(refusal_for(scopes, kind, c[1].as_str())),
                c[2][i],
                "refusal({scopes:?}, {}, {})",
                c[0],
                c[1]
            );
        }
    }
}

#[test]
fn checks_match_typescript() {
    for c in cases("artifacts") {
        let got = match parse_artifact(s(&c[0])) {
            Ok(a) => serde_json::to_value(a).unwrap(),
            Err(e) => Value::String(e),
        };
        assert_eq!(got, c[1], "parseArtifact({})", c[0]);
    }
    for c in cases("wellFormedArtifact") {
        assert_eq!(
            well_formed_artifact(&c[0]),
            c[1],
            "wellFormedArtifact({})",
            c[0]
        );
    }
    for c in cases("wellFormedCheck") {
        assert_eq!(well_formed_check(&c[0]), c[1], "wellFormedCheck({})", c[0]);
    }
    for c in cases("choices") {
        let choices = strings(&c[1]);
        assert_eq!(
            opt(choice_in(s(&c[0]), &choices)),
            c[2],
            "choiceIn({}, {})",
            c[0],
            c[1]
        );
    }
}

#[test]
fn steps_match_typescript() {
    for c in cases("stepSpec") {
        assert_eq!(
            well_formed_step_spec(&c[0]),
            c[1],
            "wellFormedStepSpec({})",
            c[0]
        );
    }
    for c in cases("stepSpecs") {
        assert_eq!(
            well_formed_step_specs(&c[0]),
            c[1],
            "wellFormedStepSpecs({})",
            c[0]
        );
    }
    for c in cases("stepEdit") {
        assert_eq!(
            well_formed_step_edit(&c[0]),
            c[1],
            "wellFormedStepEdit({})",
            c[0]
        );
    }
    for c in cases("stepLanded") {
        assert_eq!(
            well_formed_step_landed(c[0].as_object().unwrap()),
            c[1],
            "wellFormedStepLanded({})",
            c[0]
        );
    }
    for c in cases("folders") {
        let head = "a".repeat(40);
        let place = json!({ "computer": "c", "path": c[0], "branch": null, "head": head });
        assert_eq!(is_task_place(&place), c[1], "isTaskPlace({})", c[0]);
        let facts =
            json!({ "path": c[0], "branch": null, "head": head, "subject": "s", "dirty": [] });
        assert_eq!(
            well_formed_snapshot(facts.as_object().unwrap()),
            c[2],
            "wellFormedSnapshot({})",
            c[0]
        );
        let at = |path: &Value| SnapshotFacts {
            path: s(path).to_owned(),
            branch: None,
            head: head.clone(),
            subject: "s".to_owned(),
            dirty: vec![],
            more: None,
            base: None,
        };
        let same: Vec<Value> = cases("folders")
            .iter()
            .map(|other| other[0].clone())
            .filter(|other| same_facts(&at(&c[0]), &at(other)))
            .collect();
        assert_eq!(json!(same), c[3], "sameFacts({})", c[0]);
    }
    for c in cases("spans") {
        assert_eq!(opt(parse_span(s(&c[0]))), c[1], "parseSpan({})", c[0]);
    }
    for c in cases("spanText") {
        assert_eq!(
            span_text(c[0].as_i64().unwrap()),
            s(&c[1]),
            "spanText({})",
            c[0]
        );
    }
    for c in cases("waitFromOlder") {
        assert_eq!(opt(wait_from_older(&c[0])), c[1], "waitFromOlder({})", c[0]);
    }
}
