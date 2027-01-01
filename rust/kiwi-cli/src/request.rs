//! The parsed command tree as the daemon's `cmd` request: the path of words,
//! named options by their flag spelling, positionals in order under `"_"`.

use crate::tree::Cli;
use clap::CommandFactory;
use kiwi_ipc::CmdParams;
use serde_json::{Map, Value};
use std::io::{IsTerminal, Read};
use std::sync::OnceLock;

/// The tag fields the tree's enums carry, outermost first.
const TAGS: &[&str] = &["noun", "sub", "spec"];

/// Environment the daemon needs to know who's asking and from where.
const ENV_PREFIXES: &[&str] = &[
    "CHANNELS_",
    "KIWI_",
    // CLAUDECODE has no underscore.
    "CLAUDE",
    "CODEX_",
    "GEMINI_",
    "CURSOR_",
    "GROK_",
    "KIMI_",
    "MIMO_",
    "ZCODE_",
    "PI_",
    "AGY_",
    "ANTIGRAVITY_",
    "MIMOCODE",
    "OPENCODE_",
];
const ENV_NAMES: &[&str] = &[
    "TMUX",
    "TMUX_PANE",
    "TERM",
    "TERM_PROGRAM",
    "SSH_CONNECTION",
    "AI_AGENT",
    "NO_COLOR",
    "PATH",
    "PATHEXT",
    "HOME",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "MINIMAX_DATA_DIR",
    "MAVIS_DATA_DIR",
    "MAVIS_PROFILE",
];
/// Never sent: secrets that happen to share a prefix.
const ENV_NEVER: &[&str] = &["KEY", "TOKEN", "SECRET", "PASSWORD"];
/// Sent despite ENV_NEVER: the seat a `kiwi run` or `kiwi up` agent holds. The daemon
/// (same user, private socket) tells a headless or launched session by it.
const ENV_SEAT: &[&str] = &["KIWI_SEAT_TOKEN", "CHANNELS_SEAT_TOKEN"];

/// The CLI's own pid, sent as `CHANNELS_CALLER_PID`. The daemon walks up from it to find the
/// harness that ran this command (`here()` in the TypeScript CLI read the same chain).
pub const CALLER_PID: &str = "CHANNELS_CALLER_PID";
static STARTED: OnceLock<String> = OnceLock::new();

fn sent(k: &str) -> bool {
    let wanted = ENV_NAMES.contains(&k) || ENV_PREFIXES.iter().any(|p| k.starts_with(p));
    ENV_SEAT.contains(&k) || (wanted && !ENV_NEVER.iter().any(|n| k.contains(n)))
}

pub fn env() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert(
        CALLER_PID.into(),
        Value::String(std::process::id().to_string()),
    );
    for (k, v) in std::env::vars_os() {
        let (Some(k), Some(v)) = (k.to_str(), v.to_str()) else {
            continue;
        };
        if sent(k) {
            m.insert(k.to_string(), Value::String(v.to_string()));
        }
    }
    m
}

pub(crate) fn note_start() {
    let _ = STARTED.set(kiwi_ipc::reads_at(&crate::client::home()));
}

fn started_env() -> Map<String, Value> {
    let mut m = env();
    m.remove(kiwi_ipc::READS);
    m.remove(kiwi_ipc::TERMINAL);
    if let Some(terminal) = crate::terminal::shown_on() {
        m.insert(kiwi_ipc::TERMINAL.into(), Value::String(terminal));
    }
    if let Some(reads) = STARTED.get() {
        m.insert(kiwi_ipc::READS.into(), Value::String(reads.clone()));
    }
    m
}

/// Commands whose text comes from stdin when it isn't given (as today).
fn reads_stdin(path: &[String], args: &Map<String, Value>) -> bool {
    let p: Vec<&str> = path.iter().map(String::as_str).collect();
    let field = match p.as_slice() {
        ["send"] | ["reply"] => "text",
        ["memory", "set"] => "value",
        ["memory"] | ["note"]
            if args.get("key").is_some_and(|v| !v.is_null())
                && !args.get("clear").is_some_and(|v| v == &Value::Bool(true)) =>
        {
            "value"
        }
        ["msg", "query"] => "sql",
        ["task", "spec", "write" | "set"] => "text",
        ["task", "add"] => {
            let has_title = args
                .get("_")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty());
            let has_file = args.get("file").is_some_and(|v| !v.is_null());
            let has_issue = args.get("issue").is_some_and(|v| !v.is_null());
            return !has_title && !has_file && !has_issue;
        }
        _ => return false,
    };
    let given = |k: &str| {
        args.get(k)
            .is_some_and(|v| !v.is_null() && !is_dash(path, v))
    };
    !given(field) && !given("file") && !given("append")
}

