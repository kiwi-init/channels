//! `internal wake` (TS `wake` in src/cli/commands/channel.ts, and src/wake-seats.ts): how
//! Kiwi wakes a seat when a message for it arrives. The verbs change config.json (`wakeOff`,
//! `wakeHooks`) or report the seats on this computer and the wake state of this one.
//!
//! Verbs: no word (this seat's wake state), `on`, `off`, `webhook URL`, `webhook off`,
//! `seats`, `seat ROOM_ID AGENT on|off`. The webhook's Authorization header is read from
//! stdin when it is piped, as TS does.

use super::{Out, done, fail, pos};
use crate::Shared;
use crate::hooks::config::{self, Config};
use crate::session::people::members_in;

use kiwi_core::format::ago;
use kiwi_core::wake::{WakeVia, wake_key, wake_words};
use kiwi_ipc::CmdParams;
use serde_json::{Map, Value, json};
use std::sync::Arc;

const USAGE: &str =
    "usage: kiwi wake [on|off|webhook URL|webhook off|seats|seat ROOM_ID AGENT on|off]";
const SEAT_USAGE: &str = "usage: kiwi wake seat ROOM_ID AGENT on|off [--json]";

/// Answer `internal wake …` (the plumbing verb behind `kiwi wake`); None for other paths.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    if c.path != ["internal"] || pos(c, 0) != Some("wake") {
        return None;
    }
    Some(super::on_blocking_pool(shared, c, run).await)
}

