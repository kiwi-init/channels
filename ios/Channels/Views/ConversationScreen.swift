import SwiftUI
import UIKit

private struct Held: Equatable {
    let seq: Int?
    let id: UUID?
}

struct ConversationScreen: View {
    @Environment(AppModel.self) private var model
    @Environment(Lock.self) private var lock
    @State private var spot: Spot
    @State private var reply: Replying
    @State private var answering: AskView?
    @State private var position = Probe.way & 2 == 0 ? ScrollPosition(edge: .bottom) : ScrollPosition(idType: String.self)
    @State private var follow = Follow()
    @State private var visible = false
    @State private var zoom = ZoomState()
    @Environment(\.accessibilityReduceMotion) private var still
    @FocusState private var typing: Bool
    @Environment(\.scenePhase) private var scene

    init(start: Spot) {
        _spot = State(initialValue: start)
        _reply = State(initialValue: Replying(start.code))
    }

    private var replyTo: MessageView? {
        get { reply.to }
        nonmutating set { reply.to = newValue }
    }

    private var sendingBack: ReviewView? {
        get { model.sendingBack[spot] }
        nonmutating set { model.sendingBack[spot] = newValue }
    }

    private var question: AskView? {
        get { answering }
        nonmutating set {
            if newValue?.seq != answering?.seq { model.leaveBox(spot) }
            answering = newValue
        }
    }

    private var asked: Binding<AskView?> {
        Binding(get: { question }, set: { question = $0 })
    }

    private var held: Held {
        let seq = answering?.seq
        return Held(seq: seq, id: model.answers[spot.id]?.first { seq != nil && $0.ask?.seq == seq }?.id)
    }

    private var comesBack: UUID? {
        guard answering == nil, sendingBack == nil, replyTo == nil, !typing else { return nil }
        return model.comingBack(spot)?.id
    }

