import Cocoa
import WebKit
class H: NSObject, WKURLSchemeHandler, WKNavigationDelegate {
  func webView(_ w: WKWebView, start t: WKURLSchemeTask) {
    let d = "<html><body>x</body></html>".data(using: .utf8)!
    t.didReceive(HTTPURLResponse(url: t.request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/html"])!)
    t.didReceive(d); t.didFinish()
  }
  func webView(_ w: WKWebView, stop t: WKURLSchemeTask) {}
  func webView(_ w: WKWebView, didFinish n: WKNavigation!) {
    let js = """
    localStorage.setItem('kiwi:drafts', JSON.stringify({a:'olá 日本 👋'})); localStorage.setItem('ui.prefs','{"muted":["x"]}'); localStorage.setItem('empty','');
    const db = await new Promise((ok, no) => { const r = indexedDB.open('kiwi-drafts', 1); r.onupgradeneeded = () => r.result.createObjectStore('files'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error) });
    await new Promise((ok, no) => { const x = db.transaction('files','readwrite'); x.objectStore('files').put({ at: 1766966400123, files: [{ name: 'a.png', mime: 'image/png', data: 'iVBORw0KGgo=' }, { name: '画像.png', mime: 'image/png', data: 'x'.repeat(300) }, { name: 'x', mime: '', data: '' }] }, 'room:{"k":"é日"}:'); x.objectStore('files').put({ files: [{ name: 'b', mime: 'image/png', data: 'AA==' }], at: 7 }, 'two'); x.oncomplete = ok; x.onerror = no });
    return location.origin
    """
    w.callAsyncJavaScript(js, arguments: [:], in: nil, in: .page) { r in print(r); DispatchQueue.main.asyncAfter(deadline: .now() + 2) { exit(0) } }
  }
}
let app = NSApplication.shared; app.setActivationPolicy(.prohibited)
let c = WKWebViewConfiguration(); c.websiteDataStore = WKWebsiteDataStore(forIdentifier: UUID(uuidString: "37a8eec1-ce19-687d-132f-e29051dca629")!); let h = H(); c.setURLSchemeHandler(h, forURLScheme: "views")
let w = WKWebView(frame: .init(x: 0, y: 0, width: 100, height: 100), configuration: c); w.navigationDelegate = h
w.load(URLRequest(url: URL(string: "views://internal/index.html")!))
DispatchQueue.main.asyncAfter(deadline: .now() + 20) { print("timeout"); exit(1) }
app.run()
