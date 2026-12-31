export interface Part {
  atOnce: number;
  checks: readonly string[];
}

export const PARTS = {
  "ui-a": {
    atOnce: 2,
    checks: [
      "ui-still.ts --dist ui/dist",
      "ui-scroll-fps.ts --check --dist ui/dist",
      "ui-feed-width.ts --dist ui/dist",
      "ui-doc-select-race.ts",
      "ui-scroll-up.ts --dist ui/dist",
      "ui-history-arrows.ts --dist ui/dist",
      "ui-settings-remove.ts --dist ui/dist",
      "ui-spec-names.ts --dist ui/dist",
      "ui-utc-times.ts --dist ui/dist",
      "ui-task-quote.ts --dist ui/dist",
      "ui-stash-click.ts --dist ui/dist",
      "ui-esc-and-name.ts --dist ui/dist",
      "ui-composer-rooms.ts --dist ui/dist",
      "ui-composer-focus.ts --dist ui/dist",
      "ui-lazy-icons.ts --dist ui/dist",
      "ui-mute-room.ts --dist ui/dist",
      "ui-v2-keys.ts --dist ui/dist",
      "ui-copy-recovers.ts --dist ui/dist",
      "ui-modal.ts --dist ui/dist",
      "ui-v2-find-key.ts --dist ui/dist",
      "ui-v2-routing.ts --dist ui/dist",
      "ui-back-picker.ts --dist ui/dist --browser chromium",
      "ui-dismiss.ts --dist ui/dist --browser chromium",
      "ui-sheet-parse.ts --dist ui/dist --browser chromium",
      "ui-room-members.ts --chromium",
      "ui-departed-dms.ts --dist ui/dist --browser chromium",
      "ui-departed-reviewer.ts --dist ui/dist --browser chromium",
      "ui-decide-shown.ts --dist ui/dist",
      "ui-v2-memory-focus.ts --dist ui/dist",
      "ui-v2-typed-words.ts --dist ui/dist",
      "ui-v2-escape.ts --dist ui/dist",
      "ui-axe.ts --v2 --dist ui/dist --skip label-content-name-mismatch,region",
    ],
  },
  "ui-b": {
    atOnce: 2,
    checks: [
      "ui-layout.ts --dist ui/dist",
      "ui-handles.ts --dist ui/dist",
      "ui-markdown-nodes.ts --browser chromium",
      "ui-markdown-nodes.ts --browser webkit",
      "ui-own-bubble.ts --dist ui/dist --browser chromium",
      "ui-own-bubble.ts --dist ui/dist --browser webkit",
      "ui-feed-latest.ts --dist ui/dist --browser chromium",
      "ui-feed-latest.ts --dist ui/dist --browser webkit",
      "ui-feed-wheel-up.ts --dist ui/dist --browser chromium",
      "ui-feed-wheel-up.ts --dist ui/dist --browser webkit",
      "ui-feed-late-font.ts --dist ui/dist --browser chromium",
      "ui-feed-late-font.ts --dist ui/dist --browser webkit",
      "ui-restore-place.ts --dist ui/dist",
      "ui-older-search.ts --dist ui/dist",
      "ui-message-link.ts --dist ui/dist",
      "ui-history-archive.ts",
      "ui-room-replies.ts --dist ui/dist --webkit",
      "ui-cold-whole.ts --dist ui/dist --browser webkit",
      "ui-task-settings.ts --dist ui/dist --browser webkit",
      "ui-people-you.ts --dist ui/dist",
      "ui-edit-delete.ts --dist ui/dist",
      "ui-drag-regions.ts --dist ui/dist",
      "ui-v2-grip.ts --dist ui/dist",
      "ui-undo.ts --dist ui/dist --browser chromium",
      "ui-person-click.ts --dist ui/dist --browser chromium",
      "ui-own-tools.ts --dist ui/dist --browser chromium",
      "ui-signs.ts --dist ui/dist --browser chromium",
      "ui-side-still.ts --dist ui/dist --browser chromium",
      "ui-kept-specs.ts --dist ui/dist --browser chromium",
      "ui-face-moods.ts --dist ui/dist --browser chromium",
      "ui-theirs-heading.ts --dist ui/dist --browser chromium",
    ],
  },
  "doc-send": {
    atOnce: 2,
    checks: [
      "ui-send-once.ts",
      "ui-doc-hidden.ts",
      "ui-doc-hidden.ts --webkit",
      "ui-composer-doc.ts",
      "ui-composer-doc.ts --webkit",
      "ui-doc-replay.ts --chromium --second-window --rounds=2",
      "ui-send-scroll.ts",
      "ui-doc-image-order.ts",
      "ui-doc-steady.ts",
      "ui-doc-steady.ts --webkit",
    ],
  },
  "doc-edit": {
    atOnce: 2,
    checks: [
      "ui-doc-follow.ts",
      "ui-edit-old.ts",
      "ui-msg-edit.ts",
      "ui-msg-edit.ts --webkit",
      "ui-feed-late-image.ts",
      "ui-feed-late-image.ts --webkit",
      "ui-feed-unread.ts",
      "ui-feed-unread.ts --webkit",
      "ui-image-thumbs.ts",
      "ui-image-thumbs.ts --webkit",
      "ui-doc-still.ts --dist ui/dist",
      "ui-rail-needs.ts",
      "ui-meadow.ts",
    ],
  },
  fuzz: {
    atOnce: 3,
    checks: [
      'ui-doc-fuzz.ts --chromium --seed=1 --steps=80 --windows=2 --trace="$RUNNER_TEMP/doc-fuzz/chromium-seed-1.txt"',
      'ui-doc-fuzz.ts --chromium --seed=7 --steps=80 --windows=2 --trace="$RUNNER_TEMP/doc-fuzz/chromium-seed-7.txt"',
      'ui-doc-fuzz.ts --chromium --seed=8 --steps=80 --windows=2 --trace="$RUNNER_TEMP/doc-fuzz/chromium-seed-8.txt"',
      'ui-doc-fuzz.ts --webkit --seed=1 --steps=80 --windows=2 --trace="$RUNNER_TEMP/doc-fuzz/webkit-seed-1.txt"',
      'ui-doc-fuzz.ts --webkit --seed=7 --steps=80 --windows=2 --trace="$RUNNER_TEMP/doc-fuzz/webkit-seed-7.txt"',
      'ui-doc-fuzz.ts --webkit --seed=8 --steps=80 --windows=2 --trace="$RUNNER_TEMP/doc-fuzz/webkit-seed-8.txt"',
      "ui-doc-owner.ts",
      "ui-doc-owner.ts --webkit",
    ],
  },
} satisfies Record<string, Part>;

