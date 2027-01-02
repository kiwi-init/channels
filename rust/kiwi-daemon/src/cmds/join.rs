//! `channel join` and `channel create`: port of src/cli/commands/join.ts (and of the
//! `create` verb admin.ts keeps only to say it moved to the app). Owned by the join port.
//!
//! `channel join CODE [ALIAS]` asks the owner to let this seat in and waits (up to
//! `--timeout`, 30m): it shows the verification code once the owner opens the request,
//! lets this computer's own admitter answer when the request reaches it as the owner's
//! delegate, and once in keeps the channel's keys, binds this folder to the seat,
//! installs Claude Code's hooks, says hello, sends the card and prints the brief. A key
//! already a member resumes. `channel join` with no code reads what's waiting.
//!
//! Not ported yet: the extra harnesses' hook install, and the once/stream listener after a
//! join for harnesses that keep one (kimi, cursor, zcode, agy, mcode, grok).

use super::stream::Frames;
use super::{Out, arg, done, fail, pos};
use crate::Shared;
use crate::codex_queue::on_blocking_pool;
use crate::harness_model;
use crate::hooks::config::{self, Binding, Config, s};
use crate::hooks::here::{self, Here};
use crate::hooks::procs::{self, Env, Tree};
use crate::hooks::seats::rejoin::{LeftSeat, LegacySeat, Rejoin};
use crate::hooks::seats::{self, Claim, Ctx, SeatOptions};
use crate::session::card::Detected;
use crate::session::join as j;
use crate::session::key_files::{
    add_key, drop_spare, is_there, key_still, make_way, ready_to_go, swap_key, unusable,
};
use crate::session::people::{SeatKey, held_at, is_aside};
use crate::session::relay_api::{self, Answer, Call, Refusal};
use crate::session::resolve::{Moved, NotMoved};
use crate::store::now_ms;
use kiwi_core::hook_text::reach as reach_text;
use kiwi_core::wake::{as_option, channel_option};
use kiwi_ipc::CmdParams;
use kiwi_proto::Identity;
use kiwi_proto::crypto::{request_info, seal_to};
use kiwi_proto::sas;
use serde_json::{Map, Value, json};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

/// admin.ts ADMIN_GONE.
pub const ADMIN_GONE: &str =
    "that's the owner's to do, in the Channels app: the kiwi command is for agents since 0.11";
const DEFAULT_RELAY: &str = "https://channels.kiwiinit.com";
const OWNER_NAME: &str = "human";
const MAX_INVITE: usize = 1_500;
const MAX_PIN: usize = 800;
const REPAIR_BUDGET: Duration = Duration::from_secs(10);
const JOIN_WAIT_S: i64 = 20;
const POKE_EVERY_MS: i64 = 60_000;
const MODEL_WAIT_MS: i64 = 5_000;
const ASKING_KEEP_MS: i64 = 7 * 86_400_000;
const B64URL: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// Whether `c` is the join (it streams: it waits and prints as it goes).
pub fn streams(c: &CmdParams) -> bool {
    c.path == ["channel", "join"]
}

/// The paths here that answer at once.
pub fn plain(c: &CmdParams) -> Option<Out> {
    (c.path == ["channel", "create"]).then(|| Err(fail(ADMIN_GONE)))
}

/// `NAME_RE` in membership.ts: 1 to 32 letters, digits, `_`, `.` or `-`.
fn name_ok(name: &str) -> bool {
    let n = name.chars().count();
    (1..=32).contains(&n)
        && name
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '.' | '-'))
}

/// `agentName` in context.ts with no --as: this folder's seat in the channel when it has
/// one, else the one agent on this computer in the channel, else the channel's `as`, else
/// the user's name. Not ported: the held-seat and answered-message checks.
fn default_name(
    home: &Path,
    c: &CmdParams,
    alias: &str,
    room: &str,
    cfg: &crate::hooks::config::Config,
) -> Result<String, crate::Failure> {
    let mut args = c.args.clone();
    args.insert("channel".into(), json!(alias));
    if let Ok((a, me)) = crate::session::seat_for(home, &args, &c.env, &c.cwd) {
        if a == alias {
            return Ok(me);
        }
    }
    let ch = cfg.get("channels").and_then(|m| m.get(alias));
    let owner = ch.and_then(|ch| ch.get("owner")).and_then(Value::as_str);
    let person = ch.and_then(|ch| ch.get("person")).and_then(Value::as_str);
    let mine: Vec<String> = crate::session::people::members_in(cfg, home, room)
        .into_iter()
        .filter(|n| Some(n.as_str()) != owner && Some(n.as_str()) != person)
        .collect();
    match mine.len() {
        0 => {}
        1 => return Ok(mine[0].clone()),
        _ => {
            return Err(fail(format!(
                "several agents on this machine are in this channel ({}); pass --as NAME",
                mine.join(", ")
            )));
        }
    }
    if let Some(a) = ch.and_then(|ch| ch.get("as")).and_then(Value::as_str) {
        return Ok(a.to_string());
    }
    Ok(std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_else(|_| "human".into()))
}

/// `kiwi channel use ALIAS --as NAME` (channel.ts use): this folder's seat becomes NAME in
/// ALIAS. The agent's name comes from --as (or KIWI_AS); the TypeScript default is not ported.
pub fn use_channel(home: &Path, c: &CmdParams) -> Out {
    let usage = "usage: kiwi channel use <alias> --as NAME";
    let alias = pos(c, 0).ok_or_else(|| fail(usage))?;
    let cfg = config::load(home).map_err(fail)?;
    let room = cfg
        .get("channels")
        .and_then(|m| m.get(alias))
        .and_then(|ch| ch.get("roomId"))
        .and_then(Value::as_str)
        .ok_or_else(|| fail(format!("unknown channel \"{alias}\"")))?
        .to_string();
    let name = match arg(c, "as")
        .map(str::to_owned)
        .or_else(|| std::env::var("KIWI_AS").ok().filter(|v| !v.is_empty()))
    {
        Some(n) => n,
        None => default_name(home, c, alias, &room, &cfg)?,
    };
    let name = match name.trim() {
        "" => "human".to_string(),
        t => t.to_string(),
    };
    if !name_ok(&name) {
        return Err(fail(format!(
            "agent name \"{name}\" is invalid (1-32 letters, digits, _ . or -); pass --as NAME"
        )));
    }
    if !crate::session::people::identities_in(home, &room).contains(&name) {
        return Err(fail(format!(
            "{name} has no key in \"{alias}\" on this machine"
        )));
    }
    if let Some(left) = crate::session::people::left_here(&cfg, home, &room, &name) {
        return Err(fail(left));
    }
    let w = asking(c);
    let cwd = c.cwd.clone();
    let x = ctx(home, &w, &cwd);
    let dir = cwd.to_string_lossy().into_owned();
    if seats::seat_held_away(&cfg, alias, &name, &x) {
        return Err(fail(format!(
            "{name} in {alias} is held by its loop between sessions: nothing reads its messages or moves its cursor until the loop hands it to a session"
        )));
    }
    let mut b = Binding::new();
    b.insert("alias".into(), json!(alias));
    b.insert("as".into(), json!(name));
    match &w.who.harness {
        Some(h) => {
            b.insert("harness".into(), json!(h));
        }
        None => {
            b.insert("plain".into(), json!(true));
        }
    }
    if let Some(sess) = &w.who.session {
        b.insert("session".into(), json!(sess));
    }
    if let Some(pid) = w.who.pid {
        b.insert("pid".into(), json!(pid));
    }
    if !seats::bind_directory(&x, &dir, b, None) {
        return Err(fail(if seats::too_broad(&x, &dir) {
            "won't bind your home folder or the filesystem root; cd into a project first"
                .to_string()
        } else {
            format!("{name} in {alias} was handed on; not binding {dir}")
        }));
    }
    done(
        format!("kiwi in {dir} now acts as {name} in \"{alias}\""),
        json!({ "alias": alias, "as": name, "dir": dir }),
    )
}

pub async fn cmd(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Option<Out> {
    if !streams(c) {
        return None;
    }
    Some(match run(shared, f, c).await {
        Ok(v) => Ok(v),
        Err(Stop::Fail(e)) => Err(e),
        Err(Stop::Code(text, code)) => {
            f.err(&format!("channels: {text}"));
            Ok(json!({ "text": "", "exit": code }))
        }
    })
}

/// How a join ends early: a plain failure (exit 1), or one with its own exit code.
enum Stop {
    Fail(crate::Failure),
    Code(String, i32),
}

impl From<crate::Failure> for Stop {
    fn from(f: crate::Failure) -> Stop {
        Stop::Fail(f)
    }
}

fn die(text: impl Into<String>) -> Stop {
    Stop::Fail(fail(text))
}

fn die_code(text: impl Into<String>, code: i32) -> Stop {
    Stop::Code(text.into(), code)
}

// ---- who is asking -------------------------------------------------------------------------

pub(crate) fn env_of(c: &CmdParams) -> Env {
    c.env
        .iter()
        .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string())))
        .collect()
}

pub(crate) fn var<'a>(env: &'a Env, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| env.get(*k).map(String::as_str))
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

/// The CLI's own process (the kiwi-cli sends it), where the walks to its harness start.
pub(crate) fn caller_pid(env: &Env) -> Option<u32> {
    var(env, &["CHANNELS_CALLER_PID", "KIWI_CALLER_PID"]).and_then(|p| p.parse().ok())
}

pub(crate) fn by_agent(c: &CmdParams) -> bool {
    let env = env_of(c);
    let system = procs::System;
    let tree = Tree {
        procs: &system,
        pid: caller_pid(&env),
    };
    let host = here::hostname();
    let who = here::here(&env, &tree, &host);
    var(&env, &["KIWI_SEAT_TOKEN", "CHANNELS_SEAT_TOKEN"]).is_some()
        || who.harness.is_some()
        || detect_harness(&env, &who, &host).is_some()
}

/// context.ts declaredHere: `--harness deepcode|mcode` names it, else `here()`.
pub(crate) fn declared_here(given: Option<&str>, env: &Env, tree: &Tree, host: &str) -> Here {
    match given.map(|h| h.trim().to_lowercase()).as_deref() {
        Some("deepcode") => here::here_as(Some("deepcode"), env, tree, host),
        Some("mcode" | "minimax-code") => here::here_as(Some("mcode"), env, tree, host),
        _ => here::here(env, tree, host),
    }
}

/// seats.ts canonicalHarness: the card and `runs` name for a seat harness.
pub fn canonical_harness(h: Option<&str>) -> Option<String> {
    let h = h.filter(|h| !h.is_empty())?;
    Some(
        match h {
            "claude" => "claude-code",
            "kimi" => "kimi-code",
            "mimo" => "mimocode",
            "grokbot" => "grok-bot",
            "agy" => "antigravity",
            "mcode" => "minimax-code",
            other => other,
        }
        .to_string(),
    )
}

/// card.ts detectHarness, from the markers each harness sets (and the process walks
/// `here` already made for the ones that set none).
fn detect_harness(env: &Env, who: &Here, host: &str) -> Option<String> {
    let has = |k: &str| var(env, &[k]).is_some();
    match who.harness.as_deref() {
        Some("pi") => return Some("pi".into()),
        Some("mimo") => return Some("mimocode".into()),
        Some("kimi") => return Some("kimi-code".into()),
        Some("zcode") => return Some("zcode".into()),
        Some("agy") => return Some("antigravity".into()),
        Some("mcode") => return Some("mcode".into()),
        _ => {}
    }
    if has("GROK_SESSION_ID") {
        Some("grok".into())
    } else if has("CLAUDECODE") {
        Some("claude-code".into())
    } else if has("CODEX_THREAD_ID") || has("CODEX_SANDBOX") {
        Some("codex".into())
    } else if has("GEMINI_CLI") {
        Some("gemini".into())
    } else if here::on_grok_bot(&Env::new(), host) {
        Some("grok-bot".into())
    } else if has("CURSOR_AGENT") || has("CURSOR_TRACE_ID") {
        Some("cursor".into())
    } else if has("OPENCODE_SESSION_ID") {
        Some("opencode".into())
    } else {
        None
    }
}

