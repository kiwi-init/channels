import SwiftUI
import UIKit
import XCTest

@testable import Channels

@MainActor
final class LateTests: XCTestCase {
    private static let other = "late-tests"
    private var place = "dm:ana~jow"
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
        UserDefaults.standard.removeObject(forKey: "standOpen")
        Kept.drop(Self.other)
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

    func testWhatWaitsIsHandedBackAtTheNextStartWithoutKeptHistory() throws {
        let record = Data(#"{"after":4,"locked":[7],"opened":[5]}"#.utf8)
        let seats: [String: Any] = ["seats": [["code": Self.other]]]
        let model = AppModel()
        model.take(.late(Self.other, record))

        let next = AppModel().starting(seats)
        XCTAssertEqual((next["kept"] as? [String: Any])?.count, 0)
        let late = try XCTUnwrap((next["late"] as? [String: Any])?[Self.other] as? [String: Any])
        XCTAssertEqual(late["after"] as? Int, 4)
        XCTAssertEqual(late["locked"] as? [Int], [7])
        XCTAssertEqual(late["opened"] as? [Int], [5])

        model.take(.gone(Self.other))
        XCTAssertEqual((AppModel().starting(seats)["late"] as? [String: Any])?.count, 0, "it goes with the channel")
        model.phase = .unlinked
        model.take(.late(Self.other, record))
        XCTAssertEqual((AppModel().starting(seats)["late"] as? [String: Any])?.count, 0, "nothing is kept once this iPhone is unlinked")
    }

    func testWay0Page01() async throws { try await rounds(way: 0, page: true, 1) }

    func testWay0Page02() async throws { try await rounds(way: 0, page: true, 2) }

    func testWay0Page03() async throws { try await rounds(way: 0, page: true, 3) }

    func testWay0Page04() async throws { try await rounds(way: 0, page: true, 4) }

    func testWay0Page05() async throws { try await rounds(way: 0, page: true, 5) }

    func testWay0Page06() async throws { try await rounds(way: 0, page: true, 6) }

    func testWay1Page01() async throws { try await rounds(way: 1, page: true, 1) }

    func testWay1Page02() async throws { try await rounds(way: 1, page: true, 2) }

    func testWay1Page03() async throws { try await rounds(way: 1, page: true, 3) }

    func testWay1Page04() async throws { try await rounds(way: 1, page: true, 4) }

    func testWay1Page05() async throws { try await rounds(way: 1, page: true, 5) }

    func testWay1Page06() async throws { try await rounds(way: 1, page: true, 6) }

    func testWay2Page01() async throws { try await rounds(way: 2, page: true, 1) }

    func testWay2Page02() async throws { try await rounds(way: 2, page: true, 2) }

    func testWay2Page03() async throws { try await rounds(way: 2, page: true, 3) }

    func testWay2Page04() async throws { try await rounds(way: 2, page: true, 4) }

    func testWay2Page05() async throws { try await rounds(way: 2, page: true, 5) }

    func testWay2Page06() async throws { try await rounds(way: 2, page: true, 6) }

    func testWay3Page01() async throws { try await rounds(way: 3, page: true, 1) }

    func testWay3Page02() async throws { try await rounds(way: 3, page: true, 2) }

    func testWay3Page03() async throws { try await rounds(way: 3, page: true, 3) }

    func testWay3Page04() async throws { try await rounds(way: 3, page: true, 4) }

    func testWay3Page05() async throws { try await rounds(way: 3, page: true, 5) }

    func testWay3Page06() async throws { try await rounds(way: 3, page: true, 6) }

    func testWay0Plain01() async throws { try await rounds(way: 0, page: false, 1) }

    func testWay0Plain02() async throws { try await rounds(way: 0, page: false, 2) }

    func testWay0Plain03() async throws { try await rounds(way: 0, page: false, 3) }

    func testWay1Plain01() async throws { try await rounds(way: 1, page: false, 1) }

    func testWay1Plain02() async throws { try await rounds(way: 1, page: false, 2) }

    func testWay1Plain03() async throws { try await rounds(way: 1, page: false, 3) }

    func testWay2Plain01() async throws { try await rounds(way: 2, page: false, 1) }

    func testWay2Plain02() async throws { try await rounds(way: 2, page: false, 2) }

    func testWay2Plain03() async throws { try await rounds(way: 2, page: false, 3) }

    func testWay3Plain01() async throws { try await rounds(way: 3, page: false, 1) }

    func testWay3Plain02() async throws { try await rounds(way: 3, page: false, 2) }

    func testWay3Plain03() async throws { try await rounds(way: 3, page: false, 3) }

    private func rounds(way: Int, page: Bool, _ part: Int) async throws {
        Probe.way = way
        Probe.watch()
        for round in 1...10 {
            let name = "way \(way) \(page ? "page" : "plain") \(part).\(round)"
            Probe.begin(name)
            asked = []
            if page { try await standOnce() } else { try await openOnce() }
            Probe.end(name)
        }
    }

    private func openOnce() async throws {
        place = "main"
        let model = try start(mine: false)
        model.demo = true
        UserDefaults.standard.set(false, forKey: "standOpen")
        let window = try show(model)
        defer { window.isHidden = true }
        try await Task.sleep(for: .milliseconds(900))
        Probe.look()
    }

    private func standOnce() async throws {
        place = "main"
        let model = try start(mine: false)
        let spot = spot(model)
        XCTAssertNotNil(model.shown(spot)?.stand)
        model.demo = true
        UserDefaults.standard.set(true, forKey: "standOpen")
        let window = try show(model)
        defer { window.isHidden = true }
        try await until("the page lies over the conversation") { model.covers.count == 1 && model.seen[spot.code] == 903 }

        opens(model)
        grows(model, to: 904)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(asked, [])
        XCTAssertEqual(model.seen[spot.code], 903)
        XCTAssertTrue(model.unread(spot))

        model.covers.count = 0
        try await until("it was read once the page was gone") { self.asked == [self.place] }
        XCTAssertEqual(model.seen[spot.code], 904)
        XCTAssertFalse(model.unread(spot))
        try await Task.sleep(for: .milliseconds(400))
        Probe.look()
    }

    func testAnOpenConversationReadsALateLine() async throws {
        let model = try start(mine: true)
        let spot = spot(model)
        let window = try show(model)
        defer { window.isHidden = true }
        try await until("the conversation is open") { model.placeSeen[spot.id] == 903 }
        XCTAssertEqual(asked, [])

        opens(model)
        try await until("it was read") { self.asked == [self.place] }
        XCTAssertFalse(model.unread(spot))
        opens(model)
        try await until("the next one too") { self.asked.count == 2 }
    }

    private func show(_ model: AppModel) throws -> UIWindow {
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { throw XCTSkip("no screen") }
        let lock = Lock()
        lock.locked = false
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(
            rootView: NavigationStack { ConversationScreen(start: spot(model)) }
                .environment(model)
                .environment(lock)
                .environment(\.scenePhase, .active))
        window.makeKeyAndVisible()
        return window
    }

    private func start(mine: Bool) throws -> AppModel {
        let model = AppModel()
        var room = try Demo.room()
        let last = line(903, from: mine ? room.me : "ana", mine: mine)
        room.places.removeAll { $0.key == place }
        room.places.append(shownPlace(room, 903, last))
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

    private func line(_ seq: Int, from: String, mine: Bool) -> MessageView {
        MessageView(
            seq: seq, from: from, at: Double(seq) * 1000, kind: "msg", body: "Tuesday", event: false, mine: mine, quote: nil, choices: [], chosen: nil, waiting: false,
            images: 0, task: nil, reactions: [], shown: "Tuesday", plain: "Tuesday")
    }

    private func shownPlace(_ room: RoomView, _ lastSeq: Int, _ last: MessageView, late: Bool = false) -> PlaceView {
        PlaceView(
            key: place, kind: place == "main" ? "main" : "dm", title: "Ana", with: place == "main" ? [] : [room.me, "ana"], withMe: place != "main", task: nil, lastSeq: lastSeq,
            last: last, late: late, membersOnly: false, to: place == "main" ? nil : Aim(pk: "ana-key", person: true))
    }

    private func grows(_ model: AppModel, to seq: Int) {
        guard let room = model.rooms[spot(model).code], let at = room.places.firstIndex(where: { $0.key == place }) else { return XCTFail("no such place") }
        model.rooms[room.code]?.places[at] = shownPlace(room, seq, line(seq, from: "ana", mine: false), late: room.places[at].late == true)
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
        XCTAssertTrue(done(), "never: \(what)")
    }
}
