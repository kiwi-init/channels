//! The hook answers' text and budgets must match TypeScript exactly. Vectors come from
//! `vectors/hooks_k.ts` (run with bun from the repo root, see its header) over the channel
//! states and messages recorded in `vectors/fold.json.gz` and made-up inputs.
//!
//! Texts over 400 UTF-16 units are stored as their length and an FNV-1a hash of their
//! UTF-16 units. TS texts have lone surrogate halves (a slice through an emoji) dropped,
//! as the Rust port drops the whole character.

use std::io::Read;

use kiwi_core::ChannelState;
use kiwi_core::hook_text::answer::{
    Answered, CLIP_MIN, LISTENER_ASKS, ListenerAsk, Unread, background_tasks, context_nudge_text,
    cursor_follow, cursor_stop_followup, fit_reminder, fitting, fresh_at, grok_listen_commands,
    grok_monitor_joins, grok_monitor_listens, grok_shell_listens, hand_over, hook_output,
    kimi_reason, last_reminder, next_listener_ask, notice_kind, printed, prompt_head,
    rearm_reminder, seat_budget, start_budgets, start_context, stop_head, stop_lines_head,
    stop_reason, stop_style, stop_unread_max, unread_text, with_handed,
};
use kiwi_core::hook_text::checkpoint_ask::{owed_mark, owed_text};
use kiwi_core::hook_text::context_line::{crossing, nudge_short, nudge_text, open_tasks_of};
use kiwi_core::hook_text::docs::{DocWakeItem, doc_wake_line};
use kiwi_core::hook_text::persona_line::{persona_change, persona_mark};
use kiwi_core::hook_text::reach::{
    GROK_LISTENER_ENDS, GROK_SHOWS, ReachFacts, how_messages_reach_you, run_in_background,
    start_listener, wake_yourself, woken_by,
};
use kiwi_core::state::checkpoint_asks::{Owed, owed_by};
use kiwi_core::state::{CheckpointAsk, Persona};
use kiwi_core::wake::{
    PullSeat, WakeCommand, WakeExtensions, WakeHarness, WakeRecord, WakeVia, as_option,
    channel_option, is_wake_via, listened_path, pulled_path, pulls_wake, read_wake_seat, via_of,
    wake_argv, wake_key, wake_path, wake_prompt, wake_words, wakes_in_session,
};
use kiwi_core::wire::Message;
use serde_json::{Value, json};

