import { COLORS, type Color } from "@kiwi/core/protocol.ts";

export function avatarIndex(key: string, count: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return count > 0 ? (h >>> 0) % count : 0;
}

export function agentColor(key: string): Color {
  return COLORS[avatarIndex(key, COLORS.length)]!;
}

type Wearer = { name: string; joined: number; color?: Color | null | undefined };

export function agentColors(agents: readonly Wearer[]): Map<string, Color> {
  const taken = new Set(agents.flatMap((a) => (a.color ? [a.color] : [])));
  const worn = new Map<string, Color>();
  for (const a of agents.filter((x) => !x.color).sort((x, y) => x.joined - y.joined || (x.name < y.name ? -1 : 1))) {
    const first = avatarIndex(a.name, COLORS.length);
    const color = COLORS.map((_, i) => COLORS[(first + i) % COLORS.length]!).find((c) => !taken.has(c)) ?? COLORS[first]!;
    taken.add(color);
    worn.set(a.name, color);
  }
  return worn;
}

export function withAgentColors<P extends Wearer & { kind?: string }>(people: P[]): (P & { autoColor?: Color })[] {
  const worn = agentColors(people.filter((p) => p.kind === "agent"));
  return people.map((p) => {
    const autoColor = worn.get(p.name);
    return autoColor ? { ...p, autoColor } : p;
  });
}
