import type { Permission } from "@kiwi/core/launch-options.ts";
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts";

type McpServer = { command: string; args?: string[]; env?: Record<string, string> } | { url: string; headers?: Record<string, string> };

export interface SessionSpec {
  provider: SpawnHarness;
  bin: string;
  cwd: string;
  brief: string;
  model?: string;
  effort?: string;
  permission?: Permission;
  resume?: string;
  mcp?: Record<string, McpServer>;
  approvalTool?: string;
  env?: Record<string, string | undefined>;
  waitingSince?: number;
  busyLimitMs?: number;
}

export interface TurnUsage {
  cost?: number;
  tokens?: number;
}

export type AgentEvent =
  | { type: "started"; sessionId: string; model?: string }
  | { type: "text"; text: string }
  | { type: "tool"; id: string; name: string; summary: string }
  | { type: "own-turn" }
  | { type: "turn-end"; ok: boolean; result?: string; error?: string; usage?: TurnUsage }
  | { type: "exit"; code: number | null; error?: string };

interface Capabilities {
  queue: boolean;
  interrupt: boolean;
  resume: boolean;
}

export interface AgentSession {
  provider: SpawnHarness;
  capabilities: Capabilities;
  events: AsyncIterable<AgentEvent>;
  send(text: string): void;
  interrupt(): Promise<void>;
  stop(): Promise<number | null>;
  sessionId(): string | undefined;
  waitingSince?(): number | undefined;
}

export interface AgentProcess {
  write(line: string): void;
  closeInput(): void;
  lines: AsyncIterable<string>;
  exited: Promise<number | null>;
  stderrTail(): string;
  kill(signal?: NodeJS.Signals): void;
}

export type Spawner = (argv: string[], cwd: string, env: Record<string, string | undefined>) => AgentProcess;
