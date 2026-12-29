use super::{Out, done, fail};
use crate::session::cache::{Copies, SetAside};
use crate::store::Store;
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;

const HOW: &str = "kiwi doctor --old-private --delete";
const NOT_AN_AGENT: &str = "an agent can't delete old private messages: ask the person to run kiwi doctor --old-private --delete";
const WHY: &str =
    "Kiwi can't be sure that the relay still has all of these, so this may be the only copy.";
const BY_ITSELF: &str = "In a channel you are still in, Kiwi removes them by itself once it has loaded all of them again.";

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
    let Some(shown) = c.args.get("shown").and_then(Value::as_str) else {
        return Err(fail(format!(
            "a person has to confirm this: run {HOW} in a terminal, or open Settings, Agents in the Channels app"
        )));
    };
    match store.delete_copies(home, shown) {
        Ok(true) => done(
            "deleted: no old private messages are set aside on this computer any more",
            json!({ "deleted": true }),
        ),
        Ok(false) => Err(fail(
            "nothing was deleted: the set-aside messages changed since they were listed, so look again first",
        )),
        Err(e) => Err(fail(format!("couldn't delete all of them: {e}"))),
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
    json!({ "copies": list })
}

fn day(ms: i64) -> Option<String> {
    kiwi_core::shown::iso_ms(ms).and_then(|iso| iso.get(..10).map(str::to_string))
}

fn row(r: &SetAside, names: &BTreeMap<String, String>) -> String {
    let channel = names
        .get(&r.room)
        .map_or("a channel this computer has left", String::as_str);
    let count = match r.messages {
        0 => "a summary of private messages".to_string(),
        1 => "1 private message".to_string(),
        n => format!("{n} private messages"),
    };
    let when = match (r.first.and_then(day), r.last.and_then(day)) {
        (Some(a), Some(b)) if a == b => format!(", from {a}"),
        (Some(a), Some(b)) => format!(", from {a} to {b}"),
        _ => String::new(),
    };
    format!("  {channel}: {count}{when}")
}

fn listed(copies: &Copies, names: &BTreeMap<String, String>, asking: bool) -> String {
    if copies.rooms.is_empty() {
        return "no old private messages are set aside on this computer".into();
    }
    let mut lines = vec!["Old private messages set aside on this computer:".to_string()];
    lines.extend(copies.rooms.iter().map(|r| row(r, names)));
    lines.extend([WHY.to_string(), BY_ITSELF.to_string()]);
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
        assert!(k.run(late).unwrap_err().error.contains("look again"));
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
        assert_eq!(said["data"]["deleted"], true);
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
