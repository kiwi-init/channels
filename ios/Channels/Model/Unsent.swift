import CryptoKit
import Foundation
import UIKit

struct Unsent {
    private struct Row: Codable {
        let owner: String
        let id: UUID
        let code: String
        let place: String
        let to: Aim?
        let body: String
        let re: Int?
        let at: Date
        let n: Int
        let photos: [Data]
        let answer: Answering?
        let why: String?
    }

    private static let account = "unsent"

    private let name: String
    private let key: (_ fresh: Bool) throws -> SymmetricKey?
    private let forget: () -> Void
    private(set) var owner: String?
    private var next = 0

    init() {
        name = "unsent"
        key = Self.vaultKey
        forget = { Vault.wipe(Self.account) }
    }

    init(name: String, key: @escaping (_ fresh: Bool) throws -> SymmetricKey?) {
        self.name = name
        self.key = key
        forget = {}
    }

    private static func vaultKey(_ fresh: Bool) throws -> SymmetricKey? {
        switch Vault.load(account) {
        case .found(let data): return SymmetricKey(data: data)
        case .shut(let why): throw why
        case .empty:
            guard fresh else { return nil }
            let made = SymmetricKey(size: .bits256)
            try Vault.save(made.withUnsafeBytes { Data($0) }, account)
            return made
        }
    }

    private static func hash(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private func folder() throws -> URL {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent(name, isDirectory: true)
    }

    private func home(_ owner: String) throws -> URL {
        try folder().appendingPathComponent(owner, isDirectory: true)
    }

    private func channel(_ owner: String, _ code: String) throws -> URL {
        try home(owner).appendingPathComponent(Self.hash(code), isDirectory: true)
    }

    private func inside(_ url: URL) throws -> [URL] {
        guard FileManager.default.fileExists(atPath: url.path) else { return [] }
        return try FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: nil)
    }

    private func rows(_ owner: String) throws -> [URL] {
        try inside(home(owner)).flatMap { try inside($0) }
    }

    mutating func claim(_ account: String?) -> [String: [Pending]]? {
        let claimed = account.map { Self.hash($0) }
        guard claimed != owner else { return nil }
        owner = claimed
        guard let now = claimed else { return [:] }
        do {
            for other in try inside(folder()) where other.lastPathComponent != now { remove(other) }
            let files = try rows(now)
            if files.isEmpty {
                forget()
                return [:]
            }
            guard let secret = try key(false) else {
                remove(try home(now))
                return [:]
            }
            return open(files, now, secret)
        } catch {
            Trouble.note("unsent: couldn't read the lines, they stay on the phone", error)
            return [:]
        }
    }

    private mutating func open(_ files: [URL], _ owner: String, _ secret: SymmetricKey) -> [String: [Pending]] {
        var found: [Row] = []
        for file in files {
            do {
                let row = try JSONDecoder().decode(Row.self, from: AES.GCM.open(AES.GCM.SealedBox(combined: Data(contentsOf: file)), using: secret))
                if row.owner == owner { found.append(row) }
            } catch {
                Trouble.note("unsent: couldn't read a line, it stays on the phone", error)
            }
        }
        next = found.map(\.n).max() ?? 0
        found.sort { ($0.at, $0.n) < ($1.at, $1.n) }
        var lines: [String: [Pending]] = [:]
        for row in found {
            let photos = row.photos.map { Attached(image: UIImage(data: $0) ?? Self.unseen, data: $0) }
            lines[Spot(code: row.code, place: row.place).id, default: []].append(
                Pending(id: row.id, body: row.body, re: row.re, at: row.at, to: row.to, attached: photos, failed: true, why: row.why, answer: row.answer))
        }
        return lines
    }

    private static var unseen: UIImage {
        UIGraphicsImageRenderer(size: CGSize(width: 64, height: 64)).image { at in
            UIColor.systemGray3.setFill()
            at.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
        }
    }

    mutating func save(_ item: Pending, _ spot: Spot) {
        guard let owner, item.to != nil || !spot.place.hasPrefix("dm:") else { return }
        do {
            guard let secret = try key(rows(owner).isEmpty) else { throw EngineError.garbled }
            next += 1
            let row = Row(
                owner: owner, id: item.id, code: spot.code, place: spot.place, to: item.to, body: item.body, re: item.re, at: item.at, n: next,
                photos: item.attached.map(\.data), answer: item.answer, why: item.why)
            guard let sealed = try AES.GCM.seal(JSONEncoder().encode(row), using: secret).combined else { throw EngineError.garbled }
            let there = try channel(owner, spot.code)
            try FileManager.default.createDirectory(at: there, withIntermediateDirectories: true)
            try sealed.write(to: there.appendingPathComponent(item.id.uuidString), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            Trouble.note("unsent: couldn't save a line", error)
        }
    }

    func drop(_ id: UUID, _ code: String) {
        guard let owner else { return }
        removing { try channel(owner, code).appendingPathComponent(id.uuidString) }
    }

    func leave(_ code: String) {
        guard let owner else { return }
        removing { try channel(owner, code) }
    }

    mutating func wipe() {
        forget()
        removing { try folder() }
        owner = nil
    }

    private func removing(_ url: () throws -> URL) {
        do {
            remove(try url())
        } catch {
            Trouble.note("unsent: couldn't delete", error)
        }
    }

    private func remove(_ url: URL) {
        do {
            if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
        } catch {
            Trouble.note("unsent: couldn't delete", error)
        }
    }
}
