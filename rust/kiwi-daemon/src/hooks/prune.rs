use super::marks::encode_uri_component;
use std::io::Read;
use std::path::Path;
use std::time::{Duration, SystemTime};

pub const EVERY: Duration = Duration::from_secs(24 * 3600);
const KEEP: Duration = Duration::from_secs(7 * 24 * 3600);

const LISTEN_HOOKS: &[&str] = &["delivered", "heard", "pending"];
const HOOK_STATE: &[&str] = &[
    "answering",
    "checkpoint-ask",
    "listener-asks",
    "over-line",
    "persona",
];

pub fn prune_hook_files(
    home: &Path,
    now: SystemTime,
    sessions: &[String],
    alive: &dyn Fn(u32) -> bool,
) -> usize {
    let held: Vec<String> = sessions
        .iter()
        .filter(|s| !s.is_empty())
        .map(|s| encode_uri_component(s))
        .collect();
    let in_use = |name: &str| held.iter().any(|s| names_session(name, s));
    let mut pruned = 0;
    for (dir, endings) in [("listen-hooks", LISTEN_HOOKS), ("hook-state", HOOK_STATE)] {
        let dir = home.join(dir);
        if !std::fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir()) {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for e in entries.flatten() {
            let name = e.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            let old = e.metadata().is_ok_and(|m| {
                m.is_file()
                    && m.modified()
                        .is_ok_and(|at| now.duration_since(at).is_ok_and(|age| age > KEEP))
            });
            if !old || in_use(name) {
                continue;
            }
            let done = match kind(name, endings) {
                Kind::Mark => true,
                Kind::Process(pid) => !alive(pid),
                Kind::Slot => slot_pid(&e.path()).is_some_and(|pid| !alive(pid)),
                Kind::Foreign => false,
            };
            if done && std::fs::remove_file(e.path()).is_ok() {
                pruned += 1;
            }
        }
    }
    pruned
}

enum Kind {
    Mark,
    Process(u32),
    Slot,
    Foreign,
}

fn kind(name: &str, endings: &[&str]) -> Kind {
    let encoded = |b: u8| b.is_ascii_alphanumeric() || b"-_.!~*'()%".contains(&b);
    if !name.bytes().all(encoded) {
        return Kind::Foreign;
    }
    let Some((stem, ending)) = name.rsplit_once('.').filter(|(s, _)| !s.is_empty()) else {
        return Kind::Foreign;
    };
    if endings.contains(&ending) {
        if ending != "answering" {
            return Kind::Mark;
        }
        return match stem.rsplit_once('.').and_then(|(_, pid)| pid.parse().ok()) {
            Some(pid) => Kind::Process(pid),
            None => Kind::Foreign,
        };
    }
    if endings == LISTEN_HOOKS && name.split('.').filter(|p| !p.is_empty()).count() >= 3 {
        return Kind::Slot;
    }
    Kind::Foreign
}

fn slot_pid(file: &Path) -> Option<u32> {
    let mut text = String::new();
    std::fs::File::open(file)
        .ok()?
        .take(16)
        .read_to_string(&mut text)
        .ok()?;
    text.trim().parse().ok().filter(|pid| *pid > 0)
}

