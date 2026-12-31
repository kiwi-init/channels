use crate::store::Store;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const NOTES: &str = "waiting-wakes";

type Seat = (String, String);

struct Wait {
    mark: u64,
    due: bool,
    saved: bool,
}

#[derive(Default)]
pub(crate) struct Waits {
    seats: Option<HashMap<Seat, Wait>>,
    clock: Clock,
    closed_panes: HashSet<String>,
}

#[derive(Default)]
struct Clock {
    now: u64,
    removed: HashMap<(String, Option<String>), u64>,
}

impl Clock {
    fn tick(&mut self) -> u64 {
        self.now += 1;
        self.now
    }

    fn removed_since(&self, seat: &Seat, since: u64) -> bool {
        let at = |agent: Option<String>| self.removed.get(&(seat.0.clone(), agent));
        [at(Some(seat.1.clone())), at(None)]
            .into_iter()
            .flatten()
            .any(|at| *at > since)
    }
}

fn seat_of(alias: &str, agent: &str) -> Seat {
    (alias.to_owned(), agent.to_owned())
}

fn key_of(seat: &Seat) -> String {
    json!(seat).to_string()
}

fn pane_of(record: &Value) -> String {
    let tmux = &record["tmux"];
    let server = &tmux["where"]["server"];
    let (pid, started) = (&record["pid"], &record["started"]);
    json!([tmux["socket"], tmux["pane"], server, pid, started]).to_string()
}

impl Store {
    pub(crate) fn note_closed(&self, record: &Value) {
        let mut held = self.waits.lock().unwrap_or_else(|p| p.into_inner());
        held.closed_panes.insert(pane_of(record));
    }

    pub(crate) fn is_closed(&self, record: &Value) -> bool {
        let held = self.waits.lock().unwrap_or_else(|p| p.into_inner());
        held.closed_panes.contains(&pane_of(record))
    }

    fn waiting<T>(&self, f: impl FnOnce(&mut HashMap<Seat, Wait>, &mut Clock) -> T) -> T {
        let mut held = self.waits.lock().unwrap_or_else(|p| p.into_inner());
        let Waits { seats, clock, .. } = &mut *held;
        let seats = seats.get_or_insert_with(|| {
            self.doc_keys(NOTES)
                .unwrap_or_default()
                .iter()
                .filter_map(|key| serde_json::from_str(key).ok())
                .map(|seat| {
                    let wait = Wait {
                        mark: 0,
                        due: true,
                        saved: true,
                    };
                    (seat, wait)
                })
                .collect()
        });
        f(seats, clock)
    }

    pub(crate) fn wait_clock(&self) -> u64 {
        self.waiting(|_, clock| clock.now)
    }

    pub(crate) fn note_wait(&self, alias: &str, agent: &str, since: u64) {
        let seat = seat_of(alias, agent);
        self.waiting(|seats, clock| {
            if clock.removed_since(&seat, since) {
                return;
            }
            let saved = seats.get(&seat).is_some_and(|w| w.saved)
                || self.put_doc(NOTES, &key_of(&seat), &json!(true)).is_ok();
            let wait = Wait {
                mark: clock.tick(),
                due: true,
                saved,
            };
            seats.insert(seat, wait);
        })
    }

    pub(crate) fn keep_wait(&self, alias: &str, agent: &str, since: u64) {
        let seat = seat_of(alias, agent);
        self.waiting(|seats, clock| {
            if clock.removed_since(&seat, since) || seats.get(&seat).is_some_and(|w| w.saved) {
                return;
            }
            let wait = Wait {
                mark: clock.tick(),
                due: false,
                saved: self.put_doc(NOTES, &key_of(&seat), &json!(true)).is_ok(),
            };
            seats.insert(seat, wait);
        })
    }

    pub(crate) fn wait_due(&self, alias: &str, agent: &str) -> bool {
        self.waiting(|seats, _| seats.get(&seat_of(alias, agent)).is_some_and(|w| w.due))
    }

    pub(crate) fn take_wait(&self, alias: &str, agent: &str) -> bool {
        self.waiting(|seats, _| {
            seats
                .get_mut(&seat_of(alias, agent))
                .is_some_and(|w| std::mem::take(&mut w.due))
        })
    }

    pub(crate) fn wait_over(&self, alias: &str, agent: &str, read_at: u64) {
        let seat = seat_of(alias, agent);
        self.waiting(|seats, _| {
            if seats.get(&seat).is_some_and(|w| w.mark <= read_at)
                && self.drop_doc(NOTES, &key_of(&seat)).is_ok()
            {
                seats.remove(&seat);
            }
        })
    }

