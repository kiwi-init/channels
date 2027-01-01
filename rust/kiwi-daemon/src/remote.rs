use crate::cmds::spawn;
use crate::hooks::config;
use crate::machine_inbox::{ASK_FRESH_MS, Ask, By};
use crate::pairing;
use crate::remote_lead::{self, Led, digest};
use crate::session::join::{identity_path, read_invite};
use crate::{Shared, cmds};
use kiwi_core::spawn_harnesses::is_spawn_harness;
use kiwi_harness::HarnessKind;
use kiwi_ipc::CmdParams;
use kiwi_proto::crypto::{decode_join_code, owner_fingerprint};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const NS: &str = "remote";
const SWITCH: &str = "on";
const RECEIPTS: &str = "remote-starts";
const NONCES: &str = "remote-invites";
const FOLDERS: &str = "remote-folders";
const LED: &str = "remote-led";
const JOINED_SOON: std::time::Duration = std::time::Duration::from_secs(10);
pub(crate) const COMPUTER_VERBS: [&str; 3] = ["places", "start", "stop"];
const RECEIPT_KEEP_MS: i64 = 30 * 24 * 60 * 60_000;
const START_FRESH_MS: i64 = 60_000;
const FOLDERS_MAX: usize = 300;
const LOG_KEEP_BYTES: u64 = 1_000_000;
const SEATS_MAX: usize = 100;
const LED_FOLDERS_MAX: usize = 20;
const SETTLE: std::time::Duration = std::time::Duration::from_secs(2);
const ROWS_MAX_BYTES: usize = 40_000;

type No = &'static str;

fn person_here(shared: &Shared) -> Option<String> {
    let m = pairing::read_only(&shared.home).ok().flatten()?;
    pairing::trusted_person(&m)
}

pub(crate) fn is_on(shared: &Shared) -> bool {
    let kept = shared.store.doc(NS, SWITCH).ok().flatten();
    kept.as_ref().is_some_and(Value::is_string) && kept == person_here(shared).map(Value::String)
}

pub(crate) async fn set(shared: &Shared, on: bool) -> Result<(), String> {
    let person = on.then(|| person_here(shared));
    if person == Some(None) {
        return Err("add this computer to your devices first: kiwi login".into());
    }
    shared
        .store
        .put_receipt(NS, SWITCH, &json!(person.flatten()))
        .map_err(|e| e.to_string())
}

pub(crate) fn note(home: &Path, row: &[&str]) {
    use std::io::Write;
    let file = home.join("remote.log");
    if std::fs::metadata(&file).is_ok_and(|m| m.len() > LOG_KEEP_BYTES) {
        let _ = std::fs::rename(&file, home.join("remote.log.1"));
    }
    let mut open = std::fs::OpenOptions::new();
    open.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    if let Ok(mut f) = open.open(file) {
        let at = jiff::Timestamp::now();
        let _ = writeln!(f, "{at:.3}\t{}", row.join("\t"));
    }
}

fn no(why: No) -> Value {
    json!({ "ok": false, "why": why })
}

pub(crate) async fn run(shared: &Arc<Shared>, ask: &Ask) -> Value {
    if ask.by == By::Computer {
        return run_led(shared, ask).await;
    }
    match ask.verb.as_str() {
        "unpair" if ask.args.is_empty() => json!({ "ok": true }),
        "settings" if ask.args.is_empty() => settings(shared).await,
        "places" if ask.args.is_empty() => places(shared).await,
        "folders" => folders(shared, &ask.args).await,
        "start" => start(shared, ask, None).await,
        "stop" => stop(shared, &ask.args).await,
        "unpair" | "settings" | "places" => no("bad-args"),
        _ => no("unknown-verb"),
    }
}

