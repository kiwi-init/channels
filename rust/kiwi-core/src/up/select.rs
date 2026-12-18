//! Port of src/up/select.ts: `--only CHANNEL[/HANDLE]`.

use super::plan::SeatAt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Selector {
    pub channel: String,
    pub handle: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Selection {
    Every,
    Only(Vec<Selector>),
}

fn read_selector(text: &str) -> Option<Selector> {
    let parts: Vec<&str> = text.split('/').collect();
    if parts
        .iter()
        .any(|p| crate::js::trim(p) != *p || p.is_empty())
    {
        return None;
    }
    match parts.as_slice() {
        [c] => Some(Selector {
            channel: c.to_string(),
            handle: None,
            text: text.into(),
        }),
        [c, h] => Some(Selector {
            channel: c.to_string(),
            handle: Some(h.to_string()),
            text: text.into(),
        }),
        _ => None,
    }
}

/// `readSelection`: None given is every seat.
pub fn read_selection(given: Option<&[String]>) -> Result<Selection, String> {
    let Some(given) = given else {
        return Ok(Selection::Every);
    };
    let mut out = Vec::new();
    for t in given {
        match read_selector(t) {
            Some(s) => out.push(s),
            None => {
                return Err(format!(
                    "--only takes CHANNEL or CHANNEL/HANDLE, not \"{t}\""
                ));
            }
        }
    }
    Ok(if out.is_empty() {
        Selection::Every
    } else {
        Selection::Only(out)
    })
}

fn matches(s: &Selector, p: &SeatAt) -> bool {
    p.alias == s.channel && s.handle.as_ref().is_none_or(|h| *h == p.as_)
}

/// `pickSeats`.
pub fn pick_seats<P: Clone>(
    plans: &[P],
    at: impl Fn(&P) -> &SeatAt,
    sel: &Selection,
) -> Result<Vec<P>, String> {
    let Selection::Only(sels) = sel else {
        return Ok(plans.to_vec());
    };
    let missing: Vec<String> = sels
        .iter()
        .filter(|s| !plans.iter().any(|p| matches(s, at(p))))
        .map(|s| format!("\"{}\"", s.text))
        .collect();
    if !missing.is_empty() {
        return Err(format!(
            "--only {}: no seat on this computer matches, so nothing started",
            missing.join(", ")
        ));
    }
    Ok(plans
        .iter()
        .filter(|p| sels.iter().any(|s| matches(s, at(p))))
        .cloned()
        .collect())
}

/// `namedOnly`: the seat was named by CHANNEL/HANDLE.
pub fn named_only(sel: &Selection, p: &SeatAt) -> bool {
    match sel {
        Selection::Every => false,
        Selection::Only(s) => s.iter().any(|s| s.handle.is_some() && matches(s, p)),
    }
}

/// `readersFor`: every seat in the picked seats' channels.
pub fn readers_for<P: Clone>(every: &[P], picked: &[P], at: impl Fn(&P) -> &SeatAt) -> Vec<P> {
    let channels: std::collections::HashSet<&str> =
        picked.iter().map(|p| at(p).alias.as_str()).collect();
    every
        .iter()
        .filter(|p| channels.contains(at(p).alias.as_str()))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(a: &str, h: &str) -> SeatAt {
        SeatAt {
            alias: a.into(),
            as_: h.into(),
            dir: "/d".into(),
        }
    }

    // "--only selectors are a union without duplicates, and without --only every seat is planned"
    #[test]
    fn selection() {
        let plans = vec![at("a", "x"), at("a", "y"), at("b", "z")];
        fn id(p: &SeatAt) -> &SeatAt {
            p
        }
        let sel = read_selection(Some(&["a/x".into(), "a".into()])).unwrap();
        assert_eq!(pick_seats(&plans, id, &sel).unwrap().len(), 2);
        assert_eq!(pick_seats(&plans, id, &Selection::Every).unwrap().len(), 3);
        assert!(named_only(&sel, &plans[0]));
        assert!(!named_only(&sel, &plans[1]));
        assert_eq!(
            read_selection(Some(&["a/ x".into()])).unwrap_err(),
            "--only takes CHANNEL or CHANNEL/HANDLE, not \"a/ x\""
        );
        assert!(read_selection(Some(&["a/b/c".into()])).is_err());
        let sel = read_selection(Some(&["c".into(), "a/q".into()])).unwrap();
        assert_eq!(
            pick_seats(&plans, id, &sel).unwrap_err(),
            "--only \"c\", \"a/q\": no seat on this computer matches, so nothing started"
        );
        assert_eq!(readers_for(&plans, &plans[..1], id).len(), 2);
    }
}
