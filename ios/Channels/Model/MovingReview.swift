#if DEBUG
    import UIKit

    @MainActor
    enum MovingReview {
        private static let task = 14
        private static let later = UserDefaults.standard.bool(forKey: "reviewLater")
        private static let before = ShownView(seen: later ? nil : 40, round: 1, at: String(repeating: "a", count: 40))
        private static let after = ShownView(seen: later ? nil : 40, round: 2, at: String(repeating: "b", count: 40))

        static func start(_ model: AppModel, _ engine: Engine) {
            guard var room = model.rooms.values.first else { return }
            if UserDefaults.standard.bool(forKey: "messageByCard") {
                let words = "The faces are ready"
                room.messages.append(
                    MessageView(
                        seq: (room.messages.map(\.seq).max() ?? 0) + 1, from: room.lead ?? room.me, at: Date.now.timeIntervalSince1970 * 1000 - 1000, kind: "msg",
                        body: words, event: false, mine: false, quote: nil, choices: [], chosen: nil, waiting: false, images: 0, task: nil, reactions: [],
                        shown: words, plain: words))
            }
            var now = before
            var fresh = UserDefaults.standard.bool(forKey: "reviewNew")
            func show(_ reviews: [ReviewView]) {
                room.reviews = reviews
                room.needs = []
                model.rooms[room.code] = room
            }
            func review() -> ReviewView {
                ReviewView(task: task, title: "Role faces on the iPhone", by: room.lead, at: Date.now.timeIntervalSince1970 * 1000, owner: room.lead, on: now)
            }
            show([review()])
            if UserDefaults.standard.bool(forKey: "draftPhoto") {
                let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { $0.fill(CGRect(x: 0, y: 0, width: 8, height: 8)) }
                model.keep(Draft(attached: [Attached(image: image, data: image.jpegData(compressionQuality: 0.8) ?? Data())]), room.code, "main")
            }
            engine.standIn = { request in
                guard let op = request["op"] as? String, ["card", "approve", "sendBack"].contains(op) else { throw EngineError.refused(Demo.refusal) }
                note(request)
                if op == "card" {
                    if later && now == before && (request["card"] as? String) == "dock" {
                        now = after
                        show([review()])
                    }
                    return Data("null".utf8)
                }
                if fresh {
                    fresh = false
                    let news = NewsView(kind: "new", name: nil, round: now.round, at: now.at)
                    throw EngineError.changed(ChangedView(task: task, sent: false, news: [news], shown: now))
                }
                if UserDefaults.standard.bool(forKey: "reviewSlow") {
                    try await Task.sleep(for: .seconds(8))
                    now = after
                    show([review()])
                    return Data("null".utf8)
                }
                if now == before {
                    now = after
                    show([review()])
                }
                guard let on = (request["press"] as? [String: Any])?["on"] as? [String: Any], NSDictionary(dictionary: on).isEqual(to: now.asked) else {
                    let news = NewsView(kind: "round", name: nil, round: now.round, at: now.at)
                    throw EngineError.changed(ChangedView(task: task, sent: false, news: [news], shown: now))
                }
                show([])
                return Data("null".utf8)
            }
        }

        private static func note(_ request: [String: Any]) {
            guard let path = UserDefaults.standard.string(forKey: "cardLog") else { return }
            do {
                let line = try JSONSerialization.data(withJSONObject: request) + Data("\n".utf8)
                let url = URL(fileURLWithPath: path)
                let before = FileManager.default.fileExists(atPath: path) ? try Data(contentsOf: url) : Data()
                try (before + line).write(to: url)
            } catch {
                Trouble.note("cardLog", error)
            }
        }
    }
#endif
