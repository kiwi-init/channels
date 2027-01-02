#![cfg(unix)]

mod home;

use home::{Home, said, write};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const OLDER: &str = "0.0.0-rc.1";
const NEWER: &str = "1.0.0";

type Answer = fn(&Value, usize) -> Option<Value>;

struct Fake {
    asked: Arc<Mutex<Vec<String>>>,
    stopped: Arc<AtomicBool>,
}

struct Files(Vec<PathBuf>);

impl Drop for Files {
    fn drop(&mut self) {
        for f in &self.0 {
            let _ = std::fs::remove_file(f);
        }
    }
}

impl Fake {
    fn start(home: &Home, version: &'static str, rust: bool, answer: Answer) -> Fake {
        let dir = home.kiwi();
        std::fs::create_dir_all(&dir).unwrap();
        let (sock, lock) = (dir.join("daemon.sock"), dir.join("daemon.lock"));
        let listener = UnixListener::bind(&sock).unwrap();
        write(&dir.join("daemon.token"), "t");
        write(&lock, &std::process::id().to_string());
        let files = Arc::new(Mutex::new(Some(Files(vec![sock.clone(), lock]))));
        let fake = Fake {
            asked: Arc::default(),
            stopped: Arc::default(),
        };
        let (asked, stopped) = (fake.asked.clone(), fake.stopped.clone());
        std::thread::spawn(move || {
            for s in listener.incoming() {
                if stopped.load(Ordering::SeqCst) {
                    return;
                }
                let (asked, stopped) = (asked.clone(), stopped.clone());
                let (files, sock) = (files.clone(), sock.clone());
                let stream = s.unwrap();
                std::thread::spawn(move || {
                    let mut w = stream.try_clone().unwrap();
                    for line in BufReader::new(stream).lines() {
                        let Ok(line) = line else { return };
                        if stopped.load(Ordering::SeqCst) {
                            return;
                        }
                        let req: Value = serde_json::from_str(&line).unwrap();
                        let verb = req["verb"].as_str().unwrap().to_string();
                        let nth = {
                            let mut all = asked.lock().unwrap();
                            all.push(verb.clone());
                            all.iter().filter(|v| **v == verb).count()
                        };
                        let mut r = match (verb.as_str(), answer(&req, nth)) {
                            (_, Some(r)) => r,
                            ("hello", _) if rust => {
                                json!({ "version": version, "protocol": 10, "pid": 1, "runtime": "rust" })
                            }
                            ("hello", _) => {
                                json!({ "version": version, "protocol": 10, "pid": 1 })
                            }
                            ("stop", _) => json!({}),
                            ("cmd", _) if req["path"] == json!(["daemon", "stop"]) => {
                                json!({ "text": "", "stopping": true })
                            }
                            _ => json!({ "ok": false, "error": "isn't in the Rust daemon yet" }),
                        };
                        while r["waits"] == true && !stopped.load(Ordering::SeqCst) {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        if stopped.load(Ordering::SeqCst) {
                            return;
                        }
                        r["id"] = req["id"].clone();
                        if r["ok"].is_null() {
                            r["ok"] = true.into();
                        }
                        let stops = r["ok"] == true && (verb == "stop" || r["stopping"] == true);
                        if stops {
                            stopped.store(true, Ordering::SeqCst);
                            drop(files.lock().unwrap().take());
                        }
                        let _ = w.write_all(format!("{r}\n").as_bytes());
                        if stops {
                            let _ = UnixStream::connect(&sock);
                            return;
                        }
                    }
                });
            }
        });
        fake
    }

    fn stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    fn asked(&self, verb: &str) -> usize {
        let all = self.asked.lock().unwrap();
        all.iter().filter(|v| *v == verb).count()
    }
}

fn from_the_old_one(req: &Value) -> Option<Value> {
    (req["path"] == json!(["lock"])).then(|| json!({ "text": "from the old one" }))
}

fn gives_way(req: &Value, _: usize) -> Option<Value> {
    match req["verb"].as_str()? {
        "give-way" => Some(json!({ "stopping": true, "soon": false })),
        _ => from_the_old_one(req),
    }
}

fn is_busy(req: &Value, _: usize) -> Option<Value> {
    match req["verb"].as_str()? {
        "give-way" => Some(json!({ "stopping": false, "soon": false })),
        _ => from_the_old_one(req),
    }
}

fn is_busy_for_a_moment(req: &Value, nth: usize) -> Option<Value> {
    match req["verb"].as_str()? {
        "give-way" => Some(json!({ "stopping": nth > 3, "soon": nth <= 3 })),
        _ => from_the_old_one(req),
    }
}

fn rc7(req: &Value, harness: &str, listeners: Value) -> Option<Value> {
    match req["verb"].as_str()? {
        "listeners" => Some(json!({ "listeners": listeners })),
        "cmd" if req["path"] == json!(["agent"]) => {
            Some(json!({ "text": "", "data": [{ "agent": "wren", "harness": harness }] }))
        }
        _ => from_the_old_one(req),
    }
}

fn assert_kept(home: &Home, fake: &Fake) {
    let o = home.run("lock");
    assert!(o.status.success(), "{}", said(&o));
    assert_eq!(
        String::from_utf8_lossy(&o.stdout).trim(),
        "from the old one"
    );
    assert!(!fake.stopped());
    assert_eq!(home.log(), "");
}

fn assert_replaced(home: &Home, fake: &Fake) {
    let o = home.run("lock");
    assert!(o.status.success(), "{}\n{}", said(&o), home.log());
    assert!(!String::from_utf8_lossy(&o.stdout).contains("old one"));
    assert_eq!(String::from_utf8_lossy(&o.stderr), "", "it isn't announced");
    assert!(fake.stopped());
    assert_eq!(
        home.log().matches("0.0.0 listening on").count(),
        1,
        "{}",
        home.log()
    );
}

#[test]
fn an_older_daemon_is_replaced() {
    let home = Home::new();
    let fake = Fake::start(&home, OLDER, true, gives_way);
    assert_replaced(&home, &fake);
    assert_eq!(fake.asked("stop"), 0);
}

#[test]
fn an_older_daemon_that_is_busy_for_a_moment_is_replaced() {
    let home = Home::new();
    let fake = Fake::start(&home, OLDER, true, is_busy_for_a_moment);
    assert_replaced(&home, &fake);
}

#[test]
fn a_newer_or_same_daemon_is_never_asked_to_go() {
    for version in [NEWER, "0.0.0"] {
        let home = Home::new();
        let fake = Fake::start(&home, version, true, gives_way);
        assert_kept(&home, &fake);
        let o = home.run("daemon start");
        assert!(o.status.success(), "{}", said(&o));
        assert_eq!(fake.asked("give-way") + fake.asked("stop"), 0);
    }
}

#[test]
fn an_older_daemon_with_agents_answers_until_a_restart() {
    let home = Home::new();
    let fake = Fake::start(&home, OLDER, true, is_busy);
    assert_kept(&home, &fake);
    let start = home.run("daemon start");
    assert!(start.status.success(), "{}", said(&start));
    let text = String::from_utf8_lossy(&start.stdout).into_owned();
    assert!(text.contains(OLDER), "{text}");
    assert!(text.contains("channels daemon restart"), "{text}");
    assert!(!fake.stopped());
    let restart = home.run("daemon restart");
    assert!(restart.status.success(), "{}", said(&restart));
    assert!(fake.stopped());
    assert!(home.up());
}

#[test]
fn the_typescript_daemon_is_replaced() {
    let home = Home::new();
    let fake = Fake::start(&home, OLDER, false, |req, _| from_the_old_one(req));
    assert_replaced(&home, &fake);
    assert_eq!((fake.asked("give-way"), fake.asked("stop")), (0, 1));
}

#[test]
fn a_daemon_that_cant_say_is_replaced_when_it_hosts_nothing() {
    let home = Home::new();
    let fake = Fake::start(&home, OLDER, true, |r, _| rc7(r, "none", json!([])));
    assert_replaced(&home, &fake);
}

#[test]
fn a_daemon_that_cant_say_is_kept_when_it_hosts_something() {
    let hosts: [Answer; 3] = [
        |r, _| rc7(r, "claude", json!([])),
        |r, _| rc7(r, "none", json!([{ "agent": "wren" }])),
        |r, _| from_the_old_one(r),
    ];
    for answer in hosts {
        let home = Home::new();
        let fake = Fake::start(&home, OLDER, true, answer);
        assert_kept(&home, &fake);
        assert_eq!(fake.asked("stop"), 0);
    }
}

#[test]
fn a_command_that_starts_no_daemon_replaces_none() {
    let home = Home::new();
    let fake = Fake::start(&home, OLDER, true, gives_way);
    for line in ["hooks", "daemon --json"] {
        home.run(line);
    }
    assert_eq!(fake.asked("cmd"), 2);
    assert_eq!(fake.asked("give-way"), 0);
    assert_eq!(fake.asked("hello"), 2, "it says a request follows");
}

#[test]
fn an_update_is_this_commands_own_beside_an_older_daemon() {
    for (version, asks_it) in [(OLDER, 0), ("0.0.0", 1), (NEWER, 1)] {
        let home = Home::new();
        let fake = Fake::start(&home, version, true, |_, _| None);
        let o = home.run("update");
        assert_eq!(fake.asked("cmd"), asks_it, "{version}: {}", said(&o));
        let own = said(&o).contains("update can't replace it");
        assert_eq!(own, asks_it == 0, "{version}: {}", said(&o));
        assert!(!fake.stopped());
        assert_eq!(fake.asked("give-way"), 0);
    }
}

#[test]
fn a_loop_keeps_the_daemon_that_runs_it() {
    let home = Home::new();
    let fake = Fake::start(&home, OLDER, true, |r, _| rc7(r, "none", json!([])));
    let cfg = json!({ "bindings": { "/w": [
        { "alias": "main", "as": "wren", "hold": { "holder": { "pid": 1 } } },
    ] } });
    write(&home.kiwi().join("config.json"), &cfg.to_string());
    assert_kept(&home, &fake);
}

#[test]
fn commands_at_once_replace_it_once() {
    let home = Home::new();
    let fake = Fake::start(&home, OLDER, true, gives_way);
    let all: Vec<_> = (0..12)
        .map(|_| home.command("lock").spawn().unwrap())
        .collect();
    for child in all {
        let o = child.wait_with_output().unwrap();
        assert!(o.status.success(), "{}\n{}", said(&o), home.log());
    }
    assert!(fake.stopped());
    assert_eq!(fake.asked("give-way"), 1);
    let log = home.log();
    assert_eq!(log.matches("listening on").count(), 1, "{log}");
    assert!(!log.contains("stopping"), "{log}");
    assert!(!log.contains("another kiwi daemon"), "{log}");
}

fn hook_lost_midway(event: &str) -> (std::process::Output, Fake) {
    let home = Home::new();
    let old = Fake::start(&home, OLDER, true, |req, _| {
        (req["verb"] == "hook").then(|| json!({ "waits": true }))
    });
    std::thread::scope(|s| {
        let hook = s.spawn(|| home.hook(event));
        let until = Instant::now() + Duration::from_secs(5);
        while old.asked("hook") == 0 && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(old.asked("hook"), 1);
        assert!(home.run("daemon stop").status.success());
        assert!(old.stopped());
        let new = Fake::start(&home, "0.0.0", true, |req, _| {
            (req["verb"] == "hook")
                .then(|| json!({ "answers": [{ "kind": "raw", "text": "a message" }] }))
        });
        let said = hook.join().unwrap();
        assert_eq!(old.asked("hook"), 1);
        (said, new)
    })
}

#[test]
fn a_listen_hook_that_loses_its_daemon_asks_the_next_one() {
    let (o, new) = hook_lost_midway("listen");
    assert_eq!(new.asked("hook"), 1, "{}", said(&o));
    assert_eq!(String::from_utf8_lossy(&o.stderr), "");
    let out = String::from_utf8_lossy(&o.stdout).into_owned();
    assert!(out.contains("a message"), "{}", said(&o));
}

#[test]
fn a_permission_is_not_asked_twice() {
    let (o, new) = hook_lost_midway("permission");
    assert_eq!(new.asked("hook"), 0, "{}", said(&o));
}

#[test]
fn a_command_says_how_many_reads_the_daemon_had_counted_when_it_started() {
    let home = Home::new();
    let _fake = Fake::start(&home, "0.0.0", true, |req, _| {
        (req["path"] == json!(["lock"]))
            .then(|| json!({ "text": format!("reads {}", req["env"]["CHANNELS_READS"]) }))
    });
    let says = |reads: &str| {
        let o = home
            .command("lock")
            .env("CHANNELS_READS", "999")
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&o.stdout).trim(), reads);
    };
    says("reads \"none\"");
    write(&home.kiwi().join("reads"), "gen 12\n");
    says("reads \"gen 12\"");
    std::fs::remove_file(home.kiwi().join("reads")).unwrap();
    std::fs::create_dir(home.kiwi().join("reads")).unwrap();
    says("reads \"unreadable\"");
}