    var body: some View {
        Group {
            if let room = model.shown(spot) {
                Conversation(
                    room: room, replyTo: $reply.to, position: $position, follow: $follow, typing: $typing, elsewhere: spot.general ? room.elsewhere() : [],
                    reviews: reviews(room), needs: needs(room), worker: worker(room)
                ) { ask in
                    answer(ask)
                } sendBack: { review in
                    sendBack(review)
                }
                .id(spot.id)
                .overlay(alignment: .bottomTrailing) {
                    if !follow.atBottom {
                        JumpButton(follow: follow) { follow.jumps += 1 }
                            .padding(.trailing, 16)
                            .padding(.bottom, 4)
                            .transition(.scale(scale: 0.5).combined(with: .opacity))
                    }
                }
                .animation(.snappy(duration: 0.25), value: follow.atBottom)
                .modifier(ZoomOut(zoom: zoom))
                .allowsHitTesting(!zoom.zoomed)
                .accessibilityHidden(zoom.zoomed)
                .accessibilityAction(named: Text("Where things stand")) { zoom.set(true, still: still) }
                .background {
                    if zoom.active {
                        Tone.raised.ignoresSafeArea()
                    }
                }
                .overlay {
                    if zoom.active, let stand = room.stand {
                        let wide = standSpot(room)
                        StandPage(room: room, stand: stand, waiting: needs(room, at: wide).count + asks(room, at: wide).count + reviews(room, at: wide).count) { target in
                            land(target)
                        }
                        .covering()
                        .modifier(ZoomIn(zoom: zoom))
                        .allowsHitTesting(zoom.zoomed)
                        .accessibilityAction(.escape) { zoom.set(false, still: still) }
                    }
                }
                .simultaneousGesture(
                    MagnifyGesture(minimumScaleDelta: 0.01)
                        .onChanged { value in zoom.move(value.magnification) }
                        .onEnded { value in zoom.release(value.velocity, still: still) }
                )
                .onChange(of: zoom.zoomed) { _, open in
                    if open { report() }
                }
                .bar(.bottom) {
                    if !zoom.zoomed {
                        if talks(room) || answering != nil || sendingBack != nil {
                            Dock(room: room, spot: spot, replyTo: $reply.to, answering: asked, typing: $typing)
                                .modifier(ZoomAway(zoom: zoom))
                        } else if let place = room.placeView(spot.place), let shut = place.shut {
                            Text(shut.words(place.title))
                                .type(.meta)
                                .foregroundStyle(Tone.ink2)
                                .multilineTextAlignment(.center)
                                .frame(maxWidth: .infinity)
                                .padding(.horizontal, 24)
                                .padding(.vertical, 12)
                                .modifier(ZoomAway(zoom: zoom))
                        }
                    }
                }
                .navigationTitle(room.spotTitle(spot.place))
                .toolbar {
                    ToolbarItem(placement: .principal) {
                        TitlePill(room: room, spot: spot) { next in
                            guard next != spot else { return }
                            model.stay()
                            replyTo = nil
                            question = nil
                            model.leaveBox(spot)
                            withAnimation(Motion.ease) { spot = next }
                        } answer: { ask in
                            replyTo = nil
                            sendingBack = nil
                            question = ask
                            typing = true
                        }
                    }
                    if room.messages.contains(where: \.event) {
                        ToolbarItem(placement: .topBarTrailing) { UpdatesButton(room: room) }
                    }
                }
                .onChange(of: room.placeView(spot.place)?.lastSeq) { _, _ in seen() }
                .onChange(of: room.placeView(spot.place)?.late) { _, late in
                    if late == true { seen() }
                }
                .onChange(of: model.covers.count == 0) { _, clear in
                    if clear { seen() }
                }
            } else {
                Centered(title: "This channel is gone", detail: spoken("Its owner closed it, or this phone was removed from it."))
            }
        }
        .framesCards()
        .background(Tone.canvas)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.visible, for: .navigationBar)
        .onAppear {
            if model.demo && UserDefaults.standard.bool(forKey: "standOpen") { zoom.set(true, still: true) }
            visible = true
            model.replies.add(reply)
            seen()
            if model.focusNext == spot {
                model.focusNext = nil
                Task {
                    try? await Task.sleep(for: .milliseconds(350))
                    typing = true
                }
            }
        }
        .onDisappear { visible = false }
        .onChange(of: typing) { _, now in if now { model.stay() } }
        .onChange(of: replyTo?.seq) { _, _ in model.stay() }
        .onChange(of: answering?.seq) { _, _ in model.stay() }
        .onChange(of: scene) { _, _ in seen() }
        .onChange(of: held) { old, now in
            if old.seq == now.seq, old.id != nil, now.id == nil { question = nil }
        }
        .onChange(of: comesBack, initial: true) { _, id in
            if let back = model.refused(spot).first(where: { $0.id == id }) { question = back.ask }
        }
        .onChange(of: lock.locked) { _, _ in seen() }
        .task(id: spot) {
            follow = Follow()
            await model.open(spot.code, place: spot.place == model.rooms[spot.code]?.sideKey ? "main" : spot.place)
        }
    }

    private func talks(_ room: RoomView) -> Bool {
        spot.general || spot.place == room.sideKey || room.listed.contains { $0.key == spot.place && $0.shut == nil }
    }

    private func answer(_ ask: AskView) {
        replyTo = nil
        sendingBack = nil
        question = ask
        typing = true
    }

    private func sendBack(_ review: ReviewView) {
        replyTo = nil
        question = nil
        sendingBack = review
        typing = true
    }

    private func standSpot(_ room: RoomView) -> Spot {
        spot.place == room.sideKey ? Spot(code: spot.code) : spot
    }

    private func report() {
        typing = false
        let place = spot.place == model.rooms[spot.code]?.sideKey ? "main" : spot.place
        Task {
            do {
                try await model.askReport(spot.code, place: place)
            } catch {
                Trouble.note("report", error)
            }
        }
    }

    private func land(_ target: StandTarget) {
        zoom.set(false, still: still)
        switch target {
        case .chat(let seq):
            guard let seq else { return }
            Task {
                try? await Task.sleep(for: .milliseconds(350))
                withAnimation(Motion.ease) { position.scrollTo(id: "b\(seq)", anchor: .center) }
            }
        case .task(let id):
            let place = "task:\(id)"
            guard place != spot.place else { return }
            model.go(.place(Spot(code: spot.code, place: place)))
        }
    }

    private func asks(_ room: RoomView, at: Spot) -> [AskView] {
        if at.general { return room.asks }
        if let task = room.placeView(at.place)?.task ?? room.taskIn(at.place) { return room.asks.filter { $0.task == task } }
        return room.asks.filter { $0.place == at.place }
    }

    private func needs(_ room: RoomView, at: Spot? = nil) -> [NeedView] {
        let spot = at ?? spot
        if spot.general { return room.open }
        let place = room.placeView(spot.place)
        if let task = place?.task ?? room.taskIn(spot.place) { return room.open.filter { $0.task == task } }
        if let other = place.flatMap({ room.other(in: $0) }) ?? room.dmWith(spot.place) { return room.open.filter { $0.from == other } }
        return []
    }

    private func reviews(_ room: RoomView, at: Spot? = nil) -> [ReviewView] {
        let spot = at ?? spot
        if spot.general { return room.reviews }
        guard let task = room.placeView(spot.place)?.task ?? room.taskIn(spot.place) else { return [] }
        return room.reviews.filter { $0.task == task }
    }

    private func worker(_ room: RoomView) -> MemberView? {
        let place = room.placeView(spot.place)
        let task = place?.task ?? room.taskIn(spot.place)
        let name = task.flatMap { id in room.tasks.first { $0.id == id }?.owner } ?? place.flatMap { room.other(in: $0) } ?? room.dmWith(spot.place)
        return name.flatMap { room.member($0) }.flatMap { $0.isAgent ? $0 : nil }
    }

    private func seen() {
        guard visible, scene == .active, !lock.hides, model.covers.count == 0 else { return }
        model.markRead(spot)
    }
}

