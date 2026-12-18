//! Letting this computer's own invited agents in, for an owner who delegated that to it:
//! port of `admitOwn` in packages/core/src/client/delegate.ts (what the TS daemon's
//! admitter runs).
//!
//! A request counts only when the agent sealed it to this computer (`dbox`), carries this
//! computer's cert from the person who delegated, and holds a live invite signed by the
//! owner, this computer or a lead. Anything else (a personality pin, a bare request, a
//! handle already taken, a device-list claim) stays for the owner's app.

use super::history::Access;
use super::join::read_invite;
use super::keys::unwrap_keys;
use super::relay_api::{self, Call, Refusal};
use crate::store::Store;
use kiwi_core::member_record::{self, RecordMember};
use kiwi_core::membership::{RESERVED_NAMES, inline_value};
use kiwi_proto::Identity;
use kiwi_proto::crypto::{key_info, open_from, request_info, seal_to, seal_with};
use kiwi_proto::sas;
use serde_json::{Map, Value, json};
use std::path::Path;

/// What one pass did.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Admitted {
    pub admitted: Vec<String>,
    /// Requests still waiting on a step (the agent's reveal, or the owner).
    pub waiting: usize,
}

fn key_ok(s: &str) -> bool {
    s.len() == 43
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

/// person.ts readMachineCert.
fn read_machine_cert(c: &Value) -> Option<&Map<String, Value>> {
    let x = c.as_object()?;
    let s = |k: &str| x.get(k).and_then(Value::as_str);
    if s("kind") != Some("kiwi-machine-cert") || x.get("v").and_then(Value::as_f64) != Some(1.0) {
        return None;
    }
    let (pk, machine, mxpk) = (s("pk")?, s("machine")?, s("mxpk")?);
    if !key_ok(pk) || !key_ok(machine) || !key_ok(mxpk) || machine == pk {
        return None;
    }
    if s("name")?.chars().count() > 80 || s("label")?.chars().count() > 64 {
        return None;
    }
    if !x.get("at").is_some_and(|a| a.as_i64().is_some()) {
        return None;
    }
    let mut keys: Vec<&str> = x.keys().map(String::as_str).collect();
    keys.sort_unstable();
    if keys.join(",") != "at,kind,label,machine,mxpk,name,pk,sig,v" {
        return None;
    }
    kiwi_proto::identity::verify(c).then_some(x)
}

/// person.ts checkComputer: the cert in a computer claim that vouches for `agent_pk` here.
fn check_computer<'a>(c: &'a Value, room: &str, agent_pk: &str) -> Option<&'a Map<String, Value>> {
    let vouch = c.get("vouch")?.as_str()?;
    let cert = read_machine_cert(c.get("cert")?)?;
    let machine = cert.get("machine")?.as_str()?;
    kiwi_proto::identity::verify_text(machine, vouch, &format!("kiwi-vouch\n{room}\n{agent_pk}"))
        .then_some(cert)
}

