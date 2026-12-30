use kiwi_core::checks::safe_integer;
use kiwi_core::js;
use serde_json::Value;
use sha2::Digest;
use std::collections::{HashMap, HashSet};

const LABEL_MAX: usize = 64;
const OS_MAX: usize = 32;
const DAY_MS: i64 = 86_400_000;
const DEVICE_CERT_DAYS: i64 = 90;
pub const DEVICE_LIST_MAX: usize = 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeviceKind {
    Desktop,
    Phone,
    Computer,
}

impl DeviceKind {
    fn of(s: &str) -> Option<DeviceKind> {
        match s {
            "desktop" => Some(DeviceKind::Desktop),
            "phone" => Some(DeviceKind::Phone),
            "computer" => Some(DeviceKind::Computer),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Device {
    pub device: String,
    pub dxpk: String,
    pub label: String,
    pub os: String,
    pub kind: DeviceKind,
    pub approve: bool,
    pub until: i64,
    pub seq: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceList {
    pub person: String,
    pub version: i64,
    pub head: String,
    pub devices: Vec<Device>,
    pub revoked: Vec<String>,
}

enum Body<'a> {
    Add {
        dxpk: &'a str,
        label: &'a str,
        os: &'a str,
        kind: DeviceKind,
        approve: bool,
        until: i64,
    },
    Approve,
    Renew {
        until: i64,
    },
    Revoke,
}

struct Link<'a> {
    person: &'a str,
    pk: &'a str,
    seq: i64,
    prev: Option<&'a str>,
    at: i64,
    device: &'a str,
    body: Body<'a>,
}

const JS_OBJECT_PROTOTYPE_NAMES: [&str; 12] = [
    "toString",
    "toLocaleString",
    "valueOf",
    "hasOwnProperty",
    "propertyIsEnumerable",
    "isPrototypeOf",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "__proto__",
    "constructor",
];

fn fields(op: &str) -> Option<&'static str> {
    match op {
        "add" => Some("approve,as,at,device,dxpk,kind,label,op,os,person,pk,prev,seq,sig,until,v"),
        "approve" => Some("at,device,kind,op,person,pk,prev,seq,sig,v"),
        "renew" => Some("at,device,kind,op,person,pk,prev,seq,sig,until,v"),
        "revoke" => Some("at,device,kind,op,person,pk,prev,seq,sig,v"),
        _ => None,
    }
}

fn key_ok(s: &str) -> bool {
    s.len() == 43
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

fn key<'a>(x: &'a serde_json::Map<String, Value>, k: &str) -> Option<&'a str> {
    x.get(k).and_then(Value::as_str).filter(|s| key_ok(s))
}

fn cert_until(at: i64) -> i64 {
    at + DEVICE_CERT_DAYS * DAY_MS
}

