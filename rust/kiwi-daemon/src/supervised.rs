//! The daemon's [`Harness`] on top of kiwi-harness's `Supervisor`: an agent's harness
//! starts when it has work, parks when idle, resumes its session, and the session id is
//! kept in the store so a restart resumes it too.

use crate::agent::{Harness, WakeAsk};
use crate::store::Store;
use kiwi_harness::supervisor::{Knobs, Launch, SupEvent, Supervisor};
use kiwi_harness::{AgentEvent, HarnessKind, SessionSpec};
use std::collections::HashSet;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use tokio::sync::{Notify, mpsc};

pub struct Supervised {
    sup: Supervisor,
    added: Mutex<HashSet<String>>,
    active: Arc<Mutex<HashSet<String>>>,
    ended: Arc<Notify>,
    home: PathBuf,
    runners: crate::runner_live::Runners,
}

/// `<channel>/<agent>`, the supervisor's name for an agent.
pub fn agent_id(channel: &str, agent: &str) -> String {
    format!("{channel}/{agent}")
}

fn split(id: &str) -> Option<(&str, &str)> {
    id.split_once('/')
}

/// What the harness is told when an agent wakes.
pub fn nudge(ask: &WakeAsk) -> String {
    if ask.unread == 0 {
        return ask.why.clone();
    }
    if ask.headless {
        let cmd = if ask.lead {
            "kiwi listen --now"
        } else {
            "kiwi listen --now --for-me"
        };
        return if ask.unread == 1 {
            format!("A message waits for you: read with `{cmd}`.")
        } else {
            format!("{} messages wait for you: read with `{cmd}`.", ask.unread)
        };
    }
    match ask.unread {
        1 => format!(
            "{}: 1 new message in {}. Read it with `kiwi listen`.",
            ask.why, ask.channel
        ),
        n => format!(
            "{}: {n} new messages in {}. Read them with `kiwi listen`.",
            ask.why, ask.channel
        ),
    }
}

fn ensure_kiwi_shim(home: &std::path::Path) -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let dir = home.join("agents").join("bin");
    std::fs::create_dir_all(&dir).ok()?;
    let exe_str = exe.to_string_lossy();
    let sh_path = dir.join("kiwi");
    let quoted = kiwi_core::claude_hooks::shell_quote(&exe_str);
    let sh = format!("#!/bin/sh\nexec {quoted} \"$@\"\n");
    let _ = std::fs::write(&sh_path, sh);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&sh_path, std::fs::Permissions::from_mode(0o755));
    }
    #[cfg(windows)]
    {
        let cmd_path = dir.join("kiwi.cmd");
        let escaped = exe_str.replace('"', "\"\"");
        let cmd = format!("@echo off\r\n\"{escaped}\" %*\r\n");
        let _ = std::fs::write(&cmd_path, cmd);
    }
    Some(dir.to_string_lossy().into_owned())
}

fn append_agent_log(home: &std::path::Path, agent: &str, line: &str) {
    use std::io::Write;
    let dir = home.join("agents").join("logs");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join(format!("{agent}.log"));
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = writeln!(f, "{} kiwi run: {line}", crate::store::now_ms());
    }
}

fn sync_runner_session(home: &std::path::Path, channel: &str, agent: &str, session: Option<&str>) {
    let path = home.join("agents").join("runners.json");
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return;
    };
    let Ok(mut list) = serde_json::from_str::<Vec<serde_json::Value>>(&raw) else {
        return;
    };
    let mut changed = false;
    for entry in &mut list {
        let Some(obj) = entry.as_object_mut() else {
            continue;
        };
        if obj.get("alias").and_then(|v| v.as_str()) == Some(channel)
            && obj.get("as").and_then(|v| v.as_str()) == Some(agent)
        {
            match session {
                Some(s) => {
                    if obj.get("session").and_then(|v| v.as_str()) != Some(s) {
                        obj.insert("session".into(), serde_json::json!(s));
                        changed = true;
                    }
                }
                None => {
                    if obj.remove("session").is_some() {
                        changed = true;
                    }
                }
            }
        }
    }
    if changed {
        if let Ok(text) = serde_json::to_string_pretty(&list) {
            let _ = crate::paths::write_private(&path, format!("{text}\n").as_bytes());
        }
    }
}

