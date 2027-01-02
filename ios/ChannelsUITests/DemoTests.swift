import XCTest

final class DemoTests: XCTestCase {
    @MainActor
    func testWay1Short1() async throws {
        continueAfterFailure = true
        print("TYPING way 1 Short 1")
        try await typeAndWatch(["-way", "1"])
    }

    @MainActor
    func testWay1Short2() async throws {
        continueAfterFailure = true
        print("TYPING way 1 Short 2")
        try await typeAndWatch(["-way", "1"])
    }

    @MainActor
    func testWay2Short1() async throws {
        continueAfterFailure = true
        print("TYPING way 2 Short 1")
        try await typeAndWatch(["-way", "2"])
    }

    @MainActor
    func testWay2Short2() async throws {
        continueAfterFailure = true
        print("TYPING way 2 Short 2")
        try await typeAndWatch(["-way", "2"])
    }

    @MainActor
    func testWay3Short1() async throws {
        continueAfterFailure = true
        print("TYPING way 3 Short 1")
        try await typeAndWatch(["-way", "3"])
    }

    @MainActor
    func testWay3Short2() async throws {
        continueAfterFailure = true
        print("TYPING way 3 Short 2")
        try await typeAndWatch(["-way", "3"])
    }

    @MainActor
    func testWay0Busy1() async throws {
        continueAfterFailure = true
        print("TYPING way 0 Busy 1")
        try await typeAndWatch(["-way", "0", "-busy", "YES"])
    }

    @MainActor
    func testWay0Busy2() async throws {
        continueAfterFailure = true
        print("TYPING way 0 Busy 2")
        try await typeAndWatch(["-way", "0", "-busy", "YES"])
    }

    @MainActor
    func testWay1Busy1() async throws {
        continueAfterFailure = true
        print("TYPING way 1 Busy 1")
        try await typeAndWatch(["-way", "1", "-busy", "YES"])
    }

    @MainActor
    func testWay1Busy2() async throws {
        continueAfterFailure = true
        print("TYPING way 1 Busy 2")
        try await typeAndWatch(["-way", "1", "-busy", "YES"])
    }

    @MainActor
    func testWay2Busy1() async throws {
        continueAfterFailure = true
        print("TYPING way 2 Busy 1")
        try await typeAndWatch(["-way", "2", "-busy", "YES"])
    }

    @MainActor
    func testWay2Busy2() async throws {
        continueAfterFailure = true
        print("TYPING way 2 Busy 2")
        try await typeAndWatch(["-way", "2", "-busy", "YES"])
    }

    @MainActor
    func testWay3Busy1() async throws {
        continueAfterFailure = true
        print("TYPING way 3 Busy 1")
        try await typeAndWatch(["-way", "3", "-busy", "YES"])
    }

    @MainActor
    func testWay3Busy2() async throws {
        continueAfterFailure = true
        print("TYPING way 3 Busy 2")
        try await typeAndWatch(["-way", "3", "-busy", "YES"])
    }

    @MainActor
    func offSampleChannel() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-lockOff", "YES", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.staticTexts["A sample channel. Sign in to see yours."].comesUp())
        add(shot(app, "demo list"))

        let general = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'general'")).firstMatch
        XCTAssertTrue(general.waitForExistence(timeout: 5))
        let field = box(app)
        XCTAssertTrue(general.opens(field), "the chat's message field")
        XCTAssertEqual(field.placeholderValue, "Message")
        field.tap()
        field.typeText("hello")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["hello"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Not Delivered"].exists, "a send in the sample looks sent")
        add(shot(app, "demo send"))

        let signIn = app.buttons["Sign In"].firstMatch
        XCTAssertTrue(app.navigationBars.buttons.firstMatch.opens(signIn))
        XCTAssertTrue(signIn.opens(app.buttons["Look Around First"]))
        add(shot(app, "back to sign in"))
    }

