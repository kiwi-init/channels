import CryptoKit
import Foundation
import Observation
import UIKit

struct Spot: Hashable, Codable, Sendable {
    let code: String
    var place = "main"

    var id: String { "\(code)|\(place)" }
    var general: Bool { place == "main" }
}

enum RowKind: Sendable {
    case group, lead
}

enum Filter: String, CaseIterable, Sendable {
    case all, needs, unread

    var title: String {
        switch self {
        case .all: spoken("Conversations")
        case .needs: spoken("Needs You")
        case .unread: spoken("Unread")
        }
    }

    var symbol: String {
        switch self {
        case .all: "bubble.left.and.bubble.right"
        case .needs: "hand.raised"
        case .unread: "envelope.badge"
        }
    }
}

struct Answering: Codable, Equatable {
    let ask: AskView
    let id: UUID
    let mark: String

    static func mark(_ given: Draft) -> String {
        var hash = SHA256()
        hash.update(data: Data(given.text.trimmingCharacters(in: .whitespacesAndNewlines).utf8))
        for photo in given.attached { hash.update(data: Data(SHA256.hash(data: photo.data))) }
        return Data(hash.finalize()).base64EncodedString()
    }
}

struct Pending: Identifiable, Equatable {
    var id: UUID
    var body: String
    let re: Int?
    let at: Date
    var to: Aim?
    var attached: [Attached] = []
    var seq: Int?
    var failed = false
    var why: String?
    var answer: Answering?

    var given: Draft { Draft(text: body, attached: attached) }
    var blank: Bool { given.isEmpty }
    var ask: AskView? { answer?.ask }
}

@MainActor
@Observable
final class Replying {
    @ObservationIgnored let code: String
    var to: MessageView?

    init(_ code: String, to: MessageView? = nil) {
        self.code = code
        self.to = to
    }

    func hears(_ changed: [ChangeView]) {
        guard let seq = to?.seq, let change = changed.first(where: { $0.seq == seq }) else { return }
        to = to?.with(change)
    }
}

struct Feed {
    let messages: [MessageView]
    let whole: Bool

    func with(_ changed: [ChangeView]) -> Feed {
        guard !changed.isEmpty else { return self }
        let now = Dictionary(changed.map { ($0.seq, $0) }, uniquingKeysWith: { first, _ in first })
        return Feed(
            messages: messages.map { m in
                var next = m.with(now[m.seq])
                next.quote = m.quote.map { quote in
                    now[quote.seq].map { QuoteView(seq: quote.seq, from: quote.from, words: $0.plain, deleted: $0.deleted) } ?? quote
                }
                return next
            }, whole: whole)
    }
}

struct Row: Identifiable {
    let spot: Spot
    let kind: RowKind
    let room: RoomView
    let place: PlaceView?
    let title: String
    let qualifier: String?
    let unread: Bool
    let asks: [AskView]
    let reviews: [ReviewView]
    let draft: Draft?

    var id: String { spot.id }
    var last: MessageView? { kind == .group ? room.latest ?? place?.last : place?.last }
    var lastAt: Double { last?.at ?? 0 }
    var others: [NeedView] { kind == .group ? room.open : [] }
    var needs: Int { asks.count + reviews.count + others.count }

    var need: String? {
        let words = others.first?.line ?? asks.first?.plain ?? reviews.first.map { "\(taskLabel($0.task)) \($0.title)" }
        return words?.replacingOccurrences(of: "\n", with: " ")
    }

    private var origin: String {
        guard kind == .group, room.latest != nil else { return "" }
        if room.latestIn.hasPrefix("task:"), let task = Int(room.latestIn.dropFirst(5)) { return spoken(" in \(taskLabel(task))") }
        return room.latestIn.hasPrefix("dm:") ? spoken(" in a direct thread") : ""
    }
    var lead: String? { kind == .lead ? room.lead : nil }

    var working: Bool {
        switch kind {
        case .group: room.working > 0
        case .lead: lead.flatMap { room.member($0) }?.working ?? false
        }
    }

    var fullTitle: String {
        qualifier.map { "\(title) · \($0)" } ?? title
    }

    var line: String {
        if room.connection == .connecting && last == nil { return spoken("Connecting…") }
        if let need { return spoken("Needs you: \(need)") }
        if let draft { return spoken("Draft: \(draft.text.isEmpty ? spoken("Photo") : draft.text.replacingOccurrences(of: "\n", with: " "))") }
        guard let last else { return kind == .lead ? spoken("Message \(title) directly") : spoken("No messages yet") }
        let body =
            last.body.isEmpty && last.images > 0
            ? (last.images == 1 ? spoken("Photo") : spoken("\(last.images) Photos")) : last.text.replacingOccurrences(of: "\n", with: " ")
        if kind == .lead { return last.mine ? spoken("You: \(body)") : body }
        return "\(last.mine ? spoken("You") : room.display(last.from))\(origin): \(body)"
    }
}

