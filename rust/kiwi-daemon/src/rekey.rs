use crate::relay::{Dialer, FIRST_RETRY, Pending, SeatKey, jitter};
use crate::session::relay_api::{Gone, Refusal};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::time::Instant;

const MAX_WAIT: Duration = Duration::from_secs(300);
pub(crate) const FETCH_WAIT: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Want {
    Epoch(u64),
    Newest,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lacks {
    Key(u64),
    Settings(u64),
}

impl Lacks {
    fn epoch(self) -> u64 {
        match self {
            Lacks::Key(e) | Lacks::Settings(e) => e,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum NoKeys {
    Gone(Gone),
    Failed(String),
}

impl From<Refusal> for NoKeys {
    fn from(r: Refusal) -> NoKeys {
        match r {
            Refusal::Gone(g) => NoKeys::Gone(g),
            other => NoKeys::Failed(other.text()),
        }
    }
}

pub(crate) type LastFetch = Arc<tokio::sync::Mutex<Option<Instant>>>;

pub(crate) fn last_fetch(home: &Path, room: &str) -> LastFetch {
    static ROOMS: OnceLock<Mutex<HashMap<(PathBuf, String), LastFetch>>> = OnceLock::new();
    ROOMS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .entry((home.to_owned(), room.to_string()))
        .or_default()
        .clone()
}

type Asking<'a> = (Want, Pending<'a, Result<bool, NoKeys>>);

pub(crate) struct Rekey<'a> {
    asking: Option<Asking<'a>>,
    want: Option<Want>,
    not_before: Option<Instant>,
    wait: Duration,
    held: VecDeque<Value>,
    covered: usize,
    lacking: BTreeSet<u64>,
    opened_at: u64,
    gap: bool,
}

impl<'a> Rekey<'a> {
    pub fn new() -> Rekey<'a> {
        Rekey {
            asking: None,
            want: None,
            not_before: None,
            wait: FIRST_RETRY,
            held: VecDeque::new(),
            covered: 0,
            lacking: BTreeSet::new(),
            opened_at: 0,
            gap: false,
        }
    }

    pub fn want(&mut self, w: Want) {
        if self.asking.as_ref().is_none_or(|(asked, _)| *asked != w) {
            self.want = self.want.max(Some(w));
        }
    }

    pub fn opened(&mut self, since: u64) {
        self.opened_at = since;
        self.gap = false;
        self.held.clear();
        self.covered = 0;
        self.lacking.clear();
        self.not_before = None;
        self.wait = FIRST_RETRY;
        self.want(Want::Newest);
    }

    pub fn rotated(&mut self, epoch: Option<u64>) {
        self.lacking.clear();
        self.want(epoch.map_or(Want::Newest, Want::Epoch));
    }

    pub fn more_behind(&mut self, since: u64) {
        self.gap |= since > self.opened_at || !self.held.is_empty();
    }

    pub fn must_reopen(&self) -> bool {
        self.gap && self.held.is_empty()
    }

    fn waits_for(&self, lacks: Option<Lacks>) -> Option<Lacks> {
        lacks.filter(|l| match l {
            Lacks::Key(e) => !self.lacking.contains(e),
            Lacks::Settings(_) => true,
        })
    }

    pub fn not_now(&mut self, f: Value) {
        let epoch = f.get("e").and_then(Value::as_u64);
        self.want(Want::Epoch(epoch.unwrap_or(0)));
        self.held.push_front(f);
        self.covered = 0;
    }

    pub fn ready(&mut self, f: Value, lacks: Option<Lacks>) -> Option<Value> {
        self.gap |= self.held.len() >= crate::agent::INBOX_KEEP;
        if self.gap {
            return None;
        }
        let missing = self.waits_for(lacks);
        if self.held.is_empty() && missing.is_none() {
            return Some(f);
        }
        if let Some(l) = missing {
            self.want(Want::Epoch(l.epoch()));
        }
        self.held.push_back(f);
        None
    }

    pub async fn answer(
        &mut self,
        dialer: &'a dyn Dialer,
        seat: &SeatKey,
    ) -> (Want, Result<bool, NoKeys>) {
        if self.asking.is_none()
            && self.want.is_some()
            && let Some(at) = self.not_before
        {
            tokio::time::sleep_until(at).await;
        }
        if self.asking.is_none()
            && let Some(want) = self.want.take()
        {
            self.covered = self.held.len();
            self.asking = Some((want, dialer.refresh_keys(seat, want)));
        }
        let Some((want, asked)) = self.asking.as_mut() else {
            return std::future::pending().await;
        };
        let done = (*want, asked.await);
        self.asking = None;
        done
    }

    pub fn fetched(&mut self) {
        self.not_before = None;
        self.wait = FIRST_RETRY;
    }

    pub fn failed(&mut self, want: Want) -> bool {
        let first = self.wait == FIRST_RETRY;
        self.not_before = Some(Instant::now() + jitter(self.wait));
        self.wait = (self.wait * 2).min(MAX_WAIT);
        self.want(want);
        first
    }

    pub fn next_held(&mut self, lacks: impl Fn(&Value) -> Option<Lacks>) -> Option<Value> {
        match self.waits_for(lacks(self.held.front()?)) {
            None => {}
            Some(Lacks::Key(e)) if self.covered > 0 => {
                self.lacking.insert(e);
            }
            Some(l) => {
                self.want(Want::Epoch(l.epoch()));
                return None;
            }
        }
        self.covered = self.covered.saturating_sub(1);
        self.held.pop_front()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_message_that_cannot_be_opened_now_stays_the_first_in_line() {
        let mut rekey = Rekey::new();
        let unsure = Some(Lacks::Settings(0));
        assert_eq!(rekey.ready(json!({ "seq": 4 }), unsure), None);
        assert_eq!(rekey.ready(json!({ "seq": 5 }), None), None);
        rekey.covered = 2;
        assert_eq!(rekey.next_held(|_| unsure), None);
        let first = rekey.next_held(|_| None).unwrap();
        assert_eq!(first["seq"], 4);
        rekey.not_now(first);
        assert_eq!(rekey.next_held(|_| None).unwrap()["seq"], 4);
        assert_eq!(rekey.next_held(|_| None).unwrap()["seq"], 5);
        assert_eq!(rekey.next_held(|_| None), None);
    }
}