/// The `wakeOff` list, as keys.
fn wake_off(cfg: &Config) -> Vec<String> {
    cfg.get("wakeOff")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

/// Store the `wakeOff` list the way TS does: absent when empty.
fn set_wake_off(cfg: &mut Config, off: Vec<String>) {
    if off.is_empty() {
        cfg.remove("wakeOff");
    } else {
        cfg.insert("wakeOff".into(), json!(off));
    }
}

/// `wakeSeats` in wake-seats.ts: every agent seat on this computer, one per room and name.
fn wake_seats(home: &std::path::Path, cfg: &Config) -> Vec<Value> {
    let off = wake_off(cfg);
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for (alias, ch) in cfg
        .get("channels")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
    {
        let Some(room) = ch.get("roomId").and_then(Value::as_str) else {
            continue;
        };
        let owner = ch.get("owner").and_then(Value::as_str);
        let person = ch.get("person").and_then(Value::as_str);
        for agent in members_in(cfg, home, room) {
            if Some(agent.as_str()) == owner || Some(agent.as_str()) == person {
                continue;
            }
            if !seen.insert(format!("{room}/{agent}")) {
                continue;
            }
            let wake = if off.contains(&wake_key(alias, &agent)) {
                "off"
            } else {
                "on"
            };
            out.push(json!({ "room": room, "alias": alias, "agent": agent, "wake": wake }));
        }
    }
    out
}

/// `setWake` in wake-seats.ts: turn waking on or off for an agent in every channel that
/// has the room. False when no such seat exists on this computer.
fn set_seat_wake(
    home: &std::path::Path,
    room: &str,
    agent: &str,
    on: bool,
) -> Result<bool, String> {
    config::update(home, |cfg| {
        let keys: Vec<String> = cfg
            .get("channels")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .filter(|(_, ch)| {
                ch.get("roomId").and_then(Value::as_str) == Some(room)
                    && Some(agent) != ch.get("owner").and_then(Value::as_str)
                    && Some(agent) != ch.get("person").and_then(Value::as_str)
            })
            .map(|(alias, _)| wake_key(alias, agent))
            .collect();
        let found = !keys.is_empty() && members_in(cfg, home, room).iter().any(|a| a == agent);
        if found {
            let mut off = wake_off(cfg);
            for k in keys {
                off.retain(|x| x != &k);
                if !on {
                    off.push(k);
                }
            }
            set_wake_off(cfg, off);
        }
        found
    })
}

/// The lines `wake` prints for one seat's state (channel.ts wakeLine, untakenLine, unarmedLine).
fn seat_state_text(shared: &Arc<Shared>, alias: &str, me: &str, on: bool) -> String {
    let Some(h) = shared.agent(alias, me) else {
        if shared.rests(alias, me) {
            return format!(
                "{me} was ended in \"{alias}\", so it isn't woken until it joins or is started again"
            );
        }
        return format!("the daemon holds no seat for {me} in \"{alias}\" yet");
    };
    let harness = h.spec.harness.clone();
    // A joined seat is woken the way its newest record says (wake.ts pathOf, pulledPath).
    let how = if harness == "none" {
        crate::seat_wake::joined_how(shared, alias, me)
    } else {
        format!(
            "wakes via {}",
            WakeVia::parse(&harness)
                .map(wake_words)
                .unwrap_or(harness.as_str())
        )
    };
    let state = h.state.lock().unwrap();
    let now = crate::store::now_ms();
    let last = state
        .last_wake
        .as_ref()
        .and_then(|w| {
            let at = w.get("at").and_then(Value::as_i64).unwrap_or(now);
            let wvia = w
                .get("via")
                .and_then(Value::as_str)
                .and_then(WakeVia::parse)
                .map(wake_words)?;
            let unread = w.get("unread").and_then(Value::as_i64).unwrap_or(0);
            let ok = w.get("ok").and_then(Value::as_bool).unwrap_or(false);
            Some(format!(
                " · last wake {} via {wvia}, {unread} unread, {}",
                ago(at, now).trim_end_matches(" ago"),
                if ok { "ok" } else { "failed" }
            ))
        })
        .unwrap_or_default();
    let unarmed = state
        .unarmed
        .as_ref()
        .map(|u| {
            let since = u.get("since").and_then(Value::as_i64).unwrap_or(now);
            let why = u.get("why").and_then(Value::as_str).unwrap_or("");
            format!(
                " · listener not armed for {}: {why}",
                ago(since, now).trim_end_matches(" ago")
            )
        })
        .unwrap_or_default();
    format!(
        "wake {} · {how}{last}{unarmed}",
        if on { "on" } else { "off" }
    )
}

fn run(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let home = shared.home.as_path();
    let turn = pos(c, 1);
    if turn == Some("seats") {
        let cfg = config::load(home).map_err(fail)?;
        let seats = wake_seats(home, &cfg);
        let text = seats
            .iter()
            .map(|s| {
                format!(
                    "{}/{}: {}",
                    s["alias"].as_str().unwrap_or(""),
                    s["agent"].as_str().unwrap_or(""),
                    s["wake"].as_str().unwrap_or("")
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        let text = if text.is_empty() {
            "no seats on this computer".to_string()
        } else {
            text
        };
        return Ok(json!({ "text": text, "data": { "seats": seats } }));
    }
    if turn == Some("seat") {
        let (room, agent, on) = match (pos(c, 2), pos(c, 3), pos(c, 4)) {
            (Some(r), Some(a), Some(t)) if t == "on" || t == "off" => (r, a, t == "on"),
            _ => return Err(fail(SEAT_USAGE)),
        };
        if !set_seat_wake(home, room, agent, on).map_err(fail)? {
            return Err(fail(format!(
                "no seat for {agent} in that channel on this computer"
            )));
        }
        let cfg = config::load(home).map_err(fail)?;
        let seats = wake_seats(home, &cfg);
        let text = seats
            .iter()
            .filter(|s| s["room"].as_str() == Some(room) && s["agent"].as_str() == Some(agent))
            .map(|s| {
                format!(
                    "{}/{agent}: {}",
                    s["alias"].as_str().unwrap_or(""),
                    s["wake"].as_str().unwrap_or("")
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        return Ok(json!({ "text": text, "data": { "seats": seats } }));
    }
    let (alias, me) = crate::session::seat_for_cmd(home, c).map_err(fail)?;
    match turn {
        None => {
            let cfg = config::load(home).map_err(fail)?;
            let on = !wake_off(&cfg).contains(&wake_key(&alias, &me));
            let text = seat_state_text(shared, &alias, &me, on);
            done(
                text.clone(),
                json!({ "alias": alias, "as": me, "wake": on, "text": text }),
            )
        }
        Some(t @ ("on" | "off")) => {
            let key = wake_key(&alias, &me);
            config::update(home, |cfg| {
                let mut off = wake_off(cfg);
                off.retain(|x| x != &key);
                if t == "off" {
                    off.push(key.clone());
                }
                set_wake_off(cfg, off);
            })
            .map_err(fail)?;
            let text = if t == "off" {
                format!("Kiwi won't wake {me} in \"{alias}\"; read with `kiwi join`")
            } else {
                format!("Kiwi wakes {me} in \"{alias}\" when a message for it arrives")
            };
            done(text, json!({ "alias": alias, "as": me, "wake": t }))
        }
        Some("webhook") => webhook(shared, c, &alias, &me),
        Some(_) => Err(fail(USAGE)),
    }
}

/// `wake webhook URL` / `wake webhook off` (TS): POST to an https URL when a message arrives.
fn webhook(shared: &Arc<Shared>, c: &CmdParams, alias: &str, me: &str) -> Out {
    let home = shared.home.as_path();
    let key = wake_key(alias, me);
    let url = pos(c, 2).unwrap_or("");
    if url == "off" {
        config::update(home, |cfg| {
            if let Some(hooks) = cfg.get_mut("wakeHooks").and_then(Value::as_object_mut) {
                hooks.remove(&key);
                if hooks.is_empty() {
                    cfg.remove("wakeHooks");
                }
            }
        })
        .map_err(fail)?;
        return done(
            format!("Kiwi no longer wakes {me} in \"{alias}\" through a webhook"),
            json!({ "alias": alias, "as": me, "webhook": false }),
        );
    }
    if !url.starts_with("https://") {
        return Err(fail(
            "usage: printf %s \"$AUTHORIZATION\" | kiwi wake webhook https://… (or: kiwi wake webhook off)",
        ));
    }
    if !crate::session::http::callable(url) {
        return Err(fail(
            "Kiwi can't call that address, so nothing was saved. It has to look like https://host/path or https://host:port/path, without a user name or spaces.",
        ));
    }
    let piped = arg_str(c, "stdin").trim().to_string();
    let host = url["https://".len()..]
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .to_string();
    let mut entry: Map<String, Value> = Map::new();
    entry.insert("url".into(), json!(url));
    if !piped.is_empty() {
        entry.insert("authorization".into(), json!(piped));
    }
    config::update(home, |cfg| {
        let mut hooks = cfg
            .get("wakeHooks")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        hooks.insert(key.clone(), Value::Object(entry));
        cfg.insert("wakeHooks".into(), Value::Object(hooks));
    })
    .map_err(fail)?;
    let tail = if piped.is_empty() {
        " (no Authorization header: pipe one in if the webhook needs it)"
    } else {
        " with the Authorization header from stdin"
    };
    done(
        format!("Kiwi wakes {me} in \"{alias}\" by POSTing to {host}{tail}"),
        json!({ "alias": alias, "as": me, "webhook": true, "host": host }),
    )
}

fn arg_str<'a>(c: &'a CmdParams, k: &str) -> &'a str {
    c.args.get(k).and_then(Value::as_str).unwrap_or("")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_webhook_address_kiwi_cannot_call_is_not_saved() {
        let dir = tempfile::tempdir().unwrap();
        let daemon = crate::Daemon::start(dir.path(), crate::Plugins::default())
            .await
            .unwrap();
        let set = |url: &str| {
            let c = CmdParams {
                args: Map::from_iter([("_".into(), json!(["wake", "webhook", url]))]),
                ..CmdParams::default()
            };
            webhook(&daemon.shared, &c, "main", "wren")
        };
        let saved = || config::load(dir.path()).unwrap().get("wakeHooks").cloned();
        for url in ["https://", "https://me@example.test/", "https://a b/"] {
            assert!(set(url).is_err(), "{url}");
            assert_eq!(saved(), None);
        }
        assert!(set("https://example.test/routine").is_ok());
        assert!(saved().is_some());
        daemon.shared.stop();
        daemon.wait().await;
    }
}