func othersOf(_ members: [MemberView], me: String) -> [MemberView] {
    let mine = members.first { $0.name == me }?.person
    return members.filter { $0.name != me && (mine == nil || $0.person != mine) }
}

extension RoomView {
    var open: [NeedView] { needs ?? [] }

    var leadSpot: Spot? { sideKey.map { Spot(code: code, place: $0) } }

    func other(than spot: Spot) -> Spot? {
        spot.general ? leadSpot : Spot(code: code)
    }

    func withPerson(_ place: PlaceView) -> Bool {
        guard place.key != sideKey, place.to?.person == true, let other = other(in: place) else { return false }
        return !isMe(other)
    }

    var listed: [PlaceView] {
        places.filter { $0.kind == "room" } + places.filter(withPerson)
    }

    func asks(in key: String) -> [AskView] {
        guard key == "main" else { return asks.filter { $0.place == key } }
        let own = Set(listed.map(\.key) + (sideKey.map { [$0] } ?? []))
        return asks.filter { ask in ask.place.map { !own.contains($0) } ?? true }
    }

    func elsewhere() -> [AskView] {
        asks.filter { $0.place != "main" && $0.place != sideKey }
    }

    func showing(_ key: String, _ feed: Feed?) -> RoomView {
        RoomView(
            code: code, title: title, icon: icon, me: me, isOwner: isOwner, connection: connection, gone: gone, error: error, head: head,
            whole: feed?.whole ?? false, hold: hold, charter: charter, lead: lead, members: members, messages: feed?.messages ?? [], changed: changed, side: side,
            sideKey: sideKey, sideWhole: sideWhole, tasks: tasks, asks: asks, reviews: reviews, needs: needs, last: last, latest: latest, latestIn: latestIn, place: key,
            places: places)
    }

    func spotTitle(_ key: String) -> String {
        guard key != "main" else { return title }
        if key == sideKey, let lead { return display(lead) }
        if let title = placeView(key)?.title { return title }
        if let id = taskIn(key) { return "\(taskLabel(id)) \(tasks.first { $0.id == id }?.title ?? "")".trimmingCharacters(in: .whitespaces) }
        if let other = dmWith(key) { return display(other) }
        return title
    }

    func taskIn(_ key: String) -> Int? {
        key.hasPrefix("task:") ? Int(key.dropFirst(5)) : nil
    }

    func dmWith(_ key: String) -> String? {
        guard key.hasPrefix("dm:") else { return nil }
        let pair = key.dropFirst(3).split(separator: "~").map(String.init)
        guard pair.count == 2, pair.contains(where: isMe) else { return nil }
        return pair.first { !isMe($0) }
    }
}

extension RoomView {
    func stillLoading(_ key: String) -> Bool {
        dmWith(key) != nil && placeView(key)?.to == nil
    }
}

extension AppModel {
    func hold(_ kept: [String: [Pending]]) {
        pending = kept.mapValues { $0.filter { $0.ask == nil } }
        answers = kept.mapValues { $0.filter { $0.ask != nil } }
        picks = []
    }

    func answer(_ spot: Spot, _ ask: AskView, given: Draft, saidOpen: Bool) {
        let account = unsent.owner
        let before = answers[spot.id]?.first { $0.ask?.seq == ask.seq }
        let mark = Answering.mark(given)
        let same = before.flatMap { $0.answer?.mark == mark ? $0 : nil }
        let item = Pending(
            id: before?.id ?? UUID(), body: given.text, re: nil, at: same?.at ?? .now,
            to: before.map(\.to) ?? rooms[spot.code]?.placeView(ask.place ?? spot.place)?.to, attached: given.attached,
            answer: Answering(ask: ask, id: same?.answer?.id ?? UUID(), mark: mark))
        answers[spot.id] = (answers[spot.id] ?? []).filter { $0.id != item.id } + [item]
        store(item, spot)
        Task {
            do {
                try await answer(
                    spot.code, seq: ask.seq, text: given.text.trimmingCharacters(in: .whitespacesAndNewlines), saidOpen: saidOpen, item: item)
            } catch {
                Trouble.note("send from the composer", error)
                guard unsent.owner == account else { return }
                settle(spot.code)
                guard let at = answers[spot.id]?.firstIndex(where: { $0.id == item.id }), var back = answers[spot.id]?[at] else { return }
                back.failed = true
                back.why = error.localizedDescription
                answers[spot.id]?[at] = back
                store(back, spot)
                return
            }
            if unsent.owner == account { throwAway(item, spot) }
        }
    }

