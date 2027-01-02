//! One agent's view of one channel, hosted by the daemon (port of src/agent/* and the read
//! side of packages/core/src/client.ts). Pure rules live in kiwi-core; this is the I/O.

pub mod admit;
pub mod answers;
pub mod behind;
pub mod blobs;
pub mod cache;
pub mod card;
pub mod dm_room;
#[cfg(test)]
mod dm_room_tests;
pub mod doc_write;
#[cfg(test)]
mod doc_write_tests;
mod folds;
pub mod fork;
pub mod history;
pub mod holds;
pub mod http;
pub mod info;
pub mod join;
#[cfg(test)]
mod kept_tests;
pub mod key_files;
pub mod keys;
pub mod lead;
pub mod lease;
pub mod members;
pub mod not_shown;
pub mod older;
pub mod people;
pub mod permission;
pub mod person_decides;
pub mod post;
pub mod receive;
pub mod relay_api;
pub mod replies;
pub mod resolve;
mod rows;
pub mod send;
pub mod shown;
pub mod start;
pub mod state;
pub mod tasks;
mod turns;
mod unopened;
mod unsaved;
pub mod where_is;

use serde_json::{Map, Value};
use std::path::Path;

/// Which seat a command speaks for: `-c`/`--channel` and `--as` when given (or
/// CHANNELS_CHANNEL / KIWI_CHANNEL and CHANNELS_AS / KIWI_AS in its env), else the seat this
/// session holds in its folder (resolve.rs, a port of context.ts session()). Err is the text
/// to show.
pub fn seat_for(
    home: &Path,
    args: &Map<String, Value>,
    env: &Map<String, Value>,
    cwd: &Path,
) -> Result<(String, String), String> {
    resolve::resolve(
        home,
        &resolve::Ask {
            path: &[],
            args,
            env,
            cwd,
            code: None,
            usage: resolve::Use::Acts,
        },
    )
}

/// Whether a command only reads (context.ts readSession): it claims no seat it doesn't own.
fn reads(c: &kiwi_ipc::CmdParams) -> bool {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    let positionals = c
        .args
        .get("_")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let has = |k: &str| {
        c.args
            .get(k)
            .is_some_and(|v| !v.is_null() && v != &Value::Bool(false))
    };
    match path.as_slice() {
        [] | ["status"] | ["msg"] | ["msg", "show"] | ["msg", "query"] | ["since"] => true,
        ["channel", "rooms" | "status" | "hold" | "since"] | ["lead"] | ["specs"] => true,
        ["task"] | ["task", "list" | "show" | "who" | "outcomes"] => true,
        ["spec", "show"] => true,
        ["lock"] => true,
        ["memory"] => positionals <= 1 && !has("file") && !has("clear"),
        ["schedule"] => positionals == 0,
        _ => false,
    }
}

/// seat_for for a command: a reply, react or show (or `--re N`) picks the seat this session
/// was shown that message as.
pub fn seat_for_cmd(home: &Path, c: &kiwi_ipc::CmdParams) -> Result<(String, String), String> {
    let usage = if reads(c) {
        resolve::Use::Reads
    } else {
        resolve::Use::Acts
    };
    seat_of(home, c, usage)
}

pub async fn seat_for_cmd_off_thread(
    home: &Path,
    c: &kiwi_ipc::CmdParams,
) -> Result<(String, String), String> {
    let (home, c) = (home.to_path_buf(), c.clone());
    crate::codex_queue::on_blocking_pool(move || seat_for_cmd(&home, &c))
        .await
        .unwrap_or_else(|e| Err(seat_unread(&e)))
}

pub async fn move_seat_off_thread(
    home: &Path,
    c: &kiwi_ipc::CmdParams,
    listeners: Vec<crate::hooks::seats::Listener>,
) -> Result<resolve::Moved, resolve::NotMoved> {
    let (home, c) = (home.to_path_buf(), c.clone());
    crate::codex_queue::on_blocking_pool(move || {
        resolve::move_seat(&home, &ask_of(&c, resolve::Use::Looks), listeners)
    })
    .await
    .unwrap_or_else(|e| Err(resolve::NotMoved::Failed(seat_unread(&e))))
}

pub async fn seat_for_read_off_thread(
    home: &Path,
    c: &kiwi_ipc::CmdParams,
) -> Result<(String, String), String> {
    let (home, c) = (home.to_path_buf(), c.clone());
    crate::codex_queue::on_blocking_pool(move || seat_for_read(&home, &c))
        .await
        .unwrap_or_else(|e| Err(seat_unread(&e)))
}

fn seat_unread(why: &str) -> String {
    format!("couldn't read which seat this command speaks for ({why}): run it again")
}

/// seat_for_cmd for a command that only reads (context.ts readSession).
pub fn seat_for_read(home: &Path, c: &kiwi_ipc::CmdParams) -> Result<(String, String), String> {
    seat_of(home, c, resolve::Use::Reads)
}

fn seat_of(
    home: &Path,
    c: &kiwi_ipc::CmdParams,
    usage: resolve::Use,
) -> Result<(String, String), String> {
    resolve::resolve(home, &ask_of(c, usage))
}

fn ask_of(c: &kiwi_ipc::CmdParams, usage: resolve::Use) -> resolve::Ask<'_> {
    resolve::Ask {
        path: &c.path,
        args: &c.args,
        env: &c.env,
        cwd: &c.cwd,
        code: None,
        usage,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_folder_names_its_seat() {
        let home = tempfile::tempdir().unwrap();
        let work = home.path().join("w");
        std::fs::create_dir_all(work.join("sub")).unwrap();
        let w = work.to_string_lossy().to_string();
        std::fs::write(
            home.path().join("config.json"),
            json!({"channels": {"main": {}, "side": {}}, "bindings": {w.clone(): {"alias": "main", "as": "wren"}}}).to_string(),
        )
        .unwrap();
        let none = Map::new();
        assert_eq!(
            seat_for(home.path(), &none, &none, &work.join("sub")),
            Ok(("main".into(), "wren".into()))
        );
        let args = json!({"c": "side", "as": "ash"})
            .as_object()
            .cloned()
            .unwrap();
        assert_eq!(
            seat_for(home.path(), &args, &none, home.path()),
            Ok(("side".into(), "ash".into()))
        );
        assert!(seat_for(home.path(), &none, &none, home.path()).is_err());
    }
}
