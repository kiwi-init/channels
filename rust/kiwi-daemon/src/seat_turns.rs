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
    started: u64,
    asked_for: u64,
    starting: bool,
}

/// `forgot` is what the stop took away before another start could begin.
pub(crate) struct Stop<T> {
    pub(crate) turn: Turn,
    pub(crate) was_starting: bool,
    pub(crate) forgot: T,
}

impl Seat {
    fn stop<T>(&mut self, next: u64, forget: impl FnOnce() -> T) -> Stop<T> {
        self.last = next;
        Stop {
            turn: Turn(next),
            was_starting: std::mem::take(&mut self.starting),
            forgot: forget(),
        }
    }
}

#[derive(Default)]
pub(crate) struct SeatTurns(Mutex<Seats>);

#[derive(Default)]
struct Seats {
    count: u64,
    by_name: BTreeMap<(String, String), Seat>,
}

impl SeatTurns {
    fn with<T>(&self, alias: &str, name: &str, f: impl FnOnce(&mut Seat, u64) -> T) -> T {
        let mut seats = self.0.lock().unwrap();
        seats.count += 1;
        let next = seats.count;
        let seat = (alias.to_string(), name.to_string());
        f(seats.by_name.entry(seat).or_default(), next)
    }

    /// A point in time, to tell a start that came later from one that was there already.
    pub(crate) fn now(&self) -> Turn {
        let mut seats = self.0.lock().unwrap();
        seats.count += 1;
        Turn(seats.count)
    }

    pub(crate) fn start(&self, alias: &str, name: &str) -> Turn {
        self.with(alias, name, |s, next| {
            (s.last, s.started, s.asked_for) = (next, next, next);
            s.starting = true;
            Turn(next)
        })
    }

    /// A start nobody asked for by name: only when none is under way and `wanted` still holds.
    pub(crate) fn start_if(
        &self,
        alias: &str,
        name: &str,
        wanted: impl FnOnce() -> bool,
    ) -> Option<Turn> {
        self.with(alias, name, |s, next| {
            if s.starting || !wanted() {
                return None;
            }
            (s.last, s.started) = (next, next);
            s.starting = true;
            Some(Turn(next))
        })
    }

    /// Ends every start under way; `forget` runs before another one can begin. Also says
    /// whether there was one.
    pub(crate) fn stop<T>(&self, alias: &str, name: &str, forget: impl FnOnce() -> T) -> Stop<T> {
        self.with(alias, name, |s, next| s.stop(next, forget))
    }

    /// The same for a stop that was asked for at `asked`: a start somebody asked for after
    /// that is not the one it means, and goes on.
    pub(crate) fn stop_asked_at<T>(
        &self,
        alias: &str,
        name: &str,
        asked: Turn,
        forget: impl FnOnce() -> T,
    ) -> Option<Stop<T>> {
        self.with(alias, name, |s, next| {
            (s.asked_for < asked.0).then(|| s.stop(next, forget))
        })
    }

    pub(crate) fn is_last(&self, alias: &str, name: &str, turn: Turn) -> bool {
        self.with(alias, name, |s, _| s.last == turn.0)
    }

    /// Runs `f` if nothing came after `turn`, and lets nothing in between.
    pub(crate) fn if_last<T>(
        &self,
        alias: &str,
        name: &str,
        turn: Turn,
        f: impl FnOnce() -> T,
    ) -> Option<T> {
        self.with(alias, name, |s, _| (s.last == turn.0).then(f))
    }

    /// Whether `turn` is the last start, also when a stop came after it.
    pub(crate) fn is_last_start(&self, alias: &str, name: &str, turn: Turn) -> bool {
        self.with(alias, name, |s, _| s.started == turn.0)
    }

    /// Runs `f` while no start, stop or end can begin.
    pub(crate) fn while_quiet<T>(&self, alias: &str, name: &str, f: impl FnOnce() -> T) -> T {
        self.with(alias, name, |_, _| f())
    }

    /// The stop that `turn` made goes on as a start (a switch).
    pub(crate) fn goes_on(&self, alias: &str, name: &str, turn: Turn, f: impl FnOnce()) -> bool {
        self.with(alias, name, |s, _| {
            if s.last != turn.0 {
                return false;
            }
            (s.started, s.asked_for) = (s.last, s.last);
            s.starting = true;
            f();
            true
        })
    }

    pub(crate) fn settled(&self, alias: &str, name: &str, turn: Turn) {
        self.with(alias, name, |s, _| {
            if s.last == turn.0 {
                s.starting = false;
            }
        });
    }
}

#[derive(Default)]
struct Progress {
    called_off: AtomicBool,
    handed_over: AtomicBool,
}

#[derive(Clone, Default)]
pub(crate) struct Start(Arc<Progress>);

impl Start {
    pub(crate) fn is_called_off(&self) -> bool {
        self.0.called_off.load(Ordering::SeqCst)
    }
}

/// The starts under way by room and name. While one joins its channel a stop calls it off
/// here; once it is handed over to its seat's turns, a stop finds it there.
#[derive(Default)]
pub(crate) struct Joining(Mutex<BTreeMap<(String, String), Starts>>);

type Starts = Vec<Weak<Progress>>;

