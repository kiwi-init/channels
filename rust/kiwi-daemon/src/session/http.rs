//! A small HTTP/1.1 client for the relay's JSON API: one request per connection, TLS by
//! rustls (the same stack the relay sockets use), bodies by Content-Length or chunked.
//! The relay answers small JSON documents, so nothing here streams.

use super::turns::download_moves;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Notify;

/// Most a relay answer may be (pages of 100 messages are well under it).
const MAX_BODY: usize = 64 << 20;

#[derive(Debug, Clone)]
pub struct Response {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Response {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// Why no answer came: the relay couldn't be reached, or broke off.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unreachable {
    pub origin: String,
    pub why: String,
    /// The answer started but broke off (worth one retry for a GET).
    pub broken: bool,
}

/// A parsed http(s) URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Url {
    pub tls: bool,
    pub host: String,
    pub port: u16,
    /// Path and query, starting with `/`.
    pub target: String,
}

impl Url {
    pub fn parse(u: &str) -> Option<Url> {
        let (tls, rest) = if let Some(r) = u.strip_prefix("https://") {
            (true, r)
        } else {
            let r = u.strip_prefix("http://")?;
            (false, r)
        };
        let (auth, target) = rest.split_at(rest.find(['/', '?']).unwrap_or(rest.len()));
        let slash = if target.starts_with('/') { "" } else { "/" };
        if auth.contains('@') || auth.is_empty() {
            return None;
        }
        let (host, port) = if let Some(h) = auth.strip_prefix('[') {
            let end = h.find(']')?;
            let port = match &h[end + 1..] {
                "" => None,
                after => Some(after.strip_prefix(':')?.parse::<u16>()),
            };
            (h[..end].to_string(), port)
        } else {
            match auth.rsplit_once(':') {
                Some((h, _)) if h.contains(':') => return None,
                Some((h, p)) => (h.to_string(), Some(p.parse::<u16>())),
                None => (auth.to_string(), None),
            }
        };
        let port = match port {
            Some(Ok(0) | Err(_)) => return None,
            Some(Ok(p)) => p,
            None if tls => 443,
            None => 80,
        };
        Some(Url {
            tls,
            host,
            port,
            target: format!("{slash}{target}"),
        })
    }

    pub fn origin(&self) -> String {
        let scheme = if self.tls { "https" } else { "http" };
        format!("{scheme}://{}", self.host_header())
    }

    fn host_header(&self) -> String {
        let default = if self.tls { 443 } else { 80 };
        let h = if self.host.contains(':') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        };
        if self.port == default {
            h
        } else {
            format!("{h}:{}", self.port)
        }
    }
}

pub(crate) fn callable(url: &str) -> bool {
    !url.contains(|c: char| c.is_whitespace() || c.is_control())
        && Url::parse(url)
            .is_some_and(|u| rustls::pki_types::ServerName::try_from(u.host.as_str()).is_ok())
}

fn tls_config() -> Arc<rustls::ClientConfig> {
    static CONFIG: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            crate::relay::tls_provider();
            let mut roots = rustls::RootCertStore::empty();
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            #[allow(deprecated)]
            let c = rustls::ClientConfig::builder()
                .with_root_certificates(roots)
                .with_no_client_auth();
            Arc::new(c)
        })
        .clone()
}

pub async fn connects(u: &Url, timeout: Duration) -> Result<(), String> {
    match tokio::time::timeout(timeout, TcpStream::connect((u.host.as_str(), u.port))).await {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err(format!("no connection in {}s", timeout.as_secs())),
    }
}

tokio::task_local! {
    static SILENT: Arc<Notify>;
}

pub async fn until_silent<T>(work: impl Future<Output = T>) -> Option<T> {
    let silent = Arc::new(Notify::new());
    tokio::select! {
        biased;
        () = silent.notified() => None,
        done = SILENT.scope(silent.clone(), work) => Some(done),
    }
}

pub(super) async fn pass_silence_on() {
    if SILENT.try_with(|silent| silent.notify_one()).is_ok() {
        std::future::pending::<()>().await;
    }
}

/// Send one request and read the whole answer, within `timeout`.
pub async fn request(
    url: &str,
    method: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
    timeout: Duration,
) -> Result<Response, Unreachable> {
    let u = Url::parse(url).ok_or_else(|| Unreachable {
        origin: url.to_string(),
        why: "not an http(s) address".into(),
        broken: false,
    })?;
    let origin = u.origin();
    let fail = |why: String, broken: bool| Unreachable {
        origin: origin.clone(),
        why,
        broken,
    };
    match tokio::time::timeout(timeout, exchange(&u, method, headers, body)).await {
        Ok(Ok(r)) => Ok(r),
        Ok(Err((why, broken))) => Err(fail(why, broken)),
        Err(_) => {
            pass_silence_on().await;
            Err(fail(format!("no answer in {}s", timeout.as_secs()), false))
        }
    }
}

