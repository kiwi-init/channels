//! Port of packages/core/src/state/fold-events.ts.
//!
//! `applyEvent(c, m, ev, member, at, reject)`: one event's effect on the fold. The TS
//! `FoldCtx` is the `Cursor` itself; `reject` is `Cursor::reject`; `c.closed` is the
//! `StepMark.closed` list each mark collects, turned into duty notes right after.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{Map, Value};

use crate::checks::{CheckArtifact, run_pin, safe_integer};
use crate::js;
use crate::membership::inline_text;
use crate::needs::{clean_needs, clean_needs_text};
use crate::personality::clean_persona;
use crate::prs::{branch_links, open_heads, pr_links, pr_of_task};
use crate::review_check::recorded_runs;
use crate::room_rules::{dm_pair, in_room, leave_seal, root_of, self_only};
use crate::scopes::read_scopes;
use crate::serde_util::OMap;
use crate::stage::{approved_at, same_head};
use crate::state::assignments::{
    Sender, claim_refusal, first_approval_refusal, hold_refusal, holder_refusal, judge_refusal,
    move_refusal, moves, place_in, reassign, save_snapshot, take_hold,
};
use crate::state::checkpoint_asks::{AskEvent, AskView, checkpoint_ask_refusal, keep_ask};
use crate::state::fold::{Cursor, Ev, Malformed, Step, jsv, step_mark};

use crate::state::compact::unnamed_tasks;
use crate::state::github::{add_release, apply_github, drop_release, pr_key, repo_key};
use crate::state::landing_steps::{
    Editor, Said, StepMark, StepView, advance, artifact_words, edit_steps, has_open_steps,
    landed_refusal, observed_refusal, reseed_then, say, see, see_answered, see_then_steps,
    seed_steps, step_edit_refusal,
};
use crate::state::lead::{lead_checkpoint_key, lead_checkpoint_key_refusal};
use crate::state::leases::{free, take};
use crate::state::people::{is_person, own_seat, sponsors_agent};
use crate::state::repos::repos_of;
use crate::state::reset::{ResetEv, add_reset_refusal, clear_on_card, mark_reset, reset_refusal};
use crate::state::rooms::room_name;
use crate::state::tasks::{
    FromWho, LandingChange, VerdictEv, current_state, lander_of, landing_refusal, landing_reopens,
    link_refusal, new_run, open_round, review_claim_refusal, review_move_refusal, review_ways_out,
    reviewer_title, revised_out, run_refusal, task_id, verdict_refusal, worked,
};
use crate::state::types::*;
use crate::steps::{
    StepEdit, landed_step_refusal, step_by_id, step_text, steps_of_then, then_changed,
};
use crate::wire::{
    CheckpointOwed, ForkedFrom, GENERAL_ROOM, GithubNote, IssueRef, KeptEvidence, KeptHow,
    MAX_CHARTER, MAX_NICKNAME, MAX_ROOMS, MAX_TAGS, MemberPicture, Message, NUMBERED_OPS,
    PROOF_MAX, Power, RoomMember, RoomSeal, TASK_TITLE_MAX_LENGTH, TaskState, Verdict,
    clean_forked_from, has_landing, power_change, truthy,
};

fn fork_mark(x: Option<&Value>) -> Option<ForkedFrom> {
    clean_forked_from(x)
}

/// `cleanNeeds(given)` for an event's `needs`: text splits on spaces and commas, a list
/// reads each item as text, anything else is no needs.
fn needs_of(given: &Value) -> Vec<String> {
    match given {
        Value::String(s) => clean_needs_text(s),
        Value::Array(a) => clean_needs(&a.iter().map(|x| jsv(Some(x))).collect::<Vec<_>>()),
        _ => Vec::new(),
    }
}

fn trust_only(what: &str) -> String {
    format!("only the owner, or a person they fully trust, {what}")
}

fn manages_agent(holds: bool, by: &Member, target: Option<&Member>) -> bool {
    holds
        && !by.owner
        && by.kind == Some(MemberKind::Human)
        && target
            .is_some_and(|t| t.kind == Some(MemberKind::Agent) && !t.owner && t.name != by.name)
}

/// `ev[k]` as `undefined` (None), `null` (Some(None)) or text; anything else is a
/// shape the fold can't read.
fn maybe_text<'a>(ev: &Ev<'a>, k: &str) -> Step<Option<Option<&'a str>>> {
    match ev.get(k) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(s)) => Ok(Some(Some(s.as_str()))),
        Some(_) => Err(Malformed),
    }
}

fn or_none(s: Option<&str>) -> Option<&str> {
    s.filter(|x| !x.is_empty())
}

fn some_trimmed(s: Option<&str>) -> Option<String> {
    s.map(js::trim).filter(|t| !t.is_empty()).map(str::to_owned)
}

/// `approvalHoldsAgain(t, head, mark)`.
fn approval_holds_again(t: &mut Task, head: &str, mark: &StepMark) {
    let Some(last) = t.rounds.last() else { return };
    let by = match &last.result {
        RoundResult::Approved { by, .. } => by.clone(),
        _ => return,
    };
    if t.state != TaskState::Review || last.stale.is_none() || !approved_at(last, head) {
        return;
    }
    t.rounds.last_mut().unwrap().stale = None;
    t.state = TaskState::Landing;
    t.approved_by = Some(by);
    t.notes.push(TaskNote {
        seq: mark.seq,
        by: mark.by.to_owned(),
        ts: mark.at,
        text: format!(
            "head {} is the approved code: the approval holds again",
            js::slice_to(head, 7)
        ),
        checkpoint: false,
        assign: false,
    });
    t.updated_at = mark.at;
    advance(t, mark);
}

/// `headMoved(t, pr, mark)`.
fn head_moved(t: &mut Task, pr: &GithubPr, sha: &str, mark: &StepMark) {
    let Some(last) = t.rounds.last() else { return };
    if !matches!(last.result, RoundResult::Approved { .. }) || or_none(last.at.as_deref()).is_none()
    {
        return;
    }
    if approved_at(last, sha) {
        return approval_holds_again(t, sha, mark);
    }
    if t.state != TaskState::Landing {
        return;
    }
    t.rounds.last_mut().unwrap().stale = Some(mark.seq);
    t.state = TaskState::Review;
    t.approved_by = None;
    t.notes.push(TaskNote {
        seq: mark.seq,
        by: mark.by.to_owned(),
        ts: mark.at,
        text: format!(
            "new head {} on {}#{} after the approval: back to review",
            js::slice_to(sha, 7),
            pr.repo,
            pr.number
        ),
        checkpoint: false,
        assign: false,
    });
    t.updated_at = mark.at;
}

/// `keptRefusal(task, kept, from, lead)`.
fn kept_refusal(task: &Task, kept: &KeptEvidence, from: &str, lead: bool) -> Option<String> {
    let id = task_id(task.id);
    if Some(from) != task.owner.as_deref() && !lead {
        return Some(format!(
            "only {} or the lead records that {id}'s approval holds at a new head",
            task.owner.as_deref().unwrap_or("its owner")
        ));
    }
    let last = task.rounds.last();
    let at = last
        .filter(|l| matches!(l.result, RoundResult::Approved { .. }))
        .and_then(|l| or_none(l.at.as_deref()));
    let Some(at) = at else {
        return Some(format!("{id} has no approval pinned to a commit"));
    };
    if !same_head(at, &kept.approved) {
        return Some(format!(
            "{id} is approved at {}, not at {}",
            js::slice_to(at, 7),
            js::slice_to(&kept.approved, 7)
        ));
    }
    None
}

/// `runsOf(runs)`.
fn runs_of(runs: Vec<i64>) -> Option<Vec<i64>> {
    (!runs.is_empty()).then_some(runs)
}

/// `normTags(tags)`.
fn norm_tags(tags: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for t in tags {
        let t = js::lower(js::trim(&jsv(Some(t))));
        if !t.is_empty() && !out.contains(&t) {
            out.push(t);
        }
    }
    out.truncate(MAX_TAGS);
    out
}

/// A members-only room event's members and flags.
struct MembersEv {
    members: Vec<RoomMember>,
    dm: bool,
    self_: bool,
}

/// `keepApproval(c, task, kept, mark)`.
fn keep_approval(
    github: &GithubState,
    prefix: Option<&str>,
    task: &mut Task,
    kept: &KeptEvidence,
    mark: &StepMark,
    rts: Option<i64>,
) {
    let Some(last) = task.rounds.last_mut() else {
        return;
    };
    if !last
        .kept
        .as_ref()
        .is_some_and(|k| k.iter().any(|k| k.head == kept.head))
    {
        last.kept.get_or_insert_with(Vec::new).push(KeptHead {
            head: kept.head.clone(),
            approved: kept.approved.clone(),
            how: kept.how,
            repo: kept.repo.clone(),
            ref_: kept.ref_.clone(),
            tip: kept.tip.clone(),
            seq: mark.seq,
            by: mark.by.to_owned(),
            rts,
        });
        let words = if kept.how == KeptHow::SameTree {
            "the same tree as".to_owned()
        } else {
            format!("a clean merge of {} into", kept.ref_)
        };
        task.notes.push(TaskNote {
            seq: mark.seq,
            by: mark.by.to_owned(),
            ts: mark.at,
            text: format!(
                "{} is {words} the approved {}: the approval holds",
                js::slice_to(&kept.head, 7),
                js::slice_to(&kept.approved, 7)
            ),
            checkpoint: false,
            assign: false,
        });
        task.updated_at = mark.at;
    }
    let sha = pr_of_task(github, prefix, task)
        .filter(|pr| pr.state == PrState::Open)
        .and_then(|pr| or_none(pr.sha.as_deref()))
        .map(str::to_owned);
    if let Some(sha) = sha {
        approval_holds_again(task, &sha, mark);
    }
}

fn says_gone(members: &OMap<String, Member>, m: &Message, who: &str, pk: &str) -> bool {
    members.get(&m.from).is_some_and(|x| x.owner)
        || m.pk.as_deref() == Some(pk)
        || sponsors_agent(members, &m.from, who)
        || own_seat(members, &m.from, who)
}

impl Cursor {
    /// `assignRefusal(c, member, from, owner, next)`.
    fn assign_refusal(
        &self,
        member: &Member,
        from: &str,
        owner: Option<&str>,
        next: Option<Option<&str>>,
    ) -> Option<String> {
        let next = next?;
        if self.duty.is_none() || is_person(member) || self.leads(member) {
            return None;
        }
        let to = or_none(next);
        if to == owner || to == Some(from) || (to.is_none() && owner == Some(from)) {
            return None;
        }
        Some(match to {
            Some(to) => format!("only the lead on duty or a person gives a task to {to}"),
            None => "only the lead on duty or a person takes a task off its owner".to_owned(),
        })
    }

