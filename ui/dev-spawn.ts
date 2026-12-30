import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, realpathSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import type { Plugin } from "vite"
import { readStarted, readStopped, readSwitched, spawnArgs, stopArgs, switchArgs } from "../packages/core/src/agent-start.ts"

const ROUTE = "/__kiwi/spawn"
const HARNESSES = "/__kiwi/harnesses"
const STOP = "/__kiwi/stop"
const SWITCH = "/__kiwi/switch"
const ROOT = resolve(import.meta.dirname, "..")
const START_MS = 60_000
const MAX_BODY = 8_192

type Home = { kind: "scratch" | "asked"; dir: string }

const HOME_FILES = ["config.json", "machine.json"]

function kiwiHome(asked: string): string {
  const path = asked.replace(/^~(?=$|[\\/])/, homedir())
  const refuse = (why: string): never => {
    throw new Error(`KIWI_DEV_HOME=${asked} ${why}, so nothing was started. Give the full path of a Kiwi home, such as ~/.kiwi, or leave it out for a scratch home.`)
  }
  if (!isAbsolute(path)) return refuse("isn't a full path")
  if (!HOME_FILES.every((name) => existsSync(join(path, name)))) return refuse("isn't a Kiwi home")
  const dir = realpathSync(path)
  const above = relative(dir, realpathSync(homedir()))
  if (above !== ".." && !above.startsWith(`..${sep}`) && !isAbsolute(above)) return refuse("holds your own home folder")
  return dir
}

function devHome(): Home {
  const asked = process.env.KIWI_DEV_HOME
  if (asked) return { kind: "asked", dir: kiwiHome(asked) }
  const checkout = createHash("sha256").update(ROOT).digest("hex").slice(0, 8)
  return { kind: "scratch", dir: join(homedir(), ".cache", "kiwi-ui-dev", checkout) }
}

const OWN_SETTINGS = /^(KIWI|CHANNELS)_/

function kiwi(home: Home): { argv: string[]; env: NodeJS.ProcessEnv } {
  const bin = process.env.KIWI_BIN
  const argv = bin ? [bin] : ["bun", resolve(ROOT, "src/cli/main.ts")]
  const at = { KIWI_HOME: home.dir, CHANNELS_HOME: home.dir }
  if (home.kind === "asked") return { argv, env: { ...process.env, ...at, ...(bin ? {} : { KIWI_SOURCE_HOOKS: "1" }) } }
  const plain = Object.fromEntries(Object.entries(process.env).filter(([key]) => !OWN_SETTINGS.test(key)))
  return { argv, env: { ...plain, ...at, KIWI_NO_HOOKS: "1" } }
}

function revive({ argv, env }: ReturnType<typeof kiwi>): void {
  execFile(argv[0]!, [...argv.slice(1), "run", "--revive"], { timeout: START_MS, env }, (err, stdout, stderr) => {
    const said = String(stdout).trim() || String(stderr).trim()
    if (said) console.log(`kiwi: ${said}`)
    if (err && !said) console.log(`kiwi: couldn't bring agents back: ${err.message}`)
  })
}

function body(req: IncomingMessage): Promise<string> {
  return new Promise((ok, fail) => {
    let text = ""
    req.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8")
      if (text.length > MAX_BODY) req.destroy(new Error("too big"))
    })
    req.on("end", () => ok(text))
    req.on("error", fail)
  })
}

function reply(res: ServerResponse, status: number, value: unknown): void {
  res.statusCode = status
  res.setHeader("content-type", "application/json")
  res.end(JSON.stringify(value))
}

