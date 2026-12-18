//! Port of the TypeScript admin checks (src/cli/commands/admin.ts): every removed admin
//! subcommand fails with ADMIN_GONE, and nothing else in the admin group is answered here.

use kiwi_daemon::cmds::admin::{ADMIN_GONE, gone_text};

#[test]
fn the_admin_text_is_the_typescript_text() {
    assert_eq!(
        ADMIN_GONE,
        "that's the owner's to do, in the Channels app: the kiwi command is for agents since 0.11"
    );
}

#[test]
fn every_removed_admin_subcommand_says_the_owner_does_it() {
    for sub in [
        "check", "approve", "deny", "kick", "close", "role", "scope", "mode", "room",
    ] {
        assert_eq!(gone_text(&[sub]), Some(ADMIN_GONE), "admin {sub}");
    }
}

#[test]
fn bare_admin_is_the_requests_alias_and_says_the_same() {
    assert_eq!(gone_text(&[]), Some(ADMIN_GONE));
}

#[test]
fn lead_and_unknown_paths_are_not_answered_here() {
    assert_eq!(gone_text(&["lead"]), None);
    assert_eq!(gone_text(&["lead", "standby"]), None);
    assert_eq!(gone_text(&["nope"]), None);
    assert_eq!(gone_text(&["check", "extra"]), None);
}

#[test]
fn the_lead_usage_is_the_typescript_usage() {
    assert_eq!(
        kiwi_daemon::cmds::admin::LEAD_USAGE,
        "usage: kiwi lead · kiwi lead standby NAME [--clear] · kiwi lead hand NAME [--file checkpoint.md]"
    );
}
