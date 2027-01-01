//! The `people` group of commands: see the table in `cmds/mod.rs`. Owned by the people porting thread.
//! Ported so far: `me color` (profile.ts), `me hello`, `rooms` (channel.ts, formatRooms),
//! `leave` (channel.ts). `icon` waits on a Session room accessor.

use super::stream::Frames;
use super::{Out, arg, done, fail, pos};
use crate::hooks::config;
use crate::session::card::Refreshed;
use crate::session::http::{Url, connects};
use crate::session::key_files::key_after;
use crate::session::people::{
    Leaving, PRIVATE_LEFT, RelayHas, SeatKey, forget_member, gone_here, identity_dir, keys_in,
    members_in, owner_cant_leave, set_aside,
};
use crate::session::relay_api::noting_gone;
use crate::session::send::{Post, SendError};
use crate::session::{self, state::Session};
use crate::store::now_ms;
use crate::{Failure, SeatSession, Shared};
use kiwi_core::ChannelState;
use kiwi_core::card::Given;
use kiwi_core::membership::inline_text;
use kiwi_core::room_rules::sent_to;
use kiwi_core::wake::{as_option, channel_option};
use kiwi_core::wire::Card;
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;

/// The colours a person can pick (`COLORS` in packages/core/src/protocol.ts).
pub const COLORS: [&str; 10] = [
    "red", "orange", "yellow", "green", "teal", "blue", "indigo", "violet", "pink", "brown",
];

/// Answer this group's paths; `None` for any other path.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    Some(match path.as_slice() {
        ["me"] => me(shared, c).await,
        ["me", "card"] => card(shared, c).await,
        ["me", "prompt"] => prompt(shared, c).await,
        ["me", "color"] => color(shared, c).await,
        ["me", "hello"] => hello(shared, c).await,
        ["me", "unpair"] => unpair(shared).await,
        ["me", "remote"] => remote(shared, c).await,
        ["rooms"] | ["channel", "rooms"] => rooms(shared, c).await,
        ["leave"] | ["channel", "leave"] => Box::pin(leave(shared, c, None)).await,
        _ => return None,
    })
}

async fn own_seat(shared: &Arc<Shared>, c: &CmdParams) -> Result<(String, SeatSession), Failure> {
    let (alias, agent) = session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail(format!("{agent} isn't in {alias} on this computer")))?;
    Ok((alias, seat))
}

async fn state_now(shared: &Arc<Shared>, s: &mut Session) -> Result<ChannelState, Failure> {
    s.look_again();
    let view = s.state(&shared.store, now_ms()).await;
    Ok(view.map_err(|r| fail(r.text()))?.state)
}

async fn me(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let (alias, seat) = own_seat(shared, c).await?;
    let mut s = seat.lock().await;
    let state = state_now(shared, &mut s).await?;
    let me = s.me();
    let member = state.members.get(me);
    let persona = member.and_then(|m| m.persona.as_ref());
    let color = member.and_then(|m| m.color.as_deref());
    let card = member.and_then(|m| m.card.as_ref()).map(|c| &c.card);
    let named = persona.map_or(String::new(), |p| format!(", {}", p.name));
    let mut lines = vec![format!("you are {me}{named} in \"{alias}\"")];
    lines.extend(color.map(|c| format!("colour: {c}")));
    lines.extend(card.map(|c| format!("card: {}", shown_card(Some(c)))));
    done(
        lines.join("\n"),
        json!({ "member": me, "channel": alias, "color": color, "card": card }),
    )
}

fn shown_card(card: Option<&Card>) -> String {
    kiwi_core::format::card_line(card, false, true)
}

async fn card(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let (_, seat) = own_seat(shared, c).await?;
    let asking = super::join::asking(c);
    let detected = asking.detected(&c.cwd).await;
    let tools = arg(c, "tools").unwrap_or_default().split(',');
    let given = Given {
        model: arg(c, "model").map(str::to_string),
        note: arg(c, "note").map(str::to_string),
        tools: tools.map(str::to_string).collect(),
        fresh: None,
    };
    let real = crate::hooks::here::real_session(&asking.who);
    let mut s = seat.lock().await;
    s.look_again();
    let refreshed = s
        .refresh_card(&shared.store, detected.card(), &given, real)
        .await
        .map_err(send_fail)?;
    let state = state_now(shared, &mut s).await?;
    let me = state.members.get(s.me());
    let card = me.and_then(|m| m.card.as_ref()).map(|c| &c.card);
    let (said, sent) = match refreshed {
        Refreshed::Sent => ("card", true),
        Refreshed::Unchanged => ("card unchanged", false),
        Refreshed::Kept(why) => return Err(fail(format!("your card wasn't sent: {why}"))),
    };
    done(
        format!("{said}: {}", shown_card(card)),
        json!({ "sent": sent, "card": card }),
    )
}