export function devSpawn(): Plugin {
  return {
    name: "kiwi-dev-spawn",
    apply: "serve",
    configureServer(server) {
      const home = devHome()
      const { argv, env } = kiwi(home)
      if (home.kind === "asked") {
        console.log(`kiwi: using ${home.dir}, as KIWI_DEV_HOME asks, and starting its agents again`)
        revive({ argv, env })
      } else {
        mkdirSync(home.dir, { recursive: true, mode: 0o700 })
        console.log(`kiwi: using the scratch home ${home.dir}; your own agents and keys stay untouched (KIWI_DEV_HOME=~/.kiwi uses your real ones)`)
      }
      server.middlewares.use(HARNESSES, (req, res) => {
        if (req.method !== "GET" || req.headers["sec-fetch-site"] !== "same-origin") return reply(res, 403, { error: "only this dev page reads harnesses" })
        execFile(argv[0]!, [...argv.slice(1), "harnesses", "--json"], { timeout: START_MS, env }, (err, stdout) => {
          try {
            reply(res, 200, err ? [] : JSON.parse(String(stdout)))
          } catch {
            // Not the JSON kiwi harnesses prints: no harness rows, the pickers fall back to every harness.
            reply(res, 200, [])
          }
        })
      })
      server.middlewares.use(STOP, (req, res) => {
        const sameSite = req.headers.origin === `http://${req.headers.host}`
        if (req.method !== "POST" || !sameSite || !req.headers["content-type"]?.startsWith("application/json")) return reply(res, 403, { error: "only this dev page stops agents" })
        void body(req)
          .then((text) => {
            let given: unknown = null
            try {
              given = JSON.parse(text)
            } catch {
              // Not JSON: stopArgs refuses it below.
            }
            const args = stopArgs(given)
            if (!args) return reply(res, 400, { error: "that stop is missing its project or handle" })
            execFile(argv[0]!, [...argv.slice(1), ...args], { timeout: START_MS, env }, (_err, stdout, stderr) => {
              const stopped = readStopped(String(stdout))
              if (stopped) reply(res, 200, { stopped })
              else
                reply(res, 500, {
                  error:
                    String(stderr)
                      .trim()
                      .replace(/^kiwi: /, "") || "the agent didn't stop",
                })
            })
          })
          .catch(() => reply(res, 400, { error: "couldn't read the request" }))
      })
      server.middlewares.use(SWITCH, (req, res) => {
        const sameSite = req.headers.origin === `http://${req.headers.host}`
        if (req.method !== "POST" || !sameSite || !req.headers["content-type"]?.startsWith("application/json")) return reply(res, 403, { error: "only this dev page switches agents" })
        void body(req)
          .then((text) => {
            let given: unknown = null
            try {
              given = JSON.parse(text)
            } catch {
              // Not JSON: switchArgs refuses it below.
            }
            const args = switchArgs(given)
            if (!args) return reply(res, 400, { error: "that switch is missing its project, handle or harness" })
            execFile(argv[0]!, [...argv.slice(1), ...args], { timeout: START_MS, env }, (_err, stdout, stderr) => {
              const switched = readSwitched(String(stdout))
              if (switched) reply(res, 200, { switched })
              else
                reply(res, 500, {
                  error:
                    String(stderr)
                      .trim()
                      .replace(/^kiwi: /, "") || "the agent didn't switch",
                })
            })
          })
          .catch(() => reply(res, 400, { error: "couldn't read the request" }))
      })
      server.middlewares.use(ROUTE, (req, res) => {
        const sameSite = req.headers.origin === `http://${req.headers.host}`
        if (req.method !== "POST" || !sameSite || !req.headers["content-type"]?.startsWith("application/json")) return reply(res, 403, { error: "only this dev page starts agents" })
        void body(req)
          .then((text) => {
            let given: unknown = null
            try {
              given = JSON.parse(text)
            } catch {
              // Not JSON: spawnArgs refuses it below.
            }
            const args = spawnArgs(given)
            if (!args) return reply(res, 400, { error: "that start is missing its project, handle, folder, invite or harness" })
            execFile(argv[0]!, [...argv.slice(1), ...args], { timeout: START_MS, env }, (_err, stdout, stderr) => {
              const started = readStarted(String(stdout))
              if (started) reply(res, 200, started)
              else
                reply(res, 500, {
                  error:
                    String(stderr)
                      .trim()
                      .replace(/^kiwi: /, "") || "the agent didn't start",
                })
            })
          })
          .catch(() => reply(res, 400, { error: "couldn't read the request" }))
      })
    },
  }
}
