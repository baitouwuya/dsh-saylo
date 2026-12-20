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
        case "transcribing": colors = (.systemPurple, .systemIndigo, 4)
        case "polishing": colors = (.systemPurple, .systemOrange, 4)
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
    private var polishMix: CGFloat = 0
    private static let violet = NSColor(srgbRed: 0.79, green: 0.60, blue: 1, alpha: 1)
    private static let indigo = NSColor(srgbRed: 0.48, green: 0.55, blue: 1, alpha: 1)
    private static let gold = NSColor(srgbRed: 1, green: 0.75, blue: 0.30, alpha: 1)
    private var amplitude: CGFloat = 0
    private var history = Array(repeating: CGFloat(0), count: 5)

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    func tick() {
        amplitude += (rms - amplitude) * (rms > amplitude ? 0.65 : 0.25)
        // Reuse the bar's 60 Hz tick; partial transcript updates don't restart the fade.
        if state == "polishing" { polishMix += (1 - polishMix) * 0.18 }
        else { polishMix = 0 }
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
        if state == "copied" {
            // Cyan clipboard-ready badge when paste fell back to clipboard so zero text is ever lost.
            NSColor.systemCyan.withAlphaComponent(0.24).setFill()
            NSBezierPath(ovalIn: NSRect(x: center.x - 9, y: center.y - 9, width: 18, height: 18)).fill()
            NSColor.systemCyan.withAlphaComponent(0.96).setFill()
            NSBezierPath(ovalIn: NSRect(x: center.x - 7, y: center.y - 7, width: 14, height: 14)).fill()
            let clip = NSBezierPath(roundedRect: NSRect(x: center.x - 3.2, y: center.y - 4.0, width: 6.4, height: 7.4), xRadius: 1.4, yRadius: 1.4)
            clip.lineWidth = 1.4
            NSColor(white: 0.06, alpha: 0.95).setStroke()
            clip.stroke()
            NSBezierPath(roundedRect: NSRect(x: center.x - 1.7, y: center.y + 2.3, width: 3.4, height: 1.8), xRadius: 0.7, yRadius: 0.7).fill()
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
            // Distinct glowing rotating amber arc so preparing is unmistakable from live listening.
            let r: CGFloat = 6.5
            let pulse = 0.5 + 0.5 * sin(time * 5.0)
            NSColor.systemOrange.withAlphaComponent(0.16 + 0.12 * CGFloat(pulse)).setFill()
            NSBezierPath(ovalIn: NSRect(x: center.x - 9, y: center.y - 9, width: 18, height: 18)).fill()
            NSColor.systemOrange.withAlphaComponent(0.24).setStroke()
            let track = NSBezierPath(ovalIn: NSRect(x: center.x - r, y: center.y - r, width: r * 2, height: r * 2))
            track.lineWidth = 2.0
            track.stroke()
            let startDeg = CGFloat((time * 280).truncatingRemainder(dividingBy: 360))
            let arc = NSBezierPath()
            arc.appendArc(withCenter: center, radius: r, startAngle: -startDeg, endAngle: -startDeg - 135, clockwise: true)
            arc.lineWidth = 2.2
            arc.lineCapStyle = .round
            NSColor.systemOrange.setStroke()
            arc.stroke()
            return
        }
        let maxHeights: [CGFloat] = [9, 14, 17, 14, 9]
        let processing = state == "transcribing" || state == "polishing"
        let directive = state == "directive"
        let start: NSColor, end: NSColor
        if processing {
            start = Self.violet.blended(withFraction: polishMix, of: .systemPurple) ?? Self.violet
            end = Self.indigo.blended(withFraction: polishMix, of: Self.gold) ?? Self.indigo
        } else {
            start = directive ? .systemYellow : .systemMint
            end = directive ? .systemPurple : .cyan
        }
        let auraColor = processing ? end : start
        auraColor.withAlphaComponent(processing ? 0.16 : 0.15 + amplitude * 0.16).setFill()
        NSBezierPath(ovalIn: NSRect(x: center.x - 9.5, y: center.y - 9.5, width: 19, height: 19)).fill()
        for i in 0..<5 {
            let phase = sin(time * (processing ? 6.5 : 4.6) - Double(i) * 0.85)
            let energy: CGFloat
            if processing {
                energy = 0.25 + 0.72 * CGFloat(0.5 + 0.5 * phase)
            } else {
                let live = history[i]
                let breath = 0.20 + 0.12 * CGFloat(0.5 + 0.5 * phase)
                energy = min(1, max(breath, live * 1.25))
            }
            let h = 3.6 + (maxHeights[i] - 3.6) * energy
            let tint = start.blended(withFraction: CGFloat(i) / 4.0, of: end) ?? start
            tint.withAlphaComponent(0.96).setFill()
            let x = center.x + CGFloat(i - 2) * 3.6 - 1
            NSBezierPath(roundedRect: NSRect(x: x, y: center.y - h / 2, width: 2.1, height: h), xRadius: 1.05, yRadius: 1.05).fill()
        }
    }
}

private final class CapsuleLabel: NSTextField {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

private final class PassthroughView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? {
        // hitTest(_:) receives a point in the receiver's superview coordinates;
        // convert once into our bounds so child hitTest(_:) receives our local coordinates.
        let local = convert(point, from: superview)
        for subview in subviews.reversed() where !subview.isHidden {
            if let hit = subview.hitTest(local) { return hit }
        }
        return nil
    }
}

@MainActor final class VoicePanel: NSPanel {
    private enum Mode { case assistant, dictationBar, resultCard }
    private static let barActiveHeight: CGFloat = 34
    private static let barPreparingHeight: CGFloat = 28
    private static let barMinWidth: CGFloat = 108
    private static let barMaxWidthCap: CGFloat = 620
    private static let badgeMaxWidthCap: CGFloat = 164
    private static let badgeGap: CGFloat = 8
    private static let barStageHeight: CGFloat = 58
    private static let barStagePadX: CGFloat = 20
    private static let barTopMargin: CGFloat = 8
    private static let barTextX: CGFloat = 38

