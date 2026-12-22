//! The Grok recipe (src/loop/grok.ts, and `recipeFor("grok")` in recipes.ts): Grok takes its
//! first prompt as an argument and keeps each session in
//! `<GROK_HOME or ~/.grok>/sessions/<folder, URI-encoded>/<uuid v7>/`; the session whose chat or
//! update stream holds the launch's nonce is ours, and its last update says whether it is idle.
//! Kiwi can't wake Grok from outside, so the first prompt also starts its own listener.

use super::files::{self, CLOCK_MS};
use super::recipe::{Bound, Idle, Launch, Recipe, Started};
use crate::hooks::marks::encode_uri_component;
use kiwi_core::hook_text::reach::start_listener;
use kiwi_core::loop_recipes::{GrokStart, grok_argv};
use kiwi_core::wake::WakeHarness;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub struct Grok {
    env: BTreeMap<String, String>,
    dir: PathBuf,
}

impl Grok {
    pub fn new(env: &BTreeMap<String, String>, dir: &Path) -> Grok {
        Grok {
            env: env.clone(),
            dir: dir.to_path_buf(),
        }
    }
}

const WORKING: [&str; 6] = [
    "tool_call",
    "tool_call_update",
    "agent_thought_chunk",
    "agent_message_chunk",
    "user_message_chunk",
    "plan",
];

/// `sessionsOf`.
fn sessions_of(cwd: &Path, env: &BTreeMap<String, String>) -> PathBuf {
    let home = match files::var(env, "GROK_HOME") {
        Some(d) => PathBuf::from(d),
        None => files::home_of(env).join(".grok"),
    };
    home.join("sessions")
        .join(encode_uri_component(&cwd.to_string_lossy()))
}

/// `grokSession`: the session started since `since` whose chat or updates hold the nonce.
fn grok_session(
    env: &BTreeMap<String, String>,
    cwd: &Path,
    nonce: &str,
    since: i64,
) -> Option<(String, PathBuf)> {
    let root = sessions_of(cwd, env);
    for name in files::names(&root) {
        let Some(ms) = files::uuid7_ms(&name) else {
            continue;
        };
        if ms < since - CLOCK_MS {
            continue;
        }
        let dir = root.join(&name);
        if files::holds(&dir.join("chat_history.jsonl"), nonce)
            || files::holds(&dir.join("updates.jsonl"), nonce)
        {
            return Some((name, dir));
        }
    }
    None
}

/// `updateOf`: an update's kind and, for a hook run, its event.
fn update_of(line: &str) -> Option<(String, Option<String>)> {
    let l = files::json_line(line)?;
    let u = l.get("params")?.get("update")?;
    let kind = u.get("sessionUpdate")?.as_str()?.to_string();
    let event = u
        .get("event_name")
        .and_then(Value::as_str)
        .map(str::to_string);
    Some((kind, event))
}

/// `grokIdle`.
pub(crate) fn grok_idle(dir: &Path) -> Idle {
    let file = dir.join("updates.jsonl");
    let since = files::mtime_ms(&file);
    for line in files::tail_lines(&file, files::TAIL_BYTES).iter().rev() {
        let Some((kind, event)) = update_of(line) else {
            continue;
        };
        if kind == "turn_completed"
            || (kind == "hook_execution" && event.as_deref() == Some("stop"))
        {
            return Idle { idle: true, since };
        }
        if WORKING.contains(&kind.as_str()) {
            return Idle { idle: false, since };
        }
    }
    Idle { idle: false, since }
}

impl Recipe for Grok {
    fn harness(&self) -> &'static str {
        "grok"
    }

    fn label(&self) -> &'static str {
        "Grok"
    }

    fn program(&self) -> &'static str {
        "grok"
    }

    fn takes_effort(&self) -> bool {
        true
    }

    fn takes_model(&self) -> bool {
        true
    }

    fn argv(&self, l: &Launch) -> Vec<String> {
        grok_argv(&GrokStart {
            bin: l.bin,
            model: l.model,
            effort: l.effort,
            prompt: l.prompt,
            ..Default::default()
        })
    }

    fn first_line(&self) -> Option<String> {
        start_listener("kiwi", Some(WakeHarness::Grok))
    }

    fn hooks(&self, home: &Path) -> Option<String> {
        files::extra_hooks_note("grok", home, &self.env)
    }

    fn started(&self, pid: u32, since: i64, nonce: &str) -> Option<Started> {
        let (session, dir) = grok_session(&self.env, &self.dir, nonce, since)?;
        Some(Started {
            id: session.clone(),
            bound: Bound {
                harness: "grok".into(),
                session: Some(session),
                pid: Some(pid as u64),
                served: None,
            },
            idle: Box::new(move || grok_idle(&dir)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

    #[test]
    fn argv_and_first_line_follow_the_typescript_recipe() {
        let g = Grok::new(&BTreeMap::new(), Path::new("/w"));
        let a = g.argv(&Launch {
            bin: "/bin/grok",
            model: Some("grok-4"),
            effort: Some("high"),
            prompt: "do T5",
        });
        assert_eq!(
            a,
            [
                "/bin/grok",
                "-m",
                "grok-4",
                "--reasoning-effort",
                "high",
                "--",
                "do T5"
            ]
        );
        assert!(g.first_line().unwrap().contains("monitor tool"));
    }

    #[test]
    fn the_session_holding_the_nonce_is_ours() {
        let tmp = tempfile::tempdir().unwrap();
        let env: BTreeMap<String, String> = [(
            "GROK_HOME".to_string(),
            tmp.path().to_string_lossy().into_owned(),
        )]
        .into();
        let cwd = Path::new("/w/my repo");
        let dir = tmp.path().join("sessions/%2Fw%2Fmy%20repo").join(ID);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("chat_history.jsonl"), "nonce-1").unwrap();
        let up = |k: &str| format!("{{\"params\":{{\"update\":{{\"sessionUpdate\":\"{k}\"}}}}}}\n");
        std::fs::write(dir.join("updates.jsonl"), up("agent_message_chunk")).unwrap();
        let g = Grok::new(&env, cwd);
        let since = 0x0190a1b2c3d4_i64;
        assert!(
            g.started(3, since + 10_000, "nonce-1").is_none(),
            "older than the launch"
        );
        assert!(g.started(3, since, "nonce-2").is_none());
        let s = g.started(3, since, "nonce-1").unwrap();
        assert_eq!(s.id, ID);
        assert!(!(s.idle)().idle);
        std::fs::write(
            dir.join("updates.jsonl"),
            up("agent_message_chunk") + &up("turn_completed"),
        )
        .unwrap();
        assert!((s.idle)().idle);
    }
}
