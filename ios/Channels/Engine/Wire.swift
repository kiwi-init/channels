import Foundation

enum Connection: String, Codable, Sendable {
    case connecting, live, reconnecting
}

struct Activity: Codable, Sendable, Hashable {
    let state: String
    let tool: String?
    let since: Double?
}

struct MemberView: Codable, Sendable, Hashable, Identifiable {
    let name: String
    let display: String
    let kind: String
    let role: String?
    var face: String? = nil
    let owner: Bool
    let lead: Bool
    let color: String?
    let here: Bool
    let activity: Activity?
    let sponsor: String?
    let model: String?
    let harness: String?
    let mono: Bool
    let doing: [Int]
    var person: String? = nil
    var picture: String? = nil

    var id: String { name }
    var isAgent: Bool { kind == "agent" }
    var isPerson: Bool { !isAgent || owner }
    var working: Bool { activity?.state == "working" }
}

struct QuoteView: Codable, Sendable, Hashable {
    let seq: Int
    let from: String
    let words: String
    var deleted: Bool? = nil

    var text: String { deleted == true ? spoken("Message deleted") : words }
}

struct Chosen: Codable, Sendable, Hashable {
    let choice: String
    let by: String
    let seq: Int
}

struct StepView: Codable, Sendable, Hashable {
    let why: String
    let needsPerson: String
    let todo: [String]?
    let run: [String]?
    let expect: String?
    let links: [String]?

    enum CodingKeys: String, CodingKey {
        case why, needsPerson, run, expect, links
        case todo = "do"
    }
}

enum StepOutcome: String, Codable, Sendable, Hashable {
    case done
    case cant
    case notNeeded = "not-needed"
}

struct StepAnswer: Codable, Sendable, Hashable {
    let by: String
    let outcome: StepOutcome?
}

struct ChangeView: Codable, Sendable, Hashable {
    let seq: Int
    let deleted: Bool
    let body: String
    let shown: String
    let plain: String
}

struct MessageView: Codable, Sendable, Hashable, Identifiable {
    let seq: Int
    let from: String
    let at: Double
    let kind: String
    var body: String
    let event: Bool
    let mine: Bool
    var quote: QuoteView?
    let choices: [String]
    let chosen: Chosen?
    let waiting: Bool
    var images: Int
    let task: Int?
    var reactions: [ReactionView]
    var shown: String
    var plain: String
    var step: StepView? = nil
    var stepAnswer: StepAnswer? = nil
    var membersOnly: Bool? = nil
    var line: String? = nil
    var deleted: Bool? = nil
    var edited: Bool? = nil

    var id: Int { seq }
    var isDeleted: Bool { deleted == true }

    func with(_ change: ChangeView?) -> MessageView {
        guard let change else { return self }
        var next = self
        next.body = change.body
        next.shown = change.shown
        next.plain = change.plain
        next.deleted = change.deleted
        next.edited = !change.deleted
        if change.deleted {
            next.images = 0
            next.reactions = []
        }
        return next
    }

    var text: String { isDeleted ? spoken("Message deleted") : plain }
    var myReaction: String? { reactions.first { $0.mine }?.emoji }
    var date: Date { Date(timeIntervalSince1970: at / 1000) }
}

struct LaterView: Codable, Sendable {
    let waits: String
    let who: String
    var why: String? = nil

    var words: String {
        guard let why, !why.isEmpty else { return said }
        return "\(said) (\(why))"
    }

    private var said: String {
        switch waits {
        case "left": spoken("\(who) isn't in the channel any more, so nothing was sent.")
        case "old": spoken("\(who)'s app is too old for direct messages like this and has to be updated first, so nothing was sent.")
        case "other", "unclear": spoken("More than one member here has been called \(who), so nothing was sent.")
        case "unmade": spoken("The conversation with \(who) couldn't be started, so nothing was sent.")
        default: spoken("This phone doesn't know yet if you and \(who) have a conversation of your own, so nothing was sent. Try again in a moment.")
        }
    }
}

struct ReactionView: Codable, Sendable, Hashable {
    let emoji: String
    let who: [String]
    let mine: Bool
}

struct TaskView: Codable, Sendable, Hashable, Identifiable {
    let id: Int
    let title: String
    let state: String
    let owner: String?
    let review: String?
    let updatedAt: Double
    let createdAt: Double
    let last: String?
    let archived: Bool
    var since: Double? = nil

    var updated: Date { Date(timeIntervalSince1970: updatedAt / 1000) }
}

