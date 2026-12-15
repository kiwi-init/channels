//! Port of packages/core/src/routing.ts: who has a task's context, ranked.

use serde::{Deserialize, Serialize};

use crate::js;
use crate::needs::fits;
use crate::state::people::is_person;
use crate::state::{ChannelState, Task};
use crate::wire_tmp::MAX_AREAS;
use crate::wire_tmp::TaskState;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Why {
    Worked { task: i64 },
    From { task: i64 },
    FollowUp { task: i64 },
    Sibling { task: i64, parent: i64 },
    Grand { task: i64, parent: i64 },
    Areas { task: i64, areas: Vec<String> },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reason {
    #[serde(flatten)]
    pub why: Why,
    pub warm: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Candidate {
    pub name: String,
    pub score: i64,
    pub queue: i64,
    pub whys: Vec<Reason>,
    pub warm: bool,
}

pub const BUSY_QUEUE: i64 = 3;
const WARM: i64 = 4;

const OPEN_STATES: [TaskState; 3] = [TaskState::Todo, TaskState::Doing, TaskState::Review];

struct Kin<'a> {
    task: &'a Task,
    why: Why,
    weight: i64,
}

fn kin<'a>(state: &'a ChannelState, t: &Task) -> Vec<Kin<'a>> {
    let mut out = Vec::new();
    let parent = t.from.and_then(|f| state.tasks.get(&f));
    if let Some(p) = parent {
        out.push(Kin {
            task: p,
            why: Why::From { task: p.id },
            weight: 3,
        });
    }
    for x in state.tasks.values() {
        if x.id == t.id {
            continue;
        }
        if x.from == Some(t.id) {
            out.push(Kin {
                task: x,
                why: Why::FollowUp { task: x.id },
                weight: 3,
            });
        } else if let Some(p) = parent.filter(|p| x.from == Some(p.id)) {
            out.push(Kin {
                task: x,
                why: Why::Sibling {
                    task: x.id,
                    parent: p.id,
                },
                weight: 2,
            });
        }
    }
    let grand = parent
        .and_then(|p| p.from)
        .and_then(|f| state.tasks.get(&f));
    if let (Some(p), Some(g)) = (parent, grand) {
        if g.id != t.id {
            out.push(Kin {
                task: g,
                why: Why::Grand {
                    task: g.id,
                    parent: p.id,
                },
                weight: 1,
            });
        }
    }
    out
}

fn touched(t: &Task, name: &str) -> bool {
    t.owner.as_deref() == Some(name)
        || t.worked_by.iter().any(|w| w == name)
        || t.touched.as_ref().is_some_and(|m| m.contains_key(name))
}

const AREA_DEPTH: usize = 3;
const RECENT_WORK: usize = 10;

pub fn areas_of<S: AsRef<str>>(files: &[S]) -> Vec<String> {
    let mut count: indexmap::IndexMap<String, i64> = indexmap::IndexMap::new();
    for f in files {
        let parts: Vec<&str> = f.as_ref().split('/').collect();
        let dirs = &parts[..parts.len() - 1];
        if dirs.is_empty() || dirs.iter().any(|d| *d == "." || *d == ".." || d.is_empty()) {
            continue;
        }
        let area = dirs[..dirs.len().min(AREA_DEPTH)].join("/");
        *count.entry(area).or_insert(0) += 1;
    }
    let mut all: Vec<(String, i64)> = count.into_iter().collect();
    all.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| js::locale_compare(&a.0, &b.0)));
    all.into_iter().take(MAX_AREAS).map(|(a, _)| a).collect()
}

/// `[\w.@+-]`
fn path_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '@' | '+' | '-')
}

/// `(?:[\w.@+-]+\/)+[\w.@+-]+` from `at`: where the match ends.
fn path_at(chars: &[char], at: usize) -> Option<usize> {
    let mut i = at;
    let mut runs = 0;
    let mut end = None;
    loop {
        let start = i;
        while i < chars.len() && path_char(chars[i]) {
            i += 1;
        }
        if i == start {
            break;
        }
        runs += 1;
        if runs >= 2 {
            end = Some(i);
        }
        if i < chars.len() && chars[i] == '/' {
            i += 1;
        } else {
            break;
        }
    }
    end
}

/// The paths `/(?:^|[\s`(])((?:[\w.@+-]+\/)+[\w.@+-]+)/g` finds.
fn paths_in_text(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut p = 0;
    while p < chars.len() {
        let hit = (if p == 0 {
            path_at(&chars, 0).map(|e| (0, e))
        } else {
            None
        })
        .or_else(|| {
            let c = chars[p];
            if js::is_space(c) || c == '`' || c == '(' {
                path_at(&chars, p + 1).map(|e| (p + 1, e))
            } else {
                None
            }
        });
        match hit {
            Some((s, e)) => {
                out.push(chars[s..e].iter().collect());
                p = e;
            }
            None => p += 1,
        }
    }
    out
}

/// `/\.[\w]+$/`
fn has_extension(p: &str) -> bool {
    let tail = p
        .bytes()
        .rev()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
        .count();
    tail > 0 && p.as_bytes().get(p.len() - tail - 1) == Some(&b'.')
}

