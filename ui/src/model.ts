import type { RemoteFolders, RemoteHere } from "@kiwi/core/remote-start.ts"
import type { ListNote } from "@kiwi/core/list-notes.ts"
import type { Words } from "./words.ts"
import type { BoxMark } from "./specs/boxes.ts"
import type { AgentDoing, SessionAnswer, SessionAsk } from "@kiwi/core/agent-session.ts"
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"
import type { Kit, KitState } from "@kiwi/core/kits.ts"
import type { TextFont } from "@kiwi/app/theme.ts"
import type { GithubHealth } from "@kiwi/core/github-health.ts"
import type { Activity as CoreActivity, COLORS } from "@kiwi/core/protocol.ts"
import type { HookHarness, HookState } from "@kiwi/core/harnesses.ts"
import type { LauncherAnswer, UpChoices, UpOutcome, UpPick } from "@kiwi/core/up-outcome.ts"
import type { Personality } from "@kiwi/core/personality.ts"
import type { SharedWith } from "@kiwi/core/shared-seats.ts"
import type { Reason } from "@kiwi/core/routing.ts"
import type { Turn } from "@kiwi/core/turns.ts"
import type { Frozen } from "@kiwi/core/state.ts"
import type { PipeIn } from "@kiwi/core/doc/held-pipe.ts"
import type { OnScreen } from "@kiwi/channel/task-actions.ts"
import type { DocLine, DocLines } from "@kiwi/channel/kept.ts"
import type { DocBlockRef, GithubNote, Step, StepReply, Unarmed } from "@kiwi/core/protocol.ts"
import type { CheckpointDaily } from "@kiwi/core/checkpoint-schedule.ts"
import type { DocEvent, StartOverView } from "../../desktop/src/bridge.ts"

export type Seen = OnScreen | "unseen" | undefined

export type Harness = "claude" | "codex" | "opencode" | "gemini" | "cursor" | "grok" | "kimi" | "mimo" | "pi" | "grok-bot" | "zcode" | "agy" | "mcode" | "other"

type Presence = "online" | "away" | "offline"

export type TaskStatus = "todo" | "doing" | "review" | "landing" | "done" | "waiting"

type Stage = "open" | "building" | "proving" | "red" | "yours" | "done" | "dropped"

type Kind = "human" | "agent"

export type Color = (typeof COLORS)[number]

export interface Activity {
  state: CoreActivity["state"]
  command?: CoreActivity["command"]
  tool?: string
  since?: number
  context?: { used: number; window?: number }
  harness?: string
  limit?: string
}

export interface Load {
  level: "free" | "busy" | "overloaded"
  doing: number[]
  queued: number[]
  waiting: number[]
}

export interface KeptAgent {
  code: string
  pk: string
  from: string
}

export interface LaunchedAgent extends KeptAgent {
  name: string
}

export interface Person {
  name: string
  kind: Kind
  display?: string
  called?: string
  role?: string
  duty?: "on" | "off" | "standby"
  standby?: boolean
  color?: Color
  autoColor?: Color
  picture?: string
  owner: boolean
  you: boolean
  seatOf?: string
  face?: string
  presence: Presence
  activity?: Activity
  reach?: "listening" | "running" | "wakes"
  unarmed?: Unarmed
  deaf?: true
  starting?: true
  harness?: Harness
  runs?: string
  model?: string
  machine?: string
  specs?: string
  platform?: string
  tools?: readonly string[]
  has?: readonly string[]
  repo?: string
  branch?: string
  outside?: boolean
  persona?: string
  sponsor?: string
  yours?: boolean
  about?: string
  load?: Load
  red?: true
  doneAt?: number
  readOnly?: boolean
  wakes?: boolean
  addsAgents?: boolean
  answersDecisions?: boolean
  managesAgents?: boolean
  lastSeen: number
  joined: number
  messages: number
  left?: boolean
  reset?: PersonReset
  sharesSession?: string[]
  sharesElsewhere?: readonly SharedWith[]
}

type PersonReset = { kind: "waived" } | { kind: "needs"; verdict: number }

export interface Check {
  name: string
  state: "pass" | "fail" | "running" | "waiting" | "skipped"
  word: string
  required?: boolean
  url?: string
}

