//! Port of src/up/launch.ts (the pure part): the command line that brings a seat back, and the
//! line printed for a person to run. The tmux launcher itself lives in the daemon.

use super::launch_record::plain_word;
use super::plan::{StartKind, Startable};

/// The program name printed lines start with.
pub const PROGRAM: &str = "channels";

/// What a seat's own `up` is told.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunOpts {
    pub bind_seconds: Option<u64>,
    pub answer_seconds: Option<u64>,
    pub report: Option<String>,
    pub pane: bool,
}

/// `seatArgv`: `prog` then the command that brings this one seat back.
pub fn seat_argv(prog: &[String], p: &Startable, run: &RunOpts) -> Vec<String> {
    let mut v: Vec<String> = prog.to_vec();
    if let StartKind::Loop { harness, .. } = &p.kind {
        v.extend(
            [
                "agent",
                "loop",
                "--harness",
                harness,
                "-c",
                &p.at.alias,
                "--as",
                &p.at.as_,
            ]
            .map(str::to_string),
        );
        return v;
    }
    v.extend(["channel", "up", "--seat", &p.at.as_, "-c", &p.at.alias].map(str::to_string));
    if let Some(b) = run.bind_seconds {
        v.extend(["--bind-timeout".to_string(), b.to_string()]);
    }
    if let Some(a) = run.answer_seconds {
        v.extend(["--answer-wait".to_string(), a.to_string()]);
    }
    if let Some(r) = run.report.as_deref().filter(|r| !r.is_empty()) {
        v.extend(["--report".to_string(), r.to_string()]);
    }
    if run.pane {
        v.push("--pane".into());
    }
    v
}

/// POSIX single-quote form (TS shellQuote).
pub fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// `word`: plain words as they are, anything else quoted.
pub fn word(s: &str) -> String {
    if plain_word(s) {
        s.to_string()
    } else {
        shell_quote(s)
    }
}

/// `printedLine`: the line a person runs to bring the seat back by hand.
pub fn printed_line(p: &Startable) -> String {
    let line = seat_argv(&[PROGRAM.to_string()], p, &RunOpts::default())
        .iter()
        .map(|w| word(w))
        .collect::<Vec<_>>()
        .join(" ");
    match p.kind {
        StartKind::Loop { .. } => format!("cd {} && {line}", word(&p.at.dir)),
        _ => line,
    }
}
