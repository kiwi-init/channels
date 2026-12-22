//! `kiwi hook <event> [--harness H]`: what Claude Code and the other harnesses
//! run on every session start, prompt and stop. It runs before clap and before
//! anything else: read stdin, one request to the daemon, print the harness's
//! envelope, exit. With no daemon it starts one, but only where its session has a
//! seat. A hook never blocks its session: with a daemon that won't start, a refusal
//! or past its deadline it prints nothing on stdout and exits 0.

use crate::client::{Conn, Error};
use kiwi_ipc::HookParams;
use serde_json::{Map, Value, json, value::RawValue};
use std::io::{IsTerminal, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// A hook started from inside another one (a shim that resolves back to a
/// hook, a harness a hook started) does nothing and ends at once.
pub const IN_HOOK_ENV: &str = "CHANNELS_IN_HOOK";
/// Today's name for it, set by the TypeScript kiwi; read for one more release.
pub const IN_HOOK_ENV_OLD: &str = "KIWI_IN_HOOK";

/// Today's budgets: most hooks 1.8 s, a session's start 5 s.
pub const HOOK_MS: u64 = 1_800;
pub const START_MS: u64 = 5_000;

const LISTEN_BACK: Duration = Duration::from_secs(60);
const HOOK_BACK: Duration = Duration::from_secs(1);
const LASTED: Duration = Duration::from_secs(10);
const LISTEN_LOST: u32 = 5;
const BACK_PAUSE: Duration = Duration::from_millis(100);

pub const PERMISSION: &str = "permission";
pub const LISTEN: &str = "listen";
pub const KIMI_STOP: &str = "kimi-stop";

/// Set while the answer is being written, so the deadline never cuts it in half.
static WRITING: AtomicBool = AtomicBool::new(false);

/// How long this hook may take; None for the hooks that wait on purpose
/// (`listen` waits for messages, `permission` for a person's decision).
pub fn deadline(event: &str, harness: Option<&str>, raw_input: &str) -> Option<u64> {
    if event == LISTEN || event == PERMISSION {
        return None;
    }
    let cursor =
        raw_input.contains("\"cursor_version\"") && raw_input.contains("\"conversation_id\"");
    let long = event == "session-start"
        || event == KIMI_STOP
        || cursor
        || harness == Some("zcode")
        || (harness == Some("agy") && event == "stop");
    Some(if long { START_MS } else { HOOK_MS })
}

/// `args` is everything after `hook`.
pub fn run(args: &[String], wants_daemon: fn(&Path, &HookParams) -> bool) -> i32 {
    if std::env::var_os(IN_HOOK_ENV).is_some() || std::env::var_os(IN_HOOK_ENV_OLD).is_some() {
        return 0;
    }
    let mut event = "";
    let mut harness: Option<&str> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--harness" => {
                harness = args.get(i + 1).map(String::as_str);
                i += 1;
            }
            a if a.starts_with("--harness=") => harness = Some(&a["--harness=".len()..]),
            a if event.is_empty() && !a.starts_with('-') => event = a,
            _ => {}
        }
        i += 1;
    }
    let harness = harness.map(str::to_string).or_else(|| {
        ["CHANNELS_HARNESS", "KIWI_HARNESS"]
            .iter()
            .find_map(|k| std::env::var(k).ok().filter(|h| !h.is_empty()))
    });

    let mut raw = String::new();
    if !std::io::stdin().is_terminal() {
        let _ = std::io::stdin().read_to_string(&mut raw);
    }
    let input: &str = match serde_json::from_str::<&RawValue>(raw.trim()) {
        Ok(v) => v.get(),
        Err(_) => "{}",
    };

    // run.ts reads the harness from the processes above the hook; a hook installed without
    // `--harness` gets ZCode's and Antigravity's longer budget from the variables they set,
    // and the daemon cuts its answer at the budget of the harness it finds.
    let guessed = harness.clone().or_else(|| {
        [
            ("ZCODE_RUNTIME_ENV", "zcode"),
            ("ANTIGRAVITY_CONVERSATION_ID", "agy"),
        ]
        .iter()
        .find(|(k, _)| std::env::var(k).is_ok_and(|v| !v.is_empty()))
        .map(|(_, h)| h.to_string())
    });
    if let Some(ms) = deadline(event, guessed.as_deref(), input) {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(ms));
            if !WRITING.load(Ordering::SeqCst) {
                std::process::exit(0);
            }
        });
    }

    let mut params = String::with_capacity(128 + input.len());
    params.push_str("\"event\":");
    params.push_str(&json_str(event));
    if let Some(h) = &harness {
        params.push_str(",\"harness\":");
        params.push_str(&json_str(h));
    }
    params.push_str(",\"input\":");
    params.push_str(input);
    params.push_str(",\"cwd\":");
    params.push_str(&json_str(&cwd()));
    params.push_str(",\"env\":");
    params.push_str(&serde_json::to_string(&crate::request::env()).unwrap_or_else(|_| "{}".into()));

    let conn = match Conn::open(None) {
        Err(Error::NoDaemon(_)) => {
            let home = crate::client::home();
            let asked = serde_json::from_str::<HookParams>(&format!("{{{params}}}"));
            if !asked.is_ok_and(|p| wants_daemon(&home, &p))
                || crate::daemon::start_in(Some(&home)).is_err()
            {
                return 0;
            }
            Conn::open(None)
        }
        r => r,
    };
    let ask = |mut c: Conn| {
        let id = c.send_raw("hook", &params)?;
        c.answer(id, |_| {})
    };
    let mut asked = Instant::now();
    let mut reply = conn.and_then(ask);
    let mut lost = 0;
    while let Err(Error::Io(_)) = reply {
        lost = if asked.elapsed() < LASTED {
            lost + 1
        } else {
            1
        };
        if lost > if event == LISTEN { LISTEN_LOST } else { 1 } {
            break;
        }
        let Some(c) = back(event) else { break };
        asked = Instant::now();
        reply = ask(c);
    }
    match reply {
        Ok(r) => emit(event, &r),
        Err(Error::NoDaemon(_)) | Err(Error::Timeout) => 0,
        Err(e) => {
            let _ = writeln!(
                std::io::stderr(),
                "channels: hooks are off until this is fixed: {}",
                e.line()
            );
            0
        }
    }
}

