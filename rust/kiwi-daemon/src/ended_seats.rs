use crate::session::state::Reading;
use crate::store::Store;
use kiwi_core::finished::{End, Ends};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, MutexGuard};
use tokio::time::Instant;

const NOTES: &str = "ended-seats";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct Room {
    head: i64,
    read: bool,
    ended: Ends,
    back: BTreeMap<String, Option<i64>>,
    #[serde(skip)]
    came_back: BTreeMap<String, Instant>,
}

#[derive(Default)]
pub(crate) struct EndedSeats {
    rooms: Mutex<HashMap<String, Room>>,
    #[cfg(test)]
    midway: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    #[cfg(test)]
    pub(crate) later: std::sync::atomic::AtomicI64,
}

fn held<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl EndedSeats {
    pub(crate) fn now(&self) -> i64 {
        #[cfg(test)]
        return crate::store::now_ms() + self.later.load(std::sync::atomic::Ordering::SeqCst);
        #[cfg(not(test))]
        crate::store::now_ms()
    }

    fn change<T>(&self, store: &Store, room: &str, f: impl FnOnce(&mut Room) -> T) -> T {
        let mut rooms = held(&self.rooms);
        let known = rooms.entry(room.to_owned()).or_insert_with(|| {
            let saved = store.doc(NOTES, room).ok().flatten();
            let saved = saved.and_then(|note| serde_json::from_value(note).ok());
            saved.unwrap_or_default()
        });
        let before = known.clone();
        let said = f(known);
        if *known != before
            && let Ok(note) = serde_json::to_value(&*known)
        {
            let _ = store.put_doc_of(room, NOTES, room, &note);
        }
        said
    }

    pub(crate) fn learn(&self, store: &Store, room: &str, reading: &Reading) {
        let Some(began) = reading.began else {
            return;
        };
        #[cfg(test)]
        if let Some(wait) = held(&self.midway).take() {
            wait();
        }
        self.change(store, room, |now| {
            if now.came_back.values().any(|at| began <= *at) || reading.head < now.head {
                return;
            }
            now.came_back.clear();
            now.head = reading.head;
            now.read = true;
            let waiting = now.back.values_mut().filter(|line| line.is_none());
            waiting.for_each(|line| *line = Some(reading.head));
            now.back.retain(|name, line| {
                line.is_none_or(|line| reading.ends.get(name).is_some_and(|end| end.seq <= line))
            });
            let ends = reading.ends.iter();
            now.ended = ends
                .filter(|(name, _)| !now.back.contains_key(*name))
                .map(|(name, end)| (name.clone(), *end))
                .collect();
        });
    }

    pub(crate) fn comes_back(&self, store: &Store, room: &str, name: &str) {
        self.change(store, room, |now| {
            now.read = false;
            now.ended.remove(name);
            now.back.insert(name.to_owned(), None);
            now.came_back.insert(name.to_owned(), Instant::now());
        });
    }

    pub(crate) fn end_of(&self, store: &Store, room: &str, name: &str) -> Option<End> {
        self.change(store, room, |now| now.ended.get(name).copied())
    }

    pub(crate) fn is_known(&self, store: &Store, room: &str) -> bool {
        self.change(store, room, |now| now.read)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOM: &str = "0123456789abcdef0123456789abcdef";
    const AT: i64 = 10_000_000;

    fn store() -> (tempfile::TempDir, Store) {
        let home = tempfile::tempdir().unwrap();
        let store = Store::open(&home.path().join("kiwi.db")).unwrap();
        (home, store)
    }

    fn end(seq: i64) -> End {
        End {
            seq,
            at: AT,
            joined: 1,
        }
    }

    fn reading(head: i64, all: &[(&str, i64)]) -> Reading {
        let ends = all.iter();
        Reading {
            head,
            ends: ends
                .map(|(name, seq)| (name.to_string(), end(*seq)))
                .collect(),
            began: Some(Instant::now()),
        }
    }

    async fn later() {
        tokio::time::advance(std::time::Duration::from_secs(1)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn who_ended_is_still_known_after_a_restart() {
        let (_home, store) = store();
        let seats = EndedSeats::default();
        assert!(!seats.is_known(&store, ROOM));
        seats.learn(&store, ROOM, &reading(9, &[("wren", 7)]));
        let again = EndedSeats::default();
        assert!(again.is_known(&store, ROOM));
        assert_eq!(again.end_of(&store, ROOM, "wren"), Some(end(7)));
        assert_eq!(again.end_of(&store, ROOM, "kit"), None);
    }

    #[test]
    fn a_note_that_cannot_be_read_says_nothing_about_anybody() {
        let (_home, store) = store();
        store
            .put_doc(NOTES, ROOM, &serde_json::json!({ "ended": 3 }))
            .unwrap();
        let seats = EndedSeats::default();
        assert!(!seats.is_known(&store, ROOM));
        assert_eq!(seats.end_of(&store, ROOM, "wren"), None);
    }

    #[tokio::test(start_paused = true)]
    async fn who_came_back_stays_back_until_an_end_after_the_next_reading() {
        let (_home, store) = store();
        let ended = |seats: &EndedSeats| seats.end_of(&store, ROOM, "wren").map(|end| end.seq);
        let seats = EndedSeats::default();
        seats.learn(&store, ROOM, &reading(9, &[("wren", 7), ("kit", 8)]));
        let begun_before = reading(12, &[("wren", 11), ("kit", 8)]);
        later().await;
        seats.comes_back(&store, ROOM, "wren");
        later().await;
        assert_eq!(ended(&seats), None);
        seats.learn(&store, ROOM, &begun_before);
        assert_eq!(ended(&seats), None);
        seats.learn(&store, ROOM, &reading(13, &[("wren", 13), ("kit", 8)]));
        assert_eq!(ended(&seats), None);
        assert!(seats.end_of(&store, ROOM, "kit").is_some());
        let again = EndedSeats::default();
        again.learn(&store, ROOM, &reading(14, &[("wren", 13)]));
        assert_eq!(ended(&again), None);
        again.learn(&store, ROOM, &reading(15, &[("wren", 14)]));
        assert_eq!(ended(&again), Some(14));
    }

    #[test]
    fn a_return_in_the_middle_of_a_reading_throws_the_reading_away() {
        let (_home, store) = store();
        let seats = EndedSeats::default();
        let ended = || seats.end_of(&store, ROOM, "wren").map(|end| end.seq);
        seats.learn(&store, ROOM, &reading(8, &[("wren", 7)]));
        let (entered, inside) = std::sync::mpsc::channel();
        let (go, wait) = std::sync::mpsc::channel::<()>();
        *held(&seats.midway) = Some(Box::new(move || {
            entered.send(()).unwrap();
            wait.recv().unwrap();
        }));
        let before = reading(9, &[("wren", 7)]);
        std::thread::scope(|s| {
            s.spawn(|| seats.learn(&store, ROOM, &before));
            inside.recv().unwrap();
            seats.comes_back(&store, ROOM, "wren");
            go.send(()).unwrap();
        });
        assert!(!seats.is_known(&store, ROOM));
        seats.learn(&store, ROOM, &reading(12, &[("wren", 11)]));
        assert_eq!((ended(), seats.is_known(&store, ROOM)), (None, true));
        seats.learn(&store, ROOM, &reading(13, &[("wren", 13)]));
        assert_eq!(ended(), Some(13));
    }

    #[tokio::test(start_paused = true)]
    async fn who_came_back_before_the_first_reading_is_not_closed_by_it() {
        let (_home, store) = store();
        EndedSeats::default().comes_back(&store, ROOM, "wren");
        let seats = EndedSeats::default();
        assert!(!seats.is_known(&store, ROOM));
        seats.learn(&store, ROOM, &reading(9, &[("wren", 7)]));
        assert_eq!(seats.end_of(&store, ROOM, "wren"), None);
    }

    #[tokio::test(start_paused = true)]
    async fn an_older_reading_or_one_the_relay_did_not_confirm_changes_nothing() {
        let (_home, store) = store();
        let seats = EndedSeats::default();
        seats.learn(&store, ROOM, &reading(20, &[]));
        seats.learn(&store, ROOM, &reading(9, &[("wren", 7)]));
        let alone = Reading {
            began: None,
            ..reading(30, &[("wren", 25)])
        };
        seats.learn(&store, ROOM, &alone);
        assert_eq!(seats.end_of(&store, ROOM, "wren"), None);
    }
}
