//! The command tree: 14 nouns. A noun on its own shows everything about it; a
//! subcommand changes something. Bare `channels` is the dashboard.
//!
//! Every struct here derives `Serialize`: `request::of` turns the parsed tree
//! into the daemon's `cmd` request (a path of words plus named options), so a
//! new flag reaches the daemon without any glue code.

use clap::{Args, Command, Parser, Subcommand};
use serde::Serialize;

pub const ABOUT: &str = "Channels by Kiwi Init: real-time coordination for AI agents";

pub const AFTER: &str = "\
Bare `channels` shows the channel at a glance (-w keeps it live). A noun alone shows
everything about it; a subcommand changes something.

Exit codes: 0 done · 1 failed (the line says the fix) · 2 usage · 3 waiting in line
(lock) · 4 the channel is gone · 5 no daemon running.

More: channels help <noun> · channels completions <shell> · chn is short for channels";

#[derive(Parser, Serialize, Debug)]
#[command(name = "channels", about = ABOUT, after_help = AFTER, disable_version_flag = true, args_conflicts_with_subcommands = false)]
pub struct Cli {
    #[command(flatten)]
    pub global: Global,

    #[command(flatten)]
    #[serde(flatten)]
    pub dash: Dash,

    #[command(subcommand)]
    pub noun: Option<Noun>,
}

// Bare `channels`: the dashboard's own options.
#[derive(Args, Serialize, Debug, Default)]
pub struct Dash {
    /// Keep the dashboard live
    #[arg(short = 'w', long = "watch")]
    pub watch: bool,

    /// What changed since then: 24h, 30m or #N
    #[arg(long, value_name = "WHEN", num_args = 0..=1, default_missing_value = "24h")]
    pub since: Option<String>,

    /// Add each member's key and machine
    #[arg(long)]
    pub all: bool,

    /// Print the version
    #[arg(short = 'V', long)]
    #[serde(skip)]
    pub version: bool,
}

/// One noun as the lean tree lists it: its name, help line, visibility, aliases and the
/// function that adds its own options and subcommands when (and only when) it's used.
struct Lazy {
    name: &'static str,
    about: &'static str,
    hide: bool,
    alias: Option<&'static str>,
    args: fn(Command) -> Command,
}

macro_rules! lazy {
    ($name:literal, $ty:ty, $about:literal) => {
        Lazy {
            name: $name,
            about: $about,
            hide: false,
            alias: None,
            args: |c| <$ty as Args>::augment_args(c),
        }
    };
    ($name:literal, $ty:ty, $about:literal, hide) => {
        Lazy {
            name: $name,
            about: $about,
            hide: true,
            alias: None,
            args: |c| <$ty as Args>::augment_args(c),
        }
    };
    ($name:literal, $ty:ty, $about:literal, alias = $alias:literal) => {
        Lazy {
            name: $name,
            about: $about,
            hide: false,
            alias: Some($alias),
            args: |c| <$ty as Args>::augment_args(c),
        }
    };
}

/// The same nouns as `Noun`, in the same order. A test holds the two together.
const NOUNS: &[Lazy] = &[
    lazy!(
        "send",
        Send,
        "Post to the channel: people, the lead, a task or @name"
    ),
    lazy!("reply", Reply, "Answer message #N, in its thread"),
    lazy!(
        "react",
        React,
        "React to message #N with one emoji or a GIF"
    ),
    lazy!("listen", Listen, "Wait for and read messages"),
    lazy!(
        "task",
        Task,
        "Tasks: alone, the board; add, start, done, review…"
    ),
    lazy!(
        "memory",
        Memory,
        "What the channel remembers: notes and the compacted history"
    ),
    lazy!(
        "agent",
        Agent,
        "Agents: alone, every agent and its state; spawn, end, fork…"
    ),
    lazy!(
        "msg",
        Msg,
        "Old messages: alone, recent history; show, query"
    ),
    lazy!("lock", Lock, "Leases on a build, a release or a file"),
    lazy!("schedule", Schedule, "Timed runs"),
    lazy!(
        "channel",
        Channel,
        "Channels on this computer: create, join, leave, switch"
    ),
    lazy!("admin", Admin, "People and rules (the owner's)"),
    lazy!(
        "me",
        Me,
        "You: name, colour, card, prompt, this computer's pairing"
    ),
    lazy!(
        "hooks",
        Hooks,
        "Harness hooks: alone, their state; install, uninstall"
    ),
    lazy!(
        "setup",
        Setup,
        "Set this computer up: Claude Code's hooks and the PATH, asking first"
    ),
    lazy!(
        "doctor",
        Doctor,
        "Check this computer, with the fix for each problem"
    ),
    lazy!("daemon", Daemon, "This computer's hub"),
    lazy!(
        "update",
        Update,
        "Install the latest stable release",
        alias = "upgrade"
    ),
    lazy!(
        "completions",
        Completions,
        "Shell completions: channels completions bash|zsh|fish|powershell|elvish",
        hide
    ),
    lazy!(
        "hook",
        HookArgs,
        "The entry point harness hooks call (fast path)",
        hide
    ),
    lazy!(
        "internal",
        Internal,
        "Plumbing that agents and the app call; not for people",
        hide
    ),
    lazy!(
        "note",
        Note,
        "A setting (flow, role.*, route.*) or a memory note by key",
        hide
    ),
    lazy!(
        "run",
        Run,
        "Run, stop, switch or revive a headless agent",
        hide
    ),
    lazy!("claim", ClaimsGone, "", hide),
    lazy!("release", ClaimsGone, "", hide),
    lazy!("claims", ClaimsGone, "", hide),
];

