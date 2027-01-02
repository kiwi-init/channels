import Foundation
import Observation
import SwiftUI
import UIKit

enum Phase: Equatable {
    case starting
    case unlinked
    case ready
    case broken(String)
}

enum Linking: Equatable {
    case idle
    case opening
    case signingIn(url: String?, code: String)
    case asking
    case approve(String)
    case check(name: String, fingerprint: String, digits: String)
    case failed(String)
}

struct Draft {
    var text = ""
    var attached: [Attached] = []

    var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attached.isEmpty }

    func without(_ sent: String) -> Draft {
        let start = text.drop(while: \.isWhitespace)
        let left = start.hasPrefix(sent) ? String(start.dropFirst(sent.count).drop(while: \.isWhitespace)) : text
        return Draft(text: left, attached: attached)
    }
}

struct Reason {
    var text: String
    var on: ShownView
}

func reasonKey(_ code: String, _ task: Int) -> String { "\(code)/\(task)" }

@MainActor
@Observable
final class AppModel {
    static let defaultRelay = "https://channels.kiwiinit.com"
    static let signInRelay = UserDefaults.standard.string(forKey: "relay")

    var phase: Phase = .starting
    var person: String = ""
    var relay: String = ""
    var rooms: [String: RoomView] = [:]
    var linking: Linking = .idle
    var relinkAsked = false
    var path: [Route] = [] {
        didSet {
            guard path != oldValue else { return }
            stay()
            if path.places != oldValue.places { leavePlaces() }
        }
    }
    var tab: AppTab = .chats {
        didSet { if tab != oldValue { stay() } }
    }
    private var moving: UUID?
    var demo = false
    var focusNext: Spot?
    var enrolled = false
    var joining = 0
    var unsaved: String?
    var twoLists = false
    private let push = PushTags()
    private let live = LiveAgents()
    private let github = GitHubSheet()

    var relinking: Bool {
        phase == .ready && (relinkAsked || linking != .idle)
    }
    var seen: [String: Int] = UserDefaults.standard.dictionary(forKey: "seen") as? [String: Int] ?? [:]
    var placeSeen: [String: Int] = UserDefaults.standard.dictionary(forKey: "placeSeen") as? [String: Int] ?? [:]
    var drafts: [String: Draft] = [:]
    var answers: [String: [Pending]] = [:]
    var picks: [Pick] = []
    var sendingBack: [Spot: ReviewView] = [:]
    var reasons: [String: Reason] = [:]
    let covers = Covers()
    var feeds: [String: Feed] = [:]
    var older: [String: Older] = [:]
    #if DEBUG
        var demoSends = false
    #else
        let demoSends = false
    #endif
    var pending: [String: [Pending]] = [:]
    var sentAs: [String: [Int: UUID]] = [:]

    @ObservationIgnored let engine = Engine()
    @ObservationIgnored var unsent = Unsent()
    @ObservationIgnored private var booted = false
    @ObservationIgnored private var shut = false
    @ObservationIgnored private var keeping: Data?
    @ObservationIgnored private let pictures = NSCache<NSString, UIImage>()
    @ObservationIgnored let replies = NSHashTable<Replying>.weakObjects()
    @ObservationIgnored private var wroteMarks: [String: [String: Int]] = [:]
    @ObservationIgnored private var pulledMarks: Set<String> = []
    @ObservationIgnored var keptUnread: Set<String> = []
    @ObservationIgnored private var front = true
    @ObservationIgnored private var leaving: UIBackgroundTaskIdentifier = .invalid
    @ObservationIgnored private var liveing: Task<Void, Never>?
    @ObservationIgnored private var pushing: Task<Void, Never>?
    @ObservationIgnored var resting: Task<Void, Never>?
    @ObservationIgnored var gallery: (@MainActor () async throws -> [PhotoSource])?

    var channels: [RoomView] {
        rooms.values.filter { $0.gone == nil }.sorted { (($0.latest ?? $0.last)?.at ?? 0) > (($1.latest ?? $1.last)?.at ?? 0) }
    }

