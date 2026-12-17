//! kiwi-core: channel state and the rules on it. Pure: it folds messages into
//! `ChannelState` and answers questions about it. No I/O, no clocks (callers pass `now`
//! as Unix milliseconds), no randomness. Checked against vectors TypeScript writes from
//! the same fixtures (`vectors/`).
//!
//! Owner: the core thread. Contract: see rust/README.md.

pub mod agent_brief;
pub mod agent_state;
pub mod agent_states;
pub mod base_wire;
pub mod brief;
pub mod card;
pub mod changes;
pub mod checkpoint_schedule;
pub mod checks;
pub mod claude_hooks;
pub mod cleanup;
pub mod client;
pub mod clock;
pub mod delegation;
pub mod doctor;
pub mod duration;
pub mod duty;
pub mod event_words;
pub mod extra_hooks;
pub mod flow;
pub mod fork_names;
pub mod fork_point;
pub mod format;
pub mod gate_text;
pub mod handles;
pub mod harness_detect;
pub mod harness_inventory;
pub mod hook_text;
pub mod js;
pub mod js_regex;
pub mod js_url;
pub mod lead_lines;
pub mod load;
pub mod loop_recipes;
pub mod loop_work;
pub mod member_record;
pub mod membership;
pub mod memory;
pub mod mover;
pub mod needs;
pub mod outcomes;
pub mod permission;
pub mod personality;
pub mod presence;
pub mod private_room;
pub mod prs;
pub mod query;
pub mod reentry;
pub mod review_check;
pub mod roles;
pub mod room_rules;
pub mod routing;
pub mod routing_text;
pub mod schedules;
pub mod scopes;
pub mod seat_hold;
pub mod send;
pub mod serde_util;
pub mod settings;
pub mod shown;
pub mod since;
pub mod snapshot;
pub mod spawn_harnesses;
pub mod spawn_pref;
pub mod spec_lines;
pub mod stage;
pub mod state;
pub mod status;
pub mod steps;
pub mod task_list;
pub mod task_show;
pub mod task_snapshot;
pub mod text_limit;
pub mod up;
pub mod update;
pub mod versions;
pub mod wake;
pub mod wire;

pub use state::ChannelState;
