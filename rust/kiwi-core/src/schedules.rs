//! Scheduled tasks kept as channel facts, and when they run.
//! Port of `packages/core/src/schedules.ts` and `schedule-trust.ts`.

use std::borrow::Cow;

use indexmap::IndexMap;
use jiff::tz::TimeZone;
use serde::{Deserialize, Serialize};

use crate::checkpoint_schedule::{
    civil_from_days, date_text, due_on_in, local_date, noon_utc, read_at, wall_at, zone,
};
use crate::js;

pub const SCHEDULE_FACT: &str = "schedule.";
pub const RAN_FACT: &str = "schedule-ran.";
pub const SCHEDULE_PROMPT_MAX: usize = 4_000;

const DAY_MS: i64 = 86_400_000;
const HOUR_MS: i64 = 3_600_000;
const HOURS_AROUND: i64 = 3;
/// How late a run may still start.
pub const LATE_MS: i64 = 6 * HOUR_MS;

/// What a schedule needs from a channel fact.
pub trait FactLike {
    fn value(&self) -> &str;
    fn ts(&self) -> Option<i64> {
        None
    }
    fn by(&self) -> Option<&str> {
        None
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Day {
    Sun,
    Mon,
    Tue,
    Wed,
    Thu,
    Fri,
    Sat,
}

pub const DAYS: [Day; 7] = [
    Day::Sun,
    Day::Mon,
    Day::Tue,
    Day::Wed,
    Day::Thu,
    Day::Fri,
    Day::Sat,
];
const WEEKDAYS: [Day; 5] = [Day::Mon, Day::Tue, Day::Wed, Day::Thu, Day::Fri];

impl Day {
    pub fn as_str(self) -> &'static str {
        match self {
            Day::Sun => "sun",
            Day::Mon => "mon",
            Day::Tue => "tue",
            Day::Wed => "wed",
            Day::Thu => "thu",
            Day::Fri => "fri",
            Day::Sat => "sat",
        }
    }

    pub fn parse(s: &str) -> Option<Day> {
        DAYS.into_iter().find(|d| d.as_str() == s)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum When {
    Daily {
        days: Vec<Day>,
        at: String,
        tz: String,
    },
    Hourly {
        minute: u32,
        tz: String,
    },
}

impl When {
    pub fn tz(&self) -> &str {
        match self {
            When::Daily { tz, .. } | When::Hourly { tz, .. } => tz,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Schedule {
    pub name: String,
    pub when: When,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub off: bool,
}

/// `^[a-z0-9][a-z0-9-]{0,39}$`
pub fn is_schedule_name(v: &str) -> bool {
    let b = v.as_bytes();
    !b.is_empty()
        && b.len() <= 40
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

pub fn schedule_name_of(raw: &str) -> String {
    let lower = js::lower(js::trim(raw));
    let mut out = String::new();
    for c in lower.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
        } else if !out.ends_with('-') || out.is_empty() {
            out.push('-');
        }
    }
    out.trim_matches('-').chars().take(40).collect()
}

fn read_days(word: &str) -> Option<Vec<Day>> {
    match word {
        "daily" => return Some(DAYS.to_vec()),
        "weekdays" => return Some(WEEKDAYS.to_vec()),
        "weekends" => return Some(vec![Day::Sat, Day::Sun]),
        _ => {}
    }
    let picked: Vec<Day> = word
        .split(',')
        .map(|d| Day::parse(js::slice_to(d, 3)))
        .collect::<Option<_>>()?;
    Some(DAYS.into_iter().filter(|d| picked.contains(d)).collect())
}

/// `:MM`, 00 to 59.
fn read_minute(s: &str) -> Option<u32> {
    let b = s.as_bytes();
    if b.len() != 3
        || b[0] != b':'
        || !b[1].is_ascii_digit()
        || !b[2].is_ascii_digit()
        || b[1] > b'5'
    {
        return None;
    }
    Some(u32::from(b[1] - b'0') * 10 + u32::from(b[2] - b'0'))
}

pub fn read_when(text: &str, fallback_tz: &str) -> Option<When> {
    let lowered = js::lower(js::trim(text));
    let words: Vec<&str> = js::words(&lowered).collect();
    let tz_word = words.iter().find(|w| w.starts_with("tz="));
    let tz: String = match tz_word {
        Some(tw) => {
            let orig = js::words(js::trim(text)).find(|w| js::lower(w) == **tw)?;
            orig.chars().skip(3).collect()
        }
        None => fallback_tz.to_owned(),
    };
    zone(&tz)?;
    let rest: Vec<&str> = words
        .iter()
        .copied()
        .filter(|w| !w.starts_with("tz="))
        .collect();
    if rest.first() == Some(&"hourly") && rest.len() == 2 {
        return read_minute(rest[1]).map(|minute| When::Hourly { minute, tz });
    }
    let parts: Vec<&str> = if rest.len() == 1 && read_at(rest[0]).is_some() {
        vec!["daily", rest[0]]
    } else {
        rest
    };
    let (day_word, at) = match parts.as_slice() {
        [d, a] if !d.is_empty() && !a.is_empty() => (*d, *a),
        _ => return None,
    };
    read_at(at)?;
    let days = read_days(day_word)?;
    (!days.is_empty()).then(|| When::Daily {
        days,
        at: at.to_owned(),
        tz,
    })
}

fn join_days(days: &[Day]) -> String {
    days.iter()
        .map(|d| d.as_str())
        .collect::<Vec<_>>()
        .join(",")
}

pub fn when_text(w: &When) -> String {
    match w {
        When::Hourly { minute, tz } => format!("hourly :{minute:02} tz={tz}"),
        When::Daily { days, at, tz } => {
            let joined = join_days(days);
            let days = if days.len() == 7 {
                "daily".to_owned()
            } else if joined == join_days(&WEEKDAYS) {
                "weekdays".to_owned()
            } else if joined == "sun,sat" {
                "weekends".to_owned()
            } else {
                joined
            };
            format!("{days} {at} tz={tz}")
        }
    }
}

/// `/(^|\s)off$/`
fn ends_off(head: &str) -> bool {
    match head.strip_suffix("off") {
        Some(before) => before.is_empty() || before.ends_with(js::is_space),
        None => false,
    }
}

pub fn read_schedule(name: &str, value: &str) -> Option<Schedule> {
    if !is_schedule_name(name) {
        return None;
    }
    let (head, prompt) = value.split_once('|')?;
    let head = js::trim(head);
    let prompt = js::trim(prompt);
    let off = ends_off(head);
    let head: Cow<str> = if off {
        Cow::Owned(js::trim_end(&head[..head.len() - 3]).to_owned())
    } else {
        Cow::Borrowed(head)
    };
    let when = read_when(&head, "UTC")?;
    if prompt.is_empty() || js::len(prompt) > SCHEDULE_PROMPT_MAX {
        return None;
    }
    Some(Schedule {
        name: name.to_owned(),
        when,
        prompt: prompt.to_owned(),
        off,
    })
}

pub fn schedule_text(when: &When, prompt: &str, off: bool) -> String {
    format!(
        "{}{} | {}",
        when_text(when),
        if off { " off" } else { "" },
        js::trim(prompt)
    )
}

/// A schedule's when, words and pause, without its name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScheduleEdit {
    pub when: When,
    pub prompt: String,
    pub off: bool,
}

pub fn edited_schedule(
    was_off: Option<bool>,
    when: When,
    prompt: &str,
) -> Result<ScheduleEdit, String> {
    let what = js::trim(prompt);
    if what.is_empty() {
        return Err("say what the orchestrator should do each time".to_owned());
    }
    let n = js::len(what);
    if n > SCHEDULE_PROMPT_MAX {
        return Err(format!(
            "the task is {n} characters, over the {SCHEDULE_PROMPT_MAX} a scheduled task holds: put the details in project memory and point to them"
        ));
    }
    Ok(ScheduleEdit {
        when,
        prompt: what.to_owned(),
        off: was_off.unwrap_or(false),
    })
}

pub fn schedules_of<F: FactLike>(facts: &IndexMap<String, F>) -> Vec<Schedule> {
    let mut out: Vec<Schedule> = facts
        .iter()
        .filter_map(|(key, f)| read_schedule(key.strip_prefix(SCHEDULE_FACT)?, f.value()))
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Run {
    pub id: String,
    pub due: i64,
}

fn date_of_ms(t: i64) -> String {
    let (y, m, d) = civil_from_days(t.div_euclid(DAY_MS));
    date_text(y, m, d)
}

fn day_of(date: &str) -> Day {
    // 1970-01-01 was a Thursday.
    DAYS[(noon_utc(date).div_euclid(DAY_MS) + 4).rem_euclid(7) as usize]
}

fn runs_around(w: &When, now: i64, back: i64, ahead: i64) -> Vec<Run> {
    let tz: TimeZone = zone(w.tz()).unwrap_or(TimeZone::UTC);
    let mut out: Vec<Run> = Vec::new();
    match w {
        When::Hourly { minute, .. } => {
            let base = now.div_euclid(HOUR_MS) * HOUR_MS;
            for h in -(back * 24).min(HOURS_AROUND)..=(ahead * 24).min(HOURS_AROUND) {
                let t = base + h * HOUR_MS;
                let wall = wall_at(&tz, t);
                let date = date_text(wall.y, wall.mo, wall.d);
                let at = format!("{:02}:{minute:02}", wall.h);
                if let Some(due) =
                    due_on_in(&date, &at, &tz).filter(|&due| !out.iter().any(|r| r.due == due))
                {
                    out.push(Run {
                        id: format!("{date}T{at}"),
                        due,
                    });
                }
            }
        }
        When::Daily { days, at, .. } => {
            let today = noon_utc(&local_date(&tz, now));
            for d in -back..=ahead {
                let date = date_of_ms(today + d * DAY_MS);
                if !days.contains(&day_of(&date)) {
                    continue;
                }
                let id = format!("{date}T{at}");
                if let Some(due) =
                    due_on_in(&date, at, &tz).filter(|_| !out.iter().any(|r| r.id == id))
                {
                    out.push(Run { id, due });
                }
            }
        }
    }
    out.sort_by_key(|r| r.due);
    out
}

pub fn last_run(w: &When, now: i64) -> Option<Run> {
    runs_around(w, now, 8, 0)
        .into_iter()
        .rfind(|r| r.due <= now)
}

pub fn next_run(w: &When, now: i64) -> Option<Run> {
    runs_around(w, now, 0, 8).into_iter().find(|r| r.due > now)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DueSchedule {
    pub schedule: Schedule,
    pub run: Run,
}

pub fn due_schedules<F: FactLike>(facts: &IndexMap<String, F>, now: i64) -> Vec<DueSchedule> {
    let mut out = Vec::new();
    for s in schedules_of(facts) {
        if s.off {
            continue;
        }
        let Some(run) = last_run(&s.when, now) else {
            continue;
        };
        if now - run.due > LATE_MS {
            continue;
        }
        let since = facts
            .get(&format!("{SCHEDULE_FACT}{}", s.name))
            .and_then(FactLike::ts)
            .unwrap_or(0);
        if run.due < since {
            continue;
        }
        if facts
            .get(&format!("{RAN_FACT}{}", s.name))
            .map(FactLike::value)
            == Some(run.id.as_str())
        {
            continue;
        }
        out.push(DueSchedule { schedule: s, run });
    }
    out.sort_by_key(|d| d.run.due);
    out
}

pub fn scheduled_text(s: &Schedule, run: &Run, mc: &str) -> String {
    format!(
        "Scheduled task \"{}\" ({}, this run {}) is due. A person set it up to run on its own, so do it now as if they had just asked in your chat, then post the result there: {}\n\n(`{mc} schedule` lists every scheduled task.)",
        s.name,
        when_text(&s.when),
        run.id,
        s.prompt
    )
}

// ---- schedule-trust.ts ----

/// Who set a fact, as the trust check sees them.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Setter<'a> {
    pub kind: Option<&'a str>,
    pub owner: bool,
    pub active: bool,
}

pub fn sets_schedules(by: Option<&str>, setter: Option<&Setter>, lead: Option<&str>) -> bool {
    let Some(by) = by else { return false };
    Some(by) == lead || setter.is_some_and(|s| s.active && (s.kind == Some("human") || s.owner))
}

/// The facts with every schedule a person or the lead didn't set left out.
/// Borrows the map unchanged when every schedule is trusted.
pub fn peoples_schedules<'f, 's, F: FactLike + Clone>(
    facts: &'f IndexMap<String, F>,
    setter_of: impl Fn(&str) -> Option<Setter<'s>>,
    lead: Option<&str>,
) -> Cow<'f, IndexMap<String, F>> {
    let trusted = |f: &F| {
        let by = f.by();
        let setter = by.and_then(&setter_of);
        sets_schedules(by, setter.as_ref(), lead)
    };
    if !facts
        .iter()
        .any(|(k, f)| k.starts_with(SCHEDULE_FACT) && !trusted(f))
    {
        return Cow::Borrowed(facts);
    }
    Cow::Owned(
        facts
            .iter()
            .filter(|(k, f)| !k.starts_with(SCHEDULE_FACT) || trusted(f))
            .map(|(k, f)| (k.clone(), f.clone()))
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    //! Ported from test/schedules.test.ts, schedules-dst.test.ts and schedule-trust.test.ts.
    use super::*;

    const SP: &str = "America/Sao_Paulo";

    fn at(iso: &str) -> i64 {
        iso.parse::<jiff::Timestamp>().unwrap().as_millisecond()
    }
    fn when(text: &str) -> When {
        read_when(text, "UTC").unwrap_or_else(|| panic!("can't read {text}"))
    }
    fn run(id: &str, iso: &str) -> Option<Run> {
        Some(Run {
            id: id.into(),
            due: at(iso),
        })
    }

    #[derive(Clone)]
    struct F {
        value: String,
        ts: Option<i64>,
        by: Option<&'static str>,
    }
    impl FactLike for F {
        fn value(&self) -> &str {
            &self.value
        }
        fn ts(&self) -> Option<i64> {
            self.ts
        }
        fn by(&self) -> Option<&str> {
            self.by
        }
    }
    fn f(value: &str, ts: i64, by: Option<&'static str>) -> F {
        F {
            value: value.into(),
            ts: Some(ts),
            by,
        }
    }

    #[test]
    fn whens_read_and_write_back() {
        assert_eq!(
            read_when(&format!("weekdays 09:00 tz={SP}"), "UTC"),
            Some(When::Daily {
                days: WEEKDAYS.to_vec(),
                at: "09:00".into(),
                tz: SP.into()
            })
        );
        assert_eq!(
            when_text(&when(&format!("weekdays 09:00 tz={SP}"))),
            format!("weekdays 09:00 tz={SP}")
        );
        assert_eq!(when_text(&when("09:30")), "daily 09:30 tz=UTC");
        assert_eq!(
            when_text(&when("Friday,monday 14:00")),
            "mon,fri 14:00 tz=UTC"
        );
        assert_eq!(when_text(&when("hourly :15")), "hourly :15 tz=UTC");
        assert_eq!(read_when("weekdays 25:00", "UTC"), None);
        assert_eq!(read_when("someday 09:00", "UTC"), None);
        assert_eq!(read_when("daily 09:00 tz=Mars/Base", "UTC"), None);
    }

    #[test]
    fn a_schedule_is_when_bar_prompt_with_off_for_paused() {
        let s = read_schedule(
            "triage",
            &format!("weekdays 09:00 tz={SP} off | Triage new GitHub issues"),
        )
        .unwrap();
        assert_eq!(
            s,
            Schedule {
                name: "triage".into(),
                when: when(&format!("weekdays 09:00 tz={SP}")),
                prompt: "Triage new GitHub issues".into(),
                off: true
            }
        );
        assert_eq!(
            schedule_text(&s.when, &s.prompt, s.off),
            format!("weekdays 09:00 tz={SP} off | Triage new GitHub issues")
        );
        assert_eq!(read_schedule("triage", "weekdays 09:00"), None);
        assert_eq!(read_schedule("Bad Name", "daily 09:00 | x"), None);
    }

    #[test]
    fn last_and_next_follow_the_zone_and_skip_days() {
        let w = when(&format!("weekdays 09:00 tz={SP}"));
        let fri_evening = at("2026-12-11T23:00:00Z");
        assert_eq!(
            last_run(&w, fri_evening),
            run("2026-12-11T09:00", "2026-12-11T12:00:00Z")
        );
        assert_eq!(
            next_run(&w, fri_evening),
            run("2026-12-14T09:00", "2026-12-14T12:00:00Z")
        );
        let h = when("hourly :15 tz=UTC");
        assert_eq!(
            next_run(&h, at("2026-12-14T10:20:00Z")).map(|r| r.due),
            Some(at("2026-12-14T11:15:00Z"))
        );
    }

    #[test]
    fn hourly_steps_over_a_clock_change_and_keeps_half_hour_zones() {
        let ny = when("hourly :30 tz=America/New_York");
        let before_spring = at("2026-03-08T06:50:00Z");
        assert_eq!(
            last_run(&ny, before_spring),
            run("2026-03-08T01:30", "2026-03-08T06:30:00Z")
        );
        assert_eq!(
            next_run(&ny, before_spring),
            run("2026-03-08T03:30", "2026-03-08T07:30:00Z")
        );
        let india = when("hourly :00 tz=Asia/Kolkata");
        assert_eq!(
            next_run(&india, at("2026-12-14T10:20:00Z")),
            run("2026-12-14T16:00", "2026-12-14T10:30:00Z")
        );
        assert_eq!(
            last_run(&india, at("2026-12-14T10:20:00Z")),
            run("2026-12-14T15:00", "2026-12-14T09:30:00Z")
        );
    }

    #[test]
    fn daily_around_daylight_saving() {
        let saturday_late = at("2026-03-08T04:30:00Z");
        assert_eq!(
            next_run(&when("daily 09:00 tz=America/New_York"), saturday_late),
            run("2026-03-08T09:00", "2026-03-08T13:00:00Z")
        );
        assert_eq!(
            next_run(&when("sun 09:00 tz=America/New_York"), saturday_late).map(|r| r.id),
            Some("2026-03-08T09:00".into())
        );
        let monday_early = at("2026-03-09T04:10:00Z");
        assert_eq!(
            last_run(&when("daily 23:50 tz=America/New_York"), monday_early),
            run("2026-03-08T23:50", "2026-03-09T03:50:00Z")
        );
        let fall = at("2026-11-02T05:10:00Z");
        assert_eq!(
            last_run(&when("daily 23:50 tz=America/New_York"), fall).map(|r| r.id),
            Some("2026-11-01T23:50".into())
        );
        assert_eq!(
            next_run(
                &when("daily 09:00 tz=America/New_York"),
                at("2026-10-31T23:00:00Z")
            )
            .map(|r| r.id),
            Some("2026-11-01T09:00".into())
        );
    }

    fn facts(ran: Option<&str>) -> IndexMap<String, F> {
        let set = at("2026-12-01T00:00:00Z");
        let mut m = IndexMap::new();
        m.insert(
            "schedule.triage".into(),
            f(
                &format!("weekdays 09:00 tz={SP} | Triage new GitHub issues"),
                set,
                Some("jow"),
            ),
        );
        m.insert(
            "schedule.paused".into(),
            f(
                &format!("daily 09:00 tz={SP} off | never"),
                set,
                Some("jow"),
            ),
        );
        if let Some(r) = ran {
            m.insert("schedule-ran.triage".into(), f(r, set, None));
        }
        m
    }

    #[test]
    fn due_once_after_its_time() {
        let mon = at("2026-12-14T12:05:00Z");
        let names = |d: Vec<DueSchedule>| {
            d.into_iter()
                .map(|d| (d.schedule.name, d.run.id))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            names(due_schedules(&facts(None), mon)),
            vec![("triage".to_string(), "2026-12-14T09:00".to_string())]
        );
        assert!(due_schedules(&facts(Some("2026-12-14T09:00")), mon).is_empty());
        assert!(due_schedules(&facts(None), at("2026-12-14T19:00:00Z")).is_empty());
        let mut fresh = IndexMap::new();
        fresh.insert(
            "schedule.triage".to_string(),
            f(
                &format!("weekdays 09:00 tz={SP} | x"),
                at("2026-12-14T12:30:00Z"),
                None,
            ),
        );
        assert!(due_schedules(&fresh, at("2026-12-14T12:40:00Z")).is_empty());
    }

    #[test]
    fn edits_keep_a_pause_and_refuse_what_cant_be_read_back() {
        let w = when(&format!("weekdays 10:00 tz={SP}"));
        assert_eq!(
            edited_schedule(Some(true), w.clone(), "Triage"),
            Ok(ScheduleEdit {
                when: w.clone(),
                prompt: "Triage".into(),
                off: true
            })
        );
        assert_eq!(
            edited_schedule(Some(false), w.clone(), "Triage"),
            Ok(ScheduleEdit {
                when: w.clone(),
                prompt: "Triage".into(),
                off: false
            })
        );
        assert_eq!(
            edited_schedule(None, w.clone(), "  Triage  ").map(|e| e.prompt),
            Ok("Triage".into())
        );
        let long = "x".repeat(SCHEDULE_PROMPT_MAX + 1);
        assert_eq!(read_schedule("t", &format!("daily 09:00 | {long}")), None);
        assert!(edited_schedule(None, w.clone(), &long).is_err());
        assert!(edited_schedule(None, w.clone(), "   ").is_err());
        let fits = edited_schedule(None, w, &"x".repeat(SCHEDULE_PROMPT_MAX)).unwrap();
        assert_eq!(
            read_schedule("t", &schedule_text(&fits.when, &fits.prompt, fits.off))
                .map(|s| s.prompt.len()),
            Some(SCHEDULE_PROMPT_MAX)
        );
    }

    fn setter(by: &str) -> Option<Setter<'static>> {
        match by {
            "jow" | "gone" => Some(Setter {
                kind: Some("human"),
                owner: false,
                active: by == "jow",
            }),
            "owner-seat" => Some(Setter {
                kind: Some("agent"),
                owner: true,
                active: true,
            }),
            "atlas" | "ivy" => Some(Setter {
                kind: Some("agent"),
                owner: false,
                active: true,
            }),
            _ => None,
        }
    }

    #[test]
    fn only_people_the_owner_and_the_lead_set_schedules() {
        let lead = Some("atlas");
        for (by, ok) in [
            ("jow", true),
            ("owner-seat", true),
            ("atlas", true),
            ("ivy", false),
            ("gone", false),
            ("stranger", false),
        ] {
            assert_eq!(
                sets_schedules(Some(by), setter(by).as_ref(), lead),
                ok,
                "{by}"
            );
        }
        assert!(!sets_schedules(None, None, lead));
    }

    #[test]
    fn another_agents_schedule_is_dropped_and_the_rest_kept() {
        let set = at("2026-12-01T00:00:00Z");
        let fact = |by| {
            f(
                &format!("weekdays 09:00 tz={SP} | Triage new GitHub issues"),
                set,
                Some(by),
            )
        };
        let mut facts = IndexMap::new();
        facts.insert("schedule.mine".to_string(), fact("jow"));
        facts.insert("schedule.sneaky".to_string(), fact("ivy"));
        facts.insert("note.x".to_string(), f("kept", set, Some("ivy")));
        let kept = peoples_schedules(&facts, setter, Some("atlas"));
        assert_eq!(
            schedules_of(&kept)
                .into_iter()
                .map(|s| s.name)
                .collect::<Vec<_>>(),
            vec!["mine"]
        );
        assert_eq!(kept.get("note.x").map(|f| f.value.as_str()), Some("kept"));
        let mut only = IndexMap::new();
        only.insert("schedule.mine".to_string(), fact("jow"));
        assert!(matches!(
            peoples_schedules(&only, setter, Some("atlas")),
            Cow::Borrowed(_)
        ));
    }
}
