//! Forking a room: port of `forkRoom` in src/agent/messaging.ts.

use super::send::{Post, SendError};
use super::state::Session;
use crate::store::Store;
use serde_json::{Value, json};

impl Session {
    /// messaging.ts forkRoom: create room `id` named `name`, forked from `forked_from`
    /// (`{ room, at }`), announced as "forked #`source`". Returns its seq once folded.
    pub async fn fork_room(
        &mut self,
        store: &Store,
        id: &str,
        name: &str,
        forked_from: Value,
        source: &str,
    ) -> Result<i64, SendError> {
        let ev = json!({ "op": "room.create", "id": id, "name": name, "forkedFrom": forked_from });
        let seq = self
            .event(
                store,
                ev,
                &format!("forked #{source}"),
                &[],
                None,
                &Post::default(),
            )
            .await?;
        self.confirm(store, seq).await?;
        Ok(seq)
    }
}
