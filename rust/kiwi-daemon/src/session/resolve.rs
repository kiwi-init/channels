//! Which seat a command speaks for: port of `channelAlias`, `agentName` and the checks of
//! `session` in src/cli/context.ts, with the session's heard table (src/hooks/delivered.ts
//! noteHeard/heardFrom), so a reply to a message a session was shown picks the seat it was
//! shown to.

use crate::hooks::config::{self as cfgf, Binding, Config};
use crate::hooks::here::{self, Here};
use crate::hooks::marks::encode_uri_component;
use crate::hooks::procs::{self, Env, Tree};
use crate::hooks::seats::rejoin::{self, LeftSeat, LegacySeat, Rejoin};
use crate::hooks::seats::{self, Claim, Ctx, SeatOptions};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

const HEARD_KEEP: usize = 400;

/// What a command acts as (`session`) or only reads (`readSession`): a read claims only seats
/// this session already owns.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Use {
    Acts,
    Reads,
    Looks,
}

fn heard_file(home: &Path, session: &str) -> PathBuf {
    home.join("listen-hooks")
        .join(format!("{}.heard", encode_uri_component(session)))
}

fn read_heard(home: &Path, session: &str) -> Vec<(String, String, i64)> {
    let Ok(text) = std::fs::read_to_string(heard_file(home, session)) else {
        return vec![];
    };
    text.lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter_map(|v| {
            Some((
                v.get("alias")?.as_str()?.to_string(),
                v.get("as")?.as_str()?.to_string(),
                v.get("seq")?.as_i64()?,
            ))
        })
        .collect()
}

/// delivered.ts noteHeard: remember which seat this session was shown each message as.
pub fn note_heard(home: &Path, session: Option<&str>, alias: &str, agent: &str, seqs: &[i64]) {
    let Some(session) = session.filter(|s| !s.is_empty()) else {
        return;
    };
    if seqs.is_empty() {
        return;
    }
    let _writing = crate::hooks::prune::writing();
    let mut kept = read_heard(home, session);
    kept.extend(
        seqs.iter()
            .map(|q| (alias.to_string(), agent.to_string(), *q)),
    );
    let skip = kept.len().saturating_sub(HEARD_KEEP);
    let mut out = String::new();
    for (a, s, q) in &kept[skip..] {
        out.push_str(&serde_json::json!({"alias": a, "as": s, "seq": q}).to_string());
        out.push('\n');
    }
    let dir = home.join("listen-hooks");
    if std::fs::create_dir_all(&dir).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
        }
        let _ = crate::paths::write_note(&heard_file(home, session), out.as_bytes());
    }
}

/// delivered.ts heardFrom: the seats this session was shown message `seq` as.
pub fn heard_from(home: &Path, session: Option<&str>, seq: i64) -> Vec<(String, String)> {
    let Some(session) = session.filter(|s| !s.is_empty()) else {
        return vec![];
    };
    let mut out: Vec<(String, String)> = vec![];
    for (a, s, q) in read_heard(home, session) {
        if q == seq && !out.iter().any(|(x, y)| *x == a && *y == s) {
            out.push((a, s));
        }
    }
    out
}

fn word<'a>(m: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| m.get(*k).and_then(Value::as_str))
        .filter(|s| !s.is_empty())
}

pub(crate) fn named_channel<'a>(
    args: &'a Map<String, Value>,
    env: &'a Map<String, Value>,
) -> Option<&'a str> {
    word(args, &["channel", "c"]).or_else(|| word(env, &["CHANNELS_CHANNEL", "KIWI_CHANNEL"]))
}

fn env_var<'a>(env: &'a Env, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| env.get(*k).map(String::as_str))
        .filter(|s| !s.is_empty())
}

fn al(b: &Binding) -> &str {
    cfgf::alias(b)
}

fn ag(b: &Binding) -> &str {
    cfgf::agent(b)
}

fn room_of<'a>(cfg: &'a Config, alias: &str) -> Option<&'a str> {
    cfgf::channel(cfg, alias)
        .and_then(|c| c.get("roomId"))
        .and_then(Value::as_str)
}

fn owns_seat(b: &Binding, who: &Here, env: &Env) -> bool {
    who.session.is_none()
        || cfgf::s(b, "session") == who.session.as_deref()
        || seats::holds_seat(b, env)
}

fn listed(seats: &[Binding]) -> String {
    seats
        .iter()
        .map(|b| format!("{} in {}", ag(b), al(b)))
        .collect::<Vec<_>>()
        .join(", ")
}

