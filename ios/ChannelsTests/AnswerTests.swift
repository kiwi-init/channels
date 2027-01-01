import CryptoKit
import SwiftUI
import UIKit
import XCTest

@testable import Channels

@MainActor
private final class Gate {
    private var end: Result<Void, Error>?

    func open() { end = .success(()) }
    func fail() { end = .failure(EngineError.refused("no connection")) }

    func wait() async throws {
        while true {
            if let end { return try end.get() }
            try await Task.sleep(for: .milliseconds(5))
        }
    }
}

@MainActor
@Observable
private final class Seen {
    var covered = false
    @ObservationIgnored var came = 0
    @ObservationIgnored var went = 0
    @ObservationIgnored var above = false
}

private struct Below: View {
    @Bindable var seen: Seen

    var body: some View {
        Color.clear
            .onAppear { seen.came += 1 }
            .onDisappear { seen.went += 1 }
            .fullScreenCover(isPresented: $seen.covered) {
                Color.clear
                    .onAppear { seen.above = true }
                    .onDisappear { seen.above = false }
            }
    }
}

@MainActor
final class AnswerTests: XCTestCase {
    private let place = "dm:ana~jow"
    private var store = ""
    private var sent: [[String: Any]] = []
    private var relay: @MainActor () async throws -> Void = {}

    private var refuses: @MainActor () async throws -> Void { return { throw EngineError.refused("no connection") } }

    override func setUp() async throws {
        continueAfterFailure = false
        store = "unsent-\(UUID().uuidString)"
        sent = []
        relay = refuses
    }

    override func tearDown() async throws {
        var kept = unsent()
        kept.wipe()
    }

    func testAnAnswerIsKeptBeforeItIsClearThatItArrived() async throws {
        let never = Gate()
        relay = { try await never.wait() }
        let model = try start()
        answer(model, 902, "Tuesday", [photo()])
        try await until("it went out") { sent.count == 1 }

        relay = {}
        let later = try start()
        let kept = try XCTUnwrap(later.refused(spot(later)).first)
        XCTAssertEqual(kept.body, "Tuesday")
        XCTAssertEqual(kept.attached.count, 1)
        XCTAssertNil(kept.why, "nobody knows whether it arrived")
        answer(later, 902, kept.body, kept.attached)
        try await until("the second try arrived") { rows(later).isEmpty }
        XCTAssertEqual(try line(0), try line(1), "the same words are the same answer")
        XCTAssertEqual(((sent[1]["line"] as? [String: Any])?["to"] as? [String: Any])?["pk"] as? String, "ana-key")
        try nothingIsKept()
    }

    func testOtherWordsAreAnotherAnswer() async throws {
        let model = try start()
        try await refuse(model, 902, "Tuesday")
        try await refuse(model, 902, "Thursday")
        try await refuse(model, 902, "Thursday")
        XCTAssertNotEqual(try line(0), try line(1))
        XCTAssertEqual(try line(1), try line(2))
        XCTAssertEqual(rows(model).count, 1)
    }

    func testAnAnswerThatTurnsUpLetsOnlyItsQuestionGo() async throws {
        let model = try start()
        model.keep(Draft(text: "my own line"), spot(model).code, place)
        try await refuse(model, 902, "Tuesday")
        try await refuse(model, 903, "me")
        try turnsUp(model, 0)
        model.settle(spot(model).code)
        XCTAssertEqual(rows(model).map { $0.ask?.seq }, [903])
        XCTAssertEqual(model.draft(spot(model).code, place).text, "my own line")
        XCTAssertEqual(rows(try start()).map { $0.ask?.seq }, [903], "also at the next start")
    }

    func testARetryThatFailsAfterItsAnswerTurnedUpCountsAsSent() async throws {
        let model = try start()
        try await refuse(model, 902, "Tuesday")
        let gate = Gate()
        relay = { try await gate.wait() }
        answer(model, 902, "Tuesday")
        try await until("the retry is out") { sent.count == 2 }
        try turnsUp(model, 0)
        XCTAssertEqual(rows(model).count, 1)
        gate.fail()
        try await until("it counts as sent") { rows(model).isEmpty }
        try nothingIsKept()
    }