fn names_session(name: &str, session: &str) -> bool {
    name.match_indices(session).any(|(at, _)| {
        let end = at + session.len();
        (at == 0 || name.as_bytes()[at - 1] == b'.')
            && (end == name.len() || name.as_bytes()[end] == b'.')
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIVE: u32 = 41;
    const DEAD: u32 = 42;

    fn write(home: &Path, file: &str, text: &str, age: Duration) {
        let path = home.join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(SystemTime::now() - age)
            .unwrap();
    }

    fn left(home: &Path) -> Vec<String> {
        let mut out = vec![];
        for dir in ["hook-state", "listen-hooks"] {
            for e in std::fs::read_dir(home.join(dir)).into_iter().flatten() {
                out.push(format!(
                    "{dir}/{}",
                    e.unwrap().file_name().to_string_lossy()
                ));
            }
        }
        out.sort();
        out
    }

    fn prune(home: &Path, sessions: &[&str]) -> usize {
        let sessions: Vec<String> = sessions.iter().map(|s| s.to_string()).collect();
        prune_hook_files(home, SystemTime::now(), &sessions, &|pid| pid == LIVE)
    }

    const OLD: Duration = Duration::from_secs(7 * 24 * 3600 + 3600);
    const RECENT: Duration = Duration::from_secs(7 * 24 * 3600 - 3600);

    #[test]
    fn old_files_go_and_recent_ones_stay() {
        let home = tempfile::tempdir().unwrap();
        let kinds = [
            "listen-hooks/main.wren.SESSION.delivered",
            "listen-hooks/SESSION.heard",
            "listen-hooks/main.wren.SESSION.token.pending",
            "listen-hooks/main.wren.SESSION",
            "hook-state/SESSION.42.answering",
            "hook-state/main.wren.SESSION.checkpoint-ask",
            "hook-state/main.wren.SESSION.listener-asks",
            "hook-state/main.wren.SESSION.over-line",
            "hook-state/main.wren.SESSION.persona",
        ];
        let named = |session: &str| kinds.map(|k| k.replace("SESSION", session));
        let dead = DEAD.to_string();
        for f in named("a%20b") {
            write(home.path(), &f, &dead, OLD);
        }
        for f in named("new") {
            write(home.path(), &f, &dead, RECENT);
        }
        assert_eq!(prune(home.path(), &[]), kinds.len());
        let mut stay = named("new").to_vec();
        stay.sort();
        assert_eq!(left(home.path()), stay);
        assert_eq!(prune(home.path(), &[]), 0);
    }

    #[test]
    fn files_kiwi_did_not_write_stay() {
        let home = tempfile::tempdir().unwrap();
        let foreign = [
            "hook-state/.persona",
            "hook-state/main.wren.s.delivered",
            "hook-state/my notes.persona",
            "hook-state/notes.txt",
            "hook-state/s.pid.answering",
            "hook-state/sub/main.wren.s.persona",
            "listen-hooks/a.b.txt",
            "listen-hooks/main.wren.s.persona",
            "listen-hooks/notes",
        ];
        for f in foreign {
            write(home.path(), f, "mine", OLD);
        }
        write(home.path(), "records/main.wren.s.persona", "mine", OLD);
        assert_eq!(prune(home.path(), &[]), 0);
        for f in foreign {
            assert!(home.path().join(f).exists(), "{f}");
        }
        assert!(home.path().join("records/main.wren.s.persona").exists());
    }

    #[test]
    fn files_in_use_stay() {
        let home = tempfile::tempdir().unwrap();
        let live = LIVE.to_string();
        let stay = [
            "hook-state/main.wren.busy.persona",
            "hook-state/s.41.answering",
            "listen-hooks/busy.heard",
            "listen-hooks/main.wren.busy.token.pending",
            "listen-hooks/main.wren.slot",
        ];
        for f in stay {
            write(home.path(), f, &live, OLD);
        }
        for f in ["listen-hooks/busybody.heard", "listen-hooks/not-busy.heard"] {
            write(home.path(), f, "x", OLD);
        }
        assert_eq!(prune(home.path(), &["busy", ""]), 2);
        assert_eq!(left(home.path()), stay);
    }

    #[cfg(unix)]
    #[test]
    fn links_are_not_followed() {
        let outside = tempfile::tempdir().unwrap();
        write(outside.path(), "main.wren.s.persona", "mine", OLD);
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir(home.path().join("hook-state")).unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("main.wren.s.persona"),
            home.path().join("hook-state/main.wren.l.persona"),
        )
        .unwrap();
        std::os::unix::fs::symlink(outside.path(), home.path().join("listen-hooks")).unwrap();
        write(outside.path(), "s.heard", "mine", OLD);
        assert_eq!(prune(home.path(), &[]), 0);
        assert!(outside.path().join("main.wren.s.persona").exists());
        assert!(outside.path().join("s.heard").exists());
    }

    #[test]
    fn a_home_without_the_folders_is_fine() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(prune(home.path(), &[]), 0);
    }
}
