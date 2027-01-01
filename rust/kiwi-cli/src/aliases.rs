//! Old command names keep working for one release. Each one runs as its new
//! spelling and says that spelling on stderr, so agents' instructions and
//! people's fingers move over without anything breaking.

/// Global options that take a value: skipped when finding the command word.
const VALUED: &[&str] = &["-c", "--channel", "--as", "--relay"];

/// Where the command word is: the first word that isn't an option or an
/// option's value.
pub fn command_index(args: &[String]) -> Option<usize> {
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--" {
            return (i + 1 < args.len()).then_some(i + 1);
        }
        if VALUED.contains(&a) {
            i += 2;
            continue;
        }
        if a.starts_with('-') {
            i += 1;
            continue;
        }
        return Some(i);
    }
    None
}

/// The old names that are just another way to say the dashboard: not retired, so no notice.
pub fn is_dashboard_spelling(old: &str) -> bool {
    matches!(
        old,
        "status" | "who" | "members" | "charter" | "s" | "waiting"
    )
}

/// A rename that only moves the word under a noun, or replaces it.
fn simple(old: &str) -> Option<&'static [&'static str]> {
    Some(match old {
        // the dashboard
        "status" | "who" | "members" | "charter" | "s" | "waiting" => &[],
        "since" => &["--since"],
        // talking
        "ask-human" | "escalate" => &["send", "--human"],
        "ask" => &["send", "--ask"],
        "tail" => &["listen"],
        "wait" => &["listen", "--once"],
        "read" => &["listen", "--now"],
        "watch" => &["listen", "--webhook"],
        // messages
        "show" | "thread" | "save" => &["msg", "show"],
        "log" => &["msg"],
        "query" => &["msg", "query"],
        // tasks
        "tasks" | "t" => &["task"],
        "goal" => &["task", "goal"],
        "gate" => &["task", "gate"],
        "specs" | "spec" => &["task", "spec"],
        // memory
        "compact" => &["memory", "compact"],
        "facts" => &["memory"],
        "get" => &["memory"],
        "set" => &["memory", "set"],
        "unset" => &["memory", "clear"],
        // agents
        "spawn" => &["agent", "spawn"],
        "end" => &["agent", "end"],
        "fork" => &["agent", "fork"],
        "invite" => &["agent", "invite"],
        "runner" => &["agent", "runner"],
        "loop" => &["agent", "loop"],
        "seat" => &["agent", "seat"],
        "hold" => &["agent", "hold"],
        "harnesses" => &["agent", "harnesses"],
        // leases
        "unlock" => &["lock", "release"],
        // channels
        "channels" => &["channel"],
        "rooms" => &["channel", "rooms"],
        "create" => &["channel", "create"],
        "quick" => &["channel", "create", "--quick"],
        "join" => &["channel", "join"],
        "leave" => &["channel", "leave"],
        "use" => &["channel", "use"],
        "up" => &["channel", "up"],
        "icon" => &["channel", "icon"],
        // people and rules
        "requests" => &["admin"],
        "check" => &["admin", "check"],
        "approve" => &["admin", "approve"],
        "deny" => &["admin", "deny"],
        "kick" => &["admin", "kick"],
        "close" => &["admin", "close"],
        "role" => &["admin", "role"],
        "scope" => &["admin", "scope"],
        "mode" => &["admin", "mode"],
        "room" => &["admin", "room"],
        "lead" => &["admin", "lead"],
        // you
        "color" => &["me", "color"],
        "card" => &["me", "card"],
        "hello" => &["me", "hello"],
        "prompt" => &["me", "prompt"],
        "login" => &["me", "login"],
        "unpair" => &["me", "unpair"],
        "remote" => &["me", "remote"],
        // this computer
        "setup" | "cleanup" => &["doctor", "--fix"],
        "upgrade" => &["update"],
        // plumbing
        "answering" | "context-line" | "aborted" | "wake" | "now" | "try" | "demo" | "relay"
        | "tui" | "web" => {
            return None; // handled in `rewrite`: they keep their own word
        }
        _ => return None,
    })
}

