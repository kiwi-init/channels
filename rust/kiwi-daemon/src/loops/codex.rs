//! The Codex recipe (src/loop/codex.ts, and `recipeFor("codex")` in recipes.ts): Codex takes its
//! first prompt as an argument and writes a rollout per thread under
//! `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-…-<uuid v7>.jsonl`; the rollout that holds the
//! launch's nonce is the session, and its last turn event says whether it is idle.

use super::files::{self, CLOCK_MS};
use super::recipe::{Bound, Idle, Launch, Recipe, Started};
use kiwi_core::loop_recipes::{CodexStart, codex_argv};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub struct Codex {
    env: BTreeMap<String, String>,
}

impl Codex {
    pub fn new(env: &BTreeMap<String, String>) -> Codex {
        Codex { env: env.clone() }
    }
}

/// `codexHome`: `CODEX_HOME`, else `~/.codex`.
fn codex_home(env: &BTreeMap<String, String>) -> PathBuf {
    match files::var(env, "CODEX_HOME") {
        Some(d) => PathBuf::from(d),
        None => files::home_of(env).join(".codex"),
    }
}

/// `dayDir`: the rollout folder for the local day of `at` (ms).
fn day_dir(sessions: &Path, at: i64) -> PathBuf {
    let Ok(t) = jiff::Timestamp::from_millisecond(at) else {
        return sessions.to_path_buf();
    };
    let d = t.to_zoned(jiff::tz::TimeZone::system());
    sessions
        .join(d.year().to_string())
        .join(format!("{:02}", d.month()))
        .join(format!("{:02}", d.day()))
}

