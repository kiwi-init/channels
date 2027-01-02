import XCTest

@testable import Channels

@MainActor
final class OlderTests: XCTestCase {
    private let place = "dm:ana~jow"
    private var asked: [Int] = []
    private var go = false
    private var held: AppModel?

    override func setUp() async throws {
        asked = []
        go = false
        held = nil
    }

    func testLinesComeInAboveAndTheListIsToldWhereItWas() async throws {
        let (model, spot) = try start { self.page($0, 100) }
        var first: [Int] = []
        await model.earlier(spot) { first.append($0) }
        XCTAssertEqual(seqs(model, spot), Array(261...400))
        XCTAssertEqual(first, [361], "the line that was first")
        XCTAssertEqual(model.older[spot.id]?.loading, false)
        await model.earlier(spot) { first.append($0) }
        XCTAssertEqual(asked, [361, 261])
        XCTAssertEqual(first, [361, 261])
    }

    func testASecondTapWhileItLoadsDoesNothing() async throws {
        let (model, spot) = try start { before in
            while !self.go { try await Task.sleep(for: .milliseconds(5)) }
            return self.page(before, 100)
        }
        let load = Task { await model.earlier(spot) }
        for _ in 0..<400 where asked.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(model.older[spot.id]?.loading, true)
        await model.earlier(spot)
        XCTAssertEqual(asked, [361])
        go = true
        await load.value
        XCTAssertEqual(seqs(model, spot), Array(261...400))
    }

    func testAnErrorIsSaidAndTheNextTapTriesAgain() async throws {
        let (model, spot) = try start { before in
            if self.asked.count == 1 { throw EngineError.refused("no connection") }
            return self.page(before, 100, .start)
        }
        await model.earlier(spot)
        XCTAssertEqual(model.older[spot.id]?.error, "no connection")
        XCTAssertTrue(model.mayHaveEarlier(spot))
        await model.earlier(spot)
        XCTAssertNil(model.older[spot.id]?.error)
        XCTAssertEqual(model.shown(spot)?.whole, true)
        XCTAssertFalse(model.mayHaveEarlier(spot), "the button is gone at the beginning")
        await model.earlier(spot)
        XCTAssertEqual(asked, [361, 361], "at the beginning nothing is read any more")
    }

    func testWhatTheServerNoLongerHasIsNotTheBeginning() async throws {
        let (model, spot) = try start { self.page($0, 100, .gone, left: 2) }
        await model.earlier(spot)
        XCTAssertEqual(model.older[spot.id]?.end, .gone)
        XCTAssertEqual(model.older[spot.id]?.unsure, true)
        XCTAssertEqual(model.shown(spot)?.whole, false)
        await model.earlier(spot)
        XCTAssertEqual(asked, [361])
    }

    func testAnAnswerWithoutLinesIsFollowedByTheNextRequest() async throws {
        let (model, spot) = try start { before in
            before > 200 ? OlderView(messages: [], before: before - 100, end: .more, left: 0, wait: 5, error: nil) : self.page(before, 100)
        }
        await model.earlier(spot)
        XCTAssertEqual(asked, [361, 261, 161])
        XCTAssertEqual(seqs(model, spot), Array(61...160) + Array(361...400))
    }

    func testADeletionOrAnEditReachesOlderLinesAlsoWhileTheyLoad() async throws {
        let (model, spot) = try start { before in
            if let held = self.held { self.hears(held, [ChangeView(seq: 300, deleted: true, body: "", shown: "", plain: "")]) }
            return self.page(before, 100)
        }
        held = model
        await model.earlier(spot)
        XCTAssertEqual(line(model, spot, 300)?.isDeleted, true)
        XCTAssertEqual(line(model, spot, 300)?.shown, "")
        hears(model, [ChangeView(seq: 299, deleted: false, body: "new", shown: "new", plain: "new")])
        hears(model, [])
        XCTAssertEqual(line(model, spot, 299)?.shown, "new")
        XCTAssertEqual(line(model, spot, 300)?.isDeleted, true)
    }

    func testNoLineIsMissingBetweenOlderLinesAndNewOnes() async throws {
        let (model, spot) = try start { self.page($0, 100) }
        await model.earlier(spot)
        let held = try XCTUnwrap(model.older[spot.id])
        XCTAssertEqual(held.following(lines(361, 400), lines(381, 420))?.messages.map(\.seq), Array(261...380))
        XCTAssertNil(held.following(lines(361, 400), lines(501, 540)), "after a gap the older lines go")
        XCTAssertNil(held.following(lines(361, 400), []))
    }