    pub(crate) fn drop_waits(&self, alias: &str, agent: Option<&str>) -> bool {
        self.waiting(|seats, clock| {
            let at = clock.tick();
            clock
                .removed
                .insert((alias.to_owned(), agent.map(str::to_owned)), at);
            let before = seats.len();
            seats.retain(|seat, _| {
                let gone = seat.0 == alias && agent.is_none_or(|a| seat.1 == a);
                if gone {
                    let _ = self.drop_doc(NOTES, &key_of(seat));
                }
                !gone
            });
            seats.len() < before
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored(at: &std::path::Path) -> Vec<String> {
        Store::open(at).unwrap().doc_keys(NOTES).unwrap()
    }

    #[test]
    fn an_old_wake_leaves_the_note_of_a_newer_wait() {
        let dir = tempfile::tempdir().unwrap();
        let at = dir.path().join("kiwi.db");
        let store = Store::open(&at).unwrap();
        store.note_wait("main", "gone", store.wait_clock());
        let first = store.wait_clock();
        assert!(store.take_wait("main", "gone"));
        store.note_wait("main", "gone", store.wait_clock());
        let second = store.wait_clock();
        assert!(store.take_wait("main", "gone"));
        store.wait_over("main", "gone", first);
        assert_eq!(stored(&at), [r#"["main","gone"]"#]);
        assert!(Store::open(&at).unwrap().wait_due("main", "gone"));
        store.wait_over("main", "gone", second);
        assert!(stored(&at).is_empty());
    }

    #[test]
    fn a_wake_without_a_note_leaves_one_that_came_meanwhile() {
        let store = Store::memory().unwrap();
        let none = store.wait_clock();
        assert!(!store.take_wait("main", "gone"));
        store.note_wait("main", "gone", store.wait_clock());
        store.wait_over("main", "gone", none);
        assert!(store.wait_due("main", "gone"));
    }

    #[test]
    fn a_kept_wake_is_due_only_after_a_restart_and_never_for_a_removed_seat() {
        let dir = tempfile::tempdir().unwrap();
        let at = dir.path().join("kiwi.db");
        let store = Store::open(&at).unwrap();
        let since = store.wait_clock();
        store.keep_wait("main", "wren", since);
        assert!(!store.wait_due("main", "wren"));
        assert!(Store::open(&at).unwrap().wait_due("main", "wren"));
        store.wait_over("main", "wren", since);
        assert_eq!(stored(&at), [r#"["main","wren"]"#]);
        store.wait_over("main", "wren", store.wait_clock());
        assert!(stored(&at).is_empty());
        store.drop_waits("main", Some("gone"));
        store.keep_wait("main", "gone", since);
        assert!(stored(&at).is_empty());
    }

    #[test]
    fn a_removed_seat_or_channel_takes_its_notes_along() {
        let dir = tempfile::tempdir().unwrap();
        let at = dir.path().join("kiwi.db");
        Store::open(&at).unwrap().note_wait("main", "early", 0);
        let store = Store::open(&at).unwrap();
        for (alias, agent) in [("main", "gone"), ("main", "wren"), ("other", "gone")] {
            store.note_wait(alias, agent, store.wait_clock());
        }
        store.clone().drop_waits("main", Some("gone"));
        assert!(!store.wait_due("main", "gone") && store.wait_due("other", "gone"));
        assert!(!stored(&at).contains(&r#"["main","gone"]"#.to_string()));
        store.note_wait("main", "gone", store.wait_clock());
        assert!(stored(&at).contains(&r#"["main","gone"]"#.to_string()));
        store.drop_waits("main", None);
        assert_eq!(stored(&at), [r#"["other","gone"]"#]);
        assert!(!store.wait_due("main", "early"));
    }

    #[test]
    fn a_wake_under_way_brings_no_note_back_for_a_removed_seat() {
        let store = Store::memory().unwrap();
        let since = store.wait_clock();
        store.drop_waits("main", Some("gone"));
        store.note_wait("main", "gone", since);
        assert!(!store.wait_due("main", "gone"));
        store.note_wait("main", "wren", since);
        assert!(store.wait_due("main", "wren"));
        store.note_wait("main", "gone", store.wait_clock());
        assert!(store.wait_due("main", "gone"));
        store.drop_waits("main", None);
        for agent in ["gone", "wren"] {
            store.note_wait("main", agent, since);
            assert!(!store.wait_due("main", agent));
        }
        assert!(store.doc_keys(NOTES).unwrap().is_empty());
    }
}
