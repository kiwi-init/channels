import { describe, expect, test } from "bun:test";
import { openLink } from "@kiwi/core/open-link.ts";

import { handleDeepLink, MAX_PENDING_LINKS, opensChannel, queueDeepLink, takeDeepLink } from "../desktop/src/deep-links.ts";
import { useHost } from "../desktop/src/host.ts";
import { fakeHost } from "./fake-host.ts";

const TAG = "ab".repeat(16);

describe("the links the app's main process hands to its window", () => {
  test("an invite, a message link and a well-formed open link go through", () => {
    for (const link of ["kiwi://join/mc2-abc", "kiwi://join/mc2-abc?m=12", openLink(TAG), openLink(TAG, { ask: 899 }), openLink(TAG, { task: 7 })]) expect(opensChannel(link)).toBe(link);
  });

  test("an open link that isn't exactly a channel tag and one ask or task is dropped, like any other kiwi:// link", () => {
    for (const link of [
      `kiwi://open/${TAG}?ask=1&x=2`,
      `kiwi://open/${TAG}?ask=1#x`,
      "kiwi://open/mc2-abc?ask=1",
      `kiwi://open/${TAG}/extra`,
      "kiwi://other/x",
      `${openLink(TAG)}${"?".repeat(2100)}`,
      7,
      null,
    ])
      expect([link, opensChannel(link)]).toEqual([link, null]);
  });

  test("the renderer can take every pending link in arrival order without showing the window as they queue", () => {
    const { host, did } = fakeHost();
    useHost(host);
    const links = ["kiwi://join/first", openLink(TAG, { task: 7 }), "kiwi://join/third"];
    for (const link of links) expect(queueDeepLink(link)).toBe(true);
    expect(queueDeepLink("kiwi://other/x")).toBe(false);
    expect(did).toEqual(["push deepLink", "push deepLink", "push deepLink"]);
    expect(links.map(() => takeDeepLink())).toEqual(links);
    expect(takeDeepLink()).toBeNull();
  });

  test("the queue keeps the latest pending links when it reaches its limit", () => {
    useHost(fakeHost().host);
    const links = Array.from({ length: MAX_PENDING_LINKS + 2 }, (_, i) => `kiwi://join/${i}`);
    for (const link of links) queueDeepLink(link);
    expect(links.slice(2).map(() => takeDeepLink())).toEqual(links.slice(2));
    expect(takeDeepLink()).toBeNull();
  });

  test("the Electrobun handoff still shows the window and passes the activation token", () => {
    const { host, did } = fakeHost();
    useHost({ ...host, showWindow: (token) => void did.push(`show ${token}`) });
    handleDeepLink("kiwi://join/first", "token");
    expect(did).toEqual(["push deepLink", "show token"]);
    expect(takeDeepLink()).toBe("kiwi://join/first");
  });
});
