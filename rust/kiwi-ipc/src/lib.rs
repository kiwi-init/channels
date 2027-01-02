//! kiwi-ipc: the local socket between every kiwi client and the daemon.
//!
//! The wire is today's TypeScript daemon's, unchanged, so the desktop app keeps working:
//! newline-delimited JSON on `~/.kiwi/daemon.sock` (`KIWI_HOME` moves it; a named pipe on
//! Windows), the token read from `daemon.token` beside it. A request is
//! `{id, verb, token, ...params}`; a reply is `{id, ok: true, ...}` or
//! `{id, ok: false, error, fix?}`; a stream sends further `{id, ...}` lines.
//!
//! Owner: the daemon thread. The CLI thread builds against it; changes go through the lead.

pub mod homes;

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
    /// Printed verbatim after the envelope (the permission hook's own decision JSON).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stdout: Option<String>,
    /// Printed verbatim to stderr (the listen hook's text before it exits 2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stderr: Option<String>,
}

/// Open `at` and hold it alone until the file is dropped or this process ends; None while
/// another process holds it.
#[cfg(unix)]
pub fn try_exclusive(at: &Path) -> std::io::Result<Option<std::fs::File>> {
    let file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(at)?;
    match rustix::fs::flock(&file, rustix::fs::FlockOperation::NonBlockingLockExclusive) {
        Ok(()) => Ok(Some(file)),
        Err(e) if e == rustix::io::Errno::WOULDBLOCK => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Open `at` and hold it alone until the file is dropped or this process ends; None while
/// another process holds it.
#[cfg(windows)]
pub fn try_exclusive(at: &Path) -> std::io::Result<Option<std::fs::File>> {
    use std::os::windows::fs::OpenOptionsExt;
    const ERROR_SHARING_VIOLATION: i32 = 32;
    match std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .share_mode(0)
        .open(at)
    {
        Ok(file) => Ok(Some(file)),
        Err(e) if e.raw_os_error() == Some(ERROR_SHARING_VIOLATION) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Where the socket lives for a kiwi home: `daemon.sock` in it, or on Windows the named
/// pipe `\\.\pipe\kiwi-daemon-<tag>` that `daemonSock` in src/daemon/protocol.ts names.
pub fn socket_path(home: &Path) -> PathBuf {
    if cfg!(windows) {
        return PathBuf::from(format!(
            r"\\.\pipe\kiwi-daemon-{}",
            pipe_tag(&home.to_string_lossy())
        ));
    }
    home.join("daemon.sock")
}

/// `dir.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(-64) || "kiwi"`, as
/// TypeScript tags a home's pipe. Runs of other characters become one dash.
pub fn pipe_tag(dir: &str) -> String {
    let mut out = String::new();
    for c in dir.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let t = out.trim_matches('-');
    let t = &t[t.len().saturating_sub(64)..];
    if t.is_empty() {
        "kiwi".into()
    } else {
        t.into()
    }
}

/// Where the token that every request carries lives.
pub fn token_path(home: &Path) -> PathBuf {
    home.join("daemon.token")
}

pub const QUESTION: &str = "ask";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Question {
    pub text: String,
    pub seen: String,
}

pub const CHECKS_SEEN: &str = "checksSeen";

pub const PRINTED: &str = "printed";

pub const TERMINAL: &str = "CHANNELS_TERMINAL";

pub const READS: &str = "CHANNELS_READS";

pub fn reads_path(home: &Path) -> PathBuf {
    home.join("reads")
}

pub const NO_READS: &str = "none";
pub const UNREADABLE_READS: &str = "unreadable";

pub fn reads_at(home: &Path) -> String {
    match std::fs::read_to_string(reads_path(home)) {
        Ok(n) if n.len() <= 64 && n.is_ascii() => n.trim().to_string(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => NO_READS.into(),
        Ok(_) | Err(_) => UNREADABLE_READS.into(),
    }
}

/// This program's own file. On Linux a daemon whose file was replaced since it started is told
/// "<path> (deleted)": an update by the TypeScript command does that where `bin/kiwi` was a plain
/// file and is now a link, so what is at that path by now counts.
pub fn own_exe() -> std::io::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    Ok(there_by_now(&exe).unwrap_or(exe))
}

pub fn there_by_now(exe: &Path) -> Option<PathBuf> {
    let path = PathBuf::from(exe.to_str()?.strip_suffix(" (deleted)")?);
    (!exe.exists() && path.exists()).then_some(path)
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
    fn pipe_tags_match_typescript() {
        assert_eq!(pipe_tag("/Users/jow/.kiwi"), "Users-jow-kiwi");
        assert_eq!(pipe_tag(r"C:\Users\jow\.kiwi"), "C-Users-jow-kiwi");
        assert_eq!(pipe_tag("///"), "kiwi");
        assert_eq!(pipe_tag(&format!("/{}", "a".repeat(100))).len(), 64);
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
