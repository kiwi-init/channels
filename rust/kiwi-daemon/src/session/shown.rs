use super::state::Session;
use crate::paths;
use crate::store::Store;
use kiwi_core::state::assignments::{assignment_of, seen_by};
use kiwi_core::state::tasks::open_round;
use kiwi_core::state::types::{ChannelState, Task};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const LOOKS: &str = "looks";
const COUNT: &str = "looks-count";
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
    number: Option<i64>,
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
    fn knows(&self, task: i64, look: &Look, published: i64) -> bool {
        self.tasks
            .get(&task)
            .and_then(|all| all.last())
            .is_some_and(|l| {
                l.at <= published
                    && l.seen == look.seen
                    && l.number == look.number
                    && l.source == look.source
            })
    }

    fn note(&mut self, task: i64, look: Look) {
        let looks = self.tasks.entry(task).or_default();
        looks.push(look);
        let over = looks.len().saturating_sub(LOOKS_KEPT);
        looks.drain(..over);
    }

    fn moved_it(&mut self, seq: i64, at: i64) {
        self.own.push(Own { seq, at });
        let over = self.own.len().saturating_sub(OWN_KEPT);
        self.own.drain(..over);
    }

    fn last(&self, task: i64, started: i64) -> Option<&Look> {
        let looks = self.tasks.get(&task)?;
        looks.iter().rev().find(|l| l.at <= started)
    }

    fn made(&self, seq: i64, started: i64) -> bool {
        self.own.iter().any(|o| o.seq == seq && o.at <= started)
    }

    pub(super) fn saw(&self, numbered: i64, task: &Task, started: i64) -> bool {
        let now = seen_by(numbered, task);
        self.made(now, started) || self.last(task.id, started).is_some_and(|l| l.seen == now)
    }

    pub(super) fn saw_number(&self, numbered: i64, task: &Task, started: i64) -> bool {
        let Some(now) = assignment_of(Some(numbered), task) else {
            return false;
        };
        self.made(now, started)
            || self
                .last(task.id, started)
                .is_some_and(|l| l.number == Some(now))
    }

    pub(super) fn round(&self, task: i64, started: i64) -> Option<Round> {
        self.tasks
            .get(&task)?
            .iter()
            .rev()
            .filter(|l| l.at <= started)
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

    pub(super) fn reads_kept(&self, store: &Store) -> i64 {
        let kept = store.doc(COUNT, "all").ok().flatten();
        kept.and_then(|n| n.as_i64())
            .unwrap_or(0)
            .max(self.reads_published())
    }

    fn reads_published(&self) -> i64 {
        kiwi_ipc::reads_at(&self.home).unwrap_or(0)
    }

    fn count_read(&self, store: &Store) -> Option<i64> {
        let n = self.reads_kept(store) + 1;
        let kept = store
            .put_doc(COUNT, "all", &json!(n))
            .map_err(|e| e.to_string())
            .and_then(|()| {
                let file = kiwi_ipc::reads_path(&self.home);
                paths::write_private(&file, n.to_string().as_bytes()).map_err(|e| e.to_string())
            });
        match kept {
            Ok(()) => Some(n),
            Err(e) => {
                crate::log(format!(
                    "{} in {}: couldn't count what its session read, so its next change to that task asks it to read the task again: {e}",
                    self.me(),
                    self.alias
                ));
                None
            }
        }
    }

    pub(super) async fn moved_it(&self, store: &Store, seq: i64) {
        let Some(session) = self.calling_session().await else {
            return;
        };
        let mut looks = self.looks(store, &session);
        if let Some(at) = self.count_read(store) {
            looks.moved_it(seq, at);
            self.keep_looks(store, &session, &looks);
        }
    }

    fn keep_looks(&self, store: &Store, session: &str, looks: &Looks) {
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
        let published = self.reads_published();
        let fresh: Vec<(i64, Look)> = seen
            .into_iter()
            .map(|(task, source)| {
                let look = Look {
                    seen: seen_by(numbered, task),
                    number: assignment_of(Some(numbered), task),
                    at: published,
                    source,
                };
                (task.id, look)
            })
            .filter(|(task, look)| !looks.knows(*task, look, published))
            .collect();
        if !fresh.is_empty() {
            let Some(at) = self.count_read(store) else {
                return;
            };
            for (task, look) in fresh {
                looks.note(task, Look { at, ..look });
            }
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
