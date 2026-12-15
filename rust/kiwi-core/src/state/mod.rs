//! Shared channel state, folded from the message log. Port of `packages/core/src/state.ts`
//! and `state/*.ts`.
//!
//! Every client folds the same signed events in the same (relay-assigned) order, so they
//! all agree on who owns which task and what the facts are. Conflicts resolve
//! deterministically: the earlier sequence number wins.

pub mod people;
pub mod types;

pub use types::*;
