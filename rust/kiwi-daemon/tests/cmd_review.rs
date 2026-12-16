//! Port of the TypeScript spec ask checks (test/specs.test.ts, askArg in cli/commands/specs.ts)
//! against the review group.

use kiwi_daemon::cmds::review::parse_ask;

#[test]
fn an_ask_is_a_positive_number_with_an_optional_hash() {
    assert_eq!(parse_ask("12"), Some(12));
    assert_eq!(parse_ask("#12"), Some(12));
    assert_eq!(parse_ask("0"), None);
    assert_eq!(parse_ask("#"), None);
    assert_eq!(parse_ask(""), None);
    assert_eq!(parse_ask("12a"), None);
    assert_eq!(parse_ask("-3"), None);
}

use kiwi_daemon::cmds::review::{MAX_SPEC, spec_body};

#[test]
fn a_spec_needs_words_and_stays_under_the_limit() {
    assert!(spec_body("   \n").is_err());
    assert_eq!(spec_body("  what it's for  ").unwrap(), "what it's for");
    assert!(spec_body(&"a".repeat(MAX_SPEC)).is_ok());
    let over = spec_body(&"a".repeat(MAX_SPEC + 1)).unwrap_err();
    assert!(over.contains("the most a spec takes is 20000"), "{over}");
}

#[test]
fn the_limit_counts_utf16_units_like_the_typescript_cli() {
    // one astral character is two UTF-16 units
    let astral = "😀".repeat(MAX_SPEC / 2);
    assert!(spec_body(&astral).is_ok());
    assert!(spec_body(&format!("{astral}😀")).is_err());
}

use kiwi_daemon::cmds::review::tick_done_when;

const SPEC: &str = "## Done when\n- [ ] the export button works on Safari\n- [x] tests pass\n* [ ] docs are updated";

#[test]
fn a_tick_ticks_the_one_box_whose_line_has_the_words() {
    let out = tick_done_when(SPEC, "safari", true).unwrap();
    assert!(
        out.contains("- [x] the export button works on Safari"),
        "{out}"
    );
    assert!(out.contains("- [x] tests pass"));
    assert!(out.contains("* [ ] docs are updated"));
    let back = tick_done_when(&out, "tests pass", false).unwrap();
    assert!(back.contains("- [ ] tests pass"));
}

#[test]
fn a_tick_refuses_no_words_no_box_and_too_many_boxes() {
    assert!(
        tick_done_when(SPEC, "  ", true)
            .unwrap_err()
            .contains("say which box")
    );
    assert!(
        tick_done_when(SPEC, "nothing like this", true)
            .unwrap_err()
            .contains("no box in the spec says")
    );
    let two = "- [ ] fix the thing\n- [ ] fix the other thing";
    assert!(
        tick_done_when(two, "fix", true)
            .unwrap_err()
            .contains("2 boxes say")
    );
}
