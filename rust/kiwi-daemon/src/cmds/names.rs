//! The names `channels`, `chn` and `kiwi` in `bin`: whose each one is, and pointing them at a version.

use super::tools::{bin_file, check_version, point_links, run_version};
use kiwi_core::versions::compare_versions;
use std::path::{Path, PathBuf};
use std::time::Duration;

const NAMES: [&str; 3] = ["channels", "chn", "kiwi"];

/// Who holds one of our names.
#[derive(Debug, PartialEq)]
enum Holder {
    Nobody,
    /// This program, or a link to a version of ours that isn't there any more.
    Ours,
    Version(String),
    /// A link to a copy of Kiwi kept somewhere else, which a person set.
    LinkToOwnCopy(PathBuf),
    SomebodyElse,
    Unknown,
}

/// What a program in `bin` says it is, when asked for its version.
#[derive(Clone, Debug)]
pub(super) enum Says {
    Version(String),
    SomethingElse,
    Nothing,
}

/// A name that stays as it is, in a sentence.
fn stays(name: &Path, holder: &Holder) -> String {
    let name = name.display();
    match holder {
        Holder::Version(v) => format!("{name} is the newer {v}, so it stays as it is"),
        Holder::LinkToOwnCopy(to) => {
            format!("{name} is a link to {}, so it stays as it is", to.display())
        }
        Holder::SomebodyElse => format!("{name} isn't Kiwi's, so it stays as it is"),
        _ => format!("I don't know what {name} is, so it stays as it is"),
    }
}

/// Where Kiwi is installed: the names in `bin`, each version in a folder of its own in `versions`.
/// Both are as the person wrote them; any part can be a link, so comparing is done on real paths.
pub(super) struct Place {
    pub bin: PathBuf,
    pub versions: PathBuf,
}

fn real(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

impl Place {
    pub fn in_home(home: &Path) -> Place {
        Place {
            bin: home.join("bin"),
            versions: home.join("versions"),
        }
    }

    /// Where the program at `exe` is installed: in the home it works in, in the person's own, or
    /// wherever a name in `bin` leads to it. `None`: it was put somewhere by other means.
    pub fn of(home: &Path, person: Option<&Path>, exe: &Path) -> Option<Place> {
        let own = person.map(|p| [p.join(".channels"), p.join(".kiwi")]);
        let homes = std::iter::once(home.to_path_buf()).chain(own.into_iter().flatten());
        if let Some(place) = homes.map(|h| Place::in_home(&h)).find(|p| p.has(exe)) {
            return Some(place);
        }
        let versions = exe.parent()?.parent()?;
        let place = Place::in_home(versions.parent()?);
        let led_to = || NAMES.iter().any(|n| real(&place.name(n)) == exe);
        (versions.file_name()? == "versions" && led_to()).then_some(place)
    }

    fn has(&self, exe: &Path) -> bool {
        exe.parent() == Some(&real(&self.bin)) || self.has_version(exe)
    }

    /// Whether `exe` is in a version's folder here, not a plain file in `bin`.
    pub fn has_version(&self, exe: &Path) -> bool {
        exe.parent().and_then(Path::parent) == Some(&real(&self.versions))
    }

    fn name(&self, name: &str) -> PathBuf {
        self.bin.join(bin_file(name))
    }

    fn version_at(&self, path: &Path) -> Option<String> {
        let inside = path.strip_prefix(real(&self.versions)).ok()?;
        let folder = inside.components().next()?.as_os_str().to_str()?;
        Some(folder.to_string())
    }

    fn holder(&self, name: &Path, exe: &Path, ask: &dyn Fn(&Path) -> Says) -> Holder {
        let meta = match std::fs::symlink_metadata(name) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Holder::Nobody,
            Err(_) => return Holder::Unknown,
        };
        let Ok(leads_to) = std::fs::canonicalize(name) else {
            return match self.dead_link_here(name) {
                true => Holder::Ours,
                false => Holder::Unknown,
            };
        };
        if leads_to == exe {
            return Holder::Ours;
        }
        if let Some(v) = self.version_at(&leads_to) {
            return Holder::Version(v);
        }
        if !leads_to.is_file() {
            return Holder::SomebodyElse;
        }
        match ask(name) {
            Says::Version(_) if meta.is_symlink() => Holder::LinkToOwnCopy(leads_to),
            Says::Version(v) => Holder::Version(v),
            Says::SomethingElse => Holder::SomebodyElse,
            Says::Nothing => Holder::Unknown,
        }
    }

    /// A link into `versions` whose version is gone: the nearest folder that is there tells.
    fn dead_link_here(&self, name: &Path) -> bool {
        let Ok(to) = std::fs::read_link(name) else {
            return false;
        };
        name.parent()
            .map(|dir| dir.join(to))
            .and_then(|to| to.ancestors().find_map(|a| std::fs::canonicalize(a).ok()))
            .is_some_and(|there| there.starts_with(real(&self.versions)))
    }

    fn held(&self, exe: &Path) -> Vec<(&'static str, Holder)> {
        NAMES
            .iter()
            .map(|n| (*n, self.holder(&self.name(n), exe, &version_said)))
            .collect()
    }

    /// The newest version one of the names stands for, when it's newer than `than`.
    pub fn newer(&self, exe: &Path, than: &str) -> Option<String> {
        newest(&self.held(exe), than)
    }

    /// Point the names at `version`, already in its folder as `staged`, except those that somebody
    /// else or a newer version holds.
    pub fn point(&self, staged: &Path, version: &str, exe: &Path) -> Result<Pointed, String> {
        let (mut free, mut left) = (Vec::new(), Vec::new());
        for (name, holder) in self.held(exe) {
            match &holder {
                Holder::Nobody | Holder::Ours => free.push(name),
                Holder::Version(v) if !compare_versions(v, version).is_gt() => free.push(name),
                _ => left.push(stays(&self.name(name), &holder)),
            }
        }
        let to = real(staged);
        let changed = free.iter().any(|n| real(&self.name(n)) != to);
        point_links(staged, &self.bin, &free)?;
        let _ = crate::paths::write_private(&self.bin.join(".current"), version.as_bytes());
        Ok(Pointed {
            taken: free,
            left,
            changed,
        })
    }

    /// The versions the names lead to now.
    pub fn in_use(&self) -> Vec<String> {
        NAMES
            .iter()
            .filter_map(|n| self.version_at(&std::fs::canonicalize(self.name(n)).ok()?))
            .collect()
    }
}

