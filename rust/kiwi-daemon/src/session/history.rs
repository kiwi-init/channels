//! Reading a room's log from the relay: port of the paging and opening in
//! packages/core/src/client/history.ts. An envelope opens with the channel key for its
//! epoch (fetched and unwrapped on a miss); what kiwi-core makes of the payload
//! (well-formed or not, the message it becomes) is its `receive`.

use super::keys;
use super::relay_api::{self, Call, Refusal};
use super::turns::page_arrived;
use kiwi_proto::Identity;
use kiwi_proto::halves::{self, Sent};
use serde_json::{Map, Value};

/// A seat's way into its channel: config.json's `channels.<alias>` and the seat's key.
#[derive(Clone)]
pub struct Access {
    pub relay: String,
    pub room: String,
    pub owner_pk: String,
    pub epoch: i64,
    pub keys: Map<String, Value>,
    pub id: Identity,
}

impl Access {
    /// From config.json's channel entry.
    pub fn from_channel(ch: &Map<String, Value>, id: Identity) -> Option<Access> {
        let s = |k: &str| ch.get(k).and_then(Value::as_str).map(str::to_string);
        Some(Access {
            relay: s("relay")?,
            room: s("roomId")?,
            owner_pk: s("ownerPk").unwrap_or_default(),
            epoch: ch.get("epoch").and_then(Value::as_i64).unwrap_or(0),
            keys: ch
                .get("keys")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default(),
            id,
        })
    }

    pub(crate) async fn request(&self, path: &str, c: Call<'_>) -> Result<Value, Refusal> {
        relay_api::request(&self.relay, &self.room, &self.id, path, c).await
    }

    /// keys.ts fetchKeys: what `/keys` holds for this seat, kept with what it already had.
    /// Returns whether anything changed (the caller saves it to config.json).
    pub async fn refresh_keys(&mut self, now: i64) -> Result<bool, Refusal> {
        let r = self.request("/keys", Call::default()).await?;
        let wrapped = r
            .get("keys")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let opened = keys::unwrap_keys(
            &self.id,
            &self.room,
            &wrapped,
            &self.owner_pk,
            r.get("delegation"),
            None,
        )
        .map_err(|why| {
            Refusal::Unreachable(super::http::Unreachable {
                origin: self.relay.clone(),
                why: why.into(),
                broken: false,
            })
        })?;
        let _ = now;
        let (epoch, keys) = keys::keep_held(
            self.epoch,
            &self.keys,
            r.get("epoch").and_then(Value::as_i64),
            &opened,
        );
        let changed = epoch != self.epoch || keys != self.keys;
        self.epoch = epoch;
        self.keys = keys;
        Ok(changed)
    }

    pub(crate) fn key(&self, e: i64) -> Option<&str> {
        self.keys.get(&e.to_string()).and_then(Value::as_str)
    }
}

/// An envelope opened: its payload and where the relay put it.
#[derive(Debug, Clone, PartialEq)]
pub struct Opened {
    pub seq: i64,
    pub rts: i64,
    pub occ: Option<String>,
    pub payload: Value,
    pub sig_ok: bool,
}

/// What a history read found.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Page {
    pub head: i64,
    pub opened: Vec<Opened>,
    /// The first seq the relay sent (a gap after `since` means older ones are gone).
    pub first: Option<i64>,
    /// Every seq up to here was seen (opened or not).
    pub through: i64,
    /// Seqs whose payload didn't open or parse (history.ts ch.malformed).
    pub malformed: Vec<i64>,
    pub unopened: Vec<(i64, i64)>,
}

impl Page {
    pub fn whole(&self) -> bool {
        self.first == Some(1)
            && self.through == self.head
            && (self.opened.len() + self.malformed.len()) as i64 == self.head
    }
}

pub const PAGE_LIMIT: i64 = 1_000;

fn safe_int(v: Option<&Value>) -> Option<i64> {
    v.and_then(Value::as_i64)
        .filter(|n| n.unsigned_abs() < (1u64 << 53))
}

/// history.ts decrypt, up to the payload: the envelope opened and its signature checked.
/// `Err(true)` is a payload that opened but isn't an object or that our parser refuses (malformed); `Err(false)` didn't open.
pub fn open_envelope(a: &Access, env: &Value) -> Result<Opened, bool> {
    let seq = safe_int(env.get("seq")).filter(|s| *s >= 1).ok_or(false)?;
    let ts = env
        .get("ts")
        .and_then(Value::as_f64)
        .filter(|t| t.is_finite())
        .ok_or(false)?;
    let e = env.get("e").and_then(Value::as_i64).unwrap_or(0);
    let key = a.key(e).ok_or(false)?;
    let (iv, ct) = (
        env.get("iv").and_then(Value::as_str).ok_or(false)?,
        env.get("ct").and_then(Value::as_str).ok_or(false)?,
    );
    let text = kiwi_proto::crypto::open_text(key, &a.room, iv, ct).ok_or(false)?;
    let p = Sent::parse(&text).ok_or_else(|| halves::whole_json(&text))?;
    if !p.value.is_object() {
        return Err(true);
    }
    Ok(Opened {
        seq,
        rts: ts as i64,
        occ: env.get("occ").and_then(Value::as_str).map(str::to_string),
        sig_ok: p.verify(),
        payload: p.value,
    })
}

