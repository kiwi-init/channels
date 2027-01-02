//! What the brief's "how messages reach you" line and the stop's listener check read from the
//! computer: port of the impure half of src/hooks/reach.ts and the listener check in
//! src/hooks/answer.ts. The words are kiwi-core's (`hook_text::reach`, `hook_text::answer`).

use super::config::Config;
use super::here::Here;
use super::procs::Env;
use super::procs::{self, Procs};
use super::seats::{Listener, tmux_place_from};
use crate::cmds::tools;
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
    // listen.ts: Pi's extension and MiMo's plugin run the listen hook themselves.
    if let Some(h @ ("pi" | "mimo")) = who.harness.as_deref() {
        return crate::cmds::tools::extra_installed(h, &as_map(env));
    }
    if who.harness.as_deref() != Some("claude") {
        return false;
    }
    if claude_version(env).is_some_and(|v| v < REWAKE_SINCE) {
        return false;
    }
    let dir = env
        .get("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| home(env).map(|h| h.join(".claude")));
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

fn home(env: &Env) -> Option<PathBuf> {
    crate::loops::files::home_named(|k| env.get(k).cloned()).map(PathBuf::from)
}

/// A Kimi Code server that runs a seat's Kimi process (TS kimiServer's answer).
pub struct KimiServer {
    pub origin: String,
    pub token: String,
}

/// TS kimiServer (src/kimi-server.ts): the Kimi server in this home that runs `pid`, when the
/// process is alive and the server has its token file.
pub fn kimi_server(env: &Env, pid: u32) -> Option<KimiServer> {
    if !procs::System.alive(pid) {
        return None;
    }
    let home = match env.get("KIMI_CODE_HOME").filter(|v| !v.is_empty()) {
        Some(h) => PathBuf::from(h),
        None => home(env)?.join(".kimi-code"),
    };
    let entries = std::fs::read_dir(home.join("server").join("instances")).ok()?;
    let mine = entries.flatten().find_map(|e| {
        let path = e.path();
        if path.extension().and_then(|x| x.to_str()) != Some("json") {
            return None;
        }
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).ok()?).ok()?;
        (v.get("pid").and_then(Value::as_u64) == Some(u64::from(pid))).then_some(v)
    })?;
    let host = mine.get("host").and_then(Value::as_str)?;
    let port = mine.get("port").and_then(Value::as_u64)?;
    let token = std::fs::read_to_string(home.join("server.token")).ok()?;
    let token = token.trim().to_string();
    if token.is_empty() {
        return None;
    }
    let host = match host {
        "" | "0.0.0.0" | "::" => "127.0.0.1".to_string(),
        h if h.contains(':') => format!("[{h}]"),
        h => h.to_string(),
    };
    Some(KimiServer {
        origin: format!("http://{host}:{port}"),
        token,
    })
}

/// TS kimiSessionHere: the one busy Kimi session whose folder holds `cwd`, asked of the Kimi
/// server that runs `pid`. None when there is no such server, it doesn't answer, or no one
/// session matches.
pub async fn kimi_session_here(
    env: &Env,
    pid: Option<u32>,
    cwd: &std::path::Path,
) -> Option<String> {
    let server = kimi_server(env, pid?)?;
    let url = format!("{}/api/v1/sessions?busy=true", server.origin);
    let auth = format!("Bearer {}", server.token);
    let res = crate::session::http::request(
        &url,
        "GET",
        &[("authorization", auth.as_str())],
        None,
        std::time::Duration::from_secs(3),
    )
    .await
    .ok()?;
    let body: Value = serde_json::from_slice(&res.body).ok()?;
    let real = |p: &str| {
        std::fs::canonicalize(p)
            .map(|x| x.to_string_lossy().into_owned())
            .unwrap_or_else(|_| p.to_string())
    };
    let at = real(&cwd.to_string_lossy());
    let items = body.pointer("/data/items")?.as_array()?;
    let here: Vec<String> = items
        .iter()
        .filter(|s| s.get("busy") == Some(&Value::Bool(true)))
        .filter_map(|s| {
            let id = s.get("id")?.as_str()?;
            let dir = real(s.pointer("/metadata/cwd")?.as_str()?);
            let sep = std::path::MAIN_SEPARATOR;
            let inside = at == dir
                || at.starts_with(&if dir.ends_with(sep) {
                    dir.clone()
                } else {
                    format!("{dir}{sep}")
                });
            inside.then(|| id.to_string())
        })
        .collect();
    (here.len() == 1).then(|| here[0].clone())
}

