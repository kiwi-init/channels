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