async fn run_led(shared: &Arc<Shared>, ask: &Ask) -> Value {
    let me = crate::invite::machine_identity(&shared.home).map(|m| m.pk);
    let led = me.and_then(|me| remote_lead::proven(&me, &ask.id, &ask.verb, &ask.args));
    let Some(led) = led else {
        return no("not-allowed");
    };
    if ask.verb == "start"
        && let Ok(Some(kept)) = shared.store.doc(RECEIPTS, &ask.id)
    {
        return receipt_answer(&kept, &digest(&ask.args));
    }
    if !is_on(shared) {
        return no("off");
    }
    if !remote_lead::still_leads(shared, &led).await {
        return no("not-lead");
    }
    match ask.verb.as_str() {
        "places" if ask.args.len() == 2 => led_places(shared, &led.room).await,
        "start" => start(shared, ask, Some(led)).await,
        "stop" if ask.args.len() == 3 => led_stop(shared, &ask.args, &led.room).await,
        _ => no("bad-args"),
    }
}

async fn led_places(shared: &Arc<Shared>, room: &str) -> Value {
    let harnesses: Vec<Value> = harness_rows(shared.plugins.harness.inventory().await)
        .into_iter()
        .filter(|r| !r["path"].is_null())
        .map(|r| r["harness"].clone())
        .collect();
    let mut folders = recent_folders(shared, Some(room));
    folders.truncate(LED_FOLDERS_MAX);
    json!({ "ok": true, "harnesses": harnesses, "folders": folders })
}

fn led_open(shared: &Shared, room: &str, handle: &str) -> bool {
    let row = shared
        .store
        .doc(LED, &seat_key(room, handle))
        .ok()
        .flatten();
    row.is_some_and(|r| r.get("ended").is_none())
}

fn seat_key(room: &str, handle: &str) -> String {
    format!("{room}/{}", handle.to_lowercase())
}

pub(crate) fn not_started(shared: &Shared, room: &str, handle: &str) {
    if led_open(shared, room, handle) {
        let _ = shared.store.drop_doc(LED, &seat_key(room, handle));
    }
}

async fn led_stop(shared: &Arc<Shared>, args: &Map<String, Value>, room: &str) -> Value {
    let Some(handle) = args.get("handle").and_then(Value::as_str) else {
        return no("bad-args");
    };
    let key = seat_key(room, handle);
    let Ok(row) = shared.store.doc(LED, &key) else {
        return no("failed");
    };
    if row.is_none() && spawn::hosted_in(shared, room, handle).is_some() {
        return no("not-yours");
    }
    let ended = json!({ "at": crate::store::now_ms(), "ended": true });
    if shared.store.put_receipt(LED, &key, &ended).is_err() {
        return no("failed");
    }
    let mut end = spawn::end_for_other_computer(shared, room, handle).await;
    if end.as_ref().is_ok_and(|(how, _)| *how == "not-running") {
        tokio::time::sleep(SETTLE).await;
        end = spawn::end_for_other_computer(shared, room, handle).await;
    }
    if let (Err(_), Some(row)) = (&end, &row) {
        let _ = shared.store.put_receipt(LED, &key, row);
    }
    match end {
        Ok((stopped, notes)) => {
            note(&shared.home, &["ended", handle, room]);
            json!({ "ok": true, "stopped": stopped, "notes": notes })
        }
        Err(spawn::KeptOn::Left(left)) => json!({ "ok": false, "why": "unpushed", "left": left }),
        Err(spawn::KeptOn::Unknown(why)) => {
            json!({ "ok": false, "why": "unchecked", "left": why })
        }
    }
}

async fn settings(shared: &Arc<Shared>) -> Value {
    let shared = shared.clone();
    let read = move || {
        let c = CmdParams {
            env: std::env::vars().map(|(k, v)| (k, json!(v))).collect(),
            ..CmdParams::default()
        };
        let hooks = cmds::tools::status(&shared.home, &c)
            .ok()
            .and_then(|s| s.get("data")?.get("hooks").cloned())
            .unwrap_or_else(|| json!([]));
        json!({ "hooks": hooks, "seats": seats(&config::load(&shared.home).unwrap_or_default()) })
    };
    match crate::codex_queue::on_blocking_pool(read).await {
        Ok(s) => json!({ "ok": true, "settings": s }),
        Err(_) => no("failed"),
    }
}

