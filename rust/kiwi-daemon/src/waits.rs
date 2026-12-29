//! The joined seats that had something unread while nothing could wake them. Each has a note
//! in the store, so a restart doesn't lose it, and a mark: a wake that ends clears only the
//! note it started from, never one a later message left. All clones of a [`Store`] share them.

use crate::store::Store;
use serde_json::json;
use std::collections::HashMap;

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
    last: u64,
}

fn seat_of(alias: &str, agent: &str) -> Seat {
    (alias.to_owned(), agent.to_owned())
}

fn key_of(seat: &Seat) -> String {
    json!(seat).to_string()
}

impl Store {
    fn waiting<T>(&self, f: impl FnOnce(&mut HashMap<Seat, Wait>, &mut u64) -> T) -> T {
        let mut held = self.waits.lock().unwrap_or_else(|p| p.into_inner());
        let Waits { seats, last } = &mut *held;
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
        f(seats, last)
    }

    pub(crate) fn note_wait(&self, alias: &str, agent: &str) {
        let seat = seat_of(alias, agent);
        self.waiting(|seats, last| {
            *last += 1;
            let saved = seats.get(&seat).is_some_and(|w| w.saved)
                || self.put_doc(NOTES, &key_of(&seat), &json!(true)).is_ok();
            let wait = Wait {
                mark: *last,
                due: true,
                saved,
            };
            seats.insert(seat, wait);
        })
    }

    pub(crate) fn wait_due(&self, alias: &str, agent: &str) -> bool {
        self.waiting(|seats, _| seats.get(&seat_of(alias, agent)).is_some_and(|w| w.due))
    }

    /// The seat's way is open: its note isn't due any more, and stays until the wake that
    /// takes it up from this mark is over.
    pub(crate) fn take_wait(&self, alias: &str, agent: &str) -> Option<u64> {
        self.waiting(|seats, _| {
            let wait = seats.get_mut(&seat_of(alias, agent))?;
            wait.due = false;
            Some(wait.mark)
        })
    }

    pub(crate) fn wait_over(&self, alias: &str, agent: &str, mark: Option<u64>) {
        let seat = seat_of(alias, agent);
        self.waiting(|seats, _| {
            if seats.get(&seat).is_some_and(|w| Some(w.mark) == mark)
                && self.drop_doc(NOTES, &key_of(&seat)).is_ok()
            {
                seats.remove(&seat);
            }
        })
    }

    /// Every note of `agent` in `alias`, or of the whole channel.
    pub(crate) fn drop_waits(&self, alias: &str, agent: Option<&str>) {
        self.waiting(|seats, _| {
            seats.retain(|seat, _| {
                let gone = seat.0 == alias && agent.is_none_or(|a| seat.1 == a);
                if gone {
                    let _ = self.drop_doc(NOTES, &key_of(seat));
                }
                !gone
            });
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
        store.note_wait("main", "gone");
        let first = store.take_wait("main", "gone");
        store.note_wait("main", "gone");
        let second = store.take_wait("main", "gone");
        store.wait_over("main", "gone", first);
        assert_eq!(stored(&at), [r#"["main","gone"]"#]);
        assert!(Store::open(&at).unwrap().wait_due("main", "gone"));
        store.wait_over("main", "gone", second);
        assert!(stored(&at).is_empty());
    }

    #[test]
    fn a_wake_without_a_note_leaves_one_that_came_meanwhile() {
        let store = Store::memory().unwrap();
        let none = store.take_wait("main", "gone");
        store.note_wait("main", "gone");
        store.wait_over("main", "gone", none);
        assert!(store.wait_due("main", "gone"));
    }

    #[test]
    fn a_removed_seat_or_channel_takes_its_notes_along() {
        let dir = tempfile::tempdir().unwrap();
        let at = dir.path().join("kiwi.db");
        Store::open(&at).unwrap().note_wait("main", "early");
        let store = Store::open(&at).unwrap();
        for (alias, agent) in [("main", "gone"), ("main", "wren"), ("other", "gone")] {
            store.note_wait(alias, agent);
        }
        store.clone().drop_waits("main", Some("gone"));
        assert!(!store.wait_due("main", "gone") && store.wait_due("other", "gone"));
        assert!(!stored(&at).contains(&r#"["main","gone"]"#.to_string()));
        store.note_wait("main", "gone");
        assert!(stored(&at).contains(&r#"["main","gone"]"#.to_string()));
        store.drop_waits("main", None);
        assert_eq!(stored(&at), [r#"["other","gone"]"#]);
        assert!(!store.wait_due("main", "early"));
    }
}