pub const INTERNAL: &[&str] = &[
    "answering",
    "context-line",
    "aborted",
    "wake",
    "now",
    "try",
    "demo",
    "relay",
    "tui",
    "web",
];

/// The new argv and the new spelling to tell, or None when nothing changed.
pub fn rewrite(args: &[String]) -> Option<(Vec<String>, String)> {
    let at = command_index(args)?;
    let old = args[at].as_str();
    let rest = &args[at + 1..];
    if old == "help" {
        let word = rest.first()?.as_str();
        let path: &[&str] = if INTERNAL.contains(&word) {
            &["internal"]
        } else {
            simple(word)?
        };
        let mut help = vec!["help".to_string()];
        help.extend(
            path.iter()
                .take_while(|w| !w.starts_with('-'))
                .map(|w| w.to_string()),
        );
        return Some(finish(args, at, help, 1));
    }
    let new: Vec<String> = if matches!(old, "demo" | "relay") {
        let gone = vec!["internal".into(), old.into()];
        return Some(finish(args, at, gone, rest.len()));
    } else if INTERNAL.contains(&old) {
        vec!["internal".into(), old.into()]
    } else if old == "lock" {
        // `kiwi lock NAME` took a lease; now that's `lock take NAME`.
        // `kiwi lock` and `kiwi lock status` list, as before.
        match rest.first().map(String::as_str) {
            Some("status") => return Some(finish(args, at, vec!["lock".into()], 1)),
            Some(w)
                if !w.starts_with('-') && !matches!(w, "take" | "release" | "drop" | "help") =>
            {
                vec!["lock".into(), "take".into()]
            }
            _ => return None,
        }
    } else if old == "note" {
        // note · note KEY · note KEY VALUE · note KEY --clear
        // The daemon sorts a setting (flow, role.*) from a memory note by its key, and bare
        // `note` lists both (facts.ts).
        return Some(finish(args, at, vec!["note".into()], 0))
            .map(|(argv, said)| (join_note_value(argv, at), said));
    } else if old == "daemon" && rest.is_empty() {
        // Service managers run plain `kiwi daemon`: that keeps running it.
        return None;
    } else {
        simple(old)?.iter().map(|s| s.to_string()).collect()
    };
    Some(finish(args, at, new, 0))
}

/// `note KEY some words here`: the words after the key are one value, the way a
/// shell would have quoted them. Options and their values keep their place.
fn join_note_value(argv: Vec<String>, at: usize) -> Vec<String> {
    const WITH_VALUE: &[&str] = &["--ttl", "--file"];
    let (head, tail) = argv.split_at(at + 1);
    let mut key: Option<String> = None;
    let mut words: Vec<String> = Vec::new();
    let mut flags: Vec<String> = Vec::new();
    let mut i = 0;
    while i < tail.len() {
        let a = tail[i].as_str();
        if WITH_VALUE.contains(&a) {
            flags.push(a.to_string());
            if let Some(v) = tail.get(i + 1) {
                flags.push(v.clone());
            }
            i += 2;
            continue;
        }
        if a.starts_with('-') {
            flags.push(a.to_string());
        } else if key.is_none() {
            key = Some(a.to_string());
        } else {
            words.push(a.to_string());
        }
        i += 1;
    }
    let mut out: Vec<String> = head.to_vec();
    if let Some(k) = key {
        out.push(k);
    }
    if !words.is_empty() {
        out.push(words.join(" "));
    }
    out.extend(flags);
    out
}

