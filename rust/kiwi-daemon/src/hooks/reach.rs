//! What the brief's "how messages reach you" line and the stop's listener check read from the
//! computer: port of the impure half of src/hooks/reach.ts and the listener check in
//! src/hooks/answer.ts. The words are kiwi-core's (`hook_text::reach`, `hook_text::answer`).

use super::config::Config;
use super::here::Here;
use super::procs::Env;
use super::seats::{Listener, tmux_place_from};
use kiwi_core::hook_text::answer::{
    BackgroundTask, grok_listen_commands, grok_monitor_joins, grok_monitor_listens,
};
use kiwi_core::hook_text::reach::ReachFacts;
use kiwi_core::wake::{WakeExtensions, WakeHarness, WakeRecord, wake_key, wake_path};
use serde_json::Value;
use std::path::PathBuf;

/// The harness a hook's `Here` names, as kiwi-core knows them.
pub fn harness_of(who: &Here) -> Option<WakeHarness> {
    let h = who.harness.as_deref()?;
    serde_json::from_value(Value::String(h.to_string())).ok()
}

/// TS wakeOn: waking is on for a seat unless config.json's `wakeOff` names it.
pub fn wake_on(cfg: &Config, alias: &str, agent: &str) -> bool {
    let key = wake_key(alias, agent);
    !cfg.get("wakeOff")
        .and_then(Value::as_array)
        .is_some_and(|off| off.iter().any(|k| k.as_str() == Some(key.as_str())))
}

/// TS wakeHooked: the seat is woken through a webhook.
pub fn wake_hooked(cfg: &Config, alias: &str, agent: &str) -> bool {
    cfg.get("wakeHooks")
        .and_then(Value::as_object)
        .and_then(|h| h.get(&wake_key(alias, agent)))
        .is_some_and(|v| !v.is_null() && v != &Value::Bool(false))
}

/// TS contextLineOn.
pub fn context_line_on(cfg: &Config) -> bool {
    cfg.get("contextLine").and_then(Value::as_str) != Some("off")
}

const REWAKE_SINCE: [u64; 3] = [2, 1, 296];
const LISTEN_SECONDS: u64 = 7 * 24 * 3600;
const EVENTS: [&str; 3] = ["SessionStart", "UserPromptSubmit", "Stop"];

/// TS claudeVersion: from AI_AGENT (`claude-code_2-1-300_…`) or CLAUDE_CODE_EXECPATH.
fn claude_version(env: &Env) -> Option<[u64; 3]> {
    let nums =
        |a: &str, b: &str, c: &str| Some([a.parse().ok()?, b.parse().ok()?, c.parse().ok()?]);
    if let Some(rest) = env
        .get("AI_AGENT")
        .and_then(|a| a.strip_prefix("claude-code_"))
    {
        let mut it = rest.splitn(4, ['-', '_']);
        if let (Some(a), Some(b), Some(c), Some(_)) = (it.next(), it.next(), it.next(), it.next()) {
            if let Some(v) = nums(a, b, c) {
                return Some(v);
            }
        }
    }
    let path = env.get("CLAUDE_CODE_EXECPATH")?;
    let mut parts = path.rsplit(['/', '\\']);
    let file = parts.next()?;
    if file != "claude" && file != "claude.exe" {
        return None;
    }
    let mut v = parts.next()?.split('.');
    let (a, b, c) = (v.next()?, v.next()?, v.next()?);
    if v.next().is_some() {
        return None;
    }
    nums(a, b, c)
}

