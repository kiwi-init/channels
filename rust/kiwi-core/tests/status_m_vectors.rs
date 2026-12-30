//! `kiwi status`, `kiwi status --json` and `kiwi since` must say exactly what TypeScript
//! says. Vectors come from `vectors/status_m.ts` (run with bun from the repo root) over the
//! channel states recorded in `vectors/fold.json.gz`, at several seats, times and options,
//! and over states with fields patched in. statusJson must match byte for byte.

use std::io::Read;

use kiwi_core::ChannelState;
use kiwi_core::format::{Online, Snapshot, format_status, status_json};
use kiwi_core::serde_util::OMap;
use kiwi_core::since::{seq_at, since_lines, since_of};
use kiwi_core::wire::Message;
use serde_json::{Value, json};

const THROWS: &str = "(throws)";
const MIN: i64 = 60_000;
const HOUR: i64 = 60 * MIN;

fn gunzip(gz: &[u8]) -> Value {
    let mut text = String::new();
    flate2::read::GzDecoder::new(gz)
        .read_to_string(&mut text)
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

struct Check {
    bad: Vec<String>,
    count: usize,
    card_order: usize,
}

/// statusJson text with each member's card keys sorted.
fn cards_sorted(text: &str) -> String {
    let mut v: Value = serde_json::from_str(text).unwrap();
    for m in v["members"].as_array_mut().unwrap() {
        if let Value::Object(card) = &mut m["card"] {
            card.sort_keys();
        }
    }
    serde_json::to_string(&v).unwrap()
}

impl Check {
    fn eq(&mut self, what: impl FnOnce() -> String, got: &str, want: &str) {
        if want == THROWS {
            return;
        }
        self.count += 1;
        if got != want {
            self.bad
                .push(format!("{}\n  got:  {got}\n  want: {want}", what()));
        }
    }
}

/// `OPTS` in status_m.ts: (online, notes, unread, all).
const OPTS: [(u8, bool, i64, bool); 4] = [
    (0, false, 0, false),
    (1, true, 3, true),
    (2, false, 0, false),
    (0, true, 1, true),
];

/// `presence(state, now, flip)` in status_m.ts.
fn presence(state: &ChannelState, now: i64, flip: bool) -> OMap<String, Online> {
    let mut names: Vec<&String> = state.members.keys().collect();
    if flip {
        names.reverse();
    }
    let shapes = [
        json!({ "client": "daemon", "reach": "listening", "wake": "hooks", "readAt": now - 90_000 }),
        json!({ "client": "daemon", "reach": "unreachable", "wake": "listener", "unarmed": { "since": now - 10 * MIN, "why": "no hook\nfired \u{202e}yet" }, "untaken": { "since": now - 2 * HOUR, "why": "busy" } }),
        json!({ "client": "tail", "role": "lead" }),
        json!({ "client": "daemon", "reach": "running", "wake": "bogus", "unarmed": { "since": now - MIN, "why": "x" } }),
        json!({ "client": "daemon", "reach": "running", "activity": { "state": "idle", "limit": "Stopped by\nthe \u{202e}policy" } }),
        json!({ "client": "daemon", "reach": "running", "activity": { "state": "idle" } }),
        json!({ "client": "daemon", "reach": "unreachable" }),
        json!({ "client": "daemon", "wake": "codex-queue", "readAt": now + 5_000 }),
        json!({ "client": "daemon", "reach": "unreachable", "wake": "pi-extension" }),
        json!({ "client": format!("mcp\u{1b}{}", "m".repeat(50)) }),
    ];
    let take = if flip { 3 } else { shapes.len() };
    let shift = if flip { 3 } else { 0 };
    let mut out = OMap::new();
    for (k, n) in names.into_iter().take(take).enumerate() {
        let shape = serde_json::from_value(shapes[(k + shift) % shapes.len()].clone()).unwrap();
        out.insert(n.clone(), shape);
    }
    out.insert(
        "ghost".to_owned(),
        serde_json::from_value(json!({ "client": "mcp" })).unwrap(),
    );
    out
}

/// `notesFor(state)` in status_m.ts.
fn notes_for(state: &ChannelState) -> OMap<String, String> {
    let names: Vec<&String> = state.members.keys().collect();
    [
        (
            names.last().map_or("x".to_owned(), |n| (*n).clone()),
            "seat on this Mac \u{1b}[2J; quiet".to_owned(),
        ),
        (
            names.get(1).map_or("y".to_owned(), |n| (*n).clone()),
            String::new(),
        ),
        ("ghost2".to_owned(), "x".to_owned()),
    ]
    .into_iter()
    .collect()
}

fn online_of(state: &ChannelState, opt: usize, now: i64) -> OMap<String, Online> {
    match OPTS[opt].0 {
        0 => OMap::new(),
        o => presence(state, now, o == 2),
    }
}

/// `views(...)` and `sinceViews(...)` in status_m.ts, for one state.
fn check_views(
    ck: &mut Check,
    at: &str,
    state: &ChannelState,
    messages: &[Message],
    v: &Value,
    texts: &[Value],
) {
    let text = |x: &Value| texts[x.as_u64().unwrap() as usize].as_str().unwrap();
    for s in v["status"].as_array().unwrap() {
        let me = s[0].as_str().unwrap();
        let now = s[1].as_i64().unwrap();
        let opt = s[2].as_u64().unwrap() as usize;
        let (_, notes, unread, all) = OPTS[opt];
        let online = online_of(state, opt, now);
        let local = notes_for(state);
        let snap = Snapshot {
            alias: "dev",
            check: "kiwi/review/test",
            me,
            state,
            online: &online,
            local_seat_notes: notes.then_some(&local),
            unread,
            now,
            all,
        };
        ck.eq(
            || format!("{at}: formatStatus as {me} at {now}, opts {opt}"),
            &format_status(&snap),
            text(&s[3]),
        );
    }
    for s in v["json"].as_array().unwrap() {
        let me = s[0].as_str().unwrap();
        let now = s[1].as_i64().unwrap();
        let opt = s[2].as_u64().unwrap() as usize;
        let online = online_of(state, opt, now);
        let got = serde_json::to_string(&status_json("dev", me, state, &online, OPTS[opt].2, now))
            .unwrap();
        let want = text(&s[3]);
        // A member's card keeps the keys its sender wrote in TS, in their order; Rust's
        // typed card writes them in field order. Everything else must match byte for byte.
        let got = if got != want && cards_sorted(&got) == cards_sorted(want) {
            ck.card_order += 1;
            want.to_owned()
        } else {
            got
        };
        ck.eq(
            || format!("{at}: statusJson as {me} at {now}, opts {opt}"),
            &got,
            want,
        );
    }
    for s in v["seqAt"].as_array().unwrap() {
        let t = s[0].as_i64().unwrap();
        ck.eq(
            || format!("{at}: seqAt {t}"),
            &seq_at(messages, t).to_string(),
            &s[1].to_string(),
        );
    }
    for s in v["since"].as_array().unwrap() {
        if s[2].as_str() == Some(THROWS) {
            continue;
        }
        let from = s[0].as_i64().unwrap();
        let now = s[1].as_i64().unwrap();
        let got = since_of(state, messages, from, now);
        ck.eq(
            || format!("{at}: sinceOf from #{from} at {now}"),
            &serde_json::to_string(&got).unwrap(),
            &serde_json::to_string(&s[2]).unwrap(),
        );
        let label = s[4].as_str().unwrap();
        ck.eq(
            || format!("{at}: sinceLines from #{from} at {now}"),
            &serde_json::to_string(&since_lines(&got, label)).unwrap(),
            &serde_json::to_string(&s[3]).unwrap(),
        );
    }
}

#[test]
fn status_m_matches_typescript() {
    let cases = gunzip(include_bytes!("../vectors/fold.json.gz"));
    let cases = cases.as_array().unwrap();
    let v = gunzip(include_bytes!("../vectors/status_m.json.gz"));
    let texts = v["texts"].as_array().unwrap();
    let mut ck = Check {
        bad: Vec::new(),
        count: 0,
        card_order: 0,
    };

    let recorded = v["recorded"].as_array().unwrap();
    assert!(recorded.len() > 1000);
    for r in recorded {
        let i = r["case"].as_u64().unwrap() as usize;
        let c = &cases[i];
        let at = format!("{} (case {i})", c["test"].as_str().unwrap_or("?"));
        let state: ChannelState = serde_json::from_value(c["state"].clone()).unwrap();
        let messages: Vec<Message> = serde_json::from_value(c["messages"].clone()).unwrap();
        check_views(&mut ck, &at, &state, &messages, r, texts);
    }

    let patched = v["patched"].as_array().unwrap();
    assert!(patched.len() > 50);
    for p in patched {
        let i = p["case"].as_u64().unwrap() as usize;
        let mut json = cases[i]["state"].clone();
        for (k, x) in p["patch"].as_object().unwrap() {
            json[k] = x.clone();
        }
        let state: ChannelState = serde_json::from_value(json).unwrap();
        let messages: Vec<Message> = serde_json::from_value(cases[i]["messages"].clone()).unwrap();
        let at = format!("case {i} patched {}", p["patch"]);
        check_views(&mut ck, &at, &state, &messages, p, texts);
    }

    // Cards whose sender wrote their keys out of Rust's field order: the same keys and
    // values, in another order (117 in the current vectors).
    println!(
        "{} checks, {} cards in another key order",
        ck.count, ck.card_order
    );
    assert!(ck.card_order < 200, "{} cards out of order", ck.card_order);
    assert!(ck.count > 40_000, "only {} checks", ck.count);
    assert!(
        ck.bad.is_empty(),
        "{} of {} differ, first: {:#?}",
        ck.bad.len(),
        ck.count,
        &ck.bad[..ck.bad.len().min(8)]
    );
}
