//! Port of packages/core/src/handles.ts: the word lists and the picks that make a handle.
//!
//! `seeded_pick` is pure (the same seed, the same picks). The random default lives in the
//! daemon, since this crate has no randomness: callers pass the `pick` they want.
//! `name_key` is `js::lower` only: NFKC is not applied yet (no normalization crate in this crate).

use crate::js;
use crate::membership::RESERVED_NAMES;

/// ANIMALS in handles.ts.
pub const ANIMALS: [&str; 60] = [
    "otter", "heron", "lynx", "badger", "falcon", "panda", "koala", "gecko", "bison", "crane",
    "dolphin", "ferret", "gazelle", "hedgehog", "ibis", "jaguar", "kestrel", "lemur", "marten",
    "narwhal", "ocelot", "puffin", "quokka", "raven", "stoat", "tapir", "urchin", "vole", "walrus",
    "yak", "zebra", "alpaca", "beaver", "capybara", "dingo", "egret", "finch", "gibbon", "hare",
    "impala", "jackal", "puma", "llama", "manatee", "newt", "owl", "pelican", "robin", "salmon",
    "tortoise", "wombat", "wren", "fox", "moose", "mole", "orca", "swan", "toucan", "squid",
    "marmot",
];

/// ADJECTIVES in handles.ts.
pub const ADJECTIVES: [&str; 60] = [
    "gentle", "brave", "bright", "calm", "clever", "cosy", "curious", "eager", "fair", "fond",
    "friendly", "glad", "graceful", "happy", "honest", "humble", "jolly", "keen", "kind", "lively",
    "loyal", "lucky", "merry", "mellow", "mighty", "nimble", "noble", "patient", "plucky",
    "polite", "proud", "quick", "quiet", "radiant", "sincere", "smart", "snug", "spry", "steady",
    "sunny", "swift", "tidy", "trusty", "upbeat", "warm", "wise", "witty", "zesty", "bold",
    "cheery", "daring", "earnest", "festive", "gallant", "hearty", "jovial", "lucid", "serene",
    "sparkly", "tender",
];

/// `nameKey`: how names compare. TS also applies NFKC first; not ported yet (see the module note).
pub fn name_key(n: &str) -> String {
    js::lower(n)
}

/// `seededPick(seed)`: a pick function over `0..n`, the same for the same seed (FNV-1a over the
/// code points, then a mulberry32-style step per pick). Returns the next pick each time it is called.
pub fn seeded_pick(seed: &str) -> impl FnMut(usize) -> usize {
    let mut h: u32 = 0x811c_9dc5;
    for ch in seed.chars() {
        h = (h ^ ch as u32).wrapping_mul(0x0100_0193);
    }
    move |n: usize| {
        h = h.wrapping_add(0x6d2b_79f5);
        let mut t = h;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        ((t ^ (t >> 14)) as usize) % n
    }
}

/// `randomHandle(pick)`: an adjective, then an animal, joined with a dash.
fn random_handle(pick: &mut dyn FnMut(usize) -> usize) -> String {
    let adjective = ADJECTIVES[pick(ADJECTIVES.len())];
    let animal = ANIMALS[pick(ANIMALS.len())];
    format!("{adjective}-{animal}")
}

/// `freeAgentName(base, members)`: `base` if nobody holds it, else `base-2`, `base-3`, and so on,
/// with the base cut so the whole name stays at most 32 characters.
pub fn free_agent_name<S: AsRef<str>>(base: &str, taken: &[S]) -> String {
    let taken: Vec<String> = taken.iter().map(|s| name_key(s.as_ref())).collect();
    if !taken.contains(&name_key(base)) && !is_reserved(base) {
        return base.to_string();
    }
    let mut n = 2;
    loop {
        let named = format!("{}-{n}", js::slice_to(base, 31 - n.to_string().len()));
        if !taken.contains(&name_key(&named)) {
            return named;
        }
        n += 1;
    }
}

fn is_reserved(name: &str) -> bool {
    RESERVED_NAMES.contains(&name_key(name).as_str())
}

/// `freeHandle(members, pick)`: a handle nobody in `members` holds (compared without case), and
/// is not reserved. Tries 64 random pairs, then falls back to a numbered one.
pub fn free_handle<S: AsRef<str>>(members: &[S], pick: &mut dyn FnMut(usize) -> usize) -> String {
    let taken: Vec<String> = members.iter().map(|s| name_key(s.as_ref())).collect();
    for _ in 0..64 {
        let h = random_handle(pick);
        if !taken.contains(&name_key(&h)) && !is_reserved(&h) {
            return h;
        }
    }
    free_agent_name(&random_handle(pick), members)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Test: "a handle is a nice adjective and an animal, in that order" (the pick 0 case).
    #[test]
    fn first_pick_is_gentle_otter() {
        let mut zero = |_: usize| 0;
        assert_eq!(free_handle::<&str>(&[], &mut zero), "gentle-otter");
    }

    /// Test: "a handle anyone holds, in any case, is never offered again".
    #[test]
    fn a_handle_held_in_any_case_is_skipped() {
        let mut picks = vec![0, 0, 0, 0, 1, 1].into_iter();
        let mut pick = |_: usize| picks.next().unwrap_or(0);
        assert_eq!(free_handle(&["Gentle-Otter"], &mut pick), "brave-heron");
    }

    /// Test: "when every pick is taken, a numbered one is offered instead".
    #[test]
    fn when_every_pick_is_taken_a_numbered_one_comes() {
        let mut zero = |_: usize| 0;
        assert_eq!(free_handle(&["gentle-otter"], &mut zero), "gentle-otter-2");
    }

    #[test]
    fn a_seed_gives_the_same_picks_each_time_and_differs_between_keys() {
        let mut a = seeded_pick("key-a");
        let mut b = seeded_pick("key-a");
        for _ in 0..50 {
            assert_eq!(a(66), b(66));
        }
        let first: Vec<usize> = {
            let mut p = seeded_pick("key-b");
            (0..8).map(|_| p(60)).collect()
        };
        let other: Vec<usize> = {
            let mut p = seeded_pick("key-c");
            (0..8).map(|_| p(60)).collect()
        };
        assert_ne!(first, other);
    }

    #[test]
    fn name_key_lowercases() {
        assert_eq!(name_key("Gentle-OTTER"), "gentle-otter");
    }

    #[test]
    fn a_reserved_name_is_never_a_handle() {
        assert!(is_reserved("Owner"));
        assert!(!is_reserved("otter"));
    }
}
