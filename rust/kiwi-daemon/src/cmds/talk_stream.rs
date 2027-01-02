//! The talk group's streaming paths: `listen` (tail, `--once`, `--timeout`, and the
//! one-shot read a woken session gets) and `listen --webhook`. See [`super::stream`].
//!
//! Every mode polls the seat's unread messages and doc wakes (the same read as
//! `listen --now`) and writes each as one line through [`Frames`]. Messages are marked
//! read as they are handed on, like the TypeScript listener.

use super::Out;
use super::join::{caller_pid, declared_here, env_of};
use super::stream::Frames;
use super::talk::parse_duration;
use super::{arg, fail, fail_exit};
use crate::doc_wakes::DocWakes;
use crate::hooks::config;
use crate::hooks::here::{self, Here};
use crate::hooks::procs::{self, Env, Tree};
use crate::hooks::reach;
use crate::session::http;
use crate::store::now_ms;
use crate::{SeatSession, Shared};
use kiwi_core::hook_text::docs::doc_wake_line;
use kiwi_core::hook_text::reach::{
    GROK_LISTENER_ENDS, GROK_SHOWS, LISTENS_ON, LISTENS_ONCE, woken_by,
};
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use tokio::time::{Instant, sleep};

/// How often a tail or a wait asks the relay for new messages.
const POLL: Duration = Duration::from_secs(2);
/// After the first message, `--once` waits this long for the rest of the batch.
const SETTLE: Duration = Duration::from_millis(400);
/// A webhook POST gives up after this long (TS: 10 s).
const HOOK_TIMEOUT: Duration = Duration::from_secs(10);
const HANDED_AT_ONCE: usize = if cfg!(test) { 250 } else { 1_000 };

pub(crate) const SAYS_LISTENING: &str = "says-listening";

fn flag(c: &CmdParams, k: &str) -> bool {
    c.args.get(k).and_then(Value::as_bool) == Some(true)
}

/// Which talk paths stream: `listen` without `--now` (tail, `--once`, `--timeout`, the
/// read of a woken session) and `--webhook`. `--now` stays in `talk.rs`.
pub fn streams(c: &CmdParams) -> bool {
    c.path == ["listen"] && !flag(c, "now")
}

pub async fn cmd(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Option<Out> {
    if !streams(c) {
        return None;
    }
    Some(if arg(c, "webhook").is_some() {
        webhook(shared, f, c).await
    } else {
        listen(shared, f, c).await
    })
}

/// What `listen` does for this caller (TS listen.ts): a session with no harness tails, one
/// that is already woken reads once, and the rest wait once or stream by harness.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Read,
    Once,
    Stream,
}