struct Screen {
    keys: std::fs::File,
    side: std::fs::File,
}

impl Screen {
    fn open() -> Screen {
        use rustix::pty::{OpenptFlags, grantpt, openpt, ptsname, unlockpt};
        let main = openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY).unwrap();
        grantpt(&main).unwrap();
        unlockpt(&main).unwrap();
        let path = ptsname(&main, vec![]).unwrap().into_string().unwrap();
        let mut side = std::fs::OpenOptions::new();
        Screen {
            keys: main.into(),
            side: side.read(true).write(true).open(path).unwrap(),
        }
    }

    fn runs(&mut self, home: &Home, args: &[&str], keys: &str) -> (Option<i32>, String) {
        let stdin = self.side.try_clone().unwrap();
        self.runs_from(home, args, keys, stdin)
    }

    fn runs_from(
        &mut self,
        home: &Home,
        args: &[&str],
        keys: &str,
        stdin: std::fs::File,
    ) -> (Option<i32>, String) {
        let side = || self.side.try_clone().unwrap();
        let mut command = home.command(args[0]);
        command.args(&args[1..]).env("CHANNELS_TERMINAL", "stale");
        command.stdin(stdin).stdout(side()).stderr(side());
        let mut child = command.spawn().unwrap();
        self.keys.write_all(keys.as_bytes()).unwrap();
        let code = child.wait().unwrap().code();
        self.side.write_all(b"\nTHE END\n").unwrap();
        let mut said = Vec::new();
        while !said.ends_with(b"THE END\r\n") {
            let mut byte = [0];
            self.keys.read_exact(&mut byte).unwrap();
            said.push(byte[0]);
        }
        (code, String::from_utf8(said).unwrap())
    }
}

