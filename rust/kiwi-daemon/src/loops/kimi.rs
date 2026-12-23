//! The Kimi Code recipe (src/loop/kimi.ts, and `recipeFor("kimi")` in recipes.ts): Kimi starts
//! with no prompt and takes it typed into its window once its screen is ready (after a trust
//! question, the first time in a folder). It keeps sessions in
//! `<KIMI_CODE_HOME or ~/.kimi-code>/sessions/wd_*/session_*/`; the earliest session in the seat's
//! folder whose wire log holds the launch's nonce is ours, and the log's last event says whether
//! it is idle. Kiwi can't wake Kimi from outside, so the first prompt starts its own listener.

use super::files::{self, CLOCK_MS};
use super::recipe::{Bound, Idle, Launch, Recipe, Screen, Started};
use kiwi_core::hook_text::reach::start_listener;
use kiwi_core::loop_recipes::kimi_argv;
use kiwi_core::wake::WakeHarness;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub struct Kimi {
    env: BTreeMap<String, String>,
    dir: PathBuf,
}

impl Kimi {
    pub fn new(env: &BTreeMap<String, String>, dir: &Path) -> Kimi {
        Kimi {
            env: env.clone(),
            dir: dir.to_path_buf(),
        }
    }
}

const READY: &str = "one will be created on your first message";
const TRUST: &str = "Trust this folder?";
const IDLE_EVENTS: [&str; 2] = ["turn.ended", "prompt.completed"];
const WORKING_EVENTS: [&str; 6] = [
    "turn.prompt",
    "step.begin",
    "llm.request",
    "tool.call",
    "tool.result",
    "task.started",
];

/// `kimiHome`.
pub(crate) fn kimi_home(env: &BTreeMap<String, String>) -> PathBuf {
    match files::var(env, "KIMI_CODE_HOME") {
        Some(d) => PathBuf::from(d),
        None => files::home_of(env).join(".kimi-code"),
    }
}

/// `kimiScreen`.
pub fn kimi_screen(text: &str) -> Screen {
    if text.contains(TRUST) {
        Screen::Trust
    } else if text.contains(READY) {
        Screen::Ready
    } else {
        Screen::Starting
    }
}

/// `stateOf`: the folder a session started in, and when.
fn state_of(dir: &Path) -> Option<(String, f64)> {
    let text = std::fs::read_to_string(dir.join("state.json")).ok()?;
    let s: serde_json::Value = serde_json::from_str(&text).ok()?;
    Some((
        s.get("cwd")?.as_str()?.to_string(),
        s.get("createdAt")?.as_f64()?,
    ))
}

fn wire(dir: &Path) -> PathBuf {
    dir.join("agents").join("main").join("wire.jsonl")
}

/// `kimiSession`.
fn kimi_session(
    env: &BTreeMap<String, String>,
    cwd: &Path,
    nonce: &str,
    since: i64,
) -> Option<(String, PathBuf)> {
    let root = kimi_home(env).join("sessions");
    let here = files::real_dir(cwd);
    let mut found: Vec<(String, PathBuf, f64)> = Vec::new();
    for wd in files::names(&root)
        .into_iter()
        .filter(|n| n.starts_with("wd_"))
    {
        for name in files::names(&root.join(&wd))
            .into_iter()
            .filter(|n| n.starts_with("session_"))
        {
            let dir = root.join(&wd).join(&name);
            let Some((at_cwd, created)) = state_of(&dir) else {
                continue;
            };
            if files::real_dir(Path::new(&at_cwd)) != here || created < (since - CLOCK_MS) as f64 {
                continue;
            }
            if files::holds(&wire(&dir), nonce) {
                found.push((name, dir, created));
            }
        }
    }
    found.sort_by(|a, b| a.2.total_cmp(&b.2));
    found.into_iter().next().map(|(s, d, _)| (s, d))
}

