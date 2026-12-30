use crate::machine_inbox::{Ask, By, Paired, claim, machine_now, mailbox_id, read_ask};
use crate::pairing::LocalApp;
use crate::{Shared, pairing, remote, said, sock};
use kiwi_proto::crypto::{hkdf, open_with, seal_with};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Semaphore, mpsc};
use tokio::task::JoinSet;
use tokio::time::Instant;

const LINES_MAX: usize = 8;
const FRAMES_WAITING: usize = 400;
const ANSWERS_WAITING: usize = 16;
const ASKS_AT_ONCE: usize = 16;
const PIECE_BYTES: usize = 120_000;
const MESSAGE_MAX: usize = 36 * 1024 * 1024;
const ROWS_MAX_BYTES: usize = 6 * 1024 * 1024;
const ROW_SETS_KEPT: usize = 8;
const LIMIT_MAX: u64 = 1_000;
const HOLD: Duration = Duration::from_secs(20);
const LOOK_EVERY: Duration = Duration::from_millis(700);

struct End {
    id: String,
    mine: String,
    theirs: String,
    sent: u64,
    got: u64,
    held: String,
}

fn ad(id: &str, side: &str, n: u64) -> String {
    format!("kiwi-machine-line\n{id}\n{side}\n{n}")
}

impl End {
    fn new(secret: &str) -> Option<End> {
        let ikm = kiwi_proto::from_b64url(secret)?;
        let key =
            |side: &str| kiwi_proto::b64url(&hkdf(&ikm, &format!("kiwi-machine-line\n{side}")));
        Some(End {
            id: mailbox_id(secret),
            mine: key("machine"),
            theirs: key("app"),
            sent: 0,
            got: 0,
            held: String::new(),
        })
    }

    fn seal(&mut self, message: &Value) -> Option<Vec<String>> {
        let text = message.to_string();
        let mut rest = text.as_str();
        let mut out = Vec::new();
        loop {
            let mut end = rest.len().min(PIECE_BYTES);
            while !rest.is_char_boundary(end) {
                end -= 1;
            }
            let (piece, left) = rest.split_at(end);
            let mark = if left.is_empty() { '.' } else { '+' };
            let ad = ad(&self.id, "machine", self.sent);
            out.push(seal_with(&self.mine, &format!("{mark}{piece}"), &ad)?);
            self.sent += 1;
            if left.is_empty() {
                return Some(out);
            }
            rest = left;
        }
    }

    fn read(&mut self, sealed: &str) -> Result<Option<Value>, ()> {
        let ad = ad(&self.id, "app", self.got);
        let plain = open_with(&self.theirs, sealed, &ad).ok_or(())?;
        self.got += 1;
        let (last, piece) = match plain.strip_prefix('.') {
            Some(p) => (true, p),
            None => (false, plain.strip_prefix('+').ok_or(())?),
        };
        if self.held.len() + piece.len() > MESSAGE_MAX {
            return Err(());
        }
        self.held.push_str(piece);
        if !last {
            return Ok(None);
        }
        let whole = std::mem::take(&mut self.held);
        serde_json::from_str(&whole).map(Some).map_err(|_| ())
    }
}

#[derive(Default)]
struct RowSets(Vec<(String, Vec<Value>)>);

impl RowSets {
    fn change(&mut self, key: &str, answer: &mut Value) {
        let Some(Value::Array(rows)) = answer.get_mut("rows").map(Value::take) else {
            return;
        };
        let old = match self.0.iter().position(|(k, _)| k == key) {
            Some(at) => self.0.remove(at).1,
            None => Vec::new(),
        };
        let first = rows.first();
        let skip = old.iter().position(|r| Some(r) == first).unwrap_or(0);
        let keep = old[skip..]
            .iter()
            .zip(&rows)
            .take_while(|(a, b)| a == b)
            .count();
        answer["skip"] = json!(skip);
        answer["keep"] = json!(keep);
        answer["rows"] = json!(rows[keep..]);
        self.0.push((key.to_owned(), rows));
        if self.0.len() > ROW_SETS_KEPT {
            self.0.remove(0);
        }
    }
}