/// seats.ts shellKey: the session, or the process (with its start) that asks.
fn shell_key(who: &Here, tree: &Tree) -> Option<String> {
    if let Some(s) = who.session.as_deref().filter(|s| !here::is_pid_session(s)) {
        return Some(s.to_string());
    }
    let pid = who
        .pid
        .or_else(|| tree.pid.and_then(|p| tree.procs.info(p)).map(|i| i.ppid))?;
    let start = tree.procs.start(pid)?;
    let what = who
        .session
        .clone()
        .unwrap_or_else(|| (if who.pid.is_some() { "pid" } else { "shell" }).into());
    Some(format!("{what}:{pid}:{start}"))
}

// ---- the model and the card ----------------------------------------------------------------

/// card.ts detectModel: KIWI_MODEL, else what the harness keeps, waiting up to `wait_ms`
/// for a harness that hasn't written it yet.
async fn detect_model(env: &Env, tree: &Tree<'_>, cwd: &Path, wait_ms: i64) -> Option<String> {
    if let Some(m) = var(env, &["KIWI_MODEL", "CHANNELS_MODEL"]) {
        return Some(m.to_string());
    }
    let ask = Arc::new(harness_model::Ask::new(env, tree, cwd));
    let until = now_ms() + wait_ms;
    loop {
        let reader = ask.clone();
        let found = on_blocking_pool(move || reader.model())
            .await
            .ok()
            .flatten()
            .or_else(|| here::on_grok_bot(env, &here::hostname()).then(|| "grok-bot".into()));
        if found.is_some() || now_ms() >= until {
            return found;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

// ---- tokens --------------------------------------------------------------------------------

/// invite-check.ts inviteCheck: a short FNV-1a print of a token, to compare by eye.
pub fn invite_check(token: &str) -> String {
    let mut h: u32 = 0x811c_9dc5;
    for u in token.encode_utf16() {
        h = (h ^ u as u32).wrapping_mul(0x0100_0193);
    }
    let hex = format!("{h:08x}");
    format!("{}-{}", &hex[..4], &hex[4..])
}

/// invite.ts inviteFits: a signed invite for this room.
fn invite_fits(token: &str, room: &str) -> bool {
    j::read_invite(token).is_some_and(|i| i.room == room)
}

/// pin.ts pinFits: a personality pin signed by the owner the join code names.
fn pin_fits(token: &str, room: &str, owner_fp: &str) -> bool {
    if token.is_empty()
        || token.len() > MAX_PIN
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return false;
    }
    let Some(o) =
        kiwi_proto::from_b64url(token).and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
    else {
        return false;
    };
    let st = |k: &str| o.get(k).and_then(Value::as_str);
    if st("room") != Some(room) || st("sig").is_none() {
        return false;
    }
    let Some(pk) = st("pk") else { return false };
    if !kiwi_proto::identity::verify(&o) {
        return false;
    }
    let pin = o.get("pin");
    let ps = |k: &str| pin.and_then(|p| p.get(k)).and_then(Value::as_str);
    let ok = ps("id").is_some_and(|i| !i.is_empty() && i.len() <= 64)
        && ps("name").is_some_and(|n| !n.trim().is_empty())
        && ps("hash").is_some_and(|h| {
            h.len() == 32
                && h.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        });
    ok && crate::session::info::owner_fingerprint(pk).as_deref() == Some(owner_fp)
}

/// pin-repair.ts repairPin: the one token a single wrong character away that fits,
/// when exactly one does (found within the budget).
fn repair(
    token: &str,
    fits: &(dyn Fn(&str) -> bool + Sync),
) -> Option<(String, usize, char, char)> {
    let deadline = std::time::Instant::now() + REPAIR_BUDGET;
    let bytes = token.as_bytes();
    let mut found: Vec<(Vec<u8>, String, usize)> = vec![];
    for at in 0..bytes.len() {
        for &c in B64URL {
            if c == bytes[at] {
                continue;
            }
            let mut v = bytes.to_vec();
            v[at] = c;
            let variant = String::from_utf8(v).ok()?;
            if fits(&variant) {
                let payload = kiwi_proto::from_b64url(&variant).unwrap_or_default();
                if !found.iter().any(|(p, _, _)| *p == payload) {
                    found.push((payload, variant, at));
                }
            }
        }
        if std::time::Instant::now() > deadline {
            return None;
        }
    }
    if found.len() != 1 {
        return None;
    }
    let (_, t, at) = found.pop()?;
    Some((
        t.clone(),
        at + 1,
        bytes[at] as char,
        t.as_bytes()[at] as char,
    ))
}

/// join.ts tokenRead: a token that fits, repaired when one character was mistyped.
async fn token_read(
    f: &Frames,
    given: &str,
    max: usize,
    fits: Arc<dyn Fn(&str) -> bool + Send + Sync>,
) -> Result<String, Stop> {
    if given.len() > max
        || given.is_empty()
        || !given
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(die(format!(
            "This invite token couldn't be read. Copy a fresh invite and try again; nothing was sent (invite check {})",
            invite_check(given)
        )));
    }
    if fits(given) {
        return Ok(given.to_string());
    }
    let token = given.to_string();
    let check = fits.clone();
    let repaired = tokio::task::spawn_blocking(move || repair(&token, &*check))
        .await
        .ok()
        .flatten();
    match repaired {
        Some((t, at, was, is)) => {
            f.err(&format!(
                "channels: one character in the invite token didn't match what the owner signed (character {at} is {is}, not {was}); joining with the corrected token (invite check {})",
                invite_check(&t)
            ));
            Ok(t)
        }
        None => Err(die_code(
            format!(
                "Could not verify this invite. Copy a fresh invite and try again; nothing was sent (invite check {})",
                invite_check(given)
            ),
            2,
        )),
    }
}

// ---- keys on this computer -----------------------------------------------------------------

/// identities.ts identitiesNear: the room's keys here, and the old shared ones.
fn identities_near(home: &Path, room: &str) -> Vec<String> {
    let mut names = crate::session::people::identities_in(home, room);
    if let Ok(dir) = std::fs::read_dir(home.join("identities")) {
        for e in dir.flatten() {
            let p = e.path();
            if p.is_file() && p.extension().is_some_and(|x| x == "json") {
                if let Some(n) = std::fs::read_to_string(&p)
                    .ok()
                    .and_then(|t| serde_json::from_str::<Value>(&t).ok())
                    .and_then(|v| v.get("name")?.as_str().map(str::to_string))
                {
                    if !names.contains(&n) {
                        names.push(n);
                    }
                }
            }
        }
    }
    names
}

fn has_identity(home: &Path, room: &str, name: &str) -> bool {
    crate::keys::ProtoKeys {
        home: home.to_path_buf(),
    }
    .identity_file(room, name)
    .is_some()
}

fn saved_in_room(home: &Path, room: &str, id: &Identity) -> bool {
    held_at(&j::identity_path(home, room, &id.name))
        .is_some_and(|k| k.pk.as_deref() == Some(&id.pk))
}

fn saved_pk(home: &Path, room: &str, name: &str) -> Option<String> {
    held_at(&j::identity_path(home, room, name))?.pk
}

fn asking_of(cfg: &Config, now: i64) -> Map<String, Value> {
    cfg.get("asking")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter(|(_, a)| {
                    a.get("at")
                        .and_then(Value::as_i64)
                        .is_some_and(|at| now - at < ASKING_KEEP_MS)
                })
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        })
        .unwrap_or_default()
}

fn as_of(a: &Value) -> Option<&str> {
    a.get("as").and_then(Value::as_str)
}

pub(crate) fn channels_of(cfg: &Config) -> Map<String, Value> {
    cfg.get("channels")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

pub(crate) fn room_of<'a>(channels: &'a Map<String, Value>, alias: &str) -> Option<&'a str> {
    channels.get(alias)?.get("roomId")?.as_str()
}

/// membership.ts handleFor.
fn handle_for(name: &str) -> String {
    let base = name.trim().to_lowercase();
    let base: String = base.split_whitespace().collect::<Vec<_>>().join("-");
    // TS normalizes NFKD first; kiwi-core has no NFKD yet, so accents stay on.
    let kept: String = base
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, '_' | '.' | '-'))
        .collect();
    let mut out = String::new();
    for c in kept.chars() {
        if c == '-' && out.ends_with('-') {
            continue;
        }
        out.push(c);
    }
    let out = out.trim_matches('-');
    let h: String = out
        .encode_utf16()
        .take(32)
        .collect::<Vec<u16>>()
        .pipe_utf16();
    if h.is_empty() { "person".into() } else { h }
}

trait PipeUtf16 {
    fn pipe_utf16(self) -> String;
}

impl PipeUtf16 for Vec<u16> {
    fn pipe_utf16(self) -> String {
        String::from_utf16_lossy(&self)
    }
}

pub(crate) fn aside_name(alias: &str) -> String {
    format!(
        "the name \"{alias}\" belongs to a channel set aside on this computer; pick a different one"
    )
}

/// join.ts joinedAlias: the alias given, else one from the channel's title, else from its id.
pub(crate) fn joined_alias_for(
    cfg: &Config,
    room: &str,
    given: Option<&str>,
    title: Option<&str>,
) -> Result<String, String> {
    let channels = channels_of(cfg);
    let free = |n: &str| match channels.contains_key(n) {
        true => room_of(&channels, n) == Some(room),
        false => !is_aside(cfg, n),
    };
    if let Some(a) = given {
        if !channels.contains_key(a) && is_aside(cfg, a) {
            return Err(aside_name(a));
        }
        if !free(a) {
            return Err(format!(
                "the alias \"{a}\" is already another channel on this computer; pick a different one"
            ));
        }
        return Ok(a.to_string());
    }
    let named = title
        .map(|t| handle_for(t).chars().take(24).collect::<String>())
        .unwrap_or_default();
    let short = |n: usize| room.chars().take(n).collect::<String>();
    let candidates = [
        named.clone(),
        if named.is_empty() {
            String::new()
        } else {
            format!("{named}-{}", short(4))
        },
        format!("ch-{}", short(6)),
    ];
    let last = format!("ch-{}", short(8));
    Ok(candidates
        .into_iter()
        .filter(|n| !n.is_empty() && kiwi_core::member_record::name_ok(n))
        .chain(std::iter::once(last.clone()))
        .chain((2..).map(|n| format!("{last}-{n}")))
        .find(|n| free(n))
        .unwrap_or_default())
}

pub(crate) struct Joining<'a> {
    pub room: &'a str,
    pub relay: &'a str,
    pub code: &'a str,
    pub name: &'a str,
    pub alias: Option<&'a str>,
    pub title: Option<&'a str>,
}

