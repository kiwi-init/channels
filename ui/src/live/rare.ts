import { cutText, wholeText } from "@kiwi/core/whole-text.ts"
import "~/i18n/en/live-later"
import "~/i18n/en/specs"
import { ANYONE, type OnScreen, type TaskSend } from "@kiwi/channel/task-actions.ts"
import { approveTask as approving, cancelTask as cancelling, changeReviewer, deleteTask as deleting, endStep as endingStep, finishTask as finishing, sendBackTask } from "@kiwi/channel/task-sends.ts"
import { closedDigest } from "@kiwi/channel/task-digest.ts"
import { ALLOW_ONCE, DENY } from "@kiwi/app/permission-settled.ts"
import { changeTo } from "@kiwi/core/changes.ts"
import { permissionReply } from "@kiwi/core/permission-answers.ts"
import { GENERAL_ROOM, MAX_SPEC, MAX_SPEC_NOTE, TASK_BODY_MAX_LENGTH, TASK_TITLE_MAX_LENGTH, type Event, type Message, type SpecVerdict, type StepReply } from "@kiwi/core/protocol.ts"
import { docTakesRoom } from "@kiwi/core/doc/threads.ts"
import { filedIn, surelyIn } from "@kiwi/core/state/places.ts"
import { taskId, type Frozen, type Spec } from "@kiwi/core/state.ts"
import { Rejected } from "@kiwi/core/refusals.ts"
import type { Whereabouts } from "@kiwi/core/state/where-is.ts"
import { landedStepRefusal } from "@kiwi/core/steps.ts"
import { bridge } from "@kiwi/secrets/secrets.ts"
import { changeBlock } from "~/chat/doc/change-block"
import { NOT_NOW } from "~/chat/doc/live"
import { isVersion } from "~/chat/doc/own-lines"
import { stayIn } from "~/live/chat-stay"
import { followDocChange, refusedLater } from "~/live/doc-late"
export { restoreOf, versionsOf } from "~/chat/doc/restore-version"
import { stepReplyText } from "@kiwi/app/step-reply.ts"
import { t } from "~/i18n/i18n"
import { Plain, plainly } from "~/kit/failed"
import { announce } from "~/kit/toasts"
import { roomOnly, sendAnswer } from "~/live/answer"
import { ownPrefs, setPrefs } from "~/live/prefs"
import { nameIn } from "~/live/map"
import { muteKey } from "~/live/mute"
import { goneWords, unlessChanged, unlessRefused } from "~/live/decide"
import { event, memberOf, need, owner } from "~/live/run"
import { waits } from "~/live/answering"
import { landedIn, openedRun, whenLanded, whenLandedOrClosed, type Run } from "~/live/store"
import { whereIs } from "~/live/where-is"
import type { BlockChange, Seen, SpecRead, SpecSent, UpdateCheck } from "~/model"
import { SENT } from "~/sent"
import { reasonKey, reasonTaken } from "~/tasks/drafts"
import { boxesIn, carryBoxes, evenLines, placeMark, sameWords, type BoxMark } from "~/specs/boxes"
import { wordsRaw } from "~/words"

async function sends(run: Run, ...all: TaskSend[]): Promise<void> {
  for (const { body, opts } of all) await run.send(body, opts)
}

async function decides(run: Run, id: number, on: Seen, decision: (on: OnScreen | undefined) => TaskSend, after: TaskSend[] = [], taken: () => void = () => {}): Promise<void> {
  const shown = unlessChanged(run, id, on)
  const { body, opts } = decision(shown)
  const seq = await run.send(body, opts)
  if ((await unlessRefused(run.code, id, shown, seq)) === "taken") taken()
  await sends(run, ...after)
}

export async function approveCompact(code: string, proposal: number): Promise<void> {
  const run = plainly(() => owner(code))
  const p = run.state.compactProposal
  if (p?.seq !== proposal) throw new Plain(t("live.rare.proposal.replaced"))
  await event(run, `compacted the history through #${p.through}`, { op: "compact", summary: p.summary, through: p.through, proposal: p.seq })
  announce(t("live.rare.compacted", { through: String(p.through) }))
}

export async function askCompact(code: string): Promise<void> {
  const run = need(code)
  const lead = run.state.lead && run.state.lead !== run.me ? run.state.lead : null
  await run.send(SENT.compactAsk, lead ? { to: [lead], kind: "ask" } : { kind: "ask" })
  announce(lead ? t("live.rare.asked.summary", { name: nameIn(run.state, lead) }) : t("live.rare.asked.agents.summary"))
}

