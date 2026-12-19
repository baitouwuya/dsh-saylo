import AppKit
import ApplicationServices

struct VoiceHistoryEntry {
    let id: String
    let text: String
    let appName: String
    let timeLabel: String
}

private final class HistoryRowView: NSView {
    var index: Int = 0
    var onPick: (Int) -> Void = { _ in }
    var onHover: (Int) -> Void = { _ in }
    private var tracking: NSTrackingArea?

    override var mouseDownCanMoveWindow: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self, userInfo: nil)
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) {
        onHover(index)
    }

    override func mouseDown(with event: NSEvent) {
        if event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) == 0 {
            onPick(index)
        }
    }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .pointingHand)
    }
}

// Non-activating floating macOS Quick History Picker: pops right beside the active typing caret
// (or mouse pointer fallback) and dismisses immediately on outside click or app switch.
@MainActor final class VoiceHistoryPanel: NSPanel {
    private let glass = NSVisualEffectView(frame: .zero)
    private let headerTitle = NSTextField(labelWithString: "声落 · 历史快贴")
    private let headerHint = NSTextField(labelWithString: "1–9 / ↵ 粘贴 · Esc")
    private let listContainer = NSView(frame: .zero)
    private let emptyLabel = NSTextField(labelWithString: "暂无语音历史 · 按 F5 开始输入")

    private var entries: [VoiceHistoryEntry] = []
    private var rowViews: [HistoryRowView] = []
    private var selectedIndex = 0
    private var outsideClickMonitor: Any?
    private var appSwitchObserver: NSObjectProtocol?
    private var onSelect: (VoiceHistoryEntry) -> Void
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init(onSelect: @escaping (VoiceHistoryEntry) -> Void) {
        self.onSelect = onSelect
        super.init(contentRect: NSRect(x: 0, y: 0, width: 380, height: 120),
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        isMovableByWindowBackground = false
        hidesOnDeactivate = false
        hasShadow = true
        backgroundColor = .clear
        isOpaque = false

        glass.appearance = NSAppearance(named: .darkAqua)
        glass.material = .hudWindow
        glass.blendingMode = .behindWindow
        glass.state = .active
        glass.wantsLayer = true
        glass.layer?.cornerRadius = 14
        glass.layer?.masksToBounds = true
        glass.layer?.borderWidth = 1.1
        glass.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor
        contentView = glass

        headerTitle.font = .systemFont(ofSize: 12.5, weight: .semibold)
        headerTitle.textColor = .white
        glass.addSubview(headerTitle)

        headerHint.font = .systemFont(ofSize: 11, weight: .regular)
        headerHint.textColor = NSColor.white.withAlphaComponent(0.55)
        headerHint.alignment = .right
        glass.addSubview(headerHint)

        glass.addSubview(listContainer)

        emptyLabel.font = .systemFont(ofSize: 12.5, weight: .regular)
        emptyLabel.textColor = NSColor.white.withAlphaComponent(0.6)
        emptyLabel.alignment = .center
        glass.addSubview(emptyLabel)
    }

    // Query macOS Accessibility for the focused text caret rect (converted to AppKit screen coordinates).
    private static func caretAnchorRect() -> NSRect? {
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.08)
        var focusedRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
              let focusedRef, CFGetTypeID(focusedRef) == AXUIElementGetTypeID() else { return nil }
        let focus = focusedRef as! AXUIElement
        AXUIElementSetMessagingTimeout(focus, 0.08)
        let primaryHeight = NSScreen.screens.first?.frame.height ?? (NSScreen.main?.frame.height ?? 900)

        var rangeRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(focus, kAXSelectedTextRangeAttribute as CFString, &rangeRef) == .success,
           let rangeRef {
            var boundsRef: CFTypeRef?
            if AXUIElementCopyParameterizedAttributeValue(
                focus,
                kAXBoundsForRangeParameterizedAttribute as CFString,
                rangeRef,
                &boundsRef
            ) == .success, let boundsRef, CFGetTypeID(boundsRef) == AXValueGetTypeID() {
                var cgRect = CGRect.zero
                if AXValueGetValue(boundsRef as! AXValue, .cgRect, &cgRect),
                   cgRect.size.height > 0, cgRect.size.height < 160,
                   (cgRect.origin.x != 0 || cgRect.origin.y != 0) {
                    let y = primaryHeight - cgRect.origin.y - cgRect.size.height
                    return NSRect(x: cgRect.origin.x, y: y, width: max(2, cgRect.size.width), height: cgRect.size.height)
                }
            }
        }
        return nil
    }

