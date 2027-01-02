use jiff::civil::{Date, Time};
use jiff::tz::{TimeZone, offset};
use jiff::{Timestamp, ToSpan};

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Reason {
    Limit { until: Option<String> },
    SignedOut,
    Content,
    Unreachable,
    OwnTurn,
    Unknown,
}

const SPENT: &[&str] = &[
    "usage limit",
    "quota",
    "out of credits",
    "insufficient credits",
    "credit balance",
    "hit your limit",
    "reached your limit",
];
const RATE: &[&str] = &["rate limit", "rate limited", "too many requests"];
const CONTENT: &[&str] = &[
    "content policy",
    "content rules",
    "content filter",
    "content management policy",
    "usage policy",
    "usage policies",
    "flagged as",
    "flagged for",
    "was flagged",
    "been flagged",
];
const SIGNED_OUT: &[&str] = &[
    "not signed in",
    "not logged in",
    "run /login",
    "sign in again",
    "log in again",
    "login required",
    "unauthorized",
    "unauthenticated",
    "authentication error",
    "authentication failed",
    "authentication required",
    "invalid api key",
    "incorrect api key",
    "token has expired",
    "token expired",
];
const UNREACHABLE: &[&str] = &[
    "overloaded",
    "connection error",
    "connection refused",
    "connection reset",
    "connection closed",
    "connection timed out",
    "request timed out",
    "stream disconnected",
    "network error",
    "network is unreachable",
    "could not resolve",
    "getaddrinfo",
    "enotfound",
    "econnrefused",
    "econnreset",
    "etimedout",
    "fetch failed",
    "service unavailable",
    "bad gateway",
    "gateway timeout",
    "internal server error",
];

const NOTICES: &[&str] = &[
    "individual quota reached",
    "quota reached",
    "quota exceeded",
    "usage limit reached",
    "claude usage limit reached",
    "rate limit reached",
    "rate limit exceeded",
    "out of credits",
    "insufficient credits",
    "credit balance is too low",
];
const NOTICE_STARTS: &[&str] = &[
    "you've hit your ",
    "you've reached your ",
    "you have hit your ",
    "you have reached your ",
];
const NOTICE_MAX: usize = 300;
const CLAUSE_MAX: usize = 60;
const UNTIL_MAX_MS: i64 = 62 * 24 * 60 * 60 * 1000;

