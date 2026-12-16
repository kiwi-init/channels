//! Port of `docWakeLine` from src/agent/docs.ts (and the `DocWakeItem` it reads, from
//! src/config/doc-wakes.ts): the line an agent reads when someone writes to it in a shared
//! doc, or a quiet task's clock says it's its move. The queue files are the caller's.

use serde::{Deserialize, Serialize};

use crate::js;

/// A clock wake: task `task` has been quiet and it's `mover`'s move.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocClock {
    pub task: i64,
    pub mover: String,
    pub since: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub told: Option<i64>,
}

/// `DocWakeItem`: one queued doc wake, as the queue file holds it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocWakeItem {
    pub key: String,
    pub th: String,
    pub block: String,
    pub author: String,
    pub text: String,
    pub context: String,
    pub selection: Option<String>,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clock: Option<DocClock>,
}

const LINE_TEXT: usize = 800;
const LINE_CONTEXT: usize = 400;
const LINE_SELECTION: usize = 200;

fn place_name(key: &str) -> String {
    if key == "main" {
        return "#general".to_owned();
    }
    match key.strip_prefix("task:") {
        Some(n) if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) => format!("T{n}"),
        _ => key.to_owned(),
    }
}

fn clip(s: &str, n: usize) -> String {
    if js::len(s) > n {
        format!("{} …", js::slice_to(s, n))
    } else {
        s.to_owned()
    }
}

fn wake_lines(w: &DocWakeItem) -> Vec<String> {
    let mut lines = vec![format!(
        "▸ {} in {}'s shared doc: {}",
        w.author,
        place_name(&w.key),
        clip(js::trim(&w.text), LINE_TEXT)
    )];
    if let Some(sel) = w.selection.as_deref().filter(|s| !s.is_empty()) {
        lines.push(format!(
            "  about: \"{}\"",
            clip(js::trim(sel), LINE_SELECTION)
        ));
    }
    let context = js::trim(&w.context);
    if !context.is_empty() {
        lines.push(format!("  before it: {}", clip(context, LINE_CONTEXT)));
    }
    lines
}

/// `docWakeLine`: the wake as the agent reads it, with where to answer.
pub fn doc_wake_line(w: &DocWakeItem, mc: &str) -> String {
    if let Some(clock) = &w.clock {
        return [
            format!("▸ {}.", clip(js::trim(&w.text), LINE_TEXT)),
            format!("  see where it stands: {mc} task show T{}", clock.task),
        ]
        .join("\n");
    }
    let where_ = place_name(&w.key);
    let to = if where_.starts_with('#') {
        format!("'{where_}'")
    } else {
        where_.clone()
    };
    let show = if where_ == "#general" {
        "general"
    } else {
        where_.as_str()
    };
    let mut lines = wake_lines(w);
    lines.push(format!(
        "  answer in the doc: {mc} send --to {to} \"…\" ({mc} show {show} has all of it)"
    ));
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(block: &str) -> DocWakeItem {
        DocWakeItem {
            key: "task:7".into(),
            th: "th1".into(),
            block: block.into(),
            author: "jow".into(),
            text: "@olivia look at this".into(),
            context: "".into(),
            selection: None,
            at: 1,
            clock: None,
        }
    }

    // doc-wakes.test.ts: "the line an agent reads names the doc, the author, what it's about, and how to answer"
    #[test]
    fn the_line_names_the_doc() {
        let w = DocWakeItem {
            selection: Some("the relay".into()),
            context: "rodrigo: shipped it".into(),
            ..item("b3")
        };
        let line = doc_wake_line(&w, "kiwi");
        assert_eq!(
            line.split('\n').collect::<Vec<_>>(),
            [
                "▸ jow in T7's shared doc: @olivia look at this",
                "  about: \"the relay\"",
                "  before it: rodrigo: shipped it",
                "  answer in the doc: kiwi send --to T7 \"…\" (kiwi show T7 has all of it)",
            ]
        );
        let main = DocWakeItem {
            key: "main".into(),
            ..item("b4")
        };
        assert!(
            doc_wake_line(&main, "kiwi")
                .contains("kiwi send --to '#general' \"…\" (kiwi show general has all of it)")
        );
    }

    // "a quiet task's wake rides the same queue: ... said in one line with where to look"
    #[test]
    fn a_clock_wake() {
        let w = DocWakeItem {
            text: "T7 has been quiet 41m and it's your move".into(),
            clock: Some(DocClock {
                task: 7,
                mover: "olivia".into(),
                since: 31,
                told: None,
            }),
            ..item("clock")
        };
        assert_eq!(
            doc_wake_line(&w, "kiwi").split('\n').collect::<Vec<_>>(),
            [
                "▸ T7 has been quiet 41m and it's your move.",
                "  see where it stands: kiwi task show T7"
            ]
        );
    }
}