    private func installDismissMonitors() {
        removeDismissMonitors()
        outsideClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] _ in
            DispatchQueue.main.async {
                guard let self, self.isVisible else { return }
                if !self.frame.contains(NSEvent.mouseLocation) {
                    self.dismiss()
                }
            }
        }
        appSwitchObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.dismiss()
            }
        }
    }

    private func removeDismissMonitors() {
        if let monitor = outsideClickMonitor {
            NSEvent.removeMonitor(monitor)
            outsideClickMonitor = nil
        }
        if let observer = appSwitchObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
            appSwitchObserver = nil
        }
    }

    func present(items: [VoiceHistoryEntry]) {
        entries = Array(items.prefix(9))
        selectedIndex = 0
        rebuild()

        let width: CGFloat = 388
        let rowHeight: CGFloat = 48
        let headerH: CGFloat = 34
        let padY: CGFloat = 8
        let contentH = entries.isEmpty ? 56 : CGFloat(entries.count) * rowHeight + 6
        let totalH = headerH + contentH + padY

        // Anchor directly beside the active typing caret, falling back cleanly to the mouse pointer.
        let mouse = NSEvent.mouseLocation
        let anchor = Self.caretAnchorRect() ?? NSRect(x: mouse.x, y: mouse.y, width: 2, height: 18)
        let targetScreen = NSScreen.screens.first(where: { $0.frame.contains(NSPoint(x: anchor.midX, y: anchor.midY)) })
            ?? NSScreen.screens.first(where: { $0.frame.contains(mouse) })
            ?? NSScreen.main ?? NSScreen.screens.first
        guard let visible = targetScreen?.visibleFrame else { return }

        let margin: CGFloat = 10
        var x = round(anchor.minX - 12)
        x = max(visible.minX + margin, min(x, visible.maxX - width - margin))

        // Prefer opening just below the caret; flip above if not enough space below.
        let belowY = round(anchor.minY - totalH - 8)
        let aboveY = round(anchor.maxY + 8)
        var y: CGFloat
        if belowY >= visible.minY + margin {
            y = belowY
        } else if aboveY + totalH <= visible.maxY - margin {
            y = aboveY
        } else {
            y = max(visible.minY + margin, min(belowY, visible.maxY - totalH - margin))
        }

        setFrame(NSRect(x: x, y: y, width: width, height: totalH), display: true, animate: false)
        glass.frame = NSRect(origin: .zero, size: NSSize(width: width, height: totalH))
        headerTitle.frame = NSRect(x: 14, y: totalH - 26, width: 170, height: 17)
        headerHint.frame = NSRect(x: width - 196, y: totalH - 25, width: 182, height: 15)
        listContainer.frame = NSRect(x: 6, y: 6, width: width - 12, height: contentH)
        emptyLabel.isHidden = !entries.isEmpty
        emptyLabel.frame = NSRect(x: 14, y: 22, width: width - 28, height: 20)
        layoutRows()
        alphaValue = 0
        orderFrontRegardless()
        installDismissMonitors()
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.13
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            animator().alphaValue = 1
        }
    }

    func dismiss() {
        removeDismissMonitors()
        guard isVisible else { return }
        orderOut(nil)
    }

    func move(_ delta: Int) {
        guard !entries.isEmpty else { return }
        selectedIndex = (selectedIndex + delta + entries.count) % entries.count
        updateSelection()
    }

    func pick(index: Int) {
        guard index >= 0 && index < entries.count else { return }
        let chosen = entries[index]
        dismiss()
        onSelect(chosen)
    }

    func pickSelected() {
        pick(index: selectedIndex)
    }

    private func rebuild() {
        rowViews.forEach { $0.removeFromSuperview() }
        rowViews = []
        for (idx, item) in entries.enumerated() {
            let row = HistoryRowView(frame: .zero)
            row.index = idx
            row.wantsLayer = true
            row.layer?.cornerRadius = 9
            row.onPick = { [weak self] i in self?.pick(index: i) }
            row.onHover = { [weak self] i in
                guard let self, self.selectedIndex != i else { return }
                self.selectedIndex = i
                self.updateSelection()
            }

            let badge = NSTextField(labelWithString: "\(idx + 1)")
            badge.font = .monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
            badge.alignment = .center
            badge.textColor = NSColor.systemMint
            badge.wantsLayer = true
            badge.layer?.cornerRadius = 5.5
            badge.layer?.backgroundColor = NSColor.systemMint.withAlphaComponent(0.16).cgColor
            badge.tag = 1
            row.addSubview(badge)

            let body = NSTextField(labelWithString: item.text.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression))
            body.font = .systemFont(ofSize: 12.5, weight: .medium)
            body.textColor = .white
            body.lineBreakMode = .byTruncatingTail
            body.maximumNumberOfLines = 1
            body.tag = 2
            row.addSubview(body)

            let metaText = [item.appName, item.timeLabel].filter { !$0.isEmpty }.joined(separator: " · ")
            let meta = NSTextField(labelWithString: metaText)
            meta.font = .systemFont(ofSize: 10.5, weight: .regular)
            meta.textColor = NSColor.white.withAlphaComponent(0.5)
            meta.lineBreakMode = .byTruncatingTail
            meta.maximumNumberOfLines = 1
            meta.tag = 3
            row.addSubview(meta)

            listContainer.addSubview(row)
            rowViews.append(row)
        }
    }

    private func layoutRows() {
        let w = listContainer.bounds.width
        let rowH: CGFloat = 46
        let total = rowViews.count
        for (idx, row) in rowViews.enumerated() {
            let y = CGFloat(total - 1 - idx) * 48 + 3
            row.frame = NSRect(x: 0, y: y, width: w, height: rowH)
            row.viewWithTag(1)?.frame = NSRect(x: 9, y: 13, width: 20, height: 20)
            row.viewWithTag(2)?.frame = NSRect(x: 37, y: 22, width: w - 47, height: 17)
            row.viewWithTag(3)?.frame = NSRect(x: 37, y: 6, width: w - 47, height: 14)
        }
        updateSelection()
    }

    private func updateSelection() {
        for (idx, row) in rowViews.enumerated() {
            let active = idx == selectedIndex
            row.layer?.backgroundColor = active
                ? NSColor.systemMint.withAlphaComponent(0.18).cgColor
                : NSColor.clear.cgColor
            row.layer?.borderWidth = active ? 1.0 : 0
            row.layer?.borderColor = active ? NSColor.systemMint.withAlphaComponent(0.45).cgColor : nil
        }
    }
}