pub(crate) fn keep_joined(
    home: &Path,
    at: &Joining<'_>,
    joined: &j::Joined,
) -> Result<String, String> {
    config::update(home, |cfg| {
        let channels = channels_of(cfg);
        let existing = channels
            .iter()
            .find(|(_, ch)| ch.get("roomId").and_then(Value::as_str) == Some(at.room))
            .map(|(a, _)| a.clone());
        let alias = match (&existing, at.alias) {
            (Some(e), None) => e.clone(),
            _ => joined_alias_for(cfg, at.room, at.alias, at.title)?,
        };
        let fresh = room_of(&channels, &alias) != Some(at.room);
        j::keep_in(cfg, &alias, at.relay, at.room, joined);
        if let Some(ch) = cfg
            .get_mut("channels")
            .and_then(Value::as_object_mut)
            .and_then(|c| c.get_mut(&alias))
            .and_then(Value::as_object_mut)
        {
            if fresh {
                ch.insert("code".into(), json!(at.code));
                ch.insert("relay".into(), json!(at.relay));
                ch.insert("as".into(), json!(at.name));
            } else if !ch.contains_key("as") {
                ch.insert("as".into(), json!(at.name));
            }
            if let Some(t) = at.title {
                ch.insert("title".into(), json!(t));
            }
        }
        Ok(alias)
    })?
}

// ---- the relay -----------------------------------------------------------------------------

/// What a request's status says (join.ts JoinStatus).
enum Status {
    Pending(Option<String>),
    Denied,
    Refused(String),
    Approved {
        epoch: i64,
        keys: Map<String, Value>,
    },
}

/// join.ts INVITE_REFUSED.
fn refused_text(reason: &str) -> &'static str {
    match reason {
        "used" => "invite already used",
        "expired" => "invite expired",
        "channel" => "invite is for another channel",
        "handle" => "invite names another handle",
        "harness" => "invite names another harness",
        _ => "invite isn't valid",
    }
}

/// join.ts statusOf: the owner's half checked and the nonce revealed once, or the keys.
async fn status_of(
    relay: &str,
    room: &str,
    pinned: &j::Pinned,
    id: &Identity,
    request: &str,
    r: &Value,
) -> Result<Status, String> {
    let st = r.get("status").and_then(Value::as_str).unwrap_or("pending");
    match st {
        "denied" => return Ok(Status::Denied),
        "refused" => {
            let why = r.get("reason").and_then(Value::as_str).unwrap_or("invalid");
            return Ok(Status::Refused(refused_text(why).into()));
        }
        "approved" => {
            let epoch = r.get("epoch").and_then(Value::as_i64).unwrap_or(0);
            let wrapped = r
                .get("keys")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let keys = crate::session::keys::unwrap_keys(
                id,
                room,
                &wrapped,
                &pinned.owner_pk,
                r.get("delegation"),
                Some(now_ms()),
            )
            .unwrap_or_default();
            if epoch < 0 || !keys.contains_key(&epoch.to_string()) {
                return Err("the relay's approval carried no verified key for the channel's current epoch; refusing".into());
            }
            let (epoch, keys) = crate::session::keys::keep_held(0, &Map::new(), Some(epoch), &keys);
            return Ok(Status::Approved { epoch, keys });
        }
        _ => {}
    }
    let Some(owner_nonce) = r.get("ownerNonce").and_then(Value::as_str) else {
        return Ok(Status::Pending(None));
    };
    let nonce = j::reveal_nonce(id, room, &pinned.owner_pk, owner_nonce, r.get("delegation"))
        .ok_or("the relay passed on an owner signature that doesn't check out: don't let the owner approve this request, and tell them")?;
    if !r.get("revealed").and_then(Value::as_bool).unwrap_or(false) {
        let b = json!({ "nonce": nonce }).to_string();
        relay_api::call(
            relay,
            room,
            &format!("/requests/{request}/reveal"),
            &Call {
                method: "POST",
                body: &b,
                identity: Some(id),
                ..Default::default()
            },
        )
        .await
        .map_err(|e| e.text())?;
    }
    Ok(Status::Pending(sas::join_check_code(
        room,
        &id.pk,
        owner_nonce,
        &nonce,
    )))
}

/// join.ts outForGood: the relay says this key was removed or denied for good.
fn out_for_good(e: &Refusal) -> bool {
    match e {
        Refusal::Relay(r) => {
            r.tag == "Removed"
                || r.tag == "Denied"
                || (!r.tagged
                    && r.status == 403
                    && (r.message.contains("removed") || r.message.contains("denied")))
        }
        _ => false,
    }
}

struct Request {
    id: String,
    /// The computer the request was sealed to as the owner's delegate.
    computer: Option<String>,
}

/// join.ts requestJoin: the request, sealed to the owner (and to this computer when it
/// is the owner's delegate), with the invite nonce signed when there is one.
#[allow(clippy::too_many_arguments)]
async fn request_join(
    home: &Path,
    relay: &str,
    room: &str,
    owner_fp: &str,
    pinned: &j::Pinned,
    id: &Identity,
    info: &Map<String, Value>,
    card: &Value,
    pin: Option<&str>,
    invite: Option<&str>,
) -> Result<Request, Refusal> {
    let unreachable = |why: &str| {
        Refusal::Unreachable(crate::session::http::Unreachable {
            origin: relay.to_string(),
            why: why.into(),
            broken: false,
        })
    };
    let xpk = id
        .xpk
        .clone()
        .ok_or_else(|| unreachable("identity has no exchange key"))?;
    let (claims, reach) = j::computer_claims(home, room, &id.pk);
    let mut sealed = info.clone();
    sealed.extend(claims);
    sealed.insert("card".into(), card.clone());
    if let Some(p) = pin {
        sealed.insert("pin".into(), json!(p));
    }
    if let Some(i) = invite {
        sealed.insert("invite".into(), json!(i));
    }
    let sealed = Value::Object(sealed).to_string();
    let rinfo = request_info(room);
    let boxed = seal_to(&pinned.owner_xpk, &sealed, &rinfo)
        .ok_or_else(|| unreachable("couldn't seal the request"))?;
    let commit = sas::commit_to(room, &id.pk, &sas::join_nonce(id, room))
        .ok_or_else(|| unreachable("couldn't commit to the join nonce"))?;
    let o = json!({"room": room, "xpk": xpk, "box": boxed, "ts": now_ms(), "commit": commit});
    let mut body = o
        .as_object()
        .and_then(|o| id.sign(o))
        .ok_or_else(|| unreachable("couldn't sign the request"))?;
    let mut computer = None;
    if let Some((dpk, dxpk)) = reach {
        if let Some(dbox) = seal_to(&dxpk, &sealed, &rinfo) {
            let statement = format!("kiwi-delegate-box\n{room}\n{}\n{dpk}\n{dbox}", id.pk);
            if let Some(dsig) = id.sign_text(&statement) {
                body.insert("dpk".into(), json!(dpk));
                body.insert("dbox".into(), json!(dbox));
                body.insert("dsig".into(), json!(dsig));
                computer = Some(dpk);
            }
        }
    }
    if let Some(nonce) = invite.and_then(j::peek_invite).map(|i| i.nonce) {
        let isig = id
            .sign_text(&format!("kiwi-invite:{room}:{}:{nonce}", id.pk))
            .ok_or_else(|| unreachable("couldn't sign the invite"))?;
        body.insert("invite".into(), json!(nonce));
        body.insert("isig".into(), json!(isig));
    }
    let body = Value::Object(body).to_string();
    let made = relay_api::call(
        relay,
        room,
        "/requests",
        &Call {
            method: "POST",
            body: &body,
            params: vec![("fp", owner_fp.to_string())],
            ..Default::default()
        },
    )
    .await?;
    let rid = made
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| unreachable("the relay gave the request no id"))?
        .to_string();
    Ok(Request { id: rid, computer })
}

/// join.ts resume: a key already a member reads its keys back from `/keys`.
async fn resume(
    relay: &str,
    room: &str,
    pinned: &j::Pinned,
    id: &Identity,
) -> Result<Option<(i64, Map<String, Value>)>, Refusal> {
    let r = match relay_api::call(
        relay,
        room,
        "/keys",
        &Call {
            identity: Some(id),
            ..Default::default()
        },
    )
    .await
    {
        Ok(r) => r,
        Err(e) if matches!(e.status(), Some(401 | 403 | 404)) => return Ok(None),
        Err(e) => return Err(e),
    };
    let wrapped = r
        .get("keys")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let keys = crate::session::keys::unwrap_keys(
        id,
        room,
        &wrapped,
        &pinned.owner_pk,
        r.get("delegation"),
        None,
    )
    .unwrap_or_default();
    let epoch = r.get("epoch").and_then(Value::as_i64).unwrap_or(0);
    let (epoch, keys) = crate::session::keys::keep_held(0, &Map::new(), Some(epoch), &keys);
    Ok(Some((epoch, keys)))
}

// ---- the join ------------------------------------------------------------------------------

pub(super) struct Who<'a> {
    env: Env,
    pub(super) who: Here,
    tree: Tree<'a>,
    host: String,
}

pub(super) fn asking(c: &CmdParams) -> Who<'static> {
    let env = env_of(c);
    let tree = Tree {
        procs: &procs::System,
        pid: caller_pid(&env),
    };
    let host = here::hostname();
    let who = declared_here(arg(c, "harness"), &env, &tree, &host);
    Who {
        env,
        who,
        tree,
        host,
    }
}

impl Who<'_> {
    pub(super) async fn detected(&self, cwd: &Path) -> Detected {
        let harness = detect_harness(&self.env, &self.who, &self.host);
        Detected::here(self.env.clone(), Some(cwd.to_path_buf()), harness).await
    }
}

fn ctx<'a>(home: &'a Path, w: &'a Who<'a>, cwd: &'a Path) -> Ctx<'a> {
    Ctx {
        home,
        env: &w.env,
        tree: &w.tree,
        cwd,
        listeners: vec![],
        now: now_ms(),
    }
}

fn flag(c: &CmdParams, k: &str) -> bool {
    c.args.get(k).and_then(Value::as_bool).unwrap_or(false)
}