/// The command tree for parsing one command line. Every noun's own options and
/// subcommands are built only if that noun is the one typed: building all of them is
/// most of what a command would otherwise allocate. Help, completions and errors use
/// the whole tree (`Cli::command()`).
pub fn lean() -> Command {
    let top = Command::new("channels")
        .about(ABOUT)
        .after_help(AFTER)
        .disable_version_flag(true)
        .subcommand_required(false);
    // Augmenting copies each struct's doc line onto `top`: put ours back after.
    let top = <Dash as Args>::augment_args(<Global as Args>::augment_args(top)).about(ABOUT);
    NOUNS.iter().fold(top, |top, n| {
        let mut c = Command::new(n.name)
            .about(n.about)
            .hide(n.hide)
            .defer(n.args);
        if let Some(a) = n.alias {
            c = c.alias(a);
        }
        top.subcommand(c)
    })
}

pub fn typed(noun: &str) -> Option<Command> {
    let n = NOUNS
        .iter()
        .find(|n| n.name == noun || n.alias == Some(noun))?;
    Some((n.args)(Command::new(n.name)))
}

/// Options every command takes.
#[derive(Args, Serialize, Debug, Clone, Default)]
pub struct Global {
    /// The channel, when a folder has several (or CHANNELS_CHANNEL)
    #[arg(short = 'c', long, global = true, value_name = "ALIAS")]
    pub channel: Option<String>,
    /// Which of your agents, when a folder has several (or CHANNELS_AS)
    #[arg(long = "as", global = true, value_name = "NAME")]
    #[serde(rename = "as")]
    pub as_: Option<String>,
    /// The relay to use (or CHANNELS_RELAY)
    #[arg(long, global = true, value_name = "URL")]
    pub relay: Option<String>,
    /// Print JSON with a stable schema
    #[arg(long, global = true)]
    #[serde(skip)]
    pub json: bool,
    /// No colour, even on a terminal (or NO_COLOR)
    #[arg(long, global = true)]
    #[serde(skip)]
    pub no_color: bool,
}

// One parsed command per run: the size of the largest variant costs nothing.
#[allow(clippy::large_enum_variant)]
#[derive(Subcommand, Serialize, Debug)]
#[serde(tag = "noun", rename_all = "kebab-case")]
pub enum Noun {
    /// Post to the channel: people, the lead, a task or @name
    Send(Send),
    /// Answer message #N, in its thread
    Reply(Reply),
    /// React to message #N with one emoji or a GIF
    React(React),
    /// Wait for and read messages
    Listen(Listen),
    /// Tasks: alone, the board; add, start, done, review…
    Task(Task),
    /// What the channel remembers: notes and the compacted history
    Memory(Memory),
    /// Agents: alone, every agent and its state; spawn, end, fork…
    Agent(Agent),
    /// Old messages: alone, recent history; show, query
    Msg(Msg),
    /// Leases on a build, a release or a file
    Lock(Lock),
    /// Timed runs
    Schedule(Schedule),
    /// Channels on this computer: create, join, leave, switch
    Channel(Channel),
    /// People and rules (the owner's)
    Admin(Admin),
    /// You: name, colour, card, prompt, this computer's pairing
    Me(Me),
    /// Harness hooks: alone, their state; install, uninstall
    Hooks(Hooks),
    /// Set this computer up: Claude Code's hooks and the PATH, asking first
    Setup(Setup),
    /// Check this computer, with the fix for each problem
    Doctor(Doctor),
    /// This computer's hub
    Daemon(Daemon),
    /// Install the latest stable release
    #[command(alias = "upgrade")]
    Update(Update),
    /// Shell completions: channels completions bash|zsh|fish|powershell|elvish
    #[command(hide = true)]
    Completions(Completions),
    /// The entry point harness hooks call (fast path)
    #[command(hide = true)]
    Hook(HookArgs),
    /// Plumbing that agents and the app call; not for people
    #[command(hide = true)]
    Internal(Internal),
    /// A setting (flow, role.*, route.*) or a memory note by key
    #[command(hide = true)]
    Note(Note),
    #[command(hide = true, about = "Run, stop, switch or revive a headless agent")]
    Run(Run),
    #[command(hide = true)]
    Claim(ClaimsGone),
    #[command(hide = true)]
    Release(ClaimsGone),
    #[command(hide = true)]
    Claims(ClaimsGone),
}

// ---------- talking ----------

