//! Presence beacons as others say them: the readers of packages/core/src/protocol.ts
//! (`cleanActivity`, `readUnarmed`, `isReach`), the replay check of client/live.ts
//! (`fresh`), and what src/agent/listen.ts keeps of a heard beacon (`kept`, `signed`).
//! A beacon is a JSON object; these never trust its fields.

use crate::js;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// BEACON_SKEW_MS: a beacon stamped further than this from our clock is dropped.
pub const BEACON_SKEW_MS: i64 = 5 * 60_000;
/// BEACON_SLACK_MS in listen.ts.
pub const BEACON_SLACK_MS: i64 = 5_000;
const CONTEXT_TOKENS_MAX: i64 = 100_000_000;
const LIMIT_LINE: usize = 300;
const UNARMED_WHY_MAX: usize = 300;
const COMMAND_LINE: usize = 200;
const COMMAND_AFTER_MAX: i64 = 7 * 24 * 60 * 60_000;

fn finite(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64).filter(|n| n.is_finite())
}

/// protocol.ts cleanLine: control characters (runs of them) become one space, then
/// trimmed and cut to `max` UTF-16 units. A non-string is "".
fn clean_line(v: Option<&Value>, max: usize) -> String {
    let Some(s) = v.and_then(Value::as_str) else {
        return String::new();
    };
    let mut out = String::with_capacity(s.len());
    let mut run = false;
    for c in s.chars() {
        let ctl = (c as u32) <= 0x1f || c == '\u{7f}' || c == '\u{2028}' || c == '\u{2029}';
        if ctl {
            if !run {
                out.push(' ');
            }
            run = true;
        } else {
            out.push(c);
            run = false;
        }
    }
    js::slice_to(js::trim(&out), max).to_string()
}

fn tokens(v: Option<&Value>) -> Option<i64> {
    let n = v?.as_f64()?;
    (n.fract() == 0.0 && n > 0.0 && n <= CONTEXT_TOKENS_MAX as f64).then_some(n as i64)
}

fn own_command(x: Option<&Value>) -> Option<Value> {
    let r = x?.as_object()?;
    match r.get("kind").and_then(Value::as_str)? {
        "waits" => {
            let what = clean_line(r.get("what"), COMMAND_LINE);
            (!what.is_empty()).then(|| json!({"kind": "waits", "what": what}))
        }
        "ended" => {
            let after = finite(r.get("after"))?;
            (after.fract() == 0.0 && after > 0.0 && after <= COMMAND_AFTER_MAX as f64)
                .then(|| json!({"kind": "ended", "after": after as i64}))
        }
        _ => None,
    }
}

/// `cleanActivity`: an activity as someone else said it, only its fields, each short;
/// None when it isn't one.
pub fn clean_activity(x: Option<&Value>) -> Option<Value> {
    let r = x?.as_object()?;
    let state = r.get("state").and_then(Value::as_str)?;
    if !matches!(state, "working" | "waiting" | "idle" | "unknown") {
        return None;
    }
    let mut out = Map::new();
    out.insert("state".into(), json!(state));
    let tool = if state == "unknown" {
        String::new()
    } else {
        clean_line(r.get("tool"), 60)
    };
    if !tool.is_empty() {
        out.insert("tool".into(), json!(tool));
    }
    let model = clean_line(r.get("model"), 120);
    if !model.is_empty() {
        out.insert("model".into(), json!(model));
    }
    if let Some(since) = finite(r.get("since")).filter(|s| *s != 0.0) {
        out.insert("since".into(), num(since));
    }
    if let Some(c) = r.get("context").and_then(Value::as_object)
        && let Some(used) = tokens(c.get("used"))
    {
        let mut ctx = Map::new();
        ctx.insert("used".into(), json!(used));
        if let Some(w) = tokens(c.get("window")) {
            ctx.insert("window".into(), json!(w));
        }
        out.insert("context".into(), Value::Object(ctx));
    }
    let harness = clean_line(r.get("harness"), 40);
    if !harness.is_empty() {
        out.insert("harness".into(), json!(harness));
    }
    let limit = clean_line(r.get("limit"), LIMIT_LINE);
    if !limit.is_empty() {
        out.insert("limit".into(), json!(limit));
    }
    if state == "idle"
        && let Some(command) = own_command(r.get("command"))
    {
        out.insert("command".into(), command);
    }
    Some(Value::Object(out))
}

