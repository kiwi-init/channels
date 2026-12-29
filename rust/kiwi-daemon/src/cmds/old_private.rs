use super::{Out, done, fail};
use crate::session::cache::{Copies, Gone, SetAside};
use crate::store::Store;
use jiff::tz::TimeZone;
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;

const HOW: &str = "kiwi doctor --old-private --delete";
const NOT_AN_AGENT: &str = "an agent can't delete old private messages: ask the person to run kiwi doctor --old-private --delete";
const WHY: &str =
    "Kiwi can't be sure that the relay still has all of these, so this may be the only copy.";
const UNFINISHED: &str = "Cleaning up after deleted private messages isn't finished: their text may still be in Kiwi's files on this computer. Kiwi goes on by itself while its daemon runs, and each time you run kiwi doctor --old-private.";
const CHANGED: &str = "nothing was deleted: the set-aside messages changed since they were listed, so look again first";
const BY_ITSELF: &str = "In a channel you are still in, Kiwi removes them by itself once it has loaded all of them again.";

const BUSY: &str = "a cleanup is already running, so nothing was deleted: try again in a moment";
const LEFT: &str = "deleted the old private messages that were listed. Others are set aside on this computer now: to see them, kiwi doctor --old-private";

fn shown(c: &CmdParams) -> Option<&str> {
    c.args.get("shown").and_then(Value::as_str)
}

pub fn confirmed(c: &CmdParams) -> bool {
    c.args.get("delete").and_then(Value::as_bool) == Some(true) && shown(c).is_some()
}

fn refused(text: &str, why: &str) -> Out {
    Ok(json!({ "text": text, "data": { "deleted": false, why: true }, "exit": 1 }))
}

pub fn answer(home: &Path, store: &Store, c: &CmdParams, by_agent: bool) -> Out {
    let said = |k: &str| c.args.get(k).and_then(Value::as_bool) == Some(true);
    let (delete, asking) = (said("delete"), said("asking"));
    if by_agent && (delete || asking) {
        return Err(fail(NOT_AN_AGENT));
    }
    if !delete {
        let copies = store.copies(home).map_err(fail)?;
        let names = channel_names(home);
        let mut shown = view(&copies, &names);
        if !by_agent {
            shown["mark"] = json!(copies.mark);
        }
        return done(listed(&copies, &names, asking), shown);
    }
    let Some(shown) = shown(c) else {
        return Err(fail(format!(
            "a person has to confirm this: run {HOW} in a terminal, or open Settings, Agents in the Channels app"
        )));
    };
    match store.delete_copies(home, shown) {
        Ok(Gone::Deleted { finished, left }) => {
            let mut said = vec![match left {
                true => LEFT,
                false => "deleted: no old private messages are set aside on this computer any more",
            }];
            if !finished {
                said.push(UNFINISHED);
            }
            done(
                said.join("\n"),
                json!({ "deleted": true, "finished": finished, "left": left }),
            )
        }
        Ok(Gone::Changed) => refused(CHANGED, "changed"),
        Ok(Gone::Busy) => refused(BUSY, "busy"),
        Err(e) => Err(fail(format!("nothing was deleted: {e}"))),
    }
}

fn channel_names(home: &Path) -> BTreeMap<String, String> {
    let cfg = crate::hooks::config::load(home).unwrap_or_default();
    let channels = cfg.get("channels").and_then(Value::as_object);
    channels
        .into_iter()
        .flatten()
        .filter_map(|(alias, ch)| {
            Some((
                ch.get("roomId")?.as_str()?.to_string(),
                alias.replace(char::is_control, ""),
            ))
        })
        .collect()
}

fn view(copies: &Copies, names: &BTreeMap<String, String>) -> Value {
    let list: Vec<Value> = copies
        .rooms
        .iter()
        .map(|r| {
            json!({
                "channel": names.get(&r.room),
                "messages": r.messages,
                "first": r.first,
                "last": r.last,
            })
        })
        .collect();
    json!({ "copies": list, "unfinished": copies.unfinished })
}

fn day(ms: i64, zone: &TimeZone) -> Option<String> {
    let at = jiff::Timestamp::from_millisecond(ms).ok()?;
    Some(at.to_zoned(zone.clone()).date().to_string())
}