fn shape_of(raw: &Value) -> Result<Link<'_>, &'static str> {
    const NOT_A_LINK: &str = "not a device link";
    let x = raw.as_object().ok_or(NOT_A_LINK)?;
    if x.get("kind").and_then(Value::as_str) != Some("kiwi-device-link")
        || x.get("v").and_then(Value::as_f64) != Some(1.0)
    {
        return Err(NOT_A_LINK);
    }
    let op = x.get("op").and_then(Value::as_str).unwrap_or_default();
    const WRONG_FIELDS: &str = "a device link with fields it shouldn't have";
    let want = match fields(op) {
        Some(f) => f,
        None if JS_OBJECT_PROTOTYPE_NAMES.contains(&op) => return Err(WRONG_FIELDS),
        None => return Err("an unknown device-list op"),
    };
    let mut keys: Vec<&str> = x.keys().map(String::as_str).collect();
    keys.sort_unstable_by(|a, b| kiwi_proto::json::utf16_cmp(a, b));
    if keys.join(",") != want {
        return Err(WRONG_FIELDS);
    }
    let (Some(person), Some(pk)) = (key(x, "person"), key(x, "pk")) else {
        return Err("a device link with a bad key");
    };
    let (Some(seq), Some(at)) = (safe_integer(x.get("seq")), safe_integer(x.get("at"))) else {
        return Err("a device link with a bad number");
    };
    let prev = match x.get("prev") {
        Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        _ => return Err("a device link with a bad chain"),
    };
    let device = key(x, "device")
        .filter(|d| *d != person)
        .ok_or("a device link naming a bad device")?;
    let until = || safe_integer(x.get("until")).ok_or("a device link with a bad expiry");
    let body = match op {
        "add" => {
            let dxpk = key(x, "dxpk").ok_or("a device link with a bad exchange key")?;
            let label = x.get("label").and_then(Value::as_str);
            let os = x.get("os").and_then(Value::as_str);
            let (Some(label), Some(os)) = (label, os) else {
                return Err("a device link with a bad label");
            };
            if js::len(label) > LABEL_MAX || js::len(os) > OS_MAX {
                return Err("a device link with a bad label");
            }
            let kind = x.get("as").and_then(Value::as_str).and_then(DeviceKind::of);
            let (Some(kind), Some(approve)) = (kind, x.get("approve").and_then(Value::as_bool))
            else {
                return Err("a device link with a bad kind");
            };
            Body::Add {
                dxpk,
                label,
                os,
                kind,
                approve,
                until: until()?,
            }
        }
        "approve" => Body::Approve,
        "renew" => Body::Renew { until: until()? },
        _ => Body::Revoke,
    };
    Ok(Link {
        person,
        pk,
        seq,
        prev,
        at,
        device,
        body,
    })
}

fn refusal(
    link: &Link<'_>,
    devices: &[Device],
    revoked: &[String],
    person: &str,
) -> Option<&'static str> {
    let signer = devices.iter().find(|d| d.device == link.pk);
    let by_person = link.pk == person;
    let approver = by_person
        || signer.is_some_and(|s| s.approve && s.kind != DeviceKind::Computer && s.until > link.at);
    if !approver {
        return Some("signed by a key that may not change this person's devices");
    }
    let target = devices.iter().find(|d| d.device == link.device);
    const NOT_LISTED: &str = "that device isn't listed";
    match (&link.body, target) {
        (
            Body::Add {
                kind,
                approve,
                until,
                ..
            },
            _,
        ) => {
            if target.is_some() || revoked.iter().any(|r| r == link.device) {
                return Some("that device is already listed, or was revoked");
            }
            if *approve && *kind != DeviceKind::Desktop && !by_person {
                return Some("only a desktop is added able to approve");
            }
            if !(*until > link.at && *until <= cert_until(link.at) + DAY_MS) {
                return Some("an expiry outside 90 days");
            }
            None
        }
        (_, None) => Some(NOT_LISTED),
        (Body::Approve, Some(t)) => {
            if t.kind == DeviceKind::Computer {
                return Some("a computer never approves devices");
            }
            if !by_person && signer.map(|s| s.kind) != Some(DeviceKind::Desktop) {
                return Some("only a desktop or the person key grants approval");
            }
            None
        }
        (Body::Renew { until }, Some(t)) => (!(*until > t.until
            && *until <= cert_until(link.at) + DAY_MS))
            .then_some("a renewal outside 90 days"),
        (Body::Revoke, Some(_)) => None,
    }
}

fn apply(link: &Link<'_>, devices: &mut Vec<Device>, revoked: &mut Vec<String>) {
    let at = devices.iter().position(|d| d.device == link.device);
    match (&link.body, at) {
        (
            Body::Add {
                dxpk,
                label,
                os,
                kind,
                approve,
                until,
            },
            _,
        ) => {
            let d = Device {
                device: link.device.to_string(),
                dxpk: dxpk.to_string(),
                label: label.to_string(),
                os: os.to_string(),
                kind: *kind,
                approve: *approve,
                until: *until,
                seq: link.seq,
            };
            match at {
                Some(i) => devices[i] = d,
                None => devices.push(d),
            }
        }
        (Body::Approve, Some(i)) => devices[i].approve = true,
        (Body::Renew { until }, Some(i)) => devices[i].until = *until,
        (Body::Revoke, at) => {
            if let Some(i) = at {
                devices.remove(i);
            }
            if !revoked.iter().any(|r| r == link.device) {
                revoked.push(link.device.to_string());
            }
        }
        (Body::Approve | Body::Renew { .. }, None) => {}
    }
}