    func testAnAnswerThatIsOutTakesNoChanges() async throws {
        let model = try start()
        try await refuse(model, 902, "Tuesday", [photo()])
        let gate = Gate()
        relay = { try await gate.wait() }
        answer(model, 902, "Tuesday", rows(model)[0].attached)
        let out = rows(model)[0]
        XCTAssertFalse(out.failed)
        model.rewrite(out, spot(model)) { $0 = Pending(id: $0.id, body: "", re: nil, at: .now, to: $0.to, failed: true, answer: $0.answer) }
        XCTAssertEqual(rows(model)[0].body, "Tuesday")
        XCTAssertEqual(rows(model)[0].attached.count, 1)
        gate.fail()
        try await until("refused again") { rows(model).first?.failed == true }
        write(model, "Thursday")
        XCTAssertEqual(rows(model)[0].body, "Thursday")
    }

    func testAnAnswerThrownAwayIsGone() async throws {
        let model = try start()
        try await refuse(model, 902, "Tuesday", [photo()])
        model.throwAway(rows(model)[0], spot(model))
        XCTAssertTrue(rows(model).isEmpty)
        try nothingIsKept()
    }

    func testAPictureTakenOutIsSavedAtOnceAndWordsAfterAPause() async throws {
        let model = try start()
        try await refuse(model, 902, "Tuesday", [photo()])
        model.rewrite(rows(model)[0], spot(model)) { $0.attached = [] }
        XCTAssertEqual(rows(try start())[0].attached.count, 0)
        XCTAssertEqual(rows(try start())[0].body, "Tuesday")
        write(model, "Tuesday or later")
        try await Task.sleep(for: .milliseconds(900))
        let later = rows(try start())[0]
        XCTAssertEqual(later.body, "Tuesday or later")
        XCTAssertEqual(later.why, "no connection")
    }

    func testAPictureForAnAnswerClearedByHandGoesNowhere() async throws {
        let model = try start()
        try await refuse(model, 902, "Tuesday")
        let gate = Gate()
        pick(model, 902, [picture(gate)])
        let before = rows(model)[0].id
        write(model, "")
        XCTAssertTrue(model.picks.isEmpty, "clearing ends the pick at once")
        XCTAssertNotEqual(rows(model)[0].id, before)
        model.leaveBox(spot(model))
        XCTAssertTrue(rows(model).isEmpty, "a cleared answer goes with its question")
        gate.open()
        try await quiet()
        XCTAssertTrue(rows(model).isEmpty)
        XCTAssertTrue(model.draft(spot(model).code, place).isEmpty)
        try nothingIsKept()
    }

    func testTakingOutTheLastPictureClearsAnAnswerWithoutWords() async throws {
        let model = try start()
        try await refuse(model, 902, "Tuesday", [photo()])
        write(model, "")
        XCTAssertEqual(rows(model)[0].attached.count, 1)
        let gate = Gate()
        pick(model, 902, [picture(gate)])
        model.rewrite(rows(model)[0], spot(model)) { $0.attached = [] }
        XCTAssertTrue(model.picks.isEmpty)
        try nothingIsKept()
    }

    func testAPictureThatIsLoadingStaysWithItsAnswerOverAnotherQuestion() async throws {
        let model = try start()
        try await refuse(model, 902, "Tuesday")
        let gate = Gate()
        pick(model, 902, [picture(gate)])
        model.leaveBox(spot(model))
        XCTAssertEqual(model.picksIn(spot(model), 902, rows(model)[0].id).map(\.state), [.loading], "its place is still there")
        XCTAssertTrue(model.picksIn(spot(model), 903, nil).isEmpty, "another question isn't held up")
        gate.open()
        try await until("it landed") { rows(model)[0].attached.count == 1 }
        XCTAssertTrue(model.draft(spot(model).code, place).isEmpty)
        XCTAssertEqual(rows(try start())[0].attached.count, 1, "and is saved")
    }

