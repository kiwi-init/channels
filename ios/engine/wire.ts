import type { DeviceLink } from "@kiwi/core/devices.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import type { Step, StepReply } from "@kiwi/core/protocol.ts";
import type { Aim } from "@kiwi/app/dm.ts";
import type { ChannelIdentityView, PersonView, PublicPerson } from "../../desktop/src/bridge.ts";
import type { Late } from "./late.ts";

export interface Saved {
  relay: string;
  person: PersonView | null;
  seats: ChannelIdentityView[];
  device?: EnrolledPhone | null;
  hidden?: HiddenSeat[];
  joins?: BookJoin[];
}

export type BookJoin = { kind: "sent"; room: string; key: Identity } | { kind: "refused"; room: string };

export interface HiddenSeat {
  at: number;
  seat: ChannelIdentityView;
}

interface EnrolledPhone {
  key: PersonView;
  links: DeviceLink[];
  branches?: DeviceLink[][];
  person: PublicPerson;
}

export interface EnrollStart {
  url: string | null;
  code: string;
}

export type Ask =
  | { op: "start"; saved: Saved; kept?: Record<string, unknown>; late?: Record<string, unknown> }
  | { op: "enrollBegin"; relay: string; label: string; os: string; user?: string; waitMs?: number }
  | { op: "enrollAsk" }
  | { op: "enrollWait" }
  | { op: "enrollCheck" }
  | { op: "enrollFinish" }
  | { op: "enrollCancel" }
  | { op: "send"; code: string; body: string; re: number | null; imgs: Picture[]; place?: string; line?: Line }
  | { op: "image"; code: string; seq: number; index: number }
  | { op: "answer"; code: string; seq: number; text: string; saidOpen: boolean; imgs?: Picture[]; line?: Line }
  | { op: "answerStep"; code: string; seq: number; reply: StepReply }
  | { op: "react"; code: string; seq: number; emoji: string | null }
  | ({ op: "card"; code: string } & CardView)
  | { op: "approve"; code: string; task: number; press: PressView }
  | { op: "sendBack"; code: string; task: number; why: string; press: PressView }
  | { op: "allow"; code: string; id: string; allow: boolean }
  | { op: "letIn"; code: string; id: string }
  | { op: "turnAway"; code: string; id: string }
  | { op: "approveSpec"; code: string; ask: number; v: number }
  | { op: "askReport"; code: string; place: string }
  | { op: "open"; code: string; place: string }
  | { op: "read"; code: string; place: string }
  | { op: "older"; code: string; place: string; before: number }
  | { op: "placeOf"; code: string; seq: number }
  | { op: "stay" }
  | { op: "marks"; code: string; marks: Record<string, number>; write: boolean }
  | { op: "nudge" }
  | { op: "missed" }
  | { op: "front"; on: boolean }
  | { op: "push"; token: string; sandbox: boolean }
  | { op: "signOut"; relay: string }
  | { op: "liveToken"; start?: string; update?: string; room?: string; sandbox: boolean }
  | { op: "liveKeys" }
  | { op: "liveOff" };

export interface Picture {
  name: string;
  mime: string;
  data: string;
}

export type Reply = { ok: true; value: unknown } | { ok: false; error: string; sent: boolean; changed?: ChangedView; unsure?: UnsureView };

export type Fetched = { id: number; status: number; body: string } | { id: number; error: string };

export type Push =
  | { type: "saved"; saved: Saved }
  | { type: "room"; room: RoomView }
  | { type: "gone"; code: string }
  | { type: "left"; code: string }
  | { type: "log"; line: string }
  | { type: "removed"; by: string }
  | { type: "twoLists"; on: boolean }
  | { type: "kept"; code: string; sealed: unknown }
  | { type: "forget"; code: string }
  | { type: "late"; code: string; late: Late }
  | { type: "fetch"; id: number; url: string; body: string };

export type Connection = "connecting" | "live" | "reconnecting";

export interface MemberView {
  name: string;
  display: string;
  kind: "human" | "agent" | "computer";
  role: string | null;
  face: string | null;
  owner: boolean;
  lead: boolean;
  color: string | null;
  here: boolean;
  activity: { state: "working" | "waiting" | "idle"; tool: string | null; since: number | null } | null;
  sponsor: string | null;
  model: string | null;
  harness: string | null;
  mono: boolean;
  doing: number[];
  person: string;
  picture: string | null;
}

interface QuoteView {
  seq: number;
  from: string;
  words: string;
  deleted: boolean;
}

export interface Line {
  id: string;
  at: number;
  to?: Aim | null;
}

