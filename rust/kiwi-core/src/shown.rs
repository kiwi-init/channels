//! Port of packages/core/src/format.ts `formatShown`: one message in full for `kiwi show`,
//! with its step, its saved images and files, what it answers and its replies.

use serde_json::Value;

use crate::format::{clean_body, describe_event, format_message, who};
use crate::membership::inline_text;
use crate::state::ChannelState;
use crate::wire::{Message, ignored};

/// Files saved for a message: the paths on disk and the Markdown copies made of them.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Files {
    pub saved: Vec<String>,
    pub markdown: Vec<String>,
}

/// Indents every line after the first by `pad`, as the TS `.replace(/\n/g, ...)` does.
fn indent(text: &str, pad: &str) -> String {
    text.replace('\n', &format!("\n{pad}"))
}

/// `missingImages`: how many of a message's images did not load, or `None`.
pub fn missing_images(seq: i64, want: usize, got: usize) -> Option<String> {
    (got < want).then(|| {
        format!(
            "{} of the {want} images in #{seq} did not load; the relay may no longer have them",
            want - got
        )
    })
}

/// `missingFiles`: how many of a message's files did not load, or `None`.
fn missing_files(seq: i64, want: usize, got: usize) -> Option<String> {
    (got < want).then(|| {
        format!(
            "{} of the {want} files in #{seq} did not load; the relay may no longer have them",
            want - got
        )
    })
}

fn text_of(v: Option<&Value>) -> &str {
    v.and_then(Value::as_str).unwrap_or("")
}

/// The `step` block of a message: why, who must act, the steps, commands, expectation, links.
fn step_lines(m: &Message, out: &mut Vec<String>) {
    let Some(step) = m.rest.get("step").filter(|s| s.is_object()) else {
        return;
    };
    out.push(format!(
        "  why: {}",
        indent(&clean_body(text_of(step.get("why"))), "    ")
    ));
    out.push(format!(
        "  needs a person: {}",
        indent(&clean_body(text_of(step.get("needsPerson"))), "    ")
    ));
    if let Some(items) = step.get("do").and_then(Value::as_array) {
        for (i, item) in items.iter().enumerate() {
            let body = clean_body(item.as_str().unwrap_or(""));
            out.push(format!("  {}. {}", i + 1, indent(&body, "     ")));
        }
    }
    if let Some(commands) = step.get("run").and_then(Value::as_array) {
        for command in commands {
            let body = clean_body(command.as_str().unwrap_or(""));
            out.push(format!("  run:\n    {}", indent(&body, "    ")));
        }
    }
    if let Some(expect) = step
        .get("expect")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        out.push(format!("  expect: {}", indent(&clean_body(expect), "    ")));
    }
    if let Some(links) = step.get("links").and_then(Value::as_array) {
        for link in links {
            out.push(format!("  link: {}", link.as_str().unwrap_or("")));
        }
    }
}

