use super::stream::Frames;
use super::{Out, arg, done, fail, fail_exit};
use crate::Shared;
use crate::devices::read_device_list;
use crate::pairing::{self, ForLogin, Machine, Owner, key_ok, read_machine_cert};
use crate::session::http;
use crate::store::now_ms;
use kiwi_core::membership::inline_text;
use kiwi_ipc::CmdParams;
use kiwi_proto::Identity;
use kiwi_proto::enroll::{self, Mailbox, Side, Slot, person_fingerprint};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{oneshot, watch};

const ASK_TTL_MS: i64 = 10 * 60_000;
const ANSWER_WAIT: Duration = Duration::from_secs(10 * 60);
const CALL_TIMEOUT: Duration = Duration::from_secs(15);
const DROP_TIMEOUT: Duration = Duration::from_secs(5);
const GITHUB: &str = "https://github.com";
const NO_APPROVER: &str = "this account has no app that approves devices yet: sign in to the Channels app on your computer first, then run kiwi login again";
const NO_TERMINAL: &str = "kiwi login asks you to check your key, and there's no terminal to ask on: run kiwi login --fingerprint \"<Your key for new devices, from your app's Settings>\"";

static QUESTIONS: Mutex<BTreeMap<String, oneshot::Sender<bool>>> = Mutex::new(BTreeMap::new());

type Failed = crate::Failure;

pub fn streams(c: &CmdParams) -> bool {
    c.path == ["me", "login"]
}