async fn prompt(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let (alias, seat) = own_seat(shared, c).await?;
    let mut s = seat.lock().await;
    let state = state_now(shared, &mut s).await?;
    let text = super::join::prompt(&shared.home, c, (&alias, s.me()), &state);
    done(text.as_str(), json!({ "prompt": text }))
}

async fn remote(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    match pos(c, 0) {
        Some("on") => crate::remote::set(shared, true).await.map_err(fail)?,
        Some("off") => crate::remote::set(shared, false).await.map_err(fail)?,
        None | Some("status") => {}
        Some(_) => return Err(fail("usage: kiwi remote on|off|status")),
    }
    let status = crate::remote::status(shared);
    done(crate::remote::text(&status), status)
}

async fn unpair(shared: &Arc<Shared>) -> Out {
    crate::pairing::unpair_here(shared.home.clone())
        .await
        .map_err(fail)?;
    done(
        "your app can't reach this computer any more: it takes no more asks from your app (kiwi login lets it again)",
        json!({ "unpaired": true }),
    )
}

/// `kiwi me color [who] [colour|none]`: the colour list, or set your own colour.
async fn color(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let a = pos(c, 0);
    let b = pos(c, 1);
    let (alias, agent) = session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail(format!("{agent} isn't in {alias} on this computer")))?;
    let mut s = seat.lock().await;
    let me = s.me().to_string();

    let Some(a) = a else {
        s.look_again();
        let view = s
            .state(&shared.store, now_ms())
            .await
            .map_err(|r| fail(r.text()))?;
        let held = colour_holders(&view.state.members);
        let text = COLORS
            .iter()
            .map(|c| {
                let who = held
                    .iter()
                    .find(|(col, _)| col == c)
                    .map(|(_, m)| m.as_str())
                    .unwrap_or("free");
                format!("{:<7} {who}", c)
            })
            .collect::<Vec<_>>()
            .join("\n");
        let data: Vec<Value> = COLORS
            .iter()
            .map(|c| {
                let member = held
                    .iter()
                    .find(|(col, _)| col == c)
                    .map(|(_, m)| m.clone());
                json!({ "color": c, "member": member })
            })
            .collect();
        return done(text, json!({ "colors": data }));
    };

    if b.is_some() && a != me {
        return Err(fail(
            "you pick only your own colour; whoever lets an agent in can pick one for it then",
        ));
    }
    let pick = b.unwrap_or(a);
    let color: Option<&str> = if pick == "none" {
        None
    } else if COLORS.contains(&pick) {
        Some(pick)
    } else {
        return Err(fail(format!(
            "\"{pick}\" isn't a colour: {} (or none)",
            COLORS.join(", ")
        )));
    };

    set_colour(shared, &mut s, &me, color).await?;
    let text = match color {
        Some(c) => format!("your colour is {c}"),
        None => "cleared your colour".to_string(),
    };
    done(text, json!({ "color": color }))
}

pub fn streams(c: &CmdParams) -> bool {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    matches!(path.as_slice(), ["leave"] | ["channel", "leave"]) && flag(c, "here")
}

