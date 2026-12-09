import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts";

interface Provider {
  label: string;
  programs: readonly [string, ...string[]];
}

export const PROVIDERS: Record<SpawnHarness, Provider> = {
  claude: { label: "Claude Code", programs: ["claude"] },
  codex: { label: "Codex", programs: ["codex"] },
  agy: { label: "Antigravity CLI", programs: ["agy"] },
  opencode: { label: "OpenCode", programs: ["opencode"] },
  kimi: { label: "Kimi Code", programs: ["kimi", "kimi-code"] },
  grok: { label: "Grok Build", programs: ["grok"] },
  cursor: { label: "Cursor", programs: ["cursor-agent", "agent"] },
  mimo: { label: "MiMo Code", programs: ["mimo"] },
};

export function whichProgram(harness: SpawnHarness, paths: readonly string[]): string | null {
  for (const PATH of paths)
    for (const program of PROVIDERS[harness].programs) {
      const hit = Bun.which(program, { PATH });
      if (hit) return hit;
    }
  return null;
}
