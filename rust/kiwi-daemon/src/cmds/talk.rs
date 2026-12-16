//! The `talk` group of commands: see the table in `cmds/mod.rs`. Ports messaging.ts `react`
//! (`kiwi react N ok/trailer`, `--clear`, `--list`).

use super::{Out, arg, done, fail, pos};
use crate::session::seat_for;
use crate::{SeatSession, Shared};
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock};

/// The GIF pack, the same file the TypeScript CLI reads.
const REACTION_PACK: &str = include_str!("../../../../site/reactions/index.json");

/// The entries of the GIF pack.
pub fn reaction_pack() -> &'static [Value] {
    static PACK: OnceLock<Vec<Value>> = OnceLock::new();
    PACK.get_or_init(|| serde_json::from_str(REACTION_PACK).unwrap_or_default())
}

/// Whether `x` has the shape of a GIF key: `reaction/name`, lowercase letters, digits and
/// hyphens, as in messaging's GIF_REACTION_RE.
pub fn is_gif_key(x: &str) -> bool {
    fn part(s: &str, max: usize) -> bool {
        let b = s.as_bytes();
        s.len() <= max
            && !b.is_empty()
            && b[0].is_ascii_lowercase() | b[0].is_ascii_digit()
            && b.iter()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
    }
    match x.split_once('/') {
        Some((r, n)) if !n.contains('/') => part(r, 24) && part(n, 48),
        _ => false,
    }
}

/// `reaction/name`, the key a GIF reaction is sent as.
pub fn gif_key(g: &Value) -> Option<String> {
    Some(format!(
        "{}/{}",
        g.get("reaction")?.as_str()?,
        g.get("name")?.as_str()?
    ))
}

/// The `react --list` text: one `key  feeling` line per GIF.
pub fn list_text() -> String {
    reaction_pack()
        .iter()
        .filter_map(|g| Some(format!("{}  {}", gif_key(g)?, g.get("feeling")?.as_str()?)))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Answer this group's paths; `None` for any other path.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    match path.as_slice() {
        ["react"] => Some(react(shared, c).await),
        _ => None,
    }
}

const USAGE: &str = "usage: kiwi react N ok/trailer (kiwi react --list shows the GIFs), or an emoji; --clear takes it back";

async fn react(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if arg(c, "list").is_some() || c.args.get("list").and_then(Value::as_bool) == Some(true) {
        let lines: Vec<String> = reaction_pack()
            .iter()
            .filter_map(|g| Some(format!("{}  {}", gif_key(g)?, g.get("feeling")?.as_str()?)))
            .collect();
        let text = lines.join("\n");
        return done(text, json!(null));
    }
    let seq: i64 = pos(c, 0)
        .map(|s| s.trim_start_matches('#'))
        .and_then(|s| s.parse().ok())
        .filter(|n| *n != 0)
        .ok_or_else(|| fail(USAGE))?;
    let clear = c.args.get("clear").and_then(Value::as_bool) == Some(true);
    let emoji: Option<&str> = if clear {
        None
    } else {
        Some(
            pos(c, 1)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| fail(USAGE))?,
        )
    };
    if let Some(e) = emoji
        && e.contains('/')
        && !reaction_pack()
            .iter()
            .any(|g| gif_key(g).as_deref() == Some(e))
    {
        return Err(fail(format!("no GIF {e}: kiwi react --list shows them")));
    }
    let (alias, agent) = seat_for(&shared.home, &c.args, &c.env, &c.cwd).map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    s.react(&shared.store, seq, emoji)
        .await
        .map_err(|e| fail(e.text()))?;
    let text = match emoji {
        Some(e) => format!("reacted {e} to #{seq}"),
        None => format!("took back your reaction on #{seq}"),
    };
    done(text, json!(null))
}