const MOST_REDIRECTS: usize = 5;

pub(crate) fn is_https(url: &str) -> bool {
    Url::parse(url).is_some_and(|u| u.tls)
}

/// One GET that goes where its answers send it, as long as `may` allows the address. `timeout`
/// is for all of it together.
pub(crate) async fn follow(
    url: &str,
    headers: &[(&str, &str)],
    timeout: Duration,
    may: fn(&str) -> bool,
) -> Result<Response, Unreachable> {
    let fail = |why: String| Unreachable {
        origin: Url::parse(url).map_or_else(|| url.to_string(), |u| u.origin()),
        why,
        broken: false,
    };
    let all = async {
        let mut at = url.to_string();
        for _ in 0..=MOST_REDIRECTS {
            let got = request(&at, "GET", headers, None, timeout).await?;
            let next = match got.status {
                301 | 302 | 303 | 307 | 308 => got.header("location").map(str::to_string),
                _ => None,
            };
            let Some(next) = next else { return Ok(got) };
            if !may(&next) {
                let to = Url::parse(&next).map_or("no web address".into(), |u| u.origin());
                return Err(fail(format!("redirected to {to}, only https is followed")));
            }
            at = next;
        }
        Err(fail(format!("more than {MOST_REDIRECTS} redirects")))
    };
    tokio::time::timeout(timeout, all)
        .await
        .unwrap_or_else(|_| Err(fail(format!("no answer in {}s", timeout.as_secs()))))
}

const READ_BYTES: usize = 8192;

#[cfg(test)]
pub(super) fn stopped_clock_stands_still() -> std::sync::mpsc::Sender<()> {
    let (until_dropped, waits) = std::sync::mpsc::channel();
    tokio::task::spawn_blocking(move || waits.recv());
    until_dropped
}

async fn exchange(
    u: &Url,
    method: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
) -> Result<Response, (String, bool)> {
    #[cfg(test)]
    let connects = stopped_clock_stands_still();
    let tcp = TcpStream::connect((u.host.as_str(), u.port))
        .await
        .map_err(|e| (e.to_string(), false))?;
    #[cfg(test)]
    drop(connects);
    let _ = tcp.set_nodelay(true);
    if u.tls {
        let name = rustls::pki_types::ServerName::try_from(u.host.clone())
            .map_err(|e| (e.to_string(), false))?;
        let tls = tokio_rustls::TlsConnector::from(tls_config())
            .connect(name, tcp)
            .await
            .map_err(|e| (e.to_string(), false))?;
        over(tls, u, method, headers, body).await
    } else {
        over(tcp, u, method, headers, body).await
    }
}

