//! Port of packages/core/src/client.ts: only the pure addressing rules (`isForAgent`,
//! `isDirectedAt`). The rest of that file is the relay client, which stays with the caller.

use crate::wire::Message;

/// `isForAgent(m, agent)`: whether a message is addressed to `agent` (directly, or as a
/// broadcast). A message with no `to` is for everyone.
pub fn is_for_agent(m: &Message, agent: &str) -> bool {
    match &m.to {
        None => true,
        Some(to) => to.iter().any(|t| t == agent || t == "*"),
    }
}

/// `isDirectedAt(m, agent)`: addressed to `agent` by name (not a broadcast).
pub fn is_directed_at(m: &Message, agent: &str) -> bool {
    m.to.as_ref()
        .is_some_and(|to| to.iter().any(|t| t == agent))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::test_util::message;
    use serde_json::json;

    #[test]
    fn addressing() {
        let open = message(json!({ "from": "ana" }));
        let all = message(json!({ "from": "ana", "to": ["*"] }));
        let bo = message(json!({ "from": "ana", "to": ["bo"] }));
        let none = message(json!({ "from": "ana", "to": [] }));
        assert!(is_for_agent(&open, "bo") && !is_directed_at(&open, "bo"));
        assert!(is_for_agent(&all, "bo") && !is_directed_at(&all, "bo"));
        assert!(is_for_agent(&bo, "bo") && is_directed_at(&bo, "bo"));
        assert!(!is_for_agent(&bo, "cy") && !is_directed_at(&bo, "cy"));
        assert!(!is_for_agent(&none, "bo") && !is_directed_at(&none, "bo"));
    }
}
