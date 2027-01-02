import XCTest

final class TitleTests: XCTestCase {
    func testNothing() {}

    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func offTheTitleOpensWhoIsWorking() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-shot", "channel", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let pill = app.buttons["titlePill"]
        XCTAssertTrue(pill.comesUp(), "the chat title is a button")
        add(shot(app, "title pill"))

        let working = app.staticTexts["Working"]
        XCTAssertTrue(pill.opens(working), "a tap opens who is working")
        XCTAssertTrue(app.staticTexts["Rooms"].exists, "the sheet lists the rooms")
        add(shot(app, "title sheet"))
        XCTAssertTrue(app.navigationBars["channels-dev"].buttons["Done"].closes(working), "Done closes the sheet")
    }

    @MainActor
    private func shot(_ app: XCUIApplication, _ name: String) -> XCTAttachment {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        return attachment
    }
}
