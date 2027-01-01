//! Named locks (leases) from src/agent/messaging.ts: take or renew one (`lease`), and let
//! go of it (`unlease`). A renewal is sent only on the head it was judged at, so it can't
//! land after the hold ran out; the relay refuses one the channel moved past, and it is
//! judged again, up to five times.
//!
//! Not ported: the read retries while the relay limits history reads, and the look back
//! at the leases when the first read started (`ranOutWhileReading`).

use super::relay_api::Refusal;
use super::send::{Post, SendError};
use super::state::Session;
use crate::store::{Store, now_ms};
use kiwi_core::state::ChannelState;
use kiwi_core::state::leases::{next_in, place_in};
use kiwi_core::state::people::is_person;
use kiwi_core::state::types::Lease;
use kiwi_core::wire::TaskState;
use serde_json::json;

const MAX_LEASE_SECONDS: f64 = kiwi_proto::message::MAX_LEASE_SECONDS as f64;
pub(crate) const AFTER_SKEW_MS: i64 = kiwi_proto::wire::AFTER_SKEW_MS as i64;
const RENEW_RACES: usize = 5;

/// Which task a new lease waits on (`--task`): a named one, or the one this seat is doing.
#[derive(Clone, Copy, Debug)]
pub enum Blocks {
    Task(i64),
    Own,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Left {
    Out,
    Mine(Lease),
    Stays { holder: String },
}

fn rejected(s: String) -> SendError {
    SendError::Rejected(s)
}

/// `clockTime`: the local time of day, `HH:MM:SS`.
fn clock_time(at: i64) -> String {
    jiff::Timestamp::from_millisecond(at)
        .map(|t| {
            t.to_zoned(jiff::tz::TimeZone::system())
                .strftime("%H:%M:%S")
                .to_string()
        })
        .unwrap_or_default()
}

fn too_late(name: &str, until: i64) -> SendError {
    rejected(format!(
        "your hold on {name} ends at {}, and with less than {}s left a renewal could land after it, so none was sent (kiwi lock {name} asks again)",
        clock_time(until),
        AFTER_SKEW_MS / 1000
    ))
}

fn ended_first(name: &str) -> SendError {
    rejected(format!(
        "your hold on {name} ended before it could be renewed, so none was sent (kiwi lock {name} asks again)"
    ))
}

fn kept_moving(name: &str) -> SendError {
    rejected(format!(
        "the channel kept moving while {name} was being renewed, so no renewal was stored (kiwi lock {name} tries again)"
    ))
}

fn off_clock() -> SendError {
    rejected(format!(
        "the relay's clock and this computer's differ by more than {}s, so no renewal was stored: kiwi doctor shows the difference",
        AFTER_SKEW_MS / 1000
    ))
}

pub(crate) fn tagged(e: &SendError, tag: &str) -> bool {
    matches!(e, SendError::Refused(Refusal::Relay(r)) if r.tag == tag)
}

fn lease_name_ok(name: &str) -> bool {
    kiwi_proto::message::lease_name_ok(name)
}

impl Session {
    async fn now_state(&mut self, store: &Store) -> Result<ChannelState, SendError> {
        Ok(self.state(store, now_ms()).await?.state)
    }

