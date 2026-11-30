import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { hooksFixture } from "./hooks-fixture.ts";

setDefaultTimeout(60_000);

const pane = (agent: string, id: string) => ({ TMUX: `${join(agent, "tmux", "channels.sock")},4242,0`, TMUX_PANE: id });

const fixture = hooksFixture({ prefix: "kiwi-home-agent", sessionId: "home-session", channel: "home", transport: { kind: "direct" }, env: ({ agent }) => ({ HOME: agent, ...pane(agent, "%7") }) });
const { agent, owner, ok, hook, session } = fixture;

beforeAll(() => fixture.start());
afterAll(() => fixture.dispose());

const send = (text: string) => ok(owner, ["send", `@${fixture.me} ${text}`], { CLAUDECODE: "" });
const stopAs = (id: string, extra: Record<string, string>) => ok(agent, ["hook", "stop"], { ...session(id), HOME: agent, ...extra }, JSON.stringify({ session_id: id, cwd: agent }));

test("an agent Channels started in the home folder has its seat there: its session's Stop hook hands it the owner's message (T539)", async () => {
  await send("hello from home");
  expect(await hook("stop")).toContain("hello from home");
});

test("another session in the home folder isn't that agent, in a terminal of its own or another pane of Kiwi's tmux", async () => {
  await send("only for the agent");
  expect(await stopAs("terminal-session", {})).not.toContain("only for the agent");
  expect(await stopAs("next-pane-session", pane(agent, "%8"))).not.toContain("only for the agent");
  expect(await hook("stop")).toContain("only for the agent");
});

test("a new session in the agent's own pane, as after a restart, takes the seat back", async () => {
  await send("after the restart");
  expect(await stopAs("restarted-session", pane(agent, "%7"))).toContain("after the restart");
});
