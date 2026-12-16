//! The runner's plan and rules must match TypeScript JSON for JSON. Vectors come from
//! `vectors/flow_o.ts` (run with bun from the repo root) over the channel states recorded in
//! `vectors/fold.json.gz`, the same states with asks, waits and flow notes patched in, and
//! made-up channels where every kind of action comes up.

use std::collections::{BTreeMap, HashSet};
use std::io::Read;

use kiwi_core::ChannelState;
use kiwi_core::flow::{
    FlowAction, FlowRules, action_text, gate_head, gate_note, parse_rules, plan_flow, rules_of,
};
use serde_json::Value;

fn gunzip(gz: &[u8]) -> Value {
    let mut text = String::new();
    flate2::read::GzDecoder::new(gz)
        .read_to_string(&mut text)
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

struct Check<'a> {
    rules: Vec<FlowRules>,
    texts: &'a [Value],
    bad: Vec<String>,
    count: usize,
    kinds: BTreeMap<&'static str, usize>,
}

impl Check<'_> {
    fn same(&mut self, what: impl FnOnce() -> String, got: String, want: &str) {
        self.count += 1;
        if got != want {
            self.bad
                .push(format!("{}\n  got:  {got}\n  want: {want}", what()));
        }
    }

    /// Plans, rules and gate heads for one state, against the vector `v`.
    fn state(&mut self, at: &str, state: &ChannelState, v: &Value) {
        let nows: Vec<i64> = v["nows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| n.as_i64().unwrap())
            .collect();
        let some: HashSet<String> = state
            .members
            .keys()
            .enumerate()
            .filter(|(i, _)| i % 2 == 0)
            .map(|(_, n)| n.clone())
            .collect();
        let plans = v["plans"].as_array().unwrap();
        let mut k = 0;
        let rules = self.rules.clone();
        for (r, rule) in rules.iter().enumerate() {
            for online in 0..3 {
                for &now in &nows {
                    let plan = match online {
                        0 => plan_flow(state, rule, |_| true, now),
                        1 => plan_flow(state, rule, |_| false, now),
                        _ => plan_flow(state, rule, |n| some.contains(n), now),
                    };
                    for a in &plan {
                        *self.kinds.entry(a.kind()).or_default() += 1;
                    }
                    let want = self.texts[plans[k].as_u64().unwrap() as usize]
                        .as_str()
                        .unwrap();
                    k += 1;
                    self.same(
                        || format!("{at}: rules {r}, online {online}, now {now}"),
                        serde_json::to_string(&plan).unwrap(),
                        want,
                    );
                }
            }
        }
        assert_eq!(k, plans.len(), "{at}: plan count");
        self.same(
            || format!("{at}: rulesOf"),
            serde_json::to_string(&rules_of(state)).unwrap(),
            &v["rules"].to_string(),
        );
        let heads: Vec<Option<&str>> = state.tasks.values().map(|t| gate_head(state, t)).collect();
        self.same(
            || format!("{at}: gateHead"),
            serde_json::to_string(&heads).unwrap(),
            &v["heads"].to_string(),
        );
    }
}

#[test]
fn flow_o_matches_typescript() {
    let cases = gunzip(include_bytes!("../vectors/fold.json.gz"));
    let cases = cases.as_array().unwrap();
    let v = gunzip(include_bytes!("../vectors/flow_o.json.gz"));
    let rules: Vec<FlowRules> = serde_json::from_value(v["rules"].clone()).unwrap();
    // The rules read back to the same JSON, key for key.
    for (r, json) in rules.iter().zip(v["rules"].as_array().unwrap()) {
        assert_eq!(serde_json::to_string(r).unwrap(), json.to_string());
    }
    let mut ck = Check {
        rules,
        texts: v["texts"].as_array().unwrap(),
        bad: Vec::new(),
        count: 0,
        kinds: BTreeMap::new(),
    };

    // Every distinct plan reads back as actions and writes out the same.
    for t in ck.texts {
        let t = t.as_str().unwrap();
        let plan: Vec<FlowAction> = serde_json::from_str(t).unwrap();
        assert_eq!(serde_json::to_string(&plan).unwrap(), t);
    }

    let recorded = v["recorded"].as_array().unwrap();
    assert!(recorded.len() > 1800);
    for r in recorded {
        let i = r["case"].as_u64().unwrap() as usize;
        let c = &cases[i];
        let at = format!("{} (case {i})", c["test"].as_str().unwrap_or("?"));
        let state: ChannelState = serde_json::from_value(c["state"].clone()).unwrap();
        ck.state(&at, &state, r);
    }

    let patched = v["patched"].as_array().unwrap();
    assert!(patched.len() > 100);
    for p in patched {
        let i = p["case"].as_u64().unwrap() as usize;
        let mut json = cases[i]["state"].clone();
        for (k, x) in p["patch"].as_object().unwrap() {
            json[k] = x.clone();
        }
        let state: ChannelState = serde_json::from_value(json).unwrap();
        let at = format!("case {i} patched {}", p["patch"]);
        ck.state(&at, &state, p);
    }

    let made = v["made"].as_array().unwrap();
    assert!(made.len() > 100);
    for m in made {
        let state: ChannelState = serde_json::from_value(m["state"].clone()).unwrap();
        ck.state(m["name"].as_str().unwrap(), &state, m);
    }

    for p in v["parsed"].as_array().unwrap() {
        let text = p["text"].as_str().unwrap();
        let want = &p["rules"];
        let got = match parse_rules(text) {
            Ok(r) => {
                // From 1e21 on JavaScript writes `6e+24`: compare the numbers there.
                if r.escalate_ms >= 1e21 {
                    let back: FlowRules = serde_json::from_value(want.clone()).unwrap();
                    assert_eq!(r, back, "parseRules({text:?})");
                    continue;
                }
                serde_json::to_value(&r).unwrap()
            }
            Err(e) => Value::String(e),
        };
        ck.same(
            || format!("parseRules({text:?})"),
            got.to_string(),
            &want.to_string(),
        );
    }

    for g in v["gates"].as_array().unwrap() {
        let got = gate_note(
            g["name"].as_str().unwrap(),
            g["ok"].as_bool().unwrap(),
            g["head"].as_str(),
            g["rest"].as_str().unwrap(),
        );
        ck.same(|| format!("gateNote {g}"), got, g["note"].as_str().unwrap());
    }

    let actions = v["actions"].as_array().unwrap();
    for a in actions {
        let action: FlowAction = serde_json::from_str(a[0].as_str().unwrap()).unwrap();
        ck.same(
            || format!("actionText {}", a[0]),
            action_text(&action),
            a[1].as_str().unwrap(),
        );
    }

    println!("{} checks, actions {:?}", ck.count, ck.kinds);
    for kind in ["place", "land", "held", "escalate"] {
        assert!(
            ck.kinds.get(kind).copied().unwrap_or(0) > 0,
            "no {kind} action in the vectors"
        );
    }
    assert!(ck.count > 100_000, "only {} checks", ck.count);
    assert!(
        ck.bad.is_empty(),
        "{} of {} differ, first: {:#?}",
        ck.bad.len(),
        ck.count,
        &ck.bad[..ck.bad.len().min(8)]
    );
}