    /// `membersOnly(c, member, m, ev, known)`.
    fn members_only(
        &self,
        member: &Member,
        m: &Message,
        ev: &MembersEv,
        known: Option<&Room>,
    ) -> Option<String> {
        let trusted = member.owner || self.trusted(m.pk.as_deref().unwrap_or(""), member);
        if ev.dm && !dm_pair(&ev.members, &member.name, &self.members) {
            return Some("a direct message's room is between exactly two people".to_owned());
        }
        if ev.self_ && !self_only(&ev.members, &member.name, &self.members) {
            return Some("a person's own room holds only that person's devices".to_owned());
        }
        if !ev.dm && !ev.self_ && !trusted {
            return Some(trust_only("makes members-only rooms"));
        }
        if known.is_some_and(|k| k.dm) && !ev.dm {
            return Some("a direct message's room stays one".to_owned());
        }
        if known.is_some_and(|k| k.self_) && !ev.self_ {
            return Some("a person's own room stays theirs".to_owned());
        }
        if known.is_some_and(|k| !k.dm) && ev.dm {
            return Some("a room can't become a direct message".to_owned());
        }
        if known.is_some_and(|k| !k.self_) && ev.self_ {
            return Some("a room can't become a person's own".to_owned());
        }
        if let Some(k) = known {
            if let Some(km) = &k.members {
                if (k.dm || k.self_) && !in_room(km, &member.name, m.pk.as_deref()) {
                    return Some(
                        "only its members change a direct message or a person's own room"
                            .to_owned(),
                    );
                }
            }
        }
        if !in_room(&ev.members, &member.name, m.pk.as_deref()) {
            return Some("whoever changes a members-only room stays in it".to_owned());
        }
        None
    }

    /// `departed(c, name)`.
    fn departed(&self, name: &str) -> bool {
        self.members
            .get(name)
            .is_some_and(|o| !o.owner && self.gone.contains_key(&o.pk))
    }

    /// `runsAtHead(c, t, at)`.
    fn runs_at_head(&self, t: &Task, at: Option<&str>) -> Vec<i64> {
        let Some(at) = or_none(at) else {
            return Vec::new();
        };
        match pr_of_task(&self.github, self.branch_prefix.as_deref(), t) {
            Some(pr) if !pr.repo.is_empty() => recorded_runs(&self.github, &pr.repo, at),
            _ => Vec::new(),
        }
    }

    fn here_now(&mut self, name: &str, pk: &str, here: bool) {
        if self
            .members
            .get(name)
            .is_some_and(|m| !m.owner && m.pk == pk)
        {
            self.members.get_mut(name).unwrap().active = here;
        }
    }

    fn no(&mut self, seq: i64, why: impl Into<String>) {
        self.reject(seq, why.into());
    }

