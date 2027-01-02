use super::spawn::{
    Ending, Installed, KeptOn, NAME_TRIES, change_spawned, forget_spawned, is_record_of,
    names_taken, note_spawned, pick_model_for, random_index,
};
use super::stream::Frames;
use super::{Failure, arg, fail};
use crate::remote_ask::{ASKED_FOR, Asking, Lost, knows, link};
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
    Err(match (why.as_str(), left_of(&said)) {
        ("failed", Some(left)) => format!("{label} couldn't start it: {left}"),
        _ => refusal(&why, label),
    })
}

fn left_of(said: &Value) -> Option<String> {
    let left = said.get("left")?.as_str()?;
    let plain = left.chars().map(|c| if c.is_control() { ' ' } else { c });
    Some(plain.take(400).collect())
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
    f: Option<&Frames>,
) -> Result<Started, Failure> {
    let there = link(shared, w.on).await.map_err(fail)?;
    let label = there.to.label.replace(char::is_control, " ");
    if let Some(f) = f {
        f.err(&format!(
            "asking {label} to start it; if it doesn't answer, this ends after about {} seconds",
            ASKED_FOR.as_secs()
        ));
    }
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
    let mut args = json!({ "code": w.code, "harness": chosen.harness, "folder": folder });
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
    let taken = names_taken(shared, w.alias, w.room, w.state);
    let name = || shared.names.pick(taken.clone(), &mut random_index);
    let (handle, said) = ask_named(name, |handle| {
        let (args, place, w, there, label, ask) = (&args, &place, &w, &there, &label, &ask);
        async move {
            let by = w.lead;
            let invite =
                crate::invite::mint_invite(by, w.room, Some(&handle), None, None, now_ms())
                    .ok_or_else(|| Lost::Never("couldn't sign an invite".into()))?;
            let mut args = args.clone();
            args["handle"] = json!(handle);
            args["invite"] = json!(invite);
            remember(shared, w, &handle, place.clone()).await;
            let said = there.ask(ask("start", args)).await;
            let started = said.and_then(|said| start_answered(said, label));
            if matches!(started, Err(Lost::Never(_) | Lost::Taken(_))) {
                let _ = forget_spawned(&shared.home, w.alias, &handle);
            }
            started
        }
    })
    .await;
    match said {
        Ok(()) => {}
        Err(Lost::Never(why) | Lost::Taken(why)) => return Err(fail(why)),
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

async fn ask_named<F: Future<Output = Result<(), Lost>>>(
    mut name: impl FnMut() -> String,
    ask: impl Fn(String) -> F,
) -> (String, Result<(), Lost>) {
    let mut handle = name();
    for _ in 1..NAME_TRIES {
        match ask(handle.clone()).await {
            Err(Lost::Taken(_)) => handle = name(),
            said => return (handle, said),
        }
    }
    let said = ask(handle.clone()).await;
    (handle, said)
}

/// A computer that says "unknown" still works on the start, so it may come.
fn start_answered(said: Value, label: &str) -> Result<(), Lost> {
    let lost = match said.get("why").and_then(Value::as_str) {
        Some("unknown") => Lost::Unsure,
        Some("taken") => Lost::Taken,
        _ => Lost::Never,
    };
    answered(said, label).map(drop).map_err(lost)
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

pub(super) fn place_of(home: &Path, alias: &str, handle: &str) -> Result<Option<String>, String> {
    let path = home.join("agents").join("spawned.json");
    let unread = |e: String| {
        format!(
            "couldn't read where @{handle} runs in {}: {e}",
            path.display()
        )
    };
    let raw = std::fs::read_to_string(&path).map_err(|e| unread(e.to_string()))?;
    let list: Vec<Value> = serde_json::from_str(&raw).map_err(|e| unread(e.to_string()))?;
    let entry = list.iter().find(|v| is_record_of(v, alias, handle));
    let Some(on) = entry.and_then(|e| e.get("on")) else {
        return Ok(None);
    };
    let pk = on.get("pk").and_then(Value::as_str);
    pk.map(|pk| Some(pk.to_string()))
        .ok_or_else(|| unread("its computer has no key there".into()))
}

pub(super) async fn end(
    shared: &Arc<Shared>,
    seat: &SeatSession,
    alias: &str,
    name: &str,
    why: &str,
    on: &str,
) -> Result<Ending, Failure> {
    if !knows(shared, on).await.map_err(fail)? {
        return Ok(Ending {
            stopping: false,
            lines: vec![format!(
                "the computer @{name} was started on isn't one of yours any more, so nothing was stopped there: if it still runs, stop it on that computer"
            )],
            unsure: Some(
                "Its computer isn't one of yours any more, so nothing was stopped there and it may still run."
                    .into(),
            ),
        });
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
    let kept = match said.get("why").and_then(Value::as_str) {
        Some("unpushed") => Some(KeptOn::Left(
            left_of(&said).unwrap_or_else(|| "unpushed work".into()),
        )),
        Some("unchecked") => Some(KeptOn::Unknown(
            left_of(&said).unwrap_or_else(|| "it didn't say why".into()),
        )),
        _ => None,
    };
    if let Some(kept) = kept {
        return Err(fail(kept.text(name, &format!(" on {label}"))));
    }
    if said.get("why").and_then(Value::as_str) == Some("not-yours") {
        let _ = forget_spawned(&shared.home, alias, name);
        return Err(fail(format!(
            "@{name} on {label} was started by a person, so it isn't yours to end"
        )));
    }
    let said = answered(said, &label).map_err(fail)?;
    let stopped = said.get("stopped").and_then(Value::as_str);
    let first = match stopped {
        Some("stopping") => format!("@{name} on {label} ends as soon as its turn does: {why}"),
        Some("stopped") => format!("ended @{name} on {label}: {why}"),
        _ => format!("@{name} isn't running on {label} and won't start there: {why}"),
    };
    Ok(Ending {
        stopping: stopped == Some("stopping"),
        lines: std::iter::once(first)
            .chain(words(&said, "notes"))
            .collect(),
        unsure: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_start_the_other_computer_still_works_on_may_come() {
        let said = |v: Value| start_answered(v, "Studio");
        assert!(said(json!({ "ok": true, "handle": "fox" })).is_ok());
        let unknown = said(json!({ "ok": false, "why": "unknown" }));
        assert!(matches!(unknown, Err(Lost::Unsure(_))));
        let failed = said(json!({ "ok": false, "why": "failed", "left": "join failed" }));
        assert!(matches!(failed, Err(Lost::Never(_))));
        let taken = said(json!({ "ok": false, "why": "taken" }));
        assert!(matches!(taken, Err(Lost::Taken(_))));
    }

    #[tokio::test]
    async fn the_caller_reads_at_once_that_the_other_computer_is_asked_and_for_how_long() {
        let home = tempfile::tempdir().unwrap();
        crate::remote_ask::tests::knows_computers(home.path(), &["Studio"]);
        let d = crate::Daemon::start(home.path(), crate::Plugins::default())
            .await
            .unwrap();
        let lead = Identity::generate("wren");
        let said = async |on: &str| {
            let (tx, mut rx) = tokio::sync::mpsc::channel(8);
            let (_hang_up, gone) = tokio::sync::watch::channel(false);
            let f = Frames {
                out: crate::sock::Out::to(tx),
                id: 1,
                conn: 1,
                gone,
                ticket: None,
            };
            let want = Want {
                on,
                alias: "ch",
                me: "wren",
                lead: &lead,
                code: "CODE",
                room: "ROOM",
                role: None,
                nick: None,
                pref: &kiwi_core::roles::read_role_pref("claude").unwrap(),
                state: &ChannelState::default(),
            };
            let ended = start(&d.shared, &CmdParams::default(), want, Some(&f)).await;
            (rx.try_recv().ok(), ended.err().unwrap().error)
        };
        let (line, why) = said("studio").await;
        let line = line.unwrap();
        assert!(line.contains("asking Studio to start it"), "{line}");
        assert!(line.contains("after about 70 seconds"), "{line}");
        assert!(why.contains("couldn't reach the relay"), "{why}");
        let (line, why) = said("attic").await;
        assert_eq!(line, None);
        assert!(why.contains("there is Studio"), "{why}");
        d.shared.stop();
        d.wait().await;
    }

    #[tokio::test]
    async fn a_name_the_other_computer_already_has_is_asked_again_with_another() {
        let pick = || {
            let mut names = ["fox", "wren"].into_iter().cycle();
            move || names.next().unwrap().to_string()
        };
        let taken = || Err(Lost::Taken("taken".into()));
        let (handle, said) = ask_named(pick(), |h| async move {
            if h == "fox" { taken() } else { Ok(()) }
        })
        .await;
        assert_eq!(handle, "wren");
        assert!(said.is_ok());
        let (handle, said) =
            ask_named(pick(), |_| async { Err(Lost::Never("harness".into())) }).await;
        assert_eq!(handle, "fox");
        assert!(matches!(said, Err(Lost::Never(_))));
        let asked = std::cell::Cell::new(0);
        let (_, said) = ask_named(pick(), |_| {
            asked.set(asked.get() + 1);
            async move { taken() }
        })
        .await;
        assert!(matches!(said, Err(Lost::Taken(_))));
        assert_eq!(asked.get(), NAME_TRIES);
    }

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
