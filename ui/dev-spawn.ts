import { execFile } from "node:child_process"
import type { IncomingMessage, ServerResponse } from "node:http"
import { resolve } from "node:path"
import type { Plugin } from "vite"
import { readStarted, spawnArgs } from "../packages/core/src/agent-start.ts"

const ROUTE = "/__kiwi/spawn"
const ROOT = resolve(import.meta.dirname, "..")
const START_MS = 60_000
const MAX_BODY = 8_192

function kiwi(): { argv: string[]; source: boolean } {
  if (process.env.KIWI_BIN) return { argv: [process.env.KIWI_BIN], source: false }
  return { argv: ["bun", resolve(ROOT, "src/cli/main.ts")], source: true }
}

function revive(): void {
  const { argv, source } = kiwi()
  const env = { ...process.env, ...(source ? { KIWI_SOURCE_HOOKS: "1" } : {}) }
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
      revive()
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
            const { argv, source } = kiwi()
            const env = { ...process.env, ...(source ? { KIWI_SOURCE_HOOKS: "1" } : {}) }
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
