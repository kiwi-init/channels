//! Wire types shared with the relay (protocol.ts): the WebSocket frames both
//! ways, stored envelopes, and the limits the relay enforces.
//!
//! Field names serialize exactly as TypeScript writes them (camelCase), and
//! optional fields are left out rather than written as `null`.

use serde::{Deserialize, Serialize};

pub use crate::event::*;
pub use crate::message::*;

/// Longest ciphertext the relay stores (base64url characters).
pub const MAX_CT_LENGTH: usize = 512 * 1024;
pub const MAX_IV_LENGTH: usize = 64;
pub const MAX_BODY_LENGTH: usize = 100_000;
pub const PAGE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_SNAPSHOT_LENGTH: usize = 1536 * 1024;
pub const SNAPSHOT_EVERY: u64 = 500;
pub const MAX_IMAGE_BYTES: usize = 256 * 1024;
pub const MAX_ICON_BYTES: usize = 32 * 1024;
pub const MAX_PICTURE_BYTES: usize = 24 * 1024;
pub const MAX_IMAGES: usize = 8;
pub const MAX_EPH_LENGTH: usize = 4 * 1024;
pub const MAX_DOC_SNAP_LENGTH: usize = 2 * 1024 * 1024;
pub const DOC_COMPACT_BYTES: usize = 256 * 1024;
pub const DOC_COMPACT_UPDATES: usize = 500;
pub const MAX_DOC_LOG_BYTES: usize = 1024 * 1024;
pub const MAX_DOC_LOG_UPDATES: usize = 5_000;
pub const MAX_DOC_THREADS: usize = 32;
pub const PAGE_LIMIT: usize = 1_000;
pub const AFTER_SKEW_MS: u64 = 10_000;
pub const MAX_FILE_BYTES: usize = 25 * 1024 * 1024;
pub const FILE_PIECE_BYTES: usize = 1024 * 1024;
pub const MAX_FILES: usize = 8;
/// A sealed file piece: the piece, its IV and its tag.
pub const MAX_BLOB_BYTES: usize = FILE_PIECE_BYTES + 28;

/// WebSocket subprotocol. Clients offer `[WS_PROTOCOL, token]`; the relay answers with this alone.
pub const WS_PROTOCOL: &str = "channel-one.v1";
/// Heartbeat frames. The relay answers these without waking the room.
pub const PING: &str = r#"{"t":"ping"}"#;
pub const PONG: &str = r#"{"t":"pong"}"#;

/// WebSocket close codes the relay uses for membership changes.
pub const CLOSE_REMOVED: u16 = 4403;
pub const CLOSE_CLOSED: u16 = 4410;

/// A room id as the relay names it (hex).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct RoomId(pub String);

/// A member's handle in a channel, like `quick-wren`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Handle(pub String);

/// One event in a room's log, decrypted. `op` and the rest of the fields stay as JSON
/// until the typed `Message`/`Event` land; kiwi-core folds these into channel state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Event {
    pub seq: u64,
    pub from: Handle,
    pub at: u64,
    pub op: String,
    #[serde(flatten)]
    pub body: serde_json::Map<String, serde_json::Value>,
}

/// How far one member has read: a seq and when it got there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadMark {
    pub pk: String,
    pub seq: u64,
    pub at: i64,
}

impl ReadMark {
    /// `wellFormedRead`: a read mark as it came off the wire, or `None`.
    pub fn well_formed(x: &serde_json::Value) -> Option<ReadMark> {
        let pk = x.get("pk")?.as_str()?;
        let seq = safe_int(x.get("seq")?)?;
        let at = safe_int(x.get("at")?)?;
        (pk.len() <= 64 && seq > 0).then(|| ReadMark {
            pk: pk.into(),
            seq: seq as u64,
            at,
        })
    }
}

