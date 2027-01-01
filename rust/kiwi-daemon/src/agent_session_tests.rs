use super::*;

fn lines(rows: &[Value]) -> Vec<String> {
    rows.iter().map(Value::to_string).collect()
}

fn shown(rows: &Rows) -> Vec<Value> {
    rows.all.iter().map(|r| r.to_json("/work")).collect()
}

fn seat(harness: &str, session: Option<&str>) -> Seat {
    Seat {
        id: "build/scout".into(),
        harness: harness.into(),
        session: session.map(str::to_owned),
        dir: "/work".into(),
    }
}

fn put(file: &Path, rows: &[Value]) {
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, lines(rows).join("\n") + "\n").unwrap();
}

fn claude() -> Vec<Value> {
    let at = "2026-12-28T20:00:00.000Z";
    let assistant =
        |b: Value| json!({ "type": "assistant", "timestamp": at, "message": { "content": [b] } });
    vec![
        json!({ "type": "user", "isMeta": true, "timestamp": at, "message": { "content": "hidden" } }),
        json!({ "type": "user", "timestamp": at, "message": { "content": "Do it<system-reminder>no</system-reminder>" } }),
        assistant(json!({ "type": "thinking", "thinking": "Hm." })),
        assistant(json!({ "type": "text", "text": "Looking." })),
        json!({ "type": "assistant", "isSidechain": true, "timestamp": at, "message": { "content": [{ "type": "text", "text": "child" }] } }),
        assistant(
            json!({ "type": "tool_use", "id": "t1", "name": "Bash", "input": { "command": "cd /work && bun test", "description": "Run the tests" } }),
        ),
        json!({ "type": "user", "timestamp": at, "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1", "content": "3 pass" }] } }),
        assistant(
            json!({ "type": "tool_use", "id": "t2", "name": "Read", "input": { "file_path": "/work/src/a.ts" } }),
        ),
    ]
}