fn not_yours(seats: &[Binding]) -> String {
    format!(
        "{} {} from this folder, and this session is none of them: pass --as NAME to act as one",
        listed(seats),
        if seats.len() > 1 { "work" } else { "works" }
    )
}

fn held_text(alias: &str, agent: &str) -> String {
    format!(
        "{agent} in {alias} is held by its loop between sessions: nothing reads its messages or moves its cursor until the loop hands it to a session"
    )
}

fn valid_name(n: &str) -> bool {
    let len = n.chars().count();
    (1..=32).contains(&len)
        && n.chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '.' || c == '-')
}

/// What a command was asked, for the lookup.
pub struct Ask<'a> {
    /// The command path (`["reply"]`, `["task", "add"]`, …).
    pub path: &'a [String],
    pub args: &'a Map<String, Value>,
    pub env: &'a Map<String, Value>,
    pub cwd: &'a Path,
    /// A message link's channel code (`show kiwi://join/CODE?m=N`).
    pub code: Option<&'a str>,
    pub usage: Use,
}

/// context.ts heardSeq: the message a reply, react or show answers, or `--re`.
fn heard_seq(a: &Ask) -> Option<i64> {
    let path: Vec<&str> = a.path.iter().map(String::as_str).collect();
    let answering = matches!(path.as_slice(), ["reply"] | ["react"] | ["msg", "show"]);
    let raw = if answering {
        a.args
            .get("_")
            .and_then(Value::as_array)
            .and_then(|v| v.first())
            .and_then(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
    } else {
        word(a.args, &["re"]).map(str::to_string)
    }?;
    let seq: i64 = raw.trim_start_matches('#').parse().ok()?;
    (seq >= 1).then_some(seq)
}

fn with_caller<T>(
    home: &Path,
    a: &Ask,
    listeners: Vec<seats::Listener>,
    look: impl FnOnce(&Ctx, &Here) -> T,
) -> T {
    let env: Env = a
        .env
        .iter()
        .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string())))
        .collect();
    let system = procs::System;
    let tree = Tree {
        procs: &system,
        pid: crate::cmds::join::caller_pid(&env),
    };
    let host = here::hostname();
    let who = match word(a.args, &["harness"])
        .map(|h| h.trim().to_lowercase())
        .as_deref()
    {
        Some("deepcode") => here::here_as(Some("deepcode"), &env, &tree, &host),
        Some("mcode" | "minimax-code") => here::here_as(Some("mcode"), &env, &tree, &host),
        _ => here::here(&env, &tree, &host),
    };
    let ctx = Ctx {
        home,
        env: &env,
        tree: &tree,
        cwd: a.cwd,
        listeners: crate::hooks::file_listeners(home, &system)
            .into_iter()
            .chain(listeners)
            .collect(),
        now: cfgf::now_ms(),
    };
    look(&ctx, &who)
}

pub struct Moved {
    pub alias: String,
    pub session: Option<String>,
    pub rejoin: Option<Rejoin>,
    pub legacy: Option<LegacySeat>,
}

pub enum NotMoved {
    NoChannel { why: String, left: Vec<LeftSeat> },
    Refused(String),
    Failed(String),
}

pub fn move_seat(home: &Path, a: &Ask, listeners: Vec<seats::Listener>) -> Result<Moved, NotMoved> {
    with_caller(home, a, listeners, |ctx, who| {
        let named = word(a.args, &["as"]).or_else(|| word(a.env, &["CHANNELS_AS", "KIWI_AS"]));
        let from = a.cwd.to_string_lossy();
        let alias = cfgf::load(home)
            .and_then(|cfg| channel_alias(ctx, &cfg, who, a))
            .map_err(|why| NotMoved::NoChannel {
                why,
                left: rejoin::legacy_rejoins(ctx, &from, who, named),
            })?;
        let rejoin = rejoin::rejoin_seat(ctx, &from, &alias, named, who);
        if let Some(Rejoin::Refused(why)) = rejoin {
            return Err(NotMoved::Refused(why));
        }
        let legacy = rejoin::upgrade_legacy_seat(ctx, &from, &alias, named, who)
            .map_err(NotMoved::Failed)?;
        Ok(Moved {
            alias,
            session: here::real_session(who).map(str::to_string),
            rejoin,
            legacy,
        })
    })
}

/// context.ts session(): the seat's channel alias and agent name, or the text to die with.
pub fn resolve(home: &Path, a: &Ask) -> Result<(String, String), String> {
    with_caller(home, a, vec![], |ctx, who| resolve_as(ctx, who, a))
}

