use kiwi_harness::HarnessKind;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

#[cfg(unix)]
const MARK: &str = "__kiwi_login_path__";
#[cfg(unix)]
const READ_MS: u64 = 5_000;
const SEP: &str = if cfg!(windows) { ";" } else { ":" };
pub const LOOKUP_WAIT: Duration = Duration::from_secs(20);

static LOGIN: OnceLock<Option<String>> = OnceLock::new();

#[derive(Clone)]
pub struct HarnessPath {
    pub daemon: String,
    pub login: Option<String>,
    pub usual: Vec<PathBuf>,
}

pub enum Looked<T> {
    Found(T),
    Missing(String),
    Slow(String),
}

impl<T> Looked<T> {
    pub fn found(self, what: &str, missing: &str) -> Result<T, String> {
        match self {
            Looked::Found(t) => Ok(t),
            Looked::Missing(looked) => Err(format!("{what} {missing}: {looked}")),
            Looked::Slow(looked) => Err(format!(
                "looking for {what} took longer than {}s, so a folder it searches isn't answering: {looked}",
                LOOKUP_WAIT.as_secs()
            )),
        }
    }
}

impl HarnessPath {
    pub fn here() -> Self {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|h| h.is_absolute());
        HarnessPath {
            daemon: std::env::var("PATH").unwrap_or_default(),
            login: LOGIN.get().cloned().flatten(),
            usual: usual_dirs(home.as_deref()),
        }
    }

    pub fn dirs(&self, caller: Option<&str>) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let given = [caller.unwrap_or(""), &self.daemon]
            .into_iter()
            .flat_map(|p| p.split(SEP));
        let login = self
            .login
            .as_deref()
            .unwrap_or("")
            .split(SEP)
            .filter(|d| Path::new(d).is_absolute());
        let usual = self.usual.iter().filter_map(|d| d.to_str());
        for dir in given.chain(login).chain(usual).map(str::to_string) {
            if !dir.is_empty() && !out.contains(&dir) {
                out.push(dir);
            }
        }
        out
    }

    pub fn find(&self, kind: HarnessKind, caller: Option<&str>) -> Option<PathBuf> {
        self.dirs(caller)
            .iter()
            .find_map(|d| kind.which(&[d.as_str()]))
    }

    pub fn joined(&self, caller: Option<&str>) -> String {
        self.dirs(caller).join(SEP)
    }

    pub fn looked(&self, caller: Option<&str>) -> String {
        format!("looked in {}", self.dirs(caller).join(", "))
    }
}

pub async fn lookup<T: Send + 'static>(
    at: HarnessPath,
    caller: Option<String>,
    wait: Duration,
    probe: impl FnOnce(&HarnessPath, Option<&str>) -> Option<T> + Send + 'static,
) -> Looked<T> {
    let looked = at.looked(caller.as_deref());
    let search = tokio::task::spawn_blocking(move || probe(&at, caller.as_deref()));
    match tokio::time::timeout(wait, search).await {
        Ok(Ok(Some(t))) => Looked::Found(t),
        Ok(Ok(None)) | Ok(Err(_)) => Looked::Missing(looked),
        Err(_) => Looked::Slow(looked),
    }
}

pub async fn find_harness(kind: HarnessKind, caller: Option<String>) -> Looked<PathBuf> {
    find_harness_in(HarnessPath::here(), kind, caller).await
}

pub async fn find_harness_in(
    at: HarnessPath,
    kind: HarnessKind,
    caller: Option<String>,
) -> Looked<PathBuf> {
    lookup(at, caller, LOOKUP_WAIT, move |at, caller| {
        at.find(kind, caller)
    })
    .await
}

fn usual_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    if cfg!(windows) {
        return Vec::new();
    }
    let mut dirs = Vec::new();
    if let Some(h) = home {
        dirs.push(h.join(".local").join("bin"));
        dirs.push(h.join(".bun").join("bin"));
    }
    dirs.push("/opt/homebrew/bin".into());
    dirs.push("/usr/local/bin".into());
    dirs.into_iter()
        .filter(|d| d.to_str().is_some_and(|s| !s.contains(SEP)))
        .collect()
}