    func refused(_ spot: Spot) -> [Pending] {
        answers[spot.id]?.filter { $0.failed && !$0.blank } ?? []
    }

    func rewrite(_ item: Pending, _ spot: Spot, _ change: (inout Pending) -> Void) {
        guard let at = answers[spot.id]?.firstIndex(where: { $0.id == item.id && $0.failed }) else { return }
        let before = answers[spot.id]?[at] ?? item
        var now = before
        change(&now)
        let cleared = now.blank && !before.blank
        if cleared { now.id = UUID() }
        answers[spot.id]?[at] = now
        if cleared {
            unsent.drop(before.id, spot.code)
            endPicks(spot, before.id)
        } else if now.blank {
            return
        } else if before.blank || now.attached != before.attached {
            store(now, spot)
        } else {
            resting?.cancel()
            resting = Task {
                do { try await Task.sleep(for: .milliseconds(500)) } catch {
                    // Newer words are on their way and save themselves.
                    return
                }
                saveRefused(spot)
            }
        }
    }

    func saveRefused(_ spot: Spot) {
        for item in refused(spot) { store(item, spot) }
    }

    func throwAway(_ item: Pending, _ spot: Spot) {
        endPicks(spot, item.id)
        unsent.drop(item.id, spot.code)
        answers[spot.id]?.removeAll { $0.id == item.id }
    }

    func rows(_ filter: Filter = .all) -> [Row] {
        let live = channels
        let many = live.count > 1
        var out: [Row] = []
        for room in live {
            let general = Spot(code: room.code)
            out.append(
                Row(
                    spot: general, kind: .group, room: room, place: room.placeView("main"), title: room.title, qualifier: nil,
                    unread: fresh(room, "main"), asks: room.asks(in: "main"), reviews: room.reviews, draft: drafts[general.id]))
            if let spot = room.leadSpot, let lead = room.lead {
                out.append(
                    Row(
                        spot: spot, kind: .lead, room: room, place: room.placeView(spot.place), title: room.display(lead), qualifier: many ? room.title : nil,
                        unread: fresh(room, spot.place), asks: room.asks(in: spot.place), reviews: [], draft: drafts[spot.id]))
            }
        }
        let kept: [Row] =
            switch filter {
            case .all: out
            case .needs: out.filter { $0.needs > 0 }
            case .unread: out.filter { $0.unread }
            }
        return kept.sorted { ($0.lastAt, $0.title) > ($1.lastAt, $1.title) }
    }

    func row(_ spot: Spot) -> Row? {
        rows(.all).first { $0.spot == spot }
    }

    var waiting: Int { channels.reduce(0) { $0 + $1.asks.count + $1.reviews.count + $1.open.count } }

    func unread(_ spot: Spot) -> Bool {
        guard let room = rooms[spot.code] else { return false }
        return fresh(room, spot.place)
    }

    func markRead(_ spot: Spot) {
        keptUnread.remove(spot.id)
        guard let place = rooms[spot.code]?.placeView(spot.place) else { return }
        if place.late == true { readLate(spot) }
        let top = place.lastSeq
        if spot.general {
            guard top > (seen[spot.code] ?? 0) else { return }
            seen[spot.code] = top
            UserDefaults.standard.set(seen, forKey: "seen")
        } else {
            guard top > (placeSeen[spot.id] ?? 0) else { return }
            placeSeen[spot.id] = top
            UserDefaults.standard.set(placeSeen, forKey: "placeSeen")
        }
    }

    private func readLate(_ spot: Spot) {
        guard let at = rooms[spot.code]?.places.firstIndex(where: { $0.key == spot.place }) else { return }
        rooms[spot.code]?.places[at].late = false
        Task {
            do {
                try await engine.ask(["op": "read", "code": spot.code, "place": spot.place])
            } catch {
                Trouble.note("read \(spot.place)", error)
            }
        }
    }

    func canMarkUnread(_ spot: Spot) -> Bool {
        guard let last = rooms[spot.code]?.placeView(spot.place)?.last else { return false }
        return !last.mine
    }

    func markUnread(_ spot: Spot) {
        guard canMarkUnread(spot), let last = rooms[spot.code]?.placeView(spot.place)?.last else { return }
        keptUnread.insert(spot.id)
        if spot.general {
            seen[spot.code] = last.seq - 1
            UserDefaults.standard.set(seen, forKey: "seen")
        } else {
            placeSeen[spot.id] = last.seq - 1
            UserDefaults.standard.set(placeSeen, forKey: "placeSeen")
        }
    }