fn digest(raw: &Value) -> String {
    kiwi_proto::b64url(&sha2::Sha256::digest(
        kiwi_proto::json::canonical(raw).as_bytes(),
    ))
}

pub fn read_device_list(links: &[Value]) -> Result<DeviceList, String> {
    if links.is_empty() {
        return Err("an empty device list".into());
    }
    if links.len() > DEVICE_LIST_MAX {
        return Err("a device list longer than any person needs".into());
    }
    let mut devices: Vec<Device> = Vec::new();
    let mut revoked: Vec<String> = Vec::new();
    let mut person = String::new();
    let mut head = String::new();
    let mut version = 0;
    for raw in links {
        let link = shape_of(raw)?;
        if !kiwi_proto::identity::verify(raw) {
            return Err(format!(
                "link {} isn't signed by the key it names",
                link.seq
            ));
        }
        if version == 0 {
            let first_add = matches!(link.body, Body::Add { .. });
            if link.seq != 1 || link.prev.is_some() || !first_add {
                return Err("a device list starts with the person adding a first device".into());
            }
            if link.pk != link.person {
                return Err("a device list's first link is signed by the person key".into());
            }
            if matches!(
                link.body,
                Body::Add {
                    kind: DeviceKind::Computer,
                    ..
                }
            ) {
                return Err("a computer can't be the first device".into());
            }
            person = link.person.to_string();
        } else {
            if link.person != person {
                return Err(format!("link {} is for another person", link.seq));
            }
            if link.seq != version + 1 || link.prev != Some(head.as_str()) {
                return Err(format!("link {} doesn't follow link {version}", link.seq));
            }
            if let Some(why) = refusal(&link, &devices, &revoked, &person) {
                return Err(format!("link {}: {why}", link.seq));
            }
        }
        apply(&link, &mut devices, &mut revoked);
        version = link.seq;
        head = digest(raw);
    }
    Ok(DeviceList {
        person,
        version,
        head,
        devices,
        revoked,
    })
}

pub fn listed_computer<'a>(list: &'a DeviceList, pk: &str, now: i64) -> Option<&'a Device> {
    list.devices
        .iter()
        .find(|d| d.device == pk)
        .filter(|d| d.until > now && d.kind == DeviceKind::Computer)
}

pub fn continues_list(next: &[Value], kept: &[Value]) -> bool {
    kept.len() <= next.len()
        && kept
            .iter()
            .zip(next)
            .all(|(k, n)| kiwi_proto::json::canonical(k) == kiwi_proto::json::canonical(n))
}

pub fn is_newer_list(next: &DeviceList, kept: &DeviceList) -> bool {
    next.version > kept.version
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Standing {
    Listed,
    Paused,
    Removed,
}

fn says<'a>(link: &'a Value, k: &str) -> Option<&'a str> {
    link.get(k).and_then(Value::as_str)
}

fn shared_length(a: &[Value], b: &[Value]) -> usize {
    a.iter()
        .zip(b)
        .take_while(|(x, y)| says(x, "sig") == says(y, "sig"))
        .count()
}

fn adders_past(list: &[Value], shared: usize) -> HashMap<&str, &str> {
    let mut by: HashMap<&str, &str> = HashMap::new();
    for l in &list[shared..] {
        if says(l, "op") == Some("add")
            && let (Some(device), Some(pk)) = (says(l, "device"), says(l, "pk"))
        {
            let root = by.get(pk).copied().unwrap_or(pk);
            by.insert(device, root);
        }
    }
    by
}

