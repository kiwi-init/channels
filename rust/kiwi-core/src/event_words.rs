//! Port of packages/core/src/event-words.ts.
//!
//! What each coordination event says, as templates with `{name}` holes.

pub const EVENT_WORDS: &[(&str, &str)] = &[
    ("joined", "joined"),
    ("joined.as", "joined as {role}"),
    ("joined.about", "joined ({about})"),
    ("joined.as.about", "joined as {role} ({about})"),
    ("role.set", "made {name} {role}"),
    ("role.set.about", "made {name} {role} ({about})"),
    ("role.cleared", "cleared {name}'s role"),
    ("role.kept", "kept {name}'s role as it was"),
    ("power.on", "{name} now {power}"),
    ("power.off", "{name} no longer {power}"),
    ("power.addsAgents", "adds agents"),
    ("power.answersDecisions", "answers decisions"),
    ("power.managesAgents", "manages agents"),
    ("picture.set", "set their picture"),
    ("picture.cleared", "cleared their picture"),
    ("color.picked", "picked the colour {color}"),
    ("color.gave", "gave {name} the colour {color}"),
    ("color.cleared.own", "cleared their colour"),
    ("color.cleared", "cleared {name}'s colour"),
    ("scope.set", "set what {name} may do: {scopes}"),
    ("scope.full", "full"),
    (
        "mode.on",
        "turned on coordinator-only (gone: it no longer gates anything)",
    ),
    (
        "mode.off",
        "turned off coordinator-only (gone: it no longer gates anything)",
    ),
    ("room.seal", "changed a members-only room"),
    ("room.msg", "wrote in a members-only room"),
    ("room.dm", "started a direct conversation"),
    ("room.self", "keeps their own notes"),
    ("room.create.members", "made the members-only room #{room}"),
    ("room.create", "made the room #{room}"),
    ("room.members", "changed who a room is for"),
    ("room.leave", "left a room"),
    ("doc.open", "started the shared doc of {thread}"),
    ("turn", "finished a turn in session {session} at {commit}"),
    ("turn.nocommit", "finished a turn in session {session}"),
    ("turn.failed", "had a turn fail in session {session}"),
    ("room.rename.now", "renamed a room to #{room} (now #{now})"),
    ("room.rename", "renamed a room to #{room}"),
    (
        "seat.reclaim",
        "moved {name}'s seat to a new key ({from} → {to}): the old key is out",
    ),
    ("task.add", "added task {task}{from}{issue}{owner}{review}"),
    ("task.add.from", " (from {task})"),
    ("task.add.issue", " from {issue}"),
    ("task.add.for", " for {name}"),
    ("task.add.review", "; {review}"),
    ("card", "described itself: {card}"),
    ("card.nothing", "nothing"),
    ("task.claim", "claimed {task}"),
    ("task.first", "put {task} before its owner's other tasks"),
    (
        "task.nudge.clock",
        "Kiwi clock: {what} (posted by {poster}'s daemon)",
    ),
    (
        "task.nudge.queue",
        "{task} has waited a day in {name}'s queue",
    ),
    (
        "task.nudge.wake",
        "{task} quiet with {name}: a wake is attempted",
    ),
    (
        "task.nudge.lead",
        "{task} still quiet with {name}: due to the lead",
    ),
    (
        "task.nudge.lead.none",
        "{task} quiet with {name}, with no wake attempted: due to the lead",
    ),
    (
        "task.nudge.lead.attempted",
        "{task} quiet with {name}, whose wake was attempted and not delivered or read: due to the lead",
    ),
    (
        "task.nudge.lead.delivered",
        "{task} quiet with {name}, whose wake was delivered and not read: due to the lead",
    ),
    (
        "task.nudge.lead.read",
        "{task} still quiet with {name}, who was shown the wake: due to the lead",
    ),
    (
        "task.wake.delivered",
        "noted that the wake for {task} reached {name}'s session",
    ),
    (
        "task.wake.read",
        "noted that {name}'s session was shown the wake for {task}",
    ),
    (
        "task.snapshot",
        "noted where {task} stands on disk: {where}",
    ),
    ("task.hold", "started a session on {task}"),
    ("task.nudge.waited", "{mark}; its wait ran out: {reason}"),
    ("task.wait", "marked {task} waiting: {reason}"),
    ("task.wait.end", "ended the wait on {task}"),
    (
        "task.nudge.owner",
        "{task} still quiet with {name}: due in the owner's Needs you",
    ),
    ("task.landed", "landed {task}: {at}"),
    ("task.step.done", "ended step {step} of {task}{note}"),
    ("task.step.seen", "saw step {step} of {task} done: {at}"),
    ("task.steps", "changed the landing steps of {task}: {what}"),
    ("task.delete", "deleted {task}{note}"),
    ("task.approved", "approved {task}{round}{note}"),
    ("task.rejected", "rejected {task}{round}{note}"),
    ("task.review", "sent for review {task}{round}{note}"),
    (
        "task.review.asked",
        "asked for {task} to be reviewed: {review}{note}",
    ),
    ("task.review.dropped", "dropped the review on {task}"),
    ("task.blocked", "is blocked on {task}{note}"),
    ("task.assigned", "assigned {task} to {name}{note}"),
    ("task.reopened", "reopened {task}{note}"),
    ("task.started", "started {task}{note}"),
    ("task.landing", "approved, landing {task}{note}"),
    ("task.finished", "finished {task}{note}"),
    ("task.cancelled", "cancelled {task}{note}"),
    ("task.unassigned", "unassigned {task}{note}"),
    (
        "task.renamed.rewrote",
        "renamed {task} to “{title}” and rewrote its body",
    ),
    ("task.renamed", "renamed {task} to “{title}”"),
    ("task.rewrote", "rewrote {task}'s body"),
    ("task.proof", "added proof to {task}: {proof} {url}{note}"),
    ("task.linked", "linked #{seq} to {task}{note}"),
    ("task.noted", "noted on {task}{note}"),
    ("review.anyone", "review by anyone who hasn't worked on it"),
    ("review.by", "review by {name}"),
    ("round", " (round {n})"),
    ("round.at", " (round {n} @ {at})"),
    ("note", ": {note}"),
    (
        "claim",
        "claimed {paths} (claims are gone; this holds nothing){note}",
    ),
    ("release", "released {paths}"),
    ("release.all", "released all claims"),
    ("answering", "is answering #{seq}"),
    ("fact.set", "set {key} = {value}"),
    ("fact.del", "unset {key}"),
    ("lease.take", "asked for {name} for {ttl}{note}"),
    ("lease.free", "let go of {name}"),
    ("charter.set", "set the goal: {text}"),
    ("charter.cleared", "cleared the goal"),
    (
        "compact.propose",
        "proposed compacting the history through #{through}: {summary}",
    ),
    (
        "compact",
        "compacted the history through #{through}: {summary}",
    ),
    (
        "github.gone",
        "{repo} withdrew {tag}: GitHub lists it as a prerelease or a draft now, not a release",
    ),
    ("github.release", "{repo} released {tag}: {commits}"),
    (
        "github.release.prs",
        "{repo} released {tag}: {prs}, {commits}",
    ),
    ("github.pr", "{count} PR"),
    ("github.prs", "{count} PRs"),
    ("github.commit", "{count} commit"),
    ("github.commits", "{count} commits"),
    ("github.rules", "read {repo}'s rules for {branch}: {rules}"),
    ("repos.set", "set the channel's repos: {repos}"),
    ("repos.cleared", "cleared the channel's repos"),
    (
        "hold.on",
        "put the channel ON HOLD{note}. Agents: stop all work now and change nothing; only answer people until it's lifted",
    ),
    ("hold.off", "lifted the hold: agents may carry on"),
    (
        "voice.on",
        "allowed voice in the channel (gone: Channels no longer has voice)",
    ),
    (
        "voice.off",
        "turned voice off for the channel (gone: Channels no longer has voice)",
    ),
    (
        "github.write.on",
        "let Kiwi write to GitHub: a comment links each new PR and issue to its task, and a task closing closes its issue",
    ),
    ("github.write.off", "stopped Kiwi writing to GitHub"),
    (
        "branch.prefix.set",
        "set the branch prefix to {prefix}: a PR from a branch like {prefix}7-… shows on task T7",
    ),
    (
        "branch.prefix.cleared",
        "cleared the branch prefix: a PR shows on a task only when someone posts its link",
    ),
    (
        "quiet.set",
        "set how long a task may stay quiet to {time}: after that a wake is due, then the lead, then the owner",
    ),
    (
        "review.reset.on",
        "turned on fresh sessions for reviewers: after each verdict, a reviewer joins from a new session before it reviews again",
    ),
    (
        "review.reset.off",
        "turned off fresh sessions for reviewers",
    ),
    (
        "numbered.on",
        "turned on numbered assignments: work sent for a task by a session that no longer holds it is refused",
    ),
    ("numbered.off", "turned off numbered assignments"),
    (
        "asks.tap.on",
        "turned on answers by tap: a reply typed in the chat no longer closes a person's decision",
    ),
    (
        "asks.tap.off",
        "turned off answers by tap: a reply typed in the chat closes a person's decision again",
    ),
    (
        "main.lead.on",
        "kept the orchestrator's chat to it and people: other agents talk in their tasks' threads and DMs",
    ),
    (
        "main.lead.off",
        "opened the orchestrator's chat to every agent again",
    ),
    (
        "checkpoint.daily.set",
        "set the daily checkpoint request to {at} ({tz}): every running agent with open work is asked then to write its checkpoints",
    ),
    (
        "checkpoint.daily.off",
        "turned off the daily checkpoint request",
    ),
    ("checkpoint.ask", "asked {names} to write their checkpoints"),
    (
        "checkpoint.ask.daily",
        "made the daily checkpoint request: asked {names} to write their checkpoints",
    ),
    (
        "checkpoint.ask.none",
        "asked for checkpoints, but no agent with open work was running",
    ),
    (
        "checkpoint.ask.daily.none",
        "made the daily checkpoint request, but no agent with open work was running",
    ),
    (
        "review.reset.waived",
        "let {name} review from one session: it needn't start a fresh one after each verdict",
    ),
    (
        "review.reset.unwaived",
        "made {name} start a fresh session after each verdict again",
    ),
    (
        "merges.people",
        "set who merges to people (a setting Kiwi has since retired)",
    ),
    (
        "merges.agents",
        "set who merges to agents again (a setting Kiwi has since retired)",
    ),
    (
        "landing.set",
        "set how tasks land to {then}: an approved task stays landing until that has happened",
    ),
    ("landing.approval", "set tasks to finish on approval again"),
    ("landing.steps", "set the steps a task lands by: {steps}"),
    ("react", "reacted {emoji} to #{seq}"),
    ("react.back", "took back the reaction on #{seq}"),
    ("msg.edit", "edited #{seq}: {body}"),
    ("msg.delete", "deleted #{seq}"),
    ("member.gone", "removed {name}'s key {key}{why}"),
    ("member.back", "let {name}'s key {key} back in"),
    ("nickname.set", "called {name} {nickname}"),
    ("nickname.cleared", "took {name}'s nickname away"),
    ("ask.name", "named the goal of #{ask}: {name}"),
    ("ask.name.cleared", "took back the goal's name of #{ask}"),
    ("ask.close", "closed #{ask}: {why}"),
    ("ask.closed", "closed #{ask}"),
    ("devices", "updated their list of devices"),
    (
        "spec.changed",
        "changed #{ask}'s spec after it was approved: {title}",
    ),
    ("spec.set", "wrote the spec of #{ask}: {title}"),
    ("spec.ready", "marked the spec of #{ask} ready for approval"),
    (
        "spec.unready",
        "took back the ready mark on the spec of #{ask}: it no longer asks a person to approve it",
    ),
    (
        "spec.approve",
        "approved the spec of #{ask}: agents start it as soon as one is free",
    ),
    (
        "specs.only.on",
        "turned on Tasks only from approved specs: from now on a task is filed under a spec a person approved",
    ),
    (
        "specs.only.off",
        "turned off Tasks only from approved specs",
    ),
    ("lead.standby.on", "approved {name} as a standby lead"),
    (
        "lead.standby.off",
        "withdrew {name}'s standby lead approval",
    ),
    ("lead.duty", "handed the lead to {name}"),
    (
        "spec.accepted",
        "accepted what #{ask}'s spec delivered{note}",
    ),
    ("spec.back", "sent #{ask}'s spec back{note}"),
    ("spec.dropped", "dropped #{ask}'s spec{note}"),
    ("spec.delete", "deleted #{ask}'s spec{note}"),
];