    @MainActor
    func offSampleOffersNoLinkAgain() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-lockOff", "YES", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.staticTexts["A sample channel. Sign in to see yours."].comesUp())
        XCTAssertTrue(app.buttons["You"].firstMatch.opens(app.staticTexts["Relay"]), "the You screen")
        add(shot(app, "demo you"))
        XCTAssertFalse(app.buttons["Link Again"].exists, "the sample can't link, so it doesn't offer to")
    }

    @MainActor
    func offStepCard() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-lockOff", "YES", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let general = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'general'")).firstMatch
        XCTAssertTrue(general.comesUp())
        XCTAssertTrue(general.opens(app.staticTexts["A step for you"]), "the sample's step card")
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
    func offWhereThingsStand() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-standOpen", "YES", "-lockOff", "YES", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let general = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'general'")).firstMatch
        XCTAssertTrue(general.comesUp())
        let head = app.buttons["The phone release is one review away."]
        XCTAssertTrue(general.opens(head), "the lead's last report shows at once")
        XCTAssertTrue(app.staticTexts["Where things stand"].exists, "the page says what it is")
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '**'")).firstMatch.exists, "no raw markdown")
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '@'")).firstMatch.exists, "names, not handles")
        add(shot(app, "stand page"))

        XCTAssertTrue(head.opens(box(app)), "a tap on a line goes back into the chat")
        XCTAssertFalse(head.exists, "the page is gone")
        add(shot(app, "stand back"))
    }

    @MainActor
    func offAConversationForTwo() throws {
        let app = try twoPeople()
        XCTAssertTrue(
            app.staticTexts["From here on, new messages are sent to you and Ana alone"].comesUp(), "the line between open and closed messages")
        let everyone = everyoneReads(app)
        XCTAssertEqual(everyone.count, 1, "the open question's card says who reads the answer")
        add(shot(app, "two people"))

        answerAna(app)
        let last = app.staticTexts["Take your time."].firstMatch
        XCTAssertTrue(last.waitForExistence(timeout: 5), "the last message")
        let lowest = everyone.allElementsBoundByIndex.map(\.frame.minY).max() ?? 0
        XCTAssertGreaterThan(lowest, last.frame.maxY, "the line above the box says who reads the answer")
        add(shot(app, "two people answer"))
    }

    @MainActor
    func offAnAnswerToAPersonWithoutARoomSaysWhoReadsIt() throws {
        let app = try twoPeople(["-noRoom", "YES"])
        XCTAssertTrue(app.staticTexts["Which day do we ship?"].comesUp(), "the question")
        XCTAssertEqual(everyoneReads(app).count, 0, "nothing is said before an answer")
        answerAna(app)
        XCTAssertTrue(everyoneReads(app).firstMatch.waitForExistence(timeout: 5), "the line above the box says who reads the answer")
        add(shot(app, "two people no room"))
    }

    @MainActor
    func offAFirstLineToAPersonAndTheConversationInTheList() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).json")
        let app = try twoPeople(["-noRoom", "YES", "-firstLine", "YES", "-cardLog", log.path])
        XCTAssertTrue(box(app).comesUp(), "a conversation with a person has a box")
        XCTAssertEqual(box(app).placeholderValue, "Message Ana")
        XCTAssertEqual(everyoneReads(app).count, 0, "a line to a person isn't open, so nothing is said")
        add(shot(app, "two people box"))
        box(app).tap()
        box(app).typeText("Tuesday is fine")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Tuesday is fine"].waitForExistence(timeout: 5))
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Ana'")).firstMatch
        XCTAssertTrue(app.navigationBars.buttons.firstMatch.opens(row), "the conversation is in the list")
        XCTAssertTrue(row.label.contains("Needs you: Which day do we ship?"), "with the question that waits there")
        add(shot(app, "two people list"))
        XCTAssertTrue(row.opens(app.staticTexts["The release notes are ready."]), "and opens from there")

        let line = try XCTUnwrap(try sends(log).first)
        XCTAssertEqual(line["place"] as? String, "dm:ana~jow")
        let to = (line["line"] as? [String: Any])?["to"] as? [String: Any]
        XCTAssertEqual(to?["pk"] as? String, "ana-key", "the line says who it is for, which is checked right before it goes out")
        XCTAssertEqual(to?["person"] as? Bool, true)
    }

    @MainActor
    func offAPersonWhoLeftHasNoBoxButCanStillBeAnswered() throws {
        let app = try twoPeople(["-noRoom", "YES", "-hasLeft", "YES"])
        let why = app.staticTexts["Ana isn't in the channel any more, so you can't write here."]
        XCTAssertTrue(why.comesUp(), "a sentence stands in place of the box")
        XCTAssertFalse(box(app).exists)
        add(shot(app, "two people left"))
        answerAna(app)
        XCTAssertFalse(why.exists, "a question that is open brings the box")
    }

    @MainActor
    func offARefusedLineIsKeptAndEveryTryIsTheSameLine() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).json")
        let refused = ["-noRoom", "YES", "-firstLineRefused", "YES", "-cardLog", log.path]
        let app = try twoPeople(refused)
        let why = app.staticTexts["Ana's app is too old for direct messages like this and has to be updated first, so nothing was sent."]
        XCTAssertTrue(why.comesUp(), "the reason stands at the line")
        XCTAssertTrue(app.staticTexts["Not Delivered"].exists)
        add(shot(app, "two people refused"))
        app.terminate()

        let later = try twoPeople(refused + ["-openAgain", "YES"])
        XCTAssertTrue(later.staticTexts["Tuesday is fine"].comesUp(), "the line is still there after the app was closed")
        XCTAssertTrue(later.images["unsentPhoto"].firstMatch.exists, "with its picture")
        XCTAssertEqual(try sends(log).count, 1, "nothing goes out by itself")
        add(shot(later, "line kept"))
        let again = later.buttons["Try Again"].firstMatch
        XCTAssertTrue(later.buttons["Not delivered"].firstMatch.opens(again), "the line can be tried again")
        again.tap()
        XCTAssertTrue(later.staticTexts["Not Delivered"].goes(within: 5), "the second try goes out")
        let tries = try sends(log)
        XCTAssertEqual(tries.map { $0["body"] as? String }, ["Tuesday is fine", "Tuesday is fine"])
        let photos = tries.map { ($0["imgs"] as? [[String: Any]])?.map { $0["data"] as? String } }
        XCTAssertEqual(photos[0]?.count, 1, "the picture goes with the line")
        XCTAssertEqual(photos[0], photos[1], "both tries carry the same picture")
        let people = tries.map { (($0["line"] as? [String: Any])?["to"] as? [String: Any])?["pk"] as? String }
        XCTAssertEqual(people, ["ana-key", "ana-key"], "both tries are meant for the same person")
        let ids = tries.map { ($0["line"] as? [String: Any])?["id"] as? String }
        XCTAssertNotNil(ids[0])
        XCTAssertEqual(ids[0], ids[1], "both tries are the same line")
        later.terminate()

        let last = try twoPeople(refused + ["-openAgain", "YES"])
        XCTAssertTrue(last.staticTexts["Which day do we ship?"].comesUp())
        XCTAssertFalse(last.staticTexts["Tuesday is fine"].exists, "a line that went out isn't kept")
    }

    @MainActor
    func offARefusedAnswerStaysWithItsQuestion() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).json")
        let app = try answerAndLeave("refused", ["-cardLog", log.path])
        XCTAssertTrue(app.staticTexts["Not sent: no connection"].waitForExistence(timeout: toStart), "the reason stands above the box")
        try holdsTheAnswer(app)
        add(shot(app, "two people answer back"))

        try answerTheLast(app)
        let waiting = app.buttons["answerNotSent"].firstMatch
        XCTAssertTrue(waiting.waitForExistence(timeout: 5), "the refused answer waits beside another question")
        XCTAssertNotEqual(box(app).value as? String, "Tuesday", "its words aren't under the other question")
        XCTAssertEqual(app.images.matching(identifier: "attached").count, 0, "nor is its picture")
        XCTAssertTrue(waiting.opens(question(app)))
        try holdsTheAnswer(app)
        app.terminate()

        let retry = sign()
        let later = try whileAway("refused", ["-openAgain", "YES", "-cardLog", log.path, "-retryWith", retry.path])
        XCTAssertTrue(later.staticTexts["Not sent: no connection"].waitForExistence(timeout: toStart), "the reason is still there after the app was closed")
        try holdsTheAnswer(later)
        later.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(later.buttons["Remove"].firstMatch.goes(within: 5), "no picture can be taken out while the answer is out")
        XCTAssertEqual(box(later).value as? String, "Tuesday", "the box shows the answer that is out")
        XCTAssertFalse(box(later).isEnabled, "and takes no words")
        XCTAssertFalse(later.buttons["Add photos"].firstMatch.isEnabled, "nor pictures")
        add(shot(later, "two people retry"))
        try Data().write(to: retry)
        XCTAssertTrue(question(later).goes(within: 10), "the second try goes out")
        later.terminate()
        let tries = try sends(log)
        XCTAssertEqual(tries.map { $0["op"] as? String }, ["answer", "answer"], "the picture goes inside the answer")
        XCTAssertEqual(tries.map { $0["seq"] as? Int }, [902, 902], "to its own question")
        XCTAssertEqual(tries.map { $0["text"] as? String }, ["Tuesday", "Tuesday"])
        let photos = tries.map { ($0["imgs"] as? [[String: Any]])?.map { $0["data"] as? String } }
        XCTAssertEqual(photos[0]?.count, 1)
        XCTAssertEqual(photos[0], photos[1], "both tries carry the same picture")
        let ids = tries.map { ($0["line"] as? [String: Any])?["id"] as? String }
        XCTAssertNotNil(ids[0])
        XCTAssertEqual(ids[0], ids[1], "both tries are the same answer")
        let people = tries.map { (($0["line"] as? [String: Any])?["to"] as? [String: Any])?["pk"] as? String }
        XCTAssertEqual(people, ["ana-key", "ana-key"], "both are meant for the person who asked, whoever has the name now")
        try nothingIsKept()
    }

    private func sign() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    }

    @MainActor
    private func question(_ app: XCUIApplication) -> XCUIElement {
        app.staticTexts["Ana: Which day do we ship?"].firstMatch
    }

    @MainActor
    private func slots(_ app: XCUIApplication) -> XCUIElementQuery {
        app.descendants(matching: .any).matching(identifier: "loadingPhoto")
    }

    @MainActor
    private func pictures(_ app: XCUIApplication) -> XCUIElementQuery {
        app.images.matching(identifier: "attached")
    }

    @MainActor
    func offAPictureStaysWithItsAnswer() throws {
        let photo = sign()
        let app = try whileAway("refused", ["-openAgain", "YES", "-answerOut", "YES", "-photoWith", photo.path])
        try holdsTheAnswer(app)
        XCTAssertTrue(app.buttons["Add photos"].firstMatch.opens(slots(app).firstMatch), "a picture that is loading has its own place")
        XCTAssertFalse(app.buttons["Send"].firstMatch.isEnabled, "sending waits for it")
        add(shot(app, "two people photo loading"))

        try answerTheLast(app)
        XCTAssertTrue(question(app).goes(within: 5), "another question is open")
        XCTAssertEqual(slots(app).count, 0, "and isn't held up")
        XCTAssertTrue(app.buttons["Send"].firstMatch.isEnabled)
        try Data().write(to: photo)
        sleep(2)
        XCTAssertEqual(box(app).value as? String, "my own line")
        XCTAssertEqual(pictures(app).count, 0, "the picture isn't for this one")
        XCTAssertTrue(app.buttons["answerNotSent"].firstMatch.opens(question(app)))
        XCTAssertEqual(pictures(app).count, 2, "it is with the answer it was picked for")
        XCTAssertTrue(app.buttons["Send"].firstMatch.isEnabled)
        app.terminate()
    }

    @MainActor
    func offLookingAtAPictureTakesNothingFromTheBox() throws {
        let photo = sign()
        let app = try whileAway("refused", ["-openAgain", "YES", "-withPicture", "YES", "-photoWith", photo.path])
        try answerTheLast(app)
        let plus = app.buttons["Add photos"].firstMatch
        XCTAssertTrue(plus.waitForExistence(timeout: 5))
        XCTAssertTrue(plus.opens(slots(app).firstMatch))
        XCTAssertTrue(plus.opens(slots(app).element(boundBy: 1)), "two pictures are loading")
        let close = app.buttons["Close"].firstMatch
        XCTAssertTrue(app.buttons["picture"].firstMatch.opens(close), "the picture from the conversation fills the screen")
        XCTAssertTrue(close.closes(close))
        XCTAssertEqual(slots(app).count, 2, "both are still loading")
        try Data().write(to: photo)
        XCTAssertTrue(slots(app).firstMatch.goes(within: 10))
        XCTAssertEqual(pictures(app).count, 2, "both are in the box")
        app.terminate()
    }

    @MainActor
    private func whileAway(_ how: String, _ more: [String] = []) throws -> XCUIApplication {
        let app = try twoPeople(["-noRoom", "YES", "-answerWhileAway", how] + more)
        XCTAssertTrue(app.staticTexts["Which day do we ship?"].firstMatch.comesUp(), "the question")
        return app
    }

    @MainActor
    private func answerAndLeave(_ how: String, _ more: [String] = []) throws -> XCUIApplication {
        let back = sign()
        let app = try whileAway(how, ["-backWith", back.path] + more)
        answerAna(app)
        box(app).tap()
        box(app).typeText("Tuesday")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(box(app).goes(within: 10), "the conversation is closed while the answer is out")
        try Data().write(to: back)
        return app
    }

    @MainActor
    private func box(_ app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: "composer").firstMatch
    }

    @MainActor
    private func typeAtTheEnd(_ app: XCUIApplication, _ text: String) {
        box(app).tap()
        box(app).coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)).tap()
        box(app).typeText(text)
    }

    @MainActor
    private func holdsTheAnswer(_ app: XCUIApplication) throws {
        XCTAssertTrue(question(app).waitForExistence(timeout: toStart), "the box shows the question")
        XCTAssertEqual(box(app).value as? String, "Tuesday", "the words are back")
        XCTAssertEqual(app.images.matching(identifier: "attached").count, 1, "the picture is back once")
        XCTAssertFalse(app.staticTexts["Not Delivered"].exists, "and stands nowhere else")
    }

    @MainActor
    private func nothingIsKept() throws {
        let last = try whileAway("refused", ["-openAgain", "YES"])
        XCTAssertFalse(question(last).waitForExistence(timeout: 3), "nothing is kept any more")
        XCTAssertNotEqual(box(last).value as? String, "Tuesday")
        XCTAssertFalse(last.staticTexts["Not Delivered"].exists)
        last.terminate()
    }

    @MainActor
    func offKeptLinesStayWithTheirAccountAndChannel() throws {
        try keepALine("oddPhoto")
        XCTAssertFalse(try keptLine("keyShut"), "a key that can't be read now shows nothing")
        XCTAssertTrue(try keptLine("hidden"), "the line is back at the next start, also when its channel was hidden")
        XCTAssertFalse(try keptLine("left"), "a channel left for good takes its lines")
        XCTAssertFalse(try keptLine("again"), "and they are gone")

        try keepALine("photo")
        XCTAssertFalse(try keptLine("otherAccount"), "another account never sees the line")
        XCTAssertFalse(try keptLine("again"), "and it is gone")

        try keepALine("photo")
        XCTAssertFalse(try keptLine("keyGone"), "a sign-out cut short after its first step leaves nothing to read")
        XCTAssertFalse(try keptLine("again"), "and the line is gone")
    }

    @MainActor
    private func keepALine(_ start: String) throws {
        let app = try twoPeople(["-noRoom", "YES", "-firstLineRefused", "YES", "-keptStart", start])
        XCTAssertTrue(app.staticTexts["Not Delivered"].comesUp(), "the line was refused")
        app.terminate()
    }

    @MainActor
    private func keptLine(_ start: String) throws -> Bool {
        let app = try twoPeople(["-noRoom", "YES", "-firstLineRefused", "YES", "-openAgain", "YES", "-keptStart", start])
        XCTAssertTrue(app.staticTexts["Which day do we ship?"].comesUp(), "the conversation")
        let line = app.staticTexts["Tuesday is fine"].exists
        XCTAssertEqual(app.images["unsentPhoto"].firstMatch.exists, line, "a line and its picture stay together")
        app.terminate()
        return line
    }

    private func sends(_ log: URL) throws -> [[String: Any]] {
        try String(contentsOf: log, encoding: .utf8).split(separator: "\n").compactMap { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
    }

    @MainActor
    func offLongGeneralOpens() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-demoLong", "YES", "-lockOff", "YES", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let general = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'general'")).firstMatch
        XCTAssertTrue(general.comesUp())
        let field = box(app)
        XCTAssertTrue(general.opens(field), "a #general of 300 long messages opens, as a real one does")
        field.tap()
        field.typeText("still here")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["still here"].waitForExistence(timeout: 10), "the chat answers after opening")
        add(shot(app, "long general"))
    }

    @MainActor
    func offAnApprovalOfAChangedReviewSendsNothingAndTheNextPressCounts() throws {
        let app = try reviewThatMoves()
        let approve = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Approve'")).firstMatch
        XCTAssertTrue(approve.waitForExistence(timeout: 5), "the review card")
        approve.tap()
        XCTAssertTrue(app.staticTexts[Self.changed].waitForExistence(timeout: 5), "the card says what changed")
        XCTAssertTrue(text(app, "round 2 at bbbbbbbbb").exists, "and shows the round that is open now")
        add(shot(app, "review changed"))
        approve.tap()
        XCTAssertTrue(approve.goes(within: 5), "the next press counts")
        add(shot(app, "review approved"))
    }

    @MainActor
    func offSendingBackAChangedReviewKeepsTheWordsAndTheNextPressCounts() throws {
        let app = try reviewThatMoves()
        XCTAssertTrue(asksForTheReason(app), "the composer")
        let field = box(app)
        field.tap()
        field.typeText("add a test")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts[Self.changed].waitForExistence(timeout: 5), "the composer says what changed")
        XCTAssertEqual(field.value as? String, "add a test", "the words are still there")
        add(shot(app, "send back changed"))
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Ready for your review"].goes(within: 5), "the next press counts")
        XCTAssertFalse(app.staticTexts[Self.changed].exists, "and the old news is gone")
    }

    @MainActor
    func offWhatTheCardReportsIsWhatTheRuleIsCheckedWith() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("cards-\(UUID().uuidString).jsonl")
        defer { try? FileManager.default.removeItem(at: log) }
        let app = try reviewThatMoves(log, ["-reviewNew", "YES"])
        let steps = try fixture()
        XCTAssertTrue(settles(log, "card thread 1 shown"), "the card is on the screen")
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(settles(log, "card thread 1 hidden"), "another app is in front")
        app.activate()
        XCTAssertTrue(settles(log, "card thread 1 shown"), "back in the app")
        let close = app.navigationBars["channels-dev"].buttons["Done"]
        XCTAssertTrue(app.buttons["titlePill"].opens(close))
        XCTAssertTrue(settles(log, "card thread 1 hidden"), "a sheet covers the card")
        XCTAssertTrue(close.closes(close))
        XCTAssertTrue(settles(log, "card thread 1 shown"), "the sheet is gone")
        let before = try reported(log).count
        let approve = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Approve'")).firstMatch
        approve.tap()
        XCTAssertTrue(reports(log, before + 2), "the refused press, and the card says again that it is there")
        approve.tap()
        XCTAssertTrue(app.staticTexts[Self.changed].waitForExistence(timeout: 5), "the card says what changed")
        XCTAssertTrue(reports(log, before + 5), "the card shows the new round")
        approve.tap()
        XCTAssertTrue(reports(log, before + 6), "the last press")
        add(XCTAttachment(contentsOfFile: log))
        let places = ["shown", "hidden", "shown", "hidden", "shown"].map { "card thread 1 \($0)" }
        XCTAssertEqual(try places + reported(log).dropFirst(before).prefix(6), steps)
    }

    @MainActor
    func offACardScrolledAwayIsNotOnTheScreen() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("cards-\(UUID().uuidString).jsonl")
        defer { try? FileManager.default.removeItem(at: log) }
        let app = try reviewThatMoves(log, ["-demoLong", "YES"])
        XCTAssertTrue(settles(log, "card thread 1 shown"), "the card is on the screen")
        app.swipeDown(velocity: .fast)
        app.swipeDown(velocity: .fast)
        XCTAssertTrue(settles(log, "card thread 1 hidden"), "scrolled away")
        let jump = app.buttons["Jump to the latest"]
        XCTAssertTrue(jump.closes(jump))
        let back = settles(log, "card thread 1 shown")
        let said = try reported(log)
        XCTAssertTrue(back, "back at the end, the card said: \(said)")
    }

    @MainActor
    func offWordsTypedWhileARejectionIsOnItsWayStay() throws {
        let app = try demo(["-reviewSlow", "YES"])
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'round 1 at aaaaaaaaa'")).firstMatch
        XCTAssertTrue(app.tabBars.buttons["Needs You"].opens(row), "the review in the list")
        let field = app.descendants(matching: .any).matching(identifier: "reason").firstMatch
        XCTAssertTrue(row.opens(field), "the field for the reason")
        XCTAssertEqual(field.placeholderValue, "What needs to change")
        field.tap()
        field.typeText("add a test")
        app.buttons["Send Back"].firstMatch.tap()
        field.typeText(" and a note")
        XCTAssertTrue(field.goes(within: 15), "the page closes once it is confirmed")
        let next = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'round 2 at bbbbbbbbb'")).firstMatch
        XCTAssertTrue(next.waitForExistence(timeout: 5), "the next round")
        XCTAssertTrue(next.opens(field))
        XCTAssertEqual(field.value as? String, "and a note")
    }

    @MainActor
    func offWordsStayWithWhatTheyWereTypedForAndTheComposerShowsItsLine() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("cards-\(UUID().uuidString).jsonl")
        defer { try? FileManager.default.removeItem(at: log) }
        let app = try reviewThatMoves(log, ["-reviewNew", "YES", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let field = app.descendants(matching: .any).matching(identifier: "composer").firstMatch
        field.tap()
        field.typeText("good morning")
        XCTAssertTrue(asksForTheReason(app))
        XCTAssertNotEqual(field.value as? String, "good morning", "the message isn't the reason")
        field.typeText("add a test")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(reports(log, 1, "sendBack dock"), "the press")
        RunLoop.current.run(until: Date.now.addingTimeInterval(2))
        XCTAssertEqual(try reported(log).last { $0.hasPrefix("card dock") }, "card dock 1 shown", "the refused press leaves the whole line on the screen")
        XCTAssertEqual(field.value as? String, "add a test")
        add(shot(app, "send back in large text"))
        let cancel = app.buttons["Cancel"].firstMatch
        XCTAssertTrue(cancel.closes(cancel))
        XCTAssertEqual(field.value as? String, "good morning")
    }

    @MainActor
    func offTheRoundIsFixedWhenSendBackIsOpened() throws {
        let app = try reviewThatMoves(nil, ["-reviewLater", "YES"])
        XCTAssertTrue(asksForTheReason(app))
        XCTAssertTrue(text(app, "round 2 at bbbbbbbbb").waitForExistence(timeout: 10), "a new round before the first letter")
        let field = app.descendants(matching: .any).matching(identifier: "composer").firstMatch
        field.tap()
        field.typeText("add a test")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts[Self.changed].waitForExistence(timeout: 5), "the words were for round 1")
        XCTAssertEqual(field.value as? String, "add a test")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Ready for your review"].goes(within: 5), "the next press counts")
    }

    @MainActor
    func offSendingBackLeavesThePhotoInTheDraft() throws {
        let app = try reviewThatMoves(nil, ["-draftPhoto", "YES"])
        let photo = app.images["attached"].firstMatch
        XCTAssertTrue(photo.waitForExistence(timeout: 5), "a photo waits in the chat")
        XCTAssertTrue(asksForTheReason(app))
        XCTAssertTrue(photo.goes(within: 5), "it isn't part of the reason")
        let field = app.descendants(matching: .any).matching(identifier: "composer").firstMatch
        field.tap()
        field.typeText("add a test")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts[Self.changed].waitForExistence(timeout: 5))
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Ready for your review"].goes(within: 5), "sent back")
        XCTAssertTrue(photo.waitForExistence(timeout: 5), "the photo still waits")
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Not sent'")).firstMatch.exists)
    }

    @MainActor
    func offAMenuOverTheCardCoversIt() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("cards-\(UUID().uuidString).jsonl")
        defer { try? FileManager.default.removeItem(at: log) }
        let app = try reviewThatMoves(log, ["-messageByCard", "YES"])
        let message = app.staticTexts["The faces are ready"].firstMatch
        XCTAssertTrue(message.waitForExistence(timeout: 5))
        XCTAssertTrue(settles(log, "card thread 1 shown"))
        let copy = app.buttons["Copy"].firstMatch
        message.press(forDuration: 1.2)
        XCTAssertTrue(copy.waitForExistence(timeout: 5), "the menu")
        XCTAssertTrue(settles(log, "card thread 1 hidden"), "the menu covers the card")
        XCTAssertTrue(copy.closes(copy))
        XCTAssertTrue(settles(log, "card thread 1 shown"), "the card is back")
        message.press(forDuration: 1.2)
        XCTAssertTrue(copy.waitForExistence(timeout: 5), "the menu again")
        XCTAssertTrue(settles(log, "card thread 1 hidden"), "it covers the card again")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        XCTAssertTrue(copy.goes(within: 5), "closed without a choice")
        XCTAssertTrue(settles(log, "card thread 1 shown"), "the card is back again")
        add(XCTAttachment(contentsOfFile: log))
    }

    @MainActor
    func offARefusedPressBringsTheLineIntoView() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("cards-\(UUID().uuidString).jsonl")
        defer { try? FileManager.default.removeItem(at: log) }
        let app = try reviewThatMoves(log, ["-reviewNew", "YES"])
        let field = app.descendants(matching: .any).matching(identifier: "composer").firstMatch
        field.tap()
        field.typeText(String(repeating: "and one more line ", count: 60))
        app.buttons["Send"].firstMatch.tap()
        let approve = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Approve'")).firstMatch
        let bar = app.navigationBars.firstMatch.frame.maxY
        for _ in 0..<20 {
            let button = approve.exists ? approve.frame : .zero
            if try reported(log).last == "card thread 1 hidden", approve.isHittable, button.minY < bar + 60 { break }
            let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            let far = approve.exists ? bar + 15 - button.minY : 250
            let step: CGFloat = far < 0 ? min(-25, max(-250, far)) : max(25, min(250, far))
            middle.press(forDuration: 0.05, thenDragTo: middle.withOffset(CGVector(dx: 0, dy: step)), withVelocity: .slow, thenHoldForDuration: 0.1)
        }
        XCTAssertEqual(try reported(log).last, "card thread 1 hidden", "only the button is left on the screen")
        let before = try reported(log).count
        approve.tap()
        XCTAssertTrue(reports(log, before + 2), "the refused press, then the line")
        XCTAssertEqual(try reported(log).last, "card thread 1 shown")
        add(shot(app, "line back in view"))
    }

    private func reports(_ log: URL, _ count: Int, _ prefix: String = "") -> Bool {
        looks { ((try? reported(log)) ?? []).filter { prefix.isEmpty || $0.hasPrefix(prefix) }.count >= count }
    }

    private func settles(_ log: URL, _ step: String) -> Bool {
        var since = Date.now
        var count = 0
        return looks {
            let steps = (try? reported(log)) ?? []
            if steps.last != step || steps.count != count { since = .now }
            count = steps.count
            return steps.last == step && Date.now.timeIntervalSince(since) >= 1
        }
    }

    private func looks(_ there: () -> Bool) -> Bool {
        for _ in 0..<100 {
            if there() { return true }
            RunLoop.current.run(until: Date.now.addingTimeInterval(0.1))
        }
        return there()
    }

    private func reported(_ log: URL) throws -> [String] {
        try String(contentsOf: log, encoding: .utf8).split(separator: "\n").map { line in
            let request = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] ?? [:]
            let press = request["press"] as? [String: Any]
            let from = press ?? request
            let on = from["on"] as? [String: Any]
            return step(request["op"], from["card"], on?["round"], request["visible"])
        }
    }

    private func fixture() throws -> [String] {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../test/fixtures/phone-cards.json")
        let steps = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [[String: Any]] ?? []
        return steps.map { step($0["op"], $0["card"], $0["round"], $0["visible"]) }
    }

    private func step(_ op: Any?, _ card: Any?, _ round: Any?, _ visible: Any?) -> String {
        [op as? String, card as? String, (round as? Int).map(String.init), (visible as? Bool).map { $0 ? "shown" : "hidden" }].compactMap { $0 }.joined(separator: " ")
    }

    private static let changed = "Nothing was sent. T14 is now in round 2 at bbbbbbbbb. Check it and press again."

    @MainActor
    private func text(_ app: XCUIApplication, _ part: String) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label ENDSWITH %@", part)).firstMatch
    }

    @MainActor
    private func twoPeople(_ more: [String] = []) throws -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments =
            [
                "-demo", "YES", "-twoPeople", "YES", "-shot", "conversation", "-place", "dm:ana~jow", "-lockOff", "YES", "-language", "system", "-AppleLanguages",
                "(en)", "-AppleLocale", "en_US",
            ] + more
        app.launch()
        return app
    }

    @MainActor
    private func everyoneReads(_ app: XCUIApplication) -> XCUIElementQuery {
        app.staticTexts.matching(NSPredicate(format: "label == 'Everyone in the channel can read this'"))
    }

    @MainActor
    private func answerAna(_ app: XCUIApplication) {
        XCTAssertTrue(app.buttons["Something else…"].firstMatch.opens(question(app)), "the question stands above the box")
        XCTAssertEqual(box(app).placeholderValue, "Answer Ana", "the box answers the question")
        hasTheFocus(box(app))
    }

    @MainActor
    private func answerTheLast(_ app: XCUIApplication) throws {
        let last = try XCTUnwrap(app.buttons.matching(identifier: "Something else…").allElementsBoundByIndex.last)
        XCTAssertTrue(last.opens(app.staticTexts["Ana: Who writes the post?"].firstMatch), "the other question stands above the box")
        hasTheFocus(box(app))
    }

    @MainActor
    private func hasTheFocus(_ field: XCUIElement) {
        let focused = NSPredicate(format: "hasKeyboardFocus == true")
        let wait = XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: focused, object: field)], timeout: toStart)
        XCTAssertTrue(wait == .completed || focused.evaluate(with: field), "the box has the focus")
    }

    @MainActor
    private func asksForTheReason(_ app: XCUIApplication) -> Bool {
        let reason = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'composer' AND placeholderValue == 'What to change'")).firstMatch
        return app.buttons.matching(NSPredicate(format: "label CONTAINS 'Send back'")).firstMatch.opens(reason)
    }

    @MainActor
    private func demo(_ more: [String]) throws -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-reviewMoves", "YES", "-lockOff", "YES", "-language", "system", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"] + more
        app.launch()
        return app
    }

    @MainActor
    private func reviewThatMoves(_ log: URL? = nil, _ more: [String] = []) throws -> XCUIApplication {
        let app = try demo(more + (log.map { ["-cardLog", $0.path] } ?? []))
        let general = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'general'")).firstMatch
        XCTAssertTrue(general.comesUp())
        XCTAssertTrue(general.opens(text(app, "round 1 at aaaaaaaaa")), "the card shows the round and its commit")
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
