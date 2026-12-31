import "~/i18n/en/spawn"
import { cutText } from "@kiwi/core/whole-text.ts"
import { ChannelGone } from "@kiwi/core/client/relay-errors.ts"
import { TASK_TITLE_MAX_LENGTH } from "@kiwi/core/protocol.ts"
import { answerAddress, handedAskOf, taskId, taskSpecRefusal } from "@kiwi/core/state.ts"
import { readerOf } from "@kiwi/channel/reader.ts"
import { assignTask, type TaskSend } from "@kiwi/channel/task-actions.ts"
import { bringBack, canSetAside, deleteUnmade, finishCreating, forgetChannel, forgetPending, keptWhenLost, loadMember, loadPending, renameChannel, seatsIn, setAside } from "@kiwi/channel/store.ts"
import { linkOf, ops, type ChannelLink } from "@kiwi/channel/channel-ops.ts"
import type { RelayHas } from "@kiwi/secrets/secrets.ts"
import { relayUrl } from "@kiwi/secrets/relay.ts"
import { deletePersonality, savePersonalities } from "@kiwi/app/personalities.ts"
import { harnessName } from "@kiwi/app/harness.ts"
import { createPerson, bridge, secrets } from "@kiwi/secrets/secrets.ts"
import { giveBack } from "~/chat/drafts"
import { forgetChannelFeeds } from "~/chat/doc/finished"
import { notifyForgetChannelDocs } from "~/chat/doc/give-back"
import { askGateNow } from "~/live/account"
import { stashText } from "~/chat/stash"
import { forgetKeptWords } from "~/v2/kept-words"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { decide } from "~/live/decide"
import { loadPicture } from "~/live/pictures"
import { cancelStarts, noteStart } from "~/live/lead-start"
import { appCan } from "~/live/app-can"
import { setNewMemberPowers, setNewMemberScopes } from "~/live/defaults"
import { deleteTheme, saveTheme, setPrefs } from "~/live/prefs"
import { foldersOn, placesOn, remoteHere } from "~/live/remote-places"
import { backChoices, bringAgentsBack, bringPickedBack, checkComputer, computerSettings, deleteOldPrivate, oldPrivate, setContextLine, setHooks, setSeatLauncher } from "~/live/computer"
import { myUsage } from "~/live/usage"
import { markSeenIn, READ_FLOOR, seenIn } from "@kiwi/app/threads.ts"
import { markSeenTo } from "@kiwi/channel/news.ts"
import { followKey, followMark } from "~/live/threads"
import { sendAnswer } from "~/live/answer"
import { isGeneral, lastIn, readPlace } from "~/live/seen-place"
import { clearGone, closeOpened, leavingOnPurpose, openedRun, runWhenOpened, staying, type Run } from "~/live/store"
import { owedLater } from "~/live/unsent"
import { answerOnce, forgetAnswers, overruleOnce } from "~/live/answering"
import { forgetRoles } from "~/live/role-seats"
import { attempt, event, memberOf, need, owner, say } from "~/live/run"
import { refusal } from "~/live/refused"

const manage = () => import("~/live/manage")
const rare = () => import("~/live/rare")
const account = () => import("~/live/account-rare")
const joining = () => import("~/live/join-rare")
const auth = () => import("@kiwi/app/auth.ts")
import { asideIn, writtenAside } from "~/live/aside"
import { readTogether } from "~/live/asides-from"
import { setWake } from "~/live/wakes"
import { findDoc } from "~/chat/doc/find-doc"
import type { Actions, Ended, SpecSent } from "~/model"

async function tried<T>(what: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run()
  } catch (err) {
    // The person sees why in the announcement; the caller gets null and stays where it was.
    announce(t("live.run.failed", { what, why: say(err) }), "error")
    return null
  }
}

const worked = async (what: string, run: () => Promise<unknown>): Promise<boolean> => (await tried(what, async () => (await run(), true))) ?? false

const sentSpec = async (what: string, run: () => Promise<SpecSent>): Promise<SpecSent> => (await tried(what, run)) ?? { kind: "unsent" }

function forgetTyped(code: string): void {
  forgetKeptWords(code)
  forgetChannelFeeds(code)
  notifyForgetChannelDocs(code)
}

function forgetPlans(code: string): void {
  forgetRoles(code)
  forgetAnswers(code)
}

