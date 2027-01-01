//! Port of packages/core/src/client/relay.ts and relay-errors.ts: signed JSON calls to a
//! room's relay API, with the same retries (a broken GET twice, an expired signature once)
//! and the same refusals.

use super::http::{self, Unreachable};
use super::people::SeatKey;
use kiwi_core::wire::{EVENT_OPS_VERSION, OPS_PARAM};
use kiwi_proto::Identity;
use serde_json::Value;
use std::time::Duration;

const REQUEST_MS: u64 = 30_000;
const RETRY_BROKEN_MS: u64 = 300;
const EXPIRED_SIGNATURE: &str = "bad or expired signature";
pub(super) const NOT_THE_RELAY: &str =
    "the answer didn't come from the relay: a sign-in page or a proxy may be in the way";
const CAME_EMPTY: &str = "the relay's answer came back empty";

const ERROR_TAGS: &[&str] = &[
    "BadRequest",
    "SignInRequired",
    "Unauthorized",
    "NotOwner",
    "NotMember",
    "Removed",
    "Denied",
    "Forbidden",
    "ReadOnly",
    "ChannelGone",
    "NotFound",
    "MethodNotAllowed",
    "Conflict",
    "Taken",
    "MovedOn",
    "OffClock",
    "TooLarge",
    "UpdateRequired",
    "TooMany",
    "Internal",
];

/// The tag a status means when nothing more specific was said (errors.ts tagForStatus).
pub fn tag_for_status(status: u16) -> &'static str {
    match status {
        400 => "BadRequest",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "NotFound",
        405 => "MethodNotAllowed",
        409 => "Conflict",
        413 => "TooLarge",
        423 => "Taken",
        412 => "MovedOn",
        426 => "UpdateRequired",
        429 => "TooMany",
        _ => "Internal",
    }
}

/// The relay said no.
#[derive(Debug, Clone, PartialEq)]
pub struct RelayError {
    pub status: u16,
    pub message: String,
    pub tag: String,
    pub tagged: bool,
    pub retry_after: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Gone {
    Removed(Option<kiwi_proto::wire::GoneHow>),
    Closed,
}

impl Gone {
    /// relay-errors.ts ChannelGone's message.
    pub fn message(&self) -> &'static str {
        use kiwi_proto::wire::GoneHow;
        match self {
            Gone::Closed => "the owner closed this channel",
            Gone::Removed(Some(GoneHow::Owner)) => "the owner removed you from this channel",
            Gone::Removed(Some(GoneHow::Left)) => "you left this channel",
            Gone::Removed(_) => "you are no longer a member of this channel",
        }
    }
}

/// Why a call failed (TS MemberRefusal).
#[derive(Debug, Clone, PartialEq)]
pub enum Refusal {
    Relay(RelayError),
    Unreachable(Unreachable),
    Gone(Gone),
}

impl Refusal {
    pub fn text(&self) -> String {
        match self {
            Refusal::Relay(e) => e.message.clone(),
            Refusal::Unreachable(u) => format!("couldn't reach {}: {}", u.origin, u.why),
            Refusal::Gone(g) => g.message().into(),
        }
    }

    pub fn status(&self) -> Option<u16> {
        match self {
            Refusal::Relay(e) => Some(e.status),
            _ => None,
        }
    }

    pub(crate) fn stops_everybody(&self) -> bool {
        match self {
            Refusal::Unreachable(_) => true,
            Refusal::Relay(e) => e.status >= 500,
            Refusal::Gone(_) => false,
        }
    }

    pub(super) fn passes(&self) -> bool {
        self.stops_everybody() || self.expired() || matches!(self.status(), Some(408 | 429))
    }

    pub(super) fn only_mine(&self) -> bool {
        match self {
            Refusal::Gone(Gone::Removed(_)) => true,
            Refusal::Relay(e) => matches!(e.status, 401 | 403),
            Refusal::Gone(Gone::Closed) | Refusal::Unreachable(_) => false,
        }
    }

    fn broken(&self) -> bool {
        matches!(self, Refusal::Unreachable(u) if u.broken)
    }

    pub(crate) fn expired(&self) -> bool {
        matches!(self, Refusal::Relay(e) if e.status == 401 && e.message == EXPIRED_SIGNATURE)
    }
}

