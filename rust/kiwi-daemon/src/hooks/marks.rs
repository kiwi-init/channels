//! What a hook remembers between turns of one session, in `<home>/hook-state`: the
//! personality it last told the agent, the checkpoint request it last showed, whether the
//! context was already over the line (src/hooks/persona-line.ts, checkpoint-ask.ts,
//! context-line.ts). And how full the context is, from the harness's transcript
//! (claudeContext, codexContext in src/harness.ts). A mark that can't be written only means
//! a line may show once more: a repeat, never a loop.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// JavaScript encodeURIComponent.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn file(home: &Path, alias: &str, agent: &str, session: &str, ext: &str) -> PathBuf {
    home.join("hook-state").join(format!(
        "{}.{}.{}.{ext}",
        encode_uri_component(alias),
        encode_uri_component(agent),
        encode_uri_component(session)
    ))
}

fn write(path: &Path, text: &str) -> bool {
    if let Some(dir) = path.parent() {
        let mut b = std::fs::DirBuilder::new();
        b.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
        let _ = b.create(dir);
    }
    let _writing = super::prune::writing();
    crate::paths::write_note(path, text.as_bytes()).is_ok()
}

/// The seat's marks in one session.
pub struct Marks<'a> {
    pub home: &'a Path,
    pub alias: &'a str,
    pub agent: &'a str,
    pub session: &'a str,
}

impl Marks<'_> {
    fn path(&self, ext: &str) -> PathBuf {
        file(self.home, self.alias, self.agent, self.session, ext)
    }

    /// personaTold.
    pub fn persona_told(&self) -> Option<String> {
        let t = std::fs::read_to_string(self.path("persona")).ok()?;
        let t = t.trim();
        (!t.is_empty()).then(|| t.to_string())
    }

    /// notePersonaTold.
    pub fn note_persona_told(&self, mark: &str) {
        let _ = write(&self.path("persona"), mark);
    }

    /// owedShown.
    pub fn owed_shown(&self) -> Option<String> {
        std::fs::read_to_string(self.path("checkpoint-ask")).ok()
    }

    /// noteOwedShown.
    pub fn note_owed_shown(&self, mark: &str) {
        let _ = write(&self.path("checkpoint-ask"), mark);
    }

    pub fn listener_asked(&self) -> Option<String> {
        match std::fs::read_to_string(self.path("listener-asks")) {
            Ok(mark) => Some(mark),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => Some(String::new()),
        }
    }

    pub fn note_listener_ask(&self, asked: u32) -> bool {
        write(&self.path("listener-asks"), &asked.to_string())
    }

    pub fn note_listener_heard(&self) {
        let _ = std::fs::remove_file(self.path("listener-asks"));
    }

    /// overLine.
    pub fn over_line(&self) -> bool {
        self.path("over-line").exists()
    }

    /// noteOverLine.
    pub fn note_over_line(&self, over: bool, head: i64) {
        let p = self.path("over-line");
        if over {
            let _ = write(&p, &format!("seq {head}"));
        } else {
            let _ = std::fs::remove_file(p);
        }
    }
}

const TAIL: u64 = 512 * 1024;

/// tailLines: the file's last 512 KB, newest line first.
fn tail_lines(path: &Path) -> Option<Vec<String>> {
    let mut f = std::fs::File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    let len = size.min(TAIL);
    f.seek(SeekFrom::Start(size - len)).ok()?;
    let mut buf = Vec::with_capacity(len as usize);
    f.take(len).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    Some(text.split('\n').rev().map(str::to_string).collect())
}

fn tokens(v: Option<&serde_json::Value>) -> i64 {
    v.and_then(serde_json::Value::as_i64)
        .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
        .unwrap_or(0)
}

fn s(v: Option<&serde_json::Value>) -> Option<&str> {
    v.and_then(serde_json::Value::as_str)
}

/// claudeContext / codexContext: the tokens the context holds now, from the newest usage
/// in the transcript; None past a compaction or when it says nothing.
pub fn context_used(path: &Path, codex: bool) -> Option<i64> {
    for line in tail_lines(path)? {
        if codex {
            if !line.contains("\"token_count\"") && !line.contains("compact") {
                continue;
            }
        } else if !line.contains("\"compact_boundary\"") && !line.contains("\"usage\"") {
            continue;
        }
        let Ok(l) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        let ty = s(l.get("type"));
        if codex {
            let t = s(l.pointer("/payload/type")).or(ty);
            let compacted = |t: Option<&str>| matches!(t, Some("compacted" | "compaction"));
            if compacted(t) || compacted(ty) {
                return None;
            }
            if t != Some("token_count") {
                continue;
            }
            let used = tokens(l.pointer("/payload/info/last_token_usage/input_tokens"));
            if used > 0 {
                return Some(used);
            }
        } else {
            if ty == Some("system") && s(l.get("subtype")) == Some("compact_boundary") {
                return None;
            }
            let side = l.get("isSidechain").and_then(serde_json::Value::as_bool) == Some(true);
            if ty != Some("assistant") || side {
                continue;
            }
            let Some(u) = l.pointer("/message/usage") else {
                continue;
            };
            let used = tokens(u.get("input_tokens"))
                + tokens(u.get("cache_read_input_tokens"))
                + tokens(u.get("cache_creation_input_tokens"));
            if used > 0 {
                return Some(used);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_like_javascript() {
        assert_eq!(encode_uri_component("a b/c~é"), "a%20b%2Fc~%C3%A9");
    }

    #[test]
    fn marks_round_trip() {
        let home = std::env::temp_dir().join(format!("kiwi-marks-{}", std::process::id()));
        let m = Marks {
            home: &home,
            alias: "main",
            agent: "wren",
            session: "s 1",
        };
        assert_eq!(m.persona_told(), None);
        m.note_persona_told("none");
        assert_eq!(m.persona_told().as_deref(), Some("none"));
        assert!(!m.over_line());
        m.note_over_line(true, 7);
        assert!(m.over_line());
        m.note_over_line(false, 0);
        assert!(!m.over_line());
        assert!(home.join("hook-state/main.wren.s%201.persona").exists());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn reads_context_from_transcripts() {
        let dir = std::env::temp_dir().join(format!("kiwi-ctx-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let claude = dir.join("c.jsonl");
        std::fs::write(
            &claude,
            [
                r#"{"type":"assistant","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":100}}}"#,
                r#"{"type":"assistant","isSidechain":true,"message":{"usage":{"input_tokens":5}}}"#,
                "",
            ]
            .join("\n"),
        )
        .unwrap();
        assert_eq!(context_used(&claude, false), Some(110));
        let codex = dir.join("x.jsonl");
        std::fs::write(
            &codex,
            r#"{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":42}}}}"#,
        )
        .unwrap();
        assert_eq!(context_used(&codex, true), Some(42));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
