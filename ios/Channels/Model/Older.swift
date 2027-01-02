import SwiftUI

struct Older {
    private(set) var before: Int
    private(set) var messages: [MessageView] = []
    private(set) var end = OlderEnd.more
    private(set) var unsure = false
    private(set) var error: String?
    private var load: UUID?
    private var heard: [ChangeView] = []

    init(before: Int) {
        self.before = before
    }

    var loading: Bool { load != nil }

    func isIn(_ load: UUID) -> Bool { self.load == load }

    mutating func starts(_ load: UUID) {
        self.load = load
        error = nil
        heard = []
    }

    mutating func ends(_ error: String? = nil) {
        load = nil
        self.error = error ?? self.error
        heard = []
    }

    mutating func hears(_ changed: [ChangeView]) {
        guard !changed.isEmpty else { return }
        messages = Self.with(messages, changed)
        if loading { heard += changed }
    }

    mutating func add(_ got: OlderView) {
        before = min(before, got.before)
        messages = Self.joined(Self.with(got.messages, heard), messages)
        end = got.end
        unsure = unsure || got.left > 0
        error = got.error
        heard = []
    }

    func following(_ was: [MessageView], _ now: [MessageView]) -> Older? {
        guard let first = now.map(\.seq).min() else { return nil }
        guard let last = was.map(\.seq).max() else { return self }
        guard first <= last else { return nil }
        var next = self
        next.messages = Self.joined(messages, was.filter { $0.seq < first })
        return next
    }

    private static func joined(_ kept: [MessageView], _ more: [MessageView]) -> [MessageView] {
        let known = Set(kept.map(\.seq))
        return (kept + more.filter { !known.contains($0.seq) }).sorted { $0.seq < $1.seq }
    }

    private static func with(_ messages: [MessageView], _ changed: [ChangeView]) -> [MessageView] {
        Feed(messages: messages, whole: false).with(changed).messages
    }
}

extension RoomView {
    func with(_ older: Older?) -> RoomView {
        guard let older else { return self }
        let first = messages.map(\.seq).min() ?? .max
        return showing(place, Feed(messages: older.messages.filter { $0.seq < first } + messages, whole: whole || older.end == .start))
    }
}

extension AppModel {
    func mayHaveEarlier(_ spot: Spot) -> Bool {
        guard let room = shown(spot), !room.whole else { return false }
        let open = rooms[spot.code].map { spot.place == $0.sideKey || spot.place == $0.place } ?? false
        return !room.messages.isEmpty || ((open || feeds[spot.id] != nil) && room.connection == .live)
    }

    func earlier(_ spot: Spot, came: (Int) -> Void = { _ in }) async {
        guard let room = shown(spot) else { return }
        var held = older[spot.id] ?? Older(before: room.messages.map(\.seq).min() ?? room.head + 1)
        guard !held.loading, !room.whole, held.end != .gone else { return }
        let load = UUID()
        held.starts(load)
        older[spot.id] = held
        func mine() -> Bool { older[spot.id]?.isIn(load) ?? false }
        defer { if mine() { older[spot.id]?.ends() } }
        do {
            while mine(), let before = older[spot.id]?.before {
                let got = try await engine.ask(["op": "older", "code": spot.code, "place": spot.place, "before": before], as: OlderView.self)
                guard mine() else { return }
                let first = shown(spot)?.messages.first { !$0.event }?.seq
                var calm = Transaction()
                calm.disablesAnimations = true
                withTransaction(calm) {
                    older[spot.id]?.add(got)
                    if let first, !got.messages.isEmpty { came(first) }
                }
                if !got.messages.isEmpty || got.end != .more || got.error != nil { return }
                try await Task.sleep(for: .milliseconds(got.wait))
            }
        } catch is CancellationError {
            return
        } catch {
            if mine() { older[spot.id]?.ends(error.localizedDescription) }
        }
    }

    func follow(_ id: String, _ was: [MessageView], _ now: [MessageView]) {
        guard let held = older[id] else { return }
        older[id] = held.following(was, now)
    }

    func follow(_ room: RoomView, _ changed: [ChangeView]) {
        let mine = older.keys.filter { $0.hasPrefix("\(room.code)|") }
        for id in mine { older[id]?.hears(changed) }
        let at = "\(room.code)|\(room.place)"
        follow(at, feeds[at]?.messages ?? [], room.messages)
        let before = rooms[room.code]?.sideKey
        if before != room.sideKey {
            for key in [before, room.sideKey].compactMap({ $0 }) { older["\(room.code)|\(key)"] = nil }
        } else if let key = room.sideKey {
            follow("\(room.code)|\(key)", Feed(messages: rooms[room.code]?.side ?? [], whole: false).with(changed).messages, room.side ?? [])
        }
        for id in mine {
            let key = String(id.dropFirst(room.code.count + 1))
            if key.hasPrefix("room:"), room.placeView(key) == nil { older[id] = nil }
        }
    }
}
