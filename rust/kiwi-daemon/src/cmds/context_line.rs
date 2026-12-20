//! `context-line on|off|status` (TS src/cli/commands/context-line.ts): whether the Stop hook
//! asks a seat to checkpoint once its context passes the line. The setting lives in config.json
//! as `contextLine`, and only `off` turns it off (absent means on, as `contextLineOn` in TS).
//! Reached as `internal context-line …`, the plumbing path the CLI sends.

use super::{Out, done, fail, pos};
use crate::Shared;
use crate::hooks::config::{self, Config};
use crate::hooks::reach::context_line_on;
use kiwi_core::format::tokens_word;
use kiwi_core::hook_text::context_line::CONTEXT_LINE;
use kiwi_ipc::CmdParams;
use serde_json::json;
use std::sync::Arc;

const USAGE: &str = "usage: context-line on|off|status [--json]";

/// Answer `internal context-line …`; None for other paths.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    if c.path != ["internal"] || pos(c, 0) != Some("context-line") {
        return None;
    }
    Some(super::on_blocking_pool(shared, c, run).await)
}

fn status_text(on: bool) -> String {
    let words = tokens_word(CONTEXT_LINE as f64);
    if on {
        format!(
            "the context line is on for this computer: past {words} tokens, the Stop hook asks a Claude Code or Codex seat to write where each of its open tasks stands (and the lead where the channel stands) with kiwi task checkpoint before it ends its turn, once per crossing"
        )
    } else {
        format!(
            "the context line is off for this computer: nothing is said at {words} tokens (kiwi context-line on turns it on)"
        )
    }
}

fn said(on: bool) -> Out {
    let state = if on { "on" } else { "off" };
    done(status_text(on), json!({ "contextLine": state }))
}

fn run(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let home = shared.home.as_path();
    let sub = pos(c, 1).unwrap_or("status");
    if sub == "status" {
        let cfg: Config = config::load(home).map_err(fail)?;
        return said(context_line_on(&cfg));
    }
    if sub != "on" && sub != "off" {
        return Err(fail(USAGE));
    }
    config::update(home, |cfg| {
        cfg.insert("contextLine".into(), json!(sub));
    })
    .map_err(fail)?;
    said(sub == "on")
}