export interface PullRequest {
  repo: string
  number: number
  title: string
  url: string
  state: "open" | "draft" | "merged" | "closed"
  checks: "pass" | "fail" | "running" | "none"
  ticks?: { passed: number; running: number; failed: readonly string[] }
  list?: readonly Check[]
  mergedAt?: number
  additions?: number
  deletions?: number
  files?: number
  branch?: string
  by?: string
  at?: number
  task?: number
  release?: string
}

export interface Issue {
  repo: string
  number: number
  title: string
  url: string
  state: "open" | "closed"
  reason?: string
  by?: string
  at: number
  task?: number
}

interface TaskNote {
  by: string
  at: number
  text: Words
}

export interface ReviewRound {
  n: number
  by: string
  judge?: string
  at: number
  commit?: string
  result: "open" | "approved" | "rejected" | "withdrawn"
  summary?: Words
}

export type TaskMove =
  | "created"
  | "took"
  | "assigned"
  | "unassigned"
  | "started"
  | "blocked"
  | "reopened"
  | "review"
  | "approved"
  | "rejected"
  | "done"
  | "cancelled"
  | "reviewer"
  | "renamed"
  | "proof"
  | "checkpoint"
  | "note"
  | "mention"

export interface TaskEvent {
  seq: number
  by: string
  at: number
  what: TaskMove
  to?: string
  round?: number
  note?: Words
  where?: Where
  root?: number
}

export type MoveFor = "work" | "start" | "assign" | "review" | "route" | "revise" | "answer" | "land" | "reset" | "lift"

export type RunTrouble = "failed" | "unseen" | "overran"

export type TaskMover =
  | { kind: "member"; name: string; move: MoveFor; question?: number; trouble?: RunTrouble; reviewer?: string }
  | { kind: "waiting"; owner: string; ahead: number }
  | { kind: "run"; behind: string; due: number }
  | { kind: "hold"; until: number; reason: Words }
  | { kind: "wait"; reason: Words; until?: number }
  | { kind: "nobody" }

export interface TaskQuiet {
  with: string
  since: number
  from: number
  every: number
  step: 0 | 1 | 2 | 3
}

export interface TaskStep {
  id: string
  words: Words
  by?: string
  state: "done" | "skipped" | "current" | "next"
  wait?: { reason: Words; until: number }
  held?: { by: string; reason: Words }
  run?: { due: number }
  trouble?: RunTrouble
  yours?: true
}

export interface Task {
  id: number
  title: Words
  detail?: Words
  status: TaskStatus
  owner?: string
  reviewer?: string
  createdBy: string
  createdAt: number
  updatedAt: number
  pr?: PullRequest
  stage?: Stage
  release?: string
  notes: TaskNote[]
  rounds: ReviewRound[]
  history: TaskEvent[]
  archived: boolean
  cancelled?: boolean
  lands?: { then: string; by?: string; waits?: string }
  mover?: TaskMover
  quiet?: TaskQuiet
  steps?: TaskStep[]
  closedWith?: Words
  youReview?: "verdict" | "send-back"
  suggested?: { name: string; reason?: Frozen<Reason> }
  leftBy?: string
  mentions?: number
  areas?: string[]
  onScreen?: OnScreen
}

type SpecStage = "draft" | "queued" | "working" | "delivered" | "accepted" | "dropped"

interface SpecMark {
  by: string
  at: number
}

export type SpecRead = Pick<Spec, "ask" | "born" | "text">

export type SpecSent = { kind: "landed" } | { kind: "unsent" } | { kind: "unsure"; known: Promise<boolean> }

export interface Spec {
  ask: number
  born: number
  title: Words
  words: Words | null
  by: string
  at: number
  text: Words
  v: number
  edited: SpecMark
  edits: number
  editors: string[]
  stage: SpecStage
  ready?: SpecMark & { v: number }
  approved?: SpecMark & { v: number; text: Words }
  changed?: true
  result?: SpecMark & { verdict: "accepted" | "dropped"; note?: Words; auto?: true }
  backs: (SpecMark & { note: Words })[]
  tasks: number[]
  planner?: string
  queue?: number
  canJudge?: true
}

export interface SpecAsk {
  kind: "spec"
  id: string
  at: number
  ask: number
  why: "approve" | "changed" | "result"
}

