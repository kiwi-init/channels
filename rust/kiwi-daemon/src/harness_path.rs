use kiwi_harness::HarnessKind;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::sync::mpsc;
use std::time::{Duration, Instant};

const MARK: &str = "__kiwi_login_path__";
const READ_MS: u64 = 5_000;
const SEP: &str = if cfg!(windows) { ";" } else { ":" };

static LOGIN: OnceLock<Option<String>> = OnceLock::new();

pub struct HarnessPath {
    pub daemon: String,
    pub login: Option<String>,
    pub home: Option<PathBuf>,
}

impl HarnessPath {
    pub fn here() -> Self {
        HarnessPath {
            daemon: std::env::var("PATH").unwrap_or_default(),
            login: LOGIN.get().cloned().flatten(),
            home: std::env::var_os("HOME")
                .map(PathBuf::from)
                .filter(|h| h.is_absolute()),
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
        let usual = usual_dirs(self.home.as_deref());
        let usual = usual.iter().filter_map(|d| d.to_str());
        for dir in given.chain(login).chain(usual).map(str::to_string) {
            if !dir.is_empty() && !out.contains(&dir) {
                out.push(dir);
            }
        }
        out
    }

    pub fn find(&self, kind: HarnessKind, caller: Option<&str>) -> Option<PathBuf> {
        let dirs = self.dirs(caller);
        kind.which(&dirs.iter().map(String::as_str).collect::<Vec<_>>())
    }

    pub fn joined(&self, caller: Option<&str>) -> String {
        self.dirs(caller).join(SEP)
    }

    pub fn looked(&self, caller: Option<&str>) -> String {
        format!("looked in {}", self.dirs(caller).join(", "))
    }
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
    if cfg!(windows) {
        return;
    }
    LOGIN.get_or_init(|| {
        let shell = crate::cmds::up::host::login_shell(&serde_json::Map::new());
        login_path_of(&shell, Duration::from_millis(READ_MS))
    });
}

fn login_path_of(shell: &str, wait: Duration) -> Option<String> {
    let mut c = Command::new(shell);
    c.args(["-ilc", &format!("echo {MARK}; printenv PATH")])
        .env("TERM", "dumb")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    let mut child = c.spawn().ok()?;
    let out = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(out).lines() {
            let Ok(line) = line else { break };
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    let until = Instant::now() + wait;
    let mut marked = false;
    let found = loop {
        let Ok(line) = rx.recv_timeout(until.saturating_duration_since(Instant::now())) else {
            break None;
        };
        let line = line.trim();
        if line == MARK {
            marked = true;
        } else if marked {
            break Some(line.to_string()).filter(|p| !p.is_empty());
        }
    };
    if !matches!(child.try_wait(), Ok(Some(_))) {
        #[cfg(unix)]
        if let Some(pg) = i32::try_from(child.id())
            .ok()
            .and_then(rustix::process::Pid::from_raw)
        {
            let _ = rustix::process::kill_process_group(pg, rustix::process::Signal::Kill);
        }
        let _ = child.kill();
    }
    let _ = child.wait();
    found
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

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
            home: Some("/home/u".into()),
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
            home: Some(tmp.path().join("home")),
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
}
