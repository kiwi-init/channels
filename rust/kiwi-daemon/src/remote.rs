use crate::cmds::spawn;
use crate::hooks::config;
use crate::machine_inbox::{ASK_FRESH_MS, Ask};
use crate::pairing;
use crate::session::join::{identity_path, read_invite};
use crate::{Shared, cmds};
use kiwi_core::spawn_harnesses::is_spawn_harness;
use kiwi_harness::HarnessKind;
use kiwi_ipc::CmdParams;
use kiwi_proto::crypto::{decode_join_code, owner_fingerprint};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const NS: &str = "remote";
const SWITCH: &str = "on";
const RECEIPTS: &str = "remote-starts";
const NONCES: &str = "remote-invites";
const FOLDERS: &str = "remote-folders";
const RECEIPT_KEEP_MS: i64 = 30 * 24 * 60 * 60_000;
const START_FRESH_MS: i64 = 60_000;
const FOLDERS_MAX: usize = 300;
const LOG_KEEP_BYTES: u64 = 1_000_000;
const SEATS_MAX: usize = 100;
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
    match ask.verb.as_str() {
        "unpair" if ask.args.is_empty() => json!({ "ok": true }),
        "settings" if ask.args.is_empty() => settings(shared).await,
        "places" if ask.args.is_empty() => places(shared).await,
        "folders" => folders(shared, &ask.args).await,
        "start" => start(shared, ask).await,
        "stop" => stop(shared, &ask.args).await,
        "unpair" | "settings" | "places" => no("bad-args"),
        _ => no("unknown-verb"),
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

async fn places(shared: &Arc<Shared>) -> Value {
    if !is_on(shared) {
        return json!({ "ok": true, "on": false });
    }
    let harnesses = harness_rows(shared.plugins.harness.inventory().await);
    let mut recent: Vec<(i64, String)> = shared
        .store
        .doc_keys(FOLDERS)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|path| {
            let at = shared
                .store
                .doc(FOLDERS, &path)
                .ok()??
                .get("at")?
                .as_i64()?;
            Path::new(&path).is_dir().then_some((at, path))
        })
        .collect();
    recent.sort_by(|a, b| b.cmp(a));
    let recent: Vec<String> = recent.into_iter().take(4).map(|(_, p)| p).collect();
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
    if decode_join_code(code).is_none() || !kiwi_core::member_record::name_ok(handle) {
        return no("bad-args");
    }
    let c = CmdParams {
        path: vec!["run".into()],
        args: serde_json::from_value(json!({ "stop": true, "code": code, "as": handle }))
            .unwrap_or_default(),
        cwd: shared.home.clone(),
        json: true,
        ..CmdParams::default()
    };
    match cmds::run::cmd(shared, &c).await {
        Ok(v) => json!({ "ok": true, "stopped": v["data"]["stopped"] }),
        Err(_) => json!({ "ok": true, "stopped": "not-running" }),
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
    folder: PathBuf,
}

const FIELDS: [&str; 8] = [
    "code", "handle", "invite", "harness", "model", "effort", "nick", "folder",
];

fn option_word(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=80).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || b"._:/@+-".contains(c))
}

fn start_of(args: &Map<String, Value>, now: i64) -> Result<Start, No> {
    if args.keys().any(|k| !FIELDS.contains(&k.as_str())) || !args.values().all(Value::is_string) {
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
    let by_owner = owner_fingerprint(&invite.by).as_deref() == Some(jc.owner_fp.as_str());
    let fits = invite.room == jc.room_id
        && invite.handle.as_deref() == Some(handle)
        && invite.harness.as_deref().is_none_or(|h| h == harness);
    if !by_owner || !fits || invite.expires_at <= now {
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
        folder: folder_of(args).ok_or("folder")?,
    })
}

