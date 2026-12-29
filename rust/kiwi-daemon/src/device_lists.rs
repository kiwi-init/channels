use crate::Shared;
use crate::agent::AgentHandle;
use crate::pairing::{self, Taken};
use crate::session::history::{self, Access, Opened};
use crate::store::Store;
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::broadcast::error::RecvError;
use tokio::time::Instant;

const RETRY: Duration = Duration::from_secs(30);
const SAVE_EVERY_MS: i64 = 60_000;

#[derive(Default)]
pub(crate) struct Mark {
    seq: i64,
    saved: i64,
    saved_at: i64,
    loaded: bool,
}

type RoomMark = Arc<tokio::sync::Mutex<Mark>>;

#[derive(Default)]
pub(crate) struct Marks(Mutex<HashMap<String, RoomMark>>);

impl Marks {
    fn of(&self, room: &str) -> RoomMark {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(room.to_string())
            .or_default()
            .clone()
    }
}

impl Mark {
    fn load(&mut self, store: &Store, room: &str) {
        if self.loaded {
            return;
        }
        self.loaded = true;
        self.seq = store
            .meta(&meta_key(room))
            .ok()
            .flatten()
            .and_then(|t| t.parse().ok())
            .unwrap_or(0);
        self.saved = self.seq;
    }

    fn save(&mut self, store: &Store, room: &str, now: i64) {
        if self.seq > self.saved
            && store
                .set_meta(&meta_key(room), &self.seq.to_string())
                .is_ok()
        {
            self.saved = self.seq;
            self.saved_at = now;
        }
    }

    fn pass(&mut self, seq: i64, store: &Store, room: &str, now: i64) {
        self.seq = self.seq.max(seq);
        if now - self.saved_at >= SAVE_EVERY_MS {
            self.save(store, room, now);
        }
    }
}

fn meta_key(room: &str) -> String {
    format!("device-lists:{room}")
}

fn op_of(m: &Value) -> Option<&str> {
    if m.get("kind").and_then(Value::as_str) != Some("event") {
        return None;
    }
    m.get("ev")?.get("op")?.as_str()
}

fn seq_of(m: &Value) -> i64 {
    m.get("seq").and_then(Value::as_i64).unwrap_or(0)
}

fn lists_in(opened: Vec<Opened>) -> Vec<Vec<Value>> {
    opened
        .into_iter()
        .filter(|o| o.sig_ok && op_of(&o.payload) == Some("devices"))
        .flat_map(|o| {
            let given = |k: &str| o.payload.get("ev")?.get(k)?.as_array().cloned();
            let branches = given("branches").unwrap_or_default();
            given("links")
                .into_iter()
                .chain(branches.into_iter().filter_map(|b| match b {
                    Value::Array(links) => Some(links),
                    _ => None,
                }))
                .collect::<Vec<_>>()
        })
        .collect()
}

async fn take(home: PathBuf, lists: Vec<Vec<Value>>) -> Result<(), String> {
    if lists.is_empty() {
        return Ok(());
    }
    crate::codex_queue::on_blocking_pool(move || {
        lists.iter().try_for_each(|links| {
            match pairing::take_device_list(&home, links, crate::store::now_ms())? {
                Taken::Longer => crate::log("this computer's device list: took a newer one"),
                Taken::Revoked => {
                    crate::log("this computer was removed from its person's devices")
                }
                Taken::Split => crate::log(
                    "this computer got a device list that does not continue the one it has, and kept its own",
                ),
                Taken::Heard => crate::log(
                    "this computer's device list: took a removal from a list that does not continue its own",
                ),
                Taken::Nothing => {}
            }
            Ok(())
        })
    })
    .await?
}

#[derive(Debug, PartialEq, Eq)]
enum Caught {
    Up,
    NotPaired,
}

async fn catch_up(
    home: &std::path::Path,
    store: &Store,
    room: &str,
    mark: &mut Mark,
    access: &mut Access,
) -> Result<Caught, String> {
    let at = home.to_owned();
    if !crate::codex_queue::on_blocking_pool(move || pairing::trusts_a_person(&at)).await? {
        return Ok(Caught::NotPaired);
    }
    mark.load(store, room);
    loop {
        let (page, last) = history::chunk(access, mark.seq, crate::store::now_ms())
            .await
            .map_err(|e| format!("{e:?}"))?;
        if last <= mark.seq {
            mark.save(store, room, crate::store::now_ms());
            return Ok(Caught::Up);
        }
        let head = page.head;
        take(home.to_owned(), lists_in(page.opened)).await?;
        mark.seq = last;
        mark.save(store, room, crate::store::now_ms());
        if last >= head {
            return Ok(Caught::Up);
        }
    }
}

pub(crate) async fn run(shared: Weak<Shared>, alias: String, h: AgentHandle) {
    let mut docs = h.docs.subscribe();
    let mut feed = h.feed.subscribe();
    let mut done = h.done.clone();
    let Some(room) = h.spec.seat.as_ref().map(|s| s.room.clone()) else {
        return;
    };
    let agent = h.spec.agent.clone();
    let mark = match shared.upgrade() {
        Some(s) => s.device_marks.of(&room),
        None => return,
    };
    let mut behind = true;
    let mut due = (h.state.lock().map(|s| s.link).unwrap_or_default() == "open").then(Instant::now);
    loop {
        let look = async {
            match due {
                Some(at) => tokio::time::sleep_until(at).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = done.changed() => break,
            got = docs.recv() => match got {
                Ok(f) if f.get("t").and_then(Value::as_str) == Some("open") => {
                    if behind {
                        due = Some(Instant::now());
                    }
                }
                Ok(_) | Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => break,
            },
            got = feed.recv() => match got {
                Ok(m) => {
                    let Some(s) = shared.upgrade() else { break };
                    let mut held = mark.lock().await;
                    if op_of(&m) == Some("devices") {
                        if behind || seq_of(&m) > held.seq {
                            behind = true;
                            due = Some(Instant::now());
                        }
                    } else if !behind {
                        held.pass(seq_of(&m), &s.store, &room, crate::store::now_ms());
                    }
                }
                Err(RecvError::Lagged(_)) => {
                    behind = true;
                    due = Some(Instant::now());
                }
                Err(RecvError::Closed) => break,
            },
            _ = look => {
                due = None;
                let Some(s) = shared.upgrade() else { break };
                let (home, store) = (s.home.clone(), s.store.clone());
                let access = s.access(&alias, &agent);
                drop(s);
                let Some(mut access) = access else { continue };
                let mut held = mark.lock().await;
                match catch_up(&home, &store, &room, &mut held, &mut access).await {
                    Ok(Caught::Up) => behind = false,
                    Ok(Caught::NotPaired) => {}
                    Err(e) => {
                        crate::log(format!("{agent} in {alias}: couldn't read device lists: {e}"));
                        due = Some(Instant::now() + RETRY);
                    }
                }
            }
        }
    }
    if let Some(s) = shared.upgrade() {
        mark.lock()
            .await
            .save(&s.store, &room, crate::store::now_ms());
    }
}

#[cfg(test)]
#[path = "device_lists_tests.rs"]
mod tests;