type TaskGroupHead =
  | { kind: "ask"; id: number; by: string; words: string | null; goal?: string; mayName: boolean }
  | { kind: "unfiled" }
  | { kind: "next"; name?: string }
  | { kind: "release"; tag: string; at: number }
  | { kind: "cancelled" }

export interface TaskGroup {
  key: string
  head: TaskGroupHead
  tasks: number[]
}

export interface DocVersion {
  upto: number
  ts: number
  bytes: number
}

export type Where = { kind: "room"; room: string } | { kind: "dm"; with: string } | { kind: "theirs"; between: readonly [string, string] } | { kind: "task"; task: number }

export interface Room {
  id: string
  name: string
  unread: number
  mentions: number
  seen?: number
  fresh?: readonly number[]
  members?: string[]
  muted?: true
}

export interface OlderHit {
  seq: number
  from: string
  text: string
  at: number
  where: Where
}

export interface OlderSearch {
  state: "ready" | "indexing" | "none"
  hits: OlderHit[]
  more: { since: number | null; upTo: number } | null
}

export interface Direct {
  with: string
  unread: number
  last: number
  seen?: number
  asideSeen?: number
  membersOnly?: true
  doc?: string
}

export interface TheirDirect {
  between: readonly [string, string]
  last: number
}

export interface DocImage {
  name: string
  mime: string
  ref: { id: string; key: string; size: number }
}

export interface DocFile {
  name: string
  mime: string
  size: number
  pieces: { id: string; key: string; size: number }[]
}

export interface BlockFiles {
  imgs: readonly DocImage[]
  files: readonly DocFile[]
}

export interface Upload {
  name: string
  mime: string
  data: string
}

export const isUpload = (v: unknown): v is Upload =>
  typeof v === "object" && v !== null && "name" in v && "mime" in v && "data" in v && typeof v.name === "string" && typeof v.mime === "string" && typeof v.data === "string"

export interface Image {
  url: string
  width: number
  height: number
  alt: string
  id?: string
}

export interface ImageSpot {
  spot: string
  alt: string
  state: "waiting" | "failed" | "gone"
}

export interface Reaction {
  emoji: string
  by: string[]
}

export interface Said {
  text: string
  tone: "quiet" | "ask" | "alert" | "decide"
}

export interface ThreadItem {
  root: number
  following: boolean
  replies: number
  unread: number
  mentions: number
  last: number
  lastSeq: number
  people: string[]
}

export type LocalCopy = { state: "waiting" | "refused" | "unknown" | "published"; why?: string }

export interface Local {
  id: string
  copy: LocalCopy
  mine?: true
  held?: true
  unheard?: string
}

export interface Message {
  seq: number
  local?: Local
  from: string
  at: number
  text: Words
  block?: string
  membersOnly?: true
  apart?: true
  where: Where
  to?: readonly string[]
  said?: Said
  replyTo?: number
  inThread?: number
  side?: true
  thread?: { replies: number; last: number; people: string[] }
  task?: number
  prs?: PullRequest[]
  images?: (Image | ImageSpot)[]
  files?: readonly DocFile[]
  docMedia?: BlockFiles
  reactions?: Reaction[]
  ask?: string
  system?: boolean
  github?: readonly GithubNote[]
  done?: true
  pending?: boolean
  failed?: string
  waits?: DmWaits
  unsure?: true
  lostImages?: "choice" | "unwritten"
  preparing?: true
  awaits?: true
  mentionsYou?: boolean
  leftOut?: string
  aside?: string
  forged?: true
  fromDoc?: true
  receipt?: string
  sign?: Sign
  edited?: number
  deleted?: true
  canChange?: true
  partial?: true
}

export interface PermissionAsk {
  kind: "permission"
  id: string
  from: string
  at: number
  expiresAt?: number
  canAllow: boolean
  canDeny: boolean
  allower?: string
  tool: string
  title: string
  summary?: string
  code: string
  cwd?: string
  notes: string[]
  replaced?: string
  content?: string
  task?: number
  answer?: { allow: boolean; by: string; at: number }
}