export interface ChangeView {
  seq: number;
  deleted: boolean;
  body: string;
  shown: string;
  plain: string;
}

export interface MessageView {
  seq: number;
  line: string | null;
  from: string;
  at: number;
  kind: string;
  body: string;
  shown: string;
  plain: string;
  event: boolean;
  mine: boolean;
  quote: QuoteView | null;
  choices: readonly string[];
  chosen: { choice: string; by: string; seq: number } | null;
  waiting: boolean;
  step: Step | null;
  stepAnswer: { by: string; outcome: StepReply["outcome"] | null } | null;
  images: number;
  task: number | null;
  reactions: ReactionView[];
  membersOnly: boolean;
  deleted: boolean;
  edited: boolean;
}

export interface OlderView {
  messages: MessageView[];
  before: number;
  end: "more" | "start" | "gone";
  left: number;
  wait: number;
  error: string | null;
}

interface ReactionView {
  emoji: string;
  who: string[];
  mine: boolean;
}

export interface TaskView {
  id: number;
  title: string;
  state: "todo" | "doing" | "review" | "done";
  owner: string | null;
  review: string | null;
  updatedAt: number;
  createdAt: number;
  last: string | null;
  archived: boolean;
  since: number | null;
}

export interface AskView {
  seq: number;
  from: string;
  body: string;
  shown: string;
  plain: string;
  at: number;
  label: string;
  choices: readonly string[];
  task: number | null;
  place: string;
  readByAll: boolean;
}

export interface ShownView {
  seen: number | null;
  round?: number;
  at?: string;
}

export interface CardView {
  card: string;
  task: number;
  on: ShownView;
  visible: boolean;
  at: number;
}

export interface PressView {
  card: string;
  on: ShownView;
  at: number;
}

export type NewsView =
  | { kind: "new"; name: string | null; round: number | null; at: string | null }
  | { kind: "owner"; name: string | null }
  | { kind: "round"; round: number; at: string | null }
  | { kind: "noRound" };

export interface ChangedView {
  task: number;
  sent: boolean;
  news: NewsView[];
  shown: ShownView | null;
}

export interface UnsureView {
  task: number;
  verdict: "approved" | "rejected";
  outcome: "late" | "refused";
}

export interface ReviewView {
  task: number;
  title: string;
  by: string | null;
  owner: string | null;
  at: number;
  on: ShownView;
}

export type NeedView =
  | {
      kind: "permission";
      id: string;
      from: string;
      at: number;
      title: string;
      summary: string | null;
      code: string;
      cwd: string | null;
      canAllow: boolean;
      allower: string | null;
      expiresAt: number | null;
      task: number | null;
    }
  | {
      kind: "join";
      id: string;
      at: number;
      name: string;
      who: "human" | "agent";
      runs: string | null;
      machine: string | null;
      sponsor: string | null;
      code: string;
      pinned: boolean;
    }
  | { kind: "spec"; id: string; at: number; ask: number; v: number; changed: boolean; title: string; text: string; by: string };

export interface PlaceView {
  key: string;
  kind: "main" | "dm" | "task" | "room";
  title: string;
  with: string[];
  withMe: boolean;
  task: number | null;
  lastSeq: number;
  last: MessageView | null;
  late: boolean;
  count: number;
  done: boolean;
  membersOnly: boolean;
  to: Aim | null;
  shut: "left" | "others" | null;
}

export type IconView = { kind: "robot"; robot: string } | { kind: "emoji"; emoji: string } | { kind: "image"; mime: string; data: string };

export interface StandLineView {
  text: string;
  task: number | null;
  seq: number | null;
}

export interface StandView {
  label: string;
  lead: string | null;
  asked: { seq: number; at: number } | null;
  report: { seq: number; at: number; lines: StandLineView[] } | null;
  now: number[];
  next: number[];
  done: number[];
}

export interface RoomView {
  code: string;
  roomId: string | null;
  title: string;
  icon: IconView;
  me: string;
  root: string;
  isOwner: boolean;
  connection: Connection;
  gone: "removed" | "closed" | null;
  error: string | null;
  head: number;
  whole: boolean;
  hold: string | null;
  charter: string | null;
  lead: string | null;
  members: MemberView[];
  messages: MessageView[];
  changed: ChangeView[];
  side: MessageView[];
  sideKey: string | null;
  sideWhole: boolean;
  tasks: TaskView[];
  asks: readonly AskView[];
  reviews: ReviewView[];
  needs: NeedView[];
  last: MessageView | null;
  latest: MessageView | null;
  latestIn: string;
  place: string;
  places: PlaceView[];
  stand: StandView;
}
