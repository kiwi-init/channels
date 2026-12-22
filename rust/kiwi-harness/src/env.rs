//! The environment a harness runs with: the daemon's own, minus every other agent session's
//! markers, plus the agent's seat. Port of `agentEnv` (`src/headless/runner.ts`) and
//! `SESSION_MARKERS` (`src/loop/login-argv.ts`).

/// Variables that tell a harness it runs inside another agent's session. Left in, a harness started
/// from inside Claude Code would think it is a sub-agent of that session.
pub const SESSION_MARKERS: &[&str] = &[
    "AI_AGENT",
    "CLAUDECODE",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "CLAUDE_PROJECT_DIR",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_SSE_PORT",
    "CODEX_THREAD_ID",
    "CODEX_SANDBOX",
    "CODEX_SANDBOX_NETWORK_DISABLED",
    "GROK_SESSION_ID",
    "GEMINI_CLI",
    "CURSOR_AGENT",
    "CURSOR_CONVERSATION_ID",
    "CURSOR_TRACE_ID",
    "OPENCODE",
    "OPENCODE_SESSION_ID",
    "PI_CODING_AGENT",
    "MIMOCODE",
    "MIMOCODE_PID",
    "MIMOCODE_SESSION_ID",
    "ZCODE_RUNTIME_ENV",
    "ANTIGRAVITY_AGENT",
    "ANTIGRAVITY_CONVERSATION_ID",
    "ANTIGRAVITY_TRAJECTORY_ID",
    "KIWI_AS",
    "KIWI_LOOP",
    "KIWI_LOOP_TASK",
    "KIWI_HARNESS",
    "KIWI_HEADLESS",
    "KIWI_MODEL",
    "KIWI_PI_PID",
    "KIWI_PI_SESSION",
];

/// Prefixes of variables a hosting session (a cloud sandbox, a bridge) sets for its own children.
const HOST_SESSION: &[&str] = &[
    "REX_",
    "CLAUDE_CODE_BRIDGE_",
    "CLAUDE_CODE_CHILD_",
    "CLAUDE_CODE_MESSAGING_",
    "CLAUDE_CODE_STARTER_",
];

/// Whether a variable belongs to another agent session and must not reach a harness.
pub fn foreign(key: &str) -> bool {
    (SESSION_MARKERS.contains(&key) && !key.starts_with("KIWI_"))
        || HOST_SESSION.iter().any(|p| key.starts_with(p))
}

pub const HEADLESS: &str = "KIWI_HEADLESS";

pub const SHARED_PROCESS: &str = "shared";

const IDENTITY: &[&str] = &[
    "AS",
    "CHANNEL",
    "SEAT_TOKEN",
    "RELAY",
    "HARNESS",
    "MODEL",
    "LOOP",
    "LOOP_TASK",
    "UP",
    "UP_TICKET",
    "HEADLESS",
];

fn kiwi_var(key: &str) -> Option<&str> {
    key.strip_prefix("CHANNELS_")
        .or_else(|| key.strip_prefix("KIWI_"))
}

pub fn thread_env(env: &[(String, String)]) -> impl Iterator<Item = &(String, String)> {
    env.iter().filter(|(k, _)| kiwi_var(k).is_some())
}

pub fn shared_process_env(env: &[(String, String)]) -> Vec<(String, String)> {
    env.iter()
        .filter(|(k, _)| kiwi_var(k).is_none_or(|name| !IDENTITY.contains(&name)))
        .cloned()
        .chain([(HEADLESS.to_owned(), SHARED_PROCESS.to_owned())])
        .collect()
}

/// `parent` without other sessions' variables, then `seat` on top (later wins), with `path_first`
/// put in front of PATH: the folder that holds the agent's `kiwi`.
pub fn agent_env(
    parent: impl IntoIterator<Item = (String, String)>,
    seat: &[(&str, &str)],
    path_first: Option<&str>,
) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = parent.into_iter().filter(|(k, _)| !foreign(k)).collect();
    let path = env
        .iter()
        .find(|(k, _)| k == "PATH")
        .map(|(_, v)| v.clone());
    let mut set = |k: &str, v: String| match env.iter_mut().find(|(have, _)| have == k) {
        Some(slot) => slot.1 = v,
        None => env.push((k.to_owned(), v)),
    };
    if let Some(first) = path_first {
        let joined = match path.filter(|p| !p.is_empty()) {
            Some(p) => format!("{first}{}{p}", if cfg!(windows) { ';' } else { ':' }),
            None => first.to_owned(),
        };
        set("PATH", joined);
    }
    for (k, v) in seat {
        set(k, (*v).to_owned());
    }
    env
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_agents_env_drops_other_sessions_markers_and_carries_the_seat() {
        let parent = [
            ("HOME", "/h"),
            ("CLAUDECODE", "1"),
            ("REX_TOKEN", "x"),
            ("CLAUDE_CODE_BRIDGE_URL", "u"),
            ("KIWI_AS", "old"),
            ("CODEX_THREAD_ID", "t"),
        ]
        .map(|(k, v)| (k.to_owned(), v.to_owned()));
        let env = agent_env(
            parent,
            &[
                ("KIWI_AS", "quick-wren"),
                ("KIWI_CHANNEL", "ch"),
                ("KIWI_HEADLESS", "1"),
            ],
            None,
        );
        let with_path = agent_env(
            [("PATH".to_owned(), "/usr/bin".to_owned())],
            &[],
            Some("/k/bin"),
        );
        assert_eq!(
            with_path,
            [(
                "PATH".to_owned(),
                format!("/k/bin{}/usr/bin", if cfg!(windows) { ';' } else { ':' })
            )]
        );
        let get = |k: &str| {
            env.iter()
                .find(|(have, _)| have == k)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(get("HOME"), Some("/h"));
        assert_eq!(get("CLAUDECODE"), None);
        assert_eq!(get("REX_TOKEN"), None);
        assert_eq!(get("CLAUDE_CODE_BRIDGE_URL"), None);
        assert_eq!(get("CODEX_THREAD_ID"), None);
        assert_eq!(get("KIWI_AS"), Some("quick-wren"));
        assert_eq!(get("KIWI_CHANNEL"), Some("ch"));
    }
}
