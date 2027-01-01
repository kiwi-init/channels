use crate::devices::{listed_computer, read_device_list};
use crate::hooks::config;
use crate::keys::{ProtoKeys, safe};
use crate::pairing::{key_ok, paused_or_removed, read_only};
use crate::session::people::has_left;
use kiwi_proto::Identity;
use kiwi_proto::identity::verify_text;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

const KEEP_MAX: usize = 64;
const NOT_HERE: &str = "none of these agents has its key on this computer, so it can't keep them; the device can still be removed with its agents";

struct Agent {
    pk: String,
    from: String,
}

struct Ask {
    room: String,
    agents: Vec<Agent>,
}

pub(crate) async fn keep_here(home: PathBuf, params: Value) -> Result<Map<String, Value>, String> {
    let ask = read_ask(&params).ok_or_else(|| {
        format!(r#"keep needs {{"room", "agents": [{{"pk", "from"}}], 1 to {KEEP_MAX}}}"#)
    })?;
    let now = crate::store::now_ms();
    let kept = crate::codex_queue::on_blocking_pool(move || proof(&home, &ask, now)).await??;
    Ok(Map::from_iter([("kept".into(), json!(kept))]))
}

fn read_ask(params: &Value) -> Option<Ask> {
    let room = params.get("room")?.as_str()?;
    let agents = params.get("agents")?.as_array()?;
    let room_ok = room.len() == 32
        && room
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c));
    if !room_ok || agents.is_empty() || agents.len() > KEEP_MAX {
        return None;
    }
    let key = |a: &Value, k: &str| {
        let s = a.get(k)?.as_str()?;
        key_ok(s).then(|| s.to_owned())
    };
    let agents = agents
        .iter()
        .map(|a| {
            Some(Agent {
                pk: key(a, "pk")?,
                from: key(a, "from")?,
            })
        })
        .collect::<Option<_>>()?;
    Some(Ask {
        room: room.to_owned(),
        agents,
    })
}

fn proof(home: &Path, ask: &Ask, now: i64) -> Result<Option<Value>, String> {
    let Some(m) = read_only(home)? else {
        return Ok(None);
    };
    let Some((me, links)) = listed_here(&m, now) else {
        return Ok(None);
    };
    let here = keys_here(home, &ask.room)?;
    let agents: Vec<Value> = ask
        .agents
        .iter()
        .filter(|a| here.contains(&a.pk))
        .map(|a| {
            let said = format!("kiwi-keep\n{}\n{}\n{}", ask.room, a.pk, a.from);
            let vouch = me
                .sign_text(&said)
                .ok_or("this computer's key can't sign")?;
            Ok(json!({ "pk": a.pk, "vouch": vouch }))
        })
        .collect::<Result<_, String>>()?;
    if agents.is_empty() {
        return Err(NOT_HERE.into());
    }
    Ok(Some(json!({
        "links": links,
        "keep": { "device": me.pk, "agents": agents },
    })))
}

fn listed_here(m: &Map<String, Value>, now: i64) -> Option<(Identity, &Vec<Value>)> {
    let me: Identity = serde_json::from_value(m.get("identity")?.clone()).ok()?;
    let device = m.get("device")?.as_object()?;
    let links = device.get("links")?.as_array()?;
    let list = read_device_list(links).ok()?;
    listed_computer(&list, &me.pk, now)?;
    (!paused_or_removed(device, &me.pk)).then_some((me, links))
}

/// The keys of `room` here that can sign and whose agent didn't leave.
fn keys_here(home: &Path, room: &str) -> Result<HashSet<String>, String> {
    let cfg = config::load(home)?;
    let keys = ProtoKeys {
        home: home.to_owned(),
    };
    let dir = home.join("identities");
    Ok([dir.join(safe(room)), dir]
        .iter()
        .filter_map(|d| std::fs::read_dir(d).ok())
        .flat_map(|d| d.flatten())
        .filter_map(|f| name_in(&f.path()))
        .filter_map(|name| keys.identity(room, &name))
        .filter(can_sign)
        .filter(|id| !has_left(&cfg, room, &id.pk))
        .map(|id| id.pk)
        .collect())
}

fn name_in(file: &Path) -> Option<String> {
    let id: Identity = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    Some(id.name)
}

fn can_sign(id: &Identity) -> bool {
    id.sign_text(&id.pk)
        .is_some_and(|sig| verify_text(&id.pk, &sig, &id.pk))
}

#[cfg(test)]
#[path = "keep_tests.rs"]
mod tests;