pub async fn stream_cmd(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Option<Out> {
    if !streams(c) {
        return None;
    }
    if let Some(e) = crate::sock::held_away_refusal(shared.home.clone(), c).await {
        return Some(Err(fail(e)));
    }
    let left = noting_gone(Box::pin(leave(shared, c, Some(f)))).await;
    Some(crate::sock::gone_text(shared, c, left).await)
}

const ONE_TRY: Duration = Duration::from_secs(10);
const BETWEEN_TRIES: Duration = match cfg!(test) {
    true => Duration::from_millis(50),
    false => Duration::from_secs(2),
};
const TRIES_FOR: Duration = match cfg!(test) {
    true => Duration::from_millis(1500),
    false => Duration::from_secs(30),
};

fn answers_badly(at: &str, why: &str) -> Failure {
    fail(format!(
        "the relay at {at} is there, but this went wrong ({why}), so nothing was forgotten: try again in a moment"
    ))
}

async fn stays_away(relay: &Url, mut why: String, f: &Frames) -> Result<(), Failure> {
    let at = relay.origin();
    f.err(&format!(
        "kiwi: no connection to the relay at {at} ({why}). Trying for {} s whether it comes back; until then nothing is forgotten",
        TRIES_FOR.as_secs()
    ));
    let end = Instant::now() + TRIES_FOR;
    loop {
        let last = Instant::now() >= end;
        match connects(relay, ONE_TRY).await {
            Ok(()) => return Err(answers_badly(&at, &why)),
            Err(_) if last => return Ok(()),
            Err(e) => why = e,
        }
        tokio::time::sleep_until(end.min(Instant::now() + BETWEEN_TRIES)).await;
    }
}

fn flag(c: &CmdParams, k: &str) -> bool {
    c.args.get(k).and_then(Value::as_bool) == Some(true)
}

const MESSAGES_DELETED: &str =
    "No other agent here is in it, so its messages and downloads are deleted on this computer too.";

struct Forgotten {
    whole: bool,
    others: Vec<String>,
    unread: Option<PathBuf>,
    after: Option<String>,
    kept: bool,
}

impl Forgotten {
    fn unread_stays(&self, alias: &str) -> Option<String> {
        let path = self.unread.as_ref().filter(|_| !self.whole)?;
        Some(format!(
            "\"{alias}\" and its messages stay on this computer, because {} can't be read and may be its owner's key",
            path.display()
        ))
    }

    fn text(&self, me: &str, alias: &str) -> String {
        let said = if self.whole {
            let what = match &self.after {
                Some(after) => format!(
                    "the channel's messages and its downloads are deleted here. {me}'s key {after}"
                ),
                None => {
                    format!("{me}'s key, the channel's messages and its downloads are deleted here")
                }
            };
            format!("forgot \"{alias}\" on this computer: {what}")
        } else {
            let what = match &self.after {
                Some(after) => format!("what it had read is deleted here. Its key {after}"),
                None => "its key and what it had read are deleted here".into(),
            };
            let others = (!self.others.is_empty())
                .then(|| format!("The channel stays here for {}", self.others.join(", ")));
            let stays: Vec<String> = others.into_iter().chain(self.unread_stays(alias)).collect();
            format!(
                "forgot {me} in \"{alias}\" on this computer: {what}. {}",
                stays.join(". ")
            )
        };
        match self.kept {
            true => format!("{said}\n{PRIVATE_LEFT}"),
            false => said,
        }
    }
}

fn partly_left(me: &str, alias: &str, why: &str) -> String {
    let why = [", so", " and"]
        .iter()
        .flat_map(|by| ["changed", "forgotten"].map(|what| format!("{by} nothing was {what}")))
        .find_map(|end| why.strip_suffix(end.as_str()))
        .unwrap_or(why);
    format!("{me} left \"{alias}\" on the relay, but something stayed on this computer: {why}")
}

fn forget_here(
    shared: &Shared,
    alias: &str,
    me: &str,
    seat: &SeatKey,
) -> Result<Forgotten, Failure> {
    let room = seat.room.as_str();
    let deleted = forget_member(&shared.home, &shared.store, alias, me, seat);
    if let Err(e) = &deleted
        && !gone_here(&shared.home, me, seat)
    {
        return Err(fail(e.clone()));
    }
    super::run::left_for_good(shared, alias, me);
    let mut kept = deleted.map_err(fail)?;
    let stays = |e: rusqlite::Error| {
        fail(format!(
            "{me} is forgotten here, but some of what Kiwi kept of \"{alias}\" could not be: {e}"
        ))
    };
    shared.store.forget_reads(alias, me).map_err(stays)?;
    shared.store.forget_let_in(room, &seat.pk).map_err(stays)?;
    let cfg = config::load(&shared.home).map_err(fail)?;
    let whole = config::channel(&cfg, alias).is_none();
    let mut others = members_in(&cfg, &shared.home, room);
    others.retain(|n| !whole && n != me);
    if whole {
        kept = shared.store.log_forget(&shared.home, room).map_err(stays)?;
        shared.store.forget_members(room).map_err(stays)?;
    }
    Ok(Forgotten {
        whole,
        others,
        unread: keys_in(&shared.home, room).unread.into_iter().next(),
        after: key_after(&shared.home, me, seat),
        kept,
    })
}

/// An agent on its way out of its channel. Unless it left, it stays when this is dropped.
pub(crate) struct Leaver<'a> {
    shared: &'a Shared,
    alias: &'a str,
    name: &'a str,
    left: bool,
}