    func testAChoiceMadeAfterItsAnswerIsGoneGoesNowhere() async throws {
        let model = try start()
        for ends in ["settled", "thrown away", "channel left"] {
            sent = []
            try await refuse(model, 902, "Tuesday")
            model.openPicker(spot(model), 902, rows(model)[0].id)
            switch ends {
            case "settled":
                try turnsUp(model, 0)
                model.settle(spot(model).code)
            case "thrown away": model.throwAway(rows(model)[0], spot(model))
            default: model.take(.left(spot(model).code))
            }
            model.chosen([{ self.photo().data }])
            XCTAssertTrue(model.picks.isEmpty, ends)
            try await quiet()
            XCTAssertTrue(rows(model).isEmpty, ends)
            XCTAssertTrue(model.draft(spot(model).code, place).isEmpty, ends)
        }
        try nothingIsKept()
    }

    func testAPictureForADraftEndsWithItsBox() async throws {
        let model = try start()
        for seq in [nil, 902] {
            let gate = Gate()
            pick(model, seq, [picture(gate)])
            model.leaveBox(spot(model))
            gate.open()
            try await quiet()
            XCTAssertTrue(model.draft(spot(model).code, place).isEmpty)
        }
        pick(model, nil, [{ self.photo().data }])
        try await until("it landed") { model.draft(self.spot(model).code, self.place).attached.count == 1 }
        XCTAssertTrue(model.picks.isEmpty)
    }

    func testEveryPictureHasItsOwnPlace() async throws {
        let model = try start()
        let first = Gate()
        pick(model, nil, [picture(first), { self.photo().data }])
        XCTAssertEqual(model.picks.count, 2)
        let taken = model.picks[1]
        model.picks.removeAll { $0 == taken }
        XCTAssertEqual(model.picks.map(\.state), [.loading], "the other one is still awaited")
        first.open()
        try await until("the first landed") { model.picks.isEmpty }
        try await quiet()
        XCTAssertEqual(model.draft(spot(model).code, place).attached.count, 1)
    }

    func testAPictureThatCannotBeReadDoesNotHoldUpTheNext() async throws {
        let model = try start()
        let denied = Gate()
        denied.fail()
        pick(model, nil, [picture(denied), { nil }, { Data("not a picture".utf8) }, { self.photo().data }])
        try await until("the last landed") { model.draft(self.spot(model).code, self.place).attached.count == 1 }
        XCTAssertEqual(model.picks.map(\.state), [.failed, .failed, .failed])
        XCTAssertTrue(sent.isEmpty)
        model.openPicker(spot(model), nil, nil)
        XCTAssertEqual(model.picks.map(\.state), [.open], "the next pick starts without the old notice")
    }

    func testAPictureForAQuestionThatIsAnsweredGoesNowhere() async throws {
        for how in ["a tapped choice", "from outside"] {
            let model = try start()
            let gate = Gate()
            let other = Gate()
            pick(model, 903, [picture(other)])
            pick(model, 902, [picture(gate)])
            if how == "from outside" {
                model.rooms[spot(model).code]?.asks.removeAll { $0.seq == 902 }
                model.settle(spot(model).code)
            } else {
                relay = {}
                try await model.answer(spot(model).code, seq: 902, text: "One", saidOpen: false)
            }
            XCTAssertEqual(model.picks.map(\.seq), [903], how)
            gate.open()
            try await quiet()
            XCTAssertTrue(model.draft(spot(model).code, place).isEmpty, how)
            other.open()
            try await until("the other question's picture landed") { model.draft(spot(model).code, place).attached.count == 1 }
        }
    }

