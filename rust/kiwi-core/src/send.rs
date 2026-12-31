//! Port of packages/core/src/client/send.ts: the pure half of `send()`, the refusals it
//! checks before building a payload and the payload it builds. Also the agent session's
//! `mayI` and `confirm()`'s "not accepted" line (src/agent/messaging.ts), which the session
//! checks around a send.
//!
//! Left to the caller, which does them after [`payload`] answers: whether a named room is
//! known (refetching rooms and history first), signing, sealing, slot and free ids, the
//! wake list, the POST or live-wire send, retries, and appending what the relay stored.
//! Images ride in [`SendOptions::imgs`] already stored (or inline when the relay can't hold
//! them): the caller stores them first, as images.ts `stored` does. The payload takes them
//! after `ev`, before `files`, as TS does.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::ChannelState;
use crate::js;
use crate::scopes::{describe_scopes, refusal_for};
use crate::state::people::{ON_HOLD, allowed_on_hold_parts, is_person};
use crate::wire::{
    CHOICE_MAX_LENGTH, CHOICES_MAX, CHOICES_MIN, DECISION_KINDS, EVENT_OPS_VERSION, GENERAL_ROOM,
    Kind, MAX_BODY_LENGTH, MAX_FILES, MAX_HOLDS, PROTOCOL_VERSION, file_attachment,
    is_decision_kind, truthy, well_formed_choices, well_formed_handoff, well_formed_holds,
};

pub use crate::wire::{
    SendAfter, decision_needs_step, malformation_of, well_formed_after, well_formed_send_id,
};

/// `opts.slot`: a named slot to take, for `ttl` milliseconds. Not on the payload: the
/// caller turns the name into a slot id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendSlot {
    pub name: String,
    pub ttl: i64,
}

/// `SendOptions`: what `send()` takes besides the body (see the module docs).
/// The JSON shape is TS's. Structured fields stay raw JSON, as the payload carries them;
/// [`payload`] checks them the way TS does.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SendOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direct: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<Vec<String>>,
    /// A `Kind`, as text: TS sends whatever it is given and `malformation_of` judges it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub re: Option<Vec<i64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ev: Option<Value>,
    /// Images as TS sends them: stored `{name, mime, ref}` or inline `{name, mime, data}`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imgs: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub esc: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub holds: Option<Vec<i64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub area: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_reply: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub check: Option<Value>,
    /// The message id; the caller's fresh id when missing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// The send id the relay dedupes retries by. Not on the payload.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub perm: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settled: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on: Option<i64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub dm: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub side: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub pick: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block: Option<Value>,
    /// Not on the payload: the caller's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slot: Option<SendSlot>,
    /// Not on the payload: the caller's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wake: Option<Vec<String>>,
    /// Not on the payload: the caller's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub free: Option<Vec<String>>,
    /// Not on the payload: the caller's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub occurrence: Option<String>,
    /// Checked here ([`well_formed_after`]); the route and `at` are the caller's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<SendAfter>,
}

/// `n.toLocaleString("en")` for a count: digits grouped by commas.
fn grouped(n: usize) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// A text option JS reads as true: present and not empty.
fn filled(x: Option<&String>) -> bool {
    x.is_some_and(|s| !s.is_empty())
}

/// `x?.length`, read as true: present and not empty.
fn some<T>(x: Option<&Vec<T>>) -> bool {
    x.is_some_and(|v| !v.is_empty())
}

fn strings(x: &[String]) -> Value {
    Value::Array(x.iter().cloned().map(Value::String).collect())
}

fn numbers(x: &[i64]) -> Value {
    Value::Array(x.iter().map(|&n| Value::from(n)).collect())
}