const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// `Number.isSafeInteger`.
pub fn safe_int(v: &serde_json::Value) -> Option<i64> {
    let x = v.as_f64()?;
    (x.fract() == 0.0 && x.abs() <= MAX_SAFE).then_some(x as i64)
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// Frames the relay sends over the WebSocket.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t")]
pub enum ServerFrame {
    /// A stored message.
    #[serde(rename = "msg")]
    Msg {
        seq: u64,
        ts: i64,
        iv: String,
        ct: String,
        /// Key epoch: which channel key sealed this message.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        e: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        occ: Option<String>,
    },
    /// Relayed to the other sockets, never stored.
    #[serde(rename = "eph")]
    Eph { iv: String, ct: String },
    #[serde(rename = "ready")]
    Ready { head: u64, more: bool },
    #[serde(rename = "ack")]
    Ack {
        id: String,
        seq: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ts: Option<i64>,
        #[serde(default, skip_serializing_if = "is_false")]
        compact: bool,
    },
    #[serde(rename = "err")]
    Err {
        error: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tag: Option<String>,
        /// Seconds to wait, as the relay wrote it.
        #[serde(
            default,
            rename = "retryAfter",
            skip_serializing_if = "Option::is_none"
        )]
        retry_after: Option<serde_json::Number>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        th: Option<String>,
    },
    /// The member list changed; refetch it.
    #[serde(rename = "roster")]
    Roster,
    /// The channel key rotated; fetch the new one.
    #[serde(rename = "epoch")]
    Epoch { epoch: u64 },
    /// Someone asked to join; the owner should look.
    #[serde(rename = "request")]
    Request,
    /// The channel's info changed (its icon); refetch it.
    #[serde(rename = "info")]
    Info,
    /// A member has read everything up to `seq`.
    #[serde(rename = "read")]
    Read(ReadMark),
    /// On connect, before ready: how far each member has read.
    #[serde(rename = "reads")]
    Reads { reads: Vec<ReadMark> },
    #[serde(rename = "page")]
    Page,
    #[serde(rename = "head")]
    Head { seq: u64, ts: i64 },
    #[serde(rename = "doc")]
    Doc(DocEnvelope),
    #[serde(rename = "doc.ready")]
    DocReady { th: String, head: u64 },
    #[serde(rename = "checkpoint")]
    Checkpoint { occurrence: String, due: i64 },
    #[serde(rename = "pong")]
    Pong,
}

/// A stored doc update as the relay sends it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocEnvelope {
    pub th: String,
    pub dseq: u64,
    pub ts: i64,
    pub iv: String,
    pub ct: String,
    pub e: u64,
    #[serde(default, skip_serializing_if = "is_false")]
    pub snap: bool,
}

/// Frames a client sends over the WebSocket. `send` is stored and gets a
/// sequence number; `eph` is relayed to the other sockets and never stored.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t")]
pub enum ClientFrame {
    #[serde(rename = "send")]
    Send {
        id: String,
        iv: String,
        ct: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        e: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cid: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        wake: Option<Vec<String>>,
    },
    #[serde(rename = "eph")]
    Eph { iv: String, ct: String },
    /// This member has read up to `seq`.
    #[serde(rename = "read")]
    Read { seq: u64 },
    #[serde(rename = "more")]
    More { since: u64 },
    #[serde(rename = "doc")]
    Doc {
        id: String,
        th: String,
        iv: String,
        ct: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        e: Option<u64>,
    },
    #[serde(rename = "doc.snap")]
    DocSnap {
        id: String,
        th: String,
        upto: u64,
        iv: String,
        ct: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        e: Option<u64>,
    },
    #[serde(rename = "doc.sub")]
    DocSub { th: String, since: u64 },
    #[serde(rename = "doc.unsub")]
    DocUnsub { th: String },
    #[serde(rename = "ping")]
    Ping,
}

/// A doc thread id: 22 base64url characters.
pub fn thread_ok(x: &str) -> bool {
    x.len() == 22
        && x.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

/// `wellFormedSendId`: a slot or send id, 16 to 64 base64url characters.
pub fn send_id_ok(x: &str) -> bool {
    (16..=64).contains(&x.len())
        && x.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

/// Why a key left the channel, as the relay words it in an error.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GoneHow {
    Owner,
    Left,
}

pub const GONE_OWNER: &str = "the owner removed this key";
pub const GONE_LEFT: &str = "this key left the channel";

/// `goneHow`.
pub fn gone_how(text: &str) -> Option<GoneHow> {
    if text.contains(GONE_OWNER) {
        Some(GoneHow::Owner)
    } else if text.contains(GONE_LEFT) {
        Some(GoneHow::Left)
    } else {
        None
    }
}