    private let root = PassthroughView(frame: .zero)
    private let assistantGlass = NSVisualEffectView(frame: .zero)
    private let orb = VoiceOrb(frame: NSRect(x: 5, y: 5, width: 54, height: 54))
    private let titleLine = CapsuleLabel(labelWithString: "")
    private let hintLine = CapsuleLabel(labelWithString: "")
    private let stop = PressTarget(frame: NSRect(x: 201, y: 16, width: 32, height: 32))
    private let strip = NSView(frame: NSRect(x: 0, y: 0, width: 276, height: 64))

    // Fixed-stage subview pill for dictationBar: animates at 60fps with ZERO NSWindow resize or backdrop flicker!
    private let barShadow = NSView(frame: .zero)
    private let barGlass = NSVisualEffectView(frame: .zero)
    private let barTint = NSView(frame: .zero)
    private let miniWave = MiniWave(frame: NSRect(x: 10, y: 7, width: 20, height: 20))
    private let barLabel = CapsuleLabel(labelWithString: "")
    private let barCancel = PressTarget(frame: NSRect(x: 118, y: 3, width: 28, height: 28))

    // Detached Dynamic Island-style left mini-pill for active one-turn polish directive.
    private let badgeShadow = NSView(frame: .zero)
    private let badgeGlass = NSVisualEffectView(frame: .zero)
    private let badgeTint = NSView(frame: .zero)
    private let badgeIcon = NSImageView(frame: NSRect(x: 9, y: 9, width: 14, height: 14))
    private let badgeLabel = CapsuleLabel(labelWithString: "")

    // Expanded Dynamic Island Result Card for read-only selection transformations (translate/summarize/explain).
    private let resultShadow = NSView(frame: .zero)
    private let resultGlass = NSVisualEffectView(frame: .zero)
    private let resultTint = NSView(frame: .zero)
    private let resultIcon = NSImageView(frame: .zero)
    private let resultTitle = CapsuleLabel(labelWithString: "")
    private let resultDivider = NSView(frame: .zero)
    private let resultCopyBtn = PressTarget(frame: .zero)
    private let resultCopyLabel = CapsuleLabel(labelWithString: "复制")
    private let resultCloseBtn = PressTarget(frame: .zero)
    private let resultScroll = NSScrollView(frame: .zero)
    private let resultTextView = NSTextView(frame: .zero)
    private var resultFullText = ""
    private var resultCopyResetTimer: Timer?
    private var resultOutsideMonitor: Any?
    private let resultDismissed: () -> Void

    var isShowingResultCard: Bool { mode == .resultCard && isVisible }