/// The template for a key. TS throws on a key it doesn't have; here it's `None`.
pub fn event_words(key: &str) -> Option<&'static str> {
    EVENT_WORDS.iter().find(|(k, _)| *k == key).map(|(_, v)| *v)
}

/// `(key, vars) => string`: what describeEvent says each event with.
pub type EventSay<'a> = dyn Fn(&str, &[(&str, &str)]) -> String + 'a;

/// `sayEvent(key, vars)`: the template with each `{name}` it has a var for filled in, once.
/// An unknown key (a throw in TS) says the key itself.
pub fn say_event(key: &str, vars: &[(&str, &str)]) -> String {
    let Some(words) = event_words(key) else {
        return key.to_owned();
    };
    fill(words, vars)
}

/// `words.replace(/\{(\w+)\}/g, (all, name) => vars[name] ?? all)`
pub fn fill(words: &str, vars: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(words.len());
    let mut rest = words;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let name_len = after
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
            .count();
        if name_len > 0 && after.as_bytes().get(name_len) == Some(&b'}') {
            let name = &after[..name_len];
            match vars.iter().find(|(k, _)| *k == name) {
                Some((_, v)) => out.push_str(v),
                None => out.push_str(&rest[open..open + name_len + 2]),
            }
            rest = &after[name_len + 1..];
        } else {
            out.push('{');
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fills_named_holes_once_and_keeps_unknown_ones() {
        assert_eq!(
            say_event("role.set", &[("name", "ana"), ("role", "{about}")]),
            "made ana {about}"
        );
        assert_eq!(say_event("role.set", &[("name", "ana")]), "made ana {role}");
        assert_eq!(fill("{a} {b-c} {", &[("a", "x")]), "x {b-c} {");
    }
}
