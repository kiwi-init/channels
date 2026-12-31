use crate::store::Store;
use kiwi_core::finished::{End, Ends};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;

const NOTES: &str = "ended-seats";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct Room {
    head: i64,
    ended: Ends,
    back: BTreeMap<String, i64>,
}

#[derive(Default)]
pub(crate) struct EndedSeats(Mutex<HashMap<String, Option<Room>>>);

impl EndedSeats {
    fn change<T>(&self, store: &Store, room: &str, f: impl FnOnce(&mut Option<Room>) -> T) -> T {
        let mut rooms = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let known = rooms.entry(room.to_owned()).or_insert_with(|| {
            let saved = store.doc(NOTES, room).ok().flatten()?;
            serde_json::from_value(saved).ok()
        });
        let before = known.clone();
        let said = f(known);
        if let Some(now) = known.as_ref().filter(|_| *known != before)
            && let Ok(note) = serde_json::to_value(now)
        {
            let _ = store.put_doc_of(room, NOTES, room, &note);
        }
        said
    }

    pub(crate) fn learn(&self, store: &Store, room: &str, head: i64, ends: &Ends) {
        self.change(store, room, |known| {
            let mut now = known.take().unwrap_or_default();
            if head >= now.head {
                now.head = head;
                now.back
                    .retain(|name, seq| ends.get(name).is_some_and(|end| end.seq <= *seq));
                now.ended = ends
                    .iter()
                    .filter(|(name, _)| !now.back.contains_key(*name))
                    .map(|(name, end)| (name.clone(), *end))
                    .collect();
            }
            *known = Some(now);
        });
    }

    pub(crate) fn comes_back(&self, store: &Store, room: &str, name: &str) {
        self.change(store, room, |known| {
            if let Some(now) = known {
                now.ended.remove(name);
                now.back.insert(name.to_owned(), now.head);
            }
        });
    }

    pub(crate) fn end_of(&self, store: &Store, room: &str, name: &str) -> Option<End> {
        self.change(store, room, |known| {
            known.as_ref()?.ended.get(name).copied()
        })
    }

    pub(crate) fn is_known(&self, store: &Store, room: &str) -> bool {
        self.change(store, room, |known| known.is_some())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOM: &str = "0123456789abcdef0123456789abcdef";

    fn store() -> (tempfile::TempDir, Store) {
        let home = tempfile::tempdir().unwrap();
        let store = Store::open(&home.path().join("kiwi.db")).unwrap();
        (home, store)
    }

    fn ends(all: &[(&str, i64)]) -> Ends {
        all.iter()
            .map(|(name, seq)| (name.to_string(), End { seq: *seq, at: 1 }))
            .collect()
    }

    #[test]
    fn who_ended_is_still_known_after_a_restart() {
        let (_home, store) = store();
        let seats = EndedSeats::default();
        assert!(!seats.is_known(&store, ROOM));
        seats.learn(&store, ROOM, 9, &ends(&[("wren", 7)]));
        let again = EndedSeats::default();
        assert!(again.is_known(&store, ROOM));
        assert_eq!(
            again.end_of(&store, ROOM, "wren"),
            Some(End { seq: 7, at: 1 })
        );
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

    #[test]
    fn who_came_back_stays_back_until_a_newer_end() {
        let (_home, store) = store();
        let old = ends(&[("wren", 7), ("kit", 8)]);
        EndedSeats::default().learn(&store, ROOM, 9, &old);
        EndedSeats::default().comes_back(&store, ROOM, "wren");
        let seats = EndedSeats::default();
        assert_eq!(seats.end_of(&store, ROOM, "wren"), None);
        seats.learn(&store, ROOM, 9, &old);
        assert_eq!(seats.end_of(&store, ROOM, "wren"), None);
        assert!(seats.end_of(&store, ROOM, "kit").is_some());
        seats.learn(&store, ROOM, 12, &ends(&[("wren", 11), ("kit", 8)]));
        assert_eq!(seats.end_of(&store, ROOM, "wren").unwrap().seq, 11);
    }

    #[test]
    fn an_older_reading_changes_nothing() {
        let (_home, store) = store();
        let seats = EndedSeats::default();
        seats.learn(&store, ROOM, 20, &ends(&[]));
        seats.learn(&store, ROOM, 9, &ends(&[("wren", 7)]));
        assert_eq!(seats.end_of(&store, ROOM, "wren"), None);
    }
}
