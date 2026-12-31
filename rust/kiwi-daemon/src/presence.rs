//! Who is here: src/agent/listen.ts `who` for a seat this daemon hosts. A hosted seat's
//! socket hears every member's beacons all along (agent.rs keeps them), so once it has
//! been open for a beacon period the answer is what it heard; before that it asks the
//! room (a presence query) and listens until the answers settle.

use crate::agent::{AgentHandle, Ctl, beacon_ms};
use crate::{Failure, Shared};
use kiwi_core::format::Online;
use kiwi_core::presence::{BEACON_SLACK_MS, kept, signed};
use kiwi_core::serde_util::OMap;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::time::Duration;

/// How long `who` asks the room before it answers with what it heard (waitMs).
pub const PROBE_WAIT: Duration = Duration::from_millis(1_500);
/// Answers stop once none came for this long.
const QUIET: Duration = Duration::from_millis(400);

/// Each member who is here (by name), as their last signed beacon says, with this seat
/// itself added as the daemon sees it.
pub async fn who(
    shared: &Shared,
    channel: &str,
    agent: &str,
    wait: Duration,
) -> Result<BTreeMap<String, Value>, Failure> {
    // A seat this daemon doesn't host has no socket of its own to hear beacons on: answer
    // with no beacons heard and no self entry, the way listen.ts does when it has no daemon
    // seat to add (instead of failing the whole status).
    let own = shared.agent(channel, agent);
    let h = own.clone().or_else(|| shared.open_seat_in(channel));
    let session = shared.session(channel, agent).ok_or_else(|| Failure {
        error: format!("no key for {agent} in {channel} on this computer"),
        fix: None,
        exit: None,
    })?;
    let roster: Vec<(String, String, bool)> = session
        .lock()
        .await
        .members(&shared.store, false)
        .await
        .map_err(|e| Failure {
            error: e.text(),
            fix: None,
            exit: None,
        })?
        .into_iter()
        .map(|m| (m.name, m.pk, m.active))
        .collect();
    let now = crate::store::now_ms();
    let mut found = BTreeMap::new();
    let Some(h) = h else {
        return Ok(found);
    };
    let settled = h
        .state
        .lock()
        .unwrap()
        .opened_at
        .is_some_and(|at| now - at >= beacon_ms() + BEACON_SLACK_MS);
    if !settled {
        probe(&h, wait).await;
    }
    let since = now - (2 * beacon_ms() + BEACON_SLACK_MS);
    for (p, at) in h.heard.lock().unwrap().values() {
        if *at >= since
            && signed(p, agent, &roster)
            && let Some(from) = p.get("from").and_then(Value::as_str)
        {
            found.insert(from.to_string(), kept(p));
        }
    }
    if let Some(own) = own {
        found.insert(agent.to_string(), mine(&own));
    }
    Ok(found)
}

/// `who`, read as status reads it.
pub async fn online(
    shared: &Shared,
    channel: &str,
    agent: &str,
) -> Result<OMap<String, Online>, Failure> {
    Ok(who(shared, channel, agent, PROBE_WAIT)
        .await?
        .into_iter()
        .filter_map(|(name, v)| serde_json::from_value::<Online>(v).ok().map(|o| (name, o)))
        .collect())
}

/// Ask the room and listen until answers stop for QUIET, or `wait` runs out.
async fn probe(h: &AgentHandle, wait: Duration) {
    if h.state.lock().unwrap().link != "open" {
        return;
    }
    let mut news = h.presence.subscribe();
    h.tell(Ctl::Probe);
    let end = tokio::time::Instant::now() + wait;
    let mut quiet_at: Option<tokio::time::Instant> = None;
    loop {
        let until = quiet_at.map_or(end, |q| q.min(end));
        match tokio::time::timeout_at(until, news.recv()).await {
            Ok(Ok(())) | Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => {
                quiet_at = Some(tokio::time::Instant::now() + QUIET);
            }
            Ok(Err(_)) | Err(_) => return,
        }
    }
}

/// listen.ts withMine: this seat as its daemon sees it.
fn mine(h: &AgentHandle) -> Value {
    let s = h.state.lock().unwrap();
    let mut p = json!({ "v": kiwi_proto::message::PROTOCOL_VERSION, "type": "presence", "from": h.spec.agent,
                        "client": "daemon", "ts": crate::store::now_ms() });
    if let Some(a) = kiwi_core::presence::clean_activity(s.activity.as_ref()) {
        p["activity"] = a;
    }
    if let Some(r) = s.reach {
        p["reach"] = json!(r);
    }
    if let Some(at) = s.read_at {
        p["readAt"] = json!(at);
    }
    if let Some(via) = s.wake {
        p["wake"] = json!(via);
    }
    if let Some(u) = kiwi_core::presence::read_unarmed(s.unarmed.as_ref()) {
        p["unarmed"] = u;
    }
    if let Some(u) = kiwi_core::presence::read_unarmed(s.untaken.as_ref()) {
        p["untaken"] = u;
    }
    p
}
