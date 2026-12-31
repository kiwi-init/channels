// window.kiwi: the main-process bridge the renderer (ui/dist) talks to. Shared by
// main-eb.ts and preload-eb.ts; renderer-neutral on purpose (no node imports),
// so ui/ can type against it without touching this process.

import type { AgentDoing, SessionAnswer, SessionAsk } from "@kiwi/core/agent-session.ts";
import type { TurnAnswer, TurnAsk, TurnPayload, TurnReach, TurnSend, TurnsAnswer } from "@kiwi/core/lead-turns.ts";
import type { AgentStart, AgentStarted, AgentStop, AgentStopped, AgentSwitch, AgentSwitched } from "@kiwi/core/agent-start.ts";
import type { RemoteFolders, RemoteHere, RemotePlaces, RemoteRefusal } from "@kiwi/core/remote-start.ts";
import type { UiCommand } from "./ui-command.ts";
import type { FoldInputs, IndexHit, Searched } from "./search-types.ts";
import type { ComputerSettings } from "@kiwi/core/computer-settings.ts";
import type { DeviceLink } from "@kiwi/core/devices.ts";
import type { ListNote } from "@kiwi/core/list-notes.ts";
import type { HarnessRow, HookHarness, HookRow } from "@kiwi/core/harnesses.ts";
import type { LauncherAnswer, UpChoices, UpOutcome, UpPick, UpReport } from "@kiwi/core/up-outcome.ts";
import type { WakeSeat } from "@kiwi/core/wake.ts";
import type { SharedSeat } from "@kiwi/core/shared-seats.ts";
import type { Personality } from "@kiwi/core/personality.ts";
import type { CachedKept, CachedRow, Reopened, Unread } from "@kiwi/core/cache-row.ts";
import type { Channel, OpenKind, PresenceFields } from "@kiwi/core/client.ts";
import type { PipeIn, PipeOut } from "@kiwi/core/doc/held-pipe.ts";
import type { DeviceKeep, MemberPicture, Message, Presence, ReadMark } from "@kiwi/core/protocol.ts";
import type { TextStep } from "./text-size.ts";
import type { Wire } from "./wire.ts";

export type DroppedFile = { name: string; type: string; data: string } | { name: string; refused: string };
export type PastedImage = { type: string; data: string };

export interface OldPrivateCopy {
  channel: string | null;
  messages: number;
  whole: number | null;
  first: number | null;
  last: number | null;
}

export type OldPrivate = { kind: "listed"; mark: string; copies: OldPrivateCopy[]; cleanup: "finished" | "later" | "cut-off" } | { kind: "unlisted" };

export type OldPrivateGone = "deleted" | "clearing" | "changed" | "busy" | "unknown";

export type DoctorFinding = { ok: true; what: string } | { ok: false; what: string; how: string };

/** The person's own key. Same JSON shape as Identity in src/identity.ts. */
export interface PersonView {
  name: string;
  pk: string;
  sk: string;
  xpk: string;
  xsk: string;
}

export type PublicPerson = Pick<PersonView, "name" | "pk" | "xpk">;

/** One channel identity of the person's (owner keys included). */
export interface ChannelIdentityView {
  /** What the person calls it (channel name). */
  label: string;
  pk: string;
  sk: string;
  xpk?: string;
  xsk?: string;
  roomId?: string;
  /** The renderer's record for this channel: its join code, channel access (keys), when, and (while waiting) the join request. Opaque here. */
  code?: string;
  /** The member key's name in the channel (label is what the person calls the channel). */
  idName?: string;
  /** The channel's sealed name, once known. */
  name?: string;
  access?: unknown;
  at?: number;
  requestId?: string;
  imported?: boolean;
  creating?: true;
  unmade?: true;
  unanswered?: true;
  closing?: true;
  relay?: string;
}

