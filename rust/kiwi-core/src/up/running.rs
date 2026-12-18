//! Port of src/up/running.ts: running.json, the daemon's record of which seats ran this boot
//! and the one before, so `up` starts only what was running when the computer went down.

use serde_json::{Map, Value, json};
use std::collections::HashSet;

const DROP_AFTER_MISSES: i64 = 2;

pub const SHORT_BOOT_MS: i64 = 5 * 60_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoppedSeat {
    pub alias: String,
    pub as_: String,
    pub at: i64,
    pub why: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sample {
    pub boot: String,
    pub at: i64,
    pub seats: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunningFile {
    pub sample: Sample,
    pub since: i64,
    /// Missed samples per seat key (`alias\0as`), in the file's order.
    pub misses: Vec<(String, i64)>,
    pub stopped: Vec<StoppedSeat>,
    pub previous: Option<Sample>,
}

fn key(a: &str, h: &str) -> String {
    format!("{a}\u{0}{h}")
}

fn num(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| v.as_f64().map(|f| f as i64))
}

fn seats_from(v: &Value) -> Option<Vec<(String, String)>> {
    let a = v.as_array()?;
    let seats: Vec<(String, String)> = a
        .iter()
        .filter_map(|s| {
            Some((
                s.get("alias")?.as_str()?.to_string(),
                s.get("as")?.as_str()?.to_string(),
            ))
        })
        .collect();
    (seats.len() == a.len()).then_some(seats)
}

fn stopped_from(v: Option<&Value>) -> Vec<StoppedSeat> {
    let Some(a) = v.and_then(Value::as_array) else {
        return vec![];
    };
    a.iter()
        .filter_map(|s| {
            Some(StoppedSeat {
                alias: s.get("alias")?.as_str()?.into(),
                as_: s.get("as")?.as_str()?.into(),
                at: s.get("at").filter(|v| v.is_number()).and_then(num)?,
                why: s.get("why")?.as_str()?.into(),
            })
        })
        .collect()
}

fn sample_from(v: &Value) -> Option<Sample> {
    let o = v.as_object()?;
    Some(Sample {
        boot: o.get("boot")?.as_str()?.into(),
        at: o.get("at").filter(|v| v.is_number()).and_then(num)?,
        seats: seats_from(o.get("seats")?)?,
    })
}

/// `readRunning` over the file's parsed JSON.
pub fn read_running(raw: &Value) -> Option<RunningFile> {
    let sample = sample_from(raw)?;
    let o = raw.as_object()?;
    let since = o
        .get("since")
        .filter(|v| v.is_number())
        .and_then(num)
        .unwrap_or(sample.at);
    let misses = o
        .get("misses")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| Some((k.clone(), num(v).filter(|_| v.is_number())?)))
                .collect()
        })
        .unwrap_or_default();
    Some(RunningFile {
        since,
        misses,
        stopped: stopped_from(o.get("stopped")),
        previous: o.get("previous").and_then(sample_from),
        sample,
    })
}

fn sample_json(s: &Sample) -> Value {
    json!({
        "boot": s.boot,
        "at": s.at,
        "seats": s.seats.iter().map(|(a, h)| json!({"alias": a, "as": h})).collect::<Vec<_>>(),
    })
}

/// The file as JSON, in the TypeScript's key order.
pub fn running_json(f: &RunningFile) -> Value {
    let mut m = Map::new();
    m.insert("boot".into(), json!(f.sample.boot));
    m.insert("at".into(), json!(f.sample.at));
    m.insert("since".into(), json!(f.since));
    m.insert("seats".into(), sample_json(&f.sample)["seats"].clone());
    m.insert(
        "misses".into(),
        Value::Object(
            f.misses
                .iter()
                .map(|(k, v)| (k.clone(), json!(v)))
                .collect(),
        ),
    );
    m.insert(
        "stopped".into(),
        f.stopped
            .iter()
            .map(|s| json!({"alias": s.alias, "as": s.as_, "at": s.at, "why": s.why}))
            .collect(),
    );
    if let Some(p) = &f.previous {
        m.insert("previous".into(), sample_json(p));
    }
    Value::Object(m)
}

fn useful(f: &RunningFile) -> bool {
    !f.sample.seats.is_empty() && f.sample.at - f.since >= SHORT_BOOT_MS
}

fn carried(f: &RunningFile) -> Sample {
    let ended = f.sample.clone();
    let Some(prev) = f.previous.as_ref().filter(|_| !useful(f)) else {
        return ended;
    };
    let known: HashSet<String> = prev.seats.iter().map(|(a, h)| key(a, h)).collect();
    let mut seats = prev.seats.clone();
    seats.extend(
        ended
            .seats
            .into_iter()
            .filter(|(a, h)| !known.contains(&key(a, h))),
    );
    Sample {
        seats,
        ..prev.clone()
    }
}