pub async fn cmd(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Option<Out> {
    if !streams(c) {
        return None;
    }
    Some(match arg(c, "answer") {
        Some(question) => answer(question, c.args.get("yes") == Some(&json!(true))),
        None => login(&shared.home, f, c).await,
    })
}

fn answer(question: &str, yes: bool) -> Out {
    let asked = QUESTIONS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(question);
    match asked.map(|tx| tx.send(yes)) {
        Some(Ok(())) => done("", json!({ "answered": yes })),
        _ => Err(fail("that login isn't waiting for an answer any more")),
    }
}

struct Miss {
    status: Option<u16>,
    why: String,
}

impl Miss {
    fn passes(&self) -> bool {
        self.status.is_none_or(|s| s == 429 || s >= 500)
    }
}

async fn fetch(
    url: &str,
    method: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> Result<Value, Miss> {
    let mut all = headers.to_vec();
    if body.is_some() {
        all.push(("content-type", "application/json"));
    }
    let r = http::request(url, method, &all, body.map(str::as_bytes), CALL_TIMEOUT)
        .await
        .map_err(|u| Miss {
            status: None,
            why: format!("couldn't reach {}: {}", u.origin, u.why),
        })?;
    if (200..300).contains(&r.status) {
        return Ok(serde_json::from_slice(&r.body).unwrap_or(Value::Null));
    }
    Err(Miss {
        status: Some(r.status),
        why: refusal(r.status),
    })
}

fn refusal(status: u16) -> String {
    let means = match status {
        401 => ": it didn't accept this sign-in",
        403 => ": it doesn't let this computer do that",
        409 => ": another ask is in the way, so try again in a few minutes",
        429 => ": too many tries, so wait a few minutes",
        500.. => ": it's having trouble, so try again later",
        _ => "",
    };
    format!("the relay returned {status}{means}")
}

fn at(relay: &str, path: &str) -> String {
    format!("{}{path}", relay.trim_end_matches('/'))
}

async fn pause(gone: &watch::Receiver<bool>, wait: Duration) -> Result<(), Failed> {
    let mut gone = gone.clone();
    let left = tokio::time::timeout(wait, gone.wait_for(|g| *g))
        .await
        .is_ok();
    if left {
        return Err(fail("the login stopped: nothing was kept"));
    }
    Ok(())
}

type Say<'a> = &'a (dyn Fn(&str) + Send + Sync);

async fn sign_in(
    relay: &str,
    user: Option<&str>,
    say: Say<'_>,
    gone: &watch::Receiver<bool>,
) -> Result<String, Failed> {
    let config = fetch(&at(relay, "/v1/config"), "GET", &[], None)
        .await
        .map_err(|m| match m.status {
            Some(s) => fail(format!("{relay} returned {s}")),
            None => fail(m.why),
        })?;
    if config["dev"] == true {
        let user: String = user
            .unwrap_or_default()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
            .take(64)
            .collect();
        if user.is_empty() {
            return Err(fail(
                "this relay takes dev sign-in: kiwi login --user <the name your app signed in with>",
            ));
        }
        return Ok(format!("dev:{user}"));
    }
    let client = config["githubClientId"]
        .as_str()
        .filter(|id| config["githubSignIn"] == true && !id.is_empty())
        .ok_or_else(|| {
            fail(format!(
                "{relay} has no sign-in, so this computer can't log in there"
            ))
        })?;
    github(GITHUB, client, say, gone).await
}

async fn github(
    site: &str,
    client: &str,
    say: Say<'_>,
    gone: &watch::Receiver<bool>,
) -> Result<String, Failed> {
    let headers = [("accept", "application/json")];
    let ask = json!({ "client_id": client }).to_string();
    let url = format!("{site}/login/device/code");
    let start = fetch(&url, "POST", &headers, Some(&ask))
        .await
        .unwrap_or(Value::Null);
    let text = |k: &str| start[k].as_str().filter(|s| !s.is_empty());
    let (Some(device), Some(code), Some(page)) = (
        text("device_code"),
        text("user_code"),
        text("verification_uri").filter(|u| u.starts_with("https://")),
    ) else {
        return Err(fail(if start["error"] == "device_flow_disabled" {
            "the GitHub App doesn't have device flow turned on"
        } else {
            "GitHub's sign-in didn't start"
        }));
    };
    say(&format!(
        "sign in with the GitHub account your Channels app uses: open {}",
        inline_text(page, 200)
    ));
    say(&format!("and enter the code {}", inline_text(code, 40)));
    let until = now_ms() + start["expires_in"].as_i64().unwrap_or(900).clamp(0, 3_600) * 1_000;
    let mut every = start["interval"].as_u64().unwrap_or(5);
    let ask = json!({
        "client_id": client,
        "device_code": device,
        "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
    })
    .to_string();
    let url = format!("{site}/login/oauth/access_token");
    loop {
        pause(gone, Duration::from_secs(every.clamp(1, 60))).await?;
        if now_ms() > until {
            return Err(fail("linking timed out"));
        }
        let got = match fetch(&url, "POST", &headers, Some(&ask)).await {
            Ok(v) => v,
            Err(m) if m.passes() => continue,
            Err(_) => return Err(fail("GitHub refused the link")),
        };
        if let Some(token) = got["access_token"].as_str().filter(|t| !t.is_empty()) {
            return Ok(token.to_string());
        }
        match got["error"].as_str() {
            Some("authorization_pending") => {}
            Some("slow_down") => every = got["interval"].as_u64().unwrap_or(every + 5),
            Some("access_denied") => return Err(fail("linking was declined")),
            Some("expired_token") => return Err(fail("linking timed out")),
            _ => return Err(fail("GitHub refused the link")),
        }
    }
}

struct Account<'a> {
    relay: &'a str,
    token: String,
    user: String,
    me: &'a Identity,
}

impl<'a> Account<'a> {
    async fn open(relay: &'a str, token: String, me: &'a Identity) -> Result<Account<'a>, Miss> {
        let headers = [("x-human-token", token.as_str())];
        let got = fetch(&at(relay, "/v1/account"), "GET", &headers, None).await?;
        let user = got["user"].as_str().unwrap_or_default().to_string();
        Ok(Account {
            relay,
            token,
            user,
            me,
        })
    }

    async fn call(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Miss> {
        let text = body.map(|b| b.to_string());
        let signed = kiwi_proto::auth::sign_request(
            self.me,
            &format!("account:{}", self.user),
            method,
            path,
            text.as_deref().unwrap_or_default(),
            u64::try_from(now_ms()).unwrap_or_default(),
        )
        .ok_or_else(|| Miss {
            status: Some(400),
            why: "this computer's key can't sign".into(),
        })?;
        let bearer = format!("Bearer {signed}");
        let headers = [
            ("x-human-token", self.token.as_str()),
            ("authorization", bearer.as_str()),
        ];
        fetch(&at(self.relay, path), method, &headers, text.as_deref()).await
    }

    async fn asked(&self, id: &str) -> Result<Option<Value>, Miss> {
        match self.call("GET", "/v1/account/ask", None).await {
            Ok(e) => Ok((e["id"] == id).then_some(e)),
            Err(m) if matches!(m.status, Some(403 | 404)) => Ok(None),
            Err(m) => Err(m),
        }
    }

    async fn drop_ask(&self, id: &str) {
        let path = format!("/v1/account/ask/{id}");
        let _ = tokio::time::timeout(DROP_TIMEOUT, self.call("DELETE", &path, None)).await;
    }
}

struct GrantBox<'a> {
    relay: &'a str,
    mailbox: Mailbox,
}

