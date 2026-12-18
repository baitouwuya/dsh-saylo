import AppKit

struct VoiceApproval: Decodable, Equatable {
    struct Option: Decodable, Equatable { let id, label, role: String }
    let id, title, detail: String
    let target: String?
    let options: [Option]
}

// No default action, keyboard shortcut or AX performPress: a synthetic
// click must not let the agent grant its own next permission.
private final class ApprovalButton: NSButton {
    var choose: () -> Void = {}
    private var pressed = false
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
    override func mouseDown(with event: NSEvent) {
        pressed = event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) == 0
        highlight(pressed)
    }
    override func mouseUp(with event: NSEvent) {
        defer { pressed = false; highlight(false) }
        if pressed, event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) == 0,
           bounds.contains(convert(event.locationInWindow, from: nil)) { choose() }
    }
}

@MainActor final class VoiceApprovalCard: NSView {
    private let hint = NSTextField(labelWithString: "")
    init(_ card: VoiceApproval, choose: @escaping (String, String) -> Void) {
        super.init(frame: NSRect(x: 0, y: 0, width: 360, height: 115))
        func line(_ value: String, _ y: CGFloat, _ height: CGFloat, _ font: NSFont, _ color: NSColor) -> NSTextField {
            let field = NSTextField(wrappingLabelWithString: value)
            field.frame = NSRect(x: 16, y: y, width: 328, height: height)
            field.font = font; field.textColor = color; field.toolTip = value
            field.maximumNumberOfLines = height > 24 ? 2 : 1
            field.lineBreakMode = .byTruncatingTail
            addSubview(field)
            return field
        }
        let heading = line("需要授权 · " + (card.target ?? card.title), 91, 20, .systemFont(ofSize: 13, weight: .semibold), .labelColor)
        heading.toolTip = [card.target, card.title].compactMap { $0 }.joined(separator: " · ")
        _ = line(card.detail, 54, 35, .systemFont(ofSize: 12), .secondaryLabelColor)
        hint.frame = NSRect(x: 16, y: 34, width: 328, height: 18)
        hint.font = .systemFont(ofSize: 11); hint.textColor = .secondaryLabelColor
        addSubview(hint)
        let width = (328 - CGFloat(card.options.count - 1) * 5) / CGFloat(card.options.count)
        for (index, option) in card.options.enumerated() {
            let button = ApprovalButton(frame: NSRect(x: 16 + CGFloat(index) * (width + 5), y: 6, width: width, height: 26))
            button.title = option.label; button.toolTip = option.id; button.bezelStyle = .rounded
            button.font = .systemFont(ofSize: 11, weight: .medium)
            button.bezelColor = option.role == "allow" ? .controlAccentColor : nil
            if option.role == "deny" { button.contentTintColor = .systemRed }
            button.choose = { choose(card.id, option.id) }
            addSubview(button)
        }
    }
    required init?(coder: NSCoder) { nil }
    func setHint(_ text: String) { hint.stringValue = text; hint.toolTip = text }
}
