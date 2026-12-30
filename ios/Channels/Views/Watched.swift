import SwiftUI
import UIKit.UIGestureRecognizerSubclass

@MainActor
@Observable
final class Covers {
    var count = 0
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
}

private struct Framing: ViewModifier {
    static let space = "cards"
    @State private var size = CGSize.zero

    func body(content: Content) -> some View {
        content
            .environment(\.uncovered, size)
            .coordinateSpace(.named(Self.space))
            .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
    }
}

struct WatchedCard: Equatable {
    let code: String
    let card: String
    let task: Int
    let on: ShownView
}

private struct Watching: ViewModifier {
    let card: WatchedCard
    @Environment(AppModel.self) private var model
    @Environment(Lock.self) private var lock
    @Environment(\.scenePhase) private var scene
    @Environment(\.uncovered) private var uncovered
    @State private var present = false
    @State private var line = CGRect.null
    @State private var told: WatchedCard?

    private var whole: Bool {
        !line.isEmpty && (uncovered.map { CGRect(origin: .zero, size: $0).insetBy(dx: -1, dy: -1).contains(line) } ?? true)
    }

    private var visible: Bool { present && whole && scene == .active && !lock.hides && model.covers.count == 0 }

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(Framing.space)) } action: { line = $0 }
            .onAppear { present = true }
            .onDisappear {
                present = false
                tell(nil)
            }
            .onChange(of: visible ? card : nil, initial: true) { _, now in tell(now) }
    }

    private func tell(_ now: WatchedCard?) {
        guard now != told else { return }
        if let told { model.card(told, visible: false) }
        if let now { model.card(now, visible: true) }
        told = now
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

@MainActor
final class Finger {
    private var down: PressView?

    func put(_ press: PressView) {
        down = press
    }

    func lift(_ now: PressView) -> PressView {
        defer { down = nil }
        return down ?? now
    }
}

extension View {
    func watched(_ card: WatchedCard) -> some View {
        modifier(Watching(card: card))
    }

    func covering(_ on: Bool = true) -> some View {
        modifier(Covering(on: on))
    }

    func framesCards() -> some View {
        modifier(Framing())
    }

    @ViewBuilder func finger(_ finger: Finger, on card: WatchedCard?) -> some View {
        if let card {
            gesture(TouchDown { finger.put(card.press) })
        } else {
            self
        }
    }
}

extension WatchedCard {
    @MainActor
    var press: PressView { PressView(card: card, on: on, at: PressView.now) }
}