fn seats(cfg: &config::Config) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for b in config::binding_dirs(cfg)
        .iter()
        .flat_map(|d| config::seats_at(cfg, d))
    {
        let (alias, agent) = (config::alias(&b).to_string(), config::agent(&b).to_string());
        let Some(ch) = config::channel(cfg, &alias) else {
            continue;
        };
        let key = kiwi_core::wake::wake_key(&alias, &agent);
        if out.len() >= SEATS_MAX || !seen.insert(key.clone()) {
            continue;
        }
        let hooked = cfg.get("wakeHooks").and_then(|w| w.get(&key)).is_some();
        let off = cfg
            .get("wakeOff")
            .and_then(Value::as_array)
            .is_some_and(|o| o.iter().any(|k| k.as_str() == Some(&key)));
        let wake = match (hooked, off) {
            (true, _) => "webhook",
            (_, true) => "off",
            _ => "on",
        };
        let title = ch.get("title").and_then(Value::as_str).unwrap_or(&alias);
        out.push(json!({ "channel": title, "agent": agent, "wake": wake }));
    }
    out
}

fn harness_rows(rows: Vec<Value>) -> Vec<Value> {
    let mut out: Vec<Value> = rows
        .iter()
        .filter(|r| {
            r.get("harness")
                .and_then(Value::as_str)
                .is_some_and(is_spawn_harness)
        })
        .map(|r| {
            let there = r.get("path").is_some_and(|p| !p.is_null());
            json!({
                "harness": r["harness"], "path": there.then_some("installed"),
                "version": r["version"], "kit": r["kit"], "kitState": r["kitState"],
            })
        })
        .collect();
    let size = |r: &Value| r.to_string().len();
    while out.iter().map(size).sum::<usize>() > ROWS_MAX_BYTES {
        let Some(biggest) = out.iter_mut().max_by_key(|r| size(r)) else {
            break;
        };
        if biggest["kit"].is_null() {
            break;
        }
        biggest["kit"] = Value::Null;
    }
    out
}

fn rooms_of(shared: &Shared, folder: &str) -> Vec<String> {
    let kept = shared.store.doc(FOLDERS, folder).ok().flatten();
    kept.and_then(|k| serde_json::from_value(k.get("rooms")?.clone()).ok())
        .unwrap_or_default()
}

fn recent_folders(shared: &Shared, room: Option<&str>) -> Vec<String> {
    let keys = shared.store.doc_keys(FOLDERS).unwrap_or_default();
    let mut recent: Vec<(i64, String)> = keys
        .into_iter()
        .filter(|path| room.is_none_or(|r| rooms_of(shared, path).iter().any(|x| x == r)))
        .filter_map(|path| {
            let kept = shared.store.doc(FOLDERS, &path).ok()??;
            let at = kept.get("at")?.as_i64()?;
            Path::new(&path).is_dir().then_some((at, path))
        })
        .collect();
    recent.sort_by(|a, b| b.cmp(a));
    recent.into_iter().map(|(_, p)| p).collect()
}

async fn places(shared: &Arc<Shared>) -> Value {
    if !is_on(shared) {
        return json!({ "ok": true, "on": false });
    }
    let harnesses = harness_rows(shared.plugins.harness.inventory().await);
    let mut recent = recent_folders(shared, None);
    recent.truncate(4);
    let home = crate::paths::home_dir().to_string_lossy().into_owned();
    json!({ "ok": true, "on": true, "harnesses": harnesses, "home": home, "recent": recent })
}

fn folder_of(args: &Map<String, Value>) -> Option<PathBuf> {
    let text = args.get("folder")?.as_str()?;
    let plain = !text.is_empty() && text.len() <= 1_024 && !text.contains(['\0', '\n', '\r']);
    let path = PathBuf::from(text);
    (plain && path.is_absolute()).then_some(path)
}