fn places<'a>(list: &'a [Value], op: &str) -> HashMap<&'a str, usize> {
    list.iter()
        .enumerate()
        .filter(|(_, l)| says(l, "op") == Some(op))
        .filter_map(|(at, l)| says(l, "device").map(|pk| (pk, at)))
        .collect()
}

pub type Standings<'a> = HashMap<&'a str, Standing>;

pub fn standings_in<'a>(lists: &[&'a [Value]]) -> Standings<'a> {
    let revokes: Vec<HashMap<&str, usize>> = lists.iter().map(|l| places(l, "revoke")).collect();
    let mut out = Standings::new();
    for (i, list) in lists.iter().enumerate() {
        let mut disputed: HashSet<&str> = HashSet::new();
        for (j, other) in lists.iter().enumerate().filter(|(j, _)| *j != i) {
            let shared = shared_length(list, other);
            let adders = adders_past(list, shared);
            disputed.extend(revokes[i].iter().filter_map(|(device, at)| {
                let signer = says(&list[*at], "pk")?;
                let root = adders.get(signer).copied().unwrap_or(signer);
                let answered = revokes[j].get(root).is_some_and(|r| *r >= shared);
                (*at >= shared && answered).then_some(*device)
            }));
        }
        for device in revokes[i].keys() {
            let now = if disputed.contains(device) {
                Standing::Paused
            } else {
                Standing::Removed
            };
            let was = out.entry(device).or_insert(now);
            *was = now.max(*was);
        }
    }
    out
}

pub fn standing_in(lists: &[&[Value]], pk: &str) -> Standing {
    standings_in(lists)
        .get(pk)
        .copied()
        .unwrap_or(Standing::Listed)
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Held<'a> {
    pub devices: HashMap<&'a str, &'a str>,
    pub approvals: HashMap<&'a str, &'a str>,
}

fn answers_from<'a>(kept: &[Value], branches: &[&'a [Value]]) -> HashMap<&'a str, usize> {
    let mut from: HashMap<&str, usize> = HashMap::new();
    for b in branches {
        let shared = shared_length(kept, b);
        for pk in b[shared..]
            .iter()
            .filter(|l| says(l, "op") == Some("revoke"))
            .filter_map(|l| says(l, "device"))
        {
            let at = from.entry(pk).or_insert(shared);
            *at = shared.min(*at);
        }
    }
    from
}

pub fn held_in<'a>(kept: &'a [Value], branches: &[&[Value]]) -> Held<'a> {
    let mut from = answers_from(kept, branches);
    let mut held = Held::default();
    let mut roots: HashMap<&str, &str> = HashMap::new();
    let mut approvers: HashSet<&str> = HashSet::new();
    for (at, l) in kept.iter().enumerate() {
        let (Some(pk), Some(device)) = (says(l, "pk"), says(l, "device")) else {
            continue;
        };
        let answers = |who: &str| from.get(who).is_some_and(|f| *f <= at);
        let root = roots.get(pk).copied().or(answers(pk).then_some(pk));
        match (says(l, "op"), root) {
            (Some("add"), root) => {
                if let Some(root) = root {
                    held.devices.insert(device, root);
                    roots.insert(device, root);
                }
                if l.get("approve") == Some(&Value::Bool(true)) {
                    approvers.insert(device);
                }
            }
            (Some("approve"), root) => {
                let fresh = approvers.insert(device);
                if let Some(root) = root {
                    if fresh {
                        held.approvals.insert(device, root);
                        roots.entry(device).or_insert(root);
                    }
                } else if held.approvals.remove(device).is_some()
                    && !held.devices.contains_key(device)
                {
                    roots.remove(device);
                }
            }
            (Some("revoke"), root) => {
                held.devices.remove(device);
                held.approvals.remove(device);
                if root.is_none() && answers(device) {
                    from.remove(device);
                    for m in [&mut held.devices, &mut held.approvals, &mut roots] {
                        m.retain(|_, by| *by != device);
                    }
                }
            }
            _ => {}
        }
    }
    held
}

