//! Port of test/hooks-*.test.ts cases for Claude Code's settings (install, uninstall, status),
//! against the tools group's file helpers.

use kiwi_core::claude_hooks::State;
use kiwi_daemon::cmds::tools::{
    install_settings, read_settings, stable_bin, state_at, uninstall_settings, version_of,
};
use serde_json::{Map, Value, json};
use std::path::Path;

fn write(path: &Path, v: &Value) {
    std::fs::write(path, serde_json::to_string_pretty(v).unwrap()).unwrap();
}

#[test]
fn installs_into_an_empty_settings_file_and_reports_installed() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    install_settings(&path, "/opt/channels", false, Some([2, 1, 300])).unwrap();
    assert_eq!(
        state_at(&path, Some([2, 1, 300])).unwrap(),
        State::Installed
    );
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.ends_with("}\n"), "2-space JSON with a final newline");
    assert!(text.contains("'/opt/channels' hook prompt # kiwi"));
}

#[test]
fn old_claude_code_gets_no_listening_hooks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    install_settings(&path, "/opt/channels", false, Some([2, 0, 1])).unwrap();
    let s = read_settings(&path).unwrap();
    assert!(!s["hooks"]["Stop"].to_string().contains("listen"));
    assert_eq!(state_at(&path, Some([2, 0, 1])).unwrap(), State::Installed);
}

#[test]
fn install_keeps_the_users_own_hooks_and_uninstall_removes_only_ours() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    write(
        &path,
        &json!({
            "model": "opus",
            "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "echo mine" }] }] }
        }),
    );
    install_settings(&path, "/opt/channels", false, None).unwrap();
    let s = read_settings(&path).unwrap();
    assert_eq!(s["model"], json!("opus"));
    assert_eq!(s["hooks"]["Stop"].as_array().unwrap().len(), 2);

    uninstall_settings(&path).unwrap();
    let s = read_settings(&path).unwrap();
    assert_eq!(s["model"], json!("opus"));
    assert_eq!(
        s["hooks"],
        json!({ "Stop": [{ "hooks": [{ "type": "command", "command": "echo mine" }] }] })
    );
    assert_eq!(state_at(&path, None).unwrap(), State::Missing);
}

#[test]
fn uninstall_with_no_settings_file_writes_an_empty_object_like_ts() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    uninstall_settings(&path).unwrap();
    assert_eq!(read_settings(&path).unwrap(), Map::new());
}

#[test]
fn a_settings_file_that_is_not_an_object_is_an_error_and_is_left_alone() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    std::fs::write(&path, "[1,2]").unwrap();
    assert!(install_settings(&path, "/opt/channels", false, None).is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "[1,2]");
}

#[test]
fn version_comes_from_the_callers_environment() {
    let env: Map<String, Value> = [("AI_AGENT".to_string(), json!("claude-code_2-1-300_x"))]
        .into_iter()
        .collect();
    assert_eq!(version_of(&env), Some([2, 1, 300]));
    assert_eq!(version_of(&Map::new()), None);
}

#[test]
fn a_versioned_install_is_named_by_its_link() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let exe = home.join("versions").join("1.2.3").join("channels");
    std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
    std::fs::write(&exe, "").unwrap();
    // No link yet: the binary itself.
    assert_eq!(stable_bin(&exe), exe);
    let link = home.join("bin").join("channels");
    std::fs::create_dir_all(link.parent().unwrap()).unwrap();
    std::fs::write(&link, "").unwrap();
    assert_eq!(stable_bin(&exe), link);
    let plain = home.join("channels");
    assert_eq!(stable_bin(&plain), plain);
}
