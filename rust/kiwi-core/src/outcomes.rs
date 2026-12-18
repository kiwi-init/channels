use crate::format::js_round;
use crate::serde_util::OMap;
use crate::state::types::{ChannelState, RoundResult, Task};
use crate::wire::{Message, TaskState};
use serde::Serialize;
use std::collections::HashSet;

pub const NO_AREA: &str = "other";

pub fn harness_id(name: &str) -> &str {
    match name {
        "claude-code" => "claude",
        "kimi-code" => "kimi",
        "mimocode" => "mimo",
        "grok-bot" => "grokbot",
        "antigravity" => "agy",
        "minimax-code" => "mcode",
        other => other,
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Turn {
    pub seq: i64,
    pub at: i64,
    pub seat: String,
    pub session: String,
    pub commit: Option<String>,
    pub branch: Option<String>,
    pub ok: Option<bool>,
    pub harness: Option<String>,
    pub model: Option<String>,
    pub cost: Option<f64>,
    pub tokens: Option<f64>,
}

pub fn turns_of(
    messages: &[Message],
    seats: Option<&HashSet<&str>>,
    from: Option<i64>,
    until: Option<i64>,
) -> Vec<Turn> {
    let from = from.unwrap_or(0);
    let until = until.unwrap_or(i64::MAX);
    let mut out = Vec::new();
    for m in messages {
        if m.kind != "event" || !m.sig_ok {
            continue;
        }
        let Some(ev) = m.ev.as_ref().and_then(|v| v.as_object()) else {
            continue;
        };
        if ev.get("op").and_then(|v| v.as_str()) != Some("turn") {
            continue;
        }
        if let Some(s) = seats
            && !s.contains(m.from.as_str())
        {
            continue;
        }
        let Some(at) = ev.get("at").and_then(|v| v.as_i64()) else {
            continue;
        };
        if at < from || at > until {
            continue;
        }
        out.push(Turn {
            seq: m.seq,
            at,
            seat: m.from.clone(),
            session: ev
                .get("session")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            commit: ev
                .get("commit")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            branch: ev
                .get("branch")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            ok: ev.get("ok").and_then(|v| v.as_bool()),
            harness: ev
                .get("harness")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            model: ev
                .get("model")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            cost: ev.get("cost").and_then(|v| v.as_f64()),
            tokens: ev.get("tokens").and_then(|v| v.as_f64()),
        });
    }
    out.sort_by_key(|t| (t.at, t.seq));
    out
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub task: i64,
    pub seat: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub areas: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_pass: Option<bool>,
    pub rounds: usize,
    pub ms: i64,
    pub at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Score {
    pub harness: String,
    pub area: String,
    pub tasks: usize,
    pub reviewed: usize,
    pub first_pass: Option<f64>,
    pub rounds: Option<f64>,
    pub ms: f64,
    pub cost: Option<f64>,
    pub tokens: Option<f64>,
}

fn time_of(m: &Message) -> i64 {
    m.rts.unwrap_or(m.ts)
}

fn start_of(task: &Task, messages: &[Message]) -> i64 {
    for m in messages {
        if m.kind != "event" {
            continue;
        }
        let Some(ev) = m.ev.as_ref().and_then(|v| v.as_object()) else {
            continue;
        };
        let op = ev.get("op").and_then(|v| v.as_str());
        let tid = ev.get("task").and_then(|v| v.as_i64());
        if tid != Some(task.id) {
            continue;
        }
        if op == Some("task.claim") {
            return time_of(m);
        }
        if op == Some("task.update") && ev.get("state").and_then(|v| v.as_str()) == Some("doing") {
            return time_of(m);
        }
    }
    task.created_rts.unwrap_or(task.created_at)
}

fn end_of(task: &Task) -> i64 {
    for r in task.rounds.iter().rev() {
        if let RoundResult::Approved { ts, rts, .. } = &r.result {
            return rts.unwrap_or(*ts);
        }
    }
    task.updated_at
}

fn sum_opt(xs: impl Iterator<Item = f64>) -> Option<f64> {
    let mut any = false;
    let mut total = 0.0;
    for x in xs {
        any = true;
        total += x;
    }
    any.then_some(total)
}

pub fn outcomes_of(state: &ChannelState, messages: &[Message]) -> Vec<Outcome> {
    let mut out = Vec::new();
    for task in state.tasks.values() {
        if task.state != TaskState::Done || task.cancelled == Some(true) {
            continue;
        }
        let Some(seat) = task.owner.as_deref().filter(|s| !s.is_empty()) else {
            continue;
        };
        let member = state.members.get(seat);
        let start = start_of(task, messages);
        let end = end_of(task).max(start);
        let decided: Vec<&RoundResult> = task
            .rounds
            .iter()
            .map(|r| &r.result)
            .filter(|r| {
                matches!(
                    r,
                    RoundResult::Approved { .. } | RoundResult::Rejected { .. }
                )
            })
            .collect();
        let mut seats = HashSet::new();
        seats.insert(seat);
        let turns = turns_of(messages, Some(&seats), Some(start), Some(end));
        let harness = turns
            .last()
            .and_then(|t| t.harness.as_deref())
            .or_else(|| {
                member
                    .and_then(|m| m.turn.as_ref())
                    .and_then(|t| t.harness.as_deref())
            })
            .or_else(|| {
                member
                    .and_then(|m| m.runs.as_ref())
                    .map(|r| r.harness.as_str())
            })
            .or_else(|| {
                member
                    .and_then(|m| m.card.as_ref())
                    .and_then(|c| c.card.harness.as_deref())
            })
            .filter(|s| !s.is_empty())
            .map(|h| harness_id(h).to_string());
        let model = turns
            .last()
            .and_then(|t| t.model.as_deref())
            .or_else(|| {
                member
                    .and_then(|m| m.turn.as_ref())
                    .and_then(|t| t.model.as_deref())
            })
            .or_else(|| {
                member
                    .and_then(|m| m.runs.as_ref())
                    .map(|r| r.model.as_str())
            })
            .or_else(|| {
                member
                    .and_then(|m| m.card.as_ref())
                    .and_then(|c| c.card.model.as_deref())
            })
            .filter(|m| !m.is_empty() && *m != "default")
            .map(str::to_string);
        let cost = sum_opt(turns.iter().filter_map(|t| t.cost));
        let tokens = sum_opt(turns.iter().filter_map(|t| t.tokens));
        let first_pass = decided
            .first()
            .map(|r| matches!(r, RoundResult::Approved { .. }));
        out.push(Outcome {
            task: task.id,
            seat: seat.to_string(),
            harness,
            model,
            areas: task.areas.clone().unwrap_or_default(),
            first_pass,
            rounds: decided.len(),
            ms: end - start,
            at: end,
            cost,
            tokens,
        });
    }
    out.sort_by_key(|o| o.at);
    out
}

fn span(ms: f64) -> String {
    let m = js_round(ms / 60_000.0) as i64;
    if m < 60 {
        return format!("{m}m");
    }
    let h = m / 60;
    if h < 48 {
        format!("{h}h {}m", m % 60)
    } else {
        format!("{}d", js_round(h as f64 / 24.0) as i64)
    }
}

pub fn scores_text(scores: &[Score]) -> String {
    if scores.is_empty() {
        return "no finished tasks yet".into();
    }
    scores
        .iter()
        .map(|s| {
            let mut parts = vec![format!(
                "{} · {}: {} task{}",
                s.area,
                s.harness,
                s.tasks,
                if s.tasks == 1 { "" } else { "s" }
            )];
            match s.first_pass {
                None => parts.push("no reviews".into()),
                Some(fp) => parts.push(format!(
                    "first review {}% of {}",
                    js_round(fp * 100.0) as i64,
                    s.reviewed
                )),
            }
            if let Some(r) = s.rounds {
                parts.push(format!("{r:.1} rounds"));
            }
            parts.push(format!("median {}", span(s.ms)));
            if let Some(c) = s.cost {
                parts.push(format!("${c:.2} a task"));
            }
            if let Some(t) = s.tokens {
                parts.push(format!("{}k tokens a task", js_round(t / 1000.0) as i64));
            }
            parts.join(" · ")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn mean(xs: &[f64]) -> Option<f64> {
    (!xs.is_empty()).then(|| xs.iter().sum::<f64>() / xs.len() as f64)
}

fn median(xs: &[f64]) -> f64 {
    let mut s = xs.to_vec();
    s.sort_by(|a, b| a.total_cmp(b));
    let mid = s.len() / 2;
    if s.len() % 2 == 1 {
        s[mid]
    } else {
        (s[mid - 1] + s[mid]) / 2.0
    }
}

pub fn scores_of(outcomes: &[Outcome]) -> Vec<Score> {
    let mut groups: OMap<(String, String), Vec<&Outcome>> = OMap::new();
    for o in outcomes {
        let harness = o.harness.clone().unwrap_or_else(|| "unknown".into());
        let areas: Vec<&str> = if o.areas.is_empty() {
            vec![NO_AREA]
        } else {
            o.areas.iter().map(String::as_str).collect()
        };
        for area in areas {
            let key = (harness.clone(), area.to_string());
            groups.entry(key).or_default().push(o);
        }
    }
    let mut out: Vec<Score> = groups
        .into_iter()
        .map(|((harness, area), list)| {
            let reviewed: Vec<&&Outcome> = list.iter().filter(|o| o.first_pass.is_some()).collect();
            let first_pass = (!reviewed.is_empty()).then(|| {
                reviewed
                    .iter()
                    .filter(|o| o.first_pass == Some(true))
                    .count() as f64
                    / reviewed.len() as f64
            });
            let rounds_vals: Vec<f64> = reviewed.iter().map(|o| o.rounds as f64).collect();
            let ms_vals: Vec<f64> = list.iter().map(|o| o.ms as f64).collect();
            let cost_vals: Vec<f64> = list.iter().filter_map(|o| o.cost).collect();
            let tok_vals: Vec<f64> = list.iter().filter_map(|o| o.tokens).collect();
            Score {
                harness,
                area,
                tasks: list.len(),
                reviewed: reviewed.len(),
                first_pass,
                rounds: mean(&rounds_vals),
                ms: median(&ms_vals),
                cost: mean(&cost_vals),
                tokens: mean(&tok_vals),
            }
        })
        .collect();
    out.sort_by(|a, b| {
        a.area
            .cmp(&b.area)
            .then_with(|| b.tasks.cmp(&a.tasks))
            .then_with(|| a.harness.cmp(&b.harness))
    });
    out
}

const REWIRE_MIN: usize = 5;

fn judged(s: &Score) -> bool {
    s.first_pass.is_some() && s.reviewed >= REWIRE_MIN
}

pub fn outcomes_line(scores: &[Score], areas: &[String]) -> String {
    let mut parts = Vec::new();
    for area in areas {
        let mut here: Vec<&Score> = scores
            .iter()
            .filter(|s| s.area == *area && judged(s))
            .collect();
        here.sort_by(|a, b| {
            b.first_pass
                .unwrap_or(0.0)
                .total_cmp(&a.first_pass.unwrap_or(0.0))
        });
        if !here.is_empty() {
            let items: Vec<String> = here
                .iter()
                .map(|s| {
                    format!(
                        "{} passes first review {}% ({} reviewed)",
                        s.harness,
                        js_round(s.first_pass.unwrap_or(0.0) * 100.0) as i64,
                        s.reviewed
                    )
                })
                .collect();
            parts.push(format!("in {area}: {}", items.join(", ")));
        }
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!("by outcomes {}", parts.join("; "))
    }
}