fn newest_that_fit(answer: &mut Map<String, Value>) {
    let Some(Value::Array(rows)) = answer.get_mut("rows") else {
        return;
    };
    let mut size = 0;
    let fit = rows
        .iter()
        .rev()
        .take_while(|r| {
            size += r.to_string().len();
            size <= ROWS_MAX_BYTES
        })
        .count();
    if fit < rows.len() {
        rows.drain(..rows.len() - fit);
        answer.insert("more".into(), json!(true));
    }
}

fn text<'a>(p: &'a Value, k: &str) -> &'a str {
    p.get(k).and_then(Value::as_str).unwrap_or_default()
}

async fn refused(shared: &Shared, signer: &str) -> Option<&'static str> {
    if !remote::is_on(shared) {
        return Some("off");
    }
    let m = machine_now(shared).await;
    let may = m.is_some_and(|m| pairing::app_may(&m, signer, crate::store::now_ms()));
    (!may).then_some("not-allowed")
}

async fn session(shared: &Arc<Shared>, p: &Value) -> Result<Value, String> {
    let limit = p.get("limit").and_then(Value::as_u64).unwrap_or(200);
    let mut ask = json!({ "room": p["room"], "agent": p["agent"], "limit": limit.min(LIMIT_MAX) });
    for k in ["seen", "row"] {
        if let Some(v) = p.get(k) {
            ask[k] = v.clone();
        }
    }
    let until = Instant::now() + HOLD;
    loop {
        let mut said = sock::agent_session(shared, &ask).await?;
        let same =
            said.get("same") == Some(&json!(true)) && said.get("working") == p.get("working");
        if !same || Instant::now() >= until {
            newest_that_fit(&mut said);
            return Ok(Value::Object(said));
        }
        tokio::time::sleep(LOOK_EVERY).await;
    }
}

async fn doing(shared: &Arc<Shared>, p: &Value) -> Result<Value, String> {
    let until = Instant::now() + HOLD;
    loop {
        let said = Value::Object(sock::doing(shared, p).await?);
        let seen = said::proof::digest(&said);
        if text(p, "seen") != seen {
            return Ok(json!({ "agents": said["agents"], "seen": seen }));
        }
        if Instant::now() >= until {
            return Ok(json!({ "same": true, "seen": seen }));
        }
        tokio::time::sleep(LOOK_EVERY).await;
    }
}