async fn listen(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Out {
    let timeout = match arg(c, "timeout") {
        Some(t) => {
            let secs = parse_duration(t).ok_or_else(|| {
                fail(format!("bad duration \"{t}\" (try 30m, 2h, 1.5h, 7d, 90s)"))
            })?;
            Some(Duration::from_secs_f64(secs))
        }
        None => None,
    };
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let env = env_of(c);
    let system = procs::System;
    let tree = Tree {
        procs: &system,
        pid: caller_pid(&env),
    };
    let cfg = config::load(&shared.home).map_err(fail)?;
    let once_flag = flag(c, "once") || timeout.is_some();
    let Caller { who, by, mode } = caller(
        c,
        &env,
        &tree,
        reach::wake_on(&cfg, &alias, &agent),
        reach::wake_hooked(&cfg, &alias, &agent),
        once_flag,
    );
    let mc = crate::hooks::mc_bin(&env, &shared.home);

    // `once()`: a listener of this session would take the wake's place, so refuse, unless
    // a timeout makes this a bounded wait.
    if let (true, None, Some(by)) = (once_flag, timeout, &by) {
        let mc = crate::session::resolve::mc_for(&shared.home, &c.env, &c.cwd, &alias, &agent);
        return Err(fail_exit(
            format!(
                "Kiwi already wakes you in this session ({by}), and a listener of yours would take its place. Run `{mc} join` to read what's waiting."
            ),
            2,
        ));
    }
    // While it waits, this listener is on the daemon's list, marking what it hands on read.
    let _hold = (mode != Mode::Read).then(|| {
        crate::session::resolve::ListenHold::new(
            shared,
            json!({
                "channel": alias, "agent": agent, "kind": "listen",
                "cwd": c.cwd.to_string_lossy(), "harness": who.harness, "session": who.session,
                "pid": who.pid, "marks": true, "at": crate::store::now_ms(),
            }),
        )
    });

    let started = Instant::now();
    let mut got = 0usize;
    let mut first_at: Option<Instant> = None;
    let mut says = flag(c, SAYS_LISTENING) && mode != Mode::Read;
    // The holds the seat had when this listener opened it (TS seatRefusal's `opened`).
    let opened = crate::hooks::seats::seat_holds(&cfg, &alias, &agent);
    loop {
        let refused = {
            let (home, env, alias, agent) = (
                shared.home.clone(),
                env.clone(),
                alias.clone(),
                agent.clone(),
            );
            crate::codex_queue::on_blocking_pool(move || {
                crate::hooks::seats::listen_refusal(&home, &env, &alias, &agent, opened)
            })
            .await
            .map_err(|e| {
                fail(format!(
                    "couldn't check whether this seat is still yours ({e})"
                ))
            })?
        };
        if let Some(r) = refused {
            // The seat is taken away: say so on stderr and exit 1 (TS die(text)).
            return Ok(
                json!({ "text": "", "stderr": format!("channels: {}", refusal_text(r, &alias, &agent)), "exit": 1 }),
            );
        }
        // A relay that is down (or not up yet) doesn't end a listener: it keeps trying (#reconnect).
        let n = match hand(shared, &seat, &alias, &agent, &mc, c, f, None).await {
            Err(e) if mode != Mode::Read && e.error.starts_with("couldn't reach ") => 0,
            r => {
                let n = r?;
                if std::mem::take(&mut says) && n == 0 {
                    f.err(if mode == Mode::Once {
                        LISTENS_ONCE
                    } else {
                        LISTENS_ON
                    });
                }
                n
            }
        };
        if n > 0 {
            if mode == Mode::Once {
                crate::hooks::note_listener_heard(&shared.home, &alias, &agent, &who);
            }
            got += n;
            first_at.get_or_insert_with(Instant::now);
        }
        if mode == Mode::Read || (mode == Mode::Stream && ends_full(f, c, &who, got)) {
            return Ok(json!({ "text": "", "data": { "messages": got } }));
        }
        if mode == Mode::Once {
            if first_at.is_some_and(|t| t.elapsed() >= SETTLE) {
                return Ok(json!({ "text": "", "data": { "messages": got } }));
            }
            if timeout.is_some_and(|t| started.elapsed() >= t) {
                if got > 0 {
                    return Ok(json!({ "text": "", "data": { "messages": got } }));
                }
                f.line("no messages yet. Next: run this command again:\n  channels listen --once --timeout 10m");
                return Ok(json!({ "text": "", "exit": 2 }));
            }
        }
        tokio::select! {
            _ = sleep(POLL) => {}
            _ = f.closed() => return Ok(json!({ "text": "", "data": { "messages": got } })),
        }
        if f.is_closed() {
            return Ok(json!({ "text": "", "data": { "messages": got } }));
        }
    }
}

pub(crate) fn ends_full(f: &Frames, c: &CmdParams, who: &Here, shown: usize) -> bool {
    let before = c.args.get("shown").and_then(Value::as_u64).unwrap_or(0);
    let full = who.harness.as_deref() == Some("grok") && before + shown as u64 >= GROK_SHOWS as u64;
    if full {
        f.line(GROK_LISTENER_ENDS);
    }
    full
}

struct Caller {
    who: Here,
    by: Option<String>,
    mode: Mode,
}

fn caller(c: &CmdParams, env: &Env, tree: &Tree, on: bool, hooked: bool, once: bool) -> Caller {
    let who = declared_here(arg(c, "harness"), env, tree, &here::hostname());
    let facts = reach::reach_facts(env, &who, hooked);
    let by = woken_by(on, &facts);
    let mode = if once {
        Mode::Once
    } else if who.harness.is_none() {
        Mode::Stream
    } else if by.is_some() {
        Mode::Read
    } else {
        match super::join::listen_mode(on, &who, &facts) {
            super::join::Mode::Once => Mode::Once,
            _ => Mode::Stream,
        }
    };
    Caller { who, by, mode }
}

/// The words a listener gives when its seat is taken away (hold.ts heldText and handedText).
pub(crate) fn refusal_text(r: crate::hooks::seats::Refusal, alias: &str, agent: &str) -> String {
    use crate::hooks::seats::Refusal;
    match r {
        Refusal::Held => format!(
            "{agent} in {alias} is held by its loop between sessions: nothing reads its messages or moves its cursor until the loop hands it to a session"
        ),
        Refusal::Handed => format!(
            "{agent} in {alias} was held by its loop after this process opened it, and may be another session's now: this process reads nothing more for it"
        ),
    }
}

/// One poll: the seat's unread messages and doc wakes, written out and marked read. With
/// `hook`, each message goes to the webhook instead of the caller's screen. Returns how many
/// items it handed on.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn hand(
    shared: &Arc<Shared>,
    seat: &SeatSession,
    alias: &str,
    agent: &str,
    mc: &str,
    c: &CmdParams,
    f: &Frames,
    hook: Option<&Hook>,
) -> Result<usize, crate::Failure> {
    let mut s = seat.lock().await;
    s.look_again();
    let delivery = kiwi_core::agent_state::Delivery {
        for_me: flag(c, "for-me"),
        all: flag(c, "all"),
        chat: flag(c, "chat") || (hook.is_some() && !flag(c, "for-me") && thread_arg(c)?.is_none()),
        room: arg(c, "room").map(str::to_owned),
        thread: thread_arg(c)?,
        ..Default::default()
    };
    let u = s
        .unread(&shared.store, now_ms(), &delivery)
        .await
        .map_err(|e| fail(e.text()))?;
    let me = s.me().to_string();
    let mut n = 0;
    let mut last_ok: Option<i64> = None;
    let mut failed = false;
    if let Some(note) = u.gone.map(crate::session::behind::gone_note) {
        match hook {
            None => failed = !f.line(&note),
            Some(h) => {
                let body = json!({ "channel": alias, "kind": "notice", "text": note });
                failed = !h.send(f, &body, "a notice").await;
            }
        }
        if !failed {
            n += 1;
            s.gone_told(u.gone);
        }
    }
    if hook.is_none()
        && let Some(waits) = s.direct_waits(u.direct)
    {
        failed = failed || !f.line(waits);
        n += 1;
    }
    let most = hook.map_or(HANDED_AT_ONCE, |_| usize::MAX);
    for m in u.messages.iter().take(most).filter(|_| !failed) {
        match hook {
            None => {
                let to = kiwi_core::request::Reader {
                    state: &u.state,
                    me: &me,
                    now: now_ms(),
                    mc: "channels",
                };
                let line = kiwi_core::request::handed_message(m, &u.linked, &to, None);
                if !f.line(&line) {
                    failed = true;
                    break;
                }
            }
            Some(h) => {
                if !h.post(f, alias, m, &u.state).await {
                    failed = true;
                    break;
                }
            }
        }
        n += 1;
        last_ok = Some(m.seq);
    }
    if hook.is_none() {
        let wakes = DocWakes::new(&shared.home, alias, agent);
        let mut docs = wakes.pending();
        let told = docs.iter().take_while(|w| f.line(&doc_wake_line(w, mc)));
        let told = told.count();
        docs.truncate(told);
        if !docs.is_empty() {
            n += docs.len();
            let blocks: Vec<String> = docs.iter().map(|w| w.block.clone()).collect();
            let _ = wakes.tell(&blocks);
        }
    }
    // A message the reader or the webhook didn't take stays unread, and so do those after it.
    let shown_to = if failed || u.messages.len() > most {
        Some(last_ok.unwrap_or(0))
    } else {
        None
    };
    s.commit(&shared.store, &u, shown_to).await;
    Ok(n)
}