fn list_folders(at: &Path) -> Option<Value> {
    let at = std::fs::canonicalize(at).ok()?;
    let mut names: Vec<String> = std::fs::read_dir(&at)
        .ok()?
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| !n.starts_with('.'))
        .collect();
    names.sort_by_key(|n| n.to_lowercase());
    let more = names.len() > FOLDERS_MAX;
    names.truncate(FOLDERS_MAX);
    let parent = at.parent().map(|p| p.to_string_lossy().into_owned());
    Some(json!({
        "ok": true, "path": at.to_string_lossy(), "parent": parent, "folders": names, "more": more,
        "git": at.join(".git").exists(),
    }))
}

async fn folders(shared: &Arc<Shared>, args: &Map<String, Value>) -> Value {
    if !is_on(shared) {
        return no("off");
    }
    let Some(at) = folder_of(args).filter(|_| args.len() == 1) else {
        return no("bad-args");
    };
    crate::codex_queue::off_thread(move || list_folders(&at))
        .await
        .flatten()
        .unwrap_or_else(|| no("folder"))
}

async fn stop(shared: &Arc<Shared>, args: &Map<String, Value>) -> Value {
    if !is_on(shared) {
        return no("off");
    }
    let text = |k: &str| args.get(k).and_then(Value::as_str);
    let (Some(code), Some(handle), 2) = (text("code"), text("handle"), args.len()) else {
        return no("bad-args");
    };
    let Some(jc) = decode_join_code(code).filter(|_| kiwi_core::member_record::name_ok(handle))
    else {
        return no("bad-args");
    };
    use cmds::run::InRoom;
    match cmds::run::stop_in_room(shared, &jc.room_id, handle).await {
        Ok(InRoom::NotJoined) => json!({ "ok": true, "stopped": "not-running" }),
        Ok(InRoom::BeforeItJoined) => json!({ "ok": true, "stopped": "stopped" }),
        Ok(InRoom::Stopped { how, .. }) => json!({ "ok": true, "stopped": how }),
        Ok(InRoom::Overtaken { .. }) => no("newer"),
        Err(_) => no("failed"),
    }
}

#[derive(Clone)]
struct Start {
    code: String,
    room: String,
    handle: String,
    invite: String,
    nonce: String,
    harness: String,
    model: Option<String>,
    effort: Option<String>,
    nick: Option<String>,
    role: Option<String>,
    folder: PathBuf,
}

const FIELDS: [&str; 8] = [
    "code", "handle", "invite", "harness", "model", "effort", "nick", "folder",
];
const LED_FIELDS: [&str; 2] = [remote_lead::PROOF, "role"];

fn option_word(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=80).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || b"._:/@+-".contains(c))
}

fn start_of(args: &Map<String, Value>, now: i64, led: Option<&Led>) -> Result<Start, No> {
    let known = |k: &str| FIELDS.contains(&k) || (led.is_some() && LED_FIELDS.contains(&k));
    if !args.keys().all(|k| known(k)) || !args.values().all(Value::is_string) {
        return Err("bad-args");
    }
    let text = |k: &str| args.get(k).and_then(Value::as_str);
    let need = |k: &str| text(k).ok_or("bad-args");
    let word = |k: &str| match text(k) {
        Some(w) if !option_word(w) => Err("bad-args"),
        w => Ok(w.map(str::to_string)),
    };
    let nick = text("nick").map(str::trim).filter(|n| !n.is_empty());
    if nick.is_some_and(|n| n.chars().count() > 40 || n.chars().any(char::is_control)) {
        return Err("bad-args");
    }
    let code = need("code")?;
    let jc = decode_join_code(code).ok_or("bad-args")?;
    let handle = need("handle")?;
    let harness = need("harness")?;
    if !kiwi_core::member_record::name_ok(handle) || !is_spawn_harness(harness) {
        return Err("bad-args");
    }
    let invite = read_invite(need("invite")?).ok_or("invite")?;
    let role = text("role");
    if role.is_some_and(|r| !kiwi_core::roles::is_role_name(r)) {
        return Err("bad-args");
    }
    let by_right = match led {
        Some(led) => invite.by == led.lead,
        None => owner_fingerprint(&invite.by).as_deref() == Some(jc.owner_fp.as_str()),
    };
    let fits = invite.room == jc.room_id
        && invite.handle.as_deref() == Some(handle)
        && invite.harness.as_deref().is_none_or(|h| h == harness);
    if !by_right || !fits || invite.expires_at <= now {
        return Err("invite");
    }
    Ok(Start {
        code: code.to_string(),
        room: jc.room_id,
        handle: handle.to_string(),
        invite: need("invite")?.to_string(),
        nonce: invite.nonce,
        harness: harness.to_string(),
        model: word("model")?,
        effort: word("effort")?,
        nick: nick.map(str::to_string),
        role: role.map(str::to_string),
        folder: folder_of(args).ok_or("folder")?,
    })
}