fn plain(text: &str) -> String {
    text.to_lowercase()
        .replace('\u{2019}', "'")
        .replace('_', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn says(low: &str, words: &[&str]) -> bool {
    let within = |c: Option<char>| c.is_some_and(char::is_alphanumeric);
    words.iter().any(|w| {
        low.match_indices(w).any(|(i, _)| {
            !within(low[..i].chars().next_back()) && !within(low[i + w.len()..].chars().next())
        })
    })
}

fn status(low: &str, codes: &[&str]) -> bool {
    codes.iter().any(|code| {
        ["status", "error", "code", "http"].iter().any(|before| {
            says(
                low,
                &[&format!("{before} {code}"), &format!("{before}: {code}")],
            )
        })
    })
}

fn too_many(low: &str) -> bool {
    status(low, &["429"]) || says(low, &["(429)"])
}

fn spent(low: &str) -> bool {
    (says(low, SPENT) && !says(low, &["disk quota"]))
        || (says(low, &["limit exhausted"]) && too_many(low))
}

fn until(text: &str, now: i64) -> Option<String> {
    zoned(text, now).map(|at| at.strftime("%Y-%m-%d %H:%M UTC").to_string())
}

fn zoned(text: &str, now: i64) -> Option<Timestamp> {
    text.split(|c: char| !(c.is_ascii_alphanumeric() || "-:.+".contains(c)))
        .map(|word| word.trim_matches(|c: char| !c.is_ascii_alphanumeric()))
        .find_map(|word| {
            let at = if word.len() == 10 && word.bytes().all(|b| b.is_ascii_digit()) {
                Timestamp::from_second(word.parse().ok()?).ok()?
            } else {
                word.parse::<Timestamp>().ok()?
            };
            is_ahead(at.as_millisecond(), now).then_some(at)
        })
}

fn is_ahead(at: i64, now: i64) -> bool {
    at > now && at - now <= UNTIL_MAX_MS
}

pub(crate) fn limit_ends(text: &str, now: i64, here: &TimeZone) -> Vec<i64> {
    if let Some(at) = zoned(text, now) {
        return vec![at.as_millisecond()];
    }
    let words: Vec<&str> = text
        .split(|c: char| !(c.is_ascii_alphanumeric() || "-:./+_".contains(c)))
        .map(|word| word.trim_matches(|c: char| !c.is_ascii_alphanumeric()))
        .filter(|word| !word.is_empty())
        .collect();
    let mut places = words.iter().filter(|word| word.contains('/'));
    let named = places.find_map(|word| TimeZone::get(word).ok());
    let here = named.as_ref().unwrap_or(here);
    let mut ends = Vec::new();
    for (i, word) in words.iter().enumerate() {
        let (before, after) = (&words[..i], &words[i + 1..]);
        if let Some((day, time)) = day_and_time(word, after) {
            let utc = after.get(1).is_some_and(|w| matches!(*w, "UTC" | "GMT"));
            let zones = match (utc, &named) {
                (true, _) => vec![TimeZone::UTC],
                (false, Some(zone)) => vec![zone.clone()],
                (false, None) => vec![here.clone(), TimeZone::UTC, TimeZone::fixed(offset(8))],
            };
            ends.extend(zones.iter().filter_map(|zone| moment(day, time, zone)));
        } else if let Some(time) = clock(word, after) {
            ends.extend(match day_in_words(before) {
                Some(day) => moment(day, time, here),
                None => next_time(time, now, here),
            });
        } else if word.eq_ignore_ascii_case("in") {
            ends.extend(span(after).map(|ms| now.saturating_add(ms)));
        }
    }
    ends.retain(|at| is_ahead(*at, now));
    ends.sort_unstable();
    ends.dedup();
    ends
}

fn moment(day: Date, time: Time, zone: &TimeZone) -> Option<i64> {
    let at = day.to_datetime(time).to_zoned(zone.clone()).ok()?;
    Some(at.timestamp().as_millisecond())
}

fn next_time(time: Time, now: i64, here: &TimeZone) -> Option<i64> {
    let today = Timestamp::from_millisecond(now)
        .ok()?
        .to_zoned(here.clone())
        .date();
    let days = [today, today.checked_add(1.day()).ok()?];
    days.iter()
        .filter_map(|day| moment(*day, time, here))
        .find(|at| *at > now)
}

fn day_and_time(word: &str, after: &[&str]) -> Option<(Date, Time)> {
    (word.len() == 10).then_some(())?;
    let time = after.first().filter(|w| w.contains(':'))?;
    Some((word.parse().ok()?, time.parse().ok()?))
}

fn clock(word: &str, after: &[&str]) -> Option<Time> {
    let word = word.to_ascii_lowercase();
    let next = after
        .first()
        .map(|w| w.to_ascii_lowercase())
        .unwrap_or_default();
    let (digits, pm) = match (word.strip_suffix("am"), word.strip_suffix("pm")) {
        (Some(digits), _) => (digits, false),
        (_, Some(digits)) => (digits, true),
        _ => (word.as_str(), matches!(next.as_str(), "pm" | "p.m")),
    };
    let marked = digits.len() < word.len() || matches!(next.as_str(), "am" | "pm" | "a.m" | "p.m");
    let (hour, minute) = digits.split_once(':').unwrap_or((digits, "0"));
    let (hour, minute): (i8, i8) = (hour.parse().ok()?, minute.parse().ok()?);
    (marked && (1..=12).contains(&hour)).then_some(())?;
    Time::new(hour % 12 + if pm { 12 } else { 0 }, minute, 0, 0).ok()
}

fn day_in_words(before: &[&str]) -> Option<Date> {
    const MONTHS: [&str; 12] = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ];
    let [.., month, day, year] = before else {
        return None;
    };
    let month = month.to_ascii_lowercase();
    let month = MONTHS.iter().position(|m| month.starts_with(m))? + 1;
    let day = day.trim_end_matches(|c: char| c.is_ascii_alphabetic());
    Date::new(
        year.parse().ok()?,
        i8::try_from(month).ok()?,
        day.parse().ok()?,
    )
    .ok()
}

fn span(after: &[&str]) -> Option<i64> {
    let mut ms: Option<i64> = None;
    let mut words = after.iter();
    while let Some(word) = words.next() {
        let digits = word.bytes().take_while(u8::is_ascii_digit).count();
        let Ok(n) = word[..digits].parse::<i64>() else {
            break;
        };
        let unit = match &word[digits..] {
            "" => words.next().copied().unwrap_or_default(),
            unit => unit,
        };
        let seconds = match unit.to_ascii_lowercase().as_str() {
            "d" | "day" | "days" => 86_400,
            "h" | "hr" | "hrs" | "hour" | "hours" => 3_600,
            "m" | "min" | "mins" | "minute" | "minutes" => 60,
            "s" | "sec" | "secs" | "second" | "seconds" => 1,
            _ => break,
        };
        ms = Some(
            ms.unwrap_or(0)
                .saturating_add(n.saturating_mul(seconds * 1_000)),
        );
    }
    ms
}

fn notice(said: &str) -> bool {
    let low = plain(said);
    let low = low.trim_start_matches(|c: char| !c.is_alphanumeric());
    if low.chars().count() > NOTICE_MAX {
        return false;
    }
    let clause = low
        .split([
            '.', ',', ';', ':', '!', '|', '(', '\u{b7}', '\u{2014}', '\u{2013}',
        ])
        .next()
        .unwrap_or_default()
        .trim();
    NOTICES.contains(&clause)
        || (clause.len() <= CLAUSE_MAX
            && clause.ends_with(" limit")
            && NOTICE_STARTS.iter().any(|s| clause.starts_with(s)))
}
pub(crate) fn limit_in_answer(said: Option<&str>, now: i64) -> Option<Reason> {
    let said = said.filter(|s| notice(s))?;
    Some(Reason::Limit {
        until: until(said, now),
    })
}
pub(crate) fn why_failed(error: Option<&str>, now: i64) -> (Reason, bool) {
    let text = error.unwrap_or_default();
    let low = plain(text);
    if text == kiwi_harness::acp::BUSY_TOO_LONG {
        return (Reason::OwnTurn, true);
    }
    let spent = spent(&low);
    let reason = if spent || says(&low, RATE) || too_many(&low) {
        Reason::Limit {
            until: until(text, now),
        }
    } else if says(&low, CONTENT) {
        Reason::Content
    } else if says(&low, SIGNED_OUT) || status(&low, &["401"]) {
        Reason::SignedOut
    } else if says(&low, UNREACHABLE) || status(&low, &["500", "502", "503", "504", "529"]) {
        Reason::Unreachable
    } else {
        Reason::Unknown
    };
    (reason, spent)
}

impl Reason {
    pub(crate) fn words(&self, agent: &str) -> String {
        match self {
            Reason::Limit { until: Some(at) } => format!("usage limit reached until {at}"),
            Reason::Limit { until: None } => "usage limit reached".into(),
            Reason::SignedOut => "not signed in".into(),
            Reason::Content => "refused by the provider's content rules".into(),
            Reason::Unreachable => "provider or network not reachable".into(),
            Reason::OwnTurn => {
                "busy for a long time with work it started itself, and it takes no messages meanwhile"
                    .into()
            }
            Reason::Unknown => format!(
                "its turns fail for a reason Kiwi doesn't know; the log on its computer is agents/logs/{agent}.log in Kiwi's folder"
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_766_400_000_000;

    #[test]
    fn a_failed_turn_gets_one_of_the_fixed_reasons() {
        let limit = Reason::Limit { until: None };
        for (text, reason, spent) in [
            (
                "You've hit your usage limit. Try again at 5:01 PM.",
                &limit,
                true,
            ),
            ("error: insufficient_quota", &limit, true),
            ("Credit balance is too low", &limit, true),
            ("last status: 429 Too Many Requests", &limit, false),
            (
                "API Error: Request rejected (429) \u{b7} [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2027-01-07 22:15:03][0]",
                &limit,
                true,
            ),
            ("API Error: Request rejected (429)", &limit, false),
            ("Your prompt was flagged as a risk", &Reason::Content, false),
            ("It goes against our Usage Policy", &Reason::Content, false),
            ("initialize: not signed in", &Reason::SignedOut, false),
            ("unexpected status 401", &Reason::SignedOut, false),
            ("Please run /login", &Reason::SignedOut, false),
            ("API Error: 529 Overloaded", &Reason::Unreachable, false),
            ("API Error: Connection error.", &Reason::Unreachable, false),
            (kiwi_harness::acp::BUSY_TOO_LONG, &Reason::OwnTurn, true),
            (
                "session/prompt: another turn is already in progress",
                &Reason::Unknown,
                false,
            ),
            ("max turns", &Reason::Unknown, false),
            ("disk quota exceeded", &Reason::Unknown, false),
            ("read 429 lines", &Reason::Unknown, false),
            ("retry limit exhausted", &Reason::Unknown, false),
            ("heap exhausted", &Reason::Unknown, false),
        ] {
            assert_eq!(
                why_failed(Some(text), NOW),
                (reason.clone(), spent),
                "{text}"
            );
        }
        assert_eq!(why_failed(None, NOW), (Reason::Unknown, false));
    }

    #[test]
    fn a_limit_carries_its_end_only_when_the_provider_gave_a_date() {
        let ends = |text: &str| match why_failed(Some(text), NOW).0 {
            Reason::Limit { until } => until,
            other => panic!("{other:?}"),
        };
        let at = Some("2025-12-23 05:30 UTC".to_string());
        assert_eq!(ends("Claude usage limit reached|1766467800"), at);
        assert_eq!(ends("usage limit, resets 2025-12-23T05:30:00Z."), at);
        assert_eq!(ends("usage limit, resets 2025-12-23T02:30:00-03:00"), at);
        for none in [
            "resets 5pm",
            "id 9999999999",
            "since 2025-12-01T00:00:00Z",
            "in 72h",
        ] {
            assert_eq!(ends(&format!("usage limit, {none}")), None, "{none}");
        }
    }

    #[test]
    fn every_way_to_name_the_end_of_a_limit_gives_its_moments() {
        let here = TimeZone::fixed(offset(-3));
        let at = |text: &str| {
            let at: Timestamp = text.parse().unwrap();
            at.as_millisecond()
        };
        let now = at("2027-01-01T22:12:00Z");
        for (text, ends) in [
            (
                "Your limit will reset at 2027-01-02 07:10:57",
                vec![
                    "2027-01-01T23:10:57Z",
                    "2027-01-02T07:10:57Z",
                    "2027-01-02T10:10:57Z",
                ],
            ),
            (
                "API Error: Request rejected (429) \u{b7} [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2027-01-07 22:15:03][0]",
                vec![
                    "2027-01-07T14:15:03Z",
                    "2027-01-07T22:15:03Z",
                    "2027-01-08T01:15:03Z",
                ],
            ),
            ("resets 2027-01-01 20:10:57", vec!["2027-01-01T23:10:57Z"]),
            (
                "resets at 2027-01-02 07:10:57 UTC.",
                vec!["2027-01-02T07:10:57Z"],
            ),
            (
                "usage limit, resets 2027-01-02T07:10:57+08:00",
                vec!["2027-01-01T23:10:57Z"],
            ),
            (
                "You've hit your session limit \u{b7} resets 8:15pm",
                vec!["2027-01-01T23:15:00Z"],
            ),
            (
                "You've hit your weekly limit \u{b7} resets 5pm (America/Sao_Paulo)",
                vec!["2027-01-02T20:00:00Z"],
            ),
            ("resets 12am (Asia/Shanghai)", vec!["2027-01-02T16:00:00Z"]),
            ("Try again at 7:30 PM.", vec!["2027-01-01T22:30:00Z"]),
            (
                "try again at Jan 7th, 2027 12:35 AM.",
                vec!["2027-01-07T03:35:00Z"],
            ),
            (
                "Try again in 1 day 23 hours 37 minutes.",
                vec!["2027-01-03T21:49:00Z"],
            ),
            (
                "Individual quota reached. Resets in 2h.",
                vec!["2027-01-02T00:12:00Z"],
            ),
            (
                "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends.",
                vec![],
            ),
            ("resets 2026-12-31 07:10:57", vec![]),
            ("resets 2027-09-01 07:10:57", vec![]),
            ("Try again in 400 days", vec![]),
            ("Try again in 99999999999999999 days", vec![]),
            (
                "used 5 pm in a row at 13:99pm",
                vec!["2027-01-02T20:00:00Z"],
            ),
            ("in", vec![]),
            ("", vec![]),
        ] {
            let ends: Vec<i64> = ends.into_iter().map(at).collect();
            assert_eq!(limit_ends(text, now, &here), ends, "{text}");
        }
    }

    #[test]
    fn only_a_providers_own_notice_makes_a_good_answer_a_limit() {
        for notice in [
            "\u{26a0} Individual quota reached. Please upgrade your subscription. Resets in 72h.",
            "Claude usage limit reached|1766467800",
            "You\u{2019}ve hit your weekly limit \u{b7} resets 5pm",
            "Credit balance is too low",
        ] {
            assert!(limit_in_answer(Some(notice), NOW).is_some(), "{notice}");
        }
        for answer in [
            "The quota is fine now",
            "Quota exceeded errors are gone after the fix",
            "I added a rate limit to the login page.",
            "You've hit your target, and the limit is off.",
            "ok",
        ] {
            assert_eq!(limit_in_answer(Some(answer), NOW), None, "{answer}");
        }
        assert_eq!(limit_in_answer(None, NOW), None);
    }

    #[test]
    fn no_reason_repeats_what_the_provider_wrote() {
        let text = "Boom at /home/ada/x for ada@example.com, key sk-abc";
        assert_eq!(
            why_failed(Some(text), NOW).0.words("wren"),
            "its turns fail for a reason Kiwi doesn't know; the log on its computer is agents/logs/wren.log in Kiwi's folder"
        );
    }
}
