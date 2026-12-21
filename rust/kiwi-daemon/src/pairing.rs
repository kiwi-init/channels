use crate::devices::{is_newer_list, listed_computer, read_device_list};
use kiwi_proto::Identity;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

pub const DEFAULT_RELAY: &str = "https://channels.kiwiinit.com";
const LABEL_MAX: usize = 64;
const NAME_MAX: usize = 80;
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

fn read_machine(file: &Path) -> Option<Machine> {
    let m: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    let id = m.get("identity")?;
    (id.get("pk")?.is_string() && id.get("sk")?.is_string()).then_some(())?;
    match m {
        Value::Object(o) => Some(o),
        _ => None,
    }
}

fn text_of(m: &Machine) -> Result<String, String> {
    serde_json::to_string_pretty(m)
        .map(|t| t + "\n")
        .map_err(|e| e.to_string())
}

pub fn load_machine(home: &Path) -> Result<Option<Machine>, String> {
    let main = main_file(home);
    let backup = backup_file(home);
    let there = main.exists();
    if there && let Some(m) = read_machine(&main) {
        return Ok(Some(m));
    }
    if backup.exists()
        && let Some(saved) = read_machine(&backup)
    {
        crate::paths::write_private(&main, text_of(&saved)?.as_bytes())
            .map_err(|e| e.to_string())?;
        return Ok(Some(saved));
    }
    if there {
        return Err(format!(
            "{} is unreadable and there is no backup of it: move it aside to make this computer a new key, and pair it again",
            main.display()
        ));
    }
    Ok(None)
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

fn key_ok(s: &str) -> bool {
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

pub fn adopt(home: &Path, relay: &str, params: &Value, now: i64) -> Result<(), String> {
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
        if listed_computer(&list, me, now).is_none() {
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
        let device = json!({ "person": named.value, "links": links });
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
            for k in ["identity", "label", "relay"] {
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

pub fn unpair(home: &Path) -> Result<Option<Machine>, String> {
    let _held = PAIRING.lock().unwrap_or_else(|e| e.into_inner());
    let Some(m) = load_machine(home)? else {
        return Ok(None);
    };
    if !truthy(m.get("cert")) && !truthy(m.get("device")) {
        return Ok(None);
    }
    let mut kept = Machine::new();
    for k in ["identity", "label", "relay"] {
        if let Some(v) = m.get(k) {
            kept.insert(k.into(), v.clone());
        }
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
    let now = crate::store::now_ms();
    crate::codex_queue::on_blocking_pool(move || adopt(&home, &relay_from_env(), &params, now))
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
