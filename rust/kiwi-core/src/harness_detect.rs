//! Which harness runs this process: the pure part of card.ts `detectHarness`.
//!
//! The TypeScript version also walks the process tree (ancestry.ts) for a few harnesses. Walking
//! the tree needs the OS, so the caller does that and passes in the answers as [`ProcessFacts`].
//! This module only applies the same precedence to those facts and the environment.

use std::collections::HashMap;

/// What the process tree and the host say, worked out by the caller.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProcessFacts {
    /// ancestry.ts `piHere`.
    pub pi: bool,
    /// ancestry.ts `mimoHere`.
    pub mimo: bool,
    /// ancestry.ts `kimiCodePid`.
    pub kimi_code: bool,
    /// ancestry.ts `zcodePid`.
    pub zcode: bool,
    /// ancestry.ts `agyHere`.
    pub agy: bool,
    /// ancestry.ts `mcodeAncestor`.
    pub mcode: bool,
    /// seats.ts `onGrokBot`: the host is the grok bot machine.
    pub grok_bot: bool,
}

/// An environment variable counts when it is set and not empty, as JS truthiness does for strings.
fn set(env: &HashMap<String, String>, key: &str) -> bool {
    env.get(key).is_some_and(|v| !v.is_empty())
}

/// card.ts `detectHarness`: the first harness whose marker is present, in this order.
pub fn detect_harness(env: &HashMap<String, String>, facts: &ProcessFacts) -> Option<&'static str> {
    if facts.pi {
        return Some("pi");
    }
    if facts.mimo {
        return Some("mimocode");
    }
    if facts.kimi_code {
        return Some("kimi-code");
    }
    if facts.zcode {
        return Some("zcode");
    }
    if facts.agy {
        return Some("antigravity");
    }
    if facts.mcode {
        return Some("mcode");
    }
    if set(env, "GROK_SESSION_ID") {
        return Some("grok");
    }
    if set(env, "CLAUDECODE") {
        return Some("claude-code");
    }
    if set(env, "CODEX_THREAD_ID") || set(env, "CODEX_SANDBOX") {
        return Some("codex");
    }
    if set(env, "GEMINI_CLI") {
        return Some("gemini");
    }
    if facts.grok_bot {
        return Some("grok-bot");
    }
    if set(env, "CURSOR_AGENT") || set(env, "CURSOR_TRACE_ID") {
        return Some("cursor");
    }
    if set(env, "OPENCODE_SESSION_ID") {
        return Some("opencode");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn no_marker_means_no_harness() {
        assert_eq!(detect_harness(&env(&[]), &ProcessFacts::default()), None);
    }

    #[test]
    fn each_env_marker_names_its_harness() {
        let none = ProcessFacts::default();
        let cases = [
            ("GROK_SESSION_ID", "grok"),
            ("CLAUDECODE", "claude-code"),
            ("CODEX_THREAD_ID", "codex"),
            ("CODEX_SANDBOX", "codex"),
            ("GEMINI_CLI", "gemini"),
            ("CURSOR_AGENT", "cursor"),
            ("CURSOR_TRACE_ID", "cursor"),
            ("OPENCODE_SESSION_ID", "opencode"),
        ];
        for (key, want) in cases {
            assert_eq!(
                detect_harness(&env(&[(key, "x")]), &none),
                Some(want),
                "{key}"
            );
        }
    }

    #[test]
    fn an_empty_marker_is_not_set() {
        assert_eq!(
            detect_harness(&env(&[("CLAUDECODE", "")]), &ProcessFacts::default()),
            None
        );
    }

    #[test]
    fn process_facts_win_over_env_markers() {
        let facts = ProcessFacts {
            pi: true,
            ..Default::default()
        };
        assert_eq!(
            detect_harness(&env(&[("CLAUDECODE", "1")]), &facts),
            Some("pi")
        );
        let facts = ProcessFacts {
            agy: true,
            ..Default::default()
        };
        assert_eq!(
            detect_harness(&env(&[("GROK_SESSION_ID", "1")]), &facts),
            Some("antigravity")
        );
    }

    #[test]
    fn process_facts_keep_their_order() {
        let all = ProcessFacts {
            pi: true,
            mimo: true,
            kimi_code: true,
            zcode: true,
            agy: true,
            mcode: true,
            grok_bot: true,
        };
        assert_eq!(detect_harness(&env(&[]), &all), Some("pi"));
        let rest = ProcessFacts {
            pi: false,
            ..all.clone()
        };
        assert_eq!(detect_harness(&env(&[]), &rest), Some("mimocode"));
        let bot = ProcessFacts {
            grok_bot: true,
            ..Default::default()
        };
        assert_eq!(
            detect_harness(&env(&[("CURSOR_AGENT", "1")]), &bot),
            Some("grok-bot")
        );
    }

    #[test]
    fn env_order_matches_the_typescript_order() {
        let none = ProcessFacts::default();
        assert_eq!(
            detect_harness(&env(&[("CLAUDECODE", "1"), ("CODEX_SANDBOX", "1")]), &none),
            Some("claude-code")
        );
        assert_eq!(
            detect_harness(
                &env(&[("GEMINI_CLI", "1"), ("OPENCODE_SESSION_ID", "1")]),
                &none
            ),
            Some("gemini")
        );
    }
}