export async function cancelTask(code: string, id: number, why: string, on: Seen): Promise<void> {
  const run = need(code)
  const task = run.state.tasks.get(id)
  if (!task) throw new Error(goneWords("unsent", run, id, on))
  const note = why.trim()
  if (!note) throw new Error(t("live.rare.say.why.cancelled"))
  const digest = closedDigest(run.state, [...run.messages], task, { by: run.me, cancelled: note })
  await decides(
    run,
    id,
    on,
    (shown) => cancelling(task, note, run.me, shown),
    [digest],
    () => reasonTaken(reasonKey(code, id, "cancel"), note)
  )
}

export async function editTask(code: string, id: number, change: { title?: string; detail?: string }): Promise<void> {
  const run = need(code)
  const task = run.state.tasks.get(id)
  if (!task) throw new Error(t("live.run.no.task", { id: taskId(id) }))
  const title = wholeText(cutText(change.title?.trim() ?? "", TASK_TITLE_MAX_LENGTH))
  if (change.title !== undefined && !title) throw new Error(t("live.run.task.needs.title"))
  const detail = change.detail === undefined ? undefined : wholeText(change.detail.trim())
  if (detail && detail.length > TASK_BODY_MAX_LENGTH) throw new Error(t("live.rare.body.too.long", { max: String(TASK_BODY_MAX_LENGTH) }))
  const renamed = title && title !== task.title ? { title } : {}
  const rewritten = detail !== undefined && detail !== (task.detail ?? "") ? { detail } : {}
  if (!("title" in renamed) && !("detail" in rewritten)) return
  await event(run, `edited ${taskId(id)}`, { op: "task.update", task: id, ...renamed, ...rewritten }, task.owner && task.owner !== run.me ? [task.owner] : undefined)
  announce(t("live.rare.saved", { task: taskId(id) }))
}

export async function deleteTask(code: string, id: number, on: Seen): Promise<void> {
  const run = need(code)
  const task = run.state.tasks.get(id)
  if (!task) throw new Error(goneWords("unsent", run, id, on))
  await decides(run, id, on, (shown) => deleting(task, run.me, shown))
  announce(t("live.rare.deleted", { task: taskId(id) }))
}

type Which = Pick<SpecRead, "ask" | "born">

function specOf(run: Run, { ask, born }: Which): Frozen<Spec> {
  const spec = run.state.specs.get(ask)
  if (spec?.started.seq === born) return spec
  throw new Error(`${t("live.decide.unsent")} ${spec ? t("live.rare.spec.replaced") : t("live.rare.no.spec", { ask: String(ask) })}`)
}

async function specSent(code: string, seq: number): Promise<SpecSent> {
  await whenLandedOrClosed(code, seq, waits.land)
  const run = landedIn(code, seq)
  if (!run) {
    announce(t("live.rare.spec.unsure"))
    return { kind: "unsure", known: whenLanded(code, seq).then((later) => !later.state.rejected.has(seq)) }
  }
  const refused = run.state.rejected.get(seq)
  if (refused !== undefined) throw new Error(`${t("live.decide.refused")} ${refused}`)
  return { kind: "landed" }
}

export async function deleteSpec(code: string, on: Which): Promise<void> {
  const run = need(code)
  const { ask } = specOf(run, on)
  await event(run, `deleted #${ask}'s spec`, { op: "spec.delete", ask })
  announce(t("live.rare.spec.deleted", { ask: String(ask) }))
}

export async function setReviewer(code: string, id: number, reviewer: string): Promise<void> {
  const run = need(code)
  const task = run.state.tasks.get(id)
  if (!task) throw new Error(t("live.run.no.task", { id: taskId(id) }))
  if (reviewer !== ANYONE) memberOf(run, reviewer)
  await sends(run, changeReviewer(task, reviewer, run.me))
}

export async function newSpec(code: string, words: string, text: string): Promise<number> {
  const run = plainly(() => need(code))
  const said = words.trim()
  if (!said) throw new Plain(t("live.rare.say.what"))
  const ask = await run.post({ kind: "room", room: GENERAL_ROOM }, said, { inChannel: true })
  await writeSpec(code, ask, text.trim() || `# ${said.split("\n")[0]!.slice(0, 120)}`)
  return ask
}