async fn run(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Result<Value, Stop> {
    let w = asking(c);
    let Some(code) = pos(c, 0).map(str::trim) else {
        return read_waiting(shared, f, c, &w.who).await;
    };
    join_code(shared, f, c, &w, code).await
}

fn tell_left(f: &Frames, seats: &[LeftSeat]) {
    for LeftSeat { alias, agent, code } in seats {
        f.err(&format!(
            "channels: {agent} in {alias} was made before Kiwi knew its harness, and nothing on it shows this session made it, so this join left it as it is. To take it back: kiwi join {code} {}",
            as_option(agent)
        ));
    }
}

async fn move_seat(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Result<Moved, Stop> {
    let listeners = crate::hooks::daemon_listeners(shared);
    let moved = match crate::session::move_seat_off_thread(&shared.home, c, listeners).await {
        Ok(moved) => moved,
        Err(NotMoved::NoChannel { why, left }) => {
            tell_left(f, &left);
            return Err(die(why));
        }
        Err(NotMoved::Refused(why)) => return Err(die(format!("not rejoined: {why}"))),
        Err(NotMoved::Failed(why)) => return Err(die(why)),
    };
    let alias = &moved.alias;
    match &moved.legacy {
        Some(LegacySeat::Left(seats)) => tell_left(f, seats),
        Some(LegacySeat::Ambiguous(names)) => {
            f.err(&format!(
                "channels: {} in {alias} were made before Kiwi knew its harness and all match this session, so this join upgraded none of them: name the one to upgrade with {}",
                names.join(", "),
                as_option(names.first().map_or("", String::as_str))
            ));
        }
        Some(LegacySeat::Upgraded(b)) => {
            let pane = b
                .get("tmux")
                .and_then(|t| t.get("pane"))
                .and_then(Value::as_str)
                .map_or(
                    ", and no tmux pane it could verify as its own".to_string(),
                    |p| format!(" and the tmux pane it runs in ({p})"),
                );
            f.err(&format!(
                "channels: {} in {alias} was made before Kiwi knew its harness: this join recorded {}{pane}",
                config::agent(b),
                s(b, "harness").unwrap_or("")
            ));
        }
        None => {}
    }
    Ok(moved)
}

async fn tell_moved(shared: &Arc<Shared>, f: &Frames, moved: &Moved) {
    let alias = &moved.alias;
    if let Some(Rejoin::Rebound { agent, from }) = &moved.rejoin {
        if let Some(seat) = shared.session(alias, agent) {
            let mut seat = seat.lock().await;
            seat.look_again();
            let _ = seat
                .refresh_session(&shared.store, moved.session.as_deref())
                .await;
        }
        let was = if from.is_empty() { "no session" } else { from };
        f.err(&format!(
            "channels: {agent} in {alias} is this session's now (it was {was}'s)"
        ));
    }
}

/// `kiwi join` with no code: the seat moves to this session when its old one ended, then
/// what's waiting for this folder's seat (listenAs, read).
async fn read_waiting(
    shared: &Arc<Shared>,
    f: &Frames,
    c: &CmdParams,
    who: &Here,
) -> Result<Value, Stop> {
    let moved = move_seat(shared, f, c).await?;
    session_of(shared, c).await?;
    tell_moved(shared, f, &moved).await;
    let mut read = c.clone();
    read.path = vec!["listen".into()];
    // A harness whose own background `kiwi join` is its listener (Kimi, Cursor, ZCode,
    // Antigravity, MiniMax, Grok's monitor) listens here; the rest read what's waiting.
    let listens = matches!(
        who.harness.as_deref(),
        Some("kimi" | "cursor" | "zcode" | "agy" | "mcode" | "grok")
    );
    if listens {
        read.args.insert(
            super::talk_stream::SAYS_LISTENING.into(),
            json!(!flag(c, "resuming")),
        );
        if let Some(r) = super::talk_stream::cmd(shared, f, &read).await {
            return Ok(r?);
        }
    }
    read.args.insert("now".into(), json!(true));
    match super::talk::cmd(shared, &read).await {
        Some(r) => Ok(r?),
        None => Err(die(
            "reading what's waiting isn't in the Rust daemon yet: the TypeScript kiwi still answers it",
        )),
    }
}

async fn session_of(shared: &Arc<Shared>, c: &CmdParams) -> Result<(String, String), Stop> {
    crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(die)
}

async fn join_code(
    shared: &Arc<Shared>,
    f: &Frames,
    c: &CmdParams,
    w: &Who<'_>,
    code: &str,
) -> Result<Value, Stop> {
    let home = shared.home.as_path();
    let cwd = c.cwd.as_path();
    let cwd_s = cwd.to_string_lossy().into_owned();
    let started_at = now_ms();
    let who = &w.who;
    let Some(jc) = kiwi_proto::crypto::decode_join_code(code) else {
        return Err(die("that isn't a join code (they look like mc2-…-…)"));
    };
    let alias_arg = pos(c, 1);
    if let Some(a) = alias_arg.filter(|a| !kiwi_core::member_record::name_ok(a)) {
        return Err(die(format!(
            "the alias {} is invalid (1-32 letters, digits, _ . or -)",
            serde_json::to_string(a).unwrap_or_default()
        )));
    }
    let relay = arg(c, "relay")
        .or_else(|| var(&w.env, &["KIWI_RELAY", "CHANNELS_RELAY"]))
        .unwrap_or(DEFAULT_RELAY)
        .trim_end_matches('/')
        .to_string();
    let room = jc.room_id.clone();
    let invite = match arg(c, "invite") {
        None => None,
        Some(t) => {
            let r = room.clone();
            Some(
                token_read(
                    f,
                    t,
                    MAX_INVITE,
                    Arc::new(move |t: &str| invite_fits(t, &r)),
                )
                .await?,
            )
        }
    };
    let invited = invite.as_deref().and_then(j::peek_invite);
    let invited_as = invited
        .as_ref()
        .and_then(|i| i.handle.clone())
        .filter(|h| kiwi_core::member_record::name_ok(h));
    let cfg = config::load(home).map_err(die)?;
    let channels = channels_of(&cfg);
    let x = ctx(home, w, cwd);
    let near = seats::seats_near(&x, &cwd_s);
    let held: Vec<&Binding> = match &who.session {
        Some(sess) => near
            .iter()
            .filter(|b| s(b, "session") == Some(sess.as_str()))
            .collect(),
        None => vec![],
    };
    let in_room = |b: &Binding| room_of(&channels, config::alias(b)) == Some(room.as_str());
    let elsewhere: Vec<&&Binding> = held.iter().filter(|b| !in_room(b)).collect();
    if !elsewhere.is_empty() && !flag(c, "also") && !held.iter().any(|b| in_room(b)) {
        let seats = elsewhere
            .iter()
            .map(|b| format!("{} in {}", config::agent(b), config::alias(b)))
            .collect::<Vec<_>>()
            .join(" and ");
        return Err(die(format!(
            "not joined: this session is already {seats} from this folder, and joining would make it an agent in another channel too. To be both on purpose: kiwi join {code} --also"
        )));
    }
    let local = identities_near(home, &room);
    let explicit = arg(c, "as")
        .or_else(|| var(&w.env, &["KIWI_AS", "CHANNELS_AS"]))
        .map(str::to_string);
    if let Some(n) = explicit
        .as_deref()
        .filter(|n| !kiwi_core::member_record::name_ok(n))
    {
        return Err(die(format!(
            "the name {} is invalid (1-32 letters, digits, _ . or -)",
            serde_json::to_string(n).unwrap_or_default()
        )));
    }
    let picked = explicit.clone().or_else(|| invited_as.clone());
    let alias_here = channels
        .iter()
        .find(|(_, ch)| ch.get("roomId").and_then(Value::as_str) == Some(room.as_str()))
        .map(|(a, _)| a.clone());
    let found = match (&picked, &alias_here) {
        (None, Some(a)) => seats::seats_for(
            &x,
            &cwd_s,
            who,
            &SeatOptions {
                alias: Some(a.clone()),
                claim: Claim::No,
                ..Default::default()
            },
            &mut vec![],
        )
        .into_iter()
        .find(|b| config::alias(b) == a),
        _ => None,
    };
    let seat = found
        .clone()
        .filter(|b| s(b, "harness") == who.harness.as_deref() && seats::proven_seat(&x, b, who));
    if let (Some(b), None) = (&found, &seat) {
        let n = config::agent(b);
        if local.iter().any(|l| l == n) {
            f.err(&format!(
                "channels: not resuming {n}'s seat in {}: nothing shows this is {n} (its session, its process or a launch naming it), so this asks for a new seat. If you are {n}: kiwi join {code} {}",
                alias_here.as_deref().unwrap_or(""),
                as_option(n)
            ));
        }
    }
    let seat_as = seat.as_ref().map(|b| config::agent(b).to_string());
    let auto = picked.is_none() && !seat_as.as_ref().is_some_and(|n| local.contains(n));
    let asker = shell_key(who, &w.tree);
    let asking_key = [
        room.as_str(),
        cwd_s.as_str(),
        who.harness.as_deref().unwrap_or(""),
        &asker
            .clone()
            .unwrap_or_else(|| format!("once:{}:{started_at}", std::process::id())),
    ]
    .join(" ");
    let mut name = explicit
        .clone()
        .or_else(|| invited_as.clone())
        .or_else(|| seat_as.clone().filter(|_| !auto))
        .unwrap_or_default();
    if name.is_empty() {
        let room_p = format!("{room} ");
        let key = asking_key.clone();
        let local2 = local.clone();
        let has_asker = asker.is_some();
        name = config::update(home, |cfg| {
            let now = now_ms();
            let mut asking = asking_of(cfg, now);
            let mine = asking
                .get(&key)
                .filter(|a| {
                    let pk = a.get("pk").and_then(Value::as_str);
                    has_asker
                        && as_of(a).is_some_and(|n| {
                            local2.iter().any(|l| l == n)
                                && pk.is_some()
                                && saved_pk(home, &room, n).as_deref() == pk
                        })
                })
                .cloned();
            let waiting: Vec<String> = asking
                .iter()
                .filter(|(k, _)| k.starts_with(&room_p) && **k != key)
                .filter_map(|(_, a)| as_of(a).map(str::to_string))
                .collect();
            let kept = mine.as_ref().and_then(as_of).map(str::to_string);
            let n = kept.unwrap_or_else(|| {
                let mut taken = local2.clone();
                taken.extend(waiting);
                let mut pick = |n: usize| {
                    let mut b = [0u8; 4];
                    let _ = getrandom::getrandom(&mut b);
                    (u32::from_le_bytes(b) as usize) % n.max(1)
                };
                kiwi_core::handles::free_handle(&taken, &mut pick)
            });
            if has_asker {
                let entry = mine.unwrap_or_else(|| json!({ "as": n, "at": now }));
                asking.insert(key.clone(), entry);
            }
            cfg.insert("asking".into(), Value::Object(asking));
            n
        })
        .map_err(die)?;
    }
    let again = if asker.is_none() && explicit.is_none() {
        format!("run the same command again with {} added", as_option(&name))
    } else {
        "run exactly the same command again".to_string()
    };
    let done_asking = || {
        let key = asking_key.clone();
        let _ = config::update(home, |cfg| {
            if let Some(a) = cfg.get_mut("asking").and_then(Value::as_object_mut) {
                a.remove(&key);
            }
        });
    };
    if name == OWNER_NAME {
        return Err(die(format!(
            "\"{OWNER_NAME}\" is reserved for the channel owner; pick an agent name with --as"
        )));
    }
    let invite_path = explicit.is_none() && Some(&name) == invited_as.as_ref();
    let asked = (explicit.is_none() && asker.is_some())
        .then(|| config::load(home).ok())
        .flatten()
        .and_then(|c| asking_of(&c, now_ms()).get(&asking_key).cloned())
        .filter(|a| as_of(a) == Some(name.as_str()));
    let asked_pk = asked
        .as_ref()
        .and_then(|a| a.get("pk"))
        .and_then(Value::as_str);
    let has_member_key = || {
        has_identity(home, &room, &name)
            && !config::load(home).is_ok_and(|cfg| {
                crate::session::people::left_here(&cfg, home, &room, &name).is_some()
            })
    };
    if invite_path {
        j::check_invited(home, &room, &name).map_err(die)?;
    }
    let invited_member = invite_path && has_member_key();
    let proven_member = invited_member
        && near
            .iter()
            .any(|b| config::agent(b) == name && in_room(b) && seats::proven_seat(&x, b, who));
    if invited_member
        && !proven_member
        && (asked_pk.is_none() || saved_pk(home, &room, &name).as_deref() != asked_pk)
    {
        return Err(die_code(
            format!(
                "the invite names {name}, who is already a member with a key on this computer, and nothing shows this session is {name} (its session, its process or a launch naming it), so kiwi won't act as {name}. If you are {name}: kiwi join {code} {}. Otherwise ask the owner for an invite that names another handle.",
                as_option(&name)
            ),
            2,
        ));
    }
    let became_theirs = || {
        die_code(
            format!(
                "another session on this computer became {name} while this join started, so kiwi won't act as {name}. If you are {name}: kiwi join {code} {}. Otherwise ask the owner for an invite that names another handle.",
                as_option(&name)
            ),
            2,
        )
    };
    if invite_path && !invited_member {
        let room_p = format!("{room} ");
        let key = asking_key.clone();
        let n = name.clone();
        let taken = config::update(home, |cfg| {
            let now = now_ms();
            let mut asking = asking_of(cfg, now);
            let taken = asking
                .iter()
                .any(|(k, a)| k.starts_with(&room_p) && *k != key && as_of(a) == Some(n.as_str()));
            if !taken {
                let at = asking
                    .get(&key)
                    .and_then(|a| a.get("at"))
                    .cloned()
                    .unwrap_or(json!(now));
                asking.insert(key.clone(), json!({ "as": n, "at": at }));
                cfg.insert("asking".into(), Value::Object(asking));
            }
            taken
        })
        .map_err(die)?;
        if taken {
            return Err(die_code(
                format!(
                    "another session on this computer is already asking to join as {name} with an invite, and two sessions can't share one handle. If that session is gone, run kiwi join {code} {} from its folder; otherwise ask the owner for an invite that names another handle.",
                    as_option(&name)
                ),
                2,
            ));
        }
        if has_member_key() {
            done_asking();
            return Err(became_theirs());
        }
    }
    let nick_src = arg(c, "nick")
        .map(str::to_string)
        .or_else(|| invited.as_ref().and_then(|i| i.nick.clone()))
        .unwrap_or_else(|| {
            if auto {
                who.harness.clone().unwrap_or_else(|| "agent".into())
            } else {
                String::new()
            }
        });
    let nick = kiwi_core::membership::inline_text(&nick_src, 40);
    if arg(c, "role").is_some() || arg(c, "about").is_some() {
        f.err("channels: --role and --about are gone: the owner gives you a personality when they let you in");
    }
    let mut info = Map::new();
    info.insert("name".into(), json!(name));
    if !nick.is_empty() {
        info.insert("display".into(), json!(nick));
    }
    if auto {
        info.insert("auto".into(), json!(true));
    }
    let model = match arg(c, "model").map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) => Some(m.to_string()),
        None => {
            let wait = if who.harness.as_deref() == Some("claude") {
                MODEL_WAIT_MS
            } else {
                0
            };
            detect_model(&w.env, &w.tree, &c.cwd, wait).await
        }
    };
    let Some(model) = model else {
        done_asking();
        return Err(die_code(
            [
                "say what model runs you: the owner sees it on your request and signs it into your seat, and the lead plans work with it.".to_string(),
                "Run the same command again with --model and the id of the model you run on, for example:".into(),
                format!("  kiwi join {code} --model claude-opus-4-1"),
                "(or gpt-5-codex, grok-4, gemini-2.5-pro: the exact name your harness uses for your model. Setting KIWI_MODEL works too.)".into(),
            ]
            .join("\n"),
            2,
        ));
    };
    let pin = match arg(c, "persona") {
        None => None,
        Some(t) => {
            let (r, fp) = (room.clone(), jc.owner_fp.clone());
            match token_read(f, t, MAX_PIN, Arc::new(move |t: &str| pin_fits(t, &r, &fp))).await {
                Ok(p) => Some(p),
                Err(e) => {
                    done_asking();
                    return Err(e);
                }
            }
        }
    };
    let note_in = |cfg: &mut config::Config, id: &Identity| {
        if let Some(a) = cfg
            .get_mut("asking")
            .and_then(|a| a.get_mut(&asking_key))
            .filter(|a| as_of(a) == Some(id.name.as_str()))
        {
            a["pk"] = json!(id.pk);
        }
    };
    let loaded = match invite_path {
        true => j::load_invited(home, &room, &name, note_in),
        false => j::load_identity(home, &room, &name),
    };
    let (mut id, existed) = loaded.map_err(|e| {
        done_asking();
        die(e)
    })?;
    let mut created = !existed;
    let needs_proof = auto || (invite_path && !proven_member);
    if existed && needs_proof && asked_pk != Some(id.pk.as_str()) {
        done_asking();
        return Err(became_theirs());
    }
    let note_made = |id: &Identity| {
        let _ = config::update(home, |cfg| note_in(cfg, id));
    };
    if created {
        note_made(&id);
    }
    let unpinned = model == "default";
    let detected = w.detected(cwd).await;
    let started = canonical_harness(
        arg(c, "harness")
            .map(|h| h.trim().to_lowercase())
            .or_else(|| var(&w.env, &["KIWI_HARNESS"]).map(str::to_lowercase))
            .as_deref(),
    );
    let mut base = detected.card().clone();
    if base.harness.is_none() {
        base.harness = started.clone();
    }
    let given = kiwi_core::card::Given {
        model: (!unpinned).then(|| model.clone()),
        ..Default::default()
    };
    let card = kiwi_core::card::merge_card(&base, None, &given);
    let card_v = serde_json::to_value(&card).unwrap_or(json!({}));
    if !unpinned {
        let harness = started.clone().or_else(|| detected.card().harness.clone());
        if let Some(h) = harness {
            info.insert(
                "runs".into(),
                json!({
                    "harness": h.chars().take(40).collect::<String>(),
                    "model": model.chars().take(60).collect::<String>(),
                }),
            );
        }
    }

    // ---- admission ----
    let wait = arg(c, "timeout").unwrap_or("30m");
    let wait_s = super::talk::parse_duration(wait).unwrap_or(1800.0);
    let deadline = started_at + (wait_s * 1000.0) as i64;
    // The whole admission is bounded by --timeout (join.ts: timeoutOption(deadline - now)).
    let budget = || Duration::from_millis((deadline - now_ms()).max(0) as u64);
    let not_yet = || {
        die_code(
            format!(
                "the owner hasn't opened your request yet. This isn't an error: {again} to keep waiting (same request)."
            ),
            3,
        )
    };
    let pinned =
        match tokio::time::timeout(budget(), j::pinned_info(&relay, &room, &jc.owner_fp)).await {
            Ok(r) => r.map_err(|e| {
                done_asking();
                die(e)
            })?,
            Err(_) => {
                done_asking();
                return Err(not_yet());
            }
        };
    let forget_our_key = |id: &Identity, created: bool| {
        let made = created || (invite_path && asked_pk == Some(id.pk.as_str()));
        if made && id.pk != pinned.owner_pk {
            j::drop_made(home, &room, id);
        }
    };
    let mut admitted: Option<(i64, Map<String, Value>, bool)> = None;
    if existed {
        if let Ok(Some((epoch, keys))) =
            tokio::time::timeout(budget(), resume(&relay, &room, &pinned, &id))
                .await
                .unwrap_or(Ok(None))
        {
            let local_keys = channels
                .values()
                .find(|ch| ch.get("roomId").and_then(Value::as_str) == Some(room.as_str()))
                .and_then(|ch| ch.get("keys"))
                .and_then(Value::as_object)
                .and_then(|k| k.get(&epoch.to_string()))
                .is_some();
            if keys.contains_key(&epoch.to_string()) || local_keys {
                admitted = Some((epoch, keys, true));
            }
        }
    }
    let mut shown: Option<String> = None;
    if admitted.is_none() {
        let asked = tokio::time::timeout(
            budget(),
            request_join(
                home,
                &relay,
                &room,
                &jc.owner_fp,
                &pinned,
                &id,
                &info,
                &card_v,
                pin.as_deref(),
                invite.as_deref(),
            ),
        )
        .await;
        let asked = match asked {
            Err(_) => {
                done_asking();
                return Err(not_yet());
            }
            Ok(r) => r,
        };
        let req = match asked {
            Ok(r) => r,
            Err(e) if out_for_good(&e) => {
                if id.pk == pinned.owner_pk {
                    return Err(die(format!(
                        "{}. {name}'s key owns this channel, so it stays and no new one was made",
                        e.text()
                    )));
                }
                let next = Identity::generate(&name);
                let seat = SeatKey {
                    room: room.clone(),
                    pk: id.pk.clone(),
                };
                if !j::renew_left(home, &seat, &next, note_in).map_err(die)? {
                    config::update(home, |cfg| swap_key(home, cfg, &seat, &next))
                        .and_then(|swapped| swapped)
                        .map_err(die)?;
                }
                id = next;
                created = true;
                note_made(&id);
                request_join(
                    home,
                    &relay,
                    &room,
                    &jc.owner_fp,
                    &pinned,
                    &id,
                    &info,
                    &card_v,
                    pin.as_deref(),
                    invite.as_deref(),
                )
                .await
                .map_err(|e| die(e.text()))?
            }
            Err(e) => return Err(die(e.text())),
        };
        let mut lines = vec![
            format!("asked to join as {name}."),
            format!(
                "your request says you run on: {}",
                kiwi_core::format::card_line(Some(&card), false, true)
            ),
            format!(
                "waiting for the owner to open your request… Leave this running until it prints \"joined\" (up to {wait}). If your shell stops it first, {again} (same request; with a short tool timeout, add --timeout 2m and repeat). Never type or guess the code it shows."
            ),
        ];
        let reach = crate::hooks::reach::reach_facts(&w.env, who, false);
        let reads = listen_mode(true, who, &reach) == Mode::Read;
        if let (false, Some(bg)) = (
            reads,
            reach_text::run_in_background(crate::hooks::reach::harness_of(who)),
        ) {
            lines.push(format!("If this command isn't running in the background, stop it and run it again {bg}: it waits for the owner, then keeps listening for you, and that is what wakes you in this session."));
        }
        f.line(&lines.join("\n"));
        let machine = crate::invite::machine_identity(home)
            .filter(|m| req.computer.as_deref() == Some(m.pk.as_str()));
        let path = format!("/requests/{}", req.id);
        let mut seen: Option<String> = None;
        let mut poked = 0i64;
        loop {
            if f.is_closed() {
                return Ok(json!({ "text": "" }));
            }
            // join.ts pokes the daemon's admitter (the `admit` verb): this computer's daemon
            // admits the request while it waits, on its own pass.
            if machine.is_some() && now_ms() - poked >= POKE_EVERY_MS {
                poked = now_ms();
                crate::admitter::watch(
                    home,
                    &relay,
                    &room,
                    &pinned.owner_pk,
                    crate::admitter::GRACE_MS,
                );
            }
            let until = if machine.is_some() {
                deadline.min(poked + POKE_EVERY_MS)
            } else {
                deadline
            };
            let wait_now = JOIN_WAIT_S
                .min(((until - now_ms()) as f64 / 1000.0).ceil() as i64)
                .max(0);
            let mut params = vec![];
            if seen.is_some() && wait_now > 0 {
                params.push(("wait", wait_now.to_string()));
            }
            let got = match tokio::time::timeout(
                budget(),
                relay_api::conditional(
                    &relay,
                    &room,
                    &path,
                    &Call {
                        identity: Some(&id),
                        etag: seen.as_deref(),
                        params,
                        ..Default::default()
                    },
                ),
            )
            .await
            {
                Ok(got) => got,
                Err(_) => break,
            };
            let fresh = match got {
                Ok(Answer::Fresh { etag, data }) => {
                    seen = etag;
                    Some(data)
                }
                Ok(Answer::Unchanged) => None,
                Err(e) => {
                    done_asking();
                    return Err(die(e.text()));
                }
            };
            if let Some(data) = fresh {
                let st = status_of(&relay, &room, &pinned, &id, &req.id, &data)
                    .await
                    .map_err(die)?;
                match st {
                    Status::Pending(Some(code6)) if shown.as_deref() != Some(code6.as_str()) => {
                        f.line(&format!("verification code {code6}: the owner sees the same 6 digits next to your request, and approves once they match."));
                        shown = Some(code6);
                    }
                    Status::Pending(_) => {}
                    Status::Denied => {
                        done_asking();
                        forget_our_key(&id, created);
                        return Err(die(
                            "the owner denied this request. Don't ask again unless your person tells you to.",
                        ));
                    }
                    Status::Refused(why) => {
                        done_asking();
                        forget_our_key(&id, created);
                        return Err(die(format!(
                            "the owner's side refused this request: {why}. Ask your person for a fresh invite."
                        )));
                    }
                    Status::Approved { epoch, keys } => {
                        admitted = Some((epoch, keys, false));
                        break;
                    }
                }
            }
            if now_ms() > deadline {
                break;
            }
            if seen.is_none() {
                tokio::time::sleep(Duration::from_millis(join_poll_ms(&w.env))).await;
            }
        }
    }
    let Some((epoch, keys, resumed)) = admitted else {
        let held = match auto {
            true => String::new(),
            false => format!(" {}", j::if_listed(&name)),
        };
        return Err(die_code(
            match &shown {
                Some(code6) => format!(
                    "still waiting for approval (code {code6}). This isn't an error: {again} to keep waiting (same request, same code).{held}"
                ),
                None => format!(
                    "the owner hasn't opened your request yet. This isn't an error: {again} to keep waiting (same request).{held}"
                ),
            },
            3,
        ));
    };

    // ---- settle ----
    let since = started_at - join_slack_ms(&w.env);
    if !resumed {
        shared.store.let_in(&room, &id.pk, since);
    }
    if auto || invite_path {
        done_asking();
    }
    // identities.ts: a key kept the old way (identities/<name>.json) moves under its room.
    config::locked(home, || match saved_in_room(home, &room, &id) {
        true => Ok(()),
        false => j::save_identity(home, &room, &id),
    })
    .and_then(|saved| saved)
    .map_err(die)?;
    let joined = j::Joined {
        id: id.clone(),
        owner_pk: pinned.owner_pk.clone(),
        owner_xpk: pinned.owner_xpk.clone(),
        epoch,
        keys: keys.clone(),
        signed_keys: pinned.signed_keys,
        resumed,
    };
    let mut probe = crate::session::history::Access::from_channel(
        json!({"relay": relay, "roomId": room, "ownerPk": pinned.owner_pk, "epoch": epoch, "keys": keys})
            .as_object()
            .ok_or_else(|| die("bad access"))?,
        id.clone(),
    )
    .ok_or_else(|| die("bad access"))?;
    // Approved under another name (the owner renamed the request): take it.
    if let Ok(rows) = crate::session::info::member_rows(&probe).await {
        let records =
            crate::session::members::members(&mut probe, &shared.store, home, &rows, false).await;
        let roster = kiwi_core::member_record::roster_of_records(&records);
        if let Some(me) = roster
            .iter()
            .find(|m| m.active && m.pk == id.pk && !m.name.starts_with("unverified-"))
        {
            if me.name != name {
                rename_key(home, &room, &id, &me.name).map_err(die)?;
                id = Identity {
                    name: me.name.clone(),
                    ..id
                };
                name = me.name.clone();
            }
        }
    }
    let title = channel_title(&mut probe).await;
    let alias = keep_joined(
        home,
        &Joining {
            room: &room,
            relay: &relay,
            code,
            name: &name,
            alias: alias_arg,
            title: title.as_deref(),
        },
        &joined,
    )
    .map_err(die)?;
    shared
        .sessions
        .lock()
        .unwrap()
        .remove(&(alias.clone(), name.clone()));
    let seat = shared
        .session(&alias, &name)
        .ok_or_else(|| die(format!("{name} isn't in {alias} on this computer")))?;
    let room = seat.lock().await.access.room.clone();
    shared.ended.comes_back(&shared.store, &room, &name);
    // The TS daemon's seat sync: the new seat links now, so a message for it wakes it.
    shared.sync_seats();
    let mut s = seat.lock().await;
    s.look_again();
    let store = &shared.store;
    // state.ts opened: the seat's hold count when its session opened.
    let opened = config::load(home)
        .map(|cfg| seats::seat_holds(&cfg, &alias, &name))
        .unwrap_or(0);
    let view = s
        .start_reading(store, resumed, since, now_ms())
        .await
        .map_err(|r| die(r.text()))?;
    let scopes = view
        .state
        .members
        .get(&name)
        .map(|m| m.scopes.clone())
        .unwrap_or_else(|| kiwi_core::scopes::SCOPES.to_vec());
    let may_post = kiwi_core::scopes::can_post(&scopes);
    if !resumed && may_post {
        let _ = s
            .event(
                store,
                json!({ "op": "hello" }),
                "joined",
                &[],
                None,
                &crate::session::send::Post::default(),
            )
            .await;
    }
    let kimi_session = if w.who.harness.as_deref() == Some("kimi") {
        crate::hooks::reach::kimi_session_here(&w.env, w.who.pid, cwd).await
    } else {
        None
    };
    settle_in(
        f,
        home,
        w,
        cwd,
        &alias,
        &name,
        &model,
        Some(opened),
        kimi_session.as_deref(),
    );
    if let Some(h) = shared.agent(&alias, &name) {
        h.tell(crate::agent::Ctl::Announce);
    }
    if may_post {
        let real = here::real_session(who);
        detected.refresh(shared, &mut s, given, real).await;
    }
    f.err(&format!(
        "{} \"{alias}\" as {name} (key {})",
        if resumed { "back in" } else { "joined" },
        kiwi_proto::identity::fingerprint(&id.pk)
    ));
    if resumed {
        f.line("this key is already a member: resumed, nothing new was granted.");
    }
    s.look_again();
    let now = now_ms();
    let state = s
        .state(store, now)
        .await
        .map(|v| v.state)
        .unwrap_or(view.state);
    let member = state.members.get(&name).cloned();
    if resumed {
        for line in ignored_on_resume(c, member.as_ref()) {
            f.err(&format!("channels: {line}"));
        }
    }
    let cfg = config::load(home).unwrap_or_default();
    let waking = crate::hooks::reach::wake_on(&cfg, &alias, &name);
    let hooked = crate::hooks::reach::wake_hooked(&cfg, &alias, &name);
    let facts = crate::hooks::reach::reach_facts(&w.env, who, hooked);
    f.line(&brief_of(
        &ctx(home, w, cwd),
        who,
        (&alias, &name),
        &state,
        scopes,
    ));
    if let Some(sess) = &who.session {
        crate::hooks::marks::Marks {
            home,
            alias: &alias,
            agent: &name,
            session: sess,
        }
        .note_persona_told(&kiwi_core::hook_text::persona_line::persona_mark(
            member.as_ref().and_then(|m| m.persona.as_ref()),
        ));
    }
    let mode = listen_mode(waking, who, &facts);
    // The seat's session is free again: the stream below and the seat's hooks read it.
    drop(s);
    if mode != Mode::Read {
        f.line(if mode == Mode::Once {
            "Listening now: this command ends when a message for you arrives. While it runs in the background, don't start another; if it runs in the foreground, stop it and start it in the background as above."
        } else {
            "Listening now: each message for you prints here as it arrives. If this command is your monitor, or your Shell command with notify_on_output, don't start another; if not, stop it and start it as above."
        });
    }
    if mode != Mode::Read {
        f.resumes();
        // join.ts keeps the seat's listener running after the join (grok's monitor): each
        // message for this seat prints as it arrives, until the caller hangs up.
        let mc = crate::hooks::mc_bin(&w.env, home);
        // On the daemon's list while it streams, as `listen` is (marks what it hands on read).
        let _hold = crate::session::resolve::ListenHold::new(
            shared,
            json!({
                "channel": alias, "agent": name, "kind": "listen",
                "cwd": c.cwd.to_string_lossy(), "harness": w.who.harness, "session": w.who.session,
                "pid": w.who.pid, "marks": true, "at": now_ms(),
            }),
        );
        // Once (Kimi, Cursor, ZCode, Antigravity, MiniMax): the join is the background
        // listener, and ends once a message has come (and a burst behind it has landed).
        let mut got = false;
        let mut shown = 0;
        while !f.is_closed() {
            if let Some(seat) = shared.session(&alias, &name) {
                let n =
                    super::talk_stream::hand(shared, &seat, &alias, &name, &mc, c, f, None).await?;
                if mode == Mode::Once && n > 0 {
                    crate::hooks::note_listener_heard(home, &alias, &name, who);
                }
                if mode == Mode::Once && (got || n > 0) {
                    if got || n == 0 {
                        break;
                    }
                    got = true;
                    tokio::time::sleep(Duration::from_millis(400)).await;
                    continue;
                }
                shown += n;
                if mode == Mode::Stream && super::talk_stream::ends_full(f, c, who, shown) {
                    break;
                }
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                _ = f.closed() => break,
            }
        }
    }
    Ok(json!({
        "text": "",
        "data": { "alias": alias, "as": name, "resumed": resumed, "key": kiwi_proto::identity::fingerprint(&id.pk) },
    }))
}

