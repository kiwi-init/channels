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
use std::sync::Mutex;
use tokio::sync::mpsc;

pub struct Supervised {
    sup: Supervisor,
    added: Mutex<HashSet<String>>,
    home: PathBuf,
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
    match ask.unread {
        0 => ask.why.clone(),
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

impl Supervised {
    /// Start the supervisor, and a task that keeps each agent's session id in the store.
    pub fn start(home: PathBuf, store: Store) -> Supervised {
        let (sup, events) = Supervisor::start(Knobs::default());
        tokio::spawn(keep_sessions(store, events));
        Supervised {
            sup,
            added: Mutex::new(HashSet::new()),
            home,
        }
    }

    fn spec(&self, ask: &WakeAsk, kind: HarnessKind) -> Result<SessionSpec, String> {
        let path = std::env::var("PATH").unwrap_or_default();
        let bin = kind
            .which(&[&path])
            .ok_or_else(|| format!("{} isn't installed on this computer", kind.label()))?;
        let mut spec = SessionSpec::new(kind, bin, &ask.dir, ask.brief.clone().unwrap_or_default());
        let home = self.home.to_string_lossy().into_owned();
        // Both names for one release, so agents on the TypeScript CLI still find their seat.
        let seat = [
            ("CHANNELS_HOME", home.as_str()),
            ("KIWI_HOME", home.as_str()),
            ("CHANNELS_CHANNEL", ask.channel.as_str()),
            ("KIWI_CHANNEL", ask.channel.as_str()),
            ("CHANNELS_AS", ask.agent.as_str()),
            ("KIWI_AS", ask.agent.as_str()),
        ];
        spec.env = kiwi_harness::env::agent_env(std::env::vars(), &seat, None);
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
        if self.added.lock().unwrap().insert(id.clone()) {
            match self.spec(&ask, kind) {
                Ok(spec) => self
                    .sup
                    .add(id.clone(), Launch::Headless(spec), ask.session.clone()),
                Err(e) => {
                    self.added.lock().unwrap().remove(&id);
                    return Err(e);
                }
            }
        }
        self.sup.deliver(id, nudge(&ask));
        Ok(())
    }

    fn park(&self, channel: &str, agent: &str) {
        let id = agent_id(channel, agent);
        if self.added.lock().unwrap().remove(&id) {
            self.sup.end(id);
        }
    }
}

async fn keep_sessions(store: Store, mut events: mpsc::UnboundedReceiver<SupEvent>) {
    while let Some(e) = events.recv().await {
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
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn seat_only_agents_need_no_harness_and_unknown_ones_say_so() {
        let s = Supervised::start("/tmp/h".into(), Store::memory().unwrap());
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
