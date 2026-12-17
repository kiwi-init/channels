//! `kiwi channels` (channel.ts channels): the channels on this computer, the agents with
//! keys in each, and a `*` on the ones this folder has a seat in.

use super::{Out, done, fail};
use crate::Shared;
use crate::hooks::config as cfgf;
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::sync::Arc;

pub fn list(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let cfg = cfgf::load(&shared.home).map_err(fail)?;
    let channels = cfg
        .get("channels")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if channels.is_empty() {
        return done(
            "no channels on this computer yet: kiwi join <code> joins one",
            json!([]),
        );
    }
    let here = crate::session::resolve::seats_here(&shared.home, &c.env, &c.cwd);
    let mut lines = vec![];
    let mut rows = vec![];
    for (alias, ch) in &channels {
        let txt = |k: &str| ch.get(k).and_then(Value::as_str).unwrap_or_default();
        let agents: Vec<String> =
            crate::session::people::identities_in(&shared.home, txt("roomId"))
                .into_iter()
                .filter(|n| n != txt("owner") && n != txt("person"))
                .collect();
        let star = if here.iter().any(|b| cfgf::alias(b) == alias) {
            "*"
        } else {
            " "
        };
        let title = match txt("title") {
            t if !t.is_empty() && t != alias => format!(" ({t})"),
            _ => String::new(),
        };
        let who = if agents.is_empty() {
            "no agent keys".to_string()
        } else {
            format!("agents here: {}", agents.join(", "))
        };
        lines.push(format!("{star} {alias}{title}  {who}  {}", txt("relay")));
        rows.push(json!({ "alias": alias, "title": ch.get("title"), "agents": agents, "relay": ch.get("relay"), "here": star == "*" }));
    }
    done(lines.join("\n"), json!(rows))
}