    /// messaging.ts lease: take `name` for `ttl_sec` seconds, or renew it while this seat
    /// holds it. Returns the lease as folded.
    pub async fn lease(
        &mut self,
        store: &Store,
        name: &str,
        ttl_sec: f64,
        note: Option<&str>,
        blocks: Option<Blocks>,
    ) -> Result<Lease, SendError> {
        if !lease_name_ok(name) {
            return Err(rejected(
                "a lease is named in lowercase letters, digits and . _ / -, up to 64 characters: kiwi lock build".into(),
            ));
        }
        if !(60.0..=MAX_LEASE_SECONDS).contains(&ttl_sec) {
            return Err(rejected(format!(
                "a lease lasts from a minute to {}h",
                MAX_LEASE_SECONDS as i64 / 3600
            )));
        }
        let ttl = ttl_sec.round() as i64;
        let me = self.me().to_string();
        let state = self.now_state(store).await?;
        let held = state
            .leases
            .get(name)
            .filter(|l| l.holder.as_deref() == Some(me.as_str()) && l.until > now_ms())
            .cloned();
        let Some(held) = held else {
            let task = match blocks {
                None => None,
                Some(b) => lock_task(&state, &me, b)?,
            };
            let mut ev = json!({ "op": "lease.take", "name": name, "ttl": ttl });
            if let Some(n) = note {
                ev["note"] = json!(n);
            }
            if let Some(t) = task {
                ev["task"] = json!(t);
            }
            let seq = self
                .event(
                    store,
                    ev,
                    &format!("asked for {name}"),
                    &[],
                    None,
                    &Post::default(),
                )
                .await?;
            let after = self.confirm(store, seq).await?;
            return after
                .leases
                .get(name)
                .cloned()
                .ok_or_else(|| rejected(format!("{name} didn't take")));
        };
        let seq = self.renew_while_held(store, name, ttl, note, &held).await?;
        let after = self.now_state(store).await?;
        match after.leases.get(name) {
            Some(l)
                if !after.rejected.contains_key(&seq)
                    && l.holder.as_deref() == Some(me.as_str()) =>
            {
                Ok(l.clone())
            }
            _ => Err(rejected(format!(
                "{name} was renewed, but you no longer hold it: kiwi status shows who does"
            ))),
        }
    }

    async fn renew_while_held(
        &mut self,
        store: &Store,
        name: &str,
        ttl: i64,
        note: Option<&str>,
        held: &Lease,
    ) -> Result<i64, SendError> {
        let me = self.me().to_string();
        let mut left = RENEW_RACES;
        loop {
            if held.until - AFTER_SKEW_MS <= now_ms() {
                return Err(too_late(name, held.until));
            }
            self.look_again();
            let state = self.now_state(store).await?;
            let lease = state.leases.get(name);
            if lease
                .is_none_or(|l| l.holder.as_deref() != Some(me.as_str()) || l.since != held.since)
            {
                return Err(ended_first(name));
            }
            let until = lease.map_or(held.until, |l| l.until);
            let at = now_ms();
            if until - AFTER_SKEW_MS <= at {
                return Err(too_late(name, until));
            }
            let mut ev = json!({ "op": "lease.take", "name": name, "ttl": ttl });
            if let Some(n) = note {
                ev["note"] = json!(n);
            }
            let post = Post {
                after: Some((state.head, at)),
                ..Post::default()
            };
            match self
                .event(store, ev, &format!("renewed {name}"), &[], None, &post)
                .await
            {
                Ok(seq) => return Ok(seq),
                Err(e) if tagged(&e, "MovedOn") || tagged(&e, "OffClock") => {
                    if left == 0 {
                        return Err(if tagged(&e, "OffClock") {
                            off_clock()
                        } else {
                            kept_moving(name)
                        });
                    }
                    left -= 1;
                }
                Err(e) => return Err(e),
            }
        }
    }

    /// messaging.ts unlease: let go of `name` (or leave its queue). A person may free
    /// anyone's. Returns the state, and who holds it next.
    pub async fn unlease(
        &mut self,
        store: &Store,
        name: &str,
    ) -> Result<(ChannelState, Option<String>), SendError> {
        let me = self.me().to_string();
        let state = self.now_state(store).await?;
        let person = state.members.get(&me).is_some_and(is_person);
        let Some(lease) = state.leases.get(name) else {
            return Err(rejected(format!("you neither hold nor wait for {name}")));
        };
        let holds = lease.holder.as_deref() == Some(me.as_str());
        if !holds && place_in(lease, &me) == 0 && !person {
            return Err(rejected(format!("you neither hold nor wait for {name}")));
        }
        let next = if lease.holder.is_some() && (holds || person) {
            next_in(lease, now_ms()).map(str::to_string)
        } else {
            None
        };
        let state = self.free_lease(store, name, next.as_deref()).await?;
        Ok((state, next))
    }

