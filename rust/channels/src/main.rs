//! The one channels binary, also installed as `chn`, and as `kiwi` for one release.
//! `channels daemon run` (and a bare `channels daemon` with no terminal, which is what service
//! managers start) runs the daemon; everything else is a client.
//! Owner: the cli thread (dispatch) and the release thread (packaging).

use std::io::IsTerminal;

fn main() {
    let argv0 = std::env::args().next().unwrap_or_default();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = if runs_daemon(&args, std::io::stdout().is_terminal()) {
        kiwi_daemon::run(&args[1..])
    } else {
        let code = kiwi_cli::run_as(kiwi_cli::invoked_as(&argv0), &args);
        kiwi_cli::measure::report();
        code
    };
    std::process::exit(code);
}

/// `channels daemon run`, or `channels daemon [flags]` without a terminal. On a terminal a
/// bare `channels daemon` shows the daemon's state instead.
fn runs_daemon(args: &[String], tty: bool) -> bool {
    if args.first().map(String::as_str) != Some("daemon") {
        return false;
    }
    match args.get(1).map(String::as_str) {
        Some("run") => true,
        None => !tty,
        Some(flag) => {
            flag.starts_with('-') && flag != "--help" && flag != "-h" && flag != "--json" && !tty
        }
    }
}

#[cfg(test)]
mod tests {
    use super::runs_daemon;

    fn v(s: &str) -> Vec<String> {
        s.split_whitespace().map(String::from).collect()
    }

    #[test]
    fn dispatch() {
        assert!(runs_daemon(&v("daemon run"), true));
        assert!(runs_daemon(&v("daemon"), false));
        assert!(!runs_daemon(&v("daemon"), true));
        assert!(!runs_daemon(&v("daemon stop"), false));
        assert!(!runs_daemon(&v("daemon --help"), false));
        assert!(!runs_daemon(&v("task"), false));
    }
}
