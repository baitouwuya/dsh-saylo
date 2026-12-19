import AppKit

private class PressTarget: NSView {
    var down: () -> Void = {}
    var up: () -> Void = {}
    override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }
    override var mouseDownCanMoveWindow: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { if event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) == 0 { down() } }
    override func mouseUp(with event: NSEvent) { if event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) == 0 { up() } }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
}

private final class VoiceOrb: PressTarget {
    var state = "idle"
    var rms: CGFloat = 0
    private var amplitude: CGFloat = 0
    private var history = Array(repeating: CGFloat(0), count: 7)

    func tick() {
        amplitude += (rms - amplitude) * (rms > amplitude ? 0.6 : 0.22)
        history.removeFirst()
        history.append(amplitude)
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let time = CACurrentMediaTime()
        let colors: (NSColor, NSColor, Double)
        switch state {
        case "listening", "dictating": colors = (.systemMint, .cyan, 7)
        case "transcribing", "polishing": colors = (.systemPurple, .systemOrange, 4)
        case "executing": colors = (.systemBlue, .cyan, 5)
        case "steering": colors = (.systemPurple, .systemPink, 5)
        case "error": colors = (.systemPink, .systemOrange, 1)
        default: colors = (.systemIndigo, .cyan, 1.8)
        }
        let (a, b, speed) = colors, pulse = 0.5 + 0.5 * sin(time * speed)
        let center = NSPoint(x: bounds.midX, y: bounds.midY)
        let radius = 17 + pulse * 1.2 + (["listening", "dictating"].contains(state) ? amplitude * 2 : 0)
        let ring = NSBezierPath(ovalIn: NSRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
        NSGradient(starting: b.withAlphaComponent(0.55 + pulse * 0.3), ending: .clear)?
            .draw(fromCenter: center, radius: 11, toCenter: center, radius: 27, options: [])
        NSGradient(starting: a, ending: b)?.draw(in: ring, angle: time * speed * 38)
        NSColor.white.withAlphaComponent(0.5 + pulse * 0.4).setStroke()
        ring.lineWidth = 1.2
        ring.stroke()
        let core = NSBezierPath(ovalIn: ring.bounds.insetBy(dx: 2, dy: 2))
        NSColor(white: 0.04, alpha: 0.68).setFill()
        core.fill()
        for i in 0..<7 {
            let phase = sin(time * speed - Double(i) * 0.8)
            let energy = ["listening", "dictating"].contains(state) ? history[i] : 0.25 + phase * 0.18
            let h = 3 + (19 - CGFloat(abs(i - 3)) * 4) * energy
            NSColor.white.withAlphaComponent(0.8 + phase * 0.2).setFill()
            NSBezierPath(roundedRect: NSRect(x: center.x + CGFloat(i - 3) * 3.5 - 1, y: center.y - h/2,
                                             width: 2, height: h), xRadius: 1, yRadius: 1).fill()
        }
    }
}

private final class CapsuleLabel: NSTextField {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

@MainActor final class VoicePanel: NSPanel {
    private let orb = VoiceOrb(frame: NSRect(x: 5, y: 5, width: 54, height: 54))
    private let titleLine = CapsuleLabel(labelWithString: "")
    private let hintLine = CapsuleLabel(labelWithString: "")
    private let stop = PressTarget(frame: NSRect(x: 201, y: 16, width: 32, height: 32))
    private let strip = NSView(frame: NSRect(x: 0, y: 0, width: 276, height: 64))
    private var approvalView: VoiceApprovalCard?
    private var displayed: VoiceApproval?
    private var animation: Timer?
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init(press: @escaping () -> Void, release: @escaping () -> Void,
         cancel: @escaping () -> Void, focus: @escaping () -> Void) {
        let screen = NSScreen.main!.visibleFrame
        let rect = NSRect(x: screen.midX - 138, y: screen.minY + 36, width: 276, height: 64)
        super.init(contentRect: rect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        isMovableByWindowBackground = true
        hidesOnDeactivate = false
        hasShadow = true
        backgroundColor = .clear
        isOpaque = false
        let glass = NSVisualEffectView(frame: NSRect(origin: .zero, size: rect.size))
        glass.appearance = NSAppearance(named: .darkAqua)
        glass.material = .hudWindow
        glass.blendingMode = .behindWindow
        glass.state = .active
        glass.wantsLayer = true
        glass.layer?.cornerRadius = 32
        glass.layer?.masksToBounds = true
        glass.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor
        glass.layer?.borderWidth = 1
        contentView = glass
        glass.addSubview(strip)
        orb.down = press
        orb.up = release
        orb.toolTip = "长按说话 · Hold to talk"
        strip.addSubview(orb)
        for (line, y, size, weight) in [(titleLine, 33, 12.0, NSFont.Weight.semibold), (hintLine, 13, 11.0, .regular)] {
            line.frame = NSRect(x: 62, y: y, width: 136, height: 18)
            line.font = .systemFont(ofSize: size, weight: weight)
            line.textColor = line === titleLine ? .white : NSColor.white.withAlphaComponent(0.7)
            line.lineBreakMode = .byTruncatingTail
            line.maximumNumberOfLines = 1
            strip.addSubview(line)
        }
        let session = PressTarget(frame: NSRect(x: 234, y: 16, width: 34, height: 32))
        for (button, symbol, hint, color) in [(stop, "stop.circle.fill", "停止 · Stop", NSColor.systemRed),
                                              (session, "macwindow.on.rectangle", "会话 · Session", .white)] {
            let icon = NSImageView(frame: button.bounds.insetBy(dx: 5, dy: 5))
            icon.image = NSImage(systemSymbolName: symbol, accessibilityDescription: hint)
            icon.symbolConfiguration = .init(pointSize: 17, weight: .medium)
            icon.contentTintColor = color
            button.toolTip = hint
            button.addSubview(icon)
            strip.addSubview(button)
        }
        stop.down = cancel
        session.down = focus
    }

    func show(_ visible: Bool) {
        if !visible {
            animation?.invalidate()
            animation = nil
            orderOut(nil)
            return
        }
        if !isVisible {
            alphaValue = 0
            orderFrontRegardless()
            displayIfNeeded()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.05
                animator().alphaValue = 1
            }
        }
        if animation == nil {
            let timer = Timer(timeInterval: 1 / 30, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.orb.tick() }
            }
            animation = timer
            RunLoop.main.add(timer, forMode: .common)
        }
    }

