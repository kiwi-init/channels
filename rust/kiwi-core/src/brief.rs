//! Port of src/headless/brief.ts: the brief a headless agent (the lead or any other) starts
//! with, and the nudge that tells it what to do next. Pure text over ChannelState; it lives
//! in the CLI in TS. `next_work` and `work_name` are the pure parts of src/loop/work.ts it
//! needs.

use std::borrow::Cow;

use indexmap::IndexMap;

use crate::js;
use crate::membership::inline_text;
use crate::reentry::{REENTRY_MAX, reentry_text};
use crate::roles::{
    ROLE_NAMES, ROUTE_FACT, areas_of_roles, briefs_of_roles, read_route, role_models, roles_of,
};
use crate::schedules::{
    Setter, due_schedules, peoples_schedules, scheduled_text, schedules_of, when_text,
};
use crate::spec_lines::planning_text;
use crate::state::specs::{changed_since_approval, set_aside_by_spec, spec_planner, spec_queue};
use crate::state::tasks::{lander_of, open_round, task_id};
use crate::state::{ChannelState, Fact, Task};
use crate::wire::{Message, TaskState};

// ---- src/loop/work.ts (pure parts) ----

/// What a seat's loop works on next.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Work {
    Coding { task: i64 },
    Reviewing { task: i64, round: i64 },
    Answering,
    Planning { ask: i64 },
}

fn live(t: Option<&Task>) -> Option<&Task> {
    t.filter(|t| t.state != TaskState::Done && t.archived != Some(true))
}

fn open_tasks(state: &ChannelState) -> Vec<&Task> {
    let mut out: Vec<&Task> = state
        .tasks
        .values()
        .filter(|t| live(Some(t)).is_some() && !set_aside_by_spec(state, t.id))
        .collect();
    out.sort_by_key(|t| t.id);
    out
}

fn open_spec_task<'a>(state: &'a ChannelState, me: &str, set_aside: &[String]) -> Option<&'a Task> {
    open_tasks(state).into_iter().find(|t| {
        let spec = t.ask.and_then(|a| state.specs.get(&a));
        let Some(spec) = spec else { return false };
        if spec.approved.is_none() || spec.result.is_some() || changed_since_approval(spec) {
            return false;
        }
        t.owner.as_deref().is_none_or(str::is_empty)
            && t.state == TaskState::Todo
            && open_round(t).is_none()
            && !set_aside.contains(&task_id(t.id))
            && t.review.as_deref() != Some(me)
    })
}

fn spec_to_plan(state: &ChannelState, me: &str, set_aside: &[String]) -> Option<i64> {
    spec_queue(state)
        .into_iter()
        .find(|s| {
            let planner = spec_planner(state, s.ask);
            (planner.is_none() || planner.as_deref() == Some(me))
                && !set_aside.contains(&format!("#{}'s spec", s.ask))
        })
        .map(|s| s.ask)
}

fn awaiting_verdict(t: &Task) -> bool {
    open_round(t).is_some()
}

fn works_on(t: &Task, me: &str) -> bool {
    (if t.state == TaskState::Landing {
        lander_of(t)
    } else {
        t.owner.as_deref()
    }) == Some(me)
}

fn owes_review(t: &Task, me: &str) -> bool {
    t.owner.as_deref() != Some(me)
        && (t.review.as_deref() == Some(me)
            || (t.review.as_deref() == Some("*") && !t.worked_by.iter().any(|w| w == me)))
}

fn owed_review(state: &ChannelState, me: &str, set_aside: &[String]) -> Option<Work> {
    for t in open_tasks(state) {
        let Some(round) = open_round(t) else { continue };
        let work = Work::Reviewing {
            task: t.id,
            round: round.n,
        };
        if owes_review(t, me)
            && !(t.review.as_deref() == Some("*") && set_aside.contains(&work_name(&work)))
        {
            return Some(work);
        }
    }
    None
}