fn back(event: &str) -> Option<Conn> {
    let wait = match event {
        LISTEN => LISTEN_BACK,
        PERMISSION => return None,
        _ => HOOK_BACK,
    };
    let until = Instant::now() + wait;
    while Instant::now() < until {
        std::thread::sleep(BACK_PAUSE);
        if let Ok(c) = Conn::open(None) {
            return Some(c);
        }
    }
    None
}

/// Print a `hook` reply the way the harness expects it. Returns the exit code.
pub fn emit(event: &str, r: &Map<String, Value>) -> i32 {
    let answers: Vec<(&str, &str)> = r
        .get("answers")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| Some((x.get("kind")?.as_str()?, x.get("text")?.as_str()?)))
                .collect()
        })
        .unwrap_or_default();
    WRITING.store(true, Ordering::SeqCst);
    let mut code = 0;
    let mut out = std::io::stdout().lock();
    let mut err = std::io::stderr().lock();
    if event == KIMI_STOP {
        // Kimi reads a stop hook's reason from stderr and exit 2.
        if !answers.is_empty() {
            let reason: Vec<&str> = answers.iter().map(|a| a.1).collect();
            let _ = writeln!(err, "{}", reason.join("\n\n"));
            code = 2;
        }
    } else if let Some(text) = hook_output(&answers) {
        let _ = out.write_all(text.as_bytes());
    }
    if let Some(s) = r.get("stdout").and_then(Value::as_str) {
        let _ = out.write_all(s.as_bytes());
    }
    if let Some(s) = r.get("stderr").and_then(Value::as_str) {
        let _ = err.write_all(s.as_bytes());
    }
    let _ = out.flush();
    r.get("exit")
        .and_then(Value::as_i64)
        .map(|e| e as i32)
        .unwrap_or(code)
}

/// Only answers of the first answer's kind are printed (one envelope per call).
pub fn printed<'a>(answers: &[(&'a str, &'a str)]) -> Vec<&'a str> {
    match answers.first() {
        Some((kind, _)) => answers
            .iter()
            .filter(|a| a.0 == *kind)
            .map(|a| a.1)
            .collect(),
        None => vec![],
    }
}

/// Port of `hookOutput` in src/hooks/answer.ts: byte for byte the same text.
pub fn hook_output(answers: &[(&str, &str)]) -> Option<String> {
    let (kind, _) = *answers.first()?;
    let texts = printed(answers);
    let para = texts.join("\n\n");
    let v = match kind {
        "cursor-start" => json!({ "additional_context": para }),
        "start" => {
            json!({ "hookSpecificOutput": { "hookEventName": "SessionStart", "additionalContext": para } })
        }
        "gemini-prompt" => {
            json!({ "hookSpecificOutput": { "hookEventName": "BeforeAgent", "additionalContext": para } })
        }
        "agy-inject" => json!({ "injectSteps": [{ "systemMessage": { "systemMessage": para } }] }),
        "agy-continue" => json!({ "decision": "continue", "reason": para }),
        "prompt" => return Some(para),
        "followup" => json!({ "followup_message": texts.join(" ") }),
        "block" | "deny" => json!({ "decision": kind, "reason": para }),
        // A kind this build doesn't know: plain text is what every harness reads.
        _ => return Some(para),
    };
    Some(v.to_string())
}

