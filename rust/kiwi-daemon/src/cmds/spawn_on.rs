use super::spawn::{
    Installed, change_spawned, forget_spawned, is_record_of, note_spawned, pick_model_for,
    push_first, random_index,
};
use super::{Failure, arg, fail};
use crate::remote_ask::{Asking, Lost, knows, link};
use crate::store::now_ms;
use crate::{SeatSession, Shared};
use kiwi_core::roles::{RolePref, role_models};
use kiwi_core::state::ChannelState;
use kiwi_harness::HarnessKind;
use kiwi_ipc::CmdParams;
use kiwi_proto::Identity;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub(super) struct Want<'a> {
    pub on: &'a str,
    pub alias: &'a str,
    pub me: &'a str,
    pub lead: &'a Identity,
    pub code: &'a str,
    pub room: &'a str,
    pub role: Option<&'a str>,
    pub nick: Option<String>,
    pub pref: &'a RolePref,
    pub state: &'a ChannelState,
}

pub(super) struct Started {
    pub handle: String,
    pub lines: Vec<String>,
    pub data: Map<String, Value>,
}

fn refusal(why: &str, label: &str) -> String {
    match why {
        "off" => format!(
            "{label} doesn't let other computers start agents: a person turns it on there, in the app's settings or with kiwi remote on"
        ),
        "not-lead" => format!(
            "{label} couldn't confirm that you are this project's orchestrator: a person has to start an agent on it from the app first"
        ),
        "not-allowed" => format!("{label} doesn't take asks from this computer"),
        "folder" => format!("{label} doesn't have that folder for this project"),
        "harness" => format!("that harness isn't installed on {label}"),
        "taken" => format!("{label} already has an agent by that name: try again"),
        "unknown" => format!(
            "{label} was interrupted while it started the agent: check kiwi status --all before trying again"
        ),
        other => format!("{label} refused: {other}"),
    }
}

fn answered(said: Value, label: &str) -> Result<Value, String> {
    if said.get("ok") == Some(&Value::Bool(true)) {
        return Ok(said);
    }
    let why = said.get("why").and_then(Value::as_str).unwrap_or("failed");
    let why: String = why.chars().filter(|c| !c.is_control()).take(40).collect();
    Err(refusal(&why, label))
}

fn words(said: &Value, key: &str) -> Vec<String> {
    let all = said.get(key).and_then(Value::as_array);
    all.into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|w| w.len() <= 1_024 && !w.contains(char::is_control))
        .map(str::to_string)
        .collect()
}

pub(super) fn folder_among(
    folders: Vec<String>,
    given: Option<&str>,
    label: &str,
) -> Result<String, String> {
    if folders.is_empty() {
        return Err(format!(
            "no folder on {label} is open to this project yet: a person starts the first agent there from the app, and you can use that folder from then on"
        ));
    }
    let known = folders.join(", ");
    match given {
        Some(g) => folders
            .into_iter()
            .find(|f| f == g)
            .ok_or_else(|| format!("{g} isn't open to this project on {label}: there is {known}")),
        None if folders.len() == 1 => Ok(known),
        None => Err(format!(
            "say which folder on {label} with --folder: {known}"
        )),
    }
}

fn installed_there(pref: &RolePref, found: &[String], label: &str) -> Installed {
    let kinds: Vec<HarnessKind> = found.iter().filter_map(|h| h.parse().ok()).collect();
    let bins: HashMap<String, PathBuf> = role_models(pref)
        .iter()
        .filter(|m| {
            m.harness
                .parse::<HarnessKind>()
                .is_ok_and(|k| kinds.contains(&k))
        })
        .map(|m| (m.harness.clone(), PathBuf::new()))
        .collect();
    let has = if found.is_empty() {
        "it has none".into()
    } else {
        format!("it has {}", found.join(", "))
    };
    Installed {
        bins,
        looked: has,
        place: label.to_string(),
    }
}

pub(super) async fn start(
    shared: &Arc<Shared>,
    c: &CmdParams,
    w: Want<'_>,
) -> Result<Started, Failure> {
    let there = link(shared, w.on).await.map_err(fail)?;
    let label = there.to.label.replace(char::is_control, " ");
    let ask = |verb: &'static str, args: Value| Asking {
        lead: w.lead,
        room: w.room,
        verb,
        args: args.as_object().cloned().unwrap_or_default(),
    };
    let places = there.ask(ask("places", json!({ "code": w.code }))).await;
    let places = places.map_err(|e| fail(e.text()))?;
    let places = answered(places, &label).map_err(fail)?;
    let folder = folder_among(words(&places, "folders"), arg(c, "folder"), &label).map_err(fail)?;
    let found = installed_there(w.pref, &words(&places, "harnesses"), &label);
    let (chosen, _) = pick_model_for(w.pref, &found, w.state).map_err(fail)?;
    let kind: HarnessKind = chosen.harness.parse().map_err(fail)?;
    let taken: Vec<String> = w.state.members.keys().cloned().collect();
    let handle = kiwi_core::handles::free_handle(&taken, &mut random_index);
    let invite = crate::invite::mint_invite(w.lead, w.room, Some(&handle), None, None, now_ms())
        .ok_or_else(|| fail("couldn't sign an invite"))?;
    let mut args = json!({
        "code": w.code, "handle": handle, "invite": invite, "harness": chosen.harness,
        "folder": folder,
    });
    for (k, v) in [
        ("model", chosen.model.as_deref()),
        ("effort", chosen.effort.as_deref()),
        ("nick", w.nick.as_deref()),
        ("role", w.role),
    ] {
        if let Some(v) = v {
            args[k] = json!(v);
        }
    }
    let place = json!({ "pk": there.to.device, "label": label });
    remember(shared, &w, &handle, place).await;
    let forget = || forget_spawned(&shared.home, w.alias, &handle);
    match there.ask(ask("start", args)).await {
        Ok(said) => {
            if let Err(why) = answered(said, &label) {
                let _ = forget();
                return Err(fail(why));
            }
        }
        Err(Lost::Never(why)) => {
            let _ = forget();
            return Err(fail(why));
        }
        Err(Lost::Unsure(why)) => {
            return Err(fail(format!(
                "{why}. @{handle} may still start there: check kiwi status --all, and end it with kiwi end {handle} \"why\" if you start another"
            )));
        }
    }
    let shown = match &w.nick {
        Some(n) => format!("{n} (@{handle})"),
        None => format!("@{handle}"),
    };
    let mut lines = vec![format!(
        "started {shown} on {label}: {} in {folder}",
        kind.label()
    )];
    if let Some(needs) = w.pref.needs.as_deref().filter(|n| !n.is_empty()) {
        lines.push(format!(
            "its role needs {}: this wasn't checked on {label}",
            needs.join(", ")
        ));
    }
    let data = json!({ "handle": handle, "on": label, "folder": folder });
    Ok(Started {
        handle,
        lines,
        data: data.as_object().cloned().unwrap_or_default(),
    })
}