fn cancels_what_was_asked(req: &Value, nth: usize) -> Option<Value> {
    if req["verb"] == "hello" {
        return Some(
            json!({ "version": "0.0.0", "protocol": 10, "pid": 1, "runtime": "rust", "checksSeen": true }),
        );
    }
    cancels_whatever_it_is_told(req, nth)
}

fn cancels_whatever_it_is_told(req: &Value, _: usize) -> Option<Value> {
    if req["path"] == json!(["lock"]) {
        let terminal = req["env"]["CHANNELS_TERMINAL"].as_str().unwrap_or("none");
        return Some(json!({ "text": format!("terminal={terminal}.") }));
    }
    if req["path"] != json!(["task", "cancel"]) {
        return None;
    }
    Some(match req["args"]["seen"].as_str() {
        Some("12:2@abc") => json!({ "text": "cancelled it" }),
        Some(_) => json!({ "ok": false, "error": "not what was asked" }),
        None => json!({
            "ok": false,
            "error": "not shown here: --seen 12:2@abc",
            "ask": { "text": "Cancel T7?", "seen": "12:2@abc" },
        }),
    })
}

#[test]
fn a_person_answers_on_the_terminal_and_a_script_is_told_the_option() {
    let home = Home::new();
    let fake = Fake::start(&home, "0.0.0", true, cancels_what_was_asked);
    let mut screen = Screen::open();
    let cancel = ["task", "cancel", "T7", "stale"];
    let (code, said) = screen.runs(&home, &cancel, "y\n");
    assert_eq!(code, Some(0), "{said}");
    assert!(said.contains("Cancel T7? [y/N]"), "{said}");
    assert!(said.contains("cancelled it"), "{said}");
    assert_eq!(fake.asked("cmd"), 2);
    let (code, said) = screen.runs(&home, &cancel, "\n");
    assert_eq!(code, Some(1), "{said}");
    assert!(said.contains("nothing was sent"), "{said}");
    assert_eq!(fake.asked("cmd"), 3);

    let mut script = home.command("task");
    script.args(&cancel[1..]);
    let o = script.output().unwrap();
    assert_eq!(o.status.code(), Some(1));
    let errors = String::from_utf8_lossy(&o.stderr).to_string();
    assert!(errors.contains("--seen 12:2@abc"), "{errors}");
    assert!(!errors.contains("[y/N]"), "{errors}");
    script.args(["--seen", "12:2@abc"]);
    assert_eq!(script.output().unwrap().status.code(), Some(0));
}