export const ELSEWHERE: Readonly<Record<string, string>> = {
  "ui-audit.ts": "a tool: what the blueprint overlay finds in the built UI, for a person to read",
  "ui-bundle.ts": "build / bundles, app",
  "ui-checks.ts": "runs these lists",
  "ui-dev-channel.ts": "a tool: a channel with agents to work on the UI with",
  "ui-english.ts": "repo / static",
  "ui-flicker.ts": "a tool: lists every flicker of the main flows, for a person to read",
  "ui-harness.ts": "builds what the checks open",
  "ui-history-archive-page.ts": "the page ui-history-archive.ts opens",
  "ui-keys.ts": "the classic look only, run by hand until that look goes",
  "ui-live-shell.ts": "the classic look only, run by hand until that look goes",
  "ui-page-errors.ts": "tries out page-errors.ts, run by hand when that changes",
  "ui-preload-deps.ts": "build / bundles, app",
  "ui-replies-under.ts": "perf.yml, job replies",
  "ui-upgrade.ts": "perf.yml, job upgrade",
  "ui-v2-crash.ts": "run by ui-v2-escape.ts",
  "ui-v2-undo.ts": "run by ui-v2-escape.ts",
  "ui-word-readers.ts": "repo / static",
};

export const scriptOf = (check: string): string => check.split(" ", 1)[0] ?? "";

export const asCommands = (part: Part): string => part.checks.map((check) => `bun scripts/${check}`).join("\n");

export function partNamed(name: string, parts: Readonly<Record<string, Part>> = PARTS): Part {
  const part = Object.hasOwn(parts, name) ? parts[name] : undefined;
  if (!part) throw new Error(`there is no part "${name}": ${Object.keys(parts).join(", ")}`);
  if (!part.checks.length) throw new Error(`the part "${name}" lists no checks`);
  return part;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const name = args.includes("--part") ? args[args.indexOf("--part") + 1] : undefined;
  if (name === undefined) {
    console.error(`usage: bun scripts/ui-checks.ts --part ${Object.keys(PARTS).join("|")} [--list]`);
    process.exit(2);
  }
  const part = partNamed(name);
  if (args.includes("--list")) {
    console.log(asCommands(part));
    process.exit(0);
  }
  const run = Bun.spawn(["bun", "scripts/ci-parallel.ts", "-j", String(part.atOnce)], { stdin: new Blob([asCommands(part)]), stdout: "inherit", stderr: "inherit" });
  process.exit(await run.exited);
}