fn newest(held: &[(&str, Holder)], than: &str) -> Option<String> {
    held.iter()
        .filter_map(|(_, holder)| match holder {
            Holder::Version(v) if compare_versions(v, than).is_gt() => Some(v.clone()),
            _ => None,
        })
        .max_by(|a, b| compare_versions(a, b))
}

pub(super) struct Pointed {
    /// The names that lead to the version now.
    taken: Vec<&'static str>,
    /// Why each name that wasn't taken stays as it is.
    pub left: Vec<String>,
    pub changed: bool,
}

impl Pointed {
    /// Where the version is found, and what to type to run it.
    pub fn reached_by(&self, bin: &Path, staged: &Path) -> (PathBuf, String) {
        match self.taken.first() {
            Some(name) => (bin.join(bin_file(name)), name.to_string()),
            None => (staged.to_path_buf(), staged.display().to_string()),
        }
    }
}

/// Ask a program in `bin` what it is. A script is never Kiwi's, so somebody's own isn't run.
pub(super) fn version_said(file: &Path) -> Says {
    use std::io::Read;
    let mut start = [0u8; 2];
    match std::fs::File::open(file).and_then(|mut f| f.read_exact(&mut start)) {
        Ok(()) if &start == b"#!" => return Says::SomethingElse,
        Ok(()) => {}
        Err(_) => return Says::Nothing,
    }
    match run_version(file, Duration::from_secs(5)) {
        Ok(out) => version_in(&out).map_or(Says::SomethingElse, Says::Version),
        Err(_) => Says::Nothing,
    }
}

/// `channels X`, or the bare number of the TypeScript command.
fn version_in(said: &str) -> Option<String> {
    let said = said.trim();
    let version = said.strip_prefix("channels ").unwrap_or(said);
    let whole = version.split('.').count() >= 3 && !version.contains(char::is_whitespace);
    (whole && version.starts_with(|c: char| c.is_ascii_digit())).then(|| version.to_string())
}

