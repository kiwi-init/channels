//! Which start, stop or end of an agent came last on this computer. Starting one takes a
//! while (its host's facts, the relay), so a start gives way to a stop that came after it.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Turn(u64);

#[derive(Default)]
struct Seat {
    last: u64,
    starting: bool,
}

#[derive(Default)]
pub(crate) struct SeatTurns(Mutex<BTreeMap<(String, String), Seat>>);

impl SeatTurns {
    fn with<T>(&self, alias: &str, name: &str, f: impl FnOnce(&mut Seat) -> T) -> T {
        let mut seats = self.0.lock().unwrap();
        f(seats
            .entry((alias.to_string(), name.to_string()))
            .or_default())
    }

    pub(crate) fn start(&self, alias: &str, name: &str) -> Turn {
        self.with(alias, name, |s| {
            s.last += 1;
            s.starting = true;
            Turn(s.last)
        })
    }

    /// A start nobody asked for by name: only when none is under way and `wanted` still holds.
    pub(crate) fn start_if(
        &self,
        alias: &str,
        name: &str,
        wanted: impl FnOnce() -> bool,
    ) -> Option<Turn> {
        self.with(alias, name, |s| {
            if s.starting || !wanted() {
                return None;
            }
            s.last += 1;
            s.starting = true;
            Some(Turn(s.last))
        })
    }

    /// Ends every start under way; `forget` runs before another one can begin. Also says
    /// whether there was one.
    pub(crate) fn stop(&self, alias: &str, name: &str, forget: impl FnOnce()) -> (Turn, bool) {
        self.with(alias, name, |s| {
            s.last += 1;
            let was_starting = std::mem::take(&mut s.starting);
            forget();
            (Turn(s.last), was_starting)
        })
    }

    pub(crate) fn is_last(&self, alias: &str, name: &str, turn: Turn) -> bool {
        self.with(alias, name, |s| s.last == turn.0)
    }

    /// Runs `f` if nothing came after `turn`, and lets nothing in between.
    pub(crate) fn if_last<T>(
        &self,
        alias: &str,
        name: &str,
        turn: Turn,
        f: impl FnOnce() -> T,
    ) -> Option<T> {
        self.with(alias, name, |s| (s.last == turn.0).then(f))
    }

    /// Runs `f` while no start, stop or end can begin.
    pub(crate) fn while_quiet<T>(&self, alias: &str, name: &str, f: impl FnOnce() -> T) -> T {
        self.with(alias, name, |_| f())
    }

    /// The stop that `turn` made goes on as a start (a switch).
    pub(crate) fn goes_on(&self, alias: &str, name: &str, turn: Turn, f: impl FnOnce()) -> bool {
        self.with(alias, name, |s| {
            if s.last != turn.0 {
                return false;
            }
            s.starting = true;
            f();
            true
        })
    }

    pub(crate) fn settled(&self, alias: &str, name: &str, turn: Turn) {
        self.with(alias, name, |s| {
            if s.last == turn.0 {
                s.starting = false;
            }
        });
    }
}

#[derive(Clone, Default)]
pub(crate) struct CalledOff(Arc<AtomicBool>);

impl CalledOff {
    pub(crate) fn is_set(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

#[derive(Default)]
pub(crate) struct Joining(Mutex<BTreeMap<(String, String), Starts>>);

type Starts = Vec<Weak<AtomicBool>>;

impl Joining {
    pub(crate) fn begin(&self, room: &str, name: &str) -> CalledOff {
        let start = CalledOff::default();
        let mut all = self.0.lock().unwrap();
        all.retain(|_, starts| {
            starts.retain(|s| s.strong_count() > 0);
            !starts.is_empty()
        });
        all.entry((room.to_string(), name.to_string()))
            .or_default()
            .push(Arc::downgrade(&start.0));
        start
    }

    pub(crate) fn call_off(&self, room: &str, name: &str) -> bool {
        let all = self.0.lock().unwrap();
        let starts = all.get(&(room.to_string(), name.to_string()));
        let mut any = false;
        for start in starts.into_iter().flatten().filter_map(Weak::upgrade) {
            start.store(true, Ordering::SeqCst);
            any = true;
        }
        any
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stop_calls_off_only_the_starts_under_way_for_that_seat() {
        let joining = Joining::default();
        let (fox, twin) = (joining.begin("r1", "fox"), joining.begin("r1", "fox"));
        let other = joining.begin("r2", "fox");
        assert!(joining.call_off("r1", "fox"));
        assert_eq!(
            (fox.is_set(), twin.is_set(), other.is_set()),
            (true, true, false)
        );
        let later = joining.begin("r1", "fox");
        assert!(!later.is_set());
        drop((fox, twin, later));
        assert!(!joining.call_off("r1", "fox"));
    }

    #[test]
    fn a_start_gives_way_to_a_stop_that_came_after_it() {
        let turns = SeatTurns::default();
        let start = turns.start("main", "fox");
        assert!(turns.is_last("main", "fox", start));
        let (stop, was_starting) = turns.stop("main", "fox", || {});
        assert!(was_starting);
        assert_eq!(turns.if_last("main", "fox", start, || ()), None);
        turns.settled("main", "fox", start);
        assert!(turns.is_last("main", "fox", stop));
        assert!(!turns.stop("main", "fox", || {}).1);
    }

    #[test]
    fn a_revive_leaves_a_start_under_way_and_a_forgotten_agent_alone() {
        let turns = SeatTurns::default();
        let start = turns.start("main", "fox");
        assert_eq!(turns.start_if("main", "fox", || true), None);
        turns.settled("main", "fox", start);
        assert_eq!(turns.start_if("main", "fox", || false), None);
        assert!(turns.is_last("main", "fox", start));
        assert!(turns.start_if("main", "fox", || true).is_some());
    }

    #[test]
    fn a_switch_does_not_go_on_after_another_stop() {
        let turns = SeatTurns::default();
        let (switch, _) = turns.stop("main", "fox", || {});
        turns.stop("main", "fox", || {});
        let mut kept = false;
        assert!(!turns.goes_on("main", "fox", switch, || kept = true));
        assert!(!kept);
    }
}