fn gunzip(gz: &[u8]) -> Value {
    let mut text = String::new();
    flate2::read::GzDecoder::new(gz)
        .read_to_string(&mut text)
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

fn len16(s: &str) -> usize {
    s.encode_utf16().count()
}

fn fnv(s: &str) -> String {
    let mut h: u32 = 0x811c_9dc5;
    for u in s.encode_utf16() {
        h ^= u as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    format!("{h:x}")
}

/// `txt` in hooks_k.ts.
fn txt(s: &str) -> Value {
    if len16(s) > 400 {
        json!({ "len": len16(s), "h": fnv(s) })
    } else {
        Value::String(s.to_owned())
    }
}

fn opt(s: Option<String>) -> Value {
    s.map_or(Value::Null, Value::String)
}

struct Check {
    bad: Vec<String>,
    count: usize,
}

impl Check {
    fn eq(&mut self, what: impl FnOnce() -> String, got: Value, want: &Value) {
        self.count += 1;
        if got != *want {
            let short = |v: &Value| {
                let s = v.to_string();
                if s.len() > 600 {
                    format!("{}…", &s[..s.floor_char_boundary_compat(600)])
                } else {
                    s
                }
            };
            self.bad.push(format!(
                "{}\n  got:  {}\n  want: {}",
                what(),
                short(&got),
                short(want)
            ));
        }
    }

    fn done(self, what: &str, at_least: usize) {
        assert!(
            self.bad.is_empty(),
            "{} of {} {what} cases differ from TypeScript:\n{}",
            self.bad.len(),
            self.count,
            self.bad[..self.bad.len().min(20)].join("\n")
        );
        assert!(self.count >= at_least, "only {} {what} cases", self.count);
        eprintln!("{what}: {} cases match", self.count);
    }
}

trait FloorBoundary {
    fn floor_char_boundary_compat(&self, i: usize) -> usize;
}

impl FloorBoundary for String {
    fn floor_char_boundary_compat(&self, mut i: usize) -> usize {
        while !self.is_char_boundary(i) {
            i -= 1;
        }
        i
    }
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap()
}

fn i(v: &Value) -> i64 {
    v.as_i64().unwrap()
}

fn ids(v: &Value) -> Vec<i64> {
    v.as_array().unwrap().iter().map(i).collect()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| s(x).to_owned())
        .collect()
}

fn harness(v: &Value) -> Option<WakeHarness> {
    v.as_str().map(|h| WakeHarness::parse(h).unwrap())
}

fn from<T: serde::de::DeserializeOwned>(v: &Value) -> T {
    serde_json::from_value(v.clone()).unwrap()
}

fn to<T: serde::Serialize>(x: T) -> Value {
    serde_json::to_value(x).unwrap()
}

/// `oddRe` in hooks_k.ts: a `re` that isn't an array of whole numbers.
fn odd_re(m: &Value) -> bool {
    match m.get("re") {
        None => false,
        Some(Value::Array(xs)) => !xs.iter().all(|n| n.is_i64() || n.is_u64()),
        Some(_) => true,
    }
}

#[test]
fn recorded_states_match_typescript() {
    let cases = gunzip(include_bytes!("../vectors/fold.json.gz"));
    let v = gunzip(include_bytes!("../vectors/hooks_k.json.gz"));
    let doc_sets: Vec<Vec<DocWakeItem>> = from(&v["docSets"]);
    let mut ck = Check {
        bad: Vec::new(),
        count: 0,
    };
    let mut unread_checked = 0;
    let recorded = v["recorded"].as_array().unwrap();
    assert!(recorded.len() > 1000);
    for r in recorded {
        let ci = r["case"].as_u64().unwrap() as usize;
        let c = &cases[ci];
        let test = c["test"].as_str().unwrap_or("?");
        let state: ChannelState = from(&c["state"]);
        let now = i(&r["now"]);
        let mc = s(&r["mc"]);
        let msgs: Vec<Message> = c["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| !odd_re(m))
            .map(from)
            .collect();
        for (si, seat) in r["seats"].as_array().unwrap().iter().enumerate() {
            let me = s(&seat["me"]);
            let at = || format!("{test} (case {ci}) seat {me}");
            ck.eq(
                || format!("{}: openTasksOf", at()),
                to(open_tasks_of(&state, me)),
                &seat["open"],
            );
            let used = i(&seat["used"]);
            let tasks = ids(&seat["tasks"]);
            let lead = seat["lead"].as_bool().unwrap();
            ck.eq(
                || format!("{}: nudgeText", at()),
                opt(nudge_text(used, &tasks, mc, lead)),
                &seat["nudge"][0],
            );
            ck.eq(
                || format!("{}: nudgeShort", at()),
                opt(nudge_short(&tasks, mc, lead)),
                &seat["nudge"][1],
            );
            for (k, when) in [now, now + 2 * 24 * 60 * 60_000].into_iter().enumerate() {
                let got = owed_by(&state, me, when).map(|o| {
                    json!({
                        "tasks": o.tasks,
                        "lead": o.lead,
                        "seq": o.ask.seq,
                        "mark": owed_mark(&o),
                        "text": owed_text(&o, mc),
                    })
                });
                ck.eq(
                    || format!("{}: owed at {when}", at()),
                    got.unwrap_or(Value::Null),
                    &seat["owed"][k],
                );
            }
            let p = state.members.get(me).and_then(|m| m.persona.as_ref());
            let mark = persona_mark(p);
            ck.eq(
                || format!("{}: personaMark", at()),
                Value::String(mark.clone()),
                &seat["persona"]["mark"],
            );
            let mut n = 0;
            for told in [None, Some("none"), Some(mark.as_str()), Some("x")] {
                for max in [2_000, 200, 40] {
                    ck.eq(
                        || format!("{}: personaChange({told:?}, {max})", at()),
                        opt(persona_change(told, p, mc, max)),
                        &seat["persona"]["change"][n],
                    );
                    n += 1;
                }
            }
            let picked = match si {
                0 => &msgs[..],
                1 => &msgs[msgs.len().saturating_sub(3)..],
                _ => &msgs[msgs.len().saturating_sub(12)..],
            };
            assert_eq!(picked.len() as i64, i(&seat["picked"]));
            let docs = &doc_sets[seat["docs"].as_u64().unwrap() as usize];
            let to = kiwi_core::request::Reader {
                state: &state,
                me,
                now,
                mc,
            };
            for u in seat["unread"].as_array().unwrap() {
                if u.is_null() {
                    continue;
                }
                let max = i(&u["max"]);
                let got = unread_text(picked, picked, docs, &to, max);
                unread_checked += 1;
                ck.eq(
                    || format!("{}: unreadText({max})", at()),
                    json!({ "max": max, "text": txt(&got.text), "messages": got.messages }),
                    u,
                );
            }
        }
    }
    assert!(unread_checked > 10_000, "only {unread_checked} hand-overs");
    ck.done("recorded-state", 100_000);
}

#[test]
fn made_up_inputs_match_typescript() {
    let v = gunzip(include_bytes!("../vectors/hooks_k.json.gz"));
    let mut ck = Check {
        bad: Vec::new(),
        count: 0,
    };
    let each = |k: &str| v[k].as_array().unwrap().clone();

    // persona-line
    for c in each("personas") {
        let p: Option<Persona> = from(&c["p"]);
        let mark = persona_mark(p.as_ref());
        ck.eq(|| format!("personaMark {p:?}"), json!(mark), &c["mark"]);
        for (k, told) in [None, Some("none"), Some(mark.as_str()), Some("junk")]
            .into_iter()
            .enumerate()
        {
            for (n, max) in [0, 1, 20, 40, 80, 300, 2_000].into_iter().enumerate() {
                ck.eq(
                    || format!("personaChange({told:?}, {p:?}, {max})"),
                    opt(persona_change(told, p.as_ref(), "kiwi -c ü --as x", max)),
                    &c["change"][k][n],
                );
            }
        }
    }

    // checkpoint-ask
    for c in each("owed") {
        let ask: CheckpointAsk = from(&c["ask"]);
        let owed = Owed {
            ask: &ask,
            tasks: ids(&c["tasks"]),
            lead: c["lead"].as_bool().unwrap(),
        };
        ck.eq(
            || format!("owedMark {c}"),
            json!(owed_mark(&owed)),
            &c["mark"],
        );
        ck.eq(
            || format!("owedText {c}"),
            opt(owed_text(&owed, "kiwi --as ana")),
            &c["text"],
        );
    }

    // context-line
    for c in each("crossings") {
        let got = crossing(c["used"].as_i64(), c["over"].as_bool().unwrap());
        ck.eq(|| format!("crossing {c}"), to(got), &c["out"]);
    }
    for c in each("nudges") {
        let used = i(&c["used"]);
        let tasks = ids(&c["tasks"]);
        let lead = c["lead"].as_bool().unwrap();
        let mc = s(&c["mc"]);
        let at = || format!("nudge {used} {tasks:?} {lead} {mc}");
        ck.eq(at, opt(nudge_text(used, &tasks, mc, lead)), &c["text"]);
        ck.eq(at, opt(nudge_short(&tasks, mc, lead)), &c["short"]);
        for (k, budget) in [0, 100, 200, 300, 600].into_iter().enumerate() {
            ck.eq(
                || format!("{} fit {budget}", at()),
                opt(context_nudge_text(used, &tasks, mc, lead, budget)),
                &c["fit"][k],
            );
        }
    }

    // answer: follow-ups, reminders, stop budgets
    for c in each("followups") {
        let got = cursor_stop_followup(
            s(&c["alias"]),
            s(&c["mc"]),
            c["unread"].as_bool().unwrap(),
            c["max"].as_i64(),
        );
        ck.eq(|| format!("cursorStopFollowup {c}"), opt(got), &c["out"]);
    }
    for c in each("reminders") {
        let alias = s(&c["alias"]);
        let mc = s(&c["mc"]);
        let r = rearm_reminder(alias, mc, harness(&c["harness"]));
        ck.eq(
            || format!("rearm {alias} {mc} {}", c["harness"]),
            to(&r),
            &c["r"],
        );
        let head = stop_head(alias, mc);
        for f in c["fit"].as_array().unwrap() {
            let budget = i(&f["budget"]);
            let at = || format!("reminder {alias} {mc} {} at {budget}", c["harness"]);
            let rem = fit_reminder(r.as_ref(), budget);
            ck.eq(at, opt(rem.clone()), &f["rem"]);
            let max = stop_unread_max(&head, rem.as_deref(), budget);
            ck.eq(at, json!(max), &f["max"]);
            let unread = if max > 0 {
                "u".repeat(max.min(50) as usize)
            } else {
                String::new()
            };
            ck.eq(
                at,
                txt(&stop_reason(&head, &unread, rem.as_deref())),
                &f["reason"],
            );
            for (k, unread) in [true, false].into_iter().enumerate() {
                ck.eq(
                    at,
                    json!(cursor_follow(alias, mc, unread, r.as_ref(), budget)),
                    &f["follow"][k],
                );
            }
        }
    }
    for c in each("stopMaxes") {
        ck.eq(
            || format!("stopUnreadMax {c}"),
            json!(stop_unread_max(
                s(&c["head"]),
                c["rem"].as_str(),
                i(&c["budget"])
            )),
            &c["max"],
        );
    }
    for c in each("reasons") {
        ck.eq(
            || format!("stopReason {c}"),
            json!(stop_reason(
                s(&c["head"]),
                s(&c["unread"]),
                c["rem"].as_str()
            )),
            &c["out"],
        );
    }

    // answer: hand-over
    for c in each("fittings") {
        let lines = strings(&c["lines"]);
        let max = i(&c["max"]);
        ck.eq(
            || format!("fitting {} lines at {max}", lines.len()),
            to(fitting(&lines, max)),
            &c["out"],
        );
    }
    let unreads: Vec<Vec<Unread>> = from(&v["unreads"]);
    for c in each("handOvers") {
        let u = c["u"].as_u64().unwrap() as usize;
        let max = i(&c["max"]);
        let mc = s(&c["mc"]);
        let h = hand_over(&unreads[u], max, mc);
        ck.eq(
            || format!("handOver list {u} at {max} for {mc}"),
            json!({ "u": u, "mc": mc, "max": max, "count": h.count, "text": txt(&h.text) }),
            &c,
        );
    }
    assert_eq!(CLIP_MIN, 1_000);
    for c in each("handeds") {
        ck.eq(
            || format!("withHanded {c}"),
            json!(with_handed(s(&c["text"]), c["note"].as_str())),
            &c["out"],
        );
    }

    // answer: the seat's share and session start
    for c in each("seatBudgets") {
        ck.eq(
            || format!("seatBudget {c}"),
            json!(seat_budget(i(&c["seats"]))),
            &c["out"],
        );
    }
    for c in each("starts") {
        let alias = s(&c["alias"]);
        let budget = i(&c["budget"]);
        let brief = i(&c["brief"]);
        let b = start_budgets(alias, budget, brief);
        let unreads: Vec<i64> = [0, 1, b.reentry, 3_000]
            .into_iter()
            .map(|u| b.unread(u))
            .collect();
        let reentry = (b.reentry != 0).then(|| "r".repeat(b.reentry.min(30) as usize));
        let unread_max = b.unread(reentry.as_deref().map_or(0, |r| r.len() as i64));
        let text = start_context(
            alias,
            &"x".repeat(brief.clamp(0, 40) as usize),
            reentry.as_deref(),
            &if unread_max > 0 {
                "u".repeat(unread_max.min(30) as usize)
            } else {
                String::new()
            },
        );
        ck.eq(
            || format!("startBudgets {alias} {budget} {brief}"),
            json!({ "alias": alias, "budget": budget, "brief": brief, "reentry": b.reentry, "unreads": unreads, "text": text }),
            &c,
        );
    }
    for c in each("startTexts") {
        ck.eq(
            || format!("startContext {c}"),
            json!(start_context(
                s(&c["alias"]),
                s(&c["brief"]),
                c["reentry"].as_str(),
                s(&c["unread"])
            )),
            &c["out"],
        );
    }
    for c in each("heads") {
        let alias = s(&c["alias"]);
        ck.eq(
            || format!("promptHead {alias}"),
            json!(prompt_head(alias)),
            &c["prompt"],
        );
        ck.eq(
            || format!("stopHead {alias}"),
            json!(stop_head(alias, s(&c["mc"]))),
            &c["stop"],
        );
        ck.eq(
            || format!("stop lines head {alias}"),
            json!(stop_lines_head(alias)),
            &c["lines"],
        );
    }

    // answer: envelopes and kinds
    for c in each("envelopes") {
        let answers: Vec<Answered> = from(&c["answers"]);
        ck.eq(
            || format!("hookOutput {}", c["answers"]),
            opt(hook_output(&answers)),
            &c["out"],
        );
        ck.eq(
            || format!("kimiReason {}", c["answers"]),
            json!(kimi_reason(&answers)),
            &c["kimi"],
        );
        ck.eq(
            || format!("printed {}", c["answers"]),
            json!(printed(&answers).len()),
            &c["printed"],
        );
    }
    for c in each("kinds") {
        let got = notice_kind(s(&c["event"]), &c["input"], harness(&c["harness"]));
        ck.eq(|| format!("noticeKind {c}"), to(got), &c["out"]);
    }
    for c in each("styles") {
        ck.eq(
            || format!("stopStyle {}", c["input"]),
            to(stop_style(&c["input"])),
            &c["style"],
        );
        ck.eq(
            || format!("freshAt {}", c["input"]),
            to(fresh_at(&c["input"], 1_234)),
            &c["fresh"],
        );
    }

    // answer: Grok's background tasks
    let commands: Vec<Vec<String>> = from(&v["seatCommands"]);
    let asks = &v["listenerAsks"];
    ck.eq(|| "LISTENER_ASKS".into(), to(LISTENER_ASKS), &asks["most"]);
    ck.eq(
        || "lastReminder".into(),
        to(last_reminder(&kiwi_core::hook_text::answer::Reminder {
            full: "whole\nü".into(),
            short: "short".into(),
        })),
        &asks["last"],
    );
    for c in asks["next"].as_array().unwrap() {
        ck.eq(
            || format!("nextListenerAsk {}", c["mark"]),
            match next_listener_ask(c["mark"].as_str()) {
                ListenerAsk::Ask(n) => to(n),
                ListenerAsk::Enough => json!("enough"),
                ListenerAsk::Uncounted => json!("uncounted"),
            },
            &c["out"],
        );
    }
    for c in each("grok") {
        let raw = if c["raw"] == json!("(undefined)") {
            Value::Null
        } else {
            c["raw"].clone()
        };
        let tasks = background_tasks(&raw);
        ck.eq(|| format!("backgroundTasks {raw}"), to(&tasks), &c["tasks"]);
        for (k, cmds) in commands.iter().enumerate() {
            ck.eq(
                || format!("grokMonitorListens {raw} {cmds:?}"),
                to(tasks.as_ref().map(|t| grok_monitor_listens(t, cmds))),
                &c["listens"][k],
            );
            ck.eq(
                || format!("grokShellListens {raw} {cmds:?}"),
                to(grok_shell_listens(&raw, cmds)),
                &c["shell"][k],
            );
        }
        ck.eq(
            || format!("grokMonitorJoins {raw}"),
            to(tasks.as_ref().map(|t| grok_monitor_joins(t))),
            &c["joins"],
        );
    }
    for c in each("listenCommands") {
        ck.eq(
            || format!("listen commands {c}"),
            to(grok_listen_commands(
                s(&c["mc"]),
                s(&c["bin"]),
                s(&c["alias"]),
                s(&c["as"]),
            )),
            &c["out"],
        );
    }

    // reach
    for c in each("reach") {
        let h = harness(&c["harness"]);
        let record = h.map(|h| WakeRecord {
            harness: Some(h),
            session: c["session"].as_str().map(str::to_owned),
            tmux_pane: c["pane"].as_str().map(str::to_owned),
            ..WakeRecord::default()
        });
        let facts = ReachFacts {
            headless: c["headless"].as_bool().unwrap(),
            kimi_served: false,
            path: wake_path(
                record.as_ref(),
                false,
                c["webhook"].as_bool().unwrap(),
                WakeExtensions::default(),
            ),
        };
        let waking = c["waking"].as_bool().unwrap();
        ck.eq(
            || format!("howMessagesReachYou {c}"),
            json!(how_messages_reach_you(s(&c["mc"]), waking, h, &facts)),
            &c["out"],
        );
        ck.eq(
            || format!("wokenBy {c}"),
            opt(woken_by(waking, &facts)),
            &c["woken"],
        );
    }
    ck.eq(
        || "GROK_SHOWS and GROK_LISTENER_ENDS".into(),
        json!({ "shows": GROK_SHOWS, "text": GROK_LISTENER_ENDS }),
        &v["grokEnds"],
    );
    for c in each("listeners") {
        let h = harness(&c["harness"]);
        let mc = s(&c["mc"]);
        ck.eq(
            || format!("startListener {mc} {h:?}"),
            opt(start_listener(mc, h)),
            &c["start"],
        );
        ck.eq(
            || format!("wakeYourself {mc} {h:?}"),
            opt(wake_yourself(mc, h)),
            &c["how"],
        );
        ck.eq(
            || format!("runInBackground {h:?}"),
            to(run_in_background(h)),
            &c["background"],
        );
    }

    // wake.ts
    for c in each("wakePaths") {
        let rec = &c["record"];
        let record = (!rec.is_null()).then(|| WakeRecord {
            harness: harness(&rec["harness"]),
            session: rec["session"].as_str().map(str::to_owned),
            harness_session: rec["harnessSession"].as_str().map(str::to_owned),
            served: rec["served"].as_bool().unwrap_or(false),
            held: rec["held"].as_bool().unwrap_or(false),
            asleep: false,
            tmux_pane: rec["tmux"]["pane"].as_str().map(str::to_owned),
        });
        let ext = WakeExtensions {
            pi: c["ext"]["pi"].as_bool().unwrap_or(false),
            mimo: c["ext"]["mimo"].as_bool().unwrap_or(false),
        };
        let path = wake_path(
            record.as_ref(),
            c["hooks"].as_bool().unwrap(),
            c["webhook"].as_bool().unwrap(),
            ext,
        );
        let at = || {
            format!(
                "wakePath {rec} {} {} {}",
                c["hooks"], c["webhook"], c["ext"]
            )
        };
        ck.eq(at, to(&path), &c["path"]);
        ck.eq(at, to(via_of(&path)), &c["via"]);
        let mut n = 0;
        for listening in [false, true] {
            for quiet in [false, true] {
                ck.eq(
                    || format!("{} listened {listening} {quiet}", at()),
                    to(listened_path(&path, listening, quiet)),
                    &c["listened"][n],
                );
                n += 1;
            }
        }
        let h = record.as_ref().and_then(|r| r.harness);
        let seats = [
            None,
            Some(PullSeat {
                harness: h,
                held: false,
            }),
            Some(PullSeat {
                harness: h,
                held: true,
            }),
        ];
        let mut n = 0;
        for seat in &seats {
            for attached in [false, true] {
                ck.eq(
                    || format!("{} pulled {seat:?} {attached}", at()),
                    to(pulled_path(&path, seat.as_ref(), attached)),
                    &c["pulled"][n],
                );
                n += 1;
            }
        }
    }
    for c in each("words") {
        let via: WakeVia = from(&c["via"]);
        ck.eq(
            || format!("wakeWords {via:?}"),
            json!(wake_words(via)),
            &c["words"],
        );
        assert_eq!(WakeVia::parse(via.as_str()), Some(via));
    }
    for c in each("isVia") {
        ck.eq(
            || format!("isWakeVia {}", c["v"]),
            json!(is_wake_via(&c["v"])),
            &c["out"],
        );
        ck.eq(
            || format!("wakesInSession {}", c["v"]),
            json!(wakes_in_session(c["v"].as_str())),
            &c["inSession"],
        );
    }
    for c in each("pulls") {
        ck.eq(
            || format!("pullsWake {}", c["harness"]),
            json!(pulls_wake(harness(&c["harness"]))),
            &c["out"],
        );
    }
    for c in each("options") {
        let w = s(&c["w"]);
        ck.eq(
            || format!("channelOption {w:?}"),
            json!(channel_option(w)),
            &c["channel"],
        );
        ck.eq(|| format!("asOption {w:?}"), json!(as_option(w)), &c["as"]);
        ck.eq(
            || format!("wakePrompt {w:?}"),
            json!(wake_prompt(w, w)),
            &c["prompt"],
        );
        ck.eq(
            || format!("wakeKey {w:?}"),
            json!(wake_key(w, "a")),
            &c["key"],
        );
    }
    for c in each("argvs") {
        let via: WakeCommand = from(&c["via"]);
        ck.eq(
            || format!("wakeArgv {c}"),
            to(wake_argv(via, s(&c["session"]), s(&c["prompt"]))),
            &c["out"],
        );
    }
    for c in each("wakeSeats") {
        ck.eq(
            || format!("readWakeSeat {}", c["x"]),
            to(read_wake_seat(&c["x"])),
            &c["out"],
        );
    }

    // docWakeLine
    for c in each("docLines") {
        let w: DocWakeItem = from(&c["w"]);
        let mc = s(&c["mc"]);
        ck.eq(
            || format!("docWakeLine {} {mc}", c["w"]),
            json!(doc_wake_line(&w, mc)),
            &c["out"],
        );
    }

    ck.done("made-up", 20_000);
}