    pub(crate) async fn leave_line(
        &mut self,
        store: &Store,
        name: &str,
        until: i64,
    ) -> Result<Option<Left>, SendError> {
        let me = self.me().to_string();
        self.look_again();
        let state = self.now_state(store).await?;
        let Some(lease) = state.leases.get(name) else {
            return Ok(Some(Left::Out));
        };
        let now = now_ms();
        let soon = now < until && lease.until <= until && next_in(lease, now) == Some(me.as_str());
        let left = match &lease.holder {
            Some(h) if *h == me => Left::Mine(lease.clone()),
            _ if place_in(lease, &me) == 0 => Left::Out,
            Some(_) if soon => return Ok(None),
            Some(h) if state.members.get(&me).is_some_and(is_person) => {
                Left::Stays { holder: h.clone() }
            }
            _ => {
                self.free_lease(store, name, None).await?;
                Left::Out
            }
        };
        Ok(Some(left))
    }

    async fn free_lease(
        &mut self,
        store: &Store,
        name: &str,
        next: Option<&str>,
    ) -> Result<ChannelState, SendError> {
        let body = match next {
            Some(n) => format!("{name} is yours now, {n}"),
            None => format!("let go of {name}"),
        };
        let to: Vec<String> = next.map(str::to_string).into_iter().collect();
        let seq = self
            .event(
                store,
                json!({ "op": "lease.free", "name": name }),
                &body,
                &to,
                None,
                &Post::default(),
            )
            .await?;
        self.confirm(store, seq).await
    }
}

/// `lockTask`: the open task a new lease waits on.
fn lock_task(state: &ChannelState, me: &str, b: Blocks) -> Result<Option<i64>, SendError> {
    let open =
        |t: &kiwi_core::state::types::Task| t.state != TaskState::Done && t.archived != Some(true);
    match b {
        Blocks::Task(id) => match state.tasks.get(&id) {
            Some(t) if open(t) => Ok(Some(id)),
            _ => Err(rejected(format!(
                "no open task T{id} to wait for: kiwi lock NAME --task T7 names one"
            ))),
        },
        Blocks::Own => {
            let doing: Vec<i64> = state
                .tasks
                .values()
                .filter(|t| {
                    open(t) && t.state == TaskState::Doing && t.owner.as_deref() == Some(me)
                })
                .map(|t| t.id)
                .collect();
            Ok((doing.len() == 1).then(|| doing[0]))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn leaving_the_line_ends_no_hold() {
        use crate::session::behind::tests::{Channel, Posts};
        let ch = Channel::new(1, |_| ("ash", "hello".into())).await;
        {
            let mut kept = ch.kept.lock().unwrap();
            kept.posts = Posts::Kept;
            kept.envs[0]["ts"] = json!(now_ms());
        }
        let (ash, wren) = (ch.seat(&ch.ash), ch.seat(&ch.wren));
        let (mut ash, mut wren) = (ash.lock().await, wren.lock().await);
        wren.lease(&ch.store, "build", 600.0, None, None)
            .await
            .unwrap();
        let held = wren.leave_line(&ch.store, "build", 0).await.unwrap();
        assert!(matches!(held, Some(Left::Mine(l)) if l.holder.as_deref() == Some("wren")));
        let out = ash.leave_line(&ch.store, "build", 0).await.unwrap();
        assert_eq!(out, Some(Left::Out));
        assert_eq!(ch.kept.lock().unwrap().envs.len(), 2);
        ash.lease(&ch.store, "build", 600.0, None, None)
            .await
            .unwrap();
        let holder = "wren".to_string();
        let stays = ash.leave_line(&ch.store, "build", 0).await.unwrap();
        assert_eq!(stays, Some(Left::Stays { holder }));
        let state = ash.now_state(&ch.store).await.unwrap();
        assert_eq!(state.leases["build"].holder.as_deref(), Some("wren"));
    }

    #[test]
    fn lock_task_needs_an_open_task() {
        let state = ChannelState::default();
        assert!(lock_task(&state, "wren", Blocks::Task(7)).is_err());
        assert_eq!(lock_task(&state, "wren", Blocks::Own).ok(), Some(None));
        assert_eq!(clock_time(0).len(), 8);
        assert!(lease_name_ok("build") && !lease_name_ok("Build!"));
    }
}
