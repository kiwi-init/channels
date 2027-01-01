//! Port of src/up/ready.ts (the pure part): the report each seat's own `up` writes for the
//! `up` that started it.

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
    Some(Report { result, why, place })
}

/// A report as its file holds it.
pub fn report_json(r: &Report) -> Value {
    let mut m = Map::new();
    m.insert("result".into(), json!(r.result.as_str()));
    m.insert("why".into(), json!(r.why));
    if let Some(p) = &r.place {
        m.insert("place".into(), json!(p));
    }
    Value::Object(m)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports() {
        let r =
            read_report(&json!({"result": "restored", "why": "back", "place": "kiwi:1"})).unwrap();
        assert_eq!(
            serde_json::to_string(&report_json(&r)).unwrap(),
            r#"{"result":"restored","why":"back","place":"kiwi:1"}"#
        );
        assert!(read_report(&json!({"result": "odd", "why": "x"})).is_none());
        let bad_place =
            read_report(&json!({"result": "waiting", "why": "x", "place": "a\tb"})).unwrap();
        assert_eq!(bad_place.place, None);
        assert_eq!(read_report(&report_json(&r)).unwrap(), r);
    }
}