fn row(r: &SetAside, names: &BTreeMap<String, String>, zone: &TimeZone) -> String {
    let channel = names
        .get(&r.room)
        .map_or("a channel this computer has left", String::as_str);
    let count = match r.messages {
        0 => "a summary of private messages".to_string(),
        1 => "1 private message".to_string(),
        n => format!("{n} private messages"),
    };
    let on = |ms: Option<i64>| ms.and_then(|ms| day(ms, zone));
    let when = match (on(r.first), on(r.last)) {
        (Some(a), Some(b)) if a == b => format!(", from {a}"),
        (Some(a), Some(b)) => format!(", from {a} to {b}"),
        _ => String::new(),
    };
    format!("  {channel}: {count}{when}")
}

fn listed(copies: &Copies, names: &BTreeMap<String, String>, asking: bool) -> String {
    if copies.rooms.is_empty() {
        let none = "no old private messages are set aside on this computer";
        return match copies.unfinished {
            true => format!("{none}\n{UNFINISHED}"),
            false => none.into(),
        };
    }
    let zone = TimeZone::system();
    let mut lines = vec!["Old private messages set aside on this computer:".to_string()];
    lines.extend(copies.rooms.iter().map(|r| row(r, names, &zone)));
    lines.extend([WHY.to_string(), BY_ITSELF.to_string()]);
    if copies.unfinished {
        lines.push(UNFINISHED.to_string());
    }
    if !asking {
        lines.push(format!("To delete them for good: {HOW}"));
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Map;

    const SECRET: &str = "the spare key is under the blue pot";

    struct Kept {
        home: tempfile::TempDir,
        store: Store,
    }

    impl Kept {
        fn new() -> Kept {
            let home = tempfile::tempdir().unwrap();
            let store = Store::open(&home.path().join("kiwi.db")).unwrap();
            std::fs::create_dir_all(home.path().join("cache")).unwrap();
            Kept { home, store }
        }

        fn with_copies() -> Kept {
            let k = Kept::new();
            let config = json!({ "channels": { "garden": { "roomId": "R1" } } });
            std::fs::write(k.home.path().join("config.json"), config.to_string()).unwrap();
            let open = |seq: i64, ts: i64| json!({"seq": seq, "ts": ts, "body": SECRET, "sealed": {"room": "r", "n": 1}});
            let public = json!({"seq": 3, "ts": 3, "body": "hello all"});
            k.store
                .older_version_wrote(
                    "R1",
                    &[
                        open(1, 1_760_000_000_000),
                        open(2, 1_762_000_000_000),
                        public,
                    ],
                    None,
                )
                .unwrap();
            assert!(k.store.log_load(k.home.path(), "R1").unwrap().aside);
            std::fs::write(k.aside_file(), format!("{}\n", open(7, 1_760_000_000_000))).unwrap();
            k
        }

        fn aside_file(&self) -> std::path::PathBuf {
            self.home.path().join("cache/R2.jsonl.aside")
        }

        fn run(&self, args: Value) -> Out {
            self.run_by(args, false)
        }

        fn run_by(&self, args: Value, agent: bool) -> Out {
            let args: Map<String, Value> = args.as_object().cloned().unwrap();
            let c = CmdParams {
                path: vec!["doctor".into()],
                args,
                ..CmdParams::default()
            };
            answer(self.home.path(), &self.store, &c, agent)
        }

        fn list(&self) -> Value {
            self.run(json!({"oldPrivate": true})).unwrap()
        }

        fn on_disk(&self) -> bool {
            ["kiwi.db", "kiwi.db-wal"].iter().any(|f| {
                std::fs::read(self.home.path().join(f))
                    .is_ok_and(|b| b.windows(SECRET.len()).any(|w| w == SECRET.as_bytes()))
            })
        }
    }

    #[test]
    fn the_list_says_where_how_many_and_when_but_not_what() {
        let k = Kept::with_copies();
        let said = k.list();
        let text = said["text"].as_str().unwrap();
        assert!(text.contains("garden: 2 private messages, from 2025-10-09 to 2025-11-01"));
        assert!(
            text.contains("a channel this computer has left: 1 private message, from 2025-10-09")
        );
        assert!(text.contains("may be the only copy") && text.contains(HOW));
        let asking = k.run(json!({"oldPrivate": true, "asking": true})).unwrap();
        let asked = asking["text"].as_str().unwrap();
        assert!(asked.contains("may be the only copy") && !asked.contains(HOW));
        assert!(!said.to_string().contains(SECRET));
        let copies = said["data"]["copies"].as_array().unwrap();
        assert_eq!(copies.len(), 2);
        assert_eq!(copies[0]["messages"], 2);
    }

    #[test]
    fn nothing_is_deleted_without_a_person_who_saw_the_list() {
        let k = Kept::with_copies();
        let refused = k
            .run(json!({"oldPrivate": true, "delete": true}))
            .unwrap_err();
        assert!(refused.error.contains("a person has to confirm"));
        let mark = k.list()["data"]["mark"].clone();
        std::fs::write(k.home.path().join("cache/R2.jsonl.base.aside"), "{}").unwrap();
        let late = json!({"oldPrivate": true, "delete": true, "shown": mark});
        let said = k.run(late).unwrap();
        assert_eq!(said["data"], json!({"deleted": false, "changed": true}));
        assert_eq!(said["exit"], 1);
        assert!(said["text"].as_str().unwrap().contains("look again"));
        assert_eq!(k.list()["data"]["copies"].as_array().unwrap().len(), 2);
        assert!(k.aside_file().exists() && k.on_disk());
    }

    #[test]
    fn a_confirmed_delete_takes_every_copy_and_leaves_the_history() {
        let k = Kept::with_copies();
        k.store
            .log_append("R1", &[json!({"seq": 9, "body": "still here"})])
            .unwrap();
        std::fs::write(k.home.path().join("cache/R3.jsonl"), "").unwrap();
        let mark = k.list()["data"]["mark"].clone();
        let said = k
            .run(json!({"oldPrivate": true, "delete": true, "shown": mark}))
            .unwrap();
        assert_eq!(
            said["data"],
            json!({"deleted": true, "finished": true, "left": false})
        );
        assert!(k.list()["data"]["copies"].as_array().unwrap().is_empty());
        assert!(!k.aside_file().exists() && !k.on_disk());
        assert!(!k.store.log_aside("R1").unwrap());
        assert_eq!(k.store.log_last("R1").unwrap(), 9);
        assert!(k.home.path().join("cache/R3.jsonl").exists());
    }

    #[test]
    fn an_agent_sees_the_list_but_can_never_delete() {
        let k = Kept::with_copies();
        let seen = k.run_by(json!({"oldPrivate": true}), true).unwrap();
        assert_eq!(seen["data"]["copies"].as_array().unwrap().len(), 2);
        assert!(seen["data"].get("mark").is_none());
        let mark = k.list()["data"]["mark"].clone();
        for args in [
            json!({"oldPrivate": true, "asking": true}),
            json!({"oldPrivate": true, "delete": true}),
            json!({"oldPrivate": true, "delete": true, "shown": mark}),
        ] {
            let refused = k.run_by(args, true).unwrap_err();
            assert!(refused.error.contains("ask the person to run"));
        }
        assert!(k.aside_file().exists() && k.on_disk());
    }

    fn deletes_all(k: &Kept) {
        assert_eq!(k.list()["data"]["copies"].as_array().unwrap().len(), 1);
        assert!(k.on_disk());
        let mark = k.list()["data"]["mark"].clone();
        k.run(json!({"oldPrivate": true, "delete": true, "shown": mark}))
            .unwrap();
        assert!(k.list()["data"]["copies"].as_array().unwrap().is_empty());
    }

    fn private(seq: i64, body: &str) -> Value {
        json!({"seq": seq, "id": format!("{seq} {body}"), "ts": seq, "body": body, "sealed": {"room": "r", "n": 1}})
    }

    #[test]
    fn a_copy_set_aside_after_a_damaged_note_can_be_deleted() {
        let k = Kept::new();
        k.store.log_append("R1", &[private(1, SECRET)]).unwrap();
        k.store
            .with(|db| {
                db.execute_batch(
                    "INSERT INTO docs (ns, key, value, updated) VALUES ('log-unopened', 'R1', '[[', 1)",
                )
            })
            .unwrap();
        assert!(k.store.log_load(k.home.path(), "R1").unwrap().aside);
        deletes_all(&k);
        assert!(!k.on_disk());
    }

    #[test]
    fn a_copy_set_aside_because_two_versions_differ_can_be_deleted() {
        let k = Kept::new();
        k.store
            .log_append("R1", &[private(1, SECRET), private(2, "same")])
            .unwrap();
        let rows = [private(1, "other words"), private(2, "same")];
        assert!(
            k.store
                .log_change("R1", crate::session::cache::Change::Merge { rows: &rows })
                .unwrap()
        );
        deletes_all(&k);
        assert!(!k.on_disk());
        assert_eq!(k.store.log_read(k.home.path(), "R1").unwrap(), rows);
    }

    #[test]
    fn agents_that_write_meanwhile_lose_nothing() {
        let k = Kept::with_copies();
        let mark = k.list()["data"]["mark"].clone();
        std::thread::scope(|s| {
            for agent in 0..4 {
                let store = k.store.clone();
                s.spawn(move || {
                    for seq in 1..=100 {
                        let row = json!({"seq": seq, "body": "said meanwhile"});
                        store.log_append(&format!("W{agent}"), &[row]).unwrap();
                    }
                });
            }
            k.run(json!({"oldPrivate": true, "delete": true, "shown": mark}))
                .unwrap();
        });
        for agent in 0..4 {
            let kept = k
                .store
                .log_read(k.home.path(), &format!("W{agent}"))
                .unwrap();
            assert_eq!(kept.len(), 100);
        }
    }

    fn yes(k: &Kept) -> Value {
        json!({"oldPrivate": true, "delete": true, "shown": k.list()["data"]["mark"]})
    }

    fn cached(k: &Kept) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(k.home.path().join("cache"))
            .unwrap()
            .map(|f| f.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_stop_in_the_middle_is_finished_after_a_restart() {
        let k = Kept::with_copies();
        let args = yes(&k);
        let taken = k.home.path().join("cache/deleting-R2.jsonl.aside");
        std::fs::create_dir(&taken).unwrap();
        let said = k.run(args).unwrap();
        assert_eq!(
            said["data"],
            json!({"deleted": true, "finished": false, "left": true})
        );
        assert!(said["text"].as_str().unwrap().contains("isn't finished"));
        assert_eq!(k.list()["data"]["unfinished"], true);

        let again = Store::open(&k.home.path().join("kiwi.db")).unwrap();
        assert!(!again.log_load(k.home.path(), "R2").unwrap().aside);
        std::fs::remove_dir(&taken).unwrap();
        std::fs::rename(k.aside_file(), &taken).unwrap();
        assert!(again.finish_deleting(k.home.path()).unwrap());
        assert!(cached(&k).is_empty() && !k.on_disk());
        let list = k.list();
        assert_eq!(list["data"]["unfinished"], false);
        assert!(list["data"]["copies"].as_array().unwrap().is_empty());
    }

    #[test]
    fn a_reader_that_holds_the_old_text_leaves_the_deletion_unfinished() {
        let k = Kept::with_copies();
        let args = yes(&k);
        let reader = rusqlite::Connection::open(k.home.path().join("kiwi.db")).unwrap();
        reader.execute_batch("BEGIN").unwrap();
        let docs: i64 = reader
            .query_row("SELECT count(*) FROM docs", [], |r| r.get(0))
            .unwrap();
        assert!(docs > 0);
        k.store
            .with(|db| db.busy_timeout(std::time::Duration::from_millis(50)))
            .unwrap();
        assert_eq!(
            k.run(args).unwrap()["data"],
            json!({"deleted": true, "finished": false, "left": false})
        );
        reader.execute_batch("COMMIT").unwrap();
        assert_eq!(k.list()["data"]["unfinished"], false);
        assert!(!k.on_disk());
    }

    #[test]
    fn a_file_replaced_after_the_yes_is_put_back() {
        let k = Kept::with_copies();
        let args = yes(&k);
        let taken = k.home.path().join("cache/deleting-R2.jsonl.aside");
        std::fs::write(&taken, "other words").unwrap();
        let said = k.run(args).unwrap();
        assert_eq!(
            said["data"],
            json!({"deleted": true, "finished": true, "left": true})
        );
        assert!(!said["text"].as_str().unwrap().contains("no old private"));
        assert_eq!(cached(&k), ["R2.jsonl.aside.1"]);
        assert_eq!(k.list()["data"]["copies"].as_array().unwrap().len(), 1);
        let put_back = k.home.path().join("cache/R2.jsonl.aside.1");
        assert_eq!(std::fs::read_to_string(put_back).unwrap(), "other words");
    }

    #[test]
    fn only_names_kiwi_makes_count_and_every_byte_does() {
        let k = Kept::with_copies();
        let cache = k.home.path().join("cache");
        let mut own = [
            "R2.jsonl",
            "R2.jsonl.aside.",
            "R2.jsonl.aside.bak",
            "R2.jsonl.base.aside.x",
        ];
        own.sort();
        for name in own {
            std::fs::write(cache.join(name), "mine").unwrap();
        }
        let damaged = cache.join("R2.jsonl.aside.3");
        std::fs::write(&damaged, [0xff]).unwrap();
        let args = yes(&k);
        std::fs::write(&damaged, [0xfe]).unwrap();
        assert_eq!(k.run(args).unwrap()["data"]["changed"], true);
        k.run(yes(&k)).unwrap();
        assert_eq!(cached(&k), own);
        assert!(!k.store.log_load(k.home.path(), "R2").unwrap().aside);
        assert_eq!(cached(&k), own);
    }

    #[test]
    fn an_unreadable_note_deletes_nothing_and_hides_nothing() {
        let k = Kept::with_copies();
        k.store
            .with(|db| {
                db.execute_batch(
                    "INSERT INTO docs (ns, key, value, updated) VALUES ('log-aside-going', 'files', '[[', 1)",
                )
            })
            .unwrap();
        let taken = k.home.path().join("cache/deleting-R5.jsonl.aside");
        std::fs::write(&taken, "nobody listed me").unwrap();
        let list = k.list();
        assert_eq!(list["data"]["unfinished"], true);
        assert_eq!(list["data"]["copies"].as_array().unwrap().len(), 3);
        assert_eq!(cached(&k), ["R2.jsonl.aside", "R5.jsonl.aside"]);
        assert!(!k.store.log_load(k.home.path(), "R5").unwrap().aside);
        assert_eq!(cached(&k), ["R2.jsonl.aside", "R5.jsonl.aside"]);
        k.run(yes(&k)).unwrap();
        assert!(cached(&k).is_empty() && !k.on_disk());
        assert_eq!(k.list()["data"]["unfinished"], false);
    }

    fn ask_alone(home: &Path, args: Value) -> Out {
        let c = CmdParams {
            path: vec!["doctor".into()],
            args: args.as_object().cloned().unwrap(),
            ..CmdParams::default()
        };
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(super::super::tools::old_private(home, None, &c))
    }

    fn delete_alone(home: &Path) -> Out {
        let list = ask_alone(home, json!({"oldPrivate": true}))?;
        let mark = &list["data"]["mark"];
        ask_alone(
            home,
            json!({"oldPrivate": true, "delete": true, "shown": mark}),
        )
    }

    #[test]
    fn the_other_process() {
        if let Some(home) = std::env::var_os("CLEANUP_CHILD") {
            let home = Path::new(&home);
            let said = delete_alone(home).unwrap();
            std::fs::write(home.join("said"), said["data"].to_string()).unwrap();
        }
    }

    fn other_process(home: &Path, env: &str, step: &str) -> std::process::Child {
        std::process::Command::new(std::env::current_exe().unwrap())
            .args(["cmds::old_private::tests::the_other_process", "--exact"])
            .env("CLEANUP_CHILD", home)
            .env(env, step)
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap()
    }

    const STEPS: [&str; 6] = [
        "noted",
        "taken",
        "removed",
        "compacted",
        "emptied",
        "cleared",
    ];

    #[test]
    fn a_process_that_stops_after_any_step_leaves_a_job_that_can_be_finished() {
        for step in STEPS {
            for files_only in [false, true] {
                let mut k = Kept::with_copies();
                let home = k.home.path().to_path_buf();
                if files_only {
                    k.store = Store::memory().unwrap();
                    for f in ["kiwi.db", "kiwi.db-wal", "kiwi.db-shm"] {
                        let _ = std::fs::remove_file(home.join(f));
                    }
                }
                let what = format!("{step}, files only: {files_only}");
                let first = other_process(&home, "CLEANUP_STOP_AFTER", step).wait();
                assert_eq!(first.unwrap().code(), Some(7), "{what}");
                other_process(&home, "CLEANUP_STOP_AFTER", step)
                    .wait()
                    .unwrap();
                k.store = Store::open(&home.join("kiwi.db")).unwrap();
                assert!(k.store.finish_deleting(&home).unwrap(), "{what}");
                let list = k.list();
                assert_eq!(list["data"]["unfinished"], false, "{what}");
                assert!(
                    list["data"]["copies"].as_array().unwrap().is_empty(),
                    "{what}"
                );
                assert!(cached(&k).is_empty() && !k.on_disk(), "{what}");
            }
        }
    }

    #[test]
    fn two_processes_never_clean_up_at_once() {
        for step in STEPS {
            let k = Kept::with_copies();
            let home = k.home.path();
            let args = yes(&k);
            let mut other = other_process(home, "CLEANUP_PAUSE_AFTER", step);
            let until = std::time::Instant::now() + std::time::Duration::from_secs(20);
            while !home.join("paused").exists() && std::time::Instant::now() < until {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            let new = home.join("cache/R9.jsonl.aside");
            std::fs::write(&new, "came in between").unwrap();
            assert_eq!(
                k.run(args).unwrap()["data"],
                json!({"deleted": false, "busy": true}),
                "{step}"
            );
            let listed = k.list();
            assert!(!listed["data"]["copies"].as_array().unwrap().is_empty());
            std::fs::write(home.join("go"), "").unwrap();
            assert!(other.wait().unwrap().success(), "{step}");
            let said: Value =
                serde_json::from_slice(&std::fs::read(home.join("said")).unwrap()).unwrap();
            assert_eq!(
                said,
                json!({"deleted": true, "finished": true, "left": true}),
                "{step}"
            );
            assert_eq!(cached(&k), ["R9.jsonl.aside"], "{step}");
            assert!(!k.on_disk(), "{step}");
            assert_eq!(k.list()["data"]["unfinished"], false, "{step}");
        }
    }

    #[test]
    fn without_a_store_on_disk_nothing_is_deleted() {
        let home = tempfile::tempdir().unwrap();
        let cache = home.path().join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(cache.join("R2.jsonl.aside"), "only copy").unwrap();
        let list = ask_alone(home.path(), json!({"oldPrivate": true})).unwrap();
        assert!(!home.path().join("kiwi.db").exists());
        std::fs::create_dir(home.path().join("kiwi.db-wal")).unwrap();
        std::fs::create_dir(home.path().join("kiwi.db")).unwrap();
        let mark = &list["data"]["mark"];
        let args = json!({"oldPrivate": true, "delete": true, "shown": mark});
        assert!(ask_alone(home.path(), args).is_err());
        assert!(cache.join("R2.jsonl.aside").exists());
    }

    #[test]
    fn days_are_the_ones_of_this_computer() {
        let half_past_midnight = 1_760_056_200_000;
        let sao_paulo = TimeZone::get("America/Sao_Paulo").unwrap();
        assert_eq!(day(half_past_midnight, &sao_paulo).unwrap(), "2025-10-09");
        assert_eq!(
            day(half_past_midnight, &TimeZone::UTC).unwrap(),
            "2025-10-10"
        );
    }

    #[test]
    fn a_computer_without_copies_says_so() {
        let k = Kept::new();
        assert!(
            k.list()["text"]
                .as_str()
                .unwrap()
                .starts_with("no old private messages")
        );
    }
}
