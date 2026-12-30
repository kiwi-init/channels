//! Port of the TypeScript harness inventory checks (test/harnesses.test.ts, the
//! "finds each harness on the PATH" case) against the ops group's `agent harnesses`, and every
//! `agent seat` action through the daemon's command path.

#![cfg(unix)]

use kiwi_core::harness_inventory::Row;
use kiwi_daemon::cmds::ops::{VERSION_LIMIT, inventory_in};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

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

    let rows = inventory_in(&[bins.clone(), more.clone()]);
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
    script(&bins, "opencode", "exec /bin/sleep 30");
    let started = std::time::Instant::now();
    let rows = inventory_in(&[bins]);
    let took = started.elapsed();
    assert!(
        took >= VERSION_LIMIT,
        "the program ended by itself after {took:?}"
    );
    assert!(took < std::time::Duration::from_secs(15));
    let oc = row(&rows, "opencode");
    assert!(oc.path.is_some());
    assert_eq!(oc.version, None);
}

fn seat_cmd(action: &str, more: serde_json::Value, cwd: &Path) -> kiwi_ipc::CmdParams {
    let mut args = serde_json::json!({ "_": [action] });
    for (k, v) in more.as_object().unwrap() {
        args[k] = v.clone();
    }
    serde_json::from_value(serde_json::json!({
        "path": ["agent", "seat"], "args": args, "cwd": cwd, "env": {}, "json": true,
    }))
    .unwrap()
}

async fn run_seat(
    shared: &std::sync::Arc<kiwi_daemon::Shared>,
    action: &str,
    more: serde_json::Value,
    cwd: &Path,
) -> Result<serde_json::Value, kiwi_daemon::Failure> {
    let c = seat_cmd(action, more, cwd);
    Box::pin(kiwi_daemon::cmds::cmd(shared, &c))
        .await
        .expect("the agent seat path is answered")
}

fn two_channels(bindings: serde_json::Value) -> String {
    serde_json::json!({
        "channels": {
            "here": { "roomId": "ab".repeat(16), "relay": "http://127.0.0.1:9" },
            "there": { "roomId": "cd".repeat(16), "relay": "http://127.0.0.1:9" },
        },
        "bindings": bindings,
    })
    .to_string()
}

#[tokio::test(flavor = "current_thread")]
async fn every_seat_action_the_help_names_is_answered_and_list_and_shared_say_what_runs() {
    use kiwi_daemon::cmds::ops::SEAT_USAGE;
    use serde_json::json;
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    std::fs::write(
        h.join("config.json"),
        two_channels(json!({
            "/work/a": { "alias": "here", "as": "wren", "harness": "codex", "session": "thread-9" },
            "/work/b": { "alias": "there", "as": "toucan", "harness": "codex", "session": "thread-9" },
        })),
    )
    .unwrap();
    let d = kiwi_daemon::Daemon::start(h, kiwi_daemon::Plugins::default())
        .await
        .unwrap();
    let shared = d.shared.clone();

    for action in ["hold", "bind", "release", "shared", "list"] {
        if let Err(f) = run_seat(&shared, action, json!({}), h).await {
            assert_ne!(f.error, SEAT_USAGE, "agent seat {action}");
        }
    }
    let unknown = run_seat(&shared, "nope", json!({}), h).await.unwrap_err();
    assert_eq!(unknown.error, SEAT_USAGE);
    for action in ["list", "shared", "hold", "bind", "release"] {
        assert!(SEAT_USAGE.contains(action), "the usage names {action}");
    }

    let shared_out = run_seat(&shared, "shared", json!({}), h).await.unwrap();
    assert_eq!(
        shared_out["text"],
        "wren runs in one session with @toucan in \"there\"\ntoucan runs in one session with @wren in \"here\""
    );
    assert_eq!(
        shared_out["data"],
        json!({ "seats": [
            { "room": "ab".repeat(16), "alias": "here", "agent": "wren",
              "with": [{ "room": "cd".repeat(16), "alias": "there", "agent": "toucan", "work": [] }] },
            { "room": "cd".repeat(16), "alias": "there", "agent": "toucan",
              "with": [{ "room": "ab".repeat(16), "alias": "here", "agent": "wren", "work": [] }] },
        ] })
    );

    let running = run_seat(&shared, "list", json!({}), h).await.unwrap();
    assert_eq!(running["text"], "no agent session runs on this computer");
    assert_eq!(running["data"], json!({ "version": 1, "seats": [] }));

    let all = run_seat(&shared, "list", json!({ "all": true }), h)
        .await
        .unwrap();
    assert_eq!(
        all["text"],
        "@wren in \"here\": not running\n@toucan in \"there\": not running"
    );
    let row = |channel: &str, handle: &str, folder: &str| {
        json!({
            "channel": channel, "handle": handle, "folder": folder, "harness": "codex",
            "model": null, "pid": null, "session": "thread-9", "running": false, "role": null,
            "state": null, "task": null, "gate": null, "link": null, "stale": false,
        })
    };
    assert_eq!(
        all["data"],
        json!({ "version": 1, "seats": [
            row("here", "wren", "/work/a"),
            row("there", "toucan", "/work/b"),
        ] })
    );

    std::fs::write(
        h.join("config.json"),
        two_channels(json!({
            "/work/a": { "alias": "here", "as": "wren", "harness": "codex", "session": "thread-1" },
            "/work/b": { "alias": "there", "as": "toucan", "harness": "kimi", "session": "kimi-pid-7" },
        })),
    )
    .unwrap();
    let none = run_seat(&shared, "shared", json!({}), h).await.unwrap();
    assert_eq!(
        none["text"],
        "no session on this computer runs seats in more than one channel"
    );
    assert_eq!(none["data"], json!({ "seats": [] }));

    shared.stop();
    d.wait().await;
}
