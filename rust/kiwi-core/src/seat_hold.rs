//! Holding and releasing a seat in config.json's bindings: the pure part of `seat hold` and
//! `seat release`, ported from src/hold.ts (`holdSeat`, `releaseSeat`, `rewrite`). No I/O:
//! the caller reads and writes config.json under its lock, and says whether a holder is gone.

use serde_json::{Map, Value};

/// What a seat's record drops when someone holds it (`omit` in holdSeat).
const DROPPED_ON_HOLD: [&str; 6] = [
    "session",
    "pid",
    "harnessSession",
    "started",
    "upKey",
    "runner",
];

/// Outcome of a hold or release, as `HoldChange` in hold.ts.
#[derive(Debug, PartialEq, Eq)]
pub enum Change {
    Changed(usize),
    NoSeat,
    NotHeld,
    OtherHolder,
}

type Record = Map<String, Value>;
/// A seat: the directory it is bound to and, when that binding is a list, its index.
type Path = (String, Option<usize>);

/// Every seat record for this agent in this channel, in config order.
fn seats(cfg: &Map<String, Value>, alias: &str, name: &str) -> Vec<Path> {
    let mut out = Vec::new();
    let Some(bindings) = cfg.get("bindings").and_then(Value::as_object) else {
        return out;
    };
    for (dir, v) in bindings {
        let items: Vec<&Value> = match v {
            Value::Array(a) => a.iter().collect(),
            other => vec![other],
        };
        for (i, b) in items.iter().enumerate() {
            if is_seat(b, alias, name) {
                out.push((dir.clone(), matches!(v, Value::Array(_)).then_some(i)));
            }
        }
    }
    out
}

fn is_seat(b: &Value, alias: &str, name: &str) -> bool {
    b.get("alias").and_then(Value::as_str) == Some(alias)
        && b.get("as").and_then(Value::as_str) == Some(name)
}

fn record_mut<'a>(cfg: &'a mut Map<String, Value>, p: &Path) -> Option<&'a mut Record> {
    let v = cfg.get_mut("bindings")?.as_object_mut()?.get_mut(&p.0)?;
    match p.1 {
        Some(i) => v.as_array_mut()?.get_mut(i)?.as_object_mut(),
        None => v.as_object_mut(),
    }
}

fn record<'a>(cfg: &'a Map<String, Value>, p: &Path) -> Option<&'a Record> {
    let v = cfg.get("bindings")?.as_object()?.get(&p.0)?;
    match p.1 {
        Some(i) => v.as_array()?.get(i)?.as_object(),
        None => v.as_object(),
    }
}

fn hold_key(b: &Record) -> Option<&str> {
    b.get("hold")?.as_object()?.get("key")?.as_str()
}

/// Some other token holds one of these seats and its holder is still here.
fn held_by_other(
    cfg: &Map<String, Value>,
    paths: &[Path],
    key: &str,
    gone: &impl Fn(&Record) -> bool,
) -> bool {
    paths.iter().any(|p| {
        record(cfg, p)
            .is_some_and(|b| b.get("hold").is_some() && hold_key(b) != Some(key) && !gone(b))
    })
}

/// `holdSeat` without a pid: take the seat for the token whose hash is `key`.
pub fn hold(
    cfg: &mut Map<String, Value>,
    alias: &str,
    name: &str,
    key: &str,
    now: i64,
    gone: impl Fn(&Record) -> bool,
) -> Change {
    let paths = seats(cfg, alias, name);
    if paths.is_empty() {
        return Change::NoSeat;
    }
    if held_by_other(cfg, &paths, key, &gone) {
        return Change::OtherHolder;
    }
    for p in &paths {
        let Some(b) = record_mut(cfg, p) else {
            continue;
        };
        let kept_at = if hold_key(b) == Some(key) {
            b.get("hold")
                .and_then(|h| h.get("at"))
                .and_then(Value::as_i64)
        } else {
            None
        };
        let holds = b.get("holds").and_then(Value::as_i64).unwrap_or(0);
        let mut next: Record = b.clone();
        for k in DROPPED_ON_HOLD {
            next.remove(k);
        }
        next.insert(
            "hold".into(),
            serde_json::json!({ "key": key, "at": kept_at.unwrap_or(now) }),
        );
        next.insert(
            "holds".into(),
            Value::from(holds + i64::from(kept_at.is_none())),
        );
        *b = next;
    }
    Change::Changed(paths.len())
}

