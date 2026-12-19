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
        case "preparing": colors = (.systemOrange, .systemYellow, 5)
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

private final class MiniWave: NSView {
    var state = "dictating"
    var rms: CGFloat = 0
    private var amplitude: CGFloat = 0
    private var history = Array(repeating: CGFloat(0), count: 5)

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    func tick() {
        amplitude += (rms - amplitude) * (rms > amplitude ? 0.65 : 0.25)
        history.removeFirst()
        history.append(amplitude)
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let time = CACurrentMediaTime()
        let center = NSPoint(x: bounds.midX, y: bounds.midY)
        if state == "pasted" {
            NSColor.systemMint.withAlphaComponent(0.22).setFill()
            NSBezierPath(ovalIn: NSRect(x: center.x - 9, y: center.y - 9, width: 18, height: 18)).fill()
            NSColor.systemMint.withAlphaComponent(0.95).setFill()
            NSBezierPath(ovalIn: NSRect(x: center.x - 7, y: center.y - 7, width: 14, height: 14)).fill()
            let check = NSBezierPath()
            check.move(to: NSPoint(x: center.x - 3.2, y: center.y - 0.1))
            check.line(to: NSPoint(x: center.x - 0.8, y: center.y - 2.6))
            check.line(to: NSPoint(x: center.x + 3.5, y: center.y + 2.4))
            check.lineWidth = 1.7
            check.lineCapStyle = .round
            check.lineJoinStyle = .round
            NSColor(white: 0.06, alpha: 0.95).setStroke()
            check.stroke()
            return
        }
        if state == "error" {
            NSColor.systemPink.withAlphaComponent(0.9).setFill()
            NSBezierPath(ovalIn: NSRect(x: center.x - 6, y: center.y - 6, width: 12, height: 12)).fill()
            NSColor.white.setFill()
            NSBezierPath(roundedRect: NSRect(x: center.x - 0.8, y: center.y - 0.4, width: 1.6, height: 3.8), xRadius: 0.8, yRadius: 0.8).fill()
            NSBezierPath(ovalIn: NSRect(x: center.x - 0.9, y: center.y - 3.2, width: 1.8, height: 1.8)).fill()
            return
        }
        if state == "preparing" {
            for i in 0..<3 {
                let pulse = 0.35 + 0.65 * (0.5 + 0.5 * sin(time * 7.5 - Double(i) * 1.1))
                let r = 1.7 + CGFloat(pulse) * 0.9
                let x = center.x + CGFloat(i - 1) * 5.2
                NSColor.systemOrange.blended(withFraction: CGFloat(pulse) * 0.4, of: .systemYellow)?
                    .withAlphaComponent(0.45 + CGFloat(pulse) * 0.55).setFill()
                NSBezierPath(ovalIn: NSRect(x: x - r, y: center.y - r, width: r * 2, height: r * 2)).fill()
            }
            return
        }
        let maxHeights: [CGFloat] = [9, 14, 17, 14, 9]
        let processing = state == "transcribing" || state == "polishing"
        for i in 0..<5 {
            let phase = sin(time * (processing ? 6.5 : 4.2) - Double(i) * 0.85)
            let energy: CGFloat
            if processing {
                energy = 0.25 + 0.72 * CGFloat(0.5 + 0.5 * phase)
            } else {
                let live = history[i]
                let breath = 0.14 + 0.08 * CGFloat(0.5 + 0.5 * phase)
                energy = min(1, max(breath, live * 1.15))
            }
            let h = 3.2 + (maxHeights[i] - 3.2) * energy
            let tint: NSColor
            if processing {
                tint = NSColor.systemPurple.blended(withFraction: CGFloat(i) / 4.0, of: .systemOrange) ?? .systemPurple
            } else {
                tint = NSColor.systemMint.blended(withFraction: CGFloat(i) / 4.0, of: .cyan) ?? .systemMint
            }
            tint.withAlphaComponent(0.92).setFill()
            let x = center.x + CGFloat(i - 2) * 3.6 - 1
            NSBezierPath(roundedRect: NSRect(x: x, y: center.y - h / 2, width: 2, height: h), xRadius: 1, yRadius: 1).fill()
        }
    }
}

private final class CapsuleLabel: NSTextField {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

@MainActor final class VoicePanel: NSPanel {
    private enum Mode { case assistant, dictationBar }
    private static let barHeight: CGFloat = 34
    private static let barMinWidth: CGFloat = 112
    private static let barMaxWidthCap: CGFloat = 680
    private static let barTopMargin: CGFloat = 8
    private static let barTextX: CGFloat = 38

