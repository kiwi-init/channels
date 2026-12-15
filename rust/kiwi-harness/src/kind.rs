//! Which harness an agent runs, and how each one is started headless.

use serde::{Deserialize, Serialize};
use std::fmt;
use std::str::FromStr;

/// A harness kiwi can run headless. Same names as `SPAWN_HARNESSES` in
/// `packages/core/src/spawn-harnesses.ts`, in the same order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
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

/// How a harness talks to kiwi once it runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Wire {
    /// `claude -p --input-format stream-json --output-format stream-json`.
    ClaudeStream,
    /// `codex app-server`: JSON-RPC without the `jsonrpc` field, many threads per process.
    CodexAppServer,
    /// The Agent Client Protocol: JSON-RPC 2.0 over stdio.
    Acp,
    /// `pi --mode rpc`: pi's own JSON records.
    PiRpc,
}

impl HarnessKind {
    pub const ALL: [HarnessKind; 10] = [
        HarnessKind::Claude,
        HarnessKind::Codex,
        HarnessKind::Agy,
        HarnessKind::Opencode,
        HarnessKind::Kimi,
        HarnessKind::Grok,
        HarnessKind::Cursor,
        HarnessKind::Mimo,
        HarnessKind::Pi,
        HarnessKind::Mcode,
    ];

    pub fn name(self) -> &'static str {
        match self {
            HarnessKind::Claude => "claude",
            HarnessKind::Codex => "codex",
            HarnessKind::Agy => "agy",
            HarnessKind::Opencode => "opencode",
            HarnessKind::Kimi => "kimi",
            HarnessKind::Grok => "grok",
            HarnessKind::Cursor => "cursor",
            HarnessKind::Mimo => "mimo",
            HarnessKind::Pi => "pi",
            HarnessKind::Mcode => "mcode",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            HarnessKind::Claude => "Claude Code",
            HarnessKind::Codex => "Codex",
            HarnessKind::Agy => "Antigravity CLI",
            HarnessKind::Opencode => "OpenCode",
            HarnessKind::Kimi => "Kimi Code",
            HarnessKind::Grok => "Grok Build",
            HarnessKind::Cursor => "Cursor",
            HarnessKind::Mimo => "MiMo Code",
            HarnessKind::Pi => "pi",
            HarnessKind::Mcode => "MiniMax Code",
        }
    }

    /// The program names to look for on PATH, best first.
    pub fn programs(self) -> &'static [&'static str] {
        match self {
            HarnessKind::Claude => &["claude"],
            HarnessKind::Codex => &["codex"],
            HarnessKind::Agy => &["agy"],
            HarnessKind::Opencode => &["opencode"],
            HarnessKind::Kimi => &["kimi", "kimi-code"],
            HarnessKind::Grok => &["grok"],
            HarnessKind::Cursor => &["cursor-agent", "agent"],
            HarnessKind::Mimo => &["mimo"],
            HarnessKind::Pi => &["pi"],
            HarnessKind::Mcode => &["mcode"],
        }
    }

    pub fn wire(self) -> Wire {
        match self {
            HarnessKind::Claude => Wire::ClaudeStream,
            HarnessKind::Codex => Wire::CodexAppServer,
            HarnessKind::Pi => Wire::PiRpc,
            _ => Wire::Acp,
        }
    }

    /// The arguments that start an ACP server, for the harnesses that speak ACP.
    pub fn acp_args(self) -> Option<&'static [&'static str]> {
        match self {
            HarnessKind::Grok => Some(&["agent", "stdio"]),
            HarnessKind::Agy
            | HarnessKind::Opencode
            | HarnessKind::Kimi
            | HarnessKind::Cursor
            | HarnessKind::Mimo
            | HarnessKind::Mcode => Some(&["acp"]),
            _ => None,
        }
    }

    /// Finds the harness's program in one of the PATH strings given, first hit wins.
    pub fn which(self, paths: &[&str]) -> Option<std::path::PathBuf> {
        for path in paths {
            for program in self.programs() {
                for dir in std::env::split_paths(path) {
                    for name in [program.to_string(), format!("{program}.exe")] {
                        let hit = dir.join(name);
                        if is_executable(&hit) {
                            return Some(hit);
                        }
                    }
                }
            }
        }
        None
    }
}

#[cfg(unix)]
fn is_executable(path: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable(path: &std::path::Path) -> bool {
    path.is_file()
}

impl fmt::Display for HarnessKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.name())
    }
}

impl FromStr for HarnessKind {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        HarnessKind::ALL
            .into_iter()
            .find(|k| k.name() == s)
            .ok_or_else(|| {
                format!(
                    "{s} isn't a harness kiwi runs headless ({})",
                    HarnessKind::ALL.map(|k| k.name()).join(", ")
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_round_trip_and_match_the_typescript_list() {
        let names: Vec<_> = HarnessKind::ALL.iter().map(|k| k.name()).collect();
        assert_eq!(
            names,
            [
                "claude", "codex", "agy", "opencode", "kimi", "grok", "cursor", "mimo", "pi",
                "mcode"
            ]
        );
        for k in HarnessKind::ALL {
            assert_eq!(k.name().parse::<HarnessKind>().unwrap(), k);
        }
        assert!(
            "gemini"
                .parse::<HarnessKind>()
                .unwrap_err()
                .contains("isn't a harness")
        );
    }

    #[test]
    fn each_acp_harness_starts_its_server_the_way_its_docs_say() {
        assert_eq!(HarnessKind::Grok.acp_args(), Some(&["agent", "stdio"][..]));
        for k in [
            HarnessKind::Agy,
            HarnessKind::Opencode,
            HarnessKind::Kimi,
            HarnessKind::Cursor,
            HarnessKind::Mimo,
            HarnessKind::Mcode,
        ] {
            assert_eq!(k.acp_args(), Some(&["acp"][..]));
            assert_eq!(k.wire(), Wire::Acp);
        }
        assert_eq!(HarnessKind::Claude.acp_args(), None);
    }
}
