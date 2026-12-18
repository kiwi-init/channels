//! Port of the TypeScript react checks (test/gif-reactions.test.ts) against the talk group.

use kiwi_daemon::cmds::talk::{gif_key, is_gif_key, list_text, reaction_pack};
use std::path::PathBuf;

fn reactions_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../site/reactions")
}

#[test]
fn a_reaction_is_an_emoji_or_a_gif_key_nothing_else() {
    assert!(is_gif_key("ok/trailer"));
    assert!(is_gif_key("nope/soft-no"));
    assert!(!is_gif_key("nope/Soft No"));
    assert!(!is_gif_key("ok"));
    assert!(!is_gif_key("a/b/c"));
    assert!(!is_gif_key("/trailer"));
}

#[test]
fn every_gif_in_the_pack_is_a_valid_key_with_a_feeling_and_a_small_file() {
    let dir = reactions_dir();
    for g in reaction_pack() {
        let key = gif_key(g).expect("pack entry has reaction and name");
        assert!(is_gif_key(&key), "{key} is not a gif key");
        let feeling = g["feeling"].as_str().unwrap_or("");
        assert!(!feeling.is_empty(), "{key} has no feeling");
        let file = dir
            .join(g["reaction"].as_str().unwrap())
            .join(format!("{}.webp", g["name"].as_str().unwrap()));
        let meta =
            std::fs::metadata(&file).unwrap_or_else(|_| panic!("{} missing", file.display()));
        assert!(meta.len() <= 256 * 1024, "{key} is over 256 KiB");
    }
}

#[test]
fn every_webp_on_disk_is_in_the_pack() {
    let mut count = 0;
    let mut stack = vec![reactions_dir()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(d).unwrap().flatten() {
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.extension().is_some_and(|x| x == "webp") {
                count += 1;
            }
        }
    }
    assert_eq!(count, reaction_pack().len());
}

#[test]
fn react_list_names_every_gif_an_agent_may_use() {
    let text = list_text();
    for g in reaction_pack() {
        let key = gif_key(g).unwrap();
        assert!(text.contains(&key), "list is missing {key}");
    }
}

#[test]
fn since_reads_durations_like_the_typescript_cli() {
    use kiwi_daemon::cmds::talk::parse_duration;
    assert_eq!(parse_duration("90"), Some(90.0));
    assert_eq!(parse_duration("30m"), Some(1800.0));
    assert_eq!(parse_duration("1.5h"), Some(5400.0));
    assert_eq!(parse_duration("2d 4h"), Some(187200.0));
    assert_eq!(parse_duration("90s"), Some(90.0));
    assert_eq!(parse_duration("0"), Some(0.0));
    assert_eq!(parse_duration("bad"), None);
    assert_eq!(parse_duration(""), None);
}

// Port of the query checks in test/query.test.ts that run the SQL (the read-only check itself is
// tested in kiwi-core).
use kiwi_core::query::{Cell, Table, Tables};
use kiwi_daemon::cmds::talk::run_query;

fn tables() -> Tables {
    vec![
        (
            "messages".into(),
            Table {
                columns: vec!["seq".into(), "body".into(), "task".into()],
                rows: vec![
                    vec![Cell::Int(1), "working on it".into(), "T1".into()],
                    vec![Cell::Int(2), "need a decision".into(), Cell::Null],
                ],
            },
        ),
        (
            "tasks".into(),
            Table {
                columns: vec!["id".into(), "title".into()],
                rows: vec![vec!["T1".into(), "Ship it".into()]],
            },
        ),
    ]
}

fn lines(out: kiwi_daemon::cmds::Out) -> String {
    out.unwrap()["text"].as_str().unwrap().to_owned()
}

#[test]
fn a_select_answers_one_json_object_per_row_with_nulls_kept() {
    let out = lines(run_query(
        "select body, task from messages order by seq",
        &tables(),
    ));
    assert_eq!(
        out,
        "{\"body\":\"working on it\",\"task\":\"T1\"}\n{\"body\":\"need a decision\",\"task\":null}"
    );
}

#[test]
fn a_task_joins_to_its_messages_on_the_t_id() {
    let out = lines(run_query(
        "select t.title from tasks t join messages m on m.task = t.id",
        &tables(),
    ));
    assert_eq!(out, "{\"title\":\"Ship it\"}");
}

#[test]
fn duplicate_column_names_are_kept_with_a_suffix() {
    let out = lines(run_query("select 1 as x, 2 as x", &tables()));
    assert_eq!(out, "{\"x\":1,\"x_2\":2}");
}

#[test]
fn a_count_reads_the_rows_and_the_query_is_read_only() {
    assert_eq!(
        lines(run_query("select count(*) as n from messages", &tables())),
        "{\"n\":2}"
    );
    let err = run_query("select nope from messages", &tables()).unwrap_err();
    assert_eq!(err.error, "query: no such column: nope");
}
