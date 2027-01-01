//! Joining a channel with a signed invite, as `kiwi run --invite` does for a forked or
//! spawned agent: port of the asking side of `kiwi join` (src/cli/commands/join.ts) and
//! of packages/core/src/client/join.ts (pinnedInfo, requestJoin, statusOf, resume).
//!
//! The seat's key is made (or reused) under `identities/<room>/<name>.json`, the request
//! carries the invite and this computer's claims, and once the owner's side lets it in,
//! the unwrapped channel keys are kept in config.json next to the ones already held.

use super::keys::{delegation_live, keep_held, read_delegation, unwrap_keys};
use super::relay_api::{self, Call};
use crate::hooks::config;
use kiwi_proto::Identity;
use kiwi_proto::crypto::{request_info, seal_to};
use kiwi_proto::sas;
use serde_json::{Map, Value, json};
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

const POLL: Duration = Duration::from_millis(1_000);

/// What `peekInvite` reads from a token, unchecked (the owner's side checks it).
#[derive(Debug, Clone, PartialEq)]
pub struct Invite {
    pub room: String,
    pub nonce: String,
    pub handle: Option<String>,
    pub nick: Option<String>,
    pub harness: Option<String>,
    pub expires_at: i64,
    /// The signer's key.
    pub by: String,
    /// It pins a personality.
    pub persona: bool,
}

/// invite.ts peekInvite: the invite in a base64url token, when it is shaped like one.
pub fn peek_invite(token: &str) -> Option<Invite> {
    if token.is_empty()
        || token.len() > 1500
        || !token
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return None;
    }
    let raw = kiwi_proto::from_b64url(token)?;
    let o: Map<String, Value> = serde_json::from_slice(&raw).ok()?;
    let s = |k: &str| o.get(k).and_then(Value::as_str);
    let field = |k: &str| match o.get(k) {
        None => Some(None),
        Some(Value::String(v)) if !v.trim().is_empty() && v.len() <= 64 => {
            Some(Some(v.to_string()))
        }
        _ => None,
    };
    if s("what") != Some("kiwi-invite") || s("pk").is_none() || o.get("exp")?.as_i64().is_none() {
        return None;
    }
    let nonce = s("nonce").filter(|n| {
        n.len() == 22
            && n.bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    })?;
    let persona = match o.get("persona") {
        None => false,
        Some(p) => {
            let hash = p.get("hash").and_then(Value::as_str)?;
            let ok = p
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|i| !i.is_empty() && i.len() <= 64)
                && p.get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|n| !n.trim().is_empty())
                && hash.len() == 32
                && hash
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c));
            if !ok {
                return None;
            }
            true
        }
    };
    Some(Invite {
        room: s("room")?.to_string(),
        nonce: nonce.to_string(),
        handle: field("handle")?,
        nick: field("nick")?,
        harness: field("harness")?,
        expires_at: o.get("exp")?.as_i64()?,
        by: s("pk")?.to_string(),
        persona,
    })
}

/// invite.ts readInvite: the invite, when its signer's signature checks out.
pub fn read_invite(token: &str) -> Option<Invite> {
    let invite = peek_invite(token)?;
    let raw = kiwi_proto::from_b64url(token)?;
    let o: Value = serde_json::from_slice(&raw).ok()?;
    kiwi_proto::identity::verify(&o).then_some(invite)
}

/// What a join asks with.
pub struct Ask<'a> {
    pub relay: &'a str,
    pub room: &'a str,
    /// The owner's fingerprint the relay must serve (from the join code or the owner's key).
    pub owner_fp: &'a str,
    pub name: &'a str,
    pub nick: Option<&'a str>,
    pub invite: Option<&'a str>,
    /// `{harness, model}` when both are known.
    pub runs: Option<Value>,
    /// The computer's card (os, arch, cpu, memory, tools, harness, model).
    pub card: Value,
    pub wait: Duration,
    /// When given, and the request reaches this computer as the owner's delegate, each
    /// wait also runs this computer's admitter (`kiwi run` pokes the daemon's for that).
    pub store: Option<&'a crate::store::Store>,
    pub say: &'a (dyn Fn(String) + Sync),
    /// Holds the key as soon as this join creates its file, also when the join then fails.
    pub made: &'a OnceLock<Identity>,
}

/// A seat let in: its key and the channel's access, as config.json keeps it.
#[derive(Debug, Clone)]
pub struct Joined {
    pub id: Identity,
    pub owner_pk: String,
    pub owner_xpk: String,
    pub epoch: i64,
    pub keys: Map<String, Value>,
    pub signed_keys: bool,
    /// Already a member: the key was kept, nothing new was granted.
    pub resumed: bool,
}

use crate::hooks::config::locked;

pub use super::key_files::{identity_path, save_identity};

/// identities.ts loadIdentity: the seat's key, made and saved when it has none.
pub fn load_identity(home: &Path, room: &str, name: &str) -> Result<(Identity, bool), String> {
    let keys = crate::keys::ProtoKeys {
        home: home.to_path_buf(),
    };
    if let Some(id) = keys.identity(room, name) {
        let had_x = id.xpk.is_some() && id.xsk.is_some();
        let id = id.with_exchange_key();
        if !had_x {
            locked(home, || save_identity(home, room, &id))??;
        }
        return Ok((id, true));
    }
    if let Some(path) = keys.identity_file(room, name) {
        return Err(super::key_files::unreadable(home, room, name)
            .unwrap_or_else(|| super::key_files::not_theirs(&path, name)));
    }
    let id = Identity::generate(name);
    let made = locked(home, || match keys.identity_file(room, name) {
        Some(_) => Ok(false),
        None => save_identity(home, room, &id).map(|()| true),
    })??;
    match made {
        true => Ok((id, false)),
        false => load_identity(home, room, name),
    }
}