/// The TypeScript command's own `upgrade` puts this program where that one was: `bin/kiwi`, or the
/// `versions/<the old one>/kiwi` it links to. Every line this command prints says `channels`, so
/// it takes its own folder in `versions` and the names. Nothing is taken where one of them stands
/// for a newer version. `None`: not installed that way.
pub(super) fn take_names(
    home: &Path,
    person: Option<&Path>,
    exe: &Path,
) -> Option<Result<(Place, Pointed), String>> {
    // The TypeScript command has no `upgrade` on Windows.
    if cfg!(windows) || exe.file_name()? != "kiwi" {
        return None;
    }
    let place = Place::of(home, person, exe)?;
    if place.newer(exe, crate::VERSION).is_some() {
        return None;
    }
    let staged = place.versions.join(crate::VERSION).join("channels");
    let placed = match check_version(&staged, crate::VERSION) {
        true => Ok(()),
        false => std::fs::read(exe)
            .and_then(|program| crate::paths::write_program(&staged, &program))
            .map_err(|e| e.to_string()),
    };
    let taken = placed.and_then(|()| match check_version(&staged, crate::VERSION) {
        true => place.point(&staged, crate::VERSION, exe),
        false => Err(format!("{} doesn't start", staged.display())),
    });
    Some(taken.map(|pointed| (place, pointed)))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    struct Scratch {
        dir: tempfile::TempDir,
    }

    impl Scratch {
        fn new() -> Scratch {
            let dir = tempfile::tempdir().unwrap();
            Scratch { dir }
        }

        fn at(&self, path: &str) -> PathBuf {
            std::fs::canonicalize(self.dir.path()).unwrap().join(path)
        }

        fn file(&self, path: &str) -> PathBuf {
            let file = self.at(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, path).unwrap();
            std::fs::canonicalize(file).unwrap()
        }

        fn link(&self, to: &str, from: &str) {
            let from = self.at(from);
            std::fs::create_dir_all(from.parent().unwrap()).unwrap();
            symlink(self.at(to), from).unwrap();
        }

        fn bin_of(&self, home: &str, exe: &Path) -> Option<PathBuf> {
            Place::of(&self.at(home), Some(&self.at("person")), exe).map(|p| p.bin)
        }
    }

    #[test]
    fn the_home_bin_and_versions_can_each_be_a_link() {
        let home = Scratch::new();
        let exe = home.file("real/versions/1.0.0/kiwi");
        home.link("real", "home");
        assert_eq!(home.bin_of("home", &exe), Some(home.at("home/bin")));

        let bin = Scratch::new();
        let exe = bin.file("elsewhere/kiwi");
        bin.link("elsewhere", "home/bin");
        assert_eq!(bin.bin_of("home", &exe), Some(bin.at("home/bin")));

        let versions = Scratch::new();
        let exe = versions.file("elsewhere/1.0.0/kiwi");
        versions.link("elsewhere", "home/versions");
        let place = Place::of(&versions.at("home"), None, &exe).unwrap();
        assert_eq!(place.bin, versions.at("home/bin"));
        assert!(place.has_version(&exe));
    }

    #[test]
    fn a_home_somewhere_else_leaves_the_names_where_the_program_is() {
        let s = Scratch::new();
        let plain = s.file("person/.kiwi/bin/kiwi");
        assert_eq!(s.bin_of("home", &plain), Some(s.at("person/.kiwi/bin")));
        let versioned = s.file("custom/versions/1.0.0/kiwi");
        assert_eq!(s.bin_of("home", &versioned), None, "no name leads to it");
        s.link("custom/versions/1.0.0/kiwi", "custom/bin/kiwi");
        assert_eq!(s.bin_of("home", &versioned), Some(s.at("custom/bin")));
        let copied = s.file("usr/local/bin/kiwi");
        assert_eq!(s.bin_of("home", &copied), None);
    }

    #[test]
    fn each_name_is_judged_by_what_it_is() {
        let s = Scratch::new();
        let exe = s.file("home/versions/1.0.0/kiwi");
        s.file("home/versions/2.0.0/channels");
        s.file("other/tool");
        std::fs::create_dir_all(s.at("home/bin/folder")).unwrap();
        s.link("home/versions/1.0.0/kiwi", "home/bin/this");
        s.link("home/versions/2.0.0/channels", "home/bin/version");
        s.link("home/versions/gone/channels", "home/bin/dead");
        symlink("../versions/gone/channels", s.at("home/bin/dead-relative")).unwrap();
        s.link("nowhere/channels", "home/bin/dead-elsewhere");
        s.link("other/tool", "home/bin/theirs");
        s.file("home/bin/plain");
        let place = Place::in_home(&s.at("home"));
        let is = |name: &str, says: Says| {
            place.holder(&place.bin.join(name), &exe, &move |_| says.clone())
        };
        let unasked = || Says::Version("9.9.9".into());
        assert_eq!(is("absent", unasked()), Holder::Nobody);
        assert_eq!(is("this", unasked()), Holder::Ours);
        assert_eq!(is("version", unasked()), Holder::Version("2.0.0".into()));
        assert_eq!(is("dead", unasked()), Holder::Ours);
        assert_eq!(is("dead-relative", unasked()), Holder::Ours);
        assert_eq!(is("dead-elsewhere", unasked()), Holder::Unknown);
        let copy = s.at("other/tool");
        let line = stays(Path::new("chn"), &is("theirs", unasked()));
        let says = format!("chn is a link to {}, so it stays as it is", copy.display());
        assert_eq!(line, says);
        assert_eq!(is("theirs", Says::SomethingElse), Holder::SomebodyElse);
        assert_eq!(is("theirs", Says::Nothing), Holder::Unknown);
        assert_eq!(is("folder", unasked()), Holder::SomebodyElse);
        assert_eq!(is("plain", unasked()), Holder::Version("9.9.9".into()));
        assert_eq!(is("plain", Says::SomethingElse), Holder::SomebodyElse);
        assert_eq!(is("plain", Says::Nothing), Holder::Unknown);
    }

    #[test]
    fn a_script_is_never_run() {
        use std::os::unix::fs::PermissionsExt;
        let s = Scratch::new();
        let file = s.file("home/bin/chn");
        let ran = s.at("ran");
        std::fs::write(&file, format!("#!/bin/sh\ntouch {}\n", ran.display())).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(matches!(version_said(&file), Says::SomethingElse));
        assert!(!ran.exists());
    }

    #[test]
    fn a_version_is_read_from_what_either_command_says() {
        assert_eq!(version_in("channels 2027.1.0\n"), Some("2027.1.0".into()));
        assert_eq!(version_in("2026.12.13\n"), Some("2026.12.13".into()));
        let rc = "channels 2027.1.0-rc.2";
        assert_eq!(version_in(rc), Some("2027.1.0-rc.2".into()));
        for other in ["", "git version 2.52.0", "1.2", "help"] {
            assert_eq!(version_in(other), None, "{other}");
        }
    }

    #[test]
    fn names_move_forward_only_and_others_stay() {
        let s = Scratch::new();
        let exe = s.file("home/versions/1.0.0/kiwi");
        let staged = s.file("home/versions/2.0.0/channels");
        s.file("home/versions/3.0.0/channels");
        s.link("home/versions/1.0.0/kiwi", "home/bin/kiwi");
        s.link("home/versions/3.0.0/channels", "home/bin/channels");
        std::fs::write(s.at("home/bin/chn"), "#!/bin/sh\n").unwrap();
        let place = Place::in_home(&s.at("home"));
        assert_eq!(place.newer(&exe, "2.0.0"), Some("3.0.0".into()));
        assert_eq!(place.newer(&exe, "3.0.0"), None);

        let first = place.point(&staged, "2.0.0", &exe).unwrap();
        assert!(first.changed);
        let reached = first.reached_by(&place.bin, &staged);
        assert_eq!(reached, (place.bin.join("kiwi"), "kiwi".into()));
        let none = Pointed {
            taken: Vec::new(),
            ..first
        };
        assert_eq!(none.reached_by(&place.bin, &staged).0, staged);
        let first = none;
        assert_eq!(first.left.len(), 2, "{:?}", first.left);
        assert!(first.left[0].contains("is the newer 3.0.0"));
        assert!(first.left[1].contains("isn't Kiwi's"));
        assert_eq!(real(&place.bin.join("kiwi")), staged);
        let theirs = std::fs::read_to_string(s.at("home/bin/chn")).unwrap();
        assert_eq!(theirs, "#!/bin/sh\n");
        assert_eq!(place.in_use(), ["3.0.0", "2.0.0"]);
        assert!(!place.point(&staged, "2.0.0", &exe).unwrap().changed);
    }
}