impl GrantBox<'_> {
    fn url(&self, rest: &str) -> String {
        at(
            self.relay,
            &format!("/v1/mailbox/{}{rest}", self.mailbox.id),
        )
    }

    async fn grant(&self) -> Result<Option<Value>, Miss> {
        let got = match fetch(&self.url("/b"), "GET", &[], None).await {
            Ok(v) => v,
            Err(m) if m.status == Some(404) => return Ok(None),
            Err(m) => return Err(m),
        };
        got["box"]
            .as_str()
            .and_then(|b| self.mailbox.open(Slot::B, b))
            .and_then(|t| serde_json::from_str(&t).ok())
            .map(Some)
            .ok_or_else(|| Miss {
                status: Some(400),
                why: "the mailbox holds something this code didn't seal".into(),
            })
    }

    async fn drop_box(&self) {
        let url = self.url("");
        let _ = tokio::time::timeout(DROP_TIMEOUT, fetch(&url, "DELETE", &[], None)).await;
    }
}

struct Grant {
    links: Value,
    person: Value,
    owner: Owner,
    cert: Option<Value>,
}

fn read_grant(g: &Value, device: &str) -> Option<Grant> {
    if g["kind"] != "kiwi-enroll-grant" || g["v"].as_f64() != Some(1.0) || !g["relay"].is_string() {
        return None;
    }
    let named = |c: &Value| c["label"].is_string() && c["code"].is_string();
    if !g["channels"].as_array()?.iter().all(named) {
        return None;
    }
    let p = &g["person"];
    let (pk, name, xpk) = (p["pk"].as_str()?, p["name"].as_str()?, p["xpk"].as_str()?);
    let list = read_device_list(g["links"].as_array()?).ok()?;
    if !key_ok(xpk) || list.person != pk || !list.devices.iter().any(|d| d.device == device) {
        return None;
    }
    let cert = match g.get("cert") {
        None => None,
        Some(c) => {
            let read = read_machine_cert(c)?;
            if read["machine"] != device || read["pk"] != pk {
                return None;
            }
            Some(c.clone())
        }
    };
    Some(Grant {
        links: g["links"].clone(),
        person: json!({ "pk": pk, "name": name, "xpk": xpk }),
        owner: Owner {
            pk: pk.to_string(),
            name: name.to_string(),
        },
        cert,
    })
}

fn shown(name: &str) -> String {
    let name = inline_text(name, 60);
    if name.is_empty() {
        "someone".into()
    } else {
        name
    }
}

fn key_of(pk: &str) -> String {
    person_fingerprint(pk).unwrap_or_else(|| "unreadable".into())
}

fn plain_key(key: &str) -> String {
    key.split_whitespace().collect::<String>().to_lowercase()
}

struct Question(String);

impl Drop for Question {
    fn drop(&mut self) {
        QUESTIONS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
    }
}

async fn same_key(f: &Frames, c: &CmdParams, name: &str, key: &str) -> bool {
    f.line(&format!(
        "The key that approved this computer is {key} (it says it's {name})."
    ));
    f.line("Your app shows your key next to the digits it asks for, and in Settings as \"Your key for new devices\".");
    if let Some(given) = arg(c, "fingerprint") {
        return plain_key(given) == plain_key(key);
    }
    let question = Question(enroll::new_nonce());
    let (tx, rx) = oneshot::channel();
    QUESTIONS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(question.0.clone(), tx);
    f.event(json!({
        "ask": question.0,
        "question": format!("Is {key} the key your app shows? [y/N] "),
    }));
    tokio::select! {
        yes = rx => yes.unwrap_or(false),
        _ = f.closed() => false,
        _ = tokio::time::sleep(ANSWER_WAIT) => false,
    }
}

fn os_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macOS",
        "linux" => "Linux",
        "windows" => "Windows",
        other => other,
    }
}

fn poll_every(c: &CmdParams) -> Duration {
    let set = c.env.get("KIWI_LOGIN_POLL_MS").and_then(Value::as_str);
    Duration::from_millis(
        set.and_then(|v| v.parse().ok())
            .filter(|ms| *ms > 0)
            .unwrap_or(1_500),
    )
}

