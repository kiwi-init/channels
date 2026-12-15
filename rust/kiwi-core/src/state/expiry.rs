//! Port of packages/core/src/state/expiry.ts.

use crate::permission::permission_of;
use crate::state::leases::LEASE_WAIT_MS;
use crate::state::types::ChannelState;

/// The next moment the fold changes by time alone: an ask's permission running out, a
/// fact expiring, a lease ending or a wait in line giving up. Reads `openAsks`, `facts`
/// and `leases`.
pub fn next_expiry(state: &ChannelState, now: i64) -> Option<i64> {
    let mut next: Option<i64> = None;
    let mut at = |t: i64| {
        if t > now && next.is_none_or(|n| t < n) {
            next = Some(t);
        }
    };
    for m in &state.open_asks {
        if let Some(p) = permission_of(m) {
            at(p.expires_at + 1);
        }
    }
    for f in state.facts.values() {
        if let Some(e) = f.expires {
            at(e);
        }
    }
    for l in state.leases.values() {
        if l.holder.as_deref().is_some_and(|h| !h.is_empty()) {
            at(l.until);
        }
        for q in &l.queue {
            at(q.joined + LEASE_WAIT_MS);
        }
    }
    next
}
