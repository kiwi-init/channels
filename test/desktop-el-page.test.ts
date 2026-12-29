import { describe, expect, test } from "bun:test";
import path from "node:path";

import { answered, answering, bootOf, droppedPaths, fromOurPage } from "../desktop/src/el-bridge.ts";
import { fileHeaders, isPageUrl, navigation, PAGE_URL, pageHeaders, pageSearch, pageUrl, permitted, served } from "../desktop/src/el-page.ts";
import { csp } from "../desktop/src/guard.ts";

const ROOT = path.resolve("/srv/ui");

describe("the Electron page lives at one app:// URL, with its query and hash (T59)", () => {
  test("the page is index.html on app://channels, whatever its query or hash", () => {
    expect(isPageUrl(PAGE_URL)).toBe(true);
    expect(isPageUrl(`${PAGE_URL}?v2`)).toBe(true);
    expect(isPageUrl(`${PAGE_URL}?v2#/room/1`)).toBe(true);
    expect(isPageUrl(`${PAGE_URL}#settings`)).toBe(true);
  });

  test("another host, path, port, user or scheme isn't the page", () => {
    for (const url of [
      "app://other/index.html",
      "app://channels/other.html",
      "app://channels:8080/index.html",
      "app://user:pw@channels/index.html",
      "views://internal/index.html",
      "https://channels/index.html",
      "file:///srv/ui/index.html",
      "not a url",
      "",
    ])
      expect(isPageUrl(url)).toBe(false);
  });

  test("v2 is asked for in the page's query", () => {
    expect(pageUrl()).toBe(PAGE_URL);
    expect(pageUrl("v2")).toBe(`${PAGE_URL}?v2`);
    expect(pageUrl("?v2")).toBe(`${PAGE_URL}?v2`);
    expect(isPageUrl(pageUrl("v2"))).toBe(true);
  });

  test("the query carries v2 and, on Linux, the window manager the frameless window sits in (#3317)", () => {
    expect(pageSearch(true, "floating")).toBe("v2=1&wm=floating");
    expect(pageSearch(false, "tiling")).toBe("v2=0&wm=tiling");
    expect(pageSearch(true, null)).toBe("v2=1");
    expect(isPageUrl(pageUrl(pageSearch(true, "floating")))).toBe(true);
  });

  test("navigating anywhere but the page goes outside", () => {
    expect(navigation(`${PAGE_URL}?v2`)).toEqual({ kind: "page" });
    expect(navigation("https://example.com/")).toEqual({ kind: "outside", url: "https://example.com/" });
    expect(navigation("app://channels/assets/x.js")).toEqual({ kind: "outside", url: "app://channels/assets/x.js" });
  });
});

