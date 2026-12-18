//! The listener's hand-offs to a session (src/hooks/delivered.ts): each listener that hands a
//! message to a Claude Code session leaves `<alias>.<as>.<session>.delivered` in
//! `<home>/listen-hooks` with the seq it reached. The session's next hook commits those:
//! the seat's cursor moves past them, the files go, and the relay hears them read.

use super::marks::encode_uri_component;
use std::path::{Path, PathBuf};

struct Delivered {
    seq: i64,
    pid: Option<u32>,
    seat: Option<(String, String)>,
}

fn decode(s: &str) -> String {
    let mut out = Vec::with_capacity(s.len());
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("");
            if let Ok(v) = u8::from_str_radix(hex, 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn read(file: &Path) -> Option<Delivered> {
    let text = std::fs::read_to_string(file).ok()?;
    let fields: Vec<&str> = text.split_whitespace().collect();
    if fields.len() == 3 || fields.len() > 4 {
        return None;
    }
    let seq: i64 = fields.first()?.parse().ok()?;
    if seq <= 0 {
        return None;
    }
    let pid: i64 = fields.get(1).and_then(|p| p.parse().ok()).unwrap_or(0);
    let seat = match (fields.get(2), fields.get(3)) {
        (Some(a), Some(s)) => Some((decode(a), decode(s))),
        _ => None,
    };
    Some(Delivered {
        seq,
        pid: u32::try_from(pid).ok().filter(|p| *p > 0),
        seat,
    })
}

fn of_seat(d: &Delivered, alias: &str, agent: &str) -> bool {
    d.seat
        .as_ref()
        .is_none_or(|(a, s)| a == alias && s == agent)
}

/// deliveredFiles + commitDelivered's numbers: the furthest seq the listeners handed this
/// session, and the files that said so. `pid` is the Claude Code process, when the session
/// has one: then the files of listeners that ran under it count too.
pub fn handed(
    home: &Path,
    alias: &str,
    agent: &str,
    session: &str,
    pid: Option<u32>,
) -> (i64, Vec<PathBuf>) {
    let dir = home.join("listen-hooks");
    let name = format!(
        "{}.{}.{}.delivered",
        encode_uri_component(alias),
        encode_uri_component(agent),
        encode_uri_component(session)
    );
    let own = dir.join(&name);
    let mut files: Vec<(PathBuf, i64)> = vec![];
    if let Some(d) = read(&own).filter(|d| of_seat(d, alias, agent)) {
        files.push((own.clone(), d.seq));
    }
    if let Some(pid) = pid {
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for e in entries.flatten() {
                let file = e.path();
                if file == own || !file.to_string_lossy().ends_with(".delivered") {
                    continue;
                }
                let Some(d) = read(&file) else { continue };
                let same = d.pid == Some(pid)
                    && d.seat
                        .as_ref()
                        .is_some_and(|(a, s)| a == alias && s == agent);
                if same {
                    files.push((file, d.seq));
                }
            }
        }
    }
    let upto = files.iter().map(|(_, s)| *s).max().unwrap_or(0);
    (upto, files.into_iter().map(|(f, _)| f).collect())
}
