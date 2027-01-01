//! `kiwi channels` (channel.ts channels): the channels on this computer, the agents with
//! keys in each, and a `*` on the ones this folder has a seat in.

use super::{Out, done, fail, pos};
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
    let aside = cfg
        .get("aside")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if channels.is_empty() && aside.is_empty() {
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
            crate::session::people::members_in(&cfg, &shared.home, txt("roomId"))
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
    for (alias, ch) in &aside {
        let relay = ch.get("relay").and_then(Value::as_str).unwrap_or_default();
        lines.push(format!(
            "  {alias}  set aside, bring it back with: kiwi channel restore {}  {relay}",
            kiwi_core::wake::shell_word(alias)
        ));
        rows.push(json!({ "alias": alias, "title": ch.get("title"), "agents": [], "relay": ch.get("relay"), "here": false, "aside": true }));
    }
    done(lines.join("\n"), json!(rows))
}

pub fn restore(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let name = pos(c, 0).ok_or_else(|| fail("usage: kiwi channel restore NAME"))?;
    let alias = crate::session::people::restore_aside(&shared.home, name).map_err(fail)?;
    let renamed = match alias == name {
        true => String::new(),
        false => format!(" as \"{alias}\", because another channel has its name now"),
    };
    done(
        format!("\"{name}\" is back on this computer{renamed}, with the keys it had"),
        json!({ "restored": alias }),
    )
}
