import Foundation
import Security

struct VaultError: LocalizedError {
    let status: OSStatus

    var errorDescription: String? {
        if status == errSecInteractionNotAllowed { return "the keychain stays shut until this iPhone is unlocked" }
        let said = SecCopyErrorMessageString(status, nil) as String? ?? "keychain error"
        return "\(said) (\(status))"
    }
}

enum Vault {
    enum Read {
        case found(Data)
        case empty
        case shut(VaultError)
    }

    private static let service = "com.kiwiinit.channels"
    static let linked = "linked"

    private static func query(_ account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    static func load(_ account: String = linked) -> Read {
        var q = query(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &out)
        if status == errSecItemNotFound { return .empty }
        guard status == errSecSuccess else { return .shut(VaultError(status: status)) }
        guard let data = out as? Data else { return .empty }
        return .found(data)
    }

    static func save(_ data: Data, _ account: String = linked) throws {
        let update: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(query(account) as CFDictionary, update as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else { throw VaultError(status: status) }
        var add = query(account)
        add.merge(update) { _, new in new }
        let added = SecItemAdd(add as CFDictionary, nil)
        guard added == errSecSuccess else { throw VaultError(status: added) }
    }

    @discardableResult
    static func wipe(_ account: String = linked) -> Bool {
        let status = SecItemDelete(query(account) as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }
}

enum SignOut {
    private static let mark = URL.applicationSupportDirectory.appendingPathComponent("signing-out")

    static var unfinished: Bool { FileManager.default.fileExists(atPath: mark.path) }

    static func begin() {
        do {
            try FileManager.default.createDirectory(at: .applicationSupportDirectory, withIntermediateDirectories: true)
            try Data().write(to: mark)
        } catch {
            Trouble.note("sign out: couldn't leave a mark", error)
        }
    }

    static func end() {
        guard unfinished else { return }
        do {
            try FileManager.default.removeItem(at: mark)
        } catch {
            Trouble.note("sign out: couldn't take the mark away", error)
        }
    }
}