/// The refusals `send()` checks before it builds a payload, in its order, as the
/// `Rejected` text. Images aren't checked (they aren't in [`SendOptions`]).
pub fn refusal(body: &str, opts: &SendOptions) -> Option<String> {
    let o = opts;
    let ev = truthy(o.ev.as_ref());
    let handoff = truthy(o.handoff.as_ref());
    let n = js::len(body);
    if n > MAX_BODY_LENGTH {
        return Some(format!(
            "a message is at most {} characters; this one is {}",
            grouped(MAX_BODY_LENGTH),
            grouped(n)
        ));
    }
    if some(o.files.as_ref()) && ev {
        return Some("files go on a message, not an event".into());
    }
    if o.files.as_ref().map_or(0, Vec::len) > MAX_FILES {
        return Some(format!("at most {MAX_FILES} files per message"));
    }
    if o.files.iter().flatten().any(|f| !file_attachment(f)) {
        return Some("a file needs its stored pieces: store it with putFile first".into());
    }
    if handoff && (!o.esc || !o.handoff.as_ref().is_some_and(well_formed_handoff)) {
        return Some(
            "a browser handoff goes only on an escalation, with an https link, a vendor and an expiry"
                .into(),
        );
    }
    if let Some(choices) = &o.choices {
        if !o.esc || handoff || !well_formed_choices(Some(&strings(choices))) {
            return Some(format!(
                "options go only on an escalation without a browser link: {CHOICES_MIN} to {CHOICES_MAX} different ones, one line of up to {CHOICE_MAX_LENGTH} characters each"
            ));
        }
    }
    if decision_needs_step(o.choices.as_deref()) {
        return Some(
            "Done and Not yet ask a person to act, not decide, and give no command or link: use --step with --holds, --why, --needs-person and at least one --do, --run or --link"
                .into(),
        );
    }
    if let Some(holds) = &o.holds {
        if !o.esc || !well_formed_holds(Some(&numbers(holds))) {
            return Some(format!(
                "what an escalation holds is 1 to {MAX_HOLDS} task or ask numbers, on an escalation only"
            ));
        }
    }
    if filled(o.decision.as_ref()) && (!o.esc || !is_decision_kind(o.decision.as_deref())) {
        return Some(format!(
            "a decision's kind is one of {}, on an escalation only",
            DECISION_KINDS.join(", ")
        ));
    }
    if truthy(o.step.as_ref())
        && (!o.esc || ev || handoff || o.choices.is_some() || filled(o.decision.as_ref()))
    {
        return Some(
            "a step goes only on an escalation, without a decision kind, options or browser handoff"
                .into(),
        );
    }
    if truthy(o.step_reply.as_ref()) && (!some(o.re.as_ref()) || ev) {
        return Some("a step answer goes on a reply to its step".into());
    }
    if o.id.as_deref().is_some_and(|id| js::len(id) > 100) {
        return Some("a message id is at most 100 characters".into());
    }
    if o.cid.as_deref().is_some_and(|c| !well_formed_send_id(c)) {
        return Some("a send id is 16 to 64 letters, digits, - or _".into());
    }
    None
}