    private let orb = VoiceOrb(frame: NSRect(x: 5, y: 5, width: 54, height: 54))
    private let titleLine = CapsuleLabel(labelWithString: "")
    private let hintLine = CapsuleLabel(labelWithString: "")
    private let stop = PressTarget(frame: NSRect(x: 201, y: 16, width: 32, height: 32))
    private let strip = NSView(frame: NSRect(x: 0, y: 0, width: 276, height: 64))

    private let bar = NSView(frame: NSRect(x: 0, y: 0, width: 148, height: 34))
    private let miniWave = MiniWave(frame: NSRect(x: 10, y: 7, width: 20, height: 20))
    private let barLabel = CapsuleLabel(labelWithString: "")
    private let barCancel = PressTarget(frame: NSRect(x: 122, y: 8, width: 18, height: 18))

    private var mode: Mode = .assistant
    private var assistantOrigin: NSPoint?
    private var barScreen: NSScreen?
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
        assistantOrigin = rect.origin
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

        // Dedicated slim top-center expanding bar for Voice Input Method (dictation).
        bar.isHidden = true
        bar.autoresizingMask = [.width, .height]
        bar.addSubview(miniWave)
        barLabel.frame = NSRect(x: Self.barTextX, y: 8, width: 78, height: 18)
        barLabel.font = .systemFont(ofSize: 13, weight: .medium)
        barLabel.textColor = .white
        barLabel.lineBreakMode = .byTruncatingHead
        barLabel.maximumNumberOfLines = 1
        barLabel.usesSingleLineMode = true
        barLabel.cell?.truncatesLastVisibleLine = true
        barLabel.autoresizingMask = [.width]
        bar.addSubview(barLabel)
        let cancelIcon = NSImageView(frame: barCancel.bounds.insetBy(dx: 1, dy: 1))
        cancelIcon.image = NSImage(systemSymbolName: "xmark.circle.fill", accessibilityDescription: "取消 · Cancel")
        cancelIcon.symbolConfiguration = .init(pointSize: 13, weight: .medium)
        cancelIcon.contentTintColor = NSColor.white.withAlphaComponent(0.45)
        barCancel.toolTip = "取消输入 · Esc"
        barCancel.autoresizingMask = [.minXMargin]
        barCancel.addSubview(cancelIcon)
        barCancel.down = cancel
        bar.addSubview(barCancel)
        glass.addSubview(bar)
    }

