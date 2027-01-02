//! A `~/.kiwi` that the person made a link, to a folder on another disk for example. Runs the real
//! binary as a person does, with no home named in the environment.
#![cfg(unix)]

mod home;

use home::{Home, said, write};
use std::os::unix::fs::symlink;
use std::path::PathBuf;
use std::process::Output;
use std::time::{Duration, Instant};

struct Person {
    home: Home,
}

impl Person {
    fn new() -> Person {
        let person = Person { home: Home::new() };
        person.folder_with("mine", "alpha");
        symlink("mine", person.at(".kiwi")).unwrap();
        person
    }

    fn at(&self, name: &str) -> PathBuf {
        self.home.dir.path().join(name)
    }

    fn folder_with(&self, name: &str, channel: &str) {
        std::fs::create_dir(self.at(name)).unwrap();
        let channel = serde_json::json!({ channel: { "code": "c", "roomId": channel, "relay": "http://127.0.0.1:9" } });
        let config = serde_json::json!({ "channels": channel, "bindings": {} });
        write(&self.at(name).join("config.json"), &config.to_string());
    }

    fn command(&self, line: &str) -> std::process::Command {
        let mut command = self.home.command(line);
        command.env_remove("CHANNELS_HOME");
        command
    }

    fn run(&self, line: &str) -> Output {
        self.command(line).output().unwrap()
    }

    fn channels(&self) -> String {
        let listed = self.run("channel");
        assert!(listed.status.success(), "{}", said(&listed));
        String::from_utf8_lossy(&listed.stdout).into_owned()
    }

    fn stopped(&self, folder: &str) {
        self.run("daemon stop");
        let until = Instant::now() + Duration::from_secs(5);
        while self.at(folder).join("daemon.lock").exists() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Person {
    fn drop(&mut self) {
        self.stopped("mine");
    }
}

#[test]
fn the_folder_it_leads_to_stays_the_home() {
    let person = Person::new();
    let starts: Vec<_> = (0..8)
        .map(|_| person.command("daemon start").spawn().unwrap())
        .collect();
    for start in starts {
        let o = start.wait_with_output().unwrap();
        assert!(o.status.success(), "{}", said(&o));
        assert_eq!(String::from_utf8_lossy(&o.stderr), "");
    }
    let log = std::fs::read_to_string(person.at("mine/daemon.log")).unwrap();
    assert_eq!(log.matches("listening on").count(), 1, "{log}");
    assert!(person.channels().contains("alpha"));
    let again = person.run("daemon restart");
    assert!(again.status.success(), "{}", said(&again));
    assert!(person.channels().contains("alpha"));
    assert!(person.at("mine/daemon.lock").exists());
    assert!(!person.at(".channels").exists());
}

#[test]
fn a_link_that_leads_nowhere_starts_nothing() {
    let person = Person::new();
    std::fs::rename(person.at("mine"), person.at("away")).unwrap();
    for (line, code) in [("daemon start", 5), ("lock", 5), ("daemon run", 1)] {
        let o = person.run(line);
        assert_eq!(o.status.code(), Some(code), "{line}: {}", said(&o));
        let err = String::from_utf8_lossy(&o.stderr).into_owned();
        assert!(err.contains("there is no folder there"), "{line}: {err}");
    }
    assert!(!person.at(".channels").exists());
    assert!(!person.at("mine").exists());
    std::fs::rename(person.at("away"), person.at("mine")).unwrap();
    assert!(person.channels().contains("alpha"));
}

#[test]
fn somebody_with_two_folders_is_told_how_to_get_back() {
    let person = Person::new();
    person.folder_with(".channels", "beta");
    let told = |o: &Output| {
        let err = String::from_utf8_lossy(&o.stderr).into_owned();
        let aside = person.at(".channels-aside");
        let named = [person.at(".kiwi"), person.at("mine"), aside];
        named.iter().all(|p| err.contains(&*p.to_string_lossy()))
    };
    let started = person.run("daemon start");
    assert!(told(&started), "{}", said(&started));
    let unknown = person.run("-c alpha --as bee send hello");
    assert!(told(&unknown), "{}", said(&unknown));
    let list = person.run("channel");
    assert!(told(&list), "{}", said(&list));
    let other = person.run("lock");
    assert!(!told(&other), "only where it helps: {}", said(&other));

    person.stopped(".channels");
    std::fs::rename(person.at(".channels"), person.at(".channels-aside")).unwrap();
    assert!(person.channels().contains("alpha"));
    let aside = |line: &str| {
        let mut command = person.command(line);
        command.env("CHANNELS_HOME", person.at(".channels-aside"));
        command.output().unwrap()
    };
    let later = aside("channel");
    aside("daemon stop");
    assert!(
        String::from_utf8_lossy(&later.stdout).contains("beta"),
        "{}",
        said(&later)
    );
    let started = person.run("daemon restart");
    assert!(started.status.success(), "{}", said(&started));
    assert!(!person.at(".channels").exists());
}
