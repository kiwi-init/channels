#if DEBUG
    import Foundation

    @MainActor
    enum ManyLines {
        static func start(_ model: AppModel, _ engine: Engine, _ spot: Spot) {
            guard let feed = model.feeds[spot.id] else { return }
            model.feeds[spot.id] = Feed(messages: lines(861, 900) + feed.messages, whole: false)
            var asks = 0
            engine.standIn = { request in
                guard request["op"] as? String == "older", let before = request["before"] as? Int else { return Data("905".utf8) }
                asks += 1
                try await Task.sleep(for: .seconds(2))
                if asks == 2 { throw EngineError.refused("no connection") }
                let size = asks == 1 ? 100 : 10
                return try JSONEncoder().encode(
                    OlderView(messages: lines(before - size, before - 1), before: before - size, end: asks == 1 ? .more : .start, left: asks == 1 ? 0 : 1, wait: 0, error: nil))
            }
        }

        private static func lines(_ from: Int, _ to: Int) -> [MessageView] {
            let start = Date.now.timeIntervalSince1970 * 1000 - 10 * 60_000
            return (from...to).map { seq in
                let words = "Line \(seq)" + String(repeating: " and a little more of it", count: seq % 4)
                return MessageView(
                    seq: seq, from: seq % 3 == 0 ? "jow" : "ana", at: start + Double(seq - 901) * 60_000, kind: "msg", body: words, event: false,
                    mine: seq % 3 == 0, quote: nil, choices: [], chosen: nil, waiting: false, images: 0, task: nil, reactions: [], shown: words, plain: words)
            }
        }
    }
#endif
