//! Port of packages/core/src/memory.ts.
//!
//! Project memory: notes kept as `memory.TOPIC` facts, plus plain notes saved
//! before notes and memory were one.

use crate::js;
use crate::membership::inline_text;
use crate::schedules::FactLike;
use crate::serde_util::OMap;

const MEMORY_FACT: &str = "memory.";
pub const MEMORY_MAX: usize = 10_000;

/// `^[a-z0-9][a-z0-9-]{0,47}$`.
pub fn is_topic(v: &str) -> bool {
    let b = v.as_bytes();
    !b.is_empty()
        && b.len() <= 48
        && matches!(b[0], b'a'..=b'z' | b'0'..=b'9')
        && b[1..]
            .iter()
            .all(|c| matches!(c, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

/// A topic as typed loosely, as a short slug.
pub fn topic_of(raw: &str) -> String {
    let lower = js::lower(js::trim(raw));
    let mut out = String::with_capacity(lower.len());
    let mut in_run = false;
    for c in lower.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
            in_run = false;
        } else if !in_run {
            out.push('-');
            in_run = true;
        }
    }
    let trimmed = out.trim_matches('-');
    // ASCII only by now, so bytes are UTF-16 units.
    trimmed[..trimmed.len().min(48)].to_string()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MemoryNote {
    pub topic: String,
    /// The fact it's stored under: memory.TOPIC, or the key of a note saved before notes
    /// and memory were one.
    pub key: String,
    pub text: String,
    pub by: String,
    pub ts: i64,
}

/// Keys the app and the CLI keep for themselves (role and routing preferences,
/// schedules, the flow, checkpoints): settings, not memory.
/// `^((ro(le|ute)|areas|brief|schedule(-ran)?|ended)\.|lead checkpoint\/|answering #|(flow|next)$)`
pub fn is_setting_key(key: &str) -> bool {
    const PREFIXES: [&str; 9] = [
        "role.",
        "route.",
        "areas.",
        "brief.",
        "schedule.",
        "schedule-ran.",
        "ended.",
        "lead checkpoint/",
        "answering #",
    ];
    PREFIXES.iter().any(|p| key.starts_with(p)) || key == "flow" || key == "next"
}

/// The notes among the facts, newest first. A note saved with `kiwi note KEY` before
/// notes were memory reads as the memory note on its key's topic, unless a
/// memory.TOPIC note is there.
pub fn memory_of<F: FactLike>(facts: &OMap<String, F>) -> Vec<MemoryNote> {
    let mut out: OMap<String, MemoryNote> = OMap::new();
    for (key, f) in facts {
        let mem = key.starts_with(MEMORY_FACT);
        let topic = if mem {
            key[MEMORY_FACT.len()..].to_string()
        } else {
            topic_of(key)
        };
        if is_topic(&topic) && (mem || (!is_setting_key(key) && !out.contains_key(&topic))) {
            let note = MemoryNote {
                topic: topic.clone(),
                key: key.clone(),
                text: f.value().to_string(),
                by: f.by().unwrap_or("").to_string(),
                ts: f.ts().unwrap_or(0),
            };
            out.insert(topic, note);
        }
    }
    let mut notes: Vec<MemoryNote> = out.into_iter().map(|(_, n)| n).collect();
    notes.sort_by(|a, b| b.ts.cmp(&a.ts).then_with(|| a.topic.cmp(&b.topic)));
    notes
}

pub fn memory_note<F: FactLike>(facts: &OMap<String, F>, topic: &str) -> Option<MemoryNote> {
    memory_of(facts).into_iter().find(|n| n.topic == topic)
}

pub fn is_memory_key(key: &str) -> bool {
    key.strip_prefix(MEMORY_FACT).is_some_and(is_topic)
}

/// The topics that share a word with `topic`, or hold it or sit inside it, closest first.
/// Ties break on byte order (TS: `localeCompare`, the same on topic slugs).
pub fn near_topics(topic: &str, topics: &[impl AsRef<str>], most: usize) -> Vec<String> {
    let words: Vec<&str> = topic.split('-').filter(|w| !w.is_empty()).collect();
    let mut scored: Vec<(&str, usize, bool)> = topics
        .iter()
        .map(|t| {
            let t = t.as_ref();
            let shared = t.split('-').filter(|w| words.contains(w)).count();
            (t, shared, t.contains(topic) || topic.contains(t))
        })
        .filter(|(t, shared, inside)| *t != topic && (*shared > 0 || *inside))
        .collect();
    scored.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.0.cmp(b.0))
    });
    scored
        .into_iter()
        .take(most)
        .map(|(t, _, _)| t.to_string())
        .collect()
}

/// A note's first line that says anything, without a heading's marks, as one short line.
pub fn summary_of(text: &str) -> String {
    let first = text
        .split('\n')
        .map(|l| {
            let without = l.trim_start_matches('#');
            let line = if without.len() < l.len() {
                js::trim_start(without)
            } else {
                l
            };
            js::trim(line)
        })
        .find(|l| !l.is_empty());
    inline_text(first.unwrap_or(""), 100)
}

/// The memory index an agent's brief shows. (TS default for `mc`: "kiwi".)
pub fn memory_index(notes: &[MemoryNote], mc: &str) -> Vec<String> {
    if notes.is_empty() {
        return vec![];
    }
    let mut out = vec![format!(
        "project memory ({} note{}; `{mc} memory TOPIC` reads one, `{mc} memory TOPIC --file note.md` saves one):",
        notes.len(),
        if notes.len() == 1 { "" } else { "s" }
    )];
    out.extend(notes.iter().map(|n| {
        format!(
            "  {}: {} ({})",
            n.topic,
            summary_of(&n.text),
            inline_text(&n.by, 40)
        )
    }));
    out
}

