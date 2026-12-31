import SwiftUI
import UIKit.UIGestureRecognizerSubclass

@MainActor
@Observable
final class Covers {
    var count = 0
}

@MainActor
private enum Overlay {
    static var window: UIWindow? {
        UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
    }

    static func covers(_ window: UIWindow) -> Bool {
        let middle = CGPoint(x: window.bounds.midX, y: window.bounds.midY)
        guard let app = window.rootViewController?.view, let top = window.hitTest(middle, with: nil) else { return true }
        return !top.isDescendant(of: app)
    }
}

private struct Covering: ViewModifier {
    let on: Bool
    @Environment(AppModel.self) private var model
    @State private var held = false

    func body(content: Content) -> some View {
        content
            .onAppear { hold(on) }
            .onChange(of: on) { _, now in hold(now) }
            .onDisappear { hold(false) }
    }

    private func hold(_ now: Bool) {
        guard now != held else { return }
        held = now
        model.covers.count += now ? 1 : -1
    }
}

extension EnvironmentValues {
    @Entry fileprivate var uncovered: CGSize? = nil
    @Entry fileprivate var bring: @MainActor (String) -> Void = { _ in }
}

private struct Framing: ViewModifier {
    nonisolated static let space = "cards"
    @State private var size = CGSize.zero

    func body(content: Content) -> some View {
        ScrollViewReader { proxy in
            content
                .environment(\.uncovered, size)
                .environment(\.bring) { place in withAnimation(Motion.ease) { proxy.scrollTo(place, anchor: .center) } }
                .coordinateSpace(.named(Self.space))
                .onGeometryChange(for: CGSize.self) { frame in
                    frame.size
                } action: { now in
                    size = now
                }
        }
    }
}

struct WatchedCard: Equatable {
    let code: String
    let card: String
    let task: Int
    let on: ShownView

    var place: String { "\(code)/\(task)" }
}

private struct Pressing: ViewModifier {
    let sight: Sight
    let card: WatchedCard?

    func body(content: Content) -> some View {
        if let card {
            content.gesture(TouchDown { sight.put(card.press) })
        } else {
            content
        }
    }
}

@MainActor
final class Sight {
    fileprivate var whole = false
    fileprivate var told: WatchedCard?
    fileprivate var bring: () -> Void = {}
    private var down: PressView?

    fileprivate func put(_ press: PressView) {
        down = press
    }

    func lift(_ now: PressView) -> PressView {
        defer { down = nil }
        return down ?? now
    }

    func decide(_ model: AppModel, _ go: () async throws -> Void) async throws {
        do {
            try await go()
        } catch EngineError.changed(let changed) {
            if !whole {
                bring()
            } else if let told, told.on == changed.shown {
                model.card(told, visible: true)
            }
            throw EngineError.changed(changed)
        }
    }
}

private struct Watching: ViewModifier {
    let card: WatchedCard
    let sight: Sight
    @Environment(AppModel.self) private var model
    @Environment(\.bring) private var bring
    @Environment(Lock.self) private var lock
    @Environment(\.scenePhase) private var scene
    @Environment(\.uncovered) private var uncovered
    @State private var present = false
    @State private var line = CGRect.null
    @State private var clear = false

    private var whole: Bool {
        !line.isEmpty && (uncovered.map { CGRect(origin: .zero, size: $0).insetBy(dx: -1, dy: -1).contains(line) } ?? true)
    }

    private var shows: Bool { present && whole && scene == .active && !lock.hides && model.covers.count == 0 }

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGRect.self) { text in
                text.frame(in: .named(Framing.space))
            } action: { now in
                line = now
            }
            .onChange(of: whole, initial: true) { _, now in sight.whole = now }
            .onAppear {
                present = true
                sight.bring = { bring(card.place) }
            }
            .onDisappear {
                present = false
                tell(nil)
            }
            .task(id: shows) { await look() }
            .onChange(of: shows && clear ? card : nil, initial: true) { _, now in tell(now) }
    }

    private func look() async {
        clear = false
        guard shows else { return }
        var window: UIWindow?
        var wait = 0
        while !Task.isCancelled {
            window = window ?? Overlay.window
            if window.map(Overlay.covers) ?? true {
                clear = false
                wait = 2
            } else if wait > 0 {
                wait -= 1
            } else {
                clear = true
            }
            guard (try? await Task.sleep(for: .milliseconds(200))) != nil else { return }
        }
    }

    private func tell(_ now: WatchedCard?) {
        guard now != sight.told else { return }
        if let told = sight.told { model.card(told, visible: false) }
        if let now { model.card(now, visible: true) }
        sight.told = now
    }
}

private struct TouchDown: UIGestureRecognizerRepresentable {
    final class Recognizer: UIGestureRecognizer {
        var down: () -> Void = {}

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
            down()
            state = .failed
        }
    }

    let down: () -> Void

    func makeUIGestureRecognizer(context: Context) -> Recognizer {
        let recognizer = Recognizer()
        recognizer.cancelsTouchesInView = false
        recognizer.down = down
        return recognizer
    }

    func updateUIGestureRecognizer(_ recognizer: Recognizer, context: Context) {
        recognizer.down = down
    }
}

extension View {
    func watched(_ card: WatchedCard, _ sight: Sight) -> some View {
        modifier(Watching(card: card, sight: sight))
    }

    func bringing(_ go: @escaping @MainActor () -> Void) -> some View {
        environment(\.bring) { _ in go() }
    }

    func covering(_ on: Bool = true) -> some View {
        modifier(Covering(on: on))
    }

    func framesCards() -> some View {
        modifier(Framing())
    }

    func pressed(_ sight: Sight, on card: WatchedCard?) -> some View {
        modifier(Pressing(sight: sight, card: card))
    }
}

extension WatchedCard {
    @MainActor
    var press: PressView { PressView(card: card, on: on, at: PressView.now) }
}
