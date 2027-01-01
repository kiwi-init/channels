use super::*;
use crate::hooks::here::real_session;

#[derive(Debug, Clone, PartialEq)]
pub enum Rejoin {
    Same,
    Rebound { agent: String, from: String },
    Legacy,
    Refused(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct LeftSeat {
    pub alias: String,
    pub agent: String,
    pub code: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum LegacySeat {
    Upgraded(Binding),
    Left(Vec<LeftSeat>),
    Ambiguous(Vec<String>),
}

fn filled<'a>(b: &'a Binding, k: &str) -> Option<&'a str> {
    s(b, k).filter(|v| !v.is_empty())
}

fn nearest(
    ctx: &Ctx,
    cfg: &Config,
    from: &str,
    wanted: impl Fn(&Binding) -> bool,
) -> Option<(String, Vec<Binding>)> {
    upward(ctx, &seat_home(ctx, cfg, from))
        .into_iter()
        .find_map(|dir| {
            let seats: Vec<Binding> = seats_at(cfg, &dir)
                .into_iter()
                .filter(|b| wanted(b))
                .collect();
            (!seats.is_empty()).then_some((dir, seats))
        })
}

fn code_of<'a>(cfg: &'a Config, al: &str) -> Option<&'a str> {
    cfgf::channel(cfg, al)
        .and_then(|c| c.get("code"))
        .and_then(Value::as_str)
        .filter(|c| !c.is_empty())
}

fn other_seat(cfg: &Config, session: &str, b: &Binding) -> Option<Binding> {
    cfgf::binding_dirs(cfg)
        .iter()
        .flat_map(|d| seats_at(cfg, d))
        .find(|o| {
            s(o, "session") == Some(session) && has_channel(cfg, alias(o)) && !same_seat(o, b)
        })
}

fn keyless(ctx: &Ctx, cfg: &Config, al: &str, ag: &str) -> Option<String> {
    let room = cfgf::channel(cfg, al).and_then(|c| s(c, "roomId"))?;
    let keys = crate::keys::ProtoKeys {
        home: ctx.home.to_path_buf(),
    };
    keys.identity(room, ag)
        .is_none_or(|id| id.name != ag)
        .then(|| format!("{ag} has no key in \"{al}\" on this machine"))
        .or_else(|| crate::session::people::left_here(cfg, ctx.home, room, ag))
}

fn launched(ctx: &Ctx, b: &Binding) -> bool {
    up_launch(ctx.env).is_some_and(|key| s(b, "upKey") == Some(key.as_str()))
}

fn within_launch(ctx: &Ctx, b: &Binding) -> bool {
    up_launch(ctx.env).is_none() || launched(ctx, b) || holds_seat(b, ctx.env)
}

fn may_move(ctx: &Ctx, b: &Binding, who: &Here) -> bool {
    same_process(ctx, b, who)
        || process_gone(ctx, b) == Some(true)
        || (launched(ctx, b) && !held_elsewhere(ctx, b, who))
}

fn unproven_end(b: &Binding) -> String {
    match (pid_of(b), filled(b, "started")) {
        (Some(pid), Some(_)) => {
            format!("process {pid} still runs, and when it started can't be read")
        }
        _ => "the seat recorded no process it could check".to_string(),
    }
}

