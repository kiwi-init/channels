//! A small blocking client for the daemon's socket. No async runtime: a
//! command connects, writes one line, reads lines until its answer, and exits.
//!
//! Wire (same as the TypeScript daemon): newline-delimited JSON on
//! `$KIWI_HOME/daemon.sock` (a named pipe on Windows). A request is
//! `{id, verb, token, ...params}`. The answer is `{id, ok: true, ...}` or
//! `{id, ok: false, error, fix?}`. A stream sends `{id, status|message|event}`
//! lines before its answer.

use serde_json::{Map, Value};
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// `$CHANNELS_HOME`, else `$KIWI_HOME` (one more release), else `~/.channels`, else
/// `~/.kiwi` on a computer the daemon hasn't moved yet.
pub fn home() -> PathBuf {
    for var in ["CHANNELS_HOME", "KIWI_HOME"] {
        if let Some(h) = std::env::var_os(var).filter(|h| !h.is_empty()) {
            return PathBuf::from(h);
        }
    }
    let base =
        std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_default();
    let channels = PathBuf::from(&base).join(".channels");
    let kiwi = PathBuf::from(base).join(".kiwi");
    if channels.exists() || !kiwi.exists() {
        channels
    } else {
        kiwi
    }
}

fn read_token(home: &Path) -> Option<String> {
    let t = std::fs::read_to_string(kiwi_ipc::token_path(home)).ok()?;
    let t = t.trim();
    (!t.is_empty()).then(|| t.to_string())
}

#[derive(Debug)]
pub enum Error {
    /// Nothing listens on the socket.
    NoDaemon(PathBuf),
    /// The daemon said no.
    Refused {
        error: String,
        fix: Option<String>,
        exit: Option<i32>,
    },
    /// The connection broke or the answer wasn't readable.
    Io(String),
    /// No answer in time.
    Timeout,
}

impl Error {
    /// The line to print after "kiwi: ".
    pub fn line(&self) -> String {
        match self {
            Error::NoDaemon(p) => format!("no channels daemon is running on {}", p.display()),
            Error::Refused { error, .. } => error.clone(),
            Error::Io(e) => format!("lost the channels daemon: {e}"),
            Error::Timeout => {
                "the channels daemon didn't answer in time; it may be busy or stuck".into()
            }
        }
    }
    /// The command that fixes it.
    pub fn fix(&self) -> Option<String> {
        match self {
            Error::NoDaemon(_) => Some("channels daemon start".into()),
            Error::Refused { fix, .. } => fix.clone(),
            Error::Io(_) => Some("channels daemon restart".into()),
            Error::Timeout => Some("channels doctor".into()),
        }
    }
    pub fn exit(&self) -> i32 {
        match self {
            Error::NoDaemon(_) => 5,
            Error::Refused { exit, .. } => exit.unwrap_or(1),
            _ => 1,
        }
    }
}

#[cfg(unix)]
type Stream = std::os::unix::net::UnixStream;
#[cfg(windows)]
type Stream = std::fs::File;

pub struct Conn {
    write: Stream,
    read: BufReader<Stream>,
    token: Option<String>,
    next: u64,
    line: String,
}

impl Conn {
    /// Connect to this computer's daemon. `wait` bounds every read; None waits forever.
    pub fn open(wait: Option<Duration>) -> Result<Conn, Error> {
        let home = home();
        Conn::open_at(&home, &kiwi_ipc::socket_path(&home), wait)
    }

    pub fn open_at(home: &Path, sock: &Path, wait: Option<Duration>) -> Result<Conn, Error> {
        let stream = connect(sock, wait).map_err(|e| match e.kind() {
            io::ErrorKind::NotFound
            | io::ErrorKind::ConnectionRefused
            | io::ErrorKind::AddrNotAvailable => Error::NoDaemon(sock.to_path_buf()),
            _ => Error::Io(e.to_string()),
        })?;
        let read = stream.try_clone().map_err(|e| Error::Io(e.to_string()))?;
        Ok(Conn {
            write: stream,
            read: BufReader::new(read),
            token: read_token(home),
            next: 1,
            line: String::new(),
        })
    }

    /// Send a request whose params are already serialized as the inside of a
    /// JSON object (`"a":1,"b":2`, or empty). Returns its id.
    pub fn send_raw(&mut self, verb: &str, params: &str) -> Result<u64, Error> {
        let id = self.next;
        self.next += 1;
        let mut buf = Vec::with_capacity(64 + params.len());
        buf.extend_from_slice(b"{\"id\":");
        buf.extend_from_slice(id.to_string().as_bytes());
        buf.extend_from_slice(b",\"verb\":");
        serde_json::to_writer(&mut buf, verb).map_err(|e| Error::Io(e.to_string()))?;
        if let Some(t) = &self.token {
            buf.extend_from_slice(b",\"token\":");
            serde_json::to_writer(&mut buf, t).map_err(|e| Error::Io(e.to_string()))?;
        }
        if !params.is_empty() {
            buf.push(b',');
            buf.extend_from_slice(params.as_bytes());
        }
        buf.extend_from_slice(b"}\n");
        self.write.write_all(&buf).map_err(io_err)?;
        self.write.flush().map_err(io_err)?;
        Ok(id)
    }

    /// One request, one answer.
    pub fn call(
        &mut self,
        verb: &str,
        params: &Map<String, Value>,
    ) -> Result<Map<String, Value>, Error> {
        self.stream(verb, params, |_| {})
    }