/// The seat of `name` whose key file is still here although its member left.
fn left_seat(home: &Path, room: &str, name: &str) -> Option<super::people::SeatKey> {
    let cfg = config::load(home).ok()?;
    super::people::left_here(&cfg, home, room, name)?;
    Some(super::people::SeatKey {
        room: room.into(),
        pk: crate::keys::saved_pk(home, room, name)?,
    })
}

/// Before an invited join asks or changes anything: a key file of `name` can be read, and
/// where a new key has to take its place, the folder takes it.
pub fn check_invited(home: &Path, room: &str, name: &str) -> Result<(), String> {
    if let Some(why) = super::key_files::unreadable(home, room, name) {
        return Err(why);
    }
    match left_seat(home, room, name) {
        Some(_) => super::key_files::takes_new_key(home, room, name),
        None => Ok(()),
    }
}

/// The key for a join whose invite names `name`. The key of a member who left is never used
/// again: a new one takes its place, and `noted` changes config.json along with it.
pub fn load_invited(
    home: &Path,
    room: &str,
    name: &str,
    noted: impl FnOnce(&mut config::Config, &Identity),
) -> Result<(Identity, bool), String> {
    if let Some(seat) = left_seat(home, room, name) {
        let next = Identity::generate(name);
        if renew_left(home, &seat, &next, noted)? {
            return Ok((next, false));
        }
    }
    load_identity(home, room, name)
}

/// Puts `next` in the place of the key of `seat`, when its member left. Until that is
/// settled, config.json counts `next` as left too: after a stop at any point, the file holds
/// a key that the next invite may replace.
pub fn renew_left(
    home: &Path,
    seat: &super::people::SeatKey,
    next: &Identity,
    noted: impl FnOnce(&mut config::Config, &Identity),
) -> Result<bool, String> {
    if !expect_key(home, seat, next)? {
        return Ok(false);
    }
    config::update(home, |cfg| {
        let done = super::key_files::replace_left(home, cfg, seat, next);
        let there = crate::keys::saved_pk(home, &seat.room, &next.name);
        if done.is_ok() || there.as_ref() != Some(&next.pk) {
            super::people::note_left(cfg, &seat.room, &next.pk, false);
        }
        if done == Ok(true) {
            noted(cfg, next);
        }
        done
    })?
}

fn expect_key(home: &Path, seat: &super::people::SeatKey, next: &Identity) -> Result<bool, String> {
    config::update(home, |cfg| {
        let left = super::people::has_left(cfg, &seat.room, &seat.pk);
        if left {
            super::people::note_left(cfg, &seat.room, &next.pk, true);
        }
        left
    })
}

/// Drops a key this join made. When the file holds another one by now, it stays.
pub fn drop_made(home: &Path, room: &str, id: &Identity) {
    drop_made_if(home, room, id, || true);
}

/// `unused` is asked while nobody else can change a key file or a seat's hold.
pub fn drop_made_if(home: &Path, room: &str, id: &Identity, unused: impl FnOnce() -> bool) {
    let seat = super::people::SeatKey {
        room: room.into(),
        pk: id.pk.clone(),
    };
    let _ = crate::hooks::config::update(home, |cfg| {
        if unused() {
            super::key_files::forget_made(home, cfg, &id.name, &seat);
        }
    });
}

pub struct Pinned {
    pub owner_pk: String,
    pub owner_xpk: String,
    pub signed_keys: bool,
}

/// join.ts pinnedInfo: `/info` for the owner the join code names, with signed keys.
pub async fn pinned_info(relay: &str, room: &str, owner_fp: &str) -> Result<Pinned, String> {
    let info = relay_api::call(
        relay,
        room,
        "/info",
        &Call {
            params: vec![("fp", owner_fp.to_string())],
            ..Default::default()
        },
    )
    .await
    .map_err(|e| e.text())?;
    let s = |k: &str| info.get(k).and_then(Value::as_str).unwrap_or_default();
    let (owner_pk, owner_xpk, sig) = (s("ownerPk"), s("ownerXpk"), s("ownerSig"));
    if super::info::owner_fingerprint(owner_pk).as_deref() != Some(owner_fp) {
        return Err(
            "this relay is serving a different owner than the join code names; refusing".into(),
        );
    }
    let v2 = json!({"room": room, "pk": owner_pk, "xpk": owner_xpk, "v": 2, "sig": sig});
    if kiwi_proto::identity::verify(&v2) {
        return Ok(Pinned {
            owner_pk: owner_pk.into(),
            owner_xpk: owner_xpk.into(),
            signed_keys: true,
        });
    }
    let legacy = json!({"room": room, "pk": owner_pk, "xpk": owner_xpk, "sig": sig});
    if kiwi_proto::identity::verify(&legacy) {
        return Err("this channel was made before channel keys were signed: its owner's app upgrades it the first time it opens, and nothing joins it until then".into());
    }
    Err("the channel owner's keys aren't signed; refusing".into())
}

