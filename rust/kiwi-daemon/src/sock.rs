//! The local socket: newline JSON on `daemon.sock` (a named pipe on Windows), the
//! same wire and verbs as the TypeScript daemon (src/daemon/server.ts), plus `cmd`
//! and `hook` from kiwi-ipc.

use crate::Shared;
use crate::agent::{Ctl, is_over};
use crate::session::people::{Forgot, PRIVATE_LEFT, SeatKey, forget_gone, gone_here, same_seat};
use crate::session::relay_api::noting_gone;
use serde_json::{Map, Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};

/// Longest request line accepted.
const MAX_LINE: usize = 4 << 20;
/// Lines queued for a slow reader before its connection is dropped.
const MAX_QUEUED: usize = if cfg!(test) { 1024 } else { 4096 };

static CONN_IDS: AtomicU64 = AtomicU64::new(1);

/// A line for one connection, and whether that connection still reads.
#[derive(Clone)]
pub struct Out {
    lines: mpsc::Sender<String>,
    gone: watch::Receiver<bool>,
    full: watch::Sender<bool>,
}

impl Out {
    #[cfg(test)]
    pub(crate) fn to(tx: mpsc::Sender<String>) -> Out {
        Out::new(tx, watch::channel(false).1)
    }

    fn new(lines: mpsc::Sender<String>, gone: watch::Receiver<bool>) -> Out {
        let full = watch::Sender::new(false);
        Out { lines, gone, full }
    }

    pub fn send(&self, v: Value) -> bool {
        if *self.full.borrow() {
            return false;
        }
        let sent = self.lines.try_send(v.to_string());
        if let Err(mpsc::error::TrySendError::Full(_)) = sent {
            self.full.send_replace(true);
        }
        sent.is_ok()
    }
    pub fn closed(&self) -> bool {
        self.lines.is_closed() || *self.full.borrow()
    }
}

async fn write_lines(
    mut w: impl AsyncWrite + Unpin,
    mut lines: mpsc::Receiver<String>,
    mut full: watch::Receiver<bool>,
) {
    loop {
        let line = tokio::select! {
            biased;
            line = lines.recv() => line,
            true = is_over(&mut full) => {
                lines.close();
                continue;
            }
        };
        let Some(mut line) = line else { return };
        line.push('\n');
        if w.write_all(line.as_bytes()).await.is_err() {
            return;
        }
    }
}

pub fn ok(id: u64, mut rest: Map<String, Value>) -> Value {
    rest.insert("id".into(), id.into());
    rest.insert("ok".into(), true.into());
    Value::Object(rest)
}

pub fn fail(id: u64, error: impl Into<String>, fix: Option<String>) -> Value {
    fail_code(id, error, fix, None)
}

/// An error frame that exits with `exit` when it's set (the usual exit 1 otherwise).
pub fn fail_code(
    id: u64,
    error: impl Into<String>,
    fix: Option<String>,
    exit: Option<i32>,
) -> Value {
    let mut v = json!({ "id": id, "ok": false, "error": error.into() });
    if let Some(f) = fix {
        v["fix"] = f.into();
    }
    if let Some(code) = exit {
        v["exit"] = code.into();
    }
    v
}

fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Serve one client connection until it closes.
pub async fn serve<S>(shared: Arc<Shared>, stream: S, peer: Option<u32>)
where
    S: AsyncRead + AsyncWrite + Send + 'static,
{
    let conn = CONN_IDS.fetch_add(1, Ordering::Relaxed);
    let (r, w) = tokio::io::split(stream);
    let (tx, rx) = mpsc::channel::<String>(MAX_QUEUED);
    let (gone_tx, gone) = watch::channel(false);
    let out = Out::new(tx, gone.clone());
    let mut full = out.full.subscribe();
    let writer = tokio::spawn(write_lines(w, rx, full.clone()));
    let mut r = BufReader::new(r);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let mut line = (&mut r).take(MAX_LINE as u64);
        let read = tokio::select! {
            read = line.read_until(b'\n', &mut buf) => read,
            true = is_over(&mut full) => break,
        };
        match read {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if buf.last() != Some(&b'\n') && buf.len() >= MAX_LINE {
            break;
        }
        if out.closed() {
            break;
        }
        let Ok(req) = serde_json::from_slice::<Value>(&buf) else {
            continue;
        };
        let (Some(id), Some(verb)) = (
            req.get("id").and_then(Value::as_u64),
            req.get("verb").and_then(Value::as_str),
        ) else {
            continue;
        };
        let token = req.get("token").and_then(Value::as_str).unwrap_or("");
        if !same(token.as_bytes(), shared.token.as_bytes()) {
            out.send(fail(
                id,
                "this daemon answers only a caller holding its token",
                None,
            ));
            continue;
        }
        let verb = verb.to_string();
        if verb == "give-way" {
            if out.send(ok(id, crate::inflight::give_way(&shared, conn))) {
                continue;
            }
            break;
        }
        let ticket = match verb.as_str() {
            "hello" if shared.inflight.announce(conn) => None,
            "stop" => None,
            _ => match shared.inflight.ask(conn, asks_again(&verb, &req)) {
                Some(t) => Some(t),
                None => break,
            },
        };
        shared.sync_seats_soon();
        if verb == "cmd"
            && let Ok(c) = serde_json::from_value::<kiwi_ipc::CmdParams>(req.clone())
            && crate::cmds::stream::streams(&c)
        {
            let f = crate::cmds::stream::Frames {
                out: out.clone(),
                id,
                conn,
                gone: gone.clone(),
                ticket,
            };
            let shared = shared.clone();
            tokio::spawn(async move {
                let caller = crate::session::holds::Caller::of(&c);
                let ran = crate::cmds::stream::cmd(&shared, &f, &c);
                let r = match crate::session::holds::called_by(caller, ran).await {
                    Some(r) => reply_of(id, r),
                    None => fail(id, not_yet(&c.path.join(" ")), None),
                };
                f.out.send(r);
            });
            continue;
        }
        if verb == "harnesses" {
            let (asked, out) = (shared.plugins.harness.inventory(), out.clone());
            tokio::spawn(async move {
                out.send(ok(id, obj(json!({ "harnesses": asked.await }))));
                drop(ticket);
            });
            continue;
        }
        let handling = handle(&shared, conn, peer, &out, id, &verb, &req);
        tokio::pin!(handling);
        let reply = tokio::select! {
            reply = &mut handling => reply,
            true = is_over(&mut full) => {
                drop(r);
                hang_up(&shared, conn, &gone_tx);
                handling.await;
                break;
            }
        };
        drop(ticket);
        if let Some(v) = reply {
            out.send(v);
        }
    }
    hang_up(&shared, conn, &gone_tx);
    drop(out);
    let _ = writer.await;
}