    func show(_ visible: Bool) {
        if !visible {
            animation?.invalidate()
            animation = nil
            barScreen = nil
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
                MainActor.assumeIsolated {
                    guard let self else { return }
                    if self.mode == .dictationBar { self.miniWave.tick() }
                    else { self.orb.tick() }
                }
            }
            animation = timer
            RunLoop.main.add(timer, forMode: .common)
        }
    }

    private func switchToAssistant() {
        guard mode != .assistant else { return }
        mode = .assistant
        barScreen = nil
        bar.isHidden = true
        strip.isHidden = false
        isMovableByWindowBackground = true
        let extra = approvalView?.frame.height ?? 0
        let width: CGFloat = displayed == nil ? 276 : 360
        let size = NSSize(width: width, height: 64 + extra)
        let screen = (NSScreen.main ?? NSScreen.screens.first)!.visibleFrame
        let saved = assistantOrigin ?? NSPoint(x: screen.midX - width / 2, y: screen.minY + 36)
        let x = max(screen.minX, min(saved.x, screen.maxX - width))
        let y = max(screen.minY, min(saved.y, screen.maxY - size.height))
        if let glass = contentView {
            glass.layer?.cornerRadius = displayed == nil ? 32 : 19
            glass.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor
        }
        strip.setFrameOrigin(NSPoint(x: (width - 276) / 2, y: extra))
        setFrame(NSRect(origin: NSPoint(x: x, y: y), size: size), display: true, animate: false)
        invalidateShadow()
    }

    func approval(_ card: VoiceApproval?, hint: String, choose: @escaping (String, String) -> Void) {
        if card != nil { switchToAssistant() }
        if card != displayed, let glass = contentView {
            displayed = card
            approvalView?.removeFromSuperview()
            approvalView = card.map { VoiceApprovalCard($0, choose: choose) }
            if mode == .assistant {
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
                invalidateShadow()
            } else if let view = approvalView {
                glass.addSubview(view)
            }
        }
        approvalView?.setHint(hint)
    }

    func meter(_ value: CGFloat) {
        orb.rms = value
        miniWave.rms = value
    }

    private func updateDictationBar(state: String, text: String, muted: Bool) {
        let entering = mode != .dictationBar
        if entering {
            if displayed == nil { assistantOrigin = frame.origin }
            mode = .dictationBar
            strip.isHidden = true
            bar.isHidden = false
            isMovableByWindowBackground = false
        }
        miniWave.state = state
        if state != "dictating" { meter(0) }

        let clean = text.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let display = clean.isEmpty ? "聆听中…" : clean
        let hideCancel = state == "pasted" || state == "error" || state == "idle"
        let cancelChanged = barCancel.isHidden != hideCancel
        barCancel.isHidden = hideCancel
        barLabel.stringValue = display
        barLabel.textColor = muted ? NSColor.white.withAlphaComponent(0.72) : .white
        barLabel.toolTip = display

        if let glass = contentView {
            glass.layer?.cornerRadius = Self.barHeight / 2
            let border: NSColor
            switch state {
            case "preparing": border = NSColor.systemOrange.withAlphaComponent(0.42)
            case "transcribing", "polishing": border = NSColor.systemPurple.withAlphaComponent(0.42)
            case "pasted": border = NSColor.systemMint.withAlphaComponent(0.46)
            case "error": border = NSColor.systemPink.withAlphaComponent(0.46)
            default: border = NSColor.white.withAlphaComponent(0.18)
            }
            glass.layer?.borderColor = border.cgColor
        }

        let activeScreen = barScreen ?? NSScreen.main ?? NSScreen.screens.first
        if barScreen == nil { barScreen = activeScreen }
        guard let visible = activeScreen?.visibleFrame else { return }

        let rightInset: CGFloat = hideCancel ? 14 : 32
        let font = barLabel.font ?? NSFont.systemFont(ofSize: 13, weight: .medium)
        let textWidth = ceil((display as NSString).size(withAttributes: [.font: font]).width) + 6
        let maxWidth = min(Self.barMaxWidthCap, max(360, floor(visible.width * 0.56)))
        let rawWidth = min(maxWidth, max(Self.barMinWidth, Self.barTextX + textWidth + rightInset))

        // Avoid tiny 1-char shrink jitters during live dictating; allow smooth growth and state-change resize.
        let targetWidth: CGFloat
        if !entering && isVisible && state == "dictating" && rawWidth < frame.width && frame.width - rawWidth < 18 {
            targetWidth = frame.width
        } else {
            targetWidth = rawWidth
        }

        let targetRect = NSRect(
            x: round(visible.midX - targetWidth / 2),
            y: round(visible.maxY - Self.barHeight - Self.barTopMargin),
            width: targetWidth,
            height: Self.barHeight
        )

        if entering || !isVisible {
            setFrame(targetRect, display: true, animate: false)
            bar.frame = NSRect(origin: .zero, size: targetRect.size)
            barLabel.frame = NSRect(x: Self.barTextX, y: 8, width: max(20, targetRect.width - Self.barTextX - rightInset), height: 18)
            barCancel.frame = NSRect(x: targetRect.width - 26, y: 8, width: 18, height: 18)
            invalidateShadow()
            return
        }

        if cancelChanged {
            barLabel.frame = NSRect(x: Self.barTextX, y: 8, width: max(20, bar.bounds.width - Self.barTextX - rightInset), height: 18)
        }
        if abs(targetRect.width - frame.width) > 1 || abs(targetRect.origin.x - frame.origin.x) > 1 || abs(targetRect.origin.y - frame.origin.y) > 1 {
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.14
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                ctx.allowsImplicitAnimation = true
                animator().setFrame(targetRect, display: true)
            }, completionHandler: { [weak self] in
                Task { @MainActor in self?.invalidateShadow() }
            })
        }
    }

    func update(state: String, hint: String, dictationBar: Bool = false, barText: String = "", barMuted: Bool = false) {
        if dictationBar && displayed == nil {
            updateDictationBar(state: state, text: barText, muted: barMuted)
            return
        }
        switchToAssistant()
        orb.state = state
        if !["listening", "dictating"].contains(state) { meter(0) }
        stop.isHidden = ["idle", "pasted", "error"].contains(state)
        titleLine.stringValue = ["idle": "就绪 · Ready", "preparing": "准备中 · Preparing", "listening": "聆听中 · Listening", "transcribing": "转写中 · Decoding",
                                 "dictating": "语音输入 · Dictating", "polishing": "智能润色 · Polishing", "pasted": "已上屏 · Pasted",
                                 "executing": "执行中 · Running", "steering": "纠偏中 · Steering", "error": "出错 · Error"][state] ?? state
        hintLine.lineBreakMode = (state == "dictating" || state == "listening") ? .byTruncatingHead : .byTruncatingTail
        hintLine.stringValue = hint
        hintLine.frame.size.width = stop.isHidden ? 168 : 136
        hintLine.toolTip = hint
    }
}