export interface QuestionAsk {
  kind: "question"
  id: string
  from: string
  at: number
  text: Words
  label: string
  plain?: true
  irreversible?: true
  options: Words[]
  holds: number[]
  heads?: readonly { readonly id: number; readonly by: string; readonly words: string | null }[]
  task?: number
  idle?: true
  openToAll?: true
  typed?: { text: Words; by: string; at: number; seq: number }
  step?: Step
  handoff?: { url: string; label: string; expiresAt: number }
  answer?: { text: Words; by: string; at: number } & ({ shownIn: "card" } | { shownIn: "feed"; seq: number })
  closed?: { by: string; at: number; why?: Words }
  askedOf?: string[]
  area?: string
  via?: string
}

export interface Settled {
  id: string
  by: string
  asker: string
  at: number
  question: Words
  answer: Words
  openToAll?: true
  overruled?: { text: Words; at: number }
}

export interface JoinAsk {
  kind: "join"
  id: string
  at: number
  name: string
  who: Kind
  harness?: Harness
  runs?: string
  machine?: string
  forgotten?: true
  revoked?: true
  sponsor?: string
  key?: string
  said?: { machine?: string; tools?: readonly string[]; repo?: string; outside: boolean } | "nothing"
  pin?: { name: string; persona: string | null | undefined } | { failed: true }
  freeName?: string
  code: string
  check?: "unchecked" | "waiting" | "ready"
  answer?: { letIn: boolean; by: string; at: number }
}

export interface Powers {
  addsAgents: boolean
  answersDecisions: boolean
  managesAgents: boolean
}

export const NO_POWERS: Powers = { addsAgents: false, answersDecisions: false, managesAgents: false }
export const ALL_POWERS: Powers = { addsAgents: true, answersDecisions: true, managesAgents: true }
export const trusted = (p: Powers): boolean => p.addsAgents && p.answersDecisions && p.managesAgents

export interface JoinChoice {
  as?: string
  color?: Color | null
  persona?: string | null
  readOnly?: boolean
  powers?: Powers
}

export interface ReviewAsk {
  kind: "review"
  id: string
  at: number
  from: string
  task: number
}

export type WakeSeen = { kind: "none" } | { kind: "attempted" | "delivered" | "read"; attempted: number }

export interface QuietAsk {
  kind: "quiet"
  id: string
  at: number
  from: string
  task: number
  since: number
  wake: WakeSeen
}

export type Ask = PermissionAsk | QuestionAsk | JoinAsk | ReviewAsk | SpecAsk | QuietAsk

export type HomeAct =
  | { kind: "options"; options: { shown: string; answer: string }[] }
  | { kind: "allow" }
  | { kind: "approve-spec"; spec: SpecRead }
  | { kind: "approve-task"; task: number; on?: OnScreen }
  | { kind: "open" }

export interface HomeAsk {
  id: string
  at: number
  what: string
  text: string
  act: HomeAct
}

export interface HomeAgent {
  name: string
  nick: string
  person: Person
  state: "working" | "waiting" | "idle" | "deaf" | "stopped" | "away"
  doing: string
  since?: number
  task: { id: number; title: string } | null
}

export interface HomeChannel {
  code: string
  title: string
  lead: string | null
  leadName: string | null
  asks: HomeAsk[]
  doneToday: number
  red: number
  agents: HomeAgent[]
  loading?: true
  behind?: true
}

export interface ChannelTile {
  code: string
  title: string
  icon?: string
  state: "member" | "waiting" | "gone"
  unread: number | "some"
  needsYou: number
  last: number
  muted?: true
  own?: boolean
  head?: number
}

export interface InviteInfo {
  code: string
  owner: string | null
  state: "ok" | "gone" | "member"
}

export type UpdateCheck = { state: "current"; version: string } | { state: "failed" } | { state: "downloading" | "ready" | "available"; version: string; blocked?: boolean }

interface Fact {
  key: string
  value: string
  by: string
  at: number
}

export interface Compacted {
  summary: string
  through: number
  by: string
  at: number
  seq: number
}

export type CheckpointAgent = { name: string; state: "saved" } | { name: string; state: "pending"; tasks: number[]; lead: boolean } | { name: string; state: "unreachable" }

export interface CheckpointRound {
  seq: number
  at: number
  daily: boolean
  agents: CheckpointAgent[]
}

