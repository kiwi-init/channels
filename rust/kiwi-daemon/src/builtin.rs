//! The `cmd` paths the daemon answers itself: agents, schedules, leases, the daemon.
//! Anything else goes to the registered [`crate::Commands`] (kiwi-core's handlers).

use crate::agent::{self, AgentHandle, AgentSpec, SeatSpec};
use crate::seat_turns::Turn;
use crate::store::{AgentRow, now_ms};
use crate::worktree;
use crate::{Failure, Shared};
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

type Out = Result<Value, Failure>;

fn arg<'a>(c: &'a CmdParams, k: &str) -> Option<&'a str> {
    c.args
        .get(k)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn pos(c: &CmdParams, i: usize) -> Option<&str> {
    c.args
        .get("_")
        .and_then(Value::as_array)
        .and_then(|a| a.get(i))
        .and_then(Value::as_str)
}

fn fail(e: impl Into<String>) -> Failure {
    Failure {
        error: e.into(),
        fix: None,
        exit: None,
    }
}

fn done(text: String, data: Value) -> Out {
    Ok(json!({ "text": text, "data": data }))
}

fn in_channels(shared: &Shared) -> bool {
    crate::hooks::config::load(&shared.home)
        .ok()
        .and_then(|c| {
            c.get("channels")
                .and_then(Value::as_object)
                .map(|m| !m.is_empty())
        })
        .unwrap_or(false)
}

pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    Some(match path.as_slice() {
        ["agent"] => agents(shared),
        ["agent", "start"] => start(shared, c).await,
        ["agent", "spawn"] => crate::cmds::spawn::cmd(shared, c).await,
        ["agent", "loop"] => crate::loops::cmd(shared, c).await,
        ["agent", "fork"] => crate::cmds::spawn::fork(shared, c).await,
        ["agent", "end"] => end(shared, c).await,
        ["schedule"] => crate::cmds::work::schedule(shared, c).await,
        ["schedule", "add"] => schedule_add(shared, c),
        ["schedule", "drop"] => schedule_drop(shared, c),
        // A computer in a channel takes the channel's leases (kiwi lock); one in none keeps
        // the daemon's own local locks.
        ["lock"] | ["lock", "take"] if in_channels(shared) => {
            crate::cmds::leases::lock(shared, c).await
        }
        ["lock", "release"] if in_channels(shared) => crate::cmds::leases::unlock(shared, c).await,
        ["lock"] => locks(shared),
        ["lock", "take"] => lock_take(shared, c),
        ["lock", "release"] => lock_release(shared, c),
        ["daemon"] => Ok(status(shared)),
        ["daemon", "stop"] => {
            shared.stop();
            done("the daemon is stopping".into(), json!({ "stopping": true }))
        }
        ["daemon", "sweep"] => {
            let s = shared.sweep(0).await;
            done(
                format!(
                    "removed {} worktrees, kept {}",
                    s.removed.len(),
                    s.kept.len()
                ),
                json!(s),
            )
        }
        _ => return crate::cmds::cmd(shared, c).await,
    })
}

fn status(shared: &Shared) -> Value {
    let agents = shared.agents.lock().unwrap().len();
    let relays = shared.hub.relays();
    json!({
        "text": format!("kiwi daemon {} (rust), pid {}, {} agents, {} relays", crate::VERSION, std::process::id(), agents, relays.len()),
        "data": { "version": crate::VERSION, "pid": std::process::id(), "agents": agents, "relays": relays,
                  "store": shared.store.path, "rss_kb": crate::rss_kb() }
    })
}

