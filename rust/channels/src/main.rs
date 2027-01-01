//! The one channels binary, also installed as `chn`, and as `kiwi` for one release.
//! `channels daemon run` (and a bare `channels daemon` with no terminal, which is what service
//! managers start) runs the daemon; everything else is a client.
//! Owner: the cli thread (dispatch) and the release thread (packaging).

use kiwi_cli::client::Error;
use kiwi_daemon::cmds::up::MEMBER;
use kiwi_daemon::cmds::up::seat::Member;
use kiwi_ipc::CmdParams;
use std::io::IsTerminal;

#[cfg(target_env = "musl")]
#[global_allocator]
static MEMORY: mimalloc::MiMalloc = mimalloc::MiMalloc;

const ALONE: kiwi_cli::Alone = kiwi_cli::Alone {
    cmd: |home, c| match kiwi_daemon::cmds::tools::cmd_alone(home, c) {
        Some(Ok(serde_json::Value::Object(m))) => Ok(m),
        Some(Err(f)) => Err(Error::Refused {
            error: f.error,
            fix: f.fix,
            exit: f.exit,
            ask: None,
        }),
        Some(Ok(_)) | None => Err(Error::NoDaemon(kiwi_ipc::socket_path(home))),
    },
    wants_daemon: |home, p| kiwi_daemon::hooks::wants_daemon(home, p, std::process::id()),
    session_up: |p| kiwi_daemon::hooks::session_up(p, std::process::id()),
    seat: |home, c, ask, stop| {
        let member = |alias: &str, handle: &str| member(c, ask, alias, handle);
        kiwi_daemon::cmds::up::seat::run(home, c, &member, stop)
    },
};

fn member(c: &CmdParams, ask: kiwi_cli::Ask, alias: &str, handle: &str) -> Member {
    let mut asked = c.clone();
    asked.args = serde_json::Map::from_iter([
        ("seat".to_string(), handle.into()),
        ("channel".to_string(), alias.into()),
        (MEMBER.to_string(), true.into()),
    ]);
    let said = match ask(&asked) {
        Ok(said) => said,
        Err(e) => return Member::Unverified(e.line()),
    };
    let part = |k: &str| said.get("data")?.get(k)?.as_str();
    match part("is") {
        Some("member") => Member::Member,
        Some("left") => Member::Left,
        Some("closed") => Member::Closed,
        _ => Member::Unverified(part("why").unwrap_or("the daemon didn't say").into()),
    }
}

fn main() {
    let argv0 = std::env::args().next().unwrap_or_default();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = if runs_daemon(&args, std::io::stdout().is_terminal()) {
        kiwi_daemon::run(&args[1..])
    } else {
        let code = kiwi_cli::run_as(kiwi_cli::invoked_as(&argv0), &args, &ALONE);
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
