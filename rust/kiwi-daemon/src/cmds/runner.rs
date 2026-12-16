//! `agent runner` (TS src/cli/commands/runner.ts): the lead's routine moves, without an LLM,
//! under the owner's flow rules. Each tick takes the `flow-runner` lease, reads the channel,
//! asks `plan_flow` what to do, and does it: place a task on an idle seat, merge a PR that
//! is ready, or escalate once to the lead. `--once` runs one tick; `--dry-run` says what it
//! would do. Lines are printed as they happen (a streaming path, like `listen`).

use super::stream::Frames;
use super::{Out, done, fail, fail_exit};
use crate::presence::PROBE_WAIT;
use crate::session::tasks::TaskChange;
use crate::store::now_ms;
use crate::Shared;
use kiwi_core::flow::{FlowAction, FlowMode, Parsed, action_text, plan_flow, rules_of};
use kiwi_core::mover::channel_owner;
use kiwi_core::state::tasks::task_id;
use kiwi_core::state::types::MergeMethod;
use kiwi_core::send::SendOptions;
use kiwi_ipc::CmdParams;
use serde_json::json;
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

const LEASE: &str = "flow-runner";
const LEASE_SECONDS: f64 = 300.0;
const TICK: Duration = Duration::from_secs(30);
const HELD: i32 = 3;

/// Which runner paths stream: `agent runner`, in every form.
pub fn streams(c: &CmdParams) -> bool {
    c.path == ["agent", "runner"]
}

fn flag(c: &CmdParams, k: &str) -> bool {
    c.args.get(k).and_then(serde_json::Value::as_bool) == Some(true)
}

/// `stamp()` in runner.ts: the UTC time of day, `HH:MM:SS`.
fn stamp(at: i64) -> String {
    jiff::Timestamp::from_millisecond(at)
        .map(|t| t.strftime("%H:%M:%S").to_string())
        .unwrap_or_default()
}

/// `actionKey` in runner.ts: what the runner has already done or said, so a tick never
/// repeats it.
fn action_key(a: &FlowAction) -> String {
    match a {
        FlowAction::Land { task, head, .. } => format!("land:{task}:{head}"),
        FlowAction::Held { task, why, .. } => format!("held:{task}:{why}"),
        FlowAction::Escalate { task, key, .. } => format!("esc:{task}:{key}"),
        FlowAction::Place { task, to, .. } => format!("place:{task}:{to}"),
    }
}

/// `merge` in runner.ts: `gh pr merge`, pinned to the head the runner judged. Returns
/// whether it merged, and the last line gh printed.
async fn merge(repo: &str, number: i64, method: MergeMethod, head: &str) -> (bool, String) {
    let (repo, head) = (repo.to_string(), head.to_string());
    let flag = format!("--{}", method.as_str());
    let out = tokio::task::spawn_blocking(move || {
        std::process::Command::new("gh")
            .args([
                "pr",
                "merge",
                &number.to_string(),
                "--repo",
                &repo,
                &flag,
                "--match-head-commit",
                &head,
            ])
            .output()
    })
    .await;
    match out {
        Ok(Ok(o)) => {
            let text = if o.status.success() {
                String::from_utf8_lossy(&o.stdout).into_owned()
            } else {
                String::from_utf8_lossy(&o.stderr).into_owned()
            };
            let said = text
                .trim()
                .lines()
                .last()
                .unwrap_or("")
                .to_string();
            (o.status.success(), said)
        }
        Ok(Err(e)) => (false, e.to_string()),
        Err(e) => (false, e.to_string()),
    }
}

/// One line on the runner's output, through the caller's stream.
fn say(f: &Frames, text: &str) {
    f.line(&format!("{} {}", stamp(now_ms()), text));
}

