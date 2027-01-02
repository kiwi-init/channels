//! The `talk` group of commands: see the table in `cmds/mod.rs`. Ports messaging.ts `react`
//! (`kiwi react N ok/trailer`, `--clear`, `--list`).

use super::{Out, arg, done, fail, pos};
use crate::Failure;
use crate::session::behind::{STILL_FETCHING, gone_note};
use crate::session::dm_room::{other_in, two_read};
use crate::session::doc_write::{LineEnd, doc_place_of, goes_to_general};
use crate::session::not_shown::{as_kept, not_shown};
use crate::session::post::Placed;
use crate::session::where_is::wired;
use crate::store::now_ms;
use crate::{SeatSession, Shared};
use kiwi_core::dm_plan::{between_people, strays_from_direct};
use kiwi_core::format::{Snapshot, format_status, is_quiet, status_json};
use kiwi_core::query::{
    Cell, Checked, MAX_ROWS, QUERY_MS, Tables, USAGE as QUERY_USAGE, query_tables, read_only_sql,
    schema_text,
};
use kiwi_core::send::SendOptions;
use kiwi_core::shown::{Files, format_shown};
use kiwi_core::since::{seq_at, since_lines, since_of};
use kiwi_core::state::ChannelState;
use kiwi_core::state::asks::AskLookup;
use kiwi_core::state::older_edits::edits_among;
use kiwi_core::state::outside::{Outside, left_out};
use kiwi_core::state::places::{
    Answered, Outgoing, ThreadAsk, choose_thread, open_direct, replied_at, went_to,
};
use kiwi_core::state::rooms::unless_outside;
use kiwi_core::state::types::Place;
use kiwi_core::wire::{GENERAL_ROOM, ignored};
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::{Arc, OnceLock};

/// The GIF pack, the same file the TypeScript CLI reads.
const REACTION_PACK: &str = include_str!("../../../../site/reactions/index.json");

/// The entries of the GIF pack.
pub fn reaction_pack() -> &'static [Value] {
    static PACK: OnceLock<Vec<Value>> = OnceLock::new();
    PACK.get_or_init(|| serde_json::from_str(REACTION_PACK).unwrap_or_default())
}

/// Whether `x` has the shape of a GIF key: `reaction/name`, lowercase letters, digits and
/// hyphens, as in messaging's GIF_REACTION_RE.
pub fn is_gif_key(x: &str) -> bool {
    fn part(s: &str, max: usize) -> bool {
        let b = s.as_bytes();
        s.len() <= max
            && !b.is_empty()
            && b[0].is_ascii_lowercase() | b[0].is_ascii_digit()
            && b.iter()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
    }
    match x.split_once('/') {
        Some((r, n)) if !n.contains('/') => part(r, 24) && part(n, 48),
        _ => false,
    }
}

/// `reaction/name`, the key a GIF reaction is sent as.
pub fn gif_key(g: &Value) -> Option<String> {
    Some(format!(
        "{}/{}",
        g.get("reaction")?.as_str()?,
        g.get("name")?.as_str()?
    ))
}

/// The `react --list` text: one `key  feeling` line per GIF.
pub fn list_text() -> String {
    reaction_pack()
        .iter()
        .filter_map(|g| Some(format!("{}  {}", gif_key(g)?, g.get("feeling")?.as_str()?)))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Answer this group's paths; `None` for any other path.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    match path.as_slice() {
        ["react"] => Some(react(shared, c).await),
        ["internal"] if pos(c, 0) == Some("answering") => Some(answering(shared, c).await),
        ["since"] => Some(since(shared, c).await),
        [] if c.args.contains_key("since") => Some(since(shared, c).await),
        ["msg", "show"] => Some(show(shared, c).await),
        [] => Some(dashboard(shared, c).await),
        ["listen"] => Some(listen(shared, c).await),
        ["msg"] => Some(log(shared, c).await),
        ["send"] => Some(send(shared, c).await),
        ["reply"] => Some(reply(shared, c).await),
        ["msg", "query"] => Some(query(shared, c).await),
        // Agents don't edit or delete their own messages: the Rust daemon refuses both, and
        // never ports them (Jonatas, Dec 16).
        ["msg", "edit"] | ["msg", "delete"] => Some(Err(fail(
            "agents can't edit or delete their messages: a message stays as it was sent (send a new one or kiwi reply)",
        ))),
        _ => None,
    }
}

/// TypeScript's parseDuration: `90`, `30m`, `1.5h`, `2d 4h`, `90s`. Seconds, or `None`.
pub fn parse_duration(s: &str) -> Option<f64> {
    let t = s.trim();
    if !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()) {
        return t.parse().ok();
    }
    let mut total = 0.0;
    let mut rest = t;
    while !rest.is_empty() {
        let digits = rest
            .find(|c: char| !(c.is_ascii_digit() || c == '.'))
            .unwrap_or(rest.len());
        let n: f64 = rest[..digits].parse().ok()?;
        let after = rest[digits..].trim_start();
        let unit = after.chars().next()?.to_ascii_lowercase();
        let mult = match unit {
            'd' => 86400.0,
            'h' => 3600.0,
            'm' => 60.0,
            's' => 1.0,
            _ => return None,
        };
        total += n * mult;
        rest = after[1..].trim_start();
    }
    (total > 0.0).then_some(total.round())
}

const SINCE_USAGE: &str = "usage: kiwi since [24h | #N] [--json]";

async fn since(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let said = c.args.get("since").and_then(Value::as_str);
    let said = said.or_else(|| pos(c, 0)).unwrap_or("24h").to_string();
    if said.trim().is_empty() {
        return Err(fail(SINCE_USAGE));
    }
    let digits = said.strip_prefix('#').unwrap_or(&said);
    let named: Option<i64> = if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
        digits.parse().ok()
    } else {
        None
    };
    let seconds = if named.is_some() {
        0.0
    } else {
        parse_duration(&said).ok_or_else(|| {
            fail(format!(
                "bad duration \"{said}\" (try 30m, 2h, 1.5h, 7d, 90s)"
            ))
        })?
    };
    if named.is_none() && seconds <= 0.0 {
        return Err(fail(SINCE_USAGE));
    }
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let now = now_ms();
    let view = s
        .view_to_show(&shared.store, now)
        .await
        .map_err(|e| fail(e.text()))?;
    let from = match named {
        Some(n) => n,
        None => seq_at(&view.messages, now - (seconds as i64) * 1000),
    };
    let got = since_of(&view.state, &view.messages, from, now);
    let label = match named {
        Some(_) => format!("#{from}"),
        None => said,
    };
    let text = if c.json {
        serde_json::to_string(&got).map_err(|e| fail(e.to_string()))?
    } else {
        since_lines(&got, &label).join("\n")
    };
    let data = serde_json::to_value(&got).map_err(|e| fail(e.to_string()))?;
    done(text, data)
}

const USAGE: &str = "usage: kiwi react N ok/trailer (kiwi react --list shows the GIFs), or an emoji; --clear takes it back";

async fn answering(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let seq: i64 = pos(c, 1)
        .filter(|_| pos(c, 2).is_none())
        .and_then(|s| s.trim_start_matches('#').parse().ok())
        .filter(|n| *n > 0)
        .ok_or_else(|| fail("usage: kiwi answering N"))?;
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    s.answering(&shared.store, seq)
        .await
        .map_err(|e| fail(e.text()))?;
    done(
        format!("answering #{seq}: the others leave it to you for 10 minutes"),
        json!({ "answering": seq }),
    )
}

async fn react(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if arg(c, "list").is_some() || c.args.get("list").and_then(Value::as_bool) == Some(true) {
        let lines: Vec<String> = reaction_pack()
            .iter()
            .filter_map(|g| Some(format!("{}  {}", gif_key(g)?, g.get("feeling")?.as_str()?)))
            .collect();
        let text = lines.join("\n");
        return done(text, json!(null));
    }
    let seq: i64 = pos(c, 0)
        .map(|s| s.trim_start_matches('#'))
        .and_then(|s| s.parse().ok())
        .filter(|n| *n != 0)
        .ok_or_else(|| fail(USAGE))?;
    let clear = c.args.get("clear").and_then(Value::as_bool) == Some(true);
    let emoji: Option<&str> = if clear {
        None
    } else {
        Some(
            pos(c, 1)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| fail(USAGE))?,
        )
    };
    if let Some(e) = emoji
        && e.contains('/')
        && !reaction_pack()
            .iter()
            .any(|g| gif_key(g).as_deref() == Some(e))
    {
        return Err(fail(format!("no GIF {e}: kiwi react --list shows them")));
    }
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    s.react(&shared.store, seq, emoji)
        .await
        .map_err(|e| fail(e.text()))?;
    let text = match emoji {
        Some(e) => format!("reacted {e} to #{seq}"),
        None => format!("took back your reaction on #{seq}"),
    };
    done(text, json!(null))
}

const SHOW_USAGE: &str = "usage: kiwi show N [--raw] [--reveal]";

/// `msg show N`: one message in full (messageCommands.show). Shared docs (`T12`, `general`)
/// and message links are not ported yet; neither are saved images and files, so a message that
/// carries either is refused rather than printed as "did not load".
/// message-link.ts messageAt: `kiwi://join/CODE?m=N` names a message by its channel's code.
fn message_at(url: &str) -> Option<(String, i64)> {
    let rest = url.trim().strip_prefix("kiwi://join/")?;
    let (code, m) = rest.split_once('?')?;
    let code = code.strip_suffix('/').unwrap_or(code);
    let seq = m.strip_prefix("m=")?;
    let ok_code = !code.is_empty()
        && code.len() <= 64
        && code
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-');
    let ok_seq = !seq.is_empty()
        && seq.len() <= 15
        && !seq.starts_with('0')
        && seq.chars().all(|ch| ch.is_ascii_digit());
    if ok_code && ok_seq {
        Some((code.to_string(), seq.parse().ok()?))
    } else {
        None
    }
}