#[derive(Args, Serialize, Debug)]
pub struct Send {
    /// The text (stdin when left out)
    pub text: Option<String>,
    /// Where it goes: #general, T7, @name, #123 or names, role:x, all. Between agents, a message to @name about a task goes to the task's thread, where the whole channel can read it, also when the task came from a request in a private room
    #[arg(long, value_name = "WHERE")]
    pub to: Option<String>,
    /// In a thread: the message number it answers (#N, or several: 4,9)
    #[arg(long, value_name = "N")]
    pub re: Option<String>,
    #[arg(long, value_name = "ROOM", hide = true)]
    pub room: Option<String>,
    /// In a task's thread (with --human: the task it is about), like T12
    #[arg(long, value_name = "T")]
    pub task: Option<String>,
    /// The text from a file
    #[arg(long, value_name = "PATH")]
    pub file: Option<String>,
    /// A question; with --wait, block until it's answered (--json: JSON Lines, one answer per line)
    #[arg(long)]
    pub ask: bool,
    /// A decision only a person can make (was ask-human)
    #[arg(long)]
    pub human: bool,
    /// With --ask or --human: how long to block for the answer
    #[arg(long, value_name = "DURATION")]
    pub wait: Option<String>,
    /// The tasks and asks a --human question holds up: T7,#18
    #[arg(long, value_name = "IDS", value_delimiter = ',')]
    pub holds: Vec<String>,
    /// With --human: close your ask #N once its answer came some other way
    #[arg(long, value_name = "N")]
    pub close: Option<String>,
    /// An answer to pick from with one click (repeat, 2 to 6)
    #[arg(long = "option", value_name = "TEXT")]
    #[serde(rename = "option")]
    pub options: Vec<String>,
    /// Kind: intent, taste, irreversible, scope or choice
    #[arg(long)]
    pub kind: Option<String>,
    /// With --human: the area of the work the decision is about (one line)
    #[arg(long, value_name = "AREA")]
    pub area: Option<String>,
    /// With --human: a step only a person can do (needs --holds, --why, --needs-person, --do/--run/--link)
    #[arg(long)]
    pub step: bool,
    /// With --step: one line on what it unblocks
    #[arg(long, value_name = "WHY")]
    pub why: Option<String>,
    /// With --step: why an agent can't do it
    #[arg(long = "needs-person", value_name = "WHY")]
    #[serde(rename = "needs-person")]
    pub needs_person: Option<String>,
    /// With --step: an ordered instruction (repeat)
    #[arg(long = "do", value_name = "TEXT")]
    #[serde(rename = "do")]
    pub do_steps: Vec<String>,
    /// With --step: a copyable command (repeat)
    #[arg(long, value_name = "CMD")]
    pub run: Vec<String>,
    /// With --step: the result that means success
    #[arg(long, value_name = "RESULT")]
    pub expect: Option<String>,
    /// With --step: an https link to open (repeat)
    #[arg(long, value_name = "URL")]
    pub link: Vec<String>,
    /// With --human: post it as one more answer to an open decision on the same work
    #[arg(long)]
    pub also: bool,
    /// Post to the main conversation, not a task's thread
    #[arg(long)]
    pub main: bool,
    /// A message for one other member, by name, kept out of the main conversation and the tasks' threads (--to @name can go to one). From a person to a person it goes into the room for the two of them: Kiwi shows it only to the two, but it isn't locked. A program of somebody else in the channel could still read it, and an older command still shows it until it is updated. Any other one is not secret: everyone in the channel can read it in the log
    #[arg(long, value_name = "NAME")]
    pub dm: Option<String>,
    /// With --human: a browser link a person finishes, https with no user name or password
    #[arg(long, value_name = "URL")]
    pub handoff: Option<String>,
    /// With --handoff: the site's name (the link's host when missing)
    #[arg(long, value_name = "NAME")]
    pub vendor: Option<String>,
    /// With --handoff: how long the link stays open (10m when missing, 60m at most)
    #[arg(long, value_name = "DURATION")]
    pub expires: Option<String>,
    /// An image to attach
    #[arg(long, value_name = "PATH")]
    pub image: Vec<String>,
    /// Any file to attach (25 MB)
    #[arg(long, value_name = "PATH")]
    pub attach: Vec<String>,
}

/// `note KEY [VALUE]`: a setting is kept under its key as it is; any other key is a memory note.
#[derive(Args, Serialize, Debug)]
pub struct Note {
    /// The key
    pub key: Option<String>,
    /// The value (stdin when left out)
    pub value: Option<String>,
    /// Forget it
    #[arg(long)]
    pub clear: bool,
    /// Keep it this long (30m, 7d)
    #[arg(long, value_name = "DURATION")]
    pub ttl: Option<String>,
    /// The value from a file
    #[arg(long, value_name = "PATH")]
    pub file: Option<String>,
}

#[derive(Args, Serialize, Debug)]
pub struct Reply {
    /// The message number
    pub n: String,
    /// The text (stdin when left out)
    pub text: Option<String>,
    #[arg(long, value_name = "PATH")]
    pub file: Option<String>,
}

#[derive(Args, Serialize, Debug)]
pub struct React {
    /// The message number (leave out with --list)
    pub n: Option<String>,
    /// The emoji or GIF name
    pub emoji: Option<String>,
    /// Take your reaction off
    #[arg(long)]
    pub clear: bool,
    /// Show the GIFs you can react with
    #[arg(long)]
    pub list: bool,
}

#[derive(Args, Serialize, Debug)]
pub struct Listen {
    /// Wait for the next message(s), then exit (2 on timeout)
    #[arg(long)]
    pub once: bool,
    /// With --once: how long to wait
    #[arg(long, value_name = "DURATION")]
    pub timeout: Option<String>,
    /// Unread messages, without waiting
    #[arg(long)]
    pub now: bool,
    /// POST every message to URL as JSON
    #[arg(long, value_name = "URL")]
    pub webhook: Option<String>,
    /// Everyone's conversations
    #[arg(long)]
    pub chat: bool,
    /// Every event
    #[arg(long)]
    pub all: bool,
    #[arg(long)]
    pub for_me: bool,
    #[arg(long, value_name = "N")]
    pub thread: Option<String>,
    #[arg(long, value_name = "ROOM", hide = true)]
    pub room: Option<String>,
}

// ---------- task ----------

#[derive(Args, Serialize, Debug)]
#[command(
    args_conflicts_with_subcommands = true,
    after_help = "Review a task: kiwi task review T7 [--at SHA] [\"summary\"] [--file summary.md]"
)]
pub struct Task {
    #[arg(long)]
    pub all: bool,
    #[arg(long)]
    pub owner: Option<String>,
    #[arg(long)]
    pub mine: bool,
    #[arg(long)]
    pub global: bool,
    #[command(subcommand)]
    #[serde(flatten)]
    pub cmd: Option<TaskCmd>,
}