fn resolve_as(ctx: &Ctx, who: &Here, a: &Ask) -> Result<(String, String), String> {
    let home = ctx.home;
    let cfg = cfgf::load(home)?;
    let alias = channel_alias(ctx, &cfg, who, a)?;
    let name = agent_name(ctx, &cfg, who, a, &alias)?;
    // `kiwi seat …` (seat.ts) names the seat with channelAlias and agentName alone: it is how a
    // loop holds, binds and releases one, so a held seat isn't refused here.
    let path: Vec<&str> = a.path.iter().map(String::as_str).collect();
    if matches!(path.as_slice(), ["seat", ..] | ["agent", "seat", ..]) {
        return Ok((alias, name));
    }
    if seats::seat_held_away(&cfg, &alias, &name, ctx) {
        return Err(held_text(&alias, &name));
    }
    if let Some(room) = room_of(&cfg, &alias) {
        if !crate::session::people::identities_in(home, room).contains(&name) {
            return Err(format!("{name} has no key in \"{alias}\" on this machine"));
        }
        if let Some(left) = crate::session::people::left_here(&cfg, home, room, &name) {
            return Err(left);
        }
    }
    Ok((alias, name))
}

fn claim(u: Use) -> Claim {
    match u {
        Use::Acts => Claim::Yes,
        Use::Reads => Claim::Own,
        Use::Looks => Claim::Look,
    }
}

fn answered(ctx: &Ctx, who: &Here, a: &Ask) -> Option<(String, String)> {
    let seq = heard_seq(a)?;
    let from = heard_from(ctx.home, who.session.as_deref(), seq);
    (from.len() == 1).then(|| from[0].clone())
}

fn channel_alias(ctx: &Ctx, cfg: &Config, who: &Here, a: &Ask) -> Result<String, String> {
    let channels = cfg
        .get("channels")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let all: Vec<String> = channels.keys().cloned().collect();
    let linked: Option<Vec<String>> = a.code.map(|code| {
        all.iter()
            .filter(|x| {
                channels
                    .get(*x)
                    .and_then(|c| c.get("code"))
                    .and_then(Value::as_str)
                    == Some(code)
            })
            .cloned()
            .collect()
    });
    if linked.as_ref().is_some_and(Vec::is_empty) {
        return Err("that link is to a channel this machine hasn't joined".into());
    }
    let explicit = named_channel(a.args, a.env)
        .map(str::to_string)
        .or_else(|| {
            linked
                .as_ref()
                .filter(|l| l.len() == 1)
                .map(|l| l[0].clone())
        });
    let elsewhere = |alias: &str| {
        linked
            .as_ref()
            .is_some_and(|l| !l.iter().any(|x| x == alias))
    };
    let away = |alias: &str| {
        let l = linked.clone().unwrap_or_default();
        format!(
            "that link is to a message in {}, not in {alias}: pass -c {}",
            l.join(" or "),
            l.first().cloned().unwrap_or_default()
        )
    };
    let named = word(a.args, &["as"])
        .or_else(|| word(a.env, &["CHANNELS_AS", "KIWI_AS"]))
        .map(str::to_string);
    let found: Vec<Binding> = if explicit.is_some() {
        vec![]
    } else {
        let opts = SeatOptions {
            claim: claim(a.usage),
            ..SeatOptions::default()
        };
        seats::seats_for(ctx, &a.cwd.to_string_lossy(), who, &opts, &mut vec![])
    };
    let ours: Vec<Binding> = if named.is_some() {
        found.clone()
    } else {
        found
            .iter()
            .filter(|b| owns_seat(b, who, ctx.env))
            .cloned()
            .collect()
    };
    let fits: Vec<Binding> = match &named {
        Some(n) if ours.len() > 1 => ours.iter().filter(|b| ag(b) == n).cloned().collect(),
        _ => ours.clone(),
    };
    let seat = fits.first();
    let others = fits.len() > 1;
    let heard = if explicit.is_some() {
        None
    } else {
        answered(ctx, who, a)
    };
    let told = heard
        .as_ref()
        .map(|h| h.0.clone())
        .filter(|h| channels.contains_key(h));
    if explicit.is_none()
        && let Some(seq) = heard_seq(a)
    {
        let mut heard_in: Vec<String> = vec![];
        for (h, _) in heard_from(ctx.home, who.session.as_deref(), seq) {
            if !heard_in.contains(&h) {
                heard_in.push(h);
            }
        }
        if heard_in.len() > 1 {
            return Err(format!(
                "this session saw #{seq} in more than one channel ({}): pass -c ALIAS to say which",
                heard_in.join(", ")
            ));
        }
    }
    if ours.is_empty() && !found.is_empty() && told.is_none() {
        return Err(not_yours(&found));
    }
    if others || (ours.len() > 1 && seat.is_none()) {
        if let Some(t) = told {
            return if elsewhere(&t) { Err(away(&t)) } else { Ok(t) };
        }
        return Err(format!(
            "this session is several agents here ({}); pass -c ALIAS --as NAME to say which",
            listed(&ours)
        ));
    }
    let from_seat = match (&told, seat) {
        (Some(t), Some(s)) if t != al(s) => Some(t.clone()),
        (_, Some(s)) => Some(al(s).to_string()),
        _ => None,
    };
    let alias = explicit
        .or(from_seat)
        .or_else(|| (all.len() == 1).then(|| all[0].clone()))
        .or(told);
    let Some(alias) = alias else {
        if all.is_empty() {
            return Err("no channel: join one first (kiwi join <code>)".into());
        }
        let near = seats::seats_near(ctx, &a.cwd.to_string_lossy());
        let mut chans: Vec<String> = vec![];
        for b in &near {
            if !chans.iter().any(|c| c == al(b)) {
                chans.push(al(b).to_string());
            }
        }
        if chans.len() > 1 {
            let (last, rest) = chans.split_last().unwrap();
            return Err(format!(
                "this folder has seats in {} and {last} ({}): pass -c ALIAS --as NAME to say which",
                rest.join(", "),
                listed(&near)
            ));
        }
        return Err(format!(
            "this directory isn't bound to a channel, and this machine is in several ({}); pass -c ALIAS --as NAME, or run kiwi from the directory you joined in",
            all.join(", ")
        ));
    };
    if !channels.contains_key(&alias) {
        return Err(format!("unknown channel \"{alias}\" (see: kiwi channels)"));
    }
    if elsewhere(&alias) {
        return Err(away(&alias));
    }
    Ok(alias)
}

