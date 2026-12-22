//! Port of packages/core/src/roles.ts: what people set for each role (harness, models,
//! routes, briefs, areas), kept as channel facts.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::js;
use crate::js::{collapse_space, split_space_comma};
use crate::needs::clean_needs_text;
use crate::schedules::FactLike;
use crate::serde_util::OMap;
use crate::spawn_harnesses::is_spawn_harness;

pub const ROLE_FACT: &str = "role.";
pub const ROLE_NAMES: [&str; 6] = [
    "default",
    "coder",
    "reviewer",
    "researcher",
    "designer",
    "tester",
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoleModel {
    pub harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RolePref {
    #[serde(flatten)]
    pub model: RoleModel,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub more: Option<Vec<RoleModel>>,
}

const NEEDS: &str = "needs=";
const PRIORITY: &str = "p=";
const MAX: &str = "max=";
const MAX_CAP: f64 = 99.0;
const SPLIT: &str = "|";
const MAX_PRIORITY: f64 = 99.0;

/// `/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}$/`
pub fn is_word(v: &str) -> bool {
    let b = v.as_bytes();
    !b.is_empty()
        && b.len() <= 80
        && b[0].is_ascii_alphanumeric()
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || b"._:/@+-".contains(c))
}

/// `/^[a-z][a-z0-9-]{0,31}$/`
pub fn is_role_name(v: &str) -> bool {
    let b = v.as_bytes();
    !b.is_empty()
        && b.len() <= 32
        && b[0].is_ascii_lowercase()
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// JavaScript's `Number(s)` for a string.
pub fn js_number(s: &str) -> f64 {
    let t = js::trim(s);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = t.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return digits.chars().fold(0.0, |n, c| {
                n * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0))
            });
        }
    }
    let (sign, body) = match t.as_bytes()[0] {
        b'+' => (1.0, &t[1..]),
        b'-' => (-1.0, &t[1..]),
        _ => (1.0, t),
    };
    if body == "Infinity" {
        return sign * f64::INFINITY;
    }
    let b = body.as_bytes();
    let mut i = 0;
    let int_start = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let int_digits = i - int_start;
    let mut frac_digits = 0;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let f = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        frac_digits = i - f;
    }
    if int_digits == 0 && frac_digits == 0 {
        return f64::NAN;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        let e = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == e {
            return f64::NAN;
        }
    }
    if i != b.len() {
        return f64::NAN;
    }
    sign * body.parse::<f64>().unwrap_or(f64::NAN)
}

/// `undefined` (no tag), `null` (bad) or the number.
fn number_after(words: &[&str], tag: &str, top: f64) -> Result<Option<i64>, ()> {
    let tagged: Vec<&&str> = words.iter().filter(|w| w.starts_with(tag)).collect();
    if tagged.is_empty() {
        return Ok(None);
    }
    if tagged.len() > 1 {
        return Err(());
    }
    let n = js_number(&tagged[0][tag.len()..]);
    if n.is_finite() && n.fract() == 0.0 && n >= 1.0 && n <= top {
        Ok(Some(n as i64))
    } else {
        Err(())
    }
}

fn read_model(words: &[&str]) -> Option<RoleModel> {
    let priority = number_after(words, PRIORITY, MAX_PRIORITY).ok()?;
    let max = number_after(words, MAX, MAX_CAP).ok()?;
    let rest: Vec<&str> = words
        .iter()
        .copied()
        .filter(|w| !w.starts_with(PRIORITY) && !w.starts_with(MAX))
        .collect();
    let harness = rest.first().copied().filter(|h| !h.is_empty())?;
    if !is_spawn_harness(harness) || rest.len() > 3 {
        return None;
    }
    let model = rest.get(1).copied();
    let effort = rest.get(2).copied();
    if model.is_some_and(|m| m != "-" && !is_word(m)) || effort.is_some_and(|e| !is_word(e)) {
        return None;
    }
    Some(RoleModel {
        harness: harness.to_owned(),
        model: model
            .filter(|m| !m.is_empty() && *m != "-")
            .map(str::to_owned),
        effort: effort.filter(|e| !e.is_empty()).map(str::to_owned),
        priority: priority.filter(|p| *p != 1),
        max,
    })
}

