use crate::Shared;
use crate::hooks::config::{self, Config};
use crate::pairing;
use crate::session::history::Access;
use crate::session::people::has_left;
use crate::session::{info, members};
use kiwi_core::state::types::{MemberKind, Role};
use kiwi_proto::Identity;
use kiwi_proto::crypto::{JoinCode, decode_join_code, owner_fingerprint};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::time::Duration;

pub(crate) const PROOF: &str = "lead";
const LOOK_FOR: Duration = Duration::from_secs(15);
const SEATS_TRIED: usize = 8;

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Led {
    pub room: String,
    pub owner_fp: String,
    pub lead: String,
}

pub(crate) fn digest(args: &Map<String, Value>) -> String {
    let text = kiwi_proto::json::canonical(&Value::Object(args.clone()));
    kiwi_proto::b64url(&Sha256::digest(text.as_bytes()))
}

fn statement(machine: &str, room: &str, id: &str, verb: &str, args: &Map<String, Value>) -> String {
    let said = digest(args);
    format!("kiwi-lead-ask\n{machine}\n{room}\n{id}\n{verb}\n{said}")
}

pub(crate) fn prove(
    lead: &Identity,
    machine: &str,
    room: &str,
    id: &str,
    verb: &str,
    args: &mut Map<String, Value>,
) -> Option<()> {
    let sig = lead.sign_text(&statement(machine, room, id, verb, args))?;
    args.insert(PROOF.into(), json!(format!("{}.{sig}", lead.pk)));
    Some(())
}

pub(crate) fn proven(
    machine: &str,
    id: &str,
    verb: &str,
    args: &Map<String, Value>,
) -> Option<Led> {
    let mut bare = args.clone();
    let proof = bare.shift_remove(PROOF)?;
    let (lead, sig) = proof.as_str()?.split_once('.')?;
    let code = decode_join_code(bare.get("code")?.as_str()?)?;
    let said = statement(machine, &code.room_id, id, verb, &bare);
    kiwi_proto::identity::verify_text(lead, sig, &said).then(|| Led {
        room: code.room_id,
        owner_fp: code.owner_fp,
        lead: lead.to_string(),
    })
}

fn seats_in(home: &Path, code: &JoinCode) -> Vec<Access> {
    let Ok(cfg) = config::load(home) else {
        return Vec::new();
    };
    let here = pairing::read_only(home).ok().flatten();
    let Some(relay) = here.as_ref().and_then(crate::machine_inbox::relay_of) else {
        return Vec::new();
    };
    let channels = cfg.get("channels").and_then(Value::as_object);
    let channel = channels.into_iter().flat_map(Map::values).find_map(|ch| {
        let ch = ch.as_object()?;
        let text = |k: &str| ch.get(k).and_then(Value::as_str);
        let same = text("roomId") == Some(code.room_id.as_str())
            && text("relay").map(|r| r.trim_end_matches('/')) == Some(relay.as_str())
            && owner_fingerprint(text("ownerPk")?).as_deref() == Some(code.owner_fp.as_str());
        same.then_some(ch)
    });
    let Some(channel) = channel else {
        return Vec::new();
    };
    let dir = home
        .join("identities")
        .join(crate::keys::safe(&code.room_id));
    keys_of_members(&cfg, &dir, &code.room_id)
        .filter_map(|id| Access::from_channel(channel, id))
        .take(SEATS_TRIED)
        .collect()
}

/// The newest key first, without those whose member left.
fn keys_of_members(cfg: &Config, dir: &Path, room: &str) -> impl Iterator<Item = Identity> {
    let mut files: Vec<_> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|f| f.path().extension().is_some_and(|e| e == "json"))
        .map(|f| (f.metadata().and_then(|m| m.modified()).ok(), f.path()))
        .collect();
    files.sort();
    files
        .into_iter()
        .rev()
        .filter_map(|(_, f)| serde_json::from_slice(&std::fs::read(f).ok()?).ok())
        .filter(move |id: &Identity| !has_left(cfg, room, &id.pk))
}

async fn leads(shared: &Shared, led: &Led) -> bool {
    let code = JoinCode {
        room_id: led.room.clone(),
        owner_fp: led.owner_fp.clone(),
    };
    let home = shared.home.clone();
    let seats = crate::codex_queue::on_blocking_pool(move || seats_in(&home, &code)).await;
    for mut seat in seats.unwrap_or_default() {
        let Ok(rows) = info::member_rows(&seat).await else {
            continue;
        };
        let all = members::members(&mut seat, &shared.store, &shared.home, &rows, false).await;
        return all.iter().any(|m| {
            m.pk == led.lead
                && m.active
                && !m.unverified
                && m.kind == Some(MemberKind::Agent)
                && m.persona.as_ref().is_some_and(|p| p.role == Role::Lead)
        });
    }
    false
}

pub(crate) async fn still_leads(shared: &Shared, led: &Led) -> bool {
    tokio::time::timeout(LOOK_FOR, Box::pin(leads(shared, led)))
        .await
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use kiwi_proto::crypto::encode_join_code;

    #[test]
    fn a_key_whose_member_left_isnt_asked_with() {
        let dir = tempfile::tempdir().unwrap();
        let ids = ["ann", "bob"].map(Identity::generate);
        for id in &ids {
            let file = dir.path().join(format!("{}.json", id.name));
            std::fs::write(file, json!(id).to_string()).unwrap();
        }
        let cfg = json!({ "left": { "room": [ids[0].pk] } });
        let cfg = cfg.as_object().unwrap();
        let found: Vec<String> = keys_of_members(cfg, dir.path(), "room")
            .map(|id| id.name)
            .collect();
        assert_eq!(found, ["bob"]);
    }

    #[test]
    fn a_leads_word_holds_for_one_ask_to_one_computer_and_nothing_else() {
        let lead = Identity::generate("lead");
        let room = "00112233445566778899aabbccddeeff";
        let code = encode_join_code(&JoinCode {
            room_id: room.into(),
            owner_fp: owner_fingerprint(&lead.pk).unwrap(),
        });
        let args = json!({ "code": code.unwrap(), "handle": "fox" });
        let mut args = args.as_object().unwrap().clone();
        assert_eq!(proven("box", "ask-0001", "stop", &args), None);
        prove(&lead, "box", room, "ask-0001", "stop", &mut args).unwrap();
        let led = proven("box", "ask-0001", "stop", &args).unwrap();
        assert_eq!((led.room.as_str(), &led.lead), (room, &lead.pk));
        assert_eq!(proven("other", "ask-0001", "stop", &args), None);
        assert_eq!(proven("box", "ask-0002", "stop", &args), None);
        assert_eq!(proven("box", "ask-0001", "start", &args), None);
        args.insert("handle".into(), json!("owl"));
        assert_eq!(proven("box", "ask-0001", "stop", &args), None);
    }
}
