#if DEBUG
    import Foundation

    @MainActor
    enum MovingReview {
        private static let task = 14
        private static let before = ShownView(seen: 40, round: 1, at: String(repeating: "a", count: 40))
        private static let after = ShownView(seen: 40, round: 2, at: String(repeating: "b", count: 40))

        static func start(_ model: AppModel, _ engine: Engine) {
            guard var room = model.rooms.values.first else { return }
            var now = before
            func show(_ reviews: [ReviewView]) {
                room.reviews = reviews
                room.needs = []
                model.rooms[room.code] = room
            }
            func review() -> ReviewView {
                ReviewView(task: task, title: "Role faces on the iPhone", by: room.lead, at: Date.now.timeIntervalSince1970 * 1000, owner: room.lead, on: now)
            }
            show([review()])
            engine.standIn = { request in
                guard let op = request["op"] as? String, op == "approve" || op == "sendBack" else { throw EngineError.refused(Demo.refusal) }
                if now == before {
                    now = after
                    show([review()])
                }
                guard let on = request["on"] as? [String: Any], NSDictionary(dictionary: on).isEqual(to: now.asked) else {
                    let news = NewsView(kind: "round", name: nil, round: now.round, at: now.at)
                    throw EngineError.changed(ChangedView(task: task, sent: false, news: [news], shown: now))
                }
                show([])
                return Data("null".utf8)
            }
        }
    }
#endif
