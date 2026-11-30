import type { KnownHarness } from "./harnesses.ts";

export const NEW_AGENT_HARNESSES = ["claude", "codex", "grok", "mimo"] as const satisfies readonly KnownHarness[];
