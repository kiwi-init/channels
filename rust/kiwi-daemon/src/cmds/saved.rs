//! Saving a message's images and files into a folder: attach.ts (caseRuleOf, planNames,
//! saveNamed) and received-files.ts saveMessage. A document is saved as its own file only:
//! its Markdown copy (anydoc) isn't ported yet.

use crate::session::state::Session;
use kiwi_core::shown::missing_images;
use kiwi_proto::b64::from_base64;
use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;

/// Whether a folder tells names apart by case (attach.ts caseRuleOf).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaseRule {
    Exact,
    Folded,
}

/// One image or file to save: its name as sent, the name used when that is empty, and
/// whether a document's Markdown copy would sit beside it.
pub struct Item<'a> {
    pub name: &'a str,
    pub fallback: &'static str,
    pub markdown: bool,
}

const DOCUMENTS: [&str; 12] = [
    "doc", "docx", "odt", "pdf", "ppt", "pptx", "rtf", "epub", "xlsx", "ods", "odp", "csv",
];

/// Whether a file name is a document anydoc can make Markdown of (received-files.ts documentFormat).
pub fn is_document(name: &str) -> bool {
    let ext = std::path::Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    DOCUMENTS.contains(&ext.as_str())
}

/// caseRuleOf: create a probe file and look for its upper-case spelling.
pub fn case_rule(dir: &Path) -> CaseRule {
    if std::fs::create_dir_all(dir).is_err() {
        return CaseRule::Folded;
    }
    let probe_name = format!(
        ".kiwi-case-{}-{}",
        std::process::id(),
        crate::store::now_ms()
    );
    let probe = dir.join(&probe_name);
    if std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
        .is_err()
    {
        return CaseRule::Folded;
    }
    let rule = if dir.join(probe_name.to_uppercase()).exists() {
        CaseRule::Folded
    } else {
        CaseRule::Exact
    };
    let _ = std::fs::remove_file(&probe);
    rule
}

/// `item.name.replace(/[^A-Za-z0-9_.-]/g, "_")`, one `_` per UTF-16 unit as the JS does.
fn sanitize(name: &str) -> String {
    name.chars()
        .flat_map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
                vec![c]
            } else {
                vec!['_'; c.len_utf16()]
            }
        })
        .collect()
}

/// planNames: `#SEQ-name` for each item, then `#SEQ-K-name` where that name is taken.
pub fn plan_names(seq: i64, items: &[Item], rule: CaseRule) -> Vec<String> {
    let key = |n: &str| {
        if rule == CaseRule::Folded {
            n.to_lowercase()
        } else {
            n.to_string()
        }
    };
    let fits = |taken: &HashSet<String>, name: &str, md: bool| {
        !taken.contains(&key(name)) && !(md && taken.contains(&key(&format!("{name}.md"))))
    };
    let take = |taken: &mut HashSet<String>, name: &str, md: bool| {
        taken.insert(key(name));
        if md {
            taken.insert(key(&format!("{name}.md")));
        }
        name.to_string()
    };
    let bases: Vec<String> = items
        .iter()
        .map(|it| {
            let b = sanitize(it.name);
            if b.is_empty() {
                it.fallback.to_string()
            } else {
                b
            }
        })
        .collect();
    let mut taken = HashSet::new();
    let owns: Vec<Option<String>> = items
        .iter()
        .zip(&bases)
        .map(|(it, b)| {
            let own = format!("#{seq}-{b}");
            fits(&taken, &own, it.markdown).then(|| take(&mut taken, &own, it.markdown))
        })
        .collect();
    owns.into_iter()
        .zip(items.iter().zip(&bases))
        .map(|(own, (it, b))| match own {
            Some(o) => o,
            None => {
                let mut k = 2;
                while !fits(&taken, &format!("#{seq}-{k}-{b}"), it.markdown) {
                    k += 1;
                }
                take(&mut taken, &format!("#{seq}-{k}-{b}"), it.markdown)
            }
        })
        .collect()
}

/// What a message's media came to on disk: the saved paths as the caller named the folder,
/// and the note for images that didn't load.
#[derive(Default)]
pub struct Saved {
    pub images: Vec<String>,
    pub files: Vec<String>,
    pub missing: Option<String>,
}

