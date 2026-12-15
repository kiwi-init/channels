//! kiwi-cli: everything a person or an agent types. It parses arguments, sends one kiwi-ipc
//! request to the daemon, and prints the reply (colour on a terminal, plain when piped,
//! `--json` on every command). It never links the daemon's logic, so a command starts in
//! milliseconds.
//!
//! Owner: the cli thread. Contract: see rust/README.md.

/// Run one command line (without the program name). Returns the exit code.
pub fn run(args: &[String]) -> i32 {
    match args.first().map(String::as_str) {
        Some("--version" | "version") => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            0
        }
        _ => {
            eprintln!("kiwi: the Rust CLI isn't built yet; use the TypeScript kiwi");
            2
        }
    }
}
