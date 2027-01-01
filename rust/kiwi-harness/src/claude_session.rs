//! Claude Code's `sessions/<pid>.json`: its session id and whether it waits for input. Port of the
//! session probe in `src/loop/claude.ts`.

use serde_json::Value;
use std::path::Path;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Busy,
    Idle,
    Shell,
    Waiting,
}

/// What Claude Code's session file says.
#[derive(Debug, PartialEq)]
pub struct ClaudeSession {
    pub session_id: String,
    pub idle: bool,
    pub status: Option<Status>,
    /// When the status last changed, in ms since the epoch.
    pub since: Option<u64>,
}

/// Reads `<dir>/sessions/<pid>.json`. A half-written file reads as not there yet.
pub fn claude_session(dir: &Path, pid: u32) -> Option<ClaudeSession> {
    let text = std::fs::read_to_string(dir.join("sessions").join(format!("{pid}.json"))).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    let session_id = v
        .get("sessionId")?
        .as_str()
        .filter(|s| !s.is_empty())?
        .to_owned();
    let status = match v.get("status").and_then(Value::as_str) {
        Some("busy") => Some(Status::Busy),
        Some("idle") => Some(Status::Idle),
        Some("shell") => Some(Status::Shell),
        Some("waiting") => Some(Status::Waiting),
        _ => None,
    };
    Some(ClaudeSession {
        session_id,
        idle: status == Some(Status::Idle),
        status,
        since: v.get("statusUpdatedAt").and_then(Value::as_u64),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_session_file_gives_the_id_and_whether_its_idle() {
        let dir = std::env::temp_dir().join(format!("kiwi-harness-claude-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sessions")).unwrap();
        std::fs::write(
            dir.join("sessions/42.json"),
            r#"{"sessionId":"s-9","status":"idle","statusUpdatedAt":1700}"#,
        )
        .unwrap();
        assert_eq!(
            claude_session(&dir, 42),
            Some(ClaudeSession {
                session_id: "s-9".into(),
                idle: true,
                status: Some(Status::Idle),
                since: Some(1700)
            })
        );
        std::fs::write(dir.join("sessions/43.json"), r#"{"sessionId":"s-9","sta"#).unwrap();
        assert_eq!(claude_session(&dir, 43), None);
        assert_eq!(claude_session(&dir, 44), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