    /// A request whose answer may come after any number of stream lines,
    /// each handed to `frame` (the whole line as an object).
    pub fn stream(
        &mut self,
        verb: &str,
        params: &Map<String, Value>,
        frame: impl FnMut(&Map<String, Value>),
    ) -> Result<Map<String, Value>, Error> {
        let inner = inner_of(params);
        let id = self.send_raw(verb, &inner)?;
        self.answer(id, frame)
    }

    /// Read lines until the answer to `id`.
    pub fn answer(
        &mut self,
        id: u64,
        mut frame: impl FnMut(&Map<String, Value>),
    ) -> Result<Map<String, Value>, Error> {
        loop {
            self.line.clear();
            let n = self.read.read_line(&mut self.line).map_err(io_err)?;
            if n == 0 {
                return Err(Error::Io("the daemon closed the connection".into()));
            }
            let Ok(Value::Object(msg)) = serde_json::from_str::<Value>(self.line.trim_end()) else {
                continue;
            };
            if msg.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            if msg.contains_key("status")
                || msg.contains_key("message")
                || msg.contains_key("event")
            {
                frame(&msg);
                continue;
            }
            return settle(msg);
        }
    }
}

/// An answer as Ok or the daemon's refusal.
pub fn settle(msg: Map<String, Value>) -> Result<Map<String, Value>, Error> {
    if msg.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(msg);
    }
    Err(Error::Refused {
        error: msg
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("the daemon refused without saying why")
            .to_string(),
        fix: msg.get("fix").and_then(Value::as_str).map(String::from),
        exit: msg.get("exit").and_then(Value::as_i64).map(|e| e as i32),
    })
}

/// `{"a":1}` -> `"a":1`
fn inner_of(params: &Map<String, Value>) -> String {
    if params.is_empty() {
        return String::new();
    }
    let s = serde_json::to_string(params).unwrap_or_else(|_| "{}".into());
    s[1..s.len() - 1].to_string()
}

fn io_err(e: io::Error) -> Error {
    match e.kind() {
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut => Error::Timeout,
        _ => Error::Io(e.to_string()),
    }
}

#[cfg(unix)]
fn connect(sock: &Path, wait: Option<Duration>) -> io::Result<Stream> {
    let s = std::os::unix::net::UnixStream::connect(sock)?;
    s.set_read_timeout(wait)?;
    s.set_write_timeout(wait)?;
    Ok(s)
}

#[cfg(windows)]
fn connect(sock: &Path, _wait: Option<Duration>) -> io::Result<Stream> {
    // A named pipe opens like a file. Busy pipes answer ERROR_PIPE_BUSY (231):
    // retry briefly, the server opens another instance at once.
    let mut tries = 0;
    loop {
        match std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(sock)
        {
            Ok(f) => return Ok(f),
            Err(e) if e.raw_os_error() == Some(231) && tries < 20 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(e) => return Err(e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settles_refusals_with_fix() {
        let m: Map<String, Value> = serde_json::from_str(
            r#"{"id":1,"ok":false,"error":"no seat here","fix":"channels channel join CODE","exit":4}"#,
        )
        .unwrap();
        let e = settle(m).unwrap_err();
        assert_eq!(e.line(), "no seat here");
        assert_eq!(e.fix().as_deref(), Some("channels channel join CODE"));
        assert_eq!(e.exit(), 4);
    }

    #[cfg(unix)]
    #[test]
    fn round_trip_with_stream_frames() {
        use std::os::unix::net::UnixListener;
        let dir = std::env::temp_dir().join(format!("kiwi-cli-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("daemon.token"), "tok\n").unwrap();
        let sock = dir.join("daemon.sock");
        let _ = std::fs::remove_file(&sock);
        let l = UnixListener::bind(&sock).unwrap();
        let t = std::thread::spawn(move || {
            let (s, _) = l.accept().unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let mut line = String::new();
            r.read_line(&mut line).unwrap();
            let v: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(v["token"], "tok");
            assert_eq!(v["verb"], "cmd");
            assert_eq!(v["path"][0], "task");
            let mut w = s;
            writeln!(w, r#"{{"id":9,"ok":true}}"#).unwrap();
            writeln!(w, r#"{{"id":1,"status":"one"}}"#).unwrap();
            writeln!(w, "not json").unwrap();
            writeln!(w, r#"{{"id":1,"ok":true,"text":"done"}}"#).unwrap();
        });
        let mut c = Conn::open_at(&dir, &sock, Some(Duration::from_secs(5))).unwrap();
        let mut p = Map::new();
        p.insert("path".into(), serde_json::json!(["task"]));
        let mut frames = vec![];
        let got = c
            .stream("cmd", &p, |f| {
                frames.push(f["status"].as_str().unwrap().to_string())
            })
            .unwrap();
        assert_eq!(got["text"], "done");
        assert_eq!(frames, ["one"]);
        t.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_daemon_names_the_fix() {
        let dir = std::env::temp_dir().join("kiwi-cli-none");
        let e = Conn::open_at(&dir, &dir.join("nope.sock"), None)
            .err()
            .unwrap();
        assert!(matches!(e, Error::NoDaemon(_)));
        assert_eq!(e.fix().as_deref(), Some("channels daemon start"));
        assert_eq!(e.exit(), 5);
    }
}