fn agent_name(ctx: &Ctx, cfg: &Config, who: &Here, a: &Ask, alias: &str) -> Result<String, String> {
    let explicit = word(a.args, &["as"])
        .or_else(|| word(a.env, &["CHANNELS_AS", "KIWI_AS"]))
        .map(str::to_string);
    let room = room_of(cfg, alias).map(str::to_string);
    let mut raw = explicit.clone();
    if raw.is_none() {
        // context.ts compares roomIds as they are: two channels with none are the same room.
        let in_room = |b: &Binding| room_of(cfg, al(b)).map(str::to_string) == room;
        let opts = SeatOptions {
            room: room.clone(),
            claim: claim(a.usage),
            ..SeatOptions::default()
        };
        let ours = seats::seats_for(ctx, &a.cwd.to_string_lossy(), who, &opts, &mut vec![]);
        let in_room_seats: Vec<Binding> = ours.iter().filter(|b| in_room(b)).cloned().collect();
        let owned: Vec<Binding> = in_room_seats
            .iter()
            .filter(|b| owns_seat(b, who, ctx.env))
            .cloned()
            .collect();
        let heard_as = answered(ctx, who, a)
            .filter(|(h, _)| room.is_some() && room_of(cfg, h).map(str::to_string) == room)
            .map(|(_, s)| s);
        if who.session.is_some()
            && let Some(h) = &heard_as
            && !owned.iter().any(|b| ag(b) == h)
        {
            return Err(format!(
                "this session was shown that message as {h}, and it isn't {h} now: pass --as NAME to act as one"
            ));
        }
        let several = owned.len() > 1;
        if several && heard_as.is_none() {
            return Err(format!(
                "this session is several agents in this channel ({}); pass --as NAME to say which",
                owned.iter().map(ag).collect::<Vec<_>>().join(", ")
            ));
        }
        let held: Vec<Binding> = if ours.is_empty() {
            seats::seats_near(ctx, &a.cwd.to_string_lossy())
                .into_iter()
                .filter(|b| in_room(b))
                .collect()
        } else {
            vec![]
        };
        if several {
            raw = heard_as;
        } else if let Some(b) = owned.first() {
            raw = Some(ag(b).to_string());
        } else if !held.is_empty() && who.session.is_some() {
            if held
                .iter()
                .all(|b| seats::seat_held_away(cfg, al(b), ag(b), ctx))
            {
                return Err(held
                    .iter()
                    .map(|b| held_text(al(b), ag(b)))
                    .collect::<Vec<_>>()
                    .join("\n"));
            }
            return Err(format!(
                "{} {} from this folder in another session; to take part yourself, run kiwi join with the channel's code (or pass --as NAME)",
                held.iter().map(ag).collect::<Vec<_>>().join(", "),
                if held.len() > 1 { "work" } else { "works" }
            ));
        } else {
            let ch = cfgf::channel(cfg, alias);
            let skip = |n: &str| {
                ch.is_some_and(|c| {
                    c.get("owner").and_then(Value::as_str) == Some(n)
                        || c.get("person").and_then(Value::as_str) == Some(n)
                })
            };
            let mine: Vec<String> = room
                .as_deref()
                .map(|r| crate::session::people::members_in(cfg, ctx.home, r))
                .unwrap_or_default()
                .into_iter()
                .filter(|n| !skip(n))
                .collect();
            let away: Vec<Binding> = in_room_seats
                .iter()
                .filter(|b| !owns_seat(b, who, ctx.env))
                .cloned()
                .collect();
            if who.session.is_some() && (!away.is_empty() || !mine.is_empty()) {
                return Err(if away.is_empty() {
                    format!(
                        "this session is none of the agents on this machine in this channel ({}): pass --as NAME to act as one",
                        mine.join(", ")
                    )
                } else {
                    not_yours(&away)
                });
            }
            if mine.len() > 1 && heard_as.is_none() {
                return Err(format!(
                    "several agents on this machine are in this channel ({}); pass --as NAME",
                    mine.join(", ")
                ));
            }
            raw = if mine.len() > 1 {
                heard_as
            } else {
                mine.first().cloned().or_else(|| {
                    ch.and_then(|c| c.get("as"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
            };
        }
    }
    let raw = raw
        .or_else(|| env_var(ctx.env, &["USER", "USERNAME"]).map(str::to_string))
        .unwrap_or_else(|| "human".into());
    let name = match raw.trim() {
        "" => "human".to_string(),
        t => t.to_string(),
    };
    if !valid_name(&name) {
        return Err(format!(
            "agent name \"{name}\" is invalid (1-32 letters, digits, _ . or -); pass --as NAME"
        ));
    }
    Ok(name)
}

/// The harness session a command runs in (seats.ts `here().session`), from its env.
pub fn session_in(env: &Map<String, Value>) -> Option<String> {
    caller_in(env).session
}

pub fn agent_in(env: &Map<String, Value>) -> bool {
    seats::token_key(env).is_some() || caller_in(env).harness.is_some()
}

fn caller_in(env: &Map<String, Value>) -> Here {
    let env: Env = env
        .iter()
        .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string())))
        .collect();
    let system = procs::System;
    let tree = Tree {
        procs: &system,
        pid: crate::cmds::join::caller_pid(&env),
    };
    here::here(&env, &tree, &here::hostname())
}

/// seats.ts seatsFor(cwd, { claim: false }) for a command: the seats its folder serves for
/// its session, claiming none.
pub fn seats_here(home: &Path, env: &Map<String, Value>, cwd: &Path) -> Vec<Binding> {
    let env: Env = env
        .iter()
        .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string())))
        .collect();
    let system = procs::System;
    let tree = Tree {
        procs: &system,
        pid: crate::cmds::join::caller_pid(&env),
    };
    let who = here::here(&env, &tree, &here::hostname());
    let ctx = Ctx {
        home,
        env: &env,
        tree: &tree,
        cwd,
        listeners: crate::hooks::file_listeners(home, &system),
        now: cfgf::now_ms(),
    };
    let opts = SeatOptions {
        claim: Claim::No,
        ..SeatOptions::default()
    };
    seats::seats_for(&ctx, &cwd.to_string_lossy(), &who, &opts, &mut vec![])
}