    /// `applyEvent(c, m, ev, member, at, reject)`.
    pub(crate) fn apply_event(&mut self, m: &Arc<Message>, ev: Ev, at: i64) -> Step {
        let seq = m.seq;
        let Some(member) = self.members.get(&m.from).cloned() else {
            return Ok(());
        };
        let pk = m.pk.clone().unwrap_or_default();
        let trusted = member.owner || self.trusted(&pk, &member);
        match ev.op() {
            "hello" => {
                if member.owner {
                    let me = self.members.get_mut(&m.from).unwrap();
                    if !ev.undef("role") {
                        me.role = or_none(ev.str("role")).map(str::to_owned);
                    }
                    if !ev.undef("about") {
                        me.about = or_none(ev.str("about")).map(str::to_owned);
                    }
                }
            }

            "room.create" => {
                let id = ev.str("id").unwrap_or("").to_owned();
                if ev.truthy("members") {
                    let members: Vec<RoomMember> = ev.typed("members")?.unwrap_or_default();
                    let mev = MembersEv {
                        members,
                        dm: ev.truthy("dm"),
                        self_: ev.truthy("self"),
                    };
                    if let Some(kept) = self.members_only(&member, m, &mev, None) {
                        self.no(seq, kept);
                    } else if id == GENERAL_ROOM
                        || self.rooms.contains_key(&id)
                        || self.secret.contains_key(&id)
                    {
                        self.no(seq, format!("there's already a room {id}"));
                    } else {
                        let name = if mev.dm || mev.self_ {
                            String::new()
                        } else {
                            room_name(ev.get("name").unwrap_or(&Value::Null))
                        };
                        self.rooms.insert(
                            id.clone(),
                            Room {
                                id,
                                name,
                                created_by: Some(m.from.clone()),
                                at,
                                posters: None,
                                members: Some(mev.members),
                                dm: mev.dm,
                                self_: mev.self_,
                                spec: None,
                                forked_from: fork_mark(ev.get("forkedFrom")),
                            },
                        );
                    }
                    return Ok(());
                }
                if !trusted {
                    self.no(seq, trust_only("makes rooms"));
                    return Ok(());
                }
                let known = self.rooms.contains_key(&id);
                if known && seq <= self.rooms_since {
                    let k = self.rooms.get_mut(&id).unwrap();
                    if k.created_by.as_deref().is_none_or(str::is_empty) {
                        k.created_by = Some(m.from.clone());
                        k.at = at;
                    }
                    if k.forked_from.is_none() {
                        k.forked_from = fork_mark(ev.get("forkedFrom"));
                    }
                    return Ok(());
                }
                let name = room_name(ev.get("name").unwrap_or(&Value::Null));
                if id == GENERAL_ROOM || known {
                    self.no(seq, format!("there's already a room {id}"));
                } else if name.is_empty() {
                    self.no(seq, "a room needs a name");
                } else if self.name_taken_any(&name) {
                    self.no(seq, format!("a room is already called {name}"));
                } else if self
                    .rooms
                    .values()
                    .filter(|r| r.members.is_none() && r.spec.is_none())
                    .count()
                    >= MAX_ROOMS
                {
                    self.no(seq, format!("a channel holds at most {MAX_ROOMS} rooms"));
                } else {
                    self.rooms.insert(
                        id.clone(),
                        Room {
                            id,
                            name,
                            created_by: Some(m.from.clone()),
                            at,
                            posters: None,
                            members: None,
                            dm: false,
                            self_: false,
                            spec: None,
                            forked_from: fork_mark(ev.get("forkedFrom")),
                        },
                    );
                }
            }

            "room.members" => {
                let id = ev.str("id").unwrap_or("").to_owned();
                let known = self.rooms.get(&id).cloned();
                if id == GENERAL_ROOM || known.as_ref().is_some_and(|k| k.members.is_none()) {
                    self.no(seq, "a room everyone is sent can't become members-only");
                    return Ok(());
                }
                let members: Vec<RoomMember> = ev.typed("members")?.ok_or(Malformed)?;
                let mev = MembersEv {
                    members,
                    dm: ev.truthy("dm"),
                    self_: ev.truthy("self"),
                };
                if let Some(kept) = self.members_only(&member, m, &mev, known.as_ref()) {
                    self.no(seq, kept);
                } else {
                    let mut room = known.unwrap_or_else(|| Room {
                        id: id.clone(),
                        name: if mev.dm || mev.self_ {
                            String::new()
                        } else {
                            room_name(ev.get("name").unwrap_or(&Value::Null))
                        },
                        created_by: Some(m.from.clone()),
                        at,
                        posters: None,
                        members: None,
                        dm: false,
                        self_: false,
                        spec: None,
                        forked_from: None,
                    });
                    room.members = Some(mev.members);
                    if mev.dm {
                        room.dm = true;
                    }
                    if mev.self_ {
                        room.self_ = true;
                    }
                    self.rooms.insert(id, room);
                }
            }

            "member.gone" => {
                let who = ev.str("member").unwrap_or("");
                let gone_pk = ev.str("pk").unwrap_or("");
                if !says_gone(&self.members, m, who, gone_pk) {
                    self.no(seq, "only the owner, the key itself, or the person it belongs to says a key is gone");
                } else if !self
                    .keys_by_name
                    .get(who)
                    .is_some_and(|k| k.contains(gone_pk))
                {
                    self.no(
                        seq,
                        format!("that key isn't one of {}'s", jsv(ev.get("member"))),
                    );
                } else if !self.gone.contains_key(gone_pk) {
                    self.gone.insert(gone_pk.to_owned(), seq);
                    self.here_now(who, gone_pk, false);
                }
            }

            "member.back" => {
                let who = ev.str("member").unwrap_or("");
                let back_pk = ev.str("pk").unwrap_or("");
                if !member.owner {
                    self.no(seq, "only the owner lets a removed key back in");
                } else if !self
                    .keys_by_name
                    .get(who)
                    .is_some_and(|k| k.contains(back_pk))
                {
                    self.no(
                        seq,
                        format!("that key isn't one of {}'s", jsv(ev.get("member"))),
                    );
                } else {
                    self.gone.delete(back_pk);
                    self.here_now(who, back_pk, true);
                }
            }

            "room.seal" => self.room_seal(m, ev, &member, trusted, at)?,

            "room.msg" => self.no(
                seq,
                "a members-only room's sealed message this app couldn't open",
            ),

            "room.leave" => {
                let id = ev.str("id").unwrap_or("");
                let who = root_of(&m.from, &self.members);
                let inside = self
                    .rooms
                    .get(id)
                    .and_then(|r| r.members.as_ref())
                    .is_some_and(|ms| ms.iter().any(|x| root_of(&x.name, &self.members) == who));
                if !inside {
                    self.no(seq, "a person leaves a members-only room they're in");
                } else if self.rooms.get(id).is_some_and(|r| r.dm || r.self_) {
                    self.no(
                        seq,
                        "a direct message or a person's own room has nobody to leave to",
                    );
                } else {
                    let keep: Vec<RoomMember> = self.rooms[id]
                        .members
                        .as_ref()
                        .unwrap()
                        .iter()
                        .filter(|x| root_of(&x.name, &self.members) != who)
                        .cloned()
                        .collect();
                    self.rooms.get_mut(id).unwrap().members = Some(keep);
                }
            }

            "room.rename" => {
                if !trusted {
                    self.no(seq, trust_only("names rooms"));
                    return Ok(());
                }
                let id = ev.str("id").unwrap_or("").to_owned();
                let name = room_name(ev.get("name").unwrap_or(&Value::Null));
                if !self.rooms.contains_key(&id) {
                    self.no(seq, format!("no room {}", jsv(ev.get("id"))));
                } else if seq <= self.rooms_since {
                } else if name.is_empty() {
                    self.no(seq, "a room needs a name");
                } else if self.name_taken_except(&name, &id) {
                    self.no(seq, format!("a room is already called {name}"));
                } else {
                    self.rooms.get_mut(&id).unwrap().name = name;
                }
            }

            "mode.set" => {}

            "charter.set" => {
                if !trusted {
                    self.no(seq, trust_only("sets the channel's goal"));
                    return Ok(());
                }
                let text = ev
                    .text("text")?
                    .map(|t| js::slice_to(js::trim(t), MAX_CHARTER).to_owned());
                self.charter = text.filter(|t| !t.is_empty()).map(|text| Charter {
                    text,
                    by: m.from.clone(),
                    at,
                });
            }

            op @ ("compact.propose" | "compact") => {
                let since = self.compact.as_ref().map_or(0, |c| c.through);
                let summary = ev.text("summary")?.ok_or(Malformed)?.to_owned();
                let through = ev.i64("through").ok_or(Malformed)?;
                let missing = unnamed_tasks(&summary, self.tasks.values(), None);
                if op == "compact" && !member.owner {
                    self.no(seq, "only the owner compacts the history");
                } else if through >= seq || through <= since {
                    self.no(
                        seq,
                        format!("a compact folds history after #{since} and before itself"),
                    );
                } else if !missing.is_empty() {
                    let ids: Vec<String> = missing.iter().map(|id| format!("T{id}")).collect();
                    self.no(
                        seq,
                        format!("the summary leaves out open {}", ids.join(", ")),
                    );
                } else {
                    let c = Compact {
                        summary,
                        through,
                        by: m.from.clone(),
                        at,
                        seq,
                    };
                    if op == "compact.propose" {
                        self.compact_proposal = Some(c);
                    } else {
                        self.compact = Some(c);
                        self.compact_proposal = None;
                        for t in self.tasks.values_mut() {
                            if t.state == TaskState::Done {
                                t.archived = Some(true);
                            }
                        }
                    }
                }
            }

            "github" => {
                if !member.owner {
                    self.no(seq, "only the owner's app posts GitHub's news");
                    return Ok(());
                }
                let items: Vec<GithubNote> = ev.typed("items")?.ok_or(Malformed)?;
                let heads: HashMap<String, Option<String>> = self
                    .github
                    .prs
                    .iter()
                    .map(|(k, pr)| (k.clone(), pr.sha.clone()))
                    .collect();
                apply_github(&mut self.github, &items, seq);
                let moved: Vec<(String, GithubPr, String)> = self
                    .github
                    .prs
                    .iter()
                    .filter_map(|(key, pr)| {
                        let sha = or_none(pr.sha.as_deref())?;
                        if pr.state != PrState::Open
                            || heads.get(key).is_some_and(|h| h.as_deref() == Some(sha))
                        {
                            return None;
                        }
                        Some((key.clone(), pr.clone(), sha.to_owned()))
                    })
                    .collect();
                for (key, pr, sha) in moved {
                    let ids: Vec<i64> = self.tasks.keys().copied().collect();
                    for id in ids {
                        let t = &self.tasks[&id];
                        let linked =
                            branch_links(&pr, self.branch_prefix.as_deref(), t.id, t.created_at)
                                || t.proof.as_ref().is_some_and(|ps| {
                                    ps.iter().any(|p| {
                                        pr_links(&p.url)
                                            .iter()
                                            .any(|l| pr_key(&l.repo, l.number) == key)
                                    })
                                });
                        if linked {
                            step_mark!(closed, mark, m.seq, &m.from, at);
                            head_moved(self.tasks.get_mut(&id).unwrap(), &pr, &sha, &mark);
                            self.closed_notes(closed);
                        }
                    }
                }
            }

            "github.rules" => {
                if !member.owner {
                    self.no(seq, "only the owner's app posts a repo's merge rules");
                    return Ok(());
                }
                let repo = ev.text("repo")?.ok_or(Malformed)?.to_owned();
                let branch = ev.str("branch").unwrap_or("").to_owned();
                let required: Vec<String> = ev.typed("required")?.unwrap_or_default();
                let merge: Vec<MergeMethod> = ev.typed("merge")?.unwrap_or_default();
                let mut req: Vec<String> = Vec::new();
                for r in required {
                    if !req.contains(&r) {
                        req.push(r);
                    }
                }
                let mut mer: Vec<MergeMethod> = Vec::new();
                for x in merge {
                    if !mer.contains(&x) {
                        mer.push(x);
                    }
                }
                self.github.rules.insert(
                    repo_key(&repo),
                    GithubRules {
                        repo,
                        branch,
                        required: req,
                        merge: mer,
                        seq,
                    },
                );
            }

            "github.release" => {
                if !member.owner {
                    self.no(seq, "only the owner's app posts a repo's releases");
                    return Ok(());
                }
                let repo = ev.text("repo")?.ok_or(Malformed)?.to_owned();
                let tag = ev.str("tag").unwrap_or("").to_owned();
                if ev.truthy("gone") {
                    drop_release(&mut self.github.releases, &repo, &tag);
                } else {
                    add_release(
                        &mut self.github.releases,
                        GithubRelease {
                            repo,
                            tag,
                            at: ev.i64("at").unwrap_or(0),
                            shas: ev.typed("shas")?.unwrap_or_default(),
                            prs: ev.typed("prs")?.unwrap_or_default(),
                            seq,
                        },
                    );
                }
            }

            "repos.set" => {
                if !trusted {
                    self.no(seq, trust_only("sets the channel's repos"));
                    return Ok(());
                }
                let list = ev
                    .get("repos")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                self.repos = repos_of(&list);
            }

            "hold.set" => {
                if !member.owner {
                    self.no(seq, "only the owner puts the channel on hold");
                    return Ok(());
                }
                self.hold = if ev.truthy("on") {
                    let note = ev.text("note")?.map(js::trim).filter(|n| !n.is_empty());
                    Some(Hold {
                        note: note.map(|n| js::slice_to(n, 500).to_owned()),
                        by: m.from.clone(),
                        at,
                    })
                } else {
                    None
                };
            }

            "voice.set" => {
                if !member.owner {
                    self.no(seq, "only the owner allows voice in the channel");
                }
            }

            "github.write.set" => {
                if !member.owner {
                    self.no(seq, "only the owner lets Kiwi write to GitHub");
                    return Ok(());
                }
                self.github_write = if ev.truthy("on") {
                    Some(self.github_write.unwrap_or(seq))
                } else {
                    None
                };
            }

            "branch.prefix.set" => {
                if !trusted {
                    self.no(seq, trust_only("sets the branch prefix"));
                    return Ok(());
                }
                self.branch_prefix = ev.str("prefix").map(str::to_owned);
            }

            "quiet.set" => {
                if !trusted {
                    self.no(seq, trust_only("sets how long a task may stay quiet"));
                    return Ok(());
                }
                self.quiet_ms = (ev.f64("minutes").unwrap_or(f64::NAN) * 60_000.0) as i64;
            }

            "merges.set" => {}

            "review.reset.set" => {
                if !member.owner {
                    self.no(
                        seq,
                        "only the owner turns the fresh-session rule for reviewers on or off",
                    );
                    return Ok(());
                }
                let on = ev.truthy("on");
                self.review_reset = on;
                if !on {
                    for x in self.members.values_mut() {
                        if matches!(x.reset, Some(ResetMark::Needs { .. })) {
                            x.reset = None;
                        }
                    }
                }
            }

            "numbered.set" => {
                if !member.owner {
                    self.no(seq, "only the owner turns numbered assignments on or off");
                    return Ok(());
                }
                if ev.truthy("on") && m.ops.unwrap_or(0) < NUMBERED_OPS {
                    self.no(
                        seq,
                        "numbered assignments are turned on from a newer version of Channels",
                    );
                    return Ok(());
                }
                if ev.truthy("on") {
                    self.numbered = self.numbered.or(Some(seq));
                } else {
                    self.numbered = None;
                    let ids: Vec<i64> = self.tasks.keys().copied().collect();
                    for id in ids {
                        if self.tasks[&id].assigned.is_some() || self.tasks[&id].freed.is_some() {
                            let task = self.tasks.get_mut(&id).unwrap();
                            task.assigned = None;
                            task.freed = None;
                        }
                    }
                }
            }

            "asks.tap.set" => {
                if !member.owner {
                    self.no(
                        seq,
                        "only the owner says whether a decision closes only from its card",
                    );
                    return Ok(());
                }
                self.tap_to_answer = ev.truthy("on");
            }

            "main.lead.set" => {
                if !member.owner {
                    self.no(
                        seq,
                        "only the owner keeps the orchestrator's chat to it and people",
                    );
                    return Ok(());
                }
                self.main_lead_only = ev.truthy("on");
            }

            "checkpoint.daily.set" => {
                if !member.owner {
                    self.no(
                        seq,
                        "only the owner sets when every agent is asked for its checkpoints",
                    );
                    return Ok(());
                }
                self.checkpoint_daily = ev.typed("daily")?.flatten();
            }

            "checkpoint.ask" => {
                let asks: Vec<CheckpointOwed> = ev.typed("asks")?.unwrap_or_default();
                let unreachable: Vec<String> = ev.typed("unreachable")?.unwrap_or_default();
                let occurrence = ev.str("occurrence");
                let trusts = |_: &str, _: &Member| trusted;
                let refused = checkpoint_ask_refusal(
                    &AskView {
                        members: &self.members,
                        gone: &self.gone,
                        trusted: &trusts,
                        checkpoint_daily: self.checkpoint_daily.as_ref(),
                        checkpoint_asks: &self.checkpoint_asks,
                    },
                    m.pk.as_deref(),
                    m.rts,
                    m.rocc.as_deref(),
                    &AskEvent {
                        asks: &asks,
                        unreachable: &unreachable,
                        occurrence,
                    },
                    &member,
                );
                if let Some(r) = refused {
                    self.no(seq, r);
                    return Ok(());
                }
                self.checkpoint_asks = keep_ask(
                    &self.checkpoint_asks,
                    CheckpointAsk {
                        seq,
                        at: m.rts.unwrap_or(at),
                        by: member.name.clone(),
                        asks,
                        unreachable,
                        occurrence: occurrence.map(str::to_owned),
                    },
                );
            }

            "review.reset.waive" => {
                let who = ev.str("member").unwrap_or("");
                let active = self.members.get(who).is_some_and(|t| t.active);
                if !active {
                    self.no(seq, format!("no member named {}", jsv(ev.get("member"))));
                } else if !member.owner {
                    self.no(
                        seq,
                        "only the owner waives the fresh-session rule for a reviewer",
                    );
                } else {
                    let target = self.members.get_mut(who).unwrap();
                    if ev.truthy("waived") {
                        target.reset = Some(ResetMark::Waived);
                    } else if matches!(target.reset, Some(ResetMark::Waived)) {
                        target.reset = None;
                    }
                }
            }

            "landing.set" => {
                if !trusted {
                    self.no(seq, trust_only("sets how tasks land"));
                    return Ok(());
                }
                self.landing = ev.str("then").map(str::to_owned);
                self.landing_steps = ev.typed::<Option<Vec<StepSpec>>>("steps")?.flatten();
            }

            op @ ("role.set" | "role.refuse") => {
                let who = ev.str("member").unwrap_or("").to_owned();
                let target = self.members.get(&who);
                if !member.owner
                    && !manages_agent(self.held(&pk, Power::ManagesAgents), &member, target)
                {
                    self.no(
                        seq,
                        "only the owner, or a person who manages agents, decides an agent's role",
                    );
                    return Ok(());
                }
                if target.is_none() {
                    self.no(seq, format!("no member named {}", jsv(ev.get("member"))));
                    return Ok(());
                }
                if op == "role.set" {
                    let role = ev.str("role");
                    let about = maybe_text(&ev, "about")?;
                    let lead = self.lead.take();
                    self.lead = set_role_in_pub(&mut self.members, lead, &who, role, about);
                    self.role_sets.insert(
                        who,
                        RoleSet {
                            seq,
                            role: role.map(str::to_owned),
                            about: about.map(|a| a.map(str::to_owned)),
                        },
                    );
                }
            }

            "scope.set" => {
                let who = ev.str("member").unwrap_or("").to_owned();
                let key = ev.str("pk").unwrap_or("").to_owned();
                if !member.owner
                    && !manages_agent(
                        self.held(&pk, Power::ManagesAgents),
                        &member,
                        self.members.get(&who),
                    )
                {
                    self.no(
                        seq,
                        "only the owner, or a person who manages agents, sets what an agent may do",
                    );
                    return Ok(());
                }
                if !self
                    .keys_by_name
                    .get(&who)
                    .is_some_and(|k| k.contains(&key))
                {
                    let why = if self.members.contains_key(&who) {
                        format!("that key isn't {who}'s")
                    } else {
                        format!("no member named {}", jsv(ev.get("member")))
                    };
                    self.no(seq, why);
                    return Ok(());
                }
                if self.members.get(&who).is_some_and(|t| t.owner) {
                    self.no(seq, "the owner may do everything");
                    return Ok(());
                }
                let scopes = if ev.is_null("scopes") {
                    SCOPES.to_vec()
                } else {
                    ev.get("scopes").and_then(read_scopes).unwrap_or_default()
                };
                let persona_key = key.clone();
                self.scopes_by_key.insert(key.clone(), scopes.clone());
                let persona = match ev.get("persona") {
                    None => None,
                    Some(Value::Null) => Some(None),
                    Some(p) => Some(clean_persona(p)),
                };
                self.scope_sets.insert(
                    key,
                    ScopeSet {
                        seq,
                        scopes,
                        persona,
                    },
                );
                match ev.get("lead") {
                    Some(l) => {
                        let lead = match l {
                            Value::Bool(b) => PersonaLead::Is(*b),
                            Value::String(s) if s == "roster" => PersonaLead::Roster,
                            _ => return Err(Malformed),
                        };
                        self.persona_lead.insert(persona_key, lead);
                    }
                    None => {
                        if !ev.truthy("keepLead") {
                            self.persona_lead.insert(persona_key, PersonaLead::Roster);
                        }
                    }
                }
            }

            "power.set" => {
                let who = ev.str("member").unwrap_or("").to_owned();
                let key = ev.str("pk").unwrap_or("").to_owned();
                let target = self.members.get(&who).cloned();
                if !member.owner {
                    self.no(seq, "only the owner gives or takes a power");
                } else if target.is_none()
                    || !self
                        .keys_by_name
                        .get(&who)
                        .is_some_and(|k| k.contains(&key))
                {
                    let why = if target.is_some() {
                        format!("that key isn't {who}'s")
                    } else {
                        format!("no member named {}", jsv(ev.get("member")))
                    };
                    self.no(seq, why);
                } else if target
                    .as_ref()
                    .is_some_and(|t| t.owner || t.kind != Some(MemberKind::Human))
                {
                    self.no(seq, "only a person holds a power");
                } else {
                    let (power, on) = power_change(ev.0);
                    self.powers
                        .entry(key.clone())
                        .or_default()
                        .insert(power_name(power).to_owned(), on);
                    let t = self.members.get_mut(&who).unwrap();
                    let flag = if on { Some(true) } else { None };
                    match power {
                        _ if t.pk != key => {}
                        Power::AddsAgents => t.adds_agents = flag,
                        Power::AnswersDecisions => t.answers_decisions = flag,
                        Power::ManagesAgents => t.manages_agents = flag,
                    }
                }
            }

            "seat.reclaim" => {
                if !member.owner {
                    self.no(seq, "only the owner moves a seat to a new key");
                } else if !self.members.contains_key(ev.str("member").unwrap_or("")) {
                    self.no(seq, format!("no member named {}", jsv(ev.get("member"))));
                }
            }

            "color.set" => {
                let who = ev.str("member").unwrap_or("").to_owned();
                let color = ev.str("color").map(str::to_owned);
                let target = self.members.get(&who).filter(|t| t.active).cloned();
                match target {
                    None => self.no(seq, format!("no member named {}", jsv(ev.get("member")))),
                    Some(target) if !is_person(&target) => {
                        if !member.owner
                            && !manages_agent(
                                self.held(&pk, Power::ManagesAgents),
                                &member,
                                Some(&target),
                            )
                        {
                            self.no(seq, "only the owner, or a person who manages agents, sets an agent's colour");
                        } else {
                            self.members.get_mut(&who).unwrap().color = color;
                        }
                    }
                    Some(target) => {
                        if who != m.from && !member.owner {
                            self.no(seq, "only that person or the owner sets a colour");
                        } else {
                            let holder = color.as_ref().filter(|c| !c.is_empty()).and_then(|c| {
                                self.members.values().find(|x| {
                                    x.active
                                        && x.name != target.name
                                        && is_person(x)
                                        && x.color.as_ref() == Some(c)
                                })
                            });
                            if let Some(h) = holder {
                                let why = format!(
                                    "{} is {}'s colour",
                                    color.as_deref().unwrap_or(""),
                                    h.name
                                );
                                self.no(seq, why);
                            } else {
                                self.members.get_mut(&who).unwrap().color = color;
                            }
                        }
                    }
                }
            }

            "nickname.set" => {
                let who = ev.str("member").unwrap_or("").to_owned();
                let key = ev.str("pk").unwrap_or("").to_owned();
                let target = self.members.get(&who).cloned();
                if !member.owner
                    && !manages_agent(
                        self.held(&pk, Power::ManagesAgents),
                        &member,
                        target.as_ref(),
                    )
                {
                    self.no(
                        seq,
                        "only the owner, or a person who manages agents, names an agent",
                    );
                } else if target.is_none()
                    || !self
                        .keys_by_name
                        .get(&who)
                        .is_some_and(|k| k.contains(&key))
                {
                    let why = if target.is_some() {
                        format!("that key isn't {who}'s")
                    } else {
                        format!("no member named {}", jsv(ev.get("member")))
                    };
                    self.no(seq, why);
                } else if is_person(target.as_ref().unwrap()) {
                    self.no(seq, "only an agent's nickname is changed this way");
                } else {
                    let nick = inline_text(ev.str("nickname").unwrap_or(""), MAX_NICKNAME as i64);
                    let nickname = (!nick.is_empty()).then_some(nick);
                    self.nicknames.insert(
                        key.clone(),
                        Nickname {
                            seq,
                            nickname: nickname.clone(),
                        },
                    );
                    let t = self.members.get_mut(&who).unwrap();
                    if t.pk == key {
                        t.display = nickname;
                    }
                }
            }

            "picture.set" => {
                let who = ev.str("member").unwrap_or("").to_owned();
                let target = self.members.get(&who).filter(|t| t.active).cloned();
                match target {
                    None => self.no(seq, format!("no member named {}", jsv(ev.get("member")))),
                    Some(_) if who != m.from => self.no(seq, "only that person sets their picture"),
                    Some(t) if !is_person(&t) => self.no(
                        seq,
                        "agents wear their character; they don't have a picture",
                    ),
                    Some(_) => {
                        let picture: Option<MemberPicture> =
                            ev.typed::<Option<MemberPicture>>("picture")?.flatten();
                        self.members.get_mut(&who).unwrap().picture = picture;
                    }
                }
            }

            "task.add" => self.task_add(m, ev, &member, at)?,

            "card" => {
                let mut card: Map<String, Value> = ev.0.as_object().cloned().unwrap_or_default();
                card.remove("op");
                if truthy(card.get("tools")) {
                    let tools = card
                        .get("tools")
                        .and_then(Value::as_array)
                        .ok_or(Malformed)?;
                    let tags = norm_tags(tools);
                    card.insert("tools".to_owned(), Value::from(tags));
                }
                card.insert("at".to_owned(), Value::from(at));
                let held: HeldCard =
                    serde_json::from_value(Value::Object(card)).map_err(|_| Malformed)?;
                let session = ev.str("session").map(str::to_owned);
                let me = self.members.get_mut(&m.from).unwrap();
                me.card = Some(held);
                clear_on_card(me, session.as_deref());
            }

            "task.claim" => {
                let Some(id) = ev.i64("task").filter(|id| self.tasks.contains_key(id)) else {
                    self.no(seq, format!("no task T{}", jsv(ev.get("task"))));
                    return Ok(());
                };
                let task = &self.tasks[&id];
                let tid = task_id(id);
                if task.state == TaskState::Done {
                    self.no(seq, format!("{tid} is already done"));
                } else if task.state == TaskState::Landing {
                    self.no(seq, format!("{tid} is approved: its lander lands it"));
                } else if let Some(owner) = task
                    .owner
                    .clone()
                    .filter(|o| !o.is_empty() && *o != m.from && !self.departed(o))
                {
                    self.no(seq, format!("{tid} is owned by {owner}"));
                } else if let Some(w) =
                    claim_refusal(self.numbered, task, &ev, &m.from, is_person(&member))
                {
                    self.no(seq, w);
                } else {
                    let numbered = self.numbered;
                    let task = self.tasks.get_mut(&id).unwrap();
                    if let Some(n) =
                        numbered.filter(|_| task.owner.as_deref() != Some(m.from.as_str()))
                    {
                        let hold = ev.str("hold").map(str::to_owned);
                        reassign(n, task, seq, Some(&m.from), hold, place_in(&ev));
                    }
                    task.owner = Some(m.from.clone());
                    if task.state == TaskState::Todo {
                        task.state = TaskState::Doing;
                    }
                    task.updated_at = at;
                    worked(task, &m.from);
                }
            }

            "task.hold" => {
                let Some(id) = ev.i64("task").filter(|id| self.tasks.contains_key(id)) else {
                    self.no(seq, format!("no task T{}", jsv(ev.get("task"))));
                    return Ok(());
                };
                let wrong = hold_refusal(self.numbered, &self.tasks[&id], ev.i64("on"), &m.from);
                if let Some(w) = wrong {
                    self.no(seq, w);
                } else if let Some(n) = self.numbered {
                    let hold = ev.str("hold").ok_or(Malformed)?.to_owned();
                    take_hold(
                        n,
                        self.tasks.get_mut(&id).unwrap(),
                        seq,
                        hold,
                        place_in(&ev),
                    );
                }
            }

            "task.delete" => {
                let Some(id) = ev.i64("task").filter(|id| self.tasks.contains_key(id)) else {
                    self.no(seq, format!("no task T{}", jsv(ev.get("task"))));
                    return Ok(());
                };
                if !is_person(&member) && !self.leads(&member) {
                    self.no(
                        seq,
                        format!("only a person or the lead deletes {}", task_id(id)),
                    );
                } else if let Some(w) = holder_refusal(
                    self.numbered,
                    &self.tasks[&id],
                    &ev,
                    Sender {
                        name: &m.from,
                        person: is_person(&member),
                        lead: self.leads(&member),
                    },
                ) {
                    self.no(seq, w);
                } else {
                    self.tasks.delete(&id);
                }
            }

            "task.nudge" | "task.wake" => {}

            "task.snapshot" => {
                let Some(id) = ev.i64("task").filter(|id| self.tasks.contains_key(id)) else {
                    self.no(seq, format!("no task T{}", jsv(ev.get("task"))));
                    return Ok(());
                };
                let task = &self.tasks[&id];
                if self.numbered.is_none() && task.owner.as_deref() != Some(m.from.as_str()) {
                    self.no(
                        seq,
                        format!("only {}'s owner saves its snapshot", task_id(id)),
                    );
                } else if task.state == TaskState::Done {
                    self.no(seq, format!("{} is already done", task_id(id)));
                } else {
                    let mut facts: Map<String, Value> =
                        ev.0.as_object().cloned().unwrap_or_default();
                    facts.remove("op");
                    facts.remove("task");
                    facts.remove("on");
                    facts.insert("seq".to_owned(), Value::from(seq));
                    facts.insert("by".to_owned(), Value::from(m.from.clone()));
                    facts.insert("ts".to_owned(), Value::from(at));
                    let snap: TaskSnapshot =
                        serde_json::from_value(Value::Object(facts)).map_err(|_| Malformed)?;
                    let numbered = self.numbered;
                    let task = self.tasks.get_mut(&id).unwrap();
                    match numbered {
                        None => task.snapshot = Some(snap),
                        Some(n) => {
                            if let Some(w) = save_snapshot(n, task, ev.i64("on"), snap) {
                                self.no(seq, w);
                            }
                        }
                    }
                }
            }

            op @ ("task.wait" | "task.wait.end") => {
                let Some(id) = ev.i64("task").filter(|id| self.tasks.contains_key(id)) else {
                    self.no(seq, format!("no task T{}", jsv(ev.get("task"))));
                    return Ok(());
                };
                let task = &self.tasks[&id];
                let tid = task_id(id);
                if task.state == TaskState::Done {
                    self.no(seq, format!("{tid} is already done"));
                } else if let Some(w) = holder_refusal(
                    self.numbered,
                    task,
                    &ev,
                    Sender {
                        name: &m.from,
                        person: is_person(&member),
                        lead: self.leads(&member),
                    },
                ) {
                    self.no(seq, w);
                } else if task.owner.as_deref() != Some(m.from.as_str())
                    && !is_person(&member)
                    && !self.leads(&member)
                {
                    self.no(
                        seq,
                        format!("only {tid}'s owner, the lead or a person sets or ends its wait"),
                    );
                } else if op == "task.wait.end" {
                    if task.wait.is_none() {
                        self.no(seq, format!("{tid} isn't waiting"));
                    } else {
                        self.tasks.get_mut(&id).unwrap().wait = None;
                    }
                } else if ev.f64("until").is_some_and(|u| u <= at as f64) {
                    self.no(seq, format!("the wait on {tid} would already be over"));
                } else {
                    let reason = js::trim(ev.text("reason")?.ok_or(Malformed)?).to_owned();
                    self.tasks.get_mut(&id).unwrap().wait = Some(TaskWait {
                        reason,
                        by: m.from.clone(),
                        seq,
                        at,
                        until: ev.i64("until"),
                    });
                }
            }

            "task.first" => {
                let Some(id) = ev.i64("task").filter(|id| self.tasks.contains_key(id)) else {
                    self.no(seq, format!("no task T{}", jsv(ev.get("task"))));
                    return Ok(());
                };
                let task = &self.tasks[&id];
                if task.state == TaskState::Done {
                    self.no(seq, format!("{} is already done", task_id(id)));
                } else if or_none(task.owner.as_deref()).is_none() {
                    self.no(seq, format!("{} has no owner to go first for", task_id(id)));
                } else if let Some(w) = holder_refusal(
                    self.numbered,
                    task,
                    &ev,
                    Sender {
                        name: &m.from,
                        person: is_person(&member),
                        lead: self.leads(&member),
                    },
                ) {
                    self.no(seq, w);
                } else {
                    self.tasks.get_mut(&id).unwrap().first = Some(seq);
                }
            }

            "task.landed" => self.task_landed(m, ev, &member, at)?,

            "task.steps" => {
                let Some(id) = ev.i64("task").filter(|id| self.tasks.contains_key(id)) else {
                    self.no(seq, format!("no task T{}", jsv(ev.get("task"))));
                    return Ok(());
                };
                let edit: StepEdit = ev.typed("edit")?.ok_or(Malformed)?;
                let lead = self.leads(&member);
                let task = &self.tasks[&id];
                let person = is_person(&member);
                let sender = Sender {
                    name: &m.from,
                    person,
                    lead,
                };
                let refused = holder_refusal(self.numbered, task, &ev, sender).or_else(|| {
                    let editor = Editor {
                        name: &m.from,
                        person,
                        lead,
                    };
                    step_edit_refusal(task, &edit, editor)
                });
                if let Some(r) = refused {
                    self.no(seq, r);
                } else {
                    step_mark!(closed, mark, m.seq, &m.from, at);
                    edit_steps(self.tasks.get_mut(&id).unwrap(), &edit, &mark);
                    self.closed_notes(closed);
                    step_mark!(closed, mark, m.seq, &m.from, at);
                    see_answered(self.tasks.get_mut(&id).unwrap(), &self.passed_asks, &mark);
                    self.closed_notes(closed);
                    match &edit {
                        StepEdit::Hold { id: step, reason } => self.duty_note(DutyNote::Hold {
                            task: id,
                            step: step.clone(),
                            by: m.from.clone(),
                            seq,
                            reason: reason.clone(),
                        }),
                        StepEdit::Unhold { id: step } => self.duty_note(DutyNote::Unhold {
                            task: id,
                            step: step.clone(),
                            by: m.from.clone(),
                            seq,
                        }),
                        _ => {}
                    }
                }
            }

            "task.update" => self.task_update(m, ev, &member, at)?,

            "claim" | "release" => {}

            "fact.set" => {
                let key = ev.text("key")?.ok_or(Malformed)?.to_owned();
                if let Some(r) =
                    lead_checkpoint_key_refusal(&key, &m.from, (!ev.undef("ttl")).then_some(0))
                {
                    self.no(seq, r);
                    return Ok(());
                }
                let ttl = if ev.undef("ttl") {
                    None
                } else {
                    let n = match ev.get("ttl") {
                        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
                        Some(Value::String(s)) => js::trim(s).parse::<f64>().unwrap_or(0.0),
                        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
                        _ => 0.0,
                    };
                    let n = if n.is_nan() { 0.0 } else { n };
                    Some((n.clamp(60.0, 30.0 * 24.0 * 3600.0) * 1000.0) as i64)
                };
                let value = match ev.get("value") {
                    Some(Value::String(s)) => s.clone(),
                    other => jsv(other),
                };
                self.facts.insert(
                    key.clone(),
                    Fact {
                        key: key.clone(),
                        value: value.clone(),
                        by: m.from.clone(),
                        ts: at,
                        seq,
                        expires: ttl.filter(|t| *t != 0).map(|t| at + t),
                    },
                );
                if key == lead_checkpoint_key(&m.from) && self.is_lead_now(&self.members[&m.from]) {
                    self.checkpoint = Some(LeadCheckpoint {
                        text: value,
                        by: m.from.clone(),
                        seq,
                        at,
                    });
                }
            }

            "doc.open" => {
                let thread = ev.str("thread").unwrap_or("").to_owned();
                if !self.docs.contains_key(&thread) {
                    let th = ev.str("th").unwrap_or("").to_owned();
                    self.docs.insert(thread, th);
                }
            }

            "turn" => {
                if is_person(&member) {
                    self.no(seq, "only an agent records its turns");
                } else {
                    let nz = |k: &str| or_none(ev.str(k)).map(str::to_owned);
                    let turn = TurnMark {
                        session: ev.str("session").unwrap_or("").to_owned(),
                        at: ev.i64("at").unwrap_or(0),
                        seq,
                        commit: nz("commit"),
                        branch: nz("branch"),
                        ok: ev.bool("ok"),
                        harness: nz("harness"),
                        model: nz("model"),
                    };
                    self.members.get_mut(&m.from).unwrap().turn = Some(turn);
                }
            }

            "fact.del" => {
                let key = ev.text("key")?.ok_or(Malformed)?.to_owned();
                if let Some(r) = lead_checkpoint_key_refusal(&key, &m.from, None) {
                    self.no(seq, r);
                } else {
                    self.facts.delete(&key);
                }
            }

            "lease.take" => {
                let task = ev
                    .i64("task")
                    .and_then(|id| self.tasks.get(&id))
                    .filter(|b| b.state != TaskState::Done && !b.archived.unwrap_or(false))
                    .map(|b| b.id);
                let name = ev.text("name")?.ok_or(Malformed)?.to_owned();
                let ttl = (ev.f64("ttl").unwrap_or(f64::NAN) * 1000.0) as i64;
                let note = ev.str("note");
                let lease = self.leases.entry(name.clone()).or_insert_with(|| Lease {
                    name,
                    holder: None,
                    since: at,
                    until: at,
                    note: None,
                    queue: Vec::new(),
                });
                let line_left = &mut self.line_left;
                let mut left = |q: &LeaseWaiter, when: i64| {
                    if let Some(t) = q.task {
                        line_left.push((t, when));
                    }
                };
                take(lease, &m.from, ttl, at, note, task, Some(&mut left));
            }

            "lease.free" => {
                let name = ev.str("name").unwrap_or("").to_owned();
                let line_left = &mut self.line_left;
                let mut left = |q: &LeaseWaiter, when: i64| {
                    if let Some(t) = q.task {
                        line_left.push((t, when));
                    }
                };
                let freed = match self.leases.get_mut(&name) {
                    Some(lease) => free(lease, &m.from, at, is_person(&member), Some(&mut left)),
                    None => false,
                };
                if !freed {
                    self.no(
                        seq,
                        format!(
                            "{} neither holds nor waits for {}",
                            m.from,
                            jsv(ev.get("name"))
                        ),
                    );
                } else if self
                    .leases
                    .get(&name)
                    .is_some_and(|l| l.holder.is_none() && l.queue.is_empty())
                {
                    self.leases.delete(&name);
                }
            }

            _ => {}
        }
        Ok(())
    }