/// history.ts history(since): every envelope past `since`, through the relay's page offers.
pub async fn history(a: &mut Access, since: i64, now: i64) -> Result<Page, Refusal> {
    let mut since = since;
    let mut page = Page {
        head: since,
        through: since,
        ..Page::default()
    };
    let mut ask_pages = true;
    loop {
        let from = since;
        let mut params = vec![("since", since.to_string())];
        if ask_pages {
            params.push(("pages", "1".into()));
        }
        let got = a
            .request(
                "/messages",
                Call {
                    params,
                    ..Call::default()
                },
            )
            .await?;
        ask_pages = false;
        let envelopes = list_in(&got, "GET /messages", &a.relay)?;
        page.head = got.get("head").and_then(Value::as_i64).unwrap_or(page.head);
        if page.first.is_none() {
            page.first = envelopes
                .first()
                .and_then(|e| e.get("seq"))
                .and_then(Value::as_i64);
        }
        take(a, &envelopes, &mut since, &mut page, now).await;
        page_arrived();
        let offer = got.get("pages").and_then(Value::as_object);
        let cap = offer
            .and_then(|o| o.get("cap"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let next = offer.and_then(|o| safe_int(o.get("next")));
        if let (Some(cap), Some(next)) = (cap, next) {
            if next % PAGE_LIMIT == 0 && next >= since && next < page.head {
                since = next;
                let mut k = next / PAGE_LIMIT;
                while (k + 1) * PAGE_LIMIT <= page.head {
                    let r = a
                        .request(
                            &format!("/pages/{k}"),
                            Call {
                                params: vec![("cap", cap.clone())],
                                ..Call::default()
                            },
                        )
                        .await;
                    let Ok(envs) = r.and_then(|p| list_in(&p, "GET /pages", &a.relay)) else {
                        break;
                    };
                    let inside: Vec<Value> = envs
                        .into_iter()
                        .filter(|e| {
                            e.get("seq")
                                .and_then(Value::as_i64)
                                .is_some_and(|s| s > k * PAGE_LIMIT && s <= (k + 1) * PAGE_LIMIT)
                        })
                        .collect();
                    take(a, &inside, &mut since, &mut page, now).await;
                    page_arrived();
                    since = (k + 1) * PAGE_LIMIT;
                    k += 1;
                }
                if since >= page.head {
                    break;
                }
                continue;
            }
        }
        if since <= from || since >= page.head {
            break;
        }
    }
    Ok(page)
}

pub async fn chunk(a: &mut Access, since: i64, now: i64) -> Result<(Page, i64), Refusal> {
    let mut last = since;
    let mut page = Page {
        head: since,
        through: since,
        ..Page::default()
    };
    let got = a
        .request(
            "/messages",
            Call {
                params: vec![
                    ("since", since.to_string()),
                    ("limit", PAGE_LIMIT.to_string()),
                ],
                ..Call::default()
            },
        )
        .await?;
    let envelopes = list_in(&got, "GET /messages", &a.relay)?;
    page.head = got.get("head").and_then(Value::as_i64).unwrap_or(since);
    take(a, &envelopes, &mut last, &mut page, now).await;
    Ok((page, last))
}

pub async fn range(a: &mut Access, since: i64, through: i64, now: i64) -> Result<Page, Refusal> {
    let mut since = since;
    let mut page = Page {
        head: through,
        through: since,
        ..Page::default()
    };
    while since < through {
        let from = since;
        let limit = (through - since).min(PAGE_LIMIT);
        let got = a
            .request(
                "/messages",
                Call {
                    params: vec![("since", since.to_string()), ("limit", limit.to_string())],
                    ..Call::default()
                },
            )
            .await?;
        let mut envelopes = list_in(&got, "GET /messages", &a.relay)?;
        envelopes.retain(|e| safe_int(e.get("seq")).is_some_and(|s| s > from && s <= through));
        if page.first.is_none() {
            page.first = envelopes.first().and_then(|e| safe_int(e.get("seq")));
        }
        take(a, &envelopes, &mut since, &mut page, now).await;
        if since <= from {
            break;
        }
    }
    Ok(page)
}

pub async fn oldest(a: &Access) -> Result<Option<i64>, Refusal> {
    let params = vec![("since", "0".to_string()), ("limit", "1".to_string())];
    let call = Call {
        params,
        ..Call::default()
    };
    let got = a.request("/messages", call).await?;
    let first = list_in(&got, "GET /messages", &a.relay)?;
    Ok(first.first().and_then(|e| safe_int(e.get("seq"))))
}

fn list_in(v: &Value, call: &str, relay: &str) -> Result<Vec<Value>, Refusal> {
    v.get("messages")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| {
            Refusal::Unreachable(super::http::Unreachable {
                origin: relay.to_string(),
                why: format!("the relay's answer to {call} had no list in it"),
                broken: true,
            })
        })
}

async fn take(a: &mut Access, envelopes: &[Value], since: &mut i64, page: &mut Page, now: i64) {
    // A key this seat doesn't hold yet: fetch once for the whole batch.
    let missing = envelopes.iter().any(|e| {
        a.key(e.get("e").and_then(Value::as_i64).unwrap_or(0))
            .is_none()
    });
    if missing {
        let _ = a.refresh_keys(now).await;
    }
    for env in envelopes {
        let Some(at) = safe_int(env.get("seq")) else {
            continue;
        };
        if at <= *since {
            continue;
        }
        match open_envelope(a, env) {
            Ok(o) => page.opened.push(o),
            Err(true) => page.malformed.push(at),
            Err(false) => {
                let e = env.get("e").and_then(Value::as_i64).unwrap_or(0);
                if a.key(e).is_none() {
                    page.unopened.push((at, e));
                }
            }
        }
        *since = at;
        if *since == page.through + 1 {
            page.through = *since;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn access() -> Access {
        let key = kiwi_proto::crypto::new_channel_key();
        Access {
            relay: String::new(),
            room: "ROOM".into(),
            owner_pk: String::new(),
            epoch: 0,
            keys: json!({"0": key}).as_object().cloned().unwrap(),
            id: Identity::generate("wren"),
        }
    }

    fn envelope(a: &Access, seq: i64, body: &str) -> Value {
        let p = a.id.sign(json!({"v": 1, "id": format!("m{seq}"), "from": "wren", "kind": "msg", "body": body, "ts": 1}).as_object().unwrap()).unwrap();
        let s =
            kiwi_proto::crypto::seal(a.key(0).unwrap(), &a.room, &Value::Object(p), false).unwrap();
        json!({"seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct})
    }

    #[test]
    fn opens_with_the_epoch_key_and_checks_the_signature() {
        let a = access();
        let o = open_envelope(&a, &envelope(&a, 3, "hi")).unwrap();
        assert_eq!(
            (o.seq, o.rts, o.sig_ok, o.payload["body"].as_str()),
            (3, 1003, true, Some("hi"))
        );
        let mut other = access();
        other.room = "ROOM".into();
        assert_eq!(open_envelope(&other, &envelope(&a, 3, "hi")), Err(false));
        assert_eq!(open_envelope(&a, &json!({"seq": 0, "ts": 1})), Err(false));
    }

    #[tokio::test]
    async fn a_message_our_parser_refuses_is_malformed_and_the_read_goes_on() {
        let mut a = access();
        let deep = format!(
            r#"{{"v":1,"later":{}{}}}"#,
            "[".repeat(200),
            "]".repeat(200)
        );
        let large = r#"{"v":1,"later":1e400}"#;
        let bad = |seq: i64, text: &str| {
            let s = kiwi_proto::crypto::seal_bytes(a.key(0).unwrap(), text.as_bytes(), &a.room);
            let s = s.unwrap();
            json!({"seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct})
        };
        let envelopes = [
            envelope(&a, 1, "one"),
            bad(2, &deep),
            bad(3, large),
            envelope(&a, 4, "four"),
        ];
        let (mut since, mut page) = (
            0,
            Page {
                head: 4,
                first: Some(1),
                ..Page::default()
            },
        );
        take(&mut a, &envelopes, &mut since, &mut page, 0).await;
        assert_eq!(page.malformed, vec![2, 3]);
        assert_eq!(
            page.opened.iter().map(|o| o.seq).collect::<Vec<_>>(),
            [1, 4]
        );
        assert!(page.whole());
    }

    #[tokio::test]
    async fn pages_through_the_relay() {
        let mut a = access();
        let envs: Vec<Value> = (1..=3).map(|s| envelope(&a, s, &format!("m{s}"))).collect();
        let body = json!({"head": 3, "messages": envs}).to_string();
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        a.relay = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = s.read(&mut buf).await.unwrap();
            assert!(
                String::from_utf8_lossy(&buf[..n])
                    .starts_with("GET /v1/rooms/ROOM/messages?since=0&pages=1&ops=37 ")
            );
            s.write_all(
                format!(
                    "HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        });
        let p = history(&mut a, 0, 0).await.unwrap();
        assert_eq!(
            (p.head, p.first, p.through, p.opened.len()),
            (3, Some(1), 3, 3)
        );
        assert_eq!(p.opened[2].payload["body"], "m3");
    }
}
