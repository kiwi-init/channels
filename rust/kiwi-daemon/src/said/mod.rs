pub mod book;
pub mod proof;
mod publish;
pub(crate) mod scheduled;
pub(crate) mod terminal;
#[cfg(all(test, unix))]
mod tests;

pub(crate) use publish::tend;

use crate::Shared;
use crate::agent::{AgentHandle, Ctl};
use crate::pairing::{self, LocalApp};
use book::{New, Said};
use kiwi_core::ChannelState;
use kiwi_core::member_record::{RecordMember, roster_of_records};
use kiwi_core::wire::Message;
use kiwi_harness::HarnessKind;
use proof::{Here, Nonces, Op, Refused, no};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const LIVE_WAIT: Duration = Duration::from_secs(2);
const WORDS_SHOWN: usize = 300;

type Seat = (String, String);

#[derive(Default)]
pub(crate) struct State {
    nonces: Mutex<Nonces>,
    bell: tokio::sync::Notify,
    publishing: Mutex<HashSet<Seat>>,
    told: Mutex<HashMap<Seat, Instant>>,
}

impl State {
    pub(crate) fn ring(&self) {
        self.bell.notify_one();
    }
}

struct Known {
    state: ChannelState,
    roster: Vec<RecordMember>,
    owner_pk: String,
}

struct Seated {
    handle: AgentHandle,
    channel: String,
    agent: String,
}

fn text<'a>(p: &'a Value, k: &str) -> &'a str {
    p.get(k).and_then(Value::as_str).unwrap_or_default()
}

fn unsaved(e: impl std::fmt::Display) -> Refused {
    no(
        "not_saved",
        format!("this computer couldn't read or save it: {e}"),
    )
}

pub(crate) fn takes_images(kind: HarnessKind) -> bool {
    matches!(kind, HarnessKind::Claude | HarnessKind::Codex)
}

async fn known(shared: &Arc<Shared>, channel: &str, agent: &str) -> Option<Known> {
    let access = shared.access(channel, agent)?;
    let (room, owner_pk) = (access.room.clone(), access.owner_pk.clone());
    let open = shared
        .agent(channel, agent)
        .is_some_and(|h| h.state.lock().is_ok_and(|s| s.link == "open"));
    let mut live = None;
    if open && let Some(seat) = shared.session(channel, agent) {
        let store = shared.store.clone();
        let look = tokio::spawn(async move {
            let mut s = seat.lock().await;
            s.look_again();
            s.state(&store, crate::store::now_ms()).await.ok()
        });
        live = tokio::time::timeout(LIVE_WAIT, look)
            .await
            .ok()
            .and_then(Result::ok)
            .flatten();
    }
    let roster = shared.store.roster_kept(&room).ok().flatten()?;
    let state = match live {
        Some(view) => view.state,
        None => {
            let mut s = crate::session::state::Session::new(channel, shared.home.clone(), access);
            s.saved_state(
                &shared.store,
                &roster_of_records(&roster),
                crate::store::now_ms(),
            )?
        }
    };
    Some(Known {
        state,
        roster,
        owner_pk,
    })
}

fn seated(shared: &Shared, p: &Value) -> Result<Seated, Refused> {
    let (room, agent) = (text(p, "room"), text(p, "agent"));
    let all = shared.agents.lock().unwrap();
    let handle = all
        .values()
        .find(|h| h.spec.agent == agent && h.spec.seat.as_ref().is_some_and(|s| s.room == room))
        .cloned()
        .ok_or_else(|| {
            no(
                "not_hosted",
                "Kiwi doesn't run that orchestrator on this computer",
            )
        })?;
    Ok(Seated {
        channel: handle.spec.channel.clone(),
        agent: handle.spec.agent.clone(),
        handle,
    })
}

fn harness_of(seat: &Seated) -> Result<HarnessKind, Refused> {
    let spec = &seat.handle.spec;
    spec.harness
        .parse::<HarnessKind>()
        .ok()
        .filter(|_| spec.headless)
        .ok_or_else(|| {
            no(
                "harness_cant",
                format!(
                    "{} runs in a session Kiwi didn't start, so messages reach it through the channel",
                    spec.agent
                ),
            )
        })
}