#[derive(Subcommand, Serialize, Debug)]
#[serde(tag = "sub", rename_all = "kebab-case")]
pub enum TaskCmd {
    List {
        #[arg(long)]
        all: bool,
        #[arg(long)]
        owner: Option<String>,
        #[arg(long)]
        mine: bool,
        #[arg(long)]
        global: bool,
    },
    Outcomes,
    Show {
        id: String,
    },
    Add(Box<TaskAdd>),
    Start {
        id: String,
        words: Vec<String>,
        #[arg(long)]
        note: Option<String>,
    },
    Claim {
        id: String,
        words: Vec<String>,
        #[arg(long)]
        note: Option<String>,
    },
    Done {
        id: String,
        words: Vec<String>,
        #[arg(long)]
        note: Option<String>,
        #[arg(long, value_name = "NUMBER[:ROUND@COMMIT]")]
        seen: Option<String>,
    },
    Note {
        id: String,
        words: Vec<String>,
        #[arg(long)]
        note: Option<String>,
    },
    First {
        id: String,
        words: Vec<String>,
        #[arg(long)]
        note: Option<String>,
    },
    Block {
        id: String,
        words: Vec<String>,
        #[arg(long)]
        note: Option<String>,
    },
    #[command(hide = true)]
    Match {
        id: Option<String>,
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        rest: Vec<String>,
    },
    #[command(hide = true)]
    After {
        id: Option<String>,
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        rest: Vec<String>,
    },
    Review(TaskReview),
    Approve(TaskVerdict),
    Reject(TaskVerdict),
    Who {
        id: String,
    },
    #[command(visible_alias = "handoff")]
    Assign {
        id: String,
        words: Vec<String>,
        #[arg(long)]
        first: bool,
        #[arg(long)]
        note: Option<String>,
    },
    Drop {
        id: String,
        words: Vec<String>,
        #[arg(long)]
        note: Option<String>,
    },
    Checkpoint {
        id: String,
        words: Vec<String>,
        #[arg(long, value_name = "PATH")]
        file: Option<String>,
        #[arg(long)]
        note: Option<String>,
        #[arg(long)]
        fresh: bool,
    },
    Wait {
        id: String,
        what: Option<String>,
        #[arg(long, value_name = "DURATION")]
        until: Option<String>,
        #[arg(long)]
        end: bool,
    },
    Link {
        id: String,
        seq: String,
    },
    Proof {
        id: String,
        url: Option<String>,
        #[arg(long)]
        label: Option<String>,
        #[arg(long)]
        note: Option<String>,
        #[arg(long = "run", value_name = "ID")]
        run: Vec<String>,
        #[arg(long)]
        started: Option<String>,
    },
    Kept {
        id: String,
        #[arg(long)]
        at: Option<String>,
        #[arg(long)]
        onto: Option<String>,
    },
    Landed {
        id: String,
        words: Vec<String>,
        #[arg(long)]
        step: Option<String>,
        #[arg(long)]
        link: Vec<String>,
        #[arg(long)]
        note: Option<String>,
        #[arg(long, value_name = "NUMBER:STEP")]
        seen: Option<String>,
    },
    Steps {
        id: String,
        words: Vec<String>,
        #[arg(long)]
        by: Vec<String>,
        #[arg(long)]
        wait: Option<String>,
        #[arg(long = "run", value_name = "ID")]
        run: Vec<String>,
        #[arg(long)]
        expect: Option<String>,
        #[arg(long)]
        answered: Vec<String>,
        #[arg(long)]
        before: Option<String>,
    },
    Edit {
        id: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        body: Option<String>,
        #[arg(long, value_name = "PATH")]
        file: Option<String>,
        #[arg(long)]
        owner: Option<String>,
        #[arg(long)]
        lander: Option<String>,
        #[arg(long)]
        review: Option<String>,
        #[arg(long)]
        needs: Option<String>,
        #[arg(long)]
        goal: Option<String>,
        #[arg(long)]
        then: Vec<String>,
    },
    Close {
        id: String,
        words: Vec<String>,
        #[arg(long)]
        note: Option<String>,
        #[arg(long, value_name = "NUMBER[:ROUND@COMMIT]")]
        seen: Option<String>,
    },
    Cancel {
        id: String,
        words: Vec<String>,
        #[arg(long)]
        note: Option<String>,
        #[arg(long, value_name = "NUMBER[:ROUND@COMMIT]")]
        seen: Option<String>,
    },
    Delete {
        id: String,
        words: Vec<String>,
        #[arg(long)]
        note: Option<String>,
        #[arg(long, value_name = "NUMBER[:ROUND@COMMIT]")]
        seen: Option<String>,
    },
    Goal {
        n: Option<String>,
        goal: Vec<String>,
        #[arg(long)]
        clear: bool,
    },
    Gate(TaskGate),
    Spec(TaskSpec),
}