pub fn read_login_path() {
    #[cfg(unix)]
    LOGIN.get_or_init(|| {
        let shell = crate::cmds::up::host::login_shell(&serde_json::Map::new());
        login_path_of(&shell, Duration::from_millis(READ_MS))
    });
}

#[cfg(unix)]
fn path_after_mark(out: &str) -> Option<String> {
    let lines: Vec<&str> = out.split('\n').map(|l| l.trim_end_matches('\r')).collect();
    let at = lines.iter().rposition(|l| *l == MARK)?;
    if at + 1 >= lines.len() - 1 {
        return None;
    }
    Some(lines[at + 1].trim().to_string()).filter(|p| !p.is_empty())
}

#[cfg(unix)]
fn login_path_of(shell: &str, wait: Duration) -> Option<String> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    let mut c = Command::new(shell);
    c.args(["-ilc", &format!("echo {MARK}; printenv PATH")])
        .env("TERM", "dumb")
        .env("HISTFILE", "")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0);
    let mut child = c.spawn().ok()?;
    let found = child.stdout.take().and_then(|out| read_path(out, wait));
    if let Some(pg) = i32::try_from(child.id())
        .ok()
        .and_then(rustix::process::Pid::from_raw)
    {
        let _ = rustix::process::kill_process_group(pg, rustix::process::Signal::Kill);
    }
    let _ = child.kill();
    let _ = child.wait();
    found
}

