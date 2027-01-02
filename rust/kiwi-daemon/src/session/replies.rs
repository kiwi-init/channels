//! Asks and their answers: messaging.ts `closeAsk` and `awaitReplies` (`kiwi send --wait`,
//! `kiwi ask --close`).

use super::send::{Post, SendError};
use super::state::Session;
use crate::store::Store;
use kiwi_core::ChannelState;
use kiwi_core::wire::Message;
use serde_json::json;
use std::time::Duration;

/// How long `await_replies` waits for more answers after the first.
const MORE_ANSWERS: Duration = Duration::from_millis(600);
/// How often it looks at the relay meanwhile.
const LOOK_EVERY: Duration = Duration::from_millis(500);

/// duty.ts leadsNow.
fn leads_now(state: &ChannelState, name: &str) -> bool {
    state.members.get(name).is_some_and(|m| {
        m.owner
            || state.lead.as_deref() == Some(name)
            || (state.duty.is_none()
                && m.persona
                    .as_ref()
                    .is_some_and(|p| p.role == kiwi_core::state::Role::Lead))
    })
}

impl Session {
    /// messaging.ts closeAsk: close ask `ask` (with `why`), unless it holds a landing that
    /// only a person or the lead may change.
    pub async fn close_ask(
        &mut self,
        store: &Store,
        ask: i64,
        why: Option<&str>,
    ) -> Result<ChannelState, SendError> {
        let view = self.state(store, crate::store::now_ms()).await?;
        let state = view.state;
        let me = self.me().to_string();
        let person = state
            .members
            .get(&me)
            .is_some_and(kiwi_core::state::people::is_person);
        Box::pin(self.ends_by_hand(&state, &format!("closes #{ask}"))).await?;
        let from = kiwi_core::state::tasks::FromWho {
            person,
            lead: leads_now(&state, &me),
        };
        let touched =
            kiwi_core::state::tasks::landing_touched_by_close(&state.tasks, &state.checks, ask);
        if let Some(late) =
            kiwi_core::state::tasks::check_change_refusal(&touched, from, "closes a check on")
        {
            return Err(SendError::Rejected(late));
        }
        let mut ev = json!({ "op": "ask.close", "ask": ask });
        let body = match why {
            Some(w) => {
                ev["why"] = json!(w);
                format!("closed #{ask}: {w}")
            }
            None => format!("closed #{ask}"),
        };
        let at = self
            .event(store, ev, &body, &[], Some(ask), &Post::default())
            .await?;
        self.confirm(store, at).await
    }

    /// messaging.ts awaitReplies: the replies to `seq` after `since` from other members,
    /// signed by the key the roster holds for them, waiting up to `wait` for the first
    /// and 600 ms more for any that follow. They are marked seen.
    pub async fn await_replies(
        &mut self,
        store: &Store,
        seq: i64,
        since: i64,
        wait: Duration,
    ) -> Result<Vec<Message>, SendError> {
        let me = self.me().to_string();
        let end = tokio::time::Instant::now() + wait;
        let mut settle: Option<tokio::time::Instant> = None;
        let mut roster = self
            .members(store, true)
            .await
            .map_err(SendError::Refused)?;
        let mut replies: Vec<Message> = Vec::new();
        loop {
            self.look_again();
            let view = self.state(store, crate::store::now_ms()).await?;
            let fresh: Vec<Message> = view
                .messages
                .iter()
                .filter(|m| {
                    m.seq > since
                        && m.from != me
                        && m.re.as_ref().is_some_and(|r| r.contains(&seq))
                        && !replies.iter().any(|r| r.seq == m.seq)
                })
                .cloned()
                .collect();
            for m in fresh {
                let genuine = |roster: &kiwi_core::state::Roster| {
                    m.sig_ok
                        && m.pk.as_ref().is_some_and(|pk| {
                            roster.iter().any(|r| r.name == m.from && &r.pk == pk)
                        })
                };
                let ok = genuine(&roster) || {
                    roster = self
                        .members(store, true)
                        .await
                        .map_err(SendError::Refused)?;
                    genuine(&roster)
                };
                if ok {
                    replies.push(m);
                    settle.get_or_insert(tokio::time::Instant::now() + MORE_ANSWERS);
                }
            }
            let until = settle.map_or(end, |s| s.min(end));
            let now = tokio::time::Instant::now();
            if now >= until {
                break;
            }
            tokio::time::sleep((until - now).min(LOOK_EVERY)).await;
        }
        let seqs: Vec<i64> = replies.iter().map(|r| r.seq).collect();
        if !seqs.is_empty() {
            let _ = self
                .positions(store)
                .seen_mark(&self.home, &self.alias, &me, &seqs);
        }
        Ok(replies)
    }
}