/// self.ts mcFor: the command that speaks for this seat from the command's folder, with
/// `-c ALIAS --as NAME` unless the folder's own seat is this one.
pub fn mc_for(
    home: &Path,
    env: &Map<String, Value>,
    cwd: &Path,
    alias: &str,
    agent: &str,
) -> String {
    let e: Env = env
        .iter()
        .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string())))
        .collect();
    let mc = crate::hooks::mc_bin(&e, home);
    let here_seats = seats_here(home, env, cwd);
    let mine = here_seats.len() == 1 && al(&here_seats[0]) == alias && ag(&here_seats[0]) == agent;
    if mine {
        mc
    } else {
        format!(
            "{mc} {} {}",
            crate::hooks::channel_option(alias),
            crate::hooks::as_option(agent)
        )
    }
}

/// listen.ts nothingUnread: what an empty `listen --now` says on stderr.
pub fn nothing_unread(shared: &crate::Shared, mc: &str, alias: &str, agent: &str) -> String {
    let log = format!("`{mc} log -n 10`");
    let held = shared.held.lock().map(|h| h.clone()).unwrap_or_default();
    let running: Vec<&Value> = held
        .iter()
        .map(|(_, l)| l)
        .filter(|l| {
            l["kind"] == "listen"
                && l["marks"] == true
                && l["channel"] == alias
                && l["agent"] == agent
        })
        .collect();
    let Some(first) = running.iter().filter_map(|l| l["at"].as_i64()).min() else {
        return format!("nothing unread; {log} shows what was already delivered");
    };
    let which = if running.len() == 1 {
        format!("a Kiwi listener for {agent} is running")
    } else {
        format!("{} Kiwi listeners for {agent} are running", running.len())
    };
    let mut wheres: Vec<String> = vec![];
    for l in &running {
        if let Some(c) = l["cwd"].as_str().filter(|c| !c.is_empty())
            && !wheres.iter().any(|w| w == c)
        {
            wheres.push(c.to_string());
        }
    }
    let at = if wheres.is_empty() {
        String::new()
    } else {
        format!(", in {}", wheres.join(", "))
    };
    format!(
        "nothing unread: {which} (since {}{at}) and marks each message read as it hands it on, so those won't show as unread here; {log} shows the latest",
        kiwi_core::format::ago(first, cfgf::now_ms())
    )
}

