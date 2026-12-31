import SwiftUI
import UIKit

struct NeedsScreen: View {
    @Environment(AppModel.self) private var model
    @State private var failed: String?

    private func open(_ spot: Spot) {
        model.jump(.place(spot))
    }

    private var rooms: [RoomView] {
        model.channels.filter { !$0.asks.isEmpty || !$0.reviews.isEmpty || !$0.open.isEmpty }
    }

    var body: some View {
        List {
            ForEach(rooms, id: \.code) { room in
                Text(room.title)
                    .type(.meta, .semibold)
                    .foregroundStyle(Tone.ink3)
                    .padding(.top, 10)
                    .bare()
                ForEach(room.open) { need in
                    NavigationLink {
                        NeedDetail(need: need, room: room, open: open)
                    } label: {
                        NeedsRow(face: need.kind == "join" ? nil : need.from, room: room, kind: NeedText.label(need), text: NeedText.title(need), at: need.at)
                    }
                    .bare()
                    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                        if need.kind == "permission" {
                            Button("Deny", systemImage: "xmark", role: .destructive) { quick { try await model.allow(room.code, id: need.id, allow: false) } }
                        }
                    }
                    .swipeActions(edge: .leading, allowsFullSwipe: true) {
                        if need.kind == "permission" && need.canAllow == true {
                            Button("Allow Once", systemImage: "checkmark") { quick { try await model.allow(room.code, id: need.id, allow: true) } }
                                .tint(.green)
                        }
                    }
                    .contextMenu {
                        if need.kind == "permission" && need.canAllow == true {
                            Button("Allow Once", systemImage: "checkmark") { quick { try await model.allow(room.code, id: need.id, allow: true) } }
                        }
                        if need.kind == "permission" {
                            Button("Deny", systemImage: "xmark", role: .destructive) { quick { try await model.allow(room.code, id: need.id, allow: false) } }
                        }
                        Button("Open the Conversation", systemImage: "bubble.left") {
                            open(Spot(code: room.code, place: need.task.map { "task:\($0)" } ?? "main"))
                        }
                    }
                }
                ForEach(room.asks) { ask in
                    NavigationLink {
                        AskDetail(ask: ask, room: room, open: open)
                    } label: {
                        NeedsRow(face: ask.from, room: room, kind: NeedText.asked(ask, room), text: ask.plain, at: ask.at)
                    }
                    .bare()
                    .contextMenu {
                        Button("Open the Conversation", systemImage: "bubble.left") { open(Spot(code: room.code, place: ask.place ?? "main")) }
                    }
                }
                ForEach(room.reviews) { review in
                    ReviewNeed(review: review, room: room, open: open, run: quick)
                }
            }
        }
        .listStyle(.plain)
        .framesCards()
        .covering(failed != nil)
        .scrollContentBackground(.hidden)
        .background(Tone.canvas)
        .overlay {
            if rooms.isEmpty {
                ContentUnavailableView("Nothing needs you", systemImage: "checkmark.circle", description: Text("Questions, permissions and reviews for you show up here."))
            }
        }
        .navigationTitle("Needs You")
        .navigationBarTitleDisplayMode(.inline)
        .alert("Couldn't do that", isPresented: Binding(get: { failed != nil }, set: { if !$0 { failed = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(failed ?? "")
        }
    }

    private func quick(_ go: @escaping () async throws -> Void) {
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        Task {
            do {
                try await go()
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            } catch {
                failed = error.localizedDescription
                UINotificationFeedbackGenerator().notificationOccurred(.error)
            }
        }
    }
}

extension View {
    func bare() -> some View {
        listRowBackground(Color.clear).listRowSeparator(.hidden)
    }
}

private struct ReviewNeed: View {
    let review: ReviewView
    let room: RoomView
    let open: (Spot) -> Void
    let run: @MainActor (@escaping () async throws -> Void) -> Void
    @Environment(AppModel.self) private var model
    @State private var sight = Sight()

    private var card: WatchedCard { review.card("needs", room) }

    var body: some View {
        NavigationLink {
            ReviewDetail(review: review, room: room, open: open)
        } label: {
            NeedsRow(
                face: review.by, room: room, kind: spoken("Review \(taskLabel(review.task))"), text: review.title, at: review.at,
                shown: ReviewWords(text: review.shown(room), card: card, sight: sight)
            )
            .pressed(sight, on: card)
        }
        .id(card.place)
        .bare()
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button("Approve", systemImage: "checkmark", action: press)
                .tint(.green)
        }
        .contextMenu {
            Button("Approve", systemImage: "checkmark", action: press)
            Button("Open \(taskLabel(review.task))", systemImage: "bubble.left") { open(Spot(code: room.code, place: "task:\(review.task)")) }
        }
    }

    private func press() {
        let press = sight.lift(card.press)
        run { try await sight.decide(model) { try await model.approve(room.code, task: review.task, press: press) } }
    }
}

private struct ReviewWords {
    let text: String
    let card: WatchedCard
    let sight: Sight
}

private struct NeedsRow: View {
    let face: String?
    let room: RoomView
    let kind: String
    let text: String
    let at: Double
    var shown: ReviewWords? = nil

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            if let face {
                Face(name: face, member: room.member(face), size: 30)
            } else {
                ChannelAvatar(room: room, size: 30)
            }
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(kind).type(.meta, .semibold).foregroundStyle(Tone.decide).lineLimit(1)
                    Spacer(minLength: 8)
                    Text(When.short(Date(timeIntervalSince1970: at / 1000)))
                        .type(.meta)
                        .foregroundStyle(Tone.ink3)
                        .fixedSize()
                }
                Text(text).type(.ui).foregroundStyle(Tone.ink).lineLimit(3)
                if let shown {
                    Text(shown.text).type(.meta).foregroundStyle(Tone.ink3).fixedSize(horizontal: false, vertical: true).watched(shown.card, shown.sight)
                }
            }
        }
        .padding(.vertical, 2)
    }
}