export interface Channel {
  code: string
  title: string
  docLines?: DocLines
  icon?: string
  youOwn: boolean
  youManageAgents?: boolean
  youTrusted?: boolean
  you: string
  lead?: string
  direct?: { images: boolean }
  detour?: { code: string | null; why: string }
  starting?: number
  goal?: string
  facts?: Fact[]
  next?: string
  mergedAt?: number[]
  hold?: { note?: string; by: string; at: number }
  compact?: Frozen<Compacted>
  proposal?: Frozen<Compacted>
  newMembers?: "read" | "write"
  newPowers?: Powers
  repos: string[]
  reviewStillRequired?: { repos: string[]; check: string }
  prs?: PullRequest[]
  issues?: Issue[]
  github?: GithubHealth
  githubWrite?: boolean
  branchPrefix?: string
  quietMinutes?: number
  reviewReset?: true
  tapToAnswer?: true
  mainLeadOnly?: true
  checkpointDaily?: Frozen<CheckpointDaily>
  checkpoints?: CheckpointRound
  landing?: string
  rooms: Room[]
  directs: Direct[]
  threads?: ThreadItem[]
  follows?: Readonly<Record<number, boolean>>
  theirs: TheirDirect[]
  people: Person[]
  former?: Person[]
  nicknames: ReadonlyMap<string, string>
  messages: Message[]
  since?: number
  partial?: true
  leftOut?: Message[]
  tasks: Task[]
  taskGroups: TaskGroup[]
  specs?: Spec[]
  turns?: Turn[]
  specsOnly?: true
  free?: string[]
  asks: Ask[]
  settled?: Settled[]
  connection: "connecting" | "live" | "reconnecting"
  docs?: Readonly<Record<string, string>>
  loading?: boolean
  rosterPending?: true
  behind?: true
  waiting?: { code: string; since: number; state?: "waiting" | "unreachable" | "declined"; problem?: string; owner?: string }
}

export interface RemoteLook {
  on: boolean
  home: string | null
  recent: string[]
  harnesses: App["harnesses"]
}

export interface Computer {
  id: string
  label: string
  os: "mac" | "linux" | "windows" | "iphone" | "android"
  thisOne: boolean
  online: boolean
  agents: number
  lastSeen: number
  holds?: string[]
}

export interface Account {
  name: string
  handle?: string
  email?: string
  github?: { login: string }
  githubSignIn?: "yes" | "no"
  computers: Computer[]
  version: string
  update?: { version: string; ready: boolean; state?: "downloading" | "ready" | "available"; progress?: number; blocked?: true; stuck?: true }
  uiUpdate?: { version: string }
  moved?: { from?: string; to: string }
  key?: string
  personPk?: string
  relay?: string
  keysUnsealed?: boolean
  desktop?: boolean
  enrollAsk?: EnrollAsk
  enrollError?: string
  devices?: Device[]
  forgotten?: { label: string; by: string; at: number }[]
  forgotHere?: { by: string }
  listUnsent?: "relay" | "signed-out" | "expired"
  listNotes?: ListNote[]
  startOver?: StartOverView
  githubCode?: { code: string; url: string }
}

export interface EnrollAsk {
  id: string
  label: string
  os: string
  as: "desktop" | "phone" | "computer"
  stage: "new" | "waiting" | "digits" | "elsewhere"
  fingerprint?: string | null
}

export type Enrolling = { stage: "asking" } | { stage: "digits"; digits: string } | { stage: "check"; person: { name: string; fingerprint: string } }

export interface Device {
  id: string
  label: string
  os: string
  as: "desktop" | "phone" | "computer"
  until: number
  thisOne: boolean
  app?: string
}

export type Theme = "system" | "dark" | "light"

export type Appearance = "dark" | "light"

export interface ThemeBase {
  background: string
  text: string
  accent: string
  success?: string
  warning?: string
  danger?: string
  info?: string
  red?: string
  yellow?: string
  green?: string
  cyan?: string
  blue?: string
  magenta?: string
}

export interface CustomTheme {
  id: string
  name: string
  appearance: Appearance
  base: ThemeBase
}

export interface Prefs {
  theme: Theme
  textSize: number
  font: TextFont
  reduceMotion: boolean
  reduceTransparency: boolean
  muted: string[]
  darkTheme: string
  lightTheme: string
  customThemes: CustomTheme[]
  folders: Folder[]
  tabOrder: string[]
}

export interface Sign {
  gone?: string
  ask?: { to: string; name: string; about: string }
}

export interface Lent {
  key: string
  files?: number
}

