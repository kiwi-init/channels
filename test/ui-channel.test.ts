import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { PAGE_URL } from "../desktop/src/eb-page.ts";
import { UI_MANIFEST_URL, UI_PREFIX, UI_RELEASE_TAG, UI_TRUSTED_KEYS } from "../desktop/src/ui-channel.ts";
import { latestTag } from "../desktop/src/update-asset.ts";

describe("the UI channel", () => {
  test("each pinned key is named by its keyId: the first 16 hex of the raw key's sha256", () => {
    expect(Object.keys(UI_TRUSTED_KEYS)).toEqual(["1e3ce6be9ab0ba18"]);
    for (const [keyId, publicKey] of Object.entries(UI_TRUSTED_KEYS)) {
      const raw = Buffer.from(publicKey, "base64url");
      expect(raw.length).toBe(32);
      expect(createHash("sha256").update(raw).digest("hex").slice(0, 16)).toBe(keyId);
    }
  });

  test("UIs are served where the window's page lives, from a release the app updater never takes", () => {
    expect(PAGE_URL.startsWith(`views://${UI_PREFIX}/`)).toBe(true);
    expect(UI_MANIFEST_URL).toBe(`https://github.com/kiwi-init/channels/releases/download/${UI_RELEASE_TAG}/manifest.json`);
    const repo = "kiwi-init/channels";
    expect(latestTag(repo, `https://github.com/${repo}/releases/tag/${UI_RELEASE_TAG}`)).toBeNull();
    expect(latestTag(repo, `https://github.com/${repo}/releases/tag/v2026.10.7`)).toBe("v2026.10.7");
  });
});
