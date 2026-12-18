//! Signed invites, as `kiwi spawn` and `kiwi invite` mint them: port of `mintInvite` in
//! packages/core/src/invite.ts (without a personality pin, which spawn doesn't send), and
//! of `loadMachine`'s identity for the computer's own signature.

use kiwi_proto::Identity;
use serde_json::{Map, Value, json};
use std::path::Path;

/// INVITE_TTL_MS: an invite lasts a day.
pub const INVITE_TTL_MS: i64 = 24 * 60 * 60_000;
const WHAT: &str = "kiwi-invite";

/// `mintInvite(signer, roomId, { handle })`: a base64url token of the signed invite.
pub fn mint_invite(
    signer: &Identity,
    room_id: &str,
    handle: Option<&str>,
    nick: Option<&str>,
    harness: Option<&str>,
    now: i64,
) -> Option<String> {
    let mut nonce = [0u8; 16];
    getrandom::getrandom(&mut nonce).ok()?;
    let mut o = Map::new();
    o.insert("what".into(), json!(WHAT));
    o.insert("room".into(), json!(room_id));
    o.insert("nonce".into(), json!(kiwi_proto::b64url(&nonce)));
    o.insert("exp".into(), json!(now + INVITE_TTL_MS));
    for (k, v) in [("handle", handle), ("nick", nick), ("harness", harness)] {
        if let Some(v) = v.filter(|v| !v.is_empty()) {
            o.insert(k.into(), json!(v));
        }
    }
    let signed = signer.sign(&o)?;
    Some(kiwi_proto::b64url(
        serde_json::to_string(&Value::Object(signed))
            .ok()?
            .as_bytes(),
    ))
}

/// The computer's own identity, from `machine.json` (or its `.bak`), as `loadMachine` reads it.
pub fn machine_identity(home: &Path) -> Option<Identity> {
    ["machine.json", "machine.json.bak"].iter().find_map(|f| {
        let v: Value = serde_json::from_str(&std::fs::read_to_string(home.join(f)).ok()?).ok()?;
        serde_json::from_value(v.get("identity")?.clone()).ok()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mints_a_signed_invite_for_the_handle() {
        let id = Identity::generate("lead");
        let t = mint_invite(&id, "room1", Some("dev-2"), None, None, 1_000).unwrap();
        let raw = kiwi_proto::from_b64url(&t).unwrap();
        let v: Value = serde_json::from_slice(&raw).unwrap();
        let keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            ["what", "room", "nonce", "exp", "handle", "pk", "sig"]
        );
        assert_eq!(v["exp"], json!(1_000 + INVITE_TTL_MS));
        assert!(kiwi_proto::identity::verify(&v));
    }
}