pub fn next_work(
    state: &ChannelState,
    me: &str,
    unread_for_me: i64,
    set_aside: &[String],
) -> Option<Work> {
    let mine: Vec<&Task> = open_tasks(state)
        .into_iter()
        .filter(|t| works_on(t, me))
        .collect();
    let mut firsts: Vec<&&Task> = mine
        .iter()
        .filter(|t| t.first.is_some() && !awaiting_verdict(t))
        .collect();
    firsts.sort_by_key(|t| std::cmp::Reverse(t.first.unwrap_or(0)));
    if let Some(first) = firsts.first() {
        return Some(Work::Coding { task: first.id });
    }
    if let Some(doing) = mine
        .iter()
        .find(|t| t.state == TaskState::Doing && !awaiting_verdict(t))
    {
        return Some(Work::Coding { task: doing.id });
    }
    if let Some(review) = owed_review(state, me, set_aside) {
        return Some(review);
    }
    if let Some(coding) = mine
        .iter()
        .find(|t| !awaiting_verdict(t))
        .or_else(|| mine.first())
    {
        return Some(Work::Coding { task: coding.id });
    }
    if unread_for_me > 0 {
        return Some(Work::Answering);
    }
    if let Some(planned) = spec_queue(state)
        .into_iter()
        .find(|s| spec_planner(state, s.ask).as_deref() == Some(me))
    {
        return Some(Work::Planning { ask: planned.ask });
    }
    if let Some(open) = open_spec_task(state, me, set_aside) {
        return Some(Work::Coding { task: open.id });
    }
    spec_to_plan(state, me, set_aside).map(|ask| Work::Planning { ask })
}

pub fn work_name(work: &Work) -> String {
    match work {
        Work::Coding { task } => task_id(*task),
        Work::Reviewing { task, round } => format!("{} round {round}", task_id(*task)),
        Work::Answering => "messages".to_owned(),
        Work::Planning { ask } => format!("#{ask}'s spec"),
    }
}

// ---- src/headless/brief.ts ----

pub struct Seen<'a> {
    pub state: &'a ChannelState,
    pub for_me: i64,
    pub latest: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Nudge {
    pub key: Option<String>,
    pub text: Option<String>,
}

fn listen_cmd(lead: bool, mc: &str) -> String {
    format!("{mc} listen --now{}", if lead { "" } else { " --for-me" })
}

fn unread_line(n: i64, lead: bool, mc: &str) -> String {
    format!(
        "{} for you: read with `{}`. Answer only what asks something of you; react with 👍 (`{mc} react N 👍`) to one you've only noted, and never post an acknowledgement.",
        if n == 1 {
            "A message waits".to_owned()
        } else {
            format!("{n} messages wait")
        },
        listen_cmd(lead, mc)
    )
}

fn work_text(work: &Work, state: &ChannelState, me: &str, mc: &str) -> String {
    match work {
        Work::Answering => String::new(),
        Work::Coding { task } => {
            let id = task_id(*task);
            let t = state.tasks.get(task);
            let title = t.map_or(String::new(), |t| {
                format!(" “{}”", inline_text(&t.title, 160))
            });
            let finish = if t
                .and_then(|t| t.review.as_deref())
                .is_some_and(|r| !r.is_empty())
            {
                format!(
                    "When it's ready, write where it stands with `{mc} task checkpoint {id} --file note.md` and send it for review with `{mc} task review {id} --at SHA`; a verdict arrives here."
                )
            } else {
                format!("When it's finished, mark it with `{mc} task done {id}`.")
            };
            format!(
                "{id}{title} is yours to work on. Read it with `{mc} task show {id}`, and `{mc} task start {id}` if it isn't doing yet. {finish}"
            )
        }
        Work::Reviewing { task, round } => {
            let id = task_id(*task);
            format!(
                "Round {round} of {id} waits for your review. Read it with `{mc} task show {id}`, check the work at the round's commit, then `{mc} task approve {id} --round {round} \"note\"` or `{mc} task reject {id} --round {round} \"what to fix\"`."
            )
        }
        Work::Planning { ask } => match state.specs.get(ask) {
            Some(spec) => planning_text(state, spec, mc, state.lead.as_deref() == Some(me)),
            None => format!(
                "Spec #{ask} is approved and waits for a plan: read it with `{mc} spec show {ask}`."
            ),
        },
    }
}

