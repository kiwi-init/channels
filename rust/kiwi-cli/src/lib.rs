//! kiwi-cli: everything a person or an agent types. It parses arguments, sends one kiwi-ipc
//! request to the daemon, and prints the reply (colour on a terminal, plain when piped,
//! `--json` on every command). It never links the daemon's logic, so a command starts in
//! milliseconds.
//!
//! Owner: the cli thread. Contract: see rust/README.md.

pub mod aliases;
pub mod client;
pub mod daemon;
pub mod hook;
pub mod measure;
pub mod output;
pub mod reconnect;
pub mod request;
mod terminal;
pub mod tree;

use clap::CommandFactory;
use kiwi_ipc::{CmdParams, HookParams};
use output::Style;
use serde_json::{Map, Value};
use std::io::{IsTerminal, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

/// The release build stamps KIWI_VERSION; the installer checks the last word of `--version`.
pub const VERSION: &str = match option_env!("KIWI_VERSION") {
    Some(v) => v,
    None => env!("CARGO_PKG_VERSION"),
};

/// The name help, completions and every `fix:` line use. `chn` is the same binary.
pub const NAME: &str = "channels";

/// A command's reply, or why there is none.
pub type Answer = Result<Map<String, Value>, client::Error>;

/// What the binary, which carries the daemon too, does in this process while no daemon runs.
pub struct Alone {
    /// Answer a command that only touches files here: `hooks`, `setup`, `doctor`, `update`.
    pub cmd: fn(&Path, &CmdParams) -> Answer,
    /// Whether a hook that found no daemon should start one: its session has a seat here.
    pub wants_daemon: fn(&Path, &HookParams) -> bool,
    pub session_up: fn(&HookParams) -> Box<dyn Fn() -> bool>,
    pub seat: fn(&Path, &CmdParams, Ask, &AtomicBool) -> Result<i32, String>,
}

pub type Ask<'a> = &'a dyn Fn(&CmdParams) -> Answer;

/// What a command does when no daemon answers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Missing {
    /// Start it, then ask.
    Start,
    /// Do it in this process, as the TypeScript CLI did, so it also works on a computer whose
    /// daemon can't start.
    Alone,
    /// Nothing to stop.
    Stopped,
    /// Say so: `channels daemon` shows a daemon, it doesn't make one.
    Tell,
}

fn missing(path: &[String]) -> Missing {
    let words: Vec<&str> = path.iter().map(String::as_str).collect();
    match words.as_slice() {
        ["daemon", "stop"] => Missing::Stopped,
        ["daemon", ..] => Missing::Tell,
        ["hooks" | "doctor" | "update", ..] => Missing::Alone,
        _ => Missing::Start,
    }
}

/// What the binary was started as (`channels`, `chn` or the old `kiwi`), from argv0.
pub fn invoked_as(argv0: &str) -> &str {
    let file = argv0.rsplit(['/', '\\']).next().unwrap_or(argv0);
    file.strip_suffix(".exe").unwrap_or(file)
}

/// What `--version` prints. The TypeScript command's own `upgrade` keeps a download only when it
/// says the bare number, and asks it in a folder it made for that; everywhere else the name
/// comes first, by which the app tells this command from the TypeScript one.
fn version_line(exe: &Path) -> String {
    let folder = exe.parent().and_then(Path::file_name);
    let asked_by_an_upgrade = folder
        .and_then(|f| f.to_str())
        .is_some_and(|f| kiwi_core::cleanup::upgrade_stage_pid(f).is_some());
    match asked_by_an_upgrade && exe.file_stem().is_some_and(|f| f == "kiwi") {
        true => VERSION.to_string(),
        false => format!("{NAME} {VERSION}"),
    }
}

/// The full help (`help all`): the lines the TS CLI prints, kept in step with its help text.
const HELP_ALL: &str = include_str!("help_all.txt");

/// Whether a terminal finds `channels`, so that a line which names it is true.
fn has_new_names() -> bool {
    let file = format!("channels{}", std::env::consts::EXE_SUFFIX);
    std::env::var_os("PATH")
        .is_some_and(|path| std::env::split_paths(&path).any(|dir| dir.join(&file).is_file()))
}

