//! Ports of test/memory.test.ts for the pure rules the `memory` commands rely on
//! (kiwi-core's memory module). The command-level cases need a live seat and are
//! not ported yet.

use kiwi_core::memory::{
    is_memory_key, is_setting_key, is_topic, memory_index, memory_of, near_topics, summary_of,
    topic_of,
};
use kiwi_core::schedules::FactLike;
use kiwi_core::serde_util::OMap;

#[derive(Clone)]
struct Fact {
    value: &'static str,
    by: &'static str,
    ts: i64,
}

impl FactLike for Fact {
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

fn facts(list: &[(&'static str, &'static str, &'static str, i64)]) -> OMap<String, Fact> {
    list.iter()
        .map(|&(k, value, by, ts)| (k.to_string(), Fact { value, by, ts }))
        .collect()
}

#[test]
fn notes_are_memory_facts_newest_first() {
    let f = facts(&[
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
        ("staging", "https://staging", "win", 40),
    ]);
    let topics: Vec<String> = memory_of(&f).into_iter().map(|n| n.topic).collect();
    assert_eq!(topics, ["staging", "prefs", "release-flow"]);
    let staging = &memory_of(&f)[0];
    assert_eq!(staging.key, "staging");
    assert_eq!(staging.text, "https://staging");
    assert!(is_memory_key("memory.prefs"));
    assert!(!is_memory_key("staging"));
    assert!(!is_memory_key("memory.Bad Topic"));
}

#[test]
fn an_older_plain_note_reads_as_a_topic_and_a_memory_note_wins() {
    let f = facts(&[
        ("release.date", "Friday", "win", 5),
        ("memory.prefs", "new", "maya", 2),
        ("Prefs", "old", "maya", 1),
    ]);
    let got: Vec<(String, String, String)> = memory_of(&f)
        .into_iter()
        .map(|n| (n.topic, n.key, n.text))
        .collect();
    assert_eq!(
        got,
        [
            (
                "release-date".into(),
                "release.date".into(),
                "Friday".into()
            ),
            ("prefs".into(), "memory.prefs".into(), "new".into()),
        ]
    );
}

#[test]
fn setting_keys_stay_out_of_memory() {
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
        assert!(is_setting_key(key), "{key} is a setting");
    }
    for key in ["staging", "flow.x", "nextjs", "roles", "memory.x"] {
        assert!(!is_setting_key(key), "{key} is not a setting");
    }
}

#[test]
fn a_topic_is_typed_loosely_and_stored_as_a_slug() {
    assert_eq!(topic_of("Release Flow!"), "release-flow");
    assert_eq!(topic_of("  --x--  "), "x");
    assert!(is_topic("release-flow"));
    assert!(!is_topic("-x"));
    assert!(!is_topic(&"a".repeat(49)));
}

#[test]
fn the_index_shows_each_notes_first_line() {
    assert_eq!(summary_of("\n# Release flow\nTag RCs"), "Release flow");
    let f = facts(&[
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
        ("staging", "https://staging", "win", 40),
    ]);
    let index = memory_index(&memory_of(&f), "kiwi");
    assert!(
        index[0].contains("project memory (3 notes;"),
        "{}",
        index[0]
    );
    assert_eq!(index[3], "  release-flow: Release flow (atlas)");
    assert!(memory_index(&[], "kiwi").is_empty());
}

#[test]
fn a_missing_topic_points_at_notes_that_share_a_word() {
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