/// The payload `send()` builds, field for field in its order: `v`, `id`, `from`, `ops`,
/// then each optional field as `opts` allows it, then `ts`. Unchecked: see [`payload`].
pub fn build(me: &str, body: &str, opts: &SendOptions, id: &str, ts: i64) -> Map<String, Value> {
    let o = opts;
    let ev = truthy(o.ev.as_ref());
    let replied = some(o.re.as_ref());
    let esc = o.esc && !ev;
    let mut p = Map::new();
    let mut put = |k: &str, v: Value| {
        p.insert(k.into(), v);
    };
    put("v", PROTOCOL_VERSION.into());
    put("id", o.id.as_deref().unwrap_or(id).into());
    put("from", me.into());
    put("ops", EVENT_OPS_VERSION.into());
    if let Some(to) = o.to.as_ref().filter(|t| !t.is_empty()) {
        put("to", strings(to));
    }
    let kind = o
        .kind
        .clone()
        .unwrap_or_else(|| if ev { "event" } else { "msg" }.into());
    put("kind", kind.into());
    put("body", body.into());
    if let Some(re) = o.re.as_ref().filter(|r| !r.is_empty()) {
        put("re", numbers(re));
    }
    if let Some(e) = o.ev.as_ref().filter(|_| ev) {
        put("ev", e.clone());
    }
    if let Some(imgs) = o.imgs.as_ref().filter(|i| !i.is_empty()) {
        put("imgs", Value::Array(imgs.clone()));
    }
    if let Some(files) = o.files.as_ref().filter(|f| !f.is_empty()) {
        put("files", Value::Array(files.clone()));
    }
    if let Some(room) = o.room.as_ref() {
        if !room.is_empty() && room != GENERAL_ROOM && !ev {
            put("room", room.as_str().into());
        }
    }
    if esc {
        put("esc", true.into());
    }
    if let Some(h) = o.handoff.as_ref().filter(|h| esc && truthy(Some(h))) {
        put("handoff", h.clone());
    }
    if let Some(c) = o.choices.as_ref().filter(|_| esc) {
        put("choices", strings(c));
    }
    if let Some(h) = o.holds.as_ref().filter(|h| esc && !h.is_empty()) {
        put("holds", numbers(h));
    }
    if let Some(d) = o.decision.as_ref().filter(|d| esc && !d.is_empty()) {
        put("decision", d.as_str().into());
    }
    if let Some(a) = o.area.as_ref().filter(|a| esc && !a.is_empty()) {
        put("area", a.as_str().into());
    }
    if let Some(s) = o.step.as_ref().filter(|s| esc && truthy(Some(s))) {
        put("step", s.clone());
    }
    if let Some(c) = o.check.as_ref().filter(|c| esc && truthy(Some(c))) {
        put("check", c.clone());
    }
    if let Some(r) = o
        .step_reply
        .as_ref()
        .filter(|r| truthy(Some(r)) && replied && !ev)
    {
        put("stepReply", r.clone());
    }
    if let Some(x) = o
        .permission
        .as_ref()
        .filter(|x| esc && o.choices.is_some() && truthy(Some(x)))
    {
        put("permission", x.clone());
    }
    if let Some(x) = o
        .perm
        .as_ref()
        .filter(|x| truthy(Some(x)) && replied && !ev)
    {
        put("perm", x.clone());
    }
    if let Some(x) = o
        .settled
        .as_ref()
        .filter(|x| truthy(Some(x)) && replied && !ev)
    {
        put("settled", x.clone());
    }
    if let Some(t) = o.task.filter(|&t| t != 0 && !ev) {
        put("task", t.into());
    }
    if let Some(n) = o.on {
        put("on", n.into());
    }
    if o.dm && !ev && o.to.as_ref().is_some_and(|t| t.len() == 1) {
        put("dm", true.into());
    }
    if o.side && replied && !ev {
        put("side", true.into());
    }
    if o.pick && replied && !ev {
        put("pick", true.into());
    }
    if let Some(b) = o.block.as_ref().filter(|b| truthy(Some(b)) && !ev) {
        put("block", b.clone());
    }
    put("ts", ts.into());
    p
}

/// What `send()` would sign for `me`, or the `Rejected` text it throws first: its
/// [`refusal`]s, then the payload [`build`] makes, refused when [`malformation_of`] finds
/// fault with it, then a malformed `after` ([`well_formed_after`]). `id` is the fresh id
/// used when `opts.id` is missing; `ts` is now, in Unix milliseconds.
///
/// None of these checks reads channel state. The caller does the rest: refuses a room it
/// doesn't know (`this app doesn't know a room …`, after refetching), then signs, seals and
/// posts.
pub fn payload(
    me: &str,
    body: &str,
    opts: &SendOptions,
    id: &str,
    ts: i64,
) -> Result<Map<String, Value>, String> {
    if let Some(why) = refusal(body, opts) {
        return Err(why);
    }
    let p = build(me, body, opts, id, ts);
    let p = Value::Object(p);
    if let Some(why) = malformation_of(&p) {
        return Err(format!("{why}; nothing was sent"));
    }
    if opts.after.as_ref().is_some_and(|a| !well_formed_after(a)) {
        return Err(
            "a send on a known head names that head and the time it was judged at as whole numbers"
                .into(),
        );
    }
    match p {
        Value::Object(p) => Ok(p),
        _ => unreachable!("built as an object"),
    }
}