/// TS hooksListen: Claude Code here, new enough to be woken by an async hook, with Kiwi's
/// listening hooks installed in its settings. A listen hook counts when its command ends with
/// ` hook listen # kiwi` and it is async-rewake with the long timeout (TS checks the command
/// names this very binary; the daemon can't tell which binary the hook runs, so it trusts the
/// mark).
pub fn hooks_listen(env: &Env, who: &Here) -> bool {
    if who.harness.as_deref() != Some("claude") {
        return false;
    }
    if claude_version(env).is_some_and(|v| v < REWAKE_SINCE) {
        return false;
    }
    let dir = env
        .get("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| env.get("HOME").map(|h| PathBuf::from(h).join(".claude")));
    let Some(dir) = dir else { return false };
    let Some(settings) = std::fs::read_to_string(dir.join("settings.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
    else {
        return false;
    };
    EVENTS.iter().all(|event| {
        settings
            .pointer(&format!("/hooks/{event}"))
            .and_then(Value::as_array)
            .is_some_and(|entries| {
                entries.iter().any(|x| {
                    x.get("hooks").and_then(Value::as_array).is_some_and(|hs| {
                        hs.iter().any(|h| {
                            let ours = h.get("command").and_then(Value::as_str).is_some_and(|c| {
                                c.len() > 19 && c.ends_with(" hook listen # kiwi")
                            });
                            ours && h.get("asyncRewake") == Some(&Value::Bool(true))
                                && h.get("timeout").and_then(Value::as_u64).unwrap_or(0)
                                    > LISTEN_SECONDS
                        })
                    })
                })
            })
    })
}

/// What `howMessagesReachYou` reads for a seat. Not yet read here: Kimi's server
/// (`kimi_served` is false) and the Pi and MiMo extensions (counted as not installed).
pub fn reach_facts(env: &Env, who: &Here, webhook: bool) -> ReachFacts {
    let harness = harness_of(who);
    let record = harness.map(|h| WakeRecord {
        harness: Some(h),
        session: who.session.clone().filter(|s| !s.is_empty()),
        tmux_pane: tmux_place_from(env).map(|(_, pane)| pane),
        ..WakeRecord::default()
    });
    ReachFacts {
        headless: false,
        kimi_served: false,
        path: wake_path(
            record.as_ref(),
            hooks_listen(env, who),
            webhook,
            WakeExtensions::default(),
        ),
    }
}

/// How the stop hook tells whether the seat's listener runs (TS listenCheck).
#[derive(Clone, Debug)]
pub enum ListenCheck {
    /// Nothing to check: no reminder.
    Skip,
    /// A listener of this session (by session id or pid) must be live; `settles` asks to look
    /// again after a moment before reminding.
    Live { settles: bool },
    /// Grok: one of its background monitors must run the listener.
    Grok {
        tasks: Option<Vec<BackgroundTask>>,
        commands: Vec<String>,
    },
}

pub fn listen_check(
    input: &Value,
    env: &Env,
    who: &Here,
    alias: &str,
    agent: &str,
    mc: &str,
    mc_bin: &str,
) -> ListenCheck {
    let h = who.harness.as_deref();
    if matches!(h, Some("kimi" | "cursor" | "zcode" | "agy")) {
        // TS skips a Kimi with its own server; the daemon doesn't read that yet.
        if h == Some("agy")
            && (input
                .get("stop_hook_active")
                .is_some_and(|v| v.as_bool() == Some(true))
                || tmux_place_from(env).is_some())
        {
            return ListenCheck::Skip;
        }
        return ListenCheck::Live { settles: true };
    }
    if h != Some("grok") {
        return ListenCheck::Skip;
    }
    if input
        .get("stop_hook_active")
        .is_some_and(|v| v.as_bool() == Some(true))
    {
        return ListenCheck::Skip;
    }
    ListenCheck::Grok {
        tasks: kiwi_core::hook_text::answer::background_tasks(
            input.get("backgroundTasks").unwrap_or(&Value::Null),
        ),
        commands: grok_listen_commands(mc, mc_bin, alias, agent),
    }
}

/// Whether the check finds the seat's listener among `listeners`.
pub fn listens(
    check: &ListenCheck,
    listeners: &[Listener],
    who: &Here,
    alias: &str,
    agent: &str,
) -> bool {
    let seat = |l: &&Listener| l.alias == alias && l.agent == agent;
    match check {
        ListenCheck::Skip => true,
        ListenCheck::Live { .. } => listeners.iter().filter(seat).any(|l| {
            (who.session
                .as_deref()
                .is_some_and(|s| !s.is_empty() && l.session.as_deref() == Some(s)))
                || (who.pid.is_some() && l.pid == who.pid)
        }),
        ListenCheck::Grok { tasks: None, .. } => listeners.iter().any(|l| seat(&l)),
        ListenCheck::Grok {
            tasks: Some(tasks),
            commands,
        } => {
            grok_monitor_listens(tasks, commands)
                || (grok_monitor_joins(tasks)
                    && who.session.as_deref().is_some_and(|s| {
                        listeners
                            .iter()
                            .filter(seat)
                            .any(|l| l.session.as_deref() == Some(s))
                    }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Env {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn reads_claude_versions() {
        assert_eq!(
            claude_version(&env(&[("AI_AGENT", "claude-code_2-1-300_x")])),
            Some([2, 1, 300])
        );
        assert_eq!(
            claude_version(&env(&[(
                "CLAUDE_CODE_EXECPATH",
                "/a/versions/2.1.296/claude"
            )])),
            Some([2, 1, 296])
        );
        assert_eq!(claude_version(&env(&[])), None);
    }

    #[test]
    fn waking_follows_config() {
        let mut cfg = Config::new();
        assert!(wake_on(&cfg, "main", "wren"));
        cfg.insert(
            "wakeOff".into(),
            serde_json::json!([wake_key("main", "wren")]),
        );
        assert!(!wake_on(&cfg, "main", "wren"));
        assert!(context_line_on(&cfg));
    }

    #[test]
    fn finds_listen_hooks_in_settings() {
        let dir = std::env::temp_dir().join(format!("kiwi-reach-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let hook = serde_json::json!([{ "hooks": [{ "command": "kiwi hook listen # kiwi", "asyncRewake": true, "timeout": LISTEN_SECONDS + 1 }] }]);
        let settings = serde_json::json!({ "hooks": { "SessionStart": hook, "UserPromptSubmit": hook, "Stop": hook } });
        std::fs::write(dir.join("settings.json"), settings.to_string()).unwrap();
        let who = Here {
            harness: Some("claude".into()),
            session: Some("s".into()),
            pid: None,
            model: None,
        };
        let e = env(&[
            ("CLAUDE_CONFIG_DIR", dir.to_str().unwrap()),
            ("AI_AGENT", "claude-code_2-1-300_x"),
        ]);
        assert!(hooks_listen(&e, &who));
        let old = env(&[
            ("CLAUDE_CONFIG_DIR", dir.to_str().unwrap()),
            ("AI_AGENT", "claude-code_2-1-100_x"),
        ]);
        assert!(!hooks_listen(&old, &who));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