pub fn task_areas(state: &ChannelState, t: &Task) -> Vec<String> {
    if let Some(a) = t.areas.as_ref().filter(|a| !a.is_empty()) {
        return a.clone();
    }
    let parent = t.from.and_then(|f| state.tasks.get(&f));
    if let Some(a) = parent
        .and_then(|p| p.areas.as_ref())
        .filter(|a| !a.is_empty())
    {
        return a.clone();
    }
    let text = format!("{}\n{}", t.title, t.detail.as_deref().unwrap_or(""));
    let named: Vec<String> = paths_in_text(&text)
        .into_iter()
        .map(|m| m.trim_end_matches(['.', ',', ':', ';', ')']).to_owned())
        .collect();
    let files: Vec<String> = named
        .into_iter()
        .map(|p| {
            if has_extension(&p) {
                p
            } else {
                format!("{p}/x")
            }
        })
        .collect();
    areas_of(&files)
}

fn overlaps(a: &str, b: &str) -> bool {
    a == b
        || a.strip_prefix(b).is_some_and(|r| r.starts_with('/'))
        || b.strip_prefix(a).is_some_and(|r| r.starts_with('/'))
}

fn shared_areas(want: &[String], have: &[String]) -> Vec<String> {
    want.iter()
        .filter(|w| have.iter().any(|h| overlaps(w, h)))
        .cloned()
        .collect()
}

pub fn task_candidates(state: &ChannelState, id: i64) -> Vec<Candidate> {
    let Some(t) = state.tasks.get(&id) else {
        return Vec::new();
    };
    let family = kin(state, t);
    let want = task_areas(state, t);
    let needs: &[String] = t.needs.as_deref().unwrap_or(&[]);
    let mut out: Vec<Candidate> = state
        .members
        .values()
        .filter(|m| {
            m.active
                && !is_person(m)
                && (needs.is_empty() || fits(m.card.as_ref().map(|c| &c.card), needs).ok)
        })
        .map(|m| {
            let mut hits: Vec<(&Task, Why, i64)> = Vec::new();
            if touched(t, &m.name) {
                hits.push((t, Why::Worked { task: t.id }, 4));
            }
            for k in &family {
                if touched(k.task, &m.name) {
                    hits.push((k.task, k.why.clone(), k.weight));
                }
            }
            if !want.is_empty() {
                let mut recent: Vec<&Task> = state
                    .tasks
                    .values()
                    .filter(|x| {
                        x.id != t.id
                            && x.areas.as_ref().is_some_and(|a| !a.is_empty())
                            && touched(x, &m.name)
                    })
                    .collect();
                recent.sort_by_key(|t| std::cmp::Reverse(t.updated_at));
                let mut scored: Vec<(&Task, Vec<String>)> = recent
                    .into_iter()
                    .take(RECENT_WORK)
                    .map(|x| (x, shared_areas(&want, x.areas.as_deref().unwrap_or(&[]))))
                    .collect();
                scored.sort_by_key(|x| std::cmp::Reverse(x.1.len()));
                if let Some((x, shared)) = scored.into_iter().next() {
                    if !shared.is_empty() {
                        hits.push((
                            x,
                            Why::Areas {
                                task: x.id,
                                areas: shared.into_iter().take(2).collect(),
                            },
                            2,
                        ));
                    }
                }
            }
            let fresh = m.card.as_ref().and_then(|c| c.card.fresh);
            let is_warm = |x: &Task| {
                fresh.is_some_and(|f| {
                    x.touched
                        .as_ref()
                        .and_then(|t| t.get(&m.name))
                        .copied()
                        .unwrap_or(0)
                        >= f
                })
            };
            let warm_hit = hits.iter().any(|h| is_warm(h.0));
            let score = hits.iter().map(|h| h.2).sum::<i64>() + if warm_hit { WARM } else { 0 };
            let whys = hits
                .iter()
                .map(|h| Reason {
                    why: h.1.clone(),
                    warm: is_warm(h.0),
                })
                .collect();
            let queue = state
                .tasks
                .values()
                .filter(|x| {
                    x.id != t.id
                        && x.owner.as_deref() == Some(m.name.as_str())
                        && OPEN_STATES.contains(&x.state)
                })
                .count() as i64;
            Candidate {
                name: m.name.clone(),
                score,
                queue,
                whys,
                warm: warm_hit,
            }
        })
        .collect();
    out.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then(a.queue.cmp(&b.queue))
            .then_with(|| js::locale_compare(&a.name, &b.name))
    });
    out
}

pub fn pick_for(candidates: &[Candidate]) -> Option<&Candidate> {
    candidates
        .iter()
        .find(|c| c.score > 0 && c.queue < BUSY_QUEUE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn areas_of_counts_folders_three_deep() {
        // task-areas.test.ts: "areas come from the files a task names".
        assert_eq!(
            areas_of(&[
                "src/relay/github.ts",
                "src/relay/route.ts",
                "web/src/components/conversation/index.tsx",
                "README.md",
                "test/x.test.ts"
            ]),
            ["src/relay", "test", "web/src/components"]
        );
        assert!(areas_of(&["../x/y", "a//b", "./c/d"]).is_empty());
    }

    #[test]
    fn paths_are_read_from_text() {
        assert_eq!(
            paths_in_text("fix src/relay/x.ts and (web/src/a). `b/c`, d/e"),
            ["src/relay/x.ts", "web/src/a)", "b/c", "d/e"]
                .map(|s| s.trim_end_matches(')').to_owned())
        );
        assert!(has_extension("a/b.ts") && !has_extension("a/b") && !has_extension("a/b."));
    }
}