async fn login(home: &Path, f: &Frames, c: &CmdParams) -> Out {
    if arg(c, "fingerprint").is_none() && c.args.get("asks") != Some(&json!(true)) {
        return Err(fail(NO_TERMINAL));
    }
    let relay = arg(c, "relay").map_or_else(pairing::relay_from_env, str::to_string);
    let fresh = {
        let (home, relay) = (home.to_path_buf(), relay.clone());
        crate::codex_queue::on_blocking_pool(move || pairing::login_machine(&home, &relay))
            .await
            .map_err(fail)?
            .map_err(fail)?
    };
    let (machine, label) = match fresh {
        ForLogin::New { machine, label } => (machine, inline_text(&label, 64)),
        ForLogin::Owned { label, owner } => {
            return Err(fail(format!(
                "\"{}\" is already one of {}'s devices (key {}): run kiwi unpair first, then kiwi login",
                inline_text(&label, 64),
                shown(&owner.name),
                key_of(&owner.pk)
            )));
        }
    };
    let me: Identity = machine
        .get("identity")
        .and_then(|i| serde_json::from_value(i.clone()).ok())
        .ok_or_else(|| fail("this computer couldn't make itself a key"))?;
    let say = |line: &str| {
        f.line(line);
    };
    let token = sign_in(&relay, arg(c, "user"), &say, &f.gone).await?;
    let refused = |m: Miss| fail(format!("the relay didn't take the ask: {}", m.why));
    let account = Account::open(&relay, token, &me).await.map_err(refused)?;
    let nonce = enroll::new_nonce();
    let mine = Side {
        device: &me.pk,
        dxpk: me.xpk.as_deref().unwrap_or_default(),
        nonce: &nonce,
    };
    let ask = json!({
        "device": mine.device,
        "dxpk": mine.dxpk,
        "label": label,
        "os": os_name(),
        "as": "computer",
        "at": now_ms(),
        "commit": enroll::commit(mine),
    });
    let made = account
        .call("POST", "/v1/account/ask", Some(json!({ "ask": &ask })))
        .await
        .map_err(|m| match m.status {
            Some(404) => fail(NO_APPROVER),
            _ => refused(m),
        })?;
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'-' || b == b'_';
    let id = made["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.bytes().all(word))
        .ok_or_else(|| fail("the relay gave the ask no id"))?;
    f.line(&format!(
        "asked to add \"{label}\" to your devices: open Channels on your computer and approve it there."
    ));
    let waiting = Waiting {
        account: &account,
        f,
        c,
        id,
        ask: &ask,
        mine,
        label: &label,
        until: now_ms() + ASK_TTL_MS,
    };
    let ended = waiting.approved(home, machine).await;
    if ended.is_err() {
        account.drop_ask(id).await;
    }
    ended
}

struct Waiting<'a> {
    account: &'a Account<'a>,
    f: &'a Frames,
    c: &'a CmdParams,
    id: &'a str,
    ask: &'a Value,
    mine: Side<'a>,
    label: &'a str,
    until: i64,
}

struct Agreed {
    device: String,
    dxpk: String,
    nonce: String,
    digits: String,
    mailbox: Mailbox,
}

impl Agreed {
    fn is(&self, answer: &Value) -> bool {
        answer["device"] == self.device
            && answer["dxpk"] == self.dxpk
            && answer["nonce"] == self.nonce
    }
}

