//! A stand-in harness for kiwi-harness's end-to-end tests. It picks its protocol from its
//! arguments, the way the real programs are started:
//!
//! - `-p --input-format stream-json …`: Claude Code
//! - `app-server`: Codex, many threads in one process
//! - `acp` or `agent stdio`: an ACP agent
//! - `--mode rpc`: pi
//! - `tty`: an interactive harness for a tmux pane
//!
//! Every message is answered `echo: <message>`. Words in a message change what happens:
//! `#hang` never answers and `#crash` exits 3 mid-turn (unless the message is a revive),
//! `#works` uses a tool first, `#hangforever` never answers at all, `#slow` answers after 0.4 s, `#fail` fails the turn, `#child` starts a
//! `sleep 300` grandchild first. `#takes2` waits for two more messages and answers all three in
//! one turn, `#alone` has Claude Code start and end a turn of its own first, and `#oldid` names a
//! message from another run as answered too. With `FAKE_NO_LIST` set, Claude Code doesn't say which
//! messages a turn answered, like its older versions. `#bgruns` leaves Claude Code with a background
//! command that never ends, and `#bgchats` with one that is reported again every 0.1 s. `#bgends` leaves one that ends after 0.9 s and starts a turn, silent for
//! 0.7 s, and with `#bghangs` that turn never ends. A session id starting `dead-` can't be resumed. With `FAKE_LOG` set,
//! each start, message and child is appended to that file as a JSON line.

use serde_json::{Value, json};
use std::io::{BufRead, Write};

fn log(v: Value) {
    if let Some(path) = std::env::var_os("FAKE_LOG")
        && let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
    {
        let _ = writeln!(f, "{v}");
    }
}

fn say(v: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

/// What a message asks for, after running any `#child`.
enum Act {
    Answer,
    Hang,
    Fail,
}

fn act(text: &str) -> Act {
    log(json!({ "ev": "input", "pid": std::process::id(), "text": text }));
    if text.contains("#child")
        && let Ok(child) = std::process::Command::new("sleep").arg("300").spawn()
    {
        log(json!({ "ev": "child", "pid": child.id() }));
    }
    // A revived session is told so first; it then answers, unless told to hang forever.
    let revived = text.contains("Kiwi restarted");
    if text.contains("#slow") {
        std::thread::sleep(std::time::Duration::from_millis(400));
    }
    if text.contains("#crash") && !revived {
        std::process::exit(3);
    }
    if text.contains("#hangforever") || (text.contains("#hang") && !revived) {
        Act::Hang
    } else if text.contains("#fail") {
        Act::Fail
    } else {
        Act::Answer
    }
}

fn refuses_first() -> bool {
    std::env::var_os("FAKE_REFUSES_FIRST")
        .is_some_and(|mark| std::fs::File::create_new(mark).is_ok())
}

fn hear(text: &str) {
    if text.contains("#unheard") && !text.contains("Kiwi restarted") {
        std::process::exit(3);
    }
}

fn after(args: &[String], flag: &str) -> Option<String> {
    args.iter()
        .position(|a| a == flag)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let pid = std::process::id();
    let has = |w: &str| args.iter().any(|a| a == w);
    let mode = if has("stream-json") {
        "claude"
    } else if has("app-server") {
        "codex"
    } else if has("rpc") {
        "pi"
    } else if has("tty") {
        "tty"
    } else {
        "acp"
    };
    let told = std::env::var_os("FAKE_LOG_IDENTITY").is_some();
    let kiwi: serde_json::Map<String, Value> = std::env::vars()
        .filter(|_| told)
        .filter(|(k, _)| k.starts_with("KIWI_") || k.starts_with("CHANNELS_"))
        .map(|(k, v)| (k, json!(v)))
        .collect();
    let resume = after(&args, "--resume").or_else(|| after(&args, "--session"));
    log(
        json!({ "ev": "spawn", "pid": pid, "mode": mode, "resume": resume, "kiwi_as": std::env::var("KIWI_AS").ok(), "kiwi": kiwi }),
    );
    if resume.as_deref().is_some_and(|r| r.starts_with("dead-")) {
        if mode == "claude" {
            say(
                json!({ "type": "result", "subtype": "error_during_execution", "is_error": true, "errors": ["No conversation found"] }),
            );
        }
        eprintln!(
            "No conversation found with session ID: {}",
            resume.unwrap_or_default()
        );
        std::process::exit(1);
    }
    match mode {
        "claude" => claude(resume.unwrap_or_else(|| format!("c-{pid}"))),
        "codex" => codex(),
        "pi" => pi(resume.unwrap_or_else(|| format!("pi-{pid}"))),
        "tty" => tty(),
        _ => acp(),
    }
}

fn lines() -> impl Iterator<Item = Value> {
    std::io::stdin()
        .lock()
        .lines()
        .map_while(Result::ok)
        .filter_map(|l| serde_json::from_str(&l).ok())
}

fn in_background(text: &str) {
    let tasks = |tasks: Value| {
        say(json!({ "type": "system", "subtype": "background_tasks_changed", "tasks": tasks }));
    };
    let input = json!({ "command": "npm run dev -- --token x", "description": "Start the site" });
    let call = json!({ "type": "tool_use", "id": "t1", "name": "Bash", "input": input });
    say(json!({ "type": "assistant", "message": { "content": [call] } }));
    tasks(json!([{ "task_id": "b1", "task_type": "local_bash", "description": "Start the site" }]));
    say(
        json!({ "type": "system", "subtype": "task_started", "task_id": "b1", "tool_use_id": "t1", "description": "Start the site" }),
    );
    if text.contains("#bgchats") {
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(std::time::Duration::from_millis(100));
                tasks(json!([{ "task_id": "b1", "description": "Start the site" }]));
            }
        });
        return;
    }
    let hangs = text.contains("#bghangs");
    if !hangs && !text.contains("#bgends") {
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(900));
        tasks(json!([]));
        say(json!({ "type": "system", "subtype": "init", "session_id": "own", "model": "fake-1" }));
        if hangs {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(700));
        say(json!({ "type": "result", "subtype": "success", "is_error": false, "result": "own" }));
    });
}

