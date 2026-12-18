//! Waking a joined seat's harness from outside it, when a message for it arrives: part of
//! src/daemon/wake.ts (seatWakes). The seat's newest record in config.json says which harness
//! and session it is; `wake_path` says how. Ported: a Kimi Code session its Kimi server hosts
//! (POST a prompt to that server) and a routine webhook (grok-bot). Each try is a wake.log row.
//!
//! Not here yet: codex-queue, opencode-api and tmux typing.

use crate::hooks::config::Config;
use crate::hooks::procs::Env;
use crate::hooks::reach::kimi_server;
use kiwi_core::wake::{
    WakeCommand, WakeHarness, WakePath, WakeRecord, wake_key, wake_path, wake_prompt,
};
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

const WAKE_RUN: Duration = Duration::from_secs(60);

fn one_line(text: &str) -> String {
    let words: Vec<&str> = text.split_whitespace().collect();
    kiwi_core::js::slice_to(&words.join(" "), 200).to_string()
}

/// TS seatRecordFor: the seat's newest record in config.json's bindings.
fn record_for(cfg: &Config, alias: &str, agent: &str) -> Option<Value> {
    let when = |r: &Value| {
        r.get("seen")
            .or_else(|| r.get("at"))
            .and_then(Value::as_i64)
            .unwrap_or(0)
    };
    cfg.get("bindings")?
        .as_object()?
        .values()
        .flat_map(|v| match v {
            Value::Array(xs) => xs.clone(),
            x => vec![x.clone()],
        })
        .filter(|r| {
            r.get("alias").and_then(Value::as_str) == Some(alias)
                && r.get("as").and_then(Value::as_str) == Some(agent)
        })
        .fold(None, |best: Option<Value>, r| match best {
            Some(b) if when(&b) >= when(&r) => Some(b),
            _ => Some(r),
        })
}

fn daemon_env() -> Env {
    std::env::vars().collect()
}

async fn post(url: &str, headers: &[(&str, &str)], body: &Value) -> Result<(u16, Value), String> {
    let bytes = serde_json::to_vec(body).unwrap_or_default();
    let mut h: Vec<(&str, &str)> = vec![("content-type", "application/json")];
    h.extend_from_slice(headers);
    match crate::session::http::request(url, "POST", &h, Some(&bytes), WAKE_RUN).await {
        Ok(res) => Ok((
            res.status,
            serde_json::from_slice(&res.body).unwrap_or(Value::Null),
        )),
        Err(e) => Err(one_line(&e.why)),
    }
}

/// kimi-server.ts promptKimi.
async fn prompt_kimi(origin: &str, token: &str, session: &str, text: &str) -> Option<String> {
    let url = format!(
        "{origin}/api/v1/sessions/{}/prompts",
        crate::hooks::marks::encode_uri_component(session)
    );
    let auth = format!("Bearer {token}");
    let body = json!({ "content": [{ "type": "text", "text": text }] });
    match post(&url, &[("authorization", auth.as_str())], &body).await {
        Ok((status, b)) if (200..300).contains(&status) && b.get("code") == Some(&json!(0)) => None,
        Ok((status, b)) => Some(format!(
            "Kimi's server answered {status}{}",
            b.get("msg")
                .and_then(Value::as_str)
                .map(|m| format!(": {}", kiwi_core::js::slice_to(m, 160)))
                .unwrap_or_default()
        )),
        Err(why) => Some(format!("Kimi's server unreachable: {why}")),
    }
}

/// wake.ts postWake.
async fn post_wake(
    hook: &Value,
    alias: &str,
    agent: &str,
    unread: usize,
    prompt: &str,
) -> Option<String> {
    let Some(url) = hook.get("url").and_then(Value::as_str) else {
        return Some("no webhook set".into());
    };
    let auth = hook.get("authorization").and_then(Value::as_str);
    let headers: Vec<(&str, &str)> = auth.map(|a| vec![("authorization", a)]).unwrap_or_default();
    let body = json!({ "channel": alias, "agent": agent, "unread": unread, "prompt": prompt });
    match post(url, &headers, &body).await {
        Ok((status, _)) if (200..300).contains(&status) => None,
        Ok((status, _)) => Some(format!("webhook answered {status}")),
        Err(why) => Some(format!("webhook unreachable: {why}")),
    }
}

