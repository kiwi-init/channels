//! A small blocking client for the daemon's socket. No async runtime: a
//! command connects, writes one line, reads lines until its answer, and exits.
//!
//! Wire (same as the TypeScript daemon): newline-delimited JSON on
//! `$KIWI_HOME/daemon.sock` (a named pipe on Windows). A request is
//! `{id, verb, token, ...params}`. The answer is `{id, ok: true, ...}` or
//! `{id, ok: false, error, fix?}`. A stream sends `{id, status|message|event}`
//! lines before its answer.

use kiwi_core::up::launch::word;
use kiwi_ipc::homes::{Homes, given_home, homes};
use serde_json::{Map, Value};
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// `$CHANNELS_HOME`, else `$KIWI_HOME` (one more release), else `~/.channels`, else
/// `~/.kiwi` on a computer the daemon hasn't moved yet, or where it is the person's own link.
pub fn home() -> PathBuf {
    if let Some(h) = given_home() {
        return h;
    }
    let (kiwi, channels) = own_homes();
    if channels.exists() {
        return channels;
    }
    match homes(&kiwi, &channels) {
        Homes::Channels => channels,
        Homes::KiwiToMove | Homes::KiwiLinked | Homes::Both(_) => kiwi,
        Homes::Nowhere { link, .. } => link,
    }
}

fn own_homes() -> (PathBuf, PathBuf) {
    let base =
        std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_default();
    let base = PathBuf::from(base);
    (base.join(".kiwi"), base.join(".channels"))
}

/// Why no daemon may start on this computer's home: its link leads nowhere.
pub fn home_is_gone() -> Option<String> {
    let (kiwi, channels) = own_homes();
    match given_home() {
        Some(_) => None,
        None => homes(&kiwi, &channels).stops(),
    }
}

/// What to say where the person has two folders with channels and keys.
pub fn two_homes() -> Option<String> {
    let (kiwi, channels) = own_homes();
    if given_home().is_some() {
        return None;
    }
    let Homes::Both(linked) = homes(&kiwi, &channels) else {
        return None;
    };
    let aside = free_beside(&channels);
    let (from, to) = (channels.display(), aside.display());
    let steps = match cfg!(windows) {
        true => format!("1. channels daemon stop\n  2. Rename the folder {from} to {to}"),
        false => format!(
            "channels daemon stop\n  mv {} {}",
            word(&from.to_string()),
            word(&to.to_string())
        ),
    };
    let later = match cfg!(windows) {
        true => format!("when CHANNELS_HOME is set to {to}"),
        false => format!(
            "with CHANNELS_HOME={} in front of a command",
            word(&to.to_string())
        ),
    };
    Some(format!(
        "there are two folders with channels and keys. Commands use {from} now. {} is a link to {}, which the app uses.\n\
         To use that one for commands too:\n  {steps}\n\
         Nothing is deleted. What you did since stays reachable {later}.",
        kiwi.display(),
        linked.display()
    ))
}