    private var mode: Mode = .assistant
    private var assistantOrigin: NSPoint?
    private var barScreen: NSScreen?
    private var currentBarWidth: CGFloat = 108
    private var targetBarWidth: CGFloat = 108
    private var barWidthVel: CGFloat = 0
    private var currentBarHeight: CGFloat = 34
    private var targetBarHeight: CGFloat = 34
    private var barHeightVel: CGFloat = 0
    private var currentBadgeWidth: CGFloat = 0
    private var targetBadgeWidth: CGFloat = 0
    private var badgeWidthVel: CGFloat = 0
    private var lastBadgeDisplay = ""
    private var barHideCancel = false
    private var lastBarDisplay = ""
    private var approvalView: VoiceApprovalCard?
    private var displayed: VoiceApproval?
    private var animation: Timer?
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init(press: @escaping () -> Void, release: @escaping () -> Void,
         cancel: @escaping () -> Void, focus: @escaping () -> Void, resultDismissed: @escaping () -> Void) {
        self.resultDismissed = resultDismissed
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

        root.frame = NSRect(origin: .zero, size: rect.size)
        root.autoresizingMask = [.width, .height]
        contentView = root

        assistantGlass.frame = NSRect(origin: .zero, size: rect.size)
        assistantGlass.autoresizingMask = [.width, .height]
        assistantGlass.appearance = NSAppearance(named: .darkAqua)
        assistantGlass.material = .hudWindow
        assistantGlass.blendingMode = .behindWindow
        assistantGlass.state = .active
        assistantGlass.wantsLayer = true
        assistantGlass.layer?.cornerRadius = 32
        assistantGlass.layer?.masksToBounds = true
        assistantGlass.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor
        assistantGlass.layer?.borderWidth = 1
        root.addSubview(assistantGlass)
        assistantGlass.addSubview(strip)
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

        // Dedicated slim top-center expanding pill for Voice Input Method (dictation).
        barShadow.isHidden = true
        barShadow.wantsLayer = true
        barShadow.shadow = {
            let s = NSShadow()
            s.shadowColor = NSColor.black.withAlphaComponent(0.42)
            s.shadowBlurRadius = 12
            s.shadowOffset = NSSize(width: 0, height: -3)
            return s
        }()

        barGlass.appearance = NSAppearance(named: .darkAqua)
        barGlass.material = .hudWindow
        barGlass.blendingMode = .behindWindow
        barGlass.state = .active
        barGlass.wantsLayer = true
        barGlass.layer?.cornerRadius = Self.barActiveHeight / 2
        barGlass.layer?.masksToBounds = true
        barGlass.layer?.borderColor = NSColor.white.withAlphaComponent(0.2).cgColor
        barGlass.layer?.borderWidth = 1.25
        barShadow.addSubview(barGlass)

        barTint.wantsLayer = true
        barTint.autoresizingMask = [.width, .height]
        barGlass.addSubview(barTint)

        barGlass.addSubview(miniWave)
        barLabel.frame = NSRect(x: Self.barTextX, y: 8, width: 78, height: 18)
        barLabel.font = .systemFont(ofSize: 13, weight: .medium)
        barLabel.textColor = .white
        barLabel.alignment = .left
        barLabel.lineBreakMode = .byTruncatingHead
        barLabel.maximumNumberOfLines = 1
        barLabel.usesSingleLineMode = true
        barLabel.cell?.truncatesLastVisibleLine = true
        barGlass.addSubview(barLabel)

        let cancelIcon = NSImageView(frame: NSRect(x: 6, y: 6, width: 16, height: 16))
        cancelIcon.image = NSImage(systemSymbolName: "xmark.circle.fill", accessibilityDescription: "取消 · Cancel")
        cancelIcon.symbolConfiguration = .init(pointSize: 13.5, weight: .medium)
        cancelIcon.contentTintColor = NSColor.white.withAlphaComponent(0.55)
        barCancel.toolTip = "取消输入 · Esc"
        barCancel.addSubview(cancelIcon)
        barCancel.down = cancel
        barGlass.addSubview(barCancel)

        // Detached left Dynamic Island badge capsule for active polish directive.
        badgeShadow.isHidden = true
        badgeShadow.wantsLayer = true
        badgeShadow.shadow = {
            let s = NSShadow()
            s.shadowColor = NSColor.black.withAlphaComponent(0.38)
            s.shadowBlurRadius = 10
            s.shadowOffset = NSSize(width: 0, height: -2)
            return s
        }()

        badgeGlass.appearance = NSAppearance(named: .darkAqua)
        badgeGlass.material = .hudWindow
        badgeGlass.blendingMode = .behindWindow
        badgeGlass.state = .active
        badgeGlass.wantsLayer = true
        badgeGlass.layer?.cornerRadius = Self.barActiveHeight / 2
        badgeGlass.layer?.masksToBounds = true
        badgeGlass.layer?.borderColor = NSColor.systemYellow.withAlphaComponent(0.76).cgColor
        badgeGlass.layer?.borderWidth = 1.35
        badgeShadow.addSubview(badgeGlass)

        badgeTint.wantsLayer = true
        badgeTint.autoresizingMask = [.width, .height]
        badgeTint.layer?.backgroundColor = NSColor.systemPurple.withAlphaComponent(0.18).cgColor
        badgeGlass.addSubview(badgeTint)

        badgeIcon.image = NSImage(systemSymbolName: "sparkles", accessibilityDescription: "指令")
        badgeIcon.symbolConfiguration = .init(pointSize: 11.5, weight: .semibold)
        badgeIcon.contentTintColor = NSColor.systemYellow.blended(withFraction: 0.3, of: .white) ?? .systemYellow
        badgeGlass.addSubview(badgeIcon)

        badgeLabel.font = .systemFont(ofSize: 12, weight: .semibold)
        badgeLabel.textColor = NSColor.systemYellow.blended(withFraction: 0.62, of: .white) ?? .white
        badgeLabel.alignment = .left
        badgeLabel.lineBreakMode = .byTruncatingTail
        badgeLabel.maximumNumberOfLines = 1
        badgeLabel.usesSingleLineMode = true
        badgeLabel.cell?.truncatesLastVisibleLine = true
        badgeGlass.addSubview(badgeLabel)

        root.addSubview(badgeShadow)
        root.addSubview(barShadow)

        // Expanded Dynamic Island Result Card for read-only highlighted text.
        resultShadow.isHidden = true
        resultShadow.wantsLayer = true
        resultShadow.shadow = {
            let s = NSShadow()
            s.shadowColor = NSColor.black.withAlphaComponent(0.48)
            s.shadowBlurRadius = 18
            s.shadowOffset = NSSize(width: 0, height: -5)
            return s
        }()

        resultGlass.appearance = NSAppearance(named: .darkAqua)
        resultGlass.material = .hudWindow
        resultGlass.blendingMode = .behindWindow
        resultGlass.state = .active
        resultGlass.wantsLayer = true
        resultGlass.layer?.cornerRadius = 18
        resultGlass.layer?.masksToBounds = true
        resultGlass.layer?.borderWidth = 1.25
        resultGlass.layer?.borderColor = NSColor.systemMint.withAlphaComponent(0.55).cgColor
        resultShadow.addSubview(resultGlass)

        resultTint.wantsLayer = true
        resultTint.autoresizingMask = [.width, .height]
        resultTint.layer?.backgroundColor = NSColor.systemMint.withAlphaComponent(0.06).cgColor
        resultGlass.addSubview(resultTint)

        resultIcon.image = NSImage(systemSymbolName: "sparkles", accessibilityDescription: "结果")
        resultIcon.symbolConfiguration = .init(pointSize: 12.5, weight: .semibold)
        resultIcon.contentTintColor = NSColor.systemMint
        resultGlass.addSubview(resultIcon)

        resultTitle.font = .systemFont(ofSize: 12.5, weight: .semibold)
        resultTitle.textColor = NSColor.white.withAlphaComponent(0.95)
        resultTitle.lineBreakMode = .byTruncatingTail
        resultTitle.maximumNumberOfLines = 1
        resultGlass.addSubview(resultTitle)

        resultCopyBtn.wantsLayer = true
        resultCopyBtn.layer?.cornerRadius = 11
        resultCopyBtn.layer?.backgroundColor = NSColor.systemMint.withAlphaComponent(0.18).cgColor
        resultCopyBtn.layer?.borderWidth = 1
        resultCopyBtn.layer?.borderColor = NSColor.systemMint.withAlphaComponent(0.45).cgColor
        resultCopyLabel.font = .systemFont(ofSize: 11.5, weight: .semibold)
        resultCopyLabel.textColor = NSColor.systemMint.blended(withFraction: 0.35, of: .white) ?? .white
        resultCopyLabel.alignment = .center
        resultCopyBtn.addSubview(resultCopyLabel)
        resultCopyBtn.down = { [weak self] in self?.copyResultText() }
        resultGlass.addSubview(resultCopyBtn)

        let closeIcon = NSImageView(frame: NSRect(x: 4, y: 4, width: 16, height: 16))
        closeIcon.image = NSImage(systemSymbolName: "xmark.circle.fill", accessibilityDescription: "关闭")
        closeIcon.symbolConfiguration = .init(pointSize: 14, weight: .medium)
        closeIcon.contentTintColor = NSColor.white.withAlphaComponent(0.55)
        resultCloseBtn.toolTip = "关闭 · Esc"
        resultCloseBtn.addSubview(closeIcon)
        resultCloseBtn.down = { [weak self] in self?.dismissResultCard() }
        resultGlass.addSubview(resultCloseBtn)

        resultDivider.wantsLayer = true
        resultDivider.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.10).cgColor
        resultGlass.addSubview(resultDivider)

