import AppKit
import ApplicationServices
import CoreGraphics

@MainActor final class VoicePaste {
    enum Outcome {
        case pasted
        case copied
        case failed(String)
    }

    private var pending: (count: Int, items: [NSPasteboardItem])?
    private let board = NSPasteboard.general

    // Materialize promised data before taking ownership. Never clear a clipboard
    // that changed during the snapshot, or one we can't completely reproduce.
    private func snapshot() -> (count: Int, items: [NSPasteboardItem])? {
        let count = board.changeCount
        guard let items = board.pasteboardItems else { return nil }
        var copies: [NSPasteboardItem] = []
        for item in items {
            let copy = NSPasteboardItem()
            let types = item.types
            guard !types.isEmpty else { return nil }
            for type in types {
                guard let data = item.data(forType: type), copy.setData(data, forType: type) else { return nil }
            }
            copies.append(copy)
        }
        return board.changeCount == count ? (count, copies) : nil
    }

    func restore() {
        defer { pending = nil }
        guard let pending else { return }
        _ = restore(pending.items, replacing: pending.count)
    }

    private func restore(_ items: [NSPasteboardItem], replacing count: Int) -> Bool {
        guard board.changeCount == count else { return false }
        board.clearContents()
        return items.isEmpty || board.writeObjects(items)
    }

    private func copyOnly(_ text: String) -> Outcome {
        board.clearContents()
        guard board.setString(text, forType: .string) else {
            return .failed("Could not write clipboard")
        }
        return .copied
    }

    // Detects obviously non-editable UI controls (buttons, menus, Finder desktop) so we fall back
    // to clipboard safely without breaking Terminal/Electron/WebView where AX roles can be generic.
    private static func isClearlyNonTextFocus() -> Bool {
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.08)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return false }
        let focus = value as! AXUIElement
        AXUIElementSetMessagingTimeout(focus, 0.08)
        var roleRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(focus, kAXRoleAttribute as CFString, &roleRef) == .success,
              let role = roleRef as? String else { return false }
        if ["AXButton", "AXMenuItem", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXSlider", "AXMenu", "AXMenuBar"].contains(role) {
            return true
        }
        if NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.finder"
            && !["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"].contains(role) {
            return true
        }
        return false
    }

    // Non-destructive Cmd+C selection probe for Electron/Chromium/custom editors that do not expose
    // AXSelectedText. Snapshots the clipboard first and restores it immediately after reading.
    func probeSelection(targetPid: pid_t, completion: @escaping (VoiceSelection?) -> Void) {
        guard pending == nil, CGPreflightPostEventAccess(),
              let down = CGEvent(keyboardEventSource: nil, virtualKey: 8, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: 8, keyDown: false),
              let saved = snapshot(), let target = NSWorkspace.shared.frontmostApplication,
              target.processIdentifier == targetPid, board.changeCount == saved.count else {
            return completion(nil)
        }
        let keyDowns = CGEventSource.counterForEventType(.hidSystemState, eventType: .keyDown)
        let clicks = CGEventSource.counterForEventType(.hidSystemState, eventType: .leftMouseDown)
        for event in [down, up] {
            event.flags = .maskCommand
            event.postToPid(targetPid)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(90)) {
            // NSPasteboard has no mandatory writer PID. Accept just one text copy
            // from the same foreground context; honor source tags when provided.
            let probeCount = self.board.changeCount
            guard probeCount == saved.count + 1, self.pending == nil,
                  let items = self.board.pasteboardItems, items.count == 1,
                  let copied = items[0].string(forType: .string) else {
                return completion(nil)
            }
            let origin = items[0].string(forType: .init("org.nspasteboard.source"))
            guard origin == nil || origin == target.bundleIdentifier,
                  NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPid,
                  CGEventSource.counterForEventType(.hidSystemState, eventType: .keyDown) == keyDowns,
                  CGEventSource.counterForEventType(.hidSystemState, eventType: .leftMouseDown) == clicks,
                  self.restore(saved.items, replacing: probeCount) else {
                return completion(nil)
            }
            let selection = VoiceSelection(copied)
            completion(selection.isEmpty ? nil : selection)
        }
    }

    func paste(_ text: String, targetPid: pid_t?, completion: @escaping (Outcome) -> Void) {
        // Zero-loss fallback: if Accessibility is missing, the target window changed, or focus is on
        // an obviously non-text control, preserve the polished text on the clipboard instead of losing it.
        if !CGPreflightPostEventAccess()
            || (targetPid != nil && NSWorkspace.shared.frontmostApplication?.processIdentifier != targetPid)
            || Self.isClearlyNonTextFocus() {
            return completion(copyOnly(text))
        }
        guard pending == nil,
              let down = CGEvent(keyboardEventSource: nil, virtualKey: 9, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: 9, keyDown: false) else {
            return completion(copyOnly(text))
        }
        let savedItems = snapshot()?.items
        let cleared = board.clearContents()
        guard board.setString(text, forType: .string) else {
            if let savedItems {
                pending = (cleared, savedItems)
                restore()
            }
            return completion(.failed("Could not write clipboard"))
        }
        if let savedItems {
            pending = (board.changeCount, savedItems)
        }
        for event in [down, up] {
            event.flags = .maskCommand
            event.post(tap: .cgAnnotatedSessionEventTap)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(220)) {
            if savedItems != nil {
                self.restore()
            }
            completion(.pasted)
        }
    }
}