/// Run one command line started under `name`. Returns the exit code.
pub fn run_as(name: &str, args: &[String], alone: &Alone) -> i32 {
    // The hook fast path: no argument parser, no allocation it doesn't need.
    if args.first().map(String::as_str) == Some("hook") {
        return hook::run(&args[1..], alone);
    }
    // `--harness H hook EVENT`, the shape installed hook commands take.
    let lead = match args.first().map(String::as_str) {
        Some("--harness") => 2,
        Some(a) if a.starts_with("--harness=") => 1,
        _ => 0,
    };
    if lead > 0 && args.get(lead).map(String::as_str) == Some("hook") {
        let mut rest: Vec<String> = args[lead + 1..].to_vec();
        rest.extend_from_slice(&args[..lead]);
        return hook::run(&rest, alone);
    }
    request::note_start();
    if matches!(
        args.first().map(String::as_str),
        Some("version" | "--version" | "-V")
    ) {
        let exe = std::env::current_exe().unwrap_or_default();
        println!("{}", version_line(&exe));
        return 0;
    }
    let no_color = args.iter().any(|a| a == "--no-color");
    // `help all`: every command in one screen, the TS CLI's full help text.
    if let Some(at) = aliases::command_index(args)
        && args[at] == "help"
        && args.get(at + 1).map(String::as_str) == Some("all")
    {
        println!("{}", HELP_ALL.replace("{VERSION}", VERSION));
        return 0;
    }
    let mut argv: Vec<String> = args.to_vec();
    // `memory KEY VALUE…` (as the TypeScript kiwi took it) is `memory set KEY VALUE…`.
    if let Some(at) = aliases::command_index(args)
        && args[at] == "memory"
        && let Some(key) = args.get(at + 1)
        && !key.starts_with('-')
        && !matches!(key.as_str(), "set" | "clear" | "compact" | "help")
        && args[at + 2..].iter().any(|a| !a.starts_with('-'))
    {
        argv.insert(at + 1, "set".into());
    }
    let args: &[String] = &argv.clone();
    if let Some(code) = refuse_gone_ask_flags(args) {
        return code;
    }
    if let Some((new, spelling)) = aliases::rewrite(args) {
        // `status`, `who`, … are spellings of the dashboard, not retired names: no notice.
        let old = &args[aliases::command_index(args).unwrap_or(0)];
        // `note KEY words…` only joins its words: the same command, no notice.
        if !aliases::is_dashboard_spelling(old) && spelling.split(' ').nth(1) != Some(old.as_str())
        {
            let s = Style::stderr(no_color);
            let _ = writeln!(
                std::io::stderr(),
                "{} `{name} {old}` is now `{}`",
                s.dim("channels:"),
                s.bold(&spelling)
            );
        }
        argv = new;
    } else if name == "kiwi" && std::io::stderr().is_terminal() && has_new_names() {
        // Run as the old name: one line, on a terminal only (never in hooks or pipes).
        let s = Style::stderr(no_color);
        let _ = writeln!(
            std::io::stderr(),
            "{} `kiwi` is now `channels` (or `chn`); the kiwi name goes away next release",
            s.dim("channels:")
        );
    }
    argv = join_dashed_values(argv);
    // Text that starts with a dash ("- a list\n- of notes") is a message, not an option: when
    // nothing after it is a flag, it goes after `--` so the parser reads it as text (TS's
    // parser took any word with a space in it as text).
    if !argv.iter().any(|a| a == "--")
        && let Some(i) = argv.iter().position(|a| is_dashed_text(a))
        && !argv[i + 1..].iter().any(|a| a.starts_with('-'))
    {
        argv.insert(i, "--".to_string());
    }
    let shown = if name == "chn" { "chn" } else { NAME };
    // One tree, built once: parsing, then the request's positionals, both read it.
    let mut command = tree::lean();
    let matches = match command
        .try_get_matches_from_mut(std::iter::once(shown.to_string()).chain(argv.iter().cloned()))
    {
        Ok(m) => m,
        Err(e) => return usage(e.format(&mut command), &argv),
    };
    let mut cli = match <tree::Cli as clap::FromArgMatches>::from_arg_matches(&matches) {
        Ok(cli) => cli,
        Err(e) => return usage(e.format(&mut command), &argv),
    };
    cli.global.fill_from_env();
    if cli.dash.version {
        println!("{NAME} {VERSION}");
        return 0;
    }
    if let Some(tree::Noun::Completions(c)) = &cli.noun {
        let mut buf = Vec::new();
        clap_complete::generate(c.shell, &mut tree::Cli::command(), shown, &mut buf);
        let _ = std::io::stdout().write_all(&buf);
        return 0;
    }
    let style = Style::detect(cli.global.no_color);
    if matches!(
        cli.noun,
        Some(tree::Noun::Claim(_) | tree::Noun::Release(_) | tree::Noun::Claims(_))
    ) {
        if let Some(tree::Noun::Claim(g) | tree::Noun::Release(g) | tree::Noun::Claims(g)) =
            &cli.noun
            && let Some(flag) = g
                .rest
                .iter()
                .map(|a| a.split('=').next().unwrap_or(a))
                .find(|a| a.starts_with("--") && *a != "--" && !known_anywhere(&a[2..]))
        {
            let _ = writeln!(
                std::io::stderr(),
                "kiwi: unknown option {flag}; `kiwi help` lists the options"
            );
            return 2;
        }
        let msg = "claims are gone: say what you're working on in the task, or post it";
        if cli.global.json {
            println!("{}", serde_json::json!({ "text": msg }));
        } else {
            println!("{msg}");
        }
        return 0;
    }
    if let Some(tree::Noun::Daemon(d)) = &cli.noun
        && let Some(code) = daemon_here(style, cli.global.json, d)
    {
        return code;
    }
    let mut params = request::of_in_matches(&cli, &command, Some(&matches));
    if params.path.as_slice() == ["me", "login"] && std::io::stdin().is_terminal() {
        params.args.insert("asks".into(), Value::Bool(true));
    }
    if params.path.as_slice() == ["setup"] {
        return match set_up(&mut params, style, alone) {
            Ok(code) => code,
            Err(e) => failed(Style::stderr(cli.global.no_color), params.json, &e),
        };
    }
    if params.path.as_slice() == ["doctor"]
        && flag(&params, "delete")
        && !params.args.contains_key("shown")
        && !params.json
        && std::io::stdin().is_terminal()
        && std::io::stdout().is_terminal()
    {
        return match delete_old_private(style, &params, alone) {
            Ok(code) => code,
            Err(e) => failed(Style::stderr(cli.global.no_color), false, &e),
        };
    }
    let json = params.json;
    let stream = params.stream;
    let listening = params.path.first().map(String::as_str) == Some("listen");
    #[cfg(unix)]
    if params.path.as_slice() == ["task", "gate"] && !std::io::stdout().is_terminal() {
        let ppid = std::os::unix::process::parent_id();
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(std::time::Duration::from_millis(40));
                if std::os::unix::process::parent_id() != ppid {
                    std::process::exit(143);
                }
            }
        });
    }
    let mut body = match serde_json::to_value(&params) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    };
    #[cfg(unix)]
    if params.path.as_slice() == ["agent", "loop"]
        && params.args.get("stop").and_then(Value::as_bool) != Some(true)
    {
        stop_loop_on_signal(&body);
    }
    if starts_a_seat(&params) {
        return match (alone.seat)(&client::home(), &params, &ask_daemon, &stop_asked()) {
            Ok(code) => code,
            Err(why) => {
                output::error(Style::stderr(cli.global.no_color), &why, None);
                1
            }
        };
    }
    let sock = kiwi_ipc::socket_path(&client::home());
    let without = missing(&params.path);
    let ask = |body: &Map<String, Value>| {
        // Only the first connection starts a daemon: a listener that lost its own waits for it to
        // come back, so `daemon stop` holds.
        let mut first = true;
        let stated = body["args"].get("seen").is_some_and(|s| !s.is_null());
        reconnect::run(
            || {
                let conn = match std::mem::take(&mut first) {
                    true if without == Missing::Start => daemon::open(),
                    true => daemon::connect(),
                    false => client::Conn::open(None),
                }?;
                match stated {
                    true => daemon::that_checks_seen(conn),
                    false => Ok(conn),
                }
            },
            &sock,
            body,
            reconnect::Patience::DAEMON,
            |f| frame(style, json, stream, listening, f),
            told,
        )
    };
    let mut reply = ask(&body);
    if let Err(client::Error::Refused { ref error, .. }) = reply
        && error.starts_with("unknown verb \"cmd\"")
        && daemon::stop_legacy().is_ok()
        && daemon::start().is_ok()
    {
        reply = ask(&body);
    }
    if !json
        && let Err(client::Error::Refused { ask: Some(q), .. }) = &reply
        && let Some(answer) = terminal::asks(&q.text)
    {
        if !answer {
            output::error(Style::stderr(cli.global.no_color), "nothing was sent", None);
            return 1;
        }
        let seen = Value::String(q.seen.clone());
        if let Some(Value::Object(args)) = body.get_mut("args") {
            args.insert("seen".into(), seen);
        }
        reply = ask(&body);
    }
    if let Err(client::Error::NoDaemon(_)) = reply {
        match without {
            Missing::Alone => reply = (alone.cmd)(&client::home(), &params),
            Missing::Stopped => reply = Ok(not_running()),
            Missing::Start | Missing::Tell => {}
        }
    }
    match reply {
        Ok(r) => print_reply(style, json, &r),
        Err(e) => failed(Style::stderr(cli.global.no_color), json, &e),
    }
}

