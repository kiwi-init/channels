//! Which of the two home folders holds a person's channels and keys: `~/.channels`, or the
//! `~/.kiwi` of the TypeScript command. The daemon moves a real `~/.kiwi` into `~/.channels` and
//! leaves a link behind. A link that leads anywhere else is the person's own choice of folder.

use std::path::{Path, PathBuf};

const LINKS: usize = 40;

#[derive(Debug, PartialEq)]
pub enum Homes {
    /// `~/.channels`, also when it isn't there yet.
    Channels,
    /// A real `~/.kiwi`, not moved yet.
    KiwiToMove,
    /// The person's own link, and no `~/.channels`: that folder stays the home.
    KiwiLinked,
    /// The person's own link to this folder, and a `~/.channels` of its own beside it.
    Both(PathBuf),
    /// The home is a link, and there is no folder where it leads.
    Nowhere { link: PathBuf, to: PathBuf },
}

/// The home somebody named in the environment, before any of these two.
pub fn given_home() -> Option<PathBuf> {
    ["CHANNELS_HOME", "KIWI_HOME"]
        .into_iter()
        .filter_map(std::env::var_os)
        .find(|h| !h.is_empty())
        .map(PathBuf::from)
}

pub fn homes(kiwi: &Path, channels: &Path) -> Homes {
    let there = channels.is_dir();
    let Ok(meta) = std::fs::symlink_metadata(kiwi) else {
        return match !there && channels.is_symlink() {
            true => nowhere(channels),
            false => Homes::Channels,
        };
    };
    if !meta.is_symlink() {
        let same = there && real(kiwi) == real(channels);
        return match meta.is_dir() && !same {
            true => Homes::KiwiToMove,
            false => Homes::Channels,
        };
    }
    match std::fs::canonicalize(kiwi) {
        Ok(to) if to.is_dir() => match there {
            true if real(channels) == to => Homes::Channels,
            true => Homes::Both(to),
            false => Homes::KiwiLinked,
        },
        _ if there || end_of(kiwi) == named(channels) => Homes::Channels,
        _ => nowhere(kiwi),
    }
}

impl Homes {
    /// Why no daemon may start: it would begin with an empty folder.
    pub fn stops(&self) -> Option<String> {
        let Homes::Nowhere { link, to } = self else {
            return None;
        };
        Some(format!(
            "{} is a link to {}, and there is no folder there. Your channels and keys are in that folder, so nothing was started without it. Is its disk connected?",
            link.display(),
            to.display()
        ))
    }

    /// What to tell somebody who has two folders, and how to get back to the older one.
    pub fn both(&self, kiwi: &Path, channels: &Path) -> Option<String> {
        let Homes::Both(to) = self else {
            return None;
        };
        let (kiwi, channels, to) = (kiwi.display(), channels.display(), to.display());
        Some(format!(
            "there are two folders with channels and keys. Commands use {channels} now. {kiwi} is a link to {to}, which is the older one, and the app uses that.\n\
             To use the older one for commands too:\n  \
             channels daemon stop\n  \
             mv {channels} {channels}-aside\n\
             Nothing is deleted. What you did since stays reachable with CHANNELS_HOME={channels}-aside in front of a command."
        ))
    }
}

fn nowhere(link: &Path) -> Homes {
    Homes::Nowhere {
        link: link.to_path_buf(),
        to: end_of(link),
    }
}

fn real(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Where a chain of links ends, also when nothing is there.
fn end_of(link: &Path) -> PathBuf {
    let mut at = link.to_path_buf();
    for _ in 0..LINKS {
        let Ok(to) = std::fs::read_link(&at) else {
            break;
        };
        at = named(&at.parent().unwrap_or(Path::new("")).join(to));
    }
    at
}

/// The path with its folder resolved, and its own name as it is.
fn named(path: &Path) -> PathBuf {
    match (path.parent(), path.file_name()) {
        (Some(dir), Some(name)) => real(dir).join(name),
        _ => path.to_path_buf(),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs::create_dir;
    use std::os::unix::fs::symlink;

    fn person() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let (kiwi, channels) = (root.join(".kiwi"), root.join(".channels"));
        (dir, root, kiwi, channels)
    }

    fn link(way: &str, root: &Path, folder: &str, kiwi: &Path) {
        match way {
            "absolute" => symlink(root.join(folder), kiwi).unwrap(),
            "relative" => symlink(folder, kiwi).unwrap(),
            _ => {
                symlink(folder, root.join("between")).unwrap();
                symlink("between", kiwi).unwrap();
            }
        }
    }

    const WAYS: [&str; 3] = ["absolute", "relative", "through another link"];

    #[test]
    fn without_links() {
        let (_dir, _, kiwi, channels) = person();
        assert_eq!(homes(&kiwi, &channels), Homes::Channels);
        create_dir(&kiwi).unwrap();
        assert_eq!(homes(&kiwi, &channels), Homes::KiwiToMove);
        create_dir(&channels).unwrap();
        assert_eq!(homes(&kiwi, &channels), Homes::KiwiToMove);
    }

    #[test]
    fn the_link_the_daemon_left_is_told_by_where_it_leads() {
        for way in WAYS {
            let (_dir, root, kiwi, channels) = person();
            link(way, &root, ".channels", &kiwi);
            assert_eq!(homes(&kiwi, &channels), Homes::Channels, "{way}, gone");
            create_dir(&channels).unwrap();
            assert_eq!(homes(&kiwi, &channels), Homes::Channels, "{way}");
        }
    }

    #[test]
    fn a_link_of_the_persons_own() {
        for way in WAYS {
            let (_dir, root, kiwi, channels) = person();
            let mine = root.join("mine");
            create_dir(&mine).unwrap();
            link(way, &root, "mine", &kiwi);
            assert_eq!(homes(&kiwi, &channels), Homes::KiwiLinked, "{way}");
            create_dir(&channels).unwrap();
            let both = homes(&kiwi, &channels);
            assert_eq!(both, Homes::Both(mine.clone()), "{way}");
            let said = both.both(&kiwi, &channels).unwrap();
            assert!(said.contains(&mine.display().to_string()), "{said}");
            std::fs::remove_dir(&channels).unwrap();
            symlink(&kiwi, &channels).unwrap();
            assert_eq!(homes(&kiwi, &channels), Homes::Channels, "both lead there");
        }
    }

    #[test]
    fn a_link_that_leads_nowhere() {
        let (_dir, root, kiwi, channels) = person();
        let gone = root.join("disk/mine");
        let nowhere = |link: &Path| Homes::Nowhere {
            link: link.to_path_buf(),
            to: gone.clone(),
        };
        symlink(&gone, &kiwi).unwrap();
        assert_eq!(homes(&kiwi, &channels), nowhere(&kiwi));
        std::fs::remove_file(&kiwi).unwrap();
        symlink(&gone, &channels).unwrap();
        assert_eq!(homes(&kiwi, &channels), nowhere(&channels));
        symlink(&channels, &kiwi).unwrap();
        let said = homes(&kiwi, &channels).stops().unwrap();
        assert!(said.contains("disk/mine"), "{said}");
    }

    #[test]
    fn links_in_a_circle_lead_nowhere() {
        let (_dir, root, kiwi, channels) = person();
        symlink(root.join("round"), &kiwi).unwrap();
        symlink(&kiwi, root.join("round")).unwrap();
        assert!(homes(&kiwi, &channels).stops().is_some());
    }
}