    func markAllRead() {
        for row in rows(.unread) { markRead(row.spot) }
    }

    func shown(_ spot: Spot) -> RoomView? {
        guard let room = rooms[spot.code] else { return nil }
        let held =
            if spot.place == room.sideKey {
                room.showing(spot.place, Feed(messages: room.side ?? [], whole: room.sideWhole))
            } else {
                room.place == spot.place ? room : room.showing(spot.place, feeds[spot.id])
            }
        return held.with(older[spot.id])
    }

    func post(_ spot: Spot, _ body: String, re: Int?, attached: [Attached] = []) {
        post(spot, kept(spot, body, re: re, attached: attached))
    }

    func kept(_ spot: Spot, _ body: String, re: Int?, attached: [Attached]) -> Pending {
        let item = Pending(id: UUID(), body: body, re: re, at: .now, to: rooms[spot.code]?.placeView(spot.place)?.to, attached: attached)
        store(item, spot)
        return item
    }

    private func store(_ item: Pending, _ spot: Spot) {
        if !demo || demoSends { unsent.save(item, spot) }
    }

    func post(_ spot: Spot, _ item: Pending) {
        pending[spot.id, default: []].append(item)
        deliver(item, spot)
    }

    func retry(_ item: Pending, _ spot: Spot) {
        guard let at = pending[spot.id]?.firstIndex(where: { $0.id == item.id && $0.failed }) else { return }
        pending[spot.id]?[at].failed = false
        pending[spot.id]?[at].why = nil
        deliver(item, spot)
    }

    func drop(_ item: Pending, _ spot: Spot) {
        unsent.drop(item.id, spot.code)
        pending[spot.id]?.removeAll { $0.id == item.id }
    }

    private func deliver(_ item: Pending, _ spot: Spot) {
        if demo && !demoSends {
            if let at = pending[spot.id]?.firstIndex(where: { $0.id == item.id }) { pending[spot.id]?[at].seq = -1 - at }
            return
        }
        Task {
            do {
                let sent = try await send(spot, item)
                unsent.drop(item.id, spot.code)
                guard let seq = sent else {
                    pending[spot.id]?.removeAll { $0.id == item.id }
                    return
                }
                sentAs[spot.code, default: [:]][seq] = item.id
                if let at = pending[spot.id]?.firstIndex(where: { $0.id == item.id }) { pending[spot.id]?[at].seq = seq }
                settle(spot.code)
            } catch {
                Trouble.note("send", error)
                guard let at = pending[spot.id]?.firstIndex(where: { $0.id == item.id }) else { return }
                pending[spot.id]?[at].failed = true
                pending[spot.id]?[at].why = error.localizedDescription
                UINotificationFeedbackGenerator().notificationOccurred(.error)
            }
        }
    }

    func settle(_ code: String) {
        guard let room = rooms[code] else { return }
        for (id, list) in pending where id.hasPrefix("\(code)|") && !list.isEmpty {
            let key = String(id.dropFirst(code.count + 1))
            let shown = key == room.sideKey ? room.side ?? [] : feeds[id]?.messages ?? []
            let have = Set(shown.map(\.seq))
            let lines = Dictionary(shown.compactMap { m in m.line.map { ($0, m.seq) } }, uniquingKeysWith: { first, _ in first })
            let kept = list.filter { item in
                guard let seq = lines[item.id.uuidString] else { return item.seq.map { !have.contains($0) } ?? true }
                unsent.drop(item.id, code)
                sentAs[code, default: [:]][seq] = item.id
                return false
            }
            if kept.count != list.count { pending[id] = kept }
        }
        dropLandedAnswers(code, room)
        guard room.connection == .live else { return }
        let open = Set(room.asks.map(\.seq))
        endPicks(code) { !open.contains($0) }
    }

    private func dropLandedAnswers(_ code: String, _ room: RoomView) {
        let waiting = answers.filter { $0.key.hasPrefix("\(code)|") && !$0.value.isEmpty }
        guard !waiting.isEmpty else { return }
        var shown = Set((room.side ?? []).compactMap(\.line))
        for (id, feed) in feeds where id.hasPrefix("\(code)|") { shown.formUnion(feed.messages.compactMap(\.line)) }
        for (id, list) in waiting {
            for item in list {
                guard let answer = item.answer, shown.contains(answer.id.uuidString), answer.mark == Answering.mark(item.given) else { continue }
                throwAway(item, Spot(code: code, place: String(id.dropFirst(code.count + 1))))
            }
        }
    }
}