impl Supervised {
    pub fn start(home: PathBuf, store: Store, runners: crate::runner_live::Runners) -> Supervised {
        let (sup, events) = Supervisor::start(Knobs::default());
        let active = Arc::new(Mutex::new(HashSet::new()));
        let ended = Arc::new(Notify::new());
        tokio::spawn(keep_sessions(
            home.clone(),
            store,
            events,
            active.clone(),
            ended.clone(),
            runners.clone(),
        ));
        Supervised {
            sup,
            added: Mutex::new(HashSet::new()),
            active,
            ended,
            home,
            runners,
        }
    }

    fn spec(&self, ask: &WakeAsk, kind: HarnessKind) -> Result<SessionSpec, String> {
        let daemon_path = std::env::var("PATH").unwrap_or_default();
        let mut search = Vec::new();
        if let Some(p) = ask.path.as_deref().filter(|p| !p.is_empty()) {
            search.push(p);
        }
        if !daemon_path.is_empty() {
            search.push(daemon_path.as_str());
        }
        let bin = kind
            .which(&search)
            .ok_or_else(|| format!("{} isn't installed on this computer", kind.label()))?;
        let mut spec = SessionSpec::new(kind, bin, &ask.dir, ask.brief.clone().unwrap_or_default());
        spec.model = ask
            .model
            .clone()
            .filter(|m| !m.is_empty() && m != "default");
        spec.effort = ask.effort.clone().filter(|e| !e.is_empty());
        let home = self.home.to_string_lossy().into_owned();
        let shim = ensure_kiwi_shim(&self.home);
        let mut parent: Vec<(String, String)> = std::env::vars().collect();
        if let Some(p) = ask.path.as_deref().filter(|p| !p.is_empty()) {
            let sep = if cfg!(windows) { ";" } else { ":" };
            let merged = if daemon_path.is_empty() {
                p.to_string()
            } else {
                format!("{p}{sep}{daemon_path}")
            };
            parent.retain(|(k, _)| !k.eq_ignore_ascii_case("PATH"));
            parent.push(("PATH".into(), merged));
        }
        let mut seat: Vec<(&str, &str)> = vec![
            ("CHANNELS_HOME", home.as_str()),
            ("KIWI_HOME", home.as_str()),
            ("CHANNELS_CHANNEL", ask.channel.as_str()),
            ("KIWI_CHANNEL", ask.channel.as_str()),
            ("CHANNELS_AS", ask.agent.as_str()),
            ("KIWI_AS", ask.agent.as_str()),
        ];
        if let Some(tok) = ask.token.as_deref().filter(|t| !t.is_empty()) {
            seat.push(("KIWI_SEAT_TOKEN", tok));
            seat.push(("CHANNELS_SEAT_TOKEN", tok));
        }
        if ask.headless {
            seat.push(("KIWI_HEADLESS", "1"));
        }
        if let Some(r) = ask.relay.as_deref().filter(|r| !r.is_empty()) {
            seat.push(("KIWI_RELAY", r));
        }
        for (k, v) in &ask.extra_env {
            seat.push((k.as_str(), v.as_str()));
        }
        spec.env = kiwi_harness::env::agent_env(parent, &seat, shim.as_deref());
        Ok(spec)
    }
}

impl Harness for Supervised {
    fn wake(&self, ask: WakeAsk) -> Result<(), String> {
        if ask.harness == "none" {
            return Ok(());
        }
        let kind = HarnessKind::from_str(&ask.harness)?;
        let id = agent_id(&ask.channel, &ask.agent);
        let first = !self.added.lock().unwrap().contains(&id);
        if !first && ask.headless && ask.unread > 0 && ask.why == "unread messages" {
            // runner.ts nudge: a running headless agent is nudged only for what it wants
            // now, read from its seat (a lead takes everything, others what is for them),
            // so a lead handoff reaches it without a restart.
            let (sup, runners) = (self.sup.clone(), self.runners.clone());
            tokio::spawn(async move {
                let mut ask = ask;
                if let Some((n, lead)) = runners.wanted(&ask.channel, &ask.agent).await {
                    if n == 0 {
                        return;
                    }
                    ask.unread = n;
                    ask.lead = lead;
                }
                runners.delivered(&id, &ask.harness, ask.model.as_deref(), &ask.dir);
                sup.deliver(id, nudge(&ask));
            });
            return Ok(());
        }
        if self.added.lock().unwrap().insert(id.clone()) {
            self.active.lock().unwrap().insert(id.clone());
            match self.spec(&ask, kind) {
                Ok(spec) => self
                    .sup
                    .add(id.clone(), Launch::Headless(spec), ask.session.clone()),
                Err(e) => {
                    self.added.lock().unwrap().remove(&id);
                    self.active.lock().unwrap().remove(&id);
                    return Err(e);
                }
            }
        }
        self.runners
            .delivered(&id, &ask.harness, ask.model.as_deref(), &ask.dir);
        self.sup.deliver(id, nudge(&ask));
        Ok(())
    }

