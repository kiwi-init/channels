//! One agent's view of one channel, hosted by the daemon (port of src/agent/* and the read
//! side of packages/core/src/client.ts). Pure rules live in kiwi-core; this is the I/O.

pub mod admit;
pub mod answers;
pub mod blobs;
pub mod cache;
pub mod card;
pub mod doc_write;
pub mod fork;
pub mod history;
pub mod http;
pub mod info;
pub mod join;
pub mod keys;
pub mod lead;
pub mod lease;
pub mod members;
pub mod people;
pub mod permission;
pub mod post;
pub mod receive;
pub mod relay_api;
pub mod replies;
pub mod send;
pub mod state;
pub mod tasks;

use serde_json::{Map, Value};
use std::path::Path;

fn word<'a>(m: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| m.get(*k).and_then(Value::as_str))
        .filter(|s| !s.is_empty())
}

/// Which seat a command speaks for: `-c`/`--channel` and `--as` when given (or
/// CHANNELS_CHANNEL / KIWI_CHANNEL and CHANNELS_AS / KIWI_AS in its env), else the one
/// seat kept for its folder or the nearest folder above it. Err is the text to show.
pub fn seat_for(
    home: &Path,
    args: &Map<String, Value>,
    env: &Map<String, Value>,
    cwd: &Path,
) -> Result<(String, String), String> {
    let cfg = crate::hooks::config::load(home)?;
    let given_ch = word(args, &["channel", "c"])
        .or_else(|| word(env, &["CHANNELS_CHANNEL", "KIWI_CHANNEL"]))
        .map(str::to_string);
    let given_as = word(args, &["as"])
        .or_else(|| word(env, &["CHANNELS_AS", "KIWI_AS"]))
        .map(str::to_string);
    if let (Some(c), Some(a)) = (&given_ch, &given_as) {
        if crate::hooks::config::channel(&cfg, c).is_none() {
            return Err(format!(
                "no channel {c} on this computer: kiwi channels lists them"
            ));
        }
        return Ok((c.clone(), a.clone()));
    }
    let mut dir = Some(cwd);
    while let Some(d) = dir {
        let seats: Vec<(String, String)> =
            crate::hooks::config::seats_at(&cfg, &d.to_string_lossy())
                .iter()
                .filter_map(|b| {
                    Some((
                        b.get("alias")?.as_str()?.to_string(),
                        b.get("as")?.as_str()?.to_string(),
                    ))
                })
                .filter(|(c, a)| {
                    given_ch.as_ref().is_none_or(|g| g == c)
                        && given_as.as_ref().is_none_or(|g| g == a)
                })
                .collect();
        match seats.len() {
            0 => dir = d.parent(),
            1 => return Ok(seats.into_iter().next().unwrap_or_default()),
            _ => {
                let names: Vec<String> = seats.iter().map(|(c, a)| format!("{a} in {c}")).collect();
                return Err(format!(
                    "this folder has more than one seat ({}): say which with -c <channel> --as <name>",
                    names.join(", ")
                ));
            }
        }
    }
    if let Some(a) = &given_as {
        let mut dir = Some(cwd);
        while let Some(d) = dir {
            let channels: Vec<String> = {
                let mut v: Vec<String> = crate::hooks::config::seats_at(&cfg, &d.to_string_lossy())
                    .iter()
                    .filter_map(|b| b.get("alias")?.as_str().map(str::to_string))
                    .collect();
                v.sort();
                v.dedup();
                v
            };
            if channels.len() == 1 {
                return Ok((channels[0].clone(), a.clone()));
            }
            if channels.len() > 1 {
                break;
            }
            dir = d.parent();
        }
        if let Some(ch_map) = cfg.get("channels").and_then(Value::as_object)
            && ch_map.len() == 1
            && let Some((only, _)) = ch_map.iter().next()
        {
            return Ok((only.clone(), a.clone()));
        }
    }
    Err(
        "no seat here: join a channel from this folder, or say which with -c <channel> --as <name>"
            .into(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_folder_names_its_seat() {
        let home = tempfile::tempdir().unwrap();
        let work = home.path().join("w");
        std::fs::create_dir_all(work.join("sub")).unwrap();
        let w = work.to_string_lossy().to_string();
        std::fs::write(
            home.path().join("config.json"),
            json!({"channels": {"main": {}, "side": {}}, "bindings": {w.clone(): {"alias": "main", "as": "wren"}}}).to_string(),
        )
        .unwrap();
        let none = Map::new();
        assert_eq!(
            seat_for(home.path(), &none, &none, &work.join("sub")),
            Ok(("main".into(), "wren".into()))
        );
        let args = json!({"c": "side", "as": "ash"})
            .as_object()
            .cloned()
            .unwrap();
        assert_eq!(
            seat_for(home.path(), &args, &none, home.path()),
            Ok(("side".into(), "ash".into()))
        );
        assert!(seat_for(home.path(), &none, &none, home.path()).is_err());
    }
}
