//! Agent identities (identity.ts): an Ed25519 key pair per agent name, plus an
//! X25519 pair that channel keys are wrapped to. Every message an agent sends
//! is signed over its [`canonical`](crate::json::canonical) JSON.
//!
//! Keys are stored as TypeScript stores them: raw public keys and PKCS#8
//! private keys, both base64url.

use crate::b64::{b64url, from_b64url};
use crate::json::canonical;
use crate::random;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// An agent's keys, as kiwi keeps them on disk.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Identity {
    pub name: String,
    /// Raw Ed25519 public key, base64url. Signs everything this agent sends.
    pub pk: String,
    /// PKCS#8 Ed25519 private key, base64url.
    pub sk: String,
    /// X25519 public key: channel keys are wrapped to it when this agent is approved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub xpk: Option<String>,
    /// PKCS#8 X25519 private key, base64url.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub xsk: Option<String>,
}

/// PKCS#8 v1 prefix WebCrypto writes for an Ed25519 private key (OID 1.3.101.112).
const ED25519_PKCS8: [u8; 16] = [
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
];
/// The same for X25519 (OID 1.3.101.110).
const X25519_PKCS8: [u8; 16] = [
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
];

fn pkcs8(prefix: &[u8; 16], seed: &[u8; 32]) -> String {
    let mut der = [0u8; 48];
    der[..16].copy_from_slice(prefix);
    der[16..].copy_from_slice(seed);
    b64url(&der)
}

fn seed_of(prefix: &[u8; 16], sk: &str) -> Option<[u8; 32]> {
    let der = from_b64url(sk)?;
    if der.len() != 48 || der[..16] != prefix[..] {
        return None;
    }
    der[16..].try_into().ok()
}

/// The 32-byte X25519 secret inside a PKCS#8 `xsk`.
pub fn x25519_secret(xsk: &str) -> Option<[u8; 32]> {
    seed_of(&X25519_PKCS8, xsk)
}

fn signing_key(sk: &str) -> Option<SigningKey> {
    Some(SigningKey::from_bytes(&seed_of(&ED25519_PKCS8, sk)?))
}

impl Identity {
    /// A fresh identity with both key pairs.
    pub fn generate(name: &str) -> Identity {
        Identity::from_seeds(name, random(), random())
    }

    /// An identity from chosen secrets (tests and vectors).
    pub fn from_seeds(name: &str, ed: [u8; 32], x: [u8; 32]) -> Identity {
        let key = SigningKey::from_bytes(&ed);
        let xs = x25519_dalek::StaticSecret::from(x);
        Identity {
            name: name.to_string(),
            pk: b64url(key.verifying_key().as_bytes()),
            sk: pkcs8(&ED25519_PKCS8, &ed),
            xpk: Some(b64url(x25519_dalek::PublicKey::from(&xs).as_bytes())),
            xsk: Some(pkcs8(&X25519_PKCS8, &x)),
        }
    }

    /// `withExchangeKey`: add an X25519 pair to an identity that predates membership channels.
    pub fn with_exchange_key(mut self) -> Identity {
        if self.xpk.is_none() || self.xsk.is_none() {
            let x: [u8; 32] = random();
            let xs = x25519_dalek::StaticSecret::from(x);
            self.xpk = Some(b64url(x25519_dalek::PublicKey::from(&xs).as_bytes()));
            self.xsk = Some(pkcs8(&X25519_PKCS8, &x));
        }
        self
    }

    /// `signText`: sign raw text (request authentication). `None` if `sk` isn't a PKCS#8 Ed25519 key.
    pub fn sign_text(&self, text: &str) -> Option<String> {
        Some(b64url(
            &signing_key(&self.sk)?.sign(text.as_bytes()).to_bytes(),
        ))
    }

    /// `sign`: `obj` with `pk` and `sig` added, signing everything else.
    pub fn sign(&self, obj: &Map<String, Value>) -> Option<Map<String, Value>> {
        let key = signing_key(&self.sk)?;
        let mut out = obj.clone();
        out.insert("pk".into(), Value::String(self.pk.clone()));
        let mut unsigned = out.clone();
        unsigned.shift_remove("sig");
        let sig = key.sign(canonical(&Value::Object(unsigned)).as_bytes());
        // Like `{ ...obj, pk, sig }`: a `sig` already in `obj` keeps its place.
        out.insert("sig".into(), Value::String(b64url(&sig.to_bytes())));
        Some(out)
    }
}

/// `verifyText`: whether `sig` is `pk`'s signature over `text`.
pub fn verify_text(pk: &str, sig: &str, text: &str) -> bool {
    let (Some(pk), Some(sig)) = (decoded::<32>(pk), decoded::<64>(sig)) else {
        return false;
    };
    verify_raw(&pk, &sig, text.as_bytes())
}

fn decoded<const N: usize>(s: &str) -> Option<[u8; N]> {
    from_b64url(s)?.try_into().ok()
}

fn verify_raw(pk: &[u8; 32], sig: &[u8; 64], msg: &[u8]) -> bool {
    VerifyingKey::from_bytes(pk).is_ok_and(|k| k.verify(msg, &Signature::from_bytes(sig)).is_ok())
}

/// `verify`: whether `obj.sig` is a valid signature by `obj.pk` over the rest of `obj`.
pub fn verify(signed: &Value) -> bool {
    verify_over(signed, canonical)
}

pub(crate) fn verify_over(signed: &Value, text: impl Fn(&Value) -> String) -> bool {
    let Some(obj) = signed.as_object() else {
        return false;
    };
    let (Some(Value::String(pk)), Some(Value::String(sig))) = (obj.get("pk"), obj.get("sig"))
    else {
        return false;
    };
    let (Some(pk), Some(sig)) = (decoded::<32>(pk), decoded::<64>(sig)) else {
        return false;
    };
    let mut rest = obj.clone();
    rest.shift_remove("sig");
    verify_raw(&pk, &sig, text(&Value::Object(rest)).as_bytes())
}

/// Short, human-checkable fingerprint of a public key.
pub fn fingerprint(pk: &str) -> &str {
    pk.get(..8).unwrap_or(pk)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sign_and_verify() {
        let id = Identity::generate("ann");
        let mut obj = Map::new();
        obj.insert("b".into(), Value::from(1));
        obj.insert("a".into(), Value::from("x"));
        let s = Value::Object(id.sign(&obj).unwrap());
        assert!(verify(&s));
        let mut bad = s.clone();
        bad["a"] = Value::from("y");
        assert!(!verify(&bad));
        let sig = id.sign_text("hi").unwrap();
        assert!(verify_text(&id.pk, &sig, "hi"));
        assert!(!verify_text(&id.pk, &sig, "ho"));
    }
}