impl<'a> Leaver<'a> {
    pub(crate) fn new(shared: &'a Shared, alias: &'a str, name: &'a str) -> Self {
        shared.plugins.harness.leaves(alias, name);
        Self {
            shared,
            alias,
            name,
            left: false,
        }
    }
}

impl Drop for Leaver<'_> {
    fn drop(&mut self) {
        if !self.left && self.shared.agent(self.alias, self.name).is_some() {
            self.shared.plugins.harness.stays(self.alias, self.name);
        }
    }
}

async fn gone_for_good(
    s: &mut Session,
    at: &str,
    alias: &str,
    f: &Frames,
) -> Result<String, Failure> {
    let end = Instant::now() + TRIES_FOR;
    let mut said = false;
    let mut errors = None;
    loop {
        let last = Instant::now() >= end;
        let why = match s.relay_has(ONE_TRY).await {
            RelayHas::Yes => {
                return Err(fail(format!(
                    "the relay at {at} still has \"{alias}\", so nothing was changed: close the channel from the Channels app"
                )));
            }
            RelayHas::No => {
                return Ok(format!(
                    "the relay at {at} answers, but it doesn't have this channel"
                ));
            }
            RelayHas::Errors(why) => {
                let why = format!("the relay at {at} answers with errors ({why})");
                errors = Some(why.clone());
                why
            }
            RelayHas::Stalled(why) => {
                format!("the relay at {at} takes the connection, but gives {why}")
            }
            RelayHas::Away(why) => format!("no relay answers at {at} ({why})"),
        };
        if last {
            return Ok(errors.unwrap_or(why));
        }
        if !said {
            said = true;
            f.err(&format!(
                "kiwi: {why}. Trying for {} s whether it comes back; until then nothing is changed",
                TRIES_FOR.as_secs()
            ));
        }
        tokio::time::sleep_until(end.min(Instant::now() + BETWEEN_TRIES)).await;
    }
}

fn seat_key(s: &Session) -> SeatKey {
    SeatKey {
        room: s.access.room.clone(),
        pk: s.access.id.pk.clone(),
    }
}

async fn owner_sets_aside(shared: &Arc<Shared>, s: &mut Session, f: &Frames, alias: &str) -> Out {
    let here = |harness: fn(&str) -> bool| -> Vec<(String, crate::agent::AgentHandle)> {
        let agents = shared.agents.lock().unwrap();
        agents
            .iter()
            .filter(|((ch, _), h)| ch == alias && harness(&h.spec.harness))
            .map(|((_, name), h)| (name.clone(), h.clone()))
            .collect()
    };
    let run_here = || -> Result<(), Failure> {
        let running: Vec<String> = here(|h| h != "none").into_iter().map(|(n, _)| n).collect();
        match running.first() {
            None => Ok(()),
            Some(first) => Err(fail(format!(
                "the daemon runs {} in \"{alias}\", so nothing was changed: end it first with `kiwi agent end {first} {}`",
                running.join(", "),
                channel_option(alias)
            ))),
        }
    };
    run_here()?;
    let relay = s.access.relay.clone();
    let at = Url::parse(&relay).map_or_else(|| "an unreadable address".into(), |u| u.origin());
    let why = tokio::select! {
        why = gone_for_good(s, &at, alias, f) => why?,
        () = f.closed() => return Err(fail("stopped, so nothing was changed")),
    };
    run_here()?;
    let owner = seat_key(s);
    let name = set_aside(&shared.home, alias, &owner).map_err(fail)?;
    for (agent, h) in here(|h| h == "none") {
        shared.close_seat(alias, &agent);
        h.tell(crate::agent::Ctl::Stop);
    }
    shared
        .sessions
        .lock()
        .unwrap()
        .retain(|(ch, _), _| ch != alias);
    let keys = identity_dir(&shared.home, &s.access.room);
    let back = format!(
        "kiwi channel restore {}",
        kiwi_core::wake::shell_word(&name)
    );
    done(
        format!(
            "{why}. \"{alias}\" is set aside on this computer: Kiwi no longer calls its relay, and its agents here have no seat. Its keys stay in {} and its messages stay too. To bring it back: {back}",
            keys.display()
        ),
        json!({ "left": null, "aside": name, "keys": keys, "restore": back }),
    )
}