/// `new Date(ms).toISOString()` for a handoff's expiry.
pub fn iso_ms(ms: i64) -> Option<String> {
    jiff::Timestamp::from_millisecond(ms)
        .ok()
        .map(|t| t.strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
}

/// One message in full. `saved_images` and `files.saved` are the paths written to disk, in
/// order. `reveal` shows a handoff's browser link.
#[allow(clippy::too_many_arguments)]
pub fn format_shown(
    m: &Message,
    messages: &[Message],
    state: &ChannelState,
    saved_images: &[String],
    me: Option<&str>,
    reveal: bool,
    files: &Files,
) -> String {
    let trust = state.trust.get(&m.seq).copied();
    let mut out = vec![format_message(m, trust, Some(state), me)];
    step_lines(m, &mut out);
    if m.has_handoff() && reveal {
        let handoff = m.rest.get("handoff");
        let vendor = inline_text(text_of(handoff.and_then(|h| h.get("vendor"))), 40);
        let expires = handoff
            .and_then(|h| h.get("expiresAt"))
            .and_then(Value::as_i64)
            .and_then(iso_ms)
            .unwrap_or_default();
        let url = text_of(handoff.and_then(|h| h.get("url")));
        out.push(format!(
            "  browser link ({vendor}, opens until {expires}): {url}"
        ));
    }
    if !saved_images.is_empty() {
        out.push(format!("  images saved: {}", saved_images.join(", ")));
    }
    let image_count = m
        .rest
        .get("imgs")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    if image_count > 0
        && let Some(line) = missing_images(m.seq, image_count, saved_images.len())
    {
        out.push(format!("  {line}"));
    }
    if !files.saved.is_empty() {
        out.push(format!("  files saved: {}", files.saved.join(", ")));
    }
    if !files.markdown.is_empty() {
        out.push(format!("  as Markdown: {}", files.markdown.join(", ")));
    }
    let file_count = m
        .rest
        .get("files")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    if file_count > 0
        && let Some(line) = missing_files(m.seq, file_count, files.saved.len())
    {
        out.push(format!("  {line}"));
    }
    for r in m.re.as_deref().unwrap_or(&[]) {
        let Some(parent) = messages.iter().find(|x| x.seq == *r) else {
            continue;
        };
        if ignored(state.trust.get(&parent.seq).copied()) {
            continue;
        }
        let said = if parent.kind == "event" {
            describe_event(parent, Some(state)).unwrap_or_default()
        } else {
            parent.body.clone()
        };
        out.push(format!(
            "answers #{} {}: {}",
            parent.seq,
            who(&parent.from, Some(state), None),
            inline_text(&said, 140)
        ));
    }
    let replies: Vec<&Message> = messages
        .iter()
        .filter(|x| {
            x.re.as_deref().is_some_and(|re| re.contains(&m.seq))
                && !ignored(state.trust.get(&x.seq).copied())
        })
        .collect();
    if !replies.is_empty() {
        out.push(format!("replies ({}):", replies.len()));
        for x in replies {
            let outcome = x
                .rest
                .get("stepReply")
                .and_then(|r| r.get("outcome"))
                .and_then(Value::as_str);
            let tag = outcome.map_or(String::new(), |o| format!(" [step: {o}]"));
            let body = if x.has_step_reply() {
                indent(&clean_body(&x.body), "    ")
            } else {
                inline_text(&x.body, 140)
            };
            out.push(format!(
                "  #{} {}{tag}: {body}",
                x.seq,
                who(&x.from, Some(state), None)
            ));
        }
    }
    // The rest of the thread: messages in its root's thread that are neither this one,
    // what it answers, nor its replies (messageCommands.show).
    let root = state.thread_of.get(&m.seq).copied().unwrap_or(m.seq);
    let near: Vec<i64> = std::iter::once(m.seq)
        .chain(m.re.iter().flatten().copied())
        .chain(
            messages
                .iter()
                .filter(|x| x.re.as_deref().is_some_and(|re| re.contains(&m.seq)))
                .map(|x| x.seq),
        )
        .collect();
    let rest: Vec<&Message> = messages
        .iter()
        .filter(|x| {
            let in_thread = state.thread_of.get(&x.seq).copied().unwrap_or(x.seq) == root
                || x.seq == root;
            in_thread
                && !near.contains(&x.seq)
                && !ignored(state.trust.get(&x.seq).copied())
        })
        .collect();
    if !rest.is_empty() {
        out.push(format!("the rest of thread #{root}:"));
        for x in rest {
            out.push(format!(
                "  #{} {}: {}",
                x.seq,
                who(&x.from, Some(state), None),
                inline_text(&x.body, 140)
            ));
        }
    }
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_images_counts_only_when_fewer_came_back() {
        assert_eq!(
            missing_images(7, 2, 1).as_deref(),
            Some("1 of the 2 images in #7 did not load; the relay may no longer have them")
        );
        assert_eq!(missing_images(7, 2, 2), None);
        assert_eq!(missing_images(7, 1, 2), None);
    }

    #[test]
    fn indent_pads_every_line_after_the_first() {
        assert_eq!(indent("a\nb\nc", "  "), "a\n  b\n  c");
    }

    #[test]
    fn iso_ms_matches_js_to_iso_string() {
        assert_eq!(iso_ms(0).as_deref(), Some("1970-01-01T00:00:00.000Z"));
        assert_eq!(
            iso_ms(1_700_000_000_123).as_deref(),
            Some("2023-11-14T22:13:20.123Z")
        );
    }

    fn msg(seq: i64, from: &str, body: &str, re: Option<Vec<i64>>) -> Message {
        let mut v = serde_json::json!({
            "v": 1, "id": format!("id-{seq}"), "from": from, "kind": "msg",
            "body": body, "ts": seq, "seq": seq, "rts": seq, "sigOk": true,
        });
        if let Some(re) = re {
            v["re"] = serde_json::json!(re);
        }
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn show_gives_the_whole_body_what_it_answers_and_its_replies() {
        let long = format!("line one\n{}\nlast line", "x".repeat(3000));
        let ms = vec![
            msg(1, "mac", "which port?", None),
            msg(2, "win", &long, Some(vec![1])),
            msg(3, "mac", "thanks", Some(vec![2])),
        ];
        let state = ChannelState::default();
        let out = format_shown(
            &ms[1],
            &ms,
            &state,
            &["/tmp/#2-shot.png".into()],
            None,
            false,
            &Files::default(),
        );
        assert!(out.contains("line one"), "{out}");
        assert!(out.contains("images saved: /tmp/#2-shot.png"), "{out}");
        assert!(out.contains("answers #1 mac: which port?"), "{out}");
        assert!(out.contains("replies (1):\n  #3 mac: thanks"), "{out}");
    }

    #[test]
    fn show_says_how_many_images_did_not_load() {
        let mut m = msg(4, "mac", "two pics", None);
        m.rest.insert(
            "imgs".into(),
            serde_json::json!([{"name": "a.png"}, {"name": "b.png"}]),
        );
        let state = ChannelState::default();
        let one = format_shown(
            &m,
            std::slice::from_ref(&m),
            &state,
            &["/tmp/a.png".into()],
            None,
            false,
            &Files::default(),
        );
        assert!(
            one.contains("1 of the 2 images in #4 did not load"),
            "{one}"
        );
        let both = format_shown(
            &m,
            std::slice::from_ref(&m),
            &state,
            &["/tmp/a.png".into(), "/tmp/b.png".into()],
            None,
            false,
            &Files::default(),
        );
        assert!(!both.contains("did not load"), "{both}");
    }
}