/// machine.ts computerClaimFor, and the computer a delegated owner reaches (join.ts
/// computerOf): this computer's cert or device claim for the agent's key.
pub fn computer_claims(
    home: &Path,
    room: &str,
    agent_pk: &str,
) -> (Map<String, Value>, Option<(String, String)>) {
    let mut claims = Map::new();
    let Ok(Some(m)) = crate::pairing::read_only(home) else {
        return (claims, None);
    };
    let Some(machine) = m
        .get("identity")
        .and_then(|i| serde_json::from_value::<kiwi_proto::Identity>(i.clone()).ok())
    else {
        return (claims, None);
    };
    let mut reach = None;
    if let Some(cert) = m
        .get("cert")
        .filter(|c| c.get("machine").and_then(Value::as_str) == Some(machine.pk.as_str()))
    {
        if let Some(vouch) = machine.sign_text(&format!("kiwi-vouch\n{room}\n{agent_pk}")) {
            claims.insert("computer".into(), json!({"cert": cert, "vouch": vouch}));
            if let Some(mxpk) = cert.get("mxpk").and_then(Value::as_str) {
                reach = Some((machine.pk.clone(), mxpk.to_string()));
            }
        }
    }
    let links = m
        .get("device")
        .and_then(Value::as_object)
        .filter(|d| !crate::pairing::paused_or_removed(d, &machine.pk))
        .and_then(|d| d.get("links"))
        .filter(|l| l.as_array().is_some_and(|a| !a.is_empty()));
    if let Some(links) = links {
        if let Some(vouch) = machine.sign_text(&format!("kiwi-device\n{room}\n{agent_pk}")) {
            claims.insert(
                "device".into(),
                json!({"links": links, "device": machine.pk, "vouch": vouch}),
            );
            // computerOf reads this computer's entry in the device list; its exchange key
            // is the machine's own.
            if reach.is_none() && claims.get("computer").is_none() {
                reach = machine.xpk.clone().map(|x| (machine.pk.clone(), x));
            }
        }
    }
    (claims, reach)
}

/// For a join that is still waiting: nobody tells it whether its name is held. A computer
/// that lets in by itself leaves such a request to the owner.
pub fn if_listed(name: &str) -> String {
    format!(
        "If an old {name} is still listed in the channel, the owner can let this one in: under another name, or as {name} after removing the old one."
    )
}