pub fn read_role_pref(value: &str) -> Option<RolePref> {
    let words: Vec<&str> = js::trim(value)
        .split(js::is_space)
        .filter(|w| !w.is_empty())
        .collect();
    // `"".split(/\s+/)` is `[""]`: no needs tag, one empty part.
    let tagged: Vec<&&str> = words.iter().filter(|w| w.starts_with(NEEDS)).collect();
    if tagged.len() > 1 {
        return None;
    }
    let needs = tagged
        .first()
        .map(|t| clean_needs_text(&t[NEEDS.len()..]))
        .unwrap_or_default();
    let joined = words
        .iter()
        .copied()
        .filter(|w| !w.starts_with(NEEDS))
        .collect::<Vec<_>>()
        .join(" ");
    let models: Vec<RoleModel> = joined
        .split(SPLIT)
        .map(|part| read_model(&js::words(part).collect::<Vec<_>>()))
        .collect::<Option<_>>()?;
    let mut it = models.into_iter();
    let first = it.next()?;
    let more: Vec<RoleModel> = it.collect();
    Some(RolePref {
        model: first,
        needs: (!needs.is_empty()).then_some(needs),
        more: (!more.is_empty()).then_some(more),
    })
}

fn model_text(m: &RoleModel) -> String {
    let dash = m.effort.as_deref().filter(|e| !e.is_empty()).map(|_| "-");
    let priority = m
        .priority
        .filter(|p| *p != 0 && *p != 1)
        .map(|p| format!("{PRIORITY}{p}"));
    let max = m.max.filter(|x| *x != 0).map(|x| format!("{MAX}{x}"));
    [
        Some(m.harness.as_str()),
        m.model.as_deref().or(dash),
        m.effort.as_deref(),
        priority.as_deref(),
        max.as_deref(),
    ]
    .into_iter()
    .flatten()
    .filter(|w| !w.is_empty())
    .collect::<Vec<_>>()
    .join(" ")
}

pub fn role_pref_text(pref: &RolePref) -> String {
    let needs = pref
        .needs
        .as_ref()
        .filter(|n| !n.is_empty())
        .map(|n| format!("{NEEDS}{}", n.join(",")));
    let head = [Some(model_text(&pref.model)), needs]
        .into_iter()
        .flatten()
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let mut all = vec![head];
    all.extend(pref.more.iter().flatten().map(model_text));
    all.join(&format!(" {SPLIT} "))
}

fn bare(m: &RoleModel) -> RoleModel {
    RoleModel {
        harness: m.harness.clone(),
        model: m.model.clone().filter(|x| !x.is_empty()),
        effort: m.effort.clone().filter(|x| !x.is_empty()),
        priority: m.priority.filter(|p| *p != 0 && *p != 1),
        max: m.max.filter(|x| *x != 0),
    }
}

pub fn role_models(pref: &RolePref) -> Vec<RoleModel> {
    let mut out = vec![bare(&pref.model)];
    out.extend(pref.more.iter().flatten().map(bare));
    out
}

pub fn with_models(models: &[RoleModel], needs: Option<&[String]>) -> Option<RolePref> {
    let mut it = models.iter().map(bare);
    let first = it.next()?;
    let more: Vec<RoleModel> = it.collect();
    Some(RolePref {
        model: first,
        needs: needs.filter(|n| !n.is_empty()).map(<[String]>::to_vec),
        more: (!more.is_empty()).then_some(more),
    })
}

fn priority_of(m: &RoleModel) -> i64 {
    m.priority.unwrap_or(1)
}

pub fn is_full(m: &RoleModel, load: i64) -> bool {
    m.max.is_some_and(|max| load >= max)
}

