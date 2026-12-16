//! The lead writes of src/agent/tasks.ts: approve or withdraw a standby lead
//! (`standbyLead`), and hand the lead on (`handLead`).

use super::send::{Post, SendError};
use super::state::Session;
use crate::store::Store;
use kiwi_core::duty::{hand_event, standby_event, standby_refusal};
use kiwi_core::state::ChannelState;
use kiwi_core::state::lead::sender_checkpoint_refusal;

impl Session {
    /// tasks.ts standbyLead: `name` may (or, `on` false, may no longer) take the lead when
    /// the lead on duty is away. Returns the state once it is folded.
    pub async fn standby_lead(
        &mut self,
        store: &Store,
        name: &str,
        on: bool,
    ) -> Result<ChannelState, SendError> {
        let view = self.state(store, crate::store::now_ms()).await?;
        if let Some(why) = standby_refusal(&view.state, self.me()) {
            return Err(SendError::Rejected(why));
        }
        let (ev, body) = standby_event(name, on);
        let seq = self
            .event(store, ev, &body, &[], None, &Post::default())
            .await?;
        self.confirm(store, seq).await
    }

    /// tasks.ts handLead: hand the lead to `to`. The lead on duty hands over with a
    /// checkpoint when tasks or asks are open. Returns the state once folded, and the seq.
    pub async fn hand_lead(
        &mut self,
        store: &Store,
        to: &str,
        checkpoint: Option<&str>,
    ) -> Result<(ChannelState, i64), SendError> {
        let view = self.state(store, crate::store::now_ms()).await?;
        let text = checkpoint.map(str::trim);
        if view.state.lead.as_deref() == Some(self.me())
            && let Some(owed) = sender_checkpoint_refusal(text, &view.state)
        {
            return Err(SendError::Rejected(owed));
        }
        let (ev, body) = hand_event(&view.state, to, text);
        let seq = self
            .event(store, ev, &body, &[], None, &Post::default())
            .await?;
        Ok((self.confirm(store, seq).await?, seq))
    }
}