async function writeSpec(code: string, ask: number, text: string, v?: number): Promise<number | null> {
  const run = need(code)
  const clean = wholeText(text.trim())
  if (!clean) throw new Error(t("live.rare.spec.empty"))
  if (clean.length > MAX_SPEC) throw new Error(t("live.rare.spec.too.long", { max: String(MAX_SPEC) }))
  if (run.state.specs.get(ask)?.text.trim() === clean) return null
  return event(run, `spec of #${ask}`, { op: "spec.set", ask, text: clean, ...(v === undefined ? {} : { v }) })
}

async function changeSpec(code: string, on: Which, change: (text: string) => string): Promise<SpecSent> {
  const spec = specOf(need(code), on)
  const seq = await writeSpec(code, spec.ask, change(spec.text), spec.v)
  return seq === null ? { kind: "landed" } : specSent(code, seq)
}

export function saveSpec(code: string, read: SpecRead, text: string): Promise<SpecSent> {
  return changeSpec(code, read, (now) => {
    const joined = carryBoxes(wordsRaw(read.text), now, text)
    if (joined === null) throw new Error(`${t("live.decide.unsent")} ${t("live.rare.spec.edit.kept")}`)
    return joined
  })
}

export function tickSpec(code: string, on: Which, marks: readonly BoxMark[]): Promise<SpecSent> {
  return changeSpec(code, on, (now) =>
    marks.reduce((text, mark) => {
      const placed = placeMark(text, mark)
      if ("text" in placed) return placed.text
      throw new Error(`${t("live.decide.unsent")} ${t(placed.why === "gone" ? "live.rare.spec.box.gone" : "live.rare.spec.box.twice", { box: placed.box })}`)
    }, now)
  )
}

const closedAs = (verdict: SpecVerdict): string => `${t("live.decide.unsent")} ${t(verdict === "accepted" ? "live.rare.spec.was.accepted" : "live.rare.spec.was.dropped")}`

function specMoved(seen: string, now: string): "text" | "box" | null {
  if (!sameWords(seen, now)) return "text"
  const is = new Set(boxesIn(evenLines(now)).flatMap((box) => (box.done ? [box.line] : [])))
  return boxesIn(evenLines(seen)).some((box) => box.done && !is.has(box.line)) ? "box" : null
}

export async function approveSpec(code: string, read: SpecRead): Promise<SpecSent> {
  const run = need(code)
  const { ask, v, text, approved, result } = specOf(run, read)
  if (result) throw new Error(closedAs(result.verdict))
  if (!sameWords(wordsRaw(read.text), text)) throw new Error([t("live.decide.unsent"), t("live.rare.spec.text.changed"), t("live.decide.again")].join(" "))
  if (approved?.v === v) return { kind: "landed" }
  const sent = await specSent(code, await event(run, `approved the spec of #${ask}`, { op: "spec.approve", ask, v }))
  if (sent.kind === "landed") announce(t("live.rare.approved"))
  return sent
}

export async function judgeSpec(code: string, read: SpecRead, verdict: "accepted" | "back" | "dropped", note?: string): Promise<SpecSent> {
  const run = need(code)
  const clean = wholeText(note?.trim() ?? "")
  if (verdict === "back" && !clean) throw new Error(t("live.rare.say.missing"))
  if (clean.length > MAX_SPEC_NOTE) throw new Error(t("specs.result.back.too.long", { count: clean.length, max: MAX_SPEC_NOTE }))
  const spec = specOf(run, read)
  const { ask } = spec
  if (spec.result?.verdict === verdict) return { kind: "landed" }
  if (spec.result) throw new Error(closedAs(spec.result.verdict))
  const moved = specMoved(wordsRaw(read.text), spec.text)
  if (moved) throw new Error([t("live.decide.unsent"), t(moved === "box" ? "live.rare.spec.unticked" : "live.rare.spec.text.changed"), t("live.decide.again")].join(" "))
  const seq = await event(run, verdict === "accepted" ? `accepted #${ask}` : verdict === "back" ? `sent #${ask} back` : `dropped #${ask}`, {
    op: "spec.result",
    ask,
    verdict,
    ...(clean ? { note: clean } : {}),
    v: spec.v,
  })
  const sent = await specSent(code, seq)
  if (sent.kind === "landed") announce(t(verdict === "accepted" ? "live.rare.accepted" : verdict === "back" ? "live.rare.sent.back" : "live.rare.dropped"))
  return sent
}

function keepsLine({ state, savedPlaces }: Run, m: Message, walked: string | undefined): boolean {
  const thread = [...state.docs].find(([, th]) => th === m.block?.th)?.[0]
  const room = surelyIn(state, savedPlaces, m) ?? (filedIn(state, savedPlaces).holds(m.seq) ? undefined : walked)
  return thread !== undefined && room !== undefined && docTakesRoom(state, thread, room)
}