/// `kimiIdle`.
fn kimi_idle(dir: &Path) -> Idle {
    let file = wire(dir);
    let Some(since) = files::mtime_ms(&file) else {
        return Idle::default();
    };
    let since = Some(since);
    for line in files::tail_lines(&file, files::TAIL_BYTES).iter().rev() {
        let Some(event) = files::json_line(line)
            .and_then(|l| l.get("type").and_then(|t| t.as_str()).map(str::to_string))
        else {
            continue;
        };
        if IDLE_EVENTS.contains(&event.as_str()) {
            return Idle { idle: true, since };
        }
        if WORKING_EVENTS.contains(&event.as_str()) {
            return Idle { idle: false, since };
        }
    }
    Idle { idle: false, since }
}

impl Recipe for Kimi {
    fn harness(&self) -> &'static str {
        "kimi"
    }

    fn label(&self) -> &'static str {
        "Kimi Code"
    }

    fn program(&self) -> &'static str {
        "kimi"
    }

    fn takes_effort(&self) -> bool {
        false
    }

    fn takes_model(&self) -> bool {
        true
    }

    fn argv(&self, l: &Launch) -> Vec<String> {
        kimi_argv(l.bin, l.model, None)
    }

    fn first_line(&self) -> Option<String> {
        start_listener("kiwi", Some(WakeHarness::Kimi))
    }

    fn hooks(&self, home: &Path) -> Option<String> {
        files::extra_hooks_note("kimi", home, &self.env)
    }

    fn screen(&self, text: &str) -> Option<Screen> {
        Some(kimi_screen(text))
    }

    fn started(&self, pid: u32, since: i64, nonce: &str) -> Option<Started> {
        let (session, dir) = kimi_session(&self.env, &self.dir, nonce, since)?;
        Some(Started {
            id: session,
            bound: Bound {
                harness: "kimi".into(),
                session: None,
                pid: Some(pid as u64),
                served: None,
            },
            idle: Box::new(move || kimi_idle(&dir)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argv_screen_and_first_line_follow_the_typescript_recipe() {
        let k = Kimi::new(&BTreeMap::new(), Path::new("/w"));
        let a = k.argv(&Launch {
            bin: "/bin/kimi",
            model: Some("k2"),
            effort: None,
            prompt: "typed later",
        });
        assert_eq!(a, ["/bin/kimi", "-m", "k2"]);
        assert_eq!(k.screen("Trust this folder? y/n"), Some(Screen::Trust));
        assert_eq!(
            k.screen("no session; one will be created on your first message"),
            Some(Screen::Ready)
        );
        assert_eq!(k.screen(""), Some(Screen::Starting));
        assert!(k.first_line().unwrap().contains("run_in_background"));
    }

    #[test]
    fn the_earliest_session_here_holding_the_nonce_is_ours() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let env: BTreeMap<String, String> = [(
            "KIMI_CODE_HOME".to_string(),
            tmp.path().to_string_lossy().into_owned(),
        )]
        .into();
        let make = |name: &str, created: i64, cwd: &Path, log: &str| {
            let dir = tmp.path().join("sessions/wd_1").join(name);
            std::fs::create_dir_all(dir.join("agents/main")).unwrap();
            std::fs::write(
                dir.join("state.json"),
                serde_json::json!({ "cwd": cwd, "createdAt": created }).to_string(),
            )
            .unwrap();
            std::fs::write(dir.join("agents/main/wire.jsonl"), log).unwrap();
            dir
        };
        make(
            "session_b",
            5000,
            &work,
            "nonce-1\n{\"type\":\"turn.prompt\"}\n",
        );
        let a = make(
            "session_a",
            4000,
            &work,
            "nonce-1\n{\"type\":\"turn.prompt\"}\n",
        );
        make("session_c", 3000, Path::new("/elsewhere"), "nonce-1");
        let k = Kimi::new(&env, &work);
        assert!(k.started(8, 4000, "nonce-2").is_none());
        let s = k.started(8, 4000, "nonce-1").unwrap();
        assert_eq!(s.id, "session_a");
        assert_eq!(s.bound.session, None);
        assert!(!(s.idle)().idle);
        std::fs::write(
            a.join("agents/main/wire.jsonl"),
            "{\"type\":\"turn.prompt\"}\n{\"type\":\"turn.ended\"}\n",
        )
        .unwrap();
        assert!((s.idle)().idle);
    }
}