pub fn rejoin_seat(
    ctx: &Ctx,
    from: &str,
    al: &str,
    named: Option<&str>,
    who: &Here,
) -> Option<Rejoin> {
    let session = real_session(who)?;
    let cfg = cfgf::load(ctx.home).ok()?;
    if !has_channel(&cfg, al) {
        return None;
    }
    let (dir, found) = nearest(ctx, &cfg, from, |b| {
        alias(b) == al
            && within_launch(ctx, b)
            && match named {
                Some(name) => agent(b) == name,
                None => s(b, "harness") == who.harness.as_deref(),
            }
    })?;
    let [b] = found.as_slice() else {
        return None;
    };
    let ag = agent(b);
    let own_loop = b.get("loop").is_some_and(truthy) && var(ctx.env, "KIWI_LOOP").is_some();
    if s(b, "session") == Some(session) || holds_seat(b, ctx.env) || own_loop {
        return Some(keyless(ctx, &cfg, al, ag).map_or(Rejoin::Same, Rejoin::Refused));
    }
    let harness = filled(b, "harness");
    if harness.is_some() && harness != who.harness.as_deref() {
        return None;
    }
    let name = format!("{ag} in {al}");
    if seat_held_away(&cfg, al, ag, ctx) {
        return Some(Rejoin::Refused(format!(
            "{name} is held by its loop or a kiwi up start"
        )));
    }
    if let Some(other) = other_seat(&cfg, session, b) {
        return Some(Rejoin::Refused(format!(
            "this session is already {} in {}, and one session takes one seat",
            agent(&other),
            alias(&other)
        )));
    }
    if let Some(l) = ctx.listeners.iter().find(|l| {
        l.alias == al
            && l.agent == ag
            && l.session.as_deref() != Some(session)
            && !(who.pid.is_some() && l.pid == who.pid)
    }) {
        let process = l
            .pid
            .map(|p| format!(" in process {p}"))
            .unwrap_or_default();
        let theirs = l
            .session
            .as_ref()
            .map(|x| format!(" (session {x})"))
            .unwrap_or_default();
        let kill = l.pid.map_or("PID".to_string(), |p| p.to_string());
        return Some(Rejoin::Refused(format!(
            "{name} is still listened for by another session{process}{theirs}: end that session (quit it, or `kill {kill}`), then join again"
        )));
    }
    if !may_move(ctx, b, who) {
        match process_gone(ctx, b) {
            Some(gone) if !gone => {
                return Some(Rejoin::Refused(format!(
                    "{name} belongs to another session whose process {} still runs: end that session, then join again",
                    pid_of(b).unwrap_or_default()
                )));
            }
            _ => {
                let why = unproven_end(b);
                return Some(Rejoin::Refused(if harness.is_some() {
                    format!(
                        "nothing shows {name}'s old session ended ({why}): join once with the channel's code and --as {ag} to take it back"
                    )
                } else {
                    format!(
                        "nothing shows {name}'s old session ended (the seat was made before Kiwi knew its harness, and {why}): to take it back, kiwi join {} --as {ag}",
                        code_of(&cfg, al).unwrap_or("CODE")
                    )
                }));
            }
        }
    }
    if let Some(why) = keyless(ctx, &cfg, al, ag) {
        return Some(Rejoin::Refused(why));
    }
    if harness.is_none() {
        return Some(Rejoin::Legacy);
    }
    let place = true_place(ctx);
    let now = ctx.now;
    let moved = cfgf::update(ctx.home, |c| {
        let seats = seats_at(c, &dir);
        let at = seats.iter().position(|x| {
            same_seat(x, b)
                && s(x, "session") == s(b, "session")
                && s(x, "harness") == s(b, "harness")
                && within_launch(ctx, x)
                && may_move(ctx, x, who)
        })?;
        if seat_held_away(c, al, ag, ctx) || other_seat(c, session, b).is_some() {
            return None;
        }
        let was = seats[at].clone();
        let mut next = omit(
            &was,
            &["pid", "started", "model", "harnessSession", "mcode", "loop"],
        );
        if !launched(ctx, &was) {
            next.remove("upKey");
        }
        next.insert("session".into(), session.into());
        if let Some(pid) = who.pid {
            next.insert("pid".into(), pid.into());
        }
        if let Some(started) = start_of(ctx, who.pid) {
            next.insert("started".into(), started.into());
        }
        if let Some(model) = &who.model {
            next.insert("model".into(), model.clone().into());
        }
        extend(&mut next, place_fields(place.as_ref()));
        next.insert("at".into(), now.into());
        next.insert("seen".into(), now.into());
        let seats = seats
            .into_iter()
            .map(|x| if same_seat(&x, b) { next.clone() } else { x })
            .collect();
        store(c, &dir, seats);
        if let Some(from) = filled(&was, "session") {
            note_taken(c, al, ag, from, &dir, now);
            let quiet = now - seen_or_at(&was, now);
            note_took(c, al, ag, from, session, &dir, quiet, now);
        }
        Some(())
    });
    Some(match moved {
        Ok(Some(())) => Rejoin::Rebound {
            agent: ag.to_string(),
            from: s(b, "session").unwrap_or("").to_string(),
        },
        Ok(None) => Rejoin::Refused(format!("{name} changed while this join ran: run it again")),
        Err(e) => Rejoin::Refused(format!("{name} couldn't be moved to this session: {e}")),
    })
}