fn starts_a_seat(p: &CmdParams) -> bool {
    const OTHERS: &[&str] = &["dry-run", "only", "set-launcher", "redeem", "member"];
    let given = |k: &str| match p.args.get(k) {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Array(a)) => !a.is_empty(),
        Some(_) => true,
    };
    p.path == ["channel", "up"] && given("seat") && !OTHERS.iter().any(|k| given(k))
}

fn ask_daemon(p: &CmdParams) -> Answer {
    let body = match serde_json::to_value(p) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    };
    daemon::open()?.call("cmd", &body)
}

fn stop_asked() -> Arc<AtomicBool> {
    let asked = Arc::new(AtomicBool::new(false));
    #[cfg(unix)]
    {
        use signal_hook::consts::{SIGHUP, SIGINT, SIGTERM};
        let _ = [SIGTERM, SIGINT, SIGHUP].map(|s| signal_hook::flag::register(s, asked.clone()));
    }
    asked
}

fn failed(style: Style, json: bool, e: &client::Error) -> i32 {
    if json {
        println!(
            "{}",
            serde_json::json!({ "ok": false, "error": e.line(), "fix": e.fix() })
        );
    }
    output::error(style, &e.line(), e.fix().as_deref());
    e.exit()
}

fn not_running() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("text".into(), "the channels daemon isn't running".into());
    m.insert("data".into(), serde_json::json!({ "stopping": false }));
    m
}

/// A foreground `kiwi loop` (TS run.ts) takes SIGTERM, SIGINT and SIGHUP as "stop": the loop
/// finishes what it is doing, says so, and gives the seat back, and this process prints those last
/// lines before it exits. A second signal exits at once.
#[cfg(unix)]
fn stop_loop_on_signal(body: &Map<String, Value>) {
    use signal_hook::consts::{SIGHUP, SIGINT, SIGTERM};
    let Ok(mut signals) = signal_hook::iterator::Signals::new([SIGTERM, SIGINT, SIGHUP]) else {
        return;
    };
    let mut stop = body.clone();
    if let Some(Value::Object(args)) = stop.get_mut("args") {
        args.insert("stop".into(), Value::Bool(true));
    }
    stop.insert("stream".into(), Value::Bool(false));
    std::thread::spawn(move || {
        let mut asked = false;
        for sig in signals.forever() {
            if asked {
                std::process::exit(128 + sig);
            }
            asked = true;
            let _ = client::Conn::open(None).and_then(|mut c| c.call("cmd", &stop));
        }
    });
}

/// `kiwi daemon start|restart` run here; everything else asks the daemon.
fn daemon_here(style: Style, json: bool, d: &tree::Daemon) -> Option<i32> {
    let restart = matches!(d.cmd, Some(tree::DaemonCmd::Restart));
    if !restart && !matches!(d.cmd, Some(tree::DaemonCmd::Start)) {
        return None;
    }
    let done = (if restart { daemon::stop() } else { Ok(()) }).and_then(|_| daemon::start());
    Some(match done {
        Ok(begun) => {
            let started = begun == daemon::Begun::Started;
            let said = match &begun {
                daemon::Begun::KeptOlder(v) => format!(
                    "the channels daemon was already running; it is {v}, older than this one ({VERSION}), and agents or commands still depend on it. To replace it anyway: channels daemon restart"
                ),
                daemon::Begun::Running if !restart => {
                    "the channels daemon was already running".to_string()
                }
                _ => "the channels daemon is running".to_string(),
            };
            if json {
                println!(
                    "{}",
                    serde_json::json!({ "running": true, "started": started })
                );
            } else {
                println!("{}", output::paint_text(style, &said));
            }
            0
        }
        Err(e) => {
            output::error(Style::stderr(false), &e.line(), e.fix().as_deref());
            e.exit()
        }
    })
}

fn told(e: reconnect::Event) {
    let line = match e {
        reconnect::Event::Waiting => reconnect::WAITING,
        reconnect::Event::Back => reconnect::BACK,
    };
    let mut err = std::io::stderr().lock();
    let _ = writeln!(err, "{line}");
    let _ = err.flush();
}

/// One stream line: a dashboard redraw, a listened message, a status line.
fn frame(style: Style, json: bool, redraw: bool, listening: bool, f: &Map<String, Value>) {
    let mut out = std::io::stdout().lock();
    if let Some(e) = f
        .get("message")
        .and_then(|m| m.get("err"))
        .and_then(Value::as_str)
    {
        // A note for the person (TS wrote these to stderr): never part of stdout or --json.
        let mut err = std::io::stderr().lock();
        let _ = writeln!(err, "{e}");
        let _ = err.flush();
    } else if let Some(m) = f.get("message") {
        if json || !m.is_object() {
            let _ = writeln!(out, "{}", serde_json::to_string(m).unwrap_or_default());
        } else {
            let line = m
                .get("line")
                .or_else(|| m.get("text"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| m.to_string());
            let _ = writeln!(out, "{}", output::paint_text(style, &line));
        }
    } else if let Some(s) = f.get("status").and_then(Value::as_str) {
        if redraw && style.tty {
            // Clear and draw from the top, so the dashboard stays in place.
            let _ = writeln!(out, "\x1b[H\x1b[2J{}", output::paint_text(style, s));
        } else if json && !listening {
            let _ = writeln!(out, "{}", serde_json::json!({ "status": s }));
        } else {
            let _ = writeln!(out, "{}", output::paint_text(style, s));
            if redraw {
                let _ = writeln!(out);
            }
        }
    } else if let Some(e) = f.get("event") {
        if let (Some(id), Some(question)) = (text_of(e, "ask"), text_of(e, "question")) {
            drop(out);
            if let Err(e) = ask_person(id, question, json) {
                std::process::exit(failed(Style::stderr(false), json, &e));
            }
            return;
        }
        if json {
            let _ = writeln!(out, "{}", serde_json::json!({ "event": e }));
        }
    }
    let _ = out.flush();
}

fn text_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

const ANSWER_WAIT: std::time::Duration = std::time::Duration::from_secs(15);
const NOT_KNOWN: &str = "no answer yet, so it isn't known whether they are deleted. Look again in a moment: kiwi doctor --old-private";
const COMPACT_WAIT: std::time::Duration = std::time::Duration::from_secs(120);

fn ask_person(id: &str, question: &str, json: bool) -> Result<(), client::Error> {
    if json {
        eprint!("{question}");
        let _ = std::io::stderr().flush();
    } else {
        print!("{question}");
        let _ = std::io::stdout().flush();
    }
    let mut said = String::new();
    let heard = std::io::stdin().read_line(&mut said).is_ok();
    let answer = login_answer(id, heard && says_yes(&said));
    client::Conn::open(Some(ANSWER_WAIT))?.call("cmd", &answer)?;
    Ok(())
}

fn flag(params: &CmdParams, name: &str) -> bool {
    params.args.get(name).and_then(Value::as_bool) == Some(true)
}

fn doctor_answer(params: &CmdParams, alone: &Alone) -> Answer {
    let body = match serde_json::to_value(params) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    };
    match client::Conn::open(Some(COMPACT_WAIT)).and_then(|mut c| c.call("cmd", &body)) {
        Err(client::Error::NoDaemon(_)) => (alone.cmd)(&client::home(), params),
        other => other,
    }
}