/// `nextRunning`: the file after one sample of the seats alive now.
pub fn next_running(
    file: Option<&RunningFile>,
    boot: &str,
    alive: &[(String, String)],
    now: i64,
    why_gone: &dyn Fn(&str, &str) -> String,
) -> RunningFile {
    let Some(file) = file.filter(|f| f.sample.boot == boot) else {
        return RunningFile {
            sample: Sample {
                boot: boot.into(),
                at: now,
                seats: alive.to_vec(),
            },
            since: now,
            misses: vec![],
            stopped: vec![],
            previous: file.map(carried),
        };
    };
    let here: HashSet<String> = alive.iter().map(|(a, h)| key(a, h)).collect();
    let mut misses = Vec::new();
    let mut gone = Vec::new();
    let mut kept = Vec::new();
    for (a, h) in &file.sample.seats {
        let k = key(a, h);
        if here.contains(&k) {
            kept.push((a.clone(), h.clone()));
            continue;
        }
        let missed = file
            .misses
            .iter()
            .find(|(m, _)| *m == k)
            .map_or(0, |(_, n)| *n)
            + 1;
        if missed >= DROP_AFTER_MISSES {
            gone.push(StoppedSeat {
                alias: a.clone(),
                as_: h.clone(),
                at: now,
                why: why_gone(a, h),
            });
            continue;
        }
        misses.push((k, missed));
        kept.push((a.clone(), h.clone()));
    }
    let known: HashSet<String> = kept.iter().map(|(a, h)| key(a, h)).collect();
    let gone_keys: HashSet<String> = gone.iter().map(|s| key(&s.alias, &s.as_)).collect();
    let mut stopped: Vec<StoppedSeat> = file
        .stopped
        .iter()
        .filter(|s| {
            let k = key(&s.alias, &s.as_);
            !here.contains(&k) && !gone_keys.contains(&k)
        })
        .cloned()
        .collect();
    stopped.extend(gone);
    let mut seats = kept;
    seats.extend(
        alive
            .iter()
            .filter(|(a, h)| !known.contains(&key(a, h)))
            .cloned(),
    );
    RunningFile {
        sample: Sample {
            boot: boot.into(),
            at: now,
            seats,
        },
        since: file.since,
        misses,
        stopped,
        previous: file.previous.clone(),
    }
}

/// `beforeThisBoot`: what ran in the boot before this one.
pub fn before_this_boot(file: Option<&RunningFile>, boot: &str) -> Option<Sample> {
    let f = file?;
    if f.sample.boot != boot {
        return Some(carried(f));
    }
    f.previous.clone()
}

/// `stoppedThisBoot`.
pub fn stopped_this_boot(file: Option<&RunningFile>, boot: &str) -> Vec<StoppedSeat> {
    match file {
        Some(f) if f.sample.boot == boot => f.stopped.clone(),
        _ => vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seat(a: &str, h: &str) -> (String, String) {
        (a.into(), h.into())
    }
    fn gone(_: &str, _: &str) -> String {
        "its session ended".into()
    }

    // "the running sample drops a seat only after two missed samples, so agents dying a little before the daemon still come back"
    #[test]
    fn drops_after_two_misses() {
        let f = next_running(None, "b1", &[seat("a", "x"), seat("a", "y")], 0, &gone);
        let f = next_running(Some(&f), "b1", &[seat("a", "x")], 1, &gone);
        assert_eq!(f.sample.seats.len(), 2);
        assert_eq!(f.misses, vec![(key("a", "y"), 1)]);
        let f = next_running(Some(&f), "b1", &[seat("a", "x")], 2, &gone);
        assert_eq!(f.sample.seats, vec![seat("a", "x")]);
        assert_eq!(f.stopped.len(), 1);
        assert_eq!(stopped_this_boot(Some(&f), "b1").len(), 1);
        // Coming back takes it off the stopped list.
        let back = next_running(Some(&f), "b1", &[seat("a", "x"), seat("a", "y")], 3, &gone);
        assert!(back.stopped.is_empty());
        // The next boot carries what ran.
        let f2 = next_running(Some(&f), "b2", &[], SHORT_BOOT_MS * 2, &gone);
        assert_eq!(
            before_this_boot(Some(&f2), "b2").unwrap().seats,
            vec![seat("a", "x")]
        );
        assert_eq!(
            before_this_boot(Some(&f), "b2").unwrap().seats,
            vec![seat("a", "x")]
        );
        let round = read_running(&running_json(&f2)).unwrap();
        assert_eq!(round, f2);
    }

    // "a 75-second boot with one seat doesn't replace the record of the boot before it"
    #[test]
    fn short_boot_keeps_the_record() {
        let full = next_running(None, "b1", &[seat("a", "x"), seat("a", "y")], 0, &gone);
        let full = next_running(
            Some(&full),
            "b1",
            &[seat("a", "x"), seat("a", "y")],
            SHORT_BOOT_MS,
            &gone,
        );
        let short = next_running(
            Some(&full),
            "b2",
            &[seat("a", "z")],
            SHORT_BOOT_MS + 10,
            &gone,
        );
        let short = next_running(
            Some(&short),
            "b2",
            &[seat("a", "z")],
            SHORT_BOOT_MS + 75_000,
            &gone,
        );
        let third = next_running(Some(&short), "b3", &[], SHORT_BOOT_MS * 9, &gone);
        assert_eq!(
            before_this_boot(Some(&third), "b3").unwrap().seats,
            vec![seat("a", "x"), seat("a", "y"), seat("a", "z")]
        );
        // A record written before this version, with no start time or stopped list, still reads.
        let old =
            read_running(&json!({"boot": "b", "at": 5, "seats": [{"alias": "a", "as": "x"}]}))
                .unwrap();
        assert_eq!(old.since, 5);
        assert!(old.stopped.is_empty());
    }
}