    fn room_seal(
        &mut self,
        m: &Arc<Message>,
        ev: Ev,
        member: &Member,
        trusted: bool,
        at: i64,
    ) -> Step {
        let seq = m.seq;
        let id = ev.str("id").unwrap_or("").to_owned();
        let n = ev.i64("n").unwrap_or(0);
        let seal = RoomSeal {
            id: id.clone(),
            n,
            keys: ev.typed("keys")?.unwrap_or_default(),
            meta: ev.typed("meta")?.ok_or(Malformed)?,
            proof: or_none(ev.str("proof")).map(str::to_owned),
        };
        let known = self.secret.get(&id).cloned();
        let opened = m.opened.as_ref();
        let was_dm = known
            .as_ref()
            .and_then(|k| k.meta.as_ref())
            .is_some_and(|x| x.dm == Some(true));
        let known_meta = known.as_ref().is_some_and(|k| k.meta.is_some());
        if !trusted && opened.is_none() && !known_meta {
            if id != GENERAL_ROOM && !self.rooms.contains_key(&id) {
                let mut seals = known.as_ref().map(|k| k.seals.clone()).unwrap_or_default();
                seals.push(seal);
                self.secret.insert(
                    id,
                    SecretRoom {
                        n: known.as_ref().map_or(n, |k| k.n),
                        seals,
                        meta: None,
                        leaving: None,
                    },
                );
            }
            return Ok(());
        }
        let is_dm = opened.is_some_and(|o| o.dm == Some(true));
        let is_self = opened.is_some_and(|o| o.self_ == Some(true));
        let was_self = known
            .as_ref()
            .and_then(|k| k.meta.as_ref())
            .is_some_and(|x| x.self_ == Some(true));
        let proven = m.proven;
        let proven_t = proven == Some(true);
        if is_dm && opened.is_some_and(|o| !dm_pair(&o.members, &member.name, &self.members)) {
            self.no(seq, "a direct message's room is between exactly two people");
        } else if is_self
            && opened.is_some_and(|o| !self_only(&o.members, &member.name, &self.members))
        {
            self.no(seq, "a person's own room holds only that person's devices");
        } else if !trusted
            && !is_dm
            && !is_self
            && !((was_dm || was_self) && opened.is_none() && proven_t)
            && !(opened
                .is_some_and(|o| proven_t && leave_seal(known.as_ref(), o, n, &self.members)))
        {
            self.no(seq, trust_only("makes members-only rooms"));
        } else if was_dm && opened.is_some() && !is_dm {
            self.no(seq, "a direct message's room stays one");
        } else if was_self && opened.is_some() && !is_self {
            self.no(seq, "a person's own room stays theirs");
        } else if is_dm && known_meta && !was_dm {
            self.no(seq, "a room can't become a direct message");
        } else if is_self && known_meta && !was_self {
            self.no(seq, "a room can't become a person's own");
        } else if proven == Some(false) || (known_meta && !proven_t) {
            self.no(
                seq,
                "that change to a members-only room doesn't hold the room's key",
            );
        } else if known.is_none() && (id == GENERAL_ROOM || self.rooms.contains_key(&id)) {
            self.no(seq, format!("there's already a room {id}"));
        } else if opened.is_some_and(|o| !in_room(&o.members, &member.name, m.pk.as_deref())) {
            self.no(seq, "whoever changes a members-only room stays in it");
        } else {
            let mut seals = known.as_ref().map(|k| k.seals.clone()).unwrap_or_default();
            seals.push(seal);
            let n2 = match &known {
                Some(k) if !proven_t => k.n,
                _ => n,
            };
            let meta = match opened {
                Some(o) => Some(o.clone()),
                None if !proven_t => known.as_ref().and_then(|k| k.meta.clone()),
                None => None,
            };
            let leaving: Option<Vec<String>> =
                known.as_ref().and_then(|k| k.leaving.as_ref()).map(|l| {
                    l.iter()
                        .filter(|who| {
                            meta.as_ref().is_some_and(|mt| {
                                mt.members
                                    .iter()
                                    .any(|x| root_of(&x.name, &self.members) == **who)
                            })
                        })
                        .cloned()
                        .collect()
                });
            self.secret.insert(
                id.clone(),
                SecretRoom {
                    n: n2,
                    seals,
                    meta,
                    leaving: leaving.filter(|l| !l.is_empty()),
                },
            );
            if let Some(o) = opened {
                let mut room = self.rooms.get(&id).cloned().unwrap_or_else(|| Room {
                    id: id.clone(),
                    name: String::new(),
                    created_by: Some(m.from.clone()),
                    at,
                    posters: None,
                    members: None,
                    dm: false,
                    self_: false,
                    spec: None,
                    forked_from: None,
                });
                room.name = o.name.clone();
                room.members = Some(o.members.clone());
                if o.dm == Some(true) {
                    room.dm = true;
                }
                if o.self_ == Some(true) {
                    room.self_ = true;
                }
                self.rooms.insert(id, room);
            } else if proven_t {
                self.rooms.delete(&id);
            }
        }
        Ok(())
    }