#[test]
fn a_daemon_that_can_not_check_what_was_seen_gets_no_decision() {
    let home = Home::new();
    let fake = Fake::start(&home, "0.0.0", true, cancels_whatever_it_is_told);
    let mut screen = Screen::open();
    let cancel = ["task", "cancel", "T7", "stale"];
    let (code, said) = screen.runs(&home, &cancel, "y\n");
    assert_eq!(code, Some(1), "{said}");
    assert!(said.contains("channels daemon restart"), "{said}");
    assert_eq!(fake.asked("cmd"), 1, "only the question");
    let mut script = home.command("task");
    let o = script
        .args(&cancel[1..])
        .args(["--seen", "12:2@abc"])
        .output()
        .unwrap();
    assert_eq!(o.status.code(), Some(1));
    let errors = String::from_utf8_lossy(&o.stderr).to_string();
    assert!(errors.contains("nothing was sent"), "{errors}");
    assert_eq!(fake.asked("cmd"), 1);
}

#[test]
fn a_question_on_one_terminal_takes_no_answer_from_another() {
    let home = Home::new();
    let fake = Fake::start(&home, "0.0.0", true, cancels_what_was_asked);
    let (mut shows, mut types) = (Screen::open(), Screen::open());
    types.keys.write_all(b"y\n").unwrap();
    let keys = types.side.try_clone().unwrap();
    let cancel = ["task", "cancel", "T7", "stale"];
    let (code, said) = shows.runs_from(&home, &cancel, "", keys);
    assert_eq!(code, Some(1), "{said}");
    assert!(!said.contains("[y/N]"), "{said}");
    assert!(said.contains("--seen 12:2@abc"), "{said}");
    assert_eq!(fake.asked("cmd"), 1);
}

