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
        XCTAssertEqual(model.shown(spot)?.mayHaveEarlier, true)
        await model.earlier(spot)
        XCTAssertNil(model.older[spot.id]?.error)
        XCTAssertEqual(model.shown(spot)?.whole, true)
        XCTAssertEqual(model.shown(spot)?.mayHaveEarlier, false, "the button is gone at the beginning")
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
