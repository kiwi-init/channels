//! The Claude Code recipe (src/loop/claude.ts, and `recipeFor("claude")` in recipes.ts): Claude Code
//! takes its first prompt as an argument, writes `<config dir>/sessions/<pid>.json` with its
//! session id and whether it waits for input, and needs no typed first prompt.
// Its tmux parts are unix-only; elsewhere the helpers they use sit idle.
#![cfg_attr(not(unix), allow(unused_imports, dead_code))]

use super::recipe::{Bound, Idle, Launch, Recipe, Started};
use crate::cmds::tools;
use crate::hooks::config;
use kiwi_core::loop_recipes::{ClaudeStart, claude_argv};
#[cfg(unix)]
use kiwi_harness::tmux::claude_session;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub struct Claude {
    env: BTreeMap<String, String>,
}

impl Claude {
    pub fn new(env: &BTreeMap<String, String>) -> Claude {
        Claude { env: env.clone() }
    }

    /// `claudeDir`: `CLAUDE_CONFIG_DIR`, else `~/.claude`.
    fn dir(&self) -> PathBuf {
        claude_dir(&self.env)
    }
}

pub(crate) fn claude_dir(env: &BTreeMap<String, String>) -> PathBuf {
    if let Some(d) = env.get("CLAUDE_CONFIG_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(d);
    }
    let home = env
        .get("HOME")
        .filter(|h| !h.is_empty())
        .cloned()
        .or_else(|| std::env::var("HOME").ok())
        .unwrap_or_default();
    Path::new(&home).join(".claude")
}

impl Recipe for Claude {
    fn harness(&self) -> &'static str {
        "claude"
    }

    fn label(&self) -> &'static str {
        "Claude Code"
    }

    fn program(&self) -> &'static str {
        "claude"
    }

    fn takes_effort(&self) -> bool {
        true
    }

    fn takes_model(&self) -> bool {
        true
    }

    fn argv(&self, l: &Launch) -> Vec<String> {
        claude_argv(&ClaudeStart {
            bin: l.bin,
            model: l.model,
            effort: l.effort,
            prompt: l.prompt,
            ..Default::default()
        })
    }

    /// Installs Claude Code's Kiwi hooks unless they are, or turned off (`KIWI_NO_HOOKS`, or
    /// `claudeHooks: off` in config).
    fn hooks(&self, home: &Path) -> Option<String> {
        if self.env.get("KIWI_NO_HOOKS").is_some_and(|v| !v.is_empty()) {
            return None;
        }
        let cfg = config::load(home).ok()?;
        if cfg.get("claudeHooks").and_then(Value::as_str) == Some("off") {
            return None;
        }
        let env: Map<String, Value> = self
            .env
            .iter()
            .map(|(k, v)| (k.clone(), json!(v)))
            .collect();
        let path = tools::settings_path(&env).ok()?;
        let version = tools::version_of(&env);
        let state = tools::state_at(&path, version).ok()?;
        if kiwi_core::claude_hooks::installed(state) {
            return None;
        }
        let exe = std::env::current_exe().ok()?;
        let bin = tools::stable_bin(&exe).to_string_lossy().into_owned();
        Some(match tools::install_settings(&path, &bin, false, version) {
            Ok(()) => format!("installed: {}", path.display()),
            Err(why) => why,
        })
    }

    #[cfg(not(unix))]
    fn started(&self, _pid: u32, _since: i64, _nonce: &str) -> Option<Started> {
        None
    }

    #[cfg(unix)]
    fn started(&self, pid: u32, _since: i64, _nonce: &str) -> Option<Started> {
        let dir = self.dir();
        let found = claude_session(&dir, pid)?;
        Some(Started {
            id: found.session_id.clone(),
            bound: Bound {
                harness: "claude".into(),
                session: Some(found.session_id),
                pid: Some(pid as u64),
                served: None,
            },
            idle: Box::new(move || match claude_session(&dir, pid) {
                Some(s) => Idle {
                    idle: s.idle,
                    since: s.since.map(|n| n as i64),
                },
                None => Idle::default(),
            }),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argv_follows_the_typescript_recipe() {
        let c = Claude::new(&BTreeMap::new());
        let a = c.argv(&Launch {
            bin: "/bin/claude",
            model: Some("opus"),
            effort: Some("high"),
            prompt: "do T5",
        });
        assert_eq!(
            a,
            [
                "/bin/claude",
                "--model",
                "opus",
                "--effort",
                "high",
                "--",
                "do T5"
            ]
        );
    }

    #[test]
    fn the_session_is_read_from_the_config_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let env: BTreeMap<String, String> = [(
            "CLAUDE_CONFIG_DIR".to_string(),
            tmp.path().to_string_lossy().into_owned(),
        )]
        .into();
        let c = Claude::new(&env);
        assert!(c.started(77, 0, "n").is_none(), "no session file yet");
        std::fs::create_dir_all(tmp.path().join("sessions")).unwrap();
        std::fs::write(
            tmp.path().join("sessions/77.json"),
            r#"{"sessionId":"abc","status":"busy","statusUpdatedAt":5}"#,
        )
        .unwrap();
        let s = c.started(77, 0, "n").unwrap();
        assert_eq!(s.id, "abc");
        assert_eq!(s.bound.session.as_deref(), Some("abc"));
        assert_eq!(s.bound.pid, Some(77));
        assert!(!(s.idle)().idle);
        std::fs::write(
            tmp.path().join("sessions/77.json"),
            r#"{"sessionId":"abc","status":"idle","statusUpdatedAt":9}"#,
        )
        .unwrap();
        assert_eq!(
            (s.idle)(),
            Idle {
                idle: true,
                since: Some(9)
            }
        );
    }

    #[test]
    fn hooks_stay_off_when_asked() {
        let tmp = tempfile::tempdir().unwrap();
        let env: BTreeMap<String, String> = [("KIWI_NO_HOOKS".to_string(), "1".to_string())].into();
        assert_eq!(Claude::new(&env).hooks(tmp.path()), None);
    }
}