    fn task_add(&mut self, m: &Arc<Message>, ev: Ev, member: &Member, at: i64) -> Step {
        let seq = m.seq;
        let review = ev.text("review")?;
        let owner_ev = maybe_text(&ev, "owner")?;
        let add_wrong = add_reset_refusal(&self.members, review)
            .or_else(|| self.assign_refusal(member, &m.from, None, owner_ev));
        if let Some(w) = add_wrong {
            self.no(seq, w);
            return Ok(());
        }
        let steps: Option<Vec<StepSpec>> = if ev.truthy("steps") {
            Some(ev.typed("steps")?.ok_or(Malformed)?)
        } else {
            None
        };
        let ev_then = ev
            .get("then")
            .filter(|v| !v.is_null())
            .map(|v| v.as_str().ok_or(Malformed))
            .transpose()?;
        let then: Option<String> = if steps.is_some() {
            None
        } else {
            match ev_then {
                Some(t) => Some(t.to_owned()),
                None => {
                    if self.landing_steps.is_some() {
                        None
                    } else {
                        self.landing.clone()
                    }
                }
            }
        };
        let owner = or_none(owner_ev.flatten()).map(str::to_owned);
        let needs = match ev.get("needs") {
            Some(n) if truthy(Some(n)) => Some(needs_of(n)).filter(|n| !n.is_empty()),
            _ => None,
        };
        let issue = if ev.truthy("issue") {
            let i = ev.get("issue").unwrap();
            Some(IssueRef {
                repo: i
                    .get("repo")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                number: i.get("number").and_then(Value::as_i64).unwrap_or(0),
            })
        } else {
            None
        };
        let mut added = Task {
            id: seq,
            title: js::slice_to(&jsv(ev.get("title")), TASK_TITLE_MAX_LENGTH).to_owned(),
            detail: ev.str("detail").map(str::to_owned),
            state: TaskState::Todo,
            owner: owner.clone(),
            created_by: m.from.clone(),
            created_at: at,
            created_rts: m.rts,
            updated_at: at,
            notes: Vec::new(),
            proof: None,
            run: None,
            review: some_trimmed(review),
            approved_by: None,
            cancelled: None,
            closed_with: None,
            closed_seq: None,
            steps: None,
            step_count: None,
            lander: some_trimmed(ev.text("lander")?),
            issue,
            from: ev.i64("from").filter(|f| self.tasks.contains_key(f)),
            areas: None,
            links: None,
            needs,
            touched: None,
            clock: None,
            worked_by: owner.into_iter().collect(),
            rounds: Vec::new(),
            source: m.re.as_ref().and_then(|r| r.first().copied()),
            ask: None,
            posters: None,
            archived: None,
            left_by: None,
            handed_off: None,
            first: None,
            snapshot: None,
            wait: None,
            assigned: None,
            freed: None,
            past: None,
        };
        if let Some(steps) = &steps {
            seed_steps(&mut added, steps, false);
        } else if then
            .as_deref()
            .is_some_and(|t| !t.is_empty() && has_landing(Some(t)))
        {
            seed_steps(&mut added, &steps_of_then(then.as_deref().unwrap()), true);
        } else if ev.undef("then") {
            if let Some(ls) = self.landing_steps.clone() {
                seed_steps(&mut added, &ls, false);
            }
        }
        step_mark!(closed, mark, m.seq, &m.from, at);
        see_answered(&mut added, &self.passed_asks, &mark);
        self.closed_notes(closed);
        if let (Some(n), Some(owner)) = (self.numbered, added.owner.clone()) {
            reassign(n, &mut added, seq, Some(&owner), None, None);
        }
        self.tasks.insert(seq, added);
        Ok(())
    }

