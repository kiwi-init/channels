//! kiwi-proto: the relay wire, byte for byte what `packages/core/src/protocol.ts` and
//! `packages/core/src/crypto.ts` speak. Types and pure functions only: no sockets, no files,
//! no clocks. Every function here is checked against vectors that TypeScript writes.
//!
//! Owner: the proto thread. Contract: see rust/README.md.

pub mod wire;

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