async function dropped(code: string): Promise<void> {
  closeOpened(code)
  await forgetChannel(code)
  forgetTyped(code)
  forgetPlans(code)
}

const relayHas = (code: string): Promise<RelayHas | null> =>
  ops()
    .relayHas(code)
    .catch(() => null)

async function ended(code: string, what: string, end: () => Promise<void>): Promise<Ended> {
  leavingOnPurpose(code)
  try {
    await end().catch(async (err: unknown) => {
      if (!(err instanceof ChannelGone) || keptWhenLost(code, err.why)) throw err
      await dropped(code)
    })
    return "done"
  } catch (err) {
    // The relay may have ended it and only its answer got lost. If not, the channel stays: the caller offers to set it aside, or the announcement says why it couldn't end.
    const member = loadMember(code)
    const has = member ? await relayHas(code) : null
    if (has === "no") {
      await dropped(code)
      return "done"
    }
    staying(code)
    if (has === "away" && canSetAside()) return "away"
    const unsure = has === null && member?.access.ownerPk === member?.identity.pk
    announce(unsure ? t("live.actions.delete.unsure") : t("live.run.failed", { what, why: say(err) }), "error")
    return "failed"
  }
}

function link(code: string): ChannelLink {
  const run = openedRun(code)
  if (run) return run.ch
  const m = loadMember(code)
  if (!m) throw new Error(t("live.run.not.in.channel"))
  return linkOf(m)
}

async function sends(run: Run, ...all: TaskSend[]): Promise<void> {
  for (const { body, opts } of all) await run.send(body, opts)
}

const HELD_WAIT_MS = 5_000

const readerIn = (run: Run) => readerOf(run.roomId, run.ch.pk)

function wholeRead(code: string, head = 0): { pk: string; run: () => void } | null {
  const run = openedRun(code)
  const member = loadMember(code)
  const seat = run ? { room: run.roomId, pk: run.ch.pk } : member && { room: member.access.roomId, pk: member.identity.pk }
  const upTo = Math.max(head, run?.messages.at(-1)?.seq ?? 0)
  if (!seat || upTo <= 0) return null
  return {
    pk: seat.pk,
    run: () => {
      markSeenIn(readerOf(seat.room, seat.pk), { [READ_FLOOR]: upTo })
      if ((loadMember(code)?.identity.pk ?? seat.pk) === seat.pk) markSeenTo(seat.room, upTo)
    },
  }
}

