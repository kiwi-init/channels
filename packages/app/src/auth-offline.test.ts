import { afterAll, expect, test } from "bun:test";

const g = globalThis as { window?: unknown };
const was = g.window;
const realFetch = globalThis.fetch;
let online = false;
let asked = 0;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request): Promise<Response> => {
    asked++;
    if (!online) throw new TypeError("fetch failed");
    if (new URL(String(input)).origin === "https://second.example") return Response.json({ githubSignIn: false });
    return Response.json({ githubClientId: "Iv1.test", githubSignIn: true });
  },
  { preconnect: realFetch.preconnect },
);
g.window = {
  location: { search: "", hash: "", origin: "https://relay.example", hostname: "relay.example" },
  addEventListener: () => {},
  kiwi: {
    relayUrl: "https://relay.example",
    getSnapshot: () => ({ relayUrl: "https://relay.example", person: null, channels: [], computers: [], phones: [], pending: [], personalities: [] }),
    onStore: () => {},
    getToken: async () => "ghu_kept",
  },
};
const { tokenForCreate } = await import("./auth.ts");

afterAll(() => {
  g.window = was;
  globalThis.fetch = realFetch;
});

test("a relay that couldn't be asked once is asked again, not taken for one without sign-in until the app restarts", async () => {
  expect(await tokenForCreate()).toBeNull();
  const before = asked;
  online = true;
  expect(await tokenForCreate()).toBe("ghu_kept");
  expect(asked).toBe(before + 1);
  expect(await tokenForCreate()).toBe("ghu_kept");
  expect(asked).toBe(before + 1);
});

test("switching relays asks the new one what sign-in it takes instead of reusing the old answer", async () => {
  const page = g.window as { kiwi: { relayUrl: string } };
  const before = asked;
  page.kiwi.relayUrl = "https://second.example";
  try {
    expect(await tokenForCreate()).toBeNull();
    expect(asked).toBe(before + 1);
  } finally {
    page.kiwi.relayUrl = "https://relay.example";
  }
});