fn left_alone(ctx: &Ctx, b: &Binding, named: Option<&str>) -> bool {
    let unproven =
        filled(b, "session").is_none() && pid_of(b).is_none() && filled(b, "started").is_none();
    unproven || (named.is_some() && process_gone(ctx, b) == Some(true))
}

pub fn upgrade_legacy_seat(
    ctx: &Ctx,
    from: &str,
    al: &str,
    named: Option<&str>,
    who: &Here,
) -> Result<Option<LegacySeat>, String> {
    let Some(harness) = who.harness.as_deref() else {
        return Ok(None);
    };
    let cfg = cfgf::load(ctx.home)?;
    let Some(code) = code_of(&cfg, al) else {
        return Ok(None);
    };
    let Some((dir, seats)) = nearest(ctx, &cfg, from, |b| {
        alias(b) == al
            && filled(b, "harness").is_none()
            && within_launch(ctx, b)
            && named.is_none_or(|name| agent(b) == name)
    }) else {
        return Ok(None);
    };
    let proven: Vec<&Binding> = seats
        .iter()
        .filter(|b| same_agent(ctx, b, who, None))
        .collect();
    let b = match proven.as_slice() {
        [] => {
            let left: Vec<LeftSeat> = seats
                .iter()
                .filter(|b| left_alone(ctx, b, named))
                .map(|b| LeftSeat {
                    alias: al.to_string(),
                    agent: agent(b).to_string(),
                    code: code.to_string(),
                })
                .collect();
            return Ok((!left.is_empty()).then_some(LegacySeat::Left(left)));
        }
        [b] => *b,
        several => {
            return Ok(Some(LegacySeat::Ambiguous(
                several.iter().map(|b| agent(b).to_string()).collect(),
            )));
        }
    };
    if let Some(why) = keyless(ctx, &cfg, al, agent(b)) {
        return Err(why);
    }
    let place = true_place(ctx);
    let upgraded = cfgf::update(ctx.home, |c| {
        let mut seats = seats_at(c, &dir);
        let at = seats.iter().position(|x| {
            same_seat(x, b)
                && filled(x, "harness").is_none()
                && within_launch(ctx, x)
                && same_agent(ctx, x, who, None)
        })?;
        if seat_held_away(c, al, agent(b), ctx) {
            return None;
        }
        let mut next = omit(&seats[at], &["plain", "tmux"]);
        next.insert("harness".into(), harness.into());
        extend(&mut next, place_fields(place.as_ref()));
        seats[at] = next.clone();
        store(c, &dir, seats);
        Some(next)
    })?;
    Ok(upgraded.map(LegacySeat::Upgraded))
}

