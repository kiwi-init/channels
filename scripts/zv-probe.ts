import { spawn } from "node:child_process"; import fs from "node:fs"; import path from "node:path"; import os from "node:os"
import { DatabaseSync } from "node:sqlite"
import { buildEl, DEV_BUILD } from "../desktop/scripts/el.ts"
import { oldPlaces } from "../desktop/src/old-page.ts"
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const win = process.platform === "win32"
async function cdp(port: number, match: string) {
  let ws: string | undefined
  for (let i = 0; i < 300 && !ws; i++) { await wait(100); ws = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l: any[]) => { if (i === 299) console.log(l); return l.find((x) => x.url.startsWith(match))?.webSocketDebuggerUrl }).catch(() => undefined) }
  if (!ws) throw new Error("no page " + match)
  const s = new WebSocket(ws); await new Promise((r) => (s.onopen = r)); let id = 0
  return (e: string) => new Promise<any>((r) => { const n = ++id; const on = (m: MessageEvent) => { const d = JSON.parse(m.data as string); if (d.id === n) { s.removeEventListener("message", on); r(d.result?.result?.value ?? d.result?.exceptionDetails ?? d.error) } }; s.addEventListener("message", on); s.send(JSON.stringify({ id: n, method: "Runtime.evaluate", params: { expression: e, awaitPromise: true, returnByValue: true } })) })
}
const SEED = `(async()=>{localStorage.setItem('kiwi:drafts',JSON.stringify({a:'olá 日本'}));const db=await new Promise((ok,no)=>{const r=indexedDB.open('kiwi-drafts',1);r.onupgradeneeded=()=>r.result.createObjectStore('files');r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error)});await new Promise(ok=>{const x=db.transaction('files','readwrite');x.objectStore('files').put({at:9,files:[{name:'big.png',mime:'image/png',data:'A'.repeat(3000000)}]},'room:big');x.oncomplete=ok});return location.href+' '+navigator.userAgent})()`
const place = oldPlaces("com.kiwiinit.channels", "stable")[0]!
if (process.argv[2] === "seed") { console.log("seeded:", await (await cdp(9222, "views://internal"))(SEED)); await wait(3000); process.exit(0) }
console.log("place", place, fs.existsSync(place.dir))
if (fs.existsSync(place.dir)) for (const f of (fs.readdirSync(place.dir, { recursive: true }) as string[]).filter((f) => /local ?storage|indexeddb|origin$/i.test(f)).slice(0, 40)) {
  console.log("  ", f)
  if (f.endsWith("localstorage.sqlite3")) { const d = new DatabaseSync(path.join(place.dir, f)); console.log("   keys:", d.prepare("select key, typeof(value) t, length(value) n from ItemTable").all().map((r: any) => `${r.key} ${r.t} ${r.n}`).join(", ")); d.close() }
}
const ui = fs.mkdtempSync(path.join(os.tmpdir(), "ui-")); fs.writeFileSync(path.join(ui, "index.html"), '<!doctype html><title>t</title><script src="./p.js"></script>')
fs.writeFileSync(path.join(ui, "p.js"), `window.early = Object.fromEntries(Object.entries(localStorage))
window.imgs = new Promise((ok, no) => { const r = indexedDB.open("kiwi-drafts", 1); r.onupgradeneeded = () => r.result.createObjectStore("files"); r.onerror = () => no(r.error); r.onsuccess = () => { const s = r.result.transaction("files").objectStore("files"); const k = s.getAllKeys(), v = s.getAll(); v.onsuccess = () => ok(k.result.map((x, i) => [x, v.result[i].at, v.result[i].files.map((f) => f.name + " " + f.data.length)])) } })`)
const out = await buildEl({ ...DEV_BUILD, identifier: "com.kiwiinit.channels", channel: "stable" })
const electron = path.join("desktop/node_modules/electron/dist", win ? "electron.exe" : "electron")
const data = win ? path.resolve(place.dir, "../../../../..") : path.resolve(place.dir, "../../..")
for (const n of ["plain A", "plain B", 1, 2]) {
  const t = Date.now()
  const p = spawn(path.resolve(electron), [out, "--remote-debugging-port=9333", "--no-sandbox"], { env: { ...process.env, KIWI_HOME: path.join(os.tmpdir(), "kh"), KIWI_EL_UI: ui, KIWI_EL_TEST_STORE: "1", ...(typeof n === "string" ? { KIWI_EL_DATA: path.join(os.tmpdir(), n.replace(" ", "")) } : {}) }, stdio: "inherit" })
  let ended = ""; p.on("exit", (c, s) => (ended = `${c} ${s}`))
  const ev = await cdp(9333, "app://"); console.log("start", n, Date.now() - t, "ms"); await wait(1500)
  console.log("page has", JSON.stringify(await ev("window.early")), JSON.stringify(await ev("window.imgs")))
  if (ended) console.log("ENDED EARLY", ended)
  p.kill(); await wait(2500)
  console.log("mark", fs.existsSync(data + "/old-page.json") && fs.readFileSync(data + "/old-page.json", "utf8"), "scratch", fs.existsSync(data + "/old-page"))
}
for (const f of ["logs/main.log"]) if (fs.existsSync(path.join(data, f))) console.log("log:", fs.readFileSync(path.join(data, f), "utf8"))
process.exit(0)
