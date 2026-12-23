use crate::hooks::procs::{self, Tree};
use crate::joined_activity::{
    self as seen, Env, TAIL, claude_file, codex_model, kind, model_in, session_id, slug,
};
use crate::loops::claude::claude_dir;
use crate::loops::codex::codex_home;
use crate::loops::files::{self, json_line, tail_lines, var};
use crate::loops::{kimi, mimo};
use crate::mcode;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

const MESSAGES: usize = 20;
const QUOTED_MAX: usize = 120;

enum Harness {
    Pi,
    Mimo,
    Kimi,
    Agy,
    Mcode(u32),
    Flagged,
}

pub struct Ask {
    harness: Harness,
    env: Env,
    cwd: PathBuf,
}

impl Ask {
    pub fn new(env: &procs::Env, tree: &Tree, cwd: &Path) -> Ask {
        let harness = if procs::pi_here(env, tree).is_some() {
            Harness::Pi
        } else if procs::mimo_here(env, tree).is_some() {
            Harness::Mimo
        } else if procs::kimi_code_pid(env, tree).is_some() {
            Harness::Kimi
        } else if procs::agy_here(env, tree).is_some() {
            Harness::Agy
        } else if let Some(pid) = procs::mcode_ancestor(tree) {
            Harness::Mcode(pid)
        } else {
            Harness::Flagged
        };
        let mut env: Env = env.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        if var(&env, "HOME").is_none()
            && let Some(home) = var(&env, "USERPROFILE").map(str::to_owned)
        {
            env.insert("HOME".into(), home);
        }
        Ask {
            harness,
            env,
            cwd: cwd.to_path_buf(),
        }
    }

    pub fn model(&self) -> Option<String> {
        let env = &self.env;
        match self.harness {
            Harness::Pi => pi(env, &self.cwd),
            Harness::Mimo => mimo_code(env, &self.cwd),
            Harness::Kimi => kimi_code(env),
            Harness::Agy => agy(env),
            Harness::Mcode(pid) => mcode_session(pid).or_else(|| mcode_default(env)),
            Harness::Flagged => grok(env)
                .or_else(|| claude(env))
                .or_else(|| codex(env))
                .or_else(|| opencode(env)),
        }
    }
}

fn text(file: &Path) -> Option<String> {
    std::fs::read_to_string(file).ok()
}

fn grok(env: &Env) -> Option<String> {
    let session = var(env, "GROK_SESSION_ID").filter(|s| session_id(s))?;
    let home = seen::grok_home(env);
    seen::grok_hosted_model(&seen::grok_hosted_dir(&home, session)).or_else(|| {
        let sessions = home.join("sessions");
        let dir = files::names(&sessions)
            .into_iter()
            .map(|folder| sessions.join(folder).join(session))
            .find(|dir| dir.join("summary.json").exists())?;
        seen::grok_model(&dir)
    })
}

fn claude(env: &Env) -> Option<String> {
    var(env, "CLAUDECODE")?;
    let dir = claude_dir(env);
    let session = match var(env, "CLAUDE_CODE_SESSION_ID") {
        Some(session) => session.to_owned(),
        None => {
            let pid: u32 = var(env, "CLAUDE_PID")?.trim().parse().ok()?;
            let record = text(&dir.join("sessions").join(format!("{pid}.json")))?;
            json_line(&record)?.get("sessionId")?.as_str()?.to_owned()
        }
    };
    let file = claude_file(&dir, Some(&session).filter(|s| session_id(s))?)?;
    model_in(&tail_lines(&file, TAIL))
}

fn codex(env: &Env) -> Option<String> {
    codex_model(&codex_home(env), var(env, "CODEX_THREAD_ID")?)
}

fn opencode(env: &Env) -> Option<String> {
    seen::opencode_model(&seen::opencode_db(env), var(env, "OPENCODE_SESSION_ID")?)
}

fn quoted(said: &str, quote: char) -> Option<(&str, &str)> {
    said.strip_prefix(quote)?
        .split_once(quote)
        .filter(|(value, _)| (1..=QUOTED_MAX).contains(&value.chars().count()))
}

