//! Port of packages/core/src/state/tracked.ts.
//!
//! A map that remembers which keys the fold read or wrote, so the next snapshot copies
//! only what changed (`mirrored`) and the fold can tell what it changed without saying so
//! (`unrecorded`).

use std::borrow::Cow;
use std::hash::Hash;

use serde::Serialize;

use crate::serde_util::{OMap, OSet};
use crate::state::same::{quiet_entries, same_opt};

#[derive(Clone, Debug)]
pub struct TrackedMap<K: Hash + Eq + Clone, V> {
    map: OMap<K, V>,
    pub touched: OSet<K>,
    pub removed: OSet<K>,
    pub all: bool,
}

impl<K: Hash + Eq + Clone, V> Default for TrackedMap<K, V> {
    fn default() -> Self {
        TrackedMap {
            map: OMap::new(),
            touched: OSet::default(),
            removed: OSet::default(),
            all: false,
        }
    }
}

impl<K: Hash + Eq + Clone, V> From<OMap<K, V>> for TrackedMap<K, V> {
    /// `new TrackedMap(entries)`: the entries it starts with count as untouched.
    fn from(map: OMap<K, V>) -> Self {
        TrackedMap {
            map,
            ..Default::default()
        }
    }
}

impl<K: Hash + Eq + Clone, V> TrackedMap<K, V> {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&mut self, key: &K) -> Option<&V> {
        self.touched.insert(key.clone());
        self.map.get(key)
    }

    /// `get` for a value the caller then changes in place, as JavaScript does with the
    /// object `get` returns.
    pub fn get_mut(&mut self, key: &K) -> Option<&mut V> {
        self.touched.insert(key.clone());
        self.map.get_mut(key)
    }

    pub fn set(&mut self, key: K, value: V) -> &mut Self {
        self.touched.insert(key.clone());
        self.map.insert(key, value);
        self
    }

    pub fn delete(&mut self, key: &K) -> bool {
        self.touched.insert(key.clone());
        self.removed.insert(key.clone());
        self.map.delete(key).is_some()
    }

    pub fn clear(&mut self) {
        self.all = true;
        self.map.clear();
    }

    pub fn values(&mut self) -> impl Iterator<Item = &V> {
        self.all = true;
        self.map.values()
    }

    pub fn values_mut(&mut self) -> impl Iterator<Item = &mut V> {
        self.all = true;
        self.map.values_mut()
    }

    pub fn entries(&mut self) -> impl Iterator<Item = (&K, &V)> {
        self.all = true;
        self.map.iter()
    }

    /// `forEach` and `for (const [k, v] of map)`.
    pub fn iter(&mut self) -> impl Iterator<Item = (&K, &V)> {
        self.entries()
    }

    /// `has`, `size` and `keys` aren't tracked, as in TypeScript.
    pub fn has(&self, key: &K) -> bool {
        self.map.contains_key(key)
    }

    pub fn size(&self) -> usize {
        self.map.len()
    }

    pub fn keys(&self) -> impl Iterator<Item = &K> {
        self.map.keys()
    }

    pub fn peek(&self, key: &K) -> Option<&V> {
        self.map.get(key)
    }

    /// A value changed in place without a record, as JavaScript can through an object read
    /// before the map was tracked; `unrecorded` finds such changes.
    pub fn peek_mut(&mut self, key: &K) -> Option<&mut V> {
        self.map.get_mut(key)
    }

    pub fn rest(&mut self) {
        self.touched.clear();
        self.removed.clear();
        self.all = false;
    }

    /// The map underneath, read without a record (`quietValues`, `quietEntries`).
    pub fn untracked(&self) -> &OMap<K, V> {
        &self.map
    }
}

/// The snapshot of `draft` that shares `prev` where nothing changed: `prev` itself when no
/// touched key differs, otherwise a copy of `prev` with the changed keys updated (a key
/// deleted and set again moves to the end, as in a JavaScript `Map`).
pub fn mirrored<'a, K, V>(
    draft: &TrackedMap<K, V>,
    prev: Option<&'a OMap<K, V>>,
) -> Cow<'a, OMap<K, V>>
where
    K: Hash + Eq + Clone,
    V: Clone + Serialize,
{
    let prev = match prev {
        Some(p) if !draft.all => p,
        _ => {
            return Cow::Owned(
                quiet_entries(draft)
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            );
        }
    };
    let changed: Vec<&K> = draft
        .touched
        .iter()
        .filter(|k| {
            draft.removed.contains(*k)
                || draft.has(k) != prev.contains_key(*k)
                || !same_opt(draft.peek(k), prev.get(*k))
        })
        .collect();
    if changed.is_empty() {
        return Cow::Borrowed(prev);
    }
    let mut out = prev.clone();
    for k in changed {
        let Some(v) = draft.peek(k) else {
            out.delete(k);
            continue;
        };
        if draft.removed.contains(k) {
            out.delete(k);
        }
        out.insert(k.clone(), v.clone());
    }
    Cow::Owned(out)
}

/// Keys whose value differs from `prev` though the fold never touched them: a change made
/// through a value read before the map was tracked.
pub fn unrecorded<K, V>(draft: &TrackedMap<K, V>, prev: &OMap<K, V>) -> Vec<K>
where
    K: Hash + Eq + Clone,
    V: Serialize,
{
    if draft.all {
        return vec![];
    }
    let keys: OSet<&K> = prev.keys().chain(draft.keys()).collect();
    keys.iter()
        .filter(|k| !draft.touched.contains(**k))
        .filter(|k| {
            draft.has(k) != prev.contains_key(**k) || !same_opt(draft.peek(k), prev.get(**k))
        })
        .map(|k| (*k).clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> OMap<i64, String> {
        [(1, "a"), (2, "b"), (3, "c")]
            .into_iter()
            .map(|(k, v)| (k, v.to_owned()))
            .collect()
    }

    #[test]
    fn an_untouched_draft_mirrors_to_its_previous_snapshot() {
        let prev = base();
        let mut d = TrackedMap::from(prev.clone());
        assert_eq!(d.get(&1).map(String::as_str), Some("a"));
        assert!(matches!(mirrored(&d, Some(&prev)), Cow::Borrowed(_)));
        d.set(1, "a".into());
        assert!(matches!(mirrored(&d, Some(&prev)), Cow::Borrowed(_)));
    }

    #[test]
    fn a_change_copies_and_a_reset_key_moves_to_the_end() {
        let prev = base();
        let mut d = TrackedMap::from(prev.clone());
        d.delete(&1);
        d.set(1, "z".into());
        d.set(4, "d".into());
        d.delete(&2);
        let out = mirrored(&d, Some(&prev)).into_owned();
        let got: Vec<(i64, &str)> = out.iter().map(|(k, v)| (*k, v.as_str())).collect();
        assert_eq!(got, [(3, "c"), (1, "z"), (4, "d")]);
        let mut whole = TrackedMap::from(prev.clone());
        let _ = whole.values().count();
        assert!(matches!(mirrored(&whole, Some(&prev)), Cow::Owned(_)));
        assert!(unrecorded(&whole, &prev).is_empty());
    }

    #[test]
    fn unrecorded_finds_quiet_changes() {
        let prev = base();
        let mut changed = prev.clone();
        changed.insert(2, "q".into());
        changed.insert(5, "e".into());
        let mut d = TrackedMap::from(changed);
        d.get(&5);
        assert_eq!(unrecorded(&d, &prev), [2]);
    }
}
