use crate::pairing::LocalApp;
use kiwi_core::ChannelState;
use kiwi_core::member_record::RecordMember;
use kiwi_proto::identity::verify;
use kiwi_proto::json::canonical;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

pub const TURN: &str = "kiwi.turn.v1";
pub const PERSON: &str = "kiwi.turn.person.v1";
const FRESH_MS: i64 = 5 * 60_000;
const READ_FRESH_MS: i64 = 60_000;
pub const NO_APP: &str = "this computer can't tell which app is signed in here";
pub const NOT_PAIRED: &str =
    "this computer isn't paired with a person, so only the channel's owner can talk to it directly";
const NONCES_KEPT: usize = 10_000;
pub const ALLOWED: [&str; 13] = [
    "v", "id", "from", "ops", "to", "kind", "body", "re", "reIds", "imgs", "ts", "pk", "sig",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refused {
    pub code: &'static str,
    pub why: String,
}

pub fn no(code: &'static str, why: impl Into<String>) -> Refused {
    Refused {
        code,
        why: why.into(),
    }
}

fn unproved(why: &str) -> Refused {
    no("not_proved", why)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    Submit,
    Withdraw,
    Read,
}

impl Op {
    fn word(self) -> &'static str {
        match self {
            Op::Submit => "submit",
            Op::Withdraw => "withdraw",
            Op::Read => "read",
        }
    }
}

pub struct Here<'a> {
    pub machine: &'a str,
    pub(crate) app: &'a LocalApp,
    pub room: &'a str,
    pub owner_pk: &'a str,
    pub agent: &'a str,
    pub agent_pk: &'a str,
    pub now: i64,
}

pub fn digest(v: &Value) -> String {
    Sha256::digest(canonical(v).as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or_default()
}

fn only(v: &Value, keys: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|o| o.len() == keys.len() && o.keys().all(|k| keys.contains(&k.as_str())))
}

#[derive(Default)]
pub struct Nonces(HashMap<String, i64>);

impl Nonces {
    fn take(&mut self, key: String, now: i64) -> bool {
        self.0.retain(|_, until| *until > now);
        if self.0.len() >= NONCES_KEPT || self.0.contains_key(&key) {
            return false;
        }
        self.0.insert(key, now + 2 * READ_FRESH_MS);
        true
    }
}

pub fn proved(here: &Here, op: Op, proof: &Value, person: &Value) -> Result<String, Refused> {
    let subject: &[&str] = match op {
        Op::Submit | Op::Withdraw => &["id", "digest"],
        Op::Read => &["nonce"],
    };
    let mut keys = vec![
        "t", "op", "machine", "room", "agent", "agentPk", "by", "at", "pk", "sig",
    ];
    keys.extend(subject);
    if !only(proof, &keys) || text(proof, "t") != TURN || text(proof, "op") != op.word() {
        return Err(unproved("the proof isn't one for this request"));
    }
    if !verify(proof) {
        return Err(unproved("the proof's signature doesn't match"));
    }
    if text(proof, "machine") != here.machine {
        return Err(unproved("the proof was made for another computer"));
    }
    if text(proof, "room") != here.room {
        return Err(unproved("the proof was made for another channel"));
    }
    if text(proof, "agent") != here.agent || text(proof, "agentPk") != here.agent_pk {
        return Err(no(
            "not_lead",
            "the proof was made for another orchestrator",
        ));
    }
    let fresh = if op == Op::Read {
        READ_FRESH_MS
    } else {
        FRESH_MS
    };
    let at = proof.get("at").and_then(Value::as_i64).unwrap_or(0);
    if at.abs_diff(here.now) > fresh.unsigned_abs() {
        return Err(unproved("the proof is too old: sign a new one"));
    }
    let pk = text(proof, "pk");
    match here.app {
        LocalApp::Key { pk: app, since } => {
            if at < *since {
                return Err(unproved(
                    "the proof was made before this app signed in here",
                ));
            }
            if text(proof, "by") != app
                || !only(person, &["t", "machine", "proof", "pk", "sig"])
                || text(person, "t") != PERSON
                || text(person, "machine") != here.machine
                || text(person, "proof") != text(proof, "sig")
                || text(person, "pk") != app
                || !verify(person)
            {
                return Err(unproved(
                    "the app signed in on this computer didn't sign this",
                ));
            }
        }
        LocalApp::Unknown => return Err(no("not_here", NO_APP)),
        LocalApp::Unpaired if here.owner_pk.is_empty() || pk != here.owner_pk => {
            return Err(no("not_here", NOT_PAIRED));
        }
        LocalApp::Unpaired if proof.get("by") != Some(&Value::Null) => {
            return Err(unproved(
                "the proof was made before this computer was signed out",
            ));
        }
        LocalApp::Unpaired => {}
    }
    Ok(pk.to_owned())
}

