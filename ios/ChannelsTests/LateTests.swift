import SwiftUI
import UIKit
import XCTest

@testable import Channels

@MainActor
final class LateTests: XCTestCase {
    private let place = "dm:ana~jow"
    private var asked: [String] = []
    private var seen: Any?
    private var placeSeen: Any?

    override func setUp() async throws {
        continueAfterFailure = false
        asked = []
        seen = UserDefaults.standard.object(forKey: "seen")
        placeSeen = UserDefaults.standard.object(forKey: "placeSeen")
    }

    override func tearDown() async throws {
        UserDefaults.standard.set(seen, forKey: "seen")
        UserDefaults.standard.set(placeSeen, forKey: "placeSeen")
    }

    func testALateLineIsUnreadBelowYourOwnNewestLine() async throws {
        let model = try start(mine: true)
        let spot = spot(model)
        model.markRead(spot)
        XCTAssertFalse(model.unread(spot))
        XCTAssertEqual(asked, [], "nothing came late")

        opens(model)
        XCTAssertTrue(model.unread(spot))
        model.markRead(spot)
        XCTAssertFalse(model.unread(spot), "it is read at once")
        XCTAssertEqual(model.placeSeen[spot.id], 903)
        try await until("the engine was told") { self.asked == [self.place] }
    }

    func testAViewThatStillHasItLateShowsItAgain() async throws {
        let model = try start(mine: false)
        opens(model)
        model.markRead(spot(model))
        opens(model)
        XCTAssertTrue(model.unread(spot(model)))
        model.markRead(spot(model))
        try await until("the engine was told twice") { self.asked.count == 2 }
    }

    func testMarkedAsUnreadStaysWhenTheLateLineIsRead() async throws {
        let model = try start(mine: false)
        let spot = spot(model)
        opens(model)
        model.markRead(spot)
        model.markUnread(spot)
        XCTAssertTrue(model.unread(spot))
        opens(model, false)
        XCTAssertTrue(model.unread(spot))
        model.markRead(spot)
        XCTAssertFalse(model.unread(spot))
        try await until("the engine was told once") { self.asked == [self.place] }
    }

    func testAnOpenConversationReadsALateLine() async throws {
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { throw XCTSkip("no screen") }
        let model = try start(mine: true)
        let spot = spot(model)
        let lock = Lock()
        lock.locked = false
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(
            rootView: NavigationStack { ConversationScreen(start: spot) }
                .environment(model)
                .environment(lock)
                .environment(\.scenePhase, .active))
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        try await until("the conversation is open") { model.placeSeen[spot.id] == 903 }
        XCTAssertEqual(asked, [])

        opens(model)
        try await until("it was read") { self.asked == [self.place] }
        XCTAssertFalse(model.unread(spot))
        opens(model)
        try await until("the next one too") { self.asked.count == 2 }
    }

    private func start(mine: Bool) throws -> AppModel {
        let model = AppModel()
        var room = try Demo.room()
        let last = MessageView(
            seq: 903, from: mine ? room.me : "ana", at: 903_000, kind: "msg", body: "Tuesday", event: false, mine: mine, quote: nil, choices: [], chosen: nil, waiting: false,
            images: 0, task: nil, reactions: [], shown: "Tuesday", plain: "Tuesday")
        room.places.append(
            PlaceView(
                key: place, kind: "dm", title: "Ana", with: [room.me, "ana"], withMe: true, task: nil, lastSeq: 903, last: last, membersOnly: false,
                to: Aim(pk: "ana-key", person: true)))
        model.rooms = [room.code: room]
        model.feeds["\(room.code)|\(place)"] = Feed(messages: [last], whole: true)
        model.seen = [:]
        model.placeSeen = [:]
        model.engine.standIn = { [weak self] request in
            if request["op"] as? String == "read", let place = request["place"] as? String { self?.asked.append(place) }
            return Data("null".utf8)
        }
        return model
    }

    private func spot(_ model: AppModel) -> Spot {
        Spot(code: model.rooms.keys.first ?? "", place: place)
    }

    private func opens(_ model: AppModel, _ late: Bool = true) {
        let code = spot(model).code
        guard let at = model.rooms[code]?.places.firstIndex(where: { $0.key == place }) else { return XCTFail("no such place") }
        model.rooms[code]?.places[at].late = late
    }

    private func until(_ what: String, _ done: () -> Bool) async throws {
        for _ in 0..<500 {
            if done() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("never: \(what)")
    }
}
