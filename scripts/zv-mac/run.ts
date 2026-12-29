import { spawn } from "node:child_process"; import fs from "node:fs"
const repo = process.cwd()
const { buildEl, DEV_BUILD } = await import(repo + "/desktop/scripts/el.ts")
const out = await buildEl({ ...DEV_BUILD, out: repo + "/desktop/release-el/zv-e2e" })
const electron = repo + "/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const env0 = { ...process.env, HOME: "/tmp/zv-e2e/home" }; fs.mkdirSync(env0.HOME, { recursive: true })
const chrome = "/tmp/zv-e2e/chromium-old"
if (!fs.existsSync(chrome)) await new Promise((r) => spawn(electron, ["/tmp/zv-e2e/mk"], { env: { ...env0, OUT: chrome }, stdio: "ignore" }).on("exit", r))
async function start(data: string, old: string, port: number, before = "") {
  const t = Date.now()
  const p = spawn(electron, [out, `--remote-debugging-port=${port}`], { env: { ...env0, KIWI_HOME: data + "/kiwi", KIWI_EL_DATA: data, KIWI_EL_UI: "/tmp/zv-e2e/ui", KIWI_EL_TEST_STORE: "1", KIWI_EL_OLD_PAGE: old }, stdio: "ignore" })
  let ws: string | undefined
  for (let i = 0; i < 100 && !ws; i++) { await wait(100); ws = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l: any[]) => l.find((x) => x.url.startsWith("app://"))?.webSocketDebuggerUrl).catch(() => undefined) }
  const took = Date.now() - t; const s = new WebSocket(ws!); await new Promise((r) => (s.onopen = r))
  let id = 0; const ev = (e: string) => new Promise<any>((r) => { const n = ++id; const on = (m: MessageEvent) => { const d = JSON.parse(m.data as string); if (d.id === n) { s.removeEventListener("message", on); r(d.result.result.value) } }; s.addEventListener("message", on); s.send(JSON.stringify({ id: n, method: "Runtime.evaluate", params: { expression: e, awaitPromise: true, returnByValue: true } })) })
  await wait(500)
  const got = { took, early: await ev("window.early"), imgs: (await ev("window.imgs"))?.map(([k, v]: any) => [k, v.at, v.files.map((f: any) => `${f.name} ${f.data.length}`)]) }
  if (before) await ev(before)
  await wait(800); const gone = new Promise((r) => p.on("exit", r)); p.kill("SIGTERM"); await gone
  const log = data + "/logs/main.log"
  console.log(JSON.stringify(got), "\n  mark:", fs.existsSync(data + "/old-page.json") && fs.readFileSync(data + "/old-page.json", "utf8").trim(), "scratch:", fs.existsSync(data + "/old-page"), "\n  log:", fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim() : "none")
}
fs.rmSync("/tmp/zv-e2e/d", { recursive: true, force: true })
const wk = process.env.WK!
console.log("CHROMIUM first"); await start("/tmp/zv-e2e/d/c", chrome, 9515)
fs.cpSync(chrome, "/tmp/zv-e2e/d/half", { recursive: true }); for (const f of fs.readdirSync("/tmp/zv-e2e/d/half/IndexedDB", { recursive: true }) as string[]) { const a = "/tmp/zv-e2e/d/half/IndexedDB/" + f; if (fs.statSync(a).isFile()) fs.writeFileSync(a, "garbage".repeat(99)) }
console.log("CHROMIUM damaged images"); await start("/tmp/zv-e2e/d/h", "/tmp/zv-e2e/d/half", 9518)
console.log("WEBKIT"); await start("/tmp/zv-e2e/d/w", wk, 9511)
fs.rmSync(out, { recursive: true, force: true })