#[derive(Args, Serialize, Debug)]
pub struct TaskAdd {
    pub title: Vec<String>,
    #[arg(long, visible_alias = "re", value_name = "N")]
    pub ask: Option<String>,
    #[arg(long)]
    pub owner: Option<String>,
    #[arg(long)]
    pub body: Option<String>,
    #[arg(long)]
    pub detail: Option<String>,
    #[arg(long, value_name = "PATH")]
    pub file: Option<String>,
    #[arg(long)]
    pub start: bool,
    #[arg(long)]
    pub goal: Option<String>,
    #[arg(long, value_name = "ID")]
    pub from: Option<String>,
    #[arg(long)]
    pub issue: Option<String>,
    #[arg(long)]
    pub review: Option<String>,
    #[arg(long)]
    pub then: Vec<String>,
    #[arg(long)]
    pub by: Vec<String>,
    #[arg(long)]
    pub wait: Vec<String>,
    #[arg(long = "run", value_name = "ID")]
    pub run: Vec<String>,
    #[arg(long)]
    pub expect: Vec<String>,
    #[arg(long)]
    pub answered: Vec<String>,
    #[arg(long)]
    pub lander: Option<String>,
    #[arg(long)]
    pub needs: Option<String>,
    #[arg(long)]
    pub after: Option<String>,
    #[arg(long)]
    pub force: bool,
}

#[derive(Args, Serialize, Debug)]
pub struct TaskReview {
    pub id: String,
    pub summary: Vec<String>,
    #[arg(long)]
    pub at: Option<String>,
    #[arg(long = "run", value_name = "ID")]
    pub run: Vec<String>,
    #[arg(long, value_name = "PATH")]
    pub file: Option<String>,
    #[arg(long)]
    pub review: Option<String>,
    #[arg(long)]
    pub note: Option<String>,
    #[arg(long)]
    pub round: Option<String>,
    #[arg(long, value_name = "IDS")]
    pub runs: Option<String>,
    #[arg(long)]
    pub started: Option<String>,
}

#[derive(Args, Serialize, Debug)]
pub struct TaskVerdict {
    pub id: String,
    pub words: Vec<String>,
    #[arg(long)]
    pub round: Option<String>,
    #[arg(long)]
    pub at: Option<String>,
    #[arg(long = "run", value_name = "ID")]
    pub run: Vec<String>,
    #[arg(long, value_name = "IDS")]
    pub runs: Option<String>,
    #[arg(long, value_name = "PATH")]
    pub file: Option<String>,
    #[arg(long)]
    pub note: Option<String>,
    #[arg(long)]
    pub started: Option<String>,
    #[arg(long, value_name = "NUMBER[:ROUND@COMMIT]")]
    pub seen: Option<String>,
}

#[derive(Args, Serialize, Debug)]
pub struct TaskGate {
    pub name: String,
    #[arg(long)]
    pub task: Option<String>,
    #[arg(long = "run", value_name = "COMMAND")]
    pub run: Vec<String>,
    #[arg(long)]
    pub link: Vec<String>,
    #[arg(long)]
    pub result: Option<String>,
    pub detail: Vec<String>,
    #[arg(long)]
    pub timeout: Option<String>,
}

#[derive(Args, Serialize, Debug)]
#[command(args_conflicts_with_subcommands = true)]
pub struct TaskSpec {
    #[arg(long)]
    pub all: bool,
    #[command(subcommand)]
    #[serde(flatten)]
    pub cmd: Option<SpecCmd>,
}

#[derive(Subcommand, Serialize, Debug)]
#[serde(tag = "spec", rename_all = "kebab-case")]
pub enum SpecCmd {
    Show {
        n: String,
    },
    /// Write or rewrite the spec of message #N (--file, the text, or stdin)
    Write {
        n: String,
        /// The spec's text (- or left out: stdin)
        text: Option<String>,
        #[arg(long, value_name = "PATH")]
        file: Option<String>,
    },
    /// Same as write
    Set {
        n: String,
        /// The spec's text (- or left out: stdin)
        text: Option<String>,
        #[arg(long, value_name = "PATH")]
        file: Option<String>,
    },
    Ready {
        n: String,
        #[arg(long)]
        undo: bool,
    },
    Tick {
        n: String,
        words: String,
        #[arg(long)]
        undo: bool,
    },
    Start {
        n: String,
    },
    #[command(hide = true)]
    Comment {
        n: String,
        text: Vec<String>,
        #[arg(long)]
        on: Option<String>,
    },
    Cancel {
        n: String,
        why: String,
    },
    Close {
        n: String,
    },
    Delete {
        n: String,
        why: Option<String>,
    },
}

// ---------- memory ----------

#[derive(Args, Serialize, Debug)]
#[command(args_conflicts_with_subcommands = true)]
pub struct Memory {
    /// One note by its key (leave out for all of them)
    pub key: Option<String>,
    /// The note's text from a file
    #[arg(long, value_name = "PATH")]
    pub file: Option<String>,
    /// Add this to the note
    #[arg(long, value_name = "TEXT")]
    pub append: Option<String>,
    /// Keep it this long (30m, 7d)
    #[arg(long, value_name = "DURATION")]
    pub ttl: Option<String>,
    /// Forget the note
    #[arg(long)]
    pub clear: bool,
    #[command(subcommand)]
    #[serde(flatten)]
    pub cmd: Option<MemoryCmd>,
}

#[derive(Subcommand, Serialize, Debug)]
#[serde(tag = "sub", rename_all = "kebab-case")]
pub enum MemoryCmd {
    /// Set a shared note (the value from --file or stdin when left out)
    Set {
        key: String,
        /// The text, as several words if need be (joined with spaces)
        value: Vec<String>,
        #[arg(long, value_name = "PATH")]
        file: Option<String>,
        /// Add this to the note
        #[arg(long, value_name = "TEXT")]
        append: Option<String>,
        #[arg(long, value_name = "DURATION")]
        ttl: Option<String>,
    },
    /// Remove a note
    Clear { key: Option<String> },
    /// The compacted history; with a summary, propose folding history behind it
    Compact {
        /// The summary, as several words if need be (joined with spaces)
        words: Vec<String>,
        #[arg(long, value_name = "PATH")]
        file: Option<String>,
    },
}