struct AskView: Codable, Sendable, Hashable, Identifiable {
    let seq: Int
    let from: String
    let body: String
    let at: Double
    let label: String
    let choices: [String]
    let task: Int?
    let place: String?
    let shown: String
    let plain: String
    var readByAll: Bool? = nil

    var id: Int { seq }
    var date: Date { Date(timeIntervalSince1970: at / 1000) }
}

struct ShownView: Codable, Sendable, Hashable {
    var seen: Int? = nil
    var round: Int? = nil
    var at: String? = nil

    var words: String? { round.map { spoken("round \($0) at \(commitWords(at))") } }

    var asked: [String: Any] {
        var fields: [String: Any] = ["seen": seen ?? NSNull()]
        fields["round"] = round
        fields["at"] = at
        return fields
    }
}

struct PressView: Sendable, Equatable {
    let card: String
    let on: ShownView
    let at: Int

    static var now: Int { Int(ProcessInfo.processInfo.systemUptime * 1000) }

    var asked: [String: Any] { ["card": card, "on": on.asked, "at": at] }
}

struct UnsureView: Codable, Sendable, Hashable {
    let task: Int
    let verdict: String
    let outcome: String

    var words: String {
        let id = taskLabel(task)
        if verdict == "approved" {
            return outcome == "late"
                ? spoken("The approval of \(id) was sent, but the channel hasn't confirmed it yet. Look at the task before you approve again.")
                : spoken("The channel refused the approval of \(id). Look at the task.")
        }
        return outcome == "late"
            ? spoken("The rejection of \(id) was sent, but the channel hasn't confirmed it yet. Look at the task before you send it back again.")
            : spoken("The channel refused the rejection of \(id). Look at the task.")
    }
}

struct NewsView: Codable, Sendable, Hashable {
    let kind: String
    let name: String?
    let round: Int?
    let at: String?

    func words(_ task: String) -> String {
        if kind == "new" {
            let words = [name ?? spoken("nobody"), ShownView(round: round, at: at).words].compactMap { $0 }.joined(separator: " · ")
            return spoken("\(task) has only just appeared here: \(words).")
        }
        if kind == "owner" { return spoken("\(task) was reassigned and is now with \(name ?? spoken("nobody")).") }
        if let round { return spoken("\(task) is now in round \(round) at \(commitWords(at)).") }
        return spoken("\(task) has no open review now.")
    }
}

struct ChangedView: Codable, Sendable, Hashable {
    let task: Int
    let sent: Bool
    let news: [NewsView]
    let shown: ShownView?

    var words: String {
        let start = sent ? spoken("It was sent, but the channel refused it.") : spoken("Nothing was sent.")
        return ([start] + news.map { $0.words(taskLabel(task)) } + [spoken("Check it and press again.")]).joined(separator: " ")
    }
}

private func commitWords(_ at: String?) -> String {
    guard let at else { return spoken("no commit") }
    return at.count == 40 && at.allSatisfy(\.isHexDigit) ? String(at.prefix(9)) : at
}

struct ReviewView: Codable, Sendable, Hashable, Identifiable {
    let task: Int
    let title: String
    let by: String?
    let at: Double
    var owner: String? = nil
    var on = ShownView()

    var id: Int { task }
    var date: Date { Date(timeIntervalSince1970: at / 1000) }

    func shown(_ room: RoomView) -> String {
        let words = [owner.map { room.display($0) }, on.words].compactMap { $0 }
        return words.isEmpty ? taskLabel(task) : words.joined(separator: " · ")
    }

    func card(_ name: String, _ room: RoomView) -> WatchedCard {
        WatchedCard(code: room.code, card: name, task: task, on: on)
    }
}

struct NeedView: Codable, Sendable, Hashable, Identifiable {
    let kind: String
    let id: String
    let at: Double
    let from: String?
    let title: String?
    let summary: String?
    let code: String?
    let cwd: String?
    let canAllow: Bool?
    let allower: String?
    let expiresAt: Double?
    let task: Int?
    let name: String?
    let who: String?
    let runs: String?
    let machine: String?
    let sponsor: String?
    let pinned: Bool?
    let ask: Int?
    let v: Int?
    let changed: Bool?
    let text: String?
    let by: String?

    var date: Date { Date(timeIntervalSince1970: at / 1000) }
    var asker: String? { from ?? by }

