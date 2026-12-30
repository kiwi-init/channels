import SwiftUI
import UIKit.UIGestureRecognizerSubclass

@MainActor
@Observable
final class Covers {
    var count = 0
    var menu = false
    @ObservationIgnored private var watch: Task<Void, Never>?
    @ObservationIgnored private var watching = false

    fileprivate func menuOpened() {
        menu = true
        watch?.cancel()
        watching = false
        let window = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
        guard let window else { return }
        watching = true
        let start = ContinuousClock.now
        watch = Task {
            var seen = false
            var clear = 0
            while menu {
                guard (try? await Task.sleep(for: .milliseconds(100))) != nil, !Task.isCancelled else { return }
                guard ContinuousClock.now - start < .seconds(seen ? 30 : 3) else { break }
                switch Self.overlaid(window) {
                case true?:
                    seen = true
                    clear = 0
                case false?: clear += 1
                case nil: clear = 0
                }
                if seen && clear == 5 { menu = false }
            }
            watching = false
        }
    }

    fileprivate func pressed() {
        if !watching { menu = false }
    }

    private static func overlaid(_ window: UIWindow) -> Bool? {
        guard let app = window.rootViewController?.view else { return nil }
        let middle = CGPoint(x: window.bounds.midX, y: window.bounds.midY)
        return window.hitTest(middle, with: nil).map { !$0.isDescendant(of: app) }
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
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        if let card {
            content.gesture(
                TouchDown {
                    model.covers.menu = false
                    sight.put(card.press)
                })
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
        model.covers.pressed()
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

    private var whole: Bool {
        !line.isEmpty && (uncovered.map { CGRect(origin: .zero, size: $0).insetBy(dx: -1, dy: -1).contains(line) } ?? true)
    }

    private var visible: Bool { present && whole && scene == .active && !lock.hides && model.covers.count == 0 && !model.covers.menu }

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
            .onChange(of: visible ? card : nil, initial: true) { _, now in tell(now) }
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

    func menuCovers(_ covers: Covers) -> some View {
        onAppear { covers.menuOpened() }
    }

    func pressed(_ sight: Sight, on card: WatchedCard?) -> some View {
        modifier(Pressing(sight: sight, card: card))
    }
}

extension WatchedCard {
    @MainActor
    var press: PressView { PressView(card: card, on: on, at: PressView.now) }
}
