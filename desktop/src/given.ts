const MAX_TEXT = 4_096;

export function textOf(v: unknown, what: string): string {
  if (typeof v !== "string" || v.length > MAX_TEXT) throw new Error(`${what} must be a short text`);
  return v;
}

export function idOf(v: unknown, what: string): string {
  const id = textOf(v, what);
  if (!id) throw new Error(`${what} is missing`);
  return id;
}

export function keptAgents(v: unknown): { pk: string; from: string }[] {
  if (!Array.isArray(v)) throw new Error("the agents to keep come as a list");
  return v.map((one: unknown) => {
    const { pk, from } = (one ?? {}) as { pk?: unknown; from?: unknown };
    return { pk: idOf(pk, "an agent's key"), from: idOf(from, "the key of the computer the agent was started from") };
  });
}
