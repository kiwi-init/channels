import XCTest

@testable import Channels

@MainActor
final class ListTests: XCTestCase {
    private let ana = "dm:ana~jow"

    private func member(_ name: String, kind: String = "human", person: String? = nil) -> MemberView {
        MemberView(
            name: name, display: name, kind: kind, role: nil, owner: false, lead: false, color: nil, here: true, activity: nil, sponsor: nil, model: nil, harness: nil,
            mono: false, doing: [], person: person)
    }

    private func direct(_ one: String, _ two: String, withMe: Bool = true, to: Aim? = nil, shut: Shut? = nil) -> PlaceView {
        PlaceView(
            key: "dm:\(one)~\(two)", kind: "dm", title: one, with: [one, two], withMe: withMe, task: nil, lastSeq: 1, last: nil, membersOnly: false, to: to, shut: shut)
    }

    private func room() throws -> RoomView {
        var room = try Demo.room()
        room.members = room.members.filter { $0.name != "jow" } + [member("jow", person: "p-jow"), member("jow-2", person: "p-jow"), member("ana", person: "p-ana")]
        room.places = [
            PlaceView(key: "main", kind: "main", title: "general", with: [], withMe: true, task: nil, lastSeq: 1, last: nil),
            PlaceView(key: "room:design", kind: "room", title: "design", with: [], withMe: true, task: nil, lastSeq: 1, last: nil),
            direct("ana", "jow", to: Aim(pk: "ana-key", person: true)),
            direct("gone", "jow", to: Aim(pk: "gone-key", person: true), shut: .left),
            direct("builder", "jow", to: Aim(pk: "agent-key", person: false)),
            direct("jow", "jow-2", to: Aim(pk: "own-key", person: true)),
            direct("jow", "maya"),
            direct("ana", "maya", withMe: false, shut: .others),
        ]
        return room
    }

    private func ask(_ seq: Int, _ place: String?) -> AskView {
        AskView(seq: seq, from: "ana", body: "When?", at: 1, label: "Question for you", choices: [], task: nil, place: place, shown: "When?", plain: "When?")
    }

    func testOnlyRoomsAndConversationsWithAPersonAreListed() throws {
        XCTAssertEqual(try room().listed.map(\.key), ["room:design", ana, "dm:gone~jow"])
    }

    func testTheLeadHasItsOwnPlaceAlsoWhenItIsAPerson() throws {
        var room = try room()
        room.sideKey = ana
        XCTAssertEqual(room.listed.map(\.key), ["room:design", "dm:gone~jow"])
    }

    func testAQuestionStandsOnTheRowOfItsConversation() throws {
        var room = try room()
        room.asks = [ask(1, ana), ask(2, "room:design"), ask(3, "main"), ask(4, nil), ask(5, "task:7"), ask(6, "dm:builder~jow")]
        XCTAssertEqual(room.asks(in: ana).map(\.seq), [1])
        XCTAssertEqual(room.asks(in: "room:design").map(\.seq), [2])
        XCTAssertEqual(room.asks(in: "main").map(\.seq), [3, 4, 5, 6], "a question without a row of its own stays with general")
    }
}