/// Ask to join and wait for the owner's side, as `kiwi join <code> --invite` does. A seat
/// already a member resumes with its kept key.
pub async fn join(home: &Path, ask: Ask<'_>) -> Result<Joined, String> {
    let Ask {
        relay,
        room,
        owner_fp,
        name,
        nick,
        invite,
        runs,
        card,
        wait,
        store,
        say,
        made,
    } = ask;
    let names_it = invite.is_some_and(|token| {
        peek_invite(token)
            .is_some_and(|i| i.room == room && i.handle.as_deref().is_none_or(|h| h == name))
    });
    if names_it {
        check_invited(home, room, name)?;
    }
    let pinned = crate::timed(
        say,
        "reading the owner's keys from the relay",
        pinned_info(relay, room, owner_fp),
    )
    .await?;
    let (id, had) = match names_it {
        true => load_invited(home, room, name, |_, _| ())?,
        false => load_identity(home, room, name)?,
    };
    if !had {
        let _ = made.set(id.clone());
    }
    let joined = |epoch, keys, resumed| Joined {
        id: id.clone(),
        owner_pk: pinned.owner_pk.clone(),
        owner_xpk: pinned.owner_xpk.clone(),
        epoch,
        keys,
        signed_keys: pinned.signed_keys,
        resumed,
    };
    if had {
        let got = relay_api::call(
            relay,
            room,
            "/keys",
            &Call {
                identity: Some(&id),
                ..Default::default()
            },
        )
        .await;
        if let Ok(r) = got {
            let wrapped = r
                .get("keys")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let keys = unwrap_keys(
                &id,
                room,
                &wrapped,
                &pinned.owner_pk,
                r.get("delegation"),
                None,
            )
            .unwrap_or_default();
            let epoch = r.get("epoch").and_then(Value::as_i64).unwrap_or(0);
            if keys.contains_key(&epoch.to_string()) {
                return Ok(joined(epoch, keys, true));
            }
        }
    }
    let Some(xpk) = id.xpk.clone() else {
        return Err("the seat's key has no exchange key".into());
    };
    let peeked = match invite {
        Some(tok) => Some(peek_invite(tok).filter(|i| i.room == room).ok_or_else(|| {
            "that invite isn't for this channel: ask for a fresh one".to_string()
        })?),
        None => None,
    };
    let mut info = Map::new();
    info.insert("name".into(), json!(name));
    if let Some(n) = nick
        .or_else(|| peeked.as_ref().and_then(|p| p.nick.as_deref()))
        .filter(|n| !n.trim().is_empty())
    {
        info.insert(
            "display".into(),
            json!(n.trim().chars().take(40).collect::<String>()),
        );
    }
    if let Some(r) = runs {
        info.insert("runs".into(), r);
    }
    let (claims, reach) = computer_claims(home, room, &id.pk);
    let mut sealed = info;
    sealed.extend(claims);
    sealed.insert("card".into(), card);
    if let Some(tok) = invite {
        sealed.insert("invite".into(), json!(tok));
    }
    let sealed = Value::Object(sealed).to_string();
    let rinfo = request_info(room);
    let boxed = seal_to(&pinned.owner_xpk, &sealed, &rinfo).ok_or("couldn't seal the request")?;
    let nonce = sas::join_nonce(&id, room);
    let commit = sas::commit_to(room, &id.pk, &nonce).ok_or("couldn't commit to the join nonce")?;
    let mut body = id
        .sign(
            json!({"room": room, "xpk": xpk, "box": boxed, "ts": crate::store::now_ms(), "commit": commit})
                .as_object()
                .ok_or("bad request")?,
        )
        .ok_or("couldn't sign the request")?;
    let delegated_here = reach.as_ref().map(|(dpk, _)| dpk.clone());
    if let Some((dpk, dxpk)) = reach {
        if let Some(dbox) = seal_to(&dxpk, &sealed, &rinfo) {
            let statement = format!("kiwi-delegate-box\n{room}\n{}\n{dpk}\n{dbox}", id.pk);
            if let Some(dsig) = id.sign_text(&statement) {
                body.insert("dpk".into(), json!(dpk));
                body.insert("dbox".into(), json!(dbox));
                body.insert("dsig".into(), json!(dsig));
            }
        }
    }
    if let Some(peeked) = &peeked {
        let isig = id
            .sign_text(&format!("kiwi-invite:{room}:{}:{}", id.pk, peeked.nonce))
            .ok_or("couldn't sign the invite")?;
        body.insert("invite".into(), json!(peeked.nonce));
        body.insert("isig".into(), json!(isig));
    }
    let body = Value::Object(body).to_string();
    let ask = Call {
        method: "POST",
        body: &body,
        params: vec![("fp", owner_fp.to_string())],
        ..Default::default()
    };
    let made = crate::timed(
        say,
        "sending the join request",
        relay_api::call(relay, room, "/requests", &ask),
    )
    .await
    .map_err(|e| e.text())?;
    let request = made
        .get("id")
        .and_then(Value::as_str)
        .ok_or("the relay gave the request no id")?
        .to_string();
    let asked_at = tokio::time::Instant::now();
    let deadline = asked_at + wait;
    let mut said_waiting = false;
    let path = format!("/requests/{request}");
    let mut revealed = false;
    let machine = crate::invite::machine_identity(home)
        .filter(|m| delegated_here.as_deref() == Some(m.pk.as_str()));
    loop {
        if let (Some(store), Some(m)) = (store, &machine) {
            let _ = super::admit::admit_own(store, home, relay, room, &pinned.owner_pk, m).await;
        }
        let got = relay_api::call(
            relay,
            room,
            &path,
            &Call {
                identity: Some(&id),
                ..Default::default()
            },
        )
        .await;
        if let Ok(r) = got {
            let st = r.get("status").and_then(Value::as_str).unwrap_or("pending");
            match st {
                "denied" => {
                    if !had {
                        drop_made(home, room, &id);
                    }
                    return Err("the owner denied this request".into());
                }
                "refused" => {
                    if !had {
                        drop_made(home, room, &id);
                    }
                    let why = r.get("reason").and_then(Value::as_str).unwrap_or("invalid");
                    return Err(format!(
                        "the owner's side refused the invite ({why}): ask for a fresh one"
                    ));
                }
                "approved" => {
                    let epoch = r.get("epoch").and_then(Value::as_i64).unwrap_or(0);
                    let wrapped = r
                        .get("keys")
                        .and_then(Value::as_object)
                        .cloned()
                        .unwrap_or_default();
                    let keys = unwrap_keys(
                        &id,
                        room,
                        &wrapped,
                        &pinned.owner_pk,
                        r.get("delegation"),
                        Some(crate::store::now_ms()),
                    )
                    .unwrap_or_default();
                    if epoch < 0 || !keys.contains_key(&epoch.to_string()) {
                        return Err("the relay's approval carried no verified key for the channel's current epoch; refusing".into());
                    }
                    let (epoch, keys) = keep_held(0, &Map::new(), Some(epoch), &keys);
                    return Ok(joined(epoch, keys, false));
                }
                _ => {
                    let owner_nonce = r.get("ownerNonce").and_then(Value::as_str);
                    let already = r.get("revealed").and_then(Value::as_bool).unwrap_or(false);
                    if let Some(on) = owner_nonce.filter(|_| !revealed && !already) {
                        let n = reveal_nonce(&id, room, &pinned.owner_pk, on, r.get("delegation"))
                            .ok_or("the relay passed on an owner signature that doesn't check out: don't let the owner approve this request, and tell them")?;
                        let b = json!({"nonce": n}).to_string();
                        relay_api::call(
                            relay,
                            room,
                            &format!("{path}/reveal"),
                            &Call {
                                method: "POST",
                                body: &b,
                                identity: Some(&id),
                                ..Default::default()
                            },
                        )
                        .await
                        .map_err(|e| e.text())?;
                        revealed = true;
                    }
                }
            }
        }
        if !said_waiting && asked_at.elapsed() > crate::SLOW_STEP {
            said_waiting = true;
            say("asked to join, still waiting to be let in".into());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(format!(
                "{name} asked to join and the owner's side hasn't let it in yet: it can join once the owner's app or a delegated computer opens the request. {}",
                if_listed(name)
            ));
        }
        tokio::time::sleep(POLL).await;
    }
}

