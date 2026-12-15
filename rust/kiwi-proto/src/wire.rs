//! Wire types shared with the relay. The proto thread fills these in from protocol.ts;
//! the names below are the contract other crates build against.

use serde::{Deserialize, Serialize};

/// A room id as the relay names it (hex).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct RoomId(pub String);

/// A member's handle in a channel, like `quick-wren`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Handle(pub String);

/// One event in a room's log, decrypted. `op` and the rest of the fields stay as JSON
/// until the proto thread types every op; kiwi-core folds these into channel state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Event {
    pub seq: u64,
    pub from: Handle,
    pub at: u64,
    pub op: String,
    #[serde(flatten)]
    pub body: serde_json::Map<String, serde_json::Value>,
}
