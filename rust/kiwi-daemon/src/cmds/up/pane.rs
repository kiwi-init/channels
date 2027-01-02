use super::host::{self, Env, Group, Life, PaneSpot, Process};
use super::seat::{KILL_GRACE, SEAT_TOKEN, STOP_GRACE, Session, UP_LAUNCH, below, sessions_below};
use super::{drop_ticket, new_ticket, ticket_path};
use crate::hooks::config;
use kiwi_core::up::launch::word;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const TICKET: &str = "KIWI_UP_TICKET";
const SETTLE: Duration = Duration::from_millis(300);
const SCAN: Duration = Duration::from_millis(500);

pub struct Typed<'a> {
    pub argv: &'a [String],
    pub dir: &'a str,
    pub config_dir: &'a Path,
}

pub struct PaneSession {
    spot: PaneSpot,
    home: PathBuf,
    ticket: String,
    config_dir: PathBuf,
    found: Option<Process>,
    seen: bool,
    over: bool,
    scanned: Option<Instant>,
    marked: Vec<u32>,
}

pub fn start(
    home: &Path,
    env: &Env,
    (alias, handle): (&str, &str),
    typed: &Typed,
    token: &str,
) -> Result<PaneSession, String> {
    let cfg = config::load(home)?;
    let at = host::seat_pane(&cfg, alias, handle);
    let tmux = host::tmux_bin(env).map_or("tmux".into(), |p| p.to_string_lossy().into_owned());
    let spot = host::pane_spot(at.as_ref().map(|(rec, _)| rec), typed.dir, &tmux)
        .map_err(|why| format!("its pane can't take it any more ({why}): run kiwi up again"))?;
    let exe = crate::paths::own_exe().map_err(|e| e.to_string())?;
    let ticket = new_ticket(home, token);
    let carried = host::carried(env);
    let line = typed_line(
        typed,
        (alias, handle),
        &spot.cwd,
        &ticket,
        &exe.to_string_lossy(),
        &carried,
    );
    let send = |args: &[&str]| {
        let mut argv: Vec<String> = [&tmux, "-u", "-S", &spot.socket].map(str::to_string).into();
        argv.extend(args.iter().map(|a| a.to_string()));
        host::run(&argv, 5_000).ok
    };
    let idle = || match host::pane_spot(at.as_ref().map(|(rec, _)| rec), typed.dir, &tmux) {
        Ok(now) if now == spot => Ok(()),
        Ok(_) => Err(format!("its pane {} changed", spot.place)),
        Err(why) => Err(why),
    };
    if let Err(why) = type_in(&send, &idle, (&spot.pane, &spot.place), &line) {
        drop_ticket(home, &ticket);
        return Err(why);
    }
    Ok(PaneSession {
        spot,
        home: home.to_path_buf(),
        ticket,
        config_dir: typed.config_dir.to_path_buf(),
        found: None,
        seen: false,
        over: false,
        scanned: None,
        marked: vec![],
    })
}

fn typed_line(
    typed: &Typed,
    (alias, handle): (&str, &str),
    cwd: &str,
    ticket: &str,
    exe: &str,
    carried: &[(String, String)],
) -> String {
    let set = |k: &str, v: &str| format!("{k}={}", word(v));
    let homes: Vec<String> = carried.iter().map(|(k, v)| set(k, v)).collect();
    let mut line: Vec<String> = Vec::new();
    if cwd != typed.dir {
        line.extend(["builtin cd --".into(), word(typed.dir), "&&".into()]);
    }
    line.extend(homes.iter().cloned());
    line.extend([
        set("KIWI_CHANNEL", alias),
        set("KIWI_AS", handle),
        set(TICKET, ticket),
        set(UP_LAUNCH, "1"),
    ]);
    let mut redeem = homes;
    redeem.extend([word(exe), format!("channel up --redeem {ticket}")]);
    line.push(format!("{SEAT_TOKEN}=\"$({})\"", redeem.join(" ")));
    line.extend(typed.argv.iter().map(|w| word(w)));
    line.join(" ")
}

fn type_in(
    send: &dyn Fn(&[&str]) -> bool,
    idle: &dyn Fn() -> Result<(), String>,
    (pane, place): (&str, &str),
    line: &str,
) -> Result<(), String> {
    let busy =
        |why: String| format!("{why} meanwhile, so its command was not typed: run kiwi up again");
    idle().map_err(busy)?;
    if !send(&["send-keys", "-t", pane, "C-c"]) {
        return Err(format!("tmux couldn't reach its pane {place}"));
    }
    std::thread::sleep(SETTLE);
    idle().map_err(busy)?;
    if !send(&["send-keys", "-t", pane, "C-e", "C-u"]) {
        return Err(format!("tmux couldn't clear the line in its pane {place}"));
    }
    let buffer = format!("kiwi-up-{}", std::process::id());
    let ready = send(&["set-buffer", "-b", &buffer, "--", line]);
    let still = idle().map_err(busy);
    let pasted =
        ready && still.is_ok() && send(&["paste-buffer", "-p", "-d", "-b", &buffer, "-t", pane]);
    if !pasted {
        send(&["delete-buffer", "-b", &buffer]);
        still?;
        return Err(format!("tmux couldn't type into its pane {place}"));
    }
    match send(&["send-keys", "-t", pane, "Enter"]) {
        true => Ok(()),
        false => Err(format!("tmux couldn't press Enter in its pane {place}")),
    }
}

