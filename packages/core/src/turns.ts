import type { Message } from "./protocol.ts";

export interface Turn {
  seq: number;
  at: number;
  seat: string;
  session: string;
  commit: string | null;
  branch?: string;
  ok?: boolean;
  harness?: string;
  model?: string;
  cost?: number;
  tokens?: number;
}

export interface TurnsWithin {
  seats?: ReadonlySet<string>;
  from?: number;
  until?: number;
}

export function turnsOf(messages: readonly Message[], within: TurnsWithin = {}): Turn[] {
  const from = within.from ?? 0;
  const until = within.until ?? Number.POSITIVE_INFINITY;
  const out: Turn[] = [];
  for (const m of messages) {
    const ev = m.ev;
    if (m.kind !== "event" || !m.sigOk || ev?.op !== "turn") continue;
    if (within.seats && !within.seats.has(m.from)) continue;
    if (ev.at < from || ev.at > until) continue;
    out.push({
      seq: m.seq,
      at: ev.at,
      seat: m.from,
      session: ev.session,
      commit: ev.commit ?? null,
      ...(ev.branch ? { branch: ev.branch } : {}),
      ...(ev.ok !== undefined ? { ok: ev.ok } : {}),
      ...(ev.harness ? { harness: ev.harness } : {}),
      ...(ev.model ? { model: ev.model } : {}),
      ...(ev.cost !== undefined ? { cost: ev.cost } : {}),
      ...(ev.tokens !== undefined ? { tokens: ev.tokens } : {}),
    });
  }
  return out.sort((a, b) => a.at - b.at || a.seq - b.seq);
}
