//! A harness process: its own process group, stdin fed from a queue, stdout read as lines, the
//! last 4000 characters of stderr kept for the exit report, and a kill that takes the whole group.
//!
//! On unix every harness leads a new process group, so a stop signals the harness and everything it
//! started (shells, test runners, language servers). Once the harness itself has exited, the group
//! is killed once more, so a grandchild that outlived it is not left behind. On Windows the tree is
//! ended with `taskkill /T`.

use crate::Quiet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

const STDERR_KEEP: usize = 4_000;

/// What a process reports to whoever owns it, tagged with the owner's id for it.
#[derive(Debug)]
pub enum ProcMsg {
    Line(String),
    /// Stdout closed and the process exited. `error` is the stderr tail, for a non-zero exit.
    Exited {
        code: Option<i32>,
        error: Option<String>,
    },
}

/// Which signal a group gets.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sig {
    Int,
    Term,
    Kill,
}

enum Input {
    Line(String),
    Close,
}

/// A running harness process. Dropping it kills its group.
pub struct Proc {
    pid: u32,
    input: mpsc::UnboundedSender<Input>,
    exited: Arc<AtomicBool>,
}

impl Proc {
    /// Starts `argv` in `dir`. With `env` empty the process inherits the daemon's environment;
    /// otherwise `env` is its whole environment. Lines and the exit go to `tx` as `(id, msg)`.
    pub fn spawn<K: Clone + Send + Sync + 'static>(
        argv: &[String],
        dir: &Path,
        env: &[(String, String)],
        id: K,
        tx: mpsc::UnboundedSender<(K, ProcMsg)>,
    ) -> std::io::Result<Proc> {
        let (program, args) = argv.split_first().ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, "nothing to run")
        })?;
        let mut cmd = Command::new(program);
        cmd.quiet();
        cmd.args(args)
            .current_dir(dir)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        if !env.is_empty() {
            cmd.env_clear().envs(env.iter().map(|(k, v)| (k, v)));
        }
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = cmd.spawn()?;
        let pid = child.id().unwrap_or(0);
        let exited = Arc::new(AtomicBool::new(false));

        let (input, mut rx) = mpsc::unbounded_channel::<Input>();
        if let Some(mut stdin) = child.stdin.take() {
            tokio::spawn(async move {
                while let Some(msg) = rx.recv().await {
                    match msg {
                        Input::Line(mut line) => {
                            line.push('\n');
                            if stdin.write_all(line.as_bytes()).await.is_err()
                                || stdin.flush().await.is_err()
                            {
                                break;
                            }
                        }
                        Input::Close => break,
                    }
                }
            });
        }

        let tail = Arc::new(Mutex::new(String::new()));
        let stderr_done = child.stderr.take().map(|mut stderr| {
            let tail = tail.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                while let Ok(n) = stderr.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let mut t = tail.lock().unwrap_or_else(|e| e.into_inner());
                    t.push_str(&String::from_utf8_lossy(&buf[..n]));
                    let len = t.chars().count();
                    if len > STDERR_KEEP {
                        *t = t.chars().skip(len - STDERR_KEEP).collect();
                    }
                }
            })
        });

        let stdout = child.stdout.take();
        let done = exited.clone();
        tokio::spawn(async move {
            let mut lines = stdout.map(|s| BufReader::new(s).lines());
            let send = |line: String| {
                let line = line.trim();
                line.is_empty()
                    || tx
                        .send((id.clone(), ProcMsg::Line(line.to_owned())))
                        .is_ok()
            };
            // Read until the harness exits. Its stdout may outlive it, held open by something it
            // started, so the exit is watched too, not only the end of the pipe.
            let status = loop {
                let Some(reader) = lines.as_mut() else {
                    break child.wait().await;
                };
                tokio::select! {
                    line = reader.next_line() => match line {
                        Ok(Some(line)) => {
                            if !send(line) {
                                break child.wait().await;
                            }
                        }
                        // The pipe closed (or carried something that isn't UTF-8): wait for the exit.
                        Ok(None) | Err(_) => {
                            lines = None;
                        }
                    },
                    status = child.wait() => break status,
                }
            };
            done.store(true, Ordering::SeqCst);
            // Anything the harness started and left running goes with it.
            kill_group(pid, Sig::Kill);
            // What it wrote just before exiting is still read, briefly.
            if let Some(reader) = lines.as_mut() {
                let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(500);
                while let Ok(Ok(Some(line))) =
                    tokio::time::timeout_at(deadline, reader.next_line()).await
                {
                    if !send(line) {
                        break;
                    }
                }
            }
            // And the end of what it said on stderr, for the exit report.
            if let Some(reading) = stderr_done {
                let _ = tokio::time::timeout(std::time::Duration::from_millis(500), reading).await;
            }
            let code = status.ok().and_then(|s| s.code());
            let tail = tail
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .trim()
                .to_owned();
            let error = (code != Some(0) && !tail.is_empty()).then_some(tail);
            let _ = tx.send((id, ProcMsg::Exited { code, error }));
        });

        Ok(Proc { pid, input, exited })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn write(&self, line: String) {
        let _ = self.input.send(Input::Line(line));
    }

    pub fn close_input(&self) {
        let _ = self.input.send(Input::Close);
    }

    pub fn exited(&self) -> bool {
        self.exited.load(Ordering::SeqCst)
    }

    /// Signals the process's group, unless it has already exited.
    pub fn signal(&self, sig: Sig) {
        if !self.exited() {
            kill_group(self.pid, sig);
        }
    }

    /// Closes stdin and asks the group to end, then kills it after `grace` if it hasn't.
    pub fn stop(&self, grace: std::time::Duration) {
        self.stop_with(Sig::Term, grace);
    }

    pub fn stop_with(&self, first: Sig, grace: std::time::Duration) {
        self.close_input();
        self.signal(first);
        let (pid, exited) = (self.pid, self.exited.clone());
        tokio::spawn(async move {
            tokio::time::sleep(grace).await;
            if !exited.load(Ordering::SeqCst) {
                kill_group(pid, Sig::Kill);
            }
        });
    }
}