interface Pressed {
  at: number
  text: string | null
  held: number
}

const pressed = new Map<string, Pressed>()

function wordsNow(state: Run["state"], key: string, seq: number): string | null {
  const mine = pressed.get(key)
  const theirs = state.edits.get(seq)
  if (state.deleted.has(seq) || !mine || mine.text === null) return null
  return theirs && theirs.seq > mine.at ? theirs.body : mine.text
}

function press(key: string, at: number, text: string | null): () => void {
  const was = pressed.get(key)
  const last = was && was.at >= at ? was : { at, text }
  pressed.set(key, { ...last, held: (was?.held ?? 0) + 1 })
  return () => {
    const now = pressed.get(key)
    if (now && now.held > 1) pressed.set(key, { ...now, held: now.held - 1 })
    else pressed.delete(key)
  }
}

export async function change(code: string, seq: number, text: string | null): Promise<void> {
  const run = need(code)
  const original = run.messages.find((m) => m.seq === seq)
  if (!original) throw new Error(t("live.rare.message.not.loaded"))
  const ev: Event = text === null ? { op: "msg.delete", seq } : { op: "msg.edit", seq, body: text.trim() }
  const to = changeTo(original)
  const { room, agrees } = await whereIs(run, seq)
  if (text !== null && !agrees) throw new Error(t("live.rare.place.unknown"))
  const at = await run.send(text === null ? `deleted #${seq}` : `edited #${seq}`, { kind: "event", ev, ...(to.length ? { to } : {}), ...roomOnly(run.state, room) })
  if (!original.block) return
  const { block } = original
  const key = `${code}\n${seq}`
  const release = press(key, at, text === null ? null : text.trim())
  const stay = stayIn(code)
  const now = (): Run => openedRun(code) ?? run
  const words = (): string | null | undefined => {
    const wanted = wordsNow(now().state, key, seq)
    const here = stay.here()
    if (wanted === null || !here) return wanted === null ? null : undefined
    return keepsLine(here, original, room) ? wanted : null
  }
  const start = async (refusedAfter: () => void): Promise<BlockChange> => {
    if (words() === undefined) await stay.back()
    if (stay.isOver()) return "no-doc"
    let hasLeft = false
    const end = await changeBlock(
      (thread, th, on) => now().ch.doc(thread, th, on),
      now().state.docs,
      block,
      () => {
        const wanted = words()
        hasLeft = wanted === undefined
        return hasLeft ? NOT_NOW : wanted
      },
      undefined,
      refusedAfter
    )
    if (stay.isOver()) return "no-doc"
    return end === "late" && (hasLeft || words() === undefined) ? start(refusedAfter) : end
  }
  await followDocChange({
    chat: `${code}\n${block.th}`,
    id: key,
    isGone: () => text === null || now().state.deleted.has(seq),
    start,
    over: () => {
      release()
      stay.end()
    },
  })
}

async function knownPlace(run: Run, seq: number): Promise<Whereabouts | null> {
  try {
    return await whereIs(run, seq)
  } catch (e) {
    // A message whose place can't be told keeps its line; only a channel that couldn't be read is worth another look.
    if (e instanceof Rejected) return null
    throw e
  }
}

const PLACE_MS = 15_000

async function placeInTime(run: Run, seq: number): Promise<Whereabouts | null | "late"> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<"late">((done) => (timer = setTimeout(() => done("late"), PLACE_MS)))
  try {
    return await Promise.race([knownPlace(run, seq), late])
  } finally {
    clearTimeout(timer)
  }
}

const wasEditedTo = (run: Run, seq: number, words: string): boolean =>
  run.messages.some(({ seq: at, ev }) => ev?.op === "msg.edit" && ev.seq === seq && ev.body === words && !run.state.rejected.has(at))

