import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { peekInvite } from "@kiwi/core/invite.ts"
import { PRESETS } from "@kiwi/core/presets.ts"
import * as relayModule from "@kiwi/secrets/relay.ts"
import * as storeModule from "@kiwi/channel/store.ts"
import * as appCanModule from "~/live/app-can"
import { joinCommand } from "~/live/manage"
import { openedRun, publish } from "~/live/store"
import { startRelay } from "../../../src/relay/bun.ts"
import { spawnOwned } from "../../../test/owned.ts"
import { kiwiCmd, pairComputer, setupChannel, type OwnerSetup, type PairedComputer } from "../../../test/owner.ts"

setDefaultTimeout(120_000)

const made: string[] = []
const scratch = (tag: string) => {
  const d = mkdtempSync(join(tmpdir(), `kiwi-invite-command-${tag}-`))
  made.push(d)
  return d
}

let server: ReturnType<typeof startRelay>
let relay = ""
let s: OwnerSetup
let pc: PairedComputer

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: scratch("relay") })
  relay = server.url.origin
  s = await setupChannel(relay)
  pc = await pairComputer(s.person, "smoke-box")
  await s.ownerCh.delegate({ pk: pc.machine.pk, xpk: pc.machine.xpk! }, s.person.pk)
})

afterAll(() => {
  server.stop(true)
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

function certifiedHome(): string {
  const home = scratch("home")
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, "machine.json"), JSON.stringify({ identity: pc.machine, label: "smoke-box", relay, cert: pc.cert }, null, 2))
  return home
}

function joinWith(home: string, args: string[]) {
  const p = spawnOwned(kiwiCmd(["join", ...args, "--model", "test-model", "--timeout", "60s"]), {
    cwd: scratch("work"),
    env: { ...process.env, KIWI_HOME: home, KIWI_NO_HOOKS: "1", KIWI_JOIN_POLL_MS: "100", CLAUDECODE: "", CLAUDE_CONFIG_DIR: scratch("claude"), CLAUDE_PROJECT_DIR: "" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  return Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()] as const).then(([exit, out, err]) => ({ exit, out, err }))
}

const argsOf = (line: string): string[] => {
  const tail = line.slice(line.lastIndexOf("' kiwi ") + "' kiwi ".length)
  return tail.split(" ").filter(Boolean)
}

describe("the app's add-agent command lets a fresh agent in with no click on a certified computer (#20527 box 10, T20574)", () => {
  test("the production joinCommand's own arguments, run by kiwi join, are admitted with no click by the computer's automatic approval (the app's or its daemon's, whichever comes first); the same command in a second session is refused", async () => {
    const real = { relayUrl: relayModule.relayUrl, loadMember: storeModule.loadMember, appCan: appCanModule.appCan }
    const member = { code: s.code, identity: { name: s.owner.name, pk: s.owner.pk }, access: s.access, at: 0 }
    const relaySpy = spyOn(relayModule, "relayUrl").mockReturnValue(relay)
    const canSpy = spyOn(appCanModule, "appCan").mockImplementation(async (call) => call === "mintInvite")
    const memberSpy = spyOn(storeModule, "loadMember").mockImplementation((code) => (code === s.code ? member : null))
    publish({ code: s.code, channel: { code: s.code } as never, run: { code: s.code, me: s.owner.name, isOwner: true, ch: s.ownerCh } as never })
    const line = await joinCommand(s.code, { nick: "otter" }).finally(() => {
      publish(null)
      relaySpy.mockRestore()
      memberSpy.mockRestore()
      canSpy.mockRestore()
    })
    expect([openedRun(s.code), relayModule.relayUrl === real.relayUrl, storeModule.loadMember === real.loadMember, appCanModule.appCan === real.appCan, storeModule.loadMember("other-code")]).toEqual([
      null,
      true,
      true,
      true,
      null,
    ])
    const args = argsOf(line)
    expect(args[0]).toBe("join")
    const token = args[args.indexOf("--invite") + 1]
    expect(peekInvite(token)?.room).toBe(s.roomId)

    let clicked = false
    const approve = s.ownerCh.approve.bind(s.ownerCh)
    s.ownerCh.approve = (...a: Parameters<typeof approve>) => ((clicked = true), approve(...a))
    const agents = async () => (await s.ownerCh.members()).filter((m) => m.active && m.kind === "agent")
    let joined = false
    const app = (async () => {
      const end = Date.now() + 60_000
      while (!joined && Date.now() < end) {
        await s.ownerCh.autoApprove(s.person.pk, PRESETS)
        if ((await agents()).length) break
        await Bun.sleep(150)
      }
    })()
    const first = await joinWith(certifiedHome(), args.slice(1))
    joined = true
    await app
    expect([first.exit, first.err]).toEqual([0, expect.stringContaining("joined")])
    expect(clicked).toBe(false)
    expect((await agents()).map((m) => m.display ?? null)).toEqual(["otter"])

    const second = await joinWith(certifiedHome(), args.slice(1))
    expect([second.exit, second.err]).toEqual([1, expect.stringContaining("invite already used")])
    expect(await agents()).toHaveLength(1)
  })
})
