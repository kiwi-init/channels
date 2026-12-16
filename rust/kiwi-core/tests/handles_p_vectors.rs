//! The handle generator must answer exactly what the TypeScript does.
//! Vectors come from `vectors/handles_p.ts` (run with bun from the repo root).

use kiwi_core::handles::{free_handle, seeded_pick};
use serde::Deserialize;

#[derive(Deserialize)]
struct Pick {
    seed: String,
    n: usize,
    out: Vec<usize>,
}

#[derive(Deserialize)]
struct Seeded {
    seed: String,
    offers: Vec<String>,
}

#[derive(Deserialize)]
struct Vectors {
    picks: Vec<Pick>,
    handles: Vec<Seeded>,
    constant: String,
    #[serde(rename = "takenFirst")]
    taken_first: String,
    numbered: String,
    reserved: String,
    scripted: String,
}

fn vectors() -> Vectors {
    serde_json::from_str(include_str!("../vectors/handles_p.json")).unwrap()
}

#[test]
fn seeded_picks_match_typescript() {
    for case in vectors().picks {
        let mut p = seeded_pick(&case.seed);
        let got: Vec<usize> = (0..case.out.len()).map(|_| p(case.n)).collect();
        assert_eq!(got, case.out, "seed {:?} n {}", case.seed, case.n);
    }
}

#[test]
fn seeded_handles_match_typescript() {
    for case in vectors().handles {
        let mut members: Vec<String> = Vec::new();
        for want in &case.offers {
            let mut p = seeded_pick(&case.seed);
            let got = free_handle(&members, &mut p);
            assert_eq!(&got, want, "seed {:?} with {:?} taken", case.seed, members);
            members.push(got);
        }
    }
}

#[test]
fn pick_driven_handles_match_typescript() {
    let v = vectors();
    let mut zero = |_: usize| 0;
    assert_eq!(free_handle::<&str>(&[], &mut zero), v.constant);
    let mut zero = |_: usize| 0;
    assert_eq!(free_handle(&["Gentle-Otter"], &mut zero), v.taken_first);
    let mut zero = |_: usize| 0;
    assert_eq!(free_handle(&["gentle-otter"], &mut zero), v.numbered);
    let mut zero = |_: usize| 0;
    assert_eq!(
        free_handle(&["gentle-otter", "gentle-otter-2"], &mut zero),
        v.reserved
    );
    let mut script = vec![0, 0, 0, 0, 1, 1].into_iter();
    let mut pick = |_: usize| script.next().unwrap_or(0);
    assert_eq!(free_handle(&["Gentle-Otter"], &mut pick), v.scripted);
}
