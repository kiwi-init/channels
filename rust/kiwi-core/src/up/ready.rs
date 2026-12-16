//! Port of src/up/ready.ts (the pure part): the report each seat's own `up` writes for the
//! `up` that started it, and the app's `--reports` read.

use super::outcome::is_report_id;
use serde_json::{Map, Value, json};

pub const NO_ANSWER_YET: &str = "started, no answer yet";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReportResult {
    Restored,
    Running,
    Failed,
    Waiting,
}

impl ReportResult {
    pub fn as_str(self) -> &'static str {
        match self {
            ReportResult::Restored => "restored",
            ReportResult::Running => "running",
            ReportResult::Failed => "failed",
            ReportResult::Waiting => "waiting",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report {
    pub result: ReportResult,
    pub why: String,
    pub vars: Vec<String>,
    pub place: Option<String>,
}

/// `/^[^\t\n]{1,300}$/` (JS length).
fn place_ok(p: &str) -> bool {
    let n = crate::js::len(p);
    (1..=300).contains(&n) && !p.contains(['\t', '\n'])
}

/// `readReport` over the file's parsed JSON.
pub fn read_report(r: &Value) -> Option<Report> {
    let o = r.as_object()?;
    o.get("result")?;
    let why = o.get("why")?.as_str()?.to_string();
    let vars = o
        .get("vars")
        .and_then(Value::as_array)
        .and_then(|a| {
            a.iter()
                .map(|v| v.as_str().map(str::to_string))
                .collect::<Option<Vec<_>>>()
        })
        .unwrap_or_default();
    let place = o
        .get("place")
        .and_then(Value::as_str)
        .filter(|p| place_ok(p))
        .map(str::to_string);
    let result = match o.get("result")?.as_str()? {
        "restored" => ReportResult::Restored,
        "running" => ReportResult::Running,
        "failed" => ReportResult::Failed,
        "waiting" => ReportResult::Waiting,
        _ => return None,
    };
    Some(Report {
        result,
        why,
        vars,
        place,
    })
}

/// A report as its file holds it.
pub fn report_json(r: &Report) -> Value {
    let mut m = Map::new();
    m.insert("result".into(), json!(r.result.as_str()));
    m.insert("why".into(), json!(r.why));
    if !r.vars.is_empty() {
        m.insert("vars".into(), json!(r.vars));
    }
    if let Some(p) = &r.place {
        m.insert("place".into(), json!(p));
    }
    Value::Object(m)
}

/// One row of `up --reports IDS --json` (`reportsNow`).
pub fn reports_row(id: &str, r: Option<&Report>) -> Value {
    let Some(r) = r else {
        return json!({ "report": id, "result": "failed", "why": "no report for it: the seat's kiwi up ended without writing one" });
    };
    let mut m = Map::new();
    m.insert("report".into(), json!(id));
    m.insert("result".into(), json!(r.result.as_str()));
    m.insert(
        "why".into(),
        json!(super::outcome::placed_why(&r.why, r.place.as_deref())),
    );
    if !r.vars.is_empty() {
        m.insert("vars".into(), json!(r.vars));
    }
    if let Some(p) = &r.place {
        m.insert("place".into(), json!(p));
    }
    Value::Object(m)
}

/// The ids `--reports` takes: comma-separated, every one a report id.
pub fn report_ids(text: &str) -> Option<Vec<String>> {
    let ids: Vec<String> = text
        .split(',')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    (!ids.is_empty() && ids.iter().all(|i| is_report_id(i))).then_some(ids)
}

#[cfg(test)]
mod tests {
    use super::*;

    // "kiwi up --reports gives each report's state and keeps it ...; only a report never written is"
    #[test]
    fn reports() {
        let r = read_report(
            &json!({"result": "restored", "why": "back", "vars": ["A"], "place": "kiwi:1"}),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_string(&reports_row("ab", Some(&r))).unwrap(),
            r#"{"report":"ab","result":"restored","why":"back, in kiwi:1","vars":["A"],"place":"kiwi:1"}"#
        );
        assert_eq!(reports_row("ab", None)["result"], "failed");
        assert!(read_report(&json!({"result": "odd", "why": "x"})).is_none());
        let bad_place =
            read_report(&json!({"result": "waiting", "why": "x", "place": "a\tb"})).unwrap();
        assert_eq!(bad_place.place, None);
        assert_eq!(
            report_ids("0123456789abcdef,,0123456789abcdee")
                .unwrap()
                .len(),
            2
        );
        assert!(report_ids("xyz").is_none());
        assert!(report_ids("").is_none());
        assert_eq!(read_report(&report_json(&r)).unwrap(), r);
    }
}
