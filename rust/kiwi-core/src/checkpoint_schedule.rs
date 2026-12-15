//! Daily checkpoint times and the wall-clock math every schedule shares.
//! Port of `packages/core/src/checkpoint-schedule.ts`.
//!
//! All times are Unix milliseconds. A wall time that a clock change skips
//! falls due at the first instant after the gap; a wall time that happens
//! twice falls due the first time.

use jiff::{Timestamp, tz::TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const CHECKPOINT_WINDOW_MS: i64 = 5 * 60_000;

const MINUTE_MS: i64 = 60_000;
const DAY_MS: i64 = 86_400_000;
const MAX_TZ: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckpointDaily {
    pub at: String,
    pub tz: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Occurrence {
    pub id: String,
    pub due: i64,
}

/// `HH:MM`, 00:00 to 23:59. Returns (hour, minute).
pub(crate) fn read_at(s: &str) -> Option<(u32, u32)> {
    let b = s.as_bytes();
    if b.len() != 5
        || b[2] != b':'
        || !b
            .iter()
            .enumerate()
            .all(|(i, c)| i == 2 || c.is_ascii_digit())
    {
        return None;
    }
    let h = u32::from(b[0] - b'0') * 10 + u32::from(b[1] - b'0');
    let m = u32::from(b[3] - b'0') * 10 + u32::from(b[4] - b'0');
    (h <= 23 && m <= 59).then_some((h, m))
}

/// `YYYY-MM-DD`, digits only (the month and day ranges aren't checked, as in TS).
fn read_date(s: &str) -> Option<(i32, i32, i32)> {
    let b = s.as_bytes();
    if b.len() != 10
        || b[4] != b'-'
        || b[7] != b'-'
        || !b
            .iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
    {
        return None;
    }
    Some((
        s[0..4].parse().ok()?,
        s[5..7].parse().ok()?,
        s[8..10].parse().ok()?,
    ))
}

/// The zone, if the tz database knows it (any case, as Intl accepts).
pub(crate) fn zone(tz: &str) -> Option<TimeZone> {
    if tz.is_empty() || tz.len() > MAX_TZ {
        return None;
    }
    TimeZone::get(tz).ok()
}

pub fn time_zone_known(tz: &str) -> bool {
    zone(tz).is_some()
}

pub fn well_formed_daily(x: &Value) -> bool {
    let Some(d) = x.as_object() else { return false };
    d.len() == 2
        && d.get("at")
            .and_then(Value::as_str)
            .is_some_and(|a| read_at(a).is_some())
        && d.get("tz")
            .and_then(Value::as_str)
            .is_some_and(time_zone_known)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Wall {
    pub y: i64,
    pub mo: i64,
    pub d: i64,
    pub h: i64,
    pub mi: i64,
}

pub(crate) fn wall_at(tz: &TimeZone, t: i64) -> Wall {
    let z = Timestamp::from_millisecond(t)
        .unwrap_or(Timestamp::UNIX_EPOCH)
        .to_zoned(tz.clone());
    Wall {
        y: z.year().into(),
        mo: z.month().into(),
        d: z.day().into(),
        h: z.hour().into(),
        mi: z.minute().into(),
    }
}

/// Days from 1970-01-01 to the civil date (proleptic Gregorian), like Date.UTC.
pub(crate) fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    // Date.UTC lets the month overflow into the year; normalise first.
    let y = y + (m - 1).div_euclid(12);
    let m = (m - 1).rem_euclid(12) + 1;
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// (year, month, day) of a day count from 1970-01-01.
pub(crate) fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

pub(crate) fn wall_ms(w: Wall) -> i64 {
    days_from_civil(w.y, w.mo, w.d) * DAY_MS + w.h * 3_600_000 + w.mi * MINUTE_MS
}

fn offset_at(tz: &TimeZone, t: i64) -> i64 {
    wall_ms(wall_at(tz, t)) - t.div_euclid(MINUTE_MS) * MINUTE_MS
}

pub(crate) fn date_text(y: i64, mo: i64, d: i64) -> String {
    format!("{y:04}-{mo:02}-{d:02}")
}

pub(crate) fn local_date(tz: &TimeZone, t: i64) -> String {
    let w = wall_at(tz, t);
    date_text(w.y, w.mo, w.d)
}

/// `Date.parse("<date>T12:00:00Z")` for a `YYYY-MM-DD` date.
pub(crate) fn noon_utc(date: &str) -> i64 {
    let (y, m, d) = read_date(date).unwrap_or((1970, 1, 1));
    days_from_civil(y.into(), m.into(), d.into()) * DAY_MS + 12 * 3_600_000
}

fn first_after_gap(tz: &TimeZone, from: i64, to: i64) -> i64 {
    let (mut lo, mut hi) = (from, to);
    let before = offset_at(tz, lo);
    while hi - lo > MINUTE_MS {
        let mid = lo + ((hi - lo) as f64 / 2.0 / MINUTE_MS as f64).floor() as i64 * MINUTE_MS;
        if offset_at(tz, mid) == before {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    hi
}

/// When the wall time `at` on `date` happens in zone `tz`.
pub fn due_on(date: &str, at: &str, tz: &str) -> Option<i64> {
    let z = zone(tz)?;
    due_on_in(date, at, &z)
}

pub(crate) fn due_on_in(date: &str, at: &str, tz: &TimeZone) -> Option<i64> {
    let (y, mo, d) = read_date(date)?;
    let (h, mi) = read_at(at)?;
    let naive = wall_ms(Wall {
        y: y.into(),
        mo: mo.into(),
        d: d.into(),
        h: h.into(),
        mi: mi.into(),
    });
    let mut offsets: Vec<i64> = Vec::with_capacity(2);
    for o in [offset_at(tz, naive - DAY_MS), offset_at(tz, naive + DAY_MS)] {
        if !offsets.contains(&o) {
            offsets.push(o);
        }
    }
    let fits = offsets
        .iter()
        .map(|o| naive - o)
        .filter(|&t| wall_ms(wall_at(tz, t)) == naive)
        .min();
    if fits.is_some() {
        return fits;
    }
    let ends: Vec<i64> = offsets.iter().map(|o| naive - o).collect();
    let (lo, hi) = (*ends.iter().min()?, *ends.iter().max()?);
    Some(first_after_gap(tz, lo, hi))
}

fn occurrence_id(date: &str, at: &str) -> String {
    format!("{date}T{at}")
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OccurrenceParts {
    pub date: String,
    pub at: String,
}

pub fn parse_occurrence(id: &str) -> Option<OccurrenceParts> {
    let (date, at) = id.split_once('T')?;
    read_date(date)?;
    read_at(at)?;
    Some(OccurrenceParts {
        date: date.to_owned(),
        at: at.to_owned(),
    })
}

fn parse_occurrence_value(v: Option<&Value>) -> Option<OccurrenceParts> {
    parse_occurrence(v?.as_str()?)
}

pub fn next_occurrence(daily: &CheckpointDaily, after: i64) -> Occurrence {
    let tz = zone(&daily.tz).unwrap_or(TimeZone::UTC);
    let today = noon_utc(&local_date(&tz, after));
    let mut i: i64 = 0;
    loop {
        let date = local_date(&tz, today + (i - 1) * DAY_MS);
        if let Some(due) = due_on_in(&date, &daily.at, &tz).filter(|&due| due > after) {
            return Occurrence {
                id: occurrence_id(&date, &daily.at),
                due,
            };
        }
        i += 1;
    }
}

fn occurrence_due(daily: &CheckpointDaily, id: &str) -> Option<i64> {
    let o = parse_occurrence(id)?;
    if o.at != daily.at {
        return None;
    }
    due_on(&o.date, &o.at, &daily.tz)
}

pub fn within_window(daily: &CheckpointDaily, id: &str, at: i64) -> bool {
    occurrence_due(daily, id).is_some_and(|due| at >= due && at < due + CHECKPOINT_WINDOW_MS)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum MissedWhy {
    #[serde(rename = "nobody online")]
    NobodyOnline,
    #[serde(rename = "nobody answered")]
    NobodyAnswered,
    #[serde(rename = "relay asleep")]
    RelayAsleep,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum RecordState {
    Open,
    Answered { seq: i64 },
    Missed { why: MissedWhy },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OccurrenceRecord {
    pub id: String,
    pub due: i64,
    #[serde(flatten)]
    pub state: RecordState,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckpointView {
    pub daily: Option<CheckpointDaily>,
    pub next: Option<Occurrence>,
    pub log: Vec<OccurrenceRecord>,
}

/// `Number.isSafeInteger` on a JSON value.
pub(crate) fn safe_int(v: Option<&Value>) -> Option<i64> {
    const MAX: i64 = 9_007_199_254_740_991;
    let v = v?;
    if let Some(i) = v.as_i64() {
        return (-MAX..=MAX).contains(&i).then_some(i);
    }
    let f = v.as_f64()?;
    (f.fract() == 0.0 && f.abs() <= MAX as f64).then_some(f as i64)
}

fn read_record(x: &Value) -> Option<OccurrenceRecord> {
    let r = x.as_object()?;
    parse_occurrence_value(r.get("id"))?;
    let due = safe_int(r.get("due"))?;
    let id = r.get("id")?.as_str()?.to_owned();
    let state = match r.get("state").and_then(Value::as_str)? {
        "open" => RecordState::Open,
        "answered" => RecordState::Answered {
            seq: safe_int(r.get("seq"))?,
        },
        "missed" => RecordState::Missed {
            why: serde_json::from_value(r.get("why")?.clone()).ok()?,
        },
        _ => return None,
    };
    Some(OccurrenceRecord { id, due, state })
}

pub fn read_checkpoint_view(x: &Value) -> Option<CheckpointView> {
    let v = x.as_object()?;
    let next = v.get("next").and_then(Value::as_object).and_then(|n| {
        parse_occurrence_value(n.get("id"))?;
        Some(Occurrence {
            id: n.get("id")?.as_str()?.to_owned(),
            due: safe_int(n.get("due"))?,
        })
    });
    let daily = v
        .get("daily")
        .filter(|d| well_formed_daily(d))
        .and_then(|d| serde_json::from_value(d.clone()).ok());
    let log = v
        .get("log")
        .and_then(Value::as_array)
        .map(|l| l.iter().filter_map(read_record).collect())
        .unwrap_or_default();
    Some(CheckpointView { daily, next, log })
}