/// `mayI(m)` (src/agent/messaging.ts): whether `me` may send a message of `kind` with `ev`
/// to `to`, or the `Rejected` text why not: the owner's scopes first, then the channel's
/// hold, which leaves an agent only hello, release and messages to people.
pub fn may_i(
    state: &ChannelState,
    me: &str,
    kind: &str,
    ev: Option<&Value>,
    to: &[String],
) -> Option<String> {
    let seat = state.members.get(me);
    let op = ev.and_then(|e| e.get("op")).and_then(Value::as_str);
    if let Some(seat) = seat {
        // A kind this build doesn't know reads as a chat kind, as in TS.
        let k: Kind = serde_json::from_value(Value::String(kind.into())).unwrap_or(Kind::Msg);
        if let Some(why) = refusal_for(&seat.scopes, k, op) {
            let may = if seat.scopes.is_empty() {
                "only read".to_owned()
            } else {
                describe_scopes(&seat.scopes)
            };
            return Some(format!(
                "the owner hasn't let you do that: you {why} here (you may {may})"
            ));
        }
    }
    let hold = state.hold.as_ref()?;
    let person = |n: &str| state.members.get(n).is_some_and(is_person);
    if op != Some("member.gone")
        && seat.is_some_and(|s| !is_person(s))
        && !allowed_on_hold_parts(kind, op, Some(to), person)
    {
        let note = hold
            .note
            .as_deref()
            .filter(|n| !n.is_empty())
            .map(|n| format!(" ({n})"))
            .unwrap_or_default();
        return Some(format!(
            "{ON_HOLD}{note}. Stop work and wait; answer people if they ask you something."
        ));
    }
    None
}

/// `confirm(seq)`'s refusal when every member's app drops the sent message as malformed.
pub fn not_accepted(seq: i64) -> String {
    format!("#{seq} was not accepted: every member's app drops it as malformed, so nothing changed")
}

#[cfg(test)]
mod tests {
    //! The refusals send() checks (the TS tests reach them through the CLI and a relay:
    //! test/handoff.test.ts "the flags are refused where they don't fit" and "step cards and
    //! Done/Not-yet decisions without the how are refused", test/malformed-send.test.ts, and
    //! test/malformed-confirm.test.ts for the not-accepted line), and the payload's shape.
    use super::*;
    use serde_json::json;

    const ID: &str = "00000000-0000-4000-8000-000000000000";
    const TS: i64 = 1_765_000_000_000;

    fn opts(v: Value) -> SendOptions {
        serde_json::from_value(v).unwrap()
    }

    fn refused(body: &str, o: Value) -> String {
        payload("dev", body, &opts(o), ID, TS).unwrap_err()
    }

    fn built(o: Value) -> Value {
        Value::Object(payload("dev", "hi", &opts(o), ID, TS).unwrap())
    }

    fn handoff() -> Value {
        json!({ "url": "https://example.com/tab", "vendor": "example.com", "expiresAt": 1_797_373_752_564_i64 })
    }

    fn file() -> Value {
        json!({ "name": "notes.txt", "mime": "text/plain", "size": 12, "pieces": [{ "id": "f".repeat(64), "key": "k", "size": 12 }] })
    }

    #[test]
    fn a_plain_message_is_built_in_the_wire_order() {
        let p = built(json!({ "to": ["ana"], "dm": true, "re": [3], "task": 4, "room": "r1" }));
        assert_eq!(
            p.to_string(),
            json!({ "v": 1, "id": ID, "from": "dev", "ops": EVENT_OPS_VERSION, "to": ["ana"], "kind": "msg", "body": "hi", "re": [3], "room": "r1", "task": 4, "dm": true, "ts": TS })
                .to_string()
        );
        assert!(crate::wire::well_formed(&p));
    }

    #[test]
    fn an_event_drops_what_only_a_message_carries() {
        let p = built(
            json!({ "ev": { "op": "hello" }, "room": "r1", "esc": true, "task": 4, "id": "m-1" }),
        );
        assert_eq!(
            p.to_string(),
            json!({ "v": 1, "id": "m-1", "from": "dev", "ops": EVENT_OPS_VERSION, "kind": "event", "body": "hi", "ev": { "op": "hello" }, "ts": TS })
                .to_string()
        );
    }

    #[test]
    fn an_escalation_carries_its_options_holds_and_kind() {
        let p = built(
            json!({ "esc": true, "choices": ["A: keep", "B: rebuild"], "holds": [7, 18], "decision": "taste", "area": "infra", "room": "general" }),
        );
        assert_eq!(p["esc"], json!(true));
        assert_eq!(p["holds"], json!([7, 18]));
        assert_eq!(p["area"], json!("infra"));
        assert!(p.get("room").is_none());
    }

