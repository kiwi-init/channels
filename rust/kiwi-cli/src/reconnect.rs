use crate::client::{Conn, Error};
use serde_json::{Map, Value};
use std::path::Path;
use std::time::{Duration, Instant};

pub const WAITING: &str = "lost the channels daemon; waiting for it to come back";
pub const BACK: &str = "the channels daemon is back";

#[derive(Clone, Copy, Debug)]
pub struct Patience {
    pub first: Duration,
    pub most: Duration,
    pub limit: Duration,
}

impl Patience {
    pub const DAEMON: Patience = Patience {
        first: Duration::from_secs(1),
        most: Duration::from_secs(15),
        limit: Duration::from_secs(600),
    };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    Waiting,
    Back,
}

#[derive(Debug)]
pub struct Refusal {
    error: String,
    fix: Option<String>,
    exit: Option<i32>,
    ask: Option<kiwi_ipc::Question>,
}

impl From<Refusal> for Error {
    fn from(r: Refusal) -> Error {
        Error::Refused {
            error: r.error,
            fix: r.fix,
            exit: r.exit,
            ask: r.ask,
        }
    }
}

#[derive(Debug)]
pub enum Attempt {
    Finished(Map<String, Value>),
    Refused(Refusal),
    Lost { heard: usize, why: Error },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Plan {
    OneShot,
    Listen { bounded: bool },
    Join(Joining),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Joining {
    Asking,
    In {
        alias: String,
        name: String,
    },
    Listening {
        alias: String,
        name: String,
        bounded: bool,
    },
}

fn words(body: &Map<String, Value>) -> Vec<&str> {
    body.get("path")
        .and_then(Value::as_array)
        .map(|p| p.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

fn args(body: &Map<String, Value>) -> Option<&Map<String, Value>> {
    body.get("args").and_then(Value::as_object)
}

fn on(body: &Map<String, Value>, key: &str) -> bool {
    args(body).and_then(|a| a.get(key)).and_then(Value::as_bool) == Some(true)
}

fn given(body: &Map<String, Value>, key: &str) -> bool {
    args(body)
        .and_then(|a| a.get(key))
        .is_some_and(|v| !v.is_null())
}

impl Plan {
    pub fn of(body: &Map<String, Value>) -> Plan {
        match words(body).as_slice() {
            ["listen"] if on(body, "now") => Plan::OneShot,
            ["listen"] => Plan::Listen {
                bounded: on(body, "once") || given(body, "timeout"),
            },
            ["channel", "join"] if given(body, "_") => Plan::Join(Joining::Asking),
            ["channel", "join"] => Plan::Listen { bounded: false },
            _ => Plan::OneShot,
        }
    }

    fn saw(&mut self, f: &Map<String, Value>) -> bool {
        match self {
            Plan::OneShot => true,
            Plan::Listen { .. } => f.get("message").and_then(|m| m.get("err")).is_none(),
            Plan::Join(j) => j.saw(f),
        }
    }

    pub fn after_loss(
        &self,
        body: &Map<String, Value>,
        heard: usize,
    ) -> Option<(Plan, Map<String, Value>)> {
        match self {
            Plan::OneShot => None,
            Plan::Listen { bounded: true } if heard > 0 => None,
            Plan::Listen { bounded } => Some((
                Plan::Listen { bounded: *bounded },
                having_shown(resuming(body.clone()), heard),
            )),
            Plan::Join(Joining::Listening { bounded: true, .. }) if heard > 0 => None,
            Plan::Join(Joining::Listening {
                alias,
                name,
                bounded,
            }) => Some((
                Plan::Listen { bounded: *bounded },
                having_shown(listen_as(body, alias, name, *bounded), heard),
            )),
            Plan::Join(Joining::Asking | Joining::In { .. }) => None,
        }
    }
}

impl Joining {
    fn saw(&mut self, f: &Map<String, Value>) -> bool {
        let said = |k: &str| {
            f.get("message")
                .and_then(|m| m.get(k))
                .and_then(Value::as_str)
        };
        match self {
            Joining::Asking => {
                if let Some((alias, name)) = said("err").and_then(seat_of) {
                    *self = Joining::In { alias, name };
                }
                false
            }
            Joining::In { alias, name } => {
                if let Some(rest) = said("line").and_then(|l| l.strip_prefix("Listening now: ")) {
                    *self = Joining::Listening {
                        alias: std::mem::take(alias),
                        name: std::mem::take(name),
                        bounded: rest.starts_with("this command ends when a message"),
                    };
                }
                false
            }
            Joining::Listening { .. } => true,
        }
    }
}

fn seat_of(text: &str) -> Option<(String, String)> {
    let rest = text
        .strip_prefix("joined \"")
        .or_else(|| text.strip_prefix("back in \""))?;
    let (alias, rest) = rest.split_once("\" as ")?;
    let (name, _) = rest.split_once(" (key ")?;
    Some((alias.to_string(), name.to_string()))
}

fn resuming(mut body: Map<String, Value>) -> Map<String, Value> {
    if words(&body) == ["channel", "join"]
        && let Some(Value::Object(args)) = body.get_mut("args")
    {
        args.insert("resuming".into(), Value::Bool(true));
    }
    body
}

fn having_shown(mut body: Map<String, Value>, heard: usize) -> Map<String, Value> {
    if let Some(Value::Object(args)) = body.get_mut("args").filter(|_| heard > 0) {
        let before = args.get("shown").and_then(Value::as_u64).unwrap_or(0);
        args.insert("shown".into(), (before + heard as u64).into());
    }
    body
}

fn listen_as(
    body: &Map<String, Value>,
    alias: &str,
    name: &str,
    bounded: bool,
) -> Map<String, Value> {
    let mut seat = Map::new();
    seat.insert("channel".into(), Value::String(alias.into()));
    seat.insert("as".into(), Value::String(name.into()));
    if let Some(h) = args(body).and_then(|a| a.get("harness")) {
        seat.insert("harness".into(), h.clone());
    }
    if bounded {
        seat.insert("once".into(), Value::Bool(true));
    }
    let mut listen = body.clone();
    listen.insert(
        "path".into(),
        Value::Array(vec![Value::String("listen".into())]),
    );
    listen.insert("args".into(), Value::Object(seat));
    listen
}

pub fn attempt(
    mut conn: Conn,
    body: &Map<String, Value>,
    plan: &mut Plan,
    frame: &mut impl FnMut(&Map<String, Value>),
) -> Attempt {
    let mut heard = 0usize;
    let answer = conn.stream("cmd", body, |f| {
        if plan.saw(f) {
            heard += 1;
        }
        frame(f);
    });
    match answer {
        Ok(m) => Attempt::Finished(m),
        Err(Error::Refused {
            error,
            fix,
            exit,
            ask,
        }) => Attempt::Refused(Refusal {
            error,
            fix,
            exit,
            ask,
        }),
        Err(why @ (Error::Io(_) | Error::Timeout | Error::NoDaemon(_) | Error::Busy(_))) => {
            Attempt::Lost { heard, why }
        }
    }
}

pub fn run(
    mut open: impl FnMut() -> Result<Conn, Error>,
    sock: &Path,
    body: &Map<String, Value>,
    patience: Patience,
    mut frame: impl FnMut(&Map<String, Value>),
    mut event: impl FnMut(Event),
) -> Result<Map<String, Value>, Error> {
    let mut plan = Plan::of(body);
    let mut body = body.clone();
    let mut outcome = attempt(open()?, &body, &mut plan, &mut frame);
    loop {
        let (heard, why) = match outcome {
            Attempt::Finished(m) => return Ok(m),
            Attempt::Refused(r) => return Err(r.into()),
            Attempt::Lost { heard, why } => (heard, why),
        };
        let Some((next, resend)) = plan.after_loss(&body, heard) else {
            return Err(why);
        };
        plan = next;
        body = resend;
        event(Event::Waiting);
        let conn = wait_for(&mut open, sock, patience, || true)?;
        event(Event::Back);
        outcome = attempt(conn, &body, &mut plan, &mut frame);
    }
}

pub fn wait_for(
    open: &mut impl FnMut() -> Result<Conn, Error>,
    sock: &Path,
    patience: Patience,
    wanted: impl Fn() -> bool,
) -> Result<Conn, Error> {
    let since = Instant::now();
    let mut pause = patience.first;
    loop {
        let left = patience.limit.saturating_sub(since.elapsed());
        if left.is_zero() {
            return Err(Error::NoDaemon(sock.to_path_buf()));
        }
        std::thread::sleep(pause.min(left));
        pause = (pause * 2).min(patience.most);
        if !wanted() {
            return Err(Error::NoDaemon(sock.to_path_buf()));
        }
        match open() {
            Ok(c) => return Ok(c),
            Err(_) => {
                // While the daemon is replaced, a missing socket or a refused or broken connect only means it isn't back yet.
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn body(v: Value) -> Map<String, Value> {
        match v {
            Value::Object(m) => m,
            _ => Map::new(),
        }
    }

    #[test]
    fn plans_by_command() {
        let p = |v: Value| Plan::of(&body(v));
        assert_eq!(
            p(json!({"path": ["listen"], "args": {}})),
            Plan::Listen { bounded: false }
        );
        assert_eq!(
            p(json!({"path": ["listen"], "args": {"once": true}})),
            Plan::Listen { bounded: true }
        );
        assert_eq!(
            p(json!({"path": ["listen"], "args": {"timeout": "10m"}})),
            Plan::Listen { bounded: true }
        );
        assert_eq!(
            p(json!({"path": ["listen"], "args": {"webhook": "http://x"}})),
            Plan::Listen { bounded: false }
        );
        assert_eq!(
            p(json!({"path": ["listen"], "args": {"now": true}})),
            Plan::OneShot
        );
        assert_eq!(
            p(json!({"path": ["channel", "join"], "args": {"_": ["mc2-a-b"]}})),
            Plan::Join(Joining::Asking)
        );
        assert_eq!(
            p(json!({"path": ["channel", "join"], "args": {}})),
            Plan::Listen { bounded: false }
        );
        assert_eq!(p(json!({"path": ["task"], "args": {}})), Plan::OneShot);
        assert_eq!(p(json!({"path": [], "args": {}})), Plan::OneShot);
    }

    #[test]
    fn a_bounded_listen_that_heard_something_is_not_resent() {
        let b = body(json!({"path": ["listen"], "args": {"once": true}}));
        let plan = Plan::of(&b);
        assert!(plan.after_loss(&b, 1).is_none());
        assert_eq!(plan.after_loss(&b, 0), Some((plan.clone(), b.clone())));
        let tail = body(json!({"path": ["listen"], "args": {}}));
        let (_, again) = Plan::of(&tail).after_loss(&tail, 3).unwrap();
        assert_eq!(again["args"], json!({"shown": 3}));
        let (_, third) = Plan::of(&again).after_loss(&again, 4).unwrap();
        assert_eq!(third["args"], json!({"shown": 7}));
    }

    #[test]
    fn a_plain_join_says_that_it_resumes_even_with_nothing_shown() {
        let b = body(json!({"path": ["channel", "join"], "args": {"harness": "grok"}}));
        let (plan, again) = Plan::of(&b).after_loss(&b, 0).unwrap();
        assert_eq!(plan, Plan::Listen { bounded: false });
        assert_eq!(again["path"], json!(["channel", "join"]));
        assert_eq!(again["args"], json!({"harness": "grok", "resuming": true}));
        let (_, third) = plan.after_loss(&again, 2).unwrap();
        assert_eq!(
            third["args"],
            json!({"harness": "grok", "resuming": true, "shown": 2})
        );
    }

    #[test]
    fn a_status_line_is_not_a_message_the_listener_has_shown() {
        let b = body(json!({"path": ["channel", "join"], "args": {}}));
        let mut plan = Plan::of(&b);
        let f = |v: Value| body(json!({"id": 1, "message": v}));
        assert!(!plan.saw(&f(json!({"err": "Nothing unread. Listening"}))));
        assert!(plan.saw(&f(json!({"line": "#3 bob: hi"}))));
    }

    #[test]
    fn a_join_resumes_as_a_listen_once_it_listens() {
        let b = body(json!({
            "path": ["channel", "join"],
            "args": {"_": ["mc2-a-b"], "invite": "tok", "timeout": "30m", "harness": "grok"},
            "cwd": "/w", "env": {"A": "1"}, "json": false, "stream": false,
        }));
        let mut plan = Plan::of(&b);
        let f = |v: Value| body(json!({"id": 1, "message": v}));
        assert!(!plan.saw(&f(json!({"line": "asked to join as fox."}))));
        assert!(plan.after_loss(&b, 0).is_none());
        assert!(!plan.saw(&f(json!({"err": "joined \"proj\" as fox (key ab12)"}))));
        assert!(plan.after_loss(&b, 0).is_none());
        assert!(!plan.saw(&f(
            json!({"line": "Listening now: each message for you prints here as it arrives."})
        )));
        assert!(plan.saw(&f(json!({"line": "[#3] bob: hi"}))));
        let (next, listen) = plan.after_loss(&b, 1).unwrap();
        assert_eq!(next, Plan::Listen { bounded: false });
        assert_eq!(listen["path"], json!(["listen"]));
        assert_eq!(
            listen["args"],
            json!({"channel": "proj", "as": "fox", "harness": "grok", "shown": 1})
        );
        assert_eq!(listen["cwd"], "/w");
        assert_eq!(listen["env"], json!({"A": "1"}));
    }

    #[test]
    fn a_join_that_ends_on_a_message_is_not_resent_after_one() {
        let b = body(json!({
            "path": ["channel", "join"],
            "args": {"_": ["mc2-a-b"], "harness": "mcode", "timeout": "30m"},
        }));
        let mut plan = Plan::of(&b);
        let f = |v: Value| body(json!({"id": 1, "message": v}));
        plan.saw(&f(json!({"err": "back in \"proj\" as fox (key ab12)"})));
        plan.saw(&f(
            json!({"line": "Listening now: this command ends when a message for you arrives."}),
        ));
        let (next, listen) = plan.after_loss(&b, 0).unwrap();
        assert_eq!(next, Plan::Listen { bounded: true });
        assert_eq!(listen["path"], json!(["listen"]));
        assert_eq!(
            listen["args"],
            json!({"channel": "proj", "as": "fox", "harness": "mcode", "once": true})
        );
        assert!(plan.after_loss(&b, 1).is_none());
    }

    #[cfg(unix)]
    mod socket {
        use super::super::*;
        use super::body;
        use serde_json::json;
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::{UnixListener, UnixStream};
        use std::path::PathBuf;

        const QUICK: Patience = Patience {
            first: Duration::from_millis(1),
            most: Duration::from_millis(5),
            limit: Duration::from_secs(5),
        };

        fn home(name: &str) -> PathBuf {
            let dir = std::env::temp_dir()
                .join(format!("kiwi-cli-reconnect-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("daemon.token"), "tok\n").unwrap();
            dir
        }

        fn take(l: &UnixListener) -> (UnixStream, Value) {
            l.set_nonblocking(true).unwrap();
            let since = Instant::now();
            let s = loop {
                match l.accept() {
                    Ok((s, _)) => break s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(since.elapsed() < Duration::from_secs(5), "nobody connected");
                        std::thread::sleep(Duration::from_millis(2));
                    }
                    Err(e) => panic!("{e}"),
                }
            };
            s.set_nonblocking(false).unwrap();
            s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let mut line = String::new();
            r.read_line(&mut line).unwrap();
            (s, serde_json::from_str(&line).unwrap())
        }

        fn bind_again(sock: &Path) -> UnixListener {
            let _ = std::fs::remove_file(sock);
            UnixListener::bind(sock).unwrap()
        }

        struct Seen {
            frames: Vec<String>,
            events: Vec<Event>,
        }

        fn go(
            dir: &Path,
            sock: &Path,
            b: &Map<String, Value>,
            patience: Patience,
        ) -> (Result<Map<String, Value>, Error>, Seen) {
            let mut frames = vec![];
            let mut events = vec![];
            let got = run(
                || Conn::open_at(dir, sock, Some(Duration::from_secs(5))),
                sock,
                b,
                patience,
                |f| {
                    frames.push(
                        f["message"]["line"]
                            .as_str()
                            .unwrap_or_default()
                            .to_string(),
                    )
                },
                |e| events.push(e),
            );
            (got, Seen { frames, events })
        }

        fn listen() -> Map<String, Value> {
            body(
                json!({"path": ["listen"], "args": {}, "cwd": "/w", "env": {}, "json": false, "stream": false}),
            )
        }

        #[test]
        fn a_listener_outlives_its_daemon() {
            let dir = home("outlives");
            let sock = dir.join("daemon.sock");
            let first = bind_again(&sock);
            let s2 = sock.clone();
            let daemon = std::thread::spawn(move || {
                let (mut s, req) = take(&first);
                writeln!(s, r#"{{"id":1,"message":{{"line":"one"}}}}"#).unwrap();
                drop(s);
                drop(first);
                let _ = std::fs::remove_file(&s2);
                std::thread::sleep(Duration::from_millis(30));
                let second = bind_again(&s2);
                let (mut s, again) = take(&second);
                writeln!(s, r#"{{"id":1,"message":{{"line":"two"}}}}"#).unwrap();
                writeln!(s, r#"{{"id":1,"ok":true,"text":"done"}}"#).unwrap();
                second.set_nonblocking(true).unwrap();
                std::thread::sleep(Duration::from_millis(30));
                let more = second.accept().is_ok();
                (req, again, more)
            });
            let (got, seen) = go(&dir, &sock, &listen(), QUICK);
            let (req, again, more) = daemon.join().unwrap();
            assert_eq!(got.unwrap()["text"], "done");
            assert_eq!(seen.frames, ["one", "two"]);
            assert_eq!(seen.events, [Event::Waiting, Event::Back]);
            assert_eq!(req["path"], json!(["listen"]));
            assert_eq!(again["args"], json!({"shown": 1}));
            assert_eq!(again["path"], req["path"]);
            assert_eq!(again["cwd"], req["cwd"]);
            assert!(!more);
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn a_daemon_that_never_returns_ends_in_no_daemon() {
            let dir = home("never");
            let sock = dir.join("daemon.sock");
            let first = bind_again(&sock);
            let s2 = sock.clone();
            let daemon = std::thread::spawn(move || {
                let (mut s, _) = take(&first);
                writeln!(s, r#"{{"id":1,"message":{{"line":"one"}}}}"#).unwrap();
                drop(s);
                drop(first);
                let _ = std::fs::remove_file(&s2);
            });
            let short = Patience {
                limit: Duration::from_millis(60),
                ..QUICK
            };
            let started = Instant::now();
            let (got, seen) = go(&dir, &sock, &listen(), short);
            daemon.join().unwrap();
            let e = got.unwrap_err();
            assert!(matches!(e, Error::NoDaemon(ref p) if *p == sock));
            assert_eq!(e.exit(), 5);
            assert_eq!(e.fix().as_deref(), Some("channels daemon start"));
            assert!(started.elapsed() >= Duration::from_millis(60));
            assert!(started.elapsed() < Duration::from_secs(5));
            assert_eq!(seen.frames, ["one"]);
            assert_eq!(seen.events, [Event::Waiting]);
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn a_one_shot_command_fails_at_once() {
            let dir = home("oneshot");
            let sock = dir.join("daemon.sock");
            let first = bind_again(&sock);
            let daemon = std::thread::spawn(move || {
                let (s, req) = take(&first);
                drop(s);
                first.set_nonblocking(true).unwrap();
                std::thread::sleep(Duration::from_millis(50));
                (req, first.accept().is_ok())
            });
            let task = body(json!({"path": ["task"], "args": {}}));
            let started = Instant::now();
            let (got, seen) = go(&dir, &sock, &task, QUICK);
            let (req, more) = daemon.join().unwrap();
            let e = got.unwrap_err();
            assert!(e.line().starts_with("lost the channels daemon"));
            assert_eq!(e.exit(), 1);
            assert!(started.elapsed() < Duration::from_secs(5));
            assert!(seen.events.is_empty());
            assert_eq!(req["path"], json!(["task"]));
            assert!(!more);
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn a_refusal_after_reconnect_ends_the_listener() {
            let dir = home("refused");
            let sock = dir.join("daemon.sock");
            let first = bind_again(&sock);
            let s2 = sock.clone();
            let daemon = std::thread::spawn(move || {
                let (mut s, _) = take(&first);
                writeln!(s, r#"{{"id":1,"message":{{"line":"one"}}}}"#).unwrap();
                drop(s);
                drop(first);
                let _ = std::fs::remove_file(&s2);
                let second = bind_again(&s2);
                let (mut s, again) = take(&second);
                writeln!(
                    s,
                    r#"{{"id":1,"ok":false,"error":"no seat for this channel on this daemon"}}"#
                )
                .unwrap();
                again
            });
            let (got, seen) = go(&dir, &sock, &listen(), QUICK);
            let again = daemon.join().unwrap();
            let e = got.unwrap_err();
            assert_eq!(e.line(), "no seat for this channel on this daemon");
            assert_eq!(e.exit(), 1);
            assert_eq!(seen.frames, ["one"]);
            assert_eq!(seen.events, [Event::Waiting, Event::Back]);
            assert_eq!(again["path"], json!(["listen"]));
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn no_daemon_at_the_start_fails_at_once() {
            let dir = home("start");
            let sock = dir.join("daemon.sock");
            let started = Instant::now();
            let (got, seen) = go(&dir, &sock, &listen(), Patience::DAEMON);
            let e = got.unwrap_err();
            assert!(matches!(e, Error::NoDaemon(_)));
            assert_eq!(e.exit(), 5);
            assert!(started.elapsed() < Duration::from_secs(1));
            assert!(seen.events.is_empty());
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
