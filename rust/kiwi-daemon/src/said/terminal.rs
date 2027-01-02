//! Scheduled tasks for an orchestrator that a person started in a terminal. Kiwi doesn't run
//! that session, so a claimed run's words wait (state `due`) until one of its hooks takes them.

use super::book::Said;
use super::scheduled::{run_of, still_sets};
use crate::Shared;
use crate::agent::AgentHandle;
use crate::session::state::Session;
use crate::store::Store;
use kiwi_core::js;
use kiwi_core::schedules::LATE_MS;
use kiwi_core::state::ChannelState;
use kiwi_core::state::people::is_person;
use std::collections::HashSet;

const LEAST_SHOWN: i64 = 200;

/// The seats a harness's listening hook waits for now: what comes for them wakes the session.
pub(super) fn listened(shared: &Shared) -> HashSet<(String, String)> {
    let held = shared.held.lock().unwrap();
    let hooks = held.iter().filter(|(_, l)| l["kind"] == "hook");
    hooks
        .filter_map(|(_, l)| crate::session::resolve::listening_seat(l))
        .collect()
}

fn due_of(s: &Said) -> i64 {
    s.payload["due"].as_i64().unwrap_or(s.at)
}

/// When the first of `words` is too old to be handed over.
pub(super) fn ends(words: &[Said]) -> i64 {
    let ends = words.iter().map(|s| due_of(s) + LATE_MS + 1);
    ends.min().unwrap_or(i64::MAX)
}

/// The words a session of this seat may take now: it leads the channel, whoever set the task is
/// still there, and the run isn't too old.
pub(crate) fn ready(store: &Store, s: &Session, state: &ChannelState, now: i64) -> Vec<Said> {
    if state.lead.as_deref() != Some(s.me()) {
        return Vec::new();
    }
    let kept = store.words_due(&s.access.room, s.me()).unwrap_or_default();
    kept.into_iter()
        .filter(|w| now - due_of(w) <= LATE_MS && still_sets(state, &w.by).is_ok())
        .collect()
}

/// The words that fit in `max`, and which they are.
#[derive(Default)]
pub(crate) struct Fits {
    pub text: String,
    pub taken: Vec<i64>,
}

impl Fits {
    /// What is left of `max` for the lines under these.
    pub fn room_under(&self, max: i64) -> i64 {
        match self.text.is_empty() {
            true => max,
            false => max - js::len(&self.text) as i64 - 1,
        }
    }

    pub fn above(&self, text: &str) -> String {
        let parts = [self.text.as_str(), text];
        let parts: Vec<&str> = parts.into_iter().filter(|p| !p.is_empty()).collect();
        parts.join("\n")
    }

    pub fn took(&self, store: &Store) {
        for n in &self.taken {
            let _ = store.said_set(*n, "due", "answered", None);
        }
    }
}

pub(crate) fn fit(words: &[Said], mc: &str, max: i64) -> Fits {
    let mut out = Fits::default();
    for s in words {
        let body = s.payload["body"].as_str().unwrap_or_default();
        let answer = format!(
            "Kiwi doesn't see what you answer in this terminal: post the result in the channel with `{mc} send`."
        );
        let whole = format!("{body}\n{answer}");
        let room = out.room_under(max);
        if js::len(&whole) as i64 <= room {
            out.text = out.above(&whole);
            out.taken.push(s.n);
            continue;
        }
        let name = run_of(&s.id).map_or("", |(name, _)| name);
        let cut = format!("… (cut here: `{mc} schedule {name}` shows all of it)\n{answer}");
        let left = room - js::len(&cut) as i64;
        if out.taken.is_empty() && left >= LEAST_SHOWN {
            out.text = format!("{}{cut}", js::slice_to(body, left as usize));
            out.taken.push(s.n);
        }
        break;
    }
    out
}

/// Words nobody took within the hours a run may be late are dropped, and the channel hears it:
/// somebody set that task and waits for it. They are read again once the seat is held, as a hook
/// may have taken them meanwhile.
pub(super) async fn drop_late(
    shared: &Shared,
    h: &AgentHandle,
    words: &[Said],
    now: i64,
) -> Result<(), String> {
    let is_late = |s: &Said| now - due_of(s) > LATE_MS;
    if !words.iter().any(is_late) {
        return Ok(());
    }
    let (channel, agent) = (h.spec.channel.as_str(), h.spec.agent.as_str());
    let Some(seat) = shared.session(channel, agent) else {
        return Ok(());
    };
    let mut seat = seat.lock().await;
    let state = super::scheduled::look(shared, &mut seat).await?.state;
    let kept = shared.store.words_due(&seat.access.room, agent);
    let kept = kept.map_err(|e| e.to_string())?;
    for s in kept.iter().filter(|s| is_late(s)) {
        let (name, run) = run_of(&s.id).unwrap_or_default();
        let why = still_sets(&state, &s.by).err().unwrap_or_else(|| {
            format!("no session of {agent} that leads this channel took it within 6 hours")
        });
        let text = format!("**Scheduled task \"{name}\" wasn't done** (run {run}): {why}.");
        let mut members = state.members.values();
        let setter = members.find(|m| m.pk == s.by && m.active && is_person(m));
        let opts = kiwi_core::send::SendOptions {
            to: setter.map(|m| vec![m.name.clone()]),
            ..Default::default()
        };
        let sent = seat.post_msg(&shared.store, &text, opts).await;
        sent.map_err(|e| format!("couldn't say that {name} wasn't done: {}", e.text()))?;
        let dropped = shared.store.said_set(s.n, "due", "failed", Some(&why));
        dropped.map_err(|e| e.to_string())?;
    }
    Ok(())
}
