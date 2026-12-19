//! `kiwi lock` and `kiwi unlock` (src/cli/commands/leases.ts): the channel's leases, taken,
//! listed and let go by the seat the command speaks for.

use super::{Out, arg, done, fail, fail_exit, pos};
use crate::Shared;
use crate::session::lease::Blocks;
use crate::store::now_ms;
use kiwi_core::format::lease_line;
use kiwi_core::state::leases::place_in;
use kiwi_core::state::tasks::{parse_task_id, task_id};
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

const DEFAULT_LEASE: &str = "30m";
const IN_LINE: i32 = 3;
const WAIT_POLL: Duration = Duration::from_secs(2);

fn lists(w: &str) -> bool {
    matches!(w, "status" | "list" | "ls")
}

fn lets_go(w: &str) -> bool {
    matches!(w, "release" | "unlock" | "free")
}

/// `["lock"]` and `["lock", "take"]`: list, or take NAME.
pub async fn lock(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let name = pos(c, 0).map(str::to_string);
    if let Some(n) = name.as_deref().filter(|n| lets_go(n)) {
        return Err(fail(format!(
            "kiwi lock {n} takes no lease named \"{n}\": let one go with kiwi unlock {}",
            pos(c, 1).unwrap_or("NAME")
        )));
    }
    let listing = name.as_deref().is_none_or(lists);
    let (alias, agent) = if listing {
        crate::session::seat_for_read_off_thread(&shared.home, c).await
    } else {
        crate::session::seat_for_cmd_off_thread(&shared.home, c).await
    }
    .map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    let me = s.me().to_string();
    if listing {
        let state = s
            .state(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?
            .state;
        if state.leases.is_empty() {
            return done(
                "no leases: kiwi lock NAME [--ttl 30m] [--note why] takes one",
                json!([]),
            );
        }
        let mut all: Vec<_> = state.leases.values().cloned().collect();
        all.sort_by(|a, b| a.name.cmp(&b.name));
        let now = now_ms();
        let text = all
            .iter()
            .map(|l| lease_line(l, &me, now))
            .collect::<Vec<_>>()
            .join("\n");
        return done(text, json!(all));
    }
    let name = name.unwrap_or_default();
    let wait = match arg(c, "wait") {
        None => None,
        Some(w) => Some(
            super::talk::parse_duration(w)
                .ok_or_else(|| fail(format!("--wait takes a duration like 30m, not \"{w}\"")))?,
        ),
    };
    let blocks = match arg(c, "task") {
        None => Blocks::Own,
        Some(t) => Blocks::Task(
            parse_task_id(t).ok_or_else(|| fail(format!("\"{t}\" isn't a task id (like T12)")))?,
        ),
    };
    let ttl_text = arg(c, "ttl").unwrap_or(DEFAULT_LEASE);
    let ttl = super::talk::parse_duration(ttl_text).ok_or_else(|| {
        fail(format!(
            "--ttl takes a duration like 30m, not \"{ttl_text}\""
        ))
    })?;
    let lease = s
        .lease(&shared.store, &name, ttl, arg(c, "note"), Some(blocks))
        .await
        .map_err(|e| fail(e.text()))?;
    if lease.holder.as_deref() == Some(me.as_str()) {
        return done(lease_line(&lease, &me, now_ms()), json!(lease));
    }
    let mut out = vec![lease_line(&lease, &me, now_ms())];
    if let Some(t) = lease
        .queue
        .iter()
        .find(|q| q.name == me)
        .and_then(|q| q.task)
    {
        out.push(format!(
            "{} doesn't go quiet while you wait in line",
            task_id(t)
        ));
    }
    let Some(wait) = wait else {
        let place = place_in(&lease, &me);
        let at = if place == 1 {
            "next".to_string()
        } else {
            format!("number {place} in line")
        };
        return Ok(json!({
            "text": out.join("\n"),
            "data": lease,
            "stderr": format!("channels: you're {at} for {name}, not holding it: you'll be told when it's yours (kiwi lock {name} --wait 30m waits for it)"),
            "exit": IN_LINE,
        }));
    };
    drop(s);
    let until = now_ms() + (wait * 1000.0) as i64;
    while now_ms() < until {
        tokio::time::sleep(WAIT_POLL).await;
        let mut s = seat.lock().await;
        s.look_again();
        let state = s
            .state(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?
            .state;
        match state.leases.get(&name) {
            Some(l) if l.holder.as_deref() == Some(me.as_str()) => {
                out.push(lease_line(l, &me, now_ms()));
                return done(out.join("\n"), json!(l));
            }
            Some(l) if place_in(l, &me) > 0 => {}
            _ => {
                return Ok(json!({
                    "text": out.join("\n"),
                    "stderr": format!("channels: you're no longer in line for {name}: kiwi lock {name} asks again"),
                    "exit": IN_LINE,
                }));
            }
        }
    }
    let mut s = seat.lock().await;
    let _ = s.unlease(&shared.store, &name).await;
    let wait_text = arg(c, "wait").unwrap_or_default();
    Ok(json!({
        "text": out.join("\n"),
        "stderr": format!("channels: {name} wasn't yours within {wait_text}: you left the line (kiwi lock {name} --wait asks again)"),
        "exit": 2,
    }))
}

/// `["lock", "release"]` (`kiwi unlock NAME`).
pub async fn unlock(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let name = pos(c, 0).ok_or_else(|| fail_exit("usage: kiwi unlock NAME", 1))?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    let (_, next) = s
        .unlease(&shared.store, name)
        .await
        .map_err(|e| fail(e.text()))?;
    let text = match next {
        Some(n) => format!("let go of {name}: {n} has it now"),
        None => format!("let go of {name}"),
    };
    done(text, Value::Null)
}
