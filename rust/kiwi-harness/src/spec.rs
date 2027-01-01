//! What a session is started with, and what it reports.

use crate::kind::HarnessKind;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;

/// How much the harness may do without asking. Same four modes as `@kiwi/core/launch-options.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Permission {
    #[default]
    Default,
    AcceptEdits,
    Plan,
    Bypass,
}

impl Permission {
    /// Claude Code's `--permission-mode` value, if the mode needs one.
    pub fn claude_mode(self) -> Option<&'static str> {
        match self {
            Permission::Default => None,
            Permission::AcceptEdits => Some("acceptEdits"),
            Permission::Plan => Some("plan"),
            Permission::Bypass => Some("bypassPermissions"),
        }
    }
}

/// Everything needed to start (or resume) one agent's harness session.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SessionSpec {
    pub kind: HarnessKind,
    pub bin: PathBuf,
    /// The agent's working folder (its worktree).
    pub dir: PathBuf,
    /// The first message of the session.
    pub brief: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default)]
    pub permission: Permission,
    /// The harness's own session id to pick up again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume: Option<String>,
    /// Claude Code's `mcpServers` object, passed through `--mcp-config`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp: Option<Value>,
    /// Claude Code's `--permission-prompt-tool`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_tool: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<Image>,
    /// The whole environment the harness runs with. Build it with [`crate::env::agent_env`].
    #[serde(default)]
    pub env: Vec<(String, String)>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Image {
    pub mime: String,
    pub data: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Said {
    pub text: String,
    pub images: Vec<Image>,
}

impl From<&str> for Said {
    fn from(text: &str) -> Said {
        Said {
            text: text.to_owned(),
            images: Vec::new(),
        }
    }
}

impl SessionSpec {
    pub(crate) fn first(&self) -> Said {
        Said {
            text: self.brief.clone(),
            images: self.images.clone(),
        }
    }

    pub fn new(
        kind: HarnessKind,
        bin: impl Into<PathBuf>,
        dir: impl Into<PathBuf>,
        brief: impl Into<String>,
    ) -> Self {
        SessionSpec {
            kind,
            bin: bin.into(),
            dir: dir.into(),
            brief: brief.into(),
            model: None,
            effort: None,
            permission: Permission::Default,
            resume: None,
            mcp: None,
            approval_tool: None,
            images: Vec::new(),
            env: Vec::new(),
        }
    }

    pub(crate) fn bin_str(&self) -> String {
        self.bin.to_string_lossy().into_owned()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Default, Serialize, Deserialize)]
pub struct TurnUsage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<u64>,
}

/// What a session reports. Same shape, and the same JSON, as `AgentEvent` in
/// `src/headless/session.ts`: `{"type":"turn-end","ok":true}`, `{"type":"started","sessionId":…}`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum AgentEvent {
    Started {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
    },
    Text {
        text: String,
    },
    /// What Kiwi says about the session itself, in the agent's log but not its words.
    Note {
        text: String,
    },
    Tool {
        id: String,
        name: String,
        summary: String,
    },
    Thought {
        text: String,
    },
    /// What a tool call was given and gave back, as far as the harness said it.
    ToolDetail {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
        /// Whether it worked, once it ended.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ok: Option<bool>,
    },
    TurnEnd {
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<TurnUsage>,
    },
    Compacted,
    OwnTurn,
    Background {
        running: Vec<String>,
    },
    Exit {
        code: Option<i32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
}

impl AgentEvent {
    pub fn started(session_id: impl Into<String>, model: Option<String>) -> Self {
        AgentEvent::Started {
            session_id: session_id.into(),
            model,
        }
    }
    pub fn text(text: impl Into<String>) -> Self {
        AgentEvent::Text { text: text.into() }
    }
    pub fn tool(
        id: impl Into<String>,
        name: impl Into<String>,
        summary: impl Into<String>,
    ) -> Self {
        AgentEvent::Tool {
            id: id.into(),
            name: name.into(),
            summary: summary.into(),
        }
    }
    pub fn turn_ok() -> Self {
        AgentEvent::TurnEnd {
            ok: true,
            result: None,
            error: None,
            usage: None,
        }
    }
    pub fn turn_failed(error: impl Into<String>) -> Self {
        AgentEvent::TurnEnd {
            ok: false,
            result: None,
            error: Some(error.into()),
            usage: None,
        }
    }

