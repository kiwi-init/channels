//! Shared channel state, folded from the message log. Port of `packages/core/src/state.ts`
//! and `state/*.ts`.
//!
//! Every client folds the same signed events in the same (relay-assigned) order, so they
//! all agree on who owns which task and what the facts are. Conflicts resolve
//! deterministically: the earlier sequence number wins.

pub mod asks;
pub mod assignments;
pub mod authors;
pub mod checkpoint_asks;
pub mod checks;
pub mod clocks;
pub mod compact;
pub mod duty_notes;
pub mod expiry;
pub mod fold;
pub mod fold_events;
pub mod fold_on;
pub mod github;
pub mod landing_steps;
pub mod lead;
pub mod leases;
pub mod mentions;
pub mod older_edits;
pub mod outside;
pub mod people;
pub mod places;
pub mod repos;
pub mod reset;
pub mod rooms;
pub mod same;
pub mod specs;
pub mod tasks;
#[cfg(test)]
pub(crate) mod test_util;
pub mod times;
pub mod tracked;
pub mod types;

pub use types::*;
