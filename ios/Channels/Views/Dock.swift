import AudioToolbox
import PhotosUI
import SwiftUI
import UIKit

struct Attached: Identifiable, Equatable {
    let id = UUID()
    let image: UIImage
    let data: Data

    static func == (a: Attached, b: Attached) -> Bool { a.id == b.id }
}

enum Shrink {
    static let limit = 256 * 1024
    static let maxSide: CGFloat = 4096
    static let floor: CGFloat = 0.25
    static let top: CGFloat = 0.92
    static let steps = 5

    static func attach(_ data: Data) async -> Data? {
        await Task.detached(priority: .userInitiated) { UIImage(data: data).flatMap(jpeg) }.value
    }

    static func jpeg(_ image: UIImage) -> Data? {
        let size = image.size
        var scale = min(1, maxSide / max(size.width, size.height))
        while true {
            let target = CGSize(width: max(1, (size.width * scale).rounded()), height: max(1, (size.height * scale).rounded()))
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            format.opaque = true
            let resized = UIGraphicsImageRenderer(size: target, format: format).image { context in
                UIColor.white.setFill()
                context.fill(CGRect(origin: .zero, size: target))
                image.draw(in: CGRect(origin: .zero, size: target))
            }
            if let fit = best(resized) { return fit }
            guard let low = resized.jpegData(compressionQuality: floor) else { return nil }
            if target.width <= 1 && target.height <= 1 { return nil }
            scale *= min(0.9, max(0.5, (CGFloat(limit) / CGFloat(low.count)).squareRoot() * 0.95))
        }
    }

    private static func best(_ image: UIImage) -> Data? {
        if let full = image.jpegData(compressionQuality: top), full.count <= limit { return full }
        var lo = floor
        var hi = top
        var found: Data?
        for _ in 0..<steps {
            let mid = (lo + hi) / 2
            if let got = image.jpegData(compressionQuality: mid), got.count <= limit {
                found = got
                lo = mid
            } else {
                hi = mid
            }
        }
        if let found { return found }
        if let low = image.jpegData(compressionQuality: floor), low.count <= limit { return low }
        return nil
    }
}

struct Dock: View {
    let room: RoomView
    let spot: Spot
    @Binding var replyTo: MessageView?
    @Binding var answering: AskView?
    var typing: FocusState<Bool>.Binding
    @Environment(AppModel.self) private var model
    @State private var draft = ""
    @State private var sending = false
    @State private var error: String?
    @State private var answered: String?
    @State private var picked: [PhotosPickerItem] = []
    @State private var choosing = false
    @State private var sent: (text: String, at: Date, rest: String)?
    @State private var sight = Sight()
    @Environment(\.scenePhase) private var scene

