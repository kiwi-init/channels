//! The `people` group of commands: see the table in `cmds/mod.rs`. Owned by the people porting thread.
//! Ported so far: `me color` (profile.ts).

use super::{Out, arg, done, fail, pos};
use crate::Shared;
use crate::session::send::{Post, SendError};
use crate::session::{self, state::Session};
use crate::store::now_ms;
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::sync::Arc;

/// The colours a person can pick (`COLORS` in packages/core/src/protocol.ts).
pub const COLORS: [&str; 10] = [
    "red", "orange", "yellow", "green", "teal", "blue", "indigo", "violet", "pink", "brown",
];

/// Answer this group's paths; `None` for any other path.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    Some(match path.as_slice() {
        ["me", "color"] => color(shared, c).await,
        ["me", "hello"] => hello(shared, c).await,
        _ => return None,
    })
}

/// `kiwi me color [who] [colour|none]`: the colour list, or set your own colour.
async fn color(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let a = pos(c, 0);
    let b = pos(c, 1);
    let (alias, agent) = session::seat_for(&shared.home, &c.args, &c.env, &c.cwd).map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail(format!("{agent} isn't in {alias} on this computer")))?;
    let mut s = seat.lock().await;
    let me = s.me().to_string();

    let Some(a) = a else {
        s.look_again();
        let view = s
            .state(&shared.store, now_ms())
            .await
            .map_err(|r| fail(r.text()))?;
        let held = colour_holders(&view.state.members);
        let text = COLORS
            .iter()
            .map(|c| {
                let who = held
                    .iter()
                    .find(|(col, _)| col == c)
                    .map(|(_, m)| m.as_str())
                    .unwrap_or("free");
                format!("{:<7} {who}", c)
            })
            .collect::<Vec<_>>()
            .join("\n");
        let data: Vec<Value> = COLORS
            .iter()
            .map(|c| {
                let member = held
                    .iter()
                    .find(|(col, _)| col == c)
                    .map(|(_, m)| m.clone());
                json!({ "color": c, "member": member })
            })
            .collect();
        return done(text, json!({ "colors": data }));
    };

    if b.is_some() && a != me {
        return Err(fail(
            "you pick your own colour; the owner sets anyone else's in the Channels app",
        ));
    }
    let pick = b.unwrap_or(a);
    let color: Option<&str> = if pick == "none" {
        None
    } else if COLORS.contains(&pick) {
        Some(pick)
    } else {
        return Err(fail(format!(
            "\"{pick}\" isn't a colour: {} (or none)",
            COLORS.join(", ")
        )));
    };

    set_colour(shared, &mut s, &me, color).await?;
    let text = match color {
        Some(c) => format!("your colour is {c}"),
        None => "cleared your colour".to_string(),
    };
    done(text, json!({ "color": color }))
}

/// `kiwi me hello`: announce this seat to the channel (profile.ts hello).
async fn hello(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if arg(c, "role").is_some() || arg(c, "about").is_some() {
        return Err(fail(
            "the owner sets roles and rules: ask them in a message (kiwi send --to human \"…\")",
        ));
    }
    let (alias, agent) = session::seat_for(&shared.home, &c.args, &c.env, &c.cwd).map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail(format!("{agent} isn't in {alias} on this computer")))?;
    let mut s = seat.lock().await;
    let me = s.me().to_string();
    let seq = s
        .event(
            &shared.store,
            json!({ "op": "hello" }),
            "joined",
            &[],
            None,
            &Post::default(),
        )
        .await
        .map_err(send_fail)?;
    let state = s.confirm(&shared.store, seq).await.map_err(send_fail)?;
    let persona = state
        .members
        .0
        .get(&me)
        .and_then(|m| m.persona.as_ref())
        .map(|p| format!(" as {}", p.name))
        .unwrap_or_default();
    done(format!("announced {me}{persona}"), json!({ "member": me }))
}

/// Colour to the member who holds it, for active members only (TS: `m.active && m.color`).
fn colour_holders(
    members: &kiwi_core::serde_util::OMap<String, kiwi_core::state::types::Member>,
) -> Vec<(String, String)> {
    members
        .0
        .values()
        .filter(|m| m.active)
        .filter_map(|m| m.color.clone().map(|c| (c, m.name.clone())))
        .collect()
}

/// Send `color.set` for this seat and wait until it is folded.
async fn set_colour(
    shared: &Arc<Shared>,
    s: &mut Session,
    me: &str,
    color: Option<&str>,
) -> Result<(), crate::Failure> {
    let ev = json!({ "op": "color.set", "member": me, "color": color });
    let body = match color {
        Some(c) => format!("{me}'s colour is {c}"),
        None => format!("cleared {me}'s colour"),
    };
    let seq = s
        .event(&shared.store, ev, &body, &[], None, &Post::default())
        .await
        .map_err(send_fail)?;
    s.confirm(&shared.store, seq).await.map_err(send_fail)?;
    Ok(())
}

fn send_fail(e: SendError) -> crate::Failure {
    fail(e.text())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colour_list_matches_protocol() {
        assert_eq!(COLORS.len(), 10);
        assert!(COLORS.contains(&"teal"));
        assert!(!COLORS.contains(&"none"));
    }
}
