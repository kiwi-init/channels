use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::time::Instant;

pub(crate) const OPEN_FOR: Duration = Duration::from_secs(300);

type Name = (String, String);

struct Want {
    holds: usize,
    until: Instant,
}

impl Want {
    fn lasts(&self) -> bool {
        self.holds > 0 || self.until > Instant::now()
    }
}

#[derive(Clone, Default)]
pub(crate) struct Door(Arc<Mutex<HashMap<Name, Want>>>);

impl Door {
    fn wants(&self) -> MutexGuard<'_, HashMap<Name, Want>> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn want(&self, seat: &Name, holds: usize) {
        let until = Instant::now() + OPEN_FOR;
        let mut wants = self.wants();
        let want = wants
            .entry(seat.clone())
            .or_insert(Want { holds: 0, until });
        want.holds += holds;
        want.until = until;
    }

    pub(crate) fn ask(&self, channel: &str, agent: &str) {
        self.want(&(channel.to_owned(), agent.to_owned()), 0);
    }

    pub(crate) fn hold(&self, channel: &str, agent: &str) -> Held {
        let seat = (channel.to_owned(), agent.to_owned());
        self.want(&seat, 1);
        Held {
            door: self.clone(),
            seat,
        }
    }

    #[cfg(all(test, unix))]
    pub(crate) fn asked_long_ago(&self) {
        let mut wants = self.wants();
        wants
            .values_mut()
            .for_each(|want| want.until = Instant::now());
    }

    pub(crate) fn wanted(&self) -> HashSet<Name> {
        let mut wants = self.wants();
        wants.retain(|_, want| want.lasts());
        wants.keys().cloned().collect()
    }
}

pub(crate) struct Held {
    door: Door,
    seat: Name,
}

impl Drop for Held {
    fn drop(&mut self) {
        if let Some(want) = self.door.wants().get_mut(&self.seat) {
            want.holds = want.holds.saturating_sub(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_seat_is_wanted_while_it_is_held_and_a_while_after_it_was_asked_for() {
        let door = Door::default();
        let wants = |name: &str| door.wanted().contains(&("main".into(), name.into()));
        door.ask("main", "wren");
        let held = (door.hold("main", "kit"), door.hold("main", "kit"));
        tokio::time::advance(OPEN_FOR + Duration::from_secs(1)).await;
        assert!(!wants("wren"));
        assert!(wants("kit"));
        drop(held.0);
        assert!(wants("kit"));
        drop(held.1);
        assert!(!wants("kit"));
        assert!(door.wants().is_empty());
    }
}