    #[test]
    fn each_refusal_has_its_text() {
        assert_eq!(
            refused(&"x".repeat(100_001), json!({})),
            "a message is at most 100,000 characters; this one is 100,001"
        );
        assert_eq!(
            refused("hi", json!({ "files": [file()], "ev": { "op": "hello" } })),
            "files go on a message, not an event"
        );
        assert_eq!(
            refused("hi", json!({ "files": vec![file(); 9] })),
            "at most 8 files per message"
        );
        assert_eq!(
            refused("hi", json!({ "files": [{ "name": "x" }] })),
            "a file needs its stored pieces: store it with putFile first"
        );
        let link = "a browser handoff goes only on an escalation, with an https link, a vendor and an expiry";
        assert_eq!(refused("hi", json!({ "handoff": handoff() })), link);
        let mut bad = handoff();
        bad["url"] = json!("http://live.example.com/x");
        assert_eq!(refused("hi", json!({ "esc": true, "handoff": bad })), link);
        let options = "options go only on an escalation without a browser link: 2 to 6 different ones, one line of up to 200 characters each";
        assert_eq!(
            refused("hi", json!({ "esc": true, "choices": ["A"] })),
            options
        );
        assert_eq!(
            refused("hi", json!({ "esc": true, "choices": ["Keep", "keep"] })),
            options
        );
        assert_eq!(refused("hi", json!({ "choices": ["A", "B"] })), options);
        assert_eq!(
            refused(
                "hi",
                json!({ "esc": true, "handoff": handoff(), "choices": ["A", "B"] })
            ),
            options
        );
        let disguised = refused(
            "hi",
            json!({ "esc": true, "choices": ["A: Done", "B: Not yet"] }),
        );
        assert!(disguised.contains("give no command or link"));
        assert!(disguised.contains("use --step"));
        let holds =
            "what an escalation holds is 1 to 20 task or ask numbers, on an escalation only";
        assert_eq!(refused("hi", json!({ "holds": [7] })), holds);
        assert_eq!(refused("hi", json!({ "esc": true, "holds": [] })), holds);
        assert_eq!(
            refused("hi", json!({ "esc": true, "decision": "vibes" })),
            "a decision's kind is one of intent, taste, irreversible, scope, choice, on an escalation only"
        );
        assert_eq!(
            refused(
                "hi",
                json!({ "esc": true, "holds": [2], "decision": "taste", "step": { "why": "w", "needsPerson": "p", "do": ["x"] } })
            ),
            "a step goes only on an escalation, without a decision kind, options or browser handoff"
        );
        assert_eq!(
            refused("hi", json!({ "stepReply": { "outcome": "done" } })),
            "a step answer goes on a reply to its step"
        );
        assert_eq!(
            refused("hi", json!({ "id": "x".repeat(101) })),
            "a message id is at most 100 characters"
        );
        assert_eq!(
            refused("hi", json!({ "cid": "short" })),
            "a send id is 16 to 64 letters, digits, - or _"
        );
        assert_eq!(
            refused("hi", json!({ "after": { "head": -1, "at": 0 } })),
            "a send on a known head names that head and the time it was judged at as whole numbers"
        );
    }

    #[test]
    fn a_landing_note_over_500_characters_is_refused_before_sending() {
        let ev = json!({ "op": "task.landed", "task": 1, "step": "s1", "note": "x".repeat(501) });
        assert_eq!(
            refused("", json!({ "kind": "event", "ev": ev })),
            "a landing note is at most 500 characters; this one is 501; nothing was sent"
        );
        let ev = json!({ "op": "task.landed", "task": 1, "step": "s1", "note": "x".repeat(500) });
        assert!(
            payload(
                "dev",
                "",
                &opts(json!({ "kind": "event", "ev": ev })),
                ID,
                TS
            )
            .is_ok()
        );
    }

    #[test]
    fn a_message_every_app_drops_was_not_accepted() {
        assert_eq!(
            not_accepted(12),
            "#12 was not accepted: every member's app drops it as malformed, so nothing changed"
        );
    }

    #[test]
    fn counts_are_grouped_by_thousands() {
        assert_eq!(grouped(0), "0");
        assert_eq!(grouped(999), "999");
        assert_eq!(grouped(1000), "1,000");
        assert_eq!(grouped(1_234_567), "1,234,567");
    }
}