fn here_now(shared: &Shared) -> Result<(String, LocalApp), Refused> {
    let m = pairing::read_only(&shared.home)
        .ok()
        .flatten()
        .ok_or_else(|| no("not_here", proof::NO_APP))?;
    let machine = m.get("identity").map(|i| text(i, "pk").to_owned());
    let app = pairing::local_app(&m, crate::store::now_ms());
    Ok((machine.unwrap_or_default(), app))
}

async fn leads(shared: &Arc<Shared>, seat: &Seated) -> Result<Known, Refused> {
    let known = known(shared, &seat.channel, &seat.agent)
        .await
        .ok_or_else(|| {
            no(
                "not_hosted",
                "this computer hasn't read that channel's members yet",
            )
        })?;
    if known.state.lead.as_deref() != Some(seat.agent.as_str()) {
        return Err(no(
            "not_lead",
            format!("{} isn't the channel's orchestrator now", seat.agent),
        ));
    }
    Ok(known)
}

fn app_shown(app: &LocalApp) -> Value {
    match app {
        LocalApp::Key { pk, .. } => json!(pk),
        _ => Value::Null,
    }
}

async fn reach(shared: &Arc<Shared>, p: &Value, by: Option<LocalApp>) -> Value {
    let app = by.map_or_else(|| here_now(shared).map(|(_, app)| app), Ok);
    let shown = app.as_ref().map_or(Value::Null, app_shown);
    let can = async {
        let seat = seated(shared, p)?;
        let kind = harness_of(&seat)?;
        if app? == LocalApp::Unknown {
            return Err(no("not_here", proof::NO_APP));
        }
        leads(shared, &seat).await?;
        Ok(kind)
    };
    match can.await {
        Ok(kind) => json!({
            "takes": true, "app": shown, "images": takes_images(kind),
            "midTurn": if takes_images(kind) { "joins" } else { "after" },
        }),
        Err(no) => json!({ "takes": false, "app": shown, "code": no.code, "why": no.why }),
    }
}

fn proved(
    shared: &Shared,
    p: &Value,
    agent_pk: &str,
    owner_pk: &str,
    op: Op,
    by: Option<LocalApp>,
) -> Result<String, Refused> {
    let (machine, app) = here_now(shared)?;
    let app = by.unwrap_or(app);
    let here = Here {
        machine: &machine,
        app: &app,
        room: text(p, "room"),
        owner_pk,
        agent: text(p, "agent"),
        agent_pk,
        now: crate::store::now_ms(),
    };
    let (proof, person) = (&p["proof"], &p["person"]);
    match op {
        Op::Read => proof::read_once(
            &mut shared.said.nonces.lock().unwrap(),
            &here,
            proof,
            person,
        ),
        _ => proof::proved(&here, op, proof, person),
    }
}

fn keys_of(shared: &Shared, seat: &Seated) -> Result<(String, String), Refused> {
    let access = shared
        .access(&seat.channel, &seat.agent)
        .ok_or_else(|| no("not_hosted", "this computer has no key for that seat"))?;
    Ok((access.id.pk, access.owner_pk))
}

fn addressed(known: &Known, agent: &str, payload: &Value) -> Result<(), Refused> {
    let to = payload.get("to").and_then(Value::as_array);
    if to.is_some_and(|to| {
        !to.is_empty()
            && !to
                .iter()
                .any(|n| n.as_str().is_some_and(|n| n == agent || n == "*"))
    }) {
        return Err(no("not_local", "the message isn't for the orchestrator"));
    }
    let re = payload.get("re").and_then(Value::as_array);
    let outside = re.into_iter().flatten().any(|n| {
        !n.as_i64()
            .is_some_and(|n| kiwi_core::state::places::in_general(&known.state, n))
    });
    if outside {
        return Err(no(
            "not_local",
            "a reply outside the orchestrator's chat goes through the channel",
        ));
    }
    Ok(())
}

