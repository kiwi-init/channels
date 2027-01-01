import XCTest

let toStart: TimeInterval = 60

struct SecondTaps {
    static let allowed = 2
    @MainActor static var thisRun = SecondTaps()

    private var buttons: [String] = []

    mutating func add(_ label: String) -> String? {
        let name = String(label.prefix { $0 != "," && $0 != "\n" })
        defer { buttons.append(name) }
        if buttons.contains(name) { return "\"\(name)\" needed a second tap twice in this run, so the button doesn't always work" }
        if buttons.count >= Self.allowed { return "\"\(name)\" is one button too many that needed a second tap in this run, after \(buttons)" }
        return nil
    }
}

extension XCUIElement {
    @MainActor
    func comesUp() -> Bool {
        let start = Date.now
        let there = waitForExistence(timeout: toStart)
        let seconds = Date.now.timeIntervalSince(start)
        if seconds > 15 { print("SLOW START \(Int(seconds)) s") }
        return there
    }

    @MainActor
    func goes(within seconds: TimeInterval) -> Bool {
        waitForNonExistence(timeout: seconds) || !exists
    }

    @MainActor
    func opens(_ what: XCUIElement, file: StaticString = #filePath, line: UInt = #line) -> Bool {
        tap()
        if what.waitForExistence(timeout: 10) { return true }
        tapAgain(file, line)
        return what.waitForExistence(timeout: 10)
    }

    @MainActor
    func closes(_ what: XCUIElement, file: StaticString = #filePath, line: UInt = #line) -> Bool {
        tap()
        if what.goes(within: 10) { return true }
        tapAgain(file, line)
        return what.goes(within: 10)
    }

    @MainActor
    private func tapAgain(_ file: StaticString, _ line: UInt) {
        guard exists && isHittable else { return }
        print("SECOND TAP \(label)")
        let tooMany = SecondTaps.thisRun.add(label)
        tap()
        if let tooMany { XCTFail(tooMany, file: file, line: line) }
    }
}