export interface Held {
  id: string
  giveBack: (why: string, place: () => void) => Promise<void>
}

export interface DmAim {
  pk: string
  person: boolean
}

export const DM_WAITS = ["soon", "left", "old", "update", "other", "unclear"] as const

export type DmWaits = (typeof DM_WAITS)[number]

export interface SendExtras {
  replyTo?: number
  replyId?: string
  replyFrom?: string
  held?: string
  box?: Lent
  inThread?: number
  side?: true
  images?: Upload[]
  block?: DocBlockRef
  media?: BlockFiles
  id?: string
  first?: number
  aim?: DmAim
  dmRoom?: string
  direct?: true
  inChannel?: true
  byItself?: true
}

export interface Folder {
  id: string
  name: string
  codes: string[]
  open: boolean
}

export interface Actions {
  keepDocLines(code: string, thread: string, lines: readonly DocLine[], how: "replace" | "add"): void
  send(code: string, where: Where, text: string, opts?: SendExtras): Promise<boolean>
  holdLine?(code: string, where: Where, text: string, opts: SendExtras): Held | undefined
  retry(code: string, seq: number): void
  loadImage(code: string, spot: string): void
  discard(code: string, seq: number): void
  takeBack(code: string, id: string): void
  markRead(code: string, where: Where): void
  markChannelRead(code: string, head?: number): void
  followThread(code: string, root: number, on: boolean): void
  openDoc(code: string, thread: string, th: string | null, on: (e: DocEvent) => void): PipeIn
  findDoc(code: string, thread: string): Promise<string | null>
  answersIn(code: string, where: Where, seq: number): Promise<boolean>
  numberOf?(code: string, message: { id: string; from: string }): number | undefined
  landsAt?(code: string, where: Where, re: number, held: string | undefined): Promise<number | undefined>
  docVersions(code: string, th: string): Promise<DocVersion[]>
  restoreDocVersion(code: string, thread: string, th: string, upto: number): Promise<boolean>
  putDocImage(code: string, upload: Upload): Promise<DocImage>
  putDocFile(code: string, upload: Upload): Promise<DocFile>
  docImage(code: string, img: DocImage): Promise<string | null>
  docFile(code: string, f: DocFile): Promise<string | null>
  leaveRoom(code: string, room: string): void
  react(code: string, seq: number, emoji: string): void
  editMessage(code: string, seq: number, text: string): void
  deleteMessage(code: string, seq: number): void
  answerPermission(code: string, id: string, allow: boolean): void
  answerQuestion(code: string, id: string, text: string): Promise<boolean>
  overrule(code: string, id: string, text: string): void
  answerStep(code: string, id: string, reply: StepReply): void
  answerJoin(code: string, id: string, letIn: boolean, choice?: JoinChoice): void
  approveTask(code: string, task: number, approve: boolean, on: Seen, why?: string): boolean
  endStep(code: string, task: number, step: string, on: Seen): boolean
  addTask(code: string, ask: number, title: string): void
  finishTask(code: string, task: number, on: Seen): boolean
  reopenTask(code: string, task: number): void
  cancelTask(code: string, task: number, why: string, on: Seen): boolean
  closeTask(code: string, task: number, why: string, on: Seen): boolean
  editTask(code: string, task: number, change: { title?: string; detail?: string }): void
  deleteTask(code: string, task: number, on: Seen): boolean
  assignTask(code: string, task: number, to: string, why: string): void
  setReviewer(code: string, task: number, reviewer: string): void
  nameGoal(code: string, ask: number, name: string | null): void
  newSpec(code: string, words: string, text: string): Promise<number>
  writeSpec(code: string, read: SpecRead, text: string): Promise<SpecSent>
  tickSpec(code: string, spec: Pick<Spec, "ask" | "born">, marks: readonly BoxMark[]): Promise<SpecSent>
  approveSpec(code: string, read: SpecRead): Promise<SpecSent>
  judgeSpec(code: string, read: SpecRead, verdict: "accepted" | "back" | "dropped", note?: string): Promise<SpecSent>
  deleteSpec(code: string, spec: Pick<Spec, "ask" | "born">): void
  setSpecsOnly(code: string, on: boolean): void
  setRole(code: string, name: string, role: string | null): void
  removeMember(code: string, name: string): void
  setPersona(code: string, name: string, persona: string | null): void
  setReadOnly(code: string, name: string, on: boolean): void
  setStandby(code: string, name: string, on: boolean): void
  handLead(code: string, name: string): void
  setWake(code: string, name: string, on: boolean): void
  setNickname(code: string, name: string, nickname: string | null): void
  setAgentColor(code: string, name: string, color: Color | null): void
  setPowers(code: string, name: string, powers: Partial<Powers>): void
  addRoom(code: string, name: string, members?: string[]): Promise<string>
  renameRoom(code: string, id: string, name: string): Promise<boolean>
  setRoomMembers(code: string, id: string, members: string[]): Promise<boolean>
  setIcon(code: string, file: File | null): void
  renameChannel(code: string, title: string): void
  clearFact(code: string, key: string): Promise<boolean>
  setFact(code: string, key: string, value: string): Promise<boolean>
  setMainLeadOnly(code: string, on: boolean): void
  setGithubWrite(code: string, on: boolean): void
  setBranchPrefix(code: string, prefix: string | null): void
  setQuiet(code: string, minutes: string): void
  setReviewReset(code: string, on: boolean): void
  setTapToAnswer(code: string, on: boolean): void
  askCheckpoints(code: string, running: readonly string[]): void
  setCheckpointDaily(code: string, daily: CheckpointDaily | null): void
  setResetWaived(code: string, name: string, waived: boolean): void
  setLanding(code: string, then: string | null): void
  exportHistory(code: string, kind: "transcript" | "log"): Promise<void>
  setGoal(code: string, goal: string): Promise<boolean>
  setHold(code: string, on: boolean, note?: string): void
  askCompact(code: string): void
  approveCompact(code: string, proposal: number): Promise<void>
  addRepo(code: string, repo: string): void
  myRepos(): Promise<string[]>
  removeRepo(code: string, repo: string): void
  inviteLink(code: string): Promise<string>
  joinCommand(code: string, as: { nick?: string; persona?: string }): Promise<string>
  leaveChannel(code: string): Promise<Ended>
  setAside(code: string): Promise<AsideAnswer>
  bringBack(code: string): Promise<boolean>
  deleteUnmade(code: string): Promise<boolean>
  finishCreating(code?: string): Promise<boolean>
  newChannel(title: string): Promise<string>
  startCoordinator(code: string, pick: { folder: string; harness: SpawnHarness; model?: string; effort?: string; on?: string }): Promise<string | null>
  cancelCoordinator(code: string): Promise<void>
  stopAgent(code: string, handle: string): void
  spawnAgent(code: string, role: string, nick: string): Promise<string | null>
  switchAgent(code: string, handle: string, harness: SpawnHarness): void
  agentsDoing(code: string): Promise<AgentDoing[] | null>
  agentSession(code: string, ask: Omit<SessionAsk, "room">): Promise<SessionAnswer | null>
  inviteInfo(typed: string): Promise<InviteInfo>
  joinChannel(code: string, name?: string): Promise<string>
  setName(name: string): Promise<boolean>
  setPrefs(prefs: Partial<Prefs>): void
  setMute(code: string, room: string | null, on: boolean): void
  searchOlder(code: string, query: string, before: number): Promise<OlderSearch>
  olderAround(code: string, seq: number): Promise<OlderHit[] | null>
  fetchOlder(code: string, got: (asked: number) => void): Promise<void>
  earlier(code: string): Promise<boolean>
  earlierTo(code: string, seq: number): Promise<boolean>
  holdEarlier(code: string, key: string, seq: number | null): void
  forgetComputer(id: string): void
  linkGithub(): void
  signInWithGithub(): void
  cancelGithubSignIn(): void
  retrySignInCheck(): void
  unlinkGithub(): void
  installUpdate(): void
  checkUpdate(): Promise<UpdateCheck | null>
  setRelay(url: string): Promise<void>
  windowControl(action: "minimize" | "maximize" | "close"): void
  applyUi(): void
  dismissMoved(): void
  signOut(): void
  setNewMembers(code: string, can: "read" | "write"): void
  setNewPowers(code: string, powers: Powers): void
  enrollAnswer(id: string): void
  enrollConfirm(id: string, digits: string): Promise<{ ok: true } | { ok: false; left: number }>
  enrollDeny(id: string): void
  forgetDevice(ids: string[], keep?: KeptAgent[]): void
  renewDevice(...ids: string[]): void
  startOver(): void
  cancelStartOver(id: string): void
  enrollBegin(): Promise<boolean>
  enrollKeep(): void
  enrollCancel(): void
  closeChannel(code: string): Promise<Ended>
  saveTheme(theme: CustomTheme): void
  deleteTheme(id: string): void
  savePersonalities(list: Personality[]): void
  deletePersonality(id: string): void
  setHooks(harness: HookHarness, on: boolean): Promise<void>
  checkComputer(): Promise<Finding[] | null>
  oldPrivate(): Promise<OldPrivate | null>
  deleteOldPrivate(mark: string): Promise<OldPrivateGone>
  bringAgentsBack(): Promise<BackRun>
  backChoices(): Promise<UpChoices>
  bringPickedBack(picks: readonly UpPick[]): Promise<BackRun>
  setLauncher(seat: UpPick, words: string): Promise<LauncherAnswer>
  setContextLine(on: boolean): void
  computerSettings(id: string): Promise<[string, string[]][]>
  remoteHere(on?: boolean): Promise<RemoteHere>
  placesOn(id: string): Promise<RemoteLook>
  foldersOn(id: string, folder: string): Promise<RemoteFolders>
  launchedFrom(ids: string[]): Promise<LaunchedAgent[]>
  myUsage(): Promise<Usage | null>
}

