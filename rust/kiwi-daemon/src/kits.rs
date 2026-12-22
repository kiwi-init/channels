use crate::harness_path::HarnessPath;
use kiwi_core::harness_inventory::{Row, row_json};
use kiwi_core::kits::{
    Kit, Models, Source, claude_kit, kit_from_codex, kit_from_session, source_of,
};
use kiwi_harness::env::SESSION_MARKERS;
use kiwi_harness::process::{Proc, ProcMsg, Sig};
use kiwi_harness::rpc::{Incoming, Rpc};
use kiwi_harness::{HarnessKind, Out, Wire};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::sync::mpsc;

const PROBE_WAIT: Duration = Duration::from_secs(20);
const DROP_WAIT: Duration = Duration::from_secs(2);
const EXIT_WAIT: Duration = Duration::from_secs(1);
const CODEX_FRESH_MS: i64 = 60_000;
const ACP_FRESH_MS: i64 = 24 * 60 * 60_000;
const FAILED_MS: i64 = 10 * 60_000;
const PAGES: usize = 10;

static SCRATCH: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Saved {
    at: i64,
    harness: HarnessKind,
    path: String,
    version: String,
    kit: Option<Kit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last: Option<Kit>,
}

impl Saved {
    fn served(&self) -> Option<&Kit> {
        self.kit.as_ref().or(self.last.as_ref())
    }