export interface PublicAccess {
  roomId: string;
  ownerPk: string;
  ownerXpk: string;
  epoch: number;
  signedKeys?: boolean;
  signedTitle?: boolean;
}

export interface ChannelView {
  label: string;
  pk: string;
  xpk?: string;
  roomId?: string;
  code?: string;
  idName?: string;
  name?: string;
  access?: PublicAccess;
  at?: number;
  requestId?: string;
  relay?: string;
  unmade?: true;
  unanswered?: true;
  closing?: true;
}

export const CHANNEL_CALLS = [
  "head",
  "members",
  "requests",
  "checkRequest",
  "approve",
  "pinPersona",
  "mintInvite",
  "autoApprove",
  "deny",
  "remove",
  "cutDevices",
  "goneDevices",
  "tendDelegations",
  "dropDelegates",
  "updateScopes",
  "updatePersona",
  "updateNickname",
  "updatePowers",
  "reconcilePosting",
  "sayWhoLeft",
  "rotateIfDue",
  "snapshotIfDue",
  "setGithubRepos",
  "drainGithub",
  "syncGithubRules",
  "syncGithubReleases",
  "syncGithub",
  "githubStatus",
  "githubDiff",
  "retireReview",
  "commentOnPr",
  "githubIssue",
  "closeIssue",
  "snapshotAt",
  "snapshot",
  "info",
  "title",
  "setTitle",
  "setCheckpointSchedule",
  "rooms",
  "guard",
  "setCharter",
  "setHold",
  "setRooms",
  "setRepos",
  "makeRoom",
  "makeDm",
  "syncMarks",
  "leaveRoom",
  "sentRooms",
  "changeRoom",
  "icon",
  "setIcon",
  "close",
  "leave",
  "send",
  "image",
  "putImage",
  "putFileData",
  "fileData",
  "history",
  "docList",
  "pruneDocs",
  "compactDoc",
  "docVersions",
  "docVersionState",
] as const;

export type ChannelCallName = (typeof CHANNEL_CALLS)[number];
export type ChannelCalls = Pick<Channel, ChannelCallName>;
export type CallResult<K extends ChannelCallName> = Awaited<ReturnType<ChannelCalls[K]>>;

export type JoinCheck = { status: "pending"; code: string | null } | { status: "denied" } | { status: "in"; channel: ChannelView };

export type FollowEvent =
  | { _tag: "Open"; kind?: OpenKind }
  | { _tag: "Message"; message: Message; row: CachedRow | null }
  | { _tag: "Unread"; seq: number; row: CachedRow | null; later?: true; failed?: true }
  | { _tag: "Head"; seq: number }
  | { _tag: "Presence"; presence: Presence & { sigOk: boolean } }
  | { _tag: "Read"; reads: ReadMark[]; snapshot: boolean }
  | { _tag: "Info" }
  | { _tag: "Roster" }
  | { _tag: "Request" }
  | { _tag: "Checkpoint"; occurrence: string; due: number }
  | { _tag: "Synced"; head: number }
  | { _tag: "Status"; line: string }
  | { _tag: "Down" }
  | { _tag: "Failed"; error: WireError };

export type RelayHas = "yes" | "no" | "away";