#[cfg(test)]
pub fn of(cli: &Cli) -> CmdParams {
    params_of(cli, &Cli::command(), None, || None)
}

pub fn of_in_matches(
    cli: &Cli,
    tree: &clap::Command,
    matches: Option<&clap::ArgMatches>,
) -> CmdParams {
    params_of(cli, tree, matches, piped)
}

fn piped() -> Option<String> {
    let mut stdin = std::io::stdin();
    let mut text = String::new();
    (!stdin.is_terminal() && stdin.read_to_string(&mut text).is_ok()).then_some(text)
}

fn params_of(
    cli: &Cli,
    tree: &clap::Command,
    matches: Option<&clap::ArgMatches>,
    stdin: impl FnOnce() -> Option<String>,
) -> CmdParams {
    let mut v = match serde_json::to_value(cli) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    };
    let noun = match v.remove("noun") {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    };
    let global = match v.remove("global") {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    };
    // Bare `kiwi`: the dashboard's own flags. Otherwise the noun's.
    let stream = cli.noun.is_none() && cli.dash.watch;
    v.remove("watch");
    let mut fields = if cli.noun.is_some() { noun } else { v };

    let mut path = Vec::new();
    for tag in TAGS {
        if let Some(Value::String(word)) = fields.remove(*tag) {
            path.push(word);
        }
    }
    let positional = positionals_in(tree, &path);
    let mut args = Map::new();
    let mut rest = Vec::new();
    for id in &positional {
        match fields.remove(id) {
            Some(Value::Array(items)) => rest.extend(items),
            Some(Value::Null) | None => {}
            Some(x) => rest.push(x),
        }
    }
    for (k, val) in fields.into_iter().chain(global) {
        if matches!(val, Value::Null | Value::Bool(false))
            || val.as_array().is_some_and(Vec::is_empty)
        {
            continue;
        }
        args.insert(k.replace('_', "-"), val);
    }
    // `spec write N -`: the daemon reads the words after N first, so drop the dash.
    if rest.len() > 1 && rest.last().is_some_and(|v| is_dash(&path, v)) {
        rest.pop();
    }
    // Positionals also stay readable by name for the daemon's convenience.
    if !rest.is_empty() {
        args.insert("_".into(), Value::Array(rest));
    }
    if let Some(m) = matches
        && path.len() == 2
        && path[0] == "task"
        && path[1] == "add"
        && let Some(sub) = m
            .subcommand_matches("task")
            .and_then(|t| t.subcommand_matches("add"))
    {
        let mut ordered: Vec<(usize, &str, String)> = Vec::new();
        for name in ["then", "by", "wait", "run", "expect", "answered"] {
            if let (Some(idxs), Some(vals)) = (sub.indices_of(name), sub.get_many::<String>(name)) {
                for (i, v) in idxs.zip(vals) {
                    ordered.push((i, name, v.clone()));
                }
            }
        }
        ordered.sort_by_key(|(i, _, _)| *i);
        if !ordered.is_empty() {
            args.insert(
                "options-in-order".into(),
                Value::Array(
                    ordered
                        .into_iter()
                        .map(|(_, k, v)| serde_json::json!([k, v]))
                        .collect(),
                ),
            );
        }
    }
    if reads_stdin(&path, &named(&args, &positional))
        && let Some(text) = stdin().filter(|text| !text.is_empty())
    {
        args.insert("stdin".into(), Value::String(text));
    }
    CmdParams {
        path,
        args,
        cwd: std::env::current_dir().unwrap_or_default(),
        env: started_env(),
        json: cli.global.json,
        stream,
    }
}

/// A spec's text of `-` means "read stdin".
fn is_dash(path: &[String], v: &Value) -> bool {
    path.len() == 3 && path[1] == "spec" && v.as_str() == Some("-")
}

/// The positional values by their field name, for the stdin rule.
fn named(args: &Map<String, Value>, ids: &[String]) -> Map<String, Value> {
    let mut m = args.clone();
    if let Some(Value::Array(items)) = args.get("_") {
        for (id, v) in ids.iter().zip(items) {
            m.insert(id.clone(), v.clone());
        }
    }
    m
}

/// The positional argument ids of the command at `path`, in order.
pub fn positionals(path: &[String]) -> Vec<String> {
    positionals_in(&Cli::command(), path)
}