extension RoomView {
    func status(of key: String) -> String? {
        let place = placeView(key)
        let main = key == "main"
        let other = (place.flatMap { self.other(in: $0) } ?? dmWith(key)).flatMap { member($0) }
        let busy = other.flatMap { o in o.working ? (o.doing.first.map { spoken("working on \(taskLabel($0))") } ?? spoken("working")) : nil }
        let needs = main ? asks.count + reviews.count + open.count : 0
        let parts: [String] = [
            key.hasPrefix("dm:") ? (busy ?? (other?.here == true ? spoken("here") : spoken("away"))) : nil,
            connection == .connecting ? spoken("Connecting…") : nil,
            connection == .reconnecting ? spoken("Reconnecting…") : nil,
            main && working > 0 ? spoken("\(working) working") : nil,
            needs > 0 ? spoken("\(needs) need you") : nil,
        ].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

@MainActor
enum Icons {
    private static let decoded = NSCache<NSString, UIImage>()

    static func picture(_ room: RoomView) -> UIImage? {
        guard let data = room.icon?.data else { return nil }
        let key = "\(room.code)|\(data.count)|\(data.suffix(32))" as NSString
        if let hit = decoded.object(forKey: key) { return hit }
        guard let raw = Data(base64Encoded: data), let image = UIImage(data: raw) else { return nil }
        decoded.setObject(image, forKey: key)
        return image
    }
}

struct ChannelAvatar: View {
    let room: RoomView
    var size: CGFloat = 50

    var body: some View {
        Group {
            if room.icon?.kind == "image", let picture = Icons.picture(room) {
                Image(uiImage: picture).resizable().scaledToFill().background(Tone.wash2)
            } else {
                let tint = Tone.member(Palette.tint(for: room.code))
                Text(room.title.prefix(1).uppercased())
                    .font(.system(size: size * 0.42, weight: .semibold))
                    .foregroundStyle(tint)
                    .frame(width: size, height: size)
                    .background(tint.opacity(0.18))
                    .background(Tone.raised)
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .accessibilityHidden(true)
    }
}

extension View {
    @ViewBuilder func softBars() -> some View {
        if #available(iOS 26.0, *) {
            self.scrollEdgeEffectStyle(.soft, for: .all)
        } else {
            self
        }
    }

    @ViewBuilder func bar<Content: View>(_ edge: VerticalEdge, @ViewBuilder content: () -> Content) -> some View {
        if #available(iOS 26.0, *) {
            self.safeAreaBar(edge: edge, spacing: 0, content: content)
        } else {
            self.safeAreaInset(edge: edge, spacing: 0, content: content)
        }
    }
}