async fn submit(shared: &Arc<Shared>, p: &Value, by: Option<LocalApp>) -> Result<Value, Refused> {
    let seat = seated(shared, p)?;
    let kind = harness_of(&seat)?;
    let (agent_pk, owner_pk) = keys_of(shared, &seat)?;
    let by = proved(shared, p, &agent_pk, &owner_pk, Op::Submit, by)?;
    let payload = &p["payload"];
    proof::payload_ok(payload, &p["proof"])?;
    let (room, id) = (text(p, "room"), text(payload, "id"));
    let same = |s: &Said| match s.payload == *payload {
        true => shared.store.said_shown(s).map_err(unsaved),
        false => Err(no("id_reused", "another message already has that ID")),
    };
    if let Some(s) = shared.store.said_find(room, &by, id).map_err(unsaved)? {
        return same(&s);
    }
    let known = leads(shared, &seat).await?;
    let member = proof::may_speak(&known.state, &known.roster, &known.owner_pk, &by)?;
    if member.name != text(payload, "from") {
        return Err(proof::no(
            "not_proved",
            "the message names another member than the one who signed it",
        ));
    }
    addressed(&known, &seat.agent, payload)?;
    let (images, sealed) = proof::images_of(payload, &p["blobs"])?;
    if !images.is_empty() && !takes_images(kind) {
        return Err(no(
            "harness_cant",
            format!("{} can't take images here", kind.label()),
        ));
    }
    let new = New {
        room,
        by: &by,
        channel: &seat.channel,
        agent: &seat.agent,
        payload,
    };
    let kept = shared.store.said_keep(&new, &sealed).map_err(unsaved)?;
    let turn = same(&kept)?;
    seat.handle.tell(Ctl::Said);
    shared.said.ring();
    Ok(turn)
}

fn withdraw(shared: &Shared, p: &Value, by: Option<LocalApp>) -> Result<Value, Refused> {
    let seat = seated(shared, p)?;
    let (agent_pk, owner_pk) = keys_of(shared, &seat)?;
    let by = proved(shared, p, &agent_pk, &owner_pk, Op::Withdraw, by)?;
    let (id, room) = (text(p, "id"), text(p, "room"));
    let find = || shared.store.said_find(room, &by, id).map_err(unsaved);
    let kept = find()?.ok_or_else(|| no("not_saved", "this computer has no such message"))?;
    let proof = &p["proof"];
    if text(proof, "id") != id || text(proof, "digest") != proof::digest(&kept.payload) {
        return Err(no("not_proved", "the proof is for another message"));
    }
    let took = shared.store.said_withdraw(kept.n).map_err(unsaved)?;
    let now = find()?.unwrap_or(kept);
    if !took && now.state != "withdrawn" {
        return Err(no("too_late", "the orchestrator already has that message"));
    }
    shared.store.said_shown(&now).map_err(unsaved)
}

fn turns(shared: &Shared, p: &Value, by: Option<LocalApp>) -> Result<Value, Refused> {
    let seat = seated(shared, p)?;
    let (agent_pk, owner_pk) = keys_of(shared, &seat)?;
    let by = proved(shared, p, &agent_pk, &owner_pk, Op::Read, by)?;
    let turns = shared
        .store
        .said_read(text(p, "room"), &by)
        .map_err(unsaved)?;
    let turns = json!(turns);
    let seen = proof::digest(&turns);
    Ok(match text(p, "seen") == seen {
        true => json!({ "same": true, "seen": seen }),
        false => json!({ "turns": turns, "seen": seen }),
    })
}

fn set_app(shared: &Shared, p: &Value) -> Result<Value, Refused> {
    let app = p
        .get("app")
        .ok_or_else(|| no("not_proved", "turn-app needs an app, or null"))?;
    pairing::set_app(&shared.home, app, crate::store::now_ms())
        .map(|pk| json!({ "app": pk }))
        .map_err(|why| no("not_here", why))
}

pub(crate) async fn verb(
    shared: &Arc<Shared>,
    verb: &str,
    p: &Value,
    by: Option<LocalApp>,
) -> Result<Value, Refused> {
    match verb {
        "turn-app" => set_app(shared, p),
        "turn-reach" => Ok(reach(shared, p, by).await),
        "turn-submit" => submit(shared, p, by).await.map(|t| json!({ "turn": t })),
        "turn-withdraw" => withdraw(shared, p, by).map(|t| json!({ "turn": t })),
        _ => turns(shared, p, by),
    }
}

pub(crate) struct Rights(Option<Known>);

pub(crate) async fn rights(shared: &Arc<Shared>, channel: &str, agent: &str) -> Rights {
    Rights(known(shared, channel, agent).await)
}

impl Rights {
    pub(crate) fn allow(&self, s: &Said) -> Result<(), String> {
        let known = self
            .0
            .as_ref()
            .ok_or("this computer can't read the channel's members now")?;
        if s.copy.state == "own" {
            return scheduled::still_sets(&known.state, &s.by);
        }
        if known.state.lead.as_deref() != Some(s.agent.as_str()) {
            return Err(format!("{} no longer leads this channel", s.agent));
        }
        proof::may_speak(&known.state, &known.roster, &known.owner_pk, &s.by)
            .map(|_| ())
            .map_err(|no| no.why)
    }
}

