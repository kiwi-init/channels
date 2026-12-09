export const SPAWN_HARNESSES = ["claude", "codex", "agy", "opencode"] as const;

export type SpawnHarness = (typeof SPAWN_HARNESSES)[number];

export const isSpawnHarness = (v: unknown): v is SpawnHarness => typeof v === "string" && (SPAWN_HARNESSES as readonly string[]).includes(v);

export const spawnHarnessWords = (): string => SPAWN_HARNESSES.join(", ");

export const spawnHarnessFlag = (): string => SPAWN_HARNESSES.join("|");
