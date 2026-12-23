use crate::b64::{b64url, from_b64url};
use crate::crypto::{hkdf, open_with, seal_with};
use crate::identity::{Identity, x25519_secret};
use crate::sas::nonce_ok;
use crate::{random, sha256};
use x25519_dalek::{PublicKey, StaticSecret};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Side<'a> {
    pub device: &'a str,
    pub dxpk: &'a str,
    pub nonce: &'a str,
}

impl Side<'_> {
    fn ok(&self) -> bool {
        nonce_ok(self.device) && nonce_ok(self.dxpk) && nonce_ok(self.nonce)
    }
}

pub fn new_nonce() -> String {
    b64url(&random::<32>())
}

pub fn commit(asker: Side<'_>) -> Option<String> {
    let Side {
        device,
        dxpk,
        nonce,
    } = asker;
    asker.ok().then(|| {
        b64url(&sha256(
            format!("kiwi-enroll-commit\n{nonce}\n{device}\n{dxpk}").as_bytes(),
        ))
    })
}

fn both(asker: Side<'_>, answerer: Side<'_>) -> Option<String> {
    (asker.ok() && answerer.ok()).then(|| {
        format!(
            "{}\n{}\n{}\n{}\n{}\n{}",
            answerer.nonce, asker.nonce, asker.device, asker.dxpk, answerer.device, answerer.dxpk
        )
    })
}

pub fn digits(asker: Side<'_>, answerer: Side<'_>) -> Option<String> {
    let h = sha256(format!("kiwi-enroll-digits\n{}", both(asker, answerer)?).as_bytes());
    let n = u32::from_be_bytes([h[0], h[1], h[2], h[3]]);
    Some(format!("{:06}", n % 1_000_000))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Slot {
    A,
    B,
}

impl Slot {
    pub fn name(self) -> &'static str {
        match self {
            Slot::A => "a",
            Slot::B => "b",
        }
    }
}

pub struct Mailbox {
    pub id: String,
    secret: [u8; 32],
}

impl Mailbox {
    pub fn between(
        mine: &Identity,
        ask_id: &str,
        asker: Side<'_>,
        answerer: Side<'_>,
    ) -> Option<Mailbox> {
        let theirs = if mine.pk == asker.device {
            answerer.dxpk
        } else {
            asker.dxpk
        };
        let theirs: [u8; 32] = from_b64url(theirs)?.try_into().ok()?;
        let shared = StaticSecret::from(x25519_secret(mine.xsk.as_deref()?)?)
            .diffie_hellman(&PublicKey::from(theirs));
        if !shared.was_contributory() {
            return None;
        }
        let secret = hkdf(
            shared.as_bytes(),
            &format!("kiwi-enroll-mailbox\n{ask_id}\n{}", both(asker, answerer)?),
        );
        let id = b64url(&sha256(
            format!("kiwi-mailbox-id\n{}", b64url(&secret)).as_bytes(),
        ));
        Some(Mailbox { id, secret })
    }

    fn key(&self, slot: Slot) -> String {
        b64url(&hkdf(
            &self.secret,
            &format!("kiwi-mailbox\n{}", slot.name()),
        ))
    }

    fn ad(&self, slot: Slot) -> String {
        format!("kiwi-mailbox\n{}\n{}", self.id, slot.name())
    }

    pub fn seal(&self, slot: Slot, text: &str) -> Option<String> {
        seal_with(&self.key(slot), text, &self.ad(slot))
    }

    pub fn open(&self, slot: Slot, sealed: &str) -> Option<String> {
        open_with(&self.key(slot), sealed, &self.ad(slot))
    }
}

pub fn person_fingerprint(pk: &str) -> Option<String> {
    let hex = crate::hex(&sha256(&from_b64url(pk)?)[..10]);
    Some([0, 4, 8, 12, 16].map(|at| &hex[at..at + 4]).join(" "))
}