    func testAPictureOfAQuestionStaysWhileTheChannelIsNotLive() async throws {
        let model = try start()
        pick(model, 902, [picture(Gate())])
        model.rooms[spot(model).code]?.connection = .connecting
        model.rooms[spot(model).code]?.asks = []
        model.settle(spot(model).code)
        XCTAssertEqual(model.picks.map(\.seq), [902])
    }

    func testOnlyAnotherPlaceEndsAPick() async throws {
        let model = try start()
        let here = spot(model)
        let gate = Gate()
        model.path = [.place(here)]
        try await refuse(model, 903, "me")
        write(model, "")
        pick(model, nil, [picture(gate)])
        model.path.append(.tasks(here.code))
        model.tab = .needs
        XCTAssertEqual(model.picks.map(\.state), [.loading])
        XCTAssertEqual(rows(model).count, 1)
        model.path.append(.place(Spot(code: here.code)))
        XCTAssertTrue(model.picks.isEmpty)
        XCTAssertTrue(rows(model).isEmpty, "a cleared answer goes too")
        gate.open()
        try await quiet()
        XCTAssertTrue(model.draft(here.code, place).isEmpty)
    }

    func testARefusedAnswerComesBackAfterACancelledPicker() async throws {
        let model = try start()
        try await refuse(model, 902, "Tuesday")
        model.openPicker(spot(model), nil, nil)
        XCTAssertNil(model.comingBack(spot(model)), "not while the picker is open")
        model.closedPicker()
        XCTAssertNil(model.comingBack(spot(model)), "the pictures may still come")
        try await until("the picker counts as cancelled") { model.picks.isEmpty }
        XCTAssertEqual(model.comingBack(spot(model))?.body, "Tuesday")
    }

    func testPicturesThatComeAfterThePickerHasClosedStay() async throws {
        let model = try start()
        let gate = Gate()
        model.openPicker(spot(model), nil, nil)
        model.closedPicker()
        try await Task.sleep(for: .milliseconds(100))
        model.chosen([picture(gate)])
        try await Task.sleep(for: .seconds(1))
        XCTAssertEqual(model.picks.map(\.state), [.loading])
        gate.open()
        try await until("the picture is in the draft") { model.draft(spot(model).code, place).attached.count == 1 }
    }

    func testAPickerOpenedAgainAtOnceIsNotEndedByTheOneBefore() async throws {
        let model = try start()
        let gate = Gate()
        gate.open()
        model.openPicker(spot(model), nil, nil)
        model.closedPicker()
        model.openPicker(spot(model), nil, nil)
        try await Task.sleep(for: .seconds(1))
        XCTAssertEqual(model.picks.map(\.state), [.open])
        model.chosen([picture(gate)])
        try await until("the picture is in the draft") { model.draft(spot(model).code, place).attached.count == 1 }
    }

