export const SPAWN_HARNESSES = ["claude", "codex", "agy", "opencode", "kimi", "grok", "cursor", "mimo", "pi", "mcode"] as const;

export type SpawnHarness = (typeof SPAWN_HARNESSES)[number];

export const isSpawnHarness = (v: unknown): v is SpawnHarness => typeof v === "string" && (SPAWN_HARNESSES as readonly string[]).includes(v);

export const spawnHarnessWords = (): string => SPAWN_HARNESSES.join(", ");

export const spawnHarnessFlag = (): string => SPAWN_HARNESSES.join("|");

export const ACP_ARGS = {
  agy: ["acp"],
  opencode: ["acp"],
  kimi: ["acp"],
  grok: ["agent", "stdio"],
  cursor: ["acp"],
  mimo: ["acp"],
  mcode: ["acp"],
} as const satisfies Partial<Record<SpawnHarness, readonly string[]>>;

export type AcpHarness = keyof typeof ACP_ARGS;

export const isAcpHarness = (v: SpawnHarness): v is AcpHarness => Object.hasOwn(ACP_ARGS, v);