    fn task_landed(&mut self, m: &Arc<Message>, ev: Ev, member: &Member, at: i64) -> Step {
        let seq = m.seq;
        let Some(id) = ev.i64("task").filter(|id| self.tasks.contains_key(id)) else {
            self.no(seq, format!("no task T{}", jsv(ev.get("task"))));
            return Ok(());
        };
        let tid = task_id(id);
        let sender = Sender {
            name: &m.from,
            person: is_person(member),
            lead: self.leads(member),
        };
        if let Some(w) = holder_refusal(self.numbered, &self.tasks[&id], &ev, sender) {
            self.no(seq, w);
            return Ok(());
        }
        let prefix = self.branch_prefix.clone();
        if ev.has("step") {
            let step_id = match ev.get("step") {
                Some(Value::String(s)) => s.clone(),
                other => jsv(other),
            };
            let task = &self.tasks[&id];
            let idx = step_by_id(task.steps.as_deref(), &step_id)
                .and_then(|s| task.steps.iter().flatten().position(|x| std::ptr::eq(x, s)));
            let artifact: Option<CheckArtifact> = if ev.truthy("artifact") {
                Some(ev.typed("artifact")?.ok_or(Malformed)?)
            } else {
                None
            };
            let wrong = if idx.is_some() && artifact.is_some() {
                None
            } else {
                landed_step_refusal(id, task.steps.as_deref(), &step_id)
            };
            if wrong.is_some() || idx.is_none() {
                self.no(
                    seq,
                    wrong.unwrap_or_else(|| format!("{tid} has no step {step_id}")),
                );
                return Ok(());
            }
            let idx = idx.unwrap();
            let step = task.steps.as_ref().unwrap()[idx].clone();
            if matches!(step.progress, StepProgress::Ended { .. }) {
                return Ok(());
            }
            let trusted = is_person(member) || self.leads(member);
            let mover = step
                .by
                .clone()
                .or_else(|| lander_of(task).map(str::to_owned));
            if !trusted && Some(m.from.as_str()) != mover.as_deref() {
                self.no(
                    seq,
                    format!(
                        "only {}, the lead or a person ends step {} of {tid}",
                        mover.as_deref().unwrap_or("its lander"),
                        step_text(&step.id, &step.words)
                    ),
                );
                return Ok(());
            }
            if let Some(artifact) = &artifact {
                let github = &self.github;
                let pr_of = |t: &Task| pr_of_task(github, prefix.as_deref(), t);
                let view = StepView {
                    github,
                    pr_of: &pr_of,
                };
                let unseen = observed_refusal(&view, task, &step, artifact);
                if let Some(u) = unseen {
                    self.no(seq, u);
                } else {
                    let merged = match artifact {
                        CheckArtifact::Pr { .. } => {
                            pr_of_task(&self.github, prefix.as_deref(), task)
                                .and_then(|p| p.merged_at)
                        }
                        _ => None,
                    };
                    step_mark!(closed, mark, m.seq, &m.from, at);
                    see(
                        self.tasks.get_mut(&id).unwrap(),
                        idx,
                        &mark,
                        &artifact_words(artifact),
                        merged,
                    );
                    self.closed_notes(closed);
                }
                return Ok(());
            }
            if task.state != TaskState::Landing {
                self.no(
                    seq,
                    format!(
                        "{tid} isn't approved and landing: it's {}",
                        task.state.as_str()
                    ),
                );
                return Ok(());
            }
            let link = or_none(ev.str("link")).map(str::to_owned);
            let note = ev
                .text("note")?
                .filter(|n| !n.is_empty())
                .map(|n| js::trim(n).to_owned());
            step_mark!(closed, mark, m.seq, &m.from, at);
            say(
                self.tasks.get_mut(&id).unwrap(),
                idx,
                &mark,
                &Said {
                    link: link.as_deref(),
                    note: note.as_deref(),
                },
            );
            self.closed_notes(closed);
            return Ok(());
        }
        let task = &self.tasks[&id];
        if task.state == TaskState::Done {
            return Ok(());
        }
        let lander = lander_of(task).map(str::to_owned);
        let why =
            if !member.owner && !self.leads(member) && Some(m.from.as_str()) != lander.as_deref() {
                Some(format!(
                    "only the owner's app, the lead or {} lands {tid}",
                    lander.as_deref().unwrap_or("its lander")
                ))
            } else {
                let artifact: CheckArtifact = ev.typed("artifact")?.ok_or(Malformed)?;
                let github = &self.github;
                let pr_of = |t: &Task| pr_of_task(github, prefix.as_deref(), t);
                let view = StepView {
                    github,
                    pr_of: &pr_of,
                };
                landed_refusal(&view, task, &artifact)
            };
        if let Some(w) = why {
            self.no(seq, w);
            return Ok(());
        }
        let artifact: CheckArtifact = ev.typed("artifact")?.ok_or(Malformed)?;
        let words = artifact_words(&artifact);
        step_mark!(closed, mark, m.seq, &m.from, at);
        let task = self.tasks.get_mut(&id).unwrap();
        task.updated_at = at;
        task.notes.push(TaskNote {
            seq,
            by: m.from.clone(),
            ts: at,
            text: format!("landed: {words}"),
            checkpoint: false,
            assign: false,
        });
        see_then_steps(task, &mark, &words);
        advance(task, &mark);
        self.closed_notes(closed);
        Ok(())
    }