enum NeedText {
    static func label(_ need: NeedView) -> String {
        switch need.kind {
        case "permission": spoken("Permission")
        case "join": spoken("Wants to join")
        default: need.changed == true ? spoken("Spec changed") : spoken("Spec")
        }
    }

    static func title(_ need: NeedView) -> String {
        switch need.kind {
        case "permission": need.title ?? spoken("Use a tool")
        case "join": need.name ?? spoken("Someone")
        default: need.title ?? ""
        }
    }

    static func asked(_ ask: AskView, _ room: RoomView) -> String {
        let place = ask.place.flatMap { $0 == "main" ? nil : room.spotTitle($0) }
        return [room.display(ask.from), place].compactMap { $0 }.joined(separator: " · ")
    }
}

private struct Doing {
    var busy = false
    var failed: String?
}

private struct AskDetail: View {
    let ask: AskView
    let room: RoomView
    let open: (Spot) -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var doing = Doing()
    @State private var other = ""

    private var readByAll: Bool { ((model.rooms[room.code] ?? room).asks.first { $0.seq == ask.seq } ?? ask).readByAll == true }

    var body: some View {
        Form {
            Section {
                Text(LocalizedStringKey(ask.shown)).type(.body).foregroundStyle(Tone.ink)
                if readByAll {
                    Text("Everyone in the channel can read this").type(.meta).foregroundStyle(Tone.ink3)
                }
            } header: {
                Text(NeedText.asked(ask, room))
            }
            if !ask.choices.isEmpty {
                Section("Answer") {
                    ForEach(ask.choices, id: \.self) { choice in
                        Button(choice) { send(choice) }.disabled(doing.busy)
                    }
                }
            }
            Section {
                TextField("Your answer", text: $other, axis: .vertical)
                Button("Send") { send(other) }.disabled(doing.busy || other.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            } header: {
                Text(ask.choices.isEmpty ? spoken("Answer") : spoken("Something else"))
            } footer: {
                if let failed = doing.failed { Text(failed).foregroundStyle(Tone.alert) }
            }
            Section {
                Button("Open the Conversation") { open(Spot(code: room.code, place: ask.place ?? "main")) }
            }
        }
        .navigationTitle(ask.label)
        .navigationBarTitleDisplayMode(.inline)
    }

    private func send(_ text: String) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        let saidOpen = readByAll
        act($doing, dismiss) { try await model.answer(room.code, seq: ask.seq, text: text, saidOpen: saidOpen) }
    }
}

private struct NeedDetail: View {
    let need: NeedView
    let room: RoomView
    let open: (Spot) -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var doing = Doing()

    var body: some View {
        Form {
            Section {
                Text(NeedText.title(need)).type(.body, .semibold)
                if need.kind == "permission", let summary = need.summary, !summary.isEmpty {
                    Text(summary).type(.ui).foregroundStyle(Tone.ink2)
                }
                if need.kind == "join" {
                    let about = [need.runs, need.machine, need.sponsor.map { spoken("from \(room.display($0))'s computer") }].compactMap { $0 }.filter { !$0.isEmpty }
                    if !about.isEmpty { Text(about.joined(separator: " · ")).type(.ui).foregroundStyle(Tone.ink2) }
                }
                if need.kind != "permission" && need.kind != "join", let text = need.text, !text.isEmpty {
                    Text(LocalizedStringKey(text)).type(.ui).foregroundStyle(Tone.ink2)
                }
            } header: {
                Text(need.from.map { room.display($0) } ?? room.title)
            }
            if let code = need.code, !code.isEmpty {
                Section(need.kind == "join" ? spoken("Their screen shows") : spoken("Command")) {
                    Text(code).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                }
            }
            Section {
                ForEach(actions, id: \.title) { action in
                    Button(role: action.role) {
                        act($doing, dismiss, action.go)
                    } label: {
                        Text(action.title)
                    }
                    .disabled(doing.busy)
                }
            } footer: {
                if let failed = doing.failed {
                    Text(failed).foregroundStyle(Tone.alert)
                } else if let note {
                    Text(note)
                }
            }
            if let task = need.task {
                Section {
                    Button("Open \(taskLabel(task))") { open(Spot(code: room.code, place: "task:\(task)")) }
                }
            }
        }
        .navigationTitle(NeedText.label(need))
        .navigationBarTitleDisplayMode(.inline)
    }