async fn answer(shared: &Arc<Shared>, signer: &str, p: &Value) -> Value {
    let done = match text(p, "verb") {
        "session" => session(shared, p).await,
        "doing" => doing(shared, p).await,
        verb @ ("turn-reach" | "turn-submit" | "turn-withdraw" | "turns") => {
            let by = LocalApp::Key {
                pk: signer.to_owned(),
                since: 0,
            };
            match said::verb(shared, verb, p, Some(by)).await {
                Ok(v) => Ok(v),
                Err(no) => return json!({ "ok": false, "code": no.code, "error": no.why }),
            }
        }
        _ => return json!({ "ok": false, "why": "unknown-verb" }),
    };
    match done {
        Ok(mut v) => {
            v["ok"] = json!(true);
            v
        }
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

async fn greeted(shared: &Shared, p: &Paired, sealed: &str) -> Result<Ask, &'static str> {
    let m = machine_now(shared).await.ok_or("unpaired")?;
    let now = crate::store::now_ms();
    let ask = read_ask(&m, &p.id, sealed, now).map_err(|r| r.word())?;
    if ask.verb != "line" || ask.by != By::App || !ask.args.is_empty() {
        return Err("malformed");
    }
    claim(shared, &ask.id, now).map_err(|r| r.word())?;
    Ok(ask)
}

struct Line {
    shared: Arc<Shared>,
    id: String,
    out: mpsc::UnboundedSender<String>,
}

impl Line {
    fn send(&self, end: &mut End, message: &Value) -> bool {
        end.seal(message).is_some_and(|boxes| {
            boxes.into_iter().all(|b| {
                let frame = json!({ "line": self.id, "box": b }).to_string();
                self.out.send(frame).is_ok()
            })
        })
    }

    async fn run(&self, p: Paired, mut frames: mpsc::Receiver<String>) -> Option<()> {
        let first = frames.recv().await?;
        let ask = match greeted(&self.shared, &p, &first).await {
            Ok(ask) => ask,
            Err(why) => {
                remote::note(&self.shared.home, &["refused", why, &self.id]);
                return None;
            }
        };
        let mut end = End::new(&ask.reply)?;
        if let Some(why) = refused(&self.shared, &ask.signer).await {
            remote::note(&self.shared.home, &["line", "refused", &ask.id]);
            self.send(&mut end, &json!({ "n": 0, "ok": false, "why": why }));
            return None;
        }
        remote::note(&self.shared.home, &["line", "opened", &ask.id]);
        self.send(&mut end, &json!({ "n": 0, "ok": true }));
        self.serve(&ask.signer, end, frames).await;
        remote::note(&self.shared.home, &["line", "closed", &ask.id]);
        None
    }

    async fn serve(&self, signer: &str, mut end: End, mut frames: mpsc::Receiver<String>) {
        let (done, mut answers) = mpsc::channel::<(Value, String, Value)>(ANSWERS_WAITING);
        let room = Arc::new(Semaphore::new(ASKS_AT_ONCE));
        let mut asks = JoinSet::new();
        let mut rows = RowSets::default();
        loop {
            tokio::select! {
                f = frames.recv() => {
                    let Some(f) = f else { return };
                    let p = match end.read(&f) {
                        Ok(Some(p)) => p,
                        Ok(None) => continue,
                        Err(()) => return,
                    };
                    let Ok(free) = room.clone().try_acquire_owned() else { return };
                    let (shared, signer, done) = (self.shared.clone(), signer.to_owned(), done.clone());
                    asks.spawn(async move {
                        let said = match refused(&shared, &signer).await {
                            Some(why) => json!({ "ok": false, "why": why }),
                            None => Box::pin(answer(&shared, &signer, &p)).await,
                        };
                        let key = format!("{}/{}/{}", text(&p, "room"), text(&p, "agent"), p["limit"]);
                        drop(free);
                        let _ = done.send((p["n"].clone(), key, said)).await;
                    });
                }
                Some((n, key, mut said)) = answers.recv() => {
                    if let Some(why) = refused(&self.shared, signer).await {
                        self.send(&mut end, &json!({ "n": n, "ok": false, "why": why, "ran": true }));
                        return;
                    }
                    rows.change(&key, &mut said);
                    said["n"] = n;
                    if !self.send(&mut end, &said) { return }
                }
                Some(_) = asks.join_next() => {}
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct Lines(HashMap<String, mpsc::Sender<String>>);

impl Lines {
    pub(crate) fn take(
        &mut self,
        shared: &Arc<Shared>,
        p: &Paired,
        out: &mpsc::UnboundedSender<String>,
        frame: &Value,
    ) {
        let id = text(frame, "line");
        if frame.get("gone").is_some() {
            self.0.remove(id);
            return;
        }
        let Some(sealed) = frame.get("box").and_then(Value::as_str) else {
            return;
        };
        let gone = json!({ "line": id, "gone": true }).to_string();
        if let Some(line) = self.0.get(id) {
            if line.try_send(sealed.to_owned()).is_err() {
                let _ = out.send(gone);
            }
            return;
        }
        if self.0.values().filter(|l| !l.is_closed()).count() >= LINES_MAX {
            let _ = out.send(gone);
            return;
        }
        let (tx, frames) = mpsc::channel(FRAMES_WAITING);
        let _ = tx.try_send(sealed.to_owned());
        self.0.insert(id.to_owned(), tx);
        let line = Line {
            shared: shared.clone(),
            id: id.to_owned(),
            out: out.clone(),
        };
        let p = p.clone();
        tokio::spawn(async move {
            line.run(p, frames).await;
            let _ = line.out.send(gone);
        });
    }
}

#[cfg(test)]
#[path = "machine_line_tests.rs"]
mod tests;