fn ends(rest: &str) -> bool {
    let rest = rest.trim();
    rest.is_empty() || rest.starts_with('#')
}

fn toml_said<'a>(mut lines: impl Iterator<Item = &'a str>, key: &str) -> Option<&'a str> {
    let said = lines.find_map(|l| {
        l.trim_start()
            .strip_prefix(key)?
            .trim_start()
            .strip_prefix('=')
    })?;
    let said = said.trim();
    let (value, rest) = quoted(said, '"')
        .filter(|(value, _)| !value.contains('\\'))
        .or_else(|| quoted(said, '\''))?;
    ends(rest).then_some(value)
}

fn heads_model(line: &str, alias: &str) -> bool {
    let bare = session_id(alias);
    let key = || {
        let key = line
            .trim_start()
            .strip_prefix('[')?
            .trim_start()
            .strip_prefix("models")?
            .trim_start()
            .strip_prefix('.')?
            .trim_start();
        let rest = [format!("\"{alias}\""), format!("'{alias}'")]
            .iter()
            .find_map(|k| key.strip_prefix(k.as_str()))
            .or_else(|| key.strip_prefix(alias).filter(|_| bare))?;
        rest.trim_start().strip_prefix(']')
    };
    key().is_some_and(ends)
}

fn kimi_code(env: &Env) -> Option<String> {
    let toml = text(&kimi::kimi_home(env).join("config.toml"))?;
    let alias = toml_said(toml.lines(), "default_model")?;
    let section = toml
        .lines()
        .skip_while(|l| !heads_model(l, alias))
        .skip(1)
        .take_while(|l| !l.trim_start().starts_with('['));
    slug(Some(&json!(toml_said(section, "model")?)))
}

fn agy(env: &Env) -> Option<String> {
    let dir = var(env, "ANTIGRAVITY_APP_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| files::home_of(env).join(".gemini").join("antigravity-cli"));
    let settings = json_line(&text(&dir.join("settings.json"))?)?;
    let shown = settings.get("model")?.as_str()?.to_lowercase();
    let id = shown
        .split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.'))
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    slug(Some(&json!(id))).filter(|id| id != "auto" && id != "none")
}

fn mcode_session(pid: u32) -> Option<String> {
    let saved = mcode::saved(&mcode::session_of(pid)?)?;
    model_in(&tail_lines(&saved.transcript, TAIL))
}

fn mcode_default(env: &Env) -> Option<String> {
    let yaml = text(&mcode::data_dir(env).join("config.yaml"))?;
    let said = yaml
        .lines()
        .find_map(|l| l.strip_prefix("defaultModel:"))?
        .trim();
    let (value, rest) = quoted(said, '"')
        .or_else(|| quoted(said, '\''))
        .unwrap_or_else(|| {
            let end = said
                .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '#'))
                .unwrap_or(said.len());
            said.split_at(end)
        });
    let id = value.rsplit('/').next()?;
    slug(Some(&json!(id))).filter(|_| ends(rest))
}

fn real_dir(cwd: &Path) -> String {
    let real = files::real_dir(cwd);
    match real.strip_prefix(r"\\?\") {
        Some(plain) => plain.to_owned(),
        None => real,
    }
}

fn mimo_code(env: &Env, cwd: &Path) -> Option<String> {
    let (sql, of) = match var(env, "MIMOCODE_SESSION_ID") {
        Some(session) => (
            "SELECT data FROM message WHERE session_id = ?1 ORDER BY time_created DESC LIMIT ?2",
            session.to_owned(),
        ),
        None => (
            "SELECT m.data FROM message m JOIN session s ON s.id = m.session_id WHERE s.directory = ?1 OR substr(?1, 1, length(s.directory) + 1) IN (s.directory || '/', s.directory || '\\') ORDER BY m.time_created DESC LIMIT ?2",
            real_dir(cwd),
        ),
    };
    let rows: Vec<String> = files::with_db(
        &mimo::db_of(env),
        |db| {
            db.prepare(sql)?
                .query_map(rusqlite::params![of, MESSAGES as i64], |r| r.get(0))?
                .collect()
        },
        Vec::new(),
    );
    rows.iter().find_map(|row| {
        let message = json_line(row)?;
        slug(
            message
                .get("modelID")
                .filter(|m| !m.is_null())
                .or_else(|| message.pointer("/model/modelID")),
        )
    })
}