pub fn ranked(
    models: &[RoleModel],
    usable: impl Fn(&RoleModel) -> bool,
    load: impl Fn(&RoleModel) -> i64,
) -> Vec<&RoleModel> {
    let mut xs: Vec<(&RoleModel, usize, i64)> = models
        .iter()
        .enumerate()
        .map(|(i, m)| (m, i, load(m)))
        .filter(|(m, _, n)| usable(m) && !is_full(m, *n))
        .collect();
    xs.sort_by(|a, b| {
        priority_of(a.0)
            .cmp(&priority_of(b.0))
            .then(a.2.cmp(&b.2))
            .then(a.1.cmp(&b.1))
    });
    xs.into_iter().map(|x| x.0).collect()
}

pub fn balanced(
    models: &[RoleModel],
    usable: impl Fn(&RoleModel) -> bool,
    load: impl Fn(&RoleModel) -> i64,
) -> Option<&RoleModel> {
    ranked(models, usable, load).into_iter().next()
}

pub fn roles_of<F: FactLike>(facts: &IndexMap<String, F>) -> OMap<String, RolePref> {
    let mut roles = OMap::new();
    for (key, fact) in facts {
        let Some(name) = key.strip_prefix(ROLE_FACT) else {
            continue;
        };
        let pref = if is_role_name(name) {
            read_role_pref(fact.value())
        } else {
            None
        };
        if let Some(pref) = pref {
            roles.insert(name.to_owned(), pref);
        }
    }
    roles
}

pub fn pref_for<'a>(roles: &'a OMap<String, RolePref>, role: Option<&str>) -> Option<&'a RolePref> {
    role.filter(|r| !r.is_empty())
        .and_then(|r| roles.get(r))
        .or_else(|| roles.get("default"))
}

pub const ROUTE_FACT: &str = "route.";

/// `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`
fn is_name(v: &str) -> bool {
    let b = v.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && b[0].is_ascii_alphanumeric()
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(c))
}

fn dedupe(xs: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for x in xs {
        if !out.contains(&x) {
            out.push(x);
        }
    }
    out
}

pub fn read_route(value: &str) -> Vec<String> {
    dedupe(
        split_space_comma(js::trim(value))
            .into_iter()
            .map(|w| w.strip_prefix('@').unwrap_or(w))
            .filter(|w| is_name(w))
            .map(str::to_owned),
    )
}

pub fn route_text<S: AsRef<str>>(names: &[S]) -> String {
    let joined = names
        .iter()
        .map(AsRef::as_ref)
        .collect::<Vec<_>>()
        .join(" ");
    read_route(&joined).join(" ")
}

pub const AREA_FACT: &str = "areas.";

pub const BRIEF_FACT: &str = "brief.";
const MAX_BRIEF: usize = 600;

pub fn read_brief(value: &str) -> String {
    js::slice_to(js::trim(&collapse_space(value)), MAX_BRIEF).to_owned()
}

pub fn briefs_of_roles<F: FactLike>(facts: &IndexMap<String, F>) -> OMap<String, String> {
    let mut out = OMap::new();
    for (key, f) in facts {
        let Some(role) = key.strip_prefix(BRIEF_FACT) else {
            continue;
        };
        let brief = if is_role_name(role) {
            read_brief(f.value())
        } else {
            String::new()
        };
        if !brief.is_empty() {
            out.insert(role.to_owned(), brief);
        }
    }
    out
}

/// `/^[A-Za-z0-9._@+-][A-Za-z0-9._@+/-]{0,119}$/`
fn is_area(v: &str) -> bool {
    let b = v.as_bytes();
    let ok = |c: &u8| c.is_ascii_alphanumeric() || b"._@+-".contains(c);
    !b.is_empty() && b.len() <= 120 && ok(&b[0]) && b[1..].iter().all(|c| ok(c) || *c == b'/')
}

pub fn read_areas(value: &str) -> Vec<String> {
    dedupe(
        split_space_comma(js::trim(value))
            .into_iter()
            .map(|w| {
                let w = w.strip_prefix("./").unwrap_or(w);
                w.trim_end_matches('/')
            })
            .filter(|w| is_area(w) && !w.split('/').any(|s| s == ".."))
            .map(str::to_owned),
    )
}

