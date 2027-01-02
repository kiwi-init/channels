import AppKit
import ApplicationServices

let kinds = ["AXButton": "button", "AXCheckBox": "button", "AXRadioButton": "button", "AXTextField": "field", "AXTextArea": "field"]
let keys: [String: (CGKeyCode, CGEventFlags)] = ["enter": (36, []), "paste": (9, .maskCommand)]
var found: [(box: CGRect, field: Bool, element: AXUIElement)] = []

func note(_ line: String) {
  FileHandle.standardError.write("\(line)\n".data(using: .utf8)!)
}

func value(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
  var out: CFTypeRef?
  return AXUIElementCopyAttributeValue(e, name as CFString, &out) == .success ? out : nil
}

func box(_ e: AXUIElement) -> CGRect? {
  guard let p = value(e, kAXPositionAttribute), let s = value(e, kAXSizeAttribute) else { return nil }
  var at = CGPoint.zero
  var size = CGSize.zero
  AXValueGetValue(p as! AXValue, .cgPoint, &at)
  AXValueGetValue(s as! AXValue, .cgSize, &size)
  return CGRect(origin: at, size: size)
}

func seen(_ e: AXUIElement, _ out: inout [[String: Any]], _ depth: Int) {
  if depth > 80 { return }
  let role = value(e, kAXRoleAttribute) as? String ?? ""
  let kind = kinds[role]
  let text = value(e, kAXValueAttribute) as? String ?? ""
  let title = [kAXTitleAttribute, kAXDescriptionAttribute].compactMap { value(e, $0) as? String }.first { !$0.isEmpty } ?? (kind == nil ? text : "")
  if kind != nil || !title.isEmpty, let b = box(e), b.width > 0 {
    if let kind { found.append((box: b, field: kind == "field", element: e)) }
    out.append(["kind": kind ?? "other", "name": title, "value": kind == "field" ? text : "", "on": kind == "button" && value(e, kAXValueAttribute) as? Int == 1, "x": Int(b.minX), "y": Int(b.minY), "w": Int(b.width), "h": Int(b.height)])
  }
  for child in value(e, kAXChildrenAttribute) as? [AXUIElement] ?? [] { seen(child, &out, depth + 1) }
}

func channels() -> NSRunningApplication? {
  RunLoop.current.run(until: Date().addingTimeInterval(0.05))
  return NSWorkspace.shared.runningApplications.first { $0.bundleIdentifier == "com.kiwiinit.channels" && $0.activationPolicy == .regular }
}

func look() -> [[String: Any]] {
  guard let app = channels() else { return [] }
  app.activate()
  let root = AXUIElementCreateApplication(app.processIdentifier)
  AXUIElementSetAttributeValue(root, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
  found = []
  var out: [[String: Any]] = []
  for window in value(root, kAXWindowsAttribute) as? [AXUIElement] ?? [] { seen(window, &out, 0) }
  return out
}

func press(_ code: CGKeyCode, _ flags: CGEventFlags) {
  for down in [true, false] {
    let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
    e?.flags = flags
    e?.post(tap: .cghidEventTap)
    usleep(30000)
  }
}

func click(_ x: Int, _ y: Int) {
  guard let hit = found.last(where: { abs($0.box.midX - CGFloat(x)) <= 2 && abs($0.box.midY - CGFloat(y)) <= 2 }) else {
    note("nothing to press at \(x),\(y)")
    return
  }
  let answer = hit.field
    ? AXUIElementSetAttributeValue(hit.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    : AXUIElementPerformAction(hit.element, kAXPressAction as CFString)
  if answer != .success { note("the \(hit.field ? "field" : "button") at \(x),\(y) answered with error \(answer.rawValue)") }
}

func type(_ text: String) {
  for unit in text.utf16 {
    for down in [true, false] {
      let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
      e?.keyboardSetUnicodeString(stringLength: 1, unicodeString: [unit])
      e?.post(tap: .cghidEventTap)
      usleep(20000)
    }
  }
}

func copy(_ file: String) {
  let board = NSPasteboard.general
  board.clearContents()
  if let data = FileManager.default.contents(atPath: file) { board.setData(data, forType: .png) }
}

func shot(_ file: String) {
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  p.arguments = ["-x", file]
  try? p.run()
  p.waitUntilExit()
}

note("accessibility allowed: \(AXIsProcessTrusted()), sending keys allowed: \(CGPreflightPostEventAccess())")
while let line = readLine() {
  let ask = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] ?? [:]
  var said: Any = NSNull()
  switch ask["do"] as? String {
  case "look": said = look()
  case "click": click(ask["x"] as? Int ?? 0, ask["y"] as? Int ?? 0)
  case "type": type(ask["text"] as? String ?? "")
  case "key": if let k = keys[ask["key"] as? String ?? ""] { press(k.0, k.1) }
  case "copy": copy(ask["file"] as? String ?? "")
  case "shot": shot(ask["file"] as? String ?? "")
  default: break
  }
  let out = try! JSONSerialization.data(withJSONObject: ["ok": said])
  print(String(data: out, encoding: .utf8)!)
  fflush(stdout)
}
