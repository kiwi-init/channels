//! `kiwi lock` and `kiwi unlock` (src/cli/commands/leases.ts): the channel's leases, taken,
//! listed and let go by the seat the command speaks for.

use super::{Out, arg, done, fail, fail_exit, pos};
use crate::session::lease::{AFTER_SKEW_MS, Blocks, Left};
use crate::session::send::SendError;
use crate::session::state::Session;
use crate::store::now_ms;
use crate::{Failure, Shared};
use kiwi_core::format::lease_line;
use kiwi_core::state::leases::place_in;
use kiwi_core::state::tasks::{parse_task_id, task_id};
use kiwi_core::state::types::Lease;
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;

const DEFAULT_LEASE: &str = "30m";
const IN_LINE: i32 = 3;
const WAIT_POLL: Duration = Duration::from_secs(2);
const LEAVE_WITHIN_MS: i64 = 10_000;

fn lists(w: &str) -> bool {
    matches!(w, "status" | "list" | "ls")
}

fn lets_go(w: &str) -> bool {
    matches!(w, "release" | "unlock" | "free")
}

fn stopped(e: &SendError, name: &str, unsure: bool) -> Failure {
    if unsure && !e.out_of_the_channel() {
        fail(format!(
            "{} (you may hold {name} or be in line for it: kiwi lock shows it, kiwi unlock {name} ends it)",
            e.text()
        ))
    } else {
        fail(e.text())
    }
}

struct Asked<'a> {
    name: &'a str,
    ttl: f64,
    note: Option<&'a str>,
    blocks: Blocks,
}

async fn look(
    shared: &Shared,
    seat: &Mutex<Session>,
    name: &str,
) -> Result<Option<Lease>, SendError> {
    let mut s = seat.lock().await;
    s.look_again();
    let view = s.state(&shared.store, now_ms()).await?;
    Ok(view.state.leases.get(name).cloned())
}

async fn ask(
    shared: &Shared,
    seat: &Mutex<Session>,
    me: &str,
    a: &Asked<'_>,
    until: Option<i64>,
) -> Result<Option<Lease>, Failure> {
    let late = || until.is_none_or(|u| now_ms() >= u);
    loop {
        let from = now_ms() - AFTER_SKEW_MS;
        let asked = seat
            .lock()
            .await
            .lease(&shared.store, a.name, a.ttl, a.note, Some(a.blocks))
            .await;
        let e = match asked {
            Ok(l) => return Ok(Some(l)),
            Err(e) if !e.passes() => return Err(stopped(&e, a.name, false)),
            Err(e) => e,
        };
        let holds = |l: &Lease| l.holder.as_deref() == Some(me);
        let landed = |l: &Lease| {
            place_in(l, me) > 0 || (holds(l) && l.until >= from + (a.ttl * 1000.0) as i64)
        };
        let unsure = loop {
            match look(shared, seat, a.name).await {
                Ok(Some(l)) if landed(&l) => return Ok(Some(l)),
                Ok(l) => break l.as_ref().is_some_and(holds),
                Err(e) if !e.passes() => return Err(stopped(&e, a.name, true)),
                Err(_) if late() => break true,
                Err(_) => tokio::time::sleep(WAIT_POLL).await,
            }
        };
        if until.is_none() {
            return Err(stopped(&e, a.name, unsure));
        }
        if late() {
            return Ok(None);
        }
        tokio::time::sleep(WAIT_POLL).await;
    }
}

async fn leave(shared: &Shared, seat: &Mutex<Session>, name: &str) -> Result<Left, SendError> {
    let until = now_ms() + LEAVE_WITHIN_MS;
    loop {
        let left = seat
            .lock()
            .await
            .leave_line(&shared.store, name, until)
            .await;
        match left {
            Err(e) if e.passes() && now_ms() < until => {}
            Ok(None) => {}
            Ok(Some(left)) => return Ok(left),
            Err(e) => return Err(e),
        }
        tokio::time::sleep(WAIT_POLL).await;
    }
}