/// TS kimiServed: the seat is Kimi, its Kimi server runs, and Kiwi's Kimi hooks are installed.
fn kimi_served(env: &Env, who: &Here) -> bool {
    let Some(pid) = who.pid else {
        return false;
    };
    if who.harness.as_deref() != Some("kimi") || kimi_server(env, pid).is_none() {
        return false;
    }
    tools::extra_installed("kimi", &as_map(env))
}

/// The hook's environment as the command code reads it (a JSON object of strings).
pub fn as_map(env: &Env) -> serde_json::Map<String, Value> {
    env.iter()
        .map(|(k, v)| (k.clone(), Value::String(v.clone())))
        .collect()
}

/// What `howMessagesReachYou` reads for a seat. The Pi and MiMo extensions are counted as not
/// installed here.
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
        kimi_served: kimi_served(env, who),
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
    /// A listener of this session (by session id or pid) must be live, looked for again after
    /// a moment before reminding; without `asks` it is only looked for.
    Live { asks: bool },
    /// Grok: one of its background monitors must run the listener, or (`shell`) a shell task
    /// is described as the listener, while a listener of this session is live.
    Grok {
        tasks: Option<Vec<BackgroundTask>>,
        shell: bool,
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
        // TS answer.ts: a Kimi session its own server hosts is woken through that server, so no
        // listener is wanted.
        if h == Some("kimi") && who.pid.is_some_and(|p| kimi_server(env, p).is_some()) {
            return ListenCheck::Skip;
        }
        if h == Some("agy") && tmux_place_from(env).is_some() {
            return ListenCheck::Skip;
        }
        let asked = input.get("stop_hook_active").and_then(Value::as_bool) == Some(true);
        return ListenCheck::Live {
            asks: !(h == Some("agy") && asked),
        };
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
    let raw = input.get("backgroundTasks").unwrap_or(&Value::Null);
    let commands = grok_listen_commands(mc, mc_bin, alias, agent);
    ListenCheck::Grok {
        tasks: kiwi_core::hook_text::answer::background_tasks(raw),
        shell: kiwi_core::hook_text::answer::grok_shell_listens(raw, &commands),
        commands,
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
            shell,
            commands,
        } => {
            grok_monitor_listens(tasks, commands)
                || ((*shell || grok_monitor_joins(tasks))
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

    #[test]
    fn join_promises_a_wake_only_by_a_path_this_daemon_sends() {
        use kiwi_core::hook_text::reach::{how_messages_reach_you, woken_by};
        let tell = |harness: &str, session: &str| {
            let who = Here {
                harness: Some(harness.into()),
                session: Some(session.into()),
                pid: None,
                model: None,
            };
            let facts = reach_facts(&env(&[]), &who, false);
            (
                how_messages_reach_you("kiwi", true, harness_of(&who), &facts),
                woken_by(true, &facts),
            )
        };
        let (codex, codex_by) = tell("codex", "01a1e000-0000-7000-8000-000000000001");
        assert_eq!(
            codex,
            "Kiwi wakes you in this session when a message for you arrives (codex queue). Don't keep a listener running."
        );
        assert_eq!(codex_by.as_deref(), Some("codex queue"));
        let (opencode, opencode_by) = tell("opencode", "ses_1");
        assert_eq!(
            opencode,
            "Kiwi wakes you in this session when a message for you arrives (OpenCode's service). Don't keep a listener running."
        );
        assert_eq!(opencode_by.as_deref(), Some("OpenCode's service"));
        let (unthreaded, unthreaded_by) = tell("codex", "");
        assert!(unthreaded.starts_with(
            "Kiwi can't wake you in this session: Codex didn't say which thread this is."
        ));
        assert_eq!(unthreaded_by, None);
    }
}
