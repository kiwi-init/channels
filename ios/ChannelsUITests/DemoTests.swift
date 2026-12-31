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
    func testAConversationForTwo() throws {
        let app = try twoPeople()
        XCTAssertTrue(
            app.staticTexts["From here on, new messages are sent to you and Ana alone"].waitForExistence(timeout: 15), "the line between open and closed messages")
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
    func testAnAnswerToAPersonWithoutARoomSaysWhoReadsIt() throws {
        let app = try twoPeople(["-noRoom", "YES"])
        XCTAssertTrue(app.staticTexts["Which day do we ship?"].waitForExistence(timeout: 15), "the question")
        XCTAssertEqual(everyoneReads(app).count, 0, "nothing is said before an answer")
        answerAna(app)
        XCTAssertTrue(everyoneReads(app).firstMatch.waitForExistence(timeout: 5), "the line above the box says who reads the answer")
        add(shot(app, "two people no room"))
    }

    @MainActor
    func testARefusedLineIsKeptAndEveryTryIsTheSameLine() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).json")
        let refused = ["-noRoom", "YES", "-firstLineRefused", "YES", "-cardLog", log.path]
        let app = try twoPeople(refused)
        let why = app.staticTexts["Ana's app is too old for direct messages like this and has to be updated first, so nothing was sent."]
        XCTAssertTrue(why.waitForExistence(timeout: 15), "the reason stands at the line")
        XCTAssertTrue(app.staticTexts["Not Delivered"].exists)
        add(shot(app, "two people refused"))
        app.terminate()

        let later = try twoPeople(refused + ["-openAgain", "YES"])
        XCTAssertTrue(later.staticTexts["Tuesday is fine"].waitForExistence(timeout: 15), "the line is still there after the app was closed")
        XCTAssertTrue(later.images["unsentPhoto"].firstMatch.exists, "with its picture")
        XCTAssertEqual(try sends(log).count, 1, "nothing goes out by itself")
        add(shot(later, "line kept"))
        later.buttons["Not delivered"].firstMatch.tap()
        let again = later.buttons["Try Again"].firstMatch
        XCTAssertTrue(again.waitForExistence(timeout: 5), "the line can be tried again")
        again.tap()
        XCTAssertTrue(later.staticTexts["Not Delivered"].waitForNonExistence(timeout: 5), "the second try goes out")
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
        XCTAssertTrue(last.staticTexts["Which day do we ship?"].waitForExistence(timeout: 15))
        XCTAssertFalse(last.staticTexts["Tuesday is fine"].exists, "a line that went out isn't kept")
    }

    @MainActor
    func testARefusedAnswerStaysWithItsQuestion() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).json")
        let app = try answerAndLeave("refused", ["-cardLog", log.path])
        XCTAssertTrue(app.staticTexts["Not sent: no connection"].waitForExistence(timeout: 15), "the reason stands above the box")
        try holdsTheAnswer(app)
        add(shot(app, "two people answer back"))

        app.buttons.matching(identifier: "Something else…").allElementsBoundByIndex.last?.tap()
        let waiting = app.buttons["answerNotSent"].firstMatch
        XCTAssertTrue(waiting.waitForExistence(timeout: 5), "the refused answer waits beside another question")
        XCTAssertNotEqual(box(app).value as? String, "Tuesday", "its words aren't under the other question")
        XCTAssertEqual(app.images.matching(identifier: "attached").count, 0, "nor is its picture")
        waiting.tap()
        try holdsTheAnswer(app)
        app.terminate()

        let later = try whileAway("refused", ["-openAgain", "YES", "-cardLog", log.path])
        XCTAssertTrue(later.staticTexts["Not sent: no connection"].waitForExistence(timeout: 15), "the reason is still there after the app was closed")
        try holdsTheAnswer(later)
        later.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(box(later).waitForNonExistence(timeout: 5), "the second try goes out")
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

    @MainActor
    func testAnAnswerThatIsStillOutWhenTheAppClosesIsKept() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).json")
        try answerAndLeave("hangs", ["-cardLog", log.path]).terminate()
        let later = try whileAway("hangs", ["-openAgain", "YES", "-cardLog", log.path])
        let unclear = later.staticTexts["The app was closed before it was clear whether this answer arrived."]
        XCTAssertTrue(unclear.waitForExistence(timeout: 15), "the box says what isn't known")
        try holdsTheAnswer(later)
        typeAtTheEnd(later, " or later")
        later.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(box(later).waitForNonExistence(timeout: 5))
        later.terminate()
        let tries = try sends(log)
        XCTAssertEqual(tries.map { $0["text"] as? String }, ["Tuesday", "Tuesday or later"])
        let ids = Set(tries.compactMap { ($0["line"] as? [String: Any])?["id"] as? String })
        XCTAssertEqual(ids.count, 2, "other words are another answer, so they can't be taken for the first")
        try nothingIsKept()
    }

    @MainActor
    func testAnAnswerThatTurnsUpInTheChannelLeavesTheBox() throws {
        try answerAndLeave("hangs").terminate()
        let sign = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let later = try whileAway("hangs", ["-openAgain", "YES", "-arrivesWith", sign.path])
        try holdsTheAnswer(later)
        try Data().write(to: sign)
        XCTAssertTrue(box(later).waitForNonExistence(timeout: 20), "it arrived, so its question is let go")
        later.buttons.matching(identifier: "Something else…").allElementsBoundByIndex.last?.tap()
        XCTAssertTrue(box(later).waitForExistence(timeout: 5))
        XCTAssertEqual(box(later).value as? String, "my own line", "the ordinary draft is as it was")
        later.terminate()
        try nothingIsKept()
    }

    @MainActor
    func testAnotherQuestionStaysOpenWhenAnAnswerTurnsUp() throws {
        try answerAndLeave("hangs").terminate()
        let sign = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let later = try whileAway("hangs", ["-openAgain", "YES", "-arrivesWith", sign.path])
        later.buttons.matching(identifier: "Something else…").allElementsBoundByIndex.last?.tap()
        let waiting = later.buttons["answerNotSent"].firstMatch
        XCTAssertTrue(waiting.waitForExistence(timeout: 5), "the uncertain answer waits beside the other question")
        try Data().write(to: sign)
        XCTAssertTrue(waiting.waitForNonExistence(timeout: 20), "it arrived")
        XCTAssertTrue(later.staticTexts["Ana: Who writes the post?"].exists, "the other question stays open")
        XCTAssertEqual(box(later).value as? String, "my own line", "with what was written")
        later.terminate()
        try nothingIsKept()
    }

    @MainActor
    func testAnAnswerThrownAwayOrClearedByHandIsGone() throws {
        try answerAndLeave("hangs").terminate()
        let thrown = try whileAway("hangs", ["-openAgain", "YES"])
        try holdsTheAnswer(thrown)
        thrown.buttons["Cancel"].firstMatch.tap()
        XCTAssertTrue(box(thrown).waitForNonExistence(timeout: 5), "thrown away")
        thrown.terminate()
        try nothingIsKept()

        try answerAndLeave("hangs").terminate()
        let cleared = try whileAway("hangs", ["-openAgain", "YES"])
        try holdsTheAnswer(cleared)
        cleared.buttons["Remove"].firstMatch.tap()
        XCTAssertTrue(cleared.images["attached"].waitForNonExistence(timeout: 5), "the picture is taken out")
        typeAtTheEnd(cleared, String(repeating: XCUIKeyboardKey.delete.rawValue, count: 7))
        XCTAssertNotEqual(box(cleared).value as? String, "Tuesday")
        cleared.terminate()
        try nothingIsKept()
    }

    @MainActor
    func testARetryShowsItsOwnAnswerAndTakesNoChanges() throws {
        try answerAndLeave("hangs").terminate()
        let retry = sign()
        let later = try whileAway("hangs", ["-openAgain", "YES", "-photoWith", sign().path, "-retryWith", retry.path])
        try holdsTheAnswer(later)
        later.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(later.buttons["Remove"].firstMatch.waitForNonExistence(timeout: 5), "no picture can be taken out while the answer is out")
        XCTAssertEqual(box(later).value as? String, "Tuesday", "the box shows the answer that is out, not the ordinary draft")
        XCTAssertFalse(box(later).isEnabled, "and takes no words")
        XCTAssertFalse(later.buttons["Add photos"].firstMatch.isEnabled, "nor pictures")
        XCTAssertEqual(pictures(later).count, 1)
        add(shot(later, "two people retry"))
        try Data("refused".utf8).write(to: retry)
        XCTAssertTrue(later.staticTexts["Not sent: still no connection"].waitForExistence(timeout: 10), "refused again")
        XCTAssertTrue(box(later).isEnabled, "the answer can be changed again")
        try holdsTheAnswer(later)
        try FileManager.default.removeItem(at: retry)
        try Data("goes".utf8).write(to: retry)
        later.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(question(later).waitForNonExistence(timeout: 10), "it went out")
        later.terminate()
        try nothingIsKept()
    }

    @MainActor
    func testSendWaitsForEveryPictureThatIsNotReady() throws {
        try answerAndLeave("hangs").terminate()
        let photo = sign()
        let app = try whileAway("hangs", ["-openAgain", "YES", "-photoWith", photo.path, "-photos", "2"])
        try holdsTheAnswer(app)
        app.buttons["Add photos"].firstMatch.tap()
        XCTAssertTrue(slots(app).element(boundBy: 1).waitForExistence(timeout: 5), "each picture has its own place")
        XCTAssertFalse(app.buttons["Send"].firstMatch.isEnabled, "sending waits for them")
        add(shot(app, "two people photo loading"))
        app.buttons.matching(identifier: "Remove").allElementsBoundByIndex.last?.tap()
        XCTAssertTrue(slots(app).element(boundBy: 1).waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Send"].firstMatch.isEnabled, "one is still loading")

        app.buttons.matching(identifier: "Something else…").allElementsBoundByIndex.last?.tap()
        let waiting = app.buttons["answerNotSent"].firstMatch
        XCTAssertTrue(waiting.waitForExistence(timeout: 5))
        XCTAssertEqual(slots(app).count, 0, "another question isn't held up")
        XCTAssertTrue(app.buttons["Send"].firstMatch.isEnabled)
        waiting.tap()
        XCTAssertTrue(slots(app).firstMatch.waitForExistence(timeout: 5), "the answer still waits for its picture")
        XCTAssertFalse(app.buttons["Send"].firstMatch.isEnabled)
        try Data().write(to: photo)
        XCTAssertTrue(slots(app).firstMatch.waitForNonExistence(timeout: 10))
        XCTAssertEqual(pictures(app).count, 2, "its own and the new one")
        XCTAssertTrue(app.buttons["Send"].firstMatch.isEnabled)
        app.terminate()

        let bad = sign()
        try Data("unreadable".utf8).write(to: bad)
        let later = try whileAway("hangs", ["-openAgain", "YES", "-photoWith", bad.path])
        XCTAssertTrue(pictures(later).element(boundBy: 1).waitForExistence(timeout: 15), "both are kept")
        later.buttons["Add photos"].firstMatch.tap()
        XCTAssertTrue(later.staticTexts["A photo couldn't be added"].waitForExistence(timeout: 5), "a picture that can't be read is said")
        XCTAssertEqual(slots(later).count, 0, "and gives its place free")
        XCTAssertTrue(later.buttons["Send"].firstMatch.isEnabled)
        later.terminate()
    }

    @MainActor
    func testAPictureForAnAnswerClearedByHandGoesNowhere() throws {
        try answerAndLeave("hangs").terminate()
        let photo = sign()
        let app = try whileAway("hangs", ["-openAgain", "YES", "-photoWith", photo.path])
        try holdsTheAnswer(app)
        app.buttons["Remove"].firstMatch.tap()
        XCTAssertTrue(pictures(app).firstMatch.waitForNonExistence(timeout: 5))
        app.buttons["Add photos"].firstMatch.tap()
        XCTAssertTrue(slots(app).firstMatch.waitForExistence(timeout: 5))
        typeAtTheEnd(app, String(repeating: XCUIKeyboardKey.delete.rawValue, count: 7))
        XCTAssertTrue(slots(app).firstMatch.waitForNonExistence(timeout: 5), "cleared by hand")
        app.buttons.matching(identifier: "Something else…").allElementsBoundByIndex.last?.tap()
        XCTAssertTrue(question(app).waitForNonExistence(timeout: 5), "another question is open")
        try Data().write(to: photo)
        sleep(2)
        XCTAssertEqual(pictures(app).count, 0)
        XCTAssertFalse(app.buttons["answerNotSent"].exists, "the answer doesn't come back")
        app.terminate()
        try nothingIsKept()
    }

    @MainActor
    func testAChoiceMadeAfterItsAnswerSettledGoesNowhere() throws {
        try answerAndLeave("hangs").terminate()
        let photo = sign()
        let choice = sign()
        let arrives = sign()
        try Data().write(to: photo)
        let app = try whileAway("hangs", ["-openAgain", "YES", "-photoWith", photo.path, "-choiceWith", choice.path, "-arrivesWith", arrives.path])
        try holdsTheAnswer(app)
        app.buttons["Add photos"].firstMatch.tap()
        try Data().write(to: arrives)
        XCTAssertTrue(question(app).waitForNonExistence(timeout: 20), "it arrived while the picker was open")
        app.buttons.matching(identifier: "Something else…").allElementsBoundByIndex.last?.tap()
        XCTAssertTrue(box(app).waitForExistence(timeout: 5))
        try Data().write(to: choice)
        sleep(2)
        XCTAssertEqual(box(app).value as? String, "my own line")
        XCTAssertEqual(pictures(app).count + slots(app).count, 0, "the choice was made for the answer that arrived")
        app.terminate()
    }

    @MainActor
    func testARetryThatFailsAfterItsAnswerTurnedUpCountsAsSent() throws {
        try answerAndLeave("hangs").terminate()
        let retry = sign()
        try Data("lands".utf8).write(to: retry)
        let later = try whileAway("hangs", ["-openAgain", "YES", "-retryWith", retry.path])
        try holdsTheAnswer(later)
        later.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(question(later).waitForNonExistence(timeout: 10), "it stands in the channel, so its question is let go")
        XCTAssertFalse(later.staticTexts["Not sent: still no connection"].exists)
        later.terminate()
        try nothingIsKept()
    }

    @MainActor
    func testALatePictureNeverGoesIntoAnotherDraft() throws {
        try answerAndLeave("hangs").terminate()
        let thrown = sign()
        let app = try whileAway("hangs", ["-openAgain", "YES", "-photoWith", thrown.path])
        try holdsTheAnswer(app)
        app.buttons["Add photos"].firstMatch.tap()
        app.buttons["Cancel"].firstMatch.tap()
        XCTAssertTrue(question(app).waitForNonExistence(timeout: 5), "thrown away")
        app.buttons.matching(identifier: "Something else…").allElementsBoundByIndex.last?.tap()
        XCTAssertTrue(box(app).waitForExistence(timeout: 5), "another question is open")
        try Data().write(to: thrown)
        sleep(2)
        XCTAssertEqual(box(app).value as? String, "my own line")
        XCTAssertEqual(pictures(app).count, 0, "the picture belonged to the answer that was thrown away")
        app.buttons["Add photos"].firstMatch.tap()
        XCTAssertTrue(pictures(app).firstMatch.waitForExistence(timeout: 5), "a picture for this question lands here")
        app.terminate()

        let moved = sign()
        let other = try whileAway("hangs", ["-openAgain", "YES", "-photoWith", moved.path])
        other.buttons.matching(identifier: "Something else…").allElementsBoundByIndex.last?.tap()
        XCTAssertTrue(box(other).waitForExistence(timeout: 5))
        other.buttons["Add photos"].firstMatch.tap()
        other.buttons["titlePill"].firstMatch.tap()
        let general = other.buttons["channels-dev"].firstMatch
        XCTAssertTrue(general.waitForExistence(timeout: 5), "the list of rooms")
        if !general.isHittable { other.swipeUp() }
        general.tap()
        XCTAssertTrue(other.staticTexts["Ana: Who writes the post?"].waitForNonExistence(timeout: 5), "the other conversation is open")
        XCTAssertTrue(box(other).waitForExistence(timeout: 5))
        try Data().write(to: moved)
        sleep(2)
        XCTAssertEqual(pictures(other).count, 0, "the picture was picked in the conversation that was left")
        other.terminate()
    }

    @MainActor
    func testChangesToARefusedAnswerSurviveAnAbruptEnd() throws {
        try answerAndLeave("hangs").terminate()
        let first = try whileAway("hangs", ["-openAgain", "YES"])
        try holdsTheAnswer(first)
        first.buttons["Remove"].firstMatch.tap()
        XCTAssertTrue(pictures(first).firstMatch.waitForNonExistence(timeout: 5))
        first.terminate()

        let second = try whileAway("hangs", ["-openAgain", "YES"])
        XCTAssertTrue(box(second).waitForExistence(timeout: 15))
        XCTAssertEqual(box(second).value as? String, "Tuesday")
        XCTAssertEqual(pictures(second).count, 0, "a picture that was taken out doesn't come back")
        typeAtTheEnd(second, " or later")
        sleep(1)
        second.terminate()

        let third = try whileAway("hangs", ["-openAgain", "YES"])
        XCTAssertTrue(box(third).waitForExistence(timeout: 15))
        XCTAssertEqual(box(third).value as? String, "Tuesday or later", "words are kept after a short pause")
        third.terminate()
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
    private func whileAway(_ how: String, _ more: [String] = []) throws -> XCUIApplication {
        let app = try twoPeople(["-noRoom", "YES", "-answerWhileAway", how] + more)
        XCTAssertTrue(app.staticTexts["Which day do we ship?"].firstMatch.waitForExistence(timeout: 15), "the question")
        return app
    }

    @MainActor
    private func answerAndLeave(_ how: String, _ more: [String] = []) throws -> XCUIApplication {
        let app = try whileAway(how, more)
        answerAna(app)
        box(app).tap()
        box(app).typeText("Tuesday")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(box(app).waitForNonExistence(timeout: 5), "the conversation is closed while the answer is out")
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
        XCTAssertTrue(app.staticTexts["Ana: Which day do we ship?"].waitForExistence(timeout: 15), "the box shows the question")
        XCTAssertEqual(box(app).value as? String, "Tuesday", "the words are back")
        XCTAssertEqual(app.images.matching(identifier: "attached").count, 1, "the picture is back once")
        XCTAssertFalse(app.staticTexts["Not Delivered"].exists, "and stands nowhere else")
    }

    @MainActor
    private func nothingIsKept() throws {
        let last = try whileAway("refused", ["-openAgain", "YES"])
        XCTAssertFalse(box(last).waitForExistence(timeout: 3), "nothing is kept any more")
        XCTAssertFalse(last.staticTexts["Not Delivered"].exists)
        last.terminate()
    }

    @MainActor
    func testKeptLinesStayWithTheirAccountAndChannel() throws {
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
        XCTAssertTrue(app.staticTexts["Not Delivered"].waitForExistence(timeout: 15), "the line was refused")
        app.terminate()
    }

    @MainActor
    private func keptLine(_ start: String) throws -> Bool {
        let app = try twoPeople(["-noRoom", "YES", "-firstLineRefused", "YES", "-openAgain", "YES", "-keptStart", start])
        XCTAssertTrue(app.staticTexts["Which day do we ship?"].waitForExistence(timeout: 15), "the conversation")
        let line = app.staticTexts["Tuesday is fine"].exists
        XCTAssertEqual(app.images["unsentPhoto"].firstMatch.exists, line, "a line and its picture stay together")
        app.terminate()
        return line
    }

    private func sends(_ log: URL) throws -> [[String: Any]] {
        try String(contentsOf: log, encoding: .utf8).split(separator: "\n").compactMap { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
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

    @MainActor
    func testWhatTheCardReportsIsWhatTheRuleIsCheckedWith() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("cards-\(UUID().uuidString).jsonl")
        defer { try? FileManager.default.removeItem(at: log) }
        let app = try reviewThatMoves(log, ["-reviewNew", "YES"])
        let steps = try fixture()
        XCTAssertTrue(settles(log, "card thread 1 shown"), "the card is on the screen")
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(settles(log, "card thread 1 hidden"), "another app is in front")
        app.activate()
        XCTAssertTrue(settles(log, "card thread 1 shown"), "back in the app")
        app.buttons["titlePill"].tap()
        XCTAssertTrue(settles(log, "card thread 1 hidden"), "a sheet covers the card")
        app.buttons["Done"].firstMatch.tap()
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
    func testACardScrolledAwayIsNotOnTheScreen() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("cards-\(UUID().uuidString).jsonl")
        defer { try? FileManager.default.removeItem(at: log) }
        let app = try reviewThatMoves(log, ["-demoLong", "YES"])
        XCTAssertTrue(settles(log, "card thread 1 shown"), "the card is on the screen")
        app.swipeDown(velocity: .fast)
        app.swipeDown(velocity: .fast)
        XCTAssertTrue(settles(log, "card thread 1 hidden"), "scrolled away")
        app.buttons["Jump to the latest"].tap()
        let back = settles(log, "card thread 1 shown")
        let said = try reported(log)
        XCTAssertTrue(back, "back at the end, the card said: \(said)")
    }

    @MainActor
    func testWordsTypedWhileARejectionIsOnItsWayStay() throws {
        let app = try demo(["-reviewSlow", "YES"])
        app.tabBars.buttons["Needs You"].tap()
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'round 1 at aaaaaaaaa'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5), "the review in the list")
        row.tap()
        let field = app.descendants(matching: .any).matching(identifier: "reason").firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5), "the field for the reason")
        XCTAssertEqual(field.placeholderValue, "What needs to change")
        field.tap()
        field.typeText("add a test")
        app.buttons["Send Back"].firstMatch.tap()
        field.typeText(" and a note")
        XCTAssertTrue(field.waitForNonExistence(timeout: 15), "the page closes once it is confirmed")
        let next = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'round 2 at bbbbbbbbb'")).firstMatch
        XCTAssertTrue(next.waitForExistence(timeout: 5), "the next round")
        next.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "and a note")
    }

    @MainActor
    func testWordsStayWithWhatTheyWereTypedForAndTheComposerShowsItsLine() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("cards-\(UUID().uuidString).jsonl")
        defer { try? FileManager.default.removeItem(at: log) }
        let app = try reviewThatMoves(log, ["-reviewNew", "YES", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let field = app.descendants(matching: .any).matching(identifier: "composer").firstMatch
        field.tap()
        field.typeText("good morning")
        let back = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Send back'")).firstMatch
        back.tap()
        XCTAssertNotEqual(field.value as? String, "good morning", "the message isn't the reason")
        field.typeText("add a test")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(reports(log, 1, "sendBack dock"), "the press")
        RunLoop.current.run(until: Date.now.addingTimeInterval(2))
        XCTAssertEqual(try reported(log).last { $0.hasPrefix("card dock") }, "card dock 1 shown", "the refused press leaves the whole line on the screen")
        XCTAssertEqual(field.value as? String, "add a test")
        add(shot(app, "send back in large text"))
        app.buttons["Cancel"].firstMatch.tap()
        XCTAssertEqual(field.value as? String, "good morning")
    }

    @MainActor
    func testTheRoundIsFixedWhenSendBackIsOpened() throws {
        let app = try reviewThatMoves(nil, ["-reviewLater", "YES"])
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'Send back'")).firstMatch.tap()
        XCTAssertTrue(text(app, "round 2 at bbbbbbbbb").waitForExistence(timeout: 10), "a new round before the first letter")
        let field = app.descendants(matching: .any).matching(identifier: "composer").firstMatch
        field.tap()
        field.typeText("add a test")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts[Self.changed].waitForExistence(timeout: 5), "the words were for round 1")
        XCTAssertEqual(field.value as? String, "add a test")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Ready for your review"].waitForNonExistence(timeout: 5), "the next press counts")
    }

    @MainActor
    func testSendingBackLeavesThePhotoInTheDraft() throws {
        let app = try reviewThatMoves(nil, ["-draftPhoto", "YES"])
        let photo = app.images["attached"].firstMatch
        XCTAssertTrue(photo.waitForExistence(timeout: 5), "a photo waits in the chat")
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'Send back'")).firstMatch.tap()
        XCTAssertTrue(photo.waitForNonExistence(timeout: 5), "it isn't part of the reason")
        let field = app.descendants(matching: .any).matching(identifier: "composer").firstMatch
        field.tap()
        field.typeText("add a test")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts[Self.changed].waitForExistence(timeout: 5))
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Ready for your review"].waitForNonExistence(timeout: 5), "sent back")
        XCTAssertTrue(photo.waitForExistence(timeout: 5), "the photo still waits")
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Not sent'")).firstMatch.exists)
    }

    @MainActor
    func testAMenuOverTheCardCoversIt() throws {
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
        copy.tap()
        XCTAssertTrue(copy.waitForNonExistence(timeout: 5))
        XCTAssertTrue(settles(log, "card thread 1 shown"), "the card is back")
        message.press(forDuration: 1.2)
        XCTAssertTrue(copy.waitForExistence(timeout: 5), "the menu again")
        XCTAssertTrue(settles(log, "card thread 1 hidden"), "it covers the card again")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        XCTAssertTrue(copy.waitForNonExistence(timeout: 5), "closed without a choice")
        XCTAssertTrue(settles(log, "card thread 1 shown"), "the card is back again")
        add(XCTAttachment(contentsOfFile: log))
    }

    @MainActor
    func testARefusedPressBringsTheLineIntoView() throws {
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

    @MainActor
    private func reports(_ log: URL, _ count: Int, _ prefix: String = "") -> Bool {
        let end = Date.now.addingTimeInterval(10)
        while Date.now < end {
            if let steps = try? reported(log), steps.filter({ prefix.isEmpty || $0.hasPrefix(prefix) }).count >= count { return true }
            RunLoop.current.run(until: Date.now.addingTimeInterval(0.1))
        }
        return false
    }

    private func settles(_ log: URL, _ step: String) -> Bool {
        let end = Date.now.addingTimeInterval(10)
        var since: Date?
        var count = 0
        while Date.now < end {
            let steps = (try? reported(log)) ?? []
            if steps.last != step || steps.count != count { since = nil }
            count = steps.count
            if steps.last == step, since == nil { since = .now }
            if let since, Date.now.timeIntervalSince(since) >= 1 { return true }
            RunLoop.current.run(until: Date.now.addingTimeInterval(0.1))
        }
        return false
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
        app.buttons["Something else…"].firstMatch.tap()
        let composer = NSPredicate(format: "placeholderValue == 'Answer Ana'")
        let view = app.textViews.matching(composer).firstMatch
        XCTAssertTrue(view.waitForExistence(timeout: 5) || app.textFields.matching(composer).firstMatch.exists, "the box answers the question")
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