impl Drop for Proc {
    fn drop(&mut self) {
        self.signal(Sig::Kill);
    }
}

/// Signals every process in the group `pid` leads. A group that's gone is not an error.
#[cfg(unix)]
pub fn kill_group(pid: u32, sig: Sig) {
    use rustix::process::{Pid, Signal, kill_process_group};
    let Some(pid) = i32::try_from(pid).ok().and_then(Pid::from_raw) else {
        return;
    };
    let signal = match sig {
        Sig::Int => Signal::INT,
        Sig::Term => Signal::TERM,
        Sig::Kill => Signal::KILL,
    };
    let _ = kill_process_group(pid, signal);
}

/// Ends the process tree `pid` leads. Windows has no gentle signal for a console tree, so Int and
/// Term ask (`taskkill /T`) and Kill forces (`/F`).
#[cfg(windows)]
pub fn kill_group(pid: u32, sig: Sig) {
    if pid == 0 {
        return;
    }
    let mut cmd = std::process::Command::new("taskkill");
    cmd.quiet();
    cmd.args(["/T", "/PID", &pid.to_string()]);
    if sig == Sig::Kill {
        cmd.arg("/F");
    }
    let _ = cmd
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

/// Whether a process with this pid is alive.
#[cfg(unix)]
pub fn alive(pid: u32) -> bool {
    use rustix::process::{Pid, test_kill_process};
    i32::try_from(pid)
        .ok()
        .and_then(Pid::from_raw)
        .is_some_and(|p| test_kill_process(p).is_ok())
}

/// Whether a group with this id still has a member.
#[cfg(unix)]
pub fn group_alive(pgid: u32) -> bool {
    use rustix::process::{Pid, test_kill_process_group};
    i32::try_from(pgid)
        .ok()
        .and_then(Pid::from_raw)
        .is_some_and(|p| test_kill_process_group(p).is_ok())
}