fn with_arg(params: &CmdParams, name: &str, v: Value) -> CmdParams {
    let mut next = params.clone();
    next.args.insert(name.into(), v);
    next
}

fn delete_old_private(
    style: Style,
    params: &CmdParams,
    alone: &Alone,
) -> Result<i32, client::Error> {
    let look = with_arg(params, "delete", Value::Bool(false));
    let list = doctor_answer(&with_arg(&look, "asking", Value::Bool(true)), alone)?;
    let data = list.get("data");
    let copies = data.and_then(|d| d.get("copies")).and_then(Value::as_array);
    let mark = data.and_then(|d| d.get("mark")).cloned();
    print_reply(style, false, &list);
    let (Some(copies), Some(mark)) = (copies, mark) else {
        eprintln!("the running daemon is older than this command: restart it, then try again");
        return Ok(1);
    };
    if data.and_then(|d| text_of(d, "cleanup")) == Some("later") {
        return Ok(1);
    }
    if copies.is_empty() {
        return Ok(0);
    }
    print!("Delete them for good? This can't be undone, and can take a moment. [y/N] ");
    let _ = std::io::stdout().flush();
    let mut said = String::new();
    if std::io::stdin().read_line(&mut said).is_err() || !says_yes(&said) {
        println!("nothing was deleted");
        return Ok(0);
    }
    match doctor_answer(&with_arg(params, "shown", mark), alone) {
        Err(client::Error::Timeout | client::Error::Io(_)) => {
            eprintln!("{NOT_KNOWN}");
            Ok(1)
        }
        gone => Ok(print_reply(style, false, &gone?)),
    }
}

fn set_up(params: &mut CmdParams, style: Style, alone: &Alone) -> Result<i32, client::Error> {
    let env = ["SHELL", "ZDOTDIR"]
        .into_iter()
        .filter_map(|k| Some((k.to_string(), Value::String(std::env::var(k).ok()?))));
    params.env.extend(env);
    let all = flag(params, "yes");
    let home = client::home();
    let look = (alone.cmd)(&home, params)?;
    if params.json && !all {
        return Ok(print_reply(style, true, &look));
    }
    let mut steps = look["data"]["steps"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let tell = |line: &str| {
        if !params.json {
            println!("{line}");
        }
    };
    let asks = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    let mut code = 0;
    tell("Setting up Channels on this computer. Nothing changes without your yes.\n");
    for (n, step) in steps.iter_mut().enumerate() {
        let text = text_of(step, "text").unwrap_or_default();
        tell(&format!("{}. {}", n + 1, text.replace('\n', "\n   ")));
        if let (Some(id), Some(question)) = (text_of(step, "id"), text_of(step, "question")) {
            let answer = match (all, asks) {
                (true, _) => Some(true),
                (false, true) => hear(question),
                (false, false) => None,
            };
            let said = match answer {
                Some(yes) => {
                    let told = with_arg(params, "answer", Value::String(id.into()));
                    (alone.cmd)(&home, &with_arg(&told, "yes", Value::Bool(yes)))
                        .map(|r| r.get("text").cloned().unwrap_or_default())
                        .unwrap_or_else(|e| {
                            code = 1;
                            Value::String(format!("Not done: {}", e.line()))
                        })
                }
                None if asks => Value::String("No answer, so this stays as it is.".into()),
                None => Value::String(format!(
                    "In a terminal, {NAME} setup asks here: {question} ({NAME} setup --yes says yes.)"
                )),
            };
            tell(&format!("   {}", said.as_str().unwrap_or_default()));
            step["said"] = said;
        }
        tell("");
    }
    tell(&format!(
        "To let this computer's agents in on their own, run {NAME} me login here and type the digits it shows\nin your Channels app: this computer becomes one of your devices."
    ));
    if params.json {
        println!(
            "{}",
            output::json(style, &serde_json::json!({ "steps": steps }))
        );
    }
    Ok(code)
}

fn hear(question: &str) -> Option<bool> {
    print!("   {question} [y/N] ");
    let _ = std::io::stdout().flush();
    let mut said = String::new();
    match std::io::stdin().read_line(&mut said) {
        Ok(n) if n > 0 => Some(says_yes(&said)),
        _ => {
            println!();
            None
        }
    }
}

fn says_yes(line: &str) -> bool {
    matches!(line.trim().to_lowercase().as_str(), "y" | "yes")
}

fn login_answer(id: &str, yes: bool) -> Map<String, Value> {
    let params = CmdParams {
        path: vec!["me".into(), "login".into()],
        args: Map::from_iter([
            ("answer".into(), Value::String(id.into())),
            ("yes".into(), Value::Bool(yes)),
        ]),
        ..CmdParams::default()
    };
    match serde_json::to_value(params) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    }
}

fn print_reply(style: Style, json: bool, r: &Map<String, Value>) -> i32 {
    let exit = r
        .get("exit")
        .and_then(Value::as_i64)
        .map(|e| e as i32)
        .unwrap_or(0);
    let text = r.get("text").and_then(Value::as_str);
    let data = r.get("data").filter(|d| !d.is_null());
    let mut out = std::io::stdout().lock();
    let printed = if json && r.get("lines").and_then(Value::as_bool) == Some(true) {
        // JSON Lines: the reply's text is already one JSON value per line.
        match text.filter(|t| !t.is_empty()) {
            Some(t) => writeln!(out, "{t}"),
            None => Ok(()),
        }
    } else if json {
        let v = match (data, text) {
            (Some(d), _) => d.clone(),
            (None, Some(t)) => serde_json::json!({ "text": t }),
            (None, None) => serde_json::json!({}),
        };
        writeln!(out, "{}", output::json(style, &v))
    } else if let Some(t) = text.filter(|t| !t.is_empty()) {
        let t = output::paint_text(style, t);
        let raw = r.get("raw").and_then(Value::as_bool) == Some(true);
        if raw || t.ends_with('\n') {
            write!(out, "{t}")
        } else {
            writeln!(out, "{t}")
        }
    } else {
        match data
            .filter(|_| text.is_none())
            .map(|d| output::render(style, d))
        {
            Some(shown) if !shown.is_empty() => writeln!(out, "{shown}"),
            Some(_) | None => Ok(()),
        }
    };
    if printed.and_then(|()| out.flush()).is_ok()
        && let Some(token) = r.get(kiwi_ipc::PRINTED).and_then(Value::as_str)
    {
        daemon::tell_printed(token);
    }
    if let Some(err) = r.get("stderr").and_then(Value::as_str)
        && !err.is_empty()
    {
        let mut e = std::io::stderr().lock();
        let _ = if err.ends_with('\n') {
            write!(e, "{err}")
        } else {
            writeln!(e, "{err}")
        };
    }
    exit
}