        resultScroll.drawsBackground = false
        resultScroll.borderType = .noBorder
        resultScroll.hasVerticalScroller = true
        resultScroll.autohidesScrollers = true
        resultScroll.scrollerStyle = .overlay
        resultTextView.drawsBackground = false
        resultTextView.isEditable = false
        resultTextView.isSelectable = true
        resultTextView.textColor = NSColor.white.withAlphaComponent(0.95)
        resultTextView.font = .systemFont(ofSize: 13.5, weight: .regular)
        resultTextView.textContainerInset = NSSize(width: 2, height: 4)
        resultTextView.isVerticallyResizable = true
        resultTextView.isHorizontallyResizable = false
        resultTextView.textContainer?.widthTracksTextView = true
        resultScroll.documentView = resultTextView
        resultGlass.addSubview(resultScroll)

        root.addSubview(resultShadow)
    }

    private func removeResultOutsideMonitor() {
        if let monitor = resultOutsideMonitor {
            NSEvent.removeMonitor(monitor)
            resultOutsideMonitor = nil
        }
    }

    private func copyResultText() {
        guard !resultFullText.isEmpty else { return }
        let board = NSPasteboard.general
        board.clearContents()
        board.setString(resultFullText, forType: .string)
        resultCopyLabel.stringValue = "✓ 已复制"
        resultCopyResetTimer?.invalidate()
        resultCopyResetTimer = Timer.scheduledTimer(withTimeInterval: 1.4, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.resultCopyLabel.stringValue = "复制" }
        }
    }

    func dismissResultCard() {
        removeResultOutsideMonitor()
        resultCopyResetTimer?.invalidate()
        resultCopyResetTimer = nil
        guard isShowingResultCard else { return }
        resultDismissed()
        resultShadow.isHidden = true
        orderOut(nil)
    }

    // Lightweight native Markdown -> NSAttributedString renderer for Dynamic Island Result Card
    // (headings, bullet/numbered lists with hanging indent, **bold**, `inline code`, fenced code, quotes).
    private static func renderMarkdown(_ raw: String) -> NSAttributedString {
        let baseFont = NSFont.systemFont(ofSize: 13.5, weight: .regular)
        let boldFont = NSFont.systemFont(ofSize: 13.5, weight: .semibold)
        let codeFont = NSFont.monospacedSystemFont(ofSize: 12.2, weight: .regular)
        let headingFont = NSFont.systemFont(ofSize: 14.5, weight: .bold)
        let subheadFont = NSFont.systemFont(ofSize: 13.8, weight: .semibold)
        let ink = NSColor.white.withAlphaComponent(0.95)
        let muted = NSColor.white.withAlphaComponent(0.72)
        let accent = NSColor.systemMint.blended(withFraction: 0.25, of: .white) ?? .systemMint
        let codeBg = NSColor.white.withAlphaComponent(0.11)

        func renderInline(_ line: String, font: NSFont, color: NSColor) -> NSMutableAttributedString {
            let out = NSMutableAttributedString()
            let ns = line as NSString
            let len = ns.length
            var idx = 0
            while idx < len {
                // Inline code: `...`
                if ns.character(at: idx) == 96 {
                    let close = ns.range(of: "`", options: [], range: NSRange(location: idx + 1, length: len - idx - 1))
                    if close.location != NSNotFound {
                        let inner = ns.substring(with: NSRange(location: idx + 1, length: close.location - idx - 1))
                        out.append(NSAttributedString(string: " \(inner) ", attributes: [
                            .font: codeFont,
                            .foregroundColor: accent,
                            .backgroundColor: codeBg,
                        ]))
                        idx = close.location + 1
                        continue
                    }
                }
                // Bold: **...**
                if idx + 1 < len, ns.character(at: idx) == 42, ns.character(at: idx + 1) == 42 {
                    let close = ns.range(of: "**", options: [], range: NSRange(location: idx + 2, length: len - idx - 2))
                    if close.location != NSNotFound {
                        let inner = ns.substring(with: NSRange(location: idx + 2, length: close.location - idx - 2))
                        out.append(NSAttributedString(string: inner, attributes: [
                            .font: boldFont,
                            .foregroundColor: NSColor.white,
                        ]))
                        idx = close.location + 2
                        continue
                    }
                }
                // Accumulate plain run until next special marker (` or *)
                var next = idx + 1
                while next < len {
                    let ch = ns.character(at: next)
                    if ch == 96 || (ch == 42 && next + 1 < len && ns.character(at: next + 1) == 42) { break }
                    next += 1
                }
                let seg = ns.substring(with: NSRange(location: idx, length: next - idx))
                out.append(NSAttributedString(string: seg, attributes: [.font: font, .foregroundColor: color]))
                idx = next
            }
            return out
        }

        let result = NSMutableAttributedString()
        let lines = raw.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var inCodeBlock = false

        for (i, rawLine) in lines.enumerated() {
            let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") {
                inCodeBlock.toggle()
                continue
            }
            if result.length > 0 {
                result.append(NSAttributedString(string: "\n"))
            }
            if inCodeBlock {
                let para = NSMutableParagraphStyle()
                para.lineSpacing = 3
                para.firstLineHeadIndent = 10
                para.headIndent = 10
                para.paragraphSpacing = 2
                result.append(NSAttributedString(string: rawLine.isEmpty ? " " : rawLine, attributes: [
                    .font: codeFont,
                    .foregroundColor: accent,
                    .backgroundColor: codeBg,
                    .paragraphStyle: para,
                ]))
                continue
            }
            if trimmed.isEmpty {
                let para = NSMutableParagraphStyle()
                para.maximumLineHeight = 8
                result.append(NSAttributedString(string: " ", attributes: [.font: baseFont, .paragraphStyle: para]))
                continue
            }

            // Headings (# / ## / ###)
            if let range = trimmed.range(of: #"^#{1,3}\s+"#, options: .regularExpression) {
                let level = trimmed[range].filter { $0 == "#" }.count
                let content = String(trimmed[range.upperBound...])
                let para = NSMutableParagraphStyle()
                para.paragraphSpacingBefore = i == 0 ? 0 : 6
                para.paragraphSpacing = 4
                let attr = renderInline(content, font: level == 1 ? headingFont : subheadFont, color: .white)
                attr.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: attr.length))
                result.append(attr)
                continue
            }

            // Unordered bullets (- / * / •)
            if let range = rawLine.range(of: #"^(\s*)[-*•]\s+"#, options: .regularExpression) {
                let indentSpaces = rawLine.prefix(while: { $0 == " " }).count
                let nest = CGFloat(min(2, indentSpaces / 2)) * 12
                let content = String(rawLine[range.upperBound...])
                let para = NSMutableParagraphStyle()
                para.lineSpacing = 4
                para.paragraphSpacing = 4
                para.firstLineHeadIndent = nest
                para.headIndent = nest + 14
                let bullet = NSMutableAttributedString(string: "• ", attributes: [
                    .font: boldFont,
                    .foregroundColor: accent,
                    .paragraphStyle: para,
                ])
                let body = renderInline(content, font: baseFont, color: ink)
                body.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: body.length))
                bullet.append(body)
                result.append(bullet)
                continue
            }

            // Ordered lists (1. / 2. / 1) )
            if let range = rawLine.range(of: #"^(\s*)(\d+[.)])\s+"#, options: .regularExpression) {
                let prefix = rawLine[range].trimmingCharacters(in: .whitespaces)
                let content = String(rawLine[range.upperBound...])
                let para = NSMutableParagraphStyle()
                para.lineSpacing = 4
                para.paragraphSpacing = 4
                para.firstLineHeadIndent = 0
                para.headIndent = 20
                let num = NSMutableAttributedString(string: "\(prefix) ", attributes: [
                    .font: NSFont.monospacedDigitSystemFont(ofSize: 12.5, weight: .semibold),
                    .foregroundColor: accent,
                    .paragraphStyle: para,
                ])
                let body = renderInline(content, font: baseFont, color: ink)
                body.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: body.length))
                num.append(body)
                result.append(num)
                continue
            }

            // Blockquote (> ...)
            if trimmed.hasPrefix("> ") {
                let content = String(trimmed.dropFirst(2))
                let para = NSMutableParagraphStyle()
                para.lineSpacing = 4
                para.paragraphSpacing = 4
                para.firstLineHeadIndent = 10
                para.headIndent = 10
                let quote = NSMutableAttributedString(string: "▎ ", attributes: [
                    .font: boldFont,
                    .foregroundColor: accent.withAlphaComponent(0.7),
                    .paragraphStyle: para,
                ])
                let body = renderInline(content, font: baseFont, color: muted)
                body.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: body.length))
                quote.append(body)
                result.append(quote)
                continue
            }

            // Normal paragraph
            let para = NSMutableParagraphStyle()
            para.lineSpacing = 4.5
            para.paragraphSpacing = 5
            let attr = renderInline(rawLine, font: baseFont, color: ink)
            attr.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: attr.length))
            result.append(attr)
        }
        return result
    }

    func showResultCard(title: String, text: String, streaming: Bool = false) {
        let activeScreen = barScreen ?? NSScreen.main ?? NSScreen.screens.first
        guard let visible = activeScreen?.visibleFrame else { return }
        let alreadyOpen = mode == .resultCard && isVisible
        animation?.invalidate()
        animation = nil

        mode = .resultCard
        resultFullText = text
        if !alreadyOpen {
            removeResultOutsideMonitor()
            resultCopyResetTimer?.invalidate()
            resultCopyLabel.stringValue = "复制"
        }
        assistantGlass.isHidden = true
        barShadow.isHidden = true
        badgeShadow.isHidden = true
        resultShadow.isHidden = false
        hasShadow = false
        isMovableByWindowBackground = false

        let cardW: CGFloat = min(540, max(340, floor(visible.width * 0.46)))
        let textInsetW = cardW - 36
        let attr = Self.renderMarkdown(text)
        let measured = attr.boundingRect(with: NSSize(width: textInsetW - 8, height: 2400),
                                         options: [.usesLineFragmentOrigin, .usesFontLeading])
        let headerH: CGFloat = 40
        let bodyH = min(340, max(48, ceil(measured.height) + 22))
        let cardH = headerH + bodyH + 10
        let pad: CGFloat = 18
        let stageW = cardW + pad * 2
        let stageH = cardH + Self.barTopMargin + pad
        let stageRect = NSRect(
            x: round(visible.midX - stageW / 2),
            y: round(visible.maxY - stageH),
            width: stageW,
            height: stageH
        )
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        setFrame(stageRect, display: true, animate: false)

        let cardRect = NSRect(x: pad, y: pad, width: cardW, height: cardH)
        resultShadow.frame = cardRect
        resultGlass.frame = NSRect(origin: .zero, size: cardRect.size)
        resultGlass.layer?.borderColor = (streaming ? NSColor.systemPurple : NSColor.systemMint).withAlphaComponent(0.6).cgColor
        resultTint.frame = resultGlass.bounds
        resultIcon.frame = NSRect(x: 14, y: cardH - 27, width: 15, height: 15)
        resultCloseBtn.frame = NSRect(x: cardW - 34, y: cardH - 32, width: 24, height: 24)
        resultCopyBtn.frame = NSRect(x: cardW - 102, y: cardH - 31, width: 60, height: 22)
        resultCopyLabel.frame = NSRect(x: 0, y: 3, width: 60, height: 16)
        resultTitle.frame = NSRect(x: 34, y: cardH - 28, width: max(80, cardW - 144), height: 17)
        resultTitle.stringValue = streaming ? "\(title) · 生成中…" : title
        resultDivider.frame = NSRect(x: 14, y: cardH - headerH, width: cardW - 28, height: 1)
        resultScroll.frame = NSRect(x: 14, y: 10, width: cardW - 28, height: bodyH - 4)
        resultTextView.frame = NSRect(x: 0, y: 0, width: cardW - 28, height: bodyH - 4)
        resultTextView.textStorage?.setAttributedString(attr)
        if !alreadyOpen {
            resultTextView.scrollToBeginningOfDocument(nil)
        }
        CATransaction.commit()

        if !alreadyOpen {
            let targetY = resultShadow.frame.origin.y
            resultShadow.frame.origin.y = targetY + 10
            alphaValue = 0
            orderFrontRegardless()
            displayIfNeeded()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.18
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                animator().alphaValue = 1
                resultShadow.animator().frame.origin.y = targetY
            }

            resultOutsideMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] _ in
                DispatchQueue.main.async {
                    guard let self, self.isShowingResultCard else { return }
                    let cardInScreen = NSRect(
                        x: self.frame.origin.x + self.resultShadow.frame.origin.x,
                        y: self.frame.origin.y + self.resultShadow.frame.origin.y,
                        width: self.resultShadow.frame.width,
                        height: self.resultShadow.frame.height
                    )
                    if !cardInScreen.contains(NSEvent.mouseLocation) {
                        self.dismissResultCard()
                    }
                }
            }
        }
    }

    func show(_ visible: Bool) {
        if !visible {
            animation?.invalidate()
            animation = nil
            removeResultOutsideMonitor()
            barScreen = nil
            lastBarDisplay = ""
            lastBadgeDisplay = ""
            currentBadgeWidth = 0
            targetBadgeWidth = 0
            badgeWidthVel = 0
            badgeShadow.isHidden = true
            resultShadow.isHidden = true
            orderOut(nil)
            return
        }
        if !isVisible {
            alphaValue = 0
            orderFrontRegardless()
            displayIfNeeded()
            if mode == .dictationBar {
                barWidthVel = 0
                barHeightVel = 0
                badgeWidthVel = 0
                let startY = barShadow.frame.origin.y
                barShadow.frame.origin.y = startY + 5
                badgeShadow.frame.origin.y = startY + 5
                NSAnimationContext.runAnimationGroup { ctx in
                    ctx.duration = 0.16
                    ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                    animator().alphaValue = 1
                    barShadow.animator().frame.origin.y = startY
                    badgeShadow.animator().frame.origin.y = startY
                }
            } else {
                NSAnimationContext.runAnimationGroup { ctx in
                    ctx.duration = 0.08
                    animator().alphaValue = 1
                }
            }
        }
        if animation == nil {
            let timer = Timer(timeInterval: 1 / 60, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    if self.mode == .dictationBar {
                        self.tickDictationBar()
                    } else {
                        self.orb.tick()
                    }
                }
            }
            animation = timer
            RunLoop.main.add(timer, forMode: .common)
        }
    }

    private func tickDictationBar() {
        miniWave.tick()
        // Critically-damped spring (k=260, c=32) for silky Apple Dynamic Island feel at zero extra CPU.
        let dt: CGFloat = 1.0 / 60.0
        let k: CGFloat = 260, c: CGFloat = 32
        let dw = targetBarWidth - currentBarWidth
        let dh = targetBarHeight - currentBarHeight
        let db = targetBadgeWidth - currentBadgeWidth
        if abs(dw) > 0.15 || abs(barWidthVel) > 0.5 || abs(dh) > 0.15 || abs(barHeightVel) > 0.5
            || abs(db) > 0.15 || abs(badgeWidthVel) > 0.5 {
            barWidthVel += (dw * k - barWidthVel * c) * dt
            currentBarWidth += barWidthVel * dt
            barHeightVel += (dh * k - barHeightVel * c) * dt
            currentBarHeight += barHeightVel * dt
            badgeWidthVel += (db * k - badgeWidthVel * c) * dt
            currentBadgeWidth = max(0, currentBadgeWidth + badgeWidthVel * dt)
            layoutBarPill()
        } else if currentBarWidth != targetBarWidth || currentBarHeight != targetBarHeight || currentBadgeWidth != targetBadgeWidth {
            currentBarWidth = targetBarWidth
            currentBarHeight = targetBarHeight
            currentBadgeWidth = targetBadgeWidth
            barWidthVel = 0
            barHeightVel = 0
            badgeWidthVel = 0
            layoutBarPill()
        }
    }

    private func layoutBarPill() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        let stageW = root.bounds.width
        let stageH = root.bounds.height
        let w = round(currentBarWidth)
        let h = round(currentBarHeight)
        let bw = round(currentBadgeWidth)
        let showBadge = bw >= 8
        let gap = showBadge ? round(Self.badgeGap * min(1, currentBadgeWidth / 28)) : 0
        let totalW = (showBadge ? bw + gap : 0) + w
        let startX = round((stageW - totalW) / 2)
        // Pin the top edge cleanly at barTopMargin below the menu bar so height changes bloom downward smoothly.
        let y = round(stageH - Self.barTopMargin - h)

        if showBadge {
            badgeShadow.isHidden = false
            badgeShadow.alphaValue = min(1, currentBadgeWidth / 34)
            let badgeRect = NSRect(x: startX, y: y, width: bw, height: h)
            badgeShadow.frame = badgeRect
            badgeGlass.frame = NSRect(origin: .zero, size: badgeRect.size)
            badgeGlass.layer?.cornerRadius = h / 2
            badgeTint.frame = badgeGlass.bounds
            let iconY = round((h - 14) / 2)
            badgeIcon.frame = NSRect(x: 10, y: iconY, width: 14, height: 14)
            let bLabelY = round((h - 16) / 2)
            badgeLabel.frame = NSRect(x: 27, y: bLabelY, width: max(8, bw - 37), height: 16)
        } else {
            badgeShadow.isHidden = true
            badgeShadow.alphaValue = 0
        }

        let mainX = showBadge ? startX + bw + gap : startX
        let pillRect = NSRect(x: mainX, y: y, width: w, height: h)
        barShadow.frame = pillRect
        barGlass.frame = NSRect(origin: .zero, size: pillRect.size)
        barGlass.layer?.cornerRadius = h / 2
        barTint.frame = barGlass.bounds
        let waveY = round((h - 20) / 2)
        miniWave.frame = NSRect(x: 10, y: waveY, width: 20, height: 20)
        let rightInset: CGFloat = barHideCancel ? 14 : 32
        let labelY = round((h - 18) / 2)
        barLabel.frame = NSRect(x: Self.barTextX, y: labelY, width: max(20, w - Self.barTextX - rightInset), height: 18)
        let cancelY = round((h - 28) / 2)
        barCancel.frame = NSRect(x: w - 31, y: cancelY, width: 28, height: 28)
    }

    private func switchToAssistant() {
        guard mode != .assistant else { return }
        mode = .assistant
        removeResultOutsideMonitor()
        barScreen = nil
        barShadow.isHidden = true
        badgeShadow.isHidden = true
        resultShadow.isHidden = true
        assistantGlass.isHidden = false
        hasShadow = true
        isMovableByWindowBackground = true
        let extra = approvalView?.frame.height ?? 0
        let width: CGFloat = displayed == nil ? 276 : 360
        let size = NSSize(width: width, height: 64 + extra)
        let screen = (NSScreen.main ?? NSScreen.screens.first)!.visibleFrame
        let saved = assistantOrigin ?? NSPoint(x: screen.midX - width / 2, y: screen.minY + 36)
        let x = max(screen.minX, min(saved.x, screen.maxX - width))
        let y = max(screen.minY, min(saved.y, screen.maxY - size.height))
        assistantGlass.layer?.cornerRadius = displayed == nil ? 32 : 19
        assistantGlass.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor
        strip.setFrameOrigin(NSPoint(x: (width - 276) / 2, y: extra))
        setFrame(NSRect(origin: NSPoint(x: x, y: y), size: size), display: true, animate: false)
        invalidateShadow()
    }

    func approval(_ card: VoiceApproval?, hint: String, choose: @escaping (String, String) -> Void) {
        if card != nil { switchToAssistant() }
        if card != displayed {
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
                assistantGlass.layer?.cornerRadius = card == nil ? 32 : 19
                strip.setFrameOrigin(NSPoint(x: (width - 276) / 2, y: extra))
                if let view = approvalView { assistantGlass.addSubview(view) }
                setFrame(NSRect(origin: NSPoint(x: x, y: y), size: size), display: true, animate: isVisible)
                invalidateShadow()
            } else if let view = approvalView {
                assistantGlass.addSubview(view)
            }
        }
        approvalView?.setHint(hint)
    }

    func meter(_ value: CGFloat) {
        orb.rms = value
        miniWave.rms = value
    }

    private func updateDictationBar(state: String, text: String, muted: Bool, badge: String) {
        let entering = mode != .dictationBar
        let activeScreen = barScreen ?? NSScreen.main ?? NSScreen.screens.first
        if barScreen == nil { barScreen = activeScreen }
        guard let visible = activeScreen?.visibleFrame else { return }

        let maxWidth = min(Self.barMaxWidthCap, max(320, floor(visible.width * 0.50)))
        let stageWidth = min(visible.width - 16, maxWidth + Self.badgeMaxWidthCap + Self.badgeGap + Self.barStagePadX * 2)
        let stageRect = NSRect(
            x: round(visible.midX - stageWidth / 2),
            y: round(visible.maxY - Self.barStageHeight),
            width: stageWidth,
            height: Self.barStageHeight
        )

        if entering {
            if displayed == nil && mode == .assistant { assistantOrigin = frame.origin }
            removeResultOutsideMonitor()
            mode = .dictationBar
            assistantGlass.isHidden = true
            resultShadow.isHidden = true
            barShadow.isHidden = false
            hasShadow = false
            isMovableByWindowBackground = false
            setFrame(stageRect, display: true, animate: false)
        } else if abs(frame.width - stageRect.width) > 1 || abs(frame.origin.x - stageRect.origin.x) > 1 || abs(frame.origin.y - stageRect.origin.y) > 1 {
            setFrame(stageRect, display: true, animate: false)
        }

        miniWave.state = state
        if state != "dictating" && state != "directive" { meter(0) }

        let clean = text.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let display = clean.isEmpty ? (state == "preparing" ? "启动中…" : "请说话…") : clean
        barHideCancel = state == "pasted" || state == "copied" || state == "error" || state == "idle"
        barCancel.isHidden = barHideCancel
        if display != lastBarDisplay {
            lastBarDisplay = display
            barLabel.stringValue = display
            barLabel.toolTip = display
        }

        let border: NSColor
        let borderW: CGFloat
        let wash: NSColor
        let textColor: NSColor
        switch state {
        case "preparing":
            border = NSColor.systemOrange.withAlphaComponent(0.65)
            borderW = 1.25
            wash = NSColor.systemOrange.withAlphaComponent(0.11)
            textColor = NSColor.systemOrange.blended(withFraction: 0.45, of: .white) ?? NSColor.white.withAlphaComponent(0.75)
        case "directive":
            border = NSColor.systemYellow.withAlphaComponent(0.84)
            borderW = 1.55
            wash = NSColor.systemPurple.withAlphaComponent(0.16)
            textColor = NSColor.systemYellow.blended(withFraction: 0.55, of: .white) ?? .white
        case "dictating":
            border = NSColor.systemMint.withAlphaComponent(0.78)
            borderW = 1.5
            wash = NSColor.systemMint.withAlphaComponent(0.10)
            textColor = muted ? NSColor.systemMint.blended(withFraction: 0.65, of: .white) ?? .white : .white
        case "transcribing", "polishing":
            border = NSColor.systemPurple.withAlphaComponent(0.68)
            borderW = 1.4
            wash = NSColor.systemPurple.withAlphaComponent(0.11)
            textColor = NSColor.white.withAlphaComponent(0.92)
        case "pasted":
            border = NSColor.systemMint.withAlphaComponent(0.88)
            borderW = 1.5
            wash = NSColor.systemMint.withAlphaComponent(0.15)
            textColor = .white
        case "copied":
            border = NSColor.systemCyan.withAlphaComponent(0.88)
            borderW = 1.5
            wash = NSColor.systemCyan.withAlphaComponent(0.15)
            textColor = .white
        case "error":
            border = NSColor.systemPink.withAlphaComponent(0.82)
            borderW = 1.5
            wash = NSColor.systemPink.withAlphaComponent(0.14)
            textColor = .white
        default:
            border = NSColor.white.withAlphaComponent(0.2)
            borderW = 1.0
            wash = .clear
            textColor = NSColor.white.withAlphaComponent(0.75)
        }
        barLabel.textColor = textColor
        barGlass.layer?.borderColor = border.cgColor
        barGlass.layer?.borderWidth = borderW
        barTint.layer?.backgroundColor = wash.cgColor

        let rightInset: CGFloat = barHideCancel ? 14 : 32
        let font = barLabel.font ?? NSFont.systemFont(ofSize: 13, weight: .medium)
        let textWidth = ceil((display as NSString).size(withAttributes: [.font: font]).width) + 8
        let rawWidth = min(maxWidth, max(Self.barMinWidth, Self.barTextX + textWidth + rightInset))

        // Prevent minor 1-char ASR self-revisions from shrinking the pill during live dictating.
        if !entering && isVisible && state == "dictating" && rawWidth < targetBarWidth && targetBarWidth - rawWidth < 24 {
            // Keep smooth monotonic growth during streaming.
        } else {
            targetBarWidth = rawWidth
        }
        targetBarHeight = state == "preparing" ? Self.barPreparingHeight : Self.barActiveHeight

        let cleanBadge = badge.trimmingCharacters(in: .whitespacesAndNewlines)
        let showBadgeForState = !cleanBadge.isEmpty && ["dictating", "transcribing", "polishing"].contains(state)
        if showBadgeForState {
            if cleanBadge != lastBadgeDisplay {
                lastBadgeDisplay = cleanBadge
                badgeLabel.stringValue = cleanBadge
                badgeLabel.toolTip = cleanBadge
            }
            let bFont = badgeLabel.font ?? NSFont.systemFont(ofSize: 12, weight: .semibold)
            let bTextW = ceil((cleanBadge as NSString).size(withAttributes: [.font: bFont]).width) + 4
            targetBadgeWidth = min(Self.badgeMaxWidthCap, max(58, 27 + bTextW + 12))
        } else {
            targetBadgeWidth = 0
        }

        if entering || !isVisible {
            currentBarWidth = targetBarWidth
            currentBarHeight = targetBarHeight
            currentBadgeWidth = targetBadgeWidth
            barWidthVel = 0
            barHeightVel = 0
            badgeWidthVel = 0
            layoutBarPill()
        }
    }

    func update(state: String, hint: String, dictationBar: Bool = false, barText: String = "", barMuted: Bool = false, barBadge: String = "") {
        if dictationBar && displayed == nil {
            updateDictationBar(state: state, text: barText, muted: barMuted, badge: barBadge)
            return
        }
        switchToAssistant()
        orb.state = state
        if !["listening", "dictating"].contains(state) { meter(0) }
        stop.isHidden = ["idle", "pasted", "copied", "error"].contains(state)
        titleLine.stringValue = ["idle": "就绪 · Ready", "preparing": "准备中 · Preparing", "listening": "聆听中 · Listening", "transcribing": "转写中 · Decoding",
                                 "dictating": "语音输入 · Dictating", "polishing": "智能润色 · Polishing", "pasted": "已上屏 · Pasted",
                                 "copied": "已复制 · Copied", "executing": "执行中 · Running", "steering": "纠偏中 · Steering", "error": "出错 · Error"][state] ?? state
        hintLine.lineBreakMode = (state == "dictating" || state == "listening") ? .byTruncatingHead : .byTruncatingTail
        hintLine.stringValue = hint
        hintLine.frame.size.width = stop.isHidden ? 168 : 136
        hintLine.toolTip = hint
    }
}