export function makeActions(): Actions {
  return {
    send: async (code, where, text, opts) => {
      const run = openedRun(code) ?? (opts?.held === undefined ? null : await runWhenOpened(code, HELD_WAIT_MS))
      if (!run && opts?.held !== undefined) {
        const member = loadMember(code)
        if (member) owedLater(member, opts.held)
        return true
      }
      if (!run) {
        announce(t("live.actions.not.sent.open"), "error")
        if (opts?.box !== undefined) giveBack(opts.box.key, text, opts.images ?? [], stashText)
        return false
      }
      try {
        await run.post(where, text, opts ?? {})
      } catch (err) {
        // A refusal is announced and handed back to where it was written; any other failure stays in the feed as "Couldn't send", with Retry.
        return refusal(err) === null
      }
      return true
    },
    holdLine: (code, where, text, opts) => openedRun(code)?.hold?.(where, text, opts),
    landsAt: async (code, where, re, held) => {
      const run = need(code)
      return run.landsAt ? run.landsAt(where, re, held) : re
    },
    numberOf: (code, { id, from }) => openedRun(code)?.messages.find((m) => m.id === id && m.from === from)?.seq,
    answersIn: async (code, where, seq) => (await tried(t("live.actions.not.sent"), async () => (await import("~/live/where-is")).staysIn(need(code), seq, where).then(() => true))) ?? false,
    retry: (code, seq) =>
      attempt(t("live.actions.not.sent"), async () => {
        const run = need(code)
        try {
          await run.retry(-seq)
        } catch {
          // A retry that fails again is marked "Couldn't send" once more.
        }
      }),
    loadImage: (code, spot) => loadPicture(code, spot),
    discard: (code, seq) => attempt(t("live.actions.remove.failed"), async () => need(code).discard(-seq)),
    takeBack: (code, id) => attempt(t("live.actions.not.taken.back"), () => need(code).takeBack(id)),
    leaveRoom: (code, room, name) =>
      worked(t("live.actions.leave.room.failed"), async () => {
        await (await manage()).leaveRoom(code, room)
        announce(t("live.actions.left.room", { room: name }))
      }),
    markRead: (code, where) => {
      const run = openedRun(code)
      if (!run) return
      const last = lastIn(run.messages, run.state, run.me, where, asideIn(run.state, run.messages))
      if (!last) return
      const split = !!run.state.lead
      const reader = readerIn(run)
      readPlace(reader, run.state, where, run.me, last, run.messages, split ? writtenAside(run.state, run.messages) : undefined)
      if (!split && isGeneral(where)) readTogether(reader, last)
    },
    markChannelRead: (code, head) => wholeRead(code, head)?.run(),
    channelReadLater: (code, head) => {
      const read = wholeRead(code, head)
      return () => {
        if (read && seatsIn(code).includes(read.pk)) read.run()
      }
    },
    openDoc: (code, thread, th, on) => link(code).doc(thread, th, on),
    keepDocLines: (code, thread, lines, how) => openedRun(code)?.keepDocLines(thread, lines, how),
    findDoc: (code, thread) => findDoc(link(code), code, thread),
    docVersions: async (code, th) => (await rare()).versionsOf(link(code), th),
    restoreDocVersion: async (code, ...a) => (await rare()).restoreOf(link(code), ...a),
    putDocImage: async (code, upload) => {
      if (!(await appCan("putImage"))) throw new Error(t("live.actions.update.for.media"))
      const stored = await link(code).putImage(upload)
      if (!stored.ref) throw new Error(t("live.actions.not.stored", { name: upload.name }))
      return { name: stored.name, mime: stored.mime, ref: stored.ref }
    },
    putDocFile: async (code, upload) => {
      if (!(await appCan("putFileData"))) throw new Error(t("live.actions.update.for.media"))
      return link(code).putFileData(upload.name, upload.mime, upload.data)
    },
    docImage: (code, img) => link(code).image(img),
    docFile: async (code, f) => ((await appCan("fileData")) ? link(code).fileData(f) : null),
    followThread: (code, root, on) => {
      const run = need(code)
      const reader = readerIn(run)
      markSeenIn(reader, { [followKey(root)]: followMark(seenIn(reader)[followKey(root)], run.messages.at(-1)?.seq ?? 0, on) })
      announce(t(on ? "live.actions.following" : "live.actions.not.following"))
    },
    react: (code, seq, emoji) =>
      attempt(t("live.actions.react.failed"), async () => {
        const run = need(code)
        const mine = run.state.reactions.get(seq)?.get(run.me)?.emoji === emoji
        await event(run, "reaction", { op: "react", seq, emoji: mine ? null : emoji })
      }),
    editMessage: (code, seq, text) => attempt(t("live.actions.not.edited"), async () => (await rare()).change(code, seq, text)),
    deleteMessage: (code, seq) => attempt(t("live.actions.not.deleted"), async () => (await rare()).change(code, seq, null)),
    answerPermission: (code, id, allow) => attempt(t("live.actions.not.answered"), () => answerOnce(code, id, async () => (await rare()).answerPermission(code, id, allow))),
    answerQuestion: async (code, id, text) =>
      (await tried(t("live.actions.not.answered"), () =>
        answerOnce(code, id, async () => {
          const run = need(code)
          const m = run.messages.find((x) => x.seq === Number(id))
          if (!m) throw new Error(t("live.actions.question.gone"))
          return sendAnswer(run, m, text, { ...answerAddress(m, (seq) => run.messages.find((x) => x.seq === seq)), kind: "msg", side: true, pick: true })
        })
      )) ?? false,
    overrule: (code, id, text) =>
      attempt(t("live.actions.not.sent"), () =>
        overruleOnce(code, id, async () => {
          const run = need(code)
          const m = run.messages.find((x) => x.seq === Number(id))
          if (!m) throw new Error(t("live.actions.question.gone"))
          const handed = handedAskOf(m, (seq) => run.messages.find((x) => x.seq === seq))
          return sendAnswer(run, m, text, { to: handed ? [m.from, handed.from] : [m.from], kind: "msg" })
        })
      ),
    answerStep: (code, id, reply) => attempt(t("live.actions.not.answered"), () => answerOnce(code, id, async () => (await rare()).answerStep(code, id, reply))),
    answerJoin: (code, id, yes, choice) =>
      attempt(t(yes ? "live.actions.let.in.failed" : "live.actions.turn.away.failed"), () => answerOnce(code, id, async () => (await manage()).answerJoin(code, id, yes, choice))),
    endStep: (code, id, step, on) => decide(code, id, on, t("live.actions.step.not.ended"), async () => (await rare()).endStep(code, id, step, on)),
    approveTask: (code, id, approve, on, why) =>
      decide(code, id, on, t(approve ? "live.actions.not.approved" : "live.actions.not.sent.back"), async () => (await rare()).approveTask(code, id, approve, on, why)),
    addTask: (code, ask, title) =>
      attempt(t("live.actions.task.not.added"), async () => {
        const run = need(code)
        const clean = cutText(title.trim(), TASK_TITLE_MAX_LENGTH)
        if (!clean) throw new Error(t("live.run.task.needs.title"))
        const why = taskSpecRefusal(run.state, { re: ask })
        if (why) throw new Error(why)
        await run.send(`task: ${clean}`, { kind: "event", ev: { op: "task.add", title: clean }, re: [ask] })
      }),
    setSpecsOnly: (code, on) => attempt(t("live.actions.not.changed"), async () => (await manage()).setSpecsOnly(code, on)),
    finishTask: (code, id, on) => decide(code, id, on, t("live.actions.status.not.changed"), async () => (await rare()).finishTask(code, id, on)),
    reopenTask: (code, id) => attempt(t("live.actions.status.not.changed"), async () => (await rare()).reopenTask(code, id)),
    cancelTask: (code, id, why, on) => decide(code, id, on, t("live.actions.not.cancelled"), async () => (await rare()).cancelTask(code, id, why, on)),
    closeTask: (code, id, why, on) => decide(code, id, on, t("live.actions.not.closed"), async () => (await rare()).closeTask(code, id, why, on)),
    editTask: (code, id, change) => attempt(t("live.actions.not.saved"), async () => (await rare()).editTask(code, id, change)),
    deleteTask: (code, id, on) => decide(code, id, on, t("live.actions.not.deleted"), async () => (await rare()).deleteTask(code, id, on)),
    assignTask: (code, id, to, why) =>
      attempt(t("live.actions.not.assigned"), async () => {
        const run = need(code)
        const task = run.state.tasks.get(id)
        if (!task) throw new Error(t("live.run.no.task", { id: taskId(id) }))
        memberOf(run, to)
        await sends(run, assignTask(task, to, why.trim() || (task.owner ? `was ${task.owner}'s` : "nobody had it")))
      }),
    setReviewer: (code, id, reviewer) => attempt(t("live.actions.reviewer.not.changed"), async () => (await rare()).setReviewer(code, id, reviewer)),
    nameGoal: (code, ask, name) => attempt(t("live.actions.goal.not.named"), async () => (await rare()).nameGoal(code, ask, name)),
    newSpec: async (code, words, text) => (await rare()).newSpec(code, words, text),
    writeSpec: (code, read, text) => sentSpec(t("live.actions.spec.not.saved"), async () => (await rare()).saveSpec(code, read, text)),
    tickSpec: (code, spec, marks) => sentSpec(t("live.actions.spec.not.saved"), async () => (await rare()).tickSpec(code, spec, marks)),
    approveSpec: (code, read) => sentSpec(t("live.actions.not.approved"), async () => (await rare()).approveSpec(code, read)),
    judgeSpec: (code, read, verdict, note) =>
      sentSpec(t(verdict === "accepted" ? "live.actions.not.accepted" : verdict === "back" ? "live.actions.not.sent.back" : "live.actions.not.dropped"), async () =>
        (await rare()).judgeSpec(code, read, verdict, note)
      ),
    deleteSpec: (code, spec) => attempt(t("live.actions.not.deleted"), async () => (await rare()).deleteSpec(code, spec)),
    setRole: (code, name, role) => attempt(t("live.actions.role.not.changed"), async () => (await manage()).setRole(code, name, role)),
    removeMember: (code, name) => void manage().then((m) => m.removeMemberSaying(code, name)),
    setPersona: (code, name, id) => attempt(t("live.actions.personality.not.changed"), async () => (await manage()).setPersona(code, name, id)),
    setReadOnly: (code, name, on) => attempt(t("live.actions.not.changed"), async () => (await manage()).setReadOnly(code, name, on)),
    setStandby: (code, name, on) => attempt(t("live.actions.not.changed"), async () => (await manage()).setStandby(code, name, on)),
    handLead: (code, name) => attempt(t("live.actions.not.changed"), async () => (await manage()).handLead(code, name)),
    setWake: (code, name, on) => attempt(t("live.actions.not.changed"), () => setWake(need(code).roomId, name, on)),
    setAgentColor: (code, name, color) => attempt(t("live.actions.colour.not.changed"), async () => (await manage()).setAgentColor(code, name, color)),
    setNickname: (code, name, nickname) => attempt(t("live.actions.nickname.not.changed"), async () => (await manage()).setNickname(code, name, nickname)),
    setPowers: (code, name, powers) => attempt(t("live.actions.not.changed"), async () => (await manage()).setPowers(code, name, powers)),
    addRoom: async (code, typed, members) => (await manage()).addRoom(code, typed, members),
    setRoomMembers: async (code, id, members) =>
      (await tried(t("live.actions.room.members.not.changed"), async () => {
        await (await manage()).setRoomMembers(code, id, members)
        return true
      })) ?? false,
    setGithubWrite: (code, on) => attempt(t("live.actions.not.changed"), async () => (await manage()).setGithubWrite(code, on)),
    setBranchPrefix: (code, typed) => attempt(t("live.actions.branch.prefix.not.changed"), async () => (await manage()).setBranchPrefix(code, typed)),
    setQuiet: (code, typed) => attempt(t("live.actions.quiet.not.changed"), async () => (await manage()).setQuiet(code, typed)),
    setTapToAnswer: (code, on) => attempt(t("live.actions.not.changed"), async () => (await manage()).setTapToAnswer(code, on)),
    setMainLeadOnly: (code, on) => attempt(t("live.actions.not.changed"), async () => (await manage()).setMainLeadOnly(code, on)),
    askCheckpoints: (code, running) => attempt(t("live.actions.checkpoints.not.asked"), async () => (await manage()).askCheckpoints(code, running)),
    setCheckpointDaily: (code, daily) => attempt(t("live.actions.not.changed"), async () => (await manage()).setCheckpointDaily(code, daily)),
    setReviewReset: (code, on) => attempt(t("live.actions.not.changed"), async () => (await manage()).setReviewReset(code, on)),
    setResetWaived: (code, name, waived) => attempt(t("live.actions.not.changed"), async () => (await manage()).setResetWaived(code, name, waived)),
    setLanding: (code, then) => attempt(t("live.actions.landing.not.changed"), async () => (await manage()).setLanding(code, then)),
    renameRoom: (code, id, typed) => worked(t("live.actions.room.not.renamed"), async () => (await manage()).renameRoom(code, id, typed)),
    exportHistory: async (code, kind) => (await manage()).exportHistory(code, kind),
    startCoordinator: async (code, pick) => {
      const id = crypto.randomUUID()
      noteStart(code, id)
      return (await (await import("~/live/coordinator")).startCoordinator(code, pick, id))?.place ?? null
    },
    cancelCoordinator: async (code) => {
      cancelStarts(code)
      await (await import("~/live/coordinator")).cancelStart(code)
    },
    stopAgent: (code, handle) =>
      attempt(t("live.actions.agent.not.stopped"), async () => {
        const how = await (await import("~/live/coordinator")).stopAgent(code, handle)
        announce(t(how === "stopped" ? "live.actions.agent.stopped" : how === "stopping" ? "live.actions.agent.stopping" : "live.actions.agent.not.here", { name: handle }))
      }),
    spawnAgent: async (code, role, nick) => {
      try {
        const { startRole } = await import("~/live/coordinator")
        return (await startRole(code, role, nick)).handle
      } catch (err) {
        // The person sees why in the announcement; the row that was starting goes away.
        announce(t("live.run.failed", { what: t("v2.spawn.failed"), why: say(err) }), "error")
        return null
      }
    },
    switchAgent: (code, handle, harness) =>
      attempt(t("live.actions.agent.not.switched"), async () => {
        const done = await (await import("~/live/coordinator")).switchAgent(code, handle, harness)
        announce(t(done.started ? "live.actions.agent.switched" : "live.actions.agent.switching", { name: handle, harness: harnessName(done.harness) }))
      }),
    agentsDoing: async (code) => {
      const b = bridge()
      return b && typeof b.agentsDoing === "function" ? b.agentsDoing(need(code).roomId, [...new Set(need(code).roster.flatMap((m) => (m.active && m.from ? [m.from.pk] : [])))]) : null
    },
    agentSession: async (code, ask) => {
      const b = bridge()
      const on = need(code).roster.find((m) => m.active && m.name === ask.agent)?.from?.pk
      return b && typeof b.agentSession === "function" ? b.agentSession({ ...ask, room: need(code).roomId, ...(on ? { on } : {}) }) : null
    },
    setFact: (code, key, value) =>
      worked(t("live.actions.not.changed"), async () => {
        await event(need(code), `noted ${key}`, { op: "fact.set", key, value })
      }),
    clearFact: (code, key) =>
      worked(t("live.actions.note.not.cleared"), async () => {
        await event(need(code), `cleared ${key}`, { op: "fact.del", key })
        announce(t("live.actions.cleared", { key }))
      }),
    renameChannel: (code, title) =>
      attempt(t("live.actions.not.renamed"), async () => {
        const name = title.trim().slice(0, 80)
        if (!name) throw new Error(t("live.actions.channel.needs.name"))
        await link(code).setTitle(name)
        if (loadMember(code)) await renameChannel(code, name)
      }),
    setGoal: (code, goal) => worked(t("live.actions.goal.not.set"), async () => (await manage()).setGoal(code, goal)),
    setHold: (code, on, note) => attempt(t(on ? "live.actions.not.paused" : "live.actions.not.resumed"), async () => (await manage()).setHold(code, on, note)),
    askCompact: (code) => attempt(t("live.actions.not.asked"), async () => (await rare()).askCompact(code)),
    approveCompact: async (code, proposal) => (await rare()).approveCompact(code, proposal),
    myUsage,
    myRepos: async () => {
      const b = bridge()
      return b ? (await b.githubRepos()).map((r) => r.fullName) : []
    },
    addRepo: (code, repo) => attempt(t("live.actions.repo.not.added"), async () => (await manage()).addRepo(code, repo)),
    removeRepo: (code, repo) => attempt(t("live.actions.repo.not.removed"), async () => (await manage()).removeRepo(code, repo)),
    joinCommand: async (code, as) => (await manage()).joinCommand(code, as),
    inviteLink: async (code) => {
      if (!loadMember(code)) throw new Error(t("live.run.not.in.channel"))
      return `${relayUrl()}/#${code}`
    },
    leaveChannel: (code) =>
      ended(code, t("live.actions.leave.failed"), async () => {
        if (loadPending(code) && !loadMember(code)) {
          closeOpened(code)
          return forgetPending(code)
        }
        await (await manage()).leave(link(code))
        await dropped(code)
      }),
    closeChannel: (code) =>
      ended(code, t("live.actions.delete.failed"), async () => {
        await owner(code).ch.close()
        await dropped(code)
      }),
    setAside: async (code) => {
      const done = await tried(t("live.actions.aside.failed"), () => setAside(code))
      if (!done) return done === null ? "failed" : "there"
      closeOpened(code)
      clearGone(code)
      forgetPlans(code)
      return "aside"
    },
    bringBack: async (code) => (await tried(t("live.actions.back.failed"), () => bringBack(code).then(() => true))) ?? false,
    deleteUnmade: async (code) => (await tried(t("live.actions.delete.failed"), () => deleteUnmade(code).then(() => true))) ?? false,
    finishCreating: async (code) => {
      await tried(t("live.actions.finish.failed"), finishCreating)
      return code !== undefined && !!loadMember(code)
    },
    newChannel: async (title) => (await joining()).newChannel(title),
    inviteInfo: async (typed) => (await joining()).lookUpInvite(typed),
    joinChannel: async (typed, name) => (await joining()).joinChannel(typed, name),
    setName: async (name) => {
      try {
        if (secrets().person) throw new Error(t("live.actions.name.stays"))
        await createPerson(name.trim())
        return true
      } catch (err) {
        announce(t("live.run.failed", { what: t("live.actions.name.not.saved"), why: say(err) }), "error")
        return false
      }
    },
    setPrefs,
    setMute: (code, room, on) => void rare().then((r) => r.setMute(code, room, on)),
    searchOlder: (code, query, before) => import("~/live/older").then((o) => o.searchOlder(code, query, before)),
    olderAround: (code, seq) => import("~/live/older").then((o) => o.olderAround(code, seq)),
    fetchOlder: (code, got) => import("~/live/older").then((o) => o.fetchOlder(code, got)),
    earlier: (code) => (openedRun(code)?.older.more() ?? Promise.resolve(false)).catch(() => false),
    earlierTo: (code, seq) => (openedRun(code)?.older.to(seq) ?? Promise.resolve(false)).catch(() => false),
    holdEarlier: (code, key, seq) => openedRun(code)?.older.keep(key, seq),
    forgetComputer: (id) => void manage().then((m) => m.forgetComputer(id)),
    linkGithub: () => attempt(t("live.actions.github.not.linked"), async () => (await account()).linkGithub()),
    signInWithGithub: () => attempt(t("live.actions.github.not.signed.in"), async () => (await account()).linkGithub()),
    cancelGithubSignIn: () => attempt(t("live.actions.github.not.signed.in"), async () => (await account()).dropGithubCode()),
    retrySignInCheck: askGateNow,
    unlinkGithub: () => attempt(t("live.actions.github.not.unlinked"), async () => (await account()).unlinkGithub()),
    windowControl: (action) =>
      void bridge()
        ?.windowControl(action)
        .catch(() => {}),
    checkUpdate: async () => (await rare()).checkUpdate(),
    setRelay: async (url) => (await account()).setRelay(url),
    installUpdate: () => attempt(t("live.actions.update.failed"), async () => (await account()).installUpdate()),
    applyUi: () => attempt(t("live.actions.new.look.failed"), async () => (await account()).applyUi()),
    dismissMoved: () => attempt(t("live.actions.note.away.failed"), async () => (await account()).dismissMoved()),
    signOut: () => attempt(t("live.actions.sign.out.failed"), async () => (await account()).signOut()),
    setNewMembers: (code, can) =>
      attempt(t("live.actions.not.changed"), async () => {
        const m = loadMember(code)
        if (!m) throw new Error(t("live.run.not.in.channel"))
        setNewMemberScopes(m.access.roomId, can)
      }),
    setNewPowers: (code, powers) =>
      attempt(t("live.actions.not.changed"), async () => {
        const m = loadMember(code)
        if (!m) throw new Error(t("live.run.not.in.channel"))
        setNewMemberPowers(m.access.roomId, powers)
      }),
    enrollAnswer: (id) => attempt(t("live.actions.device.answer.failed"), async () => (await account()).enrollAnswer(id)),
    enrollConfirm: async (id, digits) => (await account()).enrollConfirm(id, digits),
    enrollDeny: (id) => attempt(t("live.actions.device.deny.failed"), async () => (await account()).enrollDeny(id)),
    forgetDevice: (ids, keep) => attempt(t("live.actions.device.forget.failed"), async () => (await account()).forgetDevice(ids, keep)),
    renewDevice: (...ids) => attempt(t("live.actions.device.renew.failed"), async () => (await account()).renewDevice(...ids)),
    startOver: () => attempt(t("live.actions.start.over.failed"), async () => (await account()).startOver()),
    cancelStartOver: (id) => attempt(t("live.actions.start.cancel.failed"), async () => (await account()).cancelStartOver(id)),
    enrollBegin: async () => {
      const started = await tried(t("live.actions.enroll.failed"), async () => {
        const a = await account()
        await a.enrollBegin(
          async () => (await auth()).tokenForCreate(),
          (d) => attempt(t("live.actions.join.channels.failed"), async () => (await joining()).joinGranted(d))
        )
        return true
      })
      return started === true
    },
    enrollKeep: () => attempt(t("live.actions.enroll.keep.failed"), async () => (await account()).enrollKeep()),
    enrollCancel: () => attempt(t("live.actions.enroll.cancel.failed"), async () => (await account()).enrollCancel()),
    saveTheme,
    deleteTheme,
    savePersonalities: (list) => attempt(t("live.actions.not.saved"), () => savePersonalities(list)),
    deletePersonality: (id) => attempt(t("live.actions.not.saved"), () => deletePersonality(id)),
    setHooks,
    checkComputer,
    oldPrivate,
    deleteOldPrivate,
    bringAgentsBack,
    backChoices,
    bringPickedBack,
    setLauncher: setSeatLauncher,
    computerSettings,
    remoteHere,
    placesOn,
    foldersOn,
    launchedFrom: async (ids) => (await account()).launchedFrom(ids),
    setContextLine: (on) => attempt(t("live.actions.change.failed"), () => setContextLine(on)),
  }
}
