use super::send::random_b64;
use super::state::Session;
use crate::paths;
use crate::store::Store;
use kiwi_core::state::assignments::{assignment_of, seen_by};
use kiwi_core::state::tasks::open_round;
use kiwi_core::state::types::{ChannelState, Task};
use kiwi_core::steps::current_step;
use kiwi_core::wire::TaskState;
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Mutex;

const LOOKS_KEPT: usize = 8;
const OWN_KEPT: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Round {
    pub n: i64,
    pub at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Source {
    Board,
    Task(Option<Round>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct StepLook {
    at: i64,
    step: Option<String>,
    landing: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Look {
    seen: i64,
    number: Option<i64>,
    at: i64,
    source: Source,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Own {
    seq: i64,
    at: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Looks {
    tasks: BTreeMap<i64, Vec<Look>>,
    steps: BTreeMap<i64, Vec<StepLook>>,
    own: Vec<Own>,
}

#[derive(Default)]
struct Counted {
    generation: String,
    count: i64,
    looks: HashMap<String, Looks>,
}

#[derive(Default)]
pub(crate) struct Reads(Mutex<Counted>);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum UnknownStart {
    BeforeRestart,
    Unreadable,
    Unsaid,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Started {
    After(i64),
    Unknown(UnknownStart),
}

impl Reads {
    fn counted(&self) -> std::sync::MutexGuard<'_, Counted> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub(super) fn started(&self, said: Option<&str>) -> Started {
        let Some(said) = said else {
            return Started::Unknown(UnknownStart::Unsaid);
        };
        if said == kiwi_ipc::NO_READS {
            return Started::After(0);
        }
        let Some((generation, count)) = said
            .split_once(' ')
            .and_then(|(g, n)| Some((g, n.parse::<i64>().ok()?)))
        else {
            return Started::Unknown(UnknownStart::Unreadable);
        };
        let now = self.counted();
        if generation == now.generation && count <= now.count {
            Started::After(count)
        } else {
            Started::Unknown(UnknownStart::BeforeRestart)
        }
    }

    pub(super) fn now(&self) -> Started {
        Started::After(self.counted().count)
    }

    pub(super) fn looks(&self, key: &str) -> Looks {
        self.counted().looks.get(key).cloned().unwrap_or_default()
    }

    fn keep(
        &self,
        home: &Path,
        key: &str,
        note: impl FnOnce(&mut Looks, i64),
    ) -> std::io::Result<i64> {
        let mut now = self.counted();
        if now.generation.is_empty() {
            now.generation = random_b64(12);
        }
        now.count += 1;
        let at = now.count;
        let file = format!("{} {at}", now.generation);
        paths::write_private(&kiwi_ipc::reads_path(home), file.as_bytes())?;
        note(now.looks.entry(key.to_string()).or_default(), at);
        Ok(at)
    }
}

impl StepLook {
    fn of(task: &Task) -> StepLook {
        StepLook {
            at: 0,
            step: current_step(task.steps.as_deref()).map(|s| s.id.clone()),
            landing: task.state == TaskState::Landing,
        }
    }
}

impl Looks {
    fn note(&mut self, task: i64, look: Look) {
        let looks = self.tasks.entry(task).or_default();
        if looks.last().is_some_and(|l| {
            (l.seen, l.number) == (look.seen, look.number)
                && (l.source == look.source || look.source == Source::Board)
        }) {
            return;
        }
        looks.push(look);
        let over = looks.len().saturating_sub(LOOKS_KEPT);
        looks.drain(..over);
    }

    fn note_step(&mut self, task: i64, look: StepLook) {
        let looks = self.steps.entry(task).or_default();
        if looks
            .last()
            .is_some_and(|l| (&l.step, l.landing) == (&look.step, look.landing))
        {
            return;
        }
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

    pub(super) fn stated(
        task: i64,
        seen: i64,
        round: Option<Round>,
        step: Option<String>,
    ) -> Looks {
        let look = Look {
            seen,
            number: None,
            at: 0,
            source: Source::Task(round),
        };
        let step = StepLook {
            at: 0,
            step,
            landing: true,
        };
        Looks {
            tasks: BTreeMap::from([(task, vec![look])]),
            steps: BTreeMap::from([(task, vec![step])]),
            own: vec![],
        }
    }

    pub(super) fn any(&self, task: i64, started: i64) -> bool {
        self.last(task, started).is_some()
    }

    pub(super) fn round(&self, task: i64, started: i64) -> Option<Round> {
        self.round_shown(task, started)?
    }

    pub(super) fn round_shown(&self, task: i64, started: i64) -> Option<Option<Round>> {
        let looks = self.tasks.get(&task)?.iter().rev();
        looks
            .filter(|l| l.at <= started)
            .find_map(|l| match &l.source {
                Source::Task(round) => Some(round.clone()),
                Source::Board => None,
            })
    }

    pub(super) fn step_shown(&self, task: i64, started: i64) -> Option<Option<&str>> {
        Some(self.last_step(task, started)?.step.as_deref())
    }

    pub(super) fn landing_shown(&self, task: i64, started: i64) -> Option<Option<&str>> {
        let shown = self.last_step(task, started)?;
        Some(shown.step.as_deref().filter(|_| shown.landing))
    }

    fn last_step(&self, task: i64, started: i64) -> Option<&StepLook> {
        let looks = self.steps.get(&task)?;
        looks.iter().rev().find(|l| l.at <= started)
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
        store.reads.looks(&self.looks_key(session))
    }

    fn keep_read(&self, store: &Store, session: &str, note: impl FnOnce(&mut Looks, i64)) {
        let kept = store.reads.keep(&self.home, &self.looks_key(session), note);
        if let Err(e) = kept {
            crate::log(format!(
                "{} in {}: couldn't count what its session read, so its next change to that task asks it to read the task again: {e}",
                self.me(),
                self.alias
            ));
        }
    }

    pub(super) async fn moved_it(&self, store: &Store, seq: i64) {
        if let Some(session) = self.calling_session().await {
            self.knows(store, &session, seq);
        }
    }

    pub(super) fn knows(&self, store: &Store, session: &str, seq: i64) {
        self.keep_read(store, session, |looks, at| looks.moved_it(seq, at));
    }

    async fn note_looks(
        &self,
        store: &Store,
        state: &ChannelState,
        mut seen: Vec<(&Task, Source)>,
        steps: Option<&Task>,
    ) {
        let mut steps = steps.map(|t| (t.id, StepLook::of(t)));
        if state.numbered.is_none() {
            seen.clear();
            steps = steps.filter(|(_, look)| !self.person && look.step.is_some());
        }
        if seen.is_empty() && steps.is_none() {
            return;
        }
        let Some(session) = self.calling_session().await else {
            return;
        };
        self.keep_read(store, &session, |looks, at| {
            let there = |id: &i64| {
                let task = state.tasks.get(id);
                task.is_some_and(|t| t.archived != Some(true))
            };
            looks.tasks.retain(|id, _| there(id));
            looks.steps.retain(|id, _| there(id));
            for (task, source) in seen {
                let look = Look {
                    seen: seen_by(state.numbered.unwrap_or_default(), task),
                    number: assignment_of(state.numbered, task),
                    at,
                    source,
                };
                looks.note(task.id, look);
            }
            if let Some((task, look)) = steps {
                looks.note_step(task, StepLook { at, ..look });
            }
        });
    }

    pub async fn read_task(&self, store: &Store, state: &ChannelState, task: &Task) {
        let seen = vec![(task, Source::Task(round_of(task)))];
        self.note_looks(store, state, seen, Some(task)).await;
    }

    pub async fn read_steps(&self, store: &Store, state: &ChannelState, task: &Task) {
        self.note_looks(store, state, vec![], Some(task)).await;
    }

    pub async fn read_board(&self, store: &Store, state: &ChannelState, text: &str) {
        let rows = text
            .lines()
            .filter_map(row_task)
            .filter_map(|id| Some((state.tasks.get(&id)?, Source::Board)))
            .collect();
        self.note_looks(store, state, rows, None).await;
    }
}

#[cfg(test)]
#[path = "shown_tests.rs"]
mod tests;