    fn fresh(&self, now: i64) -> bool {
        let lasts = match (&self.kit, self.harness.wire()) {
            (None, _) => FAILED_MS,
            (Some(_), Wire::CodexAppServer) => CODEX_FRESH_MS,
            (Some(_), _) => ACP_FRESH_MS,
        };
        now - self.at < lasts
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Probe {
    harness: HarnessKind,
    path: String,
    version: String,
}

#[derive(Default)]
struct Book {
    saved: Option<Vec<Saved>>,
    asking: HashSet<Probe>,
}

#[derive(Clone)]
pub struct Kits {
    file: PathBuf,
    book: Arc<Mutex<Book>>,
}

impl Kits {
    pub fn new(home: &Path) -> Kits {
        Kits {
            file: home.join("agents").join("kits.json"),
            book: Arc::default(),
        }
    }

    pub async fn rows(self, at: HarnessPath) -> Vec<Value> {
        let path = at.joined(None);
        let kits = self.clone();
        let looked = tokio::task::spawn_blocking(move || {
            let dirs: Vec<PathBuf> = at.dirs(None).into_iter().map(PathBuf::from).collect();
            let now = crate::store::now_ms();
            crate::cmds::ops::inventory_in(&dirs)
                .iter()
                .map(|row| {
                    let (models, probe) = kits.models_of(row, now);
                    (models.onto(row_json(row)), probe)
                })
                .collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default();
        let mut rows = Vec::new();
        for (row, probe) in looked {
            rows.push(row);
            if let Some(probe) = probe {
                tokio::spawn(self.clone().ask(probe, path.clone()));
            }
        }
        rows
    }

    async fn ask(self, probe: Probe, path: String) {
        let kit = models_from(probe.harness, &probe.path, &path).await;
        drop(tokio::task::spawn_blocking(move || self.keep(probe, kit)).await);
    }

    fn book(&self) -> MutexGuard<'_, Book> {
        self.book.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn models_of(&self, row: &Row, now: i64) -> (Models, Option<Probe>) {
        let Some(path) = row.path.clone() else {
            return (Models::NotSpawned, None);
        };
        match source_of(row.harness) {
            Source::NotSpawned => return (Models::NotSpawned, None),
            Source::Fixed => return (Models::Known(claude_kit()), None),
            Source::Unknown => return (Models::Unreadable, None),
            Source::Asked => {}
        }
        let Ok(harness) = row.harness.parse::<HarnessKind>() else {
            return (Models::Unreadable, None);
        };
        let version = row.version.clone().unwrap_or_else(|| file_id(&path));
        let probe = Probe {
            harness,
            path,
            version,
        };
        let mut book = self.book();
        let saved = book.saved.get_or_insert_with(|| read_saved(&self.file));
        let mine = saved
            .iter()
            .find(|s| s.harness == harness && s.path == probe.path);
        let settled = mine.is_some_and(|s| s.version == probe.version && s.fresh(now));
        let models = match mine.and_then(Saved::served) {
            Some(kit) => Models::Known(kit.clone()),
            None if settled => Models::Unreadable,
            None => Models::Asking,
        };
        let ask = !settled && book.asking.insert(probe.clone());
        (models, ask.then_some(probe))
    }

    fn keep(&self, probe: Probe, kit: Option<Kit>) {
        let mut book = self.book();
        book.asking.remove(&probe);
        let saved = book.saved.get_or_insert_with(|| read_saved(&self.file));
        let same = |s: &Saved| s.harness == probe.harness && s.path == probe.path;
        let last = match kit {
            Some(_) => None,
            None => saved
                .iter()
                .find(|s| same(s))
                .and_then(|s| s.served().cloned()),
        };
        saved.retain(|s| !same(s));
        saved.push(Saved {
            at: crate::store::now_ms(),
            harness: probe.harness,
            path: probe.path,
            version: probe.version,
            kit,
            last,
        });
        if let Ok(text) = serde_json::to_string_pretty(&*saved) {
            let _ = crate::paths::write_private(&self.file, format!("{text}\n").as_bytes());
        }
    }
}

fn read_saved(file: &Path) -> Vec<Saved> {
    std::fs::read_to_string(file)
        .ok()
        .and_then(|t| serde_json::from_str::<Vec<Value>>(&t).ok())
        .unwrap_or_default()
        .into_iter()
        .filter_map(|v| serde_json::from_value(v).ok())
        .collect()
}

fn file_id(path: &str) -> String {
    match crate::cmds::ops::file_stamp(Path::new(path)) {
        Some((ino, changed, size)) => format!("file:{ino}:{changed}:{size}"),
        None => "file:none".to_owned(),
    }
}

pub(crate) fn probe_env(path: &str) -> Vec<(String, String)> {
    let seat = |k: &str| {
        (k.starts_with("KIWI_") || k.starts_with("CHANNELS_"))
            && !matches!(k, "KIWI_HOME" | "CHANNELS_HOME")
    };
    let mut env: Vec<(String, String)> = std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .filter(|(k, _)| {
            !k.eq_ignore_ascii_case("PATH") && !seat(k) && !SESSION_MARKERS.contains(&k.as_str())
        })
        .collect();
    env.push(("PATH".to_owned(), path.to_owned()));
    kiwi_harness::env::agent_env(env, &[], None)
}

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> std::io::Result<Scratch> {
        let name = format!(
            "kiwi-kit-{}-{}-{}",
            std::process::id(),
            crate::store::now_ms(),
            SCRATCH.fetch_add(1, Ordering::Relaxed)
        );
        let dir = std::env::temp_dir().join(name);
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut make = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            make.mode(0o700);
        }
        make.create(&dir)?;
        Ok(Scratch(dir))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn models_from(harness: HarnessKind, bin: &str, path: &str) -> Option<Kit> {
    let dir = Scratch::new().ok()?;
    let env = probe_env(path);
    match harness.wire() {
        Wire::CodexAppServer => {
            let argv = [bin.to_owned(), "app-server".to_owned()];
            let mut talk = Talk::start(&argv, &dir.0, &env, false)?;
            let kit = tokio::time::timeout(PROBE_WAIT, codex_models(&mut talk)).await;
            talk.end().await;
            kit.ok().flatten()
        }
        Wire::Acp => {
            let argv = kiwi_harness::acp::argv(harness, bin);
            let mut talk = Talk::start(&argv, &dir.0, &env, true)?;
            let kit = acp_models(&mut talk, &dir.0).await;
            talk.end().await;
            kit
        }
        Wire::ClaudeStream | Wire::PiRpc => None,
    }
}

async fn codex_models(talk: &mut Talk) -> Option<Kit> {
    talk.ask("initialize", kiwi_harness::codex::hello()).await?;
    talk.tell("initialized");
    let mut listed: Vec<Value> = Vec::new();
    let mut params = json!({});
    for _ in 0..PAGES {
        let page = talk.ask("model/list", params).await?;
        listed.extend(page["data"].as_array().into_iter().flatten().cloned());
        match page["nextCursor"].as_str() {
            Some(next) => params = json!({ "cursor": next }),
            None => break,
        }
    }
    let config = talk.ask("config/read", json!({})).await;
    kit_from_codex(&listed, &config.unwrap_or_default()["config"])
}

async fn acp_models(talk: &mut Talk, dir: &Path) -> Option<Kit> {
    let open = async {
        let hello = json!({
            "protocolVersion": 1,
            "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false },
        });
        let can = talk.ask("initialize", hello).await?;
        let fresh = json!({ "cwd": dir.to_string_lossy(), "mcpServers": [] });
        let opened = talk.ask("session/new", fresh).await?;
        Some((can, opened))
    };
    let (can, opened) = tokio::time::timeout(PROBE_WAIT, open).await.ok()??;
    let can = &can["agentCapabilities"]["sessionCapabilities"];
    let offers = |what: &str| can.get(what).is_some_and(|v| !v.is_null() && v != false);
    let gone = if offers("delete") {
        Some("session/delete")
    } else if offers("close") {
        Some("session/close")
    } else {
        None
    };
    if let (Some(method), Some(id)) = (gone, opened["sessionId"].as_str()) {
        let forget = talk.ask(method, json!({ "sessionId": id }));
        let _ = tokio::time::timeout(DROP_WAIT, forget).await;
    }
    kit_from_session(&opened)
}

struct Talk {
    proc: Proc,
    said: mpsc::UnboundedReceiver<((), ProcMsg)>,
    rpc: Rpc<()>,
}

impl Talk {
    fn start(argv: &[String], dir: &Path, env: &[(String, String)], jsonrpc: bool) -> Option<Talk> {
        let (tx, said) = mpsc::unbounded_channel();
        let proc = Proc::spawn(argv, dir, env, (), tx).ok()?;
        Some(Talk {
            proc,
            said,
            rpc: Rpc::new(jsonrpc),
        })
    }

    fn write(&self, out: Out) {
        for line in out.writes {
            self.proc.write(line);
        }
    }

    fn tell(&mut self, method: &str) {
        let mut out = Out::default();
        self.rpc.notify(method, None, &mut out);
        self.write(out);
    }

    async fn ask(&mut self, method: &str, params: Value) -> Option<Value> {
        let mut out = Out::default();
        self.rpc.request(method, params, (), &mut out);
        self.write(out);
        loop {
            let ProcMsg::Line(line) = self.said.recv().await?.1 else {
                return None;
            };
            match self.rpc.incoming(&line) {
                Incoming::Reply { result, .. } => return result.ok(),
                Incoming::Request { id, .. } => {
                    let mut out = Out::default();
                    let refused = json!({ "outcome": { "outcome": "cancelled" } });
                    self.rpc.reply(id, refused, &mut out);
                    self.write(out);
                }
                Incoming::Notification { .. } | Incoming::Other => {}
            }
        }
    }

    async fn end(mut self) {
        self.proc.close_input();
        self.proc.signal(Sig::Term);
        let exited = async {
            while let Some((_, msg)) = self.said.recv().await {
                if matches!(msg, ProcMsg::Exited { .. }) {
                    break;
                }
            }
        };
        let _ = tokio::time::timeout(EXIT_WAIT, exited).await;
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    const CODEX: &str = r#"
while read -r line; do
  case "$line" in
    *'"initialize"'*) echo '{"id":1,"result":{}}' ;;
    *'"cursor":"two"'*) echo '{"id":3,"result":{"data":[{"model":"big","displayName":"Big","isDefault":true,"defaultReasoningEffort":"high","supportedReasoningEfforts":[{"reasoningEffort":"high"}]}],"nextCursor":null}}' ;;
    *'"model/list"'*) echo '{"id":2,"result":{"data":[{"model":"small","displayName":"Small","defaultReasoningEffort":"low","supportedReasoningEfforts":[{"reasoningEffort":"low"}]}],"nextCursor":"two"}}' ;;
    *'"config/read"'*) echo '{"id":4,"result":{"config":{"model":"small","model_reasoning_effort":"low"}}}' ;;
  esac
done"#;

    const ACP: &str = r#"
while read -r line; do
  case "$line" in
    *'"initialize"'*) echo '{"jsonrpc":"2.0","id":1,"result":{"agentCapabilities":{"sessionCapabilities":{"delete":{}}}}}' ;;
    *'"session/new"'*) echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s-1","configOptions":[{"category":"model","currentValue":"p/one","options":[{"value":"p/one","name":"One"}]}]}}' ;;
    *'"session/delete"'*) echo "$line" >> "$0.deleted"; echo '{"jsonrpc":"2.0","id":3,"result":{}}' ;;
  esac
