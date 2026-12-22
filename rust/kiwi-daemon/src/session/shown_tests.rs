use super::*;

#[test]
fn a_board_row_names_its_task_and_a_mention_does_not() {
    assert_eq!(row_task("  T12  working   @wren Fix it after T9"), Some(12));
    assert_eq!(row_task("#4 jon: look at T9"), None);
    assert_eq!(row_task("Then T9"), None);
    assert_eq!(row_task(""), None);
}
