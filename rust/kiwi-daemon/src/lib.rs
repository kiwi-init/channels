//! kiwi-daemon: the only kiwi process that stays running. One per kiwi home. It holds the
//! relay link, hosts every agent as a task (seat, inbox, brief, wakes), supervises harness
//! processes through kiwi-harness, owns the store and the agents' worktrees, and answers
//! kiwi-ipc requests on the local socket.
//!
//! Owner: the daemon thread. Contract: see rust/README.md.

pub mod store;

/// Run the daemon in the foreground until it's asked to stop. Returns the exit code.
pub fn run(_args: &[String]) -> i32 {
    eprintln!("kiwi daemon: not built yet in Rust; the TypeScript daemon still runs");
    2
}
