import { describe, expect, test } from "bun:test";

import { feedTags, newestFirst, newestTag, trackOf, v2Mark, v2Offered } from "../desktop/src/update-track.ts";

const REPO = "kiwi-init/channels";
const entry = (tag: string, repo = REPO) =>
  `<entry><id>tag:github.com,2008:Repository/1/${tag}</id><link rel="alternate" type="text/html" href="https://github.com/${repo}/releases/tag/${tag}"/><title>Channels ${tag}</title></entry>`;
const feed = (...entries: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><link type="text/html" rel="alternate" href="https://github.com/${REPO}/releases"/>${entries.join("")}</feed>`;

describe("update tracks", () => {
  test("a saved choice wins; with none, a release candidate build follows candidates and a stable build follows stable", () => {
    expect(trackOf(undefined, "2026.12.0")).toBe("stable");
    expect(trackOf(undefined, "2026.12.0-rc.2")).toBe("rc");
    expect(trackOf("stable", "2026.12.0-rc.2")).toBe("stable");
    expect(trackOf("rc", "2026.12.0")).toBe("rc");
    expect(trackOf("beta", "2026.12.0")).toBe("stable");
  });

  test("release candidates offer the v2 look in both desktop shells, and --v2 offers it on any track", () => {
    expect(v2Offered("rc", [])).toBe(true);
    expect(v2Offered("stable", [])).toBe(false);
    expect(v2Offered("stable", ["--v2"])).toBe(true);
    expect(v2Mark("rc", [])).toBe('document.documentElement.dataset.v2 = "1";\n');
    expect(v2Mark("stable", [])).toBe('document.documentElement.dataset.v2 = "0";\n');
  });

  test("the releases feed gives this repo's release tags and nothing else", () => {
    expect(feedTags(REPO, feed(entry("v2026.12.0-rc.1"), entry("livewire-ui"), entry("v9.9.9", "someone/else"), entry("v2026.11.4")))).toEqual(["v2026.12.0-rc.1", "livewire-ui", "v2026.11.4"]);
    expect(feedTags(REPO, "not a feed")).toEqual([]);
  });

  test("the newest release wins, a candidate over the stable it builds on, and the stable over its own candidates", () => {
    expect(newestTag(["v2026.11.4", "v2026.12.0-rc.1", "v2026.11.3"])).toBe("v2026.12.0-rc.1");
    expect(newestTag(["v2026.12.0-rc.2", "v2026.12.0", "v2026.12.0-rc.10"])).toBe("v2026.12.0");
    expect(newestTag(["v2026.12.0-rc.2", "v2026.12.0-rc.10"])).toBe("v2026.12.0-rc.10");
  });

  test("tags are tried newest first, each once, so a tag whose release isn't published yet falls back to the one before", () => {
    expect(newestFirst(["v2026.12.8", "livewire-ui", "v2026.12.9-rc.1", "v2026.12.8-rc.3", "v2026.12.8"])).toEqual(["v2026.12.9-rc.1", "v2026.12.8", "v2026.12.8-rc.3"]);
  });

  test("the UI channel's release, other kinds of tag and anything unsafe are skipped", () => {
    expect(newestTag(["livewire-ui", "v2026.12.0-beta.1", "v2026.12.1-livewire.1", "v9.9.9/../../x", "v99.0.0'; rm -rf ~; '", "v2026.11.4"])).toBe("v2026.11.4");
    expect(newestTag([])).toBeNull();
  });
});