fn digest(args: &Map<String, Value>) -> String {
    let text = kiwi_proto::json::canonical(&Value::Object(args.clone()));
    kiwi_proto::b64url(&Sha256::digest(text.as_bytes()))
}

fn receipt_answer(kept: &Value, digest: &str) -> Value {
    if kept.get("digest").and_then(Value::as_str) != Some(digest) {
        return no("reused");
    }
    kept.get("answer").cloned().unwrap_or_else(|| no("unknown"))
}

fn prune(shared: &Shared, now: i64) {
    for ns in [RECEIPTS, NONCES] {
        for k in shared.store.doc_keys(ns).unwrap_or_default() {
            let at = shared.store.doc(ns, &k).ok().flatten();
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

#[derive(Clone)]
pub(crate) struct Gate {
    signer: String,
    folder: PathBuf,
}

impl Gate {
    pub(crate) async fn open(&self, shared: &Shared) -> Result<(), No> {
        if !is_on(shared) {
            return Err("off");
        }
        let (home, gate) = (shared.home.clone(), self.clone());
        crate::codex_queue::on_blocking_pool(move || {
            let now = crate::store::now_ms();
            let m = pairing::read_only(&home).ok().flatten();
            if !m.is_some_and(|m| pairing::app_may(&m, &gate.signer, now)) {
                return Err("not-allowed");
            }
            match std::fs::canonicalize(&gate.folder) {
                Ok(at) if at == gate.folder && at.is_dir() => Ok(()),
                _ => Err("folder"),
            }
        })
        .await
        .unwrap_or(Err("failed"))
    }
}

async fn start(shared: &Arc<Shared>, ask: &Ask) -> Value {
    let _held = shared.remote_gate.lock().await;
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
    let (go, gate) = match ready(shared, ask, now).await {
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
        .and_then(|()| shared.store.put_receipt(RECEIPTS, &ask.id, &began));
    if kept.is_err() {
        return no("failed");
    }
    let folder = gate.folder.to_string_lossy().into_owned();
    let answer = match launch(shared, &go, &folder, gate).await {
        Ok(()) => {
            grant(shared, &folder, &go.room, now);
            let device = signer_label(shared, &ask.signer);
            note(&shared.home, &["started", &go.handle, &folder, &device]);
            json!({ "ok": true, "handle": go.handle })
        }
        Err(e) => {
            crate::log(format!("a start asked by another computer failed: {e}"));
            no("failed")
        }
    };
    let mut done = began;
    done["answer"] = answer.clone();
    let _ = shared.store.put_receipt(RECEIPTS, &ask.id, &done);
    answer
}

async fn ready(shared: &Arc<Shared>, ask: &Ask, now: i64) -> Result<(Start, Gate), No> {
    if !is_on(shared) {
        return Err("off");
    }
    let go = start_of(&ask.args, now)?;
    let folder = go.folder.clone();
    let folder = crate::codex_queue::off_thread(move || std::fs::canonicalize(folder).ok())
        .await
        .flatten()
        .ok_or("folder")?;
    if spawn::too_broad_here(&folder) {
        return Err("folder");
    }
    let gate = Gate {
        signer: ask.signer.clone(),
        folder,
    };
    gate.open(shared).await?;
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

async fn launch(shared: &Arc<Shared>, go: &Start, folder: &str, gate: Gate) -> Result<(), String> {
    let relay = pairing::read_only(&shared.home)?
        .and_then(|m| m.get("relay")?.as_str().map(str::to_string))
        .ok_or("this computer has no relay")?;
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
    spawn::from_other_computer(shared, &c, gate)
        .await
        .map(drop)
        .map_err(|e| e.error)
}

fn grant(shared: &Shared, folder: &str, room: &str, now: i64) {
    let kept = shared.store.doc(FOLDERS, folder).ok().flatten();
    let mut rooms: Vec<String> = kept
        .and_then(|k| serde_json::from_value(k.get("rooms")?.clone()).ok())
        .unwrap_or_default();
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
