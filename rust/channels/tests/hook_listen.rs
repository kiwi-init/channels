mod room;

use room::{Home, said};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

struct Session(Child);

impl Session {
    fn start() -> Session {
        let (program, args): (_, &[&str]) = if cfg!(windows) {
            ("ping", &["-n", "120", "127.0.0.1"])
        } else {
            ("sleep", &["120"])
        };
        let mut waits = Command::new(program);
        Session(waits.args(args).stdout(Stdio::null()).spawn().unwrap())
    }

    fn end(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.end();
    }
}

fn listening(home: &Home, session: &Session) -> Child {
    let hook = home.hook("listen", session.0.id());
    let last = Instant::now() + Duration::from_secs(20);
    while !home.armed() {
        assert!(
            Instant::now() < last,
            "the hook never listened\n{}",
            home.log()
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    hook
}

fn ended(mut child: Child, home: &Home) -> Output {
    let last = Instant::now() + Duration::from_secs(20);
    while child.try_wait().unwrap().is_none() {
        if Instant::now() > last {
            let _ = child.kill();
            let o = child.wait_with_output().unwrap();
            panic!("the hook never ended: {}\n{}", said(&o), home.log());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    child.wait_with_output().unwrap()
}

#[test]
fn a_message_sent_while_the_daemon_is_replaced_wakes_the_waiting_session() {
    let (home, relay) = Home::seated();
    let session = Session::start();
    home.run("daemon start");
    let mut hook = listening(&home, &session);

    home.run("daemon stop");
    relay.say("@wren the build is green");
    std::thread::sleep(Duration::from_millis(500));
    assert!(hook.try_wait().unwrap().is_none(), "it waits for a daemon");
    home.run("daemon start");

    let o = ended(hook, &home);
    assert_eq!(o.status.code(), Some(2), "{}\n{}", said(&o), home.log());
    let told = String::from_utf8_lossy(&o.stderr);
    assert!(told.contains("the build is green"), "{}", said(&o));
}

#[test]
fn a_hook_waiting_for_a_daemon_ends_with_its_session() {
    let (home, _relay) = Home::seated();
    let mut session = Session::start();
    home.run("daemon start");
    let mut hook = listening(&home, &session);

    home.run("daemon stop");
    std::thread::sleep(Duration::from_millis(500));
    assert!(hook.try_wait().unwrap().is_none(), "it waits for a daemon");
    session.end();

    let o = ended(hook, &home);
    assert_eq!(o.status.code(), Some(0), "{}", said(&o));
    assert!(o.stdout.is_empty(), "{}", said(&o));
}

#[cfg(unix)]
#[test]
fn the_other_hooks_dont_wait_for_a_lost_daemon() {
    use std::io::{BufRead, BufReader};
    use std::os::unix::net::UnixListener;
    for event in ["session-start", "prompt", "stop", "permission"] {
        let home = Home::new();
        let session = Session::start();
        let l = UnixListener::bind(kiwi_ipc::socket_path(&home.kiwi())).unwrap();
        let hook = home.hook(event, session.0.id());
        let (s, _) = l.accept().unwrap();
        let mut asked = String::new();
        BufReader::new(&s).read_line(&mut asked).unwrap();
        drop(s);
        let lost = Instant::now();
        let o = ended(hook, &home);
        assert!(
            lost.elapsed() < Duration::from_millis(900),
            "{event}: {}",
            said(&o)
        );
        assert_eq!(o.status.code(), Some(0), "{event}: {}", said(&o));
        l.set_nonblocking(true).unwrap();
        assert!(l.accept().is_err(), "{event} asked again");
        std::fs::remove_file(kiwi_ipc::socket_path(&home.kiwi())).unwrap();
    }
}
