//! Shared channel state, folded from the message log. Port of `packages/core/src/state.ts`
//! and `state/*.ts`.
//!
//! Every client folds the same signed events in the same (relay-assigned) order, so they
//! all agree on who owns which task and what the facts are. Conflicts resolve
//! deterministically: the earlier sequence number wins.

pub mod authors;
pub mod compact;
pub mod duty_notes;
pub mod expiry;
pub mod github;
pub mod lead;
pub mod leases;
pub mod mentions;
pub mod people;
pub mod repos;
pub mod same;
pub mod times;
pub mod tracked;
pub mod types;

pub use types::*;
