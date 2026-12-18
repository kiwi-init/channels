//! The seat's side of a permission prompt (src/hooks/permission.ts): the ask to its human,
//! the answer the channel gives, and the closing line once it's settled elsewhere.

use super::send::{Post, SendError};
use super::state::Session;
use crate::store::Store;
use kiwi_core::permission::{
    PERMISSION_CHOICES, PermissionAnswer, PermissionSettled, permission_answer,
};
use kiwi_core::send::{SendOptions, payload};
use kiwi_core::serde_util::OMap;
use kiwi_core::wire::Message;
use serde_json::Value;

/// The ask a permission prompt sends: its seq, and the id the answers name.
pub struct Asked {
    pub seq: i64,
    pub id: String,
}

/// TS CLOSING: the line under an ask that was settled without the app's answer.
pub fn closing(settled: PermissionSettled) -> &'static str {
    match settled {
        PermissionSettled::Terminal => "Answered in the terminal.",
        PermissionSettled::Timeout => "No answer from the app in time: answer it in the terminal.",
        PermissionSettled::Ended => "The session ended before an answer.",
    }
}

impl Session {
    /// messaging.ts escalate, for a permission prompt: a blocking ask to the seat's human
    /// (and the owner), with Allow once / Deny and what the tool would do.
    pub async fn ask_permission(
        &mut self,
        store: &Store,
        body: &str,
        shown: Value,
        id: &str,
    ) -> Result<Asked, SendError> {
        let state = self.state(store, crate::store::now_ms()).await?.state;
        let me = self.me().to_string();
        let to = kiwi_core::state::people::escalation_targets(&state.members, &me);
        if to.is_empty() {
            return Err(SendError::Rejected(
                "there's no person in this channel to escalate to".into(),
            ));
        }
        let opts = SendOptions {
            to: Some(to),
            kind: Some("blocking".into()),
            esc: true,
            choices: Some(PERMISSION_CHOICES.iter().map(|c| c.to_string()).collect()),
            id: Some(id.to_string()),
            permission: Some(shown),
            ..SendOptions::default()
        };
        let p =
            payload(&me, body, &opts, id, crate::store::now_ms()).map_err(SendError::Rejected)?;
        let seq = self.send(store, p, &Post::default()).await?;
        self.confirm(store, seq).await?;
        Ok(Asked {
            seq,
            id: id.to_string(),
        })
    }

    /// permission.ts whenFolded/judged: what the channel's answers to the ask decide, if
    /// anything yet.
    pub async fn permission_decided(
        &mut self,
        store: &Store,
        asked: &Asked,
    ) -> Option<(PermissionAnswer, String)> {
        let view = self.state(store, crate::store::now_ms()).await.ok()?;
        let me = self.me().to_string();
        let mut by_seq: OMap<i64, Message> = OMap::default();
        for m in view.messages {
            by_seq.0.insert(m.seq, m);
        }
        let ask = by_seq
            .0
            .values()
            .find(|m| m.id == asked.id && m.from == me)?;
        by_seq
            .0
            .values()
            .filter(|m| {
                m.seq > asked.seq && m.re.as_ref().is_some_and(|re| re.contains(&asked.seq))
            })
            .find_map(|reply| {
                permission_answer(ask, reply, &view.state, &by_seq).map(|a| (a, reply.from.clone()))
            })
    }

    /// The closing line under an ask settled elsewhere (messaging.ts reply with `settled`).
    pub async fn close_permission(
        &mut self,
        store: &Store,
        asked: &Asked,
        settled: PermissionSettled,
    ) -> Result<i64, SendError> {
        let view = self.state(store, crate::store::now_ms()).await?;
        let me = self.me().to_string();
        let to = view
            .messages
            .iter()
            .find(|m| m.seq == asked.seq)
            .and_then(|m| m.to.clone());
        let opts = SendOptions {
            to,
            kind: Some("msg".into()),
            re: Some(vec![asked.seq]),
            side: true,
            settled: Some(serde_json::to_value(settled).unwrap_or(Value::Null)),
            ..SendOptions::default()
        };
        let id = super::send::uuid();
        let p = payload(&me, closing(settled), &opts, &id, crate::store::now_ms())
            .map_err(SendError::Rejected)?;
        self.send(store, p, &Post::default()).await
    }
}
