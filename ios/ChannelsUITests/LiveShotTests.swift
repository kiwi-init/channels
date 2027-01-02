import XCTest

final class LiveShotTests: XCTestCase {
    func testNothing() {}

    @MainActor
    func offTheLiveActivityShowsTheChannel() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-lockOff", "YES", "-shot", "live", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let working = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'working'")).firstMatch
        XCTAssertTrue(working.comesUp(), "the island and Lock Screen say how many work")
        sleep(2)
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "live activity"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