/// A usage mistake: clap's message, then the command that shows how.
fn typos(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut d = vec![vec![0usize; b.len() + 1]; a.len() + 1];
    for (i, row) in d.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in d[0].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=a.len() {
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            d[i][j] = (d[i - 1][j] + 1)
                .min(d[i][j - 1] + 1)
                .min(d[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                d[i][j] = d[i][j].min(d[i - 2][j - 2] + 1);
            }
        }
    }
    d[a.len()][b.len()]
}

fn near_command(word: &str, names: &[String]) -> Option<String> {
    let w = word.to_lowercase();
    let most = if w.chars().count() <= 4 { 1 } else { 2 };
    let mut best: Option<&String> = None;
    let mut best_at = most + 1;
    let mut tied = false;
    for name in names {
        if name.chars().count() < 3 {
            continue;
        }
        let at = typos(&w, name);
        if at < best_at {
            best = Some(name);
            best_at = at;
            tied = false;
        } else if at == best_at {
            tied = true;
        }
    }
    if tied { None } else { best.cloned() }
}

/// The check flags of `ask-human` were removed (#3930 §5). Each one used in a call is
/// refused before anything is posted, with what replaces it.
fn refuse_gone_ask_flags(args: &[String]) -> Option<i32> {
    const GONE: &[&str] = &["--check", "--decider", "--artifact", "--replaces"];
    if aliases::command_index(args).map(|i| args[i].as_str()) != Some("ask-human") {
        return None;
    }
    let used: Vec<&str> = GONE
        .iter()
        .copied()
        .filter(|g| args.iter().any(|a| a == g))
        .collect();
    if used.is_empty() {
        return None;
    }
    let names = used.join(", ");
    let verb = if used.len() == 1 {
        "is gone"
    } else {
        "are gone"
    };
    let _ = writeln!(
        std::io::stderr(),
        "kiwi: {names} {verb}, and nothing was posted. Kiwi no longer blocks a merge on the host. \
         To hold a task, give it on the question with --holds T7; the lead or a person makes it a \
         step with: kiwi task steps T7 add \"words\" --answered N --before ID"
    );
    Some(1)
}

fn usage(e: clap::Error, argv: &[String]) -> i32 {
    use clap::error::ErrorKind;
    if matches!(
        e.kind(),
        ErrorKind::DisplayHelp
            | ErrorKind::DisplayVersion
            | ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand
    ) {
        let _ = e.print();
        return 0;
    }
    if e.kind() == ErrorKind::InvalidSubcommand
        && let Some(clap::error::ContextValue::String(wrong)) =
            e.get(clap::error::ContextKind::InvalidSubcommand)
        && argv.iter().find(|a| !a.starts_with('-')) == Some(wrong)
    {
        let names: Vec<String> = tree::lean()
            .get_subcommands()
            .map(|c| c.get_name().to_owned())
            .collect();
        let line = match near_command(wrong, &names) {
            Some(near) => format!(
                "kiwi: unknown command \"{wrong}\": did you mean kiwi {near}? (see: kiwi help)"
            ),
            None => format!("kiwi: unknown command \"{wrong}\" (see: kiwi help)"),
        };
        let _ = writeln!(std::io::stderr(), "{line}");
        return 1;
    }
    if e.kind() == ErrorKind::UnknownArgument
        && let Some(clap::error::ContextValue::String(arg)) =
            e.get(clap::error::ContextKind::InvalidArg)
    {
        let flag = arg.split(' ').next().unwrap_or(arg.as_str());
        let command = argv
            .iter()
            .find(|a| !a.starts_with('-'))
            .filter(|word| tree::lean().find_subcommand(word.as_str()).is_some());
        let help = command.map(|c| format!(" {c}")).unwrap_or_default();
        // A flag that became its own verb (TS's renamed options): say where it went.
        if command.map(String::as_str) == Some("send") && flag == "--escalate" {
            let _ = writeln!(
                std::io::stderr(),
                "kiwi: send --escalate is now kiwi ask-human: nothing was sent"
            );
            return 1;
        }
        let _ = writeln!(
            std::io::stderr(),
            "kiwi: unknown option {flag}; `kiwi help{help}` lists the options"
        );
        return 2;
    }
    // A flag given without its value: one line, the way every other usage mistake is.
    if e.kind() == ErrorKind::InvalidValue
        && let Some(clap::error::ContextValue::String(arg)) =
            e.get(clap::error::ContextKind::InvalidArg)
        && e.to_string().contains("none was supplied")
    {
        // The TS CLI's wording: the flag, then `<value>`, whatever the help calls it.
        let flag = arg.split(' ').next().unwrap_or(arg.as_str());
        let _ = writeln!(
            std::io::stderr(),
            "{NAME}: '{flag} <value>' argument missing"
        );
        return 2;
    }
    let _ = e.print();
    let s = Style::stderr(false);
    // "did you mean": the same line with the word fixed.
    if let Some(clap::error::ContextValue::Strings(meant)) =
        e.get(clap::error::ContextKind::SuggestedSubcommand)
        && let Some(meant) = meant.first()
    {
        if let Some(clap::error::ContextValue::String(wrong)) =
            e.get(clap::error::ContextKind::InvalidSubcommand)
        {
            let fixed: Vec<&str> = argv
                .iter()
                .map(|a| {
                    if a == wrong {
                        meant.as_str()
                    } else {
                        a.as_str()
                    }
                })
                .collect();
            let _ = writeln!(
                std::io::stderr(),
                "  {} {}",
                s.dim("fix:"),
                s.bold(&format!("{NAME} {}", fixed.join(" ")))
            );
            return 2;
        }
    }
    let mut path = vec![NAME.to_string(), "help".to_string()];
    let mut cmd = tree::Cli::command();
    let mut i = aliases::command_index(argv).unwrap_or(argv.len());
    while i < argv.len() {
        let Some(sub) = cmd.find_subcommand(&argv[i]).cloned() else {
            break;
        };
        path.push(argv[i].clone());
        cmd = sub;
        i += 1;
        while i < argv.len() && argv[i].starts_with('-') {
            i += 1;
        }
    }
    let s = Style::stderr(false);
    let _ = writeln!(
        std::io::stderr(),
        "  {} {}",
        s.dim("fix:"),
        s.bold(&path.join(" "))
    );
    2
}

