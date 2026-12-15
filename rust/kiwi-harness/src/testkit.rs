//! A scripted peer for adapter tests: answers each line an adapter writes, the way the TypeScript
//! tests' fake servers do, with no process.

use crate::protocol::{Harness, Out};
use crate::spec::AgentEvent;
use serde_json::Value;

type Script = Box<dyn FnMut(&Value, &mut dyn FnMut(Value))>;

pub struct Peer {
    script: Script,
    /// Every line the adapter wrote, parsed.
    pub seen: Vec<Value>,
    pub killed: bool,
}

impl Peer {
    pub fn new(script: impl FnMut(&Value, &mut dyn FnMut(Value)) + 'static) -> Self {
        Peer {
            script: Box::new(script),
            seen: Vec::new(),
            killed: false,
        }
    }

    pub fn methods(&self) -> Vec<String> {
        self.seen
            .iter()
            .filter_map(|r| r.get("method").and_then(Value::as_str).map(str::to_owned))
            .collect()
    }

    /// Does `act`, then plays the conversation out until the adapter has nothing left to write.
    pub fn run<H: Harness>(
        &mut self,
        h: &mut H,
        act: impl FnOnce(&mut H, &mut Out),
    ) -> Vec<AgentEvent> {
        let mut out = Out::default();
        act(h, &mut out);
        let mut events = Vec::new();
        loop {
            events.append(&mut out.events);
            self.killed |= out.kill;
            let writes = std::mem::take(&mut out.writes);
            if writes.is_empty() {
                return events;
            }
            for w in writes {
                let row: Value = serde_json::from_str(&w).expect("adapters write JSON");
                self.seen.push(row.clone());
                let mut said = Vec::new();
                (self.script)(&row, &mut |v| said.push(v));
                for line in said {
                    h.line(&line.to_string(), &mut out);
                }
            }
        }
    }
}
