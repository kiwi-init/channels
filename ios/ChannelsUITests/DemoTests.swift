import XCTest

final class DemoTests: XCTestCase {
    @MainActor
    func testSampleChannel() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-lockOff", "YES", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.staticTexts["A sample channel. Sign in to see yours."].waitForExistence(timeout: 15))
        add(shot(app, "demo list"))

        let general = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'general'")).firstMatch
        XCTAssertTrue(general.waitForExistence(timeout: 5))
        general.tap()
        let composer = NSPredicate(format: "placeholderValue == 'Message'")
        let field = app.textViews.matching(composer).firstMatch.exists ? app.textViews.matching(composer).firstMatch : app.textFields.matching(composer).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5), "the chat's message field")
        field.tap()
        field.typeText("hello")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["hello"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Not Delivered"].exists, "a send in the sample looks sent")
        add(shot(app, "demo send"))

        app.navigationBars.buttons.firstMatch.tap()
        app.buttons["Sign In"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Look Around First"].waitForExistence(timeout: 5))
        add(shot(app, "back to sign in"))
    }

    @MainActor
    func testSampleOffersNoLinkAgain() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-lockOff", "YES", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.staticTexts["A sample channel. Sign in to see yours."].waitForExistence(timeout: 15))
        app.buttons["You"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Relay"].waitForExistence(timeout: 5), "the You screen")
        add(shot(app, "demo you"))
        XCTAssertFalse(app.buttons["Link Again"].exists, "the sample can't link, so it doesn't offer to")
    }

    @MainActor
    func testStepCard() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-lockOff", "YES", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let general = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'general'")).firstMatch
        XCTAssertTrue(general.waitForExistence(timeout: 15))
        general.tap()
        XCTAssertTrue(app.staticTexts["A step for you"].waitForExistence(timeout: 5), "the sample's step card")
        XCTAssertTrue(app.staticTexts["bun run sign"].exists, "the step's command")
        add(shot(app, "demo step"))

        let done = app.buttons["Done"].firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 5), "the step's Done")
        done.tap()
        XCTAssertTrue(app.staticTexts["Couldn't send · Try again"].waitForExistence(timeout: 5), "Done went to the engine, which the sample refuses")
        XCTAssertTrue(done.isEnabled, "the step stays open to try again")
        add(shot(app, "demo step refused"))
    }

    @MainActor
    func testWhereThingsStand() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-standOpen", "YES", "-lockOff", "YES", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let general = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'general'")).firstMatch
        XCTAssertTrue(general.waitForExistence(timeout: 15))
        general.tap()
        let head = app.buttons["The phone release is one review away."]
        XCTAssertTrue(head.waitForExistence(timeout: 5), "the lead's last report shows at once")
        XCTAssertTrue(app.staticTexts["Where things stand"].exists, "the page says what it is")
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '**'")).firstMatch.exists, "no raw markdown")
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '@'")).firstMatch.exists, "names, not handles")
        add(shot(app, "stand page"))

        head.tap()
        let composer = NSPredicate(format: "placeholderValue == 'Message'")
        let field = app.textViews.matching(composer).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5) || app.textFields.matching(composer).firstMatch.exists, "a tap on a line goes back into the chat")
        XCTAssertFalse(head.exists, "the page is gone")
        add(shot(app, "stand back"))
    }

    @MainActor
    func testLongGeneralOpens() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-demoLong", "YES", "-lockOff", "YES", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let general = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'general'")).firstMatch
        XCTAssertTrue(general.waitForExistence(timeout: 15))
        general.tap()
        let composer = NSPredicate(format: "placeholderValue == 'Message'")
        let view = app.textViews.matching(composer).firstMatch
        let field = view.waitForExistence(timeout: 10) ? view : app.textFields.matching(composer).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5), "a #general of 300 long messages opens, as a real one does")
        field.tap()
        field.typeText("still here")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["still here"].waitForExistence(timeout: 10), "the chat answers after opening")
        add(shot(app, "long general"))
    }

    @MainActor
    func testAnApprovalOfAChangedReviewSendsNothingAndTheNextPressCounts() throws {
        let app = try reviewThatMoves()
        let approve = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Approve'")).firstMatch
        XCTAssertTrue(approve.waitForExistence(timeout: 5), "the review card")
        approve.tap()
        XCTAssertTrue(app.staticTexts[Self.changed].waitForExistence(timeout: 5), "the card says what changed")
        XCTAssertTrue(text(app, "round 2 at bbbbbbbbb").exists, "and shows the round that is open now")
        add(shot(app, "review changed"))
        approve.tap()
        XCTAssertTrue(approve.waitForNonExistence(timeout: 5), "the next press counts")
        add(shot(app, "review approved"))
    }

    @MainActor
    func testSendingBackAChangedReviewKeepsTheWordsAndTheNextPressCounts() throws {
        let app = try reviewThatMoves()
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'Send back'")).firstMatch.tap()
        let field = app.descendants(matching: .any).matching(identifier: "composer").firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5), "the composer")
        field.tap()
        field.typeText("add a test")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts[Self.changed].waitForExistence(timeout: 5), "the composer says what changed")
        XCTAssertEqual(field.value as? String, "add a test", "the words are still there")
        add(shot(app, "send back changed"))
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Ready for your review"].waitForNonExistence(timeout: 5), "the next press counts")
        XCTAssertFalse(app.staticTexts[Self.changed].exists, "and the old news is gone")
    }

    private static let changed = "Nothing was sent. T14 is now in round 2 at bbbbbbbbb. Check it and press again."

    @MainActor
    private func text(_ app: XCUIApplication, _ part: String) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label ENDSWITH %@", part)).firstMatch
    }

    @MainActor
    private func reviewThatMoves() throws -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-reviewMoves", "YES", "-lockOff", "YES", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let general = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'general'")).firstMatch
        XCTAssertTrue(general.waitForExistence(timeout: 15))
        general.tap()
        XCTAssertTrue(text(app, "round 1 at aaaaaaaaa").waitForExistence(timeout: 10), "the card shows the round and its commit")
        return app
    }

    @MainActor
    private func shot(_ app: XCUIApplication, _ name: String) -> XCTAttachment {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        return attachment
    }
}
