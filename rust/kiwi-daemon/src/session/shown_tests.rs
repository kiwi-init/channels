use super::*;

#[test]
fn a_board_row_names_its_task_and_a_mention_does_not() {
    assert_eq!(row_task("  T12  working   @wren Fix it after T9"), Some(12));
    assert_eq!(row_task("#4 jon: look at T9"), None);
    assert_eq!(row_task("Then T9"), None);
    assert_eq!(row_task(""), None);
}

#[test]
fn two_reads_at_once_never_get_the_same_count() {
    let home = tempfile::tempdir().unwrap();
    let reads = Reads::default();
    let one = || (0..50).map(|_| reads.keep(home.path(), "k", |_, _| {}).unwrap());
    let mut all: Vec<i64> = std::thread::scope(|s| {
        let both = [s.spawn(|| one().collect()), s.spawn(|| one().collect())];
        both.into_iter()
            .flat_map(|t| -> Vec<i64> { t.join().unwrap() })
            .collect()
    });
    all.sort_unstable();
    assert_eq!(all, (1..=100).collect::<Vec<_>>());
    let said = kiwi_ipc::reads_at(home.path());
    assert_eq!(reads.started(Some(&said)), Started::After(100));
    let restarted = Reads::default();
    assert_eq!(
        restarted.started(Some(&said)),
        Started::Unknown(UnknownStart::BeforeRestart)
    );
    for _ in 0..200 {
        restarted.keep(home.path(), "k", |_, _| {}).unwrap();
    }
    assert_eq!(
        restarted.started(Some(&said)),
        Started::Unknown(UnknownStart::BeforeRestart)
    );
}

#[test]
fn a_read_that_could_not_be_published_does_not_count() {
    let home = tempfile::tempdir().unwrap();
    std::fs::create_dir(kiwi_ipc::reads_path(home.path())).unwrap();
    let reads = Reads::default();
    let noted = reads.keep(home.path(), "k", |looks, at| looks.moved_it(4, at));
    noted.unwrap_err();
    assert_eq!(reads.looks("k"), Looks::default());
    assert_eq!(
        reads.started(Some(&kiwi_ipc::reads_at(home.path()))),
        Started::Unknown(UnknownStart::Unreadable)
    );
}

#[test]
fn steps_read_one_by_one_never_push_out_the_round_that_was_read() {
    let round = Round {
        n: 1,
        at: Some("abc".into()),
    };
    let mut looks = Looks::stated(7, 3, Some(round.clone()), None);
    for at in 1..=24 {
        let look = StepLook {
            made: at,
            at,
            step: Some(format!("s{at}")),
            landing: true,
        };
        looks.note_step(7, look);
    }
    assert_eq!(looks.round_shown(7, 99), Some(Some(round)));
    assert_eq!(looks.step_shown(7, 99), Some(Some("s24")));
    assert_eq!(looks.steps[&7].len(), LOOKS_KEPT);
}

#[test]
fn a_step_printed_first_replaces_nothing_newer_when_it_is_reported_last() {
    let mut looks = Looks::default();
    for (made, step) in [(2, "s2"), (1, "s1")] {
        let look = StepLook {
            made,
            at: 3 - made,
            step: Some(step.into()),
            landing: true,
        };
        looks.note_step(7, look);
    }
    assert_eq!(looks.step_shown(7, 99), Some(Some("s2")));
}
