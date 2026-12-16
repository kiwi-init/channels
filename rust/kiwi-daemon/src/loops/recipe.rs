//! What a loop needs to know about one harness (`Recipe` in src/loop/recipes.ts): how to start
//! it, how to tell its session started, and whether it is idle. The driver is the same for
//! every harness; each harness is one `Recipe`.

use kiwi_harness::process::Sig;
use std::path::Path;
use std::sync::Arc;

/// What a session is started with.
pub struct Launch<'a> {
    pub bin: &'a str,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub prompt: &'a str,
}

/// A harness that types its first prompt shows one of these.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Screen {
    Ready,
    Trust,
    Starting,
}

/// Whether a session waits for input, and since when (ms since the epoch).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Idle {
    pub idle: bool,
    pub since: Option<i64>,
}

/// The session a seat is bound to once it started: `HeldSession` in src/hold.ts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bound {
    pub harness: String,
    pub session: Option<String>,
    pub pid: Option<u64>,
    pub served: Option<String>,
}

/// A session that has started: its id, the seat binding it gives, and how to tell it idle.
pub struct Started {
    pub id: String,
    pub bound: Bound,
    pub idle: Box<dyn Fn() -> Idle + Send + Sync>,
}

pub trait Recipe: Send + Sync {
    fn harness(&self) -> &'static str;
    /// How people read it: "Claude Code".
    fn label(&self) -> &'static str;
    /// The program to find on PATH.
    fn program(&self) -> &'static str;
    fn takes_effort(&self) -> bool;
    fn takes_model(&self) -> bool;
    fn argv(&self, launch: &Launch) -> Vec<String>;
    /// A line added to the first prompt (a harness that needs `kiwi listen` started).
    fn first_line(&self) -> Option<String> {
        None
    }
    fn stop_signal(&self) -> Sig {
        Sig::Term
    }
    /// Installs the harness's Kiwi hooks when they aren't. `Some(note)` is said in the log.
    fn hooks(&self, _home: &Path) -> Option<String> {
        None
    }
    /// For a harness that takes its first prompt typed into its window: what its screen shows.
    fn screen(&self, _text: &str) -> Option<Screen> {
        None
    }
    /// The session the process `pid` started since `since` (ms), told apart by `nonce`.
    fn started(&self, pid: u32, since: i64, nonce: &str) -> Option<Started>;
}

/// The recipe for a loop harness, once it has one. `env` is the environment of the command that
/// started the loop: where a harness keeps its files can follow it. `dir` is the seat's folder,
/// where its sessions start.
pub fn recipe_for(
    harness: &str,
    env: &std::collections::BTreeMap<String, String>,
    dir: &Path,
) -> Option<Arc<dyn Recipe>> {
    match harness {
        "claude" => Some(Arc::new(super::claude::Claude::new(env))),
        "codex" => Some(Arc::new(super::codex::Codex::new(env))),
        "gemini" => Some(Arc::new(super::gemini::Gemini::new(env))),
        "grok" => Some(Arc::new(super::grok::Grok::new(env, dir))),
        "mimo" => Some(Arc::new(super::mimo::Mimo::new(env, dir))),
        "kimi" => Some(Arc::new(super::kimi::Kimi::new(env, dir))),
        "zcode" => Some(Arc::new(super::zcode::Zcode::new(env, dir))),
        _ => None,
    }
}