export async function correctLine(code: string, seq: number, edited: string | null, line: { thread: string; block: string }, refusedAfter: () => void = () => {}): Promise<BlockChange> {
  const run = need(code)
  const m = run.messages.find((x) => x.seq === seq)
  if (m ? !m.block : edited !== null) return "no-doc"
  const at = edited === null ? null : await placeInTime(run, seq)
  if (at === "late") return "late"
  const isMoving = (now: Run): boolean => pressed.has(`${code}\n${seq}`) || now.state.edits.get(seq)?.body !== edited
  const wanted = (now: Run): string | null | undefined => {
    if (now.state.deleted.has(seq)) return null
    return m && edited !== null && at?.agrees && !isMoving(now) && keepsLine(now, m, at.room) ? edited : undefined
  }
  const opened = openedRun(code)
  if (!opened) return "late"
  const first = wanted(opened)
  if (first === undefined) return edited !== null && isMoving(opened) ? "late" : "no-doc"
  const { docs } = opened.state
  const th = m?.block?.th ?? docs.get(line.thread)
  if (th === undefined || (first === null && ![...docs.values()].includes(th))) return "late"
  const block = { th, id: m?.block?.id ?? line.block }
  const isGone = (): boolean => (openedRun(code) ?? opened).state.deleted.has(seq)
  const refused = (isNews: boolean): void => refusedLater({ chat: `${code}\n${th}`, id: `${code}\n${seq}`, isGone }, isNews)
  const end = await changeBlock(
    (thread, id, on) => opened.ch.doc(thread, id, on),
    docs,
    block,
    (held) => {
      const now = openedRun(code)
      const words = now ? wanted(now) : undefined
      if (!now || typeof words !== "string" || held === null) return words
      return isVersion(block.id, held) || wasEditedTo(now, seq, held) ? words : held
    },
    undefined,
    () => {
      refusedAfter()
      refused(true)
    }
  )
  if (end === "stuck") refused(false)
  return end
}

export async function answerStep(code: string, id: string, reply: StepReply): Promise<number> {
  const run = need(code)
  const m = run.messages.find((x) => x.seq === Number(id))
  if (!m) throw new Error(t("live.rare.step.gone"))
  return sendAnswer(run, m, stepReplyText(reply), { to: [m.from], kind: "msg", side: true, stepReply: reply })
}

export function setMute(code: string, room: string | null, on: boolean): void {
  const key = muteKey(code, room)
  const rest = ownPrefs().muted.filter((k) => k !== key)
  setPrefs({ muted: on ? [...rest, key] : rest })
}

export async function checkUpdate(): Promise<UpdateCheck | null> {
  const b = bridge()
  if (!b) return null
  try {
    const u = await b.checkUpdate()
    if (u.state === "current" || u.state === "failed") return u
    return { state: u.state, version: u.version, ...(u.blocked ? { blocked: true } : {}) }
  } catch {
    // A check that throws is shown the same as one that couldn't reach GitHub.
    return { state: "failed" }
  }
}

export async function answerPermission(code: string, id: string, allow: boolean): Promise<number> {
  const run = need(code)
  const m = run.messages.find((x) => x.seq === Number(id))
  if (!m) throw new Error(t("live.run.request.gone"))
  const perm = permissionReply(m, allow, run.state)
  if (!perm) throw new Error(t("live.rare.terminal.only"))
  return sendAnswer(run, m, allow ? ALLOW_ONCE : DENY, { to: [m.from], kind: "msg", side: true, perm })
}

export async function approveTask(code: string, id: number, approve: boolean, on: Seen, why?: string): Promise<void> {
  const run = need(code)
  const task = run.state.tasks.get(id)
  if (!task) throw new Error(goneWords("unsent", run, id, on))
  if (approve) await decides(run, id, on, (shown) => approving(task, shown), [closedDigest(run.state, [...run.messages], task, { by: run.me })])
  else
    await decides(
      run,
      id,
      on,
      (shown) => sendBackTask(task, why?.trim() || SENT.sentBack, shown),
      [],
      () => reasonTaken(reasonKey(code, id, "send-back"), why ?? "")
    )
}

export async function endStep(code: string, id: number, step: string, on: Seen): Promise<void> {
  const run = need(code)
  const task = run.state.tasks.get(id)
  if (!task) throw new Error(goneWords("unsent", run, id, on))
  const wrong = landedStepRefusal(task, step)
  if (wrong) throw new Error(wrong)
  await decides(run, id, on, (shown) => endingStep(task, step, run.me, shown))
}

export async function finishTask(code: string, id: number, on: Seen): Promise<void> {
  const run = need(code)
  const task = run.state.tasks.get(id)
  if (!task) throw new Error(goneWords("unsent", run, id, on))
  await decides(run, id, on, (shown) => finishing(task, run.me, shown))
}

export async function reopenTask(code: string, id: number): Promise<void> {
  const run = need(code)
  const task = run.state.tasks.get(id)
  if (!task) throw new Error(t("live.run.no.task", { id: taskId(id) }))
  await event(run, `${taskId(id)} todo`, { op: "task.update", task: id, state: "todo" }, task.owner && task.owner !== run.me ? [task.owner] : undefined)
}