describe("app:// serves ui/dist and nothing outside it (T59)", () => {
  test("the page itself, at / or index.html", () => {
    expect(served(ROOT, PAGE_URL)).toEqual({ kind: "page" });
    expect(served(ROOT, "app://channels/")).toEqual({ kind: "page" });
    expect(served(ROOT, `${PAGE_URL}?v2`)).toEqual({ kind: "page" });
  });

  test("assets under the root, with their type", () => {
    expect(served(ROOT, "app://channels/assets/index-abc.js")).toEqual({ kind: "file", file: path.join(ROOT, "assets", "index-abc.js"), type: "text/javascript; charset=utf-8" });
    expect(served(ROOT, "app://channels/assets/app.wasm")).toMatchObject({ kind: "file", type: "application/wasm" });
    expect(served(ROOT, "app://channels/fonts/a%20b.woff2")).toEqual({ kind: "file", file: path.join(ROOT, "fonts", "a b.woff2"), type: "font/woff2" });
  });

  test("dot segments fold into the root, as the URL reads them", () => {
    expect(served(ROOT, "app://channels/../etc/passwd.txt")).toMatchObject({ file: path.join(ROOT, "etc", "passwd.txt") });
    expect(served(ROOT, "app://channels/%2e%2e/etc/passwd.txt")).toMatchObject({ file: path.join(ROOT, "etc", "passwd.txt") });
    expect(served(ROOT, "app://channels/assets/%2e%2e/%2e%2e/secret.json")).toMatchObject({ file: path.join(ROOT, "secret.json") });
  });

  test("nothing escapes the root, however it's spelled", () => {
    for (const url of ["app://channels/..%2fsecret.json", "app://channels/..%2F..%2Fsecret.json", "app://channels/a%5c..%5c..%5csecret.json", "app://channels/a%00.js", "app://channels/%E0%A4%A.js"])
      expect(served(ROOT, url)).toEqual({ kind: "missing" });
  });

  test("another host, or a file type it doesn't know, is missing", () => {
    expect(served(ROOT, "app://evil/assets/x.js")).toEqual({ kind: "missing" });
    expect(served(ROOT, "https://channels/assets/x.js")).toEqual({ kind: "missing" });
    expect(served(ROOT, "app://channels/assets/x.exe")).toEqual({ kind: "missing" });
    expect(served(ROOT, "app://channels/assets/noext")).toEqual({ kind: "missing" });
  });

  test("the page goes with the relay's CSP as a header, never cached", () => {
    const h = pageHeaders("https://relay.example.com");
    expect(h["content-security-policy"]).toBe(csp("https://relay.example.com"));
    expect(h["content-security-policy"]).toContain("connect-src 'self' https://relay.example.com wss://relay.example.com");
    expect(h["content-type"]).toBe("text/html; charset=utf-8");
    expect(h["cache-control"]).toBe("no-store");
    expect(fileHeaders("image/png")).toEqual({ "content-type": "image/png", "x-content-type-options": "nosniff" });
  });
});

describe("the page gets no permission but a sanitized clipboard write (T59)", () => {
  test("only clipboard-sanitized-write, and only for our page", () => {
    expect(permitted("clipboard-sanitized-write", "app://channels/")).toBe(true);
    expect(permitted("clipboard-sanitized-write", "https://example.com/")).toBe(false);
    for (const p of ["media", "geolocation", "notifications", "clipboard-read", "openExternal", "fullscreen", "unknown"]) expect(permitted(p, "app://channels/")).toBe(false);
  });
});

describe("Electron's bridge answers only the page's top frame (T59)", () => {
  test("a top frame on the page", () => {
    expect(fromOurPage({ url: `${PAGE_URL}?v2`, parent: null }, isPageUrl)).toBe(true);
  });

  test("a sub-frame, another URL, or no frame", () => {
    expect(fromOurPage({ url: PAGE_URL, parent: {} }, isPageUrl)).toBe(false);
    expect(fromOurPage({ url: "https://example.com/", parent: null }, isPageUrl)).toBe(false);
    expect(fromOurPage(null, isPageUrl)).toBe(false);
    expect(fromOurPage(undefined, isPageUrl)).toBe(false);
  });

  test("boot needs a snapshot and a session id", () => {
    const session = "0123456789abcdef-0123";
    expect(bootOf({ snapshot: { relayUrl: "x" }, session })).toEqual({ snapshot: { relayUrl: "x" } as never, session, carried: null });
    expect(bootOf({ snapshot: {}, session: "short" })).toBeNull();
    expect(bootOf({ session })).toBeNull();
    expect(bootOf(null)).toBeNull();
  });

  test("a call's error reaches the page as its own message", async () => {
    expect(await answering(() => 3)).toEqual({ ok: true, value: 3 });
    expect(await answering(async () => Promise.reject(new Error("that isn't a relay URL")))).toEqual({ ok: false, message: "that isn't a relay URL" });
    expect(answered<number>({ ok: true, value: 3 })).toBe(3);
    expect(() => answered({ ok: false, message: "no" })).toThrow("no");
    expect(() => answered(null)).toThrow("the app answered with nothing");
  });

  test("dropped paths are strings, capped", () => {
    expect(droppedPaths(["/a.png", 3, "", "/b.png"], 20)).toEqual(["/a.png", "/b.png"]);
    expect(droppedPaths(["/a", "/b", "/c"], 2)).toEqual(["/a", "/b"]);
    expect(droppedPaths("nope", 20)).toEqual([]);
  });
});
