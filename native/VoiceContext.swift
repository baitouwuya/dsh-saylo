import AppKit
import ApplicationServices
import ScreenCaptureKit
import Vision

// A fresh instance belongs to one hold. Release takes the most recent snapshot;
// it never waits on another process's AX server or a Vision request.
@MainActor final class VoiceContext {
    private var task: Task<Void, Never>?
    private var snapshot = WindowContext()
    var probedSelection: VoiceSelection?
    var value: WindowContext {
        var context = snapshot
        // A later AX/OCR snapshot must not turn a known prefix into a complete selection.
        if let probedSelection, !context.isSecureField, probedSelection.truncated || context.selection.isEmpty {
            context.selection = probedSelection
        }
        return context
    }

    init(screenContext: Bool, update: @escaping @MainActor () -> Void) {
        task = Task.detached(priority: .userInitiated) { [weak self] in
            guard var context = WindowContext.frontmost() else { return }
            await self?.store(context)
            guard !Task.isCancelled else { return }
            // Launch ScreenCaptureKit + Vision OCR in parallel with AX focus inspection
            // (discarding OCR immediately if AX reveals a password field).
            let shouldOcr = screenContext && !context.isDshFrontmost && context.windowId != nil && CGPreflightScreenCaptureAccess()
            let winId = context.windowId
            let winPid = context.pid
            async let ocrTask: [String] = shouldOcr && winId != nil ? recognizeWindow(winId!, pid: winPid) : []
            let canReadScreen = context.readFocus()
            guard !Task.isCancelled else { return }
            await self?.store(context, update: update)
            if context.windowTitle.isEmpty {
                context.readTitle()
                await self?.store(context)
            }
            guard canReadScreen, shouldOcr, !context.isSecureField, !Task.isCancelled else { return }
            let lines = await ocrTask
            guard !Task.isCancelled, !lines.isEmpty else { return }
            context.screenLines = lines
            await self?.store(context)
        }
    }

    private func store(_ context: WindowContext, update: (@MainActor () -> Void)? = nil) {
        guard !Task.isCancelled else { return }
        snapshot = context
        update?()
    }

    deinit { task?.cancel() }
}

struct VoiceSelection {
    private static let maxSelectionChars = 4_000
    let text: String
    let truncated: Bool

    init(_ rawSelection: String) {
        // Comparing indices avoids walking the remainder of a very large selection.
        let prefix = rawSelection.prefix(Self.maxSelectionChars)
        truncated = prefix.endIndex != rawSelection.endIndex
        text = String(prefix)
    }

    var isEmpty: Bool { !truncated && text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}

struct WindowContext {
    var appName = "", bundleId = "", windowTitle = ""
    var pid: pid_t = 0
    var windowId: CGWindowID?
    var isDshFrontmost = false
    var focusedRole = "", focusedSubrole = ""
    var isSecureField = false, isEditableText = false
    var selection = VoiceSelection("")
    var surroundingText = "", screenLines: [String] = []

    var message: [String: Any] {
        var result: [String: Any] = ["appName": appName, "bundleId": bundleId, "pid": pid,
            "windowTitle": windowTitle, "isDshFrontmost": isDshFrontmost,
            "focusedRole": focusedRole, "focusedSubrole": focusedSubrole,
            "isSecureField": isSecureField, "isEditableText": isEditableText,
            "selectedText": selection.text, "selectionTruncated": selection.truncated,
            "surroundingText": surroundingText, "screenLines": screenLines]
        result["windowId"] = windowId
        return result
    }

