//! kiwi-core: channel state and the rules on it. Pure: it folds messages into
//! `ChannelState` and answers questions about it. No I/O, no clocks (callers pass `now`
//! as Unix milliseconds), no randomness. Checked against vectors TypeScript writes from
//! the same fixtures (`vectors/`).
//!
//! Owner: the core thread. Contract: see rust/README.md.

pub mod checkpoint_schedule;
pub mod checks;
pub mod js;
pub mod membership;
pub mod memory;
pub mod needs;
pub mod personality;
pub mod room_rules;
pub mod schedules;
pub mod scopes;
pub mod serde_util;
pub mod state;
pub mod steps;
pub mod wire_tmp;

pub use state::ChannelState;
