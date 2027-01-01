use super::host::{self, Env, PaneSpot};
use super::seat::{SEAT_TOKEN, STOP_GRACE, Session, UP_LAUNCH, below, sessions_below};
use super::{drop_ticket, new_ticket};
use crate::hooks::config;
use crate::hooks::procs::{Procs, System};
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
    found: Option<u32>,
    seen: bool,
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
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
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
    if let Err(why) = type_in(&spot, &tmux, &line) {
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

fn type_in(spot: &PaneSpot, tmux: &str, line: &str) -> Result<(), String> {
    let send = |args: &[&str]| {
        let mut argv: Vec<String> = [tmux, "-u", "-S", &spot.socket].map(str::to_string).into();
        argv.extend(args.iter().map(|a| a.to_string()));
        host::run(&argv, 5_000).ok
    };
    let pane = spot.pane.as_str();
    let place = &spot.place;
    if !send(&["send-keys", "-t", pane, "C-c"]) {
        return Err(format!("tmux couldn't reach its pane {place}"));
    }
    std::thread::sleep(SETTLE);
    if !send(&["send-keys", "-t", pane, "C-e", "C-u"]) {
        return Err(format!("tmux couldn't clear the line in its pane {place}"));
    }
    let buffer = format!("kiwi-up-{}", std::process::id());
    let pasted = send(&["set-buffer", "-b", &buffer, "--", line])
        && send(&["paste-buffer", "-p", "-d", "-b", &buffer, "-t", pane]);
    if !pasted {
        send(&["delete-buffer", "-b", &buffer]);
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
        if self.found.is_none() && self.seen {
            self.found = sessions_below(&self.config_dir, self.spot.shell)
                .into_iter()
                .find(|pid| self.marked.contains(pid));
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
        self.found
    }

    fn ended(&mut self) -> Option<i32> {
        self.look();
        let gone = match self.found {
            Some(pid) => !System.alive(pid),
            None => self.seen && self.marked.is_empty(),
        };
        gone.then_some(0)
    }

    fn stop(&mut self) {
        let mut all = marked(self.spot.shell, &self.ticket);
        all.extend(self.found.filter(|pid| !all.contains(pid)));
        host::signal(&all, false);
        let late = Instant::now() + STOP_GRACE;
        while all.iter().any(|p| System.alive(*p)) && Instant::now() < late {
            std::thread::sleep(Duration::from_millis(100));
        }
        host::signal(&all, true);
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