pub fn areas_of_roles<F: FactLike>(facts: &IndexMap<String, F>) -> OMap<String, Vec<String>> {
    let mut out = OMap::new();
    for (key, f) in facts {
        let Some(role) = key.strip_prefix(AREA_FACT) else {
            continue;
        };
        let areas = if is_role_name(role) {
            read_areas(f.value())
        } else {
            Vec::new()
        };
        if !areas.is_empty() {
            out.insert(role.to_owned(), areas);
        }
    }
    out
}

fn within(path: &str, area: &str) -> bool {
    path == area
        || path.strip_prefix(area).is_some_and(|r| r.starts_with('/'))
        || area.strip_prefix(path).is_some_and(|r| r.starts_with('/'))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoleAreas {
    pub role: String,
    pub areas: Vec<String>,
}

pub fn role_for_areas<S: AsRef<str>>(
    areas_by_role: &OMap<String, Vec<String>>,
    touched: &[S],
) -> Option<RoleAreas> {
    let mut best: Option<(RoleAreas, usize)> = None;
    for (role, areas) in areas_by_role {
        let hit: Vec<String> = areas
            .iter()
            .filter(|a| touched.iter().any(|t| within(t.as_ref(), a)))
            .cloned()
            .collect();
        if hit.is_empty() {
            continue;
        }
        let depth = hit.iter().map(|a| a.split('/').count()).max().unwrap_or(0) * 100 + hit.len();
        let better = match &best {
            None => true,
            Some((b, d)) => depth > *d || (depth == *d && js_less(role, &b.role)),
        };
        if better {
            best = Some((
                RoleAreas {
                    role: role.clone(),
                    areas: hit,
                },
                depth,
            ));
        }
    }
    best.map(|(b, _)| b)
}

/// `a < b` on JavaScript strings: UTF-16 code units.
fn js_less(a: &str, b: &str) -> bool {
    a.encode_utf16().lt(b.encode_utf16())
}

#[cfg(test)]
mod tests {
    //! Ported from test/roles.test.ts (the parts over roles.ts; rolesLine and roleBrief are
    //! tested in brief.rs).
    use super::*;

    fn m(harness: &str, model: Option<&str>, effort: Option<&str>) -> RoleModel {
        RoleModel {
            harness: harness.into(),
            model: model.map(Into::into),
            effort: effort.map(Into::into),
            priority: None,
            max: None,
        }
    }
    fn pref(model: RoleModel) -> RolePref {
        RolePref {
            model,
            needs: None,
            more: None,
        }
    }
    struct F(String);
    impl FactLike for F {
        fn value(&self) -> &str {
            &self.0
        }
    }
    fn facts(kv: &[(&str, &str)]) -> IndexMap<String, F> {
        kv.iter()
            .map(|(k, v)| ((*k).to_owned(), F((*v).to_owned())))
            .collect()
    }

    #[test]
    fn a_preference_reads_harness_model_and_effort_and_writes_back_the_same() {
        assert_eq!(
            read_role_pref("codex gpt-6 high"),
            Some(pref(m("codex", Some("gpt-6"), Some("high"))))
        );
        assert_eq!(
            read_role_pref("claude"),
            Some(pref(m("claude", None, None)))
        );
        assert_eq!(
            read_role_pref("claude - max"),
            Some(pref(m("claude", None, Some("max"))))
        );
        assert_eq!(
            role_pref_text(&pref(m("claude", None, Some("max")))),
            "claude - max"
        );
        assert_eq!(
            role_pref_text(&pref(m("codex", Some("gpt-6"), None))),
            "codex gpt-6"
        );
    }

    #[test]
    fn anything_else_isnt_one() {
        for bad in ["", "zcode", "gemini", "codex a b c", "codex $(rm)"] {
            assert_eq!(read_role_pref(bad), None, "{bad}");
        }
    }

    #[test]
    fn facts_named_role_make_the_roles_and_an_unknown_role_falls_back_to_default() {
        let f = facts(&[
            ("role.default", "claude"),
            ("role.reviewer", "codex gpt-6 high"),
            ("role.Bad", "claude"),
            ("role.tester", "nope"),
            ("docs/branch", "x"),
        ]);
        let roles = roles_of(&f);
        let mut keys: Vec<&String> = roles.keys().collect();
        keys.sort();
        assert_eq!(keys, ["default", "reviewer"]);
        assert_eq!(
            pref_for(&roles, Some("reviewer")).map(|p| p.model.harness.as_str()),
            Some("codex")
        );
        assert_eq!(
            pref_for(&roles, Some("designer")).map(|p| p.model.harness.as_str()),
            Some("claude")
        );
        assert_eq!(pref_for(&OMap::new(), Some("coder")), None);
    }

    #[test]
    fn models_are_split_by_bar_with_p_for_the_priority_and_write_back_the_same() {
        let text = "claude opus high needs=gpu | codex gpt-6 p=2 | claude sonnet p=2";
        let p = read_role_pref(text).unwrap();
        let mut codex = m("codex", Some("gpt-6"), None);
        codex.priority = Some(2);
        let mut sonnet = m("claude", Some("sonnet"), None);
        sonnet.priority = Some(2);
        assert_eq!(
            p,
            RolePref {
                model: m("claude", Some("opus"), Some("high")),
                needs: Some(vec!["gpu".into()]),
                more: Some(vec![codex, sonnet]),
            }
        );
        assert_eq!(role_pref_text(&p), text);
        assert_eq!(
            role_models(&p)
                .iter()
                .map(|m| m.model.clone().unwrap())
                .collect::<Vec<_>>(),
            ["opus", "gpt-6", "sonnet"]
        );
        assert_eq!(
            with_models(&role_models(&p), p.needs.as_deref()),
            Some(p.clone())
        );
        let mut max = m("claude", None, Some("max"));
        max.priority = Some(3);
        assert_eq!(read_role_pref("claude - max p=3"), Some(pref(max)));
    }

    #[test]
    fn a_bad_model_priority_or_empty_part_spoils_the_whole_role() {
        for bad in [
            "claude | zcode",
            "claude |",
            "claude p=0",
            "claude p=two",
            "claude p=1 p=2",
        ] {
            assert_eq!(read_role_pref(bad), None, "{bad}");
        }
    }

    fn load<'a>(busy: &'a [(&'a str, i64)]) -> impl Fn(&RoleModel) -> i64 + 'a {
        move |m| {
            busy.iter()
                .find(|(k, _)| Some(*k) == m.model.as_deref())
                .map_or(0, |(_, n)| *n)
        }
    }
    fn model_of(m: Option<&RoleModel>) -> Option<&str> {
        m.and_then(|m| m.model.as_deref())
    }

    #[test]
    fn the_lowest_priority_goes_first_and_models_that_share_it_share_the_load() {
        let models =
            role_models(&read_role_pref("claude opus | codex gpt-6 | claude sonnet p=2").unwrap());
        assert_eq!(
            model_of(balanced(&models, |_| true, load(&[]))),
            Some("opus")
        );
        assert_eq!(
            model_of(balanced(
                &models,
                |_| true,
                load(&[("opus", 2), ("gpt-6", 1)])
            )),
            Some("gpt-6")
        );
        assert_eq!(
            model_of(balanced(
                &models,
                |_| true,
                load(&[("opus", 1), ("gpt-6", 1)])
            )),
            Some("opus")
        );
        assert_eq!(
            model_of(balanced(
                &models,
                |m| m.harness != "claude",
                load(&[("gpt-6", 9)])
            )),
            Some("gpt-6")
        );
        assert_eq!(
            model_of(balanced(
                &models,
                |m| m.harness == "claude",
                load(&[("opus", 9)])
            )),
            Some("opus")
        );
        assert_eq!(balanced(&models, |_| false, load(&[])), None);
    }

    #[test]
    fn a_route_reads_names_in_order_without_at_repeats_or_junk() {
        assert_eq!(read_route("sumi flint"), ["sumi", "flint"]);
        assert_eq!(
            read_route(" @sumi,flint , sumi  @flint "),
            ["sumi", "flint"]
        );
        assert!(read_route("").is_empty());
        assert_eq!(read_route("sumi $(rm) -x"), ["sumi"]);
    }

    #[test]
    fn and_writes_back_the_same() {
        assert_eq!(route_text(&["@sumi", "flint", "sumi"]), "sumi flint");
        assert_eq!(route_text::<&str>(&[]), "");
        assert_eq!(
            read_route(&route_text(&["flint", "sumi"])),
            ["flint", "sumi"]
        );
    }

    #[test]
    fn max_reads_and_writes_back_and_a_bad_cap_spoils_the_role() {
        let text = "claude opus max=2 | codex gpt-6 p=2 max=4";
        let mut opus = m("claude", Some("opus"), None);
        opus.max = Some(2);
        let mut codex = m("codex", Some("gpt-6"), None);
        codex.priority = Some(2);
        codex.max = Some(4);
        assert_eq!(
            read_role_pref(text),
            Some(RolePref {
                model: opus,
                needs: None,
                more: Some(vec![codex])
            })
        );
        assert_eq!(role_pref_text(&read_role_pref(text).unwrap()), text);
        for bad in ["claude max=0", "claude max=1 max=2", "claude max=lots"] {
            assert_eq!(read_role_pref(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_model_at_its_cap_is_skipped_so_the_work_overflows_to_the_next_priority() {
        let models = role_models(&read_role_pref("claude opus max=2 | codex gpt-6 p=2").unwrap());
        assert_eq!(
            model_of(balanced(&models, |_| true, load(&[("opus", 1)]))),
            Some("opus")
        );
        assert_eq!(
            model_of(balanced(&models, |_| true, load(&[("opus", 2)]))),
            Some("gpt-6")
        );
        assert_eq!(
            ranked(&models, |_| true, load(&[]))
                .iter()
                .map(|m| m.model.clone().unwrap())
                .collect::<Vec<_>>(),
            ["opus", "gpt-6"]
        );
        let one = role_models(&read_role_pref("claude opus max=1").unwrap());
        assert!(ranked(&one, |_| true, load(&[("opus", 1)])).is_empty());
    }

    #[test]
    fn areas_read_as_clean_folders_and_the_deepest_matching_role_wins() {
        assert_eq!(
            read_areas("./src/relay/, ios  ../x src/relay"),
            ["src/relay", "ios"]
        );
        let by_role = areas_of_roles(&facts(&[
            ("areas.security", "src/relay src/auth"),
            ("areas.mobile", "ios android"),
            ("areas.relay-perf", "src/relay/worker"),
        ]));
        assert_eq!(
            role_for_areas(&by_role, &["ios/engine"]),
            Some(RoleAreas {
                role: "mobile".into(),
                areas: vec!["ios".into()]
            })
        );
        assert_eq!(
            role_for_areas(&by_role, &["src/relay/worker"]).map(|r| r.role),
            Some("relay-perf".into())
        );
        assert_eq!(
            role_for_areas(&by_role, &["src/relay"]).map(|r| r.role),
            Some("relay-perf".into())
        );
        assert_eq!(
            role_for_areas(&by_role, &["src/auth/keys"]),
            Some(RoleAreas {
                role: "security".into(),
                areas: vec!["src/auth".into()]
            })
        );
        assert_eq!(role_for_areas(&by_role, &["ui/src"]), None);
    }

    #[test]
    fn numbers_read_like_javascript() {
        assert_eq!(js_number("0x10"), 16.0);
        assert_eq!(js_number("1e1"), 10.0);
        assert_eq!(js_number("+5"), 5.0);
        assert_eq!(js_number(""), 0.0);
        assert!(js_number("two").is_nan());
        assert!(js_number("-0x1").is_nan());
        assert_eq!(js_number(".5"), 0.5);
    }
}