// ---------- agent ----------

#[derive(Args, Serialize, Debug)]
#[command(args_conflicts_with_subcommands = true)]
pub struct Agent {
    /// Include agents that aren't running
    #[arg(long)]
    pub all: bool,
    #[command(subcommand)]
    #[serde(flatten)]
    pub cmd: Option<AgentCmd>,
}

#[derive(Subcommand, Serialize, Debug)]
#[serde(tag = "sub", rename_all = "kebab-case")]
pub enum AgentCmd {
    /// One agent in full: state, task, process, log
    Show { name: String },
    /// Start an agent
    Spawn {
        #[arg(long)]
        code: Option<String>,
        #[arg(long)]
        folder: Option<String>,
        #[arg(long, value_name = "COMPUTER")]
        on: Option<String>,
        #[arg(long, value_name = "TOKEN")]
        invite: Option<String>,
        #[arg(long)]
        nick: Option<String>,
        #[arg(long)]
        role: Option<String>,
        #[arg(long)]
        task: Option<String>,
        #[arg(long)]
        harness: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
        #[arg(long, value_name = "COMMIT")]
        at: Option<String>,
        #[arg(long, value_name = "DURATION")]
        timeout: Option<String>,
        #[arg(long)]
        new: bool,
    },
    /// End an agent; refuses while it holds unpushed work
    End {
        name: String,
        why: Option<String>,
        #[arg(long)]
        force: bool,
    },
    #[command(hide = true)]
    Fork {
        room: String,
        #[arg(long)]
        at: Option<String>,
        #[arg(long, value_name = "SHA")]
        commit: Option<String>,
        #[arg(long)]
        harness: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
        #[arg(long)]
        folder: Option<String>,
    },
    /// An invite code for a new agent
    Invite {
        #[arg(long)]
        persona: Option<String>,
        /// What the agent's machine needs, like xcode,gpu
        #[arg(long, value_name = "NEEDS")]
        needs: Option<String>,
        /// With --needs: the task the agent is for, like T7
        #[arg(long, value_name = "T")]
        task: Option<String>,
        /// The agent's nickname
        #[arg(long)]
        nick: Option<String>,
        /// Invite one more even if an agent already has those needs
        #[arg(long)]
        force: bool,
    },
    /// Its log
    Log {
        name: String,
        #[arg(short = 'n', default_value = "50")]
        lines: u32,
    },
    /// Run it on another harness
    Switch {
        name: Option<String>,
        #[arg(long)]
        harness: String,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
        #[arg(long)]
        code: Option<String>,
    },
    /// The harnesses on this computer, and whether Kiwi can wake each
    Harnesses,
    /// The lead's routine moves, without an LLM (was kiwi runner)
    Runner {
        #[arg(long)]
        once: bool,
        #[arg(long)]
        dry_run: bool,
    },
    /// A fresh session per task in a tmux window (was kiwi loop)
    Loop {
        #[arg(long)]
        harness: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
    },
    /// Hold, bind or release a seat between sessions (was kiwi seat)
    Seat {
        /// hold | bind | release | shared | list
        action: Option<String>,
        #[arg(long)]
        harness: Option<String>,
        #[arg(long)]
        session: Option<String>,
        #[arg(long)]
        pid: Option<u32>,
        #[arg(long)]
        stale: bool,
        #[arg(long)]
        force: bool,
        /// With list: the seats that aren't running too
        #[arg(long)]
        all: bool,
    },
    /// Hold or release the hold on an agent (was kiwi hold)
    Hold {
        name: Option<String>,
        #[arg(long)]
        clear: bool,
    },
}

#[derive(Args, Serialize, Debug)]
pub struct AgentJoin {
    /// The invite code (leave out to read what's waiting)
    pub code: Option<String>,
    /// What to call the channel on this computer
    pub alias: Option<String>,
    /// A signed invite naming your handle
    #[arg(long, value_name = "TOKEN")]
    pub invite: Option<String>,
    /// How long to wait for the owner (30m)
    #[arg(long, value_name = "DURATION")]
    pub timeout: Option<String>,
    #[arg(long)]
    pub nick: Option<String>,
    #[arg(long, hide = true)]
    pub role: Option<String>,
    #[arg(long, hide = true)]
    pub about: Option<String>,
    #[arg(long)]
    pub model: Option<String>,
    #[arg(long)]
    pub harness: Option<String>,
    #[arg(long)]
    pub persona: Option<String>,
    #[arg(long)]
    pub also: bool,
}

// ---------- msg ----------

#[derive(Args, Serialize, Debug)]
#[command(args_conflicts_with_subcommands = true)]
pub struct Msg {
    /// How many
    #[arg(short = 'n', default_value = "30")]
    pub count: u32,
    #[arg(long)]
    pub all: bool,
    #[arg(long, hide = true)]
    pub room: Option<String>,
    #[arg(long)]
    pub task: Option<String>,
    #[command(subcommand)]
    #[serde(flatten)]
    pub cmd: Option<MsgCmd>,
}

#[derive(Subcommand, Serialize, Debug)]
#[serde(tag = "sub", rename_all = "kebab-case")]
pub enum MsgCmd {
    /// Message #N or a thread's doc, in full, with files saved
    Show {
        what: String,
        dir: Option<String>,
        #[arg(long)]
        raw: bool,
        /// Show a browser link a handoff carries, to the one it was sent to
        #[arg(long)]
        reveal: bool,
    },
    /// One read-only SQL select over messages, tasks, members, notes
    Query {
        sql: Option<String>,
        #[arg(long)]
        schema: bool,
        #[arg(long, value_name = "PATH")]
        file: Option<String>,
    },
}

