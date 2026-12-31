export type StepDoes = "run" | "read" | "edit" | "search" | "web" | "fetch" | "agent" | "plan" | "think" | "tool";
export type StepState = "running" | "done" | "failed" | "stopped";

const DOES: readonly string[] = ["run", "read", "edit", "search", "web", "fetch", "agent", "plan", "think", "tool"] satisfies StepDoes[];
const STATES: readonly string[] = ["running", "done", "failed", "stopped"] satisfies StepState[];

interface RowBase {
  id: string;
  at: number;
}

export interface ToolStep extends RowBase {
  kind: "tool";
  does: StepDoes;
  tool: string;
  state: StepState;
  title?: string;
  about?: string;
  ended?: number;
  opens?: true;
}

export interface SaidRow extends RowBase {
  kind: "prompt" | "text" | "thought" | "failed";
  text: string;
  cut?: true;
  message?: string;
}

export type SessionRow = ToolStep | SaidRow | (RowBase & { kind: "compacted" });

export interface SessionAsk {
  room: string;
  agent: string;
  limit?: number;
  seen?: string;
  row?: string;
  on?: string;
}

export interface StepBody {
  input?: string;
  output?: string;
  inputCut?: true;
  outputCut?: true;
}

export type SessionAnswer =
  | { hosted: false }
  | { hosted: true; working: boolean; same: true; seen: string }
  | { hosted: true; working: boolean; same?: false; rows: SessionRow[]; more: boolean; seen: string | null }
  | { hosted: true; working: boolean; body: StepBody | null };

export type StepNow = Omit<ToolStep, "opens"> | (RowBase & { kind: "prompt" | "text" | "thought" | "failed" | "compacted" });

export interface AgentDoing {
  agent: string;
  working: boolean;
  step: StepNow | null;
}

type Raw = Record<string, unknown>;

const raw = (v: unknown): Raw | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Raw) : null);
const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

function toolOf(r: Raw, base: RowBase): Omit<ToolStep, "opens"> | null {
  const [does, state, tool] = [text(r["does"]), text(r["state"]), text(r["tool"])];
  if (!does || !state || !tool || !STATES.includes(state)) return null;
  const [title, about] = [text(r["title"]), text(r["about"])];
  return {
    ...base,
    kind: "tool",
    does: DOES.includes(does) ? (does as StepDoes) : "tool",
    tool,
    state: state as StepState,
    ...(title ? { title } : {}),
    ...(about ? { about } : {}),
    ...(typeof r["ended"] === "number" ? { ended: r["ended"] } : {}),
  };
}

const baseOf = (r: Raw): RowBase | null => (text(r["id"]) && typeof r["at"] === "number" ? { id: r["id"] as string, at: r["at"] } : null);

function readRow(v: unknown): SessionRow | null {
  const r = raw(v);
  const base = r && baseOf(r);
  if (!base) return null;
  switch (r["kind"]) {
    case "tool": {
      const step = toolOf(r, base);
      return step && { ...step, ...(r["opens"] === true ? { opens: true } : {}) };
    }
    case "compacted":
      return { ...base, kind: "compacted" };
    case "prompt":
    case "text":
    case "thought":
    case "failed": {
      const message = text(r["message"]);
      return { ...base, kind: r["kind"], text: text(r["text"]) ?? "", ...(r["cut"] === true ? { cut: true } : {}), ...(message ? { message } : {}) };
    }
    default:
      return null;
  }
}

export function readSessionAnswer(v: unknown): SessionAnswer {
  const r = raw(v);
  if (!r || r["hosted"] !== true) return { hosted: false };
  const working = r["working"] === true;
  const seen = text(r["seen"]);
  if (r["same"] === true && seen) return { hosted: true, working, same: true, seen };
  if ("body" in r) {
    const b = raw(r["body"]);
    if (!b) return { hosted: true, working, body: null };
    const [input, output] = [text(b["input"]), text(b["output"])];
    return {
      hosted: true,
      working,
      body: { ...(input ? { input } : {}), ...(output ? { output } : {}), ...(b["inputCut"] === true ? { inputCut: true } : {}), ...(b["outputCut"] === true ? { outputCut: true } : {}) },
    };
  }
  const rows = Array.isArray(r["rows"]) ? r["rows"].map(readRow).filter((x) => x !== null) : [];
  return { hosted: true, working, rows, more: r["more"] === true, seen: seen ?? null };
}

export function readDoing(v: unknown): AgentDoing[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x): AgentDoing[] => {
    const r = raw(x);
    const agent = r && text(r["agent"]);
    if (!agent) return [];
    const s = raw(r["step"]);
    const base = s && baseOf(s);
    const kind = s?.["kind"];
    const step: StepNow | null = !base
      ? null
      : kind === "tool"
        ? toolOf(s, base)
        : kind === "prompt" || kind === "text" || kind === "thought" || kind === "failed" || kind === "compacted"
          ? { ...base, kind }
          : null;
    return [{ agent, working: r["working"] === true, step }];
  });
}

export function sessionAsk(v: unknown): SessionAsk | null {
  const r = raw(v);
  const [room, agent] = [text(r?.["room"]), text(r?.["agent"])];
  if (!r || !room || !agent) return null;
  const [seen, row, on, limit] = [text(r["seen"]), text(r["row"]), text(r["on"]), r["limit"]];
  return { room, agent, ...(on ? { on } : {}), ...(seen ? { seen } : {}), ...(row ? { row } : {}), ...(typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? { limit } : {}) };
}