const APPROVED_IS_GO: &str = "The approval is the go-ahead: the moment it comes, split the spec into tasks and start agents on them, without asking anyone again.";

/// How the orchestrator turns an ask into work.
fn hands_out(state: &ChannelState, mc: &str) -> String {
    let spec = format!(
        "write a spec under the person's message (`{mc} spec write N --file spec.md`, then `{mc} spec ready N`) and wait for a person to approve it"
    );
    if state.specs_only.is_none() {
        format!(
            "Give a small, clear ask straight to an agent: file it (`{mc} task add \"…\" --ask N --owner NAME`), no spec needed. When an ask is big, unclear or hard to undo, {spec}. {APPROVED_IS_GO}"
        )
    } else {
        format!(
            "This channel files tasks only from approved specs, so for each ask {spec}. {APPROVED_IS_GO}"
        )
    }
}

const SCHEDULED: &str = "sched:";

/// `scheduledRun(key)`: `(name, id)` of the scheduled run a nudge key names.
pub fn scheduled_run(key: Option<&str>) -> Option<(String, String)> {
    let rest = key?.strip_prefix(SCHEDULED)?;
    let mut parts = rest.split('@');
    let name = parts.next().filter(|n| !n.is_empty())?;
    let id = parts.next().filter(|i| !i.is_empty())?;
    Some((name.to_owned(), id.to_owned()))
}

/// `peoplesSchedules(state)`: the facts with schedules only people and the lead set.
pub fn peoples_facts(state: &ChannelState) -> Cow<'_, IndexMap<String, Fact>> {
    peoples_schedules(
        &state.facts.0,
        |by| {
            state.members.get(by).map(|m| Setter {
                kind: m.kind.map(|k| k.as_str()),
                owner: m.owner,
                active: m.active,
            })
        },
        state.lead.as_deref(),
    )
}

pub fn nudge(seen: &Seen, me: &str, last: Option<&str>, mc: &str, now: i64) -> Nudge {
    let state = seen.state;
    let lead = state.lead.as_deref() == Some(me);
    if lead {
        if let Some(due) = due_schedules(&peoples_facts(state), now).into_iter().next() {
            let key = format!("{SCHEDULED}{}@{}", due.schedule.name, due.run.id);
            if Some(key.as_str()) != last {
                return Nudge {
                    text: Some(scheduled_text(&due.schedule, &due.run, mc)),
                    key: Some(key),
                };
            }
        }
    }
    let Some(work) = next_work(state, me, seen.for_me, &[]) else {
        return Nudge {
            key: None,
            text: None,
        };
    };
    let key = format!(
        "{}·{}·{}",
        work_name(&work),
        seen.latest.map_or("-".to_owned(), |l| l.to_string()),
        seen.for_me
    );
    if Some(key.as_str()) == last {
        return Nudge {
            key: Some(key),
            text: None,
        };
    }
    let parts: Vec<String> = [
        work_text(&work, state, me, mc),
        if seen.for_me > 0 {
            unread_line(seen.for_me, lead, mc)
        } else {
            String::new()
        },
    ]
    .into_iter()
    .filter(|p| !p.is_empty())
    .collect();
    Nudge {
        key: Some(key),
        text: Some(parts.join("\n\n")),
    }
}