pub(crate) fn given(store: &crate::store::Store, s: &Said) -> Result<kiwi_harness::Said, String> {
    if s.heard {
        return Ok(words(s).as_str().into());
    }
    let blobs: Vec<Value> = store
        .said_images(s.n)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|(id, data)| json!({ "id": id, "data": kiwi_proto::b64::to_base64(&data) }))
        .collect();
    let (images, _) = proof::images_of(&s.payload, &json!(blobs)).map_err(|no| no.why)?;
    Ok(kiwi_harness::Said {
        text: words(s),
        images,
    })
}

pub(crate) fn words(s: &Said) -> String {
    match s.copy.seq.filter(|_| s.heard) {
        Some(seq) => relayed(&s.payload, seq),
        None => text(&s.payload, "body").to_owned(),
    }
}

fn relayed(payload: &Value, seq: i64) -> String {
    let re = payload.get("re").and_then(Value::as_array);
    let re = re.and_then(|r| r.first()).and_then(Value::as_i64);
    let re = re.map_or(String::new(), |n| format!(", about #{n}"));
    let mut out = format!(
        "{} (#{seq}{re}): {}",
        text(payload, "from"),
        text(payload, "body")
    );
    if let Some(n) = payload.get("imgs").and_then(Value::as_array).map(Vec::len)
        && n > 0
    {
        let what = if n == 1 { "an image" } else { "images" };
        out.push_str(&format!(
            "\n\n(It has {what}: `kiwi msg show {seq}` shows it.)"
        ));
    }
    out
}

pub(crate) fn go_on(words: &str) -> String {
    let shown: String = words.chars().take(WORDS_SHOWN).collect();
    let cut = if shown.len() < words.len() { "…" } else { "" };
    format!(
        "Your turn ended before you answered this message. Go on where you were, without doing again what's already done, then answer it:\n\n{shown}{cut}"
    )
}

#[derive(Clone, Debug, PartialEq)]
pub struct Letter {
    pub seq: i64,
    pub by: String,
    pub payload: Value,
}

pub(crate) fn for_people(state: &ChannelState, to: Option<&[String]>, body: &str) -> bool {
    let named: Vec<String> = match to {
        Some(to) if !to.is_empty() => match crate::session::post::resolve_to(state, Some(to)) {
            Ok(Some(names)) => names,
            _ => return true,
        },
        _ if body.trim_start().starts_with('@') => kiwi_core::changes::mentions_of(body)
            .iter()
            .cloned()
            .collect(),
        _ => return true,
    };
    let agent = |name: &String| {
        let name = name.trim_start_matches('@');
        let seat = state
            .members
            .values()
            .find(|m| m.name.eq_ignore_ascii_case(name));
        seat.is_some_and(|m| !kiwi_core::state::people::is_person(m))
    };
    named.is_empty() || !named.iter().all(agent)
}

const PLAIN: [&str; 10] = [
    "seq", "rts", "rocc", "sigOk", "proven", "lean", "side", "ops", "on", "block",
];

pub(crate) fn letter(m: &Message, state: &ChannelState, agent: &str) -> Option<Letter> {
    let seat = state.members.get(&m.from)?;
    let person = seat.active && kiwi_core::state::people::is_person(seat);
    let to = m.to.as_deref().unwrap_or_default();
    let mine = to.is_empty() || to.iter().any(|n| n == agent || n == "*");
    if !person
        || !mine
        || !m.sig_ok
        || m.from == agent
        || m.pk.as_deref() != Some(seat.pk.as_str())
        || m.kind != "msg"
        || kiwi_core::wire::ignored(state.trust.get(&m.seq).copied())
        || !kiwi_core::state::places::in_general(state, m.seq)
    {
        return None;
    }
    let fields = serde_json::to_value(m).ok()?;
    let mut payload = Map::new();
    for (k, v) in fields.as_object()? {
        if proof::ALLOWED.contains(&k.as_str()) {
            payload.insert(k.clone(), v.clone());
        } else if !PLAIN.contains(&k.as_str()) {
            return None;
        }
    }
    Some(Letter {
        seq: m.seq,
        by: seat.pk.clone(),
        payload: Value::Object(payload),
    })
}