    func approval(_ card: VoiceApproval?, hint: String, choose: @escaping (String, String) -> Void) {
        if card != displayed, let glass = contentView {
            displayed = card
            approvalView?.removeFromSuperview()
            approvalView = card.map { VoiceApprovalCard($0, choose: choose) }
            let extra = approvalView?.frame.height ?? 0
            let width: CGFloat = card == nil ? 276 : 360
            let size = NSSize(width: width, height: 64 + extra)
            let screen = (self.screen ?? NSScreen.main)!.visibleFrame
            let x = max(screen.minX, min(frame.midX - width / 2, screen.maxX - width))
            let y = max(screen.minY, min(frame.minY, screen.maxY - size.height))
            glass.layer?.cornerRadius = card == nil ? 32 : 19
            strip.setFrameOrigin(NSPoint(x: (width - 276) / 2, y: extra))
            if let view = approvalView { glass.addSubview(view) }
            setFrame(NSRect(origin: NSPoint(x: x, y: y), size: size), display: true, animate: isVisible)
        }
        approvalView?.setHint(hint)
    }

    func meter(_ value: CGFloat) { orb.rms = value }

    func update(state: String, hint: String) {
        orb.state = state
        if !["listening", "dictating"].contains(state) { meter(0) }
        stop.isHidden = ["idle", "pasted", "error"].contains(state)
        titleLine.stringValue = ["idle": "就绪 · Ready", "listening": "聆听中 · Listening", "transcribing": "转写中 · Decoding",
                                 "dictating": "语音输入 · Dictating", "polishing": "智能润色 · Polishing", "pasted": "已上屏 · Pasted",
                                 "executing": "执行中 · Running", "steering": "纠偏中 · Steering", "error": "出错 · Error"][state] ?? state
        hintLine.lineBreakMode = (state == "dictating" || state == "listening") ? .byTruncatingHead : .byTruncatingTail
        hintLine.stringValue = hint
        hintLine.frame.size.width = stop.isHidden ? 168 : 136
        hintLine.toolTip = hint
    }
}