export interface ChannelOps {
  call<K extends ChannelCallName>(code: string, op: K, ...args: Parameters<ChannelCalls[K]>): Promise<CallResult<K>>;
  create(name: string, token: string | null, me: { name: string } | null): Promise<ChannelView>;
  requestJoin(code: string, name: string): Promise<ChannelView>;
  joinStatus(code: string): Promise<JoinCheck>;
  forget(code: string): Promise<void>;
  deleteUnmade(code: string): Promise<void>;
  finishCreating(): Promise<void>;
  relayHas(code: string): Promise<RelayHas>;
  setAside(code: string): Promise<boolean>;
  bringBack(code: string): Promise<void>;
  presence(code: string, p: PresenceFields): Promise<void>;
  openRows(code: string, rows: CachedRow[]): Promise<(Message | Unread | null)[]>;
  reopenRows(code: string, rows: CachedRow[]): Promise<Reopened>;
  olderRows(code: string, before: number, limit: number): Promise<OlderRows>;
  indexRows(code: string, rows: CachedRow[], inputs: FoldInputs, from: number): Promise<number | null>;
  searchHistory(code: string, ask: HistorySearch): Promise<Searched | null>;
  historyAround(code: string, ask: HistoryAround): Promise<IndexHit[] | null>;
  keep(code: string, state: object): Promise<CachedKept | null>;
  openKept(code: string, sealed: CachedKept): Promise<unknown>;
  follow(code: string, since: number, on: (e: FollowEvent) => void, opts?: FollowOptions): () => void;
  doc(code: string, thread: string, th: string | null, on: (e: DocEvent) => void): PipeIn;
  nudge(): void;
}

export type DocEvent = PipeOut | { _tag: "Open"; th: string } | { _tag: "Down" } | { _tag: "Failed"; error: WireError };

export interface HistoryAround {
  seq: number;
  rooms: string[];
  span: number;
}

export interface HistorySearch {
  query: string;
  rooms: string[];
  limit: number;
  head: number;
}

export interface OlderRows {
  rows: CachedRow[];
  done: boolean;
}

export interface FollowOptions {
  watch?: boolean;
}

export type WireError =
  | { kind: "gone"; why: "removed" | "closed" }
  | { kind: "relay"; status: number; message: string; tag?: string }
  | { kind: "unreachable"; message: string; lost?: "restart" | "late" }
  | { kind: "other"; message: string; tag?: string };

export type KeysAsk =
  | { op: "call"; code: string; name: ChannelCallName; args: Wire }
  | { op: "create"; name: string; token: string | null; me: { name: string } | null }
  | { op: "requestJoin"; code: string; name: string }
  | { op: "joinStatus"; code: string }
  | { op: "forget"; code: string }
  | { op: "deleteUnmade"; code: string }
  | { op: "finishCreating" }
  | { op: "relayHas"; code: string }
  | { op: "setAside"; code: string }
  | { op: "bringBack"; code: string }
  | { op: "presence"; code: string; p: Wire }
  | { op: "openRows"; code: string; rows: Wire; keep?: true }
  | { op: "olderRows"; code: string; before: number; limit: number }
  | { op: "indexRows"; code: string; rows: Wire; inputs: Wire; from: number }
  | { op: "searchHistory"; code: string; ask: Wire }
  | { op: "historyAround"; code: string; ask: Wire }
  | { op: "keep"; code: string; state: Wire }
  | { op: "openKept"; code: string; sealed: Wire }
  | { op: "follow"; code: string; since: number; watch?: boolean }
  | { op: "unfollow"; sub: number }
  | { op: "doc"; code: string; thread: string; th: string | null; level?: number }
  | { op: "docIn"; sub: number; update: string }
  | { op: "docAware"; sub: number; state: Wire }
  | { op: "undoc"; sub: number }
  | { op: "nudge" };

export type KeysRequest = KeysAsk & { id: number };
export type KeysReply = { id: number; ok: true; value: Wire } | { id: number; ok: false; error: WireError };
export interface KeysPush {
  sub: number;
  event: Wire;
}

export interface KeysPort {
  request(ask: KeysAsk): Promise<KeysReply>;
  onPush(cb: (p: KeysPush) => void): () => void;
  onRestart(cb: () => void): () => void;
}

/** A computer paired with this app (or adopted: this machine). */
export interface ComputerView {
  label: string;
  os: string;
  machinePk: string;
  machineXpk: string;
  /** The person key that certified it. */
  personPk: string;
  at: number;
  /** This machine (adopted daemon), rather than another of the person's computers. */
  own?: boolean;
}