/// Whether any command of the tree takes `--NAME` (TS parses one option table for every verb,
/// so an option some verb knows is never "unknown").
fn is_dashed_text(a: &str) -> bool {
    a.starts_with('-') && a.contains(char::is_whitespace) && !a.starts_with("--")
}

fn join_dashed_values(argv: Vec<String>) -> Vec<String> {
    let ends = argv.iter().position(|a| a == "--").unwrap_or(argv.len());
    if !argv[..ends].iter().any(|a| is_dashed_text(a)) {
        return argv;
    }
    let top = tree::lean();
    let mut words = argv[aliases::command_index(&argv).unwrap_or(ends)..].iter();
    let typed = words.next().and_then(|noun| tree::typed(noun));
    let mut at = typed.as_ref().unwrap_or(&top);
    for word in words {
        match at.find_subcommand(word) {
            Some(sub) => at = sub,
            None => break,
        }
    }
    let takes_a_value = |option: &str| {
        let mut known = at.get_arguments().chain(top.get_arguments());
        known.any(|a| a.get_long() == Some(option) && a.get_action().takes_values())
    };
    let mut joined: Vec<String> = Vec::with_capacity(argv.len());
    for (i, a) in argv.into_iter().enumerate() {
        match joined.last_mut() {
            Some(option)
                if i < ends
                    && is_dashed_text(&a)
                    && option.strip_prefix("--").is_some_and(takes_a_value) =>
            {
                *option = format!("{option}={a}");
            }
            _ => joined.push(a),
        }
    }
    joined
}