fn pi_folder(cwd: &str) -> String {
    let inner = cwd.strip_prefix(['/', '\\']).unwrap_or(cwd);
    format!("--{}--", inner.replace(['/', '\\', ':'], "-"))
}

fn pi_file(sessions: &Path, cwd: &Path, session: Option<&str>) -> Option<PathBuf> {
    let named = |dir: PathBuf, end: &str| -> Vec<PathBuf> {
        files::names(&dir)
            .into_iter()
            .filter(|f| f.ends_with(end))
            .map(|f| dir.join(f))
            .collect()
    };
    if let Some(session) = session {
        let end = format!("_{}.jsonl", Some(session).filter(|s| session_id(s))?);
        return std::iter::once(pi_folder(&real_dir(cwd)))
            .chain(files::names(sessions))
            .find_map(|folder| named(sessions.join(folder), &end).pop());
    }
    Path::new(&real_dir(cwd)).ancestors().find_map(|dir| {
        named(sessions.join(pi_folder(&dir.to_string_lossy())), ".jsonl")
            .into_iter()
            .max_by_key(|f| files::mtime_ms(f))
    })
}

fn pi(env: &Env, cwd: &Path) -> Option<String> {
    let sessions = var(env, "PI_CODING_AGENT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| files::home_of(env).join(".pi").join("agent"))
        .join("sessions");
    let file = pi_file(&sessions, cwd, var(env, "KIWI_PI_SESSION"))?;
    tail_lines(&file, TAIL)
        .iter()
        .rev()
        .filter(|l| l.contains("\"model"))
        .find_map(|l| {
            let row = json_line(l)?;
            let role = row.pointer("/message/role").and_then(Value::as_str);
            match kind(&row)? {
                "model_change" => slug(row.get("modelId")),
                "message" if role == Some("assistant") => slug(row.pointer("/message/model")),
                _ => None,
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hooks::procs::fake::FakeProcs;
    use std::fs::{create_dir_all, write};
    use tempfile::{TempDir, tempdir};

    fn model_under(process: &str, vars: &[(&str, &str)], cwd: &Path) -> Option<String> {
        let procs = FakeProcs::default().with(8, 1, process).with(9, 8, "kiwi");
        let tree = Tree {
            procs: &procs,
            pid: Some(9),
        };
        let nowhere = tempdir().unwrap();
        let mut env = procs::Env::from([("HOME".to_owned(), path(&nowhere).to_owned())]);
        env.extend(vars.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        Ask::new(&env, &tree, cwd).model()
    }

    fn model(vars: &[(&str, &str)]) -> Option<String> {
        model_under("zsh", vars, Path::new("/work"))
    }

    fn path(dir: &TempDir) -> &str {
        dir.path().to_str().unwrap()
    }

    fn put(file: &Path, text: &str) {
        create_dir_all(file.parent().unwrap()).unwrap();
        write(file, text).unwrap();
    }

    fn db(file: &Path, sql: &str) {
        create_dir_all(file.parent().unwrap()).unwrap();
        let db = rusqlite::Connection::open(file).unwrap();
        db.execute_batch(sql).unwrap();
    }

    fn is(found: Option<String>, model: &str) {
        assert_eq!(found.as_deref(), Some(model));
    }

    #[test]
    fn claude_code_by_session_or_by_its_process_past_placeholders() {
        let dir = tempdir().unwrap();
        put(
            &dir.path().join("projects/p/s-1.jsonl"),
            concat!(
                r#"{"type":"assistant","message":{"model":"claude-opus-5-5"}}"#,
                "\n",
                r#"{"type":"assistant","message":{"model":"<synthetic>"}}"#,
                "\n"
            ),
        );
        put(
            &dir.path().join("sessions/42.json"),
            r#"{"pid":42,"sessionId":"s-1"}"#,
        );
        let at = ("CLAUDE_CONFIG_DIR", path(&dir));
        let on = ("CLAUDECODE", "1");
        is(
            model(&[on, at, ("CLAUDE_CODE_SESSION_ID", "s-1")]),
            "claude-opus-5-5",
        );
        is(model(&[on, at, ("CLAUDE_PID", "42")]), "claude-opus-5-5");
        assert_eq!(model(&[at, ("CLAUDE_CODE_SESSION_ID", "s-1")]), None);
        assert_eq!(
            model(&[on, at, ("CLAUDE_CODE_SESSION_ID", "../p/s-1")]),
            None
        );
    }

    #[test]
    fn a_home_named_only_by_userprofile_is_found() {
        let home = tempdir().unwrap();
        put(
            &home.path().join(".claude/projects/p/s-1.jsonl"),
            r#"{"type":"assistant","message":{"model":"claude-opus-5-5"}}"#,
        );
        is(
            model(&[
                ("HOME", ""),
                ("USERPROFILE", path(&home)),
                ("CLAUDECODE", "1"),
                ("CLAUDE_CODE_SESSION_ID", "s-1"),
            ]),
            "claude-opus-5-5",
        );
    }

    #[test]
    fn codex_by_its_thread_then_by_its_config() {
        let dir = tempdir().unwrap();
        let env = [("CODEX_THREAD_ID", "t-1"), ("CODEX_HOME", path(&dir))];
        assert_eq!(model(&env), None);
        put(&dir.path().join("config.toml"), "model = \"gpt-default\"\n");
        is(model(&env), "gpt-default");
        for (file, name) in [("state_9.sqlite", "gpt-old"), ("state_10.sqlite", "gpt-6")] {
            db(
                &dir.path().join(file),
                &format!(
                    "CREATE TABLE threads (id TEXT, model TEXT); INSERT INTO threads VALUES ('t-1', '{name}')"
                ),
            );
        }
        is(model(&env), "gpt-6");
    }

    #[test]
    fn opencode_by_its_session() {
        let dir = tempdir().unwrap();
        db(
            &dir.path().join("opencode/opencode.db"),
            r#"CREATE TABLE session_v2 (id TEXT, model TEXT); INSERT INTO session_v2 VALUES ('ses_1', '{"id":"claude-sonnet-4-5","providerID":"anthropic"}')"#,
        );
        let data = ("XDG_DATA_HOME", path(&dir));
        is(
            model(&[data, ("OPENCODE_SESSION_ID", "ses_1")]),
            "claude-sonnet-4-5",
        );
        assert_eq!(model(&[data, ("OPENCODE_SESSION_ID", "ses_2")]), None);
    }

    #[test]
    fn grok_in_its_sessions_folder_and_in_its_agent_host() {
        let dir = tempdir().unwrap();
        let home = ("GROK_HOME", path(&dir));
        let summary = |session: &str, json: &str| {
            put(
                &dir.path()
                    .join("sessions/w")
                    .join(session)
                    .join("summary.json"),
                json,
            );
        };
        summary("g-1", r#"{"current_model_id":"grok-4.7","model":"grok-4"}"#);
        summary("g-2", r#"{"model":{"name":"grok-4"}}"#);
        summary("g-3", "{cut");
        summary("g-5", r#"{"model":{"id":null,"name":"grok-4"}}"#);
        put(
            &dir.path()
                .join("agent-host/sessions/g-4/grok-session-model"),
            "grok-5\n",
        );
        is(model(&[home, ("GROK_SESSION_ID", "g-1")]), "grok-4.7");
        is(model(&[home, ("GROK_SESSION_ID", "g-2")]), "grok-4");
        is(model(&[home, ("GROK_SESSION_ID", "g-5")]), "grok-4");
        assert_eq!(model(&[home, ("GROK_SESSION_ID", "g-3")]), None);
        is(model(&[home, ("GROK_SESSION_ID", "g-4")]), "grok-5");
        assert_eq!(model(&[home, ("GROK_SESSION_ID", "../w/g-1")]), None);
    }

    #[test]
    fn a_harness_with_nothing_to_say_is_followed_by_the_next() {
        let dir = tempdir().unwrap();
        put(&dir.path().join("config.toml"), "model = \"gpt-6\"\n");
        is(
            model(&[
                ("GROK_SESSION_ID", "g-1"),
                ("CLAUDECODE", "1"),
                ("CODEX_THREAD_ID", "t-1"),
                ("CODEX_HOME", path(&dir)),
            ]),
            "gpt-6",
        );
    }

    #[test]
    fn kimi_by_the_model_its_default_alias_names_only_under_its_process() {
        let dir = tempdir().unwrap();
        let env = [
            ("TERM", "dumb"),
            ("NO_COLOR", "1"),
            ("KIMI_CODE_HOME", path(&dir)),
        ];
        let at = |toml: &str| {
            put(&dir.path().join("config.toml"), toml);
            model_under("kimi-code", &env, Path::new("/work"))
        };
        is(
            at(
                "default_model = \"k/k3-256k\"\n[models.\"k/k3\"]\nmodel = \"k3\"\n\n[models.\"k/k3-256k\"]\nprovider = \"kimi\"\nmodel = \"k3-256k\"\n",
            ),
            "k3-256k",
        );
        assert_eq!(model(&env), None);
        is(
            at("default_model = \"work\"\n[models.work]\nmodel = \"kimi-k2.5\"\n"),
            "kimi-k2.5",
        );
        is(
            at("default_model = 'work' # mine\n[ models . 'work' ] # x\nmodel = 'kimi-k2.6'\n"),
            "kimi-k2.6",
        );
        assert_eq!(
            at("default_model = \"k/k3\"\n[models.\"k/k3-256k\"]\nmodel = \"k3-256k\"\n"),
            None
        );
        assert_eq!(
            at("default_model = \"work\"\n[models.work]\n[models.other]\nmodel = \"x\"\n"),
            None
        );
    }

    #[test]
    fn antigravity_by_its_settings_as_an_id_only_under_its_process() {
        let dir = tempdir().unwrap();
        let env = [
            ("ANTIGRAVITY_AGENT", "1"),
            ("ANTIGRAVITY_CONVERSATION_ID", "c-1"),
            ("ANTIGRAVITY_APP_DATA_DIR", path(&dir)),
        ];
        let at = |process: &str, json: &str| {
            put(&dir.path().join("settings.json"), json);
            model_under(process, &env, Path::new("/work"))
        };
        let high = r#"{"model":"Gemini 3.8 Flash (High)"}"#;
        is(at("agy", high), "gemini-3.8-flash-high");
        assert_eq!(at("claude", high), None);
        assert_eq!(at("agy", r#"{"model":"auto"}"#), None);
        assert_eq!(at("agy", r#"{"model":"None"}"#), None);
        assert_eq!(at("agy", "{}"), None);
    }

    #[test]
    fn minimax_by_the_default_its_config_names_only_under_its_process() {
        let home = tempdir().unwrap();
        let env = [("HOME", path(&home))];
        let at = |yaml: &str| {
            put(&home.path().join(".minimax/config.yaml"), yaml);
            model_under("mcode", &env, Path::new("/work"))
        };
        is(
            at("defaultModel: minimax/MiniMax-M4\ndefaultModelContextWindow: 400000\n"),
            "MiniMax-M4",
        );
        assert_eq!(model(&env), None);
        is(
            at("defaultModel: \"minimax/MiniMax-M4#high\" # mine\n"),
            "MiniMax-M4#high",
        );
        assert_eq!(
            at("providers:\n  minimax:\n    defaultModel: other/thing\n"),
            None
        );
        put(
            &home.path().join("moved/config.yaml"),
            "defaultModel: MiniMax-M5\n",
        );
        let moved = home.path().join("moved");
        is(
            model_under(
                "mcode",
                &[env[0], ("MINIMAX_DATA_DIR", moved.to_str().unwrap())],
                Path::new("/work"),
            ),
            "MiniMax-M5",
        );
    }

    #[test]
    fn mimo_by_its_session_or_by_the_newest_one_around_this_folder() {
        let dir = tempdir().unwrap();
        db(
            &dir.path().join("mimocode/mimocode.db"),
            r#"CREATE TABLE session (id TEXT, directory TEXT);
            CREATE TABLE message (session_id TEXT, time_created INTEGER, data TEXT);
            INSERT INTO session VALUES ('here', '/work/repo'), ('other', '/work/other'), ('prefix', '/work/repo-2');
            INSERT INTO message VALUES
                ('here', 1, '{"role":"user","model":{"modelID":"mimo-old"}}'),
                ('here', 2, '{"role":"assistant","modelID":"mimo-v2.6-pro"}'),
                ('here', 3, '{"role":"user"}'),
                ('other', 4, '{"modelID":"other-model"}'),
                ('prefix', 5, '{"model":{"modelID":"prefix-model"}}')"#,
        );
        let env = [("MIMOCODE", "1"), ("XDG_DATA_HOME", path(&dir))];
        let within = |cwd: &str| model_under("zsh", &env, Path::new(cwd));
        is(within("/work/repo/src"), "mimo-v2.6-pro");
        assert_eq!(within("/work/none"), None);
        is(
            model(&[env[0], env[1], ("MIMOCODE_SESSION_ID", "prefix")]),
            "prefix-model",
        );
    }

    #[test]
    fn pi_by_its_session_or_by_the_newest_one_at_or_above_this_folder() {
        let agent = tempdir().unwrap();
        let work = tempdir().unwrap();
        let inside = work.path().join("src");
        create_dir_all(&inside).unwrap();
        let folder = agent
            .path()
            .join("sessions")
            .join(pi_folder(&real_dir(work.path())));
        let older = folder.join("2026-10-18_pi-b.jsonl");
        put(
            &older,
            r#"{"type":"message","message":{"role":"assistant","model":"claude-haiku-5-5"}}"#,
        );
        std::fs::File::options()
            .write(true)
            .open(&older)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1))
            .unwrap();
        put(
            &folder.join("2026-10-19_pi-a.jsonl"),
            concat!(
                r#"{"type":"message","message":{"role":"assistant","model":"claude-sonnet-5-5"}}"#,
                "\n",
                r#"{"type":"model_change","modelId":"gpt-6"}"#,
                "\n",
                r#"{"type":"message","message":{"role":"user","model":"no"}}"#,
                "\n"
            ),
        );
        let env = [
            ("PI_CODING_AGENT", "true"),
            ("PI_CODING_AGENT_DIR", path(&agent)),
        ];
        let named = |session: &str| {
            model_under(
                "zsh",
                &[env[0], env[1], ("KIWI_PI_SESSION", session)],
                Path::new("/elsewhere"),
            )
        };
        is(named("pi-b"), "claude-haiku-5-5");
        is(named("pi-a"), "gpt-6");
        assert_eq!(named("../../x"), None);
        is(model_under("zsh", &env, &inside), "gpt-6");
        assert_eq!(model_under("zsh", &env, Path::new("/elsewhere")), None);
    }

    #[test]
    fn pi_takes_its_session_from_this_folder_before_any_copy() {
        let agent = tempdir().unwrap();
        let works: Vec<TempDir> = (0..8).map(|_| tempdir().unwrap()).collect();
        let name = |work: &TempDir| pi_folder(&real_dir(work.path()));
        works.iter().for_each(|work| {
            let row = json!({ "type": "model_change", "modelId": name(work) });
            let file = agent.path().join("sessions").join(name(work));
            put(&file.join("2026_pi-a.jsonl"), &row.to_string());
        });
        let env = [
            ("PI_CODING_AGENT", "true"),
            ("PI_CODING_AGENT_DIR", path(&agent)),
            ("KIWI_PI_SESSION", "pi-a"),
        ];
        works
            .iter()
            .for_each(|work| is(model_under("zsh", &env, work.path()), &name(work)));
    }

    #[test]
    fn no_harness_says_nothing() {
        assert_eq!(model(&[]), None);
    }
}