impl Waiting<'_> {
    async fn pause(&self) -> Result<(), Failed> {
        if now_ms() > self.until {
            return Err(fail_exit(
                format!(
                    "nothing approved \"{}\" in time; run kiwi login again to ask again",
                    self.label
                ),
                3,
            ));
        }
        pause(&self.f.gone, poll_every(self.c)).await
    }

    fn turned_away(&self) -> Failed {
        fail_exit(
            format!(
                "your app turned \"{}\" away, or the ask ran out; run kiwi login again to ask again",
                self.label
            ),
            3,
        )
    }

    fn agreed(&self, answer: &Value) -> Option<Agreed> {
        let text = |k: &str| answer[k].as_str();
        let theirs = Side {
            device: text("device")?,
            dxpk: text("dxpk")?,
            nonce: text("nonce")?,
        };
        Some(Agreed {
            digits: enroll::digits(self.mine, theirs)?,
            mailbox: Mailbox::between(self.account.me, self.id, self.mine, theirs)?,
            device: theirs.device.into(),
            dxpk: theirs.dxpk.into(),
            nonce: theirs.nonce.into(),
        })
    }

    async fn answered(&self) -> Result<Agreed, Failed> {
        let wrong = |what: &str| fail(format!("{what} didn't check out; run kiwi login again"));
        let mut first: Option<Agreed> = None;
        loop {
            match self.account.asked(self.id).await {
                Ok(None) => return Err(self.turned_away()),
                Ok(Some(e)) if e["ask"] != *self.ask => {
                    return Err(wrong("the ask the relay showed"));
                }
                Ok(Some(e)) if !e["answer"].is_null() => {
                    let answer = &e["answer"];
                    let agreed = match first.take() {
                        Some(a) => Some(a).filter(|a| a.is(answer)),
                        None => self.agreed(answer),
                    }
                    .ok_or_else(|| wrong("the app's answer"))?;
                    if e["reveal"].is_object() {
                        return Ok(agreed);
                    }
                    let path = format!("/v1/account/ask/{}/reveal", self.id);
                    let nonce = json!({ "nonce": self.mine.nonce });
                    match self.account.call("PUT", &path, Some(nonce)).await {
                        Ok(_) => return Ok(agreed),
                        Err(m) if m.passes() => first = Some(agreed),
                        Err(m) => return Err(fail(m.why)),
                    }
                }
                Ok(Some(_)) if first.is_some() => return Err(wrong("the app's answer")),
                Ok(Some(_)) => {}
                Err(m) if m.passes() => {}
                Err(m) => return Err(fail(m.why)),
            }
            self.pause().await?;
        }
    }

    async fn granted(&self, mailbox: &GrantBox<'_>) -> Result<Value, Failed> {
        let mut last = false;
        loop {
            match mailbox.grant().await {
                Ok(Some(g)) => return Ok(g),
                Ok(None) if last => return Err(self.turned_away()),
                Ok(None) => {}
                Err(m) if m.passes() => {}
                Err(m) => return Err(fail(m.why)),
            }
            self.pause().await?;
            last = match self.account.asked(self.id).await {
                Ok(e) => e.is_none(),
                Err(m) if m.passes() => false,
                Err(m) => return Err(fail(m.why)),
            };
        }
    }

    async fn approved(&self, home: &Path, machine: Machine) -> Out {
        let Agreed {
            digits, mailbox, ..
        } = self.answered().await?;
        self.f.line(&format!(
            "type these digits in your app: {} {}",
            &digits[..3],
            &digits[3..]
        ));
        let mailbox = GrantBox {
            relay: self.account.relay,
            mailbox,
        };
        let raw = self.granted(&mailbox).await?;
        let ended = self.keep(home, machine, &raw).await;
        mailbox.drop_box().await;
        ended
    }

    async fn keep(&self, home: &Path, mut machine: Machine, raw: &Value) -> Out {
        let label = self.label;
        let grant = read_grant(raw, self.mine.device).ok_or_else(|| {
            fail("the app's grant didn't check out (another person's list, or a forged one); run kiwi login again")
        })?;
        let (name, key) = (shown(&grant.owner.name), key_of(&grant.owner.pk));
        if !same_key(self.f, self.c, &name, &key).await {
            return Err(fail(format!(
                "kept nothing, so kiwi login can ask again with a new key. Your app may list \"{label}\" once more under this one: remove that entry. If your app never showed {key}, someone else answered this computer's ask"
            )));
        }
        machine.insert(
            "device".into(),
            json!({ "person": grant.person, "links": grant.links }),
        );
        if let Some(cert) = grant.cert {
            machine.insert("cert".into(), cert);
            machine.insert("person".into(), grant.person);
        }
        let at = home.to_path_buf();
        let taken =
            crate::codex_queue::on_blocking_pool(move || pairing::keep_login(&at, &machine))
                .await
                .map_err(fail)?
                .map_err(fail)?;
        if let Some(owner) = taken {
            return Err(fail(format!(
                "kept nothing: while this login waited, \"{label}\" became one of {}'s devices (key {}). Your app may list it once more under the key this login asked with: remove that entry",
                shown(&owner.name),
                key_of(&owner.pk)
            )));
        }
        done(
            format!(
                "\"{label}\" is one of {name}'s devices now: its agents join your channels on their own. Kept in {}.",
                home.join("machine.json").display()
            ),
            json!({ "label": label, "person": { "pk": grant.owner.pk, "name": name }, "key": key }),
        )
    }
}

#[cfg(test)]
#[path = "login_tests.rs"]
mod tests;