/// `--thread N` (or `#N`): the message number a filtered listen is about (TS input.ts).
pub(crate) fn thread_arg(c: &CmdParams) -> Result<Option<i64>, crate::Failure> {
    match arg(c, "thread") {
        None => Ok(None),
        Some(t) => match t.trim_start_matches('#').parse::<i64>() {
            Ok(n) if n != 0 => Ok(Some(n)),
            _ => Err(fail("--thread takes a message number")),
        },
    }
}

/// `listen --webhook URL`: each message POSTed as JSON (TS toWebhook), until the caller
/// hangs up.
pub(crate) struct Hook {
    url: String,
    secret: Option<String>,
}

impl Hook {
    /// Whether the webhook took the message (2xx).
    async fn post(
        &self,
        f: &Frames,
        alias: &str,
        m: &kiwi_core::wire::Message,
        state: &kiwi_core::state::types::ChannelState,
    ) -> bool {
        let body = json!({
            "channel": alias,
            "seq": m.seq,
            "from": m.from,
            "to": m.to,
            "kind": m.kind,
            "re": m.re,
            "text": if m.kind == "event" {
                kiwi_core::format::describe_event(m, Some(state)).unwrap_or_else(|| m.body.clone())
            } else {
                m.body.clone()
            },
            "images": names(m, "imgs"),
            "files": names(m, "files"),
            "trust": serde_json::to_value(state.trust.get(&m.seq).copied()).unwrap_or(Value::Null),
            "ts": m.ts,
        });
        self.send(f, &body, &format!("#{}", m.seq)).await
    }

