#![cfg(unix)]

mod home;

use home::{Home, said, write};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixListener;
use std::process::{Output, Stdio};
use std::sync::mpsc;
use std::time::Duration;

const WAIT: Duration = Duration::from_secs(20);

fn login_whose_daemon(answers: Option<Value>) -> Output {
    let home = Home::new();
    let dir = home.kiwi();
    std::fs::create_dir_all(&dir).unwrap();
    let sock = dir.join("daemon.sock");
    let listener = UnixListener::bind(&sock).unwrap();
    write(&dir.join("daemon.token"), "t");
    let (hung_up, left) = mpsc::channel();
    let gone = sock.clone();
    std::thread::spawn(move || {
        let mut login = listener.accept().unwrap().0;
        let mut lines = BufReader::new(login.try_clone().unwrap()).lines();
        let mut next =
            || -> Value { serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap() };
        let hello = next();
        assert_eq!(hello["verb"], "hello");
        let hi = json!({ "id": hello["id"], "ok": true, "version": "99.0.0", "protocol": 10, "pid": 1, "runtime": "rust" });
        writeln!(login, "{hi}").unwrap();
        let asked = next();
        if answers.is_none() {
            std::fs::remove_file(&gone).unwrap();
        }
        let question =
            json!({ "id": asked["id"], "event": { "ask": "q1", "question": "Is it yours? " } });
        writeln!(login, "{question}").unwrap();
        if let Some(mut answer) = answers {
            let mut second = listener.accept().unwrap().0;
            let mut line = String::new();
            BufReader::new(second.try_clone().unwrap())
                .read_line(&mut line)
                .unwrap();
            let told: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(told["args"], json!({ "answer": "q1", "yes": true }));
            answer["id"] = told["id"].clone();
            writeln!(second, "{answer}").unwrap();
        }
        let _ = hung_up.send(login.read(&mut [0; 1]).unwrap_or(0));
    });
    let mut child = home.command("login").stdin(Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(b"y\n").unwrap();
    let waited = left.recv_timeout(WAIT);
    if waited.is_err() {
        let _ = child.kill();
    }
    let out = child.wait_with_output().unwrap();
    assert_eq!(waited, Ok(0), "the login never hung up: {}", said(&out));
    let _ = std::fs::remove_file(&sock);
    out
}

#[test]
fn a_login_whose_answer_finds_no_daemon_ends_and_hangs_up() {
    let out = login_whose_daemon(None);
    assert_eq!(out.status.code(), Some(5), "{}", said(&out));
    assert!(said(&out).contains("no channels daemon"), "{}", said(&out));
}

#[test]
fn a_login_whose_answer_is_refused_ends_and_hangs_up() {
    let out = login_whose_daemon(Some(
        json!({ "ok": false, "error": "that login isn't waiting" }),
    ));
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(said(&out).contains("isn't waiting"), "{}", said(&out));
}