/** A join request waiting on the person; the renderer round-trips these. */
export interface PendingItem {
  id: string;
  at: number;
  title: string;
  body: unknown;
}

/** Everything the renderer needs at load: one synchronous snapshot (see main). */
export interface StoreSnapshot {
  relayUrl: string;
  person: PublicPerson | null;
  channels: ChannelView[];
  aside?: ChannelView[];
  computers: ComputerView[];
  phones: PhoneView[];
  pending: PendingItem[];
  personalities: Personality[];
}

export interface PhoneView {
  label: string;
  at: number;
  channels?: string[];
}

export interface EnrollAskView {
  id: string;
  label: string;
  os: string;
  as: "desktop" | "phone" | "computer";
  at: number;
  stage: "new" | "waiting" | "digits" | "elsewhere";
  fingerprint: string | null;
}

export interface DeviceView {
  id: string;
  label: string;
  os: string;
  as: "desktop" | "phone" | "computer";
  approve: boolean;
  until: number;
  thisOne: boolean;
  app?: string;
}

interface DeviceRevokeView {
  device: string;
  label: string;
  as: "desktop" | "phone" | "computer";
  by: string;
  at: number;
  older: boolean;
}

export interface DeviceNewsView {
  links: DeviceLink[];
  branches?: DeviceLink[][];
  revokes: DeviceRevokeView[];
  removed: { wiped: boolean; by: string } | null;
  unsent?: UnsentList;
  start?: StartOverView;
}

interface StartOverNotice {
  id: string;
  label: string;
  os: string;
  at: number;
  ends: number;
}

export type StartOverView =
  | { kind: "blocked"; can: boolean; cancelled: boolean }
  | { kind: "elsewhere"; login: string }
  | ({ kind: "waiting"; mine: boolean } & StartOverNotice)
  | ({ kind: "asked"; can: boolean } & StartOverNotice);

export type UnsentList = "relay" | "signed-out" | "expired";

export interface KeepView {
  links: DeviceLink[];
  keep: DeviceKeep;
}

export type EnrollConfirmView = { ok: true; label: string } | { ok: false; left: number };

export interface EnrollPersonView {
  name: string;
  fingerprint: string;
}

export type EnrollKeptView = { stage: "done"; person: PublicPerson; channels: { label: string; code: string }[] };

export type EnrollStatusView = { stage: "asking" } | { stage: "digits"; digits: string } | { stage: "check"; person: EnrollPersonView } | EnrollKeptView | { stage: "gone" };

/** "kiwi daemon" as the app sees it. */
export type DaemonStatus =
  | { kind: "running"; running: true; version: string; machinePk: string; pairedPerson: { pk: string; name: string } | null; listNotes?: ListNote[] }
  | { kind: "slow"; running: true }
  | { kind: "stopped"; running: false };

interface DaemonStatusBefore322 {
  kind?: undefined;
  running: boolean;
  version?: string;
}

export type SignInResult = { token: string } | { dev: true };

export interface GithubRepoView {
  fullName: string;
  private: boolean;
  pushedAt: number;
}

export interface GithubStatus {
  available: boolean;
  /** The relay takes GitHub sign-in, so this link is how the person signs in. */
  signIn?: boolean;
  unreachable?: true;
  account: { login: string; id: number; at: number } | null;
}

export interface MachineView {
  machinePk: string;
  label: string;
  os: string;
  own: boolean;
  online: boolean | null;
}

export type FromMachine<T> = { ok: true; value: T } | { ok: false; detail: string; why?: "not-registered" | "busy" | "no-answer" | "failed" | RemoteRefusal };

export type Haptic = "alignment" | "levelChange" | "generic";