fn receipt_answer(kept: &Value, digest: &str) -> Value {
    if kept.get("digest").and_then(Value::as_str) != Some(digest) {
        return no("reused");
    }
    kept.get("answer").cloned().unwrap_or_else(|| no("unknown"))
}

fn prune(shared: &Shared, now: i64) {
    for ns in [RECEIPTS, NONCES, LED] {
        for k in shared.store.doc_keys(ns).unwrap_or_default() {
            let at = shared.store.doc(ns, &k).ok().flatten();
            if ns == LED && at.as_ref().is_some_and(|r| r.get("ended").is_none()) {
                continue;
            }
            let at = at
                .as_ref()
                .and_then(|v| v.get("at"))
                .and_then(Value::as_i64);
            if at.is_none_or(|at| now - at > RECEIPT_KEEP_MS) {
                let _ = shared.store.drop_doc(ns, &k);
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
enum Outcome {
    Joining,
    Joined,
    Taken,
    Failed(String),
}

#[derive(Clone)]
pub(crate) struct Told(tokio::sync::watch::Sender<Outcome>);

impl Default for Told {
    fn default() -> Told {
        Told(tokio::sync::watch::Sender::new(Outcome::Joining))
    }
}

impl Told {
    pub(crate) fn joined(&self) {
        self.0.send_replace(Outcome::Joined);
    }

    pub(crate) fn taken(&self) {
        self.0.send_replace(Outcome::Taken);
    }

    pub(crate) fn failed(&self, why: &str) {
        self.0.send_replace(Outcome::Failed(why.into()));
    }
}

type Outcomes = tokio::sync::watch::Receiver<Outcome>;

/// Why a start failed, when that shows within `JOINED_SOON`. One that still joins then has not failed.
async fn failed_soon(mut seen: Outcomes) -> Option<String> {
    let settled = seen.wait_for(|o| *o != Outcome::Joining);
    match tokio::time::timeout(JOINED_SOON, settled).await {
        Ok(Ok(outcome)) => match &*outcome {
            Outcome::Failed(why) => Some(why.clone()),
            Outcome::Joined | Outcome::Joining | Outcome::Taken => None,
        },
        Ok(Err(_)) => Some("it stopped before it joined".into()),
        Err(_) => None,
    }
}

#[derive(Clone)]
pub(crate) struct Gate {
    pub(crate) told: Told,
    signer: String,
    folder: PathBuf,
    led: Option<Led>,
    handle: String,
}

impl Gate {
    pub(crate) fn led(&self) -> bool {
        self.led.is_some()
    }

    pub(crate) async fn open(&self, shared: &Shared) -> Result<(), No> {
        self.here(shared).await?;
        let Some(led) = &self.led else {
            return Ok(());
        };
        if !remote_lead::still_leads(shared, led).await {
            return Err("not-lead");
        }
        match led_open(shared, &led.room, &self.handle) {
            true => Ok(()),
            false => Err("ended"),
        }
    }

    async fn here(&self, shared: &Shared) -> Result<(), No> {
        if !is_on(shared) {
            return Err("off");
        }
        let (home, gate) = (shared.home.clone(), self.clone());
        crate::codex_queue::on_blocking_pool(move || {
            let now = crate::store::now_ms();
            let m = pairing::read_only(&home).ok().flatten();
            let may = match &gate.led {
                Some(_) => pairing::computer_may,
                None => pairing::app_may,
            };
            if !m.is_some_and(|m| may(&m, &gate.signer, now)) {
                return Err("not-allowed");
            }
            match std::fs::canonicalize(&gate.folder) {
                Ok(at) if at == gate.folder && at.is_dir() => Ok(()),
                _ => Err("folder"),
            }
        })
        .await
        .unwrap_or(Err("failed"))?;
        let Some(led) = &self.led else {
            return Ok(());
        };
        let granted = rooms_of(shared, &self.folder.to_string_lossy());
        match granted.contains(&led.room) {
            true => Ok(()),
            false => Err("folder"),
        }
    }
}

async fn start(shared: &Arc<Shared>, ask: &Ask, led: Option<Led>) -> Value {
    let held = shared.remote_gate.lock().await;
    let now = crate::store::now_ms();
    let digest = digest(&ask.args);
    match shared.store.doc(RECEIPTS, &ask.id) {
        Ok(Some(kept)) => return receipt_answer(&kept, &digest),
        Ok(None) => {}
        Err(_) => return no("failed"),
    }
    prune(shared, now);
    if ask.at.abs_diff(now) > START_FRESH_MS.min(ASK_FRESH_MS).unsigned_abs() {
        return no("stale");
    }
    let (go, gate) = match ready(shared, ask, now, led.clone()).await {
        Ok(r) => r,
        Err(why) => {
            let answer = no(why);
            let kept = json!({ "at": now, "digest": digest, "by": ask.signer, "answer": answer });
            let _ = shared.store.put_receipt(RECEIPTS, &ask.id, &kept);
            return answer;
        }
    };
    let began = json!({ "at": now, "digest": digest, "by": ask.signer });
    let kept = shared
        .store
        .put_receipt(NONCES, &go.nonce, &json!({ "at": now, "id": ask.id }))
        .and_then(|()| shared.store.put_receipt(RECEIPTS, &ask.id, &began))
        .and_then(|()| {
            let key = seat_key(&go.room, &go.handle);
            match &led {
                Some(led) => {
                    let by = json!({ "at": now, "lead": led.lead, "by": ask.signer });
                    shared.store.put_receipt(LED, &key, &by)
                }
                None => shared.store.drop_doc(LED, &key).map(drop),
            }
        });
    if kept.is_err() {
        return no("failed");
    }
    let folder = gate.folder.to_string_lossy().into_owned();
    let launched = launch(shared, &go, &folder, gate).await;
    drop(held);
    let started = match launched {
        Ok(seen) => failed_soon(seen)
            .await
            .map_or(Ok(()), |e| Err(("failed", e))),
        Err(e) => {
            not_started(shared, &go.room, &go.handle);
            Err(e)
        }
    };
    let answer = match started {
        Ok(()) => {
            if led.is_none() {
                grant(shared, &folder, &go.room, now);
            }
            let device = signer_label(shared, &ask.signer);
            note(&shared.home, &["started", &go.handle, &folder, &device]);
            json!({ "ok": true, "handle": go.handle })
        }
        Err((why, e)) => {
            crate::log(format!("a start asked by another computer failed: {e}"));
            json!({ "ok": false, "why": why, "left": e })
        }
    };
    let mut done = began;
    done["answer"] = answer.clone();
    let _ = shared.store.put_receipt(RECEIPTS, &ask.id, &done);
    answer
}

async fn ready(
    shared: &Arc<Shared>,
    ask: &Ask,
    now: i64,
    led: Option<Led>,
) -> Result<(Start, Gate), No> {
    if !is_on(shared) {
        return Err("off");
    }
    let go = start_of(&ask.args, now, led.as_ref())?;
    let folder = go.folder.clone();
    let folder = crate::codex_queue::off_thread(move || std::fs::canonicalize(folder).ok())
        .await
        .flatten()
        .ok_or("folder")?;
    if spawn::too_broad_here(&folder) {
        return Err("folder");
    }
    let gate = Gate {
        told: Told::default(),
        signer: ask.signer.clone(),
        folder,
        led,
        handle: go.handle.clone(),
    };
    gate.here(shared).await?;
    if gate.led()
        && shared
            .store
            .doc(LED, &seat_key(&go.room, &go.handle))
            .map_err(|_| "failed")?
            .is_some()
    {
        return Err("taken");
    }
    let seated = shared
        .agents
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .any(|h| {
            h.spec.agent.eq_ignore_ascii_case(&go.handle)
                && h.spec.seat.as_ref().is_some_and(|s| s.room == go.room)
        });
    if seated || identity_path(&shared.home, &go.room, &go.handle).exists() {
        return Err("taken");
    }
    if shared
        .store
        .doc(NONCES, &go.nonce)
        .map_err(|_| "failed")?
        .is_some()
    {
        return Err("invite");
    }
    let kind: HarnessKind = go.harness.parse().map_err(|_| "bad-args")?;
    spawn::find_harness(kind, &Default::default(), "")
        .await
        .map_err(|_| "harness")?;
    Ok((go, gate))
}

async fn launch(
    shared: &Arc<Shared>,
    go: &Start,
    folder: &str,
    gate: Gate,
) -> Result<Outcomes, (No, String)> {
    let relay = pairing::read_only(&shared.home)
        .and_then(|m| {
            m.and_then(|m| m.get("relay")?.as_str().map(str::to_string))
                .ok_or_else(|| "this computer has no relay".into())
        })
        .map_err(|e| ("failed", e))?;
    let mut args = Map::new();
    for (k, v) in [
        ("code", Some(go.code.as_str())),
        ("as", Some(go.handle.as_str())),
        ("folder", Some(folder)),
        ("invite", Some(go.invite.as_str())),
        ("harness", Some(go.harness.as_str())),
        ("relay", Some(relay.as_str())),
        ("model", go.model.as_deref()),
        ("effort", go.effort.as_deref()),
        ("nick", go.nick.as_deref()),
        ("role", go.role.as_deref()),
    ] {
        if let Some(v) = v {
            args.insert(k.into(), json!(v));
        }
    }
    let c = CmdParams {
        path: vec!["agent".into(), "spawn".into()],
        args,
        cwd: PathBuf::from(folder),
        json: true,
        ..CmdParams::default()
    };
    let seen = gate.told.0.subscribe();
    match spawn::from_other_computer(shared, &c, gate).await {
        Ok(_) => Ok(seen),
        Err(e) if *seen.borrow() == Outcome::Taken => Err(("taken", e.error)),
        Err(e) => Err(("failed", e.error)),
    }
}

fn grant(shared: &Shared, folder: &str, room: &str, now: i64) {
    let mut rooms = rooms_of(shared, folder);
    if !rooms.iter().any(|r| r == room) {
        rooms.push(room.to_string());
    }
    let _ = shared
        .store
        .put_doc(FOLDERS, folder, &json!({ "at": now, "rooms": rooms }));
}

fn signer_label(shared: &Shared, signer: &str) -> String {
    let m = pairing::read_only(&shared.home).ok().flatten();
    m.and_then(|m| pairing::device_label(&m, signer))
        .unwrap_or_else(|| kiwi_proto::identity::fingerprint(signer).to_string())
        .replace(char::is_control, " ")
}

pub(crate) fn status(shared: &Shared) -> Value {
    json!({ "on": is_on(shared), "online": shared.remote_is_online() })
}

pub(crate) fn text(status: &Value) -> String {
    let on = status["on"] == true;
    let paired = status["online"] == true;
    match (on, paired) {
        (true, true) => "your other computers can start agents here".into(),
        (true, false) => "your other computers can start agents here once this one is connected: kiwi login adds it to your devices".into(),
        (false, _) => "your other computers can't start agents here (kiwi remote on lets them)".into(),
    }
}

#[cfg(test)]
#[path = "remote_tests.rs"]
mod tests;