/// statusOf: the nonce whose commitment the owner (or its live delegate) signed.
pub fn reveal_nonce(
    id: &Identity,
    room: &str,
    owner_pk: &str,
    owner_nonce: &str,
    delegation: Option<&Value>,
) -> Option<String> {
    let delegate = delegation
        .and_then(|d| read_delegation(d, room, owner_pk))
        .filter(|d| delegation_live(d, crate::store::now_ms()))
        .map(|d| d.delegate);
    let candidates = [
        Some(sas::join_nonce(id, room)),
        sas::signed_join_nonce(id, room),
    ];
    candidates.into_iter().flatten().find(|n| {
        let Some(statement) = sas::commit_to(room, &id.pk, n)
            .and_then(|c| sas::owner_nonce_statement(room, &id.pk, &c))
        else {
            return false;
        };
        kiwi_proto::identity::verify_text(owner_pk, owner_nonce, &statement)
            || delegate
                .as_deref()
                .is_some_and(|d| kiwi_proto::identity::verify_text(d, owner_nonce, &statement))
    })
}

pub fn keep_keys(
    home: &Path,
    room: &str,
    epoch: i64,
    keys: &Map<String, Value>,
) -> Result<(), String> {
    config::update(home, |c| {
        let channels = c.get_mut("channels").and_then(Value::as_object_mut);
        for ch in channels
            .into_iter()
            .flat_map(Map::values_mut)
            .filter_map(Value::as_object_mut)
            .filter(|ch| ch.get("roomId").and_then(Value::as_str) == Some(room))
        {
            let held_keys = ch
                .get("keys")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let held_epoch = ch.get("epoch").and_then(Value::as_i64).unwrap_or(0);
            let (epoch, keys) = keep_held(held_epoch, &held_keys, Some(epoch), keys);
            ch.insert("epoch".into(), json!(epoch));
            ch.insert("keys".into(), Value::Object(keys));
        }
    })
}