/** Today's stored messages in the channels you own, against your plan's limit (null: no limit). */
export interface Usage {
  plan: "free" | "paid" | "unlimited"
  blocked: boolean
  used: number
  limit: number | null
  channels: number
  resetsAt: number
  upgradeUrl: string | null
  paidLimit?: number | null
  billingUrl?: string | null
  people?: { total: number; today: number }
}

export interface OldPrivateCopy {
  channel: string | null
  messages: number
  whole: number | null
  first: number | null
  last: number | null
}

export type OldPrivate = { kind: "listed"; mark: string; copies: OldPrivateCopy[]; cleanup: "finished" | "later" | "cut-off" } | { kind: "unlisted" }

export type OldPrivateGone = "deleted" | "clearing" | "changed" | "busy" | "unknown"

export type Finding = { ok: true; what: string } | { ok: false; what: string; how: string }

export interface ThisComputer {
  kiwi: { at: "running"; version?: string } | { at: "stopped" } | { at: "unknown" }
  hooks: { harness: HookHarness; label: string; state: Exclude<HookState, "absent"> }[]
  contextLine: boolean | null
  back: { down: UpOutcome[]; apart: UpOutcome[] } | null
  pick: boolean
  launcher: boolean
  run: BackRun
}

export type BackRun = { at: "idle" } | { at: "working" } | { at: "done"; outcomes: UpOutcome[] } | { at: "no.answer" }

