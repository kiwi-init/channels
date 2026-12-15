//! kiwi-harness: starts and talks to the coding-agent programs kiwi runs (Claude Code,
//! Codex, and the rest), one adapter per harness behind one trait. A leaf crate: it knows
//! nothing about channels, relays or seats. kiwi-daemon's supervisor decides when an agent
//! needs its process (work arrived), parks it when idle, and resumes its session.
//!
//! Owner: the harness thread. Contract: see rust/README.md.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// The harnesses kiwi can run, by the names the TypeScript CLI uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HarnessKind {
    Claude,
    Codex,
    Agy,
    Opencode,
    Kimi,
    Grok,
    Cursor,
    Mimo,
    Pi,
    Mcode,
}

/// How to start one agent's session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionSpec {
    pub kind: HarnessKind,
    /// The agent's working folder (its worktree).
    pub dir: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// A session to resume instead of starting fresh.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume: Option<String>,
    /// Extra environment: the agent's KIWI_* seat variables.
    #[serde(default)]
    pub env: Vec<(String, String)>,
}

/// What a running session reports, as in src/headless/session.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentEvent {
    Started { session: String },
    Text { text: String },
    Tool { name: String },
    TurnEnd { ok: bool },
    Exit { code: Option<i32> },
}

/// One harness's adapter.
pub trait Harness: Send + Sync {
    fn kind(&self) -> HarnessKind;
    /// Whether one process can host many sessions (Codex app-server can; Claude Code can't).
    fn shares_process(&self) -> bool {
        false
    }
}