async fn show(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let said_seq = pos(c, 0).unwrap_or("");
    let mut linked = c.clone();
    let seq: i64 = match message_at(said_seq) {
        Some((code, seq)) => {
            // context.ts channelAlias: the link's channel, by its join code.
            let cfg = crate::hooks::config::load(&shared.home).map_err(fail)?;
            let aliases: Vec<String> = cfg
                .get("channels")
                .and_then(Value::as_object)
                .map(|chs| {
                    chs.iter()
                        .filter(|(_, ch)| {
                            ch.get("code").and_then(Value::as_str) == Some(code.as_str())
                        })
                        .map(|(a, _)| a.clone())
                        .collect()
                })
                .unwrap_or_default();
            let Some(alias) = aliases.first() else {
                return Err(fail("that link is to a channel this machine hasn't joined"));
            };
            if !linked.args.contains_key("channel") && !linked.args.contains_key("c") {
                linked.args.insert("channel".into(), json!(alias));
            }
            seq
        }
        None => said_seq
            .trim_start_matches('#')
            .parse()
            .ok()
            .filter(|n| *n > 0)
            .ok_or_else(|| fail(SHOW_USAGE))?,
    };
    let c = &linked;
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let mut view = s
        .view_to_show(&shared.store, now_ms())
        .await
        .map_err(|e| fail(e.text()))?;
    let mut said = s
        .message(seq, &view.messages, &view.state)
        .await
        .map_err(|e| fail(e.text()))?
        .filter(|_| !ignored(view.state.trust.get(&seq).copied()))
        .map(|m| as_kept(m, &view.state))
        .ok_or_else(|| fail(not_shown(seq)))?;
    let (older, me) = (s.saved_places(), s.me().to_owned());
    let look = AskLookup::over(&view.state, &older);
    let outside = Outside::of(&view.state, look, Some(&me));
    if outside.hides(&said) {
        let what = format!("#{seq}");
        let why = match outside.unsure(&said) {
            true => s.no_longer_placed(&view.state, &what).await,
            false => s.not_here(&view.state, &what).await,
        };
        return Err(fail(why));
    }
    // messaging.ts withBlockMedia: a line the app posted with only its block ref has its
    // images and files in the shared doc, not on the message: read them from there.
    let no_media = ["imgs", "files"].iter().all(|k| {
        said.rest
            .get(*k)
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
    });
    let block = said.rest.get("block").and_then(|b| {
        Some((
            b.get("th")?.as_str()?.to_string(),
            b.get("id")?.as_str()?.to_string(),
        ))
    });
    if let Some((th, id)) = block
        .filter(|_| no_media && (said.body.contains("[image: ") || said.body.contains("[file: ")))
    {
        let at = crate::session::doc_write::doc_place_of_message(&view.state, seq, &th)
            .ok_or_else(|| {
                fail(format!(
                    "#{seq}'s line is in a direct conversation's doc, which agents can't open"
                ))
            })?;
        let (imgs, files) = s
            .in_thread_doc(view.state.head, &at, move |doc| {
                crate::session::doc_write::media_of_block(doc, &id)
            })
            .await
            .map_err(|e| {
                fail(format!(
                    "couldn't read #{seq}'s images from the shared doc: {e}"
                ))
            })?;
        if !imgs.is_empty() {
            said.rest.insert("imgs".into(), Value::Array(imgs));
        }
        if !files.is_empty() {
            said.rest.insert("files".into(), Value::Array(files));
        }
    }
    if c.args.get("raw").and_then(Value::as_bool) == Some(true) {
        // Raw: the body as it was sent, so the CLI prints it with no newline added.
        return Ok(json!({ "text": said.body, "data": said.body, "raw": true }));
    }
    let media = |k: &str| {
        said.rest
            .get(k)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    let (imgs, files) = (media("imgs"), media("files"));
    // The folder the media goes to: the one named, else downloads/<channel> (show.ts).
    let shown_dir = match pos(c, 1) {
        Some(d) => d.to_string(),
        None => shared
            .home
            .join("downloads")
            .join(&s.access.room)
            .to_string_lossy()
            .into_owned(),
    };
    let saved = if imgs.is_empty() && files.is_empty() {
        super::saved::Saved::default()
    } else {
        super::saved::save_message(
            &s,
            seq,
            &imgs,
            &files,
            Path::new(&shown_dir),
            &c.cwd.join(&shown_dir),
        )
        .await
        .map_err(fail)?
    };
    let reveal = c.args.get("reveal").and_then(Value::as_bool) == Some(true)
        && said
            .to
            .as_ref()
            .is_some_and(|t| t.iter().any(|n| n == s.me()));
    let mut thread = s.with_thread(&said, &view.messages, &view.state).await;
    let edits = edits_among(&view.state, &thread.messages);
    thread.messages.retain(|m| !outside.hides(m));
    view.state.edits = edits;
    thread.messages = thread
        .messages
        .into_iter()
        .map(|m| as_kept(m, &view.state))
        .collect();
    let text = format_shown(
        &said,
        &thread.messages,
        &view.state,
        &saved.images,
        Some(s.me()),
        reveal,
        &Files {
            saved: saved.files,
            markdown: Vec::new(),
        },
    );
    let data = serde_json::to_value(&said).map_err(|e| fail(e.to_string()))?;
    let mut out = json!({ "text": text, "data": data });
    let unread = thread.stopped.map(|e| {
        format!(
            "older messages of this thread are missing here: {}",
            e.text()
        )
    });
    let notes: String = saved
        .missing
        .into_iter()
        .chain(unread)
        .chain(first_words(
            s.edits_unknown(),
            &view.state,
            std::slice::from_ref(&said),
        ))
        .map(|w| format!("channels: {w}\n"))
        .collect();
    if !notes.is_empty() {
        out["stderr"] = json!(notes);
    }
    Ok(out)
}

/// The words of a message: `--text`, the first positional, or stdin.
fn body_text(c: &CmdParams, at: usize) -> Option<String> {
    arg(c, "text")
        .or_else(|| pos(c, at))
        .or_else(|| arg(c, "stdin"))
        .map(str::to_owned)
}

/// The paths a repeated option names (`--image`, `--attach`): clap serializes it as an array.
fn paths(c: &CmdParams, k: &str) -> Vec<String> {
    match c.args.get(k) {
        Some(Value::String(p)) if !p.is_empty() => vec![p.clone()],
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(Value::as_str)
            .filter(|p| !p.is_empty())
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    }
}

/// attach.ts image MIME by extension (lowercased), the types an image may be.
fn image_mime(path: &str) -> Option<&'static str> {
    let ext = std::path::Path::new(path)
        .extension()?
        .to_str()?
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

/// The MIME a file goes out with, from its extension; Bun's guess for the common kinds.
fn file_mime(path: &str) -> &'static str {
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "txt" | "log" => "text/plain;charset=utf-8",
        "md" => "text/markdown;charset=utf-8",
        "json" => "application/json;charset=utf-8",
        "html" | "htm" => "text/html;charset=utf-8",
        "csv" => "text/csv;charset=utf-8",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        _ => image_mime(path).unwrap_or("application/octet-stream"),
    }
}

