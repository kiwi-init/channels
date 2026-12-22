use crate::roles::is_word;
use crate::spawn_harnesses::{is_acp_harness, is_spawn_harness};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const LABEL_MAX: usize = 120;
const NOT_A_CHOICE: [&str; 3] = ["default", "auto", "none"];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Choice {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub efforts: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Kit {
    pub models: Vec<Choice>,
    pub efforts: Vec<Choice>,
    pub model: Option<String>,
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub complete: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Models {
    NotSpawned,
    Known(Kit),
    Asking,
    Unreadable,
}

impl Models {
    pub fn onto(self, mut row: Value) -> Value {
        match self {
            Models::NotSpawned => {}
            Models::Known(kit) => row["kit"] = json!(kit),
            Models::Asking => row["kitState"] = json!("asking"),
            Models::Unreadable => row["kitState"] = json!("unreadable"),
        }
        row
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Fixed,
    Asked,
    Unknown,
    NotSpawned,
}

pub fn source_of(harness: &str) -> Source {
    match harness {
        "claude" => Source::Fixed,
        "codex" => Source::Asked,
        h if is_acp_harness(h) => Source::Asked,
        h if is_spawn_harness(h) => Source::Unknown,
        _ => Source::NotSpawned,
    }
}

fn choice(id: &str, label: &str) -> Option<Choice> {
    is_word(id).then(|| Choice {
        id: id.to_owned(),
        label: label.chars().take(LABEL_MAX).collect(),
        efforts: None,
    })
}

fn effort_label(id: &str) -> String {
    if id == "xhigh" {
        return "Extra high".to_owned();
    }
    let mut letters = id.chars();
    match letters.next() {
        Some(first) => first.to_uppercase().chain(letters).collect(),
        None => String::new(),
    }
}

fn effort_choice(id: &str) -> Option<Choice> {
    choice(id, &effort_label(id))
}

pub fn claude_kit() -> Kit {
    Kit {
        models: [
            ("fable", "Fable"),
            ("opus", "Opus"),
            ("sonnet", "Sonnet"),
            ("haiku", "Haiku"),
        ]
        .iter()
        .filter_map(|(id, label)| choice(id, label))
        .collect(),
        efforts: ["low", "medium", "high", "xhigh", "max"]
            .iter()
            .filter_map(|id| effort_choice(id))
            .collect(),
        model: Some("opus".to_owned()),
        effort: Some("high".to_owned()),
        complete: false,
    }
}

fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn rows<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn session_option(opened: &Value, category: &str) -> (Vec<Choice>, Option<String>) {
    let Some(option) = rows(opened, "configOptions")
        .iter()
        .find(|o| text(o, "category") == Some(category))
    else {
        return (Vec::new(), None);
    };
    let choices: Vec<Choice> = rows(option, "options")
        .iter()
        .filter_map(|o| {
            let id = text(o, "value").filter(|id| !NOT_A_CHOICE.contains(id))?;
            choice(id, text(o, "name").unwrap_or(id))
        })
        .collect();
    let said = text(option, "currentValue");
    let current = choices
        .iter()
        .find(|c| Some(c.id.as_str()) == said)
        .or_else(|| choices.iter().find(|c| c.id == "medium"))
        .or(choices.first())
        .map(|c| c.id.clone());
    (choices, current)
}

pub fn kit_from_session(opened: &Value) -> Option<Kit> {
    let (models, model) = session_option(opened, "model");
    if models.is_empty() {
        return None;
    }
    let (efforts, effort) = session_option(opened, "thought_level");
    Some(Kit {
        models,
        efforts,
        model,
        effort,
        complete: true,
    })
}

pub fn kit_from_codex(listed: &[Value], config: &Value) -> Option<Kit> {
    let offered: Vec<(&Value, Choice)> = listed
        .iter()
        .filter(|m| m.get("hidden") != Some(&Value::Bool(true)))
        .filter_map(|m| {
            let id = text(m, "model")?;
            let mut model = choice(id, text(m, "displayName").unwrap_or(id))?;
            model.efforts = Some(
                rows(m, "supportedReasoningEfforts")
                    .iter()
                    .filter_map(|e| text(e, "reasoningEffort"))
                    .filter(|e| is_word(e))
                    .map(str::to_owned)
                    .collect(),
            );
            Some((m, model))
        })
        .collect();
    let (first, _) = offered.first()?;
    let configured = text(config, "model").filter(|m| is_word(m));
    let used = match configured {
        Some(id) => offered
            .iter()
            .find(|(_, m)| m.id == id)
            .map(|(row, _)| *row),
        None => Some(
            offered
                .iter()
                .map(|(row, _)| *row)
                .find(|row| row.get("isDefault") == Some(&Value::Bool(true)))
                .unwrap_or(first),
        ),
    };
    let model = configured
        .or_else(|| used.and_then(|row| text(row, "model")))
        .map(str::to_owned);
    let mut models: Vec<Choice> = offered.iter().map(|(_, m)| m.clone()).collect();
    if used.is_none()
        && let Some(own) = configured.and_then(|id| choice(id, id))
    {
        models.insert(0, own);
    }
    let mut efforts: Vec<Choice> = Vec::new();
    for id in models.iter().filter_map(|m| m.efforts.as_ref()).flatten() {
        if !efforts.iter().any(|e| e.id == *id) {
            efforts.extend(effort_choice(id));
        }
    }
    let takes = |id: &str| match models.iter().find(|m| Some(&m.id) == model.as_ref()) {
        Some(Choice {
            efforts: Some(own), ..
        }) => own.iter().any(|e| e == id),
        _ => efforts.iter().any(|e| e.id == id),
    };
    let effort = text(config, "model_reasoning_effort")
        .filter(|e| takes(e))
        .or_else(|| used.and_then(|row| text(row, "defaultReasoningEffort")))
        .filter(|e| takes(e))
        .map(str::to_owned);
    Some(Kit {
        models,
        efforts,
        model,
        effort,
        complete: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(choices: &[Choice]) -> Vec<&str> {
        choices.iter().map(|c| c.id.as_str()).collect()
    }

    #[test]
    fn a_session_offers_its_models_and_efforts_without_the_placeholders() {
        let kit = kit_from_session(&json!({ "configOptions": [
            { "category": "model", "currentValue": "b", "options": [{ "value": "a", "name": "A" }, { "value": "b" }] },
            { "category": "thought_level", "currentValue": "default", "options": [
                { "value": "low", "name": "Low" }, { "value": "medium", "name": "Medium" }, { "value": "default" }] },
        ] }))
        .unwrap();
        assert_eq!(
            json!(kit),
            json!({
                "models": [{ "id": "a", "label": "A" }, { "id": "b", "label": "b" }],
                "efforts": [{ "id": "low", "label": "Low" }, { "id": "medium", "label": "Medium" }],
                "model": "b", "effort": "medium", "complete": true,
            })
        );
        assert_eq!(kit_from_session(&json!({ "sessionId": "s" })), None);
    }

    #[test]
    fn an_id_a_role_cannot_hold_is_left_out_and_the_rest_stay() {
        let kit = kit_from_session(&json!({ "configOptions": [
            { "category": "model", "currentValue": "has space", "options": [
                { "value": "has space" }, { "value": "x".repeat(81) }, { "value": "p/ok:1", "name": "n".repeat(200) }] },
        ] }))
        .unwrap();
        assert_eq!(ids(&kit.models), ["p/ok:1"]);
        assert_eq!(kit.models[0].label.len(), LABEL_MAX);
        assert_eq!(kit.model.as_deref(), Some("p/ok:1"));
    }

    fn codex_models() -> Vec<Value> {
        let model = |id: &str, default: bool, hidden: bool, efforts: &[&str]| {
            json!({
                "model": id, "displayName": id.to_uppercase(), "hidden": hidden, "isDefault": default,
                "defaultReasoningEffort": "medium",
                "supportedReasoningEfforts": efforts.iter().map(|e| json!({ "reasoningEffort": e })).collect::<Vec<_>>(),
            })
        };
        vec![
            model("small", false, false, &["low", "medium"]),
            model("big", true, false, &["low", "medium", "xhigh", "ultra"]),
            model("secret", false, true, &["low"]),
        ]
    }

    #[test]
    fn codex_lists_every_visible_model_with_the_efforts_each_takes() {
        let kit = kit_from_codex(&codex_models(), &Value::Null).unwrap();
        assert_eq!(ids(&kit.models), ["small", "big"]);
        assert_eq!(kit.models[0].label, "SMALL");
        assert_eq!(
            kit.models[0].efforts.as_deref(),
            Some(&["low".to_owned(), "medium".to_owned()][..])
        );
        assert_eq!(ids(&kit.efforts), ["low", "medium", "xhigh", "ultra"]);
        assert_eq!(kit.efforts[2].label, "Extra high");
        assert_eq!(kit.efforts[3].label, "Ultra");
        assert_eq!(kit.model.as_deref(), Some("big"));
        assert_eq!(kit.effort.as_deref(), Some("medium"));
        assert_eq!(kit_from_codex(&[], &json!({ "model": "big" })), None);
    }

    #[test]
    fn codex_starts_from_the_configured_model_and_an_effort_it_takes() {
        let with = |model: &str, effort: &str| {
            kit_from_codex(
                &codex_models(),
                &json!({ "model": model, "model_reasoning_effort": effort }),
            )
            .unwrap()
        };
        let big = with("big", "ultra");
        assert_eq!(big.effort.as_deref(), Some("ultra"));
        let small = with("small", "ultra");
        assert_eq!(small.model.as_deref(), Some("small"));
        assert_eq!(small.effort.as_deref(), Some("medium"));
        let own = with("my-own", "low");
        assert_eq!(ids(&own.models), ["my-own", "small", "big"]);
        assert_eq!(own.models[0].efforts, None);
        assert_eq!(own.model.as_deref(), Some("my-own"));
        assert_eq!(own.effort.as_deref(), Some("low"));
    }

    #[test]
    fn a_row_says_its_kit_or_why_there_is_none() {
        let row = || json!({ "harness": "x" });
        assert_eq!(Models::NotSpawned.onto(row()), row());
        assert_eq!(Models::Asking.onto(row())["kitState"], "asking");
        assert_eq!(Models::Unreadable.onto(row())["kitState"], "unreadable");
        let known = Models::Known(claude_kit()).onto(row());
        assert_eq!(known["kit"]["model"], "opus");
        assert_eq!(known["kit"].get("complete"), None);
        assert_eq!(known.get("kitState"), None);
    }

    #[test]
    fn each_harness_has_a_known_way_to_its_models() {
        assert_eq!(source_of("claude"), Source::Fixed);
        assert_eq!(source_of("codex"), Source::Asked);
        assert_eq!(source_of("opencode"), Source::Asked);
        assert_eq!(source_of("pi"), Source::Unknown);
        assert_eq!(source_of("gemini"), Source::NotSpawned);
    }
}