pub fn read_once(
    nonces: &mut Nonces,
    here: &Here,
    proof: &Value,
    person: &Value,
) -> Result<String, Refused> {
    let pk = proved(here, Op::Read, proof, person)?;
    let nonce = text(proof, "nonce");
    if !kiwi_core::wire::well_formed_send_id(nonce) {
        return Err(unproved("a nonce is 16 to 64 letters, digits, - or _"));
    }
    if !nonces.take(format!("{pk} {nonce}"), here.now) {
        return Err(unproved("that proof was used already: sign a new one"));
    }
    Ok(pk)
}

pub fn payload_ok(payload: &Value, proof: &Value) -> Result<(), Refused> {
    let Some(fields) = payload.as_object() else {
        return Err(no("not_local", "the payload isn't a message"));
    };
    if let Some(other) = fields.keys().find(|k| !ALLOWED.contains(&k.as_str())) {
        return Err(no(
            "not_local",
            format!("a message with `{other}` goes through the channel"),
        ));
    }
    let ids = |k: &str| {
        payload.get(k).is_none_or(|v| {
            v.as_array().is_some_and(|a| {
                a.len() <= 8
                    && a.iter()
                        .all(|x| x.as_str().is_some_and(|s| s.len() <= 100 && !s.is_empty()))
            })
        })
    };
    if text(payload, "kind") != "msg" || !kiwi_core::wire::well_formed(payload) || !ids("reIds") {
        return Err(no("not_local", "the payload isn't a plain message"));
    }
    if !kiwi_core::wire::well_formed_send_id(text(payload, "id")) {
        return Err(no(
            "not_local",
            "a message ID is 16 to 64 letters, digits, - or _",
        ));
    }
    let images = payload.get("imgs").and_then(Value::as_array);
    if text(payload, "body").trim().is_empty() && images.is_none_or(Vec::is_empty) {
        return Err(no("not_local", "the message is empty"));
    }
    if images.is_some_and(|i| i.len() > kiwi_proto::wire::MAX_IMAGES) {
        return Err(no("bad_image", "a message carries at most 8 images"));
    }
    if !verify(payload) || text(payload, "pk") != text(proof, "pk") {
        return Err(unproved(
            "the message and the proof aren't signed by the same key",
        ));
    }
    if text(proof, "id") != text(payload, "id") || text(proof, "digest") != digest(payload) {
        return Err(unproved("the proof is for another message"));
    }
    Ok(())
}

pub fn may_speak<'a>(
    state: &ChannelState,
    roster: &'a [RecordMember],
    owner_pk: &str,
    pk: &str,
) -> Result<&'a RecordMember, Refused> {
    let found = roster.iter().find(|m| m.pk == pk);
    let Some(m) = found.filter(|m| m.active && !m.unverified) else {
        return Err(no("not_allowed", "that key isn't a member of this channel"));
    };
    let seat = state
        .members
        .get(&m.name)
        .filter(|s| s.active && s.pk == pk);
    let Some(seat) = seat.filter(|s| kiwi_core::state::people::is_person(s)) else {
        return Err(no("not_allowed", "only a person can speak this way"));
    };
    if seat.owner != (pk == owner_pk) {
        return Err(unproved("the channel's owner isn't the one pinned here"));
    }
    if m.read_only {
        return Err(no("not_allowed", "this person may only read here"));
    }
    match kiwi_core::send::may_i(state, &m.name, "msg", None, &[]) {
        Some(why) => Err(no("not_allowed", why)),
        None => Ok(m),
    }
}

#[allow(clippy::type_complexity)]
pub fn images_of(
    payload: &Value,
    blobs: &Value,
) -> Result<(Vec<kiwi_harness::Image>, Vec<(String, Vec<u8>)>), Refused> {
    use kiwi_proto::b64::{from_base64, to_base64};
    let bad = |why: &str| no("bad_image", why);
    let mut given: Map<String, Value> = Map::new();
    for b in blobs.as_array().into_iter().flatten() {
        if given
            .insert(text(b, "id").to_owned(), json!(text(b, "data")))
            .is_some()
        {
            return Err(bad("an image was sent twice"));
        }
    }
    let (mut images, mut sealed) = (Vec::new(), Vec::new());
    for img in payload
        .get("imgs")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if !kiwi_core::wire::raster_attachment(img) {
            return Err(bad("an image must be png, jpg, gif or webp"));
        }
        let mime = text(img, "mime").to_owned();
        if let Some(data) = img.get("data").and_then(Value::as_str) {
            let data = data.to_owned();
            images.push(kiwi_harness::Image { mime, data });
            continue;
        }
        let r = &img["ref"];
        let id = text(r, "id");
        let blob = given
            .remove(id)
            .and_then(|d| from_base64(d.as_str().unwrap_or_default()))
            .ok_or_else(|| bad("an image's bytes are missing"))?;
        let raw = kiwi_proto::crypto::open_blob(id, text(r, "key"), &blob)
            .filter(|raw| r.get("size").and_then(Value::as_u64) == Some(raw.len() as u64))
            .ok_or_else(|| bad("an image isn't the one that was signed"))?;
        images.push(kiwi_harness::Image {
            mime,
            data: to_base64(&raw),
        });
        sealed.push((id.to_owned(), blob));
    }
    if !given.is_empty() {
        return Err(bad("an image came that the message doesn't name"));
    }
    Ok((images, sealed))
}
