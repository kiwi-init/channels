import XCTest

final class LanguageTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testPickingALanguageChangesTheAppAtOnce() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-shot", "settings", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.tabBars.buttons["You"].waitForExistence(timeout: toStart))
        let row = languageRow(app)
        XCTAssertTrue(row.waitForExistence(timeout: 5), "the Language row in You")
        add(shot(app, "language en"))

        let japanese = app.buttons["日本語"].firstMatch
        XCTAssertTrue(languageRow(app).opens(japanese), "日本語 among the choices")
        add(shot(app, "language choices"))
        XCTAssertTrue(japanese.opens(app.tabBars.buttons["あなた"]), "the tab bar is in Japanese without a restart")
        XCTAssertTrue(app.buttons["システム"].firstMatch.waitForExistence(timeout: 5), "words built in code switch too, not only SwiftUI literals")
        add(shot(app, "language ja"))

        let system = app.buttons.matching(NSPredicate(format: "label IN %@", ["System", "システム"])).firstMatch
        XCTAssertTrue(languageRow(app).opens(system), "System among the choices")
        XCTAssertTrue(system.opens(app.tabBars.buttons["You"]), "System goes back to the phone's language")
    }

    @MainActor
    func testSystemLanguageIsFollowed() throws {
        for (language, locale, tab, name) in [("pt-BR", "pt_BR", "Você", "pt-BR"), ("ja", "ja_JP", "あなた", "ja")] {
            let app = XCUIApplication()
            app.launchArguments = ["-demo", "YES", "-shot", "settings", "-language", "system", "-AppleLanguages", "(\(language))", "-AppleLocale", locale]
            app.launch()
            XCTAssertTrue(app.tabBars.buttons[tab].waitForExistence(timeout: toStart), "the app follows a phone set to \(language)")
            XCTAssertTrue(languageRow(app).waitForExistence(timeout: 5), "the Language row in \(tab)")
            add(shot(app, "system \(name) you"))
            app.terminate()
        }
    }

    @MainActor
    func testScreensInJapaneseAndPortuguese() throws {
        for (language, locale) in [("ja", "ja_JP"), ("pt-BR", "pt_BR")] {
            for screen in ["chats", "channel", "needs", "tasks"] {
                let app = XCUIApplication()
                app.launchArguments = ["-demo", "YES", "-shot", screen, "-language", "system", "-AppleLanguages", "(\(language))", "-AppleLocale", locale]
                app.launch()
                XCTAssertTrue(app.wait(for: .runningForeground, timeout: toStart), "the app opens in \(language)")
                _ = app.staticTexts.firstMatch.waitForExistence(timeout: 10)
                Thread.sleep(forTimeInterval: 1)
                add(shot(app, "\(language) \(screen)"))
                app.terminate()
            }
        }
    }

    @MainActor
    private func languageRow(_ app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: "language").firstMatch
    }

    @MainActor
    private func shot(_ app: XCUIApplication, _ name: String) -> XCTAttachment {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        return attachment
    }
}