fn stays(name: &str, holder: &str) -> String {
    format!(
        "you stay in line, because a person who leaves it ends {holder}'s hold (kiwi unlock {name} does that)"
    )
}

async fn time_up(
    shared: &Shared,
    seat: &Mutex<Session>,
    me: &str,
    name: &str,
    wait_text: &str,
    mut out: Vec<String>,
) -> Out {
    let end = match leave(shared, seat, name).await {
        Ok(Left::Mine(l)) => {
            out.push(lease_line(&l, me, now_ms()));
            return done(out.join("\n"), json!(l));
        }
        Ok(Left::Stays { holder }) => stays(name, &holder),
        Ok(Left::Out) => format!("you left the line (kiwi lock {name} --wait asks again)"),
        Err(e) if e.out_of_the_channel() => return Err(fail(e.text())),
        Err(e) => format!(
            "leaving the line failed ({}), so you may still be in it: kiwi unlock {name} leaves it",
            e.text()
        ),
    };
    Ok(json!({
        "text": out.join("\n"),
        "stderr": format!("channels: {name} wasn't yours within {wait_text}: {end}"),
        "exit": 2,
    }))
}

/// `["lock"]` and `["lock", "take"]`: list, or take NAME.
pub async fn lock(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let name = pos(c, 0).map(str::to_string);
    if let Some(n) = name.as_deref().filter(|n| lets_go(n)) {
        return Err(fail(format!(
            "kiwi lock {n} takes no lease named \"{n}\": let one go with kiwi unlock {}",
            pos(c, 1).unwrap_or("NAME")
        )));
    }
    let listing = name.as_deref().is_none_or(lists);
    let (alias, agent) = if listing {
        crate::session::seat_for_read_off_thread(&shared.home, c).await
    } else {
        crate::session::seat_for_cmd_off_thread(&shared.home, c).await
    }
    .map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    let me = s.me().to_string();
    if listing {
        let state = s
            .state(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?
            .state;
        if state.leases.is_empty() {
            return done(
                "no leases: kiwi lock NAME [--ttl 30m] [--note why] takes one",
                json!([]),
            );
        }
        let mut all: Vec<_> = state.leases.values().cloned().collect();
        all.sort_by(|a, b| a.name.cmp(&b.name));
        let now = now_ms();
        let text = all
            .iter()
            .map(|l| lease_line(l, &me, now))
            .collect::<Vec<_>>()
            .join("\n");
        return done(text, json!(all));
    }
    let name = name.unwrap_or_default();
    let wait = match arg(c, "wait") {
        None => None,
        Some(w) => Some(
            super::talk::parse_duration(w)
                .ok_or_else(|| fail(format!("--wait takes a duration like 30m, not \"{w}\"")))?,
        ),
    };
    let blocks = match arg(c, "task") {
        None => Blocks::Own,
        Some(t) => Blocks::Task(
            parse_task_id(t).ok_or_else(|| fail(format!("\"{t}\" isn't a task id (like T12)")))?,
        ),
    };
    let ttl_text = arg(c, "ttl").unwrap_or(DEFAULT_LEASE);
    let ttl = super::talk::parse_duration(ttl_text).ok_or_else(|| {
        fail(format!(
            "--ttl takes a duration like 30m, not \"{ttl_text}\""
        ))
    })?;
    drop(s);
    let until = wait.map(|w| now_ms() + (w * 1000.0) as i64);
    let asked = Asked {
        name: &name,
        ttl,
        note: arg(c, "note"),
        blocks,
    };
    let wait_text = arg(c, "wait").unwrap_or_default();
    let Some(lease) = ask(shared, &seat, &me, &asked, until).await? else {
        return time_up(shared, &seat, &me, &name, wait_text, vec![]).await;
    };
    if lease.holder.as_deref() == Some(me.as_str()) {
        return done(lease_line(&lease, &me, now_ms()), json!(lease));
    }
    let mut out = vec![lease_line(&lease, &me, now_ms())];
    if let Some(t) = lease
        .queue
        .iter()
        .find(|q| q.name == me)
        .and_then(|q| q.task)
    {
        out.push(format!(
            "{} doesn't go quiet while you wait in line",
            task_id(t)
        ));
    }
    let Some(until) = until else {
        let place = place_in(&lease, &me);
        let at = if place == 1 {
            "next".to_string()
        } else {
            format!("number {place} in line")
        };
        return Ok(json!({
            "text": out.join("\n"),
            "data": lease,
            "stderr": format!("channels: you're {at} for {name}, not holding it: you'll be told when it's yours (kiwi lock {name} --wait 30m waits for it)"),
            "exit": IN_LINE,
        }));
    };
    while now_ms() < until {
        tokio::time::sleep(WAIT_POLL).await;
        let mut s = seat.lock().await;
        s.look_again();
        let looked = s.state(&shared.store, now_ms()).await;
        drop(s);
        let state = match looked.map_err(SendError::from) {
            Ok(view) => view.state,
            Err(e) if e.passes() => continue,
            Err(e) if e.out_of_the_channel() => return Err(fail(e.text())),
            Err(e) => match leave(shared, &seat, &name).await {
                Ok(Left::Mine(l)) => {
                    out.push(lease_line(&l, &me, now_ms()));
                    return done(out.join("\n"), json!(l));
                }
                Ok(Left::Stays { holder }) => {
                    return Err(fail(format!("{} ({})", e.text(), stays(&name, &holder))));
                }
                left => return Err(stopped(&e, &name, left.is_err())),
            },
        };
        match state.leases.get(&name) {
            Some(l) if l.holder.as_deref() == Some(me.as_str()) => {
                out.push(lease_line(l, &me, now_ms()));
                return done(out.join("\n"), json!(l));
            }
            Some(l) if place_in(l, &me) > 0 => {}
            _ => {
                return Ok(json!({
                    "text": out.join("\n"),
                    "stderr": format!("channels: you're no longer in line for {name}: kiwi lock {name} asks again"),
                    "exit": IN_LINE,
                }));
            }
        }
    }
    time_up(shared, &seat, &me, &name, wait_text, out).await
}

/// `["lock", "release"]` (`kiwi unlock NAME`).
pub async fn unlock(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let name = pos(c, 0).ok_or_else(|| fail_exit("usage: kiwi unlock NAME", 1))?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    let (_, next) = s
        .unlease(&shared.store, name)
        .await
        .map_err(|e| fail(e.text()))?;
    let text = match next {
        Some(n) => format!("let go of {name}: {n} has it now"),
        None => format!("let go of {name}"),
    };
    done(text, Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::behind::tests::{Channel, Kept, Posts};
    use std::sync::MutexGuard;
    use tokio::task::JoinHandle;

    const BUSY: (u16, &str) = (
        503,
        "the channel is busy or restarting; try again in a moment",
    );

    struct Line {
        ch: Channel,
        _home: tempfile::TempDir,
        d: crate::Daemon,
    }

    impl Line {
        async fn behind_ash() -> Line {
            let line = Line::with_nobody().await;
            line.ash(json!({ "op": "lease.take", "name": "build", "ttl": 600 }));
            line
        }

        async fn with_nobody() -> Line {
            let line = Line::of(Channel::new(1, |_| ("ash", "hello".into())).await).await;
            line.kept().envs[0]["ts"] = json!(now_ms());
            line
        }

        async fn of(ch: Channel) -> Line {
            let (home, d) = ch.daemon().await;
            crate::session::join::save_identity(home.path(), "ROOM", &ch.ash).unwrap();
            ch.kept.lock().unwrap().posts = Posts::Kept;
            Line { ch, _home: home, d }
        }

        fn kept(&self) -> MutexGuard<'_, Kept> {
            self.ch.kept.lock().unwrap()
        }

        fn ash(&self, ev: Value) {
            self.ash_at(ev, now_ms());
        }

        fn ash_at(&self, ev: Value, at: i64) {
            let mut kept = self.kept();
            let seq = kept.envs.len() as i64 + 1;
            kept.envs.push(self.ch.event_at(seq, ev, at, at));
        }

        fn lock(&self, wait: Option<&str>) -> JoinHandle<Out> {
            self.lock_as("wren", wait)
        }

        fn lock_as(&self, who: &str, wait: Option<&str>) -> JoinHandle<Out> {
            let shared = self.d.shared.clone();
            let mut args = json!({ "_": ["build"], "as": who, "channel": "main" });
            if let Some(w) = wait {
                args["wait"] = json!(w);
            }
            let c = CmdParams {
                args: args.as_object().unwrap().clone(),
                ..Default::default()
            };
            tokio::spawn(async move { lock(&shared, &c).await })
        }

        async fn sent(&self, n: usize) {
            while self.kept().envs.len() < n {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }

        async fn in_line(&self, wait: &str) -> JoinHandle<Out> {
            let waiting = self.lock(Some(wait));
            self.sent(3).await;
            tokio::time::sleep(Duration::from_millis(500)).await;
            waiting
        }

        async fn wrens_place(&self) -> usize {
            let seat = self.d.shared.session("main", "wren").unwrap();
            let mut s = seat.lock().await;
            s.look_again();
            let view = s.state(&self.d.shared.store, now_ms()).await.unwrap();
            view.state
                .leases
                .get("build")
                .map_or(0, |l| place_in(l, "wren"))
        }
    }

    async fn ended(waiting: JoinHandle<Out>) -> Out {
        tokio::time::timeout(Duration::from_secs(40), waiting)
            .await
            .expect("the command never ended")
            .unwrap()
    }

    #[tokio::test]
    async fn a_busy_channel_does_not_end_the_wait() {
        let line = Line::behind_ash().await;
        let waiting = line.in_line("60s").await;
        line.kept().down = Some(BUSY);
        tokio::time::sleep(Duration::from_secs(7)).await;
        assert!(!waiting.is_finished());
        line.ash(json!({ "op": "lease.free", "name": "build" }));
        line.kept().down = None;
        let out = ended(waiting).await.unwrap();
        assert_eq!(out["data"]["holder"], "wren", "{out}");
        assert_eq!(out.get("exit"), None);
    }

    #[tokio::test]
    async fn a_busy_channel_at_the_end_still_sees_the_seat_leave_the_line() {
        let line = Line::behind_ash().await;
        let waiting = line.in_line("3s").await;
        assert_eq!(line.wrens_place().await, 1);
        line.kept().down = Some(BUSY);
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert!(!waiting.is_finished());
        line.kept().down = None;
        let out = ended(waiting).await.unwrap();
        assert_eq!(out["exit"], 2);
        let said = out["stderr"].as_str().unwrap();
        assert!(said.contains("you left the line"), "{said}");
        assert_eq!(line.wrens_place().await, 0);
    }

    #[tokio::test]
    async fn a_place_that_could_not_be_left_is_told() {
        let line = Line::behind_ash().await;
        let waiting = line.in_line("3s").await;
        line.kept().down = Some(BUSY);
        let out = ended(waiting).await.unwrap();
        assert_eq!(out["exit"], 2);
        let said = out["stderr"].as_str().unwrap();
        assert!(said.contains("you may still be in it"), "{said}");
        assert!(said.contains("kiwi unlock build leaves it"), "{said}");
    }

    #[tokio::test]
    async fn a_person_whose_wait_ran_out_leaves_the_agent_its_lease() {
        let line = Line::with_nobody().await;
        ended(line.lock(None)).await.unwrap();
        let out = ended(line.lock_as("ash", Some("3s"))).await.unwrap();
        assert_eq!(out["exit"], 2, "{out}");
        let said = out["stderr"].as_str().unwrap();
        assert!(said.contains("you stay in line"), "{said}");
        let seat = line.d.shared.session("main", "wren").unwrap();
        let mut s = seat.lock().await;
        s.look_again();
        let view = s.state(&line.d.shared.store, now_ms()).await.unwrap();
        let lease = &view.state.leases["build"];
        assert_eq!(lease.holder.as_deref(), Some("wren"));
        assert_eq!(place_in(lease, "ash"), 1);
    }

    #[tokio::test]
    async fn an_error_that_stays_ends_the_wait() {
        for (status, why, in_line) in [
            (403, "not a member", false),
            (404, "no such channel", false),
            (400, "what is this", true),
        ] {
            let line = Line::behind_ash().await;
            let waiting = line.in_line("60s").await;
            line.kept().down = Some((status, why));
            let e = ended(waiting).await.unwrap_err().error;
            assert_eq!(e.contains("kiwi unlock build ends it"), in_line, "{e}");
        }
    }

    #[tokio::test]
    async fn an_ask_whose_answer_was_lost_keeps_its_place() {
        let line = Line::behind_ash().await;
        line.kept().posts = Posts::AnswerLost;
        let out = ended(line.lock(None)).await.unwrap();
        assert_eq!(out["exit"], IN_LINE, "{out}");
        assert_eq!(line.wrens_place().await, 1);
    }

    #[tokio::test]
    async fn a_free_lock_whose_answer_was_lost_is_held() {
        for wait in [None, Some("3s"), Some("60s")] {
            let line = Line::with_nobody().await;
            line.kept().posts = Posts::AnswerLost;
            let out = ended(line.lock(wait)).await.unwrap();
            assert_eq!(out["data"]["holder"], "wren", "{out}");
            assert_eq!(out.get("exit"), None);
            assert_eq!(line.kept().envs.len(), 1 + 3, "one ask, sent three times");
        }
    }

    #[tokio::test]
    async fn a_renewal_that_never_arrived_is_not_told_as_one() {
        let line = Line::with_nobody().await;
        let seat = line.d.shared.session("main", "wren").unwrap();
        let store = &line.d.shared.store;
        let short = seat
            .lock()
            .await
            .lease(store, "build", 600.0, None, None)
            .await;
        assert!(short.is_ok());
        line.kept().posts = Posts::Refused;
        let e = ended(line.lock(None)).await.unwrap_err().error;
        assert!(e.contains("you may hold build"), "{e}");
    }

    #[tokio::test]
    async fn a_channel_busy_for_the_whole_wait_ends_it_like_any_other() {
        let line = Line::behind_ash().await;
        line.kept().down = Some(BUSY);
        let out = ended(line.lock(Some("3s"))).await.unwrap();
        assert_eq!(out["exit"], 2);
        let said = out["stderr"].as_str().unwrap();
        assert!(said.contains("you may still be in it"), "{said}");
    }

    #[tokio::test]
    async fn an_ask_that_never_arrived_is_not_told_as_a_place() {
        let line = Line::behind_ash().await;
        line.kept().posts = Posts::Refused;
        let e = ended(line.lock(None)).await.unwrap_err().error;
        assert!(!e.contains("you may hold build"), "{e}");
        let out = ended(line.lock(Some("3s"))).await.unwrap();
        assert_eq!(out["exit"], 2, "{out}");
    }

    #[tokio::test]
    async fn a_hold_about_to_run_out_when_the_wait_ends_is_waited_for() {
        let line = Line::with_nobody().await;
        let taken = now_ms() - 592_000;
        line.kept().envs[0]["ts"] = json!(taken);
        line.ash_at(
            json!({ "op": "lease.take", "name": "build", "ttl": 600 }),
            taken,
        );
        let out = ended(line.lock(Some("2s"))).await.unwrap();
        assert_eq!(out["data"]["holder"], "wren", "{out}");
        assert_eq!(out.get("exit"), None);
    }

    #[tokio::test]
    async fn an_ask_to_a_busy_channel_is_made_again_while_the_wait_lasts() {
        let line = Line::behind_ash().await;
        line.kept().posts = Posts::Refused;
        let waiting = line.lock(Some("60s"));
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert!(!waiting.is_finished());
        line.kept().posts = Posts::Kept;
        line.sent(3).await;
        line.ash(json!({ "op": "lease.free", "name": "build" }));
        let out = ended(waiting).await.unwrap();
        assert_eq!(out["data"]["holder"], "wren", "{out}");
    }
}
