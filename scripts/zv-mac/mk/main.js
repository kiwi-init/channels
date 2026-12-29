const { app, protocol, session, BrowserWindow } = require("electron")
protocol.registerSchemesAsPrivileged([{ scheme: "views", privileges: { standard: true, secure: true } }])
app.setPath("userData", process.env.OUT + "-ud"); app.dock?.hide()
app.whenReady().then(async () => {
  const s = session.fromPath(process.env.OUT); s.protocol.handle("views", () => new Response("x", { headers: { "content-type": "text/html" } }))
  const w = new BrowserWindow({ show: false, webPreferences: { session: s } }); await w.loadURL("views://internal/index.html")
  await w.webContents.executeJavaScript(`(async()=>{localStorage.setItem('kiwi:drafts',JSON.stringify({a:'olá 日本 👋'}));localStorage.setItem('ui.prefs','{"muted":["x"]}');const db=await new Promise(ok=>{const r=indexedDB.open('kiwi-drafts',1);r.onupgradeneeded=()=>r.result.createObjectStore('files');r.onsuccess=()=>ok(r.result)});await new Promise(ok=>{const x=db.transaction('files','readwrite');x.objectStore('files').put({at:9,files:[{name:'big.png',mime:'image/png',data:'A'.repeat(3000000)}]},'room:big');x.oncomplete=ok})})()`)
  s.flushStorageData(); setTimeout(() => app.quit(), 1500)
})