pub fn positionals_in(tree: &clap::Command, path: &[String]) -> Vec<String> {
    let mut cmd = tree;
    for word in path {
        match cmd.find_subcommand(word) {
            Some(sub) => cmd = sub,
            None => return vec![],
        }
    }
    cmd.get_positionals()
        .map(|a| a.get_id().to_string())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    fn req(line: &str) -> CmdParams {
        let mut argv = vec!["channels"];
        argv.extend(line.split_whitespace());
        of(&Cli::try_parse_from(argv).unwrap())
    }

    /// Parse with the lean tree, as `run` does.
    fn lean_req(line: &str) -> CmdParams {
        let mut argv = vec!["channels"];
        argv.extend(line.split_whitespace());
        let mut tree = crate::tree::lean();
        let m = tree.try_get_matches_from_mut(argv).unwrap();
        let cli = <Cli as clap::FromArgMatches>::from_arg_matches(&m).unwrap();
        params_of(&cli, &tree, None, || None)
    }

    #[test]
    fn lean_tree_makes_the_same_requests() {
        for line in [
            "-w --since 24h",
            "task add Fix --ask 12 --start --then merge",
            "task spec tick 4 words --undo",
            "-c ch --as bob --json msg -n 5",
            "agent runner --dry-run",
            "task steps T7 skip 3 why",
            "lock take build --ttl 5m",
            "internal answering 5 --as bob --json",
            "memory set k v",
            "update",
            "upgrade --check",
        ] {
            let (a, b) = (req(line), lean_req(line));
            assert_eq!(
                (&a.path, &a.args, a.json, a.stream),
                (&b.path, &b.args, b.json, b.stream),
                "{line}"
            );
        }
    }

    #[test]
    fn dashboard() {
        let r = req("-w --since 24h");
        assert!(r.path.is_empty());
        assert!(r.stream);
        assert_eq!(r.args["since"], "24h");
        assert!(!r.args.contains_key("watch"));
    }

    #[test]
    fn nouns_and_subcommands() {
        let r = req("task add Fix --ask 12 --start --then merge");
        assert_eq!(r.path, ["task", "add"]);
        assert_eq!(r.args["_"], serde_json::json!(["Fix"]));
        assert_eq!(r.args["ask"], "12");
        assert_eq!(r.args["start"], true);
        assert_eq!(r.args["then"], serde_json::json!(["merge"]));
        assert!(!r.args.contains_key("owner"));

        let r = req("task");
        assert_eq!(r.path, ["task"]);
        assert!(r.args.is_empty());

        let r = req("task spec tick 4 words --undo");
        assert_eq!(r.path, ["task", "spec", "tick"]);
        assert_eq!(r.args["_"], serde_json::json!(["4", "words"]));
        assert_eq!(r.args["undo"], true);

        let r = req("agent runner --dry-run");
        assert_eq!(r.path, ["agent", "runner"]);
        assert_eq!(r.args["dry-run"], true);

        let r = req("task steps T7 skip 3 why");
        assert_eq!(r.args["_"], serde_json::json!(["T7", "skip", "3", "why"]));
    }

    #[test]
    fn globals_and_json() {
        let r = req("-c ch --as bob --json msg -n 5");
        assert_eq!(r.path, ["msg"]);
        assert_eq!(r.args["channel"], "ch");
        assert_eq!(r.args["as"], "bob");
        assert_eq!(r.args["count"], 5);
        assert!(r.json);
    }

    #[test]
    fn an_internal_command_takes_the_options_every_command_has() {
        let r = req("internal answering 5 -c ch --as bob --relay http://r --json");
        assert_eq!(r.path, ["internal"]);
        assert_eq!(r.args["_"], serde_json::json!(["answering", "5"]));
        for (option, said) in [("channel", "ch"), ("as", "bob"), ("relay", "http://r")] {
            assert_eq!(r.args[option], said, "{option}");
        }
        assert!(r.json);
        assert!(Cli::try_parse_from(["kiwi", "internal", "context-line", "on", "--x"]).is_err());
    }

    #[test]
    fn a_note_that_has_its_text_or_goes_leaves_stdin_alone() {
        let asks = |line: &str| {
            let cli = Cli::try_parse_from(line.split_whitespace()).unwrap();
            let params = params_of(&cli, &Cli::command(), None, || Some("piped".into()));
            params.args.contains_key("stdin")
        };
        assert!(asks("kiwi memory release"));
        assert!(asks("kiwi memory set release"));
        assert!(!asks("kiwi memory release --append more"));
        assert!(!asks("kiwi memory set release --append more"));
        assert!(!asks("kiwi memory release --file note.md"));
        assert!(!asks("kiwi memory release --clear"));
    }

    #[test]
    fn spec_write_and_set_take_text_or_stdin() {
        for verb in ["write", "set"] {
            let r = req(&format!("task spec {verb} 4 hello --file s.md"));
            assert_eq!(r.path, ["task", "spec", verb]);
            assert_eq!(r.args["_"], serde_json::json!(["4", "hello"]));
            assert_eq!(r.args["file"], "s.md");
            let path: Vec<String> = r.path.clone();
            let args = |v: Value| {
                let mut m = Map::new();
                m.insert("n".into(), "4".into());
                if !v.is_null() {
                    m.insert("text".into(), v);
                }
                m
            };
            assert!(reads_stdin(&path, &args(Value::Null)));
            assert!(reads_stdin(&path, &args("-".into())));
            assert!(!reads_stdin(&path, &args("words".into())));
            let mut with_file = args(Value::Null);
            with_file.insert("file".into(), "s.md".into());
            assert!(!reads_stdin(&path, &with_file));
        }
        // `-` is stdin, not the spec's text: the daemon sees only N.
        assert_eq!(
            req("task spec write 4 -").args["_"],
            serde_json::json!(["4"])
        );
        assert_eq!(req("task spec set 4 -").args["_"], serde_json::json!(["4"]));
    }

    #[test]
    fn piped_text_goes_with_a_command_that_has_none_of_its_own() {
        let given = |line: &str, text: Option<&str>| {
            let argv = std::iter::once("channels").chain(line.split_whitespace());
            let cli = Cli::try_parse_from(argv).unwrap();
            let params = params_of(&cli, &Cli::command(), None, || text.map(str::to_owned));
            params.args.get("stdin").cloned()
        };
        assert_eq!(
            given("task spec write 4 -", Some("the plan")),
            Some("the plan".into())
        );
        assert_eq!(given("task spec write 4 -", Some("")), None);
        assert_eq!(given("task spec write 4 -", None), None);
        assert_eq!(given("task spec write 4 words", Some("the plan")), None);
    }

    #[test]
    fn the_daemon_learns_where_each_harness_keeps_its_files() {
        [
            "CLAUDE_CONFIG_DIR",
            "CODEX_HOME",
            "GROK_HOME",
            "XDG_DATA_HOME",
            "KIMI_CODE_HOME",
            "MIMOCODE_HOME",
            "ANTIGRAVITY_APP_DATA_DIR",
            "PI_CODING_AGENT_DIR",
            "MINIMAX_DATA_DIR",
            "MAVIS_DATA_DIR",
            "MAVIS_PROFILE",
        ]
        .into_iter()
        .for_each(|k| assert!(sent(k), "{k}"));
        assert!(!sent("MINIMAX_API_KEY"));
    }

    #[test]
    fn env_keeps_secrets_out() {
        let m = env();
        assert!(m.keys().all(|k| !k.contains("TOKEN") && !k.contains("KEY")));
    }

    #[test]
    fn spawn_from_app_flags_round_trip() {
        let r = req(
            "agent spawn --code mc2-abc --as fox --folder /proj --invite tok --harness claude --nick Coordinator --relay http://127.0.0.1:9 --model opus --effort high --at 0123456 --json",
        );
        assert_eq!(r.path, ["agent", "spawn"]);
        assert!(r.json);
        assert_eq!(r.args["code"], "mc2-abc");
        assert_eq!(r.args["as"], "fox");
        assert_eq!(r.args["folder"], "/proj");
        assert_eq!(r.args["invite"], "tok");
        assert_eq!(r.args["harness"], "claude");
        assert_eq!(r.args["nick"], "Coordinator");
        assert_eq!(r.args["relay"], "http://127.0.0.1:9");
        assert_eq!(r.args["model"], "opus");
        assert_eq!(r.args["effort"], "high");
        assert_eq!(r.args["at"], "0123456");
    }

    #[test]
    fn run_switch_and_hooks_status_round_trip() {
        let r = req("run --stop --code mc2-parity --as parity-fox --json");
        assert_eq!(r.path, ["run"]);
        assert!(r.json);
        assert_eq!(r.args["stop"], true);
        assert_eq!(r.args["code"], "mc2-parity");
        assert_eq!(r.args["as"], "parity-fox");

        let r = req("run --switch codex --code mc2-parity --as parity-fox --model gpt-5 --json");
        assert_eq!(r.path, ["run"]);
        assert!(r.json);
        assert_eq!(r.args["switch"], "codex");
        assert_eq!(r.args["code"], "mc2-parity");
        assert_eq!(r.args["as"], "parity-fox");
        assert_eq!(r.args["model"], "gpt-5");

        let r = req("run --revive --json");
        assert_eq!(r.path, ["run"]);
        assert!(r.json);
        assert_eq!(r.args["revive"], true);

        let r = req("agent switch fox --harness codex --model gpt-5 --effort high");
        assert_eq!(r.path, ["agent", "switch"]);
        assert_eq!(r.args["_"], serde_json::json!(["fox"]));
        assert_eq!(r.args["harness"], "codex");
        assert_eq!(r.args["model"], "gpt-5");
        assert_eq!(r.args["effort"], "high");

        let r = req("hooks status");
        assert_eq!(r.path, ["hooks", "status"]);
        assert!(r.args.is_empty());

        let r = req("hooks status agy --json");
        assert_eq!(r.path, ["hooks", "status"]);
        assert!(r.json);
        assert_eq!(r.args["_"], serde_json::json!(["agy"]));
    }
}