    func testOlderLinesGoWithTheirConversation() async throws {
        let (model, spot) = try start { self.page($0, 100) }
        await model.earlier(spot)
        XCTAssertEqual(Array(model.older.keys), [spot.id])
        await model.open(spot)
        XCTAssertEqual(Array(model.older.keys), [spot.id], "the same conversation again")
        await model.open(Spot(code: spot.code, place: "main"))
        XCTAssertTrue(model.older.isEmpty, "another conversation was opened")
        await model.earlier(spot)
        model.take(.gone(spot.code))
        XCTAssertTrue(model.older.isEmpty, "the channel is gone")
    }

    func testOlderLinesGoWhenTheConversationIsLeft() async throws {
        let (model, spot) = try start { self.page($0, 100) }
        model.path = [.place(spot)]
        await model.earlier(spot)
        XCTAssertEqual(Array(model.older.keys), [spot.id])
        model.path = []
        XCTAssertTrue(model.older.isEmpty, "back to the list")
    }

    func testAnEmptyConversationOffersEarlierMessagesOnceItIsLoaded() async throws {
        let (model, spot) = try start { self.page($0, 100) }
        model.feeds[spot.id] = nil
        XCTAssertFalse(model.mayHaveEarlier(spot), "still loading")
        model.feeds[spot.id] = Feed(messages: [], whole: false)
        model.rooms[spot.code]?.connection = .live
        XCTAssertTrue(model.mayHaveEarlier(spot))
        model.feeds[spot.id] = Feed(messages: [], whole: true)
        XCTAssertFalse(model.mayHaveEarlier(spot))
        model.feeds[spot.id] = Feed(messages: [], whole: false)
        model.rooms[spot.code]?.connection = .connecting
        XCTAssertFalse(model.mayHaveEarlier(spot), "not connected")
    }

    func testAnEditHeardInAFailedLoadIsNotPutOverANewerOne() async throws {
        let (model, spot) = try start { before in
            if self.asked.count == 1, let held = self.held {
                self.hears(held, [self.edit(300, "first edit")])
                throw EngineError.refused("no connection")
            }
            let got = self.page(before, 100)
            return OlderView(
                messages: got.messages.map { $0.seq == 300 ? $0.with(self.edit(300, "second edit")) : $0 }, before: got.before, end: got.end, left: 0, wait: 0,
                error: nil)
        }
        held = model
        await model.earlier(spot)
        hears(model, [edit(300, "second edit")])
        await model.earlier(spot)
        XCTAssertEqual(line(model, spot, 300)?.shown, "second edit")
    }

    func testTheLastOfTwoEditsHeardInOneLoadStands() async throws {
        let (model, spot) = try start { before in
            if let held = self.held {
                self.hears(held, [self.edit(300, "first edit")])
                self.hears(held, [self.edit(300, "second edit")])
            }
            return self.page(before, 100)
        }
        held = model
        await model.earlier(spot)
        XCTAssertEqual(line(model, spot, 300)?.shown, "second edit")
    }

    func testALateAnswerDoesNotGoIntoALaterLoad() async throws {
        let (model, spot) = try start { before in
            if self.asked.count == 2 {
                while !self.go { try await Task.sleep(for: .milliseconds(5)) }
            }
            return self.page(before, 100)
        }
        await model.earlier(spot)
        let late = Task { await model.earlier(spot) }
        for _ in 0..<400 where asked.count < 2 { try await Task.sleep(for: .milliseconds(5)) }
        model.older = [:]
        await model.earlier(spot)
        go = true
        await late.value
        XCTAssertEqual(asked, [361, 261, 361])
        XCTAssertEqual(seqs(model, spot), Array(261...400))
        XCTAssertEqual(model.older[spot.id]?.loading, false)
    }

    func testLinesOfOneLeadNeverStandInTheChatWithAnother() async throws {
        let (model, ana) = try start { self.page($0, 100) }
        let first = try lead(model, "dm:jow~lead", 300, 450)
        let other = try lead(model, place, 401, 440)
        let was = Spot(code: ana.code, place: "dm:jow~lead")
        model.take(.room(first))
        model.feeds[ana.id] = Feed(messages: lines(401, 440), whole: false)
        await model.earlier(ana)
        XCTAssertEqual(Array(model.older.keys), [ana.id])
        model.take(.room(other))
        XCTAssertEqual(seqs(model, ana), Array(401...440))
        XCTAssertTrue(model.older.isEmpty)
        await model.earlier(ana)
        model.take(.room(first))
        XCTAssertTrue(model.older.isEmpty)
        XCTAssertEqual(seqs(model, was), Array(300...450))
        await model.earlier(was)
        model.take(.room(other))
        XCTAssertTrue(model.older.isEmpty)
    }