    func fresh(_ room: RoomView, _ key: String) -> Bool {
        guard let place = room.placeView(key) else { return false }
        if place.late == true { return true }
        guard let last = place.last, !last.mine else { return false }
        let mark = key == "main" ? (seen[room.code] ?? 0) : (placeSeen["\(room.code)|\(key)"] ?? 0)
        return place.lastSeq > mark
    }

    func draft(_ code: String, _ place: String) -> Draft {
        drafts["\(code)|\(place)"] ?? Draft()
    }

    func keep(_ draft: Draft, _ code: String, _ place: String) {
        drafts["\(code)|\(place)"] = draft.isEmpty ? nil : draft
    }

    func about(_ review: ReviewView, in code: String) -> ReviewView {
        var then = review
        then.on = reasons[reasonKey(code, review.task)]?.on ?? review.on
        return rooms[code]?.reviews.first { $0.task == then.task && $0.on == then.on } ?? then
    }

    func write(_ text: String, _ task: Int, on: ShownView, in code: String) {
        let key = reasonKey(code, task)
        reasons[key] = text.isEmpty ? nil : Reason(text: text, on: reasons[key]?.on ?? on)
    }

    func open(_ spot: Spot) async {
        older = older.filter { $0.key == spot.id }
        await open(spot.code, place: spot.place == rooms[spot.code]?.sideKey ? "main" : spot.place)
    }

    func open(_ code: String, place: String) async {
        do {
            try await engine.ask(["op": "open", "code": code, "place": place])
        } catch {
            Trouble.note("open \(place)", error)
        }
    }

    func boot() async {
        guard !booted else { return }
        booted = true
        engine.onPush = { [weak self] push in self?.take(push) }
        engine.onLost = { [weak self] in
            Task { await self?.recover() }
        }
        do {
            try await engine.load()
        } catch {
            phase = .broken(error.localizedDescription)
            return
        }
        #if DEBUG
            if UserDefaults.standard.bool(forKey: "demo") {
                startDemo()
                return
            }
            if let json = ProcessInfo.processInfo.environment["CHANNELS_FIXTURE"] {
                do {
                    let room = try JSONDecoder().decode(RoomView.self, from: Data(json.utf8))
                    rooms[room.code] = room
                    phase = .ready
                    if UserDefaults.standard.bool(forKey: "busy") { Busy.run(json, into: self) }
                    return
                } catch {
                    Trouble.note("CHANNELS_FIXTURE", error)
                }
            }
            switch UserDefaults.standard.string(forKey: "link") {
            case "github": linking = .signingIn(url: "https://github.com/login/device", code: "4F2A-9C1B")
            case "asking": linking = .asking
            case "digits": linking = .approve("482915")
            case "check": linking = .check(name: "Jow", fingerprint: "3fa2 91c0 7be4 d518 0c6a", digits: "482915")
            default: break
            }
        #endif
        await resume()
        #if DEBUG
            if phase == .unlinked, UserDefaults.standard.string(forKey: "link") == "start" { await signIn() }
        #endif
    }

    private func recover() async {
        do {
            try await engine.open()
        } catch {
            phase = .broken(error.localizedDescription)
            return
        }
        await resume()
    }

    private func resume() async {
        if SignOut.unfinished { wipeStored() }
        switch Vault.load() {
        case .empty:
            shut = false
            phase = .unlinked
        case .shut(let why):
            shut = true
            phase = .broken(spoken("Channels can't read its sign-in: \(why.localizedDescription). Unlock this iPhone and it carries on."))
        case .found(let saved):
            shut = false
            store(saved)
            await start(saved)
        }
    }

    func awake() async {
        if phase == .ready, push.stale(Set(rooms.keys)), let token = push.token { await registerPush(token) }
        if shut {
            await resume()
        } else if let keeping {
            store(keeping)
        }
        nudge()
    }

    private func store(_ data: Data) {
        do {
            try Vault.save(data)
            keeping = nil
            unsaved = nil
        } catch {
            keeping = data
            unsaved = String(
                localized:
                    "This iPhone couldn't save your sign-in: \(error.localizedDescription). You stay signed in until Channels closes, and it tries again each time you open it.")
        }
    }

