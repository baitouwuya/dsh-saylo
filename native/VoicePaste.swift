import AppKit
import CoreGraphics

@MainActor final class VoicePaste {
    private var pending: (count: Int, items: [NSPasteboardItem])?
    private let board = NSPasteboard.general

    // Materialize promised data before taking ownership. Never clear a clipboard
    // that changed during the snapshot, or one we can't completely reproduce.
    private func snapshot() -> [NSPasteboardItem]? {
        let count = board.changeCount
        guard let items = board.pasteboardItems else { return nil }
        var copies: [NSPasteboardItem] = []
        for item in items {
            let copy = NSPasteboardItem()
            for type in item.types {
                guard let data = item.data(forType: type), copy.setData(data, forType: type) else { return nil }
            }
            copies.append(copy)
        }
        return board.changeCount == count ? copies : nil
    }

    @discardableResult func restore() -> Bool {
        defer { pending = nil }
        guard let pending, board.changeCount == pending.count else { return true }
        board.clearContents()
        return pending.items.isEmpty || board.writeObjects(pending.items)
    }

    func paste(_ text: String, targetPid: pid_t?, completion: @escaping (String?) -> Void) {
        guard CGPreflightPostEventAccess() else { return completion("Allow Accessibility access to paste") }
        guard pending == nil, let down = CGEvent(keyboardEventSource: nil, virtualKey: 9, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: 9, keyDown: false),
              let items = snapshot() else { return completion("Could not prepare clipboard for paste") }
        if let targetPid, NSWorkspace.shared.frontmostApplication?.processIdentifier != targetPid {
            return completion("Paste target changed")
        }
        let cleared = board.clearContents()
        guard board.setString(text, forType: .string) else {
            pending = (cleared, items)
            restore()
            return completion("Could not write clipboard")
        }
        pending = (board.changeCount, items)
        for event in [down, up] {
            event.flags = .maskCommand
            event.post(tap: .cgAnnotatedSessionEventTap)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(220)) {
            completion(self.restore() ? nil : "Could not restore clipboard")
        }
    }
}
