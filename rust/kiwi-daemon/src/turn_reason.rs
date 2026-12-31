use jiff::Timestamp;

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

fn spent(low: &str) -> bool {
    says(low, SPENT) && !says(low, &["disk quota"])
}

fn until(text: &str, now: i64) -> Option<String> {
    text.split(|c: char| !(c.is_ascii_alphanumeric() || "-:.+".contains(c)))
        .map(|word| word.trim_matches(|c: char| !c.is_ascii_alphanumeric()))
        .find_map(|word| {
            let at = if word.len() == 10 && word.bytes().all(|b| b.is_ascii_digit()) {
                Timestamp::from_second(word.parse().ok()?).ok()?
            } else {
                word.parse::<Timestamp>().ok()?
            };
            let ahead = at.as_millisecond() - now;
            (ahead > 0 && ahead <= UNTIL_MAX_MS)
                .then(|| at.strftime("%Y-%m-%d %H:%M UTC").to_string())
        })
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
    let reason = if spent || says(&low, RATE) || status(&low, &["429"]) {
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