    static func frontmost() -> Self? {
        guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
        let name = app.localizedName ?? "", bundle = app.bundleIdentifier ?? "", pid = app.processIdentifier
        let dsh = pid == getppid() || bundle == "com.deepseek.dsh" || bundle == "com.deepseek.harness"
            || bundle.hasPrefix("com.deepseek.harness.") || name == "DeepSeek Harness"
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]]
        let window = windows?.first { $0[kCGWindowOwnerPID as String] as? pid_t == pid && $0[kCGWindowLayer as String] as? Int == 0 }
        return Self(appName: name, bundleId: bundle, windowTitle: window?[kCGWindowName as String] as? String ?? "",
                    pid: pid, windowId: window?[kCGWindowNumber as String] as? CGWindowID, isDshFrontmost: dsh)
    }

    mutating func readTitle() {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.15)
        if let window = attribute(app, kAXFocusedWindowAttribute), CFGetTypeID(window) == AXUIElementGetTypeID() {
            windowTitle = attribute(window as! AXUIElement, kAXTitleAttribute) as? String ?? ""
        }
    }

    mutating func readFocus() -> Bool {
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.12)
        // Enable Chromium/Electron accessibility tree on demand so selected text & caret bounds are exposed.
        AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)

        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.12)
        var value: CFTypeRef?
        var status = AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute as CFString, &value)
        if status != .success || value == nil {
            status = AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &value)
        }
        guard status == .success, let value else { return status == .noValue || status == .attributeUnsupported }
        guard CFGetTypeID(value) == AXUIElementGetTypeID() else { return false }
        let focus = value as! AXUIElement
        AXUIElementSetMessagingTimeout(focus, 0.12)
        var owner: pid_t = 0
        guard AXUIElementGetPid(focus, &owner) == .success, owner == pid,
              let role = attribute(focus, kAXRoleAttribute) as? String else { return false }
        focusedRole = role
        var subrole: CFTypeRef?
        let substatus = AXUIElementCopyAttributeValue(focus, kAXSubroleAttribute as CFString, &subrole)
        focusedSubrole = subrole as? String ?? ""
        isSecureField = role == "AXSecureTextField" || focusedSubrole == "AXSecureTextField"
        guard !isSecureField, [.success, .noValue, .attributeUnsupported].contains(substatus) else { return false }
        let range = attribute(focus, kAXSelectedTextRangeAttribute)
        var valueWritable = DarwinBoolean(false)
        var selWritable = DarwinBoolean(false)
        let valStatus = AXUIElementIsAttributeSettable(focus, kAXValueAttribute as CFString, &valueWritable)
        let selStatus = AXUIElementIsAttributeSettable(focus, kAXSelectedTextAttribute as CFString, &selWritable)
        let hasEditableAncestor = attribute(focus, "AXEditableAncestor") != nil
        let isWritable = (valStatus == .success && valueWritable.boolValue)
            || (selStatus == .success && selWritable.boolValue)
            || hasEditableAncestor
        if ["AXTextField", "AXComboBox", "AXSearchField", "AXSecureTextField"].contains(role) {
            isEditableText = true
        } else if role == "AXTextArea" {
            // Read-only rich text views (e.g. Mail body, Preview, chat replies) report AXTextArea
            // with non-settable AXValue/AXSelectedText; real inputs report settable attributes.
            isEditableText = isWritable || (valStatus == .attributeUnsupported && selStatus == .attributeUnsupported)
        } else if ["AXStaticText", "AXWebArea", "AXGroup", "AXScrollArea", "AXLink", "AXHeading"].contains(role) {
            isEditableText = isWritable
        } else {
            isEditableText = isWritable
        }
        if let selected = attribute(focus, kAXSelectedTextAttribute) as? String, !selected.isEmpty {
            selection = VoiceSelection(selected)
        }
        // Fallback 1: parameterized AXStringForRange when AXSelectedText is empty (common in WebKit/Electron).
        if selection.text.isEmpty, let range, CFGetTypeID(range) == AXValueGetTypeID() {
            var cfRange = CFRange(location: 0, length: 0)
            if AXValueGetValue(range as! AXValue, .cfRange, &cfRange), cfRange.length > 0 {
                var paramRef: CFTypeRef?
                if AXUIElementCopyParameterizedAttributeValue(
                    focus, kAXStringForRangeParameterizedAttribute as CFString, range, &paramRef
                ) == .success, let str = paramRef as? String, !str.isEmpty {
                    selection = VoiceSelection(str)
                }
            }
        }
        if let text = attribute(focus, kAXValueAttribute) as? NSString {
            var cursor = CFRange(location: text.length, length: 0)
            if let range, CFGetTypeID(range) == AXValueGetTypeID() {
                AXValueGetValue(range as! AXValue, .cfRange, &cursor)
            }
            // Fallback 2: slice AXValue using the selected CFRange if still empty.
            if selection.text.isEmpty, cursor.length > 0, cursor.location >= 0,
               cursor.length <= text.length - cursor.location {
                selection = VoiceSelection(text.substring(with: NSRange(location: cursor.location, length: cursor.length)))
            }
            let start = max(0, min(cursor.location - 200, text.length - 400))
            surroundingText = text.substring(with: NSRange(location: start, length: min(400, text.length)))
        }
        return true
    }
}

private func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    AXUIElementCopyAttributeValue(element, name as CFString, &value)
    return value
}

private func recognizeWindow(_ id: CGWindowID, pid: pid_t) async -> [String] {
    guard #available(macOS 14, *) else { return [] }
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        guard let window = content.windows.first(where: { $0.windowID == id && $0.owningApplication?.processID == pid }),
              !Task.isCancelled else { return [] }
        let config = SCStreamConfiguration()
        // Capture at up to 2x scale (capped at 2400px) so Retina CJK characters stay crisp for Vision OCR.
        let scale = min(2.0, 2400.0 / max(1.0, max(window.frame.width, window.frame.height)))
        config.width = max(1, Int(window.frame.width * scale))
        config.height = max(1, Int(window.frame.height * scale))
        let image = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: window),
                                                               configuration: config)
        guard !Task.isCancelled else { return [] }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["zh-Hans", "en-US"]
        request.usesLanguageCorrection = true
        try VNImageRequestHandler(cgImage: image).perform([request])
        // Prioritize the main/lower viewport (active chat/editor area) over left sidebars & top tabs.
        // Vision boundingBox has origin at bottom-left: smaller origin.y means lower in the window.
        let observations = (request.results ?? []).sorted { lhs, rhs in
            let lMain = lhs.boundingBox.origin.x >= 0.18
            let rMain = rhs.boundingBox.origin.x >= 0.18
            if lMain != rMain { return lMain }
            return lhs.boundingBox.origin.y < rhs.boundingBox.origin.y
        }
        var lines: [String] = []
        for observation in observations {
            guard let text = observation.topCandidates(1).first?.string else { continue }
            let line = String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
            if !line.isEmpty && !lines.contains(line) { lines.append(line) }
            if lines.count == 32 { break }
        }
        return lines
    } catch { return [] }
}
