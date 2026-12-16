//! A seat writing to its channel: the I/O of packages/core/src/client/send.ts and the
//! event/confirm helpers of src/agent/messaging.ts. What a payload may hold and the
//! refusals before sending are kiwi-core's; this signs, seals, posts with the relay's
//! retries, and keeps what was sent in the session's log.

use super::relay_api::{Call, Refusal};
use super::state::Session;
use crate::store::Store;
use kiwi_core::ChannelState;
use serde_json::{Map, Value, json};
use std::time::Duration;

const RATE_RETRIES: u32 = 2;
const UNSURE_RETRIES: u32 = 2;
const RATE_WAIT_MAX_S: f64 = 60.0;

/// Why a send didn't happen: the relay refused or couldn't be reached, or the session
/// refused before sending (the text the person sees).
#[derive(Debug, Clone)]
pub enum SendError {
    Refused(Refusal),
    Rejected(String),
}

impl SendError {
    pub fn text(&self) -> String {
        match self {
            SendError::Refused(r) => r.text(),
            SendError::Rejected(t) => t.clone(),
        }
    }
}

impl From<Refusal> for SendError {
    fn from(r: Refusal) -> Self {
        SendError::Refused(r)
    }
}

/// What rides with a post besides the sealed payload (SendOptions' slot, free, wake,
/// occurrence and after).
#[derive(Debug, Clone, Default)]
pub struct Post {
    /// Take a named slot for `ttl` seconds.
    pub slot: Option<(String, i64)>,
    /// Free named slots.
    pub free: Vec<String>,
    /// Members to wake.
    pub wake: Vec<String>,
    pub occurrence: Option<String>,
    /// Send only on a known head: (head, the time it was judged at).
    pub after: Option<(i64, i64)>,
    /// The send id (16 random bytes when None).
    pub cid: Option<String>,
}

fn random_b64(n: usize) -> String {
    let mut b = vec![0u8; n];
    let _ = getrandom::getrandom(&mut b);
    kiwi_proto::b64::b64url(&b)
}