/// `MEMORY_RULE`: the rule every agent that can post is told. (TS default for `mc`: "kiwi".)
pub fn memory_rule(mc: &str) -> String {
    format!(
        "Project memory outlives sessions: read the notes in `{mc} memory` that bear on your work first, and save what a later agent would otherwise ask a person (a decision, a preference, a trap) with `{mc} memory TOPIC --append \"…\"`, one note per subject."
    )
}

#[cfg(test)]
mod tests {
    //! Ported from test/memory.test.ts.
    use super::*;

    #[derive(Clone)]
    struct F {
        value: &'static str,
        by: &'static str,
        ts: i64,
    }
    impl FactLike for F {
        fn value(&self) -> &str {
            self.value
        }
        fn ts(&self) -> Option<i64> {
            Some(self.ts)
        }
        fn by(&self) -> Option<&str> {
            Some(self.by)
        }
    }

    fn facts(list: &[(&'static str, &'static str, &'static str, i64)]) -> OMap<String, F> {
        list.iter()
            .map(|&(k, value, by, ts)| (k.to_string(), F { value, by, ts }))
            .collect()
    }

    fn base() -> OMap<String, F> {
        facts(&[
            (
                "memory.release-flow",
                "# Release flow\nTag RCs on v2, never main.",
                "atlas",
                20,
            ),
            (
                "memory.prefs",
                "Jonatas wants results, not questions.",
                "maya",
                30,
            ),
            ("memory.Bad Topic", "x", "atlas", 40),
            ("staging", "https://staging", "win", 50),
            ("role.reviewer", "codex", "win", 60),
        ])
    }

    #[test]
    fn notes_are_memory_facts_and_older_plain_notes_newest_first() {
        let notes = memory_of(&base());
        let topics: Vec<_> = notes.iter().map(|n| n.topic.as_str()).collect();
        assert_eq!(topics, ["staging", "prefs", "release-flow"]);
        assert_eq!(notes[0].key, "staging");
        assert_eq!(notes[0].text, "https://staging");
        assert_eq!(notes[1].key, "memory.prefs");
        assert!(is_memory_key("memory.prefs"));
        assert!(!is_memory_key("staging"));
        assert!(!is_memory_key("memory.Bad Topic"));
    }

    #[test]
    fn an_older_plain_note_reads_under_its_key_as_a_topic_and_a_memory_note_wins() {
        let old = facts(&[
            ("release.date", "Friday", "win", 5),
            ("memory.prefs", "new", "maya", 2),
            ("Prefs", "old", "maya", 1),
        ]);
        assert_eq!(
            memory_of(&old),
            vec![
                MemoryNote {
                    topic: "release-date".into(),
                    key: "release.date".into(),
                    text: "Friday".into(),
                    by: "win".into(),
                    ts: 5
                },
                MemoryNote {
                    topic: "prefs".into(),
                    key: "memory.prefs".into(),
                    text: "new".into(),
                    by: "maya".into(),
                    ts: 2
                },
            ]
        );
        assert_eq!(memory_note(&old, "prefs").unwrap().text, "new");
    }

    #[test]
    fn the_setting_keys_kept_out_of_memory() {
        for key in [
            "role.x",
            "route.x",
            "areas.x",
            "brief.x",
            "schedule.x",
            "schedule-ran.x",
            "ended.x",
            "lead checkpoint/x",
            "answering #3",
            "flow",
            "next",
        ] {
            assert!(is_setting_key(key), "{key}");
        }
        for key in ["staging", "flow.x", "nextjs", "roles", "memory.x"] {
            assert!(!is_setting_key(key), "{key}");
        }
    }

    #[test]
    fn a_topic_is_typed_loosely_and_stored_as_a_short_slug() {
        assert_eq!(topic_of("Release Flow!"), "release-flow");
        assert_eq!(topic_of("  --x--  "), "x");
        assert!(is_topic("release-flow"));
        assert!(!is_topic("-x"));
        assert!(!is_topic(&"a".repeat(49)));
    }

    #[test]
    fn the_index_shows_each_notes_first_line() {
        assert_eq!(summary_of("\n# Release flow\nTag RCs"), "Release flow");
        let index = memory_index(&memory_of(&base()), "kiwi");
        assert!(index[0].contains("project memory (3 notes;"));
        assert_eq!(index[3], "  release-flow: Release flow (atlas)");
        assert!(memory_index(&[], "kiwi").is_empty());
    }

    #[test]
    fn a_topic_that_isnt_there_points_at_near_ones() {
        let topics = ["release-flow", "release-notes-flow", "prefs", "deploy"];
        assert_eq!(
            near_topics("release", &topics, 3),
            ["release-flow", "release-notes-flow"]
        );
        assert_eq!(
            near_topics("notes-flow", &topics, 3),
            ["release-notes-flow", "release-flow"]
        );
        assert_eq!(near_topics("pref", &topics, 3), ["prefs"]);
        assert!(near_topics("staging", &topics, 3).is_empty());
        assert!(near_topics("release-flow", &["release-flow"], 3).is_empty());
        assert_eq!(near_topics("a", &["a-1", "a-2", "a-3", "a-4"], 3).len(), 3);
    }

    #[test]
    fn the_memory_rule_names_the_command() {
        assert!(memory_rule("kiwi").contains("`kiwi memory TOPIC --append \"…\"`"));
    }
}