/// A `listen` entry on the daemon's listener list while a listener runs (listeners.ts
/// holdListening): `marks` says whether it marks what it hands on as read.
pub struct ListenHold {
    shared: std::sync::Arc<crate::Shared>,
    id: u64,
}

static LISTEN_HOLDS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1 << 40);

impl ListenHold {
    pub fn new(shared: &std::sync::Arc<crate::Shared>, l: Value) -> ListenHold {
        // Ids from high up, so they never meet a connection's or a hook's.
        let id = u64::MAX / 2 - LISTEN_HOLDS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let seat = listening_seat(&l);
        shared.held.lock().unwrap().push((id, l));
        let hold = ListenHold {
            shared: shared.clone(),
            id,
        };
        tell_listening(shared, seat.as_slice());
        hold
    }
}

pub(crate) fn listening_seat(l: &Value) -> Option<(String, String)> {
    match l.get("kind").and_then(Value::as_str) {
        None | Some("session") => None,
        Some(_) => Some((
            l.get("channel")?.as_str()?.to_string(),
            l.get("agent")?.as_str()?.to_string(),
        )),
    }
}

pub(crate) fn tell_listening(shared: &crate::Shared, seats: &[(String, String)]) {
    for (c, a) in seats {
        let on = shared
            .held
            .lock()
            .map(|h| {
                h.iter()
                    .any(|(_, l)| listening_seat(l).is_some_and(|(lc, la)| lc == *c && la == *a))
            })
            .unwrap_or(false);
        let agent = match on {
            true => shared.seat_for(c, a),
            false => shared.seat_of(c, a),
        };
        if let Some(h) = agent {
            h.tell(crate::agent::Ctl::Listening(on));
        }
    }
}

impl Drop for ListenHold {
    fn drop(&mut self) {
        let mut seat = None;
        if let Ok(mut h) = self.shared.held.lock() {
            seat = h
                .iter()
                .find(|(c, _)| *c == self.id)
                .and_then(|(_, l)| listening_seat(l));
            h.retain(|(c, _)| *c != self.id);
        }
        tell_listening(&self.shared, seat.as_slice());
    }
}

#[cfg(test)]
mod listening_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn every_held_kind_but_a_session_counts_as_a_listener() {
        let seat = Some(("main".to_string(), "wren".to_string()));
        let entry = |kind: &str| json!({ "channel": "main", "agent": "wren", "kind": kind });
        assert_eq!(listening_seat(&entry("listen")), seat);
        assert_eq!(listening_seat(&entry("hook")), seat);
        assert_eq!(listening_seat(&entry("runner")), seat);
        assert_eq!(listening_seat(&entry("session")), None);
        assert_eq!(
            listening_seat(&json!({ "channel": "main", "agent": "wren" })),
            None
        );
    }
}
