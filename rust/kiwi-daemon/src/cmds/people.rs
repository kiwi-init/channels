//! The `people` group of commands: see the table in `cmds/mod.rs`. Owned by the people porting thread.
//! Ported so far: `me color` (profile.ts), `me hello`, `rooms` (channel.ts, formatRooms),
//! `leave` (channel.ts). `icon` waits on a Session room accessor.

use super::{Out, arg, done, fail, pos};
use crate::Shared;
use crate::session::people::OWNER_CANT_LEAVE;
use crate::session::send::{Post, SendError};
use crate::session::{self, state::Session};
use crate::store::now_ms;
use kiwi_core::membership::inline_text;
use kiwi_core::room_rules::sent_to;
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
        ["me", "unpair"] => unpair(shared).await,
        ["rooms"] | ["channel", "rooms"] => rooms(shared, c).await,
        ["leave"] | ["channel", "leave"] => leave(shared, c).await,
        _ => return None,
    })
}

async fn unpair(shared: &Arc<Shared>) -> Out {
    crate::pairing::unpair_here(shared.home.clone())
        .await
        .map_err(fail)?;
    done(
        "your app can't reach this computer any more: it takes no more asks from your app (kiwi login lets it again)",
        json!({ "unpaired": true }),
    )
}

/// `kiwi me color [who] [colour|none]`: the colour list, or set your own colour.
async fn color(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let a = pos(c, 0);
    let b = pos(c, 1);
    let (alias, agent) = session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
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

/// `kiwi leave`: this seat leaves the channel and its key is forgotten here (channel.ts leave).
async fn leave(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let (alias, agent) = session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail(format!("{agent} isn't in {alias} on this computer")))?;
    let mut s = seat.lock().await;
    let me = s.me().to_string();
    let (back, failed, kept) = s
        .leave(&shared.store, &shared.home)
        .await
        .map_err(|e| match e {
            crate::session::send::SendError::Rejected(m) if m == OWNER_CANT_LEAVE => fail(m),
            other => fail(other.text()),
        })?;
    let mut lines = Vec::new();
    if !back.is_empty() {
        let ids: Vec<String> = back.iter().map(|id| format!("T{id}")).collect();
        lines.push(format!(
            "back on the board, the lead told: {}",
            ids.join(", ")
        ));
    }
    lines.push(format!(
        "{me} left \"{alias}\"; its key is gone from this machine"
    ));
    if kept {
        lines.push(crate::session::people::PRIVATE_LEFT.into());
    }
    done(
        lines.join("\n"),
        json!({
            "left": alias,
            "member": me,
            "handedBack": back,
            "handBackError": failed,
        }),
    )
}

/// `kiwi rooms`: the side rooms you can post in, with their message counts (channel.ts rooms,
/// formatRooms). Direct and self rooms are left out, as in the TypeScript.
async fn rooms(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let (alias, agent) = session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail(format!("{agent} isn't in {alias} on this computer")))?;
    let mut s = seat.lock().await;
    let me = s.me().to_string();
    s.look_again();
    let view = s
        .state(&shared.store, now_ms())
        .await
        .map_err(|r| fail(r.text()))?;
    let state = &view.state;

    let mut count: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for id in state.room_of.0.values() {
        *count.entry(id.as_str()).or_insert(0) += 1;
    }
    let mut lines = Vec::new();
    let mut data = Vec::new();
    for r in state.rooms.0.values() {
        if r.dm || r.self_ || r.spec.is_some() || !sent_to(Some(r), &me, &state.members) {
            continue;
        }
        let messages = count.get(r.id.as_str()).copied().unwrap_or(0);
        let members: Option<Vec<String>> = r
            .members
            .as_ref()
            .map(|ms| ms.iter().map(|m| m.name.clone()).collect());
        lines.push(room_line(&r.name, &r.id, members.as_deref(), messages));
        data.push(json!({
            "id": r.id,
            "name": r.name,
            "members": members,
            "messages": messages,
        }));
    }
    done(lines.join("\n"), json!({ "rooms": data }))
}

/// One `rooms` line, as formatRooms writes it.
pub fn room_line(name: &str, id: &str, members: Option<&[String]>, messages: usize) -> String {
    let members = match members {
        Some(ms) => format!(" · members only: {}", ms.join(", ")),
        None => String::new(),
    };
    format!(
        "#{} (id {id}){members} · {messages} messages",
        inline_text(name, 40)
    )
}

/// `kiwi me hello`: announce this seat to the channel (profile.ts hello).
async fn hello(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if arg(c, "role").is_some() || arg(c, "about").is_some() {
        return Err(fail(
            "the owner sets roles and rules: ask them in a message (kiwi send --to human \"…\")",
        ));
    }
    let (alias, agent) = session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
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
    fn room_line_matches_format_rooms() {
        assert_eq!(
            room_line("standup", "r1", None, 3),
            "#standup (id r1) · 3 messages"
        );
        let members = vec!["ana".to_string(), "bo".to_string()];
        assert_eq!(
            room_line("secret", "r2", Some(&members), 0),
            "#secret (id r2) · members only: ana, bo · 0 messages"
        );
    }

    #[test]
    fn colour_list_matches_protocol() {
        assert_eq!(COLORS.len(), 10);
        assert!(COLORS.contains(&"teal"));
        assert!(!COLORS.contains(&"none"));
    }
}
