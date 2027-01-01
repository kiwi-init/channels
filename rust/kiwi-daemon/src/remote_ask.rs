use crate::Shared;
use crate::cmds::spawn_on::{answered, words};
use crate::devices::Device;
use crate::machine_inbox::{
    ASK_INFO, ASK_MAX_BYTES, identity_of, machine_now, mailbox_id, open_answer, relay_of,
};
use crate::pairing;
use crate::remote_lead::prove;
use crate::session::history::Access;
use crate::session::http;
use kiwi_proto::Identity;
use kiwi_proto::crypto::seal_to;
use serde_json::{Map, Value, json};
use std::time::Duration;
use tokio::time::Instant;

const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const ANSWER_WAIT: Duration = Duration::from_secs(35);
const POLL: Duration = Duration::from_secs(1);

#[derive(Debug)]
pub(crate) enum Lost {
    Unsure(String),
    Never(String),
    Taken(String),
}

impl Lost {
    pub(crate) fn text(self) -> String {
        match self {
            Lost::Unsure(why) | Lost::Never(why) | Lost::Taken(why) => why,
        }
    }
}

pub(crate) struct Link {
    me: Identity,
    relay: String,
    pub to: Device,
}

fn named(all: &[Device]) -> String {
    let mut names: Vec<&str> = all.iter().map(|d| d.label.as_str()).collect();
    names.sort_unstable();
    names.join(", ")
}

pub(crate) fn pick(all: Vec<Device>, name: &str) -> Result<Device, String> {
    let known = named(&all);
    let mut same = all
        .into_iter()
        .filter(|d| d.device == name || d.label.eq_ignore_ascii_case(name));
    match (same.next(), same.next()) {
        (Some(one), None) => Ok(one),
        (Some(_), Some(_)) => Err(format!(
            "more than one of your computers is called {name}: rename one in the app's settings"
        )),
        (None, _) if known.is_empty() => Err(
            "this computer knows no other computer of yours: add one with kiwi login there".into(),
        ),
        (None, _) => Err(format!(
            "no computer of yours is called {name}: there is {known}"
        )),
    }
}

pub(crate) async fn link(shared: &Shared, name: &str) -> Result<Link, String> {
    let m = machine_now(shared)
        .await
        .ok_or("this computer isn't one of your devices yet: kiwi login")?;
    let to = pick(pairing::other_computers(&m, crate::store::now_ms()), name)?;
    Ok(Link {
        me: identity_of(&m).ok_or("this computer has no key to ask with")?,
        relay: relay_of(&m).ok_or("this computer has no relay")?,
        to,
    })
}

pub(crate) async fn knows(shared: &Shared, key: &str) -> Result<bool, String> {
    let home = shared.home.clone();
    let read = crate::codex_queue::on_blocking_pool(move || pairing::read_only(&home));
    let Some(m) = read.await.and_then(|m| m)? else {
        return Ok(false);
    };
    let all = pairing::other_computers(&m, crate::store::now_ms());
    Ok(all.iter().any(|d| d.device == key))
}

const FOLDERS_WAIT: Duration = Duration::from_secs(5);

async fn folders_on(shared: &Shared, to: &Device, code: &str, access: &Access) -> String {
    let label = to.label.replace(char::is_control, " ");
    let asked = async {
        let there = link(shared, &to.device).await?;
        let args = json!({ "code": code });
        let ask = Asking {
            lead: &access.id,
            room: &access.room,
            verb: "places",
            args: args.as_object().cloned().unwrap_or_default(),
        };
        answered(there.ask(ask).await.map_err(Lost::text)?, &label)
    };
    match tokio::time::timeout(FOLDERS_WAIT, asked).await {
        Ok(Ok(said)) => folder_line(&label, &words(&said, "folders")),
        Ok(Err(why)) => format!("- {label}: {why}"),
        Err(_) => format!("- {label}: didn't answer just now, so its folders aren't known"),
    }
}

fn folder_line(label: &str, folders: &[String]) -> String {
    match folders {
        [] => {
            format!("- {label}: no folder yet, a person starts the first agent there from the app")
        }
        some => format!("- {label}: {}", some.join(", ")),
    }
}

pub(crate) async fn tell_lead(
    shared: &Shared,
    alias: &str,
    lead: Option<&Access>,
    brief: &mut String,
) {
    let (Some(access), Some(m)) = (lead, machine_now(shared).await) else {
        return;
    };
    let all = pairing::other_computers(&m, crate::store::now_ms());
    let cfg = crate::hooks::config::load(&shared.home).unwrap_or_default();
    let code = crate::hooks::config::channel(&cfg, alias)
        .and_then(|ch| ch.get("code")?.as_str().map(str::to_string));
    let Some(code) = code.filter(|_| !all.is_empty()) else {
        return;
    };
    let asks = all.iter().map(|to| folders_on(shared, to, &code, access));
    let lines = futures_util::future::join_all(asks).await.join("\n");
    brief.push_str(&format!(
        "\n\nThis person's other computers, with the folders this project may use there:\n{lines}\n`kiwi spawn --role coder --on NAME --folder DIR` starts an agent on one; `kiwi end` ends it from here too."
    ));
}

fn fresh() -> Result<String, String> {
    let mut raw = [0u8; 32];
    getrandom::getrandom(&mut raw).map_err(|e| e.to_string())?;
    Ok(kiwi_proto::b64url(&raw))
}