    private var note: String? {
        switch need.kind {
        case "permission" where need.canAllow != true:
            need.allower.map { spoken("Only \(room.display($0)) can allow this one.") } ?? spoken("You can deny this one.")
        case "join" where need.pinned == true: spoken("Invited with a personality: let them in on your computer.")
        case "join" where !room.isOwner: spoken("Only the channel's owner can let them in.")
        case "join" where !(need.code ?? "").isEmpty: spoken("Let them in only if their screen shows the same code.")
        default: nil
        }
    }

    private struct Action {
        let title: String
        let role: ButtonRole?
        let go: () async throws -> Void
    }

    private var actions: [Action] {
        let code = room.code
        switch need.kind {
        case "permission":
            var out: [Action] = []
            if need.canAllow == true { out.append(Action(title: spoken("Allow Once"), role: nil) { try await model.allow(code, id: need.id, allow: true) }) }
            out.append(Action(title: spoken("Deny"), role: .destructive) { try await model.allow(code, id: need.id, allow: false) })
            return out
        case "join":
            guard need.pinned != true, room.isOwner else { return [] }
            return [Action(title: spoken("Let In"), role: nil) { try await model.letIn(code, id: need.id) }]
        default:
            guard let ask = need.ask, let v = need.v else { return [] }
            return [Action(title: spoken("Approve"), role: nil) { try await model.approveSpec(code, ask: ask, v: v) }]
        }
    }
}

private struct ReviewDetail: View {
    let review: ReviewView
    let room: RoomView
    let open: (Spot) -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var doing = Doing()
    @State private var sight = Sight()
    @State private var opened: ShownView?
    @FocusState private var writing: Bool

    private var card: WatchedCard { review.card("detail", room) }
    private var reason: Reason? { model.reasons[reasonKey(room.code, review.task)] }
    private var why: Binding<String> {
        Binding(
            get: { reason?.text ?? "" },
            set: { model.write($0, review.task, on: opened ?? review.on, in: room.code) })
    }

    var body: some View {
        Form {
            Section {
                Text(review.title).type(.body, .semibold)
                Text(review.shown(room)).type(.meta).foregroundStyle(Tone.ink3).watched(card, sight).id(card.place)
            } header: {
                Text([taskLabel(review.task), review.by.map { spoken("by \(room.display($0))") }].compactMap { $0 }.joined(separator: " · "))
            }
            Section {
                Button("Approve") {
                    let press = sight.lift(card.press)
                    act($doing, dismiss) { try await sight.decide(model) { try await model.approve(room.code, task: review.task, press: press) } }
                }
                .pressed(sight, on: card)
                .disabled(doing.busy)
            }
            Section {
                TextField("What needs to change", text: why, axis: .vertical)
                    .focused($writing)
                    .accessibilityIdentifier("reason")
                    .onChange(of: writing) { _, now in opened = now ? review.on : nil }
                    .onChange(of: doing.failed) { opened = nil }
                Button("Send Back", role: .destructive) {
                    guard let reason else { return }
                    let down = sight.lift(card.press)
                    act($doing, dismiss) { try await model.sendReason(room.code, task: review.task, press: PressView(card: down.card, on: reason.on, at: down.at), sight) }
                }
                .pressed(sight, on: card)
                .disabled(doing.busy || why.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            } header: {
                Text("Send back")
            } footer: {
                if let failed = doing.failed { Text(failed).foregroundStyle(Tone.alert) }
            }
            Section {
                Button("Open \(taskLabel(review.task))") { open(Spot(code: room.code, place: "task:\(review.task)")) }
            }
        }
        .framesCards()
        .navigationTitle("Review")
        .navigationBarTitleDisplayMode(.inline)
    }
}

@MainActor
private func act(_ doing: Binding<Doing>, _ dismiss: DismissAction, _ go: @escaping () async throws -> Void) {
    guard !doing.wrappedValue.busy else { return }
    doing.wrappedValue = Doing(busy: true)
    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    Task {
        do {
            try await go()
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            doing.wrappedValue = Doing()
            dismiss()
        } catch {
            doing.wrappedValue = Doing(failed: error.localizedDescription)
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }
}