/// `holdSeat` with a pid: as [`hold`], and the hold records the process that took it, so a
/// seat whose holder died can be freed (`holderGone`).
pub fn hold_by(
    cfg: &mut Map<String, Value>,
    alias: &str,
    name: &str,
    key: &str,
    now: i64,
    holder: (u64, &str),
    gone: impl Fn(&Record) -> bool,
) -> Change {
    let change = hold(cfg, alias, name, key, now, gone);
    if let Change::Changed(_) = change {
        for p in seats(cfg, alias, name) {
            if let Some(h) = record_mut(cfg, &p)
                .and_then(|b| b.get_mut("hold"))
                .and_then(Value::as_object_mut)
            {
                h.insert(
                    "holder".into(),
                    serde_json::json!({ "pid": holder.0, "started": holder.1 }),
                );
            }
        }
    }
    change
}

/// `releaseSeat`: drop the hold this token took. Not held by this token is `NotHeld`.
pub fn release(
    cfg: &mut Map<String, Value>,
    alias: &str,
    name: &str,
    key: &str,
    gone: impl Fn(&Record) -> bool,
) -> Change {
    let paths = seats(cfg, alias, name);
    if paths.is_empty() {
        return Change::NoSeat;
    }
    if held_by_other(cfg, &paths, key, &gone) {
        return Change::OtherHolder;
    }
    let touched: Vec<Path> = paths
        .into_iter()
        .filter(|p| record(cfg, p).is_some_and(|b| hold_key(b) == Some(key)))
        .collect();
    if touched.is_empty() {
        return Change::NotHeld;
    }
    for p in &touched {
        if let Some(b) = record_mut(cfg, p) {
            for k in ["hold", "loop", "runner"] {
                b.remove(k);
            }
        }
    }
    Change::Changed(touched.len())
}

/// The harnesses a seat can be bound to (`HARNESSES` in hold.ts).
pub const SEAT_HARNESSES: [&str; 13] = [
    "claude", "codex", "gemini", "cursor", "grok", "opencode", "kimi", "mimo", "grok-bot", "pi",
    "zcode", "agy", "mcode",
];

/// Which session a seat is bound to: what `seat bind` was given.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bound {
    pub harness: String,
    /// The session id; for kimi, the process pid stands in (`kimi-pid-<pid>`).
    pub session: Option<String>,
    pub pid: Option<u64>,
    /// Kimi's served session, kept as `harnessSession`.
    pub served: Option<String>,
}

/// Outcome of `seat release --stale`.
#[derive(Debug, PartialEq, Eq)]
pub enum StaleChange {
    Changed(usize),
    NoSeat,
    NotHeld,
    /// Its holder process is still running, so nothing is released.
    Alive(u64),
    /// A hold with no recorded holder, from an older Kiwi; needs --force.
    Unknown,
}

/// `releaseStale`: free a seat whose loop is gone. `force` also frees holds with no holder.
pub fn release_stale(
    cfg: &mut Map<String, Value>,
    alias: &str,
    name: &str,
    force: bool,
    gone: impl Fn(&Record) -> bool,
) -> StaleChange {
    let paths = seats(cfg, alias, name);
    if paths.is_empty() {
        return StaleChange::NoSeat;
    }
    let held: Vec<Path> = paths
        .iter()
        .filter(|p| record(cfg, p).is_some_and(|b| b.get("hold").is_some()))
        .cloned()
        .collect();
    if held.is_empty() {
        return StaleChange::NotHeld;
    }
    for p in &held {
        let Some(b) = record(cfg, p) else { continue };
        let holder = b
            .get("hold")
            .and_then(|h| h.get("holder"))
            .and_then(|h| h.get("pid"))
            .and_then(Value::as_u64);
        if let Some(pid) = holder {
            if !gone(b) {
                return StaleChange::Alive(pid);
            }
        }
    }
    let no_holder = held.iter().any(|p| {
        record(cfg, p).is_some_and(|b| b.get("hold").and_then(|h| h.get("holder")).is_none())
    });
    if !force && no_holder {
        return StaleChange::Unknown;
    }
    for p in &held {
        if let Some(b) = record_mut(cfg, p) {
            b.remove("hold");
            b.remove("loop");
        }
    }
    StaleChange::Changed(held.len())
}