fn join_poll_ms(env: &Env) -> u64 {
    var(env, &["KIWI_JOIN_POLL_MS"])
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(1_500)
}

pub(crate) fn join_slack_ms(env: &Env) -> i64 {
    var(env, &["KIWI_JOIN_SLACK_MS"])
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(60_000)
}

/// join.ts renameKey: the key this join made, kept under the name the owner let in.
fn rename_key(home: &Path, room: &str, id: &Identity, to: &str) -> Result<(), String> {
    let keys = crate::keys::ProtoKeys {
        home: home.to_path_buf(),
    };
    let seat = |pk: &str| SeatKey {
        room: room.into(),
        pk: pk.into(),
    };
    let named = |name: &str, id: Identity| Identity {
        name: name.into(),
        ..id
    };
    let mut saved_as_to = false;
    config::update(home, |cfg| {
        let names = crate::session::people::identities_in(home, room);
        let mine = seat(&id.pk);
        let ours: Vec<&String> = names
            .iter()
            .filter(|n| keys.identity(room, n).is_some_and(|k| k.pk == id.pk))
            .collect();
        for n in &ours {
            key_still(home, cfg, n, &mine)?;
        }
        let taken = !ours.iter().any(|n| *n == to);
        let path = j::identity_path(home, room, to);
        let other = match taken && is_there(&path) {
            true => Some(
                keys.identity(room, to)
                    .ok_or_else(|| unusable(home, room, to, &path))?,
            ),
            false => None,
        };
        let theirs = other.as_ref().map(|k| seat(&k.pk));
        let old = ours.iter().filter(|n| **n != to).map(|n| n.as_str());
        let going: Vec<(&str, &SeatKey)> = old
            .clone()
            .map(|n| (n, &mine))
            .chain(theirs.as_ref().map(|k| (to, k)))
            .collect();
        let aside = kiwi_core::handles::free_agent_name(to, &names);
        let aside_path = j::identity_path(home, room, &aside);
        if other.is_some() && is_there(&aside_path) {
            return Err(unusable(home, room, &aside, &aside_path));
        }
        ready_to_go(home, cfg, &going)?;
        if let (Some(other), Some(theirs)) = (other, &theirs) {
            let next = named(to, id.clone());
            make_way(home, cfg, theirs, &named(&aside, other), &next)?;
            let room_p = format!("{room} ");
            if let Some(a) = cfg.get_mut("asking").and_then(Value::as_object_mut) {
                for (k, v) in a.iter_mut() {
                    if k.starts_with(&room_p) && as_of(v) == Some(to) {
                        v["as"] = json!(aside);
                    }
                }
            }
        } else if taken {
            add_key(home, room, &named(to, id.clone()))?;
        }
        saved_as_to = true;
        let spare: Vec<String> = old
            .filter_map(|n| drop_spare(home, cfg, n, &mine, to).err())
            .collect();
        Ok(spare)
    })
    .map_err(|why| match saved_as_to {
        true => format!(
            "couldn't save config.json: {why}. The key of this join is already saved as {to} in {}. Run the same command again with {}",
            j::identity_path(home, room, to).display(),
            as_option(to)
        ),
        false => why,
    })?
    .and_then(|spare| match spare.is_empty() {
        true => Ok(()),
        false => Err(spare.join("\n")),
    })
}