/// relay-errors.ts gone(): the refusals that mean this seat is out of the channel.
fn gone(r: Refusal) -> Refusal {
    let Refusal::Relay(e) = &r else {
        return r;
    };
    if e.tag == "NotMember" || (e.status == 403 && e.message.contains("not a member")) {
        return Refusal::Gone(Gone::Removed(kiwi_proto::wire::gone_how(&e.message)));
    }
    if e.tag == "ChannelGone" || (e.status == 404 && e.message.contains("no such channel")) {
        return Refusal::Gone(Gone::Closed);
    }
    r
}

/// URLSearchParams encoding (application/x-www-form-urlencoded).
fn form(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => {
                out.push(b as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// One call's shape.
#[derive(Default, Clone)]
pub struct Call<'a> {
    pub method: &'a str,
    pub body: &'a str,
    pub identity: Option<&'a Identity>,
    pub human: Option<&'a str>,
    pub params: Vec<(&'a str, String)>,
    pub etag: Option<&'a str>,
}

/// An answer: fresh with its etag, or unchanged (304 to an If-None-Match).
#[derive(Debug, Clone, PartialEq)]
pub enum Answer {
    Fresh { etag: Option<String>, data: Value },
    Unchanged,
}

fn origin_of(relay: &str) -> String {
    http::Url::parse(relay)
        .map(|u| u.origin())
        .unwrap_or_else(|| relay.trim_end_matches('/').to_string())
}

/// `/v1/rooms/<room><path>` on the relay, with its query (as `new URL(path, relay)` makes it).
pub(crate) fn target(
    relay: &str,
    room: &str,
    path: &str,
    params: &[(&str, String)],
) -> (String, String) {
    let search = if params.is_empty() {
        String::new()
    } else {
        let q: Vec<String> = params
            .iter()
            .map(|(k, v)| format!("{}={}", form(k), form(v)))
            .collect();
        format!("?{}", q.join("&"))
    };
    (
        format!("{}/v1/rooms/{room}{path}{search}", origin_of(relay)),
        search,
    )
}

async fn once(
    relay: &str,
    room: &str,
    path: &str,
    c: &Call<'_>,
    now_ms: u64,
) -> Result<Answer, Refusal> {
    let mut params = c.params.clone();
    params.push((OPS_PARAM, EVENT_OPS_VERSION.to_string()));
    let (url, search) = target(relay, room, path, &params);
    let method = if c.method.is_empty() {
        "GET".to_string()
    } else {
        c.method.to_uppercase()
    };
    let mut headers: Vec<(&str, String)> = vec![("content-type", "application/json".into())];
    if let Some(id) = c.identity {
        let token = kiwi_proto::auth::sign_request(
            id,
            room,
            &method,
            &format!("{path}{search}"),
            c.body,
            now_ms,
        )
        .ok_or_else(|| {
            Refusal::Unreachable(Unreachable {
                origin: origin_of(relay),
                why: "couldn't sign the request".into(),
                broken: false,
            })
        })?;
        headers.push(("authorization", format!("Bearer {token}")));
    }
    if let Some(h) = c.human {
        headers.push(("x-human-token", h.to_string()));
    }
    if let Some(e) = c.etag {
        headers.push(("if-none-match", e.to_string()));
    }
    let hs: Vec<(&str, &str)> = headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let body = (method != "GET" && method != "DELETE").then_some(c.body.as_bytes());
    let res = http::request(&url, &method, &hs, body, Duration::from_millis(REQUEST_MS))
        .await
        .map_err(Refusal::Unreachable)?;
    if c.etag.is_some() && res.status == 304 {
        return Ok(Answer::Unchanged);
    }
    let text = String::from_utf8_lossy(&res.body).into_owned();
    let ok = (200..300).contains(&res.status);
    if ok && text.trim().is_empty() {
        return Err(Refusal::Unreachable(Unreachable {
            origin: origin_of(relay),
            why: CAME_EMPTY.into(),
            broken: true,
        }));
    }
    let json = serde_json::from_str::<Value>(&text)
        .ok()
        .filter(|v| v.is_object() || v.is_array());
    if ok {
        return match json {
            Some(data) => Ok(Answer::Fresh {
                etag: res.header("etag").map(str::to_string),
                data,
            }),
            None => Err(Refusal::Unreachable(Unreachable {
                origin: origin_of(relay),
                why: NOT_THE_RELAY.into(),
                broken: false,
            })),
        };
    }
    let field = |k: &str| json.as_ref().and_then(|j| j.get(k)).cloned();
    let tag = field("tag")
        .and_then(|t| t.as_str().map(str::to_string))
        .filter(|t| ERROR_TAGS.contains(&t.as_str()));
    let retry = res
        .header("retry-after")
        .map(|s| s.trim().parse::<f64>().ok())
        .unwrap_or_else(|| field("retryAfter").and_then(|v| v.as_f64()))
        .filter(|s| s.is_finite() && *s >= 0.0);
    Err(Refusal::Relay(RelayError {
        status: res.status,
        message: field("error")
            .and_then(|e| e.as_str().map(str::to_string))
            .unwrap_or_else(|| format!("the relay returned {}", res.status)),
        tagged: tag.is_some(),
        tag: tag
            .filter(|_| res.status < 500)
            .unwrap_or_else(|| tag_for_status(res.status).to_string()),
        retry_after: retry,
    }))
}

/// A call that may come back unchanged (fetchRelay.conditional).
pub async fn conditional(
    relay: &str,
    room: &str,
    path: &str,
    c: &Call<'_>,
) -> Result<Answer, Refusal> {
    let get = c.method.is_empty() || c.method.eq_ignore_ascii_case("GET");
    let fetched = || async {
        let mut tries = 0;
        loop {
            match once(relay, room, path, c, crate::store::now_ms() as u64).await {
                Err(e) if get && e.broken() && tries < 2 => {
                    tries += 1;
                    tokio::time::sleep(Duration::from_millis(RETRY_BROKEN_MS)).await;
                }
                r => return r,
            }
        }
    };
    match fetched().await {
        Err(e) if c.identity.is_some() && e.expired() => fetched().await,
        r => r,
    }
}

/// A plain call (fetchRelay.call).
pub async fn call(relay: &str, room: &str, path: &str, c: &Call<'_>) -> Result<Value, Refusal> {
    let mut c = c.clone();
    c.etag = None;
    match conditional(relay, room, path, &c).await? {
        Answer::Fresh { data, .. } => Ok(data),
        Answer::Unchanged => Err(Refusal::Unreachable(Unreachable {
            origin: origin_of(relay),
            why: "not modified".into(),
            broken: false,
        })),
    }
}

/// relay.ts callUnlessUnchanged: a GET whose answer is kept per room under `what`, with its
/// etag. The relay answers 304 to an unchanged one, and the kept answer stands.
pub async fn remembered(
    relay: &str,
    room: &str,
    what: &str,
    path: &str,
    mut c: Call<'_>,
) -> Result<Value, Refusal> {
    let kept = super::answers::get(room, what);
    c.etag = kept.as_ref().map(|(e, _)| e.as_str());
    match conditional(relay, room, path, &c).await? {
        Answer::Unchanged => Ok(kept.map(|(_, d)| d).unwrap_or(Value::Null)),
        Answer::Fresh { etag, data } => {
            if let Some(e) = etag {
                super::answers::set(room, what, &e, &data);
            }
            Ok(data)
        }
    }
}

/// A member's call (ChannelCore.request): signed by the seat, refusals mapped to Gone.
pub async fn request(
    relay: &str,
    room: &str,
    id: &Identity,
    path: &str,
    mut c: Call<'_>,
) -> Result<Value, Refusal> {
    c.identity = Some(id);
    call(relay, room, path, &c)
        .await
        .map_err(|r| gone_for(room, id, r))
}

tokio::task_local! {
    static OUT: std::cell::RefCell<Option<SeatKey>>;
}

pub async fn noting_gone<T>(work: impl Future<Output = T>) -> (T, Option<SeatKey>) {
    OUT.scope(std::cell::RefCell::new(None), async {
        let done = work.await;
        (done, OUT.with(|out| out.take()))
    })
    .await
}

pub fn gone_for(room: &str, id: &Identity, r: Refusal) -> Refusal {
    let r = gone(r);
    if let Refusal::Gone(_) = &r {
        let seat = SeatKey {
            room: room.to_string(),
            pk: id.pk.clone(),
        };
        let _ = OUT.try_with(|out| out.replace(Some(seat)));
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn query_and_tags() {
        let (u, q) = target(
            "https://r.example/base/",
            "ROOM",
            "/messages",
            &[("since", "5".into()), ("cap", "a b+c".into())],
        );
        assert_eq!(
            u,
            "https://r.example/v1/rooms/ROOM/messages?since=5&cap=a+b%2Bc"
        );
        assert_eq!(q, "?since=5&cap=a+b%2Bc");
        assert_eq!(tag_for_status(429), "TooMany");
        let r = gone(Refusal::Relay(RelayError {
            status: 403,
            message: "not a member".into(),
            tag: "Forbidden".into(),
            tagged: false,
            retry_after: None,
        }));
        assert!(matches!(r, Refusal::Gone(Gone::Removed(_))));
    }

    /// A relay stand-in answering each connection with the next canned reply, and the
    /// request heads it saw.
    async fn relay(
        replies: Vec<&'static str>,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = format!("http://{}", l.local_addr().unwrap());
        let seen = std::sync::Arc::new(std::sync::Mutex::new(vec![]));
        let s2 = seen.clone();
        tokio::spawn(async move {
            for r in replies {
                let (mut s, _) = l.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = s.read(&mut buf).await.unwrap();
                s2.lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buf[..n]).into_owned());
                s.write_all(r.as_bytes()).await.unwrap();
            }
        });
        (at, seen)
    }

    #[test]
    fn only_a_busy_or_absent_channel_passes() {
        let says = |status, message: &str| {
            gone(Refusal::Relay(RelayError {
                status,
                message: message.into(),
                tag: tag_for_status(status).into(),
                tagged: false,
                retry_after: None,
            }))
        };
        let away = Refusal::Unreachable(Unreachable {
            origin: "http://x".into(),
            why: "refused".into(),
            broken: false,
        });
        assert!(away.passes() && says(401, EXPIRED_SIGNATURE).passes());
        assert!([408, 429, 500, 503].iter().all(|n| says(*n, "x").passes()));
        assert!(
            ![400, 401, 403, 404, 426]
                .iter()
                .any(|n| says(*n, "x").passes())
        );
        assert!(!says(403, "not a member").passes());
        assert!(!says(404, "no such channel").passes());
    }

    #[tokio::test]
    async fn retries_an_expired_signature_once_and_maps_refusals() {
        let id = Identity::generate("wren");
        let (at, seen) = relay(vec![
            "HTTP/1.1 401 Unauthorized\r\ncontent-length: 36\r\n\r\n{\"error\":\"bad or expired signature\"}",
            "HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\n{\"head\":3}",
        ])
        .await;
        let v = request(
            &at,
            "R",
            &id,
            "/",
            Call {
                method: "GET",
                ..Call::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(v["head"], 3);
        let heads = seen.lock().unwrap().clone();
        assert_eq!(heads.len(), 2);
        assert!(heads[0].starts_with("GET /v1/rooms/R/?ops=37 HTTP/1.1"));
        assert!(heads[0].contains("authorization: Bearer s1."));
        let (at, _) = relay(vec![
            "HTTP/1.1 404 Not Found\r\ncontent-length: 27\r\n\r\n{\"error\":\"no such channel\"}",
        ])
        .await;
        let e = request(&at, "R", &id, "/", Call::default())
            .await
            .unwrap_err();
        assert_eq!(e, Refusal::Gone(Gone::Closed));
        let (at, _) = relay(vec![
            "HTTP/1.1 429 Too Many\r\nretry-after: 7\r\ncontent-length: 2\r\n\r\n{}",
        ])
        .await;
        let Err(Refusal::Relay(e)) = call(&at, "R", "/x", &Call::default()).await else {
            panic!("want a relay error")
        };
        assert_eq!(
            (e.tag.as_str(), e.retry_after, e.message.as_str()),
            ("TooMany", Some(7.0), "the relay returned 429")
        );
        let (at, _) = relay(vec![
            "HTTP/1.1 200 OK\r\ncontent-length: 9\r\n\r\n<html/>  ",
        ])
        .await;
        let Err(Refusal::Unreachable(u)) = call(&at, "R", "/x", &Call::default()).await else {
            panic!("want unreachable")
        };
        assert_eq!(u.why, NOT_THE_RELAY);
    }
}
