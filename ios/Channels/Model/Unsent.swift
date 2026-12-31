import CryptoKit
import Foundation
import UIKit

struct Unsent {
    private struct Row: Codable {
        let id: UUID
        let code: String
        let place: String
        let body: String
        let re: Int?
        let at: Date
        let photos: [Data]
    }

    private static let account = "unsent"

    var name = "unsent"
    var key: () throws -> SymmetricKey = Unsent.vaultKey

    static func vaultKey() throws -> SymmetricKey {
        switch Vault.load(account) {
        case .found(let data): return SymmetricKey(data: data)
        case .shut(let why): throw why
        case .empty:
            let made = SymmetricKey(size: .bits256)
            try Vault.save(made.withUnsafeBytes { Data($0) }, account)
            return made
        }
    }

    private var folder: URL {
        get throws {
            try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
                .appendingPathComponent(name, isDirectory: true)
        }
    }

    func save(_ item: Pending, _ spot: Spot) {
        do {
            let place = try folder
            let row = Row(id: item.id, code: spot.code, place: spot.place, body: item.body, re: item.re, at: item.at, photos: item.attached.map(\.data))
            guard let sealed = try AES.GCM.seal(JSONEncoder().encode(row), using: key()).combined else { throw EngineError.garbled }
            try FileManager.default.createDirectory(at: place, withIntermediateDirectories: true)
            try sealed.write(to: place.appendingPathComponent(item.id.uuidString), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            Trouble.note("unsent: couldn't save a line", error)
        }
    }

    func all() -> [String: [Pending]] {
        var found: [String: [Pending]] = [:]
        do {
            let place = try folder
            guard FileManager.default.fileExists(atPath: place.path) else { return [:] }
            let files = try FileManager.default.contentsOfDirectory(at: place, includingPropertiesForKeys: nil)
            guard !files.isEmpty else { return [:] }
            let secret = try key()
            for file in files {
                do {
                    let row = try JSONDecoder().decode(Row.self, from: AES.GCM.open(AES.GCM.SealedBox(combined: Data(contentsOf: file)), using: secret))
                    let photos = row.photos.compactMap { data in UIImage(data: data).map { Attached(image: $0, data: data) } }
                    found[Spot(code: row.code, place: row.place).id, default: []].append(
                        Pending(id: row.id, body: row.body, re: row.re, at: row.at, attached: photos, failed: true))
                } catch {
                    Trouble.note("unsent: couldn't read a line, it stays on the phone", error)
                }
            }
        } catch {
            Trouble.note("unsent: couldn't read the lines", error)
        }
        return found.mapValues { $0.sorted { $0.at < $1.at } }
    }

    func drop(_ id: UUID) {
        remove { try folder.appendingPathComponent(id.uuidString) }
    }

    func wipe() {
        remove { try folder }
        if name == Self.account { Vault.wipe(Self.account) }
    }

    private func remove(_ url: () throws -> URL) {
        do {
            let url = try url()
            if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
        } catch {
            Trouble.note("unsent: couldn't delete", error)
        }
    }
}