/// A file read for a send: its name, MIME and bytes.
type LocalFile = (String, &'static str, Vec<u8>);

fn image_named(name: &str, mime: &str, raw: &[u8]) -> Value {
    let mut img = json!({ "name": name, "mime": mime, "data": kiwi_proto::b64::to_base64(raw) });
    if let Some((width, height)) = super::picture_size::picture_size(raw) {
        img["width"] = width.into();
        img["height"] = height.into();
    }
    img
}

/// The images and files a message names, read where the CLI runs (attach.ts loadImages and
/// loadFiles): images inline as `{name, mime, data}`, files as their bytes. Errors are the
/// TypeScript's text; nothing is stored until all of them load.
fn load_attachments(c: &CmdParams) -> Result<(Vec<Value>, Vec<LocalFile>), Failure> {
    use kiwi_proto::wire::{MAX_FILE_BYTES, MAX_FILES, MAX_IMAGE_BYTES, MAX_IMAGES};
    let image_paths = paths(c, "image");
    if image_paths.len() > MAX_IMAGES {
        return Err(fail(format!("at most {MAX_IMAGES} images per message")));
    }
    let mut imgs = Vec::with_capacity(image_paths.len());
    for p in &image_paths {
        let at = c.cwd.join(p);
        if !at.exists() {
            return Err(fail(format!("no such image: {p}")));
        }
        if !at.is_file() {
            return Err(fail(format!("not a file: {p}")));
        }
        let mime = image_mime(p)
            .ok_or_else(|| fail(format!("{p}: image must be png, jpg, gif or webp")))?;
        let raw = std::fs::read(&at).map_err(|e| fail(format!("{p}: {e}")))?;
        let file_name = at
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(p)
            .to_owned();
        if raw.len() > MAX_IMAGE_BYTES {
            // loadImages: an image over the limit is compressed to WebP to fit it, not refused.
            let webp = super::shrink::shrink_to_webp(&raw, MAX_IMAGE_BYTES)
                .ok_or_else(|| fail(format!("{p} couldn't be read as an image")))?;
            let stem = std::path::Path::new(&file_name)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("image")
                .to_owned();
            imgs.push(image_named(&format!("{stem}.webp"), "image/webp", &webp));
            continue;
        }
        imgs.push(image_named(&file_name, mime, &raw));
    }
    let file_paths = paths(c, "attach");
    if file_paths.len() > MAX_FILES {
        return Err(fail(format!("at most {MAX_FILES} files per message")));
    }
    let mut files = Vec::with_capacity(file_paths.len());
    for p in &file_paths {
        let at = c.cwd.join(p);
        if !at.exists() {
            return Err(fail(format!("no such file: {p}")));
        }
        let meta = std::fs::metadata(&at).map_err(|e| fail(format!("{p}: {e}")))?;
        if !meta.is_file() {
            return Err(fail(format!("not a file: {p}")));
        }
        if meta.len() == 0 {
            return Err(fail(format!("{p} is empty")));
        }
        if meta.len() > MAX_FILE_BYTES as u64 {
            return Err(fail(format!(
                "{p} is {} MB; a file is at most {} MB",
                (meta.len() as f64 / (1024.0 * 1024.0)).round() as u64,
                MAX_FILE_BYTES / (1024 * 1024)
            )));
        }
        let raw = std::fs::read(&at).map_err(|e| fail(format!("{p}: {e}")))?;
        let name = at
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(p)
            .to_owned();
        files.push((name, file_mime(p), raw));
    }
    Ok((imgs, files))
}

/// Store what [`load_attachments`] read: images through the relay when its settings ask
/// (`stored_images`), files in pieces (`put_file`).
async fn store_attachments(
    s: &mut crate::session::state::Session,
    imgs: Vec<Value>,
    files: Vec<LocalFile>,
) -> Result<(Option<Vec<Value>>, Option<Vec<Value>>), Failure> {
    let imgs = if imgs.is_empty() {
        None
    } else {
        Some(s.stored_images(imgs).await)
    };
    let mut stored = Vec::with_capacity(files.len());
    for (name, mime, raw) in &files {
        stored.push(
            s.put_file(name, mime, raw)
                .await
                .map_err(|e| fail(e.text()))?,
        );
    }
    Ok((imgs, (!stored.is_empty()).then_some(stored)))
}

fn refuse_unported(c: &CmdParams) -> Result<(), Failure> {
    refuse_these(c, &["escalate", "handoff", "quiet", "main", "json-file"])
}

fn refuse_these(c: &CmdParams, unported: &[&str]) -> Result<(), Failure> {
    for k in unported {
        let set = match c.args.get(*k) {
            None | Some(Value::Null) | Some(Value::Bool(false)) => false,
            Some(_) => true,
        };
        if set {
            return Err(fail(format!(
                "--{k} doesn't go with this command: nothing was sent"
            )));
        }
    }
    Ok(())
}

/// `--to` (where.ts parseWhere): #general or #main, a reply's #N, a room's #name, a task's T7,
/// a direct thread's @name, or plain names.
#[derive(Default)]
struct Where {
    main: bool,
    re: Vec<i64>,
    room: Option<String>,
    task: Option<i64>,
    dm: Option<String>,
    to: Vec<String>,
}

fn blank_place(c: &CmdParams) -> Option<String> {
    for k in ["to", "dm", "task", "room"] {
        let Some(raw) = c.args.get(k).and_then(Value::as_str) else {
            continue;
        };
        if raw.split(',').all(|w| w.trim().is_empty()) {
            return Some(format!(
                "--{k} is empty, so it doesn't say where this goes: nothing was sent"
            ));
        }
        if raw.split(',').any(|w| matches!(w.trim(), "@" | "#")) {
            return Some(format!(
                "--{k} has a mark with no name after it: nothing was sent"
            ));
        }
    }
    None
}

fn asked_direct(c: &CmdParams) -> Option<String> {
    c.args
        .get("dm")
        .and_then(Value::as_str)
        .map(str::trim)
        .map(|d| d.strip_prefix('@').unwrap_or(d).trim().to_owned())
}

fn parse_where(raw: Option<&str>) -> Result<Where, String> {
    let mut w = Where::default();
    let Some(raw) = raw else {
        return Ok(w);
    };
    let mut places: Vec<&str> = Vec::new();
    for word in raw.split(',').map(str::trim).filter(|x| !x.is_empty()) {
        let lower = word.to_lowercase();
        let is_task = word.len() > 1
            && word[..1].eq_ignore_ascii_case("t")
            && word[1..].chars().all(|c| c.is_ascii_digit());
        if lower == "#general" || lower == "#main" {
            w.main = true;
            places.push(word);
        } else if let Some(n) = word
            .strip_prefix('#')
            .filter(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
        {
            w.re.push(
                n.parse()
                    .map_err(|_| format!("\"{word}\" isn't a message number"))?,
            );
            places.push(word);
        } else if let Some(name) = word.strip_prefix('#').filter(|n| !n.is_empty()) {
            w.room = Some(name.to_owned());
            places.push(word);
        } else if is_task && kiwi_core::state::tasks::parse_task_id(word).is_some() {
            w.task = kiwi_core::state::tasks::parse_task_id(word);
            places.push(word);
        } else if let Some(name) = word.strip_prefix('@').filter(|n| !n.is_empty()) {
            w.dm = Some(name.to_owned());
            places.push(word);
        } else {
            w.to.push(word.to_owned());
        }
    }
    if places.len() > 1 {
        return Err(format!(
            "--to names one place ({} are two): #general, T7, @name or #123",
            places.join(" and ")
        ));
    }
    if let Some(name) = &w.dm
        && !w.to.is_empty()
    {
        return Err(format!(
            "@{name} is one direct thread; leave out {}",
            w.to.join(", ")
        ));
    }
    Ok(w)
}

fn reply_numbers(raw: &str) -> Result<Vec<i64>, Failure> {
    raw.split(',')
        .map(str::trim)
        .map(|w| {
            let digits = w.strip_prefix('#').unwrap_or(w);
            Some(digits)
                .filter(|d| d.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|d| d.parse::<i64>().ok())
                .filter(|n| (1..1_000_000_000_000_000).contains(n))
                .ok_or_else(|| {
                    fail(format!(
                        "--re takes message numbers, like 4 or 4,9, and \"{w}\" isn't one: nothing was sent"
                    ))
                })
        })
        .collect()
}

/// The `to`, `room`, `re`, `task`, `dm` and `kind` a send or reply carries.
fn send_opts(c: &CmdParams) -> Result<SendOptions, Failure> {
    let to = arg(c, "to").map(|t| {
        t.split(',')
            .map(|n| n.trim().trim_start_matches('@').to_owned())
            .filter(|n| !n.is_empty())
            .collect::<Vec<_>>()
    });
    let re = match c.args.get("re").and_then(Value::as_str) {
        None => None,
        Some(raw) => Some(reply_numbers(raw)?),
    };
    let task = match arg(c, "task") {
        None => None,
        Some(t) => Some(
            t.trim_start_matches(['T', 't'])
                .parse::<i64>()
                .map_err(|_| fail(format!("\"{t}\" isn't a task id (like T12)")))?,
        ),
    };
    let dm = asked_direct(c);
    let to = match &dm {
        Some(name) => Some(vec![name.clone()]),
        None => to.filter(|v| !v.is_empty()),
    };
    Ok(SendOptions {
        to,
        kind: arg(c, "kind").map(str::to_owned),
        re,
        room: arg(c, "room").map(str::to_owned),
        task,
        dm: dm.is_some(),
        direct: dm,
        ..SendOptions::default()
    })
}

/// The text of a command: the words, `--text`, stdin, or `--file`'s contents read where the CLI runs
/// (input.ts text and readText): one trailing newline dropped, and not both words and a file.
fn text_or_file(c: &CmdParams, at: usize) -> Result<String, Failure> {
    let file = match arg(c, "file") {
        Some(f) if f != "-" => f,
        _ => return Ok(body_text(c, at).unwrap_or_default()),
    };
    if pos(c, at).is_some() || arg(c, "text").is_some() {
        return Err(fail("give the text as words or with --file, not both"));
    }
    let raw = std::fs::read_to_string(c.cwd.join(file))
        .map_err(|e| fail(format!("can't read {file}: {e}")))?;
    Ok(raw.strip_suffix('\n').unwrap_or(&raw).to_string())
}

fn done_beside(text: String, data: Value, stderr: &[String]) -> Out {
    let mut out = done(text, data)?;
    if !stderr.is_empty() {
        out["stderr"] = json!(stderr.join("\n"));
    }
    Ok(out)
}

fn beside_answers(seq: i64, read_by: Option<&str>, line: Option<&LineEnd>) -> Vec<String> {
    let notice = line.and_then(LineEnd::notice);
    read_by
        .map(str::to_owned)
        .into_iter()
        .chain(notice.map(|words| format!("channels: sent #{seq}, {words}")))
        .collect()
}

fn sent_but_unheard(seq: i64, read_by: Option<&str>, line: Option<&LineEnd>, why: &str) -> Value {
    let notice = line
        .and_then(LineEnd::notice)
        .map_or(String::new(), |words| format!(", {words}"));
    let said: Vec<String> = std::iter::once(format!("channels: sent #{seq}{notice}"))
        .chain(read_by.map(str::to_owned))
        .chain([wait_failed(seq, why)])
        .collect();
    json!({ "text": "", "lines": true, "stderr": said.join("\n"), "exit": 1 })
}

fn wait_failed(seq: i64, why: &str) -> String {
    format!(
        "channels: waiting for an answer to #{seq} failed: {why}; don't send it again, replies will still arrive when you listen"
    )
}

fn answer_lines(
    answers: &[kiwi_core::wire::Message],
    json: bool,
    me: &str,
) -> Result<String, crate::Failure> {
    let lines: Vec<String> = answers
        .iter()
        .map(|m| match json {
            true => serde_json::to_string(m).map_err(|e| fail(e.to_string())),
            false => Ok(kiwi_core::format::format_message(m, None, None, Some(me))),
        })
        .collect::<Result<_, _>>()?;
    Ok(lines.join("\n"))
}

fn in_their_room(name: Option<&str>) -> String {
    let name = name.unwrap_or("them");
    format!(" to {name}, in the room for the two of you")
}

async fn send(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if c.args.get("human").and_then(Value::as_bool) == Some(true) {
        return ask_human(shared, c).await;
    }
    if let Some(why) = blank_place(c) {
        return Err(fail(why));
    }
    refuse_these(c, &["escalate", "handoff", "quiet", "json-file"])?;
    if !item_list(c, "option").is_empty() {
        return Err(fail("--option goes with kiwi ask-human: nothing was sent"));
    }
    let body = text_or_file(c, 0)?;
    if body.trim().is_empty() {
        return Err(fail("empty message"));
    }
    let mut opts = send_opts(c)?;
    let raw_to = arg(c, "to");
    if arg(c, "dm").is_some() && raw_to.is_some() {
        return Err(fail(
            "--dm NAME already says where it goes; leave out --to (or use only --to @name)",
        ));
    }
    let parsed = parse_where(raw_to).map_err(fail)?;
    if let Some(task) = parsed.task
        && opts.task.is_none()
    {
        opts.task = Some(task);
    }
    for n in &parsed.re {
        reply_numbers(&n.to_string())?;
    }
    if !parsed.re.is_empty() {
        opts.re = Some(
            opts.re
                .take()
                .unwrap_or_default()
                .into_iter()
                .chain(parsed.re.iter().copied())
                .collect(),
        );
    }
    if opts.room.is_none() {
        opts.room = parsed.room.clone();
    }
    let dm_name = opts.direct.clone().or_else(|| parsed.dm.clone());
    if raw_to.is_some() {
        opts.to = (!parsed.to.is_empty()).then(|| parsed.to.clone());
    }
    let asking =
        c.args.get("ask").and_then(Value::as_bool) == Some(true) || arg(c, "wait").is_some();
    // `--wait` is read before anything is sent, so a bad duration sends nothing.
    let wait = arg(c, "wait")
        .map(|w| {
            kiwi_core::duration::parse_duration(w)
                .map(|secs| (w, secs))
                .map_err(fail)
        })
        .transpose()?;
    if asking && opts.kind.is_none() {
        opts.kind = Some("ask".into());
    }
    let (imgs, files) = load_attachments(c)?;
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    // Where a message with no place named goes (places.ts chooseThread): a task's thread while
    // the agent is doing one, the Lead's brief, or the main conversation with --main.
    let (mut thread, parent, mut went) = {
        let view = s
            .state(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?;
        for re in opts.re.iter().flatten() {
            let known = !kiwi_core::wire::ignored(view.state.trust.get(re).copied())
                && s.message(*re, &view.messages, &view.state)
                    .await
                    .map_err(|e| fail(crate::session::send::SendError::from(e).text()))?
                    .is_some();
            if !known {
                return Err(fail(format!(
                    "{}; nothing was sent",
                    crate::session::not_shown::not_shown(*re)
                )));
            }
        }
        let me = s.me().to_string();
        let older = s.saved_places();
        let look = AskLookup::over(&view.state, &older);
        let thread = choose_thread(
            &view.state,
            &me,
            &ThreadAsk {
                task: opts.task,
                main: parsed.main || c.args.get("main").and_then(Value::as_bool) == Some(true),
                room: opts.room.as_deref(),
                dm: dm_name.as_deref(),
                direct: opts.direct.is_some(),
                reply: opts.re.is_some(),
                body: Some(&body),
            },
        )
        .map_err(fail)?;
        let first_re = opts.re.as_ref().and_then(|r| r.first().copied());
        let first_to_person = opts.re.is_none()
            && thread.dm
            && dm_name
                .as_deref()
                .is_some_and(|name| between_people(&view.state, &me, name));
        if let Some(name) = opts.direct.as_ref().filter(|_| !first_to_person) {
            let out = Outgoing {
                to: thread.to.as_deref(),
                re: opts.re.as_deref().unwrap_or(&[]),
                room: thread.room.as_deref(),
                task: thread.task,
                dm: thread.dm,
            };
            if let Some(why) = strays_from_direct(&view.state, &look, &me, name, &out) {
                return Err(fail(why));
            }
        }
        let re = opts.re.clone().unwrap_or_default();
        let parent = s
            .where_all(&re, &view.messages, &view.state, &look)
            .await
            .map_err(|e| fail(e.text()))?
            .map(|(at, _)| at);
        let general = parsed.main || c.args.get("main").and_then(Value::as_bool) == Some(true);
        let asked = if general {
            Some((GENERAL_ROOM.to_owned(), "general".to_owned()))
        } else {
            opts.room
                .as_deref()
                .and_then(|r| kiwi_core::state::rooms::find_room(&view.state, r))
                .map(|r| (r.id.clone(), r.name.clone()))
        };
        if let Some((asked_id, asked_name)) = asked
            && let Some(at) = &parent
            && let Some(room) = &at.room
        {
            let compared = match at.place {
                Place::Task { .. } if general => wired(&view.state, room),
                _ => room.clone(),
            };
            if compared != asked_id {
                let parent_name = view
                    .state
                    .rooms
                    .get(room)
                    .map_or(room.as_str(), |r| r.name.as_str());
                return Err(fail(format!(
                    "#{} is in #{parent_name}, and a reply stays in its message's room: leave out --to '#{asked_name}' to answer there; nothing was sent",
                    re[0]
                )));
            }
        }
        let inside = parent
            .as_ref()
            .and_then(|at| at.room.as_deref())
            .and_then(|room| other_in(&view.state, &me, room));
        let went = match first_re {
            Some(_) if inside.is_some() => in_their_room(inside.as_deref()),
            Some(re) => replied_at(&view.state, &look, &me, re),
            None => went_to(&thread),
        };
        (thread, parent, went)
    };
    let asks = opts.kind.as_deref().is_some_and(|k| k != "msg");
    let direct = dm_name.filter(|_| thread.dm && opts.re.is_none());
    if let Some(name) = direct
        && let Some(room) = Box::pin(s.room_for_two(&shared.store, &name))
            .await
            .map_err(|e| fail(e.text()))?
    {
        went = in_their_room(Some(&name));
        thread.dm = false;
        thread.to = asks.then(|| vec![name.clone()]);
        opts.to = None;
        opts.room = Some(room);
        opts.direct = Some(name);
    }
    if opts.task.is_none() {
        opts.task = thread.task;
    }
    if let Some(to) = &thread.to {
        opts.to = Some(to.clone());
    }
    opts.dm = thread.dm;
    // The channel's head before the send: the replies to it come after this.
    let head = match wait {
        Some(_) => {
            s.state(&shared.store, now_ms())
                .await
                .map_err(|e| fail(e.text()))?
                .state
                .head
        }
        None => 0,
    };
    // A message to a thread with a shared doc also goes into that doc (messaging.ts sendToDoc).
    let mut notes: Vec<String> = vec![];
    let mut answers = None;
    let read_by;
    let doc = {
        let view = s
            .state(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?;
        let (task, dm, room) = (opts.task, opts.dm, opts.room.as_deref());
        let older = s.saved_places();
        read_by = open_direct(
            &view.state,
            &AskLookup::over(&view.state, &older),
            s.me(),
            parent.as_ref().map(|at| Answered {
                place: &at.place,
                room: at.room.as_deref(),
                re: opts.re.as_deref().unwrap_or(&[]),
            }),
            opts.to
                .as_ref()
                .and_then(|to| to.first())
                .filter(|_| dm)
                .map(String::as_str),
        )
        .or_else(|| {
            let at = parent.as_ref().and_then(|at| at.room.as_deref());
            two_read(&view.state, s.me(), &wired(&view.state, at.or(room)?))
        });
        // messages.ts notes: a long line in #general is told so.
        let general = goes_to_general(task, dm, room, parent.as_ref());
        if general {
            let me = s.me().to_string();
            notes.extend(kiwi_core::state::places::long_for_general(
                &view.state,
                &me,
                &body,
            ));
        }
        let plain = opts.kind.as_deref().is_none_or(|k| k == "msg");
        if general && plain && crate::said::for_people(&view.state, opts.to.as_deref(), &body) {
            let id = opts.id.get_or_insert_with(crate::session::send::uuid);
            answers = Some(id.clone());
        }
        if plain {
            doc_place_of(&view.state, task, dm, room, parent.as_ref())
        } else {
            None
        }
    };
    match &doc {
        Some(place) => s.may_post_in(&shared.store, place, opts.clone()).await,
        None => s.may_post(&shared.store, opts.clone()).await,
    }
    .map_err(|e| fail(e.text()))?;
    (opts.imgs, opts.files) = store_attachments(&mut s, imgs, files).await?;
    if opts.direct.is_some() {
        s.look_again();
    }
    let (seq, line) = match doc {
        Some(place) => {
            let sent = s
                .send_to_doc(&shared.store, &body, &place, opts)
                .await
                .map_err(|e| fail(e.text()))?;
            (sent.seq, Some(sent.line))
        }
        None => {
            let seq = s
                .post_msg(&shared.store, &body, opts)
                .await
                .map_err(|e| fail(e.text()))?;
            (seq, None)
        }
    };
    if let Some(id) = answers {
        let _ = shared.store.said_posted(&alias, &agent, seq, &id, &body);
    }
    let Some((wait_text, secs)) = wait else {
        let said = if asking { "asked" } else { "sent" };
        let into_doc = match &line {
            None | Some(LineEnd::Deleted) => String::new(),
            Some(LineEnd::Written) => ", into its shared doc".to_owned(),
            Some(end @ LineEnd::Unconfirmed(_)) => end
                .notice()
                .map_or(String::new(), |words| format!(", {words}")),
        };
        let lines: Vec<String> = std::iter::once(format!("{said} #{seq}{went}{into_doc}"))
            .chain(notes)
            .collect();
        let beside = beside_answers(seq, read_by, line.as_ref().filter(|_| c.json));
        return done_beside(lines.join("\n"), json!({ "seq": seq }), &beside);
    };
    // messaging.ts awaitReplies: the answers, printed as `render` prints them (no state).
    let heard = s
        .await_replies(
            &shared.store,
            seq,
            head,
            std::time::Duration::from_secs(secs as u64),
        )
        .await;
    let replies = match heard {
        Ok(replies) => replies,
        Err(e) => return Ok(sent_but_unheard(seq, read_by, line.as_ref(), &e.text())),
    };
    let beside = beside_answers(seq, read_by, line.as_ref());
    if replies.is_empty() {
        return Ok(json!({
            "text": "",
            "stderr": beside
                .into_iter()
                .chain([format!("channels: no answer to #{seq} within {wait_text}; replies will still arrive when you listen")])
                .collect::<Vec<_>>()
                .join("\n"),
            "exit": 2,
            "lines": true,
        }));
    }
    let mut out = done_beside(
        answer_lines(&replies, c.json, s.me())?,
        Value::Null,
        &beside,
    )?;
    out["lines"] = Value::Bool(true);
    Ok(out)
}

/// The decision kinds `--kind` takes (protocol.ts DECISION_KINDS).
const DECISION_KINDS: &[&str] = &["intent", "taste", "irreversible", "scope", "choice"];
const ASK_USAGE: &str = "usage: channels ask-human [--holds T7,#18] [--kind taste] [--option \"A: …\" --option \"B: …\"] [--task T7] [--re N] \"the decision you need\"; for a person to act: --step --holds T7 --why \"…\" --needs-person \"…\" (--do \"…\" | --run \"…\" | --link URL) \"the step\"";

/// The values of a repeatable or comma-separated option, as one list.
fn comma_list(c: &CmdParams, k: &str) -> Vec<String> {
    let raw: Vec<&str> = match c.args.get(k) {
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).collect(),
        Some(Value::String(s)) => vec![s.as_str()],
        _ => vec![],
    };
    raw.iter()
        .flat_map(|s| s.split(','))
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect()
}

/// The values of a repeatable option, each taken whole (`--do`, `--run`, `--link`, `--option`).
fn item_list(c: &CmdParams, k: &str) -> Vec<String> {
    match c.args.get(k) {
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(Value::as_str)
            .map(|s| s.trim().to_owned())
            .collect(),
        Some(Value::String(s)) => vec![s.trim().to_owned()],
        _ => vec![],
    }
}

/// protocol.ts handoffUrl, for `--link`: https, no user name or password, up to 2048 characters.
fn https_link(x: &str) -> bool {
    let Some(rest) = x.strip_prefix("https://") else {
        return false;
    };
    x.len() <= 2048
        && !x.contains(char::is_whitespace)
        && rest
            .split('/')
            .next()
            .is_some_and(|authority| !authority.is_empty() && !authority.contains('@'))
}

/// protocol.ts wellFormedArea: one line, trimmed, up to 40 characters.
fn well_formed_area(a: &str) -> bool {
    !a.is_empty() && a.chars().count() <= 40 && a.trim() == a && !a.contains(['\r', '\n'])
}

/// `ask-human` (messaging.ts `ask-human`): escalate a decision, or a step only a person can
/// do, to the channel's people or to the Lead.
async fn ask_human(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let direct = asked_direct(c);
    if direct.is_some() {
        return Err(fail(crate::session::post::NOT_DIRECT_ASK));
    }
    let answers = match arg(c, "re") {
        None => vec![],
        Some(re) => reply_numbers(re)?,
    };
    if answers.len() > 1 {
        return Err(fail(
            "ask-human --re takes one message number: nothing was sent",
        ));
    }
    if let Some(raw) = arg(c, "close") {
        return close_ask(shared, c, raw).await;
    }
    let body = text_or_file(c, 0)?;
    if body.trim().is_empty() {
        return Err(fail(ASK_USAGE));
    }
    let handoff_link = arg(c, "handoff").map(str::to_owned);
    let mut handoff_plan: Option<HandoffPlan> = None;
    let mut stderr_notes: Vec<String> = Vec::new();
    let task = send_opts(c)?.task;
    let re = answers.first().copied();
    let is_step = c.args.get("step").and_then(Value::as_bool) == Some(true);

    // --holds: tasks (T7) and asks (#18), by comma or repeat.
    let held_raw = comma_list(c, "holds");
    let mut holds: Vec<i64> = Vec::new();
    for h in &held_raw {
        let id = match h.strip_prefix('#') {
            Some(n) => n.parse::<i64>().ok().filter(|n| *n > 0),
            None => kiwi_core::state::tasks::parse_task_id(h),
        };
        match id {
            Some(id) => holds.push(id),
            None => {
                return Err(fail(format!(
                    "--holds takes tasks and asks, like T7,#18: \"{h}\" isn't one"
                )));
            }
        }
    }
    // The names the confirmation shows: the task first, then each hold as given.
    let mut named: Vec<String> = Vec::new();
    if let Some(t) = task {
        named.push(format!("T{t}"));
    }
    for h in &held_raw {
        if !named.contains(h) {
            named.push(h.clone());
        }
    }
    let held_text = if named.is_empty() {
        String::new()
    } else {
        format!(", holding {}", named.join(", "))
    };

    let decision = match arg(c, "kind") {
        None => None,
        Some(k) if DECISION_KINDS.contains(&k) => Some(k.to_owned()),
        Some(_) => {
            return Err(fail(format!(
                "--kind is one of {}",
                DECISION_KINDS.join(", ")
            )));
        }
    };
    let area = arg(c, "area").map(|a| a.trim().to_owned());
    if let Some(a) = &area {
        if !well_formed_area(a) {
            return Err(fail(
                "--area takes the area's name, one line of up to 40 characters, like --area \"Tab strip\"",
            ));
        }
        if is_step {
            return Err(fail(
                "--area puts decisions on one area in one card; a step or a browser hand-off keeps its own card",
            ));
        }
    }

    // A step's flags only mean something with --step.
    if !is_step {
        for (flag, set) in [
            ("do", !item_list(c, "do").is_empty()),
            ("run", !item_list(c, "run").is_empty()),
            ("expect", arg(c, "expect").is_some()),
            ("link", !item_list(c, "link").is_empty()),
            ("why", arg(c, "why").is_some()),
            ("needs-person", arg(c, "needs-person").is_some()),
        ] {
            if set {
                return Err(fail(format!("--{flag} goes with --step")));
            }
        }
    }

    let ask = if is_step {
        for (flag, set) in [
            ("kind", arg(c, "kind").is_some()),
            ("option", !item_list(c, "option").is_empty()),
            ("wait", arg(c, "wait").is_some()),
        ] {
            if set {
                return Err(fail(format!(
                    "--step doesn't take --{flag}: a step has its own answers"
                )));
            }
        }
        if holds.is_empty() {
            return Err(fail(
                "a step needs --holds T7,#18: a step that holds nothing belongs in the digest, not Needs you",
            ));
        }
        let why = arg(c, "why").map(str::trim).unwrap_or("");
        if why.is_empty() {
            return Err(fail("a step needs --why: one line on what it unblocks"));
        }
        let needs_person = arg(c, "needs-person").map(str::trim).unwrap_or("");
        if needs_person.is_empty() {
            return Err(fail(
                "a step needs --needs-person: why an agent can't do it",
            ));
        }
        let instructions = item_list(c, "do");
        let commands = item_list(c, "run");
        let links = item_list(c, "link");
        if instructions
            .iter()
            .chain(commands.iter())
            .any(|i| i.is_empty())
        {
            return Err(fail(
                "--do and --run take non-empty instructions and commands",
            ));
        }
        if instructions.is_empty() && commands.is_empty() && links.is_empty() {
            return Err(fail("a step needs how: at least one --do, --run or --link"));
        }
        if links.iter().any(|l| !https_link(l)) {
            return Err(fail(
                "--link takes an https URL without a user name or password, up to 2048 characters",
            ));
        }
        let some_vec = |v: Vec<String>| (!v.is_empty()).then_some(v);
        let step = kiwi_core::wire::Step {
            why: why.to_owned(),
            needs_person: needs_person.to_owned(),
            do_: some_vec(instructions),
            run: some_vec(commands),
            expect: arg(c, "expect").map(|e| e.trim().to_owned()),
            links: some_vec(links),
        };
        crate::session::post::EscalateAsk {
            task,
            holds: Some(holds.clone()),
            step: Some(step),
            ..Default::default()
        }
    } else if let Some(link) = handoff_link.clone() {
        if !item_list(c, "option").is_empty() {
            return Err(fail(
                "--handoff has its own Done and Couldn't answers; leave out --option",
            ));
        }
        if !https_link(&link) {
            return Err(fail(
                "--handoff takes an https link without a user name or password, up to 2048 characters",
            ));
        }
        let host = link_host(&link);
        let vendor = arg(c, "vendor").map_or_else(|| host.clone(), str::to_owned);
        if vendor.to_lowercase().contains("steel")
            || host == "steel.dev"
            || host.ends_with(".steel.dev")
        {
            stderr_notes.push(
                "channels: steel live links are not authenticated; anyone with the link can use the tab".to_owned(),
            );
        }
        let expires_text = arg(c, "expires").map(str::to_owned);
        let seconds = match &expires_text {
            Some(e) => kiwi_core::duration::parse_duration(e).map_err(fail)?,
            None => 600,
        };
        if !(1..=3600).contains(&seconds) {
            return Err(fail("--expires must be between 1s and 60m"));
        }
        let expires_at = now_ms() + seconds * 1000;
        let wait = match arg(c, "wait") {
            Some(w) => Some((
                w.to_owned(),
                kiwi_core::duration::parse_duration(w).map_err(fail)?,
            )),
            None => None,
        };
        handoff_plan = Some(HandoffPlan {
            expires_text: expires_text.unwrap_or_else(|| "10m".to_owned()),
            expires_at,
            wait,
        });
        crate::session::post::EscalateAsk {
            handoff: Some(json!({
                "url": link,
                "vendor": vendor.chars().take(40).collect::<String>(),
                "expiresAt": expires_at,
            })),
            task,
            holds: (!holds.is_empty()).then_some(holds.clone()),
            decision: decision.clone(),
            ..Default::default()
        }
    } else {
        for (flag, set) in [
            ("vendor", arg(c, "vendor").is_some()),
            ("expires", arg(c, "expires").is_some()),
            ("wait", arg(c, "wait").is_some()),
        ] {
            if set {
                return Err(fail(format!("--{flag} goes with --handoff URL")));
            }
        }
        let choices = item_list(c, "option");
        let folded: Vec<String> = choices.iter().map(|x| x.trim().to_lowercase()).collect();
        let bad_choices = choices.len() < 2
            || choices.len() > 6
            || choices.iter().any(|x| {
                x.trim().is_empty() || x.chars().count() > 200 || x.contains(['\r', '\n'])
            })
            || folded
                .iter()
                .enumerate()
                .any(|(i, x)| folded[..i].contains(x));
        if !choices.is_empty() && bad_choices {
            return Err(fail(
                "--option takes 2 to 6 different answers, one line of up to 200 characters each",
            ));
        }
        crate::session::post::EscalateAsk {
            choices: (!choices.is_empty()).then_some(choices),
            task,
            holds: (!holds.is_empty()).then_some(holds.clone()),
            decision: decision.clone(),
            area: area.clone(),
            ..Default::default()
        }
    };
    let ask = crate::session::post::EscalateAsk { direct, ..ask };
    let choice_count = ask.choices.as_ref().map(Vec::len);

    let seat: SeatSession = {
        let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
            .await
            .map_err(fail)?;
        shared
            .session(&alias, &agent)
            .ok_or_else(|| fail("no seat for this channel on this daemon"))?
    };
    let mut s = seat.lock().await;
    s.look_again();
    let also_flag = c.args.get("also").and_then(Value::as_bool) == Some(true);
    let mut ids: Vec<i64> = Vec::new();
    for id in task.into_iter().chain(holds.iter().copied()) {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    if !ids.is_empty()
        && !also_flag
        && area.is_none()
        && !is_step
        && decision.as_deref() != Some("irreversible")
        && handoff_link.is_none()
    {
        let view = s
            .state(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?;
        let open = kiwi_core::state::asks::open_asks_on_work(&view.state, &ids)
            .into_iter()
            .find(|a| Some(a.seq) != re);
        if let Some(open) = open {
            let line = format!(
                "already open on {}: #{} {}",
                on_work_names(&view.state, &ids, open),
                open.seq,
                asked_line(&view.state, open, s.me())
            );
            return Ok(json!({
                "text": line,
                "stderr": format!(
                    "channels: one open decision per task: if it's the same question, wait for #{}'s answer; if it's another one on the same work, send it again with --also and it joins #{}'s card in Needs you",
                    open.seq, open.seq
                ),
                "exit": 1,
            }));
        }
    }
    let head = match &handoff_plan {
        Some(plan) if plan.wait.is_some() => {
            s.state(&shared.store, now_ms())
                .await
                .map_err(|e| fail(e.text()))?
                .state
                .head
        }
        _ => 0,
    };
    let esc = s
        .escalate(&shared.store, &body, re, ask)
        .await
        .map_err(|e| fail(e.text()))?;
    let seq = esc.seq;
    let pass_on = esc.tell.as_ref().map_or(String::new(), |tell| {
        format!("\ntell @{tell} yourself, the answer comes to you: this question went out as a direct message, outside your thread with {tell}")
    });
    if let Some(plan) = handoff_plan {
        let text = format!(
            "escalated #{seq} to {} with a browser link that opens for {}; wait for their answer before acting on it (if it comes some other way, close it: kiwi ask-human --close {seq} \"why\"){pass_on}",
            esc.to.join(" and "),
            plan.expires_text
        );
        let data = json!({ "seq": seq, "to": esc.to, "also": esc.also });
        let Some((wait_text, wait_secs)) = plan.wait else {
            return Ok(json!({ "text": text, "data": data, "stderr": stderr_notes.join("\n") }));
        };
        let deadline = plan.expires_at.min(now_ms() + wait_secs * 1000);
        let mut from = head;
        let mut heard: Vec<kiwi_core::wire::Message> = Vec::new();
        let mut outcome = "";
        let unheard = |why: &str| {
            let said: Vec<String> = stderr_notes
                .iter()
                .cloned()
                .chain([wait_failed(seq, why)])
                .collect();
            json!({ "text": text, "data": data, "stderr": said.join("\n"), "exit": 1 })
        };
        while now_ms() < deadline {
            let left = ((deadline - now_ms()) as u64).div_ceil(1000).max(1);
            let heard_now = s
                .await_replies(
                    &shared.store,
                    seq,
                    from,
                    std::time::Duration::from_secs(left),
                )
                .await;
            let replies = match heard_now {
                Ok(replies) => replies,
                Err(e) => return Ok(unheard(&e.text())),
            };
            if replies.is_empty() {
                let rest = deadline - now_ms();
                if rest > 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(rest as u64)).await;
                }
                break;
            }
            from = replies.iter().map(|r| r.seq).fold(from, i64::max);
            let view = match s.state(&shared.store, now_ms()).await {
                Ok(view) => view,
                Err(e) => return Ok(unheard(&e.text())),
            };
            let finished = replies.iter().find(|r| {
                view.state
                    .members
                    .get(&r.from)
                    .is_some_and(kiwi_core::state::people::is_person)
                    && (r.body.starts_with(HANDOFF_DONE) || r.body.starts_with(HANDOFF_FAILED))
            });
            heard.extend(replies.iter().cloned());
            if let Some(f) = finished {
                outcome = if f.body.starts_with(HANDOFF_DONE) {
                    "done"
                } else {
                    "failed"
                };
                break;
            }
        }
        if outcome.is_empty() {
            outcome = if now_ms() >= plan.expires_at {
                "expired"
            } else {
                "waiting"
            };
        }
        let me = s.me().to_string();
        let mut text = text;
        for r in &heard {
            text = format!(
                "{text}\n{}",
                kiwi_core::format::format_message(r, None, None, Some(&me))
            );
        }
        let (code, msg) = match outcome {
            "done" => {
                return Ok(
                    json!({ "text": text, "data": data, "stderr": stderr_notes.join("\n") }),
                );
            }
            "waiting" => (
                2,
                format!(
                    "no answer to the handoff #{seq} within {wait_text}; the link is still open, so replies will still arrive when you listen"
                ),
            ),
            "failed" => (4, format!("the person couldn't finish the handoff #{seq}")),
            _ => (
                4,
                format!("no answer to the handoff #{seq} before it expired"),
            ),
        };
        return Ok(json!({ "text": text, "stderr": format!("channels: {msg}"), "exit": code }));
    }
    let also = kiwi_core::format::also_answers(&esc.also);
    let hint = format!(
        "wait for their answer before acting on it (if it comes some other way, close it: kiwi ask-human --close {seq} \"why\")"
    );
    if let Some(lead) = esc.lead {
        let (carries, next) = if is_step {
            (", with a step".to_owned(), "passes it to a person")
        } else {
            (
                choice_count.map_or(String::new(), |n| format!(", with {n} options")),
                "decides it or asks a person",
            )
        };
        let mut text = format!(
            "sent #{seq} to {lead}, the Lead{carries}{held_text}: your personality doesn't ask people, so the Lead {next}; {}{pass_on}",
            hint.replacen("their answer", "the answer", 1)
        );
        let view = s
            .state(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?;
        let decided = decided_lines(&view.state, &view.messages, s.me(), &ids);
        if !decided.is_empty() {
            text = format!("{text}\n{}", decided.join("\n"));
        }
        return done(text, json!({ "seq": seq }));
    }
    let to = esc.to.join(" and ");
    let mut text = if is_step {
        format!("escalated #{seq} to {to} with a step{held_text}{also}; {hint}{pass_on}")
    } else {
        let with = choice_count.map_or(String::new(), |n| format!(" with {n} options"));
        format!("escalated #{seq} to {to}{with}{held_text}{also}; {hint}{pass_on}")
    };
    if !ids.is_empty() {
        let view = s
            .state(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?;
        let lines = same_work_lines(&view.state, &view.messages, s.me(), &esc.to, &ids, seq);
        if !lines.is_empty() {
            text = format!("{text}\n{}", lines.join("\n"));
        }
    }
    let data = json!({ "seq": seq, "to": esc.to, "also": esc.also });
    if named.is_empty() {
        return Ok(json!({
            "text": text,
            "data": data,
            "stderr": "kiwi: this holds nothing up, so it goes to the person's digest, not Needs you; name the task or message it holds with --holds T7,#18",
        }));
    }
    done(text, data)
}

const HANDOFF_DONE: &str = "handoff: done";
const HANDOFF_FAILED: &str = "handoff: failed";

struct HandoffPlan {
    expires_text: String,
    expires_at: i64,
    wait: Option<(String, i64)>,
}

fn link_host(link: &str) -> String {
    let rest = link.split_once("://").map_or(link, |(_, r)| r);
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    host.split(':').next().unwrap_or("").to_lowercase()
}

fn first_line(text: &str) -> &str {
    text.lines().next().unwrap_or("")
}

fn on_work_names(
    state: &kiwi_core::state::ChannelState,
    ids: &[i64],
    m: &kiwi_core::wire::Message,
) -> String {
    ids.iter()
        .filter(|id| m.task == Some(**id) || m.holds.iter().flatten().any(|h| h == *id))
        .map(|id| {
            if state.tasks.contains_key(id) {
                kiwi_core::state::tasks::task_id(*id)
            } else {
                format!("#{id}")
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn asked_line(
    state: &kiwi_core::state::ChannelState,
    a: &kiwi_core::wire::Message,
    me: &str,
) -> String {
    let to = a.to.as_deref().unwrap_or(&[]).join(", ");
    let said = format!("{} → {to}: {}", a.from, first_line(&a.body));
    unless_outside(state, &[a], me, said)
}

fn decided_lines(
    state: &kiwi_core::state::ChannelState,
    messages: &[kiwi_core::wire::Message],
    me: &str,
    ids: &[i64],
) -> Vec<String> {
    kiwi_core::state::asks::decided_on_work(state, messages, ids, 3)
        .into_iter()
        .map(|d| {
            let ask = as_kept(d.ask.clone(), state);
            let answer = as_kept(d.answer.clone(), state);
            let said = format!(
                "{}: {} → {}: {}",
                ask.from,
                first_line(&ask.body),
                answer.from,
                first_line(&answer.body)
            );
            format!(
                "decided before on this work: #{} {}",
                ask.seq,
                unless_outside(state, &[&ask, &answer], me, said)
            )
        })
        .collect()
}

/// messaging.ts sameWork: what was decided before on this work, then the other open asks to the
/// same people on it, each with the line that closes a duplicate.
fn same_work_lines(
    state: &kiwi_core::state::ChannelState,
    messages: &[kiwi_core::wire::Message],
    me: &str,
    to: &[String],
    ids: &[i64],
    seq: i64,
) -> Vec<String> {
    let mut lines = decided_lines(state, messages, me, ids);
    for a in kiwi_core::state::asks::asks_on_same_work(state, me, to, ids)
        .into_iter()
        .filter(|a| a.seq != seq)
    {
        lines.push(format!(
            "also open on {}: #{} {}",
            on_work_names(state, ids, a),
            a.seq,
            asked_line(state, a, me)
        ));
        lines.push(format!(
            "  if it's the same decision, close yours: kiwi ask-human --close {seq} \"same as #{}\"",
            a.seq
        ));
    }
    lines
}

async fn reply(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    refuse_unported(c)?;
    let seq: i64 = pos(c, 0)
        .map(|s| s.trim_start_matches('#'))
        .and_then(|s| s.parse().ok())
        .filter(|n| *n != 0)
        .ok_or_else(|| fail("usage: channels reply N \"text\""))?;
    let body = text_or_file(c, 1)?;
    if body.trim().is_empty() {
        return Err(fail("empty reply"));
    }
    let kind = arg(c, "kind").unwrap_or("msg").to_owned();
    let mut extra = SendOptions::default();
    let (imgs, files) = load_attachments(c)?;
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    s.may_reply(&shared.store, seq, &kind)
        .await
        .map_err(|e| fail(e.text()))?;
    (extra.imgs, extra.files) = store_attachments(&mut s, imgs, files).await?;
    // A reply in a thread with a shared doc goes into that doc too (messaging.ts replyPlaced).
    let view = s
        .state(&shared.store, now_ms())
        .await
        .map_err(|e| fail(e.text()))?;
    let state = view.state;
    let answers = kind == "msg" && {
        let me = s.me().to_string();
        let about = s.message(seq, &view.messages, &state).await.ok().flatten();
        about.is_none_or(|m| {
            let to = if m.from == me {
                m.to
            } else {
                Some(vec![m.from])
            };
            crate::said::for_people(&state, to.as_deref(), &body)
        })
    };
    let id = crate::session::send::uuid();
    extra.id = Some(id.clone());
    let placed: Placed = s
        .reply_to(&shared.store, seq, &body, &kind, extra, true)
        .await
        .map_err(|e| fail(e.text()))?;
    if answers && placed.general {
        let _ = shared
            .store
            .said_posted(&alias, &agent, placed.seq, &id, &body);
    }
    let mut text = format!("sent #{}", placed.seq);
    if let Some(words) = placed.line.as_ref().and_then(LineEnd::notice) {
        text.push_str(&format!(", {words}"));
    }
    if let Some((answer, by)) = &placed.under {
        text.push_str(&format!(
            "\n{by} answered #{seq} first (#{answer}): yours went under that answer"
        ));
    }
    if placed.general {
        let me = s.me().to_string();
        if let Some(n) = kiwi_core::state::places::long_for_general(&state, &me, &body) {
            text.push_str(&format!("\n{n}"));
        }
    }
    let beside = beside_answers(
        placed.seq,
        placed.read_by,
        placed.line.as_ref().filter(|_| c.json),
    );
    done_beside(text, json!({ "seq": placed.seq }), &beside)
}

fn to_sql(c: &Cell) -> rusqlite::types::Value {
    use rusqlite::types::Value as V;
    match c {
        Cell::Null => V::Null,
        Cell::Int(n) => V::Integer(*n),
        Cell::Text(t) => V::Text(t.clone()),
    }
}

fn from_sql(v: rusqlite::types::ValueRef<'_>) -> Value {
    use rusqlite::types::ValueRef as R;
    match v {
        R::Null | R::Blob(_) => Value::Null,
        R::Integer(n) => json!(n),
        R::Real(f) => json!(f),
        R::Text(t) => json!(String::from_utf8_lossy(t)),
    }
}

/// `msg query 'SQL'` (or `--schema`): one read-only statement over the channel's tables, in an
/// in-memory SQLite the daemon already links. It stops after QUERY_MS, and prints at most
/// MAX_ROWS rows (the TypeScript runs it in a worker process; here it is a thread with a
/// progress deadline).
async fn query(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if c.args.get("schema").and_then(Value::as_bool) == Some(true) {
        return done(schema_text().trim_end().to_string(), json!(null));
    }
    let input = text_or_file(c, 0)?;
    let sql = match read_only_sql(&input) {
        Checked::Usage => return Err(fail(QUERY_USAGE)),
        Checked::Refused(m) => return Err(fail(m.trim_end())),
        Checked::Sql(s) => s,
    };
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let (tables, unplaced): (Tables, usize) = {
        let mut s = seat.lock().await;
        s.look_again();
        let view = s
            .view_to_show(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?;
        let state = &view.state;
        let kept: Vec<_> = view
            .messages
            .into_iter()
            .map(|m| as_kept(m, state))
            .collect();
        let older = s.saved_places();
        let outside = Outside::of(state, AskLookup::over(state, &older), Some(s.me()));
        let unplaced = kept
            .iter()
            .filter(|m| !ignored(state.trust.get(&m.seq).copied()) && outside.unsure(m));
        let unplaced = unplaced.count();
        (query_tables(state, &kept, s.me(), &outside), unplaced)
    };
    let mut out = tokio::task::spawn_blocking(move || run_query(&sql, &tables))
        .await
        .map_err(|e| fail(e.to_string()))??;
    if let Some(note) = left_out(unplaced) {
        out["stderr"] = json!(format!("query: {note}"));
    }
    Ok(out)
}

fn beside(out: &mut Value, note: &str) {
    out["stderr"] = json!(match out.get("stderr").and_then(Value::as_str) {
        Some(said) => format!("{said}\n{note}"),
        None => note.to_owned(),
    });
}

pub fn run_query(sql: &str, tables: &Tables) -> Out {
    let stopped = || {
        fail(format!(
            "query: stopped after {} s; narrow it (a join of big tables, or a huge value)",
            QUERY_MS / 1000
        ))
    };
    let db = rusqlite::Connection::open_in_memory().map_err(|e| fail(format!("query: {e}")))?;
    for (name, t) in tables {
        db.execute_batch(&format!("create table {name} ({})", t.columns.join(", ")))
            .map_err(|e| fail(format!("query: {e}")))?;
        let mut ins = db
            .prepare(&format!(
                "insert into {name} values ({})",
                vec!["?"; t.columns.len()].join(", ")
            ))
            .map_err(|e| fail(format!("query: {e}")))?;
        for row in &t.rows {
            ins.execute(rusqlite::params_from_iter(row.iter().map(to_sql)))
                .map_err(|e| fail(format!("query: {e}")))?;
        }
    }
    db.execute_batch("pragma query_only = on")
        .map_err(|e| fail(format!("query: {e}")))?;
    let started = std::time::Instant::now();
    let limit = std::time::Duration::from_millis(QUERY_MS);
    // A watchdog interrupts the query once its time is up, unless the query has already finished.
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    let interrupt = db.get_interrupt_handle();
    std::thread::spawn(move || {
        if done_rx.recv_timeout(limit).is_err() {
            interrupt.interrupt();
        }
    });
    let run = || -> Result<(Vec<Value>, bool), rusqlite::Error> {
        let mut stmt = db.prepare(sql)?;
        let names: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
        let mut seen: std::collections::HashMap<String, usize> = Default::default();
        let keys: Vec<String> = names
            .iter()
            .map(|n| {
                let k = seen.entry(n.clone()).or_insert(0);
                *k += 1;
                if *k == 1 {
                    n.clone()
                } else {
                    format!("{n}_{k}")
                }
            })
            .collect();
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            if out.len() == MAX_ROWS {
                return Ok((out, true));
            }
            let mut obj = serde_json::Map::new();
            for (i, k) in keys.iter().enumerate() {
                obj.insert(k.clone(), from_sql(row.get_ref(i)?));
            }
            out.push(Value::Object(obj));
        }
        Ok((out, false))
    };
    let result = run();
    let _ = done_tx.send(());
    match result {
        Ok((rows, cut)) => {
            let mut lines: Vec<String> = rows.iter().map(Value::to_string).collect();
            if cut {
                lines.push(format!(
                    "query: output cut at {MAX_ROWS} rows; narrow the query"
                ));
            }
            done(lines.join("\n"), Value::Array(rows))
        }
        Err(_) if started.elapsed() > limit => Err(stopped()),
        Err(e) => Err(fail(format!("query: {}", sqlite_message(&e)))),
    }
}

/// SQLite's own message for an error (`no such column: nope`), without rusqlite's statement
/// context, which the TypeScript CLI never printed.
fn sqlite_message(e: &rusqlite::Error) -> String {
    match e {
        rusqlite::Error::SqliteFailure(_, Some(m)) => m.clone(),
        rusqlite::Error::SqlInputError { msg, .. } => msg.clone(),
        other => other.to_string(),
    }
}

/// The bare `channels` dashboard: the channel's status, the seats here and their presence, and
/// what is unread (channel.ts status, through formatStatus / statusJson).
async fn dashboard(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    seat.lock()
        .await
        .newest_members(&shared.store)
        .await
        .map_err(|e| fail(e.text()))?;
    let online = crate::presence::online(shared, &alias, &agent).await?;
    let now = now_ms();
    let (view, (unread, more), room, me) = {
        let mut s = seat.lock().await;
        s.look_again();
        let view = s
            .view_to_show(&shared.store, now)
            .await
            .map_err(|e| fail(e.text()))?;
        let unread = s
            .unread_count(&shared.store, now)
            .await
            .map_err(|e| fail(e.text()))?;
        (view, unread, s.access.room.clone(), s.me().to_string())
    };
    let check = kiwi_proto::message::review_check_of(&room);
    let snap = Snapshot {
        alias: &alias,
        check: &check,
        me: &me,
        state: &view.state,
        online: &online,
        local_seat_notes: None,
        unread: unread as i64,
        now,
        all: c.args.get("all").and_then(Value::as_bool) == Some(true),
    };
    if c.json {
        let mut data = status_json(&alias, &me, &view.state, &online, unread as i64, now);
        if more && let Some(data) = data.as_object_mut() {
            data.insert("unreadAtLeast".into(), json!(true));
        }
        return done(data.to_string(), data);
    }
    let mut text = format_status(&snap);
    if more {
        text.push_str(&format!(
            "\nat least {unread} unread: older messages are not on this computer yet"
        ));
    }
    if view.state.lead.as_deref() == Some(me.as_str()) {
        let spawned = crate::cmds::spawn::spawned_here(&shared.home, &alias);
        let finished = finished_agents(&view.state, &spawned);
        if !finished.is_empty() {
            text.push_str("\n\nfinished and still running (end each with kiwi end NAME \"why\"):");
            for (name, tasks) in finished {
                let ids: Vec<String> = tasks
                    .iter()
                    .map(|t| kiwi_core::state::tasks::task_id(*t))
                    .collect();
                text.push_str(&format!("\n  @{name}: {} done", ids.join(", ")));
            }
        }
    }
    if crate::pairing::list_split(&shared.home) {
        text.push_str(&format!("\n\n{}", kiwi_core::doctor::LIST_SPLIT));
    }
    done(text, json!(null))
}

/// finished.ts finishedAgents: agents spawned here whose every task is done (or dropped).
fn finished_agents(
    state: &kiwi_core::state::types::ChannelState,
    spawned: &[String],
) -> Vec<(String, Vec<i64>)> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for name in spawned {
        if !seen.insert(name.clone()) {
            continue;
        }
        let Some(m) = state.members.get(name) else {
            continue;
        };
        if !m.active || m.owner || m.kind == Some(kiwi_core::state::types::MemberKind::Human) {
            continue;
        }
        let owned: Vec<_> = state
            .tasks
            .values()
            .filter(|t| t.owner.as_deref() == Some(name.as_str()))
            .collect();
        let open = owned.iter().any(|t| {
            t.state != kiwi_core::wire::TaskState::Done
                && t.cancelled != Some(true)
                && t.archived != Some(true)
        });
        if owned.is_empty() || open {
            continue;
        }
        let mut ids: Vec<i64> = owned.iter().map(|t| t.id).collect();
        ids.sort();
        out.push((name.clone(), ids));
    }
    out
}

const LOG_MESSAGES: usize = 30;

fn first_words(
    edits_unknown: bool,
    state: &ChannelState,
    shown: &[kiwi_core::wire::Message],
) -> Option<String> {
    let doubtful: Vec<i64> = shown
        .iter()
        .filter(|m| edits_unknown && m.kind != "event")
        .map(|m| m.seq)
        .filter(|seq| {
            !state.trust.contains_key(seq)
                && !state.edits.contains_key(seq)
                && !state.deleted.contains_key(seq)
        })
        .collect();
    let last = doubtful.last()?;
    Some(match doubtful.len() {
        1 => format!(
            "#{last} is shown as first written: whether it was edited since isn't known here"
        ),
        n => format!(
            "{n} of these messages, up to #{last}, are shown as first written: whether they were edited since isn't known here"
        ),
    })
}

/// `log`: the last messages here, oldest first, as they read (messageCommands.log). `-n N`
/// (30 by default), `--task T`, `--room NAME`, `--json`. What the local log
/// no longer holds is read from the relay.
async fn log(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let count = super::count(c, "count").unwrap_or(LOG_MESSAGES);
    let task = match arg(c, "task") {
        None => None,
        Some(t) => Some(
            t.trim_start_matches(['T', 't'])
                .parse::<i64>()
                .map_err(|_| fail(format!("\"{t}\" isn't a task id (like T12)")))?,
        ),
    };
    let room = arg(c, "room").map(str::to_owned);
    let all = c.args.get("all").and_then(Value::as_bool) == Some(true);
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let view = s
        .view_to_show(&shared.store, now_ms())
        .await
        .map_err(|e| fail(e.text()))?;
    let me = s.me().to_string();
    let state = &view.state;
    let room = match room.as_deref() {
        Some(r) => Some(crate::session::post::room_id(state, Some(r)).map_err(fail)?),
        None => None,
    };
    let older = s.saved_places();
    let outside = Outside::of(state, AskLookup::over(state, &older), Some(&me));
    if let Some(id) = room.as_deref().filter(|id| outside.hides_room(id)) {
        return Err(fail(s.not_here(state, &format!("#{id}")).await));
    }
    if let Some(t) = task
        && !state.tasks.contains_key(&t)
    {
        return Err(fail(format!("no task T{t}")));
    }
    // Below the compaction only with --all, a task or a room (TS log).
    let since = if all || task.is_some() || room.is_some() {
        0
    } else {
        state.compact.as_ref().map_or(0, |c| c.through)
    };
    let mut out = json!({});
    if since > 0 {
        let note = format!(
            "(history compacted through #{since}: kiwi compact shows the summary, kiwi log --all everything)"
        );
        if c.json {
            out["stderr"] = Value::String(note);
        } else {
            out["text"] = Value::String(note);
        }
    }
    let in_task = |m: &kiwi_core::wire::Message| {
        task.is_none_or(|t| {
            m.task == Some(t)
                || m.seq == t
                || matches!(state.place_of.get(&m.seq), Some(kiwi_core::state::Place::Task { task }) if *task == t)
                || m.ev
                    .as_ref()
                    .and_then(|e| e.get("task"))
                    .and_then(Value::as_i64)
                    == Some(t)
        })
    };
    let fits = |m: &kiwi_core::wire::Message| {
        m.seq > since
            && (all || !is_quiet(m))
            && !ignored(state.trust.get(&m.seq).copied())
            && room.as_deref().is_none_or(|r| {
                m.kind != "event"
                    && state
                        .room_of
                        .get(&m.seq)
                        .or(m.room.as_ref())
                        .map_or(kiwi_core::wire::GENERAL_ROOM, String::as_str)
                        == r
            })
    };
    let visible = |m: &kiwi_core::wire::Message| fits(m) && !outside.hides(m) && in_task(m);
    let aged = task.filter(|t| kiwi_core::request::thread_forgotten(state, *t));
    let (wanted, floor) = aged.map_or((count, since), |t| (usize::MAX, t - 1));
    let read = s
        .earlier(view.messages, state, wanted, floor, &visible)
        .await;
    match read.stopped {
        Some(e @ crate::session::relay_api::Refusal::Unreachable(_)) => {
            beside(
                &mut out,
                &format!("channels: older messages are missing here: {}", e.text()),
            );
        }
        Some(e) => return Err(fail(e.text())),
        None => {}
    }
    let thread = aged.map(|t| kiwi_core::request::in_thread(state, t, &read.messages));
    let (hidden, shown): (Vec<_>, Vec<_>) = read
        .messages
        .iter()
        .filter(|m| {
            fits(m)
                && match &thread {
                    Some(thread) => thread.contains(&m.seq),
                    None => in_task(m),
                }
        })
        .partition(|m| outside.hides(m));
    let shown: Vec<kiwi_core::wire::Message> = shown
        .into_iter()
        .map(|m| as_kept(m.clone(), state))
        .collect();
    let start = shown.len().saturating_sub(count);
    let last = &shown[start..];
    let from = match last.first() {
        Some(m) if last.len() == count => m.seq,
        None if count == 0 => i64::MAX,
        _ => 0,
    };
    let unplaced = hidden.iter().filter(|m| m.seq > from && outside.unsure(m));
    if let Some(note) = left_out(unplaced.count()) {
        beside(&mut out, &format!("channels: {note}"));
    }
    let known = s
        .edits_for(last.iter().map(|m| m.seq), read.messages, state)
        .await;
    let edits = edits_among(state, &known);
    let state = &ChannelState {
        edits,
        ..view.state
    };
    if let Some(note) = first_words(s.edits_unknown(), state, last) {
        beside(&mut out, &format!("channels: {note}"));
    }
    let text = last
        .iter()
        .map(|m| {
            kiwi_core::format::format_message(
                m,
                state.trust.get(&m.seq).copied(),
                Some(state),
                Some(&me),
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    if c.json {
        // JSON Lines: one message per line, each with its holds (#2545); the compaction note
        // stays on stderr.
        let lines: Vec<String> = last
            .iter()
            .map(|m| serde_json::to_string(m).map_err(|e| fail(e.to_string())))
            .collect::<Result<_, _>>()?;
        out["text"] = Value::String(lines.join("\n"));
        out["lines"] = Value::Bool(true);
        return Ok(out);
    }
    let note = out
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let text = match (note.is_empty(), text.is_empty()) {
        (false, false) => format!("{note}\n{text}"),
        (false, true) => note,
        _ => text,
    };
    out["text"] = Value::String(text);
    out["data"] = serde_json::to_value(last).map_err(|e| fail(e.to_string()))?;
    Ok(out)
}

/// `listen --now`: every unread message and line in a shared doc, rendered as
/// delivered, then marked read. Only the non-waiting form is ported; `listen` alone, `--once` and `--timeout` stream or wait, and
/// need the daemon's stream frames first.
async fn listen(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let now_only = c.args.get("now").and_then(Value::as_bool) == Some(true);
    if !now_only {
        return Err(fail(
            "listen without --now isn't in the Rust daemon yet (it streams); use listen --now",
        ));
    }
    let set = |k: &str| {
        c.args
            .get(k)
            .is_some_and(|v| !v.is_null() && v != &Value::Bool(false))
    };
    if set("once") || set("timeout") {
        return Err(fail("--now doesn't wait: leave out --once and --timeout"));
    }
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let now = now_ms();
    let delivery = kiwi_core::agent_state::Delivery {
        for_me: c.args.get("for-me").and_then(Value::as_bool) == Some(true),
        all: c.args.get("all").and_then(Value::as_bool) == Some(true),
        chat: c.args.get("chat").and_then(Value::as_bool) == Some(true),
        room: arg(c, "room").map(str::to_owned),
        thread: super::talk_stream::thread_arg(c)?,
        ..Default::default()
    };
    let u = s
        .unread(&shared.store, now, &delivery)
        .await
        .map_err(|e| fail(e.text()))?;
    let me = s.me().to_string();
    let to = kiwi_core::request::Reader {
        state: &u.state,
        me: &me,
        now,
        mc: "channels",
    };
    let mut lines: Vec<String> = u
        .gone
        .map(gone_note)
        .into_iter()
        .chain(s.direct_waits(u.direct).map(str::to_owned))
        .chain(
            u.messages
                .iter()
                .map(|m| kiwi_core::request::handed_message(m, &u.linked, &to, None)),
        )
        .collect();
    let mut data = serde_json::to_value(&u.messages).map_err(|e| fail(e.to_string()))?;
    // A browser handoff's link is the person's alone: it stays out of every printed view.
    if let Some(list) = data.as_array_mut() {
        for m in list {
            if let Some(h) = m.get_mut("handoff").and_then(Value::as_object_mut) {
                h.remove("url");
            }
        }
    }
    let seqs: Vec<i64> = u.messages.iter().map(|m| m.seq).collect();
    crate::session::resolve::note_heard(
        &shared.home,
        crate::session::resolve::session_in(&c.env).as_deref(),
        &alias,
        &agent,
        &seqs,
    );
    s.commit(&shared.store, &u, None).await;
    let mc = crate::session::resolve::mc_for(&shared.home, &c.env, &c.cwd, &alias, &agent);
    let wakes = crate::doc_wakes::DocWakes::new(&shared.home, &alias, &agent);
    let docs = if c.json { vec![] } else { wakes.pending() };
    lines.extend(
        docs.iter()
            .map(|w| kiwi_core::hook_text::docs::doc_wake_line(w, &mc)),
    );
    let blocks: Vec<String> = docs.into_iter().map(|w| w.block).collect();
    let _ = wakes.tell(&blocks);
    if lines.is_empty() {
        return Ok(json!({
            "text": "",
            "data": data,
            "stderr": match u.open {
                true => STILL_FETCHING.to_owned(),
                false => crate::session::resolve::nothing_unread(shared, &mc, &alias, &agent),
            },
        }));
    }
    let gone = u.gone.filter(|_| c.json).map(gone_note);
    let open = u.open.then(|| STILL_FETCHING.to_owned());
    let said: Vec<String> = gone.into_iter().chain(open).collect();
    if said.is_empty() {
        return done(lines.join("\n"), data);
    }
    Ok(json!({ "text": lines.join("\n"), "data": data, "stderr": said.join("\n") }))
}

/// `ask-human --close N "why"` (messaging.ts): close your own open ask once its answer came
/// some other way, so it leaves Needs you.
async fn close_ask(shared: &Arc<Shared>, c: &CmdParams, raw: &str) -> Out {
    let ask: i64 = raw
        .trim_start_matches('#')
        .parse()
        .ok()
        .filter(|n| *n > 0)
        .ok_or_else(|| {
            fail("usage: kiwi ask-human --close N \"why\": closes your ask #N once you have its answer some other way")
        })?;
    let why = text_or_file(c, 0)?.trim().to_owned();
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let view = s
        .state(&shared.store, now_ms())
        .await
        .map_err(|e| fail(e.text()))?;
    let Some(open) = view.state.open_asks.iter().find(|a| a.seq == ask) else {
        return Err(fail(format!(
            "#{ask} isn't an open ask: it's answered, closed, or not a question"
        )));
    };
    if open.from != s.me() {
        return Err(fail(format!(
            "#{ask} is {}'s ask: only who asked closes it (answer it with kiwi reply {ask} \"…\")",
            open.from
        )));
    }
    s.close_ask(
        &shared.store,
        ask,
        (!why.is_empty()).then_some(why.as_str()),
    )
    .await
    .map_err(|e| fail(e.text()))?;
    let tail = if why.is_empty() {
        String::new()
    } else {
        format!(": {why}")
    };
    done(
        format!("closed #{ask}{tail}; it leaves Needs you"),
        json!({ "ask": ask }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use kiwi_core::wire::Message;

    #[test]
    fn a_line_the_doc_did_not_confirm_is_told_beside_the_answers() {
        let lost = LineEnd::Unconfirmed("the channel's socket closed".into());
        let told = "channels: sent #7, but the shared doc didn't confirm its line: the channel's socket closed";
        assert_eq!(beside_answers(7, None, Some(&lost)), [told]);
        assert_eq!(
            beside_answers(7, Some("read by both"), Some(&lost)),
            ["read by both", told]
        );
        for quiet in [None, Some(LineEnd::Written), Some(LineEnd::Deleted)] {
            assert!(beside_answers(7, None, quiet.as_ref()).is_empty());
        }
    }

    #[test]
    fn a_wait_that_failed_says_first_that_the_message_went_out() {
        let lost = LineEnd::Unconfirmed("it took over 15 s".into());
        for (line, first) in [
            (None, "channels: sent #7"),
            (Some(LineEnd::Written), "channels: sent #7"),
            (
                Some(lost),
                "channels: sent #7, but the shared doc didn't confirm its line: it took over 15 s",
            ),
        ] {
            let out = sent_but_unheard(7, Some("read by both"), line.as_ref(), "no relay");
            let said: Vec<&str> = out["stderr"].as_str().unwrap().lines().collect();
            assert_eq!(said[..2], [first, "read by both"]);
            assert!(said[2].contains("failed: no relay; don't send it again"));
            assert_eq!(
                (&out["text"], &out["lines"], &out["exit"]),
                (&json!(""), &json!(true), &json!(1))
            );
            assert_eq!(out.get("data"), None);
        }
    }

    #[test]
    fn the_note_about_first_words_counts_only_lines_shown_so() {
        let mut state = ChannelState::default();
        let edit = json!({ "body": "new", "at": 1, "seq": 900 });
        state.edits.insert(5, serde_json::from_value(edit).unwrap());
        state.deleted.insert(7, 1);
        state.trust.insert(800, kiwi_core::wire::Trust::Verified);
        let said = |seq: i64| -> Message {
            serde_json::from_value(json!({ "v": 1, "id": "a", "from": "jon", "kind": "msg",
                "body": "first", "ts": 0, "seq": seq, "sigOk": true }))
            .unwrap()
        };
        let note = |seqs: &[i64]| {
            let shown: Vec<Message> = seqs.iter().map(|seq| said(*seq)).collect();
            first_words(true, &state, &shown)
        };
        assert_eq!(note(&[5, 7, 800]), None);
        assert!(note(&[3, 5, 7, 800]).unwrap().starts_with("#3 is shown"));
        let two = note(&[3, 4, 5, 7, 800]).unwrap();
        assert!(two.starts_with("2 of these messages, up to #4, are shown"));
        assert_eq!(first_words(false, &state, &[said(3)]), None);
    }

    #[test]
    fn several_answers_are_one_json_object_per_line() {
        let answers = [(5, "yes,\nhere"), (6, "and here")].map(|(seq, body)| {
            serde_json::from_value::<Message>(json!({ "v": 1, "id": "a", "from": "jon",
                "kind": "msg", "body": body, "re": [4], "ts": 0, "seq": seq, "sigOk": true }))
            .unwrap()
        });
        let said = answer_lines(&answers, true, "dev").unwrap();
        let read: Vec<Value> = said
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(read, answers.map(|m| serde_json::to_value(m).unwrap()));
        assert_eq!(answer_lines(&[], true, "dev").unwrap(), "");
    }

    #[test]
    fn what_was_decided_before_shows_no_text_of_a_deleted_message() {
        let message = |m: Value| serde_json::from_value::<Message>(m).unwrap();
        let said = [
            message(
                json!({ "v": 1, "id": "a", "from": "dev", "kind": "ask", "esc": true, "body": "Round or square?",
                "to": ["jon"], "holds": [2], "ts": 0, "seq": 4, "sigOk": true }),
            ),
            message(
                json!({ "v": 1, "id": "b", "from": "jon", "kind": "msg", "body": "round, like the logo",
                "re": [4], "ts": 0, "seq": 5, "sigOk": true }),
            ),
        ];
        let mut state = kiwi_core::ChannelState::default();
        let general = json!({ "id": "general", "name": "general", "createdBy": null, "at": 0 });
        state
            .rooms
            .insert("general".into(), serde_json::from_value(general).unwrap());
        let before = "decided before on this work: #4 dev: ";
        assert_eq!(
            decided_lines(&state, &said, "wren", &[2]),
            [format!(
                "{before}Round or square? → jon: round, like the logo"
            )]
        );
        state.deleted.insert(5, 9);
        assert_eq!(
            decided_lines(&state, &said, "wren", &[2]),
            [format!("{before}Round or square? → jon: [deleted]")]
        );
        state.deleted.insert(4, 9);
        assert_eq!(
            decided_lines(&state, &said, "wren", &[2]),
            [format!("{before}[deleted] → jon: [deleted]")]
        );
        state.rooms.get_mut("general").unwrap().members = Some(vec![]);
        assert_eq!(
            decided_lines(&state, &said, "wren", &[2]),
            ["decided before on this work: #4 from a room you are not in"]
        );
    }
}
