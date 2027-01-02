import SwiftUI

struct Earlier: View {
    let older: Older?
    let more: Bool
    let load: () -> Void

    var body: some View {
        VStack(spacing: 4) {
            if more, older?.unsure == true {
                note(Text("Some messages aren't shown here, because this phone can't tell for sure which conversation they belong to"))
            }
            if !more {
                EmptyView()
            } else if older?.loading == true {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading earlier messages…").type(.meta).foregroundStyle(Tone.ink3)
                }
                .frame(minHeight: 44)
                .accessibilityElement(children: .combine)
            } else if older?.end == .gone {
                note(Text("Messages from before this are no longer on the server"))
            } else if let error = older?.error {
                note(Text("Couldn't load earlier messages: \(error)"))
                button(Text("Try Again"))
            } else {
                button(Text("Show earlier messages"))
            }
        }
        .frame(maxWidth: .infinity)
    }

    private func note(_ words: Text) -> some View {
        words.type(.meta).foregroundStyle(Tone.ink3).multilineTextAlignment(.center).padding(.horizontal, 24).padding(.vertical, 14)
    }

    private func button(_ words: Text) -> some View {
        Button(action: load) {
            words.type(.meta, .semibold).foregroundStyle(Tone.ink).padding(.horizontal, 16).frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
    }
}