fn json_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

fn cwd() -> String {
    std::env::var("CLAUDE_PROJECT_DIR")
        .ok()
        .filter(|d| !d.is_empty())
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .map(|d| d.to_string_lossy().into_owned())
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn envelopes_match_typescript() {
        // Expected strings are JSON.stringify output from src/hooks/answer.ts.
        assert_eq!(
            hook_output(&[("start", "brief"), ("start", "unread \"x\"\n")]).unwrap(),
            r#"{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"brief\n\nunread \"x\"\n"}}"#
        );
        assert_eq!(
            hook_output(&[("prompt", "a"), ("prompt", "b")]).unwrap(),
            "a\n\nb"
        );
        assert_eq!(
            hook_output(&[("followup", "a"), ("followup", "b")]).unwrap(),
            r#"{"followup_message":"a b"}"#
        );
        assert_eq!(
            hook_output(&[("block", "why")]).unwrap(),
            r#"{"decision":"block","reason":"why"}"#
        );
        assert_eq!(
            hook_output(&[("deny", "no")]).unwrap(),
            r#"{"decision":"deny","reason":"no"}"#
        );
        assert_eq!(
            hook_output(&[("cursor-start", "c")]).unwrap(),
            r#"{"additional_context":"c"}"#
        );
        assert_eq!(
            hook_output(&[("gemini-prompt", "g")]).unwrap(),
            r#"{"hookSpecificOutput":{"hookEventName":"BeforeAgent","additionalContext":"g"}}"#
        );
        assert_eq!(
            hook_output(&[("agy-inject", "i")]).unwrap(),
            r#"{"injectSteps":[{"systemMessage":{"systemMessage":"i"}}]}"#
        );
        assert_eq!(
            hook_output(&[("agy-continue", "k")]).unwrap(),
            r#"{"decision":"continue","reason":"k"}"#
        );
        assert_eq!(hook_output(&[]), None);
    }

    #[test]
    fn only_the_first_kind_prints() {
        assert_eq!(
            hook_output(&[("prompt", "a"), ("block", "b"), ("prompt", "c")]).unwrap(),
            "a\n\nc"
        );
    }

    #[test]
    fn escapes_like_json_stringify() {
        // Control characters as JSON.stringify writes them; non-ASCII as is.
        assert_eq!(
            hook_output(&[("block", "\u{1}\t→")]).unwrap(),
            "{\"decision\":\"block\",\"reason\":\"\\u0001\\t→\"}"
        );
    }

    #[test]
    fn deadlines() {
        assert_eq!(deadline("stop", None, "{}"), Some(HOOK_MS));
        assert_eq!(deadline("prompt", Some("claude"), "{}"), Some(HOOK_MS));
        assert_eq!(deadline("session-start", None, "{}"), Some(START_MS));
        assert_eq!(deadline("stop", Some("agy"), "{}"), Some(START_MS));
        assert_eq!(deadline("prompt", Some("zcode"), "{}"), Some(START_MS));
        assert_eq!(
            deadline(
                "prompt",
                None,
                r#"{"cursor_version":"1","conversation_id":"x"}"#
            ),
            Some(START_MS)
        );
        assert_eq!(deadline("listen", None, "{}"), None);
        assert_eq!(deadline("permission", None, "{}"), None);
    }

    #[test]
    fn kimi_stop_goes_to_stderr_with_exit_2() {
        let r: Map<String, Value> =
            serde_json::from_str(r#"{"ok":true,"answers":[{"kind":"block","text":"x"}]}"#).unwrap();
        assert_eq!(emit(KIMI_STOP, &r), 2);
        let none: Map<String, Value> = serde_json::from_str(r#"{"ok":true,"answers":[]}"#).unwrap();
        assert_eq!(emit(KIMI_STOP, &none), 0);
        let exit: Map<String, Value> =
            serde_json::from_str(r#"{"ok":true,"answers":[],"exit":2}"#).unwrap();
        assert_eq!(emit("listen", &exit), 2);
    }
}
