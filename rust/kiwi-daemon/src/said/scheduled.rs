//! Scheduled tasks: when one is due, the computer that runs the orchestrator claims the run in
//! the channel (`schedule-ran.NAME`) and gives its words to the orchestrator as it gives a
//! person's. The words are on disk before the claim is sent and count only once it is there.

use super::book::{Said, Scheduled};
use crate::Shared;
use crate::agent::{AgentHandle, Ctl};
use crate::live::Probe;
use crate::session::lease::tagged;
use crate::session::send::{Post, SendError, event_payload, uuid};
use crate::session::state::{Session, View};
use kiwi_core::ChannelState;
use kiwi_core::brief::peoples_facts;
use kiwi_core::schedules::{
    DueSchedule, RAN_FACT, due_schedules, next_run, scheduled_text, schedules_of,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

const LOOKS: usize = 5;

/// What a channel was like at the last look. Until it moves or the next time comes there is
/// nothing to do, and the orchestrator's session may rest.
#[derive(Clone, PartialEq)]
pub(crate) struct Look {
    heard: Option<Probe>,
    here: Vec<String>,
    next: i64,
    failed: Option<String>,
}

/// Runs what is due at `now` in every channel whose orchestrator Kiwi runs here.
pub(crate) async fn run_due(shared: &Arc<Shared>, now: i64) {
    let mut rooms: BTreeMap<String, Vec<AgentHandle>> = BTreeMap::new();
    for h in shared.agents.lock().unwrap().values() {
        if h.spec.headless
            && let Some(seat) = &h.spec.seat
        {
            rooms.entry(seat.room.clone()).or_default().push(h.clone());
        }
    }
    let looks = |room: &str| shared.schedule_looks.lock().unwrap().get(room).cloned();
    for (room, hosted) in rooms {
        let before = looks(&room);
        let here: Vec<String> = hosted.iter().map(|h| h.spec.agent.clone()).collect();
        let heard = hosted.iter().find_map(|h| h.wire.heard());
        let quiet = before.as_ref().is_some_and(|b| {
            b.failed.is_none()
                && now < b.next
                && b.here == here
                && (heard.is_none() || b.heard == heard)
        });
        if quiet {
            continue;
        }
        let (next, failed) = match run_in(shared, &hosted, now).await {
            Ok(next) => (next, None),
            Err(why) => (now, Some(why)),
        };
        if let Some(why) = &failed
            && before.and_then(|b| b.failed).as_ref() != Some(why)
        {
            let channel = &hosted[0].spec.channel;
            crate::log(format!(
                "{channel}: couldn't look for scheduled tasks: {why}"
            ));
        }
        let look = Look {
            heard,
            here,
            next,
            failed,
        };
        shared.schedule_looks.lock().unwrap().insert(room, look);
    }
}

/// Returns when the next one is due.
async fn run_in(shared: &Arc<Shared>, hosted: &[AgentHandle], now: i64) -> Result<i64, String> {
    let Some(any) = hosted.first() else {
        return Ok(i64::MAX);
    };
    let Some((lead, next)) = lead_of(shared, any, now).await? else {
        return Ok(i64::MAX);
    };
    for h in hosted {
        let (channel, agent) = (h.spec.channel.as_str(), h.spec.agent.as_str());
        let kept = shared
            .store
            .scheduled(channel, agent)
            .map_err(|e| e.to_string())?;
        if agent != lead && kept.is_empty() {
            continue;
        }
        let Some(seat) = shared.session(channel, agent) else {
            continue;
        };
        if run_as(shared, &mut *seat.lock().await, h, now).await? {
            h.tell(Ctl::Said);
            shared.said.ring();
        }
    }
    Ok(next)
}

async fn lead_of(
    shared: &Arc<Shared>,
    h: &AgentHandle,
    now: i64,
) -> Result<Option<(String, i64)>, String> {
    let Some(seat) = shared.session(&h.spec.channel, &h.spec.agent) else {
        return Ok(None);
    };
    let mut s = seat.lock().await;
    let state = look(shared, &mut s).await?.state;
    let all = schedules_of(&*peoples_facts(&state));
    let on = all.iter().filter(|x| !x.off);
    let next = on.filter_map(|x| next_run(&x.when, now)).map(|r| r.due);
    let next = next.min().unwrap_or(i64::MAX);
    Ok(state.lead.map(|lead| (lead, next)))
}

async fn look(shared: &Shared, s: &mut Session) -> Result<View, String> {
    s.look_again();
    s.state(&shared.store, crate::store::now_ms())
        .await
        .map_err(|e| e.text())
}

fn due_now(state: &ChannelState, agent: &str, now: i64) -> Option<DueSchedule> {
    (state.lead.as_deref() == Some(agent))
        .then(|| due_schedules(&peoples_facts(state), now).into_iter().next())
        .flatten()
}

fn run_id(due: &DueSchedule) -> String {
    format!("schedule:{}@{}", due.schedule.name, due.run.id)
}

fn claim_of(s: &Said) -> &str {
    s.payload["claim"].as_str().unwrap_or_default()
}

/// Whether words became ready for the orchestrator.
async fn run_as(
    shared: &Arc<Shared>,
    s: &mut Session,
    h: &AgentHandle,
    now: i64,
) -> Result<bool, String> {
    let store = &shared.store;
    let (channel, agent) = (h.spec.channel.as_str(), h.spec.agent.as_str());
    let unsaved = |e: rusqlite::Error| e.to_string();
    let mut ready = false;
    let mut moved = 0;
    loop {
        let view = look(shared, s).await?;
        let due = due_now(&view.state, agent, now);
        for kept in store.scheduled(channel, agent).map_err(unsaved)? {
            if claimed(s, &view, claim_of(&kept)) {
                store.scheduled_counts(kept.n).map_err(unsaved)?;
                ready = true;
            } else if due.as_ref().map(run_id).as_deref() != Some(kept.id.as_str()) {
                store.scheduled_drop(kept.n).map_err(unsaved)?;
            }
        }
        let Some(due) = due else {
            return Ok(ready);
        };
        let by = setter_of(&view.state, &due);
        let id = run_id(&due);
        let words = scheduled_text(&due.schedule, &due.run, "kiwi");
        let kept = store
            .scheduled_keep(&Scheduled {
                room: &s.access.room,
                by: &by,
                channel,
                agent,
                id: &id,
                claim: &uuid(),
                words: &words,
            })
            .map_err(unsaved)?;
        if kept.state != "planned" {
            return Ok(ready);
        }
        let claim = claim_of(&kept).to_owned();
        match send_claim(shared, s, &due, &claim, view.state.head).await {
            Ok(()) => {
                store.scheduled_counts(kept.n).map_err(unsaved)?;
                (ready, moved) = (true, 0);
            }
            Err(e) if tagged(&e, "MovedOn") && moved < LOOKS => moved += 1,
            Err(e) => return Err(format!("{} waits: {}", due.schedule.name, e.text())),
        }
    }
}

fn setter_of(state: &ChannelState, due: &DueSchedule) -> String {
    let key = format!(
        "{}{}",
        kiwi_core::schedules::SCHEDULE_FACT,
        due.schedule.name
    );
    let by = state.facts.0.get(&key).map(|f| f.by.as_str());
    let seat = by.and_then(|by| state.members.get(by));
    seat.map(|m| m.pk.clone()).unwrap_or_default()
}

fn claimed(s: &Session, view: &View, claim: &str) -> bool {
    let mine = s.access.id.pk.as_str();
    view.messages
        .iter()
        .find(|m| m.id == claim && m.sig_ok && m.pk.as_deref() == Some(mine))
        .is_some_and(|m| s.refusal(view, m.seq).is_none())
}

async fn send_claim(
    shared: &Shared,
    s: &mut Session,
    due: &DueSchedule,
    claim: &str,
    head: i64,
) -> Result<(), SendError> {
    let at = crate::store::now_ms();
    let key = format!("{RAN_FACT}{}", due.schedule.name);
    let ev = json!({ "op": "fact.set", "key": key, "value": due.run.id });
    let body = format!("{key} = {}", due.run.id);
    let mut payload = event_payload(s.me(), ev, &body, &[], None, at);
    payload.insert("id".into(), Value::from(claim));
    let post = Post {
        after: Some((head, at)),
        cid: Some(claim.to_owned()),
        ..Post::default()
    };
    let seq = s.send(&shared.store, payload, &post).await?;
    s.look_again();
    s.confirm(&shared.store, seq).await.map(|_| ())
}