pub(crate) struct Asking<'a> {
    pub lead: &'a Identity,
    pub room: &'a str,
    pub verb: &'a str,
    pub args: Map<String, Value>,
}

impl Link {
    pub(crate) async fn ask(&self, a: Asking<'_>) -> Result<Value, Lost> {
        let id = fresh().map_err(Lost::Never)?;
        match self.proven(&id, &a).await {
            Err(Lost::Unsure(_)) => {
                let again = match a.verb {
                    "start" => id,
                    _ => fresh().map_err(Lost::Never)?,
                };
                self.proven(&again, &a)
                    .await
                    .map_err(|e| Lost::Unsure(e.text()))
            }
            said => said,
        }
    }

    async fn proven(&self, id: &str, a: &Asking<'_>) -> Result<Value, Lost> {
        let mut args = a.args.clone();
        prove(a.lead, &self.to.device, a.room, id, a.verb, &mut args)
            .ok_or_else(|| Lost::Never("couldn't sign the ask".into()))?;
        self.once(id, a.verb, &args).await
    }

    async fn once(&self, id: &str, verb: &str, args: &Map<String, Value>) -> Result<Value, Lost> {
        let never = |why: &str| Lost::Never(why.to_string());
        let reply = fresh().map_err(Lost::Never)?;
        let now = crate::store::now_ms();
        let said = json!({
            "kind": "kiwi-machine-ask", "v": 1, "machine": self.to.device, "verb": verb,
            "args": args, "id": id, "at": now, "reply": reply,
        });
        let sealed = said
            .as_object()
            .and_then(|o| self.me.sign(o))
            .and_then(|s| seal_to(&self.to.dxpk, &Value::Object(s).to_string(), ASK_INFO))
            .ok_or_else(|| never("couldn't seal the ask"))?;
        if sealed.len() > ASK_MAX_BYTES {
            return Err(never(
                "that is too much to ask another computer for at once",
            ));
        }
        let path = format!("/v1/machine/{}/inbox", self.to.device);
        let body = json!({ "box": sealed }).to_string();
        let scope = format!("machine:{}", self.to.device);
        let at = u64::try_from(now).unwrap_or_default();
        let token = kiwi_proto::auth::sign_request(&self.me, &scope, "POST", &path, &body, at)
            .ok_or_else(|| never("couldn't sign the ask"))?;
        let auth = format!("Bearer {token}");
        let sent = http::request(
            &format!("{}{path}", self.relay),
            "POST",
            &[
                ("authorization", auth.as_str()),
                ("content-type", "application/json"),
            ],
            Some(body.as_bytes()),
            HTTP_TIMEOUT,
        )
        .await
        .map_err(|_| Lost::Unsure("couldn't reach the relay".into()))?;
        let label = &self.to.label;
        match sent.status {
            202 => {}
            403 => {
                return Err(Lost::Never(format!(
                    "the relay didn't pass the ask on: {label} hasn't come online since it was added, or the relay is older than this kiwi"
                )));
            }
            429 => {
                return Err(Lost::Never(format!(
                    "{label} has too many asks waiting: try again in a minute"
                )));
            }
            other => return Err(Lost::Unsure(format!("the relay answered {other}"))),
        }
        self.answer(&reply, id).await
    }

    async fn answer(&self, reply: &str, id: &str) -> Result<Value, Lost> {
        let at = format!("{}/v1/mailbox/{}", self.relay, mailbox_id(reply));
        let until = Instant::now() + ANSWER_WAIT;
        while Instant::now() < until {
            tokio::time::sleep(POLL).await;
            let got = http::request(&format!("{at}/b"), "GET", &[], None, HTTP_TIMEOUT).await;
            let Some(got) = got.ok().filter(|r| r.status == 200) else {
                continue;
            };
            let said: Value = serde_json::from_slice(&got.body).unwrap_or_default();
            let opened = said
                .get("box")
                .and_then(Value::as_str)
                .and_then(|b| open_answer(reply, b, &self.to.device, id));
            let _ = http::request(&at, "DELETE", &[], None, HTTP_TIMEOUT).await;
            return opened.ok_or_else(|| {
                Lost::Unsure(format!("the answer wasn't signed by {}", self.to.label))
            });
        }
        Err(Lost::Unsure(format!(
            "{} didn't answer: it is off or offline, or runs an older kiwi",
            self.to.label
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Daemon, Plugins};

    #[test]
    fn the_orchestrator_reads_each_computers_folders() {
        let two = ["/w/app".to_string(), "/w/site".to_string()];
        assert_eq!(folder_line("Studio", &two), "- Studio: /w/app, /w/site");
        assert!(folder_line("Studio", &[]).contains("no folder yet"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_record_of_the_computers_that_cannot_be_read_is_not_a_no() {
        let home = tempfile::tempdir().unwrap();
        let d = Daemon::start(home.path(), Plugins::default())
            .await
            .unwrap();
        assert_eq!(knows(&d.shared, "studio").await, Ok(false));
        for file in ["machine.json", "machine.json.bak"] {
            std::fs::write(home.path().join(file), "{").unwrap();
        }
        assert!(knows(&d.shared, "studio").await.is_err());
        d.shared.stop();
        d.wait().await;
    }
}