    func testAViewComesAgainAsOftenAsACoverSentItAway() async throws {
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { throw XCTSkip("no screen") }
        let seen = Seen()
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: Below(seen: seen))
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        try await until("the view is there") { seen.came == 1 }
        seen.covered = true
        try await until("the cover is there") { seen.above }
        try await Task.sleep(for: .seconds(1))
        let went = seen.went
        seen.covered = false
        try await until("the cover is gone") { !seen.above }
        try await Task.sleep(for: .seconds(1))
        XCTAssertEqual(seen.came, went + 1)
        let note = XCTAttachment(string: "A full-screen cover called onDisappear of the view below it \(went) times.")
        note.name = "what a cover does"
        note.lifetime = .keepAlways
        add(note)
    }

    private func unsent() -> Unsent {
        Unsent(name: store) { _ in SymmetricKey(data: Data(repeating: 7, count: 32)) }
    }

    private func start() throws -> AppModel {
        let model = AppModel()
        var room = try Demo.room()
        let messages = [question(902, "Which day do we ship?"), question(903, "Who writes the post?")]
        room.places.append(
            PlaceView(
                key: place, kind: "dm", title: "Ana", with: [room.me, "ana"], withMe: true, task: nil, lastSeq: 903, last: messages.last, membersOnly: false,
                to: Aim(pk: "ana-key", person: true)))
        for message in messages { room.asks.append(ask(message)) }
        model.rooms = [room.code: room]
        model.feeds["\(room.code)|\(place)"] = Feed(messages: messages, whole: true)
        model.unsent = unsent()
        model.hold(model.unsent.claim("jow") ?? [:])
        model.engine.standIn = { [weak self] request in
            if request["op"] as? String == "answer" {
                self?.sent.append(request)
                try await self?.relay()
            }
            return Data("905".utf8)
        }
        return model
    }

    private func question(_ seq: Int, _ body: String) -> MessageView {
        MessageView(
            seq: seq, from: "ana", at: Double(seq) * 1000, kind: "msg", body: body, event: false, mine: false, quote: nil, choices: ["One", "Two"], chosen: nil,
            waiting: true, images: 0, task: nil, reactions: [], shown: body, plain: body)
    }

    private func ask(_ message: MessageView) -> AskView {
        AskView(
            seq: message.seq, from: message.from, body: message.body, at: message.at, label: "Question for you", choices: message.choices, task: nil, place: place,
            shown: message.body, plain: message.body)
    }

    private func spot(_ model: AppModel) -> Spot {
        Spot(code: model.rooms.keys.first ?? "", place: place)
    }

    private func rows(_ model: AppModel) -> [Pending] {
        model.answers[spot(model).id] ?? []
    }

    private func answer(_ model: AppModel, _ seq: Int, _ text: String, _ photos: [Attached] = []) {
        guard let asked = model.rooms.values.first?.asks.first(where: { $0.seq == seq }) else { return XCTFail("no question \(seq)") }
        model.answer(spot(model), asked, given: Draft(text: text, attached: photos), saidOpen: false)
    }

    private func refuse(_ model: AppModel, _ seq: Int, _ text: String, _ photos: [Attached] = []) async throws {
        relay = refuses
        answer(model, seq, text, photos)
        try await until("refused") { rows(model).first { $0.ask?.seq == seq }?.failed == true }
    }

    private func write(_ model: AppModel, _ text: String) {
        model.rewrite(rows(model)[0], spot(model)) { $0.body = text }
    }

    private func pick(_ model: AppModel, _ seq: Int?, _ pictures: [PhotoSource]) {
        model.openPicker(spot(model), seq, rows(model).first { $0.ask?.seq == seq }?.id)
        model.chosen(pictures)
    }

    private func picture(_ gate: Gate) -> PhotoSource {
        return {
            try await gate.wait()
            return self.photo().data
        }
    }

    private func photo() -> Attached {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 32, height: 32)).image { $0.fill(CGRect(x: 0, y: 0, width: 32, height: 32)) }
        return Attached(image: image, data: image.jpegData(compressionQuality: 0.8) ?? Data())
    }

    private func turnsUp(_ model: AppModel, _ at: Int) throws {
        let id = spot(model).id
        let feed = try XCTUnwrap(model.feeds[id])
        let mine = MessageView(
            seq: 950, from: "jow", at: 950_000, kind: "msg", body: "Tuesday", event: false, mine: true, quote: nil, choices: [], chosen: nil, waiting: false,
            images: 0, task: nil, reactions: [], shown: "Tuesday", plain: "Tuesday", line: try line(at))
        model.feeds[id] = Feed(messages: feed.messages + [mine], whole: true)
    }

    private func line(_ at: Int) throws -> String {
        try XCTUnwrap((sent[at]["line"] as? [String: Any])?["id"] as? String)
    }

    private func nothingIsKept() throws {
        XCTAssertTrue(rows(try start()).isEmpty, "nothing is kept any more")
    }

    private func quiet() async throws {
        try await Task.sleep(for: .milliseconds(300))
    }

    private func until(_ what: String, _ done: () -> Bool) async throws {
        for _ in 0..<500 {
            if done() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("never: \(what)")
    }
}
