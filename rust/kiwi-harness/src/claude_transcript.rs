//! Whether a Claude Code session has answered a prompt, read from its transcript
//! (loop/claude.ts): the `projects/<dir>/<session>.jsonl` file that Claude Code appends to.
//! Pure reading: the loop decides what to do with the answer.

use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

const INTERRUPTED: &str = "[Request interrupted by user";
const ERROR_LINE_MAX: usize = 300;
const SYNTHETIC_MODEL: &str = "<synthetic>";

/// What the transcript says about the prompt it was sent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Answer {
    /// The prompt isn't in what was read.
    None,
    /// The prompt is there, and nothing answered it yet.
    Begun,
    /// The session answered it.
    Answered,
    /// The user interrupted the session.
    Interrupted,
    /// The API failed; the first line of its error, trimmed.
    Error(String),
}

fn entry_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .map(|c| {
                if c.get("type").and_then(Value::as_str) == Some("text") {
                    c.get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string()
                } else {
                    String::new()
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// The text and model of an entry's message (both empty when it has none).
fn message_of(e: &Value) -> (String, Option<&str>) {
    let Some(m) = e.get("message").filter(|m| m.is_object()) else {
        return (String::new(), None);
    };
    let text = m.get("content").map(entry_text).unwrap_or_default();
    (text, m.get("model").and_then(Value::as_str))
}

fn holds_prompt(e: &Value, prompt: &str) -> bool {
    match e.get("type").and_then(Value::as_str) {
        Some("last-prompt") => e
            .get("lastPrompt")
            .and_then(Value::as_str)
            .is_some_and(|p| p.contains(prompt)),
        Some("user") | Some("api-request-blob") => message_of(e).0.contains(prompt),
        _ => false,
    }
}

/// answerIn: scan the transcript lines written after the prompt was sent. Lines that don't
/// parse (a line still being written) are skipped.
pub fn answer_in(lines: &str, prompt: &str) -> Answer {
    let mut begun = false;
    for line in lines.split('\n') {
        let Ok(e) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(kind) = e.get("type").and_then(Value::as_str) else {
            continue;
        };
        if !begun {
            begun = holds_prompt(&e, prompt);
            continue;
        }
        let (text, model) = message_of(&e);
        if kind == "user" && text.starts_with(INTERRUPTED) {
            return Answer::Interrupted;
        }
        if kind != "assistant" {
            continue;
        }
        if e.get("isApiErrorMessage") == Some(&Value::Bool(true)) {
            let first = text.split('\n').next().unwrap_or("").trim();
            let line: String = first.chars().take(ERROR_LINE_MAX).collect();
            return Answer::Error(if line.is_empty() {
                "an API error with no text".into()
            } else {
                line
            });
        }
        if model != Some(SYNTHETIC_MODEL) {
            return Answer::Answered;
        }
    }
    if begun { Answer::Begun } else { Answer::None }
}

/// The session's transcript file and its size and mtime (ms), the newest across projects.
fn latest(config_dir: &Path, session_id: &str) -> Option<(PathBuf, u64, u128)> {
    let ok_id = !session_id.is_empty()
        && session_id.len() <= 128
        && session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !ok_id {
        return None;
    }
    let projects = config_dir.join("projects");
    let mut best: Option<(PathBuf, u64, u128)> = None;
    for entry in fs::read_dir(&projects).ok()?.flatten() {
        let file = entry.path().join(format!("{session_id}.jsonl"));
        let Ok(meta) = fs::metadata(&file) else {
            continue;
        };
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis())
            .unwrap_or(0);
        if best.as_ref().is_none_or(|b| mtime > b.2) {
            best = Some((file, meta.len(), mtime));
        }
    }
    best
}

/// claudeTranscriptAt: the newest transcript's mtime in ms, or None when there is none.
pub fn transcript_at(config_dir: &Path, session_id: &str) -> Option<u128> {
    latest(config_dir, session_id).map(|(_, _, m)| m)
}

pub type Sizes = HashMap<String, u64>;

pub fn transcript_sizes(config_dir: &Path) -> Sizes {
    let projects = fs::read_dir(config_dir.join("projects"));
    let folders = projects.into_iter().flatten().flatten();
    let files = folders.filter_map(|folder| fs::read_dir(folder.path()).ok());
    let sizes = files.flatten().flatten().filter_map(|file| {
        let path = file.path().to_str()?.to_string();
        path.ends_with(".jsonl")
            .then_some((path, file.metadata().ok()?.len()))
    });
    sizes.collect()
}

pub fn sizes_of(sizes: &Sizes, session_id: &str) -> Sizes {
    let name = format!("{session_id}.jsonl");
    let its = sizes
        .iter()
        .filter(|(path, _)| Path::new(path).file_name().is_some_and(|f| *f == *name));
    its.map(|(path, size)| (path.clone(), *size)).collect()
}

/// claudeAnswer: what the transcript says of a prompt, reading only what was appended
/// since `before`.
pub fn answer(config_dir: &Path, session_id: &str, before: &Sizes, prompt: &str) -> Answer {
    let Some((file, size, _)) = latest(config_dir, session_id) else {
        return Answer::None;
    };
    let known = file.to_str().and_then(|path| before.get(path));
    let from = known.copied().unwrap_or(0);
    if size <= from {
        return Answer::None;
    }
    let Ok(bytes) = fs::read(&file) else {
        return Answer::None;
    };
    let tail = bytes.get(from as usize..).unwrap_or(&[]);
    answer_in(&String::from_utf8_lossy(tail), prompt)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_counts_from_where_its_own_file_ended() {
        let home = std::env::temp_dir().join(format!("kiwi-transcripts-{}", std::process::id()));
        let file = |project: &str| home.join("projects").join(project).join("s.jsonl");
        let write = |project: &str, text: &str| {
            fs::create_dir_all(file(project).parent().unwrap()).unwrap();
            fs::write(file(project), text).unwrap();
        };
        let turn = format!("{}\n{}\n", user(PROMPT), assistant("claude", "done"));
        write("older", &turn.repeat(100));
        std::thread::sleep(std::time::Duration::from_millis(30));
        write("newer", &turn);
        let before = transcript_sizes(&home);
        assert_eq!(sizes_of(&before, "s"), before);
        assert!(sizes_of(&before, "another").is_empty());
        assert_eq!(answer(&home, "s", &before, PROMPT), Answer::None);
        std::thread::sleep(std::time::Duration::from_millis(30));
        write("newer", &turn.repeat(2));
        assert_eq!(answer(&home, "s", &before, PROMPT), Answer::Answered);
        fs::remove_dir_all(&home).unwrap();
    }

    const PROMPT: &str = "You're ana in the channel";

    fn user(text: &str) -> String {
        format!(r#"{{"type":"user","message":{{"content":"{text}"}}}}"#)
    }

    fn assistant(model: &str, text: &str) -> String {
        format!(
            r#"{{"type":"assistant","message":{{"model":"{model}","content":[{{"type":"text","text":"{text}"}}]}}}}"#
        )
    }

    #[test]
    fn nothing_is_read_until_the_prompt_is_seen() {
        assert_eq!(answer_in("", PROMPT), Answer::None);
        assert_eq!(answer_in(&assistant("m", "hi"), PROMPT), Answer::None);
    }

    #[test]
    fn the_prompt_alone_is_begun_and_a_real_reply_answers_it() {
        let prompt_line = user(&format!("{PROMPT} “loop work”"));
        assert_eq!(answer_in(&prompt_line, PROMPT), Answer::Begun);
        let lines = format!("{prompt_line}\n{}", assistant("claude", "done"));
        assert_eq!(answer_in(&lines, PROMPT), Answer::Answered);
    }

    #[test]
    fn synthetic_replies_do_not_count() {
        let lines = format!("{}\n{}", user(PROMPT), assistant("<synthetic>", "x"));
        assert_eq!(answer_in(&lines, PROMPT), Answer::Begun);
    }

    #[test]
    fn an_interruption_and_an_api_error_are_reported() {
        let interrupted = format!(
            "{}\n{}",
            user(PROMPT),
            user("[Request interrupted by user]")
        );
        assert_eq!(answer_in(&interrupted, PROMPT), Answer::Interrupted);
        let err = format!(
            "{}\n{}",
            user(PROMPT),
            r#"{"type":"assistant","isApiErrorMessage":true,"message":{"content":"rate limited\nmore"}}"#
        );
        assert_eq!(
            answer_in(&err, PROMPT),
            Answer::Error("rate limited".into())
        );
    }

    #[test]
    fn a_torn_line_is_skipped() {
        let lines = format!("{}\n{{\"type\":\"assis", user(PROMPT));
        assert_eq!(answer_in(&lines, PROMPT), Answer::Begun);
    }
}