#[test]
fn a_claude_transcript_shows_what_it_was_told_said_and_ran() {
    let rows = shown(&claude_rows(&lines(&claude())));
    let kinds: Vec<&str> = rows.iter().map(|r| r["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["prompt", "thought", "text", "tool", "tool"]);
    assert_eq!(rows[0]["text"], "Do it");
    assert_eq!(rows[3]["title"], "Run the tests");
    assert_eq!(rows[3]["about"], "bun test");
    assert_eq!(rows[3]["state"], "done");
    assert_eq!(rows[4]["does"], "read");
    assert_eq!(rows[4]["about"], "src/a.ts");
    assert_eq!(rows[4]["state"], "running");
}

#[test]
fn a_program_kept_what_its_own_transcript_shows() {
    let home = tempfile::tempdir().unwrap();
    let session = "0b7a4f6e-3c1d-4a52-9f0e-5d2c8b7a6e10";
    let dir = home.path().join("claude");
    let env = Env::from([(
        "CLAUDE_CONFIG_DIR".to_string(),
        dir.to_string_lossy().into_owned(),
    )]);
    put(
        &dir.join("projects/-work").join(format!("{session}.jsonl")),
        &claude(),
    );
    let seat = seat("claude", Some(session));
    let kept = |words: &str| program_kept(home.path(), &env, &seat, words, 0);
    assert!(kept("Do it"));
    assert!(!kept("Do something else"));
}

#[test]
fn words_that_began_with_spaces_are_found_behind_the_instructions() {
    for (said, prompt, found) in [
        ("  paint it\n— jo", "INSTRUCTIONS\n\n  paint it\n— jo", true),
        ("\n\tpaint it", "INSTRUCTIONS\n\n\n\tpaint it", true),
        ("  paint it", "  paint it", true),
        ("paint it", "INSTRUCTIONS\n\nplease paint it", false),
        ("paint it", "INSTRUCTIONS\npaint it", false),
    ] {
        assert_eq!(told(prompt, said.trim()), found, "{prompt:?}");
    }
}

#[test]
fn a_tool_left_open_when_the_agent_is_told_more_is_stopped() {
    let mut all = claude();
    all.push(json!({ "type": "user", "timestamp": "2026-12-28T20:01:00.000Z", "message": { "content": "Go on" } }));
    let rows = shown(&claude_rows(&lines(&all)));
    assert_eq!(rows[4]["state"], "stopped");
}

#[test]
fn a_codex_rollout_shows_its_commands_and_their_output() {
    let at = "2026-12-28T20:00:00.000Z";
    let item = |p: Value| json!({ "type": "response_item", "timestamp": at, "payload": p });
    let rows = codex_rows(&lines(&[
        item(
            json!({ "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "<environment_context>" }] }),
        ),
        json!({ "type": "event_msg", "timestamp": at, "payload": { "type": "user_message", "message": "Fix it" } }),
        item(
            json!({ "type": "reasoning", "summary": [{ "type": "summary_text", "text": "**Looking**" }] }),
        ),
        item(
            json!({ "type": "function_call", "call_id": "c1", "name": "shell", "arguments": json!({ "command": ["bash", "-lc", "rg panel"] }).to_string() }),
        ),
        item(
            json!({ "type": "function_call_output", "call_id": "c1", "output": json!({ "output": "none", "metadata": { "exit_code": 1 } }).to_string() }),
        ),
        item(
            json!({ "type": "custom_tool_call", "call_id": "c2", "name": "apply_patch", "input": "*** Begin Patch\n*** Update File: /work/a.ts\n+x" }),
        ),
        item(
            json!({ "type": "message", "role": "assistant", "content": [{ "type": "output_text", "text": "Fixed." }] }),
        ),
        json!({ "type": "event_msg", "timestamp": at, "payload": { "type": "task_complete" } }),
    ]));
    let got = shown(&rows);
    let kinds: Vec<&str> = got.iter().map(|r| r["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["prompt", "thought", "tool", "tool", "text"]);
    assert_eq!(got[1]["text"], "Looking");
    assert_eq!(got[2]["about"], "rg panel");
    assert_eq!(got[2]["state"], "failed");
    assert_eq!(got[3]["does"], "edit");
    assert_eq!(got[3]["about"], "a.ts");
    assert_eq!(got[3]["state"], "stopped");
}

#[test]
fn a_session_with_no_transcript_is_taped_and_only_its_owner_can_read_it() {
    let home = tempfile::tempdir().unwrap();
    let (at, env, id) = (home.path(), Env::new(), "build/scout");
    let seat = seat("agy", Some("a-1"));
    let mut tapes = Tapes::new(at);
    tape_prompt(at, id, "agy", "A message waits for you");
    let detail = |input, output: Option<&str>, ok| AgentEvent::ToolDetail {
        id: "t1".into(),
        title: None,
        input,
        output: output.map(str::to_owned),
        ok,
    };
    for e in [
        AgentEvent::Thought { text: "Hm".into() },
        AgentEvent::tool("t1", "execute", "Run the tests bun test"),
        detail(Some(json!({ "command": "bun test" })), None, None),
        detail(None, Some("1"), None),
        detail(None, Some("1\n2"), None),
    ] {
        tapes.event(id, "agy", &e);
    }
    let now = step(at, &env, &seat).unwrap();
    assert_eq!(
        (&now["does"], &now["about"], &now["state"]),
        (&json!("run"), &json!("bun test"), &json!("running"))
    );
    tapes.event(id, "agy", &detail(None, None, Some(true)));
    tapes.event(id, "agy", &AgentEvent::text("Done."));
    tapes.event(id, "agy", &AgentEvent::turn_failed("quota"));
    let got = read(at, &env, &seat, 200, None, &[]);
    let rows = got["rows"].as_array().unwrap();
    let kinds: Vec<&str> = rows.iter().map(|r| r["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["prompt", "thought", "tool", "text", "failed"]);
    let opened = body(at, &env, &seat, rows[2]["id"].as_str().unwrap()).unwrap();
    assert_eq!(opened, json!({ "input": "bun test", "output": "1\n2" }));
    let again = read(at, &env, &seat, 200, got["seen"].as_str(), &[]);
    assert_eq!(again["same"], true);
    let last = read(at, &env, &seat, 2, None, &[]);
    assert_eq!(last["rows"].as_array().unwrap().len(), 2);
    assert_eq!(last["more"], true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(tape_file(at, id)).unwrap().permissions();
        assert_eq!(mode.mode() & 0o777, 0o600);
    }
}

#[test]
fn claude_and_codex_are_read_from_their_own_files_and_never_taped() {
    let home = tempfile::tempdir().unwrap();
    let at = home.path();
    Tapes::new(at).event("build/scout", "claude", &AgentEvent::text("hi"));
    tape_prompt(at, "build/scout", "codex", "hi");
    assert!(!at.join("agents").exists());

    put(&at.join("c/projects/-work/s-1.jsonl"), &claude());
    let thread = "019b6700-0000-7000-8000-000000000001";
    let day = jiff::Timestamp::from_millisecond(uuid7_ms(thread).unwrap()).unwrap();
    put(
        &at.join("x/sessions")
            .join(day.strftime("%Y/%m/%d").to_string())
            .join(format!("rollout-1-{thread}.jsonl")),
        &[
            json!({ "type": "event_msg", "timestamp": "2026-12-28T20:00:00Z", "payload": { "type": "user_message", "message": "Fix it" } }),
        ],
    );
    let said = |k: &str, d: &str| (k.to_owned(), at.join(d).to_string_lossy().into_owned());
    let env = Env::from([said("CLAUDE_CONFIG_DIR", "c"), said("CODEX_HOME", "x")]);
    let count = |s: &Seat| {
        read(at, &env, s, 200, None, &[])["rows"]
            .as_array()
            .unwrap()
            .len()
    };
    assert_eq!(count(&seat("claude", Some("s-1"))), 5);
    assert_eq!(count(&seat("codex", Some(thread))), 1);
    assert_eq!(count(&seat("claude", None)), 0);
    assert_eq!(count(&seat("claude", Some("../s-1"))), 0);
}

#[test]
fn a_command_reads_without_its_shell_and_folder() {
    assert_eq!(plain_command("bash -lc 'cd /a && ls  -l'"), "ls -l");
    assert_eq!(plain_command("bun test"), "bun test");
    assert_eq!(plain_name("mcp__github__get_me"), "github get_me");
}
