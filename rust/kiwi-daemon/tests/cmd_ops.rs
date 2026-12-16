//! Port of the TypeScript harness inventory checks (test/harnesses.test.ts, the
//! "finds each harness on the PATH" case) against the ops group's `agent harnesses`.

#![cfg(unix)]

use kiwi_core::harness_inventory::Row;
use kiwi_daemon::cmds::ops::inventory_in;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

fn script(dir: &Path, name: &str, body: &str) {
    std::fs::create_dir_all(dir).unwrap();
    let p = dir.join(name);
    std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn row<'a>(rows: &'a [Row], h: &str) -> &'a Row {
    rows.iter().find(|r| r.harness == h).unwrap()
}

#[test]
fn finds_each_harness_with_its_version_and_lists_the_missing_ones() {
    let root = tempfile::tempdir().unwrap();
    let bins = root.path().join("bins");
    let more = root.path().join("more");
    script(&bins, "claude", "echo '2.0.1 (Claude Code)'");
    script(&bins, "codex", "echo 'codex-cli 0.163.0'");
    script(&bins, "agent", "echo 'grok 1.0.62 (1474f9cbdd91) [stable]'");
    script(&bins, "kimi-code", "echo '1.4.0' >&2");
    std::fs::write(bins.join("gemini"), "not runnable").unwrap();
    script(&more, "agent", "echo '2026.01.02-abc123'");

    let dirs = vec![
        bins.clone(),
        more.clone(),
        PathBuf::from("/usr/bin"),
        PathBuf::from("/bin"),
    ];
    let rows = inventory_in(&dirs);
    assert_eq!(rows.len(), 11);

    let claude = row(&rows, "claude");
    assert_eq!(
        claude.path.as_deref(),
        Some(bins.join("claude").to_str().unwrap())
    );
    assert_eq!(claude.version.as_deref(), Some("2.0.1"));
    // 2.0.1 is older than the first Claude Code Kiwi can wake through hooks (2.1.296).
    assert_eq!(claude.wake, None);
    assert_eq!(
        claude.why.as_deref(),
        Some("Claude Code 2.0.1 is older than 2.1.296, the first Kiwi can wake")
    );

    let codex = row(&rows, "codex");
    assert_eq!(codex.version.as_deref(), Some("0.163.0"));
    assert_eq!(codex.wake, Some(kiwi_core::wake::WakeVia::CodexQueue));
    assert_eq!(codex.why, None);

    // `agent` is Grok Build here, so Cursor takes the second `agent` on PATH.
    let cursor = row(&rows, "cursor");
    assert_eq!(
        cursor.path.as_deref(),
        Some(more.join("agent").to_str().unwrap())
    );
    assert_eq!(cursor.version.as_deref(), Some("2026.01.02-abc123"));

    let kimi = row(&rows, "kimi");
    assert_eq!(
        kimi.path.as_deref(),
        Some(bins.join("kimi-code").to_str().unwrap())
    );
    assert_eq!(kimi.version.as_deref(), Some("1.4.0"));

    assert_eq!(row(&rows, "grok").path, None);
    let gemini = row(&rows, "gemini");
    assert_eq!(gemini.path, None);
    assert_eq!(gemini.version, None);
}

#[test]
fn a_version_probe_that_runs_past_the_limit_is_no_version() {
    let root = tempfile::tempdir().unwrap();
    let bins = root.path().join("bins");
    script(&bins, "opencode", "sleep 30");
    let started = std::time::Instant::now();
    let rows = inventory_in(&[bins]);
    assert!(started.elapsed() < std::time::Duration::from_secs(15));
    let oc = row(&rows, "opencode");
    assert!(oc.path.is_some());
    assert_eq!(oc.version, None);
}
