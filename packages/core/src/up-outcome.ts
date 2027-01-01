type UpResult = "restored" | "running" | "skipped" | "failed" | "printed" | "planned" | "waiting";

type UpSkip = "unsupported" | "tool" | "unverified" | "left" | "idle" | "unknown" | "launch";

type UpLaunch = "unrecorded" | "replayable" | "unchecked" | "needs-launcher" | "not-replayable";

export interface UpOutcome {
  channel: string;
  handle: string;
  folder: string;
  result: UpResult;
  why: string;
  skip?: UpSkip;
  before?: boolean;
  stopped?: string;
  report?: string;
  nickname?: string;
  launch?: UpLaunch;
  vars?: string[];
  place?: string;
}

const PLACE_SUFFIX = ", in ";

export const placedWhy = (why: string, place: string | undefined): string => (place ? `${why}${PLACE_SUFFIX}${place}` : why);

const NOT_ANSWERING = "started, but it is not answering: ";
const BY_HAND = "; to start it by hand: ";

export const notAnsweringWhy = (line: string, byHand: string): string => `${NOT_ANSWERING}${line}${BY_HAND}${byHand}`;
