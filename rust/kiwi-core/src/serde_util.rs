//! Ordered maps and sets with the JSON shape the TypeScript vectors use: a
//! `Map` is written as its entries (`[[key, value], …]`) in insertion order,
//! a `Set` as an array. Iteration order is insertion order, as in JavaScript.

use std::hash::Hash;
use std::ops::{Deref, DerefMut};

use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Deserializer, Serialize, Serializer, ser::SerializeSeq};

/// A JavaScript `Map`: insertion-ordered, written as entries.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OMap<K: Hash + Eq, V>(pub IndexMap<K, V>);

impl<K: Hash + Eq, V> Default for OMap<K, V> {
    fn default() -> Self {
        OMap(IndexMap::new())
    }
}

impl<K: Hash + Eq, V> OMap<K, V> {
    pub fn new() -> Self {
        Self::default()
    }

    /// `map.delete(k); map.set(k, v)`: moves the key to the end, as a
    /// JavaScript `Map` does only when the key was deleted first.
    pub fn reinsert(&mut self, k: K, v: V) {
        self.0.shift_remove(&k);
        self.0.insert(k, v);
    }

    /// `map.delete(k)`, keeping the order of the rest.
    pub fn delete<Q>(&mut self, k: &Q) -> Option<V>
    where
        Q: ?Sized + Hash + indexmap::Equivalent<K>,
    {
        self.0.shift_remove(k)
    }
}

impl<K: Hash + Eq, V> Deref for OMap<K, V> {
    type Target = IndexMap<K, V>;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl<K: Hash + Eq, V> DerefMut for OMap<K, V> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}

impl<K: Hash + Eq, V> FromIterator<(K, V)> for OMap<K, V> {
    fn from_iter<I: IntoIterator<Item = (K, V)>>(iter: I) -> Self {
        OMap(iter.into_iter().collect())
    }
}

impl<'a, K: Hash + Eq, V> IntoIterator for &'a OMap<K, V> {
    type Item = (&'a K, &'a V);
    type IntoIter = indexmap::map::Iter<'a, K, V>;
    fn into_iter(self) -> Self::IntoIter {
        self.0.iter()
    }
}

impl<K: Hash + Eq, V> IntoIterator for OMap<K, V> {
    type Item = (K, V);
    type IntoIter = indexmap::map::IntoIter<K, V>;
    fn into_iter(self) -> Self::IntoIter {
        self.0.into_iter()
    }
}

impl<K: Hash + Eq + Serialize, V: Serialize> Serialize for OMap<K, V> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut seq = s.serialize_seq(Some(self.0.len()))?;
        for pair in &self.0 {
            seq.serialize_element(&pair)?;
        }
        seq.end()
    }
}

impl<'de, K: Hash + Eq + Deserialize<'de>, V: Deserialize<'de>> Deserialize<'de> for OMap<K, V> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(Vec::<(K, V)>::deserialize(d)?.into_iter().collect())
    }
}

/// A JavaScript `Set`: insertion-ordered, written as an array.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct OSet<T: Hash + Eq>(pub IndexSet<T>);

impl<T: Hash + Eq> Default for OSet<T> {
    fn default() -> Self {
        OSet(IndexSet::new())
    }
}

impl<T: Hash + Eq> Deref for OSet<T> {
    type Target = IndexSet<T>;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl<T: Hash + Eq> DerefMut for OSet<T> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}

impl<T: Hash + Eq> FromIterator<T> for OSet<T> {
    fn from_iter<I: IntoIterator<Item = T>>(iter: I) -> Self {
        OSet(iter.into_iter().collect())
    }
}

/// For `skip_serializing_if` on `Option<bool>` fields that TS writes only when true.
pub fn is_false(b: &bool) -> bool {
    !*b
}