/// `kiwi leave [--here]`: this seat leaves the channel and its key is forgotten here
/// (channel.ts leave). `--here` also forgets it when the relay can't be reached.
async fn leave(shared: &Arc<Shared>, c: &CmdParams, frames: Option<&Frames>) -> Out {
    let here = flag(c, "here");
    let (alias, agent) = session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail(format!("{agent} isn't in {alias} on this computer")))?;
    let mut s = seat.lock().await;
    let me = s.me().to_string();
    let flags = format!("{} {}", channel_option(&alias), as_option(&me));
    if s.owns_channel() {
        return match frames {
            Some(f) if here => owner_sets_aside(shared, &mut s, f, &alias).await,
            _ => Err(fail(owner_cant_leave(&flags))),
        };
    }
    let key = seat_key(&s);
    let keys = keys_in(&shared.home, &key.room);
    if !keys.names.contains(&me) {
        return Err(fail(format!("{me} isn't in {alias} on this computer")));
    }
    let cfg = config::load(&shared.home).map_err(fail)?;
    if let Some(left) = session::people::left_here(&cfg, &shared.home, &key.room, &me) {
        return Err(fail(left));
    }
    let relay = Url::parse(&s.access.relay).ok_or_else(|| {
        fail(format!(
            "the relay's address kept for \"{alias}\" can't be read ({}), so nothing was forgotten",
            s.access.relay
        ))
    })?;
    let at = relay.origin();
    if let Err(why) = connects(&relay, ONE_TRY).await {
        let Some(f) = frames else {
            return Err(fail(format!(
                "couldn't reach the relay at {at} ({why}), so nothing was forgotten: it may only be down for a moment. If it is gone for good, `kiwi leave --here {flags}` forgets the channel on this computer only; the relay may still list {me}"
            )));
        };
        tokio::select! {
            away = stays_away(&relay, why, f) => away?,
            () = f.closed() => return Err(fail("stopped, so nothing was forgotten")),
        }
        let _leaver = Leaver::new(shared, &alias, &me);
        let gone = forget_here(shared, &alias, &me, &key)?;
        return done(
            format!(
                "{}\nthe relay at {at} couldn't be reached, so it may still list {me}, with its tasks in its name. To come back as {me}, ask the owner for a new join code. If the channel still lists an old {me}, that alone isn't enough: the owner first removes the old one in the Channels app",
                gone.text(&me, &alias)
            ),
            json!({
                "left": null,
                "forgotten": alias,
                "member": me,
                "stillHere": gone.others,
            }),
        );
    }
    let mut leaver = Leaver::new(shared, &alias, &me);
    let left = match s.leave(&shared.store).await {
        Ok(Leaving::Left { back, failed }) => Ok((back, failed)),
        Ok(Leaving::NotReached(u)) => Err(answers_badly(&u.origin, &u.why)),
        Err(e) => Err(fail(e.text())),
    };
    let (back, failed) = left?;
    leaver.left = true;
    let gone = forget_here(shared, &alias, &me, &key)
        .inspect_err(|_| super::run::left_for_good(shared, &alias, &me))
        .map_err(|e| fail(partly_left(&me, &alias, &e.error)))?;
    let mut lines = Vec::new();
    if !back.is_empty() {
        let ids: Vec<String> = back.iter().map(|id| format!("T{id}")).collect();
        lines.push(format!(
            "back on the board, the lead told: {}",
            ids.join(", ")
        ));
    }
    let after = gone.after.as_deref().unwrap_or("is gone from this machine");
    lines.push(format!("{me} left \"{alias}\"; its key {after}"));
    if gone.whole {
        lines.push(MESSAGES_DELETED.into());
    }
    lines.extend(gone.unread_stays(&alias));
    if gone.kept {
        lines.push(PRIVATE_LEFT.into());
    }
    done(
        lines.join("\n"),
        json!({
            "left": alias,
            "member": me,
            "handedBack": back,
            "handBackError": failed,
        }),
    )
}