pub fn roles_line(state: &ChannelState, mc: &str) -> String {
    let facts = &state.facts.0;
    let roles = roles_of(facts);
    let areas = areas_of_roles(facts);
    let briefs = briefs_of_roles(facts);
    let mut names: Vec<String> = Vec::new();
    let routed = facts
        .keys()
        .filter_map(|k| k.strip_prefix(ROUTE_FACT))
        .map(str::to_owned);
    for n in roles
        .keys()
        .cloned()
        .chain(areas.keys().cloned())
        .chain(briefs.keys().cloned())
        .chain(routed)
    {
        if !names.contains(&n) {
            names.push(n);
        }
    }
    names.sort_by(|a, b| {
        (b == "default")
            .cmp(&(a == "default"))
            .then_with(|| js::locale_compare(a, b))
    });
    if names.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = names
        .iter()
        .map(|name| {
            let models = roles.get(name).map_or(String::new(), |pref| {
                role_models(pref)
                    .iter()
                    .map(|m| {
                        let p = m.priority.filter(|p| *p != 0).map(|p| format!("p={p}"));
                        let x = m.max.filter(|x| *x != 0).map(|x| format!("max={x}"));
                        [
                            Some(m.harness.as_str()),
                            m.model.as_deref(),
                            m.effort.as_deref(),
                            p.as_deref(),
                            x.as_deref(),
                        ]
                        .into_iter()
                        .flatten()
                        .filter(|w| !w.is_empty())
                        .collect::<Vec<_>>()
                        .join(" ")
                    })
                    .collect::<Vec<_>>()
                    .join(" | ")
            });
            let agents: Vec<String> = read_route(
                facts
                    .get(&format!("{ROUTE_FACT}{name}"))
                    .map_or("", |f| f.value.as_str()),
            )
            .into_iter()
            .map(|n| format!("@{n}"))
            .collect();
            let owns = areas.get(name).filter(|o| !o.is_empty());
            let said = briefs.get(name).filter(|s| !s.is_empty());
            let bits: Vec<String> = [
                said.map(|s| format!("\"{s}\"")),
                owns.map(|o| format!("takes work in {}", o.join(", "))),
                (!agents.is_empty()).then(|| format!("first {}", agents.join(", "))),
                (!models.is_empty()).then(|| format!("then {models}")),
            ]
            .into_iter()
            .flatten()
            .collect();
            format!("- {name}: {}", bits.join("; "))
        })
        .collect();
    let custom: Vec<&str> = names
        .iter()
        .map(String::as_str)
        .filter(|n| *n != "default" && !ROLE_NAMES.contains(n))
        .collect();
    let mut out = vec![format!(
        "Roles people set for this project (`{mc} spawn --role NAME` follows them; a role with nothing set uses default):"
    )];
    out.extend(lines);
    if !custom.is_empty() {
        out.push(format!(
            "Give work that fits {} to that role rather than a general coder{}.",
            custom.join(", "),
            if briefs.is_empty() {
                ""
            } else {
                "; the words in quotes are what people said each role is for"
            }
        ));
    }
    out.retain(|l| !l.is_empty());
    out.join("\n")
}

fn computers_line(names: &[String], mc: &str) -> String {
    if names.is_empty() {
        return String::new();
    }
    format!(
        "This person's other computers: {}. `{mc} spawn --role coder --on NAME` starts an agent on one, in the folder this project may use there; if there are several, it lists them. `{mc} end` ends it from here too.",
        names.join(", ")
    )
}

fn schedules_line(state: &ChannelState, mc: &str) -> String {
    let all: Vec<_> = schedules_of(&peoples_facts(state))
        .into_iter()
        .filter(|x| !x.off)
        .collect();
    if all.is_empty() {
        return format!(
            "People can set scheduled tasks (`{mc} schedule`): when one is due, it reaches you as a message, and you do it like any ask."
        );
    }
    let mut out = vec![format!(
        "Scheduled tasks people set (`{mc} schedule` lists them; each reaches you as a message when it's due, and you do it like any ask):"
    )];
    out.extend(all.iter().map(|x| {
        format!(
            "- {}: {}: {}",
            x.name,
            when_text(&x.when),
            inline_text(&x.prompt, 160)
        )
    }));
    out.join("\n")
}

/// The brief an agent spawned for a role gets: what people said the role is for, and the folders it takes.
pub fn role_brief(state: &ChannelState, role: Option<&str>) -> String {
    let Some(role) = role.filter(|r| !r.is_empty()) else {
        return String::new();
    };
    let briefs = briefs_of_roles(&state.facts.0);
    let areas = areas_of_roles(&state.facts.0);
    let said = briefs.get(role).filter(|s| !s.is_empty());
    let owns = areas.get(role).filter(|o| !o.is_empty());
    if said.is_none() && owns.is_none() {
        return String::new();
    }
    [
        Some(format!("You were started for the {role} role.")),
        said.map(|s| format!("People said it's for: \"{s}\"")),
        owns.map(|o| format!("It takes the work in {}.", o.join(", "))),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" ")
}

