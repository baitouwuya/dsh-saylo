import AppKit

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

// Non-activating floating macOS Quick History Picker: never steals cursor focus from the user's app.
@MainActor final class VoiceHistoryPanel: NSPanel {
    private let glass = NSVisualEffectView(frame: .zero)
    private let headerTitle = NSTextField(labelWithString: "声落 · 历史快贴")
    private let headerHint = NSTextField(labelWithString: "1–9 / ↵ 粘贴 · Esc 关闭")
    private let listContainer = NSView(frame: .zero)
    private let emptyLabel = NSTextField(labelWithString: "暂无语音历史 · 按 F5 开始输入")

    private var entries: [VoiceHistoryEntry] = []
    private var rowViews: [HistoryRowView] = []
    private var selectedIndex = 0
    private var onSelect: (VoiceHistoryEntry) -> Void
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init(onSelect: @escaping (VoiceHistoryEntry) -> Void) {
        self.onSelect = onSelect
        super.init(contentRect: NSRect(x: 0, y: 0, width: 460, height: 120),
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
        glass.layer?.cornerRadius = 16
        glass.layer?.masksToBounds = true
        glass.layer?.borderWidth = 1.1
        glass.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor
        contentView = glass

        headerTitle.font = .systemFont(ofSize: 13, weight: .semibold)
        headerTitle.textColor = .white
        glass.addSubview(headerTitle)

        headerHint.font = .systemFont(ofSize: 11, weight: .regular)
        headerHint.textColor = NSColor.white.withAlphaComponent(0.55)
        headerHint.alignment = .right
        glass.addSubview(headerHint)

        glass.addSubview(listContainer)

        emptyLabel.font = .systemFont(ofSize: 13, weight: .regular)
        emptyLabel.textColor = NSColor.white.withAlphaComponent(0.6)
        emptyLabel.alignment = .center
        glass.addSubview(emptyLabel)
    }

    func present(items: [VoiceHistoryEntry]) {
        entries = Array(items.prefix(9))
        selectedIndex = 0
        rebuild()
        guard let screen = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame else { return }
        let width: CGFloat = 468
        let rowHeight: CGFloat = 52
        let headerH: CGFloat = 38
        let padY: CGFloat = 10
        let contentH = entries.isEmpty ? 64 : CGFloat(entries.count) * rowHeight + 8
        let totalH = headerH + contentH + padY
        let x = round(screen.midX - width / 2)
        let y = round(screen.maxY - totalH - 64)
        setFrame(NSRect(x: x, y: y, width: width, height: totalH), display: true, animate: false)
        glass.frame = NSRect(origin: .zero, size: NSSize(width: width, height: totalH))
        headerTitle.frame = NSRect(x: 16, y: totalH - 30, width: 180, height: 18)
        headerHint.frame = NSRect(x: width - 220, y: totalH - 29, width: 204, height: 16)
        listContainer.frame = NSRect(x: 8, y: 8, width: width - 16, height: contentH)
        emptyLabel.isHidden = !entries.isEmpty
        emptyLabel.frame = NSRect(x: 16, y: 26, width: width - 32, height: 20)
        layoutRows()
        alphaValue = 0
        orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.14
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            animator().alphaValue = 1
        }
    }

    func dismiss() {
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
            row.layer?.cornerRadius = 10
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
            badge.layer?.cornerRadius = 6
            badge.layer?.backgroundColor = NSColor.systemMint.withAlphaComponent(0.16).cgColor
            badge.tag = 1
            row.addSubview(badge)

            let body = NSTextField(labelWithString: item.text.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression))
            body.font = .systemFont(ofSize: 13, weight: .medium)
            body.textColor = .white
            body.lineBreakMode = .byTruncatingTail
            body.maximumNumberOfLines = 1
            body.tag = 2
            row.addSubview(body)

            let metaText = [item.appName, item.timeLabel].filter { !$0.isEmpty }.joined(separator: " · ")
            let meta = NSTextField(labelWithString: metaText)
            meta.font = .systemFont(ofSize: 11, weight: .regular)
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
        let rowH: CGFloat = 50
        let total = rowViews.count
        for (idx, row) in rowViews.enumerated() {
            let y = CGFloat(total - 1 - idx) * 52 + 4
            row.frame = NSRect(x: 0, y: y, width: w, height: rowH)
            row.viewWithTag(1)?.frame = NSRect(x: 10, y: 15, width: 22, height: 20)
            row.viewWithTag(2)?.frame = NSRect(x: 40, y: 24, width: w - 52, height: 18)
            row.viewWithTag(3)?.frame = NSRect(x: 40, y: 7, width: w - 52, height: 15)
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