/// invite.ts checkInvite, as a delegate sees it.
enum InviteCheck {
    Bare,
    Refuse(&'static str),
    Live {
        nonce: String,
        exp: i64,
        persona: bool,
    },
}

#[allow(clippy::too_many_arguments)]
fn check_invite(
    token: Option<&Value>,
    clear: Option<&str>,
    room: &str,
    owner_pk: &str,
    machine: &str,
    inviters: &[String],
    handle: &str,
    harness: Option<&str>,
    now: i64,
) -> InviteCheck {
    let clear = clear.filter(|c| !c.is_empty());
    if token.is_none() && clear.is_none() {
        return InviteCheck::Bare;
    }
    let Some(invite) = token.and_then(Value::as_str).and_then(read_invite) else {
        return InviteCheck::Refuse("invalid");
    };
    if clear != Some(invite.nonce.as_str()) {
        return InviteCheck::Refuse("invalid");
    }
    if invite.room != room {
        return InviteCheck::Refuse("channel");
    }
    if invite.by != owner_pk && invite.by != machine && !inviters.contains(&invite.by) {
        return InviteCheck::Refuse("invalid");
    }
    if invite.expires_at <= now {
        return InviteCheck::Refuse("expired");
    }
    if invite
        .handle
        .as_deref()
        .is_some_and(|h| h.to_lowercase() != handle.to_lowercase())
    {
        return InviteCheck::Refuse("handle");
    }
    if invite.harness.is_some() && invite.harness.as_deref() != harness {
        return InviteCheck::Refuse("harness");
    }
    InviteCheck::Live {
        nonce: invite.nonce,
        exp: invite.expires_at,
        persona: invite.persona,
    }
}

/// delegate.ts ownAgent: the request's sealed info and this computer's label, when the
/// agent is this computer's own, certified by the person who delegated.
fn own_agent(
    room: &str,
    r: &Value,
    machine: &Identity,
    person: &str,
) -> Option<(Map<String, Value>, String)> {
    let s = |k: &str| r.get(k).and_then(Value::as_str);
    let (pk, xpk, boxed, commit, sig) = (s("pk")?, s("xpk")?, s("box")?, s("commit")?, s("sig")?);
    let signed = json!({"room": room, "pk": pk, "xpk": xpk, "box": boxed, "ts": r.get("ts")?, "commit": commit, "sig": sig});
    if !kiwi_proto::identity::verify(&signed) {
        return None;
    }
    let (dbox, dsig) = (s("dbox")?, s("dsig")?);
    let statement = kiwi_core::delegation::delegate_statement(room, pk, &machine.pk, dbox);
    if !kiwi_proto::identity::verify_text(pk, dsig, &statement) {
        return None;
    }
    let raw = open_from(machine.xsk.as_deref()?, dbox, &request_info(room))?;
    let info: Map<String, Value> = serde_json::from_str(&raw).ok()?;
    if info.contains_key("person") || info.contains_key("pin") {
        return None;
    }
    let cert = check_computer(info.get("computer")?, room, pk)?;
    let c = |k: &str| cert.get(k).and_then(Value::as_str);
    (c("machine") == Some(machine.pk.as_str()) && c("pk") == Some(person))
        .then(|| (info.clone(), c("label").unwrap_or_default().to_string()))
}

fn wrap_for(
    machine: &Identity,
    room: &str,
    e: &str,
    pk: &str,
    xpk: &str,
    key: &str,
) -> Option<String> {
    let b = seal_to(xpk, key, &key_info(room, e.parse().ok()?))?;
    let sig = machine.sign_text(&format!("kiwi-key\n{room}\n{e}\n{pk}\n{b}"))?;
    Some(json!({"box": b, "sig": sig}).to_string())
}

/// One pass over `room`'s join requests as the owner's delegate `machine`.
pub async fn admit_own(
    store: &Store,
    home: &Path,
    relay: &str,
    room: &str,
    owner_pk: &str,
    machine: &Identity,
) -> Result<Admitted, Refusal> {
    let mut out = Admitted::default();
    if machine.xsk.is_none() {
        return Ok(out);
    }
    let me = Call {
        identity: Some(machine),
        ..Default::default()
    };
    let now = crate::store::now_ms();
    let Ok(held) = relay_api::call(relay, room, "/delegation", &me).await else {
        return Ok(out);
    };
    let Some(d) = held.get("d").and_then(|d| {
        kiwi_core::delegation::read_delegation(d, room, owner_pk, kiwi_proto::identity::verify)
    }) else {
        return Ok(out);
    };
    if d.delegate != machine.pk || !kiwi_core::delegation::delegation_live(&d, now) {
        return Ok(out);
    }
    let wrapped = held
        .get("keys")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let keys = unwrap_keys(machine, room, &wrapped, owner_pk, None, None).unwrap_or_default();
    let epoch = held.get("epoch").and_then(Value::as_i64).unwrap_or(0);
    let Some(key) = keys
        .get(&epoch.to_string())
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return Ok(out);
    };
    let list = relay_api::call(
        relay,
        room,
        "/requests",
        &Call {
            identity: Some(machine),
            params: vec![("v", "2".into())],
            ..Default::default()
        },
    )
    .await?;
    let requests = list
        .get("requests")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut members: Option<Vec<RecordMember>> = None;
    for r in &requests {
        let Some((info, label)) = own_agent(room, r, machine, &d.person) else {
            continue;
        };
        let s = |k: &str| r.get(k).and_then(Value::as_str).unwrap_or_default();
        let (id, pk, xpk, commit, version) = (s("id"), s("pk"), s("xpk"), s("commit"), s("sig"));
        let asked = inline_value(info.get("name"), 40);
        if members.is_none() {
            let mut a = Access {
                relay: relay.into(),
                room: room.into(),
                owner_pk: owner_pk.into(),
                epoch,
                keys: keys.clone(),
                id: machine.clone(),
            };
            let rows = super::info::member_rows(&a).await?;
            members = Some(super::members::members(&mut a, store, home, &rows, false).await);
        }
        let roster = members.as_mut().expect("read above");
        let inviters: Vec<String> = roster
            .iter()
            .filter(|m| {
                m.active
                    && !m.unverified
                    && m.kind == Some(kiwi_core::state::types::MemberKind::Agent)
            })
            .filter(|m| {
                m.persona
                    .as_ref()
                    .is_some_and(|p| p.role == kiwi_core::state::types::Role::Lead)
            })
            .map(|m| m.pk.clone())
            .collect();
        let harness = info
            .get("runs")
            .and_then(kiwi_core::membership::read_runs)
            .map(|r| r.harness);
        let check = check_invite(
            info.get("invite"),
            r.get("invite").and_then(Value::as_str),
            room,
            owner_pk,
            &machine.pk,
            &inviters,
            &asked,
            harness.as_deref(),
            now,
        );
        let (nonce, exp) = match check {
            InviteCheck::Refuse("invalid") | InviteCheck::Bare => {
                out.waiting += 1;
                continue;
            }
            InviteCheck::Refuse(reason) => {
                let b = json!({"reason": reason, "version": version}).to_string();
                let _ = relay_api::call(
                    relay,
                    room,
                    &format!("/requests/{id}/refuse"),
                    &Call {
                        method: "POST",
                        body: &b,
                        identity: Some(machine),
                        ..Default::default()
                    },
                )
                .await;
                continue;
            }
            InviteCheck::Live { persona: true, .. } => {
                out.waiting += 1;
                continue;
            }
            InviteCheck::Live { nonce, exp, .. } => (nonce, exp),
        };
        let Some(statement) = sas::owner_nonce_statement(room, pk, commit) else {
            continue;
        };
        if r.get("ownerNonce").and_then(Value::as_str).is_none() {
            if let Some(n) = machine.sign_text(&statement) {
                let b = json!({"nonce": n}).to_string();
                let _ = relay_api::call(
                    relay,
                    room,
                    &format!("/requests/{id}/nonce"),
                    &Call {
                        method: "POST",
                        body: &b,
                        identity: Some(machine),
                        ..Default::default()
                    },
                )
                .await;
            }
            out.waiting += 1;
            continue;
        }
        let Some(reveal) = r.get("reveal").and_then(Value::as_str) else {
            out.waiting += 1;
            continue;
        };
        if sas::commit_to(room, pk, reveal).as_deref() != Some(commit) {
            continue;
        }
        let Some(owner) = roster.iter().find(|m| m.owner).cloned() else {
            continue;
        };
        let lower = asked.to_lowercase();
        if !member_record::name_ok(&asked) || RESERVED_NAMES.contains(&lower.as_str()) {
            continue;
        }
        if roster.iter().any(|m| m.name.to_lowercase() == lower) {
            // The TS delegate picks a free handle here; the owner's app does that for now.
            out.waiting += 1;
            continue;
        }
        let display = inline_value(info.get("display"), 40);
        let mut rec = Map::new();
        rec.insert("room".into(), json!(room));
        rec.insert("member".into(), json!(pk));
        rec.insert("mxpk".into(), json!(xpk));
        rec.insert("name".into(), json!(asked));
        rec.insert("kind".into(), json!("agent"));
        if !display.is_empty() {
            rec.insert("display".into(), json!(display));
        }
        rec.insert(
            "sponsor".into(),
            json!({"user": d.person, "name": owner.display.clone().unwrap_or_else(|| owner.name.clone()), "handle": owner.name}),
        );
        rec.insert("from".into(), json!({"pk": machine.pk, "label": label}));
        rec.insert("at".into(), json!(crate::store::now_ms()));
        let Some(signed) = machine.sign(&rec) else {
            continue;
        };
        let Some(sealed) = seal_with(
            &key,
            &Value::Object(signed).to_string(),
            &member_record::record_ad(room),
        ) else {
            continue;
        };
        let mut wrapped = Map::new();
        for (e, k) in &keys {
            if let Some(w) = k
                .as_str()
                .and_then(|k| wrap_for(machine, room, e, pk, xpk, k))
            {
                wrapped.insert(e.clone(), json!(w));
            }
        }
        let b = json!({
            "pk": pk, "xpk": xpk, "rec": sealed, "keys": wrapped, "request": id,
            "version": version, "invite": {"nonce": nonce, "exp": exp},
        })
        .to_string();
        let ok = relay_api::call(
            relay,
            room,
            "/members",
            &Call {
                method: "POST",
                body: &b,
                identity: Some(machine),
                ..Default::default()
            },
        )
        .await;
        if ok.is_err() {
            continue;
        }
        if let Ok(m) = serde_json::from_value::<RecordMember>(json!({
            "pk": pk, "xpk": xpk, "name": asked, "kind": "agent", "owner": false, "at": 0, "active": true,
        })) {
            roster.push(m);
        }
        out.admitted.push(asked);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::super::join::{Ask, join};
    use super::*;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const ROOM: &str = "00112233445566778899aabbccddeeff";

    #[derive(Default)]
    struct Relay {
        request: Option<Value>,
        owner_nonce: Option<String>,
        reveal: Option<String>,
        approved: Option<Value>,
    }

    fn wrap(by: &Identity, e: &str, to: &Identity, key: &str) -> String {
        wrap_for(by, ROOM, e, &to.pk, to.xpk.as_ref().unwrap(), key).unwrap()
    }

    /// A relay holding one channel: the owner delegated its own agents to `machine`.
    async fn relay(owner: Identity, machine: Identity, d: Value, key: String) -> String {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let st = Arc::new(Mutex::new(Relay::default()));
        let owner_rec = {
            let rec = json!({"room": ROOM, "member": owner.pk, "mxpk": owner.xpk, "name": "jo", "owner": true, "kind": "human", "at": 1});
            let signed = Value::Object(owner.sign(rec.as_object().unwrap()).unwrap()).to_string();
            seal_with(&key, &signed, &member_record::record_ad(ROOM)).unwrap()
        };
        tokio::spawn(async move {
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
                let path = line
                    .split(' ')
                    .nth(1)
                    .unwrap_or("")
                    .split('?')
                    .next()
                    .unwrap_or("")
                    .replace(&format!("/v1/rooms/{ROOM}"), "");
                let post = line.starts_with("POST");
                let sent: Value =
                    serde_json::from_str(req.split("\r\n\r\n").nth(1).unwrap_or("{}"))
                        .unwrap_or_default();
                let body = {
                    let mut g = st.lock().unwrap();

                    match (post, path.as_str()) {
                        (false, "/info") => {
                            let sig = owner
                                .sign(
                                    json!({"room": ROOM, "xpk": owner.xpk, "v": 2})
                                        .as_object()
                                        .unwrap(),
                                )
                                .unwrap()["sig"]
                                .clone();
                            json!({"ownerPk": owner.pk, "ownerXpk": owner.xpk, "ownerSig": sig})
                        }
                        (true, "/requests") => {
                            g.request = Some(sent);
                            json!({"id": "r1"})
                        }
                        (false, "/requests") => {
                            let r = g.request.clone().map(|mut r| {
                                r["id"] = json!("r1");
                                r["ownerNonce"] = json!(g.owner_nonce);
                                r["reveal"] = json!(g.reveal);
                                r
                            });
                            json!({"requests": r.into_iter().filter(|_| g.approved.is_none()).collect::<Vec<_>>()})
                        }
                        (true, "/requests/r1/nonce") => {
                            g.owner_nonce = sent["nonce"].as_str().map(str::to_string);
                            json!({"ok": true})
                        }
                        (true, "/requests/r1/reveal") => {
                            g.reveal = sent["nonce"].as_str().map(str::to_string);
                            json!({"ok": true})
                        }
                        (false, "/requests/r1") => match &g.approved {
                            Some(keys) => {
                                json!({"status": "approved", "epoch": 0, "keys": keys, "delegation": d})
                            }
                            None => {
                                json!({"status": "pending", "ownerNonce": g.owner_nonce, "revealed": g.reveal.is_some(), "delegation": d})
                            }
                        },
                        (false, "/delegation") => {
                            json!({"d": d, "epoch": 0, "keys": {"0": wrap(&owner, "0", &machine, &key)}})
                        }
                        (false, "/members") => {
                            json!({"members": [{"pk": owner.pk, "xpk": owner.xpk, "rec": owner_rec, "e": 0, "active": 1}]})
                        }
                        (true, "/members") => {
                            assert_eq!(sent["request"], "r1");
                            assert!(sent["invite"]["nonce"].is_string());
                            g.approved = Some(sent["keys"].clone());
                            json!({"ok": true})
                        }
                        _ => json!({"error": format!("no {line}")}),
                    }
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
        url
    }

    #[tokio::test]
    async fn this_computer_lets_its_own_invited_agent_in() {
        let home = tempfile::tempdir().unwrap();
        let store = Store::open(&home.path().join("kiwi.db")).unwrap();
        let owner = Identity::generate("jo");
        let person = Identity::generate("person");
        let machine = Identity::generate("machine");
        let key = kiwi_proto::crypto::new_channel_key();
        let now = crate::store::now_ms();
        let cert = Value::Object(
            person
                .sign(json!({"kind": "kiwi-machine-cert", "v": 1, "name": "Jo", "machine": machine.pk, "mxpk": machine.xpk, "label": "laptop", "at": now}).as_object().unwrap())
                .unwrap(),
        );
        std::fs::write(
            home.path().join("machine.json"),
            json!({"identity": machine, "label": "laptop", "relay": "x", "cert": cert}).to_string(),
        )
        .unwrap();
        let d = Value::Object(
            owner
                .sign(json!({"kind": "kiwi-delegation", "v": 1, "room": ROOM, "delegate": machine.pk, "dxpk": machine.xpk, "person": person.pk, "scope": "own-agents", "at": now - 1000, "until": now + 86_400_000}).as_object().unwrap())
                .unwrap(),
        );
        let url = relay(owner.clone(), machine.clone(), d, key.clone()).await;
        let token =
            crate::invite::mint_invite(&owner, ROOM, Some("fork-1"), None, None, now).unwrap();
        let fp = super::super::info::owner_fingerprint(&owner.pk).unwrap();
        let j = join(
            home.path(),
            Ask {
                relay: &url,
                room: ROOM,
                owner_fp: &fp,
                name: "fork-1",
                nick: Some("Fork"),
                invite: Some(&token),
                runs: None,
                card: json!({}),
                wait: Duration::from_secs(15),
                store: Some(&store),
            },
        )
        .await
        .unwrap();
        assert!(!j.resumed);
        assert_eq!(j.keys.get("0"), Some(&json!(key)));
    }
}