fn finish(args: &[String], at: usize, new: Vec<String>, skip: usize) -> (Vec<String>, String) {
    let rest = &args[(at + 1 + skip).min(args.len())..];
    let mut spelling = String::from(crate::NAME);
    for w in new.iter().map(String::as_str).chain(
        rest.iter()
            .map(String::as_str)
            .take_while(|a| !a.starts_with('-'))
            .filter(|a| !a.contains(' '))
            .take(2),
    ) {
        spelling.push(' ');
        spelling.push_str(w);
    }
    let mut out: Vec<String> = args[..at].to_vec();
    out.extend(new);
    out.extend(rest.iter().cloned());
    (out, spelling)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(s: &str) -> Vec<String> {
        s.split_whitespace().map(String::from).collect()
    }

    fn re(s: &str) -> Option<String> {
        rewrite(&v(s)).map(|(a, _)| a.join(" "))
    }

    #[test]
    fn renames() {
        assert_eq!(re("status --all").as_deref(), Some("--all"));
        assert_eq!(re("tail").as_deref(), Some("listen"));
        assert_eq!(
            re("wait --timeout 10m").as_deref(),
            Some("listen --once --timeout 10m")
        );
        assert_eq!(re("show 12").as_deref(), Some("msg show 12"));
        assert_eq!(re("log -n 5").as_deref(), Some("msg -n 5"));
        assert_eq!(
            re("-c ch spawn --role coder").as_deref(),
            Some("-c ch agent spawn --role coder")
        );
        assert_eq!(
            re("ask-human hi --holds T7").as_deref(),
            Some("send --human hi --holds T7")
        );
        assert_eq!(
            re("context-line on").as_deref(),
            Some("internal context-line on")
        );
        assert_eq!(re("since 24h").as_deref(), Some("--since 24h"));
        assert_eq!(re("join abc").as_deref(), Some("channel join abc"));
    }

    #[test]
    fn lock_and_note() {
        assert_eq!(
            re("lock build --ttl 30m").as_deref(),
            Some("lock take build --ttl 30m")
        );
        assert_eq!(re("lock status").as_deref(), Some("lock"));
        assert_eq!(re("lock"), None);
        assert_eq!(re("lock take x"), None);
        assert_eq!(re("unlock build").as_deref(), Some("lock release build"));
        assert_eq!(re("note").as_deref(), Some("note"));
        assert_eq!(re("note k").as_deref(), Some("note k"));
        assert_eq!(re("note k v").as_deref(), Some("note k v"));
        assert_eq!(re("note k --clear").as_deref(), Some("note k --clear"));
    }

    #[test]
    fn new_names_untouched() {
        for s in [
            "task add x",
            "send hi",
            "memory",
            "agent",
            "daemon",
            "hook stop",
            "",
        ] {
            assert_eq!(re(s), None, "{s}");
        }
        assert_eq!(re("daemon stop"), None);
    }

    const OLD: &str = "status who members charter s waiting since ask-human escalate ask tail wait \
        read watch show thread save log query tasks t goal gate specs spec compact facts get set \
        unset spawn end fork invite runner loop seat hold harnesses unlock channels rooms create \
        quick join leave use up icon requests check approve deny kick close role scope mode room \
        lead color card hello prompt login unpair remote setup cleanup upgrade answering context-line \
        aborted wake now try demo relay tui web";

    #[test]
    fn help_takes_every_old_name() {
        for old in v(OLD) {
            let argv = v(&format!("help {old}"));
            let (new, _) = rewrite(&argv).unwrap_or_else(|| panic!("{old} has no help"));
            let shown = crate::tree::lean()
                .try_get_matches_from(std::iter::once("channels".to_string()).chain(new.clone()))
                .unwrap_err();
            assert_eq!(
                shown.kind(),
                clap::error::ErrorKind::DisplayHelp,
                "help {old} became {new:?}"
            );
        }
        assert_eq!(re("help ask-human").as_deref(), Some("help send"));
        assert_eq!(
            re("help spec write").as_deref(),
            Some("help task spec write")
        );
        assert_eq!(re("help task"), None);
        assert_eq!(re("help"), None);
    }

    #[test]
    fn spelling_shown() {
        let (_, said) = rewrite(&v("unlock build")).unwrap();
        assert_eq!(said, "channels lock release build");
        let (_, said) = rewrite(&v("ask-human hi")).unwrap();
        assert_eq!(said, "channels send --human hi");
    }

    #[test]
    fn spelling_shown_leaves_option_values_out() {
        let (argv, said) = rewrite(&v("spawn --code mc2-secret --as fox --json")).unwrap();
        assert_eq!(said, "channels agent spawn");
        assert_eq!(argv, v("agent spawn --code mc2-secret --as fox --json"));
    }
}