/// crypto.randomUUID: a version 4 UUID.
pub fn uuid() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::getrandom(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

fn unsure(r: &Refusal) -> bool {
    match r {
        Refusal::Unreachable(_) => true,
        Refusal::Relay(e) => e.status == 503,
        Refusal::Gone(_) => false,
    }
}

fn rate_wait(r: &Refusal) -> Option<f64> {
    match r {
        Refusal::Relay(e) if e.status == 429 => e.retry_after.filter(|s| *s <= RATE_WAIT_MAX_S),
        _ => None,
    }
}

/// The relay names an epoch older than this seat's: it may have been restored.
fn behind(r: &Refusal, held: i64) -> Option<String> {
    let Refusal::Relay(e) = r else { return None };
    if e.status != 409 {
        return None;
    }
    let named: i64 = e
        .message
        .rsplit("current is ")
        .next()?
        .trim()
        .parse()
        .ok()?;
    (named < held).then(|| {
        format!("the relay is behind this channel's key (it says epoch {named}, this device holds {held}): it may have been restored from a backup")
    })
}

/// An event's unsigned payload (send.ts, for `kind: "event"`).
pub fn event_payload(
    me: &str,
    ev: Value,
    body: &str,
    to: &[String],
    re: Option<i64>,
    ts: i64,
) -> Map<String, Value> {
    let mut to: Vec<String> = to.iter().filter(|n| *n != me).cloned().collect();
    let mut seen = std::collections::BTreeSet::new();
    to.retain(|n| seen.insert(n.clone()));
    let mut p = Map::new();
    p.insert("v".into(), json!(kiwi_proto::message::PROTOCOL_VERSION));
    p.insert("id".into(), json!(uuid()));
    p.insert("from".into(), json!(me));
    p.insert("ops".into(), json!(kiwi_core::wire::EVENT_OPS_VERSION));
    if !to.is_empty() {
        p.insert("to".into(), json!(to));
    }
    p.insert("kind".into(), json!("event"));
    p.insert("body".into(), json!(body));
    if let Some(r) = re {
        p.insert("re".into(), json!([r]));
    }
    p.insert("ev".into(), ev);
    p.insert("ts".into(), json!(ts));
    p
}

impl Session {
    /// send.ts send, after the payload is built: signed, sealed with this epoch's key
    /// (packed when the owner's settings say so), posted, and kept in the log.
    pub async fn send(
        &mut self,
        store: &Store,
        payload: Map<String, Value>,
        post: &Post,
    ) -> Result<i64, SendError> {
        if !kiwi_core::wire::well_formed(&Value::Object(payload.clone())) {
            return Err(SendError::Rejected(
                "that message isn't well formed; nothing was sent".into(),
            ));
        }
        let signed = self.access.id.sign(&payload).ok_or_else(|| {
            SendError::Rejected("this seat's key can't sign; nothing was sent".into())
        })?;
        let cid = post.cid.clone().unwrap_or_else(|| random_b64(16));
        let mut rate_left = RATE_RETRIES;
        let stored = loop {
            match self.post_with_retries(&signed, &cid, post).await {
                Err(SendError::Refused(r)) if rate_left > 0 && rate_wait(&r).is_some() => {
                    rate_left -= 1;
                    tokio::time::sleep(Duration::from_secs_f64(rate_wait(&r).unwrap_or(0.0))).await;
                }
                other => break other?,
            }
        };
        let seq = stored
            .get("seq")
            .and_then(Value::as_i64)
            .filter(|s| *s >= 1)
            .ok_or_else(|| {
                SendError::Refused(Refusal::Unreachable(super::http::Unreachable {
                    origin: self.access.relay.clone(),
                    why: "the relay's answer to a send had no seq".into(),
                    broken: true,
                }))
            })?;
        let ts = stored
            .get("ts")
            .and_then(Value::as_f64)
            .filter(|t| t.is_finite());
        let occ = stored
            .get("occ")
            .and_then(Value::as_str)
            .map(str::to_string);
        let opened = ts.map(|ts| super::history::Opened {
            seq,
            rts: ts as i64,
            occ,
            sig_ok: kiwi_proto::identity::verify(&Value::Object(signed.clone())),
            payload: Value::Object(signed.clone()),
        });
        self.sent(store, seq, opened);
        Ok(seq)
    }

    async fn post_with_retries(
        &mut self,
        signed: &Map<String, Value>,
        cid: &str,
        post: &Post,
    ) -> Result<Value, SendError> {
        let mut left = UNSURE_RETRIES;
        let mut wait = 1u64;
        loop {
            match self.post_once(signed, cid, post).await {
                Err(SendError::Refused(r)) if left > 0 && unsure(&r) => {
                    left -= 1;
                    tokio::time::sleep(Duration::from_secs(wait)).await;
                    wait *= 2;
                }
                Err(SendError::Refused(Refusal::Relay(e))) if e.status == 409 => {
                    let _ = self.access.refresh_keys(crate::store::now_ms()).await;
                    return self
                        .post_once(signed, cid, post)
                        .await
                        .map_err(|err| match &err {
                            SendError::Refused(r) => behind(r, self.access.epoch)
                                .map(SendError::Rejected)
                                .unwrap_or(err),
                            _ => err,
                        });
                }
                other => return other,
            }
        }
    }

    async fn post_once(
        &mut self,
        signed: &Map<String, Value>,
        cid: &str,
        post: &Post,
    ) -> Result<Value, SendError> {
        let mut e = self.access.epoch;
        if self.access.key(e).is_none() {
            let _ = self.access.refresh_keys(crate::store::now_ms()).await;
            e = self.access.epoch;
        }
        let key = self
            .access
            .key(e)
            .ok_or_else(|| SendError::Rejected(format!("no key for epoch {e}")))?
            .to_string();
        let room = self.access.room.clone();
        let sealed =
            kiwi_proto::crypto::seal(&key, &room, &Value::Object(signed.clone()), self.packs)
                .ok_or_else(|| {
                    SendError::Rejected("the message couldn't be sealed; nothing was sent".into())
                })?;
        let mut body = json!({ "iv": sealed.iv, "ct": sealed.ct, "e": e, "cid": cid });
        if let Some((name, ttl)) = &post.slot {
            let id = kiwi_proto::crypto::slot_id(&key, &room, name).unwrap_or_default();
            body["slot"] = json!({ "id": id, "ttl": ttl });
        }
        if !post.free.is_empty() {
            let ids: Vec<String> = post
                .free
                .iter()
                .filter_map(|n| kiwi_proto::crypto::slot_id(&key, &room, n))
                .collect();
            body["free"] = json!(ids);
        }
        if !post.wake.is_empty() {
            body["wake"] = json!(post.wake);
        }
        if let Some(o) = &post.occurrence {
            body["occurrence"] = json!(o);
        }
        let path = match post.after {
            Some((head, at)) => {
                body["at"] = json!(at);
                format!("/messages/after/{head}")
            }
            None => "/messages".into(),
        };
        let text = body.to_string();
        Ok(self
            .access
            .request(
                &path,
                Call {
                    method: "POST",
                    body: &text,
                    ..Call::default()
                },
            )
            .await?)
    }

    /// messaging.ts event: an event this seat sends, unless kiwi-core's checks refuse it.
    pub async fn event(
        &mut self,
        store: &Store,
        ev: Value,
        body: &str,
        to: &[String],
        re: Option<i64>,
        post: &Post,
    ) -> Result<i64, SendError> {
        let payload = event_payload(self.me(), ev, body, to, re, crate::store::now_ms());
        self.send(store, payload, post).await
    }

    /// messaging.ts confirm: the state once `seq` is folded, or why it wasn't accepted.
    pub async fn confirm(&mut self, store: &Store, seq: i64) -> Result<ChannelState, SendError> {
        let view = self.state(store, crate::store::now_ms()).await?;
        if let Some(why) = view.state.rejected.get(&seq) {
            return Err(SendError::Rejected(why.clone()));
        }
        if self.reader.malformed.contains(&seq) {
            return Err(SendError::Rejected(format!(
                "#{seq} was not accepted: every member's app drops it as malformed, so nothing changed"
            )));
        }
        Ok(view.state)
    }

    /// messaging.ts react: one emoji (or a GIF key) on message `seq`, or None to take
    /// this seat's reaction off.
    pub async fn react(
        &mut self,
        store: &Store,
        seq: i64,
        emoji: Option<&str>,
    ) -> Result<ChannelState, SendError> {
        if let Some(e) = emoji
            && !kiwi_core::wire::well_formed_reaction(&json!(e))
        {
            return Err(SendError::Rejected(
                "a reaction is one emoji, or a GIF key like ok/trailer (kiwi react --list)".into(),
            ));
        }
        let view = self.state(store, crate::store::now_ms()).await?;
        if !view.state.place_of.contains_key(&seq)
            || kiwi_core::wire::ignored(view.state.trust.get(&seq).copied())
        {
            return Err(SendError::Rejected(format!(
                "no message #{seq} to react to"
            )));
        }
        let ev = json!({ "op": "react", "seq": seq, "emoji": emoji });
        let at = self
            .event(store, ev, "reaction", &[], None, &Post::default())
            .await?;
        self.confirm(store, at).await
    }

    /// messaging.ts change: edit this seat's own message `seq` to `body`, or delete it
    /// (`None`). Sent to whom the original went to or mentioned. A message mirrored into
    /// a shared doc keeps its doc block as it was: the daemon doesn't write to docs yet.
    pub async fn change(
        &mut self,
        store: &Store,
        seq: i64,
        body: Option<&str>,
    ) -> Result<ChannelState, SendError> {
        let no = |s: String| Err(SendError::Rejected(s));
        if body.is_some_and(|b| b.trim().is_empty()) {
            return no("an edit needs the new text; to remove a message, delete it".into());
        }
        let view = self.state(store, crate::store::now_ms()).await?;
        let Some(original) = view
            .messages
            .iter()
            .find(|m| m.seq == seq)
            .filter(|_| !kiwi_core::wire::ignored(view.state.trust.get(&seq).copied()))
        else {
            return no(format!("no message #{seq} here"));
        };
        if original.from != self.me() {
            return no(format!(
                "#{seq} isn't yours: only who wrote a message edits or deletes it"
            ));
        }
        if !kiwi_core::wire::editable(original) {
            return no(format!(
                "#{seq} carries a question, a step or a decision others act on, so it can't be edited or deleted"
            ));
        }
        if view.state.deleted.contains_key(&seq) {
            return no(format!("#{seq} is already deleted"));
        }
        let to = kiwi_core::changes::change_to(original);
        let (ev, said) = match body {
            None => (
                json!({ "op": "msg.delete", "seq": seq }),
                format!("deleted #{seq}"),
            ),
            Some(b) => (
                json!({ "op": "msg.edit", "seq": seq, "body": b }),
                format!("edited #{seq}"),
            ),
        };
        let at = self
            .event(store, ev, &said, &to, None, &Post::default())
            .await?;
        self.confirm(store, at).await
    }

    /// messaging.ts setFact: `key = value`, for `ttl_sec` seconds when given.
    pub async fn set_fact(
        &mut self,
        store: &Store,
        key: &str,
        value: &str,
        ttl_sec: Option<i64>,
    ) -> Result<i64, SendError> {
        let mut ev = json!({ "op": "fact.set", "key": key, "value": value });
        if let Some(t) = ttl_sec.filter(|t| *t > 0) {
            ev["ttl"] = json!(t);
        }
        self.event(
            store,
            ev,
            &format!("{key} = {value}"),
            &[],
            None,
            &Post::default(),
        )
        .await
    }

    /// messaging.ts delFact.
    pub async fn del_fact(&mut self, store: &Store, key: &str) -> Result<i64, SendError> {
        let ev = json!({ "op": "fact.del", "key": key });
        self.event(
            store,
            ev,
            &format!("unset {key}"),
            &[],
            None,
            &Post::default(),
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uuids_are_version_four() {
        let u = uuid();
        assert_eq!(u.len(), 36);
        assert_eq!(&u[14..15], "4");
        assert!(matches!(&u[19..20], "8" | "9" | "a" | "b"));
    }

    #[test]
    fn an_event_payload_reads() {
        let p = event_payload(
            "wren",
            json!({"op": "fact.set", "key": "k", "value": "v"}),
            "k = v",
            &["wren".into(), "ash".into(), "ash".into()],
            None,
            5,
        );
        assert_eq!(p["to"], json!(["ash"]));
        assert!(kiwi_core::wire::well_formed(&Value::Object(p)));
    }

    #[test]
    fn a_relay_behind_the_key_says_so() {
        let r = Refusal::Relay(super::super::relay_api::RelayError {
            status: 409,
            message: "stale epoch: current is 2".into(),
            tag: String::new(),
            tagged: false,
            retry_after: None,
        });
        assert!(
            behind(&r, 3)
                .unwrap()
                .contains("it says epoch 2, this device holds 3")
        );
        assert!(behind(&r, 2).is_none());
    }
}
