import { ASK_AGAIN_URL } from "./keyring-wait.ts";
import { againLink, escapeText, notePage } from "./note-page.ts";
import type { Way, Ways } from "./store-v2.ts";

export interface Unreadable {
  why: string;
  advice: string;
  file: string;
  log: string;
  ways?: Pick<Ways, "previous" | "legacy">;
}

const WAY_URLS: Record<Way, string> = {
  previous: "views://internal/kiwi-store-previous",
  legacy: "views://internal/kiwi-store-legacy",
  fresh: "views://internal/kiwi-store-fresh",
};

export const wayOf = (url: string): Way | null => (Object.keys(WAY_URLS) as Way[]).find((way) => WAY_URLS[way] === url) ?? null;

export interface Confirm {
  message: string;
  detail: string;
  go: string;
}

export function confirmFor(way: Way, legacy: string | null): Confirm | null {
  if (way === "previous") return null;
  if (way === "legacy")
    return {
      message: "Import the old app's keys?",
      detail: `They come from ${legacy ?? "the earlier Channels app"}. Channels you joined after you moved off that app won't be there, and you'll need a new invite to each.`,
      go: "Import",
    };
  return {
    message: "Start over without your old keys?",
    detail:
      "Channels opens as if it were new here, and you'll be a new person. You'll need a new invite to every channel you were in. If a backup has the missing file, cancel and put it back instead.",
    go: "Start over",
  };
}

const sentence = (s: string): string => {
  const text = s.trim().replace(/[.;:,\s]+$/, "");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
};

const changedAt = (ms: number): string => new Date(ms).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });

const choice = (href: string, label: string, hint: string, at = ""): string =>
  `<li><a class="choice" href="${href}">${escapeText(label)}</a><p>${escapeText(hint)}</p>${at ? `<code>${escapeText(at)}</code>` : ""}</li>`;

function missingPage(index: string, u: Unreadable, ways: Pick<Ways, "previous" | "legacy">, platform: NodeJS.Platform): string {
  const again = choice(ASK_AGAIN_URL, "Check for the file again", "Use this after you put the file back from a backup. It goes here:", u.file);
  const previous =
    ways.previous === null ? null : choice(WAY_URLS.previous, "Restore the previous copy", `From just before your last change, on ${changedAt(ways.previous)}. Only that change will be missing.`);
  const legacy =
    ways.legacy === null
      ? null
      : choice(WAY_URLS.legacy, "Import the old app's keys", "Brings back the keys from the earlier Channels app. Any channel you joined after switching to this one will be missing.");
  const fresh = choice(WAY_URLS.fresh, "Start over", "You'll be a new person here, and you'll need a new invite to every channel.");
  const backup = platform === "darwin" ? "If you have a backup, such as Time Machine, put the file back, then check again." : "If you have a backup, put the file back, then check again.";
  const next = previous
    ? "Restore the previous copy to get back in. Nothing changes until you choose."
    : legacy
      ? `${backup} If not, import the old app's keys.`
      : `${backup} Without one, you'll have to start over.`;
  const choices = previous ? [previous, legacy, again, fresh] : [again, legacy, fresh];
  return notePage(
    index,
    "alert",
    `<h1>Your saved keys aren't here</h1>
<p>Channels has saved channels and keys on this computer before, but the file isn't in this app's folder. Channels hasn't made a new one.</p>
<p class="next">${escapeText(next)}</p>
<ul>
${choices.filter((c) => c !== null).join("\n")}
</ul>
<details><summary>Details</summary><code>${escapeText(u.log)}</code></details>`,
  );
}

export function unreadablePage(index: string, u: Unreadable, platform: NodeJS.Platform = process.platform): string {
  if (u.ways) return missingPage(index, u, u.ways, platform);
  return notePage(
    index,
    "alert",
    `<h1>Channels can't read your keys</h1>
<p>Your channels and keys are still on this computer. Channels changes nothing there until it can read them.</p>
<p class="next">${escapeText(sentence(u.advice))}</p>
<dl>
<div><dt>Why</dt><dd>${escapeText(u.why)}</dd></div>
<div><dt>Where they are</dt><dd>${escapeText(u.file)}</dd></div>
<div><dt>Details</dt><dd>${escapeText(u.log)}</dd></div>
</dl>
${againLink(ASK_AGAIN_URL, "Try again")}`,
  );
}