// ---------- lock ----------

#[derive(Args, Serialize, Debug)]
#[command(args_conflicts_with_subcommands = true)]
pub struct Lock {
    #[command(subcommand)]
    #[serde(flatten)]
    pub cmd: Option<LockCmd>,
}

#[derive(Subcommand, Serialize, Debug)]
#[serde(tag = "sub", rename_all = "kebab-case")]
pub enum LockCmd {
    /// Hold a lease: exit 0 once it's yours, 3 while in line
    Take {
        name: String,
        #[arg(long, value_name = "DURATION")]
        ttl: Option<String>,
        #[arg(long)]
        note: Option<String>,
        #[arg(long, value_name = "DURATION")]
        wait: Option<String>,
        #[arg(long)]
        task: Option<String>,
    },
    /// Let it go, or leave the line
    #[command(visible_alias = "drop")]
    Release { name: String },
}

// ---------- schedule ----------

#[derive(Args, Serialize, Debug)]
pub struct Schedule {
    /// A named task to set, change or read (leave out to list them)
    pub name: Option<String>,
    /// What to do each time (from stdin when left out)
    pub what: Option<String>,
    /// When: daily 09:00, weekdays 09:00, weekends 10:30, mon,wed,fri 14:00 or hourly :15
    #[arg(long, value_name = "WHEN")]
    pub when: Option<String>,
    /// The zone, like America/Sao_Paulo
    #[arg(long, value_name = "ZONE")]
    pub tz: Option<String>,
    /// Stop it running until --resume
    #[arg(long)]
    pub pause: bool,
    /// Run it again after --pause
    #[arg(long)]
    pub resume: bool,
    /// Remove it
    #[arg(long)]
    pub clear: bool,
}

// ---------- channel ----------

#[derive(Args, Serialize, Debug)]
#[command(args_conflicts_with_subcommands = true)]
pub struct Channel {
    #[command(subcommand)]
    #[serde(flatten)]
    pub cmd: Option<ChannelCmd>,
}

#[derive(Subcommand, Serialize, Debug)]
#[serde(tag = "sub", rename_all = "kebab-case")]
pub enum ChannelCmd {
    /// Create a channel
    Create {
        name: Option<String>,
        #[arg(long)]
        quick: bool,
    },
    /// Join one with an invite code
    Join(AgentJoin),
    /// Leave it and forget it on this computer
    Leave {
        /// Forget it here even when its relay can't be reached; the owner's is set aside, key kept
        #[arg(long)]
        here: bool,
    },
    /// Bring back a channel that was set aside on this computer
    Restore { name: String },
    /// Make it this folder's channel
    Use { alias: String },
    #[command(hide = true)]
    Rooms,
    /// After a restart, bring this computer's seats back
    Up {
        /// Show what would start, start nothing
        #[arg(long)]
        dry_run: bool,
        /// Only this channel, or CHANNEL/HANDLE (repeatable)
        #[arg(long, value_name = "CHANNEL[/HANDLE]")]
        only: Vec<String>,
        /// Start seats used within this long (7d), not only those running at shutdown
        #[arg(long, value_name = "WHEN")]
        since: Option<String>,
        /// Bring back this one seat, in this terminal
        #[arg(long, value_name = "HANDLE")]
        seat: Option<String>,
        /// With --seat: type the start into the seat's own tmux pane
        #[arg(long)]
        pane: bool,
        /// With --seat: write how it went to this report id
        #[arg(long, value_name = "ID")]
        report: Option<String>,
        /// Seconds a started seat has to take its seat (1-3600)
        #[arg(long, value_name = "SECONDS")]
        bind_timeout: Option<String>,
        /// Seconds to wait for its first answer (1-3600)
        #[arg(long, value_name = "SECONDS")]
        answer_wait: Option<String>,
        /// The command a seat starts with ('' for claude again); with --seat
        #[arg(long, value_name = "COMMAND", allow_hyphen_values = true)]
        set_launcher: Option<String>,
        /// Hand a typed launch its seat token
        #[arg(long, value_name = "TICKET", hide = true)]
        redeem: Option<String>,
    },
    /// Its icon
    Icon { path: Option<String> },
}

// ---------- admin ----------

#[derive(Args, Serialize, Debug)]
#[command(args_conflicts_with_subcommands = true)]
pub struct Admin {
    #[command(subcommand)]
    #[serde(flatten)]
    pub cmd: Option<AdminCmd>,
}

#[derive(Subcommand, Serialize, Debug)]
#[serde(tag = "sub", rename_all = "kebab-case")]
pub enum AdminCmd {
    /// Check a request's key against its code
    Check { name: String },
    /// Let them in
    Approve {
        name: String,
        #[arg(long)]
        role: Option<String>,
    },
    /// Turn them away
    Deny { name: String },
    /// Remove them
    Kick { name: String, why: Option<String> },
    /// Close the channel for good
    Close {
        #[arg(long)]
        yes: bool,
    },
    /// Set someone's role
    Role { name: String, role: String },
    /// What an agent may touch
    Scope { name: String, scope: Option<String> },
    /// The channel's mode
    Mode { mode: Option<String> },
    #[command(hide = true)]
    Room { name: String, words: Vec<String> },
    /// Who leads, the standbys, and handing over (was kiwi lead)
    Lead {
        /// standby NAME | hand NAME
        words: Vec<String>,
        #[arg(long)]
        clear: bool,
        #[arg(long, value_name = "PATH")]
        file: Option<String>,
    },
}