/// Keep what a join got in config.json: the channel's keys merged with the ones held
/// (`keepHeld`), or a new channel entry under `alias`.
pub fn keep_in(c: &mut config::Config, alias: &str, relay: &str, room: &str, j: &Joined) {
    super::people::note_left(c, room, &j.id.pk, false);
    let channels = c
        .entry("channels")
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(channels) = channels.as_object_mut() else {
        return;
    };
    let prior = channels
        .get(alias)
        .and_then(Value::as_object)
        .filter(|p| p.get("roomId").and_then(Value::as_str) == Some(room))
        .cloned();
    let mut next = prior.clone().unwrap_or_else(|| {
        let mut m = Map::new();
        m.insert("relay".into(), json!(relay));
        m.insert("as".into(), json!(j.id.name));
        m
    });
    let held_keys = prior
        .as_ref()
        .and_then(|p| p.get("keys"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let held_epoch = prior
        .as_ref()
        .and_then(|p| p.get("epoch"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let (epoch, keys) = keep_held(held_epoch, &held_keys, Some(j.epoch), &j.keys);
    next.insert("roomId".into(), json!(room));
    next.insert("ownerPk".into(), json!(j.owner_pk));
    next.insert("ownerXpk".into(), json!(j.owner_xpk));
    next.insert("epoch".into(), json!(epoch));
    next.insert("keys".into(), Value::Object(keys));
    next.insert("signedKeys".into(), json!(j.signed_keys));
    channels.insert(alias.to_string(), Value::Object(next));
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    pub(crate) const ROOM: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn a_key_file_with_another_name_or_no_key_is_neither_used_nor_replaced() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let owner = serde_json::to_string(&Identity::generate("boss")).unwrap();
        let path = identity_path(h, ROOM, "ash");
        for (text, says) in [
            (owner.as_str(), "doesn't hold ash's key"),
            ("{", "can't be read as a key"),
        ] {
            crate::paths::write_private(&path, text.as_bytes()).unwrap();
            let why = load_identity(h, ROOM, "ash").unwrap_err();
            assert!(why.contains(says), "{why}");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        }
        let (finch, existed) = load_identity(h, ROOM, "finch").unwrap();
        assert!(!existed);
        assert_eq!(
            load_identity(h, ROOM, "finch").map(|(k, e)| (k.pk, e)),
            Ok((finch.pk, true))
        );
    }

    fn wrap_for(owner: &Identity, room: &str, e: &str, member: &Identity, key: &str) -> String {
        let b = seal_to(
            member.xpk.as_ref().unwrap(),
            key,
            &format!("mc/key\n{room}\n{e}"),
        )
        .unwrap();
        let sig = owner
            .sign_text(&format!("kiwi-key\n{room}\n{e}\n{}\n{b}", member.pk))
            .unwrap();
        json!({"box": b, "sig": sig}).to_string()
    }

    /// A relay stand-in: `/info` for `owner`, `/requests` answered by an owner that checks
    /// the invite nonce, shows its half of the code, then lets the joiner in once it reveals.
    pub(crate) async fn relay(
        owner: Identity,
        key: String,
        nonce: String,
    ) -> (String, Arc<Mutex<Vec<String>>>) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            let mut asked: Option<Value> = None;
            let mut revealed = false;
            loop {
                let Ok((mut s, _)) = l.accept().await else {
                    return;
                };
                let mut buf = Vec::new();
                let mut chunk = vec![0u8; 16384];
                loop {
                    let n = s.read(&mut chunk).await.unwrap_or(0);
                    buf.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&buf).to_string();
                    let Some(end) = text.find("\r\n\r\n") else {
                        if n == 0 { break } else { continue }
                    };
                    let len: usize = text[..end]
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse().unwrap_or(0))
                        })
                        .unwrap_or(0);
                    if n == 0 || buf.len() >= end + 4 + len {
                        break;
                    }
                }
                let req = String::from_utf8_lossy(&buf).to_string();
                let line = req.lines().next().unwrap_or("").to_string();
                log.lock().unwrap().push(line.clone());
                let sent: Value =
                    serde_json::from_str(req.split("\r\n\r\n").nth(1).unwrap_or("{}"))
                        .unwrap_or_default();
                let body = if line.contains("/info") {
                    let sig = owner
                        .sign(
                            json!({"room": ROOM, "xpk": owner.xpk, "v": 2})
                                .as_object()
                                .unwrap(),
                        )
                        .unwrap()["sig"]
                        .clone();
                    json!({"ownerPk": owner.pk, "ownerXpk": owner.xpk, "ownerSig": sig})
                } else if line.starts_with(
                    "POST /v1/rooms/0123456789abcdef0123456789abcdef/requests/r1/reveal",
                ) {
                    revealed = true;
                    json!({"ok": true})
                } else if line
                    .starts_with("POST /v1/rooms/0123456789abcdef0123456789abcdef/requests")
                {
                    assert_eq!(sent["invite"], json!(nonce));
                    let pk = sent["pk"].as_str().unwrap();
                    assert!(kiwi_proto::identity::verify_text(
                        pk,
                        sent["isig"].as_str().unwrap(),
                        &format!("kiwi-invite:0123456789abcdef0123456789abcdef:{pk}:{nonce}")
                    ));
                    let opened = kiwi_proto::crypto::open_from(
                        owner.xsk.as_ref().unwrap(),
                        sent["box"].as_str().unwrap(),
                        &request_info(ROOM),
                    )
                    .unwrap();
                    let opened: Value = serde_json::from_str(&opened).unwrap();
                    assert_eq!(opened["name"], "fork-1");
                    assert_eq!(opened["display"], "Fork");
                    asked = Some(sent.clone());
                    json!({"id": "r1"})
                } else if line
                    .starts_with("GET /v1/rooms/0123456789abcdef0123456789abcdef/requests/r1")
                {
                    let a = asked.as_ref().unwrap();
                    let (pk, commit) = (a["pk"].as_str().unwrap(), a["commit"].as_str().unwrap());
                    if !revealed {
                        let on = owner
                            .sign_text(&sas::owner_nonce_statement(ROOM, pk, commit).unwrap())
                            .unwrap();
                        json!({"status": "pending", "ownerNonce": on, "revealed": false})
                    } else {
                        let member = Identity {
                            name: "fork-1".into(),
                            pk: pk.into(),
                            sk: String::new(),
                            xpk: a["xpk"].as_str().map(str::to_string),
                            xsk: None,
                        };
                        json!({"status": "approved", "epoch": 0, "keys": {"0": wrap_for(&owner, ROOM, "0", &member, &key)}})
                    }
                } else {
                    json!({"error": "no"})
                };
                let text = body.to_string();
                let status = if body.get("error").is_some() {
                    "404 Not Found"
                } else {
                    "200 OK"
                };
                let _ = s
                    .write_all(format!("HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}", text.len()).as_bytes())
                    .await;
            }
        });
        (url, seen)
    }

    #[tokio::test]
    async fn an_invite_lets_a_new_seat_in() {
        an_invite_lets_a_seat_in(false).await;
    }

    #[tokio::test]
    async fn a_key_that_was_here_before_is_let_in_anew_and_was_not_made_by_this_join() {
        an_invite_lets_a_seat_in(true).await;
    }

    #[tokio::test]
    async fn who_left_starts_again_with_an_invite_and_a_new_key() {
        for torn in [false, true] {
            starts_again_with_an_invite(torn).await;
        }
    }

    async fn starts_again_with_an_invite(torn: bool) {
        let (home, work) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let h = home.path();
        let fork = Identity::generate("fork-1");
        save_identity(h, ROOM, &fork).unwrap();
        let owner = Identity::generate("owner");
        let key = kiwi_proto::crypto::new_channel_key();
        let now = crate::store::now_ms();
        let lead = Identity::generate("lead");
        let token =
            crate::invite::mint_invite(&lead, ROOM, Some("fork-1"), Some("Fork"), None, now)
                .unwrap();
        let nonce = peek_invite(&token).unwrap().nonce;
        let (url, _) = relay(owner.clone(), key.clone(), nonce).await;
        let main = json!({"relay": url, "roomId": ROOM, "ownerPk": owner.pk, "epoch": 0, "keys": {"0": key}, "as": "lead"});
        let mut cfg = json!({"channels": {"main": main}, "left": {ROOM: [fork.pk]}});
        if torn {
            cfg["aside"] = json!({"mine": "torn"});
        }
        std::fs::write(h.join("config.json"), cfg.to_string()).unwrap();
        let d = crate::Daemon::start(h, crate::Plugins::default())
            .await
            .unwrap();
        let start = |invite: Option<&str>| {
            let mut args =
                json!({"_": ["fork-1"], "channel": "main", "no-worktree": true, "harness": "none"});
            if let Some(token) = invite {
                args["invite"] = json!(token);
            }
            kiwi_ipc::CmdParams {
                path: vec!["agent".into(), "start".into()],
                args: args.as_object().cloned().unwrap(),
                cwd: work.path().to_path_buf(),
                ..Default::default()
            }
        };
        let run = async |c: kiwi_ipc::CmdParams| crate::builtin::cmd(&d.shared, &c).await.unwrap();
        let refused = format!("{:?}", run(start(None)).await.unwrap_err());
        assert!(refused.contains("fork-1 left this channel"), "{refused}");
        run(start(Some(&token))).await.unwrap();

        let cfg = config::load(h).unwrap();
        let (now, existed) = load_identity(h, ROOM, "fork-1").unwrap();
        assert!(existed && now.pk != fork.pk);
        assert!(!super::super::people::has_left(&cfg, ROOM, &now.pk));
        let old = crate::keys::saved_pk(h, ROOM, "fork-1-2");
        assert_eq!(old, torn.then(|| fork.pk.clone()));
        assert_eq!(super::super::people::has_left(&cfg, ROOM, &fork.pk), torn);
        d.shared.stop();
    }

    #[test]
    fn a_made_key_that_cant_be_deleted_is_no_members_key() {
        for (torn, gone) in [(false, true), (true, false)] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let aside = torn.then(|| json!({"mine": "torn"}));
            std::fs::write(h.join("config.json"), json!({"aside": aside}).to_string()).unwrap();
            let (ash, _) = load_invited(h, ROOM, "ash", |_, _| ()).unwrap();
            assert!(super::super::people::has_member_key(h, ROOM, "ash"));
            drop_made(h, ROOM, &ash);
            assert!(!super::super::people::has_member_key(h, ROOM, "ash"));
            assert_eq!(!identity_path(h, ROOM, "ash").exists(), gone);
            let (next, existed) = load_invited(h, ROOM, "ash", |_, _| ()).unwrap();
            assert!(!existed && next.pk != ash.pk);
            assert!(super::super::people::has_member_key(h, ROOM, "ash"));
        }
    }

    #[test]
    fn after_a_stop_while_the_key_is_renewed_the_next_invite_goes_through() {
        for written in [false, true] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let (ash, next) = (Identity::generate("ash"), Identity::generate("ash"));
            save_identity(h, ROOM, &ash).unwrap();
            let cfg = json!({"left": {ROOM: [ash.pk]}});
            std::fs::write(h.join("config.json"), cfg.to_string()).unwrap();
            let seat = super::super::people::SeatKey {
                room: ROOM.into(),
                pk: ash.pk.clone(),
            };
            assert!(expect_key(h, &seat, &next).unwrap());
            if written {
                let mut unsaved = config::load(h).unwrap();
                super::super::key_files::replace_left(h, &mut unsaved, &seat, &next).unwrap();
            }
            let here = if written { &next.pk } else { &ash.pk };
            assert_eq!(crate::keys::saved_pk(h, ROOM, "ash").as_ref(), Some(here));
            assert!(!super::super::people::has_member_key(h, ROOM, "ash"));
            let mut noted = None;
            let (new, existed) =
                load_invited(h, ROOM, "ash", |_, id| noted = Some(id.pk.clone())).unwrap();
            assert!(!existed && new.pk != ash.pk && new.pk != next.pk);
            assert_eq!(noted, Some(new.pk.clone()));
            assert_eq!(crate::keys::saved_pk(h, ROOM, "ash"), Some(new.pk));
            assert!(super::super::people::has_member_key(h, ROOM, "ash"));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_invite_stops_before_it_asks_when_the_key_folder_takes_no_changes() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let fork = Identity::generate("fork-1");
        save_identity(h, ROOM, &fork).unwrap();
        let cfg = json!({"left": {ROOM: [fork.pk]}}).to_string();
        std::fs::write(h.join("config.json"), &cfg).unwrap();
        let (owner, lead) = (Identity::generate("owner"), Identity::generate("lead"));
        let now = crate::store::now_ms();
        let token =
            crate::invite::mint_invite(&lead, ROOM, Some("fork-1"), Some("Fork"), None, now)
                .unwrap();
        let nonce = peek_invite(&token).unwrap().nonce;
        let fp = super::super::info::owner_fingerprint(&owner.pk).unwrap();
        let (url, seen) = relay(owner, kiwi_proto::crypto::new_channel_key(), nonce).await;
        let dir = super::super::key_files::identity_dir(h, ROOM);
        let to = |mode| {
            let mode = std::fs::Permissions::from_mode(mode);
            std::fs::set_permissions(&dir, mode).unwrap();
        };
        to(0o500);
        let made = OnceLock::new();
        let said = join(
            h,
            Ask {
                relay: &url,
                room: ROOM,
                owner_fp: &fp,
                name: "fork-1",
                nick: None,
                invite: Some(&token),
                runs: None,
                card: json!({}),
                wait: Duration::ZERO,
                store: None,
                say: &|_| (),
                made: &made,
            },
        )
        .await
        .unwrap_err();
        to(0o700);
        assert!(said.contains("takes no changes"), "{said}");
        assert!(said.contains(&dir.display().to_string()), "{said}");
        assert!(seen.lock().unwrap().is_empty() && made.get().is_none());
        let after = std::fs::read_to_string(h.join("config.json")).unwrap();
        assert_eq!(after, cfg);
        let there = crate::keys::saved_pk(h, ROOM, "fork-1");
        assert_eq!(there, Some(fork.pk));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    }

    #[test]
    fn an_invite_takes_over_no_key_that_isnt_marked_as_left() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let ash = Identity::generate("ash");
        save_identity(h, ROOM, &ash).unwrap();
        let cfg = json!({"left": {ROOM: ["somebody-else"], "another-room": [ash.pk]}});
        std::fs::write(h.join("config.json"), cfg.to_string()).unwrap();
        let (kept, existed) = load_invited(h, ROOM, "ash", |_, _| ()).unwrap();
        assert!(existed);
        assert_eq!(kept.pk, ash.pk);
        assert!(super::super::people::has_member_key(h, ROOM, "ash"));
    }

    #[test]
    fn whoever_is_kept_in_a_channel_has_not_left_it() {
        for channels in [json!({}), json!("torn")] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let left = json!({"r1": ["fox-pk", "ash-pk"], "r2": ["fox-pk"]});
            let cfg = json!({"channels": channels, "left": left});
            std::fs::write(h.join("config.json"), cfg.to_string()).unwrap();
            let fox = Joined {
                id: Identity {
                    pk: "fox-pk".into(),
                    ..Identity::generate("fox")
                },
                owner_pk: "boss-pk".into(),
                owner_xpk: "boss-xpk".into(),
                epoch: 0,
                keys: Map::new(),
                signed_keys: false,
                resumed: false,
            };
            config::update(h, |c| keep_in(c, "main", "https://x", "r1", &fox)).unwrap();
            let cfg = config::load(h).unwrap();
            assert_eq!(cfg["left"], json!({"r1": ["ash-pk"], "r2": ["fox-pk"]}));
        }
    }

    async fn an_invite_lets_a_seat_in(kept_before: bool) {
        let home = tempfile::tempdir().unwrap();
        if kept_before {
            save_identity(home.path(), ROOM, &Identity::generate("fork-1")).unwrap();
        }
        let owner = Identity::generate("owner");
        let lead = Identity::generate("lead");
        let key = kiwi_proto::crypto::new_channel_key();
        let token = crate::invite::mint_invite(
            &lead,
            ROOM,
            Some("fork-1"),
            Some("Fork"),
            None,
            crate::store::now_ms(),
        )
        .unwrap();
        let invite = peek_invite(&token).unwrap();
        assert_eq!(invite.handle.as_deref(), Some("fork-1"));
        let (url, seen) = relay(owner.clone(), key.clone(), invite.nonce.clone()).await;
        let fp = super::super::info::owner_fingerprint(&owner.pk).unwrap();
        std::fs::write(
            home.path().join("config.json"),
            json!({"channels": {"main": {"relay": url, "roomId": ROOM, "ownerPk": owner.pk, "epoch": 0, "keys": {"0": key}, "as": "lead"}}}).to_string(),
        )
        .unwrap();
        let made = OnceLock::new();
        let j = join(
            home.path(),
            Ask {
                relay: &url,
                room: ROOM,
                owner_fp: &fp,
                name: "fork-1",
                nick: None,
                invite: Some(&token),
                runs: Some(json!({"harness": "claude", "model": "m"})),
                card: json!({"os": "linux"}),
                wait: Duration::from_secs(10),
                store: None,
                say: &|_| (),
                made: &made,
            },
        )
        .await
        .unwrap();
        assert!(!j.resumed);
        assert_eq!(
            made.get().map(|id| &id.pk),
            (!kept_before).then_some(&j.id.pk)
        );
        assert_eq!(j.keys.get("0"), Some(&json!(key)));
        let saved = crate::keys::ProtoKeys {
            home: home.path().to_path_buf(),
        }
        .identity(ROOM, "fork-1")
        .unwrap();
        assert_eq!(saved.pk, j.id.pk);
        config::update(home.path(), |c| keep_in(c, "main", &url, ROOM, &j)).unwrap();
        let cfg = config::load(home.path()).unwrap();
        let ch = config::channel(&cfg, "main").unwrap();
        assert_eq!(ch["as"], "lead");
        assert_eq!(ch["keys"]["0"], json!(key));
        assert_eq!(ch["ownerXpk"], json!(owner.xpk));
        let lines = seen.lock().unwrap().clone();
        assert!(
            lines.iter().any(|l| l
                .starts_with("POST /v1/rooms/0123456789abcdef0123456789abcdef/requests/r1/reveal")),
            "{lines:?}"
        );
    }

    #[tokio::test]
    async fn a_join_that_fails_still_names_the_key_it_made() {
        let home = tempfile::tempdir().unwrap();
        let (owner, lead) = (Identity::generate("owner"), Identity::generate("lead"));
        let token = crate::invite::mint_invite(
            &lead,
            ROOM,
            Some("fork-1"),
            Some("Fork"),
            None,
            crate::store::now_ms(),
        )
        .unwrap();
        let nonce = peek_invite(&token).unwrap().nonce;
        let key = kiwi_proto::crypto::new_channel_key();
        let fp = super::super::info::owner_fingerprint(&owner.pk).unwrap();
        for first in [true, false] {
            let (url, _) = relay(owner.clone(), key.clone(), nonce.clone()).await;
            let made = OnceLock::new();
            let said = join(
                home.path(),
                Ask {
                    relay: &url,
                    room: ROOM,
                    owner_fp: &fp,
                    name: "fork-1",
                    nick: None,
                    invite: Some(&token),
                    runs: None,
                    card: json!({}),
                    wait: Duration::ZERO,
                    store: None,
                    say: &|_| (),
                    made: &made,
                },
            )
            .await
            .unwrap_err();
            assert!(said.ends_with(&if_listed("fork-1")), "{said}");
            let saved = load_identity(home.path(), ROOM, "fork-1").unwrap().0.pk;
            let named = made.get().map(|id| id.pk.clone());
            assert_eq!(named, first.then_some(saved));
        }
    }

    #[test]
    fn peeks_only_invites() {
        assert_eq!(peek_invite("not an invite"), None);
        assert_eq!(peek_invite(&kiwi_proto::b64url(b"{\"what\":\"x\"}")), None);
    }
}