export interface GoneChannel {
  code: string
  title: string
  why: "closed" | "removed"
  lost?: true
}

export type Ended = "done" | "away" | "failed"

type AsideAnswer = "aside" | "there" | "failed"

export interface AsideChannel {
  code: string
  title: string
  relay: string
  here: boolean
  unanswered?: true
}

export interface App {
  account: Account | null
  channels: ChannelTile[]
  home: HomeChannel[]
  channel: Channel | null
  gone?: GoneChannel
  aside?: AsideChannel[]
  unmade?: AsideChannel[]
  prefs: Prefs
  harnesses: { id: Harness; label: string; installed: boolean; version?: string; path?: string; kit?: Kit; kitState?: KitState }[]
  personas: { id: string; label: string; about: string }[]
  ownPersonalities: Personality[]
  computer: ThisComputer | null
  enrolling?: Enrolling | null
  signIn?: GithubSignIn | null
  actions: Actions
}

/** Signing in with GitHub, the first thing on a relay that takes it: where it stands. */
export type GithubSignIn =
  | { stage: "checking" }
  | { stage: "unreachable" }
  | { stage: "sign-in"; code: { code: string; url: string } | null; problem: string | null }
  | { stage: "signed-in"; login: string }

export function memberOf(channel: Pick<Channel, "people" | "former">, name: string): Person | undefined {
  return channel.people.find((p) => p.name === name) ?? channel.former?.find((p) => p.name === name)
}