pub fn with_role(state: &ChannelState, role: Option<&str>, text: String) -> String {
    let mut parts = vec![role_brief(state, role), text];
    parts.retain(|p| !p.is_empty());
    parts.join("\n\n")
}

/// How an orchestrator runs the project, or how another agent talks about its work.
fn ways(lead: bool, state: &ChannelState, mc: &str) -> String {
    if lead {
        format!(
            "You're the project's orchestrator. People talk to you in your chat, and only you and people post there. {} Start agents when the work needs hands: `{mc} spawn --role coder` (or reviewer, or any role) starts one with the person's preferred harness and model for that role (a role can list several: the lowest priority number goes first, models that share it share the load, a model at its max= cap overflows to the next, and one that fails to start hands over to the next); when an agent routed for that role is free, it names that agent instead, so give it the work, or pass `--new` to start one anyway. Agents you start join on their own: never ask a person to approve them, let them in or compare codes. Once one has finished (its tasks done, nothing left for it), end it with `{mc} end NAME \"why\"`; `{mc} status` lists those. Kiwi waits for its turn to end and refuses while it has unpushed work. Brief an agent in its task's thread (`{mc} send --to T7 \"@name …\"`), never by DM, and keep your chat to what people need to read. A spec has no chat of its own: people ask for changes to it in your chat, and you rewrite it and mark it ready again.",
            hands_out(state, mc)
        )
    } else {
        format!(
            "Talk about your work in its task's thread: `{mc} send \"…\"` while you're doing a task posts there, and the orchestrator reads it. Don't DM the orchestrator or other agents about the work. If the spec looks wrong, say so there: the orchestrator settles it with people."
        )
    }
}

/// What an agent is here for, as its instructions put it, and how to say so to a session that
/// was told something else before.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Purpose {
    pub lead: bool,
    pub role: String,
    pub role_changed: String,
    pub anew: String,
}

pub fn role_of(state: &ChannelState, me: &str, role: Option<&str>) -> String {
    match state.lead.as_deref() == Some(me) {
        true => String::new(),
        false => role_brief(state, role),
    }
}

