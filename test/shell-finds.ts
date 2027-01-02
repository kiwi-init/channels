import { spawnOwnedSync } from "./owned.ts";

export const SHELLS = ["bash", "zsh", "fish"] as const;
export const ODD_NAMES = ["a$b", 'a"b', "a`b", "a\\b", "a 'b"];

export function found(shell: (typeof SHELLS)[number], profile: string, home: string): string {
  const script = shell === "fish" ? "source $argv[1]; command -s kiwi" : '. "$1"; command -v kiwi';
  const args = shell === "fish" ? [profile] : ["_", profile];
  const r = spawnOwnedSync([Bun.which(shell) ?? shell, "-c", script, ...args], {
    env: { PATH: "/usr/bin:/bin", HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  return r.stdout.toString().trimEnd() || r.stderr.toString();
}