async fn over<S: AsyncRead + AsyncWrite + Unpin>(
    mut s: S,
    u: &Url,
    method: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
) -> Result<Response, (String, bool)> {
    let mut head = format!(
        "{method} {} HTTP/1.1\r\nhost: {}\r\nconnection: close\r\nuser-agent: channels\r\naccept-encoding: identity\r\n",
        u.target,
        u.host_header()
    );
    for (k, v) in headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    if let Some(b) = body {
        head.push_str(&format!("content-length: {}\r\n", b.len()));
    }
    head.push_str("\r\n");
    let w = |e: std::io::Error| (e.to_string(), false);
    #[cfg(test)]
    let sends = stopped_clock_stands_still();
    s.write_all(head.as_bytes()).await.map_err(w)?;
    if let Some(b) = body {
        s.write_all(b).await.map_err(w)?;
    }
    s.flush().await.map_err(w)?;
    #[cfg(test)]
    drop(sends);
    let mut raw = Vec::new();
    let broke = |_| {
        (
            "the relay's answer broke off before it was complete".to_string(),
            true,
        )
    };
    // Read the head, then as much body as it says.
    let end = loop {
        if let Some(i) = find(&raw, b"\r\n\r\n") {
            break i;
        }
        if raw.len() > 64 * 1024 {
            return Err(("the relay's answer had no end to its headers".into(), true));
        }
        let n = read_on(&mut s, &mut raw).await.map_err(broke)?;
        if n == 0 {
            return Err((
                "the relay's answer broke off before it was complete".into(),
                true,
            ));
        }
    };
    let head_text = String::from_utf8_lossy(&raw[..end]).into_owned();
    let mut lines = head_text.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let status = status_line
        .split(' ')
        .nth(1)
        .and_then(|c| c.parse::<u16>().ok())
        .ok_or(("the answer wasn't HTTP".to_string(), false))?;
    let headers: Vec<(String, String)> = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .collect();
    let get = |n: &str| {
        headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(n))
            .map(|(_, v)| v.clone())
    };
    let mut rest = raw.split_off(end + 4);
    let chunked =
        get("transfer-encoding").is_some_and(|t| t.to_ascii_lowercase().contains("chunked"));
    let length = get("content-length").and_then(|l| l.parse::<usize>().ok());
    let no_body =
        method == "HEAD" || status == 204 || status == 304 || (100..200).contains(&status);
    let body = if no_body {
        Vec::new()
    } else if chunked {
        read_chunked(&mut s, rest).await?
    } else if let Some(len) = length {
        if len > MAX_BODY {
            return Err(("the relay's answer was too large".into(), false));
        }
        while rest.len() < len {
            let mut buf = vec![0u8; (len - rest.len()).min(64 * 1024)];
            let n = s.read(&mut buf).await.map_err(broke)?;
            if n == 0 {
                return Err((
                    "the relay's answer broke off before it was complete".into(),
                    true,
                ));
            }
            rest.extend_from_slice(&buf[..n]);
            download_moves();
        }
        rest.truncate(len);
        rest
    } else {
        // Until the connection closes.
        loop {
            match read_on(&mut s, &mut rest).await {
                Ok(0) => break,
                Ok(_) => {}
                // A peer that closes without a TLS close_notify still sent the whole body.
                Err(_) => break,
            }
            if rest.len() > MAX_BODY {
                return Err(("the relay's answer was too large".into(), false));
            }
        }
        rest
    };
    Ok(Response {
        status,
        headers,
        body,
    })
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

async fn read_chunked<S: AsyncRead + Unpin>(
    s: &mut S,
    mut buf: Vec<u8>,
) -> Result<Vec<u8>, (String, bool)> {
    let broke = || {
        (
            "the relay's answer broke off before it was complete".to_string(),
            true,
        )
    };
    let mut out = Vec::new();
    let mut pos = 0usize;
    loop {
        // A size line.
        let line_end = loop {
            if let Some(i) = find(&buf[pos..], b"\r\n") {
                break pos + i;
            }
            fill(s, &mut buf).await.ok_or_else(broke)?;
        };
        let size_text = String::from_utf8_lossy(&buf[pos..line_end]).into_owned();
        let size = usize::from_str_radix(size_text.split(';').next().unwrap_or("").trim(), 16)
            .map_err(|_| ("the relay's answer had a bad chunk".to_string(), true))?;
        pos = line_end + 2;
        if size == 0 {
            return Ok(out);
        }
        if out.len() + size > MAX_BODY {
            return Err(("the relay's answer was too large".into(), false));
        }
        while buf.len() < pos + size + 2 {
            fill(s, &mut buf).await.ok_or_else(broke)?;
        }
        out.extend_from_slice(&buf[pos..pos + size]);
        pos += size + 2;
    }
}

async fn fill<S: AsyncRead + Unpin>(s: &mut S, buf: &mut Vec<u8>) -> Option<()> {
    let n = read_on(s, buf).await.ok()?;
    (n > 0).then_some(())
}