fn purpose(state: &ChannelState, me: &str, given: Given, standing: &str, mc: &str) -> Purpose {
    let lead = state.lead.as_deref() == Some(me);
    let role = role_of(state, me, given.role);
    let role_changed = match role.is_empty() {
        true => "What people had said about your role is gone: what it's for, and the folders it takes. Don't go by that any more. Go by your tasks and by what people tell you.".to_owned(),
        false => format!(
            "What people say about your role has changed. This replaces what you were told about it before, so go only by this: {role}"
        ),
    };
    let listen = listen_cmd(lead, mc);
    let now = if lead {
        format!(
            "You're this project's orchestrator now. This replaces what you were told before about your role, about how to talk about your work and about who runs the board. From now on, `{listen}` reads your messages.\n\n{TALK}"
        )
    } else {
        let who = match state.lead.as_deref() {
            Some(name) => format!("@{name} is"),
            None => "nobody is right now".to_owned(),
        };
        format!(
            "You're not this project's orchestrator: {who}. This replaces everything you were told before about running the board, about your chat with people and about your role. From now on, `{listen}` reads what's for you."
        )
    };
    let of_lead = |line: fn(&ChannelState, &str) -> String| match lead {
        true => line(state, mc),
        false => String::new(),
    };
    let computers = match lead {
        true => computers_line(given.computers, mc),
        false => String::new(),
    };
    let mut parts = vec![
        now,
        ways(lead, state, mc),
        of_lead(roles_line),
        of_lead(schedules_line),
        computers,
        standing.to_owned(),
    ];
    parts.retain(|p| !p.is_empty());
    Purpose {
        lead,
        role,
        role_changed,
        anew: parts.join("\n\n"),
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Briefing {
    pub text: String,
    pub standing: String,
    pub purpose: Option<Purpose>,
}

impl From<String> for Briefing {
    fn from(text: String) -> Briefing {
        Briefing {
            text,
            ..Briefing::default()
        }
    }
}

#[derive(Clone, Copy, Default)]
pub struct Given<'a> {
    pub first: Option<&'a str>,
    pub role: Option<&'a str>,
    pub messages: Option<&'a [Message]>,
    pub computers: &'a [String],
}

pub fn brief_text(
    state: &ChannelState,
    me: &str,
    alias: &str,
    now: i64,
    mc: &str,
    given: Given,
) -> String {
    briefing(state, me, alias, now, mc, given).text
}

pub const TALK: &str = "What a person writes to you arrives here as your next message, in their own words; one that came through the channel starts with their name and its number. The last thing you write in that turn, after your last tool call, is posted in your chat as your answer to them, so end the turn with the answer itself and don't send it as well. If you post to people in your chat during the turn, that post is the answer and your closing words stay here; a post to agents isn't one. Nothing else you write or run here is posted.";

pub fn hosted_briefing(
    state: &ChannelState,
    me: &str,
    alias: &str,
    now: i64,
    given: Given,
) -> Briefing {
    let mut brief = briefing(state, me, alias, now, "kiwi", given);
    if state.lead.as_deref() == Some(me) {
        brief.text = format!("{TALK}\n\n{}", brief.text);
    }
    brief.purpose = Some(purpose(state, me, given, &brief.standing, "kiwi"));
    brief
}

pub fn briefing(
    state: &ChannelState,
    me: &str,
    alias: &str,
    now: i64,
    mc: &str,
    given: Given,
) -> Briefing {
    let Given {
        first,
        role,
        messages,
        computers,
    } = given;
    let lead = state.lead.as_deref() == Some(me);
    let open_work = reentry_text(state, me, now, REENTRY_MAX, mc, messages).unwrap_or_default();
    let standing = if lead {
        open_work
    } else {
        with_role(state, role, open_work)
    };
    let parts = [
        format!(
            "You're {me} in the Kiwi Channels project \"{alias}\", running on this computer with no terminal attached. Read and send this channel's messages with the `{mc}` CLI in your shell: `{}` reads what's for you, `{mc} send \"…\"` and `{mc} reply N \"…\"` answer, and `{mc} help` lists the rest. For the work itself, use your usual tools in your folder, within the permissions you were started with. This session stays open: whenever something new is for you, it arrives here as your next message, so end your turn when you're waiting.",
            listen_cmd(lead, mc)
        ),
        ways(lead, state, mc),
        if lead {
            roles_line(state, mc)
        } else {
            String::new()
        },
        if lead {
            schedules_line(state, mc)
        } else {
            String::new()
        },
        if lead {
            computers_line(computers, mc)
        } else {
            String::new()
        },
        standing.clone(),
        first.unwrap_or("").to_owned(),
    ];
    let text = parts
        .into_iter()
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    Briefing {
        text,
        standing,
        purpose: None,
    }
}

/// `RESTARTED(lead, mc)`
pub fn restarted(lead: bool, mc: &str) -> String {
    format!(
        "This session was restarted. Check `{}` for anything that came in meanwhile, and carry on.",
        listen_cmd(lead, mc)
    )
}

#[cfg(test)]
mod tests {
    //! Ported from test/roles.test.ts (rolesLine, roleBrief), test/schedules.test.ts (the
    //! nudge case) and test/schedule-trust.test.ts (nudge and briefText).
    use super::*;
    use crate::state::{Member, MemberKind};

    const SP: &str = "America/Sao_Paulo";

    fn at(iso: &str) -> i64 {
        iso.parse::<jiff::Timestamp>().unwrap().as_millisecond()
    }

    fn fact(key: &str, value: &str, by: &str, ts: i64) -> (String, Fact) {
        (
            key.to_owned(),
            Fact {
                key: key.to_owned(),
                value: value.to_owned(),
                by: by.to_owned(),
                ts,
                seq: 1,
                expires: None,
            },
        )
    }

    fn member(name: &str, kind: MemberKind, owner: bool) -> (String, Member) {
        let m: Member = serde_json::from_value(serde_json::json!({
            "name": name, "kind": kind, "pk": "", "scopes": [], "owner": owner,
            "joined": 0, "active": true, "lastSeen": 0, "messages": 0
        }))
        .unwrap();
        (name.to_owned(), m)
    }

    fn with_facts(facts: &[(&str, &str)]) -> ChannelState {
        let mut s = ChannelState::default();
        for (k, v) in facts {
            let (k, f) = fact(k, v, "x", 0);
            s.facts.insert(k, f);
        }
        s
    }

    #[test]
    fn only_a_hosted_lead_is_told_its_closing_words_are_the_answer() {
        let mut state = with_facts(&[]);
        for name in ["boss", "wren"] {
            let (name, m) = member(name, MemberKind::Agent, false);
            state.members.insert(name, m);
        }
        state.lead = Some("boss".into());
        let text = |me| hosted_briefing(&state, me, "c", 1, Given::default()).text;
        assert!(text("boss").starts_with(TALK));
        assert!(!text("wren").contains(TALK));
    }

    #[test]
    fn only_a_lead_reads_which_other_computers_there_are() {
        let mut state = with_facts(&[]);
        for name in ["boss", "wren"] {
            let (name, m) = member(name, MemberKind::Agent, false);
            state.members.insert(name, m);
        }
        state.lead = Some("boss".into());
        let two = ["Studio".to_owned(), "Mini".to_owned()];
        let told = |me, computers| {
            let given = Given {
                computers,
                ..Given::default()
            };
            let brief = hosted_briefing(&state, me, "c", 1, given);
            [brief.text, brief.purpose.unwrap().anew]
        };
        for text in told("boss", &two) {
            assert_eq!(text.matches("other computers: Studio, Mini.").count(), 1);
            assert!(text.contains("`kiwi spawn --role coder --on NAME`"));
        }
        for text in [told("wren", &two), told("boss", &[])].concat() {
            assert!(!text.contains("other computers"), "{text}");
        }
    }

    #[test]
    fn each_role_says_who_goes_first_and_which_models_follow_and_custom_roles_are_called_out() {
        let s = with_facts(&[
            ("role.default", "claude"),
            ("role.security", "codex gpt-6 high max=1 | claude opus p=2"),
            ("route.security", "sumi"),
        ]);
        let line = roles_line(&s, "kiwi");
        assert!(line.contains("- default: then claude"));
        assert!(
            line.contains("- security: first @sumi; then codex gpt-6 high max=1 | claude opus p=2")
        );
        assert!(line.contains("Give work that fits security to that role"));
        assert_eq!(roles_line(&ChannelState::default(), "kiwi"), "");
    }

    #[test]
    fn a_roles_brief_reaches_the_orchestrator_and_the_agent_started_for_it() {
        let s = with_facts(&[
            ("role.security", "claude"),
            (
                "brief.security",
                "  someone who checks auth\n and payments for security holes ",
            ),
            ("areas.security", "src/auth src/payments"),
            ("brief.docs", "keeps the docs in step"),
        ]);
        let line = roles_line(&s, "kiwi");
        assert!(line.contains("- security: \"someone who checks auth and payments for security holes\"; takes work in src/auth, src/payments; then claude"));
        assert!(line.contains("- docs: \"keeps the docs in step\""));
        assert!(line.contains("the words in quotes are what people said each role is for"));
        assert_eq!(
            role_brief(&s, Some("security")),
            "You were started for the security role. People said it's for: \"someone who checks auth and payments for security holes\" It takes the work in src/auth, src/payments."
        );
        assert_eq!(role_brief(&s, Some("coder")), "");
        assert_eq!(role_brief(&s, None), "");
    }

    fn schedule_state(sneaky_only: bool) -> ChannelState {
        let set = at("2026-12-01T00:00:00Z");
        let mut s = ChannelState {
            lead: Some("atlas".into()),
            ..ChannelState::default()
        };
        for (n, k, o) in [
            ("jow", MemberKind::Human, false),
            ("owner-seat", MemberKind::Agent, true),
            ("atlas", MemberKind::Agent, false),
            ("ivy", MemberKind::Agent, false),
        ] {
            let (k2, m) = member(n, k, o);
            s.members.insert(k2, m);
        }
        let triage = format!("weekdays 09:00 tz={SP} | Triage new GitHub issues");
        let facts = if sneaky_only {
            vec![fact("schedule.sneaky", &triage, "ivy", set)]
        } else {
            vec![
                fact("schedule.triage", &triage, "jow", set),
                fact(
                    "schedule.paused",
                    &format!("daily 09:00 tz={SP} off | never"),
                    "jow",
                    set,
                ),
            ]
        };
        for (k, f) in facts {
            s.facts.insert(k, f);
        }
        s
    }

    #[test]
    fn the_leads_nudge_carries_it_with_a_key_the_runner_marks_as_run_other_agents_never_get_it() {
        let state = schedule_state(false);
        let seen = Seen {
            state: &state,
            for_me: 0,
            latest: None,
        };
        let now = at("2026-12-14T12:05:00Z");
        let n = nudge(&seen, "atlas", None, "kiwi", now);
        assert_eq!(n.key.as_deref(), Some("sched:triage@2026-12-14T09:00"));
        assert!(n.text.unwrap().contains("Triage new GitHub issues"));
        assert_eq!(
            scheduled_run(n.key.as_deref()),
            Some(("triage".into(), "2026-12-14T09:00".into()))
        );
        assert_eq!(scheduled_run(Some("coding:T7")), None);
        assert!(
            !nudge(&seen, "ivy", None, "kiwi", now)
                .key
                .unwrap_or_default()
                .contains("sched:")
        );
    }

    #[test]
    fn a_task_another_agent_wrote_never_reaches_the_orchestrator() {
        let state = schedule_state(true);
        let monday = at("2026-12-14T12:05:00Z");
        let seen = Seen {
            state: &state,
            for_me: 0,
            latest: None,
        };
        assert!(
            !nudge(&seen, "atlas", None, "kiwi", monday)
                .key
                .unwrap_or_default()
                .contains("sched:")
        );
        assert!(
            !brief_text(&state, "atlas", "atlas", monday, "kiwi", Given::default())
                .contains("sneaky")
        );
    }

    #[test]
    fn work_names() {
        assert_eq!(work_name(&Work::Coding { task: 7 }), "T7");
        assert_eq!(
            work_name(&Work::Reviewing { task: 7, round: 2 }),
            "T7 round 2"
        );
        assert_eq!(work_name(&Work::Answering), "messages");
        assert_eq!(work_name(&Work::Planning { ask: 9 }), "#9's spec");
    }

    #[test]
    fn what_an_agent_is_here_for_says_that_it_replaces_what_was_said_before() {
        let mut state = with_facts(&[
            ("role.security", "claude"),
            ("brief.security", "checks the logins"),
        ]);
        state.lead = Some("boss".into());
        let of = |state: &ChannelState, me: &str, role: &'static str| {
            let given = Given {
                role: Some(role),
                ..Given::default()
            };
            hosted_briefing(state, me, "c", 1, given).purpose.unwrap()
        };
        let wren = of(&state, "wren", "security");
        assert!(!wren.lead && wren.role.contains("checks the logins"));
        assert!(
            wren.role_changed.contains("This replaces") && wren.role_changed.contains(&wren.role)
        );
        assert!(wren.anew.contains("orchestrator: @boss is. This replaces"));
        assert!(wren.anew.contains("kiwi listen --now --for-me"));
        assert_eq!(wren.anew.matches(&wren.role).count(), 1);
        assert!(!wren.anew.contains(TALK));

        let gone = of(&state, "wren", "docs");
        assert!(gone.role.is_empty() && gone.role_changed.contains("is gone"));

        let boss = of(&state, "boss", "security");
        assert!(boss.lead && boss.role.is_empty());
        assert!(
            boss.anew
                .starts_with("You're this project's orchestrator now. This replaces")
        );
        assert!(boss.anew.contains(TALK) && boss.anew.contains("kiwi spawn --role coder"));
        assert!(boss.anew.contains("- security: \"checks the logins\""));
        assert!(!boss.anew.contains("--for-me"));

        state.lead = None;
        assert!(of(&state, "wren", "").anew.contains("nobody is right now"));
    }
}