fn shows_a_task(req: &Value, _: usize) -> Option<Value> {
    (req["verb"] == "cmd").then(|| json!({ "text": "T7 Work", "printed": "look-1" }))
}

#[test]
fn a_command_reports_what_it_printed_and_nothing_when_it_could_not() {
    let home = Home::new();
    let fake = Fake::start(&home, "0.0.0", true, shows_a_task);
    let show = |out: std::process::Stdio| {
        let mut command = home.command("task");
        command.args(["show", "T7"]).stdout(out).status().unwrap()
    };
    let full = std::fs::OpenOptions::new().write(true).open("/dev/full");
    if let Ok(full) = full {
        show(full.into());
        assert_eq!(fake.asked("printed"), 0);
    }
    show(std::process::Stdio::null());
    assert_eq!(fake.asked("printed"), 1);
}

#[test]
fn a_command_says_which_terminal_shows_what_it_prints() {
    let home = Home::new();
    let _fake = Fake::start(&home, "0.0.0", true, cancels_what_was_asked);
    let (mut a, mut b) = (Screen::open(), Screen::open());
    let name = |screen: &mut Screen| {
        let (_, said) = screen.runs(&home, &["lock"], "");
        let from = said.split("terminal=").nth(1).unwrap().to_string();
        from.split('.').next().unwrap().to_string()
    };
    let (first, again, other) = (name(&mut a), name(&mut a), name(&mut b));
    assert_eq!(first, again);
    assert_ne!(first, other);
    assert!(first != "none" && first != "stale" && other != "none");
    let mut piped = home.command("lock");
    let o = piped.env("CHANNELS_TERMINAL", "stale").output().unwrap();
    assert!(said(&o).contains("terminal=none."), "{}", said(&o));
}
