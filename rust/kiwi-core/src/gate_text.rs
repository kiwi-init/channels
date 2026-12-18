//! Pure helpers for `task gate`, `task wait` and `task proof`: the gate's name rule, its note,
//! the tail of a check's output, the run id rule and the wait's reason rule. Ports gate.ts,
//! flow.ts `gateNote`, checks.ts `RUN_ID` and tasks.ts's wait refusals.

/// The longest a wait's reason may be, in UTF-16 units (wire.rs TASK_WAIT_REASON_MAX).
pub const WAIT_REASON_MAX: usize = 200;

/// How much of a check's output a gate note keeps (gate.ts `TAIL`).
const TAIL: usize = 300;

/// A gate name: lowercase letters, digits, `.`, `_` or `-`, starting with a letter or digit,
/// at most 40 characters (gate.ts `NAME`).
pub fn gate_name_ok(name: &str) -> bool {
    let b = name.as_bytes();
    if b.is_empty() || b.len() > 40 {
        return false;
    }
    let first_ok = b[0].is_ascii_lowercase() || b[0].is_ascii_digit();
    first_ok
        && b.iter().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'_' | b'-')
        })
}

/// The note a gate leaves on its task: `gate NAME passed at SHA (detail)` or `… failed …`
/// (flow.ts `gateNote`). `rest` is appended as it is.
pub fn gate_note(name: &str, ok: bool, head: Option<&str>, rest: &str) -> String {
    let verdict = if ok { "passed" } else { "failed" };
    let at = head.map(|h| format!(" at {h}")).unwrap_or_default();
    format!("gate {name} {verdict}{at}{rest}")
}

/// The last three lines of a check's output, joined with ` / `, and cut to its last 300
/// characters with a leading `…` when longer (gate.ts `tail`).
pub fn gate_tail(text: &str) -> String {
    let lines: Vec<&str> = text.trim().split('\n').collect();
    let start = lines.len().saturating_sub(3);
    let joined = lines[start..].join(" / ");
    let chars: Vec<char> = joined.chars().collect();
    if chars.len() > TAIL {
        let cut: String = chars[chars.len() - TAIL..].iter().collect();
        format!("…{cut}")
    } else {
        joined
    }
}

/// A CI run id or check id a task declares: letters, digits and `_ . : / @ + -`, one to 200
/// characters (checks.ts `RUN_ID`, JavaScript `\w`, so ASCII only).
pub fn run_id_ok(id: &str) -> bool {
    let n = id.len();
    (1..=200).contains(&n)
        && id.bytes().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b':' | b'/' | b'@' | b'+' | b'-')
        })
}

/// Why a wait's reason is refused, or `None` when it reads well: one line, not empty, at most
/// [`WAIT_REASON_MAX`] characters (agent/tasks.ts `taskWait`).
pub fn wait_reason_refusal(reason: &str) -> Option<String> {
    let r = reason.trim();
    let len = r.encode_utf16().count();
    if r.is_empty() || r.contains(['\r', '\n']) || len > WAIT_REASON_MAX {
        return Some(format!(
            "a wait says what it waits for, on one line of at most {WAIT_REASON_MAX} characters"
        ));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gate_names() {
        assert!(gate_name_ok("ci"));
        assert!(gate_name_ok("9.lint-all_x"));
        assert!(!gate_name_ok(""));
        assert!(!gate_name_ok("-ci"));
        assert!(!gate_name_ok("CI"));
        assert!(!gate_name_ok(&"a".repeat(41)));
    }

    #[test]
    fn gate_notes() {
        assert_eq!(
            gate_note("ci", true, Some("abc1234"), " (ok)"),
            "gate ci passed at abc1234 (ok)"
        );
        assert_eq!(
            gate_note("ci", false, None, " (exit 1)"),
            "gate ci failed (exit 1)"
        );
    }

    #[test]
    fn tail_keeps_last_three_lines() {
        assert_eq!(gate_tail("a\nb\nc\nd\n"), "b / c / d");
        let long = "x".repeat(400);
        let t = gate_tail(&long);
        assert!(t.starts_with('…'));
        assert_eq!(t.chars().count(), 301);
    }

    #[test]
    fn run_ids() {
        assert!(run_id_ok("123456"));
        assert!(run_id_ok("gh:run/1@a+b-c.d"));
        assert!(!run_id_ok(""));
        assert!(!run_id_ok("has space"));
        assert!(!run_id_ok(&"a".repeat(201)));
    }

    #[test]
    fn wait_reasons() {
        assert!(wait_reason_refusal("for the CI run").is_none());
        assert!(wait_reason_refusal("   ").is_some());
        assert!(wait_reason_refusal("two\nlines").is_some());
        assert!(wait_reason_refusal(&"a".repeat(201)).is_some());
    }
}
