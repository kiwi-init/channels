import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentControl, agentNew, newAgentRequestOf, ownAgentOf, ownAgents } from "../desktop/src/agents.ts";

const home = mkdtempSync(join(tmpdir(), "kiwi-da-"));
writeFileSync(join(home, "daemon.token"), "tok\n");

const got: Record<string, unknown>[] = [];
const listed = [
  { pane: "%1", window: "@1", name: "ann", dir: "/w", dead: false, activity: "working", seat: { alias: "dev", code: "mc2-dev", as: "ann", harness: "claude" } },
  { pane: "%2", window: "@2", name: "bo", dir: "/w", dead: true, activity: null, seat: null },
  { pane: "rm -rf", name: "x", dir: "/", dead: false },
];
const server = net.createServer((c) => {
  let buf = "";
  c.setEncoding("utf8");
  c.on("data", (chunk: string) => {
    buf += chunk;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const msg = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      buf = buf.slice(nl + 1);
      got.push(msg);
      const answer =
        msg.verb === "agents"
          ? { ok: true, agents: listed }
          : msg.verb === "agent-new" && msg.dir === "/gone"
            ? { ok: false, error: "/gone isn't a folder on this computer" }
            : msg.verb === "agent-new"
              ? { ok: true, placed: { pane: "%7", window: "@7" } }
              : { ok: true };
      c.write(`${JSON.stringify({ id: msg.id, ...answer })}\n`);
    }
  });
});
await new Promise<void>((resolve) => server.listen(join(home, "daemon.sock"), resolve));

afterAll(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

const asked = { code: "mc2-dev", harness: "claude", folder: "/Users/ann/www/app", nick: "nova", persona: "eyJwaW4iOnt9fQ" };

describe("New agent from the app", () => {
  test("only a channel code, a harness the daemon starts, a full path and a plain name get through", () => {
    expect(newAgentRequestOf(asked)).toEqual(asked);
    expect(newAgentRequestOf({ ...asked, persona: undefined })).toEqual({ code: "mc2-dev", harness: "claude", folder: "/Users/ann/www/app", nick: "nova" });
    for (const bad of [
      { ...asked, harness: "kimi" },
      { ...asked, harness: "bash" },
      { ...asked, folder: "www/app" },
      { ...asked, nick: "no spaces" },
      { ...asked, nick: "" },
      { ...asked, code: "mc2 dev; rm" },
      { ...asked, persona: "'$(id)'" },
      null,
      "claude",
    ])
      expect(newAgentRequestOf(bad)).toBeNull();
  });

  test("the daemon gets the channel's join line as the first prompt, named after the agent, and the app gets its pane", async () => {
    expect(await agentNew(asked, "https://channels.kiwiinit.com", home)).toEqual({ ok: true, pane: "%7" });
    const sent = got.at(-1)!;
    expect(sent).toMatchObject({ verb: "agent-new", harness: "claude", dir: "/Users/ann/www/app", name: "nova", token: "tok" });
    expect(sent.line).toBe(
      `sh -c 'k=$(command -v kiwi || echo "$HOME/.kiwi/bin/kiwi"); [ -x "$k" ] || curl -fsSL "https://channels.kiwiinit.com/install" | sh; exec "$k" "$@"' kiwi join mc2-dev --nick nova --persona eyJwaW4iOnt9fQ`,
    );
  });

  test("the owner's invite rides the join line, and the daemon is asked with the same fields as before, so an older daemon starts it too", async () => {
    const invite = "eyJ3aGF0Ijoia2l3aS1pbnZpdGUifQ";
    const bare = { code: asked.code, harness: asked.harness, folder: asked.folder, nick: asked.nick };
    expect(newAgentRequestOf({ ...bare, invite })).toEqual({ ...bare, invite });
    expect(newAgentRequestOf({ ...bare, invite: "'$(id)'" })).toBeNull();
    await agentNew(bare, "https://channels.kiwiinit.com", home);
    const before = got.at(-1)!;
    expect(await agentNew({ ...bare, invite }, "https://channels.kiwiinit.com", home)).toEqual({ ok: true, pane: "%7" });
    const sent = got.at(-1)!;
    expect(Object.keys(sent).sort()).toEqual(Object.keys(before).sort());
    expect(sent.line).toEndWith(` kiwi join mc2-dev --nick nova --invite ${invite}`);
  });

  test("a refused request says why, and one the app can't check never reaches the daemon", async () => {
    expect(await agentNew({ ...asked, folder: "/gone" }, "https://channels.kiwiinit.com", home)).toEqual({ ok: false, detail: "/gone isn't a folder on this computer" });
    const before = got.length;
    expect(await agentNew({ ...asked, harness: "bash" }, "https://channels.kiwiinit.com", home)).toEqual({ ok: false, detail: "the app asked for an agent it can't check" });
    expect(got.length).toBe(before);
  });
});

describe("the agents in Channels' own tmux", () => {
  test("the list keeps what the card needs and drops rows it can't read", async () => {
    expect(await ownAgents(home)).toEqual([
      { pane: "%1", name: "ann", dir: "/w", dead: false, activity: "working", seat: { code: "mc2-dev", as: "ann" } },
      { pane: "%2", name: "bo", dir: "/w", dead: true, activity: null, seat: null },
    ]);
    expect(ownAgentOf({ pane: "%3", name: "cy", dir: "/w", dead: false, activity: "dancing", seat: { as: 7 } })).toEqual({
      pane: "%3",
      name: "cy",
      dir: "/w",
      dead: false,
      activity: null,
      seat: null,
    });
  });

  test("stop and restart name one pane, and anything else is refused here", async () => {
    expect(await agentControl("agent-stop", "%1", home)).toEqual({ ok: true, pane: "%1" });
    expect(got.at(-1)).toMatchObject({ verb: "agent-stop", pane: "%1" });
    expect(await agentControl("agent-restart", "%1", home)).toEqual({ ok: true, pane: "%1" });
    expect(got.at(-1)).toMatchObject({ verb: "agent-restart", pane: "%1" });
    const before = got.length;
    expect(await agentControl("agent-stop", "%1; kill-server", home)).toEqual({ ok: false, detail: "that isn't a pane of Channels' own tmux" });
    expect(got.length).toBe(before);
  });
});
