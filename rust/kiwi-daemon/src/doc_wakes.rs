//! A seat's doc wakes on disk: port of src/config/doc-wakes.ts. Someone who writes to an
//! agent in a shared doc queues a wake in `doc-wakes/<channel>/<agent>.wakes` (one JSON
//! line each); a hook that shows it to the agent adds its block to `.told`. `.seen.json`
//! remembers which doc blocks the follower has already looked at. The files are the
//! TypeScript daemon's, so either one can pick up where the other left off.

use crate::keys::safe;
use crate::paths::write_private;
use kiwi_core::hook_text::docs::DocWakeItem;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};

const KEEP_PENDING: usize = 200;
const KEEP_TOLD: usize = 2_000;

/// One seat's doc wake files.
pub struct DocWakes {
    base: PathBuf,
}

/// `DocSeenDoc`: blocks at or before `cut`, and those in `at`, were looked at.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SeenDoc {
    pub cut: f64,
    pub at: BTreeMap<String, f64>,
}

/// `DocSeen`: when the follower last ran (`alive`), and each doc's seen blocks, by thread.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Seen {
    pub alive: Option<f64>,
    pub docs: BTreeMap<String, SeenDoc>,
}

fn read_lines(path: &Path) -> Vec<String> {
    std::fs::read_to_string(path)
        .map(|s| {
            s.split('\n')
                .filter(|l| !l.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn append(path: &Path, line: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut o = std::fs::OpenOptions::new();
    o.append(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    o.open(path)?.write_all(format!("{line}\n").as_bytes())
}

fn finite(v: &serde_json::Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite())
}

impl DocWakes {
    pub fn new(home: &Path, channel: &str, agent: &str) -> DocWakes {
        DocWakes {
            base: home.join("doc-wakes").join(safe(channel)).join(safe(agent)),
        }
    }

    fn file(&self, ext: &str) -> PathBuf {
        let mut p = self.base.clone().into_os_string();
        p.push(ext);
        PathBuf::from(p)
    }

    fn told(&self) -> HashSet<String> {
        read_lines(&self.file(".told")).into_iter().collect()
    }

    /// Every well-formed line of the queue; a torn last line from a crash is skipped.
    fn queued(&self) -> Vec<DocWakeItem> {
        read_lines(&self.file(".wakes"))
            .iter()
            .filter_map(|l| serde_json::from_str(l).ok())
            .collect()
    }

    /// `pendingDocWakes`: queued wakes not told yet, once per block, oldest first.
    pub fn pending(&self) -> Vec<DocWakeItem> {
        let done = self.told();
        let mut seen = HashSet::new();
        self.queued()
            .into_iter()
            .filter(|w| !done.contains(&w.block) && seen.insert(w.block.clone()))
            .collect()
    }

    /// `addDocWake`: queue `w` unless its block was queued or told before. The queue keeps
    /// at most 200 pending; told ones are dropped from it when it is rewritten.
    pub fn add(&self, w: &DocWakeItem) -> std::io::Result<bool> {
        let all = self.queued();
        if self.told().contains(&w.block) || all.iter().any(|q| q.block == w.block) {
            return Ok(false);
        }
        let pending = self.pending();
        if pending.len() >= KEEP_PENDING || pending.len() < all.len() {
            let keep = &pending[pending.len().saturating_sub(KEEP_PENDING - 1)..];
            let body: String = keep
                .iter()
                .map(|p| format!("{}\n", serde_json::to_string(p).unwrap_or_default()))
                .collect();
            write_private(&self.file(".wakes"), body.as_bytes())?;
        }
        append(
            &self.file(".wakes"),
            &serde_json::to_string(w).map_err(std::io::Error::other)?,
        )?;
        Ok(true)
    }

    /// `docWakeTold`.
    pub fn was_told(&self, block: &str) -> bool {
        self.told().contains(block)
    }

    /// `tellDocWakes`: these blocks were shown to the agent; `.told` keeps the last 2,000.
    pub fn tell(&self, blocks: &[String]) -> std::io::Result<()> {
        if blocks.is_empty() {
            return Ok(());
        }
        let path = self.file(".told");
        let mut all = read_lines(&path);
        all.extend(blocks.iter().cloned());
        if all.len() > KEEP_TOLD {
            let keep = &all[all.len() - KEEP_TOLD..];
            write_private(&path, format!("{}\n", keep.join("\n")).as_bytes())
        } else {
            append(&path, &blocks.join("\n"))
        }
    }

    /// `docSeen`: a torn or missing file reads as a new seat (nothing seen).
    pub fn seen(&self) -> Seen {
        let Some(x) = std::fs::read_to_string(self.file(".seen.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        else {
            return Seen::default();
        };
        let alive = x.get("alive").and_then(finite);
        let mut docs = BTreeMap::new();
        if let Some(d) = x.get("docs").and_then(|d| d.as_object()) {
            for (th, v) in d {
                let (Some(cut), Some(at)) = (
                    v.get("cut").and_then(finite),
                    v.get("at").and_then(|a| a.as_object()),
                ) else {
                    continue;
                };
                let at: Option<BTreeMap<String, f64>> = at
                    .iter()
                    .map(|(k, n)| Some((k.clone(), finite(n)?)))
                    .collect();
                if let Some(at) = at {
                    docs.insert(th.clone(), SeenDoc { cut, at });
                }
            }
        }
        Seen { alive, docs }
    }

    /// `setDocSeen`.
    pub fn set_seen(&self, seen: &Seen) -> std::io::Result<()> {
        write_private(
            &self.file(".seen.json"),
            serde_json::to_string(seen)
                .map_err(std::io::Error::other)?
                .as_bytes(),
        )
    }

    /// `legacyDocSince`: the old per-thread since marks, from before `.seen.json`.
    pub fn legacy_since(&self) -> BTreeMap<String, f64> {
        std::fs::read_to_string(self.file(".since.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
            .and_then(|x| {
                x.as_object().map(|o| {
                    o.iter()
                        .filter_map(|(k, v)| Some((k.clone(), finite(v)?)))
                        .collect()
                })
            })
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(block: &str) -> DocWakeItem {
        DocWakeItem {
            key: "main".into(),
            th: "th1".into(),
            block: block.into(),
            author: "ana".into(),
            text: "@wren look".into(),
            context: String::new(),
            selection: None,
            at: 5,
            clock: None,
        }
    }

    #[test]
    fn queue_tell_and_dedupe() {
        let dir = tempfile::tempdir().unwrap();
        let w = DocWakes::new(dir.path(), "my room", "wren");
        assert!(w.pending().is_empty());
        assert!(w.add(&item("b1")).unwrap());
        assert!(!w.add(&item("b1")).unwrap());
        assert!(w.add(&item("b2")).unwrap());
        assert_eq!(w.pending().len(), 2);
        w.tell(&["b1".into()]).unwrap();
        assert!(w.was_told("b1"));
        assert!(!w.add(&item("b1")).unwrap());
        let p = w.pending();
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].block, "b2");
        // A told wake leaves the queue on the next add's rewrite.
        assert!(w.add(&item("b3")).unwrap());
        let raw = std::fs::read_to_string(w.file(".wakes")).unwrap();
        assert_eq!(raw.lines().count(), 2);
        assert!(dir.path().join("doc-wakes/my~20~room/wren.wakes").exists());
    }

    #[test]
    fn torn_lines_and_seen() {
        let dir = tempfile::tempdir().unwrap();
        let w = DocWakes::new(dir.path(), "r", "a");
        w.add(&item("b1")).unwrap();
        append(&w.file(".wakes"), "{\"key\":").unwrap();
        assert_eq!(w.pending().len(), 1);
        assert_eq!(w.seen(), Seen::default());
        let mut s = Seen {
            alive: Some(10.0),
            ..Seen::default()
        };
        s.docs.insert(
            "th".into(),
            SeenDoc {
                cut: 3.0,
                at: [("x".to_string(), 4.0)].into_iter().collect(),
            },
        );
        w.set_seen(&s).unwrap();
        assert_eq!(w.seen(), s);
        std::fs::write(
            w.file(".seen.json"),
            "{\"alive\":1,\"docs\":{\"t\":{\"cut\":\"no\",\"at\":{}}}}",
        )
        .unwrap();
        assert_eq!(w.seen().docs.len(), 0);
    }

    #[test]
    fn told_keeps_the_last_2000() {
        let dir = tempfile::tempdir().unwrap();
        let w = DocWakes::new(dir.path(), "r", "a");
        let many: Vec<String> = (0..2_005).map(|i| format!("b{i}")).collect();
        w.tell(&many).unwrap();
        assert!(!w.was_told("b0"));
        assert!(w.was_told("b2004"));
        assert_eq!(read_lines(&w.file(".told")).len(), 2_000);
    }
}
