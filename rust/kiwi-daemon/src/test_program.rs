use std::path::Path;
use std::process::Command;

pub(crate) fn put_program(path: &Path, text: &str) {
    let write_in_a_process_of_its_own = r#"printf %s "$1" > "$0" && chmod 755 "$0""#;
    let done = Command::new("/bin/sh")
        .args(["-c", write_in_a_process_of_its_own])
        .arg(path)
        .arg(text)
        .status()
        .unwrap();
    assert!(done.success(), "{}: {done}", path.display());
}