/// Wake a joined seat (no harness the daemon runs) that has `unread` new lines, when its
/// record names a way this port knows. Returns whether it tried.
pub async fn wake(home: &Path, alias: &str, agent: &str, unread: usize, cursor: i64) -> bool {
    let Ok(cfg) = crate::hooks::config::load(home) else {
        return false;
    };
    if !crate::hooks::reach::wake_on(&cfg, alias, agent) {
        return false;
    }
    let Some(rec) = record_for(&cfg, alias, agent) else {
        return false;
    };
    let s = |k: &str| rec.get(k).and_then(Value::as_str).map(str::to_string);
    let harness = s("harness").and_then(|h| WakeHarness::parse(&h));
    let pid = rec
        .get("pid")
        .and_then(Value::as_u64)
        .and_then(|p| u32::try_from(p).ok());
    let env = daemon_env();
    let served =
        harness == Some(WakeHarness::Kimi) && pid.is_some_and(|p| kimi_server(&env, p).is_some());
    let record = WakeRecord {
        harness,
        session: s("session"),
        harness_session: s("harnessSession"),
        served,
        held: false,
        tmux_pane: None,
    };
    let hook = cfg
        .get("wakeHooks")
        .and_then(|h| h.get(wake_key(alias, agent)))
        .filter(|v| v.is_object())
        .cloned();
    let path = wake_path(Some(&record), false, hook.is_some(), Default::default());
    let WakePath::Command { via, session } = path else {
        return false;
    };
    let prompt = wake_prompt(alias, agent);
    let (word, why) = match via {
        WakeCommand::KimiServer => {
            let why = match pid.and_then(|p| kimi_server(&env, p)) {
                Some(k) => prompt_kimi(&k.origin, &k.token, &session, &prompt).await,
                None => Some("Kimi's server for this session is gone".into()),
            };
            ("kimi-server", why)
        }
        WakeCommand::Webhook => (
            "webhook",
            post_wake(
                hook.as_ref().unwrap_or(&Value::Null),
                alias,
                agent,
                unread,
                &prompt,
            )
            .await,
        ),
        _ => return false,
    };
    crate::wake_log::append(
        home,
        &crate::wake_log::WakeRow {
            at: crate::store::now_ms(),
            alias,
            agent,
            via: word,
            unread: unread as i64,
            result: if why.is_none() { "ok" } else { "failed" },
            why: why.as_deref(),
            cursor,
        },
    );
    true
}

/// How a joined seat (no harness the daemon runs) is woken now, as `wake` says it (wake.ts
/// pathOf, then pulledPath while one of its listeners runs on this daemon): "wakes via …" or
/// "can't be woken: why".
pub fn joined_how(shared: &crate::Shared, alias: &str, agent: &str) -> String {
    use kiwi_core::wake::{PullSeat, WakeExtensions, pulled_path, via_of, wake_words};
    let attached = shared.held.lock().is_ok_and(|h| {
        h.iter().any(|(_, l)| {
            l.get("kind").and_then(Value::as_str) == Some("listen")
                && l.get("channel").and_then(Value::as_str) == Some(alias)
                && l.get("agent").and_then(Value::as_str) == Some(agent)
        })
    });
    let cfg = crate::hooks::config::load(&shared.home).unwrap_or_default();
    let rec = record_for(&cfg, alias, agent);
    let env = daemon_env();
    let record = rec.as_ref().map(|r| {
        let s = |k: &str| r.get(k).and_then(Value::as_str).map(str::to_string);
        let harness = s("harness").and_then(|h| WakeHarness::parse(&h));
        let pid = r
            .get("pid")
            .and_then(Value::as_u64)
            .and_then(|p| u32::try_from(p).ok());
        WakeRecord {
            harness,
            session: s("session"),
            harness_session: s("harnessSession"),
            served: harness == Some(WakeHarness::Kimi)
                && pid.is_some_and(|p| kimi_server(&env, p).is_some()),
            held: r.get("hold").is_some(),
            tmux_pane: r
                .get("tmux")
                .and_then(|t| t.get("pane"))
                .and_then(Value::as_str)
                .map(str::to_string),
        }
    });
    let as_env: serde_json::Map<String, Value> =
        env.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
    let claude_hooks = {
        let dir = crate::loops::claude::claude_dir(&env.clone().into_iter().collect());
        std::fs::read_to_string(dir.join("settings.json")).is_ok_and(|t| t.contains("hook listen"))
    };
    let webhook = cfg
        .get("wakeHooks")
        .and_then(|h| h.get(wake_key(alias, agent)))
        .is_some_and(Value::is_object);
    let ext = WakeExtensions {
        pi: crate::cmds::tools::extra_installed("pi", &as_env),
        mimo: crate::cmds::tools::extra_installed("mimo", &as_env),
    };
    let path = wake_path(record.as_ref(), claude_hooks, webhook, ext);
    let seat = record.as_ref().map(|r| PullSeat {
        harness: r.harness,
        held: r.held,
    });
    let path = pulled_path(&path, seat.as_ref(), attached);
    match (&path, via_of(&path)) {
        (_, Some(via)) => format!("wakes via {}", wake_words(via)),
        (WakePath::None { why }, None) => format!("can't be woken: {why}"),
        _ => "can't be woken".into(),
    }
}
