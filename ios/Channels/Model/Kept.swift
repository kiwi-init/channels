import CryptoKit
import Foundation

enum Kept {
    private static var folder: URL? {
        do {
            return try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
                .appendingPathComponent("kept", isDirectory: true)
        } catch {
            Trouble.note("kept: no Application Support", error)
            return nil
        }
    }

    enum Part: String, CaseIterable {
        case history = "json"
        case late = "late.json"
    }

    private static func file(_ code: String, _ part: Part) -> URL? {
        let name = SHA256.hash(data: Data(code.utf8)).map { String(format: "%02x", $0) }.joined()
        return folder?.appendingPathComponent("\(name).\(part.rawValue)")
    }

    static func save(_ code: String, _ part: Part, _ data: Data) {
        guard let folder, let file = file(code, part) else { return }
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            Trouble.note("kept: couldn't save", error)
        }
    }

    static func load(_ codes: [String], _ part: Part) -> [String: Any] {
        var kept: [String: Any] = [:]
        for code in codes {
            guard let file = file(code, part), FileManager.default.fileExists(atPath: file.path) else { continue }
            do {
                kept[code] = try JSONSerialization.jsonObject(with: Data(contentsOf: file))
            } catch {
                Trouble.note("kept: couldn't read", error)
            }
        }
        return kept
    }

    static func drop(_ code: String) {
        for part in Part.allCases { drop(code, part) }
    }

    static func drop(_ code: String, _ part: Part) {
        if let file = file(code, part) { remove(file) }
    }

    static func wipe() {
        guard let folder else { return }
        remove(folder)
    }

    private static func remove(_ url: URL) {
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        do {
            try FileManager.default.removeItem(at: url)
        } catch {
            Trouble.note("kept: couldn't delete", error)
        }
    }
}
