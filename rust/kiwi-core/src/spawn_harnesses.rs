//! Port of packages/core/src/spawn-harnesses.ts: the harnesses `kiwi spawn` can start.

pub const SPAWN_HARNESSES: [&str; 10] = [
    "claude", "codex", "agy", "opencode", "kimi", "grok", "cursor", "mimo", "pi", "mcode",
];

pub fn is_spawn_harness(v: &str) -> bool {
    SPAWN_HARNESSES.contains(&v)
}

pub fn spawn_harness_words() -> String {
    SPAWN_HARNESSES.join(", ")
}

pub fn spawn_harness_flag() -> String {
    SPAWN_HARNESSES.join("|")
}

/// `ACP_ARGS`: how each harness that speaks ACP is started.
pub const ACP_ARGS: [(&str, &[&str]); 7] = [
    ("agy", &["acp"]),
    ("opencode", &["acp"]),
    ("kimi", &["acp"]),
    ("grok", &["agent", "stdio"]),
    ("cursor", &["acp"]),
    ("mimo", &["acp"]),
    ("mcode", &["acp"]),
];

/// `ACP_ARGS[h]`.
pub fn acp_args(h: &str) -> Option<&'static [&'static str]> {
    ACP_ARGS.iter().find(|(k, _)| *k == h).map(|(_, a)| *a)
}

pub fn is_acp_harness(v: &str) -> bool {
    acp_args(v).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn harness_lists() {
        assert!(is_spawn_harness("claude") && !is_spawn_harness("gemini"));
        assert!(is_acp_harness("grok") && !is_acp_harness("claude"));
        assert_eq!(acp_args("grok"), Some(&["agent", "stdio"][..]));
        assert_eq!(
            spawn_harness_words(),
            "claude, codex, agy, opencode, kimi, grok, cursor, mimo, pi, mcode"
        );
        assert!(spawn_harness_flag().starts_with("claude|codex|"));
    }
}