/// Answer `agent runner [--once] [--dry-run]`: a loop that ticks every 30 seconds until the
/// caller hangs up, or one tick with `--once`.
pub async fn cmd(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Option<Out> {
    if !streams(c) {
        return None;
    }
    Some(run(shared, f, c).await)
}

async fn run(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Out {
    let (alias, agent) = crate::session::seat_for(&shared.home, &c.args, &c.env, &c.cwd)
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let once = flag(c, "once");
    let dry_run = flag(c, "dry-run");
    let mut done_keys: HashSet<String> = HashSet::new();
    loop {
        let online: HashSet<String> = crate::presence::who(shared, &alias, &agent, PROBE_WAIT)
            .await?
            .into_keys()
            .collect();
        let mut s = seat.lock().await;
        let me = s.me().to_string();
        let lease = s
            .lease(
                &shared.store,
                LEASE,
                LEASE_SECONDS,
                Some("the flow runner"),
                None,
            )
            .await
            .map_err(|e| fail(e.text()))?;
        if lease.holder.as_deref() != Some(me.as_str()) {
            let holder = lease.holder.unwrap_or_else(|| "someone".into());
            return Err(fail_exit(
                format!("{holder} runs the flow in this channel already (kiwi lock shows it)"),
                HELD,
            ));
        }
        let view = s
            .state(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?;
        let state = view.state;
        match rules_of(&state) {
            Parsed::Error { error } => say(f, &error),
            Parsed::Rules { rules, .. } if rules.mode == FlowMode::Off => say(
                f,
                "flow is off: the owner turns it on with kiwi note flow '{\"mode\":\"dry\",\"place\":true,\"land\":true}'",
            ),
            Parsed::Rules { rules, .. } => {
                let dry = rules.mode == FlowMode::Dry || dry_run;
                let actions = plan_flow(&state, &rules, |n| online.contains(n), now_ms());
                for a in &actions {
                    let key = action_key(a);
                    if !done_keys.insert(key) {
                        continue;
                    }
                    let text = action_text(a);
                    if let FlowAction::Held { .. } = a {
                        say(f, &text);
                        continue;
                    }
                    if dry {
                        say(f, &format!("would {text}"));
                        continue;
                    }
                    match a {
                        FlowAction::Place { task, to, why } => {
                            let note = format!("placed by the flow runner: {why}");
                            match s
                                .task_handoff(&shared.store, *task, to, Some(&note), false)
                                .await
                            {
                                Ok(_) => say(f, &text),
                                Err(e) => say(f, &format!("couldn't {text}: {}", e.text())),
                            }
                        }
                        FlowAction::Land {
                            task,
                            repo,
                            number,
                            head,
                            method,
                            ..
                        } => {
                            let (ok, said) = merge(repo, *number, *method, head).await;
                            say(
                                f,
                                &format!(
                                    "{text}: {}",
                                    if ok {
                                        "merged".to_string()
                                    } else {
                                        format!("not merged ({said})")
                                    }
                                ),
                            );
                            if !ok {
                                let change = TaskChange {
                                    note: Some(format!(
                                        "the flow runner couldn't merge {repo}#{number}: {said}"
                                    )),
                                    ..Default::default()
                                };
                                if let Err(e) =
                                    s.task_update(&shared.store, *task, change, None).await
                                {
                                    say(f, &format!("couldn't {text}: {}", e.text()));
                                }
                            }
                        }
                        FlowAction::Held { .. } => {}
                        FlowAction::Escalate { task, why, .. } => {
                            let to = if state.lead.as_deref() == Some(me.as_str()) {
                                channel_owner(&state)
                            } else {
                                state.lead.clone()
                            };
                            let Some(to) = to else { continue };
                            let body = format!(
                                "@{to} {why}. The flow runner escalates it once; {} needs a move from someone.",
                                task_id(*task)
                            );
                            let opts = SendOptions {
                                to: Some(vec![to.clone()]),
                                task: Some(*task),
                                ..Default::default()
                            };
                            match s.post_msg(&shared.store, &body, opts).await {
                                Ok(_) => say(f, &format!("{text} (to {to})")),
                                Err(e) => say(f, &format!("couldn't {text}: {}", e.text())),
                            }
                        }
                    }
                }
                if actions.is_empty() {
                    say(f, "nothing to do");
                }
            }
        }
        drop(s);
        if once {
            return done("", json!({ "once": true }));
        }
        tokio::select! {
            _ = tokio::time::sleep(TICK) => {}
            _ = f.closed() => return done("", json!({ "stopped": true })),
        }
    }
}