/// A name for putting `folder` aside that nothing has yet: `mv` onto a folder would move into it.
fn free_beside(folder: &Path) -> PathBuf {
    let named = |ending: String| {
        let mut name = folder.as_os_str().to_owned();
        name.push(ending);
        PathBuf::from(name)
    };
    let taken = |p: &PathBuf| std::fs::symlink_metadata(p).is_ok();
    let first = named("-aside".into());
    match taken(&first) {
        false => first,
        true => (2..)
            .map(|n| named(format!("-aside-{n}")))
            .find(|p| !taken(p))
            .unwrap_or(first),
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
    Busy(PathBuf),
    /// The daemon said no.
    Refused {
        error: String,
        fix: Option<String>,
        exit: Option<i32>,
        ask: Option<kiwi_ipc::Question>,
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
            Error::Busy(p) => format!(
                "the channels daemon on {} is busy: it took no new connection in time",
                p.display()
            ),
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
            Error::Busy(_) | Error::Timeout => Some("channels doctor".into()),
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
        let stream = connect(sock, wait).map_err(|e| connect_error(&e, sock))?;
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
        ask: msg
            .get(kiwi_ipc::QUESTION)
            .and_then(|q| serde_json::from_value(q.clone()).ok()),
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

fn connect_error(e: &io::Error, sock: &Path) -> Error {
    match e.kind() {
        io::ErrorKind::NotFound
        | io::ErrorKind::ConnectionRefused
        | io::ErrorKind::AddrNotAvailable => Error::NoDaemon(sock.to_path_buf()),
        io::ErrorKind::ResourceBusy => Error::Busy(sock.to_path_buf()),
        _ => Error::Io(e.to_string()),
    }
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
const ERROR_PIPE_BUSY: i32 = 231;

#[cfg(any(windows, test))]
const BUSY_WAIT: Duration = Duration::from_secs(30);
#[cfg(any(windows, test))]
const BUSY_FIRST_PAUSE: Duration = Duration::from_millis(5);
#[cfg(any(windows, test))]
const BUSY_MOST_PAUSE: Duration = Duration::from_millis(50);

#[cfg(windows)]
fn connect(sock: &Path, wait: Option<Duration>) -> io::Result<Stream> {
    open_waiting(
        || {
            std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(sock)
        },
        |e| e.raw_os_error() == Some(ERROR_PIPE_BUSY),
        busy_bound(wait),
    )
}

#[cfg(any(windows, test))]
fn busy_bound(wait: Option<Duration>) -> Duration {
    wait.unwrap_or(BUSY_WAIT)
}

#[cfg(any(windows, test))]
fn open_waiting<S>(
    mut open: impl FnMut() -> io::Result<S>,
    busy: impl Fn(&io::Error) -> bool,
    bound: Duration,
) -> io::Result<S> {
    let since = std::time::Instant::now();
    let mut pause = BUSY_FIRST_PAUSE;
    loop {
        match open() {
            Err(e) if busy(&e) => {
                let left = bound.saturating_sub(since.elapsed());
                if left.is_zero() {
                    return Err(io::Error::new(io::ErrorKind::ResourceBusy, e));
                }
                std::thread::sleep(pause.min(left));
                pause = (pause * 2).min(BUSY_MOST_PAUSE);
            }
            other => return other,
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

    fn busy() -> io::Error {
        io::Error::other("all pipe instances are busy")
    }

    fn is_busy(e: &io::Error) -> bool {
        e.to_string() == "all pipe instances are busy"
    }

    #[test]
    fn a_busy_pipe_is_tried_again_until_an_instance_frees() {
        let mut tries = 0;
        let started = std::time::Instant::now();
        let got = open_waiting(
            || {
                tries += 1;
                if tries < 4 { Err(busy()) } else { Ok(tries) }
            },
            is_busy,
            Duration::from_secs(5),
        );
        assert_eq!(got.unwrap(), 4);
        assert!(started.elapsed() >= Duration::from_millis(5 + 10 + 20));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_pipe_busy_past_the_bound_says_busy_not_lost() {
        let sock = Path::new("daemon.sock");
        let started = std::time::Instant::now();
        let e =
            open_waiting(|| Err::<(), _>(busy()), is_busy, Duration::from_millis(80)).unwrap_err();
        assert!(started.elapsed() >= Duration::from_millis(80));
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(e.kind(), io::ErrorKind::ResourceBusy);
        let e = connect_error(&e, sock);
        assert!(matches!(e, Error::Busy(ref p) if p == sock));
        assert!(e.line().contains("is busy"), "{}", e.line());
        assert!(!e.line().contains("lost"), "{}", e.line());
        assert_eq!(e.fix().as_deref(), Some("channels doctor"));
        assert_eq!(e.exit(), 1);
    }

    #[test]
    fn a_missing_pipe_is_no_daemon_at_once() {
        let mut tries = 0;
        let e = open_waiting(
            || {
                tries += 1;
                Err::<(), _>(io::Error::from(io::ErrorKind::NotFound))
            },
            is_busy,
            Duration::from_secs(5),
        )
        .unwrap_err();
        assert_eq!(tries, 1);
        assert!(matches!(
            connect_error(&e, Path::new("daemon.sock")),
            Error::NoDaemon(_)
        ));
        assert!(matches!(
            connect_error(&io::Error::other("broken"), Path::new("daemon.sock")),
            Error::Io(_)
        ));
    }

    #[test]
    fn the_busy_wait_is_the_callers_wait_else_the_default() {
        assert_eq!(
            busy_bound(Some(Duration::from_secs(2))),
            Duration::from_secs(2)
        );
        assert_eq!(busy_bound(None), BUSY_WAIT);
        assert!(BUSY_WAIT >= Duration::from_secs(10));
    }

    #[cfg(windows)]
    #[test]
    fn a_missing_pipe_on_windows_is_no_daemon_without_waiting() {
        let dir = std::env::temp_dir().join("kiwi-cli-none-pipe");
        let pipe = PathBuf::from(format!(
            r"\\.\pipe\kiwi-cli-test-none-{}",
            std::process::id()
        ));
        let started = std::time::Instant::now();
        let e = Conn::open_at(&dir, &pipe, None).err().unwrap();
        assert!(matches!(e, Error::NoDaemon(_)), "{}", e.line());
        assert!(started.elapsed() < Duration::from_secs(1));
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