impl Joining {
    pub(crate) fn begin(&self, room: &str, name: &str) -> Start {
        let start = Start::default();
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

    /// Runs `then` before another start can be handed over; says whether a start was called off.
    pub(crate) fn call_off<T>(
        &self,
        room: &str,
        name: &str,
        then: impl FnOnce() -> T,
    ) -> (bool, T) {
        let all = self.0.lock().unwrap();
        let starts = all.get(&(room.to_string(), name.to_string()));
        let mut any = false;
        for start in starts.into_iter().flatten().filter_map(Weak::upgrade) {
            if !start.handed_over.load(Ordering::SeqCst) {
                start.called_off.store(true, Ordering::SeqCst);
                any = true;
            }
        }
        (any, then())
    }

    pub(crate) fn hand_over(
        &self,
        start: &Start,
        take_turn: impl FnOnce() -> Turn,
    ) -> Option<Turn> {
        let _all = self.0.lock().unwrap();
        if start.is_called_off() {
            return None;
        }
        start.0.handed_over.store(true, Ordering::SeqCst);
        Some(take_turn())
    }

    /// Runs `f` if no other start is under way for that seat, and lets none begin meanwhile.
    pub(crate) fn if_only(&self, start: &Start, room: &str, name: &str, f: impl FnOnce()) {
        let all = self.0.lock().unwrap();
        let starts = all.get(&(room.to_string(), name.to_string()));
        let other =
            |s: &Weak<Progress>| s.strong_count() > 0 && s.as_ptr() != Arc::as_ptr(&start.0);
        if !starts.into_iter().flatten().any(other) {
            f();
        }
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
        assert!(joining.call_off("r1", "fox", || ()).0);
        assert_eq!(
            [&fox, &twin, &other].map(Start::is_called_off),
            [true, true, false]
        );
        let later = joining.begin("r1", "fox");
        assert!(!later.is_called_off());
        drop((fox, twin, later));
        assert!(!joining.call_off("r1", "fox", || ()).0);
    }

    #[test]
    fn either_the_stop_or_the_hand_over_wins() {
        let (joining, turns) = (Joining::default(), SeatTurns::default());
        let stop = || joining.call_off("r1", "fox", || turns.now());
        let take = || turns.start("main", "fox");

        let first = joining.begin("r1", "fox");
        assert!(stop().0);
        assert_eq!(joining.hand_over(&first, take), None);
        drop(first);

        let second = joining.begin("r1", "fox");
        let turn = joining.hand_over(&second, take).unwrap();
        let (called_off, asked) = stop();
        assert!(!called_off && !second.is_called_off());
        assert!(turns.is_last("main", "fox", turn));
        let stopped = turns.stop_asked_at("main", "fox", asked, || {});
        assert!(stopped.is_some_and(|s| s.was_starting));
        assert!(!turns.is_last("main", "fox", turn));
    }

    #[test]
    fn a_start_is_undone_only_when_no_other_one_is_under_way() {
        let joining = Joining::default();
        let undone = |start: &Start| {
            let mut ran = false;
            joining.if_only(start, "r1", "fox", || ran = true);
            ran
        };
        let first = joining.begin("r1", "fox");
        let elsewhere = joining.begin("r2", "fox");
        assert!(undone(&first));
        let second = joining.begin("r1", "fox");
        assert!(!undone(&first) && !undone(&second));
        joining.hand_over(&second, || Turn(1));
        assert!(!undone(&first));
        drop((second, elsewhere));
        assert!(undone(&first));
    }

    #[test]
    fn a_stop_leaves_a_start_asked_for_after_it_but_not_a_revive() {
        let turns = SeatTurns::default();
        turns.start("main", "fox");
        let asked = turns.now();
        let later = turns.start("main", "fox");
        let mut forgot = false;
        let stop = turns.stop_asked_at("main", "fox", asked, || forgot = true);
        assert!(stop.is_none() && !forgot);
        assert!(turns.is_last("main", "fox", later));

        turns.settled("main", "fox", later);
        let asked = turns.now();
        assert!(turns.start_if("main", "fox", || true).is_some());
        assert!(turns.stop_asked_at("main", "fox", asked, || {}).is_some());
    }

    #[test]
    fn a_start_gives_way_to_a_stop_that_came_after_it() {
        let turns = SeatTurns::default();
        let start = turns.start("main", "fox");
        assert!(turns.is_last("main", "fox", start));
        let stop = turns.stop("main", "fox", || {});
        assert!(stop.was_starting);
        assert_eq!(turns.if_last("main", "fox", start, || ()), None);
        turns.settled("main", "fox", start);
        assert!(turns.is_last("main", "fox", stop.turn));
        assert!(!turns.stop("main", "fox", || {}).was_starting);
    }

    #[test]
    fn a_start_that_lost_to_a_stop_is_undone_unless_another_start_came() {
        let turns = SeatTurns::default();
        let undone = |turn| turns.is_last_start("main", "fox", turn);
        let start = turns.start("main", "fox");
        assert!(undone(start));
        turns.stop("main", "fox", || {});
        assert!(undone(start));
        let next = turns.start("main", "fox");
        turns.settled("main", "fox", next);
        turns.stop("main", "fox", || {});
        assert!(!undone(start) && undone(next));
        let switch = turns.stop("main", "fox", || {}).turn;
        assert!(turns.goes_on("main", "fox", switch, || {}));
        assert!(!undone(next));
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
        let switch = turns.stop("main", "fox", || {}).turn;
        turns.stop("main", "fox", || {});
        let mut kept = false;
        assert!(!turns.goes_on("main", "fox", switch, || kept = true));
        assert!(!kept);
    }
}
