//! Scheduled tasks: when one is due, the computer that runs the orchestrator claims the run in
//! the channel (`schedule-ran.NAME`) and gives its words to the orchestrator as it gives a
//! person's. The words are on disk before the claim is sent and count only once it is there.
//! An orchestrator started in a terminal is given them by its hooks (`terminal.rs`).

use super::book::{Said, Scheduled};
use super::terminal;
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
use kiwi_core::state::people::is_person;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

const LOOKS: usize = 5;
const OFF_CLOCK: &str = "this computer's clock and the relay's differ by more than 10 s, so the relay takes no claim: set the clock (kiwi doctor shows the difference)";

/// What a channel was like at the last look. Until it moves or the next time comes there is
/// nothing to do, and the orchestrator's session may rest.
#[derive(Clone, PartialEq)]
pub(crate) struct Look {
    heard: Option<Probe>,
    here: Vec<(String, bool)>,
    next: i64,
    pub(super) failed: Option<String>,
}

/// An agent here, and whether it can be given words now: Kiwi runs it, or a session of it
/// listens. Nothing is claimed for one that can't.
struct Here {
    h: AgentHandle,
    hears: bool,
}

/// Runs what is due at `now` in every channel whose orchestrator Kiwi runs here, or has a
/// session in a terminal that listens.
pub(crate) async fn run_due(shared: &Arc<Shared>, now: i64) {
    let mut rooms: BTreeMap<String, Vec<Here>> = BTreeMap::new();
    let listened = terminal::listened(shared);
    let waiting = shared.store.scheduled_seats().unwrap_or_default();
    for (seat_here, h) in shared.agents.lock().unwrap().iter() {
        let hears = h.spec.headless || listened.contains(seat_here);
        if (hears || waiting.contains(seat_here))
            && let Some(seat) = &h.spec.seat
        {
            let h = h.clone();
            let room = rooms.entry(seat.room.clone()).or_default();
            room.push(Here { h, hears });
        }
    }
    let looks = |room: &str| shared.schedule_looks.lock().unwrap().get(room).cloned();
    for (room, hosted) in rooms {
        let before = looks(&room);
        let here = hosted.iter().map(|a| (a.h.spec.agent.clone(), a.hears));
        let here: Vec<(String, bool)> = here.collect();
        let heard = hosted.iter().find_map(|a| a.h.wire.heard());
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
            Ok((next, failed)) if failed.is_empty() => (next, None),
            Ok((_, failed)) => (now, Some(failed.join("; "))),
            Err(why) => (now, Some(why)),
        };
        if let Some(why) = &failed
            && before.and_then(|b| b.failed).as_ref() != Some(why)
        {
            let channel = &hosted[0].h.spec.channel;
            crate::log(format!(
                "{channel}: scheduled tasks couldn't all run, trying again: {why}"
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

/// Returns when the next one is due, and what couldn't be done now.
async fn run_in(
    shared: &Arc<Shared>,
    hosted: &[Here],
    now: i64,
) -> Result<(i64, Vec<String>), String> {
    let Some(any) = hosted.first() else {
        return Ok((i64::MAX, Vec::new()));
    };
    let Some((lead, mut next)) = lead_of(shared, &any.h, now).await? else {
        return Ok((i64::MAX, Vec::new()));
    };
    let mut done = Done::default();
    for Here { h, hears } in hosted {
        let (channel, agent) = (h.spec.channel.as_str(), h.spec.agent.as_str());
        let room = h.spec.seat.as_ref().map_or("", |seat| seat.room.as_str());
        let words = || shared.store.words_due(room, agent);
        let due = words().map_err(|e| e.to_string())?;
        if h.spec.headless {
            for s in &due {
                let run = shared.store.said_set(s.n, "due", "waiting", None);
                run.map_err(|e| e.to_string())?;
            }
        } else if let Err(why) = terminal::drop_late(shared, h, &due, now).await {
            done.failed.push(why);
        }
        let kept = shared
            .store
            .scheduled(channel, agent)
            .map_err(|e| e.to_string())?;
        if lead.as_deref() != Some(agent) && kept.is_empty() && due.is_empty() {
            continue;
        }
        let Some(seat) = shared.session(channel, agent) else {
            continue;
        };
        done.ready = h.spec.headless && !due.is_empty();
        let ran = run_as(shared, &mut *seat.lock().await, h, *hears, now, &mut done).await;
        done.failed.extend(ran.err());
        next = next.min(terminal::ends(&words().map_err(|e| e.to_string())?));
        if done.ready {
            h.tell(Ctl::Said);
            shared.said.ring();
        }
    }
    Ok((next, done.failed))
}

/// Whether words became ready for the orchestrator, and why others didn't.
#[derive(Default)]
struct Done {
    ready: bool,
    failed: Vec<String>,
}

async fn lead_of(
    shared: &Arc<Shared>,
    h: &AgentHandle,
    now: i64,
) -> Result<Option<(Option<String>, i64)>, String> {
    let Some(seat) = shared.session(&h.spec.channel, &h.spec.agent) else {
        return Ok(None);
    };
    let mut s = seat.lock().await;
    let state = look(shared, &mut s).await?.state;
    let all = schedules_of(&*peoples_facts(&state));
    let on = all.iter().filter(|x| !x.off);
    let next = on.filter_map(|x| next_run(&x.when, now)).map(|r| r.due);
    let next = next.min().unwrap_or(i64::MAX);
    Ok(Some((state.lead, next)))
}

pub(super) async fn look(shared: &Shared, s: &mut Session) -> Result<View, String> {
    s.look_again();
    s.state(&shared.store, crate::store::now_ms())
        .await
        .map_err(|e| e.text())
}

fn due_now(state: &ChannelState, agent: &str, now: i64) -> Vec<DueSchedule> {
    match state.lead.as_deref() == Some(agent) {
        true => due_schedules(&peoples_facts(state), now),
        false => Vec::new(),
    }
}

fn run_id(due: &DueSchedule) -> String {
    format!("schedule:{}@{}", due.schedule.name, due.run.id)
}

pub(super) fn run_of(id: &str) -> Option<(&str, &str)> {
    id.strip_prefix("schedule:")?.split_once('@')
}

fn claim_of(s: &Said) -> &str {
    s.payload["claim"].as_str().unwrap_or_default()
}

/// Whose claim a run has, for words kept here.
enum Claim {
    Ours,
    Theirs,
    Nobodys,
}

async fn claim_on(s: &mut Session, view: &View, kept: &Said) -> Result<Claim, String> {
    let claim = claim_of(kept);
    if claimed(s, view, claim) {
        return Ok(Claim::Ours);
    }
    let noted = run_of(&kept.id).and_then(|(name, run)| {
        let note = view.state.facts.0.get(&format!("{RAN_FACT}{name}"))?;
        (note.value == run).then_some((name, note.seq))
    });
    let Some((name, seq)) = noted else {
        return Ok(Claim::Nobodys);
    };
    let unread = |why: String| format!("{name} waits: who claimed its run can't be read: {why}");
    let said = s.message(seq, &view.messages, &view.state).await;
    let m = said
        .map_err(|e| unread(e.text()))?
        .ok_or_else(|| unread(format!("message #{seq} is missing")))?;
    let mine = m.sig_ok && m.pk.as_deref() == Some(s.access.id.pk.as_str());
    Ok(match mine && m.id == claim {
        true => Claim::Ours,
        false => Claim::Theirs,
    })
}

/// Goes through every run that is due. One that fails or was given before is passed over.
async fn run_as(
    shared: &Arc<Shared>,
    s: &mut Session,
    h: &AgentHandle,
    hears: bool,
    now: i64,
    done: &mut Done,
) -> Result<(), String> {
    let store = &shared.store;
    let (channel, agent) = (h.spec.channel.as_str(), h.spec.agent.as_str());
    let unsaved = |e: rusqlite::Error| e.to_string();
    let counts = |n: i64| match h.spec.headless {
        true => store.scheduled_counts(n).map(|()| true).map_err(unsaved),
        false => store.scheduled_waits(n).map(|()| false).map_err(unsaved),
    };
    let mut passed: HashSet<String> = HashSet::new();
    let mut moved = 0;
    loop {
        let view = look(shared, s).await?;
        let due = due_now(&view.state, agent, now);
        for kept in store.scheduled(channel, agent).map_err(unsaved)? {
            if passed.contains(&kept.id) {
                continue;
            }
            match claim_on(s, &view, &kept).await {
                Ok(Claim::Ours) => {
                    done.ready |= counts(kept.n)?;
                }
                Ok(Claim::Nobodys) if due.iter().any(|d| run_id(d) == kept.id) => {}
                Ok(Claim::Theirs | Claim::Nobodys) => {
                    store.scheduled_drop(kept.n).map_err(unsaved)?;
                }
                Err(why) => {
                    done.failed.push(why);
                    passed.insert(kept.id);
                }
            }
        }
        let mut open = due.into_iter().filter(|_| hears);
        let Some(due) = open.find(|d| !passed.contains(&run_id(d))) else {
            return Ok(());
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
                due: due.run.due,
            })
            .map_err(unsaved)?;
        if kept.state != "planned" {
            passed.insert(id);
            continue;
        }
        let claim = claim_of(&kept).to_owned();
        match send_claim(shared, s, &due, &claim, view.state.head).await {
            Ok(()) => {
                done.ready |= counts(kept.n)?;
                moved = 0;
                passed.insert(id);
            }
            Err(e) if tagged(&e, "MovedOn") && moved < LOOKS => moved += 1,
            Err(e) => {
                let why = match tagged(&e, "OffClock") {
                    true => OFF_CLOCK.to_owned(),
                    false => e.text(),
                };
                done.failed
                    .push(format!("{} waits: {why}", due.schedule.name));
                passed.insert(id);
                moved = 0;
            }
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

/// Whether the words of a claimed run may still go to the orchestrator. A person who set the
/// task must still be in the channel. What an orchestrator set is done also after it led.
pub(crate) fn still_sets(state: &ChannelState, by: &str) -> Result<(), String> {
    match state.members.values().find(|m| m.pk == by) {
        Some(m) if m.active || !is_person(m) => Ok(()),
        Some(m) => Err(format!(
            "{} set this task and isn't in the channel any more",
            m.name
        )),
        None => Err("whoever set this task isn't in the channel any more".into()),
    }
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