    fn park(&self, channel: &str, agent: &str) {
        let id = agent_id(channel, agent);
        if self.added.lock().unwrap().remove(&id) {
            self.sup.end(id);
        }
    }

    fn is_live(&self, channel: &str, agent: &str) -> bool {
        let id = agent_id(channel, agent);
        self.active.lock().unwrap().contains(&id)
    }

    fn ended_notify(&self) -> Option<Arc<Notify>> {
        Some(self.ended.clone())
    }
}

async fn keep_sessions(
    home: PathBuf,
    store: Store,
    mut events: mpsc::UnboundedReceiver<SupEvent>,
    active: Arc<Mutex<HashSet<String>>>,
    ended: Arc<Notify>,
    runners: crate::runner_live::Runners,
) {
    while let Some(e) = events.recv().await {
        if let SupEvent::Agent { agent, event } = &e {
            runners.event(agent, event);
        }
        if let SupEvent::Ended { agent } = &e {
            runners.forget(agent);
            active.lock().unwrap().remove(agent);
            ended.notify_waiters();
            continue;
        }
        match &e {
            SupEvent::Agent { agent, event } => {
                if let Some((_, name)) = split(agent) {
                    append_agent_log(&home, name, &event.log_line());
                }
            }
            SupEvent::Failed { agent, error } => {
                if let Some((_, name)) = split(agent) {
                    append_agent_log(&home, name, &format!("harness didn't start: {error}"));
                }
            }
            SupEvent::Stuck { agent, stalls } => {
                if let Some((_, name)) = split(agent) {
                    append_agent_log(
                        &home,
                        name,
                        &format!(
                            "hung {stalls} times on the same work; not restarting it until something new comes in"
                        ),
                    );
                }
            }
            _ => {}
        }
        let (id, session) = match &e {
            SupEvent::Agent {
                agent,
                event: AgentEvent::Started { session_id, .. },
            } => (agent, Some(session_id.clone())),
            SupEvent::Parked {
                agent,
                session: Some(s),
            } => (agent, Some(s.clone())),
            SupEvent::SessionDropped { agent, .. } => (agent, None),
            SupEvent::Stuck { agent, stalls } => {
                eprintln!(
                    "daemon: {agent} hung {stalls} times on the same work; it waits for a new message"
                );
                continue;
            }
            SupEvent::Failed { agent, error } => {
                eprintln!("daemon: {agent}'s harness didn't start: {error}");
                continue;
            }
            _ => continue,
        };
        let Some((channel, agent)) = split(id) else {
            continue;
        };
        sync_runner_session(&home, channel, agent, session.as_deref());
        if let Ok(rows) = store.agents() {
            if let Some(mut row) = rows
                .into_iter()
                .find(|r| r.channel == channel && r.agent == agent)
            {
                if row.session != session {
                    row.session = session;
                    let _ = store.put_agent(&row);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(harness: &str, unread: usize) -> WakeAsk {
        WakeAsk {
            channel: "main".into(),
            agent: "wren".into(),
            harness: harness.into(),
            dir: "/tmp".into(),
            session: None,
            brief: None,
            unread,
            why: "unread messages".into(),
            ..Default::default()
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn seat_only_agents_need_no_harness_and_unknown_ones_say_so() {
        let s = Supervised::start(
            "/tmp/h".into(),
            Store::memory().unwrap(),
            Default::default(),
        );
        assert!(s.wake(ask("none", 1)).is_ok());
        assert!(
            s.wake(ask("vim", 1))
                .unwrap_err()
                .contains("isn't a harness")
        );
        assert_eq!(
            nudge(&ask("claude", 2)),
            "unread messages: 2 new messages in main. Read them with `kiwi listen`."
        );
    }
}
