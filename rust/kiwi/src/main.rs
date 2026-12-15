//! The one kiwi binary. `kiwi daemon` runs the daemon; everything else is a client.
//! Owner: the cli thread (dispatch) and the release thread (packaging).

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match args.first().map(String::as_str) {
        Some("daemon") => kiwi_daemon::run(&args[1..]),
        _ => kiwi_cli::run(&args),
    };
    std::process::exit(code);
}