export interface KiwiBridge {
  /** The relay URL injected at load (query param, else the default). */
  readonly relayUrl: string;
  /** Synchronous snapshot; main decrypts once at startup (safeStorage). */
  getSnapshot(): StoreSnapshot;
  onStore(cb: (s: StoreSnapshot) => void): () => void;
  setRelayUrl(url: string): Promise<string>;
  createPerson(name: string): Promise<PublicPerson>;
  saveChannels(channels: ChannelView[]): Promise<void>;
  migrateChannels(entries: ChannelIdentityView[]): Promise<number>;
  readonly channels: KeysPort;
  saveComputers(computers: ComputerView[]): Promise<void>;
  forgetComputer(machinePk: string): Promise<void>;
  setPending(pending: PendingItem[]): Promise<void>;
  /** GitHub sign-in (the device flow, in the system browser, polled in main), or { dev } for a dev relay. */
  signIn(): Promise<SignInResult>;
  /** A dev relay's sign-in: whoever they say (never a real github_<id>). */
  devSignIn(name: string): Promise<{ token: string }>;
  getToken(): Promise<string | null>;
  signOut(): Promise<void>;
  /** Whether this relay has a GitHub App, and who this Mac is linked to. The token leaves main only to connect repos on a relay that has the App, through the keys process to that relay, which checks push access with it and keeps nothing. */
  githubStatus(): Promise<GithubStatus>;
  /** GitHub's device flow: onGithubCode gets the code to type, then this resolves once it's typed and approved. */
  githubLink(): Promise<GithubStatus>;
  githubCancel(): Promise<void>;
  githubUnlink(): Promise<GithubStatus>;
  /** The repos the linked account can reach through the App, most recently pushed first. The token stays in main. */
  githubRepos(): Promise<GithubRepoView[]>;
  /** The linked account's GitHub avatar, fetched by main (no page loads from GitHub), or null when nothing is linked. */
  githubPicture(): Promise<MemberPicture | null>;
  onGithubCode(cb: (c: { code: string; url: string }) => void): () => void;
  pairBegin(): Promise<never>;
  pairPoll(): Promise<never>;
  pairAnswer(accept: boolean): Promise<never>;
  pairCancel(): Promise<never>;
  linkBegin(): Promise<never>;
  linkPoll(): Promise<never>;
  linkAnswer(accept: boolean): Promise<never>;
  linkCancel(): Promise<never>;
  forgetPhone(at: number): Promise<void>;
  enrollPoll(): Promise<EnrollAskView | null>;
  enrollAnswer(id: string): Promise<void>;
  enrollConfirm(id: string, digits: string): Promise<EnrollConfirmView>;
  enrollDeny(id: string): Promise<void>;
  enrollBegin(): Promise<void>;
  enrollStatus(): Promise<EnrollStatusView | null>;
  enrollKeep(): Promise<EnrollKeptView>;
  enrollCancel(): Promise<void>;
  devices(): Promise<DeviceView[] | null>;
  forgetDevice(id: string): Promise<void>;
  renewDevice(id: string): Promise<void>;
  deviceNews(): Promise<DeviceNewsView | null>;
  startOver(): Promise<void>;
  cancelStartOver(id: string): Promise<void>;
  keepAgents(code: string, agents: { pk: string; from: string }[]): Promise<KeepView | null>;
  daemonStatus(): Promise<DaemonStatus | DaemonStatusBefore322>;
  doctor(): Promise<DoctorFinding[] | null>;
  oldPrivate(): Promise<OldPrivate | null>;
  deleteOldPrivate(mark: string): Promise<OldPrivateGone>;
  /** Runs `kiwi up` on this computer: each seat comes back in its own tmux window, with its outcome. */
  bringBack(): Promise<UpOutcome[] | null>;
  /** What `kiwi up` would do now, changing nothing: each seat planned, running or skipped, and whether it ran before this boot. */
  upPlan(): Promise<UpOutcome[] | null>;
  /** The same plan, with whether tmux is installed: what the Bring them back picker offers. */
  upChoices(): Promise<UpChoices | null>;
  /** Runs `kiwi up --only` for the picked seats; at least one, never every seat. */
  bringBackOnly(picks: UpPick[]): Promise<UpOutcome[] | null>;
  upReports(ids: string[]): Promise<UpReport[] | null>;
  setLauncher(seat: UpPick, words: string): Promise<LauncherAnswer>;
  /** Starts an agent on this computer with `kiwi spawn --code`: joined on the invite, then running headless under kiwi run, with a log. */
  startAgent(start: AgentStart): Promise<AgentStarted>;
  /** Stops an agent running headless on this computer with `kiwi run --stop`, and keeps the daemon from starting it again. */
  stopAgent(stop: AgentStop): Promise<AgentStopped>;
  /** Restarts an agent running headless on this computer on another harness with `kiwi run --switch`, in the same seat and folder. */
  switchAgent(to: AgentSwitch): Promise<AgentSwitched>;
  /** The session of an agent this computer started: what it said, the tools it ran and what they gave back. With `on`, one of the person's other computers is asked over a sealed line. */
  agentSession(ask: SessionAsk): Promise<SessionAnswer>;
  /** What each agent this computer, and any of the person's computers in `on`, runs for a channel is doing now. */
  agentsDoing(room: string, on?: string[]): Promise<AgentDoing[]>;
  leadReach(ask: TurnAsk): Promise<TurnReach>;
  leadSend(send: TurnSend): Promise<TurnAnswer>;
  leadWithdraw(ask: TurnAsk, payload: TurnPayload): Promise<TurnAnswer>;
  leadTurns(ask: TurnAsk, seen?: string): Promise<TurnsAnswer>;
  /** Certify this machine's daemon key with the person key and hand the cert back. */
  daemonAdopt(): Promise<ComputerView>;
  /** Put the bundled kiwi binary in ~/.kiwi/bin and on the PATH (the app also does this on every start). */
  installCli(): Promise<{ path: string }>;
  /** A newer proper release: being downloaded, ready to restart into, or only available. */
  keysAtRest(): Promise<KeysAtRest>;
  wallpaperTints(dark: boolean): Promise<string[]>;
  /** Search by meaning, with the person's own TypeSafe key: this computer asks Jev directly, best first. */
  searchMeaning(ask: MeaningAsk): Promise<MeaningResult>;
  /** Whether a TypeSafe key is saved, and its last four characters. The key itself never leaves the main process. */
  typesafeKey(): Promise<TypesafeKey>;
  /** Saves the person's TypeSafe key after one test call to TypeSafe, or removes it with null. */
  setTypesafeKey(key: string | null): Promise<SetTypesafeKey>;
  wallpaperBackdrop(dark: boolean): Promise<string | null>;
  windowControl(action: "minimize" | "maximize" | "close"): Promise<void>;
  windowMaximized(): Promise<boolean>;
  onMaximized(cb: (maximized: boolean) => void): () => void;
  getUpdate(): Promise<UpdateView | null>;
  onUpdate(cb: (u: UpdateView) => void): () => void;
  /** Restart into the downloaded update. */
  installUpdate(): Promise<boolean>;
  checkUpdate(): Promise<UpdateCheckView>;
  updateTrack(): Promise<"stable" | "rc">;
  setUpdateTrack(to: "stable" | "rc"): Promise<"stable" | "rc">;
  movedApp(): Promise<MovedView | null>;
  dismissMovedApp(): Promise<void>;
  openExternal(url: string): Promise<void>;
  copyText(text: string): Promise<void>;
  saveFile(name: string, text: string): Promise<string>;
  /** The system folder picker, opened at start (the home folder when empty); null when the person cancels. */
  chooseFolder(start: string): Promise<string | null>;
  takeDroppedFiles(): Promise<DroppedFile[]>;
  takePastedImage(): Promise<PastedImage | null>;
  compressImage(data: string, limit: number): Promise<PastedImage>;
  setBadge(count: number): Promise<void>;
  haptic(kind: Haptic): Promise<void>;
  setAppearance(appearance: "system" | "light" | "dark"): Promise<void>;
  /** The UI booted. Channels boots its UI from a signed UI channel and rolls back one that doesn't say so in time. */
  uiReady(): Promise<void>;
  /** An uncaught error while the UI boots, or one that brought the whole UI down. */
  uiError(message: string): Promise<void>;
  pageError(message: string): Promise<void>;
  /** A new UI from the channel, downloaded and waiting for the person to accept it (it also starts on the next launch). */
  getUiUpdate(): Promise<UiUpdateView | null>;
  onUiUpdate(cb: (u: UiUpdateView | null) => void): () => void;
  /** Swap to the waiting UI now: the page reloads into it. */
  applyUi(): Promise<void>;
  /** The kiwi://join/<code> link waiting to be opened, if any; taking it clears it. */
  getDeepLink(): Promise<string | null>;
  /** A link came in while the app runs (it waits for getDeepLink too, so it's opened once). */
  onDeepLink(cb: (url: string) => void): () => void;
  onTextStep(cb: (step: TextStep) => void): () => void;
  onCommand(cb: (command: UiCommand) => void): () => void;
  onFrost(cb: (on: boolean) => void): () => void;
  getAccentColor(): Promise<string | null>;
  /** What this app can run: its UI contract version and the channel calls it serves, so a newer UI hides what it can't do. */
  capabilities(): Promise<{ contract: string; channelCalls: string[]; user?: string }>;
  onAccent(cb: (color: string | null) => void): () => void;
  setPersonalities(list: Personality[]): Promise<void>;
  contextLine(): Promise<"on" | "off" | null>;
  setContextLine(to: "on" | "off"): Promise<"on" | "off" | null>;
  hooks(): Promise<HookRow[]>;
  setHooks(harness: HookHarness, to: "on" | "off"): Promise<HookRow[]>;
  wakeSeats(): Promise<WakeSeat[]>;
  sharedSeats(): Promise<SharedSeat[]>;
  setWake(room: string, agent: string, to: "on" | "off"): Promise<WakeSeat[]>;
  harnesses(): Promise<HarnessRow[]>;
  machines(): Promise<MachineView[]>;
  settingsOn(machinePk: string): Promise<FromMachine<ComputerSettings>>;
  /** Whether your other computers may start agents on this one; pass a value to change it. */
  remoteHere(on?: boolean): Promise<RemoteHere>;
  placesOn(machinePk: string): Promise<FromMachine<RemotePlaces>>;
  foldersOn(machinePk: string, folder: string): Promise<FromMachine<RemoteFolders>>;
  startAgentOn(machinePk: string, start: AgentStart): Promise<FromMachine<{ handle: string }>>;
  stopAgentOn(machinePk: string, stop: AgentStop): Promise<FromMachine<AgentStopped>>;
}

export interface MeaningAsk {
  query: string;
  items: { id: number; from: string; where: string; text: string }[];
}

export interface MeaningHit {
  id: number;
  p: number;
}

export type MeaningResult = { hits: MeaningHit[] } | { failed: "no-key" | "key-refused" | "unreachable" };

export interface TypesafeKey {
  set: boolean;
  ends: string | null;
}

export type SetTypesafeKey = { ok: true; key: TypesafeKey } | { ok: false; why: "malformed" | "refused" | "unreachable" };

export interface KeysAtRest {
  sealed: boolean;
  why: string | null;
}

export interface UiUpdateView {
  version: string;
}

export interface UpdateView {
  version: string;
  state: "downloading" | "ready" | "available";
  /** The release's page. */
  url: string;
  blocked?: true;
  progress?: number;
}

export type UpdateCheckView = UpdateView | { state: "current"; version: string } | { state: "failed" };

export interface MovedView {
  from?: string;
  to: string;
}

declare global {
  interface Window {
    kiwi: KiwiBridge;
  }
}
