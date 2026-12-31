#if DEBUG
    import CryptoKit
    import UIKit

    @MainActor
    enum TwoPeople {
        private static let made = !UserDefaults.standard.bool(forKey: "noRoom")

        static func start(_ model: AppModel, _ engine: Engine) {
            guard var room = model.rooms.values.first else { return }
            let place = room.dmKey(with: "ana")
            let start = Date.now.timeIntervalSince1970 * 1000 - 10 * 60_000
            func line(_ seq: Int, _ from: String, _ body: String, choices: [String] = [], membersOnly: Bool = false) -> MessageView {
                MessageView(
                    seq: seq, from: from, at: start + Double(seq - 900) * 60_000, kind: "msg", body: body, event: false, mine: from == room.me, quote: nil,
                    choices: choices, chosen: nil, waiting: !choices.isEmpty, images: 0, task: nil, reactions: [], shown: body, plain: body,
                    membersOnly: membersOnly)
            }
            let question = line(902, "ana", "Which day do we ship?", choices: ["Tuesday", "Thursday"])
            let inside = [
                line(903, room.me, "I'll read the notes first.", membersOnly: true), line(904, "ana", "Take your time.", membersOnly: true),
            ]
            let away = UserDefaults.standard.string(forKey: "answerWhileAway")
            let second = line(903, "ana", "Who writes the post?", choices: ["Me", "You"])
            let messages = [line(901, "ana", "The release notes are ready."), question] + (made ? inside : []) + (away == nil ? [] : [second])
            room.members.append(
                MemberView(
                    name: "ana", display: "Ana", kind: "human", role: nil, owner: false, lead: false, color: nil, here: true, activity: nil, sponsor: nil,
                    model: nil, harness: nil, mono: false, doing: []))
            room.places.append(
                PlaceView(
                    key: place, kind: "dm", title: "Ana", with: [room.me, "ana"], withMe: true, task: nil, lastSeq: messages.last?.seq ?? 0, last: messages.last,
                    membersOnly: made,
                    to: Aim(pk: away != nil && UserDefaults.standard.bool(forKey: "openAgain") ? "another-key" : "ana-key", person: true)))
            let questions = away == nil ? [question] : [question, second]
            for asked in questions {
                room.asks.append(
                    AskView(
                        seq: asked.seq, from: asked.from, body: asked.body, at: asked.at, label: "Question for you", choices: asked.choices, task: nil,
                        place: place, shown: asked.shown, plain: asked.plain, readByAll: made))
            }
            model.rooms[room.code] = room
            model.feeds["\(room.code)|\(place)"] = Feed(messages: messages, whole: true)
            if UserDefaults.standard.bool(forKey: "firstLineRefused") { refuse(model, engine, room, place) }
            if let away { leave(model, engine, Spot(code: room.code, place: place), away) }
        }

        private static func leave(_ model: AppModel, _ engine: Engine, _ spot: Spot, _ away: String) {
            model.demoSends = true
            model.unsent = Unsent(name: "unsent-sample") { _ in SymmetricKey(data: Data(repeating: 7, count: 32)) }
            if UserDefaults.standard.bool(forKey: "openAgain") {
                model.hold(model.unsent.claim("jow") ?? [:])
                if let sign = UserDefaults.standard.string(forKey: "arrivesWith"), let sent = model.answers[spot.id]?.first?.answer {
                    model.keep(Draft(text: "my own line"), spot.code, spot.place)
                    Task {
                        _ = try await said(sign)
                        turnsUp(model, spot, sent.id.uuidString)
                        model.settle(spot.code)
                    }
                }
                if let sign = UserDefaults.standard.string(forKey: "photoWith") {
                    model.keep(Draft(text: "my own line"), spot.code, spot.place)
                    let count = max(1, UserDefaults.standard.integer(forKey: "photos"))
                    let choice = UserDefaults.standard.string(forKey: "choiceWith")
                    model.gallery = {
                        if let choice { _ = try await said(choice) }
                        return (0..<count).map { n -> Picture in
                            {
                                if try await said(sign + (n == 0 ? "" : "-\(n)")) == "unreadable" { return nil }
                                return UIGraphicsImageRenderer(size: CGSize(width: 32, height: 32)).image { $0.fill(CGRect(x: 0, y: 0, width: 32, height: 32)) }
                                    .jpegData(compressionQuality: 0.8)
                            }
                        }
                    }
                }
                let sign = UserDefaults.standard.string(forKey: "retryWith")
                engine.standIn = { request in
                    guard request["op"] as? String == "answer" else { return Data("905".utf8) }
                    MovingReview.note(request)
                    guard let sign else { return Data("905".utf8) }
                    let end = try await said(sign)
                    if end == "lands", let id = (request["line"] as? [String: Any])?["id"] as? String { turnsUp(model, spot, id) }
                    if end != "goes" { throw EngineError.refused("still no connection") }
                    return Data("905".utf8)
                }
                return
            }
            model.unsent.wipe()
            _ = model.unsent.claim("jow")
            let image = UIGraphicsImageRenderer(size: CGSize(width: 64, height: 64)).image { $0.fill(CGRect(x: 0, y: 0, width: 64, height: 64)) }
            model.keep(Draft(attached: [Attached(image: image, data: image.jpegData(compressionQuality: 0.8) ?? Data())]), spot.code, spot.place)
            engine.standIn = { request in
                guard request["op"] as? String == "answer" else { throw EngineError.refused(Demo.refusal) }
                MovingReview.note(request)
                model.path = []
                if away == "hangs" { try await Task.sleep(for: .seconds(600)) }
                try await Task.sleep(for: .seconds(2))
                model.path = [.place(spot)]
                try await Task.sleep(for: .seconds(2))
                throw EngineError.refused("no connection")
            }
        }

        private static func said(_ sign: String) async throws -> String {
            while !FileManager.default.fileExists(atPath: sign) { try await Task.sleep(for: .milliseconds(200)) }
            return try String(contentsOfFile: sign, encoding: .utf8)
        }

        private static func turnsUp(_ model: AppModel, _ spot: Spot, _ id: String) {
            guard let feed = model.feeds[spot.id], let last = feed.messages.last else { return }
            let mine = MessageView(
                seq: last.seq + 1, from: "jow", at: last.at, kind: "msg", body: "Tuesday", event: false, mine: true, quote: nil, choices: [], chosen: nil,
                waiting: false, images: 1, task: nil, reactions: [], shown: "Tuesday", plain: "Tuesday", line: id)
            model.feeds[spot.id] = Feed(messages: feed.messages + [mine], whole: true)
        }

        private static func refuse(_ model: AppModel, _ engine: Engine, _ room: RoomView, _ place: String) {
            let start = UserDefaults.standard.string(forKey: "keptStart")
            var tries = 0
            engine.standIn = { request in
                guard request["op"] as? String == "send" else { throw EngineError.refused(Demo.refusal) }
                MovingReview.note(request)
                tries += 1
                if tries == 1 { throw EngineError.later(LaterView(waits: "old", who: "Ana")) }
                return Data("905".utf8)
            }
            model.demoSends = true
            model.unsent = Unsent(name: "unsent-sample") { _ in
                if start == "keyShut" { throw EngineError.garbled }
                return start == "keyGone" ? nil : SymmetricKey(data: Data(repeating: 7, count: 32))
            }
            if UserDefaults.standard.bool(forKey: "openAgain") {
                tries = 1
                model.hold(model.unsent.claim(start == "otherAccount" ? "maya" : "jow") ?? [:])
                if start == "hidden" { engine.onPush(.gone(room.code)) }
                if start == "left" { engine.onPush(.left(room.code)) }
                model.rooms[room.code] = room
                return
            }
            model.unsent.wipe()
            _ = model.unsent.claim("jow")
            let image = UIGraphicsImageRenderer(size: CGSize(width: 64, height: 64)).image { at in
                UIColor.systemTeal.setFill()
                at.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
            }
            let data = start == "oddPhoto" ? Data("not a picture".utf8) : image.jpegData(compressionQuality: 0.8) ?? Data()
            model.post(Spot(code: room.code, place: place), "Tuesday is fine", re: nil, attached: [Attached(image: image, data: data)])
        }
    }
#endif