fn claude(session: String) {
    let mut init = false;
    let mut rows = lines();
    while let Some(row) = rows.next() {
        let mut took = vec![row.clone()];
        if row["message"]["content"]
            .as_str()
            .is_some_and(|t| t.contains("#takes2"))
        {
            took.extend(rows.by_ref().take(2));
        }
        let texts: Vec<&str> = took
            .iter()
            .filter_map(|r| r["message"]["content"].as_str())
            .collect();
        let text = texts.join(" + ");
        let mut ids: Vec<Value> = took.iter().map(|r| r["uuid"].clone()).collect();
        if text.contains("#oldid") {
            ids.push(json!("6f1c1b1e-0000-4000-8000-000000000000"));
        }
        let result = |mut v: Value| {
            if std::env::var_os("FAKE_NO_LIST").is_none() {
                v["user_message_uuids"] = json!(ids);
            }
            say(v);
        };
        if !init {
            init = true;
            say(
                json!({ "type": "system", "subtype": "init", "session_id": session, "model": "fake-1" }),
            );
        }
        if text.contains("#compact") {
            say(json!({ "type": "system", "subtype": "compact_boundary" }));
        }
        if text.contains("#bg") {
            in_background(&text);
        }
        if text.contains("#works") {
            let call = json!({ "type": "tool_use", "id": "w1", "name": "Bash", "input": {} });
            say(json!({ "type": "assistant", "message": { "content": [call] } }));
        }
        if text.contains("#alone") {
            say(
                json!({ "type": "result", "subtype": "success", "is_error": false, "result": "by itself", "origin": { "kind": "task-notification" } }),
            );
        }
        match act(&text) {
            Act::Hang => {}
            Act::Fail => result(
                json!({ "type": "result", "subtype": "error_during_execution", "is_error": true, "errors": ["it failed"] }),
            ),
            Act::Answer => {
                say(
                    json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": format!("echo: {text}") }] } }),
                );
                result(
                    json!({ "type": "result", "subtype": "success", "is_error": false, "result": format!("echo: {text}") }),
                );
            }
        }
    }
}