    private func start(_ saved: Data) async {
        let object: [String: Any]
        do {
            guard let parsed = try JSONSerialization.jsonObject(with: saved) as? [String: Any] else { throw EngineError.garbled }
            object = parsed
        } catch {
            Trouble.note("saved sign-in unreadable", error)
            phase = .unlinked
            return
        }
        held(object)
        do {
            try await engine.ask(starting(object))
            phase = .ready
            Task { await tellFront() }
            PushDelegate.onToken = { [weak self] token in Task { await self?.registerPush(token) } }
            PushDelegate.onTap = { [weak self] tag, seq in self?.openPush(tag, seq) }
            Task { await PushTags.ask() }
        } catch {
            phase = .broken(error.localizedDescription)
        }
    }

    func starting(_ saved: [String: Any]) -> [String: Any] {
        let codes = (saved["seats"] as? [[String: Any]] ?? []).compactMap { $0["code"] as? String }
        return ["op": "start", "saved": saved, "kept": Kept.load(codes, .history), "late": Kept.load(codes, .late)]
    }

    private func held(_ saved: [String: Any]) {
        let device = saved["device"] as? [String: Any]
        let owner = saved["person"] as? [String: Any] ?? device?["person"] as? [String: Any]
        person = owner?["name"] as? String ?? ""
        if let kept = unsent.claim(owner?["pk"] as? String) {
            hold(kept)
            sentAs = [:]
        }
        relay = saved["relay"] as? String ?? relay
        enrolled = device != nil
        joining = (saved["seats"] as? [[String: Any]] ?? []).count { $0["requestId"] != nil && ($0["access"] == nil || $0["access"] is NSNull) }
    }