fn hex(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The `THREAD` pattern: a rollout name ending in a v7 uuid. Gives the thread id and the ms its
/// uuid was made at.
fn thread_of(name: &str) -> Option<(String, i64)> {
    let stem = name
        .strip_suffix(".jsonl")
        .or_else(|| name.strip_suffix(".JSONL"))?;
    if stem.len() < 37 || !stem.is_char_boundary(stem.len() - 37) {
        return None;
    }
    let tail = &stem[stem.len() - 37..];
    let id = tail.strip_prefix('-')?;
    let parts: Vec<&str> = id.split('-').collect();
    let lens = [8, 4, 4, 4, 12];
    if parts.len() != 5 || parts.iter().zip(lens).any(|(p, n)| p.len() != n || !hex(p)) {
        return None;
    }
    if !parts[2].starts_with('7') {
        return None;
    }
    let ms = i64::from_str_radix(&format!("{}{}", parts[0], parts[1]), 16).ok()?;
    Some((id.to_string(), ms))
}

/// `codexThread`: the rollout started since `since` that holds the nonce.
fn codex_thread(
    env: &BTreeMap<String, String>,
    nonce: &str,
    since: i64,
    now: i64,
) -> Option<(String, PathBuf)> {
    let sessions = codex_home(env).join("sessions");
    let mut dirs = vec![day_dir(&sessions, since - CLOCK_MS)];
    let today = day_dir(&sessions, now);
    if !dirs.contains(&today) {
        dirs.push(today);
    }
    for dir in dirs {
        for name in files::names(&dir) {
            let Some((thread, ms)) = thread_of(&name) else {
                continue;
            };
            if ms < since - CLOCK_MS {
                continue;
            }
            let rollout = dir.join(&name);
            if files::holds(&rollout, nonce) {
                return Some((thread, rollout));
            }
        }
    }
    None
}

/// `codexTurn` (src/harness.ts) reduced to idle: the newest turn event of the rollout.
fn turn_idle(rollout: &Path) -> bool {
    for line in files::tail_lines(rollout, 128 * 1024).iter().rev() {
        if line.trim().is_empty() {
            continue;
        }
        let Some(l) = files::json_line(line) else {
            continue;
        };
        let t = l
            .get("payload")
            .and_then(|p| p.get("type"))
            .and_then(Value::as_str)
            .or_else(|| l.get("type").and_then(Value::as_str));
        match t {
            Some("task_complete" | "turn_aborted") => return true,
            Some(
                "function_call" | "custom_tool_call" | "task_started" | "agent_reasoning"
                | "reasoning" | "message",
            ) => return false,
            _ => {}
        }
    }
    false
}

/// `codexIdle`.
fn codex_idle(rollout: &Path) -> Idle {
    Idle {
        idle: turn_idle(rollout),
        since: files::mtime_ms(rollout),
    }
}

impl Recipe for Codex {
    fn harness(&self) -> &'static str {
        "codex"
    }

    fn label(&self) -> &'static str {
        "Codex"
    }

    fn program(&self) -> &'static str {
        "codex"
    }

    fn takes_effort(&self) -> bool {
        true
    }

    fn takes_model(&self) -> bool {
        true
    }

    fn argv(&self, l: &Launch) -> Vec<String> {
        codex_argv(&CodexStart {
            bin: l.bin,
            model: l.model,
            effort: l.effort,
            prompt: l.prompt,
            ..Default::default()
        })
    }

    fn hooks(&self, home: &Path) -> Option<String> {
        files::extra_hooks_note("codex", home, &self.env)
    }

    fn started(&self, pid: u32, since: i64, nonce: &str) -> Option<Started> {
        let now = crate::hooks::config::now_ms();
        let (thread, rollout) = codex_thread(&self.env, nonce, since, now)?;
        Some(Started {
            id: thread.clone(),
            bound: Bound {
                harness: "codex".into(),
                session: Some(thread),
                pid: Some(pid as u64),
                served: None,
            },
            idle: Box::new(move || codex_idle(&rollout)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

    #[test]
    fn argv_follows_the_typescript_recipe() {
        let c = Codex::new(&BTreeMap::new());
        let a = c.argv(&Launch {
            bin: "/bin/codex",
            model: Some("gpt-5"),
            effort: Some("high"),
            prompt: "do T5",
        });
        assert_eq!(
            a,
            [
                "/bin/codex",
                "-m",
                "gpt-5",
                "-c",
                "model_reasoning_effort=\"high\"",
                "--",
                "do T5"
            ]
        );
    }

    #[test]
    fn rollout_names_give_the_thread_and_its_time() {
        let (id, ms) = thread_of(&format!("rollout-2026-12-16T10-00-00-{ID}.jsonl")).unwrap();
        assert_eq!(id, ID);
        assert_eq!(ms, 0x0190a1b2c3d4);
        assert!(thread_of("rollout-0190a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b.jsonl").is_none());
        assert!(thread_of("notes.jsonl").is_none());
    }

    #[test]
    fn the_rollout_holding_the_nonce_is_the_session() {
        let tmp = tempfile::tempdir().unwrap();
        let env: BTreeMap<String, String> = [(
            "CODEX_HOME".to_string(),
            tmp.path().to_string_lossy().into_owned(),
        )]
        .into();
        let since = 0x0190a1b2c3d4_i64;
        let dir = day_dir(&tmp.path().join("sessions"), since);
        std::fs::create_dir_all(&dir).unwrap();
        let rollout = dir.join(format!("rollout-x-{ID}.jsonl"));
        std::fs::write(
            &rollout,
            "{\"type\":\"session_meta\"}\n{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}\n{\"payload\":{\"type\":\"message\",\"text\":\"nonce-1\"}}\n",
        )
        .unwrap();
        let c = Codex::new(&env);
        assert!(c.started(9, since, "nonce-2").is_none());
        let s = c.started(9, since, "nonce-1").unwrap();
        assert_eq!(s.id, ID);
        assert_eq!(s.bound.pid, Some(9));
        assert!(!(s.idle)().idle);
        let mut text = std::fs::read_to_string(&rollout).unwrap();
        text.push_str("{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\"}}\n");
        std::fs::write(&rollout, text).unwrap();
        assert!((s.idle)().idle);
        assert!((s.idle)().since.is_some());
    }
}