async fn remember(shared: &Arc<Shared>, w: &Want<'_>, handle: &str, place: Value) {
    let home = shared.home.clone();
    let [alias, me, handle] = [w.alias, w.me, handle].map(str::to_string);
    let role = w.role.map(str::to_string);
    let _ = crate::codex_queue::on_blocking_pool(move || {
        note_spawned(&home, &alias, &handle, &me, role.as_deref());
        let _ = change_spawned(&home, |list| {
            for v in list.iter_mut().filter(|v| is_record_of(v, &alias, &handle)) {
                v["on"] = place.clone();
            }
        });
    })
    .await;
}

pub(super) fn place_of(home: &Path, alias: &str, handle: &str) -> Option<String> {
    let raw = std::fs::read_to_string(home.join("agents").join("spawned.json")).ok()?;
    let list: Vec<Value> = serde_json::from_str(&raw).ok()?;
    let entry = list.iter().find(|v| is_record_of(v, alias, handle))?;
    entry.get("on")?.get("pk")?.as_str().map(str::to_string)
}

pub(super) async fn end(
    shared: &Arc<Shared>,
    seat: &SeatSession,
    alias: &str,
    name: &str,
    why: &str,
    on: &str,
) -> Result<(bool, Vec<String>), Failure> {
    if !knows(shared, on).await {
        return Ok((
            false,
            vec![format!(
                "the computer @{name} was started on isn't one of yours any more, so nothing was stopped there: if it still runs, stop it on that computer"
            )],
        ));
    }
    let there = link(shared, on).await.map_err(fail)?;
    let label = there.to.label.replace(char::is_control, " ");
    let cfg = crate::hooks::config::load(&shared.home).map_err(fail)?;
    let code = crate::hooks::config::channel(&cfg, alias)
        .and_then(|ch| ch.get("code")?.as_str().map(str::to_string))
        .ok_or_else(|| fail(format!("{alias} has no join code on this computer")))?;
    let (lead, room) = {
        let s = seat.lock().await;
        (s.access.id.clone(), s.access.room.clone())
    };
    let args = json!({ "code": code, "handle": name });
    let said = there
        .ask(Asking {
            lead: &lead,
            room: &room,
            verb: "stop",
            args: args.as_object().cloned().unwrap_or_default(),
        })
        .await
        .map_err(|e| fail(e.text()))?;
    if said.get("why").and_then(Value::as_str) == Some("unpushed") {
        let left = said.get("left").and_then(Value::as_str);
        let left = left
            .unwrap_or("unpushed work")
            .replace(char::is_control, " ");
        return Err(fail(push_first(name, &format!("{left} on {label}"))));
    }
    if said.get("why").and_then(Value::as_str) == Some("not-yours") {
        let _ = forget_spawned(&shared.home, alias, name);
        return Err(fail(format!(
            "@{name} on {label} was started by a person, so it isn't yours to end"
        )));
    }
    let said = answered(said, &label).map_err(fail)?;
    Ok(match said.get("stopped").and_then(Value::as_str) {
        Some("stopping") => (
            true,
            vec![format!(
                "@{name} on {label} ends as soon as its turn does: {why}"
            )],
        ),
        Some("stopped") => (false, vec![format!("ended @{name} on {label}: {why}")]),
        _ => (
            false,
            vec![format!(
                "@{name} isn't running on {label} and won't start there: {why}"
            )],
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_is_one_the_project_already_uses_there() {
        let two = || vec!["/w/app".to_string(), "/w/site".to_string()];
        assert_eq!(
            folder_among(two(), Some("/w/site"), "Studio").unwrap(),
            "/w/site"
        );
        assert!(
            folder_among(two(), Some("/w"), "Studio")
                .unwrap_err()
                .contains("/w/app, /w/site")
        );
        assert!(
            folder_among(two(), None, "Studio")
                .unwrap_err()
                .contains("--folder")
        );
        assert_eq!(
            folder_among(vec!["/w/app".into()], None, "Studio").unwrap(),
            "/w/app"
        );
        assert!(folder_among(Vec::new(), None, "Studio").is_err());
    }
}