/// `bindHeldSeat` by a person: the held seat now points at this session. Not held by this token is `NotHeld`.
pub fn bind(
    cfg: &mut Map<String, Value>,
    alias: &str,
    name: &str,
    key: &str,
    to: &Bound,
    now: i64,
    gone: impl Fn(&Record) -> bool,
) -> Change {
    bind_with(cfg, alias, name, key, to, now, false, gone)
}

/// `bindHeldSeat` by a loop: as [`bind`], and the seat records that a loop runs it (`loop: true`).
pub fn bind_by_loop(
    cfg: &mut Map<String, Value>,
    alias: &str,
    name: &str,
    key: &str,
    to: &Bound,
    now: i64,
    gone: impl Fn(&Record) -> bool,
) -> Change {
    bind_with(cfg, alias, name, key, to, now, true, gone)
}

#[allow(clippy::too_many_arguments)]
fn bind_with(
    cfg: &mut Map<String, Value>,
    alias: &str,
    name: &str,
    key: &str,
    to: &Bound,
    now: i64,
    by_loop: bool,
    gone: impl Fn(&Record) -> bool,
) -> Change {
    let paths = seats(cfg, alias, name);
    if paths.is_empty() {
        return Change::NoSeat;
    }
    if held_by_other(cfg, &paths, key, &gone) {
        return Change::OtherHolder;
    }
    let touched: Vec<Path> = paths
        .into_iter()
        .filter(|p| record(cfg, p).is_some_and(|b| hold_key(b) == Some(key)))
        .collect();
    if touched.is_empty() {
        return Change::NotHeld;
    }
    let (session, pid) = if to.harness == "kimi" {
        let pid = to.pid.unwrap_or(0);
        (Some(format!("kimi-pid-{pid}")), Some(pid))
    } else {
        (to.session.clone(), to.pid.filter(|p| *p > 0))
    };
    for p in &touched {
        let Some(b) = record_mut(cfg, p) else {
            continue;
        };
        for k in [
            "hold",
            "session",
            "pid",
            "harnessSession",
            "loop",
            "started",
            "upKey",
        ] {
            b.remove(k);
        }
        b.insert("harness".into(), Value::from(to.harness.clone()));
        if let Some(s) = &session {
            b.insert("session".into(), Value::from(s.clone()));
        }
        if let Some(p) = pid {
            b.insert("pid".into(), Value::from(p));
        }
        if let Some(served) = &to.served {
            b.insert("harnessSession".into(), Value::from(served.clone()));
        }
        if by_loop {
            b.insert("loop".into(), Value::Bool(true));
        }
        b.insert("at".into(), Value::from(now));
        b.insert("seen".into(), Value::from(now));
    }
    Change::Changed(touched.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cfg() -> Map<String, Value> {
        json!({ "bindings": {
            "/work/a": { "alias": "lab", "as": "bob", "session": "s1", "pid": 9 },
            "/work/b": [{ "alias": "lab", "as": "bob", "holds": 2 }, { "alias": "ops", "as": "bob" }]
        }})
        .as_object()
        .unwrap()
        .clone()
    }

    fn alive(_: &Record) -> bool {
        false
    }

    #[test]
    fn hold_takes_every_seat_and_drops_the_session() {
        let mut c = cfg();
        assert_eq!(
            hold(&mut c, "lab", "bob", "k1", 100, alive),
            Change::Changed(2)
        );
        let a = &c["bindings"]["/work/a"];
        assert!(a.get("session").is_none());
        assert!(a.get("pid").is_none());
        assert_eq!(a["hold"], json!({ "key": "k1", "at": 100 }));
        assert_eq!(a["holds"], json!(1));
        let listed = &c["bindings"]["/work/b"][0];
        assert_eq!(listed["holds"], json!(3));
        assert_eq!(c["bindings"]["/work/b"][1].get("hold"), None);
    }

    #[test]
    fn hold_again_keeps_its_first_time() {
        let mut c = cfg();
        hold(&mut c, "lab", "bob", "k1", 100, alive);
        hold(&mut c, "lab", "bob", "k1", 500, alive);
        assert_eq!(
            c["bindings"]["/work/a"]["hold"],
            json!({ "key": "k1", "at": 100 })
        );
        assert_eq!(c["bindings"]["/work/a"]["holds"], json!(1));
    }

    #[test]
    fn hold_refuses_another_live_token_and_names_missing_seats() {
        let mut c = cfg();
        hold(&mut c, "lab", "bob", "k1", 100, alive);
        assert_eq!(
            hold(&mut c, "lab", "bob", "k2", 200, |_| false),
            Change::OtherHolder
        );
        assert_eq!(
            hold(&mut c, "lab", "nobody", "k2", 200, alive),
            Change::NoSeat
        );
    }

    #[test]
    fn release_needs_the_holding_token() {
        let mut c = cfg();
        assert_eq!(release(&mut c, "lab", "bob", "k1", alive), Change::NotHeld);
        hold(&mut c, "lab", "bob", "k1", 100, alive);
        assert_eq!(
            release(&mut c, "lab", "bob", "k1", alive),
            Change::Changed(2)
        );
        assert!(c["bindings"]["/work/a"].get("hold").is_none());
        assert_eq!(c["bindings"]["/work/a"]["holds"], json!(1));
    }

    #[test]
    fn stale_release_frees_a_dead_loops_seat_only() {
        let mut c = cfg();
        hold(&mut c, "lab", "bob", "k1", 100, alive);
        assert_eq!(
            release_stale(&mut c, "lab", "bob", true, |_| true),
            StaleChange::Changed(2)
        );
        assert!(c["bindings"]["/work/a"].get("hold").is_none());
        assert_eq!(
            release_stale(&mut c, "lab", "bob", false, |_| true),
            StaleChange::NotHeld
        );
    }

    #[test]
    fn stale_release_refuses_a_live_loop_and_a_holder_less_hold_without_force() {
        let mut c = cfg();
        hold(&mut c, "lab", "bob", "k1", 100, alive);
        c["bindings"]["/work/a"]["hold"]["holder"] = json!({ "pid": 42, "started": "x" });
        assert_eq!(
            release_stale(&mut c, "lab", "bob", false, |_| false),
            StaleChange::Alive(42)
        );
        c["bindings"]["/work/a"]["hold"]
            .as_object_mut()
            .unwrap()
            .remove("holder");
        assert_eq!(
            release_stale(&mut c, "lab", "bob", false, |_| false),
            StaleChange::Unknown
        );
        assert_eq!(
            release_stale(&mut c, "lab", "bob", true, |_| false),
            StaleChange::Changed(2)
        );
    }

    #[test]
    fn bind_points_the_held_seat_at_a_session() {
        let mut c = cfg();
        hold(&mut c, "lab", "bob", "k1", 100, alive);
        let to = Bound {
            harness: "claude".into(),
            session: Some("sess-1".into()),
            pid: None,
            served: None,
        };
        assert_eq!(
            bind(&mut c, "lab", "bob", "k1", &to, 300, alive),
            Change::Changed(2)
        );
        let a = &c["bindings"]["/work/a"];
        assert!(a.get("hold").is_none());
        assert_eq!(a["session"], json!("sess-1"));
        assert_eq!(a["harness"], json!("claude"));
        assert_eq!(a["at"], json!(300));
        assert_eq!(
            bind(&mut c, "lab", "bob", "k2", &to, 400, alive),
            Change::NotHeld
        );
    }

    #[test]
    fn bind_for_kimi_uses_the_pid_as_its_session() {
        let mut c = cfg();
        hold(&mut c, "lab", "bob", "k1", 100, alive);
        let to = Bound {
            harness: "kimi".into(),
            session: None,
            pid: Some(77),
            served: Some("web-9".into()),
        };
        bind(&mut c, "lab", "bob", "k1", &to, 300, alive);
        let a = &c["bindings"]["/work/a"];
        assert_eq!(a["session"], json!("kimi-pid-77"));
        assert_eq!(a["pid"], json!(77));
        assert_eq!(a["harnessSession"], json!("web-9"));
    }
}