pub fn legacy_rejoins(ctx: &Ctx, from: &str, who: &Here, named: Option<&str>) -> Vec<LeftSeat> {
    if who.harness.is_none() {
        return vec![];
    }
    let Ok(cfg) = cfgf::load(ctx.home) else {
        return vec![];
    };
    let found = nearest(ctx, &cfg, from, |b| {
        filled(b, "harness").is_none()
            && left_alone(ctx, b, named)
            && code_of(&cfg, alias(b)).is_some()
            && named.is_none_or(|name| agent(b) == name)
    });
    found
        .map(|(_, seats)| seats)
        .unwrap_or_default()
        .iter()
        .map(|b| LeftSeat {
            alias: alias(b).to_string(),
            agent: agent(b).to_string(),
            code: code_of(&cfg, alias(b)).unwrap_or_default().to_string(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::super::tests::{T, claude};
    use super::*;
    use crate::hooks::procs::fake::FakeProcs;
    use crate::hooks::procs::{ProcInfo, Procs};
    use std::sync::atomic::{AtomicBool, Ordering};

    const GONE: u32 = 999;

    fn seat(fields: Value) -> T {
        let mut b = json!({ "alias": "main", "as": "wren", "at": 1 });
        for (k, v) in fields.as_object().unwrap() {
            b[k] = v.clone();
        }
        T::new(json!({ "channels": { "main": { "code": "mc2-x" } }, "bindings": { "$W": [b] } }))
    }

    fn rejoin(t: &T, listeners: Vec<Listener>, named: Option<&str>) -> Option<Rejoin> {
        t.run(5_000, listeners, |c| {
            rejoin_seat(c, &t.w(), "main", named, &claude("new"))
        })
    }

    fn only(t: &T) -> Binding {
        seats_at(&t.cfg(), &t.w()).remove(0)
    }

    fn refused(r: Option<Rejoin>) -> String {
        match r {
            Some(Rejoin::Refused(why)) => why,
            other => panic!("not refused: {other:?}"),
        }
    }

    #[test]
    fn a_seat_whose_process_ended_moves_to_the_new_session() {
        let t = seat(json!({
            "harness": "claude", "session": "old", "pid": GONE, "started": "x", "model": "m",
            "harnessSession": "old", "upKey": "k", "launcher": "L", "seen": 2_000
        }));
        assert_eq!(
            rejoin(&t, vec![], None),
            Some(Rejoin::Rebound {
                agent: "wren".into(),
                from: "old".into()
            })
        );
        let b = only(&t);
        assert_eq!(
            (s(&b, "session"), n(&b, "pid"), s(&b, "launcher")),
            (Some("new"), Some(100), Some("L"))
        );
        assert_eq!((n(&b, "at"), n(&b, "seen")), (Some(5_000), Some(5_000)));
        for k in ["model", "harnessSession", "upKey"] {
            assert!(!b.contains_key(k), "{k}");
        }
        assert_eq!(t.cfg()["taken"][0]["from"], "old");
        assert_eq!(t.cfg()["took"][0]["to"], "new");
        assert_eq!(t.cfg()["took"][0]["quiet"], 3_000);
        assert_eq!(rejoin(&t, vec![], None), Some(Rejoin::Same));
    }

    #[test]
    fn a_seat_that_may_still_be_someones_stays() {
        let running =
            json!({ "harness": "claude", "session": "old", "pid": 200, "started": "s200" });
        let t = seat(running);
        let was = only(&t);
        assert!(refused(rejoin(&t, vec![], None)).contains("whose process 200 still runs"));
        assert_eq!(only(&t), was);

        let t = seat(json!({ "harness": "claude", "session": "old" }));
        let was = only(&t);
        assert!(
            refused(rejoin(&t, vec![], None))
                .contains("join once with the channel's code and --as wren")
        );
        assert_eq!(only(&t), was);

        let gone = json!({ "harness": "claude", "session": "old", "pid": GONE, "started": "x" });
        let t = seat(gone);
        let theirs = Listener {
            alias: "main".into(),
            agent: "wren".into(),
            session: Some("old".into()),
            pid: Some(77),
            ..Default::default()
        };
        assert!(
            refused(rejoin(&t, vec![theirs], None))
                .contains("in process 77 (session old): end that session (quit it, or `kill 77`)")
        );
        assert_eq!(s(&only(&t), "session"), Some("old"));
    }

    #[test]
    fn a_session_with_a_seat_takes_no_second_one_and_no_other_harness_seat() {
        let t = T::new(json!({
            "channels": { "main": { "code": "c" } },
            "bindings": { "$W": [
                { "alias": "main", "as": "wren", "harness": "claude", "session": "old", "pid": GONE, "started": "x", "at": 1 },
                { "alias": "main", "as": "ash", "harness": "claude", "session": "new", "at": 1 },
                { "alias": "main", "as": "fir", "harness": "codex", "session": "t", "pid": GONE, "started": "x", "at": 1 }
            ] }
        }));
        assert!(
            refused(rejoin(&t, vec![], Some("wren")))
                .contains("this session is already ash in main")
        );
        assert_eq!(rejoin(&t, vec![], Some("fir")), None);
        assert_eq!(rejoin(&t, vec![], None), None);
    }

    #[test]
    fn a_seat_from_before_harnesses_were_known_is_upgraded_only_by_its_own_process() {
        let upgrade = |t: &T, named: Option<&str>| {
            t.run(5_000, vec![], |c| {
                upgrade_legacy_seat(c, &t.w(), "main", named, &claude("new")).unwrap()
            })
        };
        let t = seat(json!({ "pid": 100, "started": "s100", "plain": true }));
        let Some(LegacySeat::Upgraded(b)) = upgrade(&t, None) else {
            panic!("not upgraded");
        };
        assert_eq!((s(&b, "harness"), b.get("plain")), (Some("claude"), None));
        assert_eq!(only(&t), b);

        let t = seat(json!({ "plain": true }));
        let was = only(&t);
        let Some(LegacySeat::Left(left)) = upgrade(&t, None) else {
            panic!("not left");
        };
        assert_eq!(
            (left[0].agent.as_str(), left[0].code.as_str()),
            ("wren", "mc2-x")
        );
        assert_eq!(only(&t), was);

        let t = seat(json!({ "pid": GONE, "started": "x" }));
        assert_eq!(upgrade(&t, None), None);
        assert!(matches!(
            upgrade(&t, Some("wren")),
            Some(LegacySeat::Left(_))
        ));
    }

    struct Meanwhile<F: Fn() + Sync> {
        procs: FakeProcs,
        once: AtomicBool,
        at_start: bool,
        does: F,
    }

    impl<F: Fn() + Sync> Procs for Meanwhile<F> {
        fn info(&self, pid: u32) -> Option<ProcInfo> {
            self.procs.info(pid)
        }
        fn args(&self, pid: u32) -> Option<Vec<String>> {
            self.procs.args(pid)
        }
        fn start(&self, pid: u32) -> Option<String> {
            if self.at_start && !self.once.swap(true, Ordering::Relaxed) {
                (self.does)();
            }
            self.procs.start(pid)
        }
        fn alive(&self, pid: u32) -> bool {
            if !self.once.swap(true, Ordering::Relaxed) {
                (self.does)();
            }
            self.procs.alive(pid)
        }
        fn env_names(&self, pid: u32) -> Option<Vec<String>> {
            self.procs.env_names(pid)
        }
    }

    #[test]
    fn a_session_that_takes_a_seat_while_this_join_runs_gets_no_second_one() {
        let gone = json!({ "harness": "claude", "session": "old", "pid": GONE, "started": "x" });
        let t = seat(gone);
        let was = only(&t);
        let procs = Meanwhile {
            procs: FakeProcs::default().with(100, 1, "claude"),
            once: AtomicBool::new(false),
            at_start: false,
            does: || {
                t.run(4_000, vec![], |c| {
                    cfgf::update(c.home, |cfg| {
                        let ash = json!({ "alias": "main", "as": "ash", "harness": "claude", "session": "new", "at": 1 });
                        let mut seats = seats_at(cfg, &t.w());
                        seats.push(ash.as_object().unwrap().clone());
                        store(cfg, &t.w(), seats);
                    })
                    .unwrap();
                });
            },
        };
        let r = t.run_on(&procs, 5_000, vec![], |c| {
            rejoin_seat(c, &t.w(), "main", Some("wren"), &claude("new"))
        });
        assert!(refused(r).contains("changed while this join ran"));
        assert_eq!(only(&t), was);
    }

    #[test]
    fn a_running_process_whose_start_cannot_be_read_keeps_its_seat() {
        let t = seat(json!({ "harness": "claude", "session": "old", "pid": 300, "started": "x" }));
        let was = only(&t);
        let mut procs = FakeProcs::default().with(300, 1, "claude");
        procs.table.get_mut(&300).unwrap().3 = None;
        let r = t.run_on(&procs, 5_000, vec![], |c| {
            rejoin_seat(c, &t.w(), "main", None, &claude("new"))
        });
        assert!(refused(r).contains("process 300 still runs, and when it started can't be read"));
        assert_eq!(only(&t), was);
    }

    #[test]
    fn a_seat_with_no_key_here_is_not_written() {
        let keyless = |fields: Value| {
            let mut b = json!({ "alias": "main", "as": "wren", "at": 1 });
            for (k, v) in fields.as_object().unwrap() {
                b[k] = v.clone();
            }
            let main = json!({ "code": "mc2-x", "roomId": "room" });
            T::new(json!({ "channels": { "main": main }, "bindings": { "$W": [b] } }))
        };
        let t =
            keyless(json!({ "harness": "claude", "session": "old", "pid": GONE, "started": "x" }));
        let was = t.cfg();
        assert_eq!(
            refused(rejoin(&t, vec![], None)),
            "wren has no key in \"main\" on this machine"
        );
        assert_eq!(t.cfg(), was);

        let t = keyless(json!({ "pid": 100, "started": "s100" }));
        let was = t.cfg();
        let r = t.run(5_000, vec![], |c| {
            upgrade_legacy_seat(c, &t.w(), "main", None, &claude("new"))
        });
        assert!(r.unwrap_err().contains("wren has no key"));
        assert_eq!(t.cfg(), was);
    }

    #[test]
    fn only_the_key_the_loader_opens_counts() {
        let gone = json!({ "alias": "main", "as": "wren", "at": 1, "harness": "claude", "session": "old", "pid": GONE, "started": "x" });
        let main = json!({ "code": "mc2-x", "roomId": "room" });
        let t = T::new(json!({ "channels": { "main": main }, "bindings": { "$W": [gone] } }));
        let home = t.run(0, vec![], |c| c.home.to_path_buf());
        let at = crate::session::people::identity_dir(&home, "room");
        let wren = kiwi_proto::Identity::generate("wren");
        crate::session::join::save_identity(&home, "room", &wren).unwrap();
        std::fs::rename(at.join("wren.json"), at.join("backup.json")).unwrap();
        let was = t.cfg();
        assert!(refused(rejoin(&t, vec![], None)).contains("has no key"));
        let ash = kiwi_proto::Identity::generate("ash");
        crate::session::join::save_identity(&home, "room", &ash).unwrap();
        std::fs::rename(at.join("ash.json"), at.join("wren.json")).unwrap();
        assert!(refused(rejoin(&t, vec![], None)).contains("has no key"));
        assert_eq!(t.cfg(), was);
        std::fs::rename(at.join("backup.json"), at.join("wren.json")).unwrap();
        let moved = rejoin(&t, vec![], None);
        assert!(matches!(moved, Some(Rejoin::Rebound { .. })), "{moved:?}");
    }

    fn started_by_up(mut t: T) -> T {
        t.env.insert("KIWI_UP".into(), "1".into());
        t.env.insert("KIWI_SEAT_TOKEN".into(), "t".into());
        t
    }

    #[test]
    fn an_agent_kiwi_up_started_keeps_its_seat_after_a_clear_or_a_restart() {
        let key = key_of("t");
        for old in [
            json!({ "pid": 100, "started": "s100" }),
            json!({ "pid": 100 }),
            json!({ "pid": GONE, "started": "x" }),
        ] {
            let mut b = json!({ "harness": "claude", "session": "old", "upKey": key });
            for (k, v) in old.as_object().unwrap() {
                b[k] = v.clone();
            }
            let t = started_by_up(seat(b));
            let moved = rejoin(&t, vec![], None);
            assert!(matches!(moved, Some(Rejoin::Rebound { .. })), "{moved:?}");
            let next = t.run(6_000, vec![], |c| {
                seats_for(
                    c,
                    &t.w(),
                    &claude("new"),
                    &SeatOptions::default(),
                    &mut vec![],
                )
            });
            assert_eq!(next.len(), 1, "{old}");
            assert_eq!(s(&only(&t), "upKey"), Some(key.as_str()));
        }
        let gone = json!({ "harness": "claude", "session": "old", "pid": GONE, "started": "x", "upKey": key });
        let t = started_by_up(seat(gone));
        for now in [5_000, 6_000] {
            let opts = SeatOptions::default();
            let found = t.run(now, vec![], |c| {
                seats_for(c, &t.w(), &claude("new"), &opts, &mut vec![])
            });
            assert_eq!(found.len(), 1);
            assert_eq!(s(&only(&t), "upKey"), Some(key.as_str()));
        }
        let nested = json!({ "harness": "claude", "session": "old", "pid": 200, "started": "s200", "upKey": key });
        let t = started_by_up(seat(nested));
        assert!(refused(rejoin(&t, vec![], None)).contains("process 200 still runs"));
    }

    #[test]
    fn under_kiwi_up_only_the_seats_of_that_launch_count() {
        let (mine, other) = (key_of("t"), key_of("other"));
        let folders = |session: &str| {
            let below = format!("$W{}child", std::path::MAIN_SEPARATOR);
            let t = T::new(json!({
                "channels": { "main": { "code": "mc2-x" } },
                "bindings": {
                    "$W": [{ "alias": "main", "as": "wren", "harness": "claude", "session": session, "pid": 100, "started": "s100", "upKey": mine, "at": 1 }],
                    below: [{ "alias": "main", "as": "ash", "harness": "claude", "session": "gone", "pid": GONE, "started": "x", "upKey": other, "at": 1 }]
                }
            }));
            std::fs::create_dir(std::path::Path::new(&t.w()).join("child")).unwrap();
            t
        };
        let child = |t: &T| {
            let below = std::path::Path::new(&t.w()).join("child");
            below.to_string_lossy().into_owned()
        };
        let join = |t: &T, named: Option<&str>| {
            t.run(5_000, vec![], |c| {
                rejoin_seat(c, &child(t), "main", named, &claude("new"))
            })
        };
        for (session, moves) in [("old", true), ("new", false)] {
            let t = started_by_up(folders(session));
            let theirs = seats_at(&t.cfg(), &child(&t));
            match join(&t, None) {
                Some(Rejoin::Rebound { agent, .. }) if moves => assert_eq!(agent, "wren"),
                Some(Rejoin::Same) if !moves => {}
                r => panic!("{session}: {r:?}"),
            }
            assert_eq!(join(&t, Some("ash")), None);
            assert_eq!(s(&only(&t), "session"), Some("new"));
            assert_eq!(s(&only(&t), "upKey"), Some(mine.as_str()));
            assert_eq!(seats_at(&t.cfg(), &child(&t)), theirs);
        }

        let t = folders("old");
        assert!(matches!(
            join(&t, None),
            Some(Rejoin::Rebound { agent, .. }) if agent == "ash"
        ));
    }

    #[test]
    fn a_seat_another_launch_takes_while_this_join_runs_stays_with_it() {
        let gone = json!({ "harness": "claude", "session": "old", "pid": GONE, "started": "x", "upKey": key_of("t") });
        let t = started_by_up(seat(gone));
        let procs = Meanwhile {
            procs: FakeProcs::default().with(100, 1, "claude"),
            once: AtomicBool::new(false),
            at_start: false,
            does: || {
                t.run(4_000, vec![], |c| {
                    cfgf::update(c.home, |cfg| {
                        let mut seats = seats_at(cfg, &t.w());
                        seats[0].insert("upKey".into(), key_of("other").into());
                        store(cfg, &t.w(), seats);
                    })
                    .unwrap();
                });
            },
        };
        let r = t.run_on(&procs, 5_000, vec![], |c| {
            rejoin_seat(c, &t.w(), "main", None, &claude("new"))
        });
        assert!(refused(r).contains("changed while this join ran"));
        assert_eq!(s(&only(&t), "session"), Some("old"));
    }

    #[test]
    fn a_first_claim_leaves_a_seat_that_another_session_or_launch_took_meanwhile() {
        let mine = key_of("t");
        let up = json!({ "harness": "claude", "session": "old", "pid": GONE, "started": "x", "upKey": mine });
        let plain = json!({ "harness": "claude", "session": "old", "pid": GONE, "started": "x" });
        let heard = Listener {
            alias: "main".into(),
            agent: "wren".into(),
            session: Some("new".into()),
            cwd: Some("$W".into()),
            ..Default::default()
        };
        for (record, taker, theirs, listens) in [
            (&up, "theirs", mine.clone(), false),
            (&up, "theirs", key_of("other"), false),
            (&up, "new", mine.clone(), false),
            (&plain, "theirs", mine.clone(), true),
            (&plain, "new", mine, true),
        ] {
            let t = seat(record.clone());
            let t = if listens { t } else { started_by_up(t) };
            let listeners = || {
                let mut l = heard.clone();
                l.cwd = Some(t.w());
                if listens { vec![l] } else { vec![] }
            };
            let opts = SeatOptions::default();
            let claim = |c: &Ctx| seats_for(c, &t.w(), &claude("new"), &opts, &mut vec![]);
            let procs = Meanwhile {
                procs: FakeProcs::default().with(100, 1, "claude"),
                once: AtomicBool::new(false),
                at_start: false,
                does: || {
                    t.run(4_000, vec![], |c| {
                        cfgf::update(c.home, |cfg| {
                            let mut seats = seats_at(cfg, &t.w());
                            seats[0].insert("session".into(), taker.into());
                            seats[0].insert("upKey".into(), theirs.clone().into());
                            store(cfg, &t.w(), seats);
                        })
                        .unwrap();
                    });
                },
            };
            let found = t.run_on(&procs, 5_000, listeners(), claim);
            assert_eq!(found.len(), usize::from(taker == "new"));
            assert!(procs.once.load(Ordering::Relaxed));
            assert_eq!(s(&only(&t), "session"), Some(taker));
            assert_eq!(s(&only(&t), "upKey"), Some(theirs.as_str()));

            let t = seat(record.clone());
            let t = if listens { t } else { started_by_up(t) };
            let mut l = heard.clone();
            l.cwd = Some(t.w());
            let found = t.run(5_000, if listens { vec![l] } else { vec![] }, |c| {
                seats_for(c, &t.w(), &claude("new"), &opts, &mut vec![])
            });
            assert_eq!(found.len(), 1);
            assert_eq!(s(&only(&t), "session"), Some("new"));
        }
    }

    #[test]
    fn a_first_claim_that_could_not_be_written_takes_no_seat() {
        let up = json!({ "harness": "claude", "session": "old", "pid": GONE, "started": "x", "upKey": key_of("t") });
        let plain = json!({ "harness": "claude", "session": "old", "pid": GONE, "started": "x" });
        for listens in [false, true] {
            let t = if listens {
                seat(plain.clone())
            } else {
                started_by_up(seat(up.clone()))
            };
            let l = Listener {
                alias: "main".into(),
                agent: "wren".into(),
                session: Some("new".into()),
                cwd: Some(t.w()),
                ..Default::default()
            };
            let procs = Meanwhile {
                procs: FakeProcs::default().with(100, 1, "claude"),
                once: AtomicBool::new(false),
                at_start: false,
                does: || {
                    t.run(4_000, vec![], |c| {
                        std::fs::write(c.home.join("config.json"), "not json").unwrap()
                    })
                },
            };
            let found = t.run_on(&procs, 5_000, if listens { vec![l] } else { vec![] }, |c| {
                let opts = SeatOptions::default();
                seats_for(c, &t.w(), &claude("new"), &opts, &mut vec![])
            });
            assert!(procs.once.load(Ordering::Relaxed));
            assert_eq!(found, vec![]);
        }
    }

    #[test]
    fn two_first_commands_of_one_session_after_a_clear_both_find_its_seat() {
        let t =
            seat(json!({ "harness": "claude", "session": "old", "pid": 100, "started": "s100" }));
        let first = || {
            t.run(4_000, vec![], |c| {
                let opts = SeatOptions::default();
                seats_for(c, &t.w(), &claude("new"), &opts, &mut vec![])
            })
        };
        let procs = Meanwhile {
            procs: FakeProcs::default().with(100, 1, "claude"),
            once: AtomicBool::new(false),
            at_start: true,
            does: || assert_eq!(first().len(), 1),
        };
        let second = t.run_on(&procs, 5_000, vec![], |c| {
            let opts = SeatOptions::default();
            seats_for(c, &t.w(), &claude("new"), &opts, &mut vec![])
        });
        assert!(procs.once.load(Ordering::Relaxed));
        assert_eq!(second.len(), 1);
        assert_eq!(s(&only(&t), "session"), Some("new"));
    }

    #[test]
    fn a_seat_its_own_runner_holds_stays_as_it_is() {
        let held = json!({ "harness": "claude", "hold": { "key": key_of("t"), "at": 1 } });
        let looped = json!({ "harness": "claude", "loop": true, "session": "old", "pid": 100 });
        for (record, var, value) in [(held, "KIWI_SEAT_TOKEN", "t"), (looped, "KIWI_LOOP", "1")] {
            let mut t = seat(record);
            t.env.insert(var.into(), value.into());
            let was = t.cfg();
            assert_eq!(rejoin(&t, vec![], Some("wren")), Some(Rejoin::Same));
            assert_eq!(t.cfg(), was);
        }
        let mut t = seat(json!({ "harness": "claude", "hold": { "key": key_of("t"), "at": 1 } }));
        t.env.insert("KIWI_SEAT_TOKEN".into(), "other".into());
        assert!(refused(rejoin(&t, vec![], None)).contains("is held by its loop"));
    }

    #[test]
    fn a_look_finds_the_seat_a_claim_would_take_and_writes_nothing() {
        let t =
            seat(json!({ "harness": "claude", "session": "old", "pid": 100, "started": "s100" }));
        let was = t.cfg();
        let find = |claim: Claim| {
            let opts = SeatOptions {
                claim,
                ..SeatOptions::default()
            };
            t.run(5_000, vec![], |c| {
                seats_for(c, &t.w(), &claude("new"), &opts, &mut vec![])
                    .iter()
                    .map(|b| (agent(b).to_string(), s(b, "session").map(str::to_string)))
                    .collect::<Vec<_>>()
            })
        };
        assert_eq!(find(Claim::Look), [("wren".into(), Some("new".into()))]);
        assert_eq!(t.cfg(), was);
        assert_eq!(find(Claim::Yes), [("wren".into(), Some("new".into()))]);
        assert_ne!(t.cfg(), was);
    }
}
