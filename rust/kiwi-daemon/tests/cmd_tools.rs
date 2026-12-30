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

// ---- doctor (TS test/doctor.test.ts, the install and hooks checks) ----

use kiwi_core::doctor::Finding;
use kiwi_daemon::cmds::tools::doctor_findings;

fn env_of(pairs: &[(&str, &str)]) -> Map<String, Value> {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), json!(v)))
        .collect()
}

#[test]
fn says_kiwi_is_not_on_path_with_the_fix() {
    let home = tempfile::tempdir().unwrap();
    let env = env_of(&[
        ("HOME", home.path().to_str().unwrap()),
        ("PATH", ""),
        (
            "CLAUDE_CONFIG_DIR",
            home.path().join("nope").to_str().unwrap(),
        ),
    ]);
    let found = doctor_findings(home.path(), &env, Path::new("/nonexistent/channels"), &[]);
    assert!(matches!(&found[0], Finding::Ok { what } if what.starts_with("version  ")));
    match &found[1] {
        Finding::Fix { what, how } => {
            assert_eq!(what, "`kiwi` is not on PATH.");
            assert!(how.contains("export PATH=\""));
        }
        other => panic!("expected a fix, got {other:?}"),
    }
}

#[test]
fn hooks_say_not_installed_when_settings_exist_without_them() {
    let home = tempfile::tempdir().unwrap();
    let claude = home.path().join("claude");
    std::fs::create_dir_all(&claude).unwrap();
    std::fs::write(claude.join("settings.json"), "{}").unwrap();
    let env = env_of(&[
        ("HOME", home.path().to_str().unwrap()),
        ("PATH", ""),
        ("CLAUDE_CONFIG_DIR", claude.to_str().unwrap()),
    ]);
    let found = doctor_findings(home.path(), &env, Path::new("/nonexistent/channels"), &[]);
    let last = found.last().unwrap();
    assert_eq!(
        last,
        &Finding::fix(
            "Claude Code hooks are not installed.",
            "Run kiwi hooks install."
        )
    );
}

#[test]
fn hooks_are_ok_once_installed() {
    let home = tempfile::tempdir().unwrap();
    let claude = home.path().join("claude");
    std::fs::create_dir_all(&claude).unwrap();
    let path = claude.join("settings.json");
    install_settings(&path, "/opt/channels", false, None).unwrap();
    let env = env_of(&[
        ("HOME", home.path().to_str().unwrap()),
        ("PATH", ""),
        ("CLAUDE_CONFIG_DIR", claude.to_str().unwrap()),
    ]);
    let found = doctor_findings(home.path(), &env, Path::new("/nonexistent/channels"), &[]);
    assert_eq!(
        found.last().unwrap(),
        &Finding::ok("hooks    Claude Code hooks are installed")
    );
}

#[cfg(unix)]
#[test]
fn a_different_kiwi_on_path_is_reported_with_its_version() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let bins = home.path().join("bins");
    std::fs::create_dir_all(&bins).unwrap();
    let kiwi = bins.join("kiwi");
    std::fs::write(&kiwi, "#!/bin/sh\necho 'kiwi 0.0.1'\n").unwrap();
    std::fs::set_permissions(&kiwi, std::fs::Permissions::from_mode(0o755)).unwrap();
    let env = env_of(&[
        ("HOME", home.path().to_str().unwrap()),
        ("PATH", bins.to_str().unwrap()),
        (
            "CLAUDE_CONFIG_DIR",
            home.path().join("nope").to_str().unwrap(),
        ),
    ]);
    let found = doctor_findings(home.path(), &env, Path::new("/nonexistent/channels"), &[]);
    let mismatch = found.iter().find(
        |f| matches!(f, Finding::Fix { what, .. } if what.starts_with("the kiwi on PATH is 0.0.1")),
    );
    assert!(mismatch.is_some(), "expected a version mismatch: {found:?}");
}