#[cfg(unix)]
fn read_path(mut out: std::process::ChildStdout, wait: Duration) -> Option<String> {
    use std::io::{ErrorKind, Read};
    let flags = rustix::fs::fcntl_getfl(&out).ok()?;
    rustix::fs::fcntl_setfl(&out, flags | rustix::fs::OFlags::NONBLOCK).ok()?;
    let until = std::time::Instant::now() + wait;
    let mut got: Vec<u8> = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match out.read(&mut buf) {
            Ok(0) => return path_after_mark(&String::from_utf8_lossy(&got)),
            Ok(n) => {
                got.extend_from_slice(&buf[..n]);
                if let Some(path) = path_after_mark(&String::from_utf8_lossy(&got)) {
                    return Some(path);
                }
                if got.len() > 1 << 20 {
                    return None;
                }
            }
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) if e.kind() == ErrorKind::WouldBlock => {
                if std::time::Instant::now() >= until {
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return None,
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Instant;

    fn program(dir: &Path, name: &str, body: &str) -> PathBuf {
        std::fs::create_dir_all(dir).unwrap();
        let p = dir.join(name);
        std::fs::write(&p, body).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    #[test]
    fn the_usual_install_places_come_after_path_once_each() {
        let at = HarnessPath {
            daemon: "/usr/bin:/bin:/usr/local/bin".into(),
            login: Some("/home/u/.cargo/bin:.:bin:/usr/bin".into()),
            usual: usual_dirs(Some(Path::new("/home/u"))),
        };
        assert_eq!(
            at.dirs(Some("/opt/x:/usr/bin")),
            [
                "/opt/x",
                "/usr/bin",
                "/bin",
                "/usr/local/bin",
                "/home/u/.cargo/bin",
                "/home/u/.local/bin",
                "/home/u/.bun/bin",
                "/opt/homebrew/bin",
            ]
        );
    }

    #[test]
    fn an_earlier_folder_wins_over_a_later_one_whatever_the_program_name() {
        let tmp = tempfile::tempdir().unwrap();
        let caller = tmp.path().join("caller");
        let first = program(&caller, "kimi-code", "#!/bin/sh\n");
        program(&tmp.path().join("home/.local/bin"), "kimi", "#!/bin/sh\n");
        let at = HarnessPath {
            daemon: String::new(),
            login: None,
            usual: usual_dirs(Some(&tmp.path().join("home"))),
        };
        assert_eq!(at.find(HarnessKind::Kimi, caller.to_str()), Some(first));
    }

    #[test]
    fn the_login_shell_path_is_the_line_after_the_mark() {
        let tmp = tempfile::tempdir().unwrap();
        let shell = program(
            tmp.path(),
            "fake-sh",
            &format!("#!/bin/sh\necho welcome\necho {MARK}\necho /a:/b\n"),
        );
        assert_eq!(
            login_path_of(shell.to_str().unwrap(), Duration::from_secs(5)).as_deref(),
            Some("/a:/b")
        );
    }

    #[test]
    fn a_login_shell_that_hangs_gives_up_in_time() {
        let tmp = tempfile::tempdir().unwrap();
        let shell = program(tmp.path(), "slow-sh", "#!/bin/sh\nexec sleep 30\n");
        let began = Instant::now();
        assert_eq!(
            login_path_of(shell.to_str().unwrap(), Duration::from_millis(300)),
            None
        );
        assert!(began.elapsed() < Duration::from_secs(5));
    }

    fn gone(pid_file: &Path) -> bool {
        let pid: i32 = std::fs::read_to_string(pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let pid = rustix::process::Pid::from_raw(pid).unwrap();
        let until = Instant::now() + Duration::from_secs(3);
        while Instant::now() < until {
            if rustix::process::test_kill_process(pid).is_err() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = rustix::process::kill_process(pid, rustix::process::Signal::Kill);
        false
    }

    #[test]
    fn a_background_child_of_a_shell_that_exits_is_stopped() {
        let tmp = tempfile::tempdir().unwrap();
        let pid = tmp.path().join("pid");
        let shell = program(
            tmp.path(),
            "bg-sh",
            &format!(
                "#!/bin/sh\nsleep 300 &\necho $! > {}\nexit 0\n",
                pid.display()
            ),
        );
        let began = Instant::now();
        assert_eq!(
            login_path_of(shell.to_str().unwrap(), Duration::from_millis(500)),
            None
        );
        assert!(began.elapsed() < Duration::from_secs(5));
        assert!(gone(&pid), "the background sleep outlived the probe");
    }

    #[test]
    fn a_background_child_is_stopped_after_the_path_is_read() {
        let tmp = tempfile::tempdir().unwrap();
        let pid = tmp.path().join("pid");
        let shell = program(
            tmp.path(),
            "bg-ok-sh",
            &format!(
                "#!/bin/sh\nsleep 300 &\necho $! > {}\necho {MARK}\necho /a:/b\n",
                pid.display()
            ),
        );
        assert_eq!(
            login_path_of(shell.to_str().unwrap(), Duration::from_secs(5)).as_deref(),
            Some("/a:/b")
        );
        assert!(gone(&pid), "the background sleep outlived the probe");
    }

    #[test]
    fn the_path_follows_the_last_mark_once_its_line_ends() {
        let out = format!("{MARK}\n/early\nbanner\n{MARK}\r\n/late\r\n");
        assert_eq!(path_after_mark(&out).as_deref(), Some("/late"));
        assert_eq!(path_after_mark(&format!("{MARK}\n/half")), None);
        assert_eq!(path_after_mark("no mark\n"), None);
    }

    fn nowhere() -> HarnessPath {
        HarnessPath {
            daemon: String::new(),
            login: None,
            usual: Vec::new(),
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn the_search_runs_off_the_runtime_thread() {
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        tokio::spawn(async move {
            let _ = tx.send(());
        });
        let looked = lookup(nowhere(), None, Duration::from_secs(5), move |_, _| {
            Some(rx.recv_timeout(Duration::from_secs(2)).is_ok())
        })
        .await;
        assert!(
            matches!(looked, Looked::Found(true)),
            "another task waited for the search"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_search_that_hangs_answers_in_time_and_says_so() {
        let began = Instant::now();
        let looked = lookup(
            nowhere(),
            Some("/stuck".into()),
            Duration::from_millis(100),
            |_, _| {
                std::thread::sleep(Duration::from_secs(2));
                Some(())
            },
        )
        .await;
        assert!(began.elapsed() < Duration::from_secs(1));
        let err = looked
            .found("claude", "isn't installed on this computer")
            .unwrap_err();
        assert!(err.contains("took longer than"), "{err}");
        assert!(err.contains("/stuck"), "{err}");
    }
}