    /// Says more about a session than its log keeps.
    pub fn is_detail(&self) -> bool {
        matches!(
            self,
            AgentEvent::Thought { .. } | AgentEvent::ToolDetail { .. }
        )
    }

    /// One line for the agent's log, as `kiwi run` writes it.
    pub fn log_line(&self) -> String {
        match self {
            AgentEvent::Started { session_id, model } => match model {
                Some(m) => format!("session {session_id} ({m})"),
                None => format!("session {session_id}"),
            },
            AgentEvent::Text { text } | AgentEvent::Note { text } => {
                let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
                format!("said: {}", flat.chars().take(400).collect::<String>())
            }
            AgentEvent::Tool { summary, .. } => format!("tool: {summary}"),
            AgentEvent::Thought { .. } => "thinking".into(),
            AgentEvent::ToolDetail { ok, .. } => match ok {
                Some(false) => "a tool failed".into(),
                _ => "a tool reported".into(),
            },
            AgentEvent::TurnEnd { ok: true, .. } => "turn ended".into(),
            AgentEvent::TurnEnd { error, .. } => {
                format!("turn failed: {}", error.as_deref().unwrap_or("unknown"))
            }
            AgentEvent::Compacted => "context compacted".into(),
            AgentEvent::OwnTurn => "that was a turn of its own".into(),
            AgentEvent::Background { running } if running.is_empty() => {
                "nothing runs in the background".into()
            }
            AgentEvent::Background { running } => {
                format!("in the background: {}", running.join(", "))
            }
            AgentEvent::Exit { code, error } => {
                let code = code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "by signal".into());
                match error {
                    Some(e) => {
                        let tail: String = e
                            .chars()
                            .rev()
                            .take(400)
                            .collect::<Vec<_>>()
                            .into_iter()
                            .rev()
                            .collect();
                        format!("exited {code}: {tail}")
                    }
                    None => format!("exited {code}"),
                }
            }
        }
    }
}

/// What a harness can do mid-session.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Capabilities {
    /// Messages sent mid-turn wait their turn instead of being lost.
    pub queue: bool,
    /// A running turn can be stopped without ending the process.
    pub interrupt: bool,
    /// A session can be picked up again in a new process.
    pub resume: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn events_serialize_the_way_the_typescript_writes_them() {
        assert_eq!(
            serde_json::to_value(AgentEvent::started("s-1", None)).unwrap(),
            json!({ "type": "started", "sessionId": "s-1" })
        );
        assert_eq!(
            serde_json::to_value(AgentEvent::turn_failed("boom")).unwrap(),
            json!({ "type": "turn-end", "ok": false, "error": "boom" })
        );
        assert_eq!(
            serde_json::to_value(AgentEvent::Exit {
                code: None,
                error: None
            })
            .unwrap(),
            json!({ "type": "exit", "code": null })
        );
        let back: AgentEvent = serde_json::from_value(
            json!({ "type": "tool", "id": "t", "name": "Bash", "summary": "Bash ls" }),
        )
        .unwrap();
        assert_eq!(back, AgentEvent::tool("t", "Bash", "Bash ls"));
    }

    #[test]
    fn log_lines_read_like_kiwi_runs() {
        assert_eq!(
            AgentEvent::started("s", Some("opus".into())).log_line(),
            "session s (opus)"
        );
        assert_eq!(AgentEvent::text("a\n  b").log_line(), "said: a b");
        assert_eq!(AgentEvent::turn_failed("x").log_line(), "turn failed: x");
        assert_eq!(
            AgentEvent::Exit {
                code: None,
                error: None
            }
            .log_line(),
            "exited by signal"
        );
    }
}