/// `kiwi rooms`: the side rooms you can post in, with their message counts (channel.ts rooms,
/// formatRooms). Direct and self rooms are left out, as in the TypeScript.
async fn rooms(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let (alias, agent) = session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail(format!("{agent} isn't in {alias} on this computer")))?;
    let mut s = seat.lock().await;
    let me = s.me().to_string();
    s.look_again();
    let view = s
        .state(&shared.store, now_ms())
        .await
        .map_err(|r| fail(r.text()))?;
    let state = &view.state;

    let mut count: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for id in state.room_of.0.values() {
        *count.entry(id.as_str()).or_insert(0) += 1;
    }
    let mut lines = Vec::new();
    let mut data = Vec::new();
    for r in state.rooms.0.values() {
        if r.dm || r.self_ || r.spec.is_some() || !sent_to(Some(r), &me, &state.members) {
            continue;
        }
        let messages = count.get(r.id.as_str()).copied().unwrap_or(0);
        let members: Option<Vec<String>> = r
            .members
            .as_ref()
            .map(|ms| ms.iter().map(|m| m.name.clone()).collect());
        lines.push(room_line(&r.name, &r.id, members.as_deref(), messages));
        data.push(json!({
            "id": r.id,
            "name": r.name,
            "members": members,
            "messages": messages,
        }));
    }
    done(lines.join("\n"), json!({ "rooms": data }))
}

/// One `rooms` line, as formatRooms writes it.
pub fn room_line(name: &str, id: &str, members: Option<&[String]>, messages: usize) -> String {
    let members = match members {
        Some(ms) => format!(" · members only: {}", ms.join(", ")),
        None => String::new(),
    };
    format!(
        "#{} (id {id}){members} · {messages} messages",
        inline_text(name, 40)
    )
}

/// `kiwi me hello`: announce this seat to the channel (profile.ts hello).
async fn hello(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if arg(c, "role").is_some() || arg(c, "about").is_some() {
        return Err(fail(
            "the owner sets roles and rules: ask them in a message (kiwi send --to human \"…\")",
        ));
    }
    let (alias, agent) = session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail(format!("{agent} isn't in {alias} on this computer")))?;
    let mut s = seat.lock().await;
    let me = s.me().to_string();
    let seq = s
        .event(
            &shared.store,
            json!({ "op": "hello" }),
            "joined",
            &[],
            None,
            &Post::default(),
        )
        .await
        .map_err(send_fail)?;
    let state = s.confirm(&shared.store, seq).await.map_err(send_fail)?;
    let persona = state
        .members
        .0
        .get(&me)
        .and_then(|m| m.persona.as_ref())
        .map(|p| format!(" as {}", p.name))
        .unwrap_or_default();
    done(format!("announced {me}{persona}"), json!({ "member": me }))
}

/// Colour to the member who holds it, for active members only (TS: `m.active && m.color`).
fn colour_holders(
    members: &kiwi_core::serde_util::OMap<String, kiwi_core::state::types::Member>,
) -> Vec<(String, String)> {
    members
        .0
        .values()
        .filter(|m| m.active)
        .filter_map(|m| m.color.clone().map(|c| (c, m.name.clone())))
        .collect()
}

/// Send `color.set` for this seat and wait until it is folded.
async fn set_colour(
    shared: &Arc<Shared>,
    s: &mut Session,
    me: &str,
    color: Option<&str>,
) -> Result<(), crate::Failure> {
    let ev = json!({ "op": "color.set", "member": me, "color": color });
    let body = match color {
        Some(c) => format!("{me}'s colour is {c}"),
        None => format!("cleared {me}'s colour"),
    };
    let seq = s
        .event(&shared.store, ev, &body, &[], None, &Post::default())
        .await
        .map_err(send_fail)?;
    s.confirm(&shared.store, seq).await.map_err(send_fail)?;
    Ok(())
}

fn send_fail(e: SendError) -> crate::Failure {
    fail(e.text())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_line_matches_format_rooms() {
        assert_eq!(
            room_line("standup", "r1", None, 3),
            "#standup (id r1) · 3 messages"
        );
        let members = vec!["ana".to_string(), "bo".to_string()];
        assert_eq!(
            room_line("secret", "r2", Some(&members), 0),
            "#secret (id r2) · members only: ana, bo · 0 messages"
        );
    }

    #[test]
    fn colour_list_matches_protocol() {
        assert_eq!(COLORS.len(), 10);
        assert!(COLORS.contains(&"teal"));
        assert!(!COLORS.contains(&"none"));
    }
}