done"#;

    struct Desk {
        tmp: tempfile::TempDir,
        kits: Kits,
    }

    impl Desk {
        fn new() -> Desk {
            let tmp = tempfile::tempdir().unwrap();
            std::fs::create_dir(tmp.path().join("bins")).unwrap();
            let kits = Kits::new(&tmp.path().join("home"));
            Desk { tmp, kits }
        }

        fn put(&self, name: &str, body: &str) -> PathBuf {
            let bin = self.tmp.path().join("bins").join(name);
            let script = format!(
                "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.2.3; exit 0; fi\necho run >> \"$0.runs\"\n{body}\n"
            );
            std::fs::write(&bin, script).unwrap();
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            bin
        }

        fn runs(&self, name: &str) -> usize {
            let log = self.tmp.path().join("bins").join(format!("{name}.runs"));
            std::fs::read_to_string(log).map_or(0, |t| t.lines().count())
        }

        async fn row(&self, harness: &str) -> Value {
            let at = HarnessPath {
                daemon: self.tmp.path().join("bins").display().to_string(),
                login: None,
                usual: Vec::new(),
            };
            let rows = self.kits.clone().rows(at).await;
            rows.into_iter().find(|r| r["harness"] == harness).unwrap()
        }

        async fn settled(&self, harness: &str) -> Value {
            for _ in 0..200 {
                let row = self.row(harness).await;
                if row["kitState"] != "asking" {
                    return row;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("{harness} was never answered");
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn codex_is_asked_in_the_background_and_its_whole_list_arrives() {
        let desk = Desk::new();
        desk.put("codex", CODEX);
        let first = desk.row("codex").await;
        assert_eq!(first["kitState"], "asking");
        assert_eq!(first["version"], "1.2.3");
        let row = desk.settled("codex").await;
        assert_eq!(
            row["kit"],
            json!({
                "models": [
                    { "id": "small", "label": "Small", "efforts": ["low"] },
                    { "id": "big", "label": "Big", "efforts": ["high"] },
                ],
                "efforts": [{ "id": "low", "label": "Low" }, { "id": "high", "label": "High" }],
                "model": "small", "effort": "low", "complete": true,
            })
        );
        assert_eq!(desk.runs("codex"), 1);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn an_acp_harness_is_asked_once_and_its_answer_outlives_the_daemon() {
        let mut desk = Desk::new();
        let bin = desk.put("opencode", ACP);
        let row = desk.settled("opencode").await;
        assert_eq!(
            row["kit"]["models"],
            json!([{ "id": "p/one", "label": "One" }])
        );
        let deleted = std::fs::read_to_string(format!("{}.deleted", bin.display())).unwrap();
        assert!(deleted.contains("s-1"), "{deleted}");
        desk.kits = Kits::new(&desk.tmp.path().join("home"));
        assert_eq!(desk.row("opencode").await["kit"], row["kit"]);
        assert_eq!(desk.runs("opencode"), 1);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_harness_that_will_not_say_its_models_is_unreadable_and_not_asked_again_at_once() {
        let desk = Desk::new();
        desk.put("opencode", "exit 1");
        desk.put("pi", "exit 1");
        desk.put("claude", "exit 1");
        let row = desk.settled("opencode").await;
        assert_eq!(row["kitState"], "unreadable");
        assert_eq!(row.get("kit"), None);
        assert_eq!(desk.row("opencode").await["kitState"], "unreadable");
        assert_eq!(desk.runs("opencode"), 1);
        assert_eq!(desk.row("pi").await["kitState"], "unreadable");
        assert_eq!(desk.row("claude").await["kit"]["model"], "opus");
        let missing = desk.row("codex").await;
        assert_eq!((missing.get("kit"), missing.get("kitState")), (None, None));
    }

    #[test]
    fn an_old_answer_is_served_while_it_is_asked_again_and_kept_when_that_fails() {
        let home = tempfile::tempdir().unwrap();
        let kits = Kits::new(home.path());
        let row = |version: &str| Row {
            harness: "opencode",
            path: Some("/bin/opencode".into()),
            version: Some(version.into()),
            wake: None,
            why: None,
        };
        let now = crate::store::now_ms();
        let (models, probe) = kits.models_of(&row("1"), now);
        assert_eq!(models, Models::Asking);
        let probe = probe.unwrap();
        assert_eq!(kits.models_of(&row("1"), now), (Models::Asking, None));
        kits.keep(probe, Some(claude_kit()));
        let known = Models::Known(claude_kit());
        assert_eq!(kits.models_of(&row("1"), now), (known.clone(), None));
        let later = now + ACP_FRESH_MS + 60_000;
        assert!(kits.models_of(&row("1"), later).1.is_some());
        let (models, probe) = kits.models_of(&row("2"), now);
        assert_eq!(models, known);
        kits.keep(probe.unwrap(), None);
        assert_eq!(kits.models_of(&row("2"), now), (known, None));
    }

    const SEAT: [&str; 7] = [
        "KIWI_SEAT_TOKEN",
        "CHANNELS_SEAT_TOKEN",
        "KIWI_AS",
        "CHANNELS_AS",
        "KIWI_CHANNEL",
        "CHANNELS_CHANNEL",
        "CLAUDECODE",
    ];

    #[test]
    fn neither_the_version_check_nor_the_model_probe_sees_the_daemons_seat() {
        const CHILD: &str = "PROBE_ENV_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let me =
                "kits::tests::neither_the_version_check_nor_the_model_probe_sees_the_daemons_seat";
            let ran = std::process::Command::new(std::env::current_exe().unwrap())
                .args([me, "--exact"])
                .env(CHILD, "1")
                .envs(SEAT.map(|k| (k, "dummy")))
                .output()
                .unwrap();
            let said = String::from_utf8_lossy(&ran.stdout);
            assert!(ran.status.success(), "{said}");
            assert!(said.contains("1 passed"), "{said}");
            return;
        }
        assert!(SEAT.iter().all(|k| std::env::var_os(k).is_some()));
        let desk = Desk::new();
        let seen: String = SEAT
            .iter()
            .map(|k| format!("[ -z \"${{{k}+set}}\" ] || echo \"$1 {k}\" >> \"$0.seen\"\n"))
            .collect();
        let bin = desk.tmp.path().join("bins").join("codex");
        let script = format!(
            "#!/bin/sh\necho \"$1\" >> \"$0.phases\"\n{seen}[ \"$1\" != --version ] || {{ echo 1.2.3; exit 0; }}\n{CODEX}\n"
        );
        std::fs::write(&bin, script).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(desk.settled("codex"));
        let phases = std::fs::read_to_string(format!("{}.phases", bin.display())).unwrap();
        assert_eq!(phases, "--version\napp-server\n");
        let seen = std::fs::read_to_string(format!("{}.seen", bin.display())).unwrap_or_default();
        assert_eq!(seen, "");
    }

    #[test]
    fn a_probe_never_runs_as_the_seat_the_daemon_was_started_from() {
        let env = probe_env("/only/here");
        let paths: Vec<_> = env.iter().filter(|(k, _)| k == "PATH").collect();
        assert_eq!(paths, [&("PATH".to_owned(), "/only/here".to_owned())]);
        for (k, _) in &env {
            assert!(!SESSION_MARKERS.contains(&k.as_str()), "{k}");
            assert!(!k.starts_with("KIWI_") || k == "KIWI_HOME", "{k}");
        }
    }
}