impl PaneSession {
    fn look(&mut self) {
        if self.scanned.is_some_and(|at| at.elapsed() < SCAN) {
            return;
        }
        self.scanned = Some(Instant::now());
        self.marked = marked(self.spot.shell, &self.ticket);
        self.seen |= !self.marked.is_empty();
        let used_up = || !ticket_path(&self.home, &self.ticket).exists();
        self.over =
            self.marked.is_empty() && (self.seen || used_up() && self.spot.is_back_at_its_prompt());
        if self.found.is_none() && self.seen {
            self.found = sessions_below(&self.config_dir, self.spot.shell)
                .into_iter()
                .find(|pid| self.marked.contains(pid))
                .and_then(Process::of);
        }
    }
}

fn marked(shell: u32, ticket: &str) -> Vec<u32> {
    let wanted = format!("{TICKET}={ticket}");
    below(shell)
        .into_iter()
        .filter(|pid| {
            std::fs::read(format!("/proc/{pid}/environ"))
                .is_ok_and(|env| env.split(|b| *b == 0).any(|pair| pair == wanted.as_bytes()))
        })
        .collect()
}

impl Session for PaneSession {
    fn place(&self) -> Option<String> {
        Some(self.spot.place.clone())
    }

    fn claude(&mut self) -> Option<u32> {
        self.look();
        self.found.as_ref().map(|p| p.pid)
    }

    fn ended(&mut self) -> Option<i32> {
        self.look();
        let gone = match &self.found {
            Some(process) => process.life() == Life::Gone,
            None => self.over,
        };
        gone.then_some(0)
    }

    fn left(&mut self) -> Option<i32> {
        self.ended()
    }

    fn life(&mut self) -> Life {
        self.found.as_ref().map_or(Life::Unknown, Process::life)
    }

    fn stop(&mut self) -> bool {
        let mut all = Group::of(marked(self.spot.shell, &self.ticket));
        if let Some(found) = &self.found {
            all.add(found);
        }
        for (kill, grace) in [(false, STOP_GRACE), (true, KILL_GRACE)] {
            all.signal(kill);
            let late = Instant::now() + grace;
            while !all.gone() && Instant::now() < late {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        all.gone()
    }
}

impl Drop for PaneSession {
    fn drop(&mut self) {
        drop_ticket(&self.home, &self.ticket);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn typed_while_idle_for(looks: usize) -> (Result<(), String>, Vec<String>) {
        let sent = std::cell::RefCell::new(vec![]);
        let left = std::cell::Cell::new(looks);
        let send = |args: &[&str]| {
            sent.borrow_mut().push(match args[0] {
                "send-keys" => args[3..].join(" "),
                other => other.to_string(),
            });
            true
        };
        let idle = || match left.get() {
            0 => Err("the shell in its pane %1 is running something".to_string()),
            n => {
                left.set(n - 1);
                Ok(())
            }
        };
        let typed = type_in(&send, &idle, ("%1", "main:1"), "claude");
        (typed, sent.into_inner())
    }

    #[test]
    fn a_pane_that_stops_being_idle_gets_nothing_more() {
        let clear = ["C-c", "C-e C-u", "set-buffer"];
        for (looks, keys) in [(0, &clear[..0]), (1, &clear[..1]), (2, &clear[..3])] {
            let (typed, sent) = typed_while_idle_for(looks);
            let why = typed.unwrap_err();
            assert!(
                why.contains("running something meanwhile, so its command was not typed"),
                "{why}"
            );
            let sent: Vec<&str> = sent.iter().map(String::as_str).collect();
            let sent = sent.strip_suffix(&["delete-buffer"]).unwrap_or(&sent);
            assert_eq!(sent, keys, "after {looks} looks");
        }
        let (typed, sent) = typed_while_idle_for(3);
        assert_eq!(typed, Ok(()));
        assert_eq!(
            sent,
            ["C-c", "C-e C-u", "set-buffer", "paste-buffer", "Enter"]
        );
    }

    #[test]
    fn the_typed_line_carries_the_ticket_and_never_the_token() {
        let argv = ["claude", "--", "carry on, it's you"].map(String::from);
        let typed = Typed {
            argv: &argv,
            dir: "/w/two words",
            config_dir: Path::new("/h/.claude"),
        };
        let homes = [("CHANNELS_HOME".to_string(), "/h/k".to_string())];
        assert_eq!(
            typed_line(&typed, ("main", "fox"), "/w", "abc", "/b/kiwi", &homes),
            "builtin cd -- '/w/two words' && CHANNELS_HOME=/h/k KIWI_CHANNEL=main KIWI_AS=fox KIWI_UP_TICKET=abc KIWI_UP=1 KIWI_SEAT_TOKEN=\"$(CHANNELS_HOME=/h/k /b/kiwi channel up --redeem abc)\" claude -- 'carry on, it'\\''s you'"
        );
    }
}