async fn read_on<S: AsyncRead + Unpin>(s: &mut S, buf: &mut Vec<u8>) -> std::io::Result<usize> {
    buf.reserve(READ_BYTES);
    let read = s.take(READ_BYTES as u64).read_buf(buf).await;
    download_moves();
    read
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn a_request_carries_no_read_buffer_through_its_callers() {
        let asked = request("http://127.0.0.1:1", "GET", &[], None, Duration::ZERO);
        let bytes = std::mem::size_of_val(&asked);
        assert!(bytes < READ_BYTES / 2, "{bytes} bytes");
    }

    #[tokio::test]
    async fn one_read_takes_no_more_than_it_may_however_much_room_there_is() {
        let sent = vec![7u8; READ_BYTES * 3];
        let mut from = sent.as_slice();
        let mut got = Vec::with_capacity(READ_BYTES * 4);
        assert_eq!(read_on(&mut from, &mut got).await.unwrap(), READ_BYTES);
        assert_eq!(got.len(), READ_BYTES);
        while read_on(&mut from, &mut got).await.unwrap() > 0 {}
        assert_eq!(got, sent);
    }

    #[test]
    fn urls() {
        let u = Url::parse("https://relay.example.com/v1/rooms/r/x?since=1").unwrap();
        assert_eq!(
            (u.tls, u.host.as_str(), u.port, u.target.as_str()),
            (true, "relay.example.com", 443, "/v1/rooms/r/x?since=1")
        );
        assert_eq!(u.origin(), "https://relay.example.com");
        let u = Url::parse("http://127.0.0.1:8787").unwrap();
        assert_eq!((u.port, u.target.as_str()), (8787, "/"));
        assert_eq!(u.origin(), "http://127.0.0.1:8787");
        let u = Url::parse("https://example.test?x=1/2").unwrap();
        assert_eq!(
            (u.host.as_str(), u.target.as_str()),
            ("example.test", "/?x=1/2")
        );
        for origin in [
            "https://[::1]",
            "https://[2001:db8::beef]",
            "http://[::1]:8787",
            "https://[2001:db8::1]:8443",
        ] {
            let u = Url::parse(&format!("{origin}/v1")).unwrap();
            assert_eq!(u.origin(), origin);
            let again = Url::parse(&u.origin()).unwrap();
            assert_eq!((again.host, again.port), (u.host, u.port));
        }
        assert!(Url::parse("https://::1").is_none());
        assert!(Url::parse("ftp://x").is_none());
        assert!(Url::parse("http://user@x/").is_none());
    }

    #[test]
    fn only_a_whole_address_can_be_called() {
        for url in [
            "https://example.test/routine?x=1",
            "https://example.test:8443",
            "https://example.test?x=1",
            "https://[::1]:9/x",
            "https://[::1]/x",
            "http://127.0.0.1:9/wake",
        ] {
            assert!(callable(url), "{url}");
        }
        for url in [
            "https://",
            "https:///routine",
            "https://me@example.test/",
            "https://example.test:port/",
            "https://example.test:0/",
            "https://[::1]8443/",
            "https://[::1]:0/",
            "https://exam ple.test/",
            "https://example.test/a b",
            "ftp://example.test/",
        ] {
            assert!(!callable(url), "{url}");
        }
    }

    async fn serve_once(answer: &'static [u8]) -> String {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let mut got = Vec::new();
            while find(&got, b"\r\n\r\n").is_none() {
                let n = s.read(&mut buf).await.unwrap();
                got.extend_from_slice(&buf[..n]);
            }
            s.write_all(answer).await.unwrap();
        });
        at
    }

    type Asked = Arc<std::sync::Mutex<Vec<String>>>;

    async fn serve(answer: impl Fn(&str, &str) -> String + Send + 'static) -> (String, Asked) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = format!("http://{}", l.local_addr().unwrap());
        let asked = Asked::default();
        let (here, heard) = (at.clone(), asked.clone());
        tokio::spawn(async move {
            loop {
                let (mut s, _) = l.accept().await.unwrap();
                let mut got = Vec::new();
                while find(&got, b"\r\n\r\n").is_none() {
                    assert!(s.read_buf(&mut got).await.unwrap() > 0);
                }
                let head = String::from_utf8(got).unwrap();
                let path = head.split(' ').nth(1).unwrap().to_string();
                if path == "/slow" {
                    tokio::time::sleep(Duration::from_millis(400)).await;
                }
                let said = answer(&here, &path);
                heard.lock().unwrap().push(path);
                let _ = s.write_all(said.as_bytes()).await;
            }
        });
        (at, asked)
    }

    fn sent_on(to: &str) -> String {
        format!("HTTP/1.1 302 Found\r\nlocation: {to}\r\ncontent-length: 0\r\n\r\n")
    }

    const FILE: &str = "HTTP/1.1 200 OK\r\ncontent-length: 4\r\n\r\nfile";

    #[tokio::test]
    async fn a_download_is_followed_to_where_the_file_is() {
        let t = Duration::from_secs(5);
        let (store, asked) = serve(|_, _| FILE.into()).await;
        let (at, _) = serve(move |_, path| match path {
            "/sums" => sent_on(&format!("{store}/file?sig=a%2Fb")),
            "/gone" => "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n".into(),
            _ => "HTTP/1.1 302 Found\r\ncontent-length: 0\r\n\r\n".into(),
        })
        .await;
        let get = async |path: &str| {
            let url = format!("{at}{path}");
            follow(&url, &[], t, |_| true).await.unwrap()
        };
        let file = get("/sums").await;
        assert_eq!((file.status, file.body.as_slice()), (200, &b"file"[..]));
        assert_eq!(*asked.lock().unwrap(), ["/file?sig=a%2Fb"]);
        assert_eq!(get("/gone").await.status, 404);
        assert_eq!(get("/nowhere").await.status, 302);
    }

    #[tokio::test]
    async fn a_download_is_not_followed_to_an_address_without_https() {
        let t = Duration::from_secs(5);
        let (store, asked) = serve(|_, _| FILE.into()).await;
        let to = store.clone();
        let (at, _) = serve(move |_, path| match path {
            "/plain" => sent_on(&format!("{to}/file?sig=secret")),
            _ => sent_on("file:///etc/passwd"),
        })
        .await;
        let why = async |path: &str| {
            let url = format!("{at}{path}");
            follow(&url, &[], t, is_https).await.unwrap_err().why
        };
        let plain = format!("redirected to {store}, only https is followed");
        assert_eq!(why("/plain").await, plain);
        let none = "redirected to no web address, only https is followed";
        assert_eq!(why("/file").await, none);
        assert!(asked.lock().unwrap().is_empty());
        assert!(is_https("https://example.test/a"));
    }

    #[tokio::test]
    async fn a_download_that_goes_in_a_circle_ends_and_has_one_time_limit() {
        let (at, asked) = serve(|here, path| sent_on(&format!("{here}{path}"))).await;
        let why = async |path: &str, secs: u64| {
            let (url, t) = (format!("{at}{path}"), Duration::from_secs(secs));
            follow(&url, &[], t, |_| true).await.unwrap_err().why
        };
        assert_eq!(why("/round", 5).await, "more than 5 redirects");
        assert_eq!(asked.lock().unwrap().len(), 6);
        assert_eq!(why("/slow", 1).await, "no answer in 1s");
    }

    #[tokio::test(start_paused = true)]
    async fn nothing_runs_after_a_silent_request_where_that_ends_the_work() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = format!("http://{}", l.local_addr().unwrap());
        let heard = Arc::new(std::sync::Mutex::new(Vec::new()));
        let held = heard.clone();
        tokio::spawn(async move {
            loop {
                let (s, _) = l.accept().await.unwrap();
                held.lock().unwrap().push(s);
            }
        });
        let t = Duration::from_secs(5);
        let twice = async {
            let _ = request(&at, "GET", &[], None, t).await;
            request(&at, "GET", &[], None, t).await.unwrap_err()
        };
        assert!(until_silent(twice).await.is_none());
        tokio::time::sleep(t).await;
        assert_eq!(heard.lock().unwrap().len(), 1);
        let e = request(&at, "GET", &[], None, t).await.unwrap_err();
        assert_eq!(e.why, "no answer in 5s");
    }

    #[tokio::test]
    async fn lengths_chunks_and_closes() {
        let t = Duration::from_secs(5);
        let at =
            serve_once(b"HTTP/1.1 200 OK\r\ncontent-length: 7\r\netag: \"e\"\r\n\r\n{\"a\":1}")
                .await;
        let r = request(&at, "GET", &[], None, t).await.unwrap();
        assert_eq!(
            (r.status, r.body.as_slice(), r.header("ETag")),
            (200, &b"{\"a\":1}"[..], Some("\"e\""))
        );
        let at = serve_once(b"HTTP/1.1 404 Not Found\r\ntransfer-encoding: chunked\r\n\r\n3\r\n{\"e\r\n4;x=1\r\n\":1}\r\n0\r\n\r\n").await;
        let r = request(
            &at,
            "POST",
            &[("content-type", "application/json")],
            Some(b"{}"),
            t,
        )
        .await
        .unwrap();
        assert_eq!((r.status, r.body.as_slice()), (404, &b"{\"e\":1}"[..]));
        let at = serve_once(b"HTTP/1.1 200 OK\r\n\r\nuntil close").await;
        let r = request(&at, "GET", &[], None, t).await.unwrap();
        assert_eq!(r.body, b"until close");
        let at = serve_once(b"HTTP/1.1 200 OK\r\ncontent-length: 50\r\n\r\nshort").await;
        let e = request(&at, "GET", &[], None, t).await.unwrap_err();
        assert!(e.broken);
        let e = request("http://127.0.0.1:1/", "GET", &[], None, t)
            .await
            .unwrap_err();
        assert!(!e.broken);
    }
}