fn agents(shared: &Shared) -> Out {
    let views: Vec<Value> = shared
        .agents
        .lock()
        .unwrap()
        .values()
        .map(|a| a.view())
        .collect();
    let text = if views.is_empty() {
        "no agents on this computer".to_string()
    } else {
        views
            .iter()
            .map(|v| {
                format!(
                    "{}  {}  {}  {}",
                    v["agent"].as_str().unwrap_or(""),
                    v["channel"].as_str().unwrap_or(""),
                    v["harness"].as_str().unwrap_or(""),
                    v["state"]["link"].as_str().unwrap_or("")
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    done(text, json!(views))
}

/// `kiwi agent start <agent> --channel C [--repo DIR] [--branch B] [--base REF] [--harness H]
/// [--relay URL --room ID] [--brief TEXT] [--session S] [--no-worktree]`
async fn start(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let agent = pos(c, 0)
        .or(arg(c, "agent"))
        .ok_or_else(|| fail("name the agent: kiwi agent start <name> --channel <channel>"))?
        .to_string();
    let channel = arg(c, "channel")
        .ok_or_else(|| fail("say which channel: --channel <channel>"))?
        .to_string();
    let no_tree = c
        .args
        .get("no-worktree")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let repo = arg(c, "repo")
        .map(PathBuf::from)
        .unwrap_or_else(|| c.cwd.clone());
    let spec = Launch {
        dir: repo,
        worktree: (!no_tree).then(|| Tree {
            branch: arg(c, "branch").map(str::to_owned),
            base: arg(c, "base").map(str::to_owned),
        }),
        harness: arg(c, "harness").map(str::to_owned),
        model: arg(c, "model").map(str::to_owned),
        effort: arg(c, "effort").map(str::to_owned),
        session: arg(c, "session").map(str::to_owned),
        relay: arg(c, "relay").map(str::to_owned),
        room: arg(c, "room").map(str::to_owned),
        brief: arg(c, "brief").map(str::to_owned),
        invite: arg(c, "invite").map(str::to_owned),
        nick: arg(c, "nick").map(str::to_owned),
        ..Launch::new(&channel, &agent)
    };
    let (h, row, turn) = launch_in_turn(shared, spec).await?;
    crate::cmds::run::started_again(shared, &channel, &agent, turn).await;
    done(
        format!("started {agent} in {channel} at {}", row.dir),
        h.view(),
    )
}

/// What [`launch`] starts: one agent hosted by this daemon.
#[derive(Clone, Debug, Default)]
pub struct Launch {
    pub channel: String,
    pub agent: String,
    /// The folder it works in, or the repository its worktree is cut from.
    pub dir: PathBuf,
    /// Cut a worktree from `dir`'s repository; `None` works in `dir` itself.
    pub worktree: Option<Tree>,
    /// Defaults to claude.
    pub harness: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub session: Option<String>,
    /// The seat's relay and room; both or neither.
    pub relay: Option<String>,
    pub room: Option<String>,
    pub brief: Option<String>,
    /// A signed invite (`kiwi run --invite`): the agent asks to join the channel with it
    /// before it starts, under a new key, and starts once the owner's side lets it in.
    pub invite: Option<String>,
    /// The name people see for it (`--nick`); sent with the join request.
    pub nick: Option<String>,
}

/// How long `launch` waits for the owner's side to let an invited agent in.
pub const JOIN_WAIT: std::time::Duration = std::time::Duration::from_secs(300);

/// Where a launched agent's worktree goes.
#[derive(Clone, Debug, Default)]
pub struct Tree {
    /// Defaults to `kiwi/<agent>`.
    pub branch: Option<String>,
    /// Defaults to the repository's HEAD.
    pub base: Option<String>,
}

impl Launch {
    pub fn new(channel: &str, agent: &str) -> Self {
        Launch {
            channel: channel.into(),
            agent: agent.into(),
            ..Default::default()
        }
    }
}

/// Start an agent from a spec, the way `kiwi agent start` does: cut its worktree when
/// asked, record it in kiwi.db (so it comes back after a restart), then host it.
/// Refuses an agent already running in that channel.
pub async fn launch(
    shared: &Arc<Shared>,
    spec: Launch,
) -> Result<(AgentHandle, AgentRow), Failure> {
    let (h, row, _) = launch_in_turn(shared, spec).await?;
    Ok((h, row))
}

async fn launch_in_turn(
    shared: &Arc<Shared>,
    spec: Launch,
) -> Result<(AgentHandle, AgentRow, Turn), Failure> {
    let (channel, agent) = (spec.channel.clone(), spec.agent.clone());
    if shared.agent(&channel, &agent).is_some() {
        return Err(Failure {
            error: format!("{agent} is already running in {channel}"),
            fix: Some(format!("kiwi agent end {agent} --channel {channel}")),
            exit: None,
        });
    }
    let turn = shared.turns.start(&channel, &agent);
    let launched = launch_as(shared, spec, turn).await;
    shared.turns.settled(&channel, &agent, turn);
    let (h, row) = launched?;
    Ok((h, row, turn))
}

async fn launch_as(
    shared: &Arc<Shared>,
    spec: Launch,
    turn: Turn,
) -> Result<(AgentHandle, AgentRow), Failure> {
    let Launch {
        channel,
        agent,
        dir,
        worktree: tree,
        harness,
        model,
        effort,
        session,
        relay,
        room,
        brief,
        invite,
        nick,
    } = spec;
    let (relay, room) = match invite {
        None => (relay, room),
        Some(token) => {
            let (r, m) = redeem(
                shared,
                &channel,
                &agent,
                relay.as_deref(),
                &token,
                nick.as_deref(),
                harness.as_deref(),
                model.as_deref(),
            )
            .await?;
            (Some(r), Some(m))
        }
    };
    let (dir, made) = match tree {
        None => (dir, None),
        Some(Tree { branch, base }) => {
            let root = crate::paths::agents_dir(&shared.home);
            let branch = branch.unwrap_or_else(|| format!("kiwi/{agent}"));
            let (ch, ag) = (channel.clone(), agent.clone());
            let made = tokio::task::spawn_blocking(move || {
                worktree::create(&dir, &root, &ch, &ag, &branch, base.as_deref())
            })
            .await
            .map_err(|e| fail(e.to_string()))?
            .map_err(|e| fail(format!("couldn't make {agent}'s worktree: {e}")))?;
            (made.clone(), Some(made))
        }
    };
    let row = AgentRow {
        channel,
        agent,
        dir: dir.to_string_lossy().into_owned(),
        harness: harness.unwrap_or_else(|| "claude".into()),
        model,
        effort,
        session,
        worktree: made.as_ref().map(|t| t.to_string_lossy().into_owned()),
        relay,
        room,
        brief,
        at: now_ms(),
    };
    let hosted = shared.turns.if_last(&row.channel, &row.agent, turn, || {
        shared
            .store
            .put_agent(&row)
            .map_err(|e| fail(e.to_string()))?;
        Ok(shared.host(&row))
    });
    let h = hosted.unwrap_or_else(|| {
        Err(fail(format!(
            "{} in {} didn't start: it was stopped or started again in the meantime",
            row.agent, row.channel
        )))
    })?;
    Ok((h, row))
}

/// Join `channel` as `agent` with an invite, keep the keys in config.json, and return the
/// seat's relay and room.
#[allow(clippy::too_many_arguments)]
async fn redeem(
    shared: &Arc<Shared>,
    channel: &str,
    agent: &str,
    relay: Option<&str>,
    token: &str,
    nick: Option<&str>,
    harness: Option<&str>,
    model: Option<&str>,
) -> Result<(String, String), Failure> {
    use crate::session::card::Detected;
    use crate::session::join;
    let invite = join::peek_invite(token)
        .ok_or_else(|| fail("that isn't an invite: ask for a fresh one"))?;
    if invite.handle.as_deref().is_some_and(|h| h != agent) {
        return Err(fail(format!(
            "the invite is for {}, not {agent}",
            invite.handle.as_deref().unwrap_or_default()
        )));
    }
    let cfg = crate::hooks::config::load(&shared.home).map_err(fail)?;
    let room_before = room_of_alias(&cfg, channel);
    if room_before.is_none() && crate::session::people::is_aside(&cfg, channel) {
        return Err(fail(crate::cmds::join::aside_name(channel)));
    }
    let ch = crate::hooks::config::channel(&cfg, channel)
        .filter(|c| c.get("roomId").and_then(Value::as_str) == Some(invite.room.as_str()));
    let s = |k: &str| ch.and_then(|c| c.get(k)).and_then(Value::as_str);
    let relay = relay
        .or(s("relay"))
        .ok_or_else(|| {
            fail(format!(
                "no channel {channel} on this computer for that invite"
            ))
        })?
        .to_string();
    let owner_fp = s("ownerPk")
        .and_then(crate::session::info::owner_fingerprint)
        .or_else(|| {
            s("code")
                .and_then(kiwi_proto::crypto::decode_join_code)
                .map(|j| j.owner_fp)
        })
        .ok_or_else(|| {
            fail(format!(
                "{channel} on this computer has no owner key or join code"
            ))
        })?;
    let env: crate::hooks::procs::Env = std::env::vars().collect();
    let harness = harness.unwrap_or("claude");
    let detected = Detected::here(env, None, Some(harness.to_string())).await;
    let given = kiwi_core::card::Given {
        model: model.map(str::to_string),
        ..Default::default()
    };
    let card = json!(kiwi_core::card::merge_card(detected.card(), None, &given));
    let runs = model.map(|m| json!({"harness": harness, "model": m}));
    let joined = join::join(
        &shared.home,
        join::Ask {
            relay: &relay,
            room: &invite.room,
            owner_fp: &owner_fp,
            name: agent,
            nick,
            invite: Some(token),
            runs,
            card,
            wait: JOIN_WAIT,
            store: Some(&shared.store),
            say: &|line| crate::log(format!("{agent} in {channel}: {line}")),
            made: &OnceLock::new(),
        },
    )
    .await
    .map_err(fail)?;
    let seat = joined.id.clone();
    let kept = {
        let (home, channel, relay, room, agent) = (
            shared.home.clone(),
            channel.to_string(),
            relay.clone(),
            invite.room.clone(),
            agent.to_string(),
        );
        crate::codex_queue::on_blocking_pool(move || {
            crate::hooks::config::update(&home, |cfg| {
                let now = room_of_alias(cfg, &channel);
                if now.is_none() && crate::session::people::is_aside(cfg, &channel) {
                    return Err(crate::cmds::join::aside_name(&channel));
                }
                if now.as_ref().is_some_and(|r| *r != room) && now != room_before {
                    return Err(format!(
                        "{channel} became another channel on this computer while {agent} joined; pick a different channel name"
                    ));
                }
                join::keep_in(cfg, &channel, &relay, &room, &joined);
                Ok(())
            })
        })
        .await
        .map_err(|e| fail(format!("couldn't keep the channel's keys ({e})")))?
    };
    kept.and_then(|k| k).map_err(fail)?;
    detected.follow(shared, channel, &seat, given);
    Ok((relay, invite.room))
}

fn room_of_alias(cfg: &crate::hooks::config::Config, alias: &str) -> Option<String> {
    crate::hooks::config::channel(cfg, alias)
        .and_then(|c| c.get("roomId"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// `kiwi agent end <agent> --channel C`: stop its task, then remove its worktree unless
/// it holds uncommitted work. The branch and commits stay in the repository.
async fn end(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    // `kiwi end NAME "why"`: the coordinator ends an agent it spawned (spawn.ts end).
    if pos(c, 1).is_some() {
        return crate::cmds::spawn::end_spawned(shared, c).await;
    }
    let agent = pos(c, 0)
        .or(arg(c, "agent"))
        .ok_or_else(|| fail("name the agent: kiwi agent end <name>"))?
        .to_string();
    let channel = match arg(c, "channel") {
        Some(ch) => ch.to_string(),
        None => {
            let all: Vec<String> = shared
                .agents
                .lock()
                .unwrap()
                .keys()
                .filter(|(_, a)| *a == agent)
                .map(|(c, _)| c.clone())
                .collect();
            match all.as_slice() {
                [one] => one.clone(),
                [] => return Err(fail(format!("no agent named {agent} runs here"))),
                _ => {
                    return Err(fail(format!(
                        "{agent} runs in {} channels: add --channel",
                        all.len()
                    )));
                }
            }
        }
    };
    let (mut ended, turn) = end_in_turn(shared, &channel, &agent).await?;
    if let Some(left) = crate::cmds::spawn::forget_or_say(shared, &channel, &agent).await {
        let text = ended["text"].as_str().unwrap_or_default();
        ended["text"] = json!(format!("{text}\n{left}"));
    }
    crate::cmds::run::note_end(shared, &channel, &agent, "no reason given", turn).await;
    Ok(ended)
}

/// End `agent` in `channel` as `kiwi agent end` does: stop its task, forget it in kiwi.db,
/// and remove its worktree unless it holds uncommitted work. The answer is the command's
/// `{text, data}` (`data.ended`, and `removed` or `kept` with `why`).
pub async fn end_agent(shared: &Arc<Shared>, channel: &str, agent: &str) -> Result<Value, Failure> {
    Ok(end_in_turn(shared, channel, agent).await?.0)
}

async fn end_in_turn(
    shared: &Arc<Shared>,
    channel: &str,
    agent: &str,
) -> Result<(Value, Turn), Failure> {
    let (turn, was_stopped) = crate::cmds::run::forget_for_good(shared, channel, agent);
    let ended = end_hosted(shared, channel, agent, was_stopped).await?;
    Ok((ended, turn))
}

async fn end_hosted(
    shared: &Arc<Shared>,
    channel: &str,
    agent: &str,
    was_stopped: bool,
) -> Result<Value, Failure> {
    let (channel, agent) = (channel.to_string(), agent.to_string());
    let h = shared
        .agents
        .lock()
        .unwrap()
        .remove(&(channel.clone(), agent.clone()));
    if let Some(h) = &h {
        h.tell(agent::Ctl::Stop);
    }
    let rows = shared.store.agents().map_err(|e| fail(e.to_string()))?;
    let row = rows
        .into_iter()
        .find(|r| r.channel == channel && r.agent == agent);
    if h.is_none() && row.is_none() && !was_stopped {
        return Err(fail(format!("no agent named {agent} in {channel}")));
    }
    let _ = shared.store.drop_agent(&channel, &agent);
    let Some(tree) = row.and_then(|r| r.worktree).map(PathBuf::from) else {
        return done(
            format!("ended {agent}"),
            json!({ "ended": agent, "worktree": null }),
        );
    };
    let root = crate::paths::agents_dir(&shared.home);
    let t = tree.clone();
    let live = shared.folders_in_use();
    let r = tokio::task::spawn_blocking(move || worktree::remove(&t, &root, &live))
        .await
        .map_err(|e| fail(e.to_string()))?;
    match r {
        worktree::Removal::Removed => {
            crate::log(format!("ended {agent} and removed {}", tree.display()));
            done(
                format!("ended {agent} and removed {}", tree.display()),
                json!({ "ended": agent, "removed": tree }),
            )
        }
        worktree::Removal::Kept(why) => {
            crate::log(format!("ended {agent} and kept {}: {why}", tree.display()));
            Ok(json!({
                "text": format!("ended {agent}; kept {} ({why})", tree.display()),
                "data": { "ended": agent, "kept": tree, "why": why }
            }))
        }
    }
}

pub(crate) fn schedules(shared: &Shared) -> Out {
    let rows = shared.store.schedules().map_err(|e| fail(e.to_string()))?;
    let text = if rows.is_empty() {
        "no schedules".into()
    } else {
        rows.iter()
            .map(|r| {
                format!(
                    "#{}  {} in {}  {}  next {}",
                    r.id, r.agent, r.channel, r.text, r.next_at
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    done(text, json!(rows))
}

/// `kiwi schedule add <text> --agent A --channel C (--every SECONDS | --in SECONDS | --at EPOCH_MS)`.
/// Calendar rules (cron, DST) come from kiwi-core; the daemon keeps the clock.
fn schedule_add(shared: &Shared, c: &CmdParams) -> Out {
    let text = pos(c, 0)
        .or(arg(c, "text"))
        .ok_or_else(|| fail("say what to do: kiwi schedule add \"<text>\" --agent <name>"))?;
    let agent = arg(c, "agent").ok_or_else(|| fail("say which agent: --agent <name>"))?;
    let channel =
        arg(c, "channel").ok_or_else(|| fail("say which channel: --channel <channel>"))?;
    let num = |k: &str| {
        c.args.get(k).and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        })
    };
    let now = now_ms();
    let every = num("every").map(|s| s * 1000).filter(|ms| *ms >= 1000);
    let next = num("at")
        .or_else(|| num("in").map(|s| now + s * 1000))
        .or(every.map(|e| now + e));
    let next =
        next.ok_or_else(|| fail("say when: --every <seconds>, --in <seconds> or --at <epoch ms>"))?;
    let id = shared
        .store
        .add_schedule(channel, agent, text, every, next)
        .map_err(|e| fail(e.to_string()))?;
    shared.clock.notify_one();
    done(
        format!("schedule #{id}: {text}"),
        json!({ "id": id, "next_at": next, "every_ms": every }),
    )
}

fn schedule_drop(shared: &Shared, c: &CmdParams) -> Out {
    let id = pos(c, 0)
        .and_then(|s| s.trim_start_matches('#').parse::<i64>().ok())
        .ok_or_else(|| fail("name the schedule: kiwi schedule drop <id>"))?;
    if !shared
        .store
        .drop_schedule(id)
        .map_err(|e| fail(e.to_string()))?
    {
        return Err(Failure {
            error: format!("no schedule #{id}"),
            fix: Some("kiwi schedule".into()),
            exit: None,
        });
    }
    shared.clock.notify_one();
    done(format!("dropped schedule #{id}"), json!({ "dropped": id }))
}

fn locks(shared: &Shared) -> Out {
    let rows = shared
        .store
        .locks(now_ms())
        .map_err(|e| fail(e.to_string()))?;
    let text = if rows.is_empty() {
        "no leases".into()
    } else {
        rows.iter()
            .map(|l| format!("{}  {}", l.name, l.holder))
            .collect::<Vec<_>>()
            .join("\n")
    };
    done(text, json!(rows))
}

/// `kiwi lock take <name> --as HOLDER [--for SECONDS]` (default 15 minutes).
fn lock_take(shared: &Shared, c: &CmdParams) -> Out {
    let name =
        pos(c, 0).ok_or_else(|| fail("name the lock: kiwi lock take <name> --as <agent>"))?;
    let holder = arg(c, "as")
        .or_else(|| c.env.get("KIWI_AS").and_then(Value::as_str))
        .ok_or_else(|| fail("say who holds it: --as <agent>"))?;
    let secs = c
        .args
        .get("ttl")
        .or(c.args.get("for"))
        .and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        })
        .unwrap_or(900);
    let row = shared
        .store
        .take_lock(name, holder, secs.max(1) * 1000, now_ms())
        .map_err(|e| fail(e.to_string()))?;
    shared.clock.notify_one();
    if row.holder != holder {
        return Err(Failure {
            error: format!("{} holds {name}", row.holder),
            fix: Some(format!("kiwi send @{} \"can I have {name}?\"", row.holder)),
            exit: None,
        });
    }
    done(format!("{holder} holds {name}"), json!(row))
}

fn lock_release(shared: &Shared, c: &CmdParams) -> Out {
    let name =
        pos(c, 0).ok_or_else(|| fail("name the lock: kiwi lock release <name> --as <agent>"))?;
    let holder = arg(c, "as")
        .or_else(|| c.env.get("KIWI_AS").and_then(Value::as_str))
        .ok_or_else(|| fail("say who holds it: --as <agent>"))?;
    let released = shared
        .store
        .release_lock(name, holder)
        .map_err(|e| fail(e.to_string()))?;
    done(
        if released {
            format!("released {name}")
        } else {
            format!("{holder} didn't hold {name}")
        },
        json!({ "released": released }),
    )
}

#[allow(dead_code)]
fn seat_of(row: &AgentRow) -> Option<SeatSpec> {
    Some(SeatSpec {
        relay: row.relay.clone()?,
        room: row.room.clone()?,
    })
}

pub fn spec_of(row: &AgentRow) -> AgentSpec {
    AgentSpec {
        channel: row.channel.clone(),
        agent: row.agent.clone(),
        harness: row.harness.clone(),
        dir: PathBuf::from(&row.dir),
        model: row.model.clone(),
        effort: row.effort.clone(),
        seat: seat_of(row),
        session: row.session.clone(),
        worktree: row.worktree.as_ref().map(PathBuf::from),
        brief: row.brief.clone(),
        token: None,
        path: None,
        bin: None,
        extra_env: Vec::new(),
        headless: row.harness != "none",
        lead: false,
        initial_since: 0,
    }
}
