//! kiwi-harness: starts and talks to the coding-agent programs kiwi runs (Claude Code, Codex, the
//! ACP harnesses, pi, and interactive harnesses in tmux panes), one adapter per harness behind one
//! trait, and the supervisor that runs them for the daemon.
//!
//! A leaf crate: it knows nothing about channels, relays or seats. kiwi-daemon decides what an agent
//! is told and when; the [`Supervisor`] starts a harness only when an agent has work, parks it when
//! idle (the process ends, the session id stays), resumes the session on the next message, revives
//! it after a crash or a hang, and kills whole process groups so nothing is left behind.
//!
//! Layers, bottom up:
//! - [`Harness`]: one sans-IO state machine per protocol ([`claude`], [`codex`], [`acp`], [`pi`]).
//!   Fed lines, it answers with lines to write and [`AgentEvent`]s. Unit-tested without processes.
//! - [`process`]: a child in its own process group, its stdout as lines, a group kill.
//! - [`mux`]: many Codex threads on one `codex app-server`.
//! - [`tmux`]: interactive harnesses driven by typing into a tmux pane (unix only).
//! - [`supervisor`]: the actor the daemon talks to.
//!
//! Owner: the harness thread. Contract: see rust/README.md.

pub mod acp;
pub mod claude;
pub mod claude_session;
pub mod claude_transcript;
pub mod codex;
pub mod env;
pub mod kind;
pub mod mux;
pub mod pi;
pub mod process;
pub mod protocol;
pub mod quiet;
pub mod rpc;
pub mod spec;
pub mod supervisor;
pub mod telling;
#[cfg(unix)]
pub mod tmux;

#[cfg(test)]
mod testkit;

pub use kind::{HarnessKind, Wire};
pub use protocol::{Harness, Out};
pub use quiet::Quiet;
pub use spec::{AgentEvent, Capabilities, Image, Permission, Said, SessionSpec, TurnUsage};
pub use supervisor::{Knobs, Reminder, Run, SupEvent, Supervisor};
pub use telling::{Change, Instructions, Part, Refused, Told};

/// The adapter for a spec's harness, for a session in a process of its own.
pub fn adapter(spec: &SessionSpec) -> Box<dyn Harness> {
    match spec.kind.wire() {
        Wire::ClaudeStream => Box::new(claude::Claude::new(spec)),
        Wire::CodexAppServer => Box::new(codex::Codex::new(spec)),
        Wire::PiRpc => Box::new(pi::Pi::new(spec)),
        Wire::Acp => Box::new(acp::Acp::new(spec)),
    }
}

/// The command line that starts a spec's harness headless.
pub fn argv(spec: &SessionSpec) -> Vec<String> {
    match spec.kind.wire() {
        Wire::ClaudeStream => claude::argv(spec),
        Wire::CodexAppServer => codex::argv(spec),
        Wire::PiRpc => pi::argv(spec),
        Wire::Acp => acp::argv(spec.kind, &spec.bin_str()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_adapter_and_argv_follow_the_harness() {
        let words: Vec<String> = HarnessKind::ALL
            .iter()
            .map(|k| {
                let spec = SessionSpec::new(*k, "/bin/x", "/w", "hi");
                assert_eq!(adapter(&spec).kind(), *k);
                argv(&spec)[1..3.min(argv(&spec).len())].join(" ")
            })
            .collect();
        assert_eq!(
            words,
            [
                "-p --input-format",
                "app-server",
                "acp",
                "acp",
                "acp",
                "agent stdio",
                "acp",
                "acp",
                "--mode rpc",
                "acp"
            ]
        );
    }
}