/// saveMessage: fetch a message's images and files and write the ones that arrive into
/// `write` (where this process writes), naming them as `shown` (what the reader sees).
pub async fn save_message(
    s: &Session,
    seq: i64,
    imgs: &[Value],
    files: &[Value],
    shown: &Path,
    write: &Path,
) -> Result<Saved, String> {
    let mut img_bytes = Vec::with_capacity(imgs.len());
    for img in imgs {
        let got = match s.image(img).await {
            Ok(Some(b64)) => from_base64(&b64),
            _ => None,
        };
        img_bytes.push(got);
    }
    let mut file_bytes = Vec::with_capacity(files.len());
    for f in files {
        file_bytes.push(s.file(f).await.ok().flatten());
    }
    if img_bytes
        .iter()
        .chain(file_bytes.iter())
        .all(Option::is_none)
    {
        return Ok(Saved {
            missing: missing_images(seq, imgs.len(), 0),
            ..Saved::default()
        });
    }
    let names: Vec<(&str, &'static str, bool)> = imgs
        .iter()
        .map(|i| (i["name"].as_str().unwrap_or(""), "image", false))
        .chain(files.iter().map(|f| {
            let name = f["name"].as_str().unwrap_or("");
            (name, "file", is_document(name))
        }))
        .collect();
    let items: Vec<Item> = names
        .iter()
        .map(|(name, fallback, markdown)| Item {
            name,
            fallback,
            markdown: *markdown,
        })
        .collect();
    let rule = case_rule(write);
    let planned = plan_names(seq, &items, rule);
    let (img_names, file_names) = planned.split_at(imgs.len());
    let img_items: Vec<(&str, Vec<u8>)> = img_names
        .iter()
        .zip(img_bytes.iter())
        .filter_map(|(n, b)| b.clone().map(|b| (n.as_str(), b)))
        .collect();
    let file_items: Vec<(&str, Vec<u8>)> = file_names
        .iter()
        .zip(file_bytes.iter())
        .filter_map(|(n, b)| b.clone().map(|b| (n.as_str(), b)))
        .collect();
    let got = img_items.len();
    let images = save_named(write, &img_items, shown)?;
    let saved_files = save_named(write, &file_items, shown)?;
    Ok(Saved {
        images,
        files: saved_files,
        missing: missing_images(seq, imgs.len(), got),
    })
}

/// saveNamed: write each file private (0600) under `write`; return its path under `shown`.
fn save_named(
    write: &Path,
    items: &[(&str, Vec<u8>)],
    shown: &Path,
) -> Result<Vec<String>, String> {
    if items.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::with_capacity(items.len());
    for (name, bytes) in items {
        let path = write.join(name);
        crate::paths::behind_links(&path)
            .and_then(|file| crate::paths::write_private(&file, bytes))
            .map_err(|e| format!("{}: {e}", path.display()))?;
        out.push(shown.join(name).to_string_lossy().into_owned());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn save(dir: &Path, text: &str) -> Result<Vec<String>, String> {
        save_named(dir, &[("#42-report.pdf", text.into())], dir)
    }

    fn lock(file: &Path) -> std::fs::Permissions {
        let before = std::fs::metadata(file).unwrap().permissions();
        let mut locked = before.clone();
        locked.set_readonly(true);
        std::fs::set_permissions(file, locked).unwrap();
        before
    }

    #[test]
    fn a_copy_the_person_made_read_only_is_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let copy = dir.path().join("#42-report.pdf");
        save(dir.path(), "first").unwrap();
        save(dir.path(), "second").unwrap();
        assert_eq!(std::fs::read(&copy).unwrap(), b"second");
        let before = lock(&copy);
        let why = save(dir.path(), "third").unwrap_err();
        assert!(
            why.contains("report.pdf") && why.contains("stays as it is"),
            "{why}"
        );
        assert_eq!(std::fs::read(&copy).unwrap(), b"second");
        assert!(std::fs::metadata(&copy).unwrap().permissions().readonly());
        std::fs::set_permissions(&copy, before).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_link_stays_and_the_file_behind_it_is_written_unless_it_is_read_only() {
        let dir = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let target = elsewhere.path().join("kept.pdf");
        std::fs::write(&target, "mine").unwrap();
        let link = dir.path().join("#42-report.pdf");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        save(dir.path(), "new").unwrap();
        assert_eq!(std::fs::read_link(&link).unwrap(), target);
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        lock(&target);
        let why = save(dir.path(), "newer").unwrap_err();
        assert!(why.contains("stays as it is"), "{why}");
        assert_eq!(std::fs::read_link(&link).unwrap(), target);
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        assert_eq!(std::fs::read_dir(elsewhere.path()).unwrap().count(), 1);
    }

    fn item(name: &'static str) -> Item<'static> {
        Item {
            name,
            fallback: "file",
            markdown: false,
        }
    }

    #[test]
    fn names_are_seq_prefixed_and_sanitized() {
        let items = [item("my shot (1).png"), item("")];
        assert_eq!(
            plan_names(7, &items, CaseRule::Exact),
            vec!["#7-my_shot__1_.png", "#7-file"]
        );
    }

    #[test]
    fn a_taken_name_gets_a_counter() {
        let items = [item("a.txt"), item("a.txt")];
        assert_eq!(
            plan_names(3, &items, CaseRule::Exact),
            vec!["#3-a.txt", "#3-2-a.txt"]
        );
    }

    #[test]
    fn folded_folders_keep_case_apart_by_lowercase() {
        let items = [item("A.txt"), item("a.TXT")];
        assert_eq!(
            plan_names(1, &items, CaseRule::Folded),
            vec!["#1-A.txt", "#1-2-a.TXT"]
        );
    }

    #[test]
    fn documents_are_recognized_by_extension() {
        assert!(is_document("deck.PPTX"));
        assert!(!is_document("photo.png"));
    }
}
