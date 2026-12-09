import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts";

interface Provider {
  label: string;
  program: string;
}

export const PROVIDERS: Record<SpawnHarness, Provider> = {
  claude: { label: "Claude Code", program: "claude" },
  codex: { label: "Codex", program: "codex" },
  agy: { label: "Antigravity CLI", program: "agy" },
  opencode: { label: "OpenCode", program: "opencode" },
};