    async fn send(&self, f: &Frames, body: &Value, what: &str) -> bool {
        let bytes = body.to_string();
        let mut headers = vec![("content-type", "application/json")];
        if let Some(sec) = &self.secret {
            headers.push(("x-kiwi-secret", sec.as_str()));
        }
        match http::request(
            &self.url,
            "POST",
            &headers,
            Some(bytes.as_bytes()),
            HOOK_TIMEOUT,
        )
        .await
        {
            Ok(res) if res.status < 300 => true,
            Ok(res) => {
                f.err(&format!("kiwi: webhook {} for {what}", res.status));
                false
            }
            Err(e) => {
                f.err(&format!("kiwi: webhook failed for {what}: {}", e.why));
                false
            }
        }
    }
}

fn names(m: &kiwi_core::wire::Message, key: &str) -> Vec<Value> {
    m.rest
        .get(key)
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|i| i.get("name").cloned()).collect())
        .unwrap_or_default()
}

async fn webhook(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Out {
    let url = arg(c, "webhook").unwrap_or_default().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(fail("--webhook must be an http(s) URL"));
    }
    let secret = arg(c, "secret")
        .map(str::to_owned)
        .or_else(|| {
            c.env
                .get("KIWI_WEBHOOK_SECRET")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .or_else(|| {
            c.env
                .get("MC_WEBHOOK_SECRET")
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    f.err(&format!(
        "kiwi: watching {alias} as {agent}, POSTing to {url}\n"
    ));
    let hook = Hook { url, secret };
    let mc = crate::hooks::mc_bin(&env_of(c), &shared.home);
    let mut got = 0usize;
    loop {
        got += hand(shared, &seat, &alias, &agent, &mc, c, f, Some(&hook)).await?;
        tokio::select! {
            _ = sleep(POLL) => {}
            _ = f.closed() => break,
        }
        if f.is_closed() {
            break;
        }
    }
    Ok(json!({ "text": "", "data": { "messages": got } }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hooks::procs::fake::FakeProcs;

    fn claude_with_wake_hooks(home: &std::path::Path) -> Env {
        let hook = json!([{ "hooks": [{
            "type": "command",
            "command": "/usr/local/bin/channels hook listen # kiwi",
            "asyncRewake": true,
            "timeout": 700_000,
        }]}]);
        let settings = json!({ "hooks": {
            "SessionStart": hook, "UserPromptSubmit": hook, "Stop": hook,
        }});
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::write(home.join(".claude/settings.json"), settings.to_string()).unwrap();
        [
            ("CLAUDECODE", "1"),
            ("CLAUDE_CODE_SESSION_ID", "s1"),
            ("HOME", home.to_str().unwrap()),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
    }

    fn listen(args: Value) -> CmdParams {
        CmdParams {
            path: vec!["listen".into()],
            args: args.as_object().cloned().unwrap_or_default(),
            ..Default::default()
        }
    }

    #[test]
    fn a_harness_override_listens_as_the_join_did() {
        let home = tempfile::tempdir().unwrap();
        let env = claude_with_wake_hooks(home.path());
        let procs = FakeProcs::default();
        let tree = Tree {
            procs: &procs,
            pid: None,
        };
        let c = listen(json!({ "channel": "proj", "as": "fox", "harness": "mcode", "once": true }));
        let got = caller(&c, &env, &tree, true, false, true);
        assert_eq!(got.who.harness.as_deref(), Some("mcode"));
        assert_eq!(got.by, None);
        assert_eq!(got.mode, Mode::Once);
        let joined = declared_here(Some("mcode"), &env, &tree, &here::hostname());
        assert_eq!(got.who, joined);
        assert_eq!(
            super::super::join::listen_mode(
                true,
                &joined,
                &reach::reach_facts(&env, &joined, false)
            ),
            super::super::join::Mode::Once
        );
    }

    #[test]
    fn a_plain_listen_reads_the_caller_as_before() {
        let home = tempfile::tempdir().unwrap();
        let env = claude_with_wake_hooks(home.path());
        let procs = FakeProcs::default();
        let tree = Tree {
            procs: &procs,
            pid: None,
        };
        let once = caller(
            &listen(json!({ "once": true })),
            &env,
            &tree,
            true,
            false,
            true,
        );
        assert_eq!(once.who, here::here(&env, &tree, &here::hostname()));
        assert_eq!(once.who.harness.as_deref(), Some("claude"));
        assert!(once.by.is_some());
        assert_eq!(once.mode, Mode::Once);
        let tail = caller(&listen(json!({})), &env, &tree, true, false, false);
        assert!(tail.by.is_some());
        assert_eq!(tail.mode, Mode::Read);
        let bare = caller(&listen(json!({})), &Env::new(), &tree, true, false, false);
        assert_eq!(bare.who.harness, None);
        assert_eq!(bare.mode, Mode::Stream);
    }

    async fn picky_webhook(mut no: usize) -> (String, Arc<std::sync::Mutex<Vec<Value>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/hook", l.local_addr().unwrap());
        let posts = Arc::new(std::sync::Mutex::new(vec![]));
        let got = posts.clone();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let mut raw = vec![];
                let mut chunk = [0u8; 4096];
                let body = loop {
                    let n = s.read(&mut chunk).await.unwrap_or(0);
                    raw.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&raw);
                    let body = text
                        .split_once("\r\n\r\n")
                        .and_then(|(_, b)| serde_json::from_str::<Value>(b).ok());
                    if n == 0 || body.is_some() {
                        break body;
                    }
                };
                let status = if no > 0 { "500 No" } else { "200 OK" };
                no = no.saturating_sub(1);
                got.lock().unwrap().extend(body);
                let answer =
                    format!("HTTP/1.1 {status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
                let _ = s.write_all(answer.as_bytes()).await;
            }
        });
        (url, posts)
    }

    #[tokio::test]
    async fn a_message_the_reader_had_no_room_for_stays_unread() {
        use crate::session::behind::tests::Channel;
        let ch = Channel::new(20, |seq| ("ash", format!("@wren note {seq}"))).await;
        let (home, d) = ch.daemon().await;
        let shared = d.shared.clone();
        let c = CmdParams {
            args: json!({ "chat": true }).as_object().unwrap().clone(),
            ..Default::default()
        };
        let seat = shared.session("main", "wren").unwrap();
        let wakes = DocWakes::new(home.path(), "main", "wren");
        let page = kiwi_core::hook_text::docs::DocWakeItem {
            key: "main".into(),
            th: "th".into(),
            block: "b1".into(),
            author: "ash".into(),
            text: "look at this page".into(),
            context: String::new(),
            selection: None,
            at: 5,
            clock: None,
        };
        assert!(wakes.add(&page).unwrap());
        let mut heard = vec![];
        for (room, cursor, waiting) in [(4, 14, 1), (64, 20, 0)] {
            let (tx, mut rx) = tokio::sync::mpsc::channel(room);
            let (_hang_up, gone) = tokio::sync::watch::channel(false);
            let f = Frames {
                out: crate::sock::Out::to(tx),
                id: 1,
                conn: 1,
                gone,
                ticket: None,
            };
            let n = hand(&shared, &seat, "main", "wren", "kiwi", &c, &f, None).await;
            assert!(n.is_ok());
            let read = shared.store.cursor_read(home.path(), "main", "wren");
            assert_eq!(read.unwrap(), Some(cursor));
            assert_eq!(wakes.pending().len(), waiting);
            while let Ok(line) = rx.try_recv() {
                heard.push(line);
            }
        }
        let page = heard.pop().unwrap();
        assert!(page.contains("look at this page"), "{page}");
        assert_eq!(heard.len(), 10, "{heard:?}");
        for (line, seq) in heard.iter().zip(11..) {
            assert!(line.contains(&format!("@wren note {seq}")), "{line}");
        }
        shared.stop();
        d.wait().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_reader_with_more_unread_than_the_queue_holds_gets_it_all_in_parts() {
        use crate::session::behind::tests::Channel;
        use crate::tests::Client;
        const SENT: i64 = 1_100;
        let ch = Channel::new(SENT, |seq| ("ash", format!("@wren note {seq}."))).await;
        let letter = json!({
            "op": "room.msg", "room": "r1", "n": 1, "iv": "AAAAAAAAAAAAAAAA", "ct": "AAAA",
        });
        ch.kept.lock().unwrap().envs[10] = ch.event(11, letter);
        let (home, d) = ch.daemon().await;
        let ask = |once: bool| {
            json!({
                "path": ["listen"], "cwd": home.path(), "env": {}, "json": false,
                "args": { "channel": "main", "as": "wren", "once": once },
            })
        };
        let cursor = || d.shared.store.cursor_read(home.path(), "main", "wren");
        let note = |line: &Value| {
            let text = line["message"]["line"].as_str()?;
            let (_, rest) = text.split_once("@wren note ")?;
            rest.split_once('.')?.0.parse::<i64>().ok()
        };
        let next = async |c: &mut Client| {
            let line = tokio::time::timeout(Duration::from_secs(60), c.next()).await;
            line.expect("nothing came").expect("the connection ended")
        };

        let mut once = Client::new(home.path()).await;
        once.send("cmd", ask(true)).await;
        let mut heard = vec![];
        let end = loop {
            let line = next(&mut once).await;
            heard.extend(note(&line));
            if line.get("ok").is_some() {
                break line;
            }
        };
        assert_eq!(end["ok"], true, "{end}");
        assert_eq!(heard.len() % HANDED_AT_ONCE, 0);
        assert!(!heard.is_empty() && heard.last() < Some(&SENT));
        assert_eq!(cursor().unwrap().as_ref(), heard.last());

        let mut stays = Client::new(home.path()).await;
        stays.send("cmd", ask(false)).await;
        while heard.last() < Some(&SENT) {
            heard.extend(note(&next(&mut stays).await));
        }
        assert!(heard.iter().copied().eq(12..=SENT));
        let more = tokio::time::timeout(POLL * 2, stays.next()).await;
        assert!(more.is_err(), "{more:?}");
        assert_eq!(cursor().unwrap(), Some(SENT));
        d.shared.stop();
        d.wait().await;
    }

    #[tokio::test]
    async fn a_webhook_that_refuses_the_notice_gets_it_again_before_anything_else() {
        use crate::session::behind::tests::Channel;
        let ch = Channel::new(850, |seq| match seq {
            700 => ("ash", "@wren look".into()),
            _ => ("wren", format!("note {seq}")),
        })
        .await;
        let (home, d) = ch.daemon().await;
        let shared = d.shared.clone();
        ch.kept.lock().unwrap().oldest = 300;
        let (url, posts) = picky_webhook(2).await;
        let hook = Hook { url, secret: None };
        let (tx, _rx) = tokio::sync::mpsc::channel(64);
        let (_hang_up, gone) = tokio::sync::watch::channel(false);
        let f = Frames {
            out: crate::sock::Out::to(tx),
            id: 1,
            conn: 1,
            gone,
            ticket: None,
        };
        let c = CmdParams::default();
        let seat = shared.session("main", "wren").unwrap();
        let cursor = || shared.store.cursor_read(home.path(), "main", "wren");
        let d_chat = kiwi_core::agent_state::Delivery {
            chat: true,
            ..Default::default()
        };
        for _ in 0..300 {
            let u = seat
                .lock()
                .await
                .unread(&shared.store, 5_000, &d_chat)
                .await;
            if u.unwrap().gone.is_some() {
                break;
            }
            sleep(Duration::from_millis(20)).await;
        }
        for _ in 0..2 {
            let n = hand(&shared, &seat, "main", "wren", "kiwi", &c, &f, Some(&hook)).await;
            assert!(matches!(n, Ok(0)));
            assert_eq!(cursor().unwrap(), Some(10));
        }
        let n = hand(&shared, &seat, "main", "wren", "kiwi", &c, &f, Some(&hook)).await;
        assert!(matches!(n, Ok(2)));
        let said: Vec<Value> = posts.lock().unwrap().clone();
        let kinds: Vec<&str> = said.iter().filter_map(|p| p["kind"].as_str()).collect();
        assert_eq!(kinds, ["notice", "notice", "notice", "msg"]);
        assert!(said[2]["text"].as_str().unwrap().contains("#11 to #299"));
        assert_eq!(said[3]["seq"], 700);
        assert_eq!(cursor().unwrap(), Some(299));
        shared.stop();
        d.wait().await;
    }
}