    func testTheSideChatSaysForItselfWhetherItIsWhole() async throws {
        let (model, ana) = try start { self.page($0, 100) }
        model.take(.room(try lead(model, place, 401, 440, whole: false)))
        XCTAssertEqual(model.rooms[ana.code]?.whole, true)
        XCTAssertEqual(model.shown(ana)?.whole, false)
        model.take(.room(try lead(model, place, 401, 440, whole: true)))
        XCTAssertEqual(model.shown(ana)?.whole, true)
    }

    func testOnlyTheLineThatAnsweredAPollIsLeftOut() {
        func said(_ seq: Int, _ words: String, _ choices: [String] = [], _ chosen: Chosen? = nil) -> MessageView {
            MessageView(
                seq: seq, from: "jow", at: Double(seq) * 1000, kind: "msg", body: words, event: false, mine: true, quote: nil, choices: choices, chosen: chosen,
                waiting: false, images: 0, task: nil, reactions: [], shown: words, plain: words)
        }
        func shown(_ messages: MessageView...) -> [Int] {
            Line.build(messages).compactMap { line in
                guard case .bubble(let m, _, _) = line.kind else { return nil }
                return m.seq
            }
        }
        let poll = said(2, "Which day?", ["Tuesday", "Friday"], Chosen(choice: "Tuesday", by: "jow", seq: 4))
        XCTAssertEqual(shown(said(1, "Tuesday"), poll, said(3, "Tuesday"), said(4, "Tuesday"), said(5, "Tuesday")), [1, 2, 3, 5])
        XCTAssertEqual(shown(poll, said(5, "Tuesday")), [2, 5], "the answer isn't among these lines")
        XCTAssertEqual(shown(poll, said(4, "Tuesday, after lunch")), [2, 4], "edited since")
    }

    private func edit(_ seq: Int, _ words: String) -> ChangeView {
        ChangeView(seq: seq, deleted: false, body: words, shown: words, plain: words)
    }

    private func lead(_ model: AppModel, _ key: String, _ from: Int, _ to: Int, whole: Bool = false) throws -> RoomView {
        let room = try XCTUnwrap(model.rooms.values.first)
        let raw = try JSONSerialization.jsonObject(with: JSONEncoder().encode(room))
        var fields = try XCTUnwrap(raw as? [String: Any])
        fields["sideKey"] = key
        fields["side"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(lines(from, to)))
        fields["sideWhole"] = whole
        return try JSONDecoder().decode(RoomView.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    private func start(_ answer: @escaping @MainActor (Int) async throws -> OlderView) throws -> (AppModel, Spot) {
        let model = AppModel()
        var room = try Demo.room()
        room.places.removeAll { $0.key == place }
        room.places.append(
            PlaceView(
                key: place, kind: "dm", title: "Ana", with: [room.me, "ana"], withMe: true, task: nil, lastSeq: 400, last: nil, membersOnly: false,
                to: Aim(pk: "ana-key", person: true)))
        model.rooms = [room.code: room]
        let spot = Spot(code: room.code, place: place)
        model.feeds[spot.id] = Feed(messages: lines(361, 400), whole: false)
        model.engine.standIn = { [weak self] request in
            guard request["op"] as? String == "older", let before = request["before"] as? Int else { return Data("null".utf8) }
            self?.asked.append(before)
            return try JSONEncoder().encode(try await answer(before))
        }
        return (model, spot)
    }

    private func page(_ before: Int, _ size: Int, _ end: OlderEnd = .more, left: Int = 0) -> OlderView {
        OlderView(messages: lines(before - size, before - 1), before: before - size, end: end, left: left, wait: 0, error: nil)
    }

    private func lines(_ from: Int, _ to: Int) -> [MessageView] {
        (from...to).map { seq in
            MessageView(
                seq: seq, from: "ana", at: Double(seq) * 1000, kind: "msg", body: "Line \(seq)", event: false, mine: false, quote: nil, choices: [], chosen: nil,
                waiting: false, images: 0, task: nil, reactions: [], shown: "Line \(seq)", plain: "Line \(seq)")
        }
    }

    private func seqs(_ model: AppModel, _ spot: Spot) -> [Int] {
        model.shown(spot)?.messages.map(\.seq) ?? []
    }

    private func line(_ model: AppModel, _ spot: Spot, _ seq: Int) -> MessageView? {
        model.shown(spot)?.messages.first { $0.seq == seq }
    }

    private func hears(_ model: AppModel, _ changed: [ChangeView]) {
        guard var room = model.rooms.values.first else { return XCTFail("no channel") }
        room.changed = changed
        model.take(.room(room))
    }
}
