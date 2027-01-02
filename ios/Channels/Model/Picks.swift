import Foundation
import UIKit

typealias PhotoSource = @MainActor () async throws -> Data?

struct Pick: Identifiable, Equatable {
    enum State { case open, loading, failed }

    let id = UUID()
    let spot: Spot
    let seq: Int?
    let row: UUID?
    var state: State

    func sameBox(_ other: Pick) -> Bool { spot == other.spot && seq == other.seq && row == other.row }
}

extension AppModel {
    func picksIn(_ spot: Spot, _ seq: Int?, _ row: UUID?) -> [Pick] {
        picks.filter { $0.spot == spot && $0.seq == seq && $0.row == row }
    }

    func openPicker(_ spot: Spot, _ seq: Int?, _ row: UUID?) {
        let opened = Pick(spot: spot, seq: seq, row: row, state: .open)
        picks.removeAll { $0.state == .open || ($0.state == .failed && $0.sameBox(opened)) }
        picks.append(opened)
    }

    func closedPicker() {
        guard let opened = picks.first(where: { $0.state == .open }) else { return }
        Task {
            try? await Task.sleep(for: .milliseconds(500))
            picks.removeAll { $0 == opened }
        }
    }

    func chosen(_ pictures: [PhotoSource]) {
        guard let opened = picks.first(where: { $0.state == .open }) else { return }
        picks.removeAll { $0 == opened }
        let chosen = pictures.map { _ in Pick(spot: opened.spot, seq: opened.seq, row: opened.row, state: .loading) }
        picks += chosen
        Task {
            for (pick, picture) in zip(chosen, pictures) where picks.contains(pick) {
                land(pick, await ready(picture))
            }
        }
    }

    func endPicks(_ spot: Spot, _ row: UUID?) {
        picks.removeAll { $0.spot == spot && $0.row == row }
    }

    func endPicks(_ code: String, where over: (Int) -> Bool) {
        picks.removeAll { $0.spot.code == code && $0.row == nil && $0.seq.map(over) == true }
    }

    func leaveBox(_ spot: Spot) {
        for item in answers[spot.id] ?? [] where item.failed && item.blank { throwAway(item, spot) }
        endPicks(spot, nil)
    }

    func leavePlaces() {
        for code in rooms.keys {
            for id in answers.keys where id.hasPrefix("\(code)|") { leaveBox(Spot(code: code, place: String(id.dropFirst(code.count + 1)))) }
        }
        picks.removeAll { $0.row == nil }
        older = [:]
    }

    func comingBack(_ spot: Spot) -> Pending? {
        guard !picks.contains(where: { $0.spot == spot && $0.row == nil && $0.state != .failed }) else { return nil }
        return refused(spot).first
    }

    private func ready(_ picture: PhotoSource) async -> Attached? {
        do {
            guard let data = try await picture(), let jpeg = await Shrink.attach(data), let image = UIImage(data: jpeg) else { return nil }
            return Attached(image: image, data: jpeg)
        } catch {
            Trouble.note("photo picker", error)
            return nil
        }
    }

    private func land(_ pick: Pick, _ photo: Attached?) {
        guard let at = picks.firstIndex(of: pick) else { return }
        guard let photo else {
            picks[at].state = .failed
            return
        }
        picks.remove(at: at)
        let spot = pick.spot
        if let row = pick.row {
            guard let kept = answers[spot.id]?.first(where: { $0.id == row }) else { return }
            rewrite(kept, spot) { $0.attached.append(photo) }
        } else {
            var kept = draft(spot.code, spot.place)
            kept.attached.append(photo)
            keep(kept, spot.code, spot.place)
        }
    }
}
