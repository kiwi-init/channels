use super::*;

#[test]
fn a_board_row_names_its_task_and_a_mention_does_not() {
    assert_eq!(row_task("  T12  working   @wren Fix it after T9"), Some(12));
    assert_eq!(row_task("#4 jon: look at T9"), None);
    assert_eq!(row_task("Then T9"), None);
    assert_eq!(row_task(""), None);
}

#[test]
fn a_task_read_after_the_clock_went_back_counts_as_read() {
    let look = |at| Look {
        seen: 4,
        at,
        source: Source::Board,
    };
    let mut looks = Looks::default();
    looks.note(7, look(5_000));
    looks.note(7, look(1_000));
    assert_eq!(looks.tasks[&7], [look(1_000)]);
    looks.note(7, look(2_000));
    assert_eq!(looks.tasks[&7], [look(1_000)]);
}
