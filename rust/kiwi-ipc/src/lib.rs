//! kiwi-ipc: the local socket between every kiwi client and the daemon.
//!
//! The wire is today's TypeScript daemon's, unchanged, so the desktop app keeps working:
//! newline-delimited JSON on `~/.kiwi/daemon.sock` (`KIWI_HOME` moves it; a named pipe on
//! Windows), the token read from `daemon.token` beside it. A request is
//! `{id, verb, token, ...params}`; a reply is `{id, ok: true, ...}` or
//! `{id, ok: false, error, fix?}`; a stream sends further `{id, ...}` lines.
//!
//! Owner: the daemon thread. The CLI thread builds against it; changes go through the lead.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

/// Bumped when a verb changes shape. Today's TypeScript daemon speaks 10.
pub const DAEMON_PROTOCOL: u32 = 10;

/// One request line. `params` carries the verb's own fields, flattened beside these.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Request {
    pub id: u64,
    pub verb: String,
    pub token: String,
    #[serde(flatten)]
    pub params: Map<String, Value>,
}

/// One reply line, or one line of a stream.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Reply {
    pub id: u64,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// A command the person can paste to fix what `error` says. The CLI prints it under the error.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix: Option<String>,
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

/// Verb `cmd`: a CLI command. The CLI parses arguments and prints; the daemon decides.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct CmdParams {
    /// The command's words, like `["task", "add"]`. Empty is the bare `kiwi` dashboard.
    pub path: Vec<String>,
    /// Named options, with positional arguments under `"_"`.
    pub args: Map<String, Value>,
    pub cwd: PathBuf,
    /// The KIWI_*, CLAUDE_* and harness variables the daemon needs to know who's asking.
    pub env: Map<String, Value>,
    pub json: bool,
    /// Keep sending `status` lines (`kiwi -w`).
    #[serde(default)]
    pub stream: bool,
}

/// The `cmd` reply's own fields.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct CmdResult {
    /// Plain human output; the CLI adds colour on a terminal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// The `--json` value, with a stable schema per command.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit: Option<i32>,
}

/// Verb `hook`: one harness hook call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HookParams {
    pub event: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    /// The hook's stdin, parsed.
    pub input: Value,
    pub cwd: PathBuf,
    pub env: Map<String, Value>,
}

/// One thing a hook hands the session; the CLI renders the harness's own envelope from these.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HookAnswer {
    pub kind: String,
    pub text: String,
}

/// The `hook` reply's own fields.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct HookResult {
    pub answers: Vec<HookAnswer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit: Option<i32>,
}

/// Where the socket lives for a kiwi home.
pub fn socket_path(home: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let tag: String = home
            .to_string_lossy()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect();
        let tag = tag.trim_matches('-');
        let tag = &tag[tag.len().saturating_sub(64)..];
        PathBuf::from(format!(
            r"\\.\pipe\kiwi-daemon-{}",
            if tag.is_empty() { "kiwi" } else { tag }
        ))
    }
    #[cfg(not(windows))]
    {
        home.join("daemon.sock")
    }
}

/// Where the token that every request carries lives.
pub fn token_path(home: &Path) -> PathBuf {
    home.join("daemon.token")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_reads_and_writes_as_one_flat_line() {
        let line = r#"{"id":1,"verb":"hello","token":"t","folder":"/x"}"#;
        let req: Request = serde_json::from_str(line).unwrap();
        assert_eq!(req.verb, "hello");
        assert_eq!(req.params["folder"], "/x");
        assert_eq!(serde_json::to_string(&req).unwrap(), line);
    }

    #[test]
    fn a_failed_reply_carries_its_fix() {
        let r: Reply = serde_json::from_str(
            r#"{"id":2,"ok":false,"error":"no seat here","fix":"kiwi join CODE"}"#,
        )
        .unwrap();
        assert_eq!(r.fix.as_deref(), Some("kiwi join CODE"));
    }
}