/// A whole number stays an integer in JSON, as JS prints it.
fn num(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

/// `readUnarmed`: `{since, why}` with a positive time and a short reason, or None.
pub fn read_unarmed(x: Option<&Value>) -> Option<Value> {
    let r = x?.as_object()?;
    let since = finite(r.get("since")).filter(|s| *s > 0.0)?;
    let why = r.get("why").and_then(Value::as_str)?;
    (!why.is_empty() && js::len(why) <= UNARMED_WHY_MAX)
        .then(|| json!({ "since": num(since), "why": why }))
}

/// `isReach`.
pub fn is_reach(v: Option<&Value>) -> bool {
    matches!(
        v.and_then(Value::as_str),
        Some("listening" | "running" | "unreachable")
    )
}

/// The last beacon time heard per key and client, against replays (`fresh` in live.ts).
#[derive(Debug, Default, Clone)]
pub struct Beacons(HashMap<String, f64>);

impl Beacons {
    /// Whether beacon `p` is new: stamped within BEACON_SKEW_MS of `now`, and (when
    /// its signature checks out) later than the last one from the same key and client.
    pub fn fresh(&mut self, p: &Value, sig_ok: bool, now: i64) -> bool {
        let Some(ts) = finite(p.get("ts")) else {
            return false;
        };
        if (now as f64 - ts).abs() > BEACON_SKEW_MS as f64 {
            return false;
        }
        if !sig_ok {
            return true;
        }
        let s = |k: &str| match p.get(k) {
            Some(Value::String(s)) => s.clone(),
            None => "undefined".into(),
            Some(v) => v.to_string(),
        };
        let key = format!("{}\u{0}{}", s("pk"), s("client"));
        if self.0.get(&key).is_some_and(|last| ts <= *last) {
            return false;
        }
        self.0
            .retain(|_, t| now as f64 - *t <= BEACON_SKEW_MS as f64);
        self.0.insert(key, ts);
        true
    }
}

/// `presenceIn` after the signature check: the beacon without `e` and `role`, its
/// activity, reach, unarmed and untaken read cleanly (dropped when they aren't), and
/// `sigOk`. None when it isn't a presence beacon.
pub fn heard(opened: &Value, sig_ok: bool) -> Option<Value> {
    let o = opened.as_object()?;
    if o.get("type").and_then(Value::as_str) != Some("presence")
        || !o.get("from").is_some_and(Value::is_string)
    {
        return None;
    }
    let mut out: Map<String, Value> = o
        .iter()
        .filter(|(k, _)| {
            !matches!(
                k.as_str(),
                "e" | "role" | "activity" | "reach" | "unarmed" | "untaken"
            )
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    if let Some(a) = clean_activity(o.get("activity")) {
        out.insert("activity".into(), a);
    }
    if is_reach(o.get("reach")) {
        out.insert("reach".into(), o["reach"].clone());
    }
    for k in ["unarmed", "untaken"] {
        if let Some(u) = read_unarmed(o.get(k)) {
            out.insert(k.into(), u);
        }
    }
    out.insert("sigOk".into(), json!(sig_ok));
    Some(Value::Object(out))
}

/// listen.ts `signed`: a beacon to count, from an active member (not this seat, not a
/// probe), signed by the key the roster holds for that name.
pub fn signed(p: &Value, me: &str, roster: &[(String, String, bool)]) -> bool {
    let s = |k: &str| p.get(k).and_then(Value::as_str);
    s("client") != Some("probe")
        && s("from") != Some(me)
        && p.get("sigOk") == Some(&json!(true))
        && roster
            .iter()
            .find(|(name, _, active)| Some(name.as_str()) == s("from") && *active)
            .is_some_and(|(_, pk, _)| Some(pk.as_str()) == s("pk"))
}

/// listen.ts `kept`: the beacon without `sigOk`, with `readAt` only when it is a finite
/// number and `wake` only when it names a wake path.
pub fn kept(p: &Value) -> Value {
    let Some(o) = p.as_object() else {
        return p.clone();
    };
    let mut out = Map::new();
    for (k, v) in o {
        match k.as_str() {
            "sigOk" => {}
            "readAt" if finite(Some(v)).is_none() => {}
            "wake" if !crate::wake::is_wake_via(v) => {}
            _ => {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activity_keeps_only_clean_fields() {
        let a = json!({"state": "working", "tool": " Bash\n\n run ", "since": 5, "context": {"used": 10, "window": 0.5}, "x": 1});
        assert_eq!(
            clean_activity(Some(&a)).unwrap(),
            json!({"state": "working", "tool": "Bash  run", "since": 5, "context": {"used": 10}})
        );
        assert_eq!(
            clean_activity(Some(&json!({"state": "unknown", "tool": "x"}))).unwrap(),
            json!({"state": "unknown"})
        );
        assert!(clean_activity(Some(&json!({"state": "busy"}))).is_none());
        let long = "é".repeat(400);
        let cut = clean_activity(Some(&json!({"state": "idle", "limit": long}))).unwrap();
        assert_eq!(js::len(cut["limit"].as_str().unwrap()), 300);
    }

    #[test]
    fn an_idle_agent_keeps_what_became_of_its_command() {
        let command = |state: &str, c: Value| {
            clean_activity(Some(&json!({"state": state, "command": c})))
                .unwrap()
                .get("command")
                .cloned()
        };
        let waits = json!({"kind": "waits", "what": " Run\nthe tests ", "x": 1});
        assert_eq!(
            command("idle", waits.clone()),
            Some(json!({"kind": "waits", "what": "Run the tests"}))
        );
        assert_eq!(command("working", waits), None);
        let ended = json!({"kind": "ended", "after": 7_200_000});
        assert_eq!(command("idle", ended.clone()), Some(ended));
        for bad in [
            json!("waits"),
            json!({"kind": "waits", "what": " "}),
            json!({"kind": "ended"}),
            json!({"kind": "ended", "after": 0}),
            json!({"kind": "ended", "after": 1.5}),
            json!({"kind": "ended", "after": 1e12}),
            json!({"kind": "other", "what": "x"}),
        ] {
            assert_eq!(command("idle", bad.clone()), None, "{bad}");
        }
        let long = json!({"kind": "waits", "what": "x".repeat(300)});
        assert_eq!(command("idle", long).unwrap()["what"], "x".repeat(200));
        let smile = |n: usize| {
            let what = format!("{}😀", "x".repeat(n));
            command("idle", json!({"kind": "waits", "what": what})).unwrap()["what"].clone()
        };
        assert_eq!(smile(199), "x".repeat(199));
        assert_eq!(smile(198), format!("{}😀", "x".repeat(198)));
    }

    #[test]
    fn unarmed_needs_a_time_and_a_short_reason() {
        let ok = json!({"since": 3, "why": "no hook", "x": 1});
        assert_eq!(
            read_unarmed(Some(&ok)).unwrap(),
            json!({"since": 3, "why": "no hook"})
        );
        assert!(read_unarmed(Some(&json!({"since": 0, "why": "w"}))).is_none());
        assert!(read_unarmed(Some(&json!({"since": 1, "why": ""}))).is_none());
        assert!(read_unarmed(Some(&json!({"since": 1, "why": "w".repeat(301)}))).is_none());
    }

    #[test]
    fn a_replayed_or_stale_beacon_is_not_fresh() {
        let mut b = Beacons::default();
        let p = |ts: i64| json!({"pk": "K", "client": "daemon", "ts": ts});
        assert!(b.fresh(&p(1_000), true, 1_000));
        assert!(!b.fresh(&p(1_000), true, 1_001));
        assert!(b.fresh(&p(1_001), true, 1_002));
        assert!(b.fresh(&p(900), false, 1_002));
        assert!(!b.fresh(&p(1_000 + BEACON_SKEW_MS + 5), true, 0));
        assert!(!b.fresh(&json!({"pk": "K"}), true, 0));
    }

    #[test]
    fn heard_then_signed_then_kept() {
        let opened = json!({"v": 1, "type": "presence", "from": "ash", "client": "daemon", "ts": 5, "pk": "PA", "e": 2, "role": "x",
                            "reach": "running", "unarmed": {"since": 0, "why": "w"}, "readAt": 7, "wake": "nope"});
        let p = heard(&opened, true).unwrap();
        assert!(p.get("e").is_none() && p.get("role").is_none() && p.get("unarmed").is_none());
        assert_eq!(p["reach"], "running");
        let roster = vec![("ash".to_string(), "PA".to_string(), true)];
        assert!(signed(&p, "wren", &roster));
        assert!(!signed(&p, "ash", &roster));
        assert!(!signed(&p, "wren", &[("ash".into(), "PB".into(), true)]));
        assert!(!signed(&p, "wren", &[("ash".into(), "PA".into(), false)]));
        let k = kept(&p);
        assert!(k.get("sigOk").is_none() && k.get("wake").is_none());
        assert_eq!(k["readAt"], 7);
        assert!(heard(&json!({"type": "msg", "from": "a"}), true).is_none());
    }
}