const BRANCHES_MAX: usize = 16;
const BRANCHES_PER_DEVICE: usize = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Remover {
    Person,
    Device(usize),
    Spent,
}

struct Effect<'a> {
    standings: Standings<'a>,
    held: Held<'a>,
}

fn effect_of<'a>(kept: &'a [Value], branches: &[&'a [Value]]) -> Effect<'a> {
    let lists: Vec<&[Value]> = [kept].into_iter().chain(branches.iter().copied()).collect();
    Effect {
        standings: standings_in(&lists),
        held: held_in(kept, branches),
    }
}

fn newly_held<'a>(was: &Held, now: &Held<'a>) -> HashSet<&'a str> {
    [
        (&was.devices, &now.devices),
        (&was.approvals, &now.approvals),
    ]
    .into_iter()
    .flat_map(|(before, after)| {
        after
            .iter()
            .filter(|(device, _)| !before.contains_key(**device))
            .map(|(_, root)| *root)
    })
    .collect()
}

fn removers_in(
    kept: &[Value],
    was: &Effect,
    now: &Effect,
    branch: &[Value],
    me: &str,
) -> Vec<Remover> {
    let shared = shared_length(kept, branch);
    let added = places(kept, "add");
    let adders = adders_past(branch, shared);
    let holds = newly_held(&was.held, &now.held);
    let mut signers: Vec<Remover> = branch[shared..]
        .iter()
        .filter(|l| says(l, "op") == Some("revoke"))
        .filter(|l| {
            says(l, "device").is_some_and(|pk| {
                (pk == me || added.contains_key(pk))
                    && (now.standings.get(pk) > was.standings.get(pk) || holds.contains(pk))
            })
        })
        .filter_map(|l| {
            let pk = says(l, "pk")?;
            if says(l, "person") == Some(pk) {
                return Some(Remover::Person);
            }
            let root = adders.get(pk).copied().unwrap_or(pk);
            Some(Remover::Device(
                added.get(root).copied().unwrap_or(kept.len()),
            ))
        })
        .collect();
    signers.sort_unstable();
    signers.dedup();
    signers
}

fn charged_to(kept: &[Value], branches: &[&[Value]], me: &str) -> Vec<Remover> {
    let mut was = effect_of(kept, &[]);
    let mut charged: Vec<Remover> = Vec::new();
    for (i, b) in branches.iter().enumerate() {
        let now = effect_of(kept, &branches[..=i]);
        let free = removers_in(kept, &was, &now, b, me).into_iter().find(|s| {
            *s == Remover::Person
                || charged.iter().filter(|c| *c == s).count() < BRANCHES_PER_DEVICE
        });
        charged.push(free.unwrap_or(Remover::Spent));
        was = now;
    }
    charged
}

pub fn add_branch<'a>(
    kept: &[Value],
    branches: &[&'a [Value]],
    links: &'a [Value],
    me: &str,
) -> Option<Vec<&'a [Value]>> {
    let all: Vec<&[Value]> = branches.iter().copied().chain([links]).collect();
    let (was, now) = (effect_of(kept, branches), effect_of(kept, &all));
    if removers_in(kept, &was, &now, links, me).is_empty() {
        return None;
    }
    let mut next: Vec<&[Value]> = branches
        .iter()
        .copied()
        .filter(|b| !continues_list(links, b))
        .chain([links])
        .collect();
    let ages = charged_to(kept, &next, me);
    if ages.last() == Some(&Remover::Spent) {
        return None;
    }
    if next.len() > BRANCHES_MAX {
        let newest = ages.iter().max()?;
        let out = ages.iter().rposition(|a| a == newest)?;
        if out == next.len() - 1 {
            return None;
        }
        next.remove(out);
    }
    Some(next)
}
