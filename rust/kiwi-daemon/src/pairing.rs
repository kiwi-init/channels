use crate::devices::{
    DeviceKind, Standing, add_branch, continues_list, held_in, is_newer_list, listed_computer,
    read_device_list, standing_in, standings_in,
};
use kiwi_proto::Identity;
use kiwi_proto::json::canonical;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

pub const DEFAULT_RELAY: &str = "https://channels.kiwiinit.com";
const LABEL_MAX: usize = 64;
const NAME_MAX: usize = 80;
const REMOVED: &str =
    "this computer was removed from those devices: run kiwi unpair here, then pair it again";
const FORGET_TIMEOUT: Duration = Duration::from_secs(15);

static PAIRING: Mutex<()> = Mutex::new(());

pub type Machine = Map<String, Value>;

pub fn relay_from_env() -> String {
    std::env::var("KIWI_RELAY").unwrap_or_else(|_| DEFAULT_RELAY.to_string())
}

fn main_file(home: &Path) -> PathBuf {
    home.join("machine.json")
}

fn backup_file(home: &Path) -> PathBuf {
    home.join("machine.json.bak")
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

fn present(v: Option<&Value>) -> Option<&Value> {
    v.filter(|x| !x.is_null())
}

fn js_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

enum FileRead {
    Machine(Machine),
    Unrepresentable,
    Unusable,
}

enum Kept {
    Main(Machine),
    Backup(Machine),
}

fn machine_shape(v: Value) -> Option<Machine> {
    let id = v.get("identity")?;
    (id.get("pk")?.is_string() && id.get("sk")?.is_string()).then_some(())?;
    match v {
        Value::Object(o) => Some(o),
        _ => None,
    }
}

fn read_machine(file: &Path) -> Option<FileRead> {
    let bytes = std::fs::read(file).ok()?;
    if let Ok(text) = std::str::from_utf8(&bytes)
        && let Ok(v) = serde_json::from_str::<Value>(text)
    {
        return Some(machine_shape(v).map_or(FileRead::Unusable, FileRead::Machine));
    }
    let text = String::from_utf8_lossy(&bytes);
    if !js_parses(&text) {
        return Some(FileRead::Unusable);
    }
    Some(
        match serde_json::from_str::<Value>(&without_lone_surrogates(&text)) {
            Ok(v) => machine_shape(v).map_or(FileRead::Unusable, |_| FileRead::Unrepresentable),
            Err(_) => FileRead::Unrepresentable,
        },
    )
}

fn skip_space(b: &[u8], i: &mut usize) {
    while b
        .get(*i)
        .is_some_and(|c| matches!(c, b' ' | b'\t' | b'\n' | b'\r'))
    {
        *i += 1;
    }
}

fn js_string(b: &[u8], i: &mut usize) -> bool {
    if b.get(*i) != Some(&b'"') {
        return false;
    }
    *i += 1;
    loop {
        match b.get(*i) {
            None => return false,
            Some(b'"') => {
                *i += 1;
                return true;
            }
            Some(b'\\') => match b.get(*i + 1) {
                Some(b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't') => *i += 2,
                Some(b'u') => {
                    let hex = b.get(*i + 2..*i + 6);
                    if !hex.is_some_and(|h| h.iter().all(u8::is_ascii_hexdigit)) {
                        return false;
                    }
                    *i += 6;
                }
                _ => return false,
            },
            Some(c) if *c < 0x20 => return false,
            Some(_) => *i += 1,
        }
    }
}

fn js_digits(b: &[u8], i: &mut usize) -> bool {
    let from = *i;
    while b.get(*i).is_some_and(u8::is_ascii_digit) {
        *i += 1;
    }
    *i > from
}

fn js_number(b: &[u8], i: &mut usize) -> bool {
    if b.get(*i) == Some(&b'-') {
        *i += 1;
    }
    match b.get(*i) {
        Some(b'0') => *i += 1,
        Some(b'1'..=b'9') => {
            js_digits(b, i);
        }
        _ => return false,
    }
    if b.get(*i) == Some(&b'.') {
        *i += 1;
        if !js_digits(b, i) {
            return false;
        }
    }
    if matches!(b.get(*i), Some(b'e' | b'E')) {
        *i += 1;
        if matches!(b.get(*i), Some(b'+' | b'-')) {
            *i += 1;
        }
        if !js_digits(b, i) {
            return false;
        }
    }
    true
}

fn js_key(b: &[u8], i: &mut usize) -> bool {
    skip_space(b, i);
    if !js_string(b, i) {
        return false;
    }
    skip_space(b, i);
    if b.get(*i) != Some(&b':') {
        return false;
    }
    *i += 1;
    true
}

fn js_parses(text: &str) -> bool {
    let b = text.as_bytes();
    let mut i = 0;
    let mut open: Vec<u8> = Vec::new();
    loop {
        skip_space(b, &mut i);
        let step = match b.get(i) {
            Some(b'{') => {
                i += 1;
                skip_space(b, &mut i);
                if b.get(i) == Some(&b'}') {
                    i += 1;
                    Some(true)
                } else {
                    open.push(b'}');
                    js_key(b, &mut i).then_some(false)
                }
            }
            Some(b'[') => {
                i += 1;
                skip_space(b, &mut i);
                if b.get(i) == Some(&b']') {
                    i += 1;
                    Some(true)
                } else {
                    open.push(b']');
                    Some(false)
                }
            }
            Some(b'"') => js_string(b, &mut i).then_some(true),
            Some(b'-' | b'0'..=b'9') => js_number(b, &mut i).then_some(true),
            Some(_) => ["true", "false", "null"]
                .into_iter()
                .find(|w| b[i..].starts_with(w.as_bytes()))
                .map(|w| {
                    i += w.len();
                    true
                }),
            None => None,
        };
        let Some(value_done) = step else {
            return false;
        };
        if !value_done {
            continue;
        }
        loop {
            skip_space(b, &mut i);
            let Some(&close) = open.last() else {
                return i == b.len();
            };
            match b.get(i) {
                Some(b',') => {
                    i += 1;
                    if close == b'}' && !js_key(b, &mut i) {
                        return false;
                    }
                    break;
                }
                Some(c) if *c == close => {
                    i += 1;
                    open.pop();
                }
                _ => return false,
            }
        }
    }
}

fn without_lone_surrogates(text: &str) -> String {
    let b = text.as_bytes();
    let unit = |at: usize| -> Option<u32> {
        if b.get(at..at + 2) != Some(b"\\u") {
            return None;
        }
        u32::from_str_radix(std::str::from_utf8(b.get(at + 2..at + 6)?).ok()?, 16).ok()
    };
    let mut out = String::with_capacity(text.len());
    let mut in_string = false;
    let mut i = 0;
    let mut copied = 0;
    while i < b.len() {
        match b[i] {
            b'"' => {
                in_string = !in_string;
                i += 1;
            }
            b'\\' if in_string => {
                let Some(u) = unit(i) else {
                    i += 2;
                    continue;
                };
                let paired = (0xD800..0xDC00).contains(&u)
                    && unit(i + 6).is_some_and(|l| (0xDC00..0xE000).contains(&l));
                if paired {
                    i += 12;
                } else if (0xD800..0xE000).contains(&u) {
                    out.push_str(&text[copied..i]);
                    out.push_str("\\ufffd");
                    i += 6;
                    copied = i;
                } else {
                    i += 6;
                }
            }
            _ => i += 1,
        }
    }
    out.push_str(&text[copied.min(text.len())..]);
    out
}

fn text_of(m: &Machine) -> Result<String, String> {
    serde_json::to_string_pretty(m)
        .map(|t| t + "\n")
        .map_err(|e| e.to_string())
}

fn unrepresentable(file: &Path) -> String {
    format!(
        "{} holds text this kiwi can't hold (a lone UTF-16 surrogate, bytes that aren't UTF-8, or a number out of range) though the TypeScript kiwi reads it: it is left as it is, and this computer can't be paired, unpaired or vouch for its agents here until it is rewritten",
        file.display()
    )
}

fn kept_machine(home: &Path) -> Result<Option<Kept>, String> {
    let main = main_file(home);
    let backup = backup_file(home);
    match read_machine(&main) {
        Some(FileRead::Machine(m)) => return Ok(Some(Kept::Main(m))),
        Some(FileRead::Unrepresentable) => return Err(unrepresentable(&main)),
        Some(FileRead::Unusable) | None => {}
    }
    match read_machine(&backup) {
        Some(FileRead::Machine(m)) => return Ok(Some(Kept::Backup(m))),
        Some(FileRead::Unrepresentable) => return Err(unrepresentable(&backup)),
        Some(FileRead::Unusable) | None => {}
    }
    if main.exists() {
        return Err(format!(
            "{} is unreadable and there is no backup of it: move it aside to make this computer a new key, and pair it again",
            main.display()
        ));
    }
    Ok(None)
}

pub fn read_only(home: &Path) -> Result<Option<Machine>, String> {
    Ok(kept_machine(home)?.map(|k| match k {
        Kept::Main(m) | Kept::Backup(m) => m,
    }))
}

pub fn load_machine(home: &Path) -> Result<Option<Machine>, String> {
    match kept_machine(home)? {
        None => Ok(None),
        Some(Kept::Main(m)) => Ok(Some(m)),
        Some(Kept::Backup(saved)) => {
            crate::paths::write_private(&main_file(home), text_of(&saved)?.as_bytes())
                .map_err(|e| e.to_string())?;
            Ok(Some(saved))
        }
    }
}

pub fn save_machine(home: &Path, m: &Machine) -> Result<(), String> {
    let text = text_of(m)?;
    for f in [main_file(home), backup_file(home)] {
        crate::paths::write_private(&f, text.as_bytes()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn new_machine(relay: &str) -> Result<Machine, String> {
    let host = crate::hooks::here::hostname();
    let host = host.strip_suffix(".local").unwrap_or(&host);
    let label = kiwi_core::js::slice_to(
        if host.is_empty() {
            "This computer"
        } else {
            host
        },
        60,
    );
    let identity =
        serde_json::to_value(Identity::generate("machine")).map_err(|e| e.to_string())?;
    let mut m = Machine::new();
    m.insert("identity".into(), identity);
    m.insert("label".into(), json!(label));
    m.insert("relay".into(), json!(relay));
    Ok(m)
}

fn with_exchange_key(id: &Value) -> Option<Value> {
    let text = |k: &str| id.get(k).and_then(Value::as_str).map(str::to_string);
    let keyed = Identity {
        name: text("name").unwrap_or_default(),
        pk: text("pk")?,
        sk: text("sk")?,
        xpk: None,
        xsk: None,
    }
    .with_exchange_key();
    let mut out = id.as_object()?.clone();
    out.insert("xpk".into(), json!(keyed.xpk));
    out.insert("xsk".into(), json!(keyed.xsk));
    Some(Value::Object(out))
}

pub fn ensure_machine(home: &Path, relay: &str) -> Result<Machine, String> {
    let Some(mut m) = load_machine(home)? else {
        let m = new_machine(relay)?;
        save_machine(home, &m)?;
        return Ok(m);
    };
    if !truthy(m.get("identity").and_then(|i| i.get("xpk"))) {
        let keyed = m
            .get("identity")
            .and_then(with_exchange_key)
            .ok_or("this computer's key can't take an exchange key")?;
        m.insert("identity".into(), keyed);
        save_machine(home, &m)?;
    }
    if !truthy(m.get("cert")) && m.get("relay").and_then(Value::as_str) != Some(relay) {
        m.insert("relay".into(), json!(relay));
        save_machine(home, &m)?;
    }
    Ok(m)
}

pub(crate) fn key_ok(s: &str) -> bool {
    s.len() == 43
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

pub fn read_machine_cert(c: &Value) -> Option<&Map<String, Value>> {
    let x = c.as_object()?;
    let s = |k: &str| x.get(k).and_then(Value::as_str);
    if s("kind") != Some("kiwi-machine-cert") || x.get("v").and_then(Value::as_f64) != Some(1.0) {
        return None;
    }
    let (pk, machine, mxpk) = (s("pk")?, s("machine")?, s("mxpk")?);
    if !key_ok(pk) || !key_ok(machine) || !key_ok(mxpk) || machine == pk {
        return None;
    }
    if kiwi_core::js::len(s("name")?) > NAME_MAX || kiwi_core::js::len(s("label")?) > LABEL_MAX {
        return None;
    }
    let at = x.get("at").and_then(Value::as_f64);
    if !at.is_some_and(|a| a.is_finite() && a.trunc() == a) {
        return None;
    }
    let mut keys: Vec<&str> = x.keys().map(String::as_str).collect();
    keys.sort_unstable();
    if keys.join(",") != "at,kind,label,machine,mxpk,name,pk,sig,v" {
        return None;
    }
    kiwi_proto::identity::verify(c).then_some(x)
}

struct Named<'a> {
    pk: &'a str,
    value: Value,
}

fn named_of(p: &Value) -> Option<Named<'_>> {
    let p = p.get("person")?;
    let s = |k: &str| p.get(k).and_then(Value::as_str);
    let (pk, xpk, name) = (s("pk")?, s("xpk")?, s("name")?);
    Some(Named {
        pk,
        value: json!({ "pk": pk, "xpk": xpk, "name": name }),
    })
}

fn device_person(m: &Machine) -> Option<&Value> {
    m.get("device").and_then(|d| d.get("person"))
}

pub fn adopt(
    home: &Path,
    relay: &str,
    params: &Value,
    now: &dyn Fn() -> i64,
) -> Result<(), String> {
    let _held = PAIRING.lock().unwrap_or_else(|e| e.into_inner());
    let named = named_of(params).ok_or("adopt needs {cert or links, person: {pk, xpk, name}}")?;
    let m = ensure_machine(home, relay)?;
    let me = m
        .get("identity")
        .and_then(|i| i.get("pk"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let paired = if let Some(Value::Array(links)) = params.get("links") {
        let list = read_device_list(links)
            .map_err(|why| format!("that device list doesn't check out: {why}"))?;
        if list.person != named.pk {
            return Err("that device list is another person's than the one named".into());
        }
        if listed_computer(&list, me, now()).is_none() {
            return Err("that device list doesn't list this computer".into());
        }
        if device_person(&m)
            .and_then(|p| p.get("pk"))
            .and_then(Value::as_str)
            == Some(named.pk)
        {
            let held = m.get("device").and_then(|d| d.get("links"));
            let kept = held
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice);
            if let Ok(kept) = read_device_list(kept)
                && is_newer_list(&kept, &list)
            {
                return Err("this computer already holds a newer device list".into());
            }
        }
        let device = Value::Object(adopted_device(&m, &named, links, me)?);
        let cert_pk = m
            .get("cert")
            .and_then(|c| c.get("pk"))
            .and_then(Value::as_str);
        if cert_pk == Some(named.pk) {
            let mut p = m.clone();
            p.insert("device".into(), device);
            p
        } else {
            let mut p = Machine::new();
            for k in ["identity", "label", "relay", "app"] {
                if let Some(v) = m.get(k) {
                    p.insert(k.into(), v.clone());
                }
            }
            p.insert("device".into(), device);
            p
        }
    } else {
        let cert = params
            .get("cert")
            .and_then(read_machine_cert)
            .ok_or("that cert doesn't check out (wrong signature or shape)")?;
        let field = |k: &str| cert.get(k).and_then(Value::as_str);
        if field("pk") != Some(named.pk) {
            return Err("that cert is by another person than the one named".into());
        }
        if field("machine") != Some(me) {
            return Err("that cert is for another computer".into());
        }
        let mut p = m.clone();
        p.insert("cert".into(), Value::Object(cert.clone()));
        p.insert("person".into(), named.value.clone());
        p
    };
    let paired_to = present(m.get("person").and_then(|p| p.get("pk")))
        .or_else(|| present(device_person(&m).and_then(|p| p.get("pk"))));
    if truthy(paired_to) && paired_to.and_then(Value::as_str) != Some(named.pk) {
        let name = present(m.get("person").and_then(|p| p.get("name")))
            .or_else(|| present(device_person(&m).and_then(|p| p.get("name"))))
            .map_or_else(|| "someone else".to_string(), js_text);
        return Err(format!(
            "this computer is already paired with {name}; unpair it first (kiwi unpair)"
        ));
    }
    save_machine(home, &paired)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Taken {
    Longer,
    Revoked,
    Split,
    Heard,
    Nothing,
}

pub fn trusts_a_person(home: &Path) -> bool {
    read_only(home)
        .ok()
        .flatten()
        .is_some_and(|m| present(m.get("device")).is_some() || certified_person(&m).is_some())
}

const APP: &str = "kiwi.app.v1";
const APP_FRESH_MS: i64 = 5 * 60_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum LocalApp {
    Unpaired,
    Unknown,
    Key { pk: String, since: i64 },
}

fn paired_person(m: &Machine) -> Option<String> {
    let person = present(device_person(m)).or_else(|| certified_person(m))?;
    Some(person.get("pk")?.as_str()?.to_owned())
}

fn app_may(m: &Machine, pk: &str, now: i64) -> bool {
    let Some(person) = paired_person(m) else {
        return false;
    };
    let Some(device) = present(m.get("device")) else {
        return pk == person;
    };
    let Some(device) = device.as_object() else {
        return false;
    };
    let me = m.get("identity").and_then(|i| i.get("pk"));
    let Some(links) = device.get("links").and_then(Value::as_array) else {
        return false;
    };
    let Ok(list) = read_device_list(links) else {
        return false;
    };
    let me = me.and_then(Value::as_str).unwrap_or_default();
    !lists_disagree(device)
        && !paused_or_removed(device, me)
        && !paused_or_removed(device, pk)
        && list.person == person
        && listed_computer(&list, me, now).is_some()
        && !list.revoked.iter().any(|r| r == pk)
        && (pk == person
            || list.devices.iter().any(|d| {
                d.device == pk && d.until > now && d.approve && d.kind == DeviceKind::Desktop
            }))
}

pub(crate) fn local_app(m: &Machine, now: i64) -> LocalApp {
    let Some(person) = paired_person(m) else {
        return LocalApp::Unpaired;
    };
    let app = m.get("app");
    let field = |k: &str| app.and_then(|a| a.get(k));
    let (Some(pk), Some(since)) = (
        field("pk").and_then(Value::as_str),
        field("at").and_then(Value::as_i64),
    ) else {
        return LocalApp::Unknown;
    };
    if field("person").and_then(Value::as_str) != Some(&person) || !app_may(m, pk, now) {
        return LocalApp::Unknown;
    }
    LocalApp::Key {
        pk: pk.to_owned(),
        since,
    }
}

pub(crate) fn set_app(home: &Path, app: &Value, now: i64) -> Result<Option<String>, String> {
    let _held = PAIRING.lock().unwrap_or_else(|e| e.into_inner());
    let mut m = load_machine(home)?.ok_or("this computer has no key yet")?;
    if app.is_null() {
        if m.contains_key("app") {
            m.insert("app".into(), json!({ "at": now }));
            save_machine(home, &m)?;
        }
        return Ok(None);
    }
    let field = |k: &str| app.get(k).and_then(Value::as_str).unwrap_or_default();
    let me = m.get("identity").and_then(|i| i.get("pk"));
    let at = app.get("at").and_then(Value::as_i64).unwrap_or(0);
    let shape = app.as_object().is_some_and(|o| {
        o.len() == 6
            && ["t", "machine", "person", "at", "pk", "sig"]
                .iter()
                .all(|k| o.contains_key(*k))
    });
    if !shape
        || field("t") != APP
        || me.and_then(Value::as_str) != Some(field("machine"))
        || at.abs_diff(now) > APP_FRESH_MS.unsigned_abs()
        || !kiwi_proto::identity::verify(app)
    {
        return Err("that isn't a fresh statement by an app about this computer".into());
    }
    if paired_person(&m).as_deref() != Some(field("person")) || !app_may(&m, field("pk"), now) {
        return Err(
            "that app isn't one of the desktops of the person this computer is paired with".into(),
        );
    }
    let held = m.get("app");
    let held_at = held.and_then(|a| a.get("at")).and_then(Value::as_i64);
    if held_at.is_some_and(|h| at <= h) {
        return match held == Some(app) {
            true => Ok(Some(field("pk").to_owned())),
            false => Err("this computer already holds a newer statement: sign a new one".into()),
        };
    }
    m.insert("app".into(), app.clone());
    save_machine(home, &m)?;
    Ok(Some(field("pk").to_owned()))
}

pub fn list_split(home: &Path) -> bool {
    let Some(m) = read_only(home).ok().flatten() else {
        return false;
    };
    m.get("device")
        .and_then(Value::as_object)
        .is_some_and(lists_disagree)
}

fn lists_disagree(device: &Machine) -> bool {
    let open = device
        .get("split")
        .and_then(|s| s.get("kind"))
        .and_then(Value::as_str)
        == Some("open");
    if open || branches_of(device).is_empty() {
        return open;
    }
    let held = held_in(held_links(device), &branches_of(device));
    if !held.devices.is_empty() || !held.approvals.is_empty() {
        return true;
    }
    let standings = standings_in(&lists_of(device));
    named_in(held_links(device)).any(|pk| standings.get(pk) == Some(&Standing::Paused))
}

pub fn paused_or_removed(device: &Machine, pk: &str) -> bool {
    standing_in(&lists_of(device), pk) != Standing::Listed
        || held_in(held_links(device), &branches_of(device))
            .devices
            .contains_key(pk)
}

fn certified_person(m: &Machine) -> Option<&Value> {
    let cert = m.get("cert")?;
    let person = m.get("person")?;
    let me = m.get("identity")?.get("pk")?.as_str()?;
    let by = cert.get("pk")?.as_str()?;
    (person.get("pk")?.as_str()? == by && cert.get("machine")?.as_str()? == me).then_some(person)
}

fn fork_of(links: &[Value], kept: &[Value]) -> Value {
    links
        .iter()
        .enumerate()
        .find(|(i, l)| kept.get(*i).map(canonical) != Some(canonical(l)))
        .and_then(|(_, l)| l.get("sig"))
        .cloned()
        .unwrap_or_else(|| json!(""))
}

fn branches_of(device: &Machine) -> Vec<&[Value]> {
    device
        .get("branches")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|b| b.as_array().map(Vec::as_slice))
        .collect()
}

fn lists_of(device: &Machine) -> Vec<&[Value]> {
    std::iter::once(held_links(device))
        .chain(branches_of(device))
        .collect()
}

fn named_in(links: &[Value]) -> impl Iterator<Item = &str> {
    links
        .iter()
        .filter(|l| l.get("op").and_then(Value::as_str) == Some("add"))
        .filter_map(|l| l.get("device").and_then(Value::as_str))
}

fn with_branch(device: &Machine, links: &[Value], me: &str) -> Option<Machine> {
    let branches = add_branch(held_links(device), &branches_of(device), links, me)?;
    let mut next = device.clone();
    next.insert("branches".into(), json!(branches));
    Some(next)
}

fn cut_off(home: &Path, m: &mut Machine, person: &str) -> Result<Taken, String> {
    m.shift_remove("device");
    m.insert("removedBy".into(), json!(person));
    save_machine(home, m)?;
    Ok(Taken::Revoked)
}

fn adopted_device(
    m: &Machine,
    named: &Named<'_>,
    links: &[Value],
    me: &str,
) -> Result<Machine, String> {
    if m.get("removedBy").and_then(Value::as_str) == Some(named.pk) {
        return Err(REMOVED.into());
    }
    let mut device = Machine::new();
    device.insert("person".into(), named.value.clone());
    device.insert("links".into(), json!(links));
    let was = m
        .get("device")
        .and_then(Value::as_object)
        .filter(|d| d.get("person").and_then(|p| p.get("pk")) == Some(&json!(named.pk)))
        .filter(|d| read_device_list(held_links(d)).is_ok());
    for list in was.map(lists_of).unwrap_or_default() {
        if !continues_list(links, list)
            && let Some(next) = with_branch(&device, list, me)
        {
            device = next;
        }
    }
    if paused_or_removed(&device, me) {
        return Err(REMOVED.into());
    }
    Ok(device)
}

pub fn take_device_list(home: &Path, links: &[Value], now: i64) -> Result<Taken, String> {
    let _held = PAIRING.lock().unwrap_or_else(|e| e.into_inner());
    let Some(mut m) = load_machine(home)? else {
        return Ok(Taken::Nothing);
    };
    let device = m.get("device").and_then(Value::as_object).cloned();
    let person = match &device {
        Some(d) => d.get("person").cloned(),
        None => certified_person(&m).cloned(),
    };
    let Some(person) = person else {
        return Ok(Taken::Nothing);
    };
    if device
        .as_ref()
        .is_some_and(|d| continues_list(held_links(d), links))
    {
        return Ok(Taken::Nothing);
    }
    let Ok(list) = read_device_list(links) else {
        return Ok(Taken::Nothing);
    };
    if person.get("pk").and_then(Value::as_str) != Some(list.person.as_str()) {
        return Ok(Taken::Nothing);
    }
    let me = m
        .get("identity")
        .and_then(|i| i.get("pk"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let Some(device) = device else {
        if m.get("removedBy").and_then(Value::as_str) == Some(list.person.as_str()) {
            return Ok(Taken::Nothing);
        }
        if list.revoked.contains(&me) {
            return cut_off(home, &mut m, &list.person);
        }
        if listed_computer(&list, &me, now).is_none() {
            return Ok(Taken::Nothing);
        }
        m.insert("device".into(), json!({ "person": person, "links": links }));
        save_machine(home, &m)?;
        return Ok(Taken::Longer);
    };
    let split = present(device.get("split")).cloned();
    let field = |k: &str| split.as_ref().and_then(|s| s.get(k)).cloned();
    let held = held_links(&device);
    let mut longer = device.clone();
    longer.insert("links".into(), json!(links));
    if let Some(fork) = field("fork") {
        longer.insert("split".into(), json!({ "kind": "past", "fork": fork }));
    }
    if read_device_list(held).is_err() || continues_list(links, held) {
        if standing_in(&lists_of(&longer), &me) == Standing::Removed {
            return cut_off(home, &mut m, &list.person);
        }
        m.insert("device".into(), Value::Object(longer));
        save_machine(home, &m)?;
        return Ok(Taken::Longer);
    }
    let heard = with_branch(&device, links, &me);
    if heard
        .as_ref()
        .is_some_and(|d| standing_in(&lists_of(d), &me) == Standing::Removed)
    {
        return cut_off(home, &mut m, &list.person);
    }
    let fork = Some(fork_of(links, held)).filter(|fork| {
        field("kind") != Some(json!("open")) && field("fork").as_ref() != Some(fork)
    });
    let taken = match (&fork, &heard) {
        (Some(_), _) => Taken::Split,
        (None, Some(_)) => Taken::Heard,
        (None, None) => return Ok(Taken::Nothing),
    };
    let mut next = heard.unwrap_or_else(|| device.clone());
    if let Some(fork) = fork {
        next.insert(
            "split".into(),
            json!({ "kind": "open", "at": now, "fork": fork }),
        );
    }
    m.insert("device".into(), Value::Object(next));
    save_machine(home, &m)?;
    Ok(taken)
}

fn held_links(device: &Machine) -> &[Value] {
    device
        .get("links")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Owner {
    pub pk: String,
    pub name: String,
}

fn owner_of(m: &Machine) -> Option<Owner> {
    let text = |v: &Value, k: &str| {
        v.get(k)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    if let Some(p) = present(device_person(m)).or_else(|| present(m.get("person"))) {
        return Some(Owner {
            pk: text(p, "pk"),
            name: text(p, "name"),
        });
    }
    let cert = m.get("cert").filter(|c| truthy(Some(c)))?;
    Some(Owner {
        pk: text(cert, "pk"),
        name: String::new(),
    })
}

pub enum ForLogin {
    New { machine: Machine, label: String },
    Owned { label: String, owner: Owner },
}

pub fn login_machine(home: &Path, relay: &str) -> Result<ForLogin, String> {
    let here = load_machine(home)?;
    let mut machine = new_machine(relay)?;
    let kept = here.as_ref().and_then(|m| m.get("label"));
    if let Some(label) = kept.filter(|l| l.is_string()) {
        machine.insert("label".into(), label.clone());
    }
    let label = machine.get("label").map(js_text).unwrap_or_default();
    Ok(match here.as_ref().and_then(owner_of) {
        Some(owner) => ForLogin::Owned { label, owner },
        None => ForLogin::New { machine, label },
    })
}

pub fn keep_login(home: &Path, machine: &Machine) -> Result<Option<Owner>, String> {
    let _held = PAIRING.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(owner) = load_machine(home)?.as_ref().and_then(owner_of) {
        return Ok(Some(owner));
    }
    save_machine(home, machine)?;
    Ok(None)
}

pub fn unpair(home: &Path) -> Result<Option<Machine>, String> {
    let _held = PAIRING.lock().unwrap_or_else(|e| e.into_inner());
    let Some(m) = load_machine(home)? else {
        return Ok(None);
    };
    if !["cert", "device", "removedBy"]
        .iter()
        .any(|k| truthy(m.get(*k)))
    {
        return Ok(None);
    }
    let mut kept = Machine::new();
    for k in ["identity", "label", "relay"] {
        if let Some(v) = m.get(k) {
            kept.insert(k.into(), v.clone());
        }
    }
    if m.contains_key("app") {
        kept.insert("app".into(), json!({ "at": crate::store::now_ms() }));
    }
    save_machine(home, &kept)?;
    Ok(Some(m))
}

pub async fn forget_at_relay(m: Machine) {
    let text = |k: &str| {
        m.get("identity")
            .and_then(|i| i.get(k))
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    let (Some(pk), Some(sk), Some(relay)) = (
        text("pk"),
        text("sk"),
        m.get("relay").and_then(Value::as_str),
    ) else {
        return;
    };
    let path = format!("/v1/machine/{pk}");
    let url = format!("{}{path}", relay.trim_end_matches('/'));
    let id = Identity {
        name: String::new(),
        pk: pk.clone(),
        sk,
        xpk: None,
        xsk: None,
    };
    let now = u64::try_from(crate::store::now_ms()).unwrap_or_default();
    let Some(token) =
        kiwi_proto::auth::sign_request(&id, &format!("machine:{pk}"), "DELETE", &path, "", now)
    else {
        return;
    };
    let auth = format!("Bearer {token}");
    let _ = crate::session::http::request(
        &url,
        "DELETE",
        &[("authorization", &auth)],
        None,
        FORGET_TIMEOUT,
    )
    .await;
}

pub async fn adopt_here(home: PathBuf, params: Value) -> Result<(), String> {
    crate::codex_queue::on_blocking_pool(move || {
        adopt(&home, &relay_from_env(), &params, &crate::store::now_ms)
    })
    .await?
}

pub async fn unpair_here(home: PathBuf) -> Result<(), String> {
    let was = crate::codex_queue::on_blocking_pool(move || unpair(&home)).await??;
    if let Some(m) = was {
        tokio::spawn(forget_at_relay(m));
    }
    Ok(())
}

pub async fn ensure_here(home: PathBuf) -> Result<(), String> {
    crate::codex_queue::on_blocking_pool(move || ensure_machine(&home, &relay_from_env()).map(drop))
        .await?
}

#[cfg(test)]
#[path = "pairing_tests.rs"]
mod tests;
