use crate::Shared;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const BRIEF: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Announced,
    Asked,
    Resumes,
}

struct Doing {
    conn: u64,
    since: Instant,
    kind: Kind,
}

#[derive(Default)]
struct State {
    stopping: bool,
    next: u64,
    doing: BTreeMap<u64, Doing>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Verdict {
    Free,
    Soon,
    Busy,
}

#[derive(Clone, Default)]
pub(crate) struct InFlight(Arc<Mutex<State>>);

pub(crate) struct Ticket {
    all: InFlight,
    id: u64,
}

impl InFlight {
    pub fn ask(&self, conn: u64, resumes: bool) -> Option<Ticket> {
        let kind = if resumes { Kind::Resumes } else { Kind::Asked };
        let id = self.add(conn, kind)?;
        let all = self.clone();
        Some(Ticket { all, id })
    }

    pub fn announce(&self, conn: u64) -> bool {
        self.add(conn, Kind::Announced).is_some()
    }

    fn add(&self, conn: u64, kind: Kind) -> Option<u64> {
        let mut s = self.0.lock().unwrap();
        if s.stopping {
            return None;
        }
        s.forget(conn);
        s.next += 1;
        let (id, since) = (s.next, Instant::now());
        s.doing.insert(id, Doing { conn, since, kind });
        Some(id)
    }

    pub fn gone(&self, conn: u64) {
        self.0.lock().unwrap().forget(conn);
    }

    pub fn stop(&self) {
        self.0.lock().unwrap().stopping = true;
    }
}

impl State {
    fn forget(&mut self, conn: u64) {
        self.doing
            .retain(|_, d| d.conn != conn || d.kind != Kind::Announced);
    }

    fn verdict(&self, asker: u64, now: Instant) -> Verdict {
        let mut verdict = Verdict::Free;
        for d in self.doing.values() {
            let brief = now.saturating_duration_since(d.since) < BRIEF;
            match d.kind {
                Kind::Resumes => {}
                Kind::Announced if d.conn == asker || !brief => {}
                Kind::Asked if !brief => return Verdict::Busy,
                Kind::Announced | Kind::Asked => verdict = Verdict::Soon,
            }
        }
        verdict
    }
}

impl Ticket {
    pub fn resumes(&self) {
        if let Some(d) = self.all.0.lock().unwrap().doing.get_mut(&self.id) {
            d.kind = Kind::Resumes;
        }
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        if let Ok(mut s) = self.all.0.lock() {
            s.doing.remove(&self.id);
        }
    }
}

pub(crate) fn give_way(shared: &Shared, conn: u64) -> Map<String, Value> {
    let mut s = shared.inflight.0.lock().unwrap();
    let hosts = shared
        .agents
        .lock()
        .unwrap()
        .values()
        .any(|a| a.spec.harness != "none");
    let verdict = if hosts || !crate::loops::running(shared).is_empty() {
        Verdict::Busy
    } else {
        s.verdict(conn, Instant::now())
    };
    let stopping = verdict == Verdict::Free;
    s.stopping |= stopping;
    drop(s);
    if stopping {
        shared.stop();
    }
    match json!({ "stopping": stopping, "soon": verdict == Verdict::Soon }) {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn verdict(f: &InFlight, asker: u64, later: Duration) -> Verdict {
        f.0.lock().unwrap().verdict(asker, Instant::now() + later)
    }

    #[test]
    fn a_request_is_in_the_way_until_it_ends_or_can_resume() {
        let f = InFlight::default();
        assert_eq!(verdict(&f, 1, Duration::ZERO), Verdict::Free);
        let t = f.ask(2, false).unwrap();
        assert_eq!(verdict(&f, 1, Duration::ZERO), Verdict::Soon);
        assert_eq!(verdict(&f, 1, BRIEF), Verdict::Busy);
        t.resumes();
        assert_eq!(verdict(&f, 1, BRIEF), Verdict::Free);
        drop(t);
        let t = f.ask(2, false).unwrap();
        drop(t);
        assert_eq!(verdict(&f, 1, BRIEF), Verdict::Free);
    }

    #[test]
    fn a_caller_that_said_hello_gets_a_moment_to_ask() {
        let f = InFlight::default();
        assert!(f.announce(1));
        assert_eq!(verdict(&f, 1, Duration::ZERO), Verdict::Free);
        assert!(f.announce(2));
        assert_eq!(verdict(&f, 1, Duration::ZERO), Verdict::Soon);
        assert_eq!(verdict(&f, 1, BRIEF), Verdict::Free);
        f.gone(2);
        assert_eq!(verdict(&f, 1, Duration::ZERO), Verdict::Free);
        assert!(f.announce(2));
        drop(f.ask(2, false));
        assert_eq!(verdict(&f, 1, Duration::ZERO), Verdict::Free);
    }

    #[test]
    fn nothing_is_taken_on_once_it_stops() {
        let f = InFlight::default();
        f.stop();
        assert!(f.ask(1, false).is_none());
        assert!(!f.announce(1));
    }
}
