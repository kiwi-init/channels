use super::state::Session;
use crate::store::{Store, now_ms};
use kiwi_core::state::assignments::seen_by;
use kiwi_core::state::tasks::open_round;
use kiwi_core::state::types::{ChannelState, Task};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

const LOOKS: &str = "looks";
const LOOKS_KEPT: usize = 8;
const OWN_KEPT: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Round {
    pub n: i64,
    pub at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "from", rename_all = "lowercase")]
enum Source {
    Board,
    Task { round: Option<Round> },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Look {
    seen: i64,
    at: i64,
    #[serde(flatten)]
    source: Source,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Own {
    seq: i64,
    at: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Looks {
    tasks: BTreeMap<i64, Vec<Look>>,
    own: Vec<Own>,
}

impl Looks {
    fn note(&mut self, task: i64, look: Look) {
        let looks = self.tasks.entry(task).or_default();
        looks.retain(|l| l.at <= look.at);
        if looks
            .last()
            .is_some_and(|l| l.seen == look.seen && l.source == look.source)
        {
            return;
        }
        looks.push(look);
        let over = looks.len().saturating_sub(LOOKS_KEPT);
        looks.drain(..over);
    }

    pub(super) fn moved_it(&mut self, seq: i64) {
        self.own.push(Own { seq, at: now_ms() });
        let over = self.own.len().saturating_sub(OWN_KEPT);
        self.own.drain(..over);
    }

    pub(super) fn saw(&self, numbered: i64, task: &Task, issued: i64) -> bool {
        let now = seen_by(numbered, task);
        let last = self
            .tasks
            .get(&task.id)
            .and_then(|all| all.iter().rev().find(|l| l.at <= issued));
        let made_it = |o: &Own| o.seq == now && o.at <= issued;
        self.own.iter().any(made_it) || last.is_some_and(|l| l.seen == now)
    }

    pub(super) fn round(&self, task: i64, issued: i64) -> Option<Round> {
        self.tasks
            .get(&task)?
            .iter()
            .rev()
            .filter(|l| l.at <= issued)
            .find_map(|l| match &l.source {
                Source::Task { round } => Some(round.clone()),
                Source::Board => None,
            })?
    }
}

pub(super) fn round_of(task: &Task) -> Option<Round> {
    open_round(task).map(|r| Round {
        n: r.n,
        at: r.at.clone(),
    })
}

fn row_task(line: &str) -> Option<i64> {
    let word = line.split_whitespace().next()?;
    word.strip_prefix('T')?.parse().ok()
}

impl Session {
    fn looks_key(&self, session: &str) -> String {
        format!("{}/{}/{session}", self.access.room, self.me())
    }

    pub(super) fn looks(&self, store: &Store, session: &str) -> Looks {
        store
            .doc(LOOKS, &self.looks_key(session))
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default()
    }

    pub(super) fn keep_looks(&self, store: &Store, session: &str, looks: &Looks) {
        let kept = serde_json::to_value(looks)
            .map_err(|e| e.to_string())
            .and_then(|v: Value| {
                store
                    .put_doc(LOOKS, &self.looks_key(session), &v)
                    .map_err(|e| e.to_string())
            });
        if let Err(e) = kept {
            crate::log(format!(
                "{} in {}: couldn't save what its session read, so its next change to someone's task asks it to read the task again: {e}",
                self.me(),
                self.alias
            ));
        }
    }

    async fn note_looks(&self, store: &Store, state: &ChannelState, seen: Vec<(&Task, Source)>) {
        let Some(numbered) = state.numbered else {
            return;
        };
        let Some(session) = self.calling_session().await else {
            return;
        };
        let mut looks = self.looks(store, &session);
        let before = looks.clone();
        looks.tasks.retain(|id, _| {
            state
                .tasks
                .get(id)
                .is_some_and(|t| t.archived != Some(true))
        });
        let at = now_ms();
        for (task, source) in seen {
            let look = Look {
                seen: seen_by(numbered, task),
                at,
                source,
            };
            looks.note(task.id, look);
        }
        if looks != before {
            self.keep_looks(store, &session, &looks);
        }
    }

    pub async fn read_task(&self, store: &Store, state: &ChannelState, task: &Task) {
        let round = round_of(task);
        self.note_looks(store, state, vec![(task, Source::Task { round })])
            .await;
    }

    pub async fn read_board(&self, store: &Store, state: &ChannelState, text: &str) {
        let rows = text
            .lines()
            .filter_map(row_task)
            .filter_map(|id| Some((state.tasks.get(&id)?, Source::Board)))
            .collect();
        self.note_looks(store, state, rows).await;
    }
}

#[cfg(test)]
#[path = "shown_tests.rs"]
mod tests;