fn codex() {
    let mut threads = 0;
    for row in lines() {
        let id = row["id"].clone();
        let params = &row["params"];
        match row["method"].as_str() {
            Some("initialize") if refuses_first() => {
                say(json!({ "id": id, "error": { "message": "not now" } }))
            }
            Some("initialize") => say(json!({ "id": id, "result": {} })),
            Some("thread/start") => {
                threads += 1;
                let th = format!("th-{threads}-{}", std::process::id());
                log(json!({ "ev": "thread", "thread": th, "config": params["config"] }));
                say(json!({ "id": id, "result": { "thread": { "id": th } } }));
            }
            Some("thread/resume") => {
                let th = params["threadId"].as_str().unwrap_or("").to_owned();
                log(
                    json!({ "ev": "thread", "thread": th, "resumed": true, "config": params["config"] }),
                );
                if th.starts_with("dead-") {
                    say(json!({ "id": id, "error": { "message": "no rollout found" } }));
                } else {
                    say(json!({ "id": id, "result": { "thread": { "id": th } } }));
                }
            }
            Some("turn/start") => {
                let th = params["threadId"].clone();
                let text = params["input"][0]["text"].as_str().unwrap_or("").to_owned();
                hear(&text);
                say(json!({ "id": id, "result": { "turn": { "id": "tu" } } }));
                let done = |status: &str| {
                    say(
                        json!({ "method": "turn/completed", "params": { "threadId": th, "turn": { "id": "tu", "status": status } } }),
                    )
                };
                if text.contains("#works") {
                    let item = json!({ "type": "commandExecution", "id": "w1", "command": "ls" });
                    say(
                        json!({ "method": "item/completed", "params": { "threadId": th, "item": item } }),
                    );
                }
                match act(&text) {
                    Act::Hang => {}
                    Act::Fail => done("failed"),
                    Act::Answer => {
                        say(
                            json!({ "method": "item/completed", "params": { "threadId": th, "item": { "type": "agentMessage", "text": format!("echo: {text}") } } }),
                        );
                        done("completed");
                    }
                }
            }
            Some("turn/interrupt") => say(json!({ "id": id, "result": {} })),
            _ => {}
        }
    }
}

fn acp() {
    let mut session = format!("a-{}", std::process::id());
    for row in lines() {
        let id = row["id"].clone();
        let reply = |result: Value| say(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
        match row["method"].as_str() {
            Some("initialize") if refuses_first() => {
                say(json!({ "jsonrpc": "2.0", "id": id, "error": { "message": "not now" } }))
            }
            Some("initialize") => reply(
                json!({ "protocolVersion": 1, "agentCapabilities": { "loadSession": true, "sessionCapabilities": { "resume": {} } } }),
            ),
            Some("session/new") => reply(json!({ "sessionId": session })),
            Some("session/resume") => {
                session = row["params"]["sessionId"].as_str().unwrap_or("").to_owned();
                reply(json!({}));
            }
            Some("session/prompt") => {
                let text = row["params"]["prompt"][0]["text"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned();
                hear(&text);
                if text.contains("#works") {
                    let call = json!({ "sessionUpdate": "tool_call", "toolCallId": "w1", "title": "ls", "kind": "execute" });
                    say(
                        json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": session, "update": call } }),
                    );
                }
                match act(&text) {
                    Act::Hang => {}
                    Act::Fail => reply(json!({ "stopReason": "refusal" })),
                    Act::Answer => {
                        let chunk = json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": format!("echo: {text}") } });
                        say(
                            json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": session, "update": chunk } }),
                        );
                        reply(json!({ "stopReason": "end_turn" }));
                    }
                }
            }
            _ => {}
        }
    }
}

fn pi(session: String) {
    for row in lines() {
        let id = row["id"].clone();
        match row["type"].as_str() {
            Some("get_state") => say(
                json!({ "type": "response", "id": id, "success": true, "data": { "sessionId": session, "model": { "id": "fake-1" } } }),
            ),
            Some("prompt") => {
                let text = row["message"].as_str().unwrap_or("").to_owned();
                hear(&text);
                say(
                    json!({ "type": "response", "id": id, "success": true, "data": { "disposition": "started" } }),
                );
                if text.contains("#works") {
                    say(
                        json!({ "type": "tool_execution_start", "toolCallId": "w1", "toolName": "bash", "args": { "command": "ls" } }),
                    );
                }
                match act(&text) {
                    Act::Hang => {}
                    Act::Fail => {
                        say(
                            json!({ "type": "message_update", "assistantMessageEvent": { "type": "error", "reason": "it failed" } }),
                        );
                        say(json!({ "type": "agent_settled", "aborted": false }));
                    }
                    Act::Answer => {
                        say(
                            json!({ "type": "message_update", "assistantMessageEvent": { "type": "text_delta", "delta": format!("echo: {text}") } }),
                        );
                        say(json!({ "type": "agent_settled", "aborted": false }));
                    }
                }
            }
            _ => {}
        }
    }
}

/// An interactive prompt: bracketed paste on, `> `, and each pasted line answered.
fn tty() {
    let mut out = std::io::stdout();
    let _ = write!(out, "\x1b[?2004h> ");
    let _ = out.flush();
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let text = line.replace("\x1b[200~", "").replace("\x1b[201~", "");
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        if let Act::Answer = act(text) {
            let _ = write!(out, "echo: {text}\r\n> ");
            let _ = out.flush();
        }
    }
}
