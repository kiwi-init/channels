use super::book::{Copied, Out};
use super::proof;
use crate::Shared;
use crate::agent::Ctl;
use crate::session::relay_api::Refusal;
use crate::session::send::{Post, SendError};
use crate::session::state::Session;
use kiwi_core::member_record::RecordMember;
use kiwi_core::send::SendOptions;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

const REMEMBERED_MS: i64 = 55 * 60_000;
const TEND_EVERY: Duration = Duration::from_secs(5);
const TELL_EVERY: Duration = Duration::from_secs(30);
const FIRST_WAIT: Duration = Duration::from_secs(2);
const LONGEST_WAIT: Duration = Duration::from_secs(30);

pub(crate) enum Went {
    Published(i64),
    Refused(String),
    Unknown,
}

pub(crate) async fn tend(shared: Weak<Shared>) {
    loop {
        let Some(s) = shared.upgrade() else { return };
        if s.stopping() {
            return;
        }
        let busy = s.store.said_busy().unwrap_or_default();
        for seat in &busy {
            wake_again(&s, seat);
            publish_soon(&s, seat);
        }
        let idle = busy.is_empty();
        let ring = async {
            s.said.bell.notified().await;
        };
        if idle {
            tokio::select! {
                () = ring => {}
                () = tokio::time::sleep(LONGEST_WAIT) => {}
            }
        } else {
            tokio::select! {
                () = ring => {}
                () = tokio::time::sleep(TEND_EVERY) => {}
            }
        }
    }
}

fn wake_again(shared: &Arc<Shared>, seat: &(String, String)) {
    let (channel, agent) = (seat.0.as_str(), seat.1.as_str());
    let open = shared
        .store
        .said_in(channel, agent, &["waiting", "lost"])
        .unwrap_or_default();
    if open.is_empty() || shared.plugins.harness.is_live(channel, agent) {
        return;
    }
    let handle = shared
        .agent(channel, agent)
        .filter(|h| h.spec.harness != "none");
    let Some(h) = handle else {
        let why = format!("Kiwi doesn't run {agent} on this computer any more");
        let _ = shared
            .store
            .said_move(channel, agent, &["waiting", "lost"], "failed", Some(&why));
        return;
    };
    let mut told = shared.said.told.lock().unwrap();
    if told.get(seat).is_some_and(|at| at.elapsed() < TELL_EVERY) {
        return;
    }
    told.insert(seat.clone(), Instant::now());
    h.tell(Ctl::Said);
}

fn publish_soon(shared: &Arc<Shared>, seat: &(String, String)) {
    if !shared.said.publishing.lock().unwrap().insert(seat.clone()) {
        return;
    }
    let (weak, seat) = (Arc::downgrade(shared), seat.clone());
    tokio::spawn(async move {
        let mut wait = FIRST_WAIT;
        loop {
            let Some(shared) = weak.upgrade() else { return };
            if shared.stopping() {
                return;
            }
            let next = shared.store.said_next_out(&seat.0, &seat.1);
            let Ok(Some(out)) = next else {
                shared.said.publishing.lock().unwrap().remove(&seat);
                return;
            };
            match put(&shared, &seat.0, &seat.1, &out).await {
                Ok(went) => {
                    let (state, seq, why) = match &went {
                        Went::Published(seq) => ("published", Some(*seq), None),
                        Went::Refused(why) => ("refused", None, Some(why.as_str())),
                        Went::Unknown => (
                            "unknown",
                            None,
                            Some(
                                "the relay never confirmed it, and Kiwi can't tell whether it arrived",
                            ),
                        ),
                    };
                    if shared.store.said_copied(&out, state, seq, why).is_ok() {
                        wait = FIRST_WAIT;
                        continue;
                    }
                }
                Err(why) => crate::log(format!(
                    "{} in {}: a copy waits for the channel: {why}",
                    seat.1, seat.0
                )),
            }
            drop(shared);
            tokio::time::sleep(wait).await;
            wait = (wait * 2).min(LONGEST_WAIT);
        }
    });
}