    var line: String {
        switch kind {
        case "permission": spoken("Allow \(title ?? spoken("a tool"))?")
        case "join": spoken("\(name ?? spoken("Someone")) wants to join")
        default: spoken("Approve the spec of #\(ask ?? 0)")
        }
    }
}

struct Aim: Codable, Sendable, Hashable {
    let pk: String
    let person: Bool

    var asked: [String: Any] { ["pk": pk, "person": person] }
}

enum Shut: String, Codable, Sendable {
    case left, others

    func words(_ title: String) -> String {
        switch self {
        case .left: spoken("\(title) isn't in the channel any more, so you can't write here.")
        case .others: spoken("This conversation is between two others, so you can't write here.")
        }
    }
}

enum OlderEnd: String, Codable, Sendable {
    case more, start, gone
}

struct OlderView: Codable, Sendable {
    let messages: [MessageView]
    let before: Int
    let end: OlderEnd
    let left: Int
    let wait: Double
    let error: String?
}

struct PlaceView: Codable, Sendable, Hashable, Identifiable {
    let key: String
    let kind: String
    let title: String
    let with: [String]
    let withMe: Bool
    let task: Int?
    let lastSeq: Int
    let last: MessageView?
    var late: Bool? = nil
    var count: Int? = nil
    var done: Bool? = nil
    var membersOnly: Bool? = nil
    var to: Aim? = nil
    var shut: Shut? = nil

    var id: String { key }
}

struct IconView: Codable, Sendable, Hashable {
    let kind: String
    let robot: String?
    let emoji: String?
    let mime: String?
    let data: String?
}

struct StandView: Codable, Sendable, Hashable {
    struct Asked: Codable, Sendable, Hashable {
        let seq: Int
        let at: Double
    }

    struct Line: Codable, Sendable, Hashable {
        let text: String
        let task: Int?
        let seq: Int?
    }

    struct Report: Codable, Sendable, Hashable {
        let seq: Int
        let at: Double
        let lines: [Line]
    }

    let label: String
    let lead: String?
    let asked: Asked?
    let report: Report?
    let now: [Int]
    let next: [Int]
    let done: [Int]
}

struct RoomView: Codable, Sendable, Hashable, Identifiable {
    let code: String
    var roomId: String? = nil
    let title: String
    let icon: IconView?
    let me: String
    var root: String? = nil
    let isOwner: Bool
    var connection: Connection
    let gone: String?
    let error: String?
    let head: Int
    let whole: Bool
    let hold: String?
    let charter: String?
    let lead: String?
    var members: [MemberView]
    var messages: [MessageView]
    var changed: [ChangeView]? = nil
    let side: [MessageView]?
    var sideKey: String?
    let sideWhole: Bool
    let tasks: [TaskView]
    var asks: [AskView]
    var reviews: [ReviewView]
    var needs: [NeedView]? = nil
    let last: MessageView?
    let latest: MessageView?
    let latestIn: String
    let place: String
    var places: [PlaceView]
    var stand: StandView? = nil

    var id: String { code }
    var base: String { root ?? me }

    func placeView(_ key: String) -> PlaceView? {
        places.first { $0.key == key }
    }

    func other(in place: PlaceView) -> String? {
        place.kind == "dm" && place.withMe ? place.with.first { $0 != base } : nil
    }

    func dmKey(with name: String) -> String {
        let pair = [base, name].sorted()
        return "dm:\(pair[0])~\(pair[1])"
    }

    func member(_ name: String) -> MemberView? {
        members.first { $0.name == name }
    }

    func isMe(_ name: String) -> Bool {
        guard name != me else { return true }
        guard let mine = member(me)?.person, let theirs = member(name)?.person else { return false }
        return mine == theirs
    }

    var people: [MemberView] {
        var out: [MemberView] = []
        var at: [String: Int] = [:]
        for m in members {
            guard let person = m.person else {
                out.append(m)
                continue
            }
            if let i = at[person] {
                if m.name == me || (out[i].name != me && m.here && !out[i].here) { out[i] = m }
            } else {
                at[person] = out.count
                out.append(m)
            }
        }
        return out
    }

    func display(_ name: String) -> String {
        member(name)?.display ?? name
    }

    var working: Int {
        members.filter { $0.isAgent && $0.working }.count
    }
}

struct EnrollStart: Codable, Sendable {
    let url: String?
    let code: String
}

struct EnrollDigits: Codable, Sendable {
    let digits: String
}

struct EnrollPerson: Codable, Sendable {
    let name: String
    let fingerprint: String
}

struct Reply: Decodable {
    let ok: Bool
    let error: String?
}
