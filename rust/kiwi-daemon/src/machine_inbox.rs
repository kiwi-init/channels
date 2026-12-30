use crate::Shared;
use crate::machine_line::Lines;
use crate::pairing::{self, Machine};
use crate::relay::{Dial, LinkEvent, WS_PROTOCOL, jitter, open_room};
use crate::remote;
use crate::session::http;
use kiwi_proto::Identity;
use kiwi_proto::crypto::{hkdf, open_from, open_with, seal_with};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::time::Instant;

pub const ASK_MAX_BYTES: usize = 4_096;
pub const ASK_FRESH_MS: i64 = 2 * 60_000;
pub(crate) const ASK_INFO: &str = "kiwi-machine-ask";
const FIRST_RETRY: Duration = Duration::from_secs(1);
const MAX_RETRY: Duration = Duration::from_secs(60);
const LOOK_EVERY: Duration = Duration::from_secs(5);
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const CLAIMS: &str = "machine-asks";
const ASKS_AT_ONCE: usize = 16;
const CLAIM_KEEP_MS: i64 = 15 * 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum By {
    App,
    Computer,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Ask {
    pub signer: String,
    pub by: By,
    pub verb: String,
    pub args: Map<String, Value>,
    pub id: String,
    pub at: i64,
    pub reply: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Refused {
    TooBig,
    Unsealed,
    Malformed,
    Unsigned,
    NotYours,
    Stale,
    Replayed,
}

impl Refused {
    pub(crate) fn word(self) -> &'static str {
        match self {
            Refused::TooBig => "too-big",
            Refused::Unsealed => "unsealed",
            Refused::Malformed => "malformed",
            Refused::Unsigned => "unsigned",
            Refused::NotYours => "not-yours",
            Refused::Stale => "stale",
            Refused::Replayed => "replayed",
        }
    }
}

fn word_ok(s: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn shaped(v: &Value) -> Option<(String, Ask)> {
    let o = v.as_object()?;
    let text = |k: &str| o.get(k).and_then(Value::as_str);
    let known = text("kind") == Some("kiwi-machine-ask")
        && o.get("v").and_then(Value::as_i64) == Some(1)
        && o.len() == 10;
    let (id, reply) = (text("id")?, text("reply")?);
    if !known || !word_ok(id, 8, 64) || !word_ok(reply, 43, 43) {
        return None;
    }
    text("sig")?;
    Some((
        text("machine")?.to_string(),
        Ask {
            signer: text("pk")?.to_string(),
            by: By::App,
            verb: text("verb")?.to_string(),
            args: o.get("args")?.as_object()?.clone(),
            id: id.to_string(),
            at: o.get("at")?.as_i64()?,
            reply: reply.to_string(),
        },
    ))
}

pub(crate) fn read_ask(m: &Machine, id: &Identity, sealed: &str, now: i64) -> Result<Ask, Refused> {
    if sealed.len() > ASK_MAX_BYTES {
        return Err(Refused::TooBig);
    }
    let opened = id
        .xsk
        .as_deref()
        .and_then(|xsk| open_from(xsk, sealed, ASK_INFO))
        .ok_or(Refused::Unsealed)?;
    let raw: Value = serde_json::from_str(&opened).map_err(|_| Refused::Malformed)?;
    let (machine, mut ask) = shaped(&raw).ok_or(Refused::Malformed)?;
    if !kiwi_proto::identity::verify(&raw) {
        return Err(Refused::Unsigned);
    }
    if machine != id.pk {
        return Err(Refused::NotYours);
    }
    if !pairing::app_may(m, &ask.signer, now) {
        if !remote::COMPUTER_VERBS.contains(&ask.verb.as_str())
            || !pairing::computer_may(m, &ask.signer, now)
        {
            return Err(Refused::NotYours);
        }
        ask.by = By::Computer;
    }
    if ask.at.abs_diff(now) > ASK_FRESH_MS.unsigned_abs() {
        return Err(Refused::Stale);
    }
    Ok(ask)
}

pub(crate) fn claim(shared: &Shared, id: &str, now: i64) -> Result<(), Refused> {
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let store = &shared.store;
    for k in store.doc_keys(CLAIMS).map_err(|_| Refused::Replayed)? {
        let at = store.doc(CLAIMS, &k).ok().flatten();
        if at
            .and_then(|v| v.as_i64())
            .is_none_or(|at| now - at > CLAIM_KEEP_MS)
        {
            let _ = store.drop_doc(CLAIMS, &k);
        }
    }
    if store
        .doc(CLAIMS, id)
        .map_err(|_| Refused::Replayed)?
        .is_some()
    {
        return Err(Refused::Replayed);
    }
    store
        .put_receipt(CLAIMS, id, &json!(now))
        .map_err(|_| Refused::Replayed)
}

pub(crate) fn mailbox_id(secret: &str) -> String {
    let hash = Sha256::digest(format!("kiwi-mailbox-id\n{secret}").as_bytes());
    kiwi_proto::b64url(&hash)
}

fn answer_key(secret: &str) -> Option<(String, String)> {
    let ikm = kiwi_proto::from_b64url(secret)?;
    let key = kiwi_proto::b64url(&hkdf(&ikm, "kiwi-mailbox\nb"));
    Some((key, format!("kiwi-mailbox\n{}\nb", mailbox_id(secret))))
}

fn seal_answer(secret: &str, answer: &Value) -> Option<(String, String)> {
    let (key, ad) = answer_key(secret)?;
    let sealed = seal_with(&key, &answer.to_string(), &ad)?;
    Some((mailbox_id(secret), sealed))
}

pub(crate) fn open_answer(secret: &str, sealed: &str, machine: &str, id: &str) -> Option<Value> {
    let (key, ad) = answer_key(secret)?;
    let said: Value = serde_json::from_str(&open_with(&key, sealed, &ad)?).ok()?;
    let text = |k: &str| said.get(k).and_then(Value::as_str);
    let theirs = text("kind") == Some("kiwi-machine-answer")
        && text("id") == Some(id)
        && text("pk") == Some(machine)
        && said.as_object().is_some_and(|o| o.len() == 6)
        && kiwi_proto::identity::verify(&said);
    theirs.then(|| said.get("result").cloned()).flatten()
}

pub(crate) fn identity_of(m: &Machine) -> Option<Identity> {
    let id: Identity = serde_json::from_value(m.get("identity")?.clone()).ok()?;
    id.xsk.is_some().then_some(id)
}

pub(crate) fn relay_of(m: &Machine) -> Option<String> {
    let relay = m.get("relay")?.as_str()?.trim_end_matches('/');
    (!relay.is_empty()).then(|| relay.to_string())
}

fn links_of(m: &Machine) -> Option<&Vec<Value>> {
    m.get("device")?
        .get("links")?
        .as_array()
        .filter(|l| !l.is_empty())
}

#[derive(Clone, PartialEq)]
pub(crate) struct Paired {
    relay: String,
    pub(crate) id: Identity,
    links: Option<Value>,
    cert: Option<Value>,
}

pub(crate) fn paired(m: &Machine) -> Option<Paired> {
    pairing::trusted_person(m)?;
    let links = links_of(m).map(|l| json!(l));
    let cert = m.get("cert").filter(|c| c.is_object()).cloned();
    if links.is_none() && cert.is_none() {
        return None;
    }
    Some(Paired {
        relay: relay_of(m)?,
        id: identity_of(m)?,
        links,
        cert,
    })
}

pub(crate) async fn machine_now(shared: &Shared) -> Option<Machine> {
    let home = shared.home.clone();
    crate::codex_queue::on_blocking_pool(move || pairing::read_only(&home).ok().flatten())
        .await
        .ok()
        .flatten()
}

async fn call(
    p: &Paired,
    method: &str,
    rest: &str,
    body: Option<&Value>,
) -> Option<http::Response> {
    let path = format!("/v1/machine/{}{rest}", p.id.pk);
    let text = body.map(Value::to_string).unwrap_or_default();
    let now = u64::try_from(crate::store::now_ms()).unwrap_or_default();
    let scope = format!("machine:{}", p.id.pk);
    let token = kiwi_proto::auth::sign_request(&p.id, &scope, method, &path, &text, now)?;
    let auth = format!("Bearer {token}");
    let mut headers = vec![("authorization", auth.as_str())];
    if body.is_some() {
        headers.push(("content-type", "application/json"));
    }
    let sent = body.map(|_| text.as_bytes());
    http::request(
        &format!("{}{path}", p.relay),
        method,
        &headers,
        sent,
        HTTP_TIMEOUT,
    )
    .await
    .ok()
}

fn fine(r: &http::Response) -> bool {
    (200..300).contains(&r.status)
}

async fn register(shared: &Shared, p: &Paired) -> bool {
    if let Some(links) = &p.links {
        let by_list = call(p, "PUT", "", Some(&json!({ "links": links }))).await;
        if by_list.as_ref().is_some_and(fine) {
            return true;
        }
    }
    let Some(cert) = &p.cert else {
        return false;
    };
    let Some(by_cert) = call(p, "PUT", "", Some(&json!({ "cert": cert }))).await else {
        return false;
    };
    if by_cert.status == 200 && p.links.is_none() {
        let said: Value = serde_json::from_slice(&by_cert.body).unwrap_or_default();
        if let Some(links) = said.get("links").and_then(Value::as_array).cloned() {
            let home = shared.home.clone();
            let _ = crate::codex_queue::on_blocking_pool(move || {
                pairing::take_device_list(&home, &links, crate::store::now_ms())
            })
            .await;
        }
    }
    fine(&by_cert)
}

async fn answer(p: &Paired, ask: &Ask, result: Value) {
    let said = json!({ "kind": "kiwi-machine-answer", "v": 1, "id": ask.id, "result": result });
    let Some(signed) = said.as_object().and_then(|o| p.id.sign(o)) else {
        return;
    };
    let Some((mailbox, sealed)) = seal_answer(&ask.reply, &Value::Object(signed)) else {
        return;
    };
    let body = json!({ "box": sealed }).to_string();
    let _ = http::request(
        &format!("{}/v1/mailbox/{mailbox}/b", p.relay),
        "PUT",
        &[("content-type", "application/json")],
        Some(body.as_bytes()),
        HTTP_TIMEOUT,
    )
    .await;
}

fn delivered(frame: &Value) -> Option<(String, String)> {
    let b = frame.get("box")?;
    let id = b.get("id")?.as_str().filter(|i| word_ok(i, 22, 22))?;
    Some((id.to_string(), b.get("box")?.as_str()?.to_string()))
}

async fn handle(shared: Arc<Shared>, p: Paired, box_id: String, sealed: String) {
    let drop_box = format!("/inbox/{box_id}");
    let Some(m) = machine_now(&shared).await else {
        return;
    };
    let now = crate::store::now_ms();
    let read = read_ask(&m, &p.id, &sealed, now).and_then(|ask| {
        if ask.verb != "start" {
            claim(&shared, &ask.id, now)?;
        }
        Ok(ask)
    });
    let ask = match read {
        Ok(ask) => ask,
        Err(why) => {
            remote::note(&shared.home, &["refused", why.word(), &box_id]);
            call(&p, "DELETE", &drop_box, None).await;
            return;
        }
    };
    let result = remote::run(&shared, &ask).await;
    let done = result.get("ok") == Some(&Value::Bool(true));
    let outcome = if done { "done" } else { "refused" };
    remote::note(&shared.home, &[&ask.verb, outcome, &ask.id]);
    answer(&p, &ask, result).await;
    call(&p, "DELETE", &drop_box, None).await;
    if ask.verb == "unpair" && done {
        let _ = pairing::unpair_here(shared.home.clone()).await;
    }
}

fn dial(p: &Paired) -> Option<Dial> {
    let path = format!("/v1/machine/{}/ws", p.id.pk);
    let now = u64::try_from(crate::store::now_ms()).unwrap_or_default();
    let scope = format!("machine:{}", p.id.pk);
    let token = kiwi_proto::auth::sign_request(&p.id, &scope, "GET", &path, "", now)?;
    let ws = p.relay.replacen("http", "ws", 1);
    Some(Dial {
        url: format!("{ws}{path}"),
        protocols: vec![WS_PROTOCOL.into(), token],
    })
}

async fn changed(shared: &Weak<Shared>, p: &Paired) {
    loop {
        tokio::time::sleep(LOOK_EVERY).await;
        let Some(s) = shared.upgrade() else { return };
        if machine_now(&s).await.as_ref().and_then(paired).as_ref() != Some(p) {
            return;
        }
    }
}

async fn hold(shared: &Weak<Shared>, p: &Paired) -> bool {
    let Some(d) = dial(p) else { return false };
    let (events, mut link) = mpsc::channel(16);
    let (out, mut outbox) = mpsc::unbounded_channel();
    let room = Arc::new(tokio::sync::Semaphore::new(ASKS_AT_ONCE));
    let mut lines = Lines::default();
    let take = async {
        while let Some(e) = link.recv().await {
            let Some(s) = shared.upgrade() else { return };
            match e {
                LinkEvent::Open => s.remote_online(true),
                LinkEvent::Frame(f) if f.get("line").is_some() => lines.take(&s, p, &out, &f),
                LinkEvent::Frame(f) => {
                    let free = room.clone().try_acquire_owned();
                    if let (Some((id, sealed)), Ok(held)) = (delivered(&f), free) {
                        let p = p.clone();
                        tokio::spawn(async move {
                            handle(s, p, id, sealed).await;
                            drop(held);
                        });
                    }
                }
                LinkEvent::Closed { .. } => {}
            }
        }
    };
    let opened = tokio::select! {
        (_, _, opened) = open_room(d, &events, &mut outbox) => opened,
        () = take => true,
        () = changed(shared, p) => true,
    };
    if let Some(s) = shared.upgrade() {
        s.remote_online(false);
    }
    opened
}

pub(crate) async fn run(shared: Weak<Shared>) {
    let mut wait = FIRST_RETRY;
    loop {
        let Some(s) = shared.upgrade() else { return };
        if s.stopping() {
            return;
        }
        let Some(p) = machine_now(&s).await.as_ref().and_then(paired) else {
            drop(s);
            tokio::time::sleep(LOOK_EVERY).await;
            continue;
        };
        let registered = register(&s, &p).await;
        drop(s);
        let from = Instant::now();
        let held = registered && hold(&shared, &p).await;
        if held && from.elapsed() > MAX_RETRY {
            wait = FIRST_RETRY;
        }
        tokio::select! {
            () = tokio::time::sleep(jitter(wait)) => {}
            () = changed(&shared, &p) => wait = FIRST_RETRY,
        }
        wait = (wait * 2).min(MAX_RETRY);
    }
}

#[cfg(test)]
#[path = "machine_inbox_tests.rs"]
mod tests;