    func take(_ push: Push) {
        switch push {
        case .saved(let data):
            store(data)
            do {
                if let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] { held(object) }
            } catch {
                Trouble.note("saved push unreadable", error)
            }
        case .room(let room):
            if let before = rooms[room.code], before.connection == .live {
                let known = Set(before.asks.map(\.seq))
                let reviewed = Set(before.reviews.map(\.task))
                let seen = Set(before.open.map(\.id))
                if room.asks.contains(where: { !known.contains($0.seq) }) || room.reviews.contains(where: { !reviewed.contains($0.task) })
                    || room.open.contains(where: { !seen.contains($0.id) })
                {
                    UINotificationFeedbackGenerator().notificationOccurred(.warning)
                } else {
                    let open = Set(before.tasks.filter { $0.state != "done" }.map(\.id))
                    if room.tasks.contains(where: { $0.state == "done" && open.contains($0.id) }) {
                        UINotificationFeedbackGenerator().notificationOccurred(.success)
                    }
                }
            }
            let wentLive = room.connection == .live && rooms[room.code]?.connection != .live
            if let changed = room.changed, !changed.isEmpty {
                for (id, feed) in feeds where id.hasPrefix("\(room.code)|") { feeds[id] = feed.with(changed) }
                for reply in replies.allObjects where reply.code == room.code { reply.hears(changed) }
                if changed.contains(where: \.deleted) { pictures.removeAllObjects() }
            }
            follow(room, room.changed ?? [])
            feeds["\(room.code)|\(room.place)"] = Feed(messages: room.messages, whole: room.whole)
            defer { settle(room.code) }
            let grew = (room.messages.last?.seq ?? 0) > (rooms[room.code]?.messages.last?.seq ?? Int.max)
            if grew {
                withAnimation(Motion.sent) { rooms[room.code] = room }
            } else {
                rooms[room.code] = room
            }
            if room.connection == .live { pullOnce(room.code) }
            if wentLive {
                pushSoon()
                liveSoon()
            }
            if !demo { live.follow(rooms) }
        case .gone(let code):
            rooms[code] = nil
            older = older.filter { !$0.key.hasPrefix("\(code)|") }
            picks.removeAll { $0.spot.code == code }
            Kept.drop(code)
            pushSoon()
            liveSoon()
            if !demo { live.follow(rooms) }
        case .left(let code):
            unsent.leave(code)
            pending = pending.filter { !$0.key.hasPrefix("\(code)|") }
            answers = answers.filter { !$0.key.hasPrefix("\(code)|") }
            picks.removeAll { $0.spot.code == code }
        case .kept(let code, let sealed):
            Kept.save(code, .history, sealed)
        case .forget(let code):
            Kept.drop(code, .history)
        case .late(let code, let record):
            if phase != .unlinked { Kept.save(code, .late, record) }
        case .log:
            return
        case .twoLists(let on):
            twoLists = on
        case .removed(let by):
            unlink()
            linking = .failed(spoken("This iPhone was removed from your devices by \(by), so it deleted its keys and channels. Sign in to add it again."))
        }
    }

    func signIn() async {
        linking = .opening
        do {
            var ask: [String: Any] = [
                "op": "enrollBegin", "relay": Self.signInRelay ?? (relay.isEmpty ? Self.defaultRelay : relay), "label": UIDevice.current.name,
                "os": "iOS \(UIDevice.current.systemVersion)",
            ]
            if let user = UserDefaults.standard.string(forKey: "devUser") { ask["user"] = user }
            let started = try await engine.ask(ask, as: EnrollStart.self)
            linking = .signingIn(url: started.url, code: started.code)
            _ = try await engine.ask(["op": "enrollAsk"])
            github.close()
            linking = .asking
            let shown = try await engine.ask(["op": "enrollWait"], as: EnrollDigits.self)
            linking = .approve(shown.digits)
            let person = try await engine.ask(["op": "enrollCheck"], as: EnrollPerson.self)
            linking = .check(name: person.name, fingerprint: person.fingerprint, digits: shown.digits)
        } catch {
            github.close()
            if linking != .idle { linking = .failed(error.localizedDescription) }
        }
    }

    func openGitHub() {
        guard case .signingIn(let url, let code) = linking, let page = url.flatMap(URL.init(string:)) else { return }
        github.open(page, code: code)
    }

    func keepLink() async {
        do {
            let data = try await engine.ask(["op": "enrollFinish"])
            SignOut.end()
            store(data)
            linking = .idle
            relinkAsked = false
            rooms = [:]
            await start(data)
        } catch {
            if linking != .idle { linking = .failed(error.localizedDescription) }
        }
    }

    func refuseLink(_ fingerprint: String) async {
        linking = .failed(
            String(
                localized:
                    "Kept nothing. If your computer never showed \(fingerprint), someone else answered this iPhone. Your computer may still list it under Devices: remove it there."
            ))
        await cancelEnroll()
    }

    private func pushSoon() {
        guard pushing == nil, push.token != nil else { return }
        pushing = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard let self else { return }
            pushing = nil
            if phase == .ready, push.stale(Set(rooms.keys)), let token = push.token { await registerPush(token) }
        }
    }

    func stay() {
        guard moving != nil else { return }
        moving = nil
        Task {
            do {
                try await engine.ask(["op": "stay"])
            } catch {
                Trouble.note("push: couldn't end the move", error)
            }
        }
    }

    private func openPush(_ tag: String, _ seq: Int?) {
        guard let code = push.byTag[tag] else { return }
        stay()
        jump(.place(Spot(code: code)))
        guard let seq else { return }
        let mine = UUID()
        moving = mine
        Task {
            do {
                let place = try await engine.ask(["op": "placeOf", "code": code, "seq": seq], as: String?.self)
                guard moving == mine else { return }
                moving = nil
                guard let place, place != "main" else { return }
                jump(.place(Spot(code: code, place: place)))
            } catch {
                Trouble.note("push: couldn't find the conversation", error)
            }
        }
    }

    private func liveSoon() {
        guard !demo, !LiveAgents.off, liveing == nil else { return }
        liveing = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard let self else { return }
            liveing = nil
            guard phase == .ready else { return }
            do {
                let keys = try await engine.ask(["op": "liveKeys"], as: [LiveKeys].self)
                LiveOpen.save(Dictionary(keys.map { ($0.room, $0.keys) }, uniquingKeysWith: { first, _ in first }))
            } catch {
                Trouble.note("live: couldn't read keys", error)
            }
            live.told = { [weak self] token in Task { await self?.sendLive(token) } }
            live.watchTokens()
            if let start = live.startToken { await sendLive(LiveAgents.Token(start: start)) }
        }
    }

    private func sendLive(_ token: LiveAgents.Token) async {
        guard phase == .ready, !demo, !LiveAgents.off else { return }
        #if DEBUG
            let sandbox = true
        #else
            let sandbox = false
        #endif
        var ask: [String: Any] = ["op": "liveToken", "sandbox": sandbox]
        if let start = token.start { ask["start"] = start }
        if let update = token.update { ask["update"] = update }
        if let room = token.room { ask["room"] = room }
        do {
            let seats = try await engine.ask(ask, as: [LiveTokenResult].self)
            for seat in seats where !seat.ok { Trouble.note("live: \(seat.room) refused: \(seat.error ?? "")") }
        } catch {
            Trouble.note("live: couldn't register", error)
        }
    }

    private func registerPush(_ token: String) async {
        #if DEBUG
            let sandbox = true
        #else
            let sandbox = false
        #endif
        do {
            let seats = try await engine.ask(["op": "push", "token": token, "sandbox": sandbox], as: [PushSeat].self)
            push.take(seats, token: token)
            for seat in seats where !seat.ok { Trouble.note("push: \(seat.label) refused: \(seat.error ?? "")") }
        } catch {
            Trouble.note("push: couldn't register", error)
        }
    }

    func cancelLink() async {
        github.close()
        linking = .idle
        relinkAsked = false
        await cancelEnroll()
    }

    private func cancelEnroll() async {
        do {
            try await engine.ask(["op": "enrollCancel"])
        } catch {
            Trouble.note("enrollCancel", error)
        }
    }

    @discardableResult
    func send(_ spot: Spot, _ item: Pending) async throws -> Int? {
        var ask: [String: Any] = [
            "op": "send", "code": spot.code, "place": spot.place, "body": item.body, "imgs": outgoing(item.attached),
            "line": line(item, item.id),
        ]
        ask["re"] = item.re ?? NSNull()
        let data = try await engine.ask(ask)
        do {
            return try JSONDecoder().decode(Int.self, from: data)
        } catch {
            Trouble.note("send: no seq back", error)
            return nil
        }
    }

    func image(_ code: String, seq: Int, index: Int) async -> UIImage? {
        let key = "\(code)/\(seq)/\(index)" as NSString
        if let hit = pictures.object(forKey: key) { return hit }
        do {
            let data = try await engine.ask(["op": "image", "code": code, "seq": seq, "index": index])
            guard let text = try JSONDecoder().decode(String?.self, from: data) else { return nil }
            guard let raw = Data(base64Encoded: text), let image = UIImage(data: raw) else {
                Trouble.note("image \(key): not a picture")
                return nil
            }
            pictures.setObject(image, forKey: key)
            return image
        } catch {
            Trouble.note("image \(key)", error)
            return nil
        }
    }

    func react(_ code: String, seq: Int, emoji: String?) async throws {
        try await engine.ask(["op": "react", "code": code, "seq": seq, "emoji": emoji ?? NSNull()])
    }

    private func line(_ item: Pending, _ id: UUID) -> [String: Any] {
        ["id": id.uuidString, "at": (item.at.timeIntervalSince1970 * 1000).rounded(), "to": item.to?.asked ?? NSNull()]
    }

    private func outgoing(_ attached: [Attached]) -> [[String: String]] {
        attached.enumerated().map { i, a in ["name": "photo-\(i + 1).jpg", "mime": "image/jpeg", "data": a.data.base64EncodedString()] }
    }

    func answer(_ code: String, seq: Int, text: String, saidOpen: Bool, item: Pending? = nil) async throws {
        endPicks(code) { $0 == seq }
        var request: [String: Any] = ["op": "answer", "code": code, "seq": seq, "text": text, "saidOpen": saidOpen]
        if let item, let answer = item.answer {
            request["imgs"] = outgoing(item.attached)
            request["line"] = line(item, answer.id)
        }
        try await engine.ask(request)
    }

    func answerStep(_ code: String, seq: Int, outcome: StepOutcome, note: String) async throws {
        let said = note.trimmingCharacters(in: .whitespacesAndNewlines)
        if outcome != .done && said.isEmpty { throw EngineError.refused(spoken("Say why first")) }
        var reply: [String: Any] = ["outcome": outcome.rawValue]
        if !said.isEmpty { reply[outcome == .done ? "output" : "reason"] = said }
        try await engine.ask(["op": "answerStep", "code": code, "seq": seq, "reply": reply])
    }

    func card(_ card: WatchedCard, visible: Bool, at: Int) {
        let request: [String: Any] = ["op": "card", "code": card.code, "card": card.card, "task": card.task, "on": card.on.asked, "visible": visible, "at": at]
        Task {
            do {
                try await engine.ask(request)
            } catch {
                Trouble.note("card", error)
            }
        }
    }

    func approve(_ code: String, task: Int, press: PressView) async throws {
        try await engine.ask(["op": "approve", "code": code, "task": task, "press": press.asked])
    }

    func sendReason(_ code: String, task: Int, press: PressView, _ sight: Sight) async throws {
        let key = reasonKey(code, task)
        guard let reason = reasons[key] else { return }
        let why = reason.text.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            try await sight.decide(self) { try await sendBack(code, task: task, why: why, press: press) }
            if let now = reasons[key] {
                let left = Draft(text: now.text).without(why)
                reasons[key] = left.isEmpty ? nil : Reason(text: left.text, on: now.on)
            }
        } catch EngineError.changed(let changed) {
            if let shown = changed.shown {
                reasons[key]?.on = shown
                for spot in sendingBack.keys where spot.code == code && sendingBack[spot]?.task == task { sendingBack[spot]?.on = shown }
            }
            throw EngineError.changed(changed)
        }
    }

    private func sendBack(_ code: String, task: Int, why: String, press: PressView) async throws {
        try await engine.ask(["op": "sendBack", "code": code, "task": task, "why": why, "press": press.asked])
    }

    func allow(_ code: String, id: String, allow: Bool) async throws {
        try await engine.ask(["op": "allow", "code": code, "id": id, "allow": allow])
    }

    func letIn(_ code: String, id: String) async throws {
        try await engine.ask(["op": "letIn", "code": code, "id": id])
    }

    func askReport(_ code: String, place: String) async throws {
        try await engine.ask(["op": "askReport", "code": code, "place": place])
    }

    func turnAway(_ code: String, id: String) async throws {
        try await engine.ask(["op": "turnAway", "code": code, "id": id])
    }

    func approveSpec(_ code: String, ask: Int, v: Int) async throws {
        try await engine.ask(["op": "approveSpec", "code": code, "ask": ask, "v": v])
    }

    func nudge() {
        Task { await refresh() }
    }

    func refresh() async {
        do {
            try await engine.ask(["op": "nudge"])
        } catch {
            Trouble.note("nudge", error)
        }
    }

    private func tellFront() async {
        guard phase == .ready, !demo else { return }
        do {
            try await engine.ask(["op": "front", "on": front])
        } catch {
            Trouble.note("front", error)
        }
    }

    func cameToFront() {
        front = true
        Task { await tellFront() }
        pulledMarks = []
        for (code, room) in rooms where room.connection == .live { pullOnce(code) }
    }

    func wentToBack() {
        front = false
        endLeaving()
        leaving = UIApplication.shared.beginBackgroundTask(withName: "read marks") { [weak self] in
            MainActor.assumeIsolated { self?.endLeaving() }
        }
        Task {
            await tellFront()
            await syncMarks(write: true)
            endLeaving()
        }
    }

    func marksTick() async {
        guard front else { return }
        await syncMarks(write: true)
    }

    private func endLeaving() {
        guard leaving != .invalid else { return }
        UIApplication.shared.endBackgroundTask(leaving)
        leaving = .invalid
    }

    private func pullOnce(_ code: String) {
        guard front, !pulledMarks.contains(code) else { return }
        pulledMarks.insert(code)
        Task { await syncMarks(code, write: false) }
    }

    private func syncMarks(write: Bool) async {
        for code in rooms.keys.sorted() { await syncMarks(code, write: write) }
    }

    private func syncMarks(_ code: String, write: Bool) async {
        guard let room = rooms[code], room.gone == nil else { return }
        let keys = ["main"] + (room.sideKey.map { [$0] } ?? []) + room.listed.map(\.key)
        let local = marks(code, keys)
        if write && (local.isEmpty || wroteMarks[code] == local) { return }
        let merged: [String: Int]
        do {
            merged = try await engine.ask(["op": "marks", "code": code, "marks": local, "write": write], as: [String: Int].self)
        } catch {
            Trouble.note("marks \(code)", error)
            return
        }
        var main = false
        var side = false
        for (key, mark) in merged where keys.contains(key) {
            if keptUnread.contains("\(code)|\(key)") { continue }
            if key == "main" {
                if mark > (seen[code] ?? 0) {
                    seen[code] = mark
                    main = true
                }
            } else if mark > (placeSeen["\(code)|\(key)"] ?? 0) {
                placeSeen["\(code)|\(key)"] = mark
                side = true
            }
        }
        if main { UserDefaults.standard.set(seen, forKey: "seen") }
        if side { UserDefaults.standard.set(placeSeen, forKey: "placeSeen") }
        if write { wroteMarks[code] = marks(code, keys) }
    }

    private func marks(_ code: String, _ keys: [String]) -> [String: Int] {
        var out: [String: Int] = [:]
        for key in keys {
            if let mark = key == "main" ? seen[code] : placeSeen["\(code)|\(key)"] { out[key] = mark }
        }
        return out
    }

    func liveSwitched(_ on: Bool) {
        if on {
            if !demo { live.follow(rooms) }
            liveSoon()
        } else {
            live.stop()
            guard !demo, phase == .ready else { return }
            Task {
                do {
                    _ = try await engine.ask(["op": "liveOff"], as: [LiveTokenResult].self)
                } catch {
                    Trouble.note("live: couldn't take the tokens back", error)
                }
            }
        }
    }

    func openLive(_ url: URL) {
        guard url.scheme == AgentsActivity.scheme, url.host() == "live", let code = live.code(for: url.lastPathComponent, in: rooms) else { return }
        jump(.place(Spot(code: code)))
    }

    func startDemo() {
        do {
            let room = try Demo.room()
            engine.demo = true
            demo = true
            rooms = [room.code: room]
            path = []
            tab = .chats
            phase = .ready
            #if DEBUG
                if UserDefaults.standard.bool(forKey: "reviewMoves") { MovingReview.start(self, engine) }
                if UserDefaults.standard.bool(forKey: "twoPeople") { TwoPeople.start(self, engine) }
            #endif
        } catch {
            Trouble.note("open the sample channel", error)
        }
    }

    func endDemo() {
        engine.demo = false
        demo = false
        rooms = [:]
        feeds = [:]
        older = [:]
        pending = [:]
        path = []
        tab = .chats
        phase = .unlinked
    }

    private func wipeStored() {
        SignOut.begin()
        unsent.wipe()
        Kept.wipe()
        push.forget()
        LiveOpen.wipe()
        if Vault.wipe() { SignOut.end() }
    }

    func unlink() {
        if demo {
            endDemo()
            return
        }
        wipeStored()
        live.stop()
        keeping = nil
        unsaved = nil
        rooms = [:]
        feeds = [:]
        older = [:]
        drafts = [:]
        answers = [:]
        picks = []
        sendingBack = [:]
        reasons = [:]
        pending = [:]
        sentAs = [:]
        path = []
        person = ""
        enrolled = false
        joining = 0
        phase = .unlinked
        let relay = relay
        Task {
            do {
                let dropped = try await engine.ask(["op": "signOut", "relay": relay], as: [PushDrop].self)
                for seat in dropped where !seat.ok { Trouble.note("push: \(seat.label) still registered: \(seat.error ?? "")") }
            } catch {
                Trouble.note("sign out", error)
            }
        }
    }
}
