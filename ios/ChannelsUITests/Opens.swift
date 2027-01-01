import XCTest

extension XCUIElement {
    @MainActor
    func opens(_ what: XCUIElement) -> Bool {
        tap()
        if what.waitForExistence(timeout: 10) { return true }
        if exists && isHittable { tap() }
        return what.waitForExistence(timeout: 10)
    }

    @MainActor
    func closes(_ what: XCUIElement) -> Bool {
        tap()
        if what.waitForNonExistence(timeout: 10) { return true }
        if exists && isHittable { tap() }
        return what.waitForNonExistence(timeout: 10)
    }
}
