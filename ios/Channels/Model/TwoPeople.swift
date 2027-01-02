#if DEBUG
    import CryptoKit
    import UIKit

    @MainActor
    enum TwoPeople {
        private static let made = !UserDefaults.standard.bool(forKey: "noRoom")
        private static let withPicture = UserDefaults.standard.bool(forKey: "withPicture")

        static func start(_ model: AppModel, _ engine: Engine) {
            guard var room = model.rooms.values.first else { return }
            let place = room.dmKey(with: "ana")
            let start = Date.now.timeIntervalSince1970 * 1000 - 10 * 60_000
            func line(_ seq: Int, _ from: String, _ body: String, choices: [String] = [], membersOnly: Bool = false, images: Int = 0) -> MessageView {
                MessageView(
                    seq: seq, from: from, at: start + Double(seq - 900) * 60_000, kind: "msg", body: body, event: false, mine: from == room.me, quote: nil,
                    choices: choices, chosen: nil, waiting: !choices.isEmpty, images: images, task: nil, reactions: [], shown: body, plain: body,
                    membersOnly: membersOnly)
            }
            let question = line(902, "ana", "Which day do we ship?", choices: ["Tuesday", "Thursday"])
            let inside = [
                line(903, room.me, "I'll read the notes first.", membersOnly: true), line(904, "ana", "Take your time.", membersOnly: true),
            ]
            let away = UserDefaults.standard.string(forKey: "answerWhileAway")
            let second = line(903, "ana", "Who writes the post?", choices: ["Me", "You"])
            let sketch = withPicture ? [line(904, "ana", "A first sketch.", images: 1)] : []
            let messages = [line(901, "ana", "The release notes are ready."), question] + (made ? inside : []) + (away == nil ? [] : [second]) + sketch
            room.members.append(
                MemberView(
                    name: "ana", display: "Ana", kind: "human", role: nil, owner: false, lead: false, color: nil, here: true, activity: nil, sponsor: nil,
                    model: nil, harness: nil, mono: false, doing: []))
            room.places.append(
                PlaceView(
                    key: place, kind: "dm", title: "Ana", with: [room.me, "ana"], withMe: true, task: nil, lastSeq: messages.last?.seq ?? 0, last: messages.last,
                    membersOnly: made,
                    to: Aim(pk: away != nil && UserDefaults.standard.bool(forKey: "openAgain") ? "another-key" : "ana-key", person: true),
                    shut: UserDefaults.standard.bool(forKey: "hasLeft") ? .left : nil))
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
            if UserDefaults.standard.bool(forKey: "firstLine") { write(model, engine) }
            if away != nil { leave(model, engine, Spot(code: room.code, place: place)) }
            if UserDefaults.standard.bool(forKey: "manyLines") { ManyLines.start(model, engine, Spot(code: room.code, place: place)) }
        }

        private static func write(_ model: AppModel, _ engine: Engine) {
            model.demoSends = true
            model.unsent = mine()
            model.unsent.wipe()
            _ = model.unsent.claim("jow")
            engine.standIn = { request in
                if request["op"] as? String == "send" { MovingReview.note(request) }
                return Data("905".utf8)
            }
        }

        private static func leave(_ model: AppModel, _ engine: Engine, _ spot: Spot) {
            model.demoSends = true
            if UserDefaults.standard.bool(forKey: "answerOut") { keepAnAnswer(model, spot) }
            model.unsent = mine()
            if withPicture { model.unsent.wipe() }
            if UserDefaults.standard.bool(forKey: "openAgain") {
                model.hold(model.unsent.claim("jow") ?? [:])
                if let sign = UserDefaults.standard.string(forKey: "photoWith") {
                    model.keep(Draft(text: "my own line"), spot.code, spot.place)
                    model.gallery = {
                        [
                            {
                                try await signed(sign)
                                return black().data
                            }
                        ]
                    }
                }
                let sign = UserDefaults.standard.string(forKey: "retryWith")
                engine.standIn = { request in
                    if request["op"] as? String == "answer" { MovingReview.note(request) }
                    if request["op"] as? String == "image" { return try JSONEncoder().encode(black(16).data.base64EncodedString()) }
                    if let sign { try await signed(sign) }
                    return Data("905".utf8)
                }
                return
            }
            model.unsent.wipe()
            _ = model.unsent.claim("jow")
            model.keep(Draft(attached: [black()]), spot.code, spot.place)
            engine.standIn = { request in
                guard request["op"] as? String == "answer" else { throw EngineError.refused(Demo.refusal) }
                MovingReview.note(request)
                model.path = []
                try await signed(UserDefaults.standard.string(forKey: "backWith") ?? "")
                model.path = [.place(spot)]
                try await Task.sleep(for: .seconds(2))
                throw EngineError.refused("no connection")
            }
        }

        private static func mine() -> Unsent {
            Unsent(name: "unsent-sample") { _ in SymmetricKey(data: Data(repeating: 7, count: 32)) }
        }

        private static func black(_ height: CGFloat = 64) -> Attached {
            let size = CGSize(width: 64, height: height)
            let image = UIGraphicsImageRenderer(size: size).image { $0.fill(CGRect(origin: .zero, size: size)) }
            return Attached(image: image, data: image.jpegData(compressionQuality: 0.8) ?? Data())
        }

        private static func keepAnAnswer(_ model: AppModel, _ spot: Spot) {
            guard let ask = model.rooms[spot.code]?.asks.first(where: { $0.place == spot.place }) else { return }
            let given = Draft(text: "Tuesday", attached: [black()])
            var unsent = mine()
            unsent.wipe()
            _ = unsent.claim("jow")
            unsent.save(
                Pending(
                    id: UUID(), body: given.text, re: nil, at: .now, to: Aim(pk: "ana-key", person: true), attached: given.attached,
                    answer: Answering(ask: ask, id: UUID(), mark: Answering.mark(given))), spot)
        }

        private static func signed(_ sign: String) async throws {
            while !FileManager.default.fileExists(atPath: sign) { try await Task.sleep(for: .milliseconds(200)) }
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