fn final_no(e: &SendError) -> Option<String> {
    match e {
        SendError::Rejected(why) => Some(why.clone()),
        SendError::Refused(Refusal::Gone(_)) => Some(e.text()),
        SendError::Refused(Refusal::Relay(r))
            if (400..500).contains(&r.status) && ![401, 408, 409, 425, 429].contains(&r.status) =>
        {
            Some(e.text())
        }
        SendError::Refused(_) => None,
    }
}

fn went(sent: Result<i64, SendError>) -> Result<Went, String> {
    match sent {
        Ok(seq) => Ok(Went::Published(seq)),
        Err(e) => final_no(&e).map(Went::Refused).ok_or_else(|| e.text()),
    }
}

fn lost_track(s: &Session, copy: &Copied, now: i64) -> bool {
    let (Some(head), Some(at)) = (copy.tried_head, copy.tried_at) else {
        return false;
    };
    now - at > REMEMBERED_MS && !s.holds_all_since(head)
}

pub(crate) async fn put(
    shared: &Arc<Shared>,
    channel: &str,
    agent: &str,
    out: &Out,
) -> Result<Went, String> {
    let store = &shared.store;
    let seat = shared
        .session(channel, agent)
        .ok_or("this computer has no seat there")?;
    let mut s = seat.lock().await;
    s.look_again();
    let now = crate::store::now_ms();
    let view = s.state(store, now).await.map_err(|e| e.text())?;
    let (id, by, copy) = match out {
        Out::Said(m) => (m.id.as_str(), m.by.clone(), &m.copy),
        Out::Reply(r, _) => (r.id.as_str(), s.access.id.pk.clone(), &r.copy),
    };
    let there = view
        .messages
        .iter()
        .find(|m| m.id == id && m.sig_ok && m.pk.as_deref() == Some(by.as_str()));
    if let Some(m) = there {
        return Ok(match s.refusal(&view, m.seq) {
            Some(why) => Went::Refused(why),
            None => Went::Published(m.seq),
        });
    }
    if lost_track(&s, copy, now) {
        return Ok(Went::Unknown);
    }
    let again = copy.tried_at.is_some_and(|at| now - at <= REMEMBERED_MS);
    let went = match out {
        Out::Said(m) => {
            let roster: Vec<RecordMember> = store
                .roster_kept(&m.room)
                .ok()
                .flatten()
                .unwrap_or_default();
            if let Err(no) = proof::may_speak(&view.state, &roster, &s.access.owner_pk, &m.by) {
                return Ok(Went::Refused(no.why));
            }
            for (blob, data) in store.said_images(m.n).map_err(|e| e.to_string())? {
                if let Err(e) = s.blob(&blob, Some(&data)).await {
                    return went(Err(SendError::Refused(e)));
                }
            }
            if !again {
                store
                    .said_tried(out, view.state.head)
                    .map_err(|e| e.to_string())?;
            }
            let payload = m.payload.as_object().cloned().unwrap_or_default();
            let post = Post {
                cid: Some(m.id.clone()),
                ..Default::default()
            };
            went(s.send_signed(store, payload, &post).await)?
        }
        Out::Reply(r, answered) => {
            let re: Vec<i64> = answered.iter().filter_map(|m| m.copy.seq).collect();
            let mut to: Vec<String> = Vec::new();
            for m in answered {
                let by = (m.by != s.access.id.pk).then_some(&m.by);
                let seat = view.state.members.values().find(|x| Some(&x.pk) == by);
                if let Some(name) = seat.map(|x| x.name.clone()).filter(|n| !to.contains(n)) {
                    to.push(name);
                }
            }
            if !again {
                store
                    .said_tried(out, view.state.head)
                    .map_err(|e| e.to_string())?;
            }
            let opts = SendOptions {
                re: Some(re).filter(|r| !r.is_empty()),
                to: Some(to).filter(|t| !t.is_empty()),
                id: Some(r.id.clone()),
                cid: Some(r.id.clone()),
                ..Default::default()
            };
            went(s.post_msg(store, &r.body, opts).await)?
        }
    };
    let Went::Published(seq) = went else {
        return Ok(went);
    };
    s.look_again();
    Ok(match s.state(store, crate::store::now_ms()).await {
        Ok(view) => match s.refusal(&view, seq) {
            Some(why) => Went::Refused(why),
            None => Went::Published(seq),
        },
        Err(_) => Went::Published(seq),
    })
}