fn hang_up(shared: &Arc<Shared>, conn: u64, gone: &watch::Sender<bool>) {
    let seats: Vec<(String, String)> = match shared.held.lock() {
        Ok(mut held) => {
            let seats = held
                .iter()
                .filter(|(c, _)| *c == conn)
                .filter_map(|(_, l)| crate::session::resolve::listening_seat(l))
                .collect();
            held.retain(|(c, _)| *c != conn);
            seats
        }
        Err(_) => Vec::new(),
    };
    crate::session::resolve::tell_listening(shared, &seats);
    shared.inflight.gone(conn);
    let _ = gone.send(true);
}

fn asks_again(verb: &str, req: &Value) -> bool {
    match verb {
        "hook" => req["event"] == "listen",
        "cmd" => {
            let args = &req["args"];
            req["path"] == json!(["listen"]) && args["timeout"].is_null() && args["now"] != true
        }
        _ => false,
    }
}

fn text<'a>(p: &'a Value, k: &str) -> Option<&'a str> {
    p.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}

async fn handle(
    shared: &Arc<Shared>,
    conn: u64,
    peer: Option<u32>,
    out: &Out,
    id: u64,
    verb: &str,
    p: &Value,
) -> Option<Value> {
    let r = match verb {
        "hello" => Ok(hello(shared)),
        kiwi_ipc::PRINTED => match text(p, "token") {
            Some(token) => {
                shared.store.reads.printed(token);
                Ok(Map::new())
            }
            None => Err(r#"printed needs {"token"}"#.to_string()),
        },
        "admit" => match crate::admitter::room_of(p) {
            Some((relay, room, owner)) => {
                crate::admitter::watch(
                    &shared.home,
                    &relay,
                    &room,
                    &owner,
                    crate::admitter::GRACE_MS,
                );
                Ok(Map::new())
            }
            None => Err(r#"admit needs {"relay", "room", "owner"}"#.to_string()),
        },
        "stop" => {
            shared.stop();
            Ok(Map::new())
        }
        "listen" => return listen(shared, out, id, p),
        "listening" => {
            let seats: Vec<crate::agent::AgentHandle> = shared
                .agents
                .lock()
                .map(|a| a.values().cloned().collect())
                .unwrap_or_default();
            let paths = {
                let (shared, seats) = (shared.clone(), seats.clone());
                crate::codex_queue::off_thread(move || {
                    seats
                        .iter()
                        .map(|h| wake_path_of(&shared, h))
                        .collect::<Vec<Value>>()
                })
                .await
                .unwrap_or_default()
            };
            let subs: Vec<Value> = seats
                .iter()
                .enumerate()
                .map(|(i, h)| seat_info(h, paths.get(i).cloned().unwrap_or(Value::Null)))
                .collect();
            Ok(obj(json!({ "subscriptions": subs })))
        }
        "listeners" => {
            let l: Vec<Value> = shared
                .held
                .lock()
                .unwrap()
                .iter()
                .map(|(_, v)| v.clone())
                .collect();
            Ok(obj(json!({ "listeners": l })))
        }
        "hold" => hold(shared, conn, p),
        "read" => match (text(p, "channel"), text(p, "as")) {
            (Some(c), Some(a)) => {
                if let Some(h) = shared.agent(c, a) {
                    h.tell(Ctl::Read);
                }
                Ok(Map::new())
            }
            _ => Err(r#"read needs {"channel", "as", "session"?}"#.to_string()),
        },
        "mark" => match (
            text(p, "channel"),
            text(p, "as"),
            p.get("seq").and_then(Value::as_u64),
        ) {
            (Some(c), Some(a), Some(seq)) => match shared.seat_for(c, a) {
                Some(h) => {
                    let mut s = h.state.lock().unwrap();
                    s.mark = s.mark.max(seq);
                    Ok(Map::new())
                }
                None => Err(format!("this daemon holds no seat for \"{a}\" in \"{c}\"")),
            },
            _ => Err(r#"mark needs {"channel", "as", "seq"}"#.to_string()),
        },
        "activity" => match (text(p, "channel"), text(p, "as"), p.get("activity")) {
            (Some(c), Some(a), Some(act)) if act.is_object() => match shared.seat_for(c, a) {
                Some(h) => {
                    h.state.lock().unwrap().activity = Some(act.clone());
                    Ok(Map::new())
                }
                None => Err(format!("this daemon holds no seat for \"{a}\" in \"{c}\"")),
            },
            _ => Err(r#"activity needs {"channel", "as", "activity"}"#.to_string()),
        },
        "unarmed" => match (text(p, "channel"), text(p, "as"), text(p, "why")) {
            (Some(c), Some(a), Some(why)) => {
                if let Some(h) = shared.agent(c, a) {
                    let why: String = why.chars().take(300).collect();
                    let mut s = h.state.lock().unwrap();
                    let since = s
                        .unarmed
                        .as_ref()
                        .and_then(|u| u.get("since").cloned())
                        .unwrap_or(crate::store::now_ms().into());
                    s.unarmed = Some(json!({ "since": since, "why": why }));
                }
                Ok(Map::new())
            }
            _ => Err(r#"unarmed needs {"channel", "as", "why"}"#.to_string()),
        },
        "presence" => Ok(
            match text(p, "channel")
                .zip(text(p, "as"))
                .and_then(|(c, a)| shared.agent(c, a))
            {
                Some(h) if h.state.lock().unwrap().link == "open" => {
                    let since = h.state.lock().unwrap().opened_at;
                    let heard: Vec<Value> = h
                        .heard
                        .lock()
                        .unwrap()
                        .values()
                        .map(|(p, at)| json!({ "presence": **p, "at": at }))
                        .collect();
                    obj(
                        json!({ "live": true, "since": since.unwrap_or(shared.started_ms),
                                "beaconMs": crate::agent::beacon_ms(), "presence": heard }),
                    )
                }
                _ => obj(json!({ "live": false })),
            },
        ),
        // server.ts onPeek: the room's head from the seat's open stream, once a ping on it
        // came back; the seat must be this daemon's, in that room.
        "peek" => {
            let h = text(p, "channel")
                .zip(text(p, "as"))
                .and_then(|(c, a)| shared.agent(c, a))
                .filter(|h| h.spec.seat.as_ref().map(|s| s.room.as_str()) == text(p, "room"));
            let seen = match h {
                Some(h) => h.peek().await,
                None => None,
            };
            Ok(obj(match seen {
                Some(s) => json!({ "live": true, "head": s.head }),
                None => json!({ "live": false }),
            }))
        }
        "who" => {
            let (Some(c), Some(a)) = (text(p, "channel"), text(p, "as")) else {
                return Some(fail(id, r#"who needs {"channel", "as"}"#, None));
            };
            let wait = p.get("waitMs").and_then(Value::as_u64).map_or(
                crate::presence::PROBE_WAIT,
                std::time::Duration::from_millis,
            );
            return Some(reply_of(
                id,
                crate::presence::who(shared, c, a, wait)
                    .await
                    .map(|found| json!({ "presence": found })),
            ));
        }
        "turn-app" | "turn-reach" | "turn-submit" | "turn-withdraw" | "turns" => {
            return Some(match crate::said::verb(shared, verb, p, None).await {
                Ok(v) => ok(id, obj(v)),
                Err(no) => {
                    let mut v = fail(id, no.why, None);
                    v["code"] = no.code.into();
                    v
                }
            });
        }
        "hosting" => hosting(shared, p),
        "session" => agent_session(shared, p).await,
        "doing" => doing(shared, p).await,
        "adopt" => crate::pairing::adopt_here(shared.home.clone(), p.clone())
            .await
            .map(|()| Map::new()),
        "unpair" => crate::pairing::unpair_here(shared.home.clone())
            .await
            .map(|()| Map::new()),
        "keep" => crate::keep::keep_here(shared.home.clone(), p.clone()).await,
        "remote" => match p.get("on").and_then(Value::as_bool) {
            Some(on) => crate::remote::set(shared, on)
                .await
                .map(|()| obj(crate::remote::status(shared))),
            None => Ok(obj(crate::remote::status(shared))),
        },
        "cmd" => return Some(cmd(shared, id, p).await),
        "hook" => {
            let params = serde_json::from_value::<kiwi_ipc::HookParams>(p.clone())
                .map_err(|e| format!("hook: {e}"));
            match (params, shared.plugins.commands.as_ref()) {
                (Err(e), _) => Err(e),
                (Ok(h), Some(c)) => {
                    return Some(reply_of(
                        id,
                        c.hook(h)
                            .map(|r| serde_json::to_value(r).unwrap_or_default()),
                    ));
                }
                (Ok(h), None) => {
                    let r = crate::hooks::answer(shared, h, peer).await;
                    return Some(reply_of(
                        id,
                        Ok(serde_json::to_value(r).unwrap_or_default()),
                    ));
                }
            }
        }
        _ => Err(not_yet(verb)),
    };
    Some(match r {
        Ok(rest) => ok(id, rest),
        Err(e) => fail(id, e, None),
    })
}

fn not_yet(verb: &str) -> String {
    format!("\"{verb}\" isn't in the Rust daemon yet; the TypeScript daemon still answers it")
}

fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

fn reply_of(id: u64, r: Result<Value, crate::Failure>) -> Value {
    match r {
        Ok(v) => ok(id, obj(v)),
        Err(f) => fail_code(id, f.error, f.fix, f.exit),
    }
}

/// `hello`, shaped as today: the machine's keys and pairing come from machine.json.
fn hello(shared: &Shared) -> Map<String, Value> {
    let m: Value = std::fs::read_to_string(shared.home.join("machine.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(Value::Null);
    let id = &m["identity"];
    let person = if m["person"].is_object() {
        m["person"].clone()
    } else {
        m["device"]["person"].clone()
    };
    let certified = m["cert"].is_object()
        || m["device"]["links"]
            .as_array()
            .is_some_and(|l| !l.is_empty());
    let mut said = obj(json!({
        "version": crate::VERSION,
        "protocol": kiwi_ipc::DAEMON_PROTOCOL,
        "pid": std::process::id(),
        "machine": id["pk"],
        "mxpk": id["xpk"],
        "label": m["label"],
        "relay": m["relay"],
        "person": person,
        "certified": certified,
        "runtime": "rust",
    }));
    said.insert(kiwi_ipc::CHECKS_SEEN.into(), true.into());
    if crate::pairing::list_split(&shared.home) {
        said.insert("listNotes".into(), json!(["split"]));
    }
    said
}

fn wake_path_of(shared: &Shared, h: &crate::agent::AgentHandle) -> Value {
    if h.spec.harness == "none" {
        serde_json::to_value(crate::seat_wake::joined_path(
            shared,
            &h.spec.channel,
            &h.spec.agent,
        ))
        .unwrap_or(Value::Null)
    } else {
        json!({ "kind": "command", "via": h.spec.harness })
    }
}

fn seat_info(h: &crate::agent::AgentHandle, path: Value) -> Value {
    let s = h.state.lock().unwrap();
    json!({
        "channel": h.spec.channel, "agent": h.spec.agent, "subscribers": h.feed.receiver_count(),
        "read": s.read_at.map(|at| json!({ "at": at, "session": h.spec.session })),
        "wake": { "on": true, "path": path, "last": s.last_wake },
        "reach": if s.link == "open" { Value::from("running") } else { Value::Null },
        "activity": s.activity, "unarmed": s.unarmed, "untaken": s.untaken,
    })
}

fn hold(shared: &Shared, conn: u64, p: &Value) -> Result<Map<String, Value>, String> {
    let kind = text(p, "kind");
    let (Some(channel), Some(agent), Some(kind)) =
        (text(p, "channel"), text(p, "agent").or(text(p, "as")), kind)
    else {
        return Err(r#"hold needs {"channel", "as", "kind": "listen" or "hook", "cwd"?, "harness"?, "session"?, "pid"?}"#.into());
    };
    if !matches!(kind, "listen" | "hook" | "session" | "runner") {
        return Err(r#"hold needs {"channel", "as", "kind": "listen" or "hook", "cwd"?, "harness"?, "session"?, "pid"?}"#.into());
    }
    let pick = |k: &str| text(p, k).map(Value::from).unwrap_or(Value::Null);
    let l = json!({
        "channel": channel, "agent": agent, "kind": kind, "cwd": pick("cwd"), "harness": pick("harness"),
        "session": pick("session"), "pid": p.get("pid").and_then(Value::as_u64).filter(|n| *n > 0),
        "proc": p.get("proc").filter(|v| v.is_object()), "marks": p.get("marks").and_then(Value::as_bool),
        "at": crate::store::now_ms(),
    });
    let mut held = shared.held.lock().unwrap();
    let holder = (kind == "hook")
        .then(|| {
            held.iter().find(|(c, h)| {
                *c != conn && h["kind"] == "hook" && h["channel"] == channel && h["agent"] == agent && h["session"] == l["session"]
            })
        })
        .flatten()
        .map(|(_, h)| json!({ "session": h["session"], "pid": h["pid"], "harness": h["harness"], "proc": h["proc"] }));
    if let Some(h) = holder {
        return Ok(obj(json!({ "held": false, "holder": h })));
    }
    let seat = crate::session::resolve::listening_seat(&l);
    held.push((conn, l));
    drop(held);
    crate::session::resolve::tell_listening(shared, seat.as_slice());
    Ok(obj(json!({ "held": true })))
}

fn hosted_seat(
    shared: &Shared,
    h: &crate::agent::AgentHandle,
) -> Option<crate::agent_session::Seat> {
    let spec = &h.spec;
    (spec.harness != "none").then(|| crate::agent_session::Seat {
        id: crate::supervised::agent_id(&spec.channel, &spec.agent),
        harness: spec.harness.clone(),
        session: shared
            .plugins
            .harness
            .hosted_session(&spec.channel, &spec.agent)
            .or_else(|| spec.session.clone()),
        dir: spec.dir.to_string_lossy().into_owned(),
    })
}

fn in_room(shared: &Shared, room: &str) -> Vec<crate::agent::AgentHandle> {
    shared
        .agents
        .lock()
        .map(|a| {
            a.values()
                .filter(|h| h.spec.seat.as_ref().is_some_and(|s| s.room == room))
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

/// A hosted agent's own session: its newest rows, or with `row` what one tool call was given and
/// gave back. `hosted` is false for an agent this computer didn't start.
pub(crate) async fn agent_session(
    shared: &Arc<Shared>,
    p: &Value,
) -> Result<Map<String, Value>, String> {
    let (Some(room), Some(agent)) = (text(p, "room"), text(p, "agent")) else {
        return Err(r#"session needs {"room", "agent", "limit"?, "seen"?, "row"?}"#.into());
    };
    let seat = in_room(shared, room)
        .iter()
        .find(|h| h.spec.agent == agent)
        .and_then(|h| hosted_seat(shared, h));
    let Some(seat) = seat else {
        return Ok(obj(json!({ "hosted": false })));
    };
    let home = shared.home.clone();
    let row = text(p, "row").map(str::to_owned);
    let seen = text(p, "seen").map(str::to_owned);
    let limit = p.get("limit").and_then(Value::as_u64).unwrap_or(200);
    let limit = limit.clamp(1, 5_000) as usize;
    let busy = shared
        .plugins
        .harness
        .mid_turn(&seat.id[..seat.id.len() - agent.len() - 1], agent);
    let harness = seat.harness.clone();
    let channel = &seat.id[..seat.id.len() - agent.len() - 1];
    let marks = shared.store.said_marks(channel, agent).unwrap_or_default();
    let mut said = crate::codex_queue::off_thread(move || {
        let env = std::env::vars().collect();
        obj(match row {
            Some(row) => json!({ "body": crate::agent_session::body(&home, &env, &seat, &row) }),
            None => crate::agent_session::read(&home, &env, &seat, limit, seen.as_deref(), &marks),
        })
    })
    .await
    .ok_or("the session took too long to read")?;
    said.insert("hosted".into(), json!(true));
    said.insert("harness".into(), json!(harness));
    said.insert("working".into(), json!(busy));
    Ok(said)
}

/// What each agent hosted here for a room is doing: whether it is in a turn, and its newest step.
pub(crate) async fn doing(shared: &Arc<Shared>, p: &Value) -> Result<Map<String, Value>, String> {
    let Some(room) = text(p, "room") else {
        return Err(r#"doing needs {"room"}"#.into());
    };
    let seats: Vec<(String, bool, crate::agent_session::Seat)> = in_room(shared, room)
        .iter()
        .filter_map(|h| {
            let busy = shared
                .plugins
                .harness
                .mid_turn(&h.spec.channel, &h.spec.agent);
            Some((h.spec.agent.clone(), busy, hosted_seat(shared, h)?))
        })
        .collect();
    let home = shared.home.clone();
    let agents = crate::codex_queue::off_thread(move || {
        let env = std::env::vars().collect();
        seats
            .into_iter()
            .map(|(agent, working, seat)| {
                let step = crate::agent_session::step(&home, &env, &seat);
                json!({ "agent": agent, "working": working, "step": step })
            })
            .collect::<Vec<Value>>()
    })
    .await
    .ok_or("the sessions took too long to read")?;
    Ok(obj(json!({ "agents": agents })))
}

fn hosting(shared: &Shared, p: &Value) -> Result<Map<String, Value>, String> {
    let (Some(channel), Some(agents)) = (
        text(p, "channel"),
        p.get("agents").and_then(Value::as_array),
    ) else {
        return Err("hosting needs a channel and agent names".into());
    };
    let notes: Vec<Value> = agents
        .iter()
        .filter_map(Value::as_str)
        .map(|a| {
            let note = match shared.agent(channel, a) {
                Some(h) => match h.state.lock().unwrap().link {
                    "open" => Value::Null,
                    "none" => "the agent has no relay seat in the Rust daemon".into(),
                    _ => "the daemon is opening its relay stream".into(),
                },
                None if shared.rests(channel, a) => {
                    "it was ended, so it has no relay stream until it joins or is started again"
                        .into()
                }
                None => "the daemon hasn't picked up its local key yet".into(),
            };
            json!([a, note])
        })
        .collect();
    Ok(obj(json!({ "notes": notes })))
}

/// `listen`: reply, replay what the agent's inbox holds past `cursor`, then push each
/// new message as `{id, message}` until the connection closes.
fn listen(shared: &Arc<Shared>, out: &Out, id: u64, p: &Value) -> Option<Value> {
    let (Some(channel), Some(agent)) = (text(p, "channel"), text(p, "as")) else {
        return Some(fail(id, r#"listen needs {"channel", "as", cursor}"#, None));
    };
    let Some(mut cursor) = p.get("cursor").and_then(Value::as_u64) else {
        return Some(fail(
            id,
            "listen needs a cursor: the last sequence number this subscriber saw (0 for everything)",
            None,
        ));
    };
    let hold = shared.door.hold(channel, agent);
    let Some(h) = shared.seat_for(channel, agent) else {
        return Some(fail(
            id,
            format!("this daemon hosts no agent \"{agent}\" in \"{channel}\""),
            Some(format!("kiwi agent spawn {agent} --channel {channel}")),
        ));
    };
    if *h.gone.borrow() {
        return Some(fail(id, crate::agent::no_seat(agent, channel), None));
    }
    let (mut feed, mut gone) = (h.feed.subscribe(), h.gone.subscribe());
    out.send(ok(
        id,
        obj(json!({ "stream": true, "head": h.head(), "channel": channel, "agent": agent })),
    ));
    for m in h.after(cursor) {
        cursor = cursor.max(m["seq"].as_u64().unwrap_or(0));
        if !out.send(json!({ "id": id, "message": *m })) {
            return None;
        }
    }
    let out = out.clone();
    let (me, channel, agent) = (Arc::downgrade(shared), channel.to_owned(), agent.to_owned());
    tokio::spawn(async move {
        let _hold = hold;
        let mut left = out.gone.clone();
        let over = || fail(id, crate::agent::no_seat(&agent, &channel), None);
        loop {
            let m = tokio::select! {
                biased;
                _ = out.lines.closed() => return,
                true = is_over(&mut left) => return,
                m = feed.recv() => m,
                true = is_over(&mut gone) => {
                    out.send(over());
                    return;
                }
            };
            match m {
                Ok(m) => {
                    let seq = m["seq"].as_u64().unwrap_or(0);
                    if seq != 0 && seq <= cursor {
                        continue;
                    }
                    cursor = cursor.max(seq);
                    if !out.send(json!({ "id": id, "message": *m })) {
                        return;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    out.send(json!({ "id": id, "status": format!("skipped {n} messages: read them with kiwi msg") }));
                }
                Err(_) => {
                    let Some(h) = me.upgrade().and_then(|s| s.seat_for(&channel, &agent)) else {
                        out.send(over());
                        return;
                    };
                    (feed, gone) = (h.feed.subscribe(), h.gone.subscribe());
                    for m in h.after(cursor) {
                        cursor = cursor.max(m["seq"].as_u64().unwrap_or(0));
                        if !out.send(json!({ "id": id, "message": *m })) {
                            return;
                        }
                    }
                }
            }
        }
    });
    None
}

/// A command that acts for a seat a loop holds away reads nothing for it (TS seatRefusal in
/// the CLI's context): the message the seat's refusal gives. The seat's own hold and bind
/// verbs answer for themselves, so they're left out.
pub(crate) async fn held_away_refusal(
    home: std::path::PathBuf,
    c: &kiwi_ipc::CmdParams,
) -> Option<String> {
    if refusal_exempt(c) {
        return None;
    }
    let c = c.clone();
    crate::codex_queue::on_blocking_pool(move || seat_refusal(&home, &c))
        .await
        .unwrap_or_else(|e| {
            Some(format!(
                "couldn't check whether this seat is held away ({e}): run it again"
            ))
        })
}

fn refusal_exempt(c: &kiwi_ipc::CmdParams) -> bool {
    matches!(
        c.path.first().map(String::as_str),
        Some("internal" | "daemon")
    ) || matches!(
        c.path.as_slice(),
        [a, b] if (a == "agent" && (b == "seat" || b == "hold")) || (a == "seat")
    ) || c
        .path
        .first()
        .is_some_and(|p| p == "seat" || p == "hold" || p == "release")
}

fn seat_refusal(home: &std::path::Path, c: &kiwi_ipc::CmdParams) -> Option<String> {
    let (alias, agent) = crate::session::seat_for_cmd(home, c).ok()?;
    let env = super::cmds::join::env_of(c);
    let holds = crate::hooks::config::load(home)
        .map(|cfg| crate::hooks::seats::seat_holds(&cfg, &alias, &agent))
        .ok()?;
    crate::hooks::seats::listen_refusal(home, &env, &alias, &agent, holds)
        .map(|r| super::cmds::talk_stream::refusal_text(r, &alias, &agent))
}

/// fail.ts: a command the relay answered with "you're gone" (removed, left, closed) forgets
/// the seat's key (or the whole channel when it was closed) and exits 4 with goneText.
pub(crate) async fn gone_text(
    shared: &Shared,
    c: &kiwi_ipc::CmdParams,
    (r, gone): (Result<Value, crate::Failure>, Option<SeatKey>),
) -> Result<Value, crate::Failure> {
    let Err(f) = r else { return r };
    let closed = f.error == "the owner closed this channel";
    let removed = matches!(
        f.error.as_str(),
        "the owner removed you from this channel"
            | "you left this channel"
            | "you are no longer a member of this channel"
    );
    if !closed && !removed {
        return Err(f);
    }
    let seat = crate::session::seat_for_read_off_thread(&shared.home, c)
        .await
        .ok();
    let why = &f.error;
    let text = match seat.zip(gone) {
        None => why.clone(),
        Some(((alias, name), gone)) => {
            let flags = format!(
                "{} {}",
                kiwi_core::wake::channel_option(&alias),
                kiwi_core::wake::as_option(&name)
            );
            let with_private = |said: String, kept: bool| match kept {
                true => format!("{said}\n{PRIVATE_LEFT}"),
                false => said,
            };
            let forgot = forget_gone(&shared.home, &shared.store, &alias, &name, &gone, closed);
            let left = match &forgot {
                Ok(Forgot::OwnerStays) => false,
                Ok(_) => true,
                Err(_) => {
                    gone_here(&shared.home, &name, &gone)
                        || same_seat(&shared.home, &alias, &name, &gone)
                }
            };
            if left {
                crate::cmds::run::left_for_good(shared, &alias, &name);
            }
            let after = crate::session::key_files::key_after(&shared.home, &name, &gone);
            let key = match &after {
                Some(after) => format!("{name}'s key {after}"),
                None => format!("forgot {name}'s key on this machine"),
            };
            match forgot {
                Err(e) => format!("{why}. {e}"),
                Ok(Forgot::OwnerStays) => format!(
                    "the relay doesn't know \"{alias}\" any more. {name}'s key owns the channel, so nothing was deleted here. `kiwi leave --here {flags}` sets it aside on this computer and keeps the key"
                ),
                Ok(Forgot::UnreadStays) => format!(
                    "{why}. A key of \"{alias}\" on this computer can't be read, and it may be the owner's, so nothing was deleted here"
                ),
                Ok(Forgot::OthersStay(keys)) => {
                    let stay = format!(
                        "{name} is no longer in it on this machine; the other keys of \"{alias}\" stay"
                    );
                    let said: Vec<String> = [why.clone(), stay].into_iter().chain(keys).collect();
                    said.join(". ")
                }
                Ok(Forgot::Agent(kept)) => with_private(
                    format!("{why}; {key}. The owner's key of \"{alias}\" stays"),
                    kept,
                ),
                Ok(Forgot::Channel(kept)) if closed => {
                    let stays = after.map(|_| format!(". {key}")).unwrap_or_default();
                    with_private(format!("{why}; forgot it on this machine{stays}"), kept)
                }
                Ok(Forgot::Channel(kept)) => with_private(
                    format!(
                        "{why} ({alias}); {key}. To come back, ask the owner for a new join code and run: kiwi join CODE {}",
                        kiwi_core::wake::as_option(&name)
                    ),
                    kept,
                ),
            }
        }
    };
    Err(crate::Failure {
        error: text,
        fix: None,
        exit: Some(4),
    })
}

async fn cmd(shared: &Arc<Shared>, id: u64, p: &Value) -> Value {
    let c = match serde_json::from_value::<kiwi_ipc::CmdParams>(p.clone()) {
        Ok(c) => c,
        Err(e) => return fail(id, format!("cmd: {e}"), None),
    };
    if let Some(e) = held_away_refusal(shared.home.clone(), &c).await {
        return fail(id, e, None);
    }
    let caller = crate::session::holds::Caller::of(&c);
    let work = Box::pin(crate::builtin::cmd(shared, &c));
    let (ran, gone) = noting_gone(crate::session::holds::called_by(caller.clone(), work)).await;
    if let Some(r) = ran {
        let mut reply = reply_of(id, gone_text(shared, &c, (r, gone)).await);
        if reply["ok"] == false
            && let Some(q) = caller.question()
        {
            reply[kiwi_ipc::QUESTION] = json!(q);
        }
        if reply["ok"] == true
            && reply["exit"].as_i64().unwrap_or(0) == 0
            && let Some(token) = caller.looked().and_then(|l| shared.store.reads.hand_out(l))
        {
            reply[kiwi_ipc::PRINTED] = json!(token);
        }
        return reply;
    }
    match shared.plugins.commands.as_ref() {
        Some(h) => reply_of(
            id,
            h.cmd(c)
                .map(|r| serde_json::to_value(r).unwrap_or_default()),
        ),
        None => fail(
            id,
            format!("\"kiwi {}\" isn't in the Rust daemon yet", c.path.join(" ")),
            None,
        ),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::tests::{Client, end, reach_of_seat_becomes, seated_daemon, sleeper};
    use std::time::Duration;

    fn hosted(d: &crate::Daemon, h: &std::path::Path, name: &str) -> crate::agent::AgentHandle {
        d.shared.host(&crate::store::AgentRow {
            channel: "main".into(),
            agent: name.into(),
            dir: h.to_string_lossy().into_owned(),
            harness: "none".into(),
            model: None,
            effort: None,
            session: None,
            worktree: None,
            relay: None,
            room: None,
            brief: None,
            at: crate::store::now_ms(),
        })
    }

    async fn fills_the_queue(seat: &crate::agent::AgentHandle) -> u64 {
        let text = "x".repeat(200);
        let sent = MAX_QUEUED as u64 * 4;
        for seq in 1..=sent {
            crate::agent::push_for_test(seat, json!({ "seq": seq, "text": text }));
            tokio::task::yield_now().await;
        }
        sent
    }

    async fn hears_the_rest(c: &mut Client, mut last: u64) -> (u64, bool) {
        loop {
            let read = tokio::time::timeout(Duration::from_secs(5), c.next()).await;
            let Ok(Some(line)) = read else {
                return (last, read.is_ok());
            };
            if let Some(seq) = line["message"]["seq"].as_u64() {
                assert_eq!(seq, last + 1, "a message is missing");
                last = seq;
            }
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_listener_too_slow_to_keep_up_hears_the_end_and_continues_where_it_was() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        std::fs::write(h.join("config.json"), "{\"channels\":{}}").unwrap();
        let d = crate::Daemon::start(h, crate::Plugins::default())
            .await
            .unwrap();
        let seat = hosted(&d, h, "wren");
        let from = |cursor: u64| json!({ "channel": "main", "as": "wren", "cursor": cursor });
        let mut slow = Client::new(h).await;
        assert_eq!(slow.call("listen", from(0)).await["stream"], true);
        let sent = fills_the_queue(&seat).await;
        let (last, ended) = hears_the_rest(&mut slow, 0).await;
        assert!(last < sent, "the queue never filled up");
        assert!(ended, "nothing more came and the connection stayed open");

        let mut again = Client::new(h).await;
        again.call("listen", from(sent - 1)).await;
        let (last, ended) = hears_the_rest(&mut again, sent - 1).await;
        assert_eq!((last, ended), (sent, false));
        d.shared.stop();
        d.wait().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn the_connection_ends_while_another_request_on_it_still_waits() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let d = seated_daemon(h).await;
        let seat = hosted(&d, h, "kit");
        let session = sleeper();
        let mut c = Client::new(h).await;
        let kit = json!({ "channel": "main", "as": "kit", "cursor": 0, "kind": "listen" });
        assert_eq!(c.call("hold", kit.clone()).await["ok"], true);
        assert_eq!(c.call("listen", kit).await["stream"], true);
        let held = || {
            let all = d.shared.held.lock().unwrap();
            all.iter().filter(|(_, l)| l["agent"] == "kit").count()
        };
        assert_eq!(held(), 1);
        let input = json!({ "pid": session.id() });
        c.send(
            "hook",
            json!({ "event": "test-listen", "input": input, "cwd": "/", "env": {} }),
        )
        .await;
        reach_of_seat_becomes(&d, "listening").await;
        let sent = fills_the_queue(&seat).await;
        let (last, ended) = hears_the_rest(&mut c, 0).await;
        assert!(last < sent, "the queue never filled up");
        assert!(ended, "the waiting request kept the connection open");
        assert_eq!(held(), 0, "the ended connection still holds a seat");
        let wren = d.shared.agent("main", "wren").unwrap();
        let reach = wren.state.lock().unwrap().reach;
        assert_eq!(reach, Some("listening"), "the other request was cancelled");
        end(session);
        reach_of_seat_becomes(&d, "unreachable").await;
        d.shared.stop();
        d.wait().await;
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_reader_that_pauses_for_an_hour_still_gets_what_was_queued() {
        let (ours, mut theirs) = tokio::io::duplex(8);
        let (tx, rx) = mpsc::channel(2);
        let out = Out::new(tx, watch::channel(false).1);
        let writer = tokio::spawn(write_lines(ours, rx, out.full.subscribe()));
        assert!(out.send(json!("longer than the pipe")));
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(out.send(json!(1)) && out.send(json!(2)) && !out.closed());
        assert!(!out.send(json!(3)) && out.closed());
        tokio::time::sleep(Duration::from_secs(3600)).await;
        let mut heard = String::new();
        let read = theirs.read_to_string(&mut heard);
        let ended = tokio::time::timeout(Duration::from_secs(5), read).await;
        assert!(ended.is_ok(), "the connection stayed open");
        assert_eq!(heard, "\"longer than the pipe\"\n1\n2\n");
        writer.await.unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn nothing_follows_the_line_that_found_the_queue_full() {
        let (ours, theirs) = tokio::io::duplex(1024);
        let (tx, mut rx) = mpsc::channel(2);
        let out = Out::new(tx, watch::channel(false).1);
        assert!(out.send(json!(1)) && out.send(json!(2)) && !out.send(json!(3)));
        assert_eq!(rx.recv().await.as_deref(), Some("1"));
        assert!(!out.send(json!(4)), "there is room again, but 3 is missing");
        let writer = tokio::spawn(write_lines(ours, rx, out.full.subscribe()));
        let mut heard = String::new();
        let mut theirs = BufReader::new(theirs);
        let read = theirs.read_to_string(&mut heard);
        let ended = tokio::time::timeout(Duration::from_secs(5), read).await;
        assert!(ended.is_ok(), "the connection stayed open");
        assert_eq!(heard, "2\n");
        writer.await.unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn the_seat_gate_leaves_the_runtime_thread_free_while_it_waits() {
        let home = tempfile::tempdir().unwrap();
        let config = home.path().join("config.json");
        let settled = home.path().join("config.settled");
        std::fs::write(&settled, "{\"channels\":{}}").unwrap();
        let made = std::process::Command::new("mkfifo")
            .arg(&config)
            .status()
            .unwrap();
        assert!(made.success());
        let (ran, heard) = std::sync::mpsc::channel::<()>();
        tokio::spawn(async move {
            let _ = ran.send(());
        });
        let (fifo, file) = (config.clone(), settled.clone());
        let feeder = std::thread::spawn(move || -> std::io::Result<bool> {
            use std::io::Write;
            let progressed = heard.recv_timeout(Duration::from_secs(5)).is_ok();
            let mut pipe = std::fs::OpenOptions::new().write(true).open(&fifo)?;
            std::fs::rename(&file, &fifo)?;
            pipe.write_all(b"{\"channels\":{}}")?;
            Ok(progressed)
        });
        let c = kiwi_ipc::CmdParams {
            path: vec!["msg".into()],
            cwd: home.path().to_path_buf(),
            ..Default::default()
        };
        let refusal = held_away_refusal(home.path().to_path_buf(), &c).await;
        let unblock = rustix::fs::open(
            &config,
            rustix::fs::OFlags::RDONLY | rustix::fs::OFlags::NONBLOCK,
            rustix::fs::Mode::empty(),
        );
        let progressed = feeder.join().unwrap().unwrap();
        drop(unblock);
        assert_eq!(refusal, None);
        assert!(progressed, "another task waited for the seat gate's read");
    }
}
