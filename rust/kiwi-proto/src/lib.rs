//! kiwi-proto: the relay wire, byte for byte what `packages/core/src/protocol.ts` and
//! `packages/core/src/crypto.ts` speak. Types and pure functions only: no sockets, no files,
//! no clocks (callers pass `now`). The only outside input is OS randomness for keys and IVs.
//!
//! - [`wire`]: WebSocket frames both ways, envelopes, limits.
//! - [`crypto`]: AES-GCM with the room id as AD, deflate packing, X25519 + HKDF key wrapping,
//!   HMAC-SHA256 slots, blobs, join codes.
//! - [`identity`], [`auth`], [`sas`]: Ed25519 identities, signed requests, the join check code.
//! - [`json`]: JSON text exactly as JavaScript writes it, and the canonical form signatures cover.
//! - [`doc`] (feature `doc`): signed, sealed Yjs updates for thread docs, through yrs.
//!
//! Every function here is checked against `vectors/vectors.json`, which
//! `scripts/proto-vectors.ts` writes from the TypeScript; `test/proto-vectors.test.ts`
//! checks the same file against TypeScript.
//!
//! Owner: the proto thread. Contract: see rust/README.md.

pub mod auth;
pub mod b64;
pub mod crypto;
#[cfg(feature = "doc")]
pub mod doc;
pub mod enroll;
pub mod event;
pub mod halves;
pub mod identity;
pub mod json;
pub mod message;
pub mod sas;
pub mod wire;

pub use b64::{b64url, from_b64url};
pub use identity::Identity;

/// What a seal or open can fail with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CryptoError {
    /// The key, nonce or text isn't the size or encoding the wire uses.
    Malformed(&'static str),
    /// Authentication failed: wrong key, wrong room, or tampered text.
    Rejected,
}

impl std::fmt::Display for CryptoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Malformed(what) => write!(f, "malformed {what}"),
            Self::Rejected => f.write_str("rejected"),
        }
    }
}

impl std::error::Error for CryptoError {}

/// Fill a fixed-size array with OS randomness.
pub(crate) fn random<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    getrandom::fill(&mut out).expect("the OS has no randomness to give");
    out
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(DIGITS[(b >> 4) as usize] as char);
        s.push(DIGITS[(b & 15) as usize] as char);
    }
    s
}

pub(crate) fn sha256(data: &[u8]) -> [u8; 32] {
    use sha2::Digest;
    sha2::Sha256::digest(data).into()
}
