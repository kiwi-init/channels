import { Glob } from "bun";

const budget = [...new Glob("test/budget-*.test.ts").scanSync()].map((f) => f.slice("test/".length, -".test.ts".length)).sort();

export const FLOWS: string[] = [
  "e2e",
  "verbs",
  "threads",
  "reconnect",
  "send-once",
  "not-the-relay",
  "cache-trim",
  "deleted-in-old-room",
  ...budget,
  "join-seats",
  "join-seats-review",
  "join-seats-hooks",
  "read-receipts",
  "reclaim",
  "wake-yourself",
  "clock-wake-real",
  "wake-tmux",
  "wake-codex-take",
  "seats",
  "multi-seat",
  "handoff",
  "hooks-once",
  "hooks-hung-relay",
  "offline-read",
  "hooks-reentry",
  "hooks-persona",
  "hooks-agy-answers",
  "mimo-wake-restart",
  "held-seat",
  "loop-flows",
  "daemon-admits",
  "old-room-history",
];

export const MAC: string[] = ["owned-scope", "desktop-update-blocked", "desktop-update-failures", "desktop-update-mac-home", "desktop-update-stall", "install", "wake-tmux", "loop-flows", "vt"];

export const PHONE: string[] = [
  "android-release-key",
  "engine-channel-book",
  "engine-enroll",
  "engine-live",
  "engine-push",
  "ios-engine-own-agents",
  "ios-room-connect",
  "ios-view",
  "mobile-harness-logos",
  "phone-ask-labels",
  "phone-marks",
  "phone-stand",
  "phone-turn-away",
  "phone-wake",
];
