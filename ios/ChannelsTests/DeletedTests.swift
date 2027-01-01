import XCTest

@testable import Channels

@MainActor
final class DeletedTests: XCTestCase {
    private let place = "dm:ana~jow"

    func testAConversationThatIsNotOpenForgetsTheWordsToo() throws {
        let (model, room) = try start()
        let id = "\(room.code)|\(place)"
        model.feeds[id] = Feed(messages: [line(901, "the secret"), line(902, "the typo"), line(903, "what?", quoting: 901)], whole: true)
        hears(model, [line(901, "", deleted: true), line(902, "the word", edited: true)])
        let lines = try XCTUnwrap(model.feeds[id]?.messages)
        XCTAssertEqual(lines.map(\.shown), ["", "the word", "what?"])
        XCTAssertEqual(lines.map(\.isDeleted), [true, false, false])
        XCTAssertEqual(lines.map(\.text), [spoken("Message deleted"), "the word", "what?"])
        XCTAssertEqual(lines.last?.quote?.words, "")
        XCTAssertEqual(lines.last?.quote?.text, spoken("Message deleted"))
    }

    func testTheReplyBarAndTheListSayThatTheMessageIsDeleted() throws {
        let (model, room) = try start()
        let first = line(901, "the secret")
        let gone = line(901, "", deleted: true)
        XCTAssertEqual(room.now(first).text, "the secret")
        hears(model, [gone])
        XCTAssertEqual(model.rooms[room.code]?.now(first).text, spoken("Message deleted"))
        XCTAssertEqual(model.shown(Spot(code: room.code, place: place))?.now(first).text, spoken("Message deleted"))
        XCTAssertEqual(ChannelRows.words(gone), spoken("Message deleted"))
    }

    func testTheLiveActivityGoesBackToTheLeadsLineBefore() throws {
        var (_, room) = try start()
        let lead = try XCTUnwrap(room.lead)
        room.messages = [line(901, "All green", from: lead), line(902, "the secret", from: lead)]
        XCTAssertEqual(LiveAgents.line(room), "the secret")
        room.messages[1] = line(902, "", from: lead, deleted: true)
        XCTAssertEqual(LiveAgents.line(room), "All green")
    }

    private func start() throws -> (AppModel, RoomView) {
        let model = AppModel()
        let room = try Demo.room()
        model.rooms = [room.code: room]
        model.engine.standIn = { _ in Data("null".utf8) }
        return (model, room)
    }

    private func hears(_ model: AppModel, _ changed: [MessageView]) {
        guard var room = model.rooms.values.first else { return XCTFail("no channel") }
        room.changed = changed
        model.take(.room(room))
    }

    private func line(_ seq: Int, _ words: String, from: String = "ana", quoting: Int? = nil, deleted: Bool = false, edited: Bool = false) -> MessageView {
        MessageView(
            seq: seq, from: from, at: Double(seq) * 1000, kind: "msg", body: words, event: false, mine: false,
            quote: quoting.map { QuoteView(seq: $0, from: "ana", words: "the secret") }, choices: [], chosen: nil, waiting: false, images: 0, task: nil, reactions: [],
            shown: words, plain: words, deleted: deleted, edited: edited)
    }
}
