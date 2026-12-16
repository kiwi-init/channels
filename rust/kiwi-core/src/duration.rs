//! Port of packages/core/src/format.ts `parseDuration`: `30m`, `2h`, `1.5h`, `7d`, `90s`,
//! a combination like `1h 30m`, or bare seconds.

/// Seconds for a duration, rounded to the nearest second. Zero and anything unreadable are errors.
pub fn parse_duration(s: &str) -> Result<i64, String> {
    let bad = || format!("bad duration \"{s}\" (try 30m, 2h, 1.5h, 7d, 90s)");
    let t = s.trim();
    if !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()) {
        return t.parse::<i64>().map_err(|_| bad());
    }
    let b = t.as_bytes();
    let mut i = 0;
    let mut total = 0f64;
    while i < b.len() {
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return Err(bad());
        }
        if i < b.len() && b[i] == b'.' {
            i += 1;
            let frac = i;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
            if i == frac {
                return Err(bad());
            }
        }
        let n: f64 = t[start..i].parse().map_err(|_| bad())?;
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        let mult = match b.get(i).map(u8::to_ascii_lowercase) {
            Some(b'd') => 86_400.0,
            Some(b'h') => 3_600.0,
            Some(b'm') => 60.0,
            Some(b's') => 1.0,
            _ => return Err(bad()),
        };
        i += 1;
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        total += n * mult;
    }
    if total <= 0.0 {
        return Err(bad());
    }
    Ok(total.round() as i64)
}

#[cfg(test)]
mod tests {
    use super::parse_duration;

    #[test]
    fn units_and_bare_seconds() {
        assert_eq!(parse_duration("30m"), Ok(1800));
        assert_eq!(parse_duration("2h"), Ok(7200));
        assert_eq!(parse_duration("1.5h"), Ok(5400));
        assert_eq!(parse_duration("7d"), Ok(604_800));
        assert_eq!(parse_duration("90s"), Ok(90));
        assert_eq!(parse_duration("90"), Ok(90));
        assert_eq!(parse_duration(" 1h 30m "), Ok(5400));
        assert_eq!(parse_duration("10 m"), Ok(600));
    }

    #[test]
    fn refuses_the_rest() {
        for bad in ["", "abc", "5x", "1h30", ".5h", "1.h"] {
            assert!(parse_duration(bad).is_err(), "{bad:?} should be refused");
        }
    }
}
