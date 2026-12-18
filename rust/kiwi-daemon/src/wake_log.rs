//! `wake.log` in the kiwi home (src/daemon/wake.ts appendWakeRow): one tab-separated row per
//! wake handed to an agent, or not, and why.

use std::io::Write;
use std::path::Path;

const KEEP_BYTES: u64 = 1_000_000;

pub struct WakeRow<'a> {
    pub at: i64,
    pub alias: &'a str,
    pub agent: &'a str,
    pub via: &'a str,
    pub unread: i64,
    pub result: &'a str,
    pub why: Option<&'a str>,
    pub cursor: i64,
}

/// wake.ts appendRotated: past `KEEP_BYTES` the log moves to `wake.log.1` and starts again.
pub(crate) fn append_rotated(file: &Path, line: &str) {
    if std::fs::metadata(file).is_ok_and(|m| m.len() > KEEP_BYTES) {
        let mut old = file.as_os_str().to_owned();
        old.push(".1");
        let _ = std::fs::rename(file, old);
    }
    let mut o = std::fs::OpenOptions::new();
    o.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    if let Ok(mut f) = o.open(file) {
        let _ = f.write_all(line.as_bytes());
    }
}

pub fn append(home: &Path, w: &WakeRow) {
    let at = kiwi_core::shown::iso_ms(w.at).unwrap_or_default();
    append_rotated(
        &home.join("wake.log"),
        &format!(
            "{at}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\n",
            w.alias,
            w.agent,
            w.via,
            w.unread,
            w.result,
            w.why.unwrap_or(""),
            w.cursor
        ),
    );
}