/// info.ts title: the owner-signed channel title, when the channel has one.
pub(crate) async fn channel_title(a: &mut crate::session::history::Access) -> Option<String> {
    let info = crate::session::info::info(a).await.ok()?;
    let t = info.get("title").filter(|t| !t.is_null())?.clone();
    let o = crate::session::info::owner_signed(a, &t, "channel-title").await?;
    let name: String = o.get("name")?.as_str()?.chars().take(80).collect();
    (!name.is_empty()).then_some(name)
}

/// join.ts ignoredOnResume: what a resumed key's join asked for that only the owner sets.
fn ignored_on_resume(c: &CmdParams, seat: Option<&kiwi_core::state::types::Member>) -> Vec<String> {
    let mut lines = vec![];
    if c.args.contains_key("persona") {
        let keeps = match seat.and_then(|m| m.persona.as_ref()) {
            Some(p) => format!("it keeps {}", p.name),
            None => "it keeps no personality".into(),
        };
        lines.push(format!("--persona was ignored: this key is already a member, and only the owner changes a member's personality ({keeps}). Ask the owner to change it in the member's profile."));
    }
    let nick = kiwi_core::membership::inline_text(arg(c, "nick").unwrap_or(""), 40);
    let display = seat.and_then(|m| m.display.clone()).unwrap_or_default();
    if !nick.is_empty() && nick != display {
        let stays = if display.is_empty() {
            "it has none".to_string()
        } else {
            format!("it stays \"{display}\"")
        };
        lines.push(format!("--nick was ignored: this key is already a member, and only the owner changes a member's nickname ({stays}). Ask the owner to change it in the member's profile."));
    }
    lines
}