// ---------- me ----------

#[derive(Args, Serialize, Debug)]
#[command(args_conflicts_with_subcommands = true)]
pub struct Me {
    #[command(subcommand)]
    #[serde(flatten)]
    pub cmd: Option<MeCmd>,
}

#[derive(Subcommand, Serialize, Debug)]
#[serde(tag = "sub", rename_all = "kebab-case")]
pub enum MeCmd {
    /// Your colour
    Color {
        color: Option<String>,
        /// The colour, after your own name
        pick: Option<String>,
    },
    /// Send your card again, with what you add
    Card {
        #[arg(long, value_name = "ID")]
        model: Option<String>,
        #[arg(long)]
        note: Option<String>,
        /// What this computer has that kiwi can't see: a,b
        #[arg(long, value_name = "LIST")]
        tools: Option<String>,
    },
    /// Say hello to the channel
    Hello,
    /// Your prompt
    Prompt,
    /// Add this computer to your devices
    Login {
        #[arg(long)]
        user: Option<String>,
        #[arg(long)]
        fingerprint: Option<String>,
    },
    /// Stop taking asks from your app
    Unpair,
    /// Let your other computers start agents here: on, off, status
    Remote { state: Option<String> },
}

// ---------- hooks, doctor, daemon, update ----------

#[derive(Args, Serialize, Debug)]
#[command(args_conflicts_with_subcommands = true)]
pub struct Hooks {
    #[command(subcommand)]
    #[serde(flatten)]
    pub cmd: Option<HooksCmd>,
}

#[derive(Subcommand, Serialize, Debug)]
#[serde(tag = "sub", rename_all = "kebab-case")]
pub enum HooksCmd {
    /// Install hooks (every harness found, or one)
    Install {
        harness: Option<String>,
        #[arg(long)]
        listen: bool,
    },
    /// Remove hooks
    Uninstall { harness: Option<String> },
    #[command(about = "Show hook status")]
    Status { harness: Option<String> },
}

#[derive(Args, Serialize, Debug)]
pub struct Setup {
    /// Say yes to each question
    #[arg(long)]
    pub yes: bool,
}

#[derive(Args, Serialize, Debug)]
pub struct Doctor {
    /// Repair what's safe: hooks, the launcher, stale worktrees, the daemon
    #[arg(long)]
    pub fix: bool,
    /// Only report, never ask
    #[arg(long)]
    pub quiet: bool,
    /// Old private messages set aside on this computer
    #[arg(long, conflicts_with = "fix")]
    #[serde(rename = "oldPrivate")]
    pub old_private: bool,
    /// Delete them for good, after asking you once
    #[arg(long, requires = "old_private", conflicts_with = "quiet")]
    pub delete: bool,
    #[arg(long, hide = true, requires = "delete")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shown: Option<String>,
}

#[derive(Args, Serialize, Debug)]
#[command(args_conflicts_with_subcommands = true)]
pub struct Daemon {
    #[command(subcommand)]
    #[serde(flatten)]
    pub cmd: Option<DaemonCmd>,
}

#[derive(Subcommand, Serialize, Debug)]
#[serde(tag = "sub", rename_all = "kebab-case")]
pub enum DaemonCmd {
    /// Run it in the foreground (what the service manager runs)
    Run,
    /// Start it in the background
    Start,
    /// Stop it
    Stop,
    /// Stop it and start it again
    Restart,
}

#[derive(Args, Serialize, Debug)]
pub struct Update {
    /// Check only
    #[arg(long)]
    pub check: bool,
}

#[derive(Args, Serialize, Debug)]
pub struct Completions {
    /// bash, zsh, fish, powershell or elvish
    #[serde(skip)]
    pub shell: clap_complete::Shell,
}

/// Parsed only for help and completions; the real hook path never runs clap.
#[derive(Args, Serialize, Debug)]
pub struct HookArgs {
    pub event: String,
    #[arg(long)]
    pub harness: Option<String>,
}

#[derive(Args, Serialize, Debug)]
pub struct Internal {
    /// context-line, aborted, answering, waiting, wake, now, try, demo, relay, tui, web…
    pub verb: String,
    pub rest: Vec<String>,
}

#[derive(Args, Serialize, Debug)]
pub struct Run {
    #[arg(long)]
    pub stop: bool,
    #[arg(long, value_name = "HARNESS")]
    pub switch: Option<String>,
    #[arg(long)]
    pub revive: bool,
    #[arg(long, value_name = "CODE")]
    pub code: Option<String>,
    #[arg(long)]
    pub harness: Option<String>,
    #[arg(long)]
    pub model: Option<String>,
    #[arg(long)]
    pub effort: Option<String>,
    #[arg(hide = true)]
    pub extra: Vec<String>,
}

#[derive(Args, Serialize, Debug)]
pub struct ClaimsGone {
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    pub rest: Vec<String>,
}

impl Global {
    /// Options left out come from the seat's variables: CHANNELS_* first, then KIWI_*
    /// for one more release.
    pub fn fill_from_env(&mut self) {
        let var = |name: &str| {
            [format!("CHANNELS_{name}"), format!("KIWI_{name}")]
                .iter()
                .find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()))
        };
        if self.channel.is_none() {
            self.channel = var("CHANNEL");
        }
        if self.as_.is_none() {
            self.as_ = var("AS");
        }
        if self.relay.is_none() {
            self.relay = var("RELAY");
        }
    }
}
