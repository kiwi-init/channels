// Shared channel state, folded from the message log.
//
// Every client folds the same signed events in the same (relay-assigned)
// order, so they all agree on who owns which task and what the facts are,
// without the relay ever reading any of it.
// Conflicts resolve deterministically: the earlier sequence number wins.

export { fold } from "./state/fold.ts";
export {
  askedOfPeopleByOthers,
  askGroups,
  askWords,
  wordsGone,
  askRefusal,
  asksOnSameWork,
  openAsksOnWork,
  decidedOnWork,
  directThreadStart,
  handedOver,
  handedTo,
  heldBy,
  holdsWork,
  leadForAsk,
  leadHoldsFor,
  handedToLead,
  leadAnswerOf,
  mayNameGoal,
  readHandedOver,
  handedAskOf,
  answerAddress,
  type AskGroup,
  type HandedAsk,
  askOfMessage,
  tooOldToFileUnder,
} from "./state/asks.ts";
export {
  allowedOnHold,
  answersAsk,
  answersDecisions,
  colorOf,
  decidersOf,
  fullyTrusted,
  humanOf,
  isLeadRole,
  isPerson,
  MAIN_LEAD_ONLY,
  mainChatReplyRefusal,
  ON_HOLD,
  ownerOf,
  sameAuthor,
  seatsOf,
  escalationTargets,
  sponsorsAgent,
  trustedOf,
} from "./state/people.ts";
export {
  chooseThread,
  dmPlace,
  inGeneral,
  longForGeneral,
  MAIN,
  notDirect,
  openDirect,
  ownPlace,
  placeFromKey,
  placeKey,
  placeParent,
  repliedAt,
  tasksAwaitingPeople,
  threadMembers,
  wentTo,
} from "./state/places.ts";
export { issueOf, prChecks, prKey, releaseOf, rulesOf, type GithubPr, type GithubRelease, type GithubRules, type GithubState } from "./state/github.ts";
export { outsideRepos, reposOf } from "./state/repos.ts";
export { checkPassed } from "./state/checks.ts";
export { LEASE_WAIT_MS, nextIn, placeIn } from "./state/leases.ts";
export { nextExpiry } from "./state/expiry.ts";
export { unnamedAsks, unnamedTasks } from "./state/compact.ts";
export { leadCheckpointKey } from "./state/lead.ts";
export {
  changedSinceApproval,
  doneWhen,
  changedAfterApproval,
  hearsAboutSpec,
  freeAgents,
  type Reaches,
  judgesSpec,
  onSpec,
  setAsideBySpec,
  taskSpecRefusal,
  specLease,
  specOfComment,
  specPlanner,
  specQueue,
  specStage,
  specTasks,
  specTitle,
  tickDoneWhen,
  type DoneWhen,
  unticked,
} from "./state/specs.ts";
export { findRoom, newRoomId, noRoom, wireRoom } from "./state/rooms.ts";
export { bareAt, memberNamed, readsAsHandle } from "./state/mentions.ts";
export {
  checkChangeRefusal,
  currentState,
  landerOf,
  landingRefusal,
  linkRefusal,
  landingTouchedByClose,
  openRound,
  parseTaskId,
  reviewClaimRefusal,
  reviewMoveRefusal,
  reviewerTitle,
  reviewWaysOut,
  revisedOut,
  similarOpenTasks,
  taskId,
  titlesLookAlike,
} from "./state/tasks.ts";
export {
  rosterOf,
  toRoster,
  type AskHead,
  type ChannelState,
  type ChannelStateDraft,
  type Fact,
  type Lease,
  type FoldBase,
  type Frozen,
  type GuardFloor,
  type Member,
  type Place,
  type Reaction,
  type ReviewRound,
  type RoomsFloor,
  type Roster,
  type Spec,
  type Task,
  thawed,
} from "./state/types.ts";
