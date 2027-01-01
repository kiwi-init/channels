import SwiftUI
import UIKit
import XCTest

@testable import Channels

@MainActor
final class DeletedTests: XCTestCase {
    private let place = "dm:ana~jow"
    private var asked: [String] = []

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
        let reply = Replying(room.code, to: first)
        let elsewhere = Replying("another", to: first)
        for held in [reply, elsewhere] { model.replies.add(held) }
        hears(model, [line(901, "the word", edited: true)])
        XCTAssertEqual(reply.to?.text, "the word")
        hears(model, [])
        XCTAssertEqual(reply.to?.text, "the word", "the engine no longer names an edit that is long past")
        hears(model, [gone])
        XCTAssertEqual(reply.to?.text, spoken("Message deleted"))
        XCTAssertEqual(elsewhere.to?.text, "the secret", "another channel counts its own messages")
        XCTAssertEqual(ChannelRows.words(gone), spoken("Message deleted"))
    }

    func testTheLiveActivityGoesBackToTheLeadsLineBefore() throws {
        var (_, room) = try start()
        let lead = try XCTUnwrap(room.lead)
        room.messages = [line(901, "All green", from: lead), line(902, "the secret", from: lead)]
        XCTAssertEqual(LiveAgents.line(room), "the secret")
        room.messages[1] = line(902, "", from: lead, deleted: true)
        XCTAssertEqual(LiveAgents.line(room), "All green")

        let shown = AgentsActivity.ContentState(
            agents: [AgentsActivity.Agent(name: "Lead", face: "lead", color: nil, task: nil, since: nil)], needs: 1, line: "the secret")
        let attributes = AgentsActivity(channel: "room", title: "channels")
        let next = LiveAgents.ending(attributes, shown, line: LiveAgents.line(room))
        XCTAssertEqual(next.line, "All green", "also in the seconds before the activity ends")
        XCTAssertEqual(next.agents, shown.agents)
        XCTAssertEqual(next.needs, 1)
        let pushed = AgentsActivity.ContentState(agents: [], sealed: [["sealed words"]], needs: 1)
        let after = LiveAgents.ending(attributes, pushed, line: "All green")
        XCTAssertNil(after.sealed, "what came by push may still say the old line")
        XCTAssertEqual(after.line, "All green")
    }

    func testTheConversationShowsADeletedAndAnEditedMessage() async throws {
        let (model, sample) = try start()
        var room = sample
        room.asks = []
        room.reviews = []
        room.needs = []
        room.messages = [line(901, "The release is on Tuesday."), line(902, "My private number is in the notes."), line(903, "Did you see it?", quoting: 902)]
        model.take(.room(room))
        let window = try show(model, room.code)
        defer { window.isHidden = true }
        try await shot(window, "messages before")
        room.messages = [
            line(901, "The release is on Thursday.", edited: true), line(902, "", deleted: true), line(903, "Did you see it?", quoting: 902, quoteDeleted: true),
        ]
        room.changed = room.messages.prefix(2).map(change)
        model.take(.room(room))
        try await shot(window, "messages deleted and edited")
    }

    func testAViewThatDoesntDecodeIsToldToTheEngine() async throws {
        let engine = Engine()
        engine.standIn = { [weak self] request in
            self?.asked.append(request["op"] as? String ?? "")
            return Data("null".utf8)
        }
        engine.heard("{\"type\":\"a newer push\"}")
        engine.heard("{\"type\":\"room\",\"room\":{\"code\":1}}")
        for _ in 0..<50 where asked.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(asked, ["missed"])
    }

    func testWhatWasKeptGoesWhenTheEngineSaysSo() throws {
        let (model, room) = try start()
        defer { Kept.drop(room.code) }
        model.take(.kept(room.code, Data("{\"v\":2}".utf8)))
        Kept.save(room.code, .late, Data("{}".utf8))
        XCTAssertNotNil(Kept.load([room.code], .history)[room.code])
        model.take(.forget(room.code))
        XCTAssertNil(Kept.load([room.code], .history)[room.code])
        XCTAssertNotNil(Kept.load([room.code], .late)[room.code], "what opened late is another file")
    }

    private func show(_ model: AppModel, _ code: String) throws -> UIWindow {
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { throw XCTSkip("no screen") }
        let lock = Lock()
        lock.locked = false
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(
            rootView: NavigationStack { ConversationScreen(start: Spot(code: code)) }
                .environment(model)
                .environment(lock)
                .environment(\.scenePhase, .active))
        window.makeKeyAndVisible()
        return window
    }

    private func shot(_ window: UIWindow, _ name: String) async throws {
        try await Task.sleep(for: .seconds(1))
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
        let attachment = XCTAttachment(image: image)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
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
        room.changed = changed.map(change)
        model.take(.room(room))
    }

    private func change(_ m: MessageView) -> ChangeView {
        ChangeView(seq: m.seq, deleted: m.isDeleted, body: m.body, shown: m.shown, plain: m.plain)
    }

    private func line(_ seq: Int, _ words: String, from: String = "ana", quoting: Int? = nil, quoteDeleted: Bool = false, deleted: Bool = false, edited: Bool = false)
        -> MessageView
    {
        MessageView(
            seq: seq, from: from, at: Double(seq) * 1000, kind: "msg", body: words, event: false, mine: false,
            quote: quoting.map { QuoteView(seq: $0, from: "ana", words: quoteDeleted ? "" : "the secret", deleted: quoteDeleted) }, choices: [], chosen: nil, waiting: false,
            images: 0, task: nil, reactions: [],
            shown: words, plain: words, deleted: deleted, edited: edited)
    }
}