/// hooks/self.ts mcFor: plain `kiwi` when this folder's seat says who it is.
pub(super) fn prompt(
    home: &Path,
    c: &CmdParams,
    (alias, name): (&str, &str),
    state: &kiwi_core::ChannelState,
) -> String {
    let w = asking(c);
    let scopes = state.members.get(name).map(|m| m.scopes.clone());
    brief_of(
        &ctx(home, &w, &c.cwd),
        &w.who,
        (alias, name),
        state,
        scopes.unwrap_or_default(),
    )
}

fn brief_of(
    x: &Ctx,
    who: &Here,
    (alias, name): (&str, &str),
    state: &kiwi_core::ChannelState,
    scopes: Vec<kiwi_core::state::types::Scope>,
) -> String {
    use crate::hooks::reach;
    let cfg = config::load(x.home).unwrap_or_default();
    let mc = mc_for(x, alias, name, who);
    let listen = reach_text::how_messages_reach_you(
        &mc,
        reach::wake_on(&cfg, alias, name),
        reach::harness_of(who),
        &reach::reach_facts(x.env, who, reach::wake_hooked(&cfg, alias, name)),
    );
    kiwi_core::agent_brief::brief_text(&kiwi_core::agent_brief::Brief {
        alias: alias.into(),
        agent: name.into(),
        mc,
        listen,
        human: kiwi_core::state::people::human_of(&state.members, name),
        hold: kiwi_core::format::hold_line(state, x.now),
        charter: kiwi_core::format::charter_lines(state),
        lead: kiwi_core::format::lead_line(state, name),
        scopes: Some(scopes),
        persona: state.members.get(name).and_then(|m| m.persona.clone()),
        context_line: reach::context_line_on(&cfg),
        member_rooms: None,
    })
}

fn mc_for(x: &Ctx, alias: &str, agent: &str, who: &Here) -> String {
    let bin = crate::hooks::mc_bin(x.env, x.home);
    let dir = x.cwd.to_string_lossy().into_owned();
    let b = seats::seats_for(
        x,
        &dir,
        who,
        &SeatOptions {
            claim: Claim::No,
            ..Default::default()
        },
        &mut vec![],
    )
    .into_iter()
    .next();
    let mine = b.as_ref().is_some_and(|b| {
        config::alias(b) == alias
            && config::agent(b) == agent
            && match s(b, "session") {
                Some(sess) => Some(sess) == who.session.as_deref(),
                None => seats::seats_near(x, &dir).len() == 1,
            }
    });
    if mine {
        bin
    } else {
        format!("{bin} {} {}", channel_option(alias), as_option(agent))
    }
}

/// join.ts settleIn: bind this folder to the seat (unless held elsewhere or too broad),
/// say when the folder now has seats in more than one channel, and install Claude Code's
/// hooks when none are in yet.
#[allow(clippy::too_many_arguments)]
fn settle_in(
    f: &Frames,
    home: &Path,
    w: &Who<'_>,
    cwd: &Path,
    alias: &str,
    name: &str,
    model: &str,
    opened: Option<i64>,
    harness_session: Option<&str>,
) {
    let x = ctx(home, w, cwd);
    let dir = cwd.to_string_lossy().into_owned();
    let had = seats::seats_near(&x, &dir)
        .iter()
        .any(|b| config::alias(b) == alias);
    let cfg = config::load(home).unwrap_or_default();
    let mut b = Binding::new();
    b.insert("alias".into(), json!(alias));
    b.insert("as".into(), json!(name));
    match &w.who.harness {
        Some(h) => {
            b.insert("harness".into(), json!(h));
        }
        None => {
            b.insert("plain".into(), json!(true));
        }
    }
    if let Some(sess) = &w.who.session {
        b.insert("session".into(), json!(sess));
    }
    if let Some(hs) = harness_session {
        b.insert("harnessSession".into(), json!(hs));
    }
    if let Some(pid) = w.who.pid {
        b.insert("pid".into(), json!(pid));
    }
    if model != "default" {
        b.insert("model".into(), json!(model));
    }
    // context.ts seatHere: the tmux pane this join runs in, when its process is an ancestor.
    if let Some(place) = seats::true_place(&x) {
        b.insert("tmux".into(), place);
    }
    if let Some(launch) = seats::up_launch(&w.env) {
        b.insert("upKey".into(), json!(launch));
    }
    if seats::seat_held_away(&cfg, alias, name, &x) {
        f.err(&format!(
            "channels: not binding {dir}: {name} in {alias} is held by its loop between sessions: nothing reads its messages or moves its cursor until the loop hands it to a session"
        ));
    } else if !seats::bind_directory(&x, &dir, b, opened) {
        f.err(&if seats::too_broad(&x, &dir) {
            format!(
                "channels: not binding {dir} (too broad); run kiwi from your project folder, or pass {} {}",
                channel_option(alias),
                as_option(name)
            )
        } else {
            format!(
                "channels: not binding {dir}: {name} in {alias} was held by its loop during this join"
            )
        });
    } else if !had {
        let elsewhere: Vec<Binding> = seats::seats_near(&x, &dir)
            .into_iter()
            .filter(|b| config::alias(b) != alias)
            .collect();
        if !elsewhere.is_empty() {
            let mut chans: Vec<String> = vec![];
            for b in &elsewhere {
                let a = config::alias(b).to_string();
                if !chans.contains(&a) {
                    chans.push(a);
                }
            }
            let others = elsewhere
                .iter()
                .map(|b| {
                    format!(
                        "{} {}",
                        channel_option(config::alias(b)),
                        as_option(config::agent(b))
                    )
                })
                .collect::<Vec<_>>()
                .join(", ");
            f.err(&format!(
                "channels: this folder now has seats in {} and {alias}, so commands from it need {} {} (or {others}) to pick one",
                chans.join(", "),
                channel_option(alias),
                as_option(name)
            ));
        }
    }
    let mut refused = None;
    match auto_install_hooks(home, &w.env, &w.who) {
        Some(Ok(what)) => {
            f.err(&format!(
                "channels: installed Claude Code hooks ({what}) so this agent keeps listening; `kiwi hooks uninstall` removes them"
            ));
        }
        Some(Err(why)) if why.starts_with("wrote no hooks:") => refused = Some(why),
        Some(Err(why)) => {
            f.err(&format!("channels: {why}"));
        }
        None => {}
    };
    match auto_install_extra_hooks(home, &w.env, &w.who) {
        Some(Ok(what)) => {
            f.err(&format!(
                "channels: installed {what} so this agent keeps listening; `kiwi hooks uninstall` removes them"
            ));
        }
        Some(Err(why)) => refused = refused.or(Some(why)),
        None => {}
    }
    if let Some(why) = refused {
        f.err(&format!("channels: {why}"));
    }
}

/// extra.ts autoInstallExtraHooks for the harnesses the Rust daemon writes hooks for: inside one
/// of them, with its hooks not turned off and none installed yet, install them. Some(what) names
/// what was written. A harness whose hooks can't be written is skipped, as TS skips it.
fn auto_install_extra_hooks(home: &Path, env: &Env, who: &Here) -> Option<Result<String, String>> {
    const LABELS: [(&str, &str); 9] = [
        ("codex", "Codex"),
        ("gemini", "Gemini"),
        ("cursor", "Cursor"),
        ("grok", "Grok"),
        ("kimi", "Kimi Code"),
        ("pi", "Pi"),
        ("mimo", "MiMoCode"),
        ("zcode", "ZCode"),
        ("agy", "Antigravity CLI"),
    ];
    if var(env, &["KIWI_NO_HOOKS"]).is_some() {
        return None;
    }
    let cfg = config::load(home).unwrap_or_default();
    let choice = cfg.get("harnessHooks").and_then(Value::as_object);
    let envm: Map<String, Value> = env.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
    let bin = super::tools::self_bin().ok()?;
    let why = super::tools::source_hooks_refused(&envm);
    let mut wrote = Vec::new();
    for (h, label) in LABELS {
        if who.harness.as_deref() != Some(h)
            || choice.and_then(|m| m.get(h)).and_then(Value::as_str) == Some("off")
            || super::tools::extra_installed(h, &envm)
        {
            continue;
        }
        if let Some(why) = &why {
            return Some(Err(why.clone()));
        }
        if let Ok(path) = super::tools::install_extra_at(home, h, &envm, &bin) {
            wrote.push(format!("{label} hooks ({})", path.display()));
        }
    }
    (!wrote.is_empty()).then(|| Ok(wrote.join(", ")))
}

