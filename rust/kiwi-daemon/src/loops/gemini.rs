//! The Gemini CLI recipe (src/loop/gemini.ts, and `recipeFor("gemini")` in recipes.ts): Gemini
//! takes its first prompt with `-i` and writes each chat to
//! `<GEMINI_CLI_HOME or ~>/.gemini/tmp/<project>/chats/session-….jsonl`; the chat that holds the
//! launch's nonce is the session, and its last record says whether it is idle.

use super::files::{self, CLOCK_MS};
use super::recipe::{Bound, Idle, Launch, Recipe, Started};
use kiwi_core::loop_recipes::gemini_argv;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub struct Gemini {
    env: BTreeMap<String, String>,
}

impl Gemini {
    pub fn new(env: &BTreeMap<String, String>) -> Gemini {
        Gemini { env: env.clone() }
    }
}

const SETTLED: [&str; 4] = ["success", "error", "cancelled", "canceled"];

/// `geminiTmp`.
fn gemini_tmp(env: &BTreeMap<String, String>) -> PathBuf {
    let base = match files::var(env, "GEMINI_CLI_HOME") {
        Some(d) => PathBuf::from(d),
        None => files::home_of(env),
    };
    base.join(".gemini").join("tmp")
}

/// `SESSION_ID`: the first `"sessionId": "<id>"` whose id is 8 or more of `[A-Za-z0-9_-]`.
fn session_id(head: &str) -> Option<String> {
    let key = "\"sessionId\"";
    let mut at = 0;
    while let Some(i) = head[at..].find(key) {
        let rest = &head[at + i + key.len()..];
        at += i + key.len();
        let rest = rest.trim_start_matches([' ', '\t', '\n', '\r', '\x0b', '\x0c']);
        let Some(rest) = rest.strip_prefix(':') else {
            continue;
        };
        let rest = rest.trim_start_matches([' ', '\t', '\n', '\r', '\x0b', '\x0c']);
        let Some(rest) = rest.strip_prefix('"') else {
            continue;
        };
        let id: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        if id.len() >= 8 && rest[id.len()..].starts_with('"') {
            return Some(id);
        }
    }
    None
}

/// The first 4096 characters of a file, or nothing when it is gone.
fn read_head(file: &Path) -> String {
    std::fs::read(file)
        .map(|b| String::from_utf8_lossy(&b).chars().take(4096).collect())
        .unwrap_or_default()
}

/// `geminiSession`: the chat changed since `since` that holds the nonce.
fn gemini_session(
    env: &BTreeMap<String, String>,
    nonce: &str,
    since: i64,
) -> Option<(String, PathBuf)> {
    let tmp = gemini_tmp(env);
    for project in files::names(&tmp) {
        let chats = tmp.join(&project).join("chats");
        for name in files::names(&chats) {
            if !(name.starts_with("session-") && name.ends_with(".jsonl")) {
                continue;
            }
            let file = chats.join(&name);
            let at = files::mtime_ms(&file).unwrap_or(0);
            if at < since - CLOCK_MS || !files::holds(&file, nonce) {
                continue;
            }
            let id = session_id(&read_head(&file))
                .unwrap_or_else(|| name.trim_end_matches(".jsonl").to_string());
            return Some((id, file));
        }
    }
    None
}

/// `recordOf`: a record's type, and whether any of its tool calls is still open.
fn record_of(line: &str) -> Option<(String, bool)> {
    let r = files::json_line(line)?;
    let t = r.get("type")?.as_str()?.to_string();
    let open = r
        .get("toolCalls")
        .and_then(Value::as_array)
        .is_some_and(|calls| {
            calls.iter().any(|c| {
                !c.get("status")
                    .and_then(Value::as_str)
                    .is_some_and(|s| SETTLED.contains(&s))
            })
        });
    Some((t, open))
}

/// `geminiIdle`.
fn gemini_idle(file: &Path) -> Idle {
    let since = files::mtime_ms(file);
    for line in files::tail_lines(file, files::TAIL_BYTES).iter().rev() {
        let Some((t, open)) = record_of(line) else {
            continue;
        };
        match t.as_str() {
            "gemini" => return Idle { idle: !open, since },
            "user" => return Idle { idle: false, since },
            _ => {}
        }
    }
    Idle { idle: false, since }
}

impl Recipe for Gemini {
    fn harness(&self) -> &'static str {
        "gemini"
    }

    fn label(&self) -> &'static str {
        "Gemini CLI"
    }

    fn program(&self) -> &'static str {
        "gemini"
    }

    fn takes_effort(&self) -> bool {
        false
    }

    fn takes_model(&self) -> bool {
        true
    }

    fn argv(&self, l: &Launch) -> Vec<String> {
        gemini_argv(l.bin, l.model, l.prompt)
    }

    fn hooks(&self, home: &Path) -> Option<String> {
        files::extra_hooks_note("gemini", home, &self.env)
    }

    fn started(&self, pid: u32, since: i64, nonce: &str) -> Option<Started> {
        let (session, file) = gemini_session(&self.env, nonce, since)?;
        Some(Started {
            id: session.clone(),
            bound: Bound {
                harness: "gemini".into(),
                session: Some(session),
                pid: Some(pid as u64),
                served: None,
            },
            idle: Box::new(move || gemini_idle(&file)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argv_follows_the_typescript_recipe() {
        let g = Gemini::new(&BTreeMap::new());
        let a = g.argv(&Launch {
            bin: "/bin/gemini",
            model: Some("pro"),
            effort: Some("high"),
            prompt: "do T5",
        });
        assert_eq!(a, ["/bin/gemini", "-m", "pro", "-i", "do T5"]);
    }

    #[test]
    fn the_session_id_is_read_from_the_head() {
        assert_eq!(
            session_id(r#"{"sessionId" : "short"} {"sessionId": "abcd-1234_x"}"#).as_deref(),
            Some("abcd-1234_x")
        );
        assert_eq!(session_id(r#"{"sessionId":"abcd1234!"}"#), None);
    }

    #[test]
    fn the_chat_holding_the_nonce_is_the_session() {
        let tmp = tempfile::tempdir().unwrap();
        let env: BTreeMap<String, String> = [(
            "GEMINI_CLI_HOME".to_string(),
            tmp.path().to_string_lossy().into_owned(),
        )]
        .into();
        let chats = tmp.path().join(".gemini/tmp/p1/chats");
        std::fs::create_dir_all(&chats).unwrap();
        let file = chats.join("session-1.jsonl");
        std::fs::write(
            &file,
            "{\"sessionId\":\"sess-12345678\"}\n{\"type\":\"user\",\"text\":\"nonce-1\"}\n",
        )
        .unwrap();
        let g = Gemini::new(&env);
        assert!(g.started(4, 0, "nonce-2").is_none());
        let s = g.started(4, 0, "nonce-1").unwrap();
        assert_eq!(s.id, "sess-12345678");
        assert!(!(s.idle)().idle);
        let mut text = std::fs::read_to_string(&file).unwrap();
        text.push_str("{\"type\":\"gemini\",\"toolCalls\":[{\"status\":\"executing\"}]}\n");
        std::fs::write(&file, &text).unwrap();
        assert!(!(s.idle)().idle);
        text.push_str("{\"type\":\"gemini\",\"toolCalls\":[{\"status\":\"success\"}]}\n");
        std::fs::write(&file, &text).unwrap();
        assert!((s.idle)().idle);
    }
}