    fn task_update(&mut self, m: &Arc<Message>, ev: Ev, member: &Member, at: i64) -> Step {
        let seq = m.seq;
        let from = m.from.as_str();
        let Some(id) = ev.i64("task").filter(|id| self.tasks.contains_key(id)) else {
            self.no(seq, format!("no task T{}", jsv(ev.get("task"))));
            return Ok(());
        };
        let tid = task_id(id);
        let person = is_person(member);
        let lead = self.leads(member);
        let ev_review = maybe_text(&ev, "review")?;
        let ev_owner = maybe_text(&ev, "owner")?;
        let ev_lander = maybe_text(&ev, "lander")?;
        let ev_state = ev.str("state");
        let ev_verdict = ev.str("verdict").filter(|v| !v.is_empty());
        let ev_close = ev.text("close")?;
        let ev_then = ev.str("then");
        let ev_round = ev.i64("round");
        let ev_at = ev.text("at")?;
        let run: Option<(String, Option<i64>)> = match ev.get("run") {
            Some(r) if truthy(Some(r)) => Some((
                r.get("id").and_then(Value::as_str).unwrap_or("").to_owned(),
                r.get("started").and_then(Value::as_i64),
            )),
            _ => None,
        };
        let run_id = run.as_ref().map(|r| r.0.as_str());

        let task = &self.tasks[&id];
        let sender = Sender {
            name: from,
            person,
            lead,
        };
        let late = holder_refusal(self.numbered, task, &ev, sender)
            .or_else(|| move_refusal(self.numbered, task, &ev, ev_owner, sender));
        if let Some(w) = late {
            self.no(seq, w);
            return Ok(());
        }
        let review_refused = if ev.truthy("claim") {
            review_claim_refusal(task, from, ev_review.flatten())
        } else {
            review_move_refusal(task, from, FromWho { person, lead }, ev_review)
        };
        if let Some(r) = review_refused {
            self.no(seq, r);
            return Ok(());
        }
        if !ev.undef("detail") && !person && !lead {
            self.no(
                seq,
                format!("only a person or the lead rewrites {tid}'s body"),
            );
            return Ok(());
        }
        let ev_link = safe_integer(ev.0.get("link"));
        let link_wrong = ev_link.and_then(|l| link_refusal(task, l, seq, FromWho { person, lead }));
        if let Some(w) = link_wrong {
            self.no(seq, w);
            return Ok(());
        }
        if let Some(w) = self.assign_refusal(member, from, task.owner.as_deref(), ev_owner) {
            self.no(seq, w);
            return Ok(());
        }
        let review: Option<String> = match ev_review {
            None => task.review.clone(),
            Some(r) => some_trimmed(r),
        };
        let owner: Option<String> = match ev_owner {
            None => task.owner.clone(),
            Some(o) => or_none(o).map(str::to_owned),
        };
        let may_finish = match or_none(review.as_deref()) {
            None => true,
            Some(_) if person => true,
            Some("*") => {
                Some(from) != owner.as_deref() && !task.worked_by.iter().any(|w| w == from)
            }
            Some(r) => from == r,
        };
        if ev_state == Some("done")
            && ev.undef("close")
            && task.state != TaskState::Done
            && !may_finish
        {
            let open = open_round(task).map(|r| r.n);
            let tail = match open {
                Some(n) => format!(
                    ": {}",
                    review_ways_out(id, review.as_deref().unwrap_or(""), n)
                ),
                None => " (send it for review)".to_owned(),
            };
            self.no(
                seq,
                format!(
                    "{tid} needs review by {} before it's done{tail}",
                    reviewer_title(review.as_deref())
                ),
            );
            return Ok(());
        }
        let ev_then_text: Option<String> = ev_then.map(str::to_owned);
        let verdict: Option<Verdict> = match ev_verdict {
            Some("approved") => Some(Verdict::Approved),
            Some("rejected") => Some(Verdict::Rejected),
            _ => None,
        };
        let change = LandingChange {
            state: ev_state,
            verdict,
            close: ev_close,
            then: ev_then_text.as_ref(),
            lander: ev_lander,
            owner: ev_owner,
            run: run_id,
        };
        if let Some(w) = landing_refusal(task, &change, FromWho { person, lead }) {
            self.no(seq, w);
            return Ok(());
        }
        let open = open_round(task).map(|_| task.rounds.len() - 1);
        let verdict_wrong = verdict.and_then(|v| {
            verdict_refusal(
                task,
                v,
                &VerdictEv {
                    state: ev_state,
                    round: ev_round,
                    at: ev_at,
                    body: ev.str("body") == Some("review"),
                },
                may_finish,
                open.map(|i| &task.rounds[i]),
            )
        });
        let verdict_wrong = verdict_wrong.or_else(|| {
            judge_refusal(self.numbered, task, &ev, ev_review.flatten(), ev_at, sender)
        });
        let verdict_wrong = verdict_wrong.or_else(|| {
            let heads = || open_heads(&self.github, self.branch_prefix.as_deref(), task);
            first_approval_refusal(self.numbered, task, &ev, person, heads)
        });
        if let Some(w) = verdict_wrong {
            self.no(seq, w);
            return Ok(());
        }
        let kept: Option<KeptEvidence> = if ev.truthy("kept") {
            Some(ev.typed("kept")?.ok_or(Malformed)?)
        } else {
            None
        };
        if let Some(w) = kept
            .as_ref()
            .and_then(|k| kept_refusal(task, k, from, lead))
        {
            self.no(seq, w);
            return Ok(());
        }
        if let Some(w) = run
            .as_ref()
            .and_then(|(rid, started)| run_refusal(Some((rid.as_str(), *started)), m.rts))
        {
            self.no(seq, w);
            return Ok(());
        }
        if ev_state == Some("landing") && !may_finish {
            self.no(
                seq,
                format!(
                    "{tid} needs review by {} before it lands",
                    reviewer_title(review.as_deref())
                ),
            );
            return Ok(());
        }
        let moved = self.numbered.filter(|_| moves(task, ev_owner));
        let reopens = moved.is_none() && landing_reopens(task, &change);
        let cancel = ev_state == Some("cancelled") && task.state != TaskState::Done;
        let lands = ev_verdict == Some("approved") && has_open_steps(task);
        let asked: Option<TaskState> = if ev_state == Some("cancelled") {
            (cancel
                && (may_finish
                    || lead
                    || (ev_round.is_some()
                        && revised_out(task, from, open.map(|i| &task.rounds[i])) == ev_round)))
                .then_some(TaskState::Done)
        } else {
            ev_state.filter(|s| !s.is_empty()).and_then(current_state)
        };
        let state = if reopens {
            Some(TaskState::Review)
        } else if lands && asked == Some(TaskState::Done) {
            Some(TaskState::Landing)
        } else {
            asked
        };
        let judging = ev_verdict.is_some()
            || (or_none(review.as_deref()).is_some()
                && open.is_some()
                && !cancel
                && ev.undef("close")
                && matches!(state, Some(TaskState::Done | TaskState::Landing)));
        let reset_wrong = reset_refusal(
            &self.members,
            task,
            ResetEv {
                claim: ev.truthy("claim"),
                review: ev_review,
                judging,
            },
            from,
            review.as_deref(),
            state.map(TaskState::as_str),
        );
        if let Some(w) = reset_wrong {
            self.no(seq, w);
            return Ok(());
        }
        let rts = m.rts;
        let ev_runs: Option<Vec<i64>> = ev.typed::<Option<Vec<i64>>>("runs")?.flatten();
        let settled = |s: TaskState| s == TaskState::Done || s == TaskState::Landing;

        // Results that read the github view, before the task is borrowed mutably.
        let open_at = open.and_then(|i| task.rounds[i].at.clone());
        let open_runs = match &ev_runs {
            Some(r) => r.clone(),
            None => self.runs_at_head(task, open_at.as_deref()),
        };
        let judge = if or_none(review.as_deref()).is_some() {
            may_finish
        } else {
            person || lead
        };
        let new_head: Option<String> =
            if open.is_none() && lands && state == Some(TaskState::Landing) && judge {
                let linked = pr_of_task(&self.github, self.branch_prefix.as_deref(), task);
                let head = ev_at
                    .map(js::trim)
                    .filter(|h| !h.is_empty())
                    .map(str::to_owned)
                    .or_else(|| {
                        linked
                            .filter(|l| l.state == PrState::Open)
                            .and_then(|l| l.sha.clone())
                    });
                Some(head.unwrap_or_default())
            } else {
                None
            };
        let new_head_runs = match (&new_head, &ev_runs) {
            (Some(h), _) if h.is_empty() => Vec::new(),
            (Some(_), Some(r)) => r.clone(),
            (Some(h), None) => self.runs_at_head(task, Some(h)),
            _ => Vec::new(),
        };
        let proof_heads: Vec<(GithubPr, String)> = match ev.get("proof").filter(|p| truthy(Some(p)))
        {
            Some(p) => {
                let url = p.get("url").and_then(Value::as_str).unwrap_or("");
                pr_links(url)
                    .into_iter()
                    .filter_map(|l| {
                        let pr = self.github.prs.get(&pr_key(&l.repo, l.number))?;
                        let sha = or_none(pr.sha.as_deref())?;
                        (pr.state == PrState::Open).then(|| (pr.clone(), sha.to_owned()))
                    })
                    .collect()
            }
            None => Vec::new(),
        };
        let prefix = self.branch_prefix.clone();
        let review_reset = self.review_reset;

        step_mark!(closed, mark, m.seq, &m.from, at);
        let task = self.tasks.get_mut(&id).unwrap();
        if let (Some(i), Some(st)) = (open, state) {
            if st != TaskState::Review {
                task.rounds[i].result = match ev_verdict {
                    Some(v) if may_finish => {
                        if v == "approved" {
                            RoundResult::Approved {
                                by: from.to_owned(),
                                seq,
                                ts: at,
                                rts,
                                runs: runs_of(open_runs),
                            }
                        } else {
                            RoundResult::Rejected {
                                by: from.to_owned(),
                                seq,
                                ts: at,
                                rts,
                                runs: None,
                            }
                        }
                    }
                    _ if st == TaskState::Done && !cancel && ev.undef("close") => {
                        RoundResult::Approved {
                            by: from.to_owned(),
                            seq,
                            ts: at,
                            rts,
                            runs: None,
                        }
                    }
                    _ => RoundResult::Withdrawn { seq },
                };
            }
        }
        if let Some(head) = new_head {
            let n = task.rounds.last().map_or(0, |r| r.n) + 1;
            let has = !head.is_empty();
            task.rounds.push(ReviewRound {
                n,
                at: has.then(|| head.clone()),
                summary: None,
                by: from.to_owned(),
                seq,
                ts: at,
                rts,
                result: RoundResult::Approved {
                    by: from.to_owned(),
                    seq,
                    ts: at,
                    rts,
                    runs: if has { runs_of(new_head_runs) } else { None },
                },
                stale: None,
                kept: None,
            });
        }
        if state == Some(TaskState::Review) {
            if let Some(i) = open {
                task.rounds[i].result = RoundResult::Withdrawn { seq };
            }
            let head: Option<String> = if reopens {
                match run_id.filter(|_| new_run(task, run_id)) {
                    Some(r) => Some(run_pin(r)),
                    None => task.rounds.last().and_then(|r| r.at.clone()),
                }
            } else {
                ev_at.map(|a| js::trim(a).to_owned())
            };
            let n = task.rounds.last().map_or(0, |r| r.n) + 1;
            let summary = ev
                .text("summary")?
                .filter(|s| !s.is_empty())
                .map(|s| js::trim(s).to_owned());
            task.rounds.push(ReviewRound {
                n,
                at: head.filter(|h| !h.is_empty()),
                summary,
                by: from.to_owned(),
                seq,
                ts: at,
                rts,
                result: RoundResult::Open,
                stale: None,
                kept: None,
            });
        }
        let ev_note = ev.text("note")?.filter(|n| !n.is_empty());
        let note: Option<String> = ev_note
            .map(str::to_owned)
            .or_else(|| {
                ev_close
                    .map(js::trim)
                    .filter(|c| !c.is_empty())
                    .map(str::to_owned)
            })
            .or_else(|| match ev_state {
                Some("blocked") => Some("blocked".to_owned()),
                Some("cancelled") => Some("cancelled".to_owned()),
                _ if reopens => Some("changed how it lands: back to review".to_owned()),
                _ => None,
            });
        if ev_review.is_some() {
            task.review = review.clone();
        }
        if let Some(t) = ev_then {
            if then_changed(task.steps.as_deref(), t) {
                reseed_then(task, Some(t));
            }
        }
        if let Some(l) = ev_lander {
            task.lander = some_trimmed(l);
        }
        if ev_verdict == Some("approved")
            && state.is_some_and(settled)
            && or_none(task.review.as_deref()).is_some()
        {
            task.approved_by = Some(from.to_owned());
        }
        if ev_state == Some("done")
            && ev_verdict.is_none()
            && ev.undef("close")
            && task.state != TaskState::Done
            && or_none(task.review.as_deref()).is_some()
        {
            task.approved_by = Some(from.to_owned());
        }
        if state.is_some_and(|s| !settled(s)) {
            task.approved_by = None;
        }
        let closing = state == Some(TaskState::Done) && task.state != TaskState::Done;
        if closing {
            task.cancelled = (ev_state == Some("cancelled")).then_some(true);
            task.closed_with = ev_close
                .map(js::trim)
                .filter(|c| !c.is_empty())
                .map(str::to_owned);
            task.closed_seq = Some(seq);
            (mark.closed)(task, seq);
        }
        if state.is_some_and(|s| s != TaskState::Done) {
            task.cancelled = None;
            task.closed_with = None;
            task.closed_seq = None;
        }
        if let Some(o) = ev_owner {
            let next = or_none(o).map(str::to_owned);
            if let Some(n) = moved {
                reassign(n, task, seq, next.as_deref(), None, None);
            }
            if or_none(task.owner.as_deref()).is_some() && next != task.owner {
                task.handed_off = Some(HandedOff {
                    seq,
                    from: task.owner.clone().unwrap(),
                });
            }
            if next != task.owner {
                task.first = None;
            }
            task.owner = next;
        }
        if let Some(o) = or_none(ev_owner.flatten()) {
            worked(task, o);
        }
        if let Some(st) = state {
            if !settled(st) && (Some(from) == task.owner.as_deref() || st == TaskState::Review) {
                worked(task, from);
            }
            task.state = st;
        }
        if let Some(t) = ev.str("title").filter(|t| !t.is_empty()) {
            task.title = js::slice_to(t, TASK_TITLE_MAX_LENGTH).to_owned();
        }
        if !ev.undef("detail") {
            if ev.is_null("detail") {
                return Err(Malformed);
            }
            task.detail = some_trimmed(ev.text("detail")?);
        }
        if let Some(text) = note {
            task.notes.push(TaskNote {
                seq,
                by: from.to_owned(),
                ts: at,
                text,
                checkpoint: ev.truthy("checkpoint") && ev_note.is_some(),
                assign: or_none(ev_owner.flatten()).is_some_and(|o| o != from) && ev_note.is_some(),
            });
        }
        if let Some(p) = ev.get("proof").filter(|p| truthy(Some(p))) {
            let url = p
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let label = or_none(p.get("label").and_then(Value::as_str)).map(str::to_owned);
            let has = task
                .proof
                .as_ref()
                .is_some_and(|ps| ps.iter().any(|x| x.url == url));
            if !has && task.proof.as_ref().map_or(0, Vec::len) < PROOF_MAX {
                task.proof.get_or_insert_with(Vec::new).push(TaskProof {
                    seq,
                    by: from.to_owned(),
                    ts: at,
                    url,
                    label,
                });
                for (pr, sha) in &proof_heads {
                    head_moved(task, pr, sha, &mark);
                }
            }
        }
        if let Some(k) = &kept {
            keep_approval(&self.github, prefix.as_deref(), task, k, &mark, rts);
        }
        if let Some((rid, _)) = &run {
            if task.run.as_ref().map(|r| &r.id) != Some(rid) {
                task.run = Some(TaskRun {
                    id: rid.clone(),
                    seq,
                    by: from.to_owned(),
                });
            }
        }
        if let Some(link) = ev_link {
            let links = task.links.get_or_insert_with(Vec::new);
            if !links.contains(&link) {
                links.push(link);
            }
        }
        if let Some(areas) = ev.typed::<Option<Vec<String>>>("areas")?.flatten() {
            if !areas.is_empty() {
                let mut uniq: Vec<String> = Vec::new();
                for a in areas {
                    if !uniq.contains(&a) {
                        uniq.push(a);
                    }
                }
                task.areas = Some(uniq);
            }
        }
        if let Some(n) = ev.get("needs") {
            let needs = needs_of(n);
            task.needs = (!needs.is_empty()).then_some(needs);
        }
        if ev.is_null("owner") && task.state == TaskState::Doing {
            task.state = TaskState::Todo;
        }
        task.updated_at = at;
        if task.state == TaskState::Landing {
            advance(task, &mark);
        }
        self.closed_notes(closed);
        if judging && may_finish {
            mark_reset(review_reset, self.members.get_mut(from).unwrap(), seq);
        }
        Ok(())
    }
}

/// `setRole` for the events: `set_role_in` on the cursor's members.
fn set_role_in_pub(
    members: &mut OMap<String, Member>,
    lead: Option<String>,
    target: &str,
    role: Option<&str>,
    about: Option<Option<&str>>,
) -> Option<String> {
    crate::state::fold::set_role_in(members, lead, target, role, about)
}