    private var here: PlaceView? { room.placeView(spot.place) }
    private var asked: AskView? { answering.map { a in room.asks.first { $0.seq == a.seq } ?? a } }
    private var readByAll: Bool {
        guard let asked else { return false }
        if asked.readByAll == true { return true }
        guard here?.membersOnly != true, let other = here.flatMap({ room.other(in: $0) }) ?? room.dmWith(spot.place) else { return false }
        return room.member(other)?.isPerson == true
    }
    private var sendingBack: ReviewView? { model.sendingBack[spot].map { model.about($0, in: spot.code) } }
    private var given: Pending? {
        guard sendingBack == nil, let answering else { return nil }
        return model.answers[spot.id]?.first { $0.ask?.seq == answering.seq }
    }
    private var refused: Pending? { given.flatMap { $0.failed ? $0 : nil } }
    private var waiting: Pending? { model.refused(spot).first { $0.id != given?.id } }
    private var locked: Bool { given?.failed == false }
    private var busy: Bool { sending || locked }
    private var words: String {
        get { sendingBack.map { model.reasons[reasonKey(spot.code, $0.task)]?.text ?? "" } ?? given?.body ?? draft }
        nonmutating set {
            if let sendingBack {
                model.write(newValue, sendingBack.task, on: sendingBack.on, in: spot.code)
            } else if let given {
                model.rewrite(given, spot) { $0.body = newValue }
            } else {
                let had = hasText
                draft = newValue
                if had && !hasText && attached.isEmpty { model.endPicks(spot, nil) }
            }
        }
    }
    private var attached: [Attached] { model.draft(spot.code, spot.place).attached }
    private var photos: [Attached] { given?.attached ?? attached }
    private var picks: [Pick] { sendingBack == nil ? model.picksIn(spot, answering?.seq, given?.id) : [] }
    private var loadingPhotos: [Pick] { picks.filter { $0.state == .loading } }
    private var unread: Int { picks.filter { $0.state == .failed }.count }
    private var typed: Binding<String> {
        Binding {
            words
        } set: { now in
            if now != words { model.stay() }
            words = now
        }
    }
    private var hasText: Bool { !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var deciding: Bool { answering != nil || sendingBack != nil }
    private var loading: Bool { room.stillLoading(spot.place) || room.stillLoading(asked?.place ?? spot.place) }
    private var ready: Bool { !busy && !loading && room.connection == .live && (hasText || (!deciding && !(photos.isEmpty && loadingPhotos.isEmpty))) }
    private var canSend: Bool { ready && loadingPhotos.isEmpty }

    private var mention: String? {
        guard !locked, let token = words.split(separator: " ", omittingEmptySubsequences: false).last, token.hasPrefix("@") else { return nil }
        return String(token.dropFirst()).lowercased()
    }

    private var mentionable: [MemberView] {
        guard let mention else { return [] }
        return othersOf(room.members, me: room.me).filter { $0.name.lowercased().hasPrefix(mention) || $0.display.lowercased().hasPrefix(mention) }
    }

    var body: some View {
        VStack(alignment: .trailing, spacing: 8) {
            if let refused, refused.why == nil, !refused.blank {
                Text("The app was closed before it was clear whether this answer arrived.").type(.meta).foregroundStyle(Tone.alert)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
            }
            if let waiting, let ask = waiting.ask { another(ask) }
            if let error = refused.flatMap({ $0.blank ? nil : $0.why }) ?? error {
                Text("Not sent: \(error)").type(.meta).foregroundStyle(Tone.alert).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
            }
            if let answered {
                Text(answered).type(.meta).foregroundStyle(Tone.alert).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
            }
            if unread > 0 {
                Text(unread == 1 ? spoken("A photo couldn't be added") : spoken("\(unread) photos couldn't be added")).type(.meta).foregroundStyle(Tone.alert)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
            }
            if !mentionable.isEmpty { mentions }
            if let sendingBack {
                bar("arrowshape.turn.up.left.fill", Tone.decide, spoken("Send back \(taskLabel(sendingBack.task))"), sendingBack.title, under: sendingBack) {
                    model.sendingBack[spot] = nil
                }
            } else if let asked {
                bar("hand.raised.fill", Tone.decide, room.display(asked.from), asked.plain) {
                    if let refused { model.throwAway(refused, spot) }
                    self.answering = nil
                }
            } else if let replyTo {
                bar("arrowshape.turn.up.left.fill", Tone.accent, room.display(replyTo.from), replyTo.plain) { self.replyTo = nil }
            }
            if readByAll {
                Text("Everyone in the channel can read this").type(.meta).foregroundStyle(Tone.ink2).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
            }
            HStack(alignment: .bottom, spacing: 8) {
                if sendingBack == nil { plus }
                field
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 6)
        .padding(.bottom, 6)
        .animation(.snappy(duration: 0.25), value: mentionable.map(\.name))
        .photosPicker(isPresented: $choosing, selection: $picked, maxSelectionCount: 4, matching: .images)
        .onAppear { restore(spot) }
        .covering(choosing)
        .onDisappear {
            model.keep(Draft(text: draft, attached: attached), spot.code, spot.place)
            model.saveRefused(spot)
        }
        .onChange(of: scene) { _, now in
            if now != .active { model.saveRefused(spot) }
        }
        .onChange(of: spot) { old, new in
            model.keep(Draft(text: draft, attached: model.draft(old.code, old.place).attached), old.code, old.place)
            model.saveRefused(old)
            error = nil
            answered = nil
            restore(new)
        }
        .onChange(of: draft) { _, now in
            guard let sent else { return }
            guard Date.now.timeIntervalSince(sent.at) < 1 else {
                self.sent = nil
                return
            }
            let back = now.trimmingCharacters(in: .whitespacesAndNewlines)
            if !back.isEmpty && sent.text.contains(back) { draft = sent.rest }
        }
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            model.stay()
            picked = []
            model.chosen(items.map { item -> PhotoSource in { try await item.loadTransferable(type: Data.self) } })
        }
        .onChange(of: choosing) { _, now in
            guard !now else { return }
            Task {
                try? await Task.sleep(for: .milliseconds(500))
                if !choosing { model.chosen([]) }
            }
        }
    }

    private var plus: some View {
        Button {
            model.stay()
            model.openPicker(spot, answering?.seq, given?.id)
            if let gallery = model.gallery { Task { model.chosen(try await gallery()) } } else { choosing = true }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 19, weight: .medium))
                .foregroundStyle(Tone.ink)
                .frame(width: 44, height: 44)
                .glassCircle()
        }
        .buttonStyle(.plain)
        .disabled(locked)
        .accessibilityLabel("Add photos")
    }

    private var field: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !(photos.isEmpty && loadingPhotos.isEmpty) && sendingBack == nil { tray }
            HStack(alignment: .bottom, spacing: 6) {
                TextField(placeholder, text: typed, axis: .vertical)
                    .type(.body)
                    .foregroundStyle(Tone.ink)
                    .lineLimit(1...6)
                    .focused(typing)
                    .disabled(locked)
                    .accessibilityIdentifier("composer")
                    .padding(.leading, 15)
                    .padding(.vertical, 11)
                if ready || busy { sendButton }
            }
        }
        .frame(minHeight: 44)
        .glass(22)
    }

    private var mentions: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(mentionable) { m in
                    Button {
                        complete(m.name)
                    } label: {
                        HStack(spacing: 6) {
                            Face(name: m.name, member: m, size: 24)
                            Text(m.display).type(.ui, .medium).foregroundStyle(Tone.ink)
                        }
                        .padding(.leading, 6)
                        .padding(.trailing, 12)
                        .padding(.vertical, 6)
                        .glassCapsule()
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 2)
        }
        .transition(.move(edge: .bottom).combined(with: .opacity))
    }

    private func bar(_ symbol: String, _ tint: Color, _ who: String, _ body: String, under review: ReviewView? = nil, cancel: @escaping () -> Void) -> some View {
        HStack(spacing: 8) {
            Image(systemName: symbol).font(.system(size: 11)).foregroundStyle(tint)
            VStack(alignment: .leading, spacing: 2) {
                (Text("\(who): ").fontWeight(.semibold) + Text(body.replacingOccurrences(of: "\n", with: " ")))
                    .type(.meta)
                    .foregroundStyle(Tone.ink2)
                    .lineLimit(1)
                if let review {
                    Text(review.shown(room)).type(.meta).foregroundStyle(Tone.ink3).fixedSize(horizontal: false, vertical: true).watched(review.card("dock", room), sight)
                        .bringing { typing.wrappedValue = false }
                }
            }
            Spacer()
            Button(action: cancel) {
                Image(systemName: "xmark.circle.fill").font(.system(size: 17)).foregroundStyle(Tone.ink3)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.vertical, -12)
            .padding(.trailing, -12)
            .accessibilityLabel("Cancel")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .glass(18)
    }

    private var tray: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(photos) { a in
                    Image(uiImage: a.image)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 64, height: 64)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .accessibilityIdentifier("attached")
                        .overlay(alignment: .topTrailing) {
                            if !locked { remover { takeOut(a) } }
                        }
                }
                ForEach(loadingPhotos) { pick in
                    ProgressView()
                        .frame(width: 64, height: 64)
                        .background(Tone.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("Loading photo")
                        .accessibilityIdentifier("loadingPhoto")
                        .overlay(alignment: .topTrailing) {
                            remover { model.picks.removeAll { $0 == pick } }
                        }
                }
            }
            .padding(.horizontal, 6)
            .padding(.top, 6)
        }
    }

    private func remover(_ remove: @escaping () -> Void) -> some View {
        Button(action: remove) {
            Image(systemName: "xmark.circle.fill")
                .font(.system(size: 18))
                .symbolRenderingMode(.palette)
                .foregroundStyle(.white, .black.opacity(0.55))
                .padding(3)
                .frame(width: 44, height: 44, alignment: .topTrailing)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Remove")
    }

    private func takeOut(_ photo: Attached) {
        if let given {
            model.rewrite(given, spot) { $0.attached.removeAll { $0.id == photo.id } }
            return
        }
        var kept = model.draft(spot.code, spot.place)
        kept.attached.removeAll { $0.id == photo.id }
        model.keep(kept, spot.code, spot.place)
        if kept.attached.isEmpty && !hasText { model.endPicks(spot, nil) }
    }

    private var sendButton: some View {
        Button(action: send) {
            ZStack {
                if busy {
                    ProgressView().tint(.white).controlSize(.mini)
                } else {
                    Image(systemName: "arrow.up").font(.system(size: 15, weight: .bold))
                }
            }
            .foregroundStyle(.white)
            .frame(width: 32, height: 32)
            .background(Tone.accent, in: Circle())
            .padding(6)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .pressed(sight, on: sendingBack?.card("dock", room))
        .disabled(!canSend)
        .transition(.scale.combined(with: .opacity))
        .accessibilityLabel("Send")
    }

    private var placeholder: String {
        if room.connection != .live { return spoken("Connecting…") }
        if loading { return spoken("Loading this conversation…") }
        if sendingBack != nil { return spoken("What to change") }
        if let replyTo { return spoken("Reply to \(room.display(replyTo.from))") }
        if let answering { return spoken("Answer \(room.display(answering.from))") }
        if let here, here.kind == "dm", let other = room.other(in: here) { return spoken("Message \(room.display(other))") }
        return spoken("Message")
    }

    private func restore(_ key: Spot) {
        draft = model.draft(key.code, key.place).text
    }

    private func another(_ ask: AskView) -> some View {
        let question = "\(room.display(ask.from)): \(ask.plain)"
        return Button {
            replyTo = nil
            model.sendingBack[spot] = nil
            answering = ask
        } label: {
            Text("Not sent: \(question)")
                .type(.meta).foregroundStyle(Tone.alert).lineLimit(1).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 4)
        .accessibilityIdentifier("answerNotSent")
    }

    private func complete(_ name: String) {
        model.stay()
        var parts = words.split(separator: " ", omittingEmptySubsequences: false).map(String.init)
        if !parts.isEmpty { parts.removeLast() }
        parts.append("@\(name) ")
        words = parts.joined(separator: " ")
        Haptic.tap()
    }

    private func clear(sent text: String, _ key: Spot) {
        draft = ""
        sent = (text, .now, "")
        model.keep(Draft(), key.code, key.place)
    }

    private func send() {
        let text = words.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canSend else { return }
        if answering == nil && sendingBack == nil {
            model.post(spot, text, re: replyTo?.seq, attached: attached)
            model.endPicks(spot, nil)
            clear(sent: text, spot)
            replyTo = nil
            error = nil
            answered = nil
            Haptic.tap()
            AudioServicesPlaySystemSound(1004)
            return
        }
        if let sendingBack {
            sendBack(sendingBack, sight.lift(sendingBack.card("dock", room).press))
            return
        }
        guard let ask = asked else { return }
        error = nil
        answered = nil
        Haptic.tap()
        let again = refused
        model.endPicks(spot, given?.id)
        model.answer(spot, ask, given: Draft(text: words, attached: photos), saidOpen: readByAll)
        if again == nil {
            clear(sent: text, spot)
        } else {
            sent = (text, .now, draft)
        }
        replyTo = nil
    }

    private func sendBack(_ review: ReviewView, _ press: PressView) {
        sending = true
        error = nil
        answered = nil
        Haptic.tap()
        let from = spot
        Task {
            do {
                try await model.sendReason(from.code, task: review.task, press: press, sight)
                if model.sendingBack[from]?.task == review.task && model.reasons[reasonKey(from.code, review.task)] == nil { model.sendingBack[from] = nil }
            } catch EngineError.changed(let changed) {
                answered = changed.words
            } catch EngineError.sent(let why) {
                answered = why
            } catch {
                Trouble.note("send back from the composer", error)
                self.error = error.localizedDescription
            }
            sending = false
        }
    }

}

struct JumpButton: View {
    let follow: Follow
    let jump: () -> Void

    var body: some View {
        Button(action: jump) {
            ZStack(alignment: .topTrailing) {
                Image(systemName: "arrow.down")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(Tone.ink)
                    .frame(width: 34, height: 34)
                    .glassCircle()
                if follow.unseen > 0 {
                    Text("\(follow.unseen)")
                        .type(.stamp, .bold)
                        .foregroundStyle(.white)
                        .padding(.horizontal, 5)
                        .frame(minWidth: 18, minHeight: 18)
                        .background(Tone.accent, in: Capsule())
                        .offset(x: 4, y: -4)
                }
            }
            .padding(5)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(follow.unseen > 0 ? spoken("\(follow.unseen) new, jump to the latest") : spoken("Jump to the latest"))
    }
}