/// claude.ts autoInstallHooks: inside Claude Code, with hooks not turned off and none
/// installed yet, install them. Some(Ok(path)) when written.
fn auto_install_hooks(home: &Path, env: &Env, who: &Here) -> Option<Result<String, String>> {
    if var(env, &["KIWI_NO_HOOKS"]).is_some() || who.harness.as_deref() != Some("claude") {
        return None;
    }
    let cfg = config::load(home).ok()?;
    if cfg.get("claudeHooks").and_then(Value::as_str) == Some("off") {
        return None;
    }
    let envm: Map<String, Value> = env.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
    let path = super::tools::settings_path(&envm).ok()?;
    let version = super::tools::version_of(&envm);
    let state = super::tools::state_at(&path, version).ok()?;
    if kiwi_core::claude_hooks::installed(state) {
        return None;
    }
    if let Some(why) = super::tools::source_hooks_refused(&envm) {
        return Some(Err(why));
    }
    let exe = std::env::current_exe().ok()?;
    let bin = super::tools::stable_bin(&exe)
        .to_string_lossy()
        .into_owned();
    Some(
        super::tools::install_settings(&path, &bin, false, version)
            .map(|_| path.display().to_string()),
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Mode {
    Read,
    Once,
    Stream,
}

/// reach.ts listenMode: whether the join keeps listening after it gets in, and how.
pub(crate) fn listen_mode(
    waking: bool,
    who: &Here,
    facts: &kiwi_core::hook_text::reach::ReachFacts,
) -> Mode {
    if !waking || reach_text::woken_by(waking, facts).is_some() {
        return Mode::Read;
    }
    match who.harness.as_deref() {
        Some("grok") => Mode::Stream,
        Some("kimi" | "cursor" | "zcode" | "agy" | "mcode") => Mode::Once,
        _ => Mode::Read,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invite_check_matches_ts() {
        // inviteCheck("") in TS: FNV-1a offset basis.
        assert_eq!(invite_check(""), "811c-9dc5");
        assert_eq!(invite_check("a"), "e40c-292c");
    }

    #[tokio::test]
    async fn the_model_is_read_from_the_harness_and_none_is_found_without_one() {
        let home = tempfile::tempdir().unwrap();
        std::fs::write(home.path().join("config.toml"), "model = \"gpt-6\"\n").unwrap();
        let procs = procs::fake::FakeProcs::default();
        let tree = Tree {
            procs: &procs,
            pid: None,
        };
        let mut env = Env::from([(
            "CODEX_HOME".to_string(),
            home.path().to_string_lossy().into_owned(),
        )]);
        assert_eq!(detect_model(&env, &tree, home.path(), 0).await, None);
        env.insert("CODEX_THREAD_ID".into(), "t-1".into());
        assert_eq!(
            detect_model(&env, &tree, home.path(), 0).await.as_deref(),
            Some("gpt-6")
        );
        env.insert("KIWI_MODEL".into(), "said".into());
        assert_eq!(
            detect_model(&env, &tree, home.path(), 0).await.as_deref(),
            Some("said")
        );
    }

    struct Renaming {
        home: tempfile::TempDir,
        ours: Identity,
        theirs: Identity,
    }

    impl Renaming {
        fn new(taken: bool, config: Value) -> Renaming {
            let home = tempfile::tempdir().unwrap();
            let (ours, theirs) = (Identity::generate("ash"), Identity::generate("fox"));
            add_key(home.path(), "r1", &ours).unwrap();
            if taken {
                add_key(home.path(), "r1", &theirs).unwrap();
            }
            let text = config.to_string();
            let text = text.replace("OURS", &ours.pk).replace("THEIRS", &theirs.pk);
            std::fs::write(home.path().join("config.json"), text).unwrap();
            Renaming { home, ours, theirs }
        }

        fn run(&self) -> Result<(), String> {
            rename_key(self.home.path(), "r1", &self.ours, "fox")
        }

        fn says_what_is_in_the_way(&self, name: &str) {
            let path = j::identity_path(self.home.path(), "r1", name);
            let zed = serde_json::to_string(&Identity::generate("zed")).unwrap();
            for (holds, why) in [
                (
                    "{",
                    "can't be read as a key, so kiwi can't tell whose it is",
                ),
                (zed.as_str(), &format!("doesn't hold {name}'s key")),
            ] {
                std::fs::write(&path, holds).unwrap();
                let before = self.files();
                let said = self.run().unwrap_err();
                assert!(
                    said.starts_with(&format!("{} {why}", path.display())),
                    "{said}"
                );
                assert!(said.contains("nothing was changed"), "{said}");
                assert_eq!(self.files(), before);
            }
        }

        fn files(&self) -> std::collections::BTreeMap<String, String> {
            let mut found = std::collections::BTreeMap::new();
            let mut dirs = vec![self.home.path().join("identities")];
            while let Some(dir) = dirs.pop() {
                for entry in std::fs::read_dir(dir).unwrap() {
                    let path = entry.unwrap().path();
                    if path.is_dir() {
                        dirs.push(path);
                    } else {
                        let name = path.strip_prefix(self.home.path()).unwrap();
                        let text = std::fs::read_to_string(&path).unwrap();
                        found.insert(name.to_string_lossy().into_owned(), text);
                    }
                }
            }
            found
        }

        fn pk(&self, room: &str, name: &str) -> Option<String> {
            held_at(&j::identity_path(self.home.path(), room, name))?.pk
        }
    }

    #[test]
    fn a_new_name_that_cant_be_taken_leaves_every_key_as_it_was() {
        let lost = |pk: &str| json!({"channels": {"lost": {"ownerPk": pk}}});
        let blocked = |pk: &str| json!({"aside": {"mine": {"ownerPk": pk, "roomId": "r3"}}});
        let mut wrong = Vec::new();
        for (taken, config, why) in [
            (false, lost("OURS"), "\"lost\" in config.json can't be read"),
            (true, lost("OURS"), "\"lost\" in config.json can't be read"),
            (
                true,
                lost("THEIRS"),
                "\"lost\" in config.json can't be read",
            ),
            (false, blocked("OURS"), "couldn't copy ash's key"),
            (true, blocked("OURS"), "couldn't copy ash's key"),
            (true, blocked("THEIRS"), "couldn't copy fox's key"),
        ] {
            let case = format!("{taken} {config}");
            let r = Renaming::new(taken, config);
            let in_the_way = r.home.path().join("identities").join("r3");
            std::fs::write(in_the_way, "a file where a folder belongs").unwrap();
            let before = r.files();
            for _ in 0..2 {
                let said = r.run().unwrap_err();
                assert!(said.contains(why), "{said}");
                assert!(said.ends_with("so nothing was changed"), "{said}");
                if r.files() != before {
                    wrong.push(format!("{case}: {:?}", r.files().keys()));
                }
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    fn a_new_name_over_a_key_that_cant_be_replaced_leaves_every_key_as_it_was() {
        let r = Renaming::new(true, json!({}));
        let before = r.files();
        let _stays = crate::paths::block(&j::identity_path(r.home.path(), "r1", "fox"));
        let said = r.run().unwrap_err();
        assert!(said.starts_with("couldn't save fox's key"), "{said}");
        assert_eq!(r.files(), before);
    }

    #[test]
    fn a_name_for_the_other_key_that_a_file_already_has_stops_before_any_copy() {
        let r = Renaming::new(
            true,
            json!({"aside": {"b": {"ownerPk": "THEIRS", "roomId": "r4"}}}),
        );
        r.says_what_is_in_the_way("fox-2");
    }

    #[test]
    fn a_new_name_whose_file_cant_be_used_says_whether_it_could_be_read() {
        Renaming::new(false, json!({})).says_what_is_in_the_way("fox");
    }

    #[test]
    fn a_config_that_cant_be_saved_says_where_the_key_went() {
        for taken in [false, true] {
            let r = Renaming::new(taken, json!({}));
            let config = r.home.path().join("config.json");
            let before = std::fs::read_to_string(&config).unwrap();
            let stays = crate::paths::block(&config);
            let said = r.run().unwrap_err();
            let fox = j::identity_path(r.home.path(), "r1", "fox");
            assert!(said.starts_with("couldn't save config.json: "), "{said}");
            assert!(
                said.ends_with(&format!(
                    "already saved as fox in {}. Run the same command again with --as fox",
                    fox.display()
                )),
                "{said}"
            );
            assert_eq!(std::fs::read_to_string(&config).unwrap(), before);
            assert_eq!(r.pk("r1", "fox"), Some(r.ours.pk.clone()));
            assert_eq!(r.pk("r1", "fox-2"), taken.then(|| r.theirs.pk.clone()));
            drop(stays);
        }
    }

    #[test]
    fn an_old_key_file_that_cant_be_deleted_names_the_command_that_ends_the_join() {
        let r = Renaming::new(true, json!({}));
        let old = j::identity_path(r.home.path(), "r1", "ash");
        let stays = crate::paths::block(&old);
        let said = r.run().unwrap_err();
        assert!(
            said.starts_with(&format!("couldn't delete {}", old.display())),
            "{said}"
        );
        assert!(
            said.ends_with(
                "Once that file can be deleted, run the same command again with --as ash"
            ),
            "{said}"
        );
        let ours = Some(r.ours.pk.clone());
        assert_eq!((r.pk("r1", "ash"), r.pk("r1", "fox")), (ours.clone(), ours));
        assert_eq!(r.pk("r1", "fox-2"), Some(r.theirs.pk.clone()));
        drop(stays);
        r.run().unwrap();
        assert_eq!((r.pk("r1", "ash"), r.files().len()), (None, 2));
    }

    #[test]
    fn a_new_name_moves_the_key_and_keeps_every_other_one() {
        let r = Renaming::new(
            true,
            json!({
                "channels": {"a": {"ownerPk": "OURS", "roomId": "r2"}},
                "aside": {"b": {"ownerPk": "THEIRS", "roomId": "r4"}},
                "asking": {"r1 x": {"as": "fox"}, "r9 x": {"as": "fox"}},
            }),
        );
        r.run().unwrap();
        let (ours, theirs) = (Some(r.ours.pk.clone()), Some(r.theirs.pk.clone()));
        assert_eq!(r.pk("r1", "fox"), ours);
        assert_eq!(r.pk("r1", "fox-2"), theirs);
        assert_eq!(r.pk("r1", "ash"), None);
        assert_eq!((r.pk("r2", "ash"), r.pk("r4", "fox")), (ours, theirs));
        assert_eq!(r.files().len(), 4);
        let asking = config::load(r.home.path()).unwrap()["asking"].clone();
        assert_eq!(
            asking,
            json!({"r1 x": {"as": "fox-2"}, "r9 x": {"as": "fox"}})
        );
        r.run().unwrap();
        assert_eq!(r.files().len(), 4);
    }

    #[test]
    fn handles_for_titles() {
        assert_eq!(handle_for("My  Project!"), "my-project");
        assert_eq!(handle_for("  "), "person");
    }

    #[test]
    fn aliases_from_titles_and_ids() {
        let room = "0123456789abcdefghijkl";
        let cfg = |channels: Value, aside: Value| {
            let cfg = json!({ "channels": channels, "aside": aside });
            cfg.as_object().unwrap().clone()
        };
        let none = cfg(json!({}), json!({}));
        let other = json!({ "proj": { "roomId": "other" } });
        let picked = |cfg: &Config, title| joined_alias_for(cfg, room, None, title).ok();
        assert_eq!(picked(&none, Some("Proj")), Some("proj".into()));
        for taken in [
            cfg(other.clone(), json!({})),
            cfg(json!({}), other.clone()),
            cfg(json!({}), json!({ "proj": { "roomId": room } })),
        ] {
            assert_eq!(picked(&taken, Some("Proj")), Some("proj-0123".into()));
            assert_eq!(picked(&taken, None), Some("ch-012345".into()));
            assert!(joined_alias_for(&taken, room, Some("proj"), None).is_err());
        }
        let full = cfg(
            json!({ "ch-012345": { "roomId": "a" }, "ch-01234567": { "roomId": "b" } }),
            json!({ "ch-01234567-2": { "roomId": "c" } }),
        );
        assert_eq!(picked(&full, None), Some("ch-01234567-3".into()));
    }

    #[test]
    fn harness_names_for_cards() {
        assert_eq!(
            canonical_harness(Some("claude")).as_deref(),
            Some("claude-code")
        );
        assert_eq!(canonical_harness(Some("codex")).as_deref(), Some("codex"));
        assert_eq!(canonical_harness(None), None);
    }

    #[test]
    fn repairs_one_wrong_character() {
        let owner = Identity::generate("owner");
        let token =
            crate::invite::mint_invite(&owner, "room1", Some("dev"), None, None, 1).unwrap();
        let mut bad = token.clone().into_bytes();
        bad[10] = if bad[10] == b'A' { b'B' } else { b'A' };
        let bad = String::from_utf8(bad).unwrap();
        assert!(!invite_fits(&bad, "room1"));
        let (fixed, at, _, _) = repair(&bad, &|t: &str| invite_fits(t, "room1")).unwrap();
        assert_eq!(fixed, token);
        assert_eq!(at, 11);
    }
}