#[test]
fn doctor_exit_code_is_one_only_when_a_finding_needs_fixing() {
    use kiwi_core::doctor::exit_code;
    assert_eq!(exit_code(&[Finding::ok("a")]), 0);
    assert_eq!(exit_code(&[Finding::ok("a"), Finding::fix("b", "c")]), 1);
}

#[test]
fn doctor_says_when_this_computer_kept_its_list_over_another() {
    let home = tempfile::tempdir().unwrap();
    let env = env_of(&[("HOME", home.path().to_str().unwrap()), ("PATH", "")]);
    let said = Finding::ok(format!("devices  {}", kiwi_core::doctor::LIST_SPLIT));
    let says = |split: &str| {
        std::fs::write(
            home.path().join("machine.json"),
            format!(
                r#"{{"identity":{{"pk":"p","sk":"s"}},"label":"laptop","relay":"https://x","device":{{"person":{{"pk":"q","name":"Ana"}},"links":[]{split}}}}}"#
            ),
        )
        .unwrap();
        doctor_findings(home.path(), &env, Path::new("/nonexistent/channels"), &[]).contains(&said)
    };
    assert!(!says(""));
    assert!(says(r#","split":{"kind":"open","at":1,"fork":"f"}"#));
    assert!(!says(r#","split":{"kind":"past","fork":"f"}"#));
}

#[test]
fn login_reports_a_paired_computer_with_its_person_and_label() {
    let home = tempfile::tempdir().unwrap();
    std::fs::write(
        home.path().join("machine.json"),
        r#"{"identity":{"pk":"p","sk":"s"},"label":"laptop","relay":"https://x","cert":{"name":"Ana"}}"#,
    )
    .unwrap();
    let env = env_of(&[
        ("HOME", home.path().to_str().unwrap()),
        ("PATH", ""),
        (
            "CLAUDE_CONFIG_DIR",
            home.path().join("nope").to_str().unwrap(),
        ),
    ]);
    let found = doctor_findings(home.path(), &env, Path::new("/nonexistent/channels"), &[]);
    assert!(found.contains(&Finding::ok(
        "login    one of Ana's devices (laptop): its agents get in on their own"
    )));
}

#[test]
fn login_reports_an_unpaired_computer_as_fine() {
    let home = tempfile::tempdir().unwrap();
    let env = env_of(&[
        ("HOME", home.path().to_str().unwrap()),
        ("PATH", ""),
        (
            "CLAUDE_CONFIG_DIR",
            home.path().join("nope").to_str().unwrap(),
        ),
    ]);
    let found = doctor_findings(home.path(), &env, Path::new("/nonexistent/channels"), &[]);
    assert!(
        found
            .iter()
            .any(|f| matches!(f, Finding::Ok { what } if what.starts_with("login    no:")))
    );
}

#[test]
fn cleanup_removes_dead_listeners_and_half_made_cli_files_but_keeps_live_ones() {
    use kiwi_daemon::cmds::tools::{Places, cleanup_at};
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let uuid = "0a1b2c3d-0000-4000-8000-000000000001";
    std::fs::write(bin.join(format!("kiwi.new-999999999-{uuid}")), "").unwrap();
    std::fs::write(bin.join("channels"), "keep").unwrap();
    let listeners = home.path().join("listeners");
    std::fs::create_dir_all(&listeners).unwrap();
    // A pid that cannot be alive (out of range for any process table).
    std::fs::write(listeners.join("x.999999999"), "").unwrap();
    let places = Places {
        home: home.path().to_path_buf(),
        bin: bin.clone(),
        apps: home.path().join("apps"),
        tmp: home.path().join("tmp"),
        bun: home.path().join("bun"),
        path: String::new(),
        now_ms: 0,
    };
    let done = cleanup_at(&places);
    assert!(!bin.join(format!("kiwi.new-999999999-{uuid}")).exists());
    assert!(
        bin.join("channels").exists(),
        "a finished binary is not debris"
    );
    assert!(!listeners.join("x.999999999").exists());
    assert!(done.removed.len() >= 2, "{done:?}");
}