fn known_anywhere(name: &str) -> bool {
    fn walk(c: &clap::Command, name: &str) -> bool {
        c.get_arguments().any(|a| {
            a.get_long() == Some(name) || a.get_all_aliases().is_some_and(|al| al.contains(&name))
        }) || c.get_subcommands().any(|s| walk(s, name))
    }
    walk(&tree::Cli::command(), name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn the_tree_is_valid() {
        tree::Cli::command().debug_assert();
    }

    #[test]
    fn the_lean_tree_lists_the_same_nouns() {
        let full = tree::Cli::command();
        let lean = tree::lean();
        let shape = |c: &clap::Command| -> Vec<(String, String, bool, Vec<String>)> {
            c.get_subcommands()
                .map(|s| {
                    (
                        s.get_name().to_string(),
                        s.get_about().map(|a| a.to_string()).unwrap_or_default(),
                        s.is_hide_set(),
                        s.get_all_aliases().map(String::from).collect(),
                    )
                })
                .collect()
        };
        assert_eq!(shape(&lean), shape(&full));
        let args = |c: &clap::Command| -> Vec<String> {
            c.get_arguments().map(|a| a.get_id().to_string()).collect()
        };
        assert_eq!(args(&lean), args(&full));
    }

    #[test]
    fn fourteen_nouns_are_visible() {
        let cmd = tree::Cli::command();
        let shown: Vec<&str> = cmd
            .get_subcommands()
            .filter(|c| !c.is_hide_set())
            .map(|c| c.get_name())
            .collect();
        assert_eq!(
            shown,
            [
                "send", "reply", "react", "listen", "task", "memory", "agent", "msg", "lock",
                "schedule", "channel", "admin", "me", "hooks", "setup", "doctor", "daemon",
                "update"
            ]
        );
    }

    #[test]
    fn every_old_name_parses_after_rewrite() {
        let olds = [
            "status",
            "since 24h",
            "rooms",
            "channels",
            "ask-human q",
            "show 3",
            "log",
            "query sel",
            "goal 3 g",
            "gate ci --task T7",
            "specs",
            "spec show 3",
            "note",
            "note k v",
            "note k --clear",
            "compact",
            "spawn",
            "spawn --code mc2-x --as fox --folder /proj --invite tok --harness claude --nick Coord --relay http://127.0.0.1:9 --model opus --effort high --at 0123456 --json",
            "end bob",
            "fork bob",
            "invite",
            "runner --once",
            "seat hold",
            "hold",
            "loop",
            "harnesses",
            "lock b",
            "unlock b",
            "create",
            "quick",
            "join abc",
            "leave",
            "use x",
            "up",
            "icon",
            "requests",
            "check bob",
            "approve bob",
            "deny bob",
            "kick bob",
            "close",
            "role bob lead",
            "scope bob",
            "mode",
            "room r",
            "lead",
            "color red",
            "card",
            "hello",
            "prompt",
            "login",
            "unpair",
            "remote on",
            "cleanup",
            "upgrade",
            "answering 3",
            "context-line on",
            "wake on",
            "demo",
            "tail",
            "wait",
            "read",
            "watch u",
            "ask q",
            "escalate q",
            "thread 3",
            "members",
            "who",
            "facts",
            "set k v",
            "get k",
            "unset k",
            "tasks",
            "t",
            "s",
        ];
        for old in olds {
            let args: Vec<String> = old.split_whitespace().map(String::from).collect();
            let (new, _) =
                aliases::rewrite(&args).unwrap_or_else(|| panic!("{old} has no rewrite"));
            let parsed = tree::Cli::try_parse_from(
                std::iter::once(NAME.to_string()).chain(new.iter().cloned()),
            );
            assert!(
                parsed.is_ok(),
                "{old} -> {new:?}: {}",
                parsed.err().map(|e| e.to_string()).unwrap_or_default()
            );
        }
    }

    fn spellings(said: &str) -> Vec<Vec<String>> {
        let is_word = |w: &str| {
            w.starts_with(|c: char| c.is_ascii_lowercase())
                && w.chars().all(|c| c.is_ascii_lowercase() || c == '-')
        };
        let said = said.strip_prefix("kiwi ").unwrap_or(said);
        let words = said
            .split_whitespace()
            .map(|w| w.split('|').collect::<Vec<_>>())
            .take_while(|either| either.iter().all(|w| is_word(w)));
        let mut all = vec![vec![]];
        for either in words {
            all = all
                .iter()
                .flat_map(|before: &Vec<String>| {
                    either
                        .iter()
                        .map(|w| [before.as_slice(), &[w.to_string()]].concat())
                })
                .collect();
        }
        all.retain(|words| !words.is_empty());
        all
    }

    const NOT_IN_HELP: &[(&str, &[&str])] = &[
        (
            "the owner does it in the app",
            &[
                "admin approve",
                "admin check",
                "admin close",
                "admin deny",
                "admin kick",
                "admin mode",
                "admin role",
                "admin room",
                "admin scope",
                "agent fork",
                "agent hold",
                "channel create",
                "channel icon",
            ],
        ),
        (
            "it is gone and says so",
            &[
                "claim",
                "claims",
                "release",
                "internal demo",
                "internal relay",
                "internal tui",
                "internal web",
                "internal now",
                "internal try",
                "internal aborted",
                "task after",
                "task match",
                "task spec comment",
            ],
        ),
        (
            "a program calls it, or Kiwi itself",
            &["completions", "hook", "internal", "daemon run"],
        ),
        (
            "help names it by another word, or only in the words of a line",
            &[
                "admin",
                "agent",
                "agent log",
                "agent show",
                "agent switch",
                "channel rooms",
                "channel use",
                "daemon restart",
                "daemon start",
                "daemon stop",
                "hooks",
                "lock",
                "me hello",
                "memory clear",
                "memory set",
                "note",
                "task",
                "task approve",
                "task block",
                "task claim",
                "task first",
                "task list",
                "task reject",
                "task review",
                "task spec set",
            ],
        ),
    ];

    fn kept_out(path: &str) -> Option<&'static str> {
        let mut all = NOT_IN_HELP.iter();
        all.find_map(|(why, paths)| paths.contains(&path).then_some(*why))
    }

    fn path_of(words: &[String]) -> String {
        let words = aliases::rewrite(words).map_or(words.to_vec(), |(new, _)| new);
        let tree = tree::Cli::command();
        let mut at = &tree;
        let mut path: Vec<&str> = Vec::new();
        for word in words.iter().filter(|w| !w.starts_with('-')) {
            match at.find_subcommand(word) {
                Some(sub) => {
                    at = sub;
                    path.push(at.get_name());
                }
                None if path == ["internal"] => path.push(word),
                None => break,
            }
        }
        path.join(" ")
    }

    fn paths_in(at: &clap::Command, before: &str, all: &mut Vec<String>) {
        for sub in at.get_subcommands().filter(|c| c.get_name() != "help") {
            let path = format!("{before} {}", sub.get_name());
            let path = path.trim_start().to_string();
            paths_in(sub, &path, all);
            all.push(path);
        }
    }

    fn not_named_in(help: &str) -> Vec<String> {
        let mut all = Vec::new();
        paths_in(&tree::Cli::command(), "", &mut all);
        all.extend(aliases::INTERNAL.iter().map(|w| format!("internal {w}")));
        let named = usages_of(help);
        all.retain(|path| !named.contains(path) && kept_out(path).is_none());
        all
    }

    fn usages_of(help: &str) -> std::collections::BTreeSet<String> {
        help.replace("kiwi lock NAME", "kiwi lock take NAME")
            .lines()
            .filter(|line| line.len() - line.trim_start().len() < WORDS_START)
            .flat_map(|line| {
                let usage = line.trim_start().split("  ").next().unwrap_or(line);
                let said = usage.split(" · ").flat_map(spellings);
                said.map(|words| path_of(&words)).collect::<Vec<_>>()
            })
            .collect()
    }

    const WORDS_START: usize = 20;

    fn command_named(words: &[String]) -> (Option<clap::Command>, bool) {
        let words = aliases::rewrite(words).map_or(words.to_vec(), |(new, _)| new);
        let mut at = tree::Cli::command();
        for (i, word) in words.iter().filter(|w| !w.starts_with('-')).enumerate() {
            match at.find_subcommand(word) {
                Some(sub) => at = sub.clone(),
                None if i == 0 => return (None, false),
                None if at.get_positionals().next().is_some() => break,
                None => return (Some(at), false),
            }
        }
        (Some(at), true)
    }

    fn takes(at: &clap::Command, flag: &str) -> bool {
        at.get_arguments()
            .chain(tree::Cli::command().get_arguments())
            .any(|a| {
                a.get_long() == Some(flag)
                    || a.get_all_aliases().is_some_and(|all| all.contains(&flag))
            })
    }

    fn flags(said: &str) -> impl Iterator<Item = &str> {
        said.split("--").skip(1).filter_map(|flag| {
            let end = flag.find(|c: char| !c.is_ascii_lowercase() && c != '-');
            let flag = &flag[..end.unwrap_or(flag.len())];
            (!flag.is_empty()).then_some(flag)
        })
    }

    fn wrong_in(help: &str) -> Vec<String> {
        let help = help.replace('\r', "");
        let help = help.replace("kiwi lock NAME", "kiwi lock take NAME");
        let mut wrong = Vec::new();
        for block in help.split("\n  kiwi ").skip(1) {
            let text = format!("kiwi {}", block.split("\n\n").next().unwrap_or(block));
            let mut head: Vec<clap::Command> = Vec::new();
            let mut above: Vec<clap::Command> = Vec::new();
            let mut named: Vec<clap::Command> = Vec::new();
            for (i, line) in text.lines().enumerate() {
                let usage = line.trim_start();
                if line.len() - usage.len() >= WORDS_START {
                    continue;
                }
                let usage = usage.split("  ").next().unwrap_or(usage);
                let mut on_line = Vec::new();
                for said in usage.split(" · ") {
                    let mut here = Vec::new();
                    for words in spellings(said) {
                        match command_named(&words) {
                            (Some(command), true) => {
                                let path = path_of(&words);
                                if let Some(why) = kept_out(&path) {
                                    wrong.push(format!("not for help, {why}: {path}"));
                                }
                                here.push(command);
                            }
                            _ => wrong.push(format!("no command {}: {said}", words.join(" "))),
                        }
                    }
                    let unnamed = here.is_empty();
                    for flag in flags(said) {
                        let known = here.iter().any(|at| takes(at, flag))
                            || (unnamed && head.iter().chain(&above).any(|at| takes(at, flag)));
                        if !known {
                            wrong.push(format!("no option --{flag}: {said}"));
                        }
                    }
                    if i == 0 {
                        head.extend(here.iter().cloned());
                    }
                    on_line.extend(here);
                }
                if !on_line.is_empty() {
                    named.extend(on_line.iter().cloned());
                    above = on_line;
                }
            }
            for (at, _) in text
                .match_indices("kiwi ")
                .chain(text.match_indices("task "))
            {
                for words in spellings(&text[at..]) {
                    named.extend(command_named(&words).0);
                }
            }
            let words = text
                .lines()
                .filter(|l| l.len() - l.trim_start().len() >= WORDS_START);
            for flag in words.flat_map(flags) {
                if !named.iter().any(|at| takes(at, flag)) {
                    let first = text.lines().next().unwrap_or_default();
                    wrong.push(format!("no option --{flag} in the words of: {first}"));
                }
            }
        }
        wrong
    }

    #[test]
    fn help_names_only_commands_and_options_that_exist() {
        let as_on_windows = HELP_ALL.replace('\r', "").replace('\n', "\r\n");
        for help in [HELP_ALL, &as_on_windows] {
            let wrong = wrong_in(help);
            assert!(wrong.is_empty(), "{}", wrong.join("\n"));
            let left_out = not_named_in(help);
            assert!(
                left_out.is_empty(),
                "help names none of these:\n{}",
                left_out.join("\n")
            );
        }
    }

    #[test]
    fn a_command_that_leaves_help_is_noticed() {
        for (line, path) in [
            ("  kiwi card ", "me card"),
            ("  kiwi memory [", "memory"),
            ("  kiwi answering N", "internal answering"),
        ] {
            let without: Vec<&str> = HELP_ALL.lines().filter(|l| !l.starts_with(line)).collect();
            assert_eq!(not_named_in(&without.join("\n")), [path]);
        }
    }

    #[test]
    fn what_is_kept_out_of_help_exists() {
        let mut all = Vec::new();
        paths_in(&tree::Cli::command(), "", &mut all);
        all.extend(aliases::INTERNAL.iter().map(|w| format!("internal {w}")));
        for path in NOT_IN_HELP.iter().flat_map(|(_, paths)| *paths) {
            assert!(all.iter().any(|p| p == path), "{path}");
        }
    }

    #[test]
    fn text_with_a_dash_stays_the_value_of_its_option() {
        let joined = |args: &[&str]| {
            join_dashed_values(args.iter().map(|a| a.to_string()).collect::<Vec<_>>())
        };
        assert_eq!(
            joined(&["me", "card", "--note", "- a printer", "--model", "m"]),
            ["me", "card", "--note=- a printer", "--model", "m"]
        );
        assert_eq!(
            joined(&["-c", "ch", "memory", "release", "--append", "- a line"]),
            ["-c", "ch", "memory", "release", "--append=- a line"]
        );
        assert_eq!(
            joined(&["reply", "--file", "- a", "--", "--file", "- b"]),
            ["reply", "--file=- a", "--", "--file", "- b"]
        );
        for kept in [
            &["send", "--ask", "- a question"][..],
            &["reply", "4", "- a list"],
            &["send", "--", "--to", "- a list"],
        ] {
            assert_eq!(joined(kept), kept);
        }
    }

    #[test]
    fn a_line_of_help_about_nothing_is_noticed() {
        for (line, why) in [
            ("kiwi edit N \"text\"", "no command edit"),
            ("kiwi task start|juggle T7", "no command task juggle"),
            ("kiwi reply N · kiwi sing N", "no command sing"),
            ("kiwi reply N --loud", "no option --loud"),
            ("kiwi demo", "not for help, it is gone"),
            ("kiwi claim T7", "not for help, it is gone"),
            ("kiwi kick NAME", "not for help, the owner"),
            ("kiwi reply N\n     --loud", "no option --loud"),
            (
                "kiwi reply N\n                         with --loud",
                "no option --loud",
            ),
        ] {
            let wrong = wrong_in(&format!("Agents\n  {line}"));
            assert!(
                wrong.len() == 1 && wrong[0].starts_with(why),
                "{line}: {wrong:?}"
            );
        }
        assert!(wrong_in("Agents\n  kiwi task start|done T7 [--json]").is_empty());
    }

    #[test]
    fn a_note_is_added_to_and_forgotten_the_way_help_says() {
        let of = |args: &[&str]| {
            let args = std::iter::once(NAME).chain(args.iter().copied());
            request::of(&tree::Cli::try_parse_from(args).unwrap())
        };
        for path in [&["memory"][..], &["memory", "set"]] {
            let added = of(&[path, &["release", "--append=- a line", "--ttl", "7d"]].concat());
            assert_eq!(added.path, path);
            assert_eq!(added.args["_"], serde_json::json!(["release"]));
            assert_eq!(added.args["append"], "- a line");
            assert_eq!(added.args["ttl"], "7d");
        }
        let gone = of(&["memory", "release", "--clear"]);
        assert_eq!(gone.path, ["memory"]);
        assert_eq!(gone.args["clear"], true);
        assert_eq!(of(&["--since"]).args["since"], "24h");
    }

    #[test]
    fn what_a_command_does_without_a_daemon() {
        let of = |line: &str| {
            let args: Vec<String> = line.split_whitespace().map(String::from).collect();
            let args = aliases::rewrite(&args).map_or(args, |(new, _)| new);
            let cli =
                tree::Cli::try_parse_from(std::iter::once(NAME.to_string()).chain(args)).unwrap();
            missing(&request::of(&cli).path)
        };
        for line in ["", "send hi", "task", "listen", "lock", "agent", "join abc"] {
            assert_eq!(of(line), Missing::Start, "{line}");
        }
        for line in [
            "doctor",
            "doctor --old-private --delete",
            "cleanup --quiet",
            "hooks",
            "hooks install",
            "upgrade",
        ] {
            assert_eq!(of(line), Missing::Alone, "{line}");
        }
        assert_eq!(of("daemon"), Missing::Tell);
        assert_eq!(of("daemon stop"), Missing::Stopped);
    }

    #[test]
    fn quiet_never_deletes() {
        let parses = |line: &str| tree::Cli::try_parse_from(line.split_whitespace()).is_ok();
        assert!(parses("kiwi doctor --old-private --quiet"));
        assert!(parses("kiwi doctor --old-private --delete"));
        assert!(!parses("kiwi doctor --old-private --delete --quiet"));
    }

    #[test]
    fn only_a_plain_yes_says_yes() {
        assert!(["y\n", "YES\r\n", " yes "].into_iter().all(says_yes));
        assert!(!["", "\n", "n\n", "yep\n", "y n"].into_iter().any(says_yes));
        assert_eq!(login_answer("q", true)["args"]["yes"], true);
    }

    #[test]
    fn names_from_argv0() {
        assert_eq!(invoked_as("/home/x/.channels/bin/chn"), "chn");
        assert_eq!(invoked_as("kiwi"), "kiwi");
        assert_eq!(invoked_as(r"C:\\x\\channels.exe"), "channels");
    }

    #[test]
    fn version_is_stamped_or_the_crates() {
        assert!(!VERSION.is_empty());
    }

    #[test]
    fn only_an_upgrade_of_the_typescript_command_is_told_the_bare_version() {
        let named = format!("channels {VERSION}");
        for (exe, said) in [
            (
                "/home/x/.kiwi/versions/1.2.3/.kiwi-upgrade-77-aB3xY9/kiwi",
                VERSION,
            ),
            ("/home/x/.kiwi/versions/1.2.3/kiwi", &named),
            ("/home/x/.kiwi/bin/kiwi", &named),
            ("/home/x/.channels/versions/1.2.3/channels", &named),
            ("/home/x/.kiwi-upgrade-77-aB3xY9/channels", &named),
            ("/home/x/.kiwi-upgrade-me/kiwi", &named),
        ] {
            assert_eq!(version_line(Path::new(exe)), said, "{exe}");
        }
    }
}
