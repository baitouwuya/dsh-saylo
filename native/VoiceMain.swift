import AppKit
import ApplicationServices
import Darwin
import IOKit.hidsystem

@main @MainActor final class VoiceMain: NSObject, NSApplicationDelegate {
    private enum DirectivePhase { case none, pending, recording, transcribing, active }

    private var keyTap: CFMachPort?
    private var hotkey = "off", secondary = "off", secondaryAction = "agent", inputMode = "dictation", triggerMode = "hold", secondaryTriggerMode = "hold"
    private var holdDirective = true
    private var cancelEmptyDirective = true
    private var historyHotkey = "double_f5"
    private var toggleLatched = false
    private var releasing = false
    private var swallowEscapeUp = false
    private var swallowDoubleTapUp = false
    private var readyCuePlayed = false
    private var readyCueTimer: Timer?
    private var lastStandaloneF5At: TimeInterval = 0
    private var lastStandaloneCustomHistAt: TimeInterval = 0
    private var customPrimary: CustomMacKey?
    private var customSecondary: CustomMacKey?
    private var customHistory: CustomMacKey?

    private struct CustomMacKey {
        let spec: String
        let keyCode: Int64
        let mods: NSEvent.ModifierFlags
        let isModifierOnly: Bool
        let deviceMask: UInt
        let isDoubleTap: Bool

        static let codeMap: [String: Int64] = [
            "KeyA": 0, "KeyS": 1, "KeyD": 2, "KeyF": 3, "KeyH": 4, "KeyG": 5, "KeyZ": 6, "KeyX": 7, "KeyC": 8, "KeyV": 9,
            "KeyB": 11, "KeyQ": 12, "KeyW": 13, "KeyE": 14, "KeyR": 15, "KeyY": 16, "KeyT": 17,
            "Digit1": 18, "Digit2": 19, "Digit3": 20, "Digit4": 21, "Digit6": 22, "Digit5": 23, "Equal": 24,
            "Digit9": 25, "Digit7": 26, "Minus": 27, "Digit8": 28, "Digit0": 29, "BracketRight": 30,
            "KeyO": 31, "KeyU": 32, "BracketLeft": 33, "KeyI": 34, "KeyP": 35, "KeyL": 37, "KeyJ": 38,
            "Quote": 39, "KeyK": 40, "Semicolon": 41, "Backslash": 42, "Comma": 43, "Slash": 44, "KeyN": 45,
            "KeyM": 46, "Period": 47, "Tab": 48, "Space": 49, "Backquote": 50, "CapsLock": 57,
            "F1": 122, "F2": 120, "F3": 99, "F4": 118, "F5": 96, "F6": 97, "F7": 98, "F8": 100, "F9": 101,
            "F10": 109, "F11": 103, "F12": 111, "F13": 105, "F14": 107, "F15": 113, "F16": 106, "F17": 64,
            "F18": 79, "F19": 80, "F20": 90,
            "PrintScreen": 105, "ScrollLock": 107, "Pause": 113, // F13, F14, F15
            "Insert": 114, "Home": 115, "PageUp": 116, "Delete": 117, "End": 119, "PageDown": 121,
            "MetaRight": 54, "MetaLeft": 55, "ShiftLeft": 56, "AltLeft": 58, "ControlLeft": 59,
            "ShiftRight": 60, "AltRight": 61, "ControlRight": 62,
        ]
        static let modInfo: [String: (NSEvent.ModifierFlags, UInt)] = [
            "ControlLeft": (.control, UInt(NX_DEVICELCTLKEYMASK)),
            "ControlRight": (.control, UInt(NX_DEVICERCTLKEYMASK)),
            "AltLeft": (.option, UInt(NX_DEVICELALTKEYMASK)),
            "AltRight": (.option, UInt(NX_DEVICERALTKEYMASK)),
            "ShiftLeft": (.shift, UInt(NX_DEVICELSHIFTKEYMASK)),
            "ShiftRight": (.shift, UInt(NX_DEVICERSHIFTKEYMASK)),
            "MetaLeft": (.command, UInt(NX_DEVICELCMDKEYMASK)),
            "MetaRight": (.command, UInt(NX_DEVICERCMDKEYMASK)),
        ]

        static func parse(_ value: String) -> CustomMacKey? {
            if value == "right_control" { return parse("custom:ControlRight") }
            if value == "double_right_control" { return parse("double:custom:ControlRight") }
            let isDouble: Bool
            let raw: String
            if value.hasPrefix("double:custom:") {
                isDouble = true
                raw = String(value.dropFirst(14))
            } else if value.hasPrefix("custom:") {
                isDouble = false
                raw = String(value.dropFirst(7))
            } else {
                return nil
            }
            let parts = raw.split(separator: "+").map(String.init)
            guard let base = parts.last, let code = codeMap[base] else { return nil }
            if parts.count == 1 {
                if let info = modInfo[base] {
                    return CustomMacKey(spec: value, keyCode: code, mods: info.0, isModifierOnly: true, deviceMask: info.1, isDoubleTap: isDouble)
                }
                return CustomMacKey(spec: value, keyCode: code, mods: [], isModifierOnly: false, deviceMask: 0, isDoubleTap: isDouble)
            }
            var mods: NSEvent.ModifierFlags = []
            for p in parts.dropLast() {
                switch p {
                case "Ctrl": mods.insert(.control)
                case "Alt": mods.insert(.option)
                case "Shift": mods.insert(.shift)
                case "Super": mods.insert(.command)
                default: return nil
                }
            }
            return CustomMacKey(spec: value, keyCode: code, mods: mods, isModifierOnly: false, deviceMask: 0, isDoubleTap: isDouble)
        }

        func sameSingleKey(as other: CustomMacKey) -> Bool {
            !isDoubleTap && other.isDoubleTap && keyCode == other.keyCode && mods == other.mods && isModifierOnly == other.isModifierOnly
        }
    }
    private var directivePhase: DirectivePhase = .none
    private var directiveTimer: Timer?
    private var directiveText = ""
    private var lastAutoFinishAt: TimeInterval = 0
    private var pressedAt: TimeInterval = 0
    private var screenContext = true
    private var intent = "auto"
    private var context: VoiceContext?
    private let paste = VoicePaste()
    private let sound = VoiceSound()
    private var historyEntries: [VoiceHistoryEntry] = []
    private var historyTargetPid: pid_t?
    private lazy var historyPanel = VoiceHistoryPanel { [weak self] entry in
        self?.pasteHistoryEntry(entry)
    }
    private var noKeys: Bool { hotkey == "off" && secondary == "off" && historyHotkey == "off" }
    private var enabled = false
    private let capture = VoiceCapture()
    private var warmMode = "smart"
    private var cooldown: Task<Void, Never>?
    private var inCooldown = false
    private var source: String? {
        didSet {
            // With PTT disabled, only active work needs an Escape monitor.
            if noKeys { monitor() }
        }
    }
    private var state = "idle", transcript = "", problem = "", livePartial = ""
    private var dictationFlow = false
    private var approval: VoiceApproval?
    private var voiceApproval = true
    private var feedback: String?
    private var feedbackTimer: Timer?
    private var hideTimer: Timer?
    private var healthTimer: Timer?
    private var wakeObservers: [NSObjectProtocol] = []
    private var unlockObserver: NSObjectProtocol?
    private var activeStateSince: TimeInterval = 0
    private var wasActive = false
    private var activeCardCaptureId: String?
    private var dismissedCardCaptureId: String?
    private lazy var panel = VoicePanel(press: { [weak self] in self?.begin("button") },
        release: { [weak self] in self?.release("button") }, cancel: { [weak self] in self?.stop() },
        focus: { [weak self] in self?.send(["type": "focus_session"]) },
        resultDismissed: { [weak self] in
            guard let self, let activeCardCaptureId else { return }
            dismissedCardCaptureId = activeCardCaptureId
        })

    static func main() {
        signal(SIGPIPE, SIG_IGN) // A closed host pipe must still run applicationWillTerminate.
        let app = NSApplication.shared, delegate = VoiceMain()
        app.setActivationPolicy(.accessory)
        app.delegate = delegate
        // Start IPC on the first main-loop turn, independently of GUI launch notifications.
        DispatchQueue.main.async { delegate.start() }
        withExtendedLifetime(delegate) { app.run() }
    }

    private func start() {
        capture.onReady = { [weak self] in
            guard let self else { return }
            if self.source != nil && !self.releasing && !self.readyCuePlayed {
                self.readyCuePlayed = true
                self.sound.play(.ready)
            }
            self.render()
        }
        capture.onError = { [weak self] code, message in self?.fail(code, message) }
        capture.onLevel = { [weak self] value in self?.panel.meter(value) }
        capture.onChunk = { [weak self] chunk in
            guard let self, self.source != nil, self.approval == nil else { return }
            var event: [String: Any] = ["type": "ptt_chunk", "holdId": self.capture.holdID.uuidString,
                                        "pcmBase64": chunk.base64EncodedString(), "sampleRate": 16000]
            if let ctx = self.context?.value.message { event["context"] = ctx }
            self.send(event)
        }
        capture.onLimit = { [weak self] in
            guard let self, let active = self.source else { return }
            self.lastAutoFinishAt = ProcessInfo.processInfo.systemUptime
            self.release(active)
        }
        installLifecycleGuards()
        send(["type": "ready", "pid": ProcessInfo.processInfo.processIdentifier,
              "accessibility": AXIsProcessTrusted(), "micStatus": VoiceCapture.micStatus])
        DispatchQueue.global().async {
            while let line = readLine() {
                DispatchQueue.main.async { self.receive(line) }
            }
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        healthTimer?.invalidate()
        healthTimer = nil
        for obs in wakeObservers { NSWorkspace.shared.notificationCenter.removeObserver(obs) }
        wakeObservers.removeAll()
        if let unlockObserver {
            DistributedNotificationCenter.default().removeObserver(unlockObserver)
            self.unlockObserver = nil
        }
        unmonitor()
        cooldown?.cancel()
        paste.restore()
        capture.shutdown()
    }

    private func installLifecycleGuards() {
        let ws = NSWorkspace.shared.notificationCenter
        let names: [Notification.Name] = [
            NSWorkspace.didWakeNotification,
            NSWorkspace.screensDidWakeNotification,
            NSWorkspace.sessionDidBecomeActiveNotification,
        ]
        wakeObservers = names.map { name in
            ws.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.recoverAfterWake() }
            }
        }
        unlockObserver = DistributedNotificationCenter.default().addObserver(
            forName: Notification.Name("com.apple.screenIsUnlocked"),
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.recoverAfterWake() }
        }
        let timer = Timer(timeInterval: 30, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.runHealthCheck() }
        }
        timer.tolerance = 5
        healthTimer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func recoverAfterWake() {
        swallowEscapeUp = false
        swallowDoubleTapUp = false
        capture.handleSystemWake()
        if source == nil && !releasing && ["listening", "dictating", "transcribing", "polishing"].contains(state) {
            state = "idle"
            activeStateSince = 0
            dictationFlow = false
            livePartial = ""
            render(immediateHide: true)
        }
        if enabled { monitor() }
        refreshWarmth()
    }

    private func runHealthCheck() {
        let now = ProcessInfo.processInfo.systemUptime
        if source == nil && !releasing && ["listening", "dictating", "transcribing", "polishing"].contains(state),
           activeStateSince > 0, now - activeStateSince >= 90 {
            state = "idle"
            activeStateSince = 0
            dictationFlow = false
            livePartial = ""
            render(immediateHide: true)
        }
        guard enabled, !noKeys || source == "button" || isActive(state) else { return }
        if let tap = keyTap {
            if !CFMachPortIsValid(tap) {
                monitor()
            } else if !CGEvent.tapIsEnabled(tap: tap) {
                CGEvent.tapEnable(tap: tap, enable: true)
                if !CGEvent.tapIsEnabled(tap: tap) { monitor() }
            }
        } else {
            monitor()
        }
    }

    // All senders are MainActor-isolated; never yield between parts of a frame.
    private func send(_ message: [String: Any]) {
        do {
            var bytes = try JSONSerialization.data(withJSONObject: message)
            bytes.append(10)
            bytes.withUnsafeBytes { raw in
                var offset = 0
                while offset < raw.count {
                    let written = Darwin.write(STDOUT_FILENO, raw.baseAddress! + offset, raw.count - offset)
                    if written < 0 && errno == EINTR { continue }
                    guard written > 0 else { return NSApp.terminate(nil) }
                    offset += written
                }
            }
        } catch { NSApp.terminate(nil) }
    }

    private func receive(_ line: String) {
        guard let msg = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else {
            return send(["type": "error", "code": "protocol_error", "message": "Expected JSON object"])
        }
        switch msg["type"] as? String {
        case "settings":
            enabled = msg["enabled"] as? Bool == true && msg["floatingWidget"] as? Bool == true
            let mode = msg["micWarmMode"] as? String ?? "smart"
            guard ["always", "smart", "off"].contains(mode) else {
                return send(["type": "error", "code": "protocol_error", "message": "Invalid micWarmMode"])
            }
            warmMode = mode
            voiceApproval = msg["voiceApproval"] as? Bool ?? true
            if approval != nil && !voiceApproval { cancel("settings") }
            let next = enabled ? msg["pttHotkey"] as? String ?? "off" : "off"
            let second = enabled ? msg["secondaryHotkey"] as? String ?? "off" : "off"
            let trig = msg["triggerMode"] as? String ?? "hold"
            guard ["hold", "toggle", "hybrid"].contains(trig) else {
                return send(["type": "error", "code": "protocol_error", "message": "Invalid triggerMode"])
            }
            triggerMode = trig
            let secTrig = msg["secondaryTriggerMode"] as? String ?? "hold"
            guard ["hold", "toggle", "hybrid"].contains(secTrig) else {
                return send(["type": "error", "code": "protocol_error", "message": "Invalid secondaryTriggerMode"])
            }
            secondaryTriggerMode = secTrig
            secondaryAction = msg["secondaryAction"] as? String ?? "agent"
            inputMode = msg["inputMode"] as? String ?? "dictation"
            screenContext = msg["screenContext"] as? Bool == true
            sound.enabled = msg["soundCues"] as? Bool ?? true
            holdDirective = msg["holdDirective"] as? Bool ?? true
            cancelEmptyDirective = msg["cancelEmptyDirective"] as? Bool ?? true
            let nextHistoryKey = enabled ? msg["historyHotkey"] as? String ?? "double_f5" : "off"
            let aec = msg["hardwareAec"] as? Bool ?? true
            capture.setHardwareAec(aec)
            if next != hotkey || second != secondary || nextHistoryKey != historyHotkey || !enabled {
                cancel("settings")
                historyPanel.dismiss()
                hotkey = next
                secondary = second
                historyHotkey = nextHistoryKey
                customPrimary = CustomMacKey.parse(hotkey)
                customSecondary = CustomMacKey.parse(secondary)
                customHistory = CustomMacKey.parse(historyHotkey)
                monitor()
            }
            refreshWarmth()
            render(immediateHide: true)
            send(["type": "settings_applied", "micWarmMode": warmMode, "pttHotkey": hotkey, "triggerMode": triggerMode,
                  "secondaryHotkey": secondary, "secondaryTriggerMode": secondaryTriggerMode, "secondaryAction": secondaryAction,
                  "inputMode": inputMode, "screenContext": screenContext, "soundCues": sound.enabled, "hardwareAec": aec,
                  "holdDirective": holdDirective, "cancelEmptyDirective": cancelEmptyDirective, "historyHotkey": historyHotkey])
        case "history_items":
            if let raw = msg["items"] as? [[String: Any]] {
                let fmt = DateFormatter()
                fmt.dateFormat = "HH:mm"
                historyEntries = raw.compactMap { item in
                    guard let text = item["text"] as? String, !text.isEmpty else { return nil }
                    let id = item["id"] as? String ?? UUID().uuidString
                    let appName = item["appName"] as? String ?? ""
                    let ts = (item["createdAt"] as? Double).map { fmt.string(from: Date(timeIntervalSince1970: $0 / 1000.0)) } ?? ""
                    return VoiceHistoryEntry(id: id, text: text, appName: appName, timeLabel: ts)
                }
            }
        case "directive_ready":
            guard source != nil || isActive(state) else { return }
            if msg["cancelled"] as? Bool == true {
                sound.play(.cancel)
                cancel("empty_directive", notify: false)
                return
            }
            let text = (msg["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            directiveText = text
            directivePhase = text.isEmpty ? .none : .active
            render()
        case "island_result": receiveIslandResult(msg)
        case "paste_text":
            guard let id = msg["id"] as? String, let text = msg["text"] as? String, !text.isEmpty else {
                return send(["type": "error", "code": "protocol_error", "message": "Invalid paste command"])
            }
            paste.paste(text, targetPid: msg["targetPid"] as? pid_t) { [weak self] outcome in
                var reply: [String: Any] = ["type": "paste_result", "id": id]
                switch outcome {
                case .pasted:
                    reply["ok"] = true
                    reply["mode"] = "pasted"
                case .copied:
                    reply["ok"] = true
                    reply["mode"] = "clipboard"
                case .failed(let error):
                    reply["ok"] = false
                    reply["error"] = error
                }
                self?.send(reply)
            }
        case "approval":
            let next: VoiceApproval?
            if msg["approval"] is NSNull { next = nil }
            else if let obj = msg["approval"] as? [String: Any],
                    let data = try? JSONSerialization.data(withJSONObject: obj),
                    let card = try? JSONDecoder().decode(VoiceApproval.self, from: data), !card.options.isEmpty {
                next = card
            } else { return send(["type": "error", "code": "protocol_error", "message": "Invalid approval"]) }
            if approval != next { feedbackTimer?.invalidate(); feedback = nil }
            approval = next
            render()
        case "approval_feedback":
            if let id = msg["requestId"] as? String, id != approval?.id { return }
            if msg["requestId"] == nil && approval != nil { return }
            feedback = msg["message"] as? String
            feedbackTimer?.invalidate()
            feedbackTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: false) { [weak self] _ in
                MainActor.assumeIsolated { self?.feedback = nil; self?.render(immediateHide: true) }
            }
            render()
        case "auto_release":
            // Escape and another key-down can cross an in-flight IPC command.
            if let active = source, approval == nil, msg["holdId"] as? String == capture.holdID.uuidString {
                lastAutoFinishAt = ProcessInfo.processInfo.systemUptime
                release(active)
            }
        case "partial_transcript":
            guard source != nil else { return }
            livePartial = (msg["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            render()
        case "status":
            let prevState = state
            let prevTranscript = transcript
            state = msg["state"] as? String ?? "idle"
            if ["listening", "dictating", "transcribing", "polishing"].contains(state) {
                activeStateSince = ProcessInfo.processInfo.systemUptime
            } else {
                activeStateSince = 0
            }
            problem = msg["error"] as? String ?? ""
            transcript = msg["lastTranscript"] as? String ?? ""
            if source == nil && !["transcribing", "polishing"].contains(state) {
                livePartial = ""
                directivePhase = .none
                directiveText = ""
            }
            // Do not let an idle status immediately collapse an open Dynamic Island Result Card.
            if panel.isShowingResultCard && source == nil && state == "idle" && problem.isEmpty { return }
            if ["executing", "steering", "listening"].contains(state) { dictationFlow = false }
            else if ["dictating", "polishing", "pasted", "copied"].contains(state) || (state == "error" && approval == nil && intent == "dictation") { dictationFlow = true }
            if ["pasted", "copied"].contains(state) && !["pasted", "copied"].contains(prevState) {
                sound.play(.done)
            }
            if isActive(prevState) && !isActive(state) { startCooldown() }
            refreshWarmth()
            if noKeys && isActive(prevState) != isActive(state) { monitor() }
            let lastFiltered = msg["lastFiltered"] as? String ?? ""
            let silentFinish = prevState == "transcribing" && state == "idle" && problem.isEmpty && transcript == prevTranscript
            if silentFinish && lastFiltered == "non_owner" {
                let scoreText = (msg["lastSpeakerScore"] as? Double).map { String(format: " (%.2f)", $0) } ?? ""
                problem = "声纹未匹配\(scoreText) · 可在声纹页调低阈值"
                state = "error"
                dictationFlow = true
                render()
            } else {
                render(immediateHide: silentFinish || prevState == "pasted" || prevState == "copied")
            }
        case "stop": cancel("host", notify: false)
        case "hide": cancel("hidden"); hideTimer?.invalidate(); hideTimer = nil; wasActive = false; if NSScreen.main != nil { panel.show(false) }
        case "show": if enabled, NSScreen.main != nil { hideTimer?.invalidate(); hideTimer = nil; panel.show(true) }
        case "quit": NSApp.terminate(nil)
        default: send(["type": "error", "code": "protocol_error", "message": "Unknown command"])
        }
    }

    private func receiveIslandResult(_ msg: [String: Any]) {
        guard source == nil, NSScreen.main != nil else { return }
        let captureId = msg["captureId"] as? String
        let status = msg["status"] as? String ?? (msg["streaming"] as? Bool == true ? "streaming" : "final")
        let streaming = status == "streaming"
        let dismissed = captureId != nil && captureId == dismissedCardCaptureId
        // A dismissed stream still needs its terminal state, but never another frame.
        if dismissed && (streaming || captureId != activeCardCaptureId) { return }
        if !streaming, let activeCardCaptureId, let captureId,
           activeCardCaptureId != captureId, panel.isShowingResultCard { return }
        let text = (msg["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if streaming && text.isEmpty { return }
        hideTimer?.invalidate()
        hideTimer = nil
        wasActive = false
        if !streaming {
            state = "idle"
            dictationFlow = false
            directivePhase = .none
            directiveText = ""
            if dismissed || status == "cancelled" || status == "error" || text.isEmpty {
                panel.dismissResultCard()
                if let captureId { dismissedCardCaptureId = captureId }
                activeCardCaptureId = nil
                if status == "error" && !dismissed {
                    state = "error"
                    problem = text.isEmpty ? "划词处理失败 · Processing failed" : text
                    dictationFlow = true
                }
                return render(immediateHide: true)
            }
            sound.play(.done)
        }
        let title = (msg["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        activeCardCaptureId = captureId
        panel.showResultCard(title: title.isEmpty ? "声落处理结果" : title, text: text, streaming: streaming)
    }

    private func isActive(_ s: String) -> Bool {
        ["preparing", "directive", "listening", "dictating", "transcribing", "polishing", "executing", "steering"].contains(s)
    }

    private func render(immediateHide: Bool = false) {
        guard NSScreen.main != nil else { return }
        let key = ["right_option": "右 ⌥", "right_control": "右 ⌃", "option+space": "⌥ Space", "f5": "F5"][hotkey]
            ?? (hotkey.hasPrefix("custom:") ? String(hotkey.dropFirst(7)).replacingOccurrences(of: "Key", with: "") : "光球")
        let approvalKey = ["right_option": "右 ⌥", "right_control": "右 ⌃", "option+space": "⌥ Space", "f5": "F5"][secondary != "off" ? secondary : hotkey] ?? key
        let activeHint: String
        if source != nil && !livePartial.isEmpty {
            activeHint = livePartial
        } else if source != nil && toggleLatched {
            activeHint = "再按 \(key) 结束并输入 · Esc 取消"
        } else if !problem.isEmpty {
            activeHint = problem
        } else if transcript.isEmpty {
            activeHint = triggerMode == "toggle" ? "点按 \(key) 开始输入" : "按住 \(key) 说话"
        } else {
            activeHint = transcript
        }
        let hint = activeHint
        let live = context?.value
        let dictationHasSelection = live?.selection.isEmpty == false
        let dictating = source != nil && approval == nil && context != nil && (intent == "dictation" || (intent == "auto" && live?.isDshFrontmost == false &&
            (live?.isEditableText == true || dictationHasSelection)))
        if source != nil {
            dictationFlow = dictating
        } else if approval != nil || ["executing", "steering", "listening"].contains(state) {
            dictationFlow = false
        } else if ["polishing", "pasted", "copied"].contains(state) {
            dictationFlow = true
        }
        let preparing = source != nil && !releasing && !capture.isReady
        let effective = source == nil ? state
            : releasing ? "transcribing"
            : directivePhase == .recording ? "directive"
            : preparing ? "preparing"
            : dictating ? "dictating" : "listening"
        let useDictationBar = approval == nil && feedback == nil && (dictationFlow || ["directive", "dictating", "polishing", "pasted", "copied"].contains(effective))
        let dirBadge = directivePhase == .transcribing ? "识别指令…"
            : (!directiveText.isEmpty ? directiveText : "")
        let barContent: (String, Bool)
        switch effective {
        case "preparing":
            barContent = (dictationHasSelection ? "选中改写 · 启动中…" : "启动中…", true)
        case "directive":
            barContent = (dictationHasSelection
                ? (live?.isEditableText != true ? "✦ 划词处理 · 说出要求，松开显示结果…" : "✦ 选中改写 · 说出要求，松开立即改写…")
                : "✦ 风格指令 · 说出要求，松开开始正文…", false)
        case "dictating":
            barContent = !livePartial.isEmpty ? (livePartial, false)
                : (!dirBadge.isEmpty ? ("请说正文…", true)
                   : (dictationHasSelection ? "选中改写 · 请说话…" : "请说话…", true))
        case "transcribing":
            barContent = !livePartial.isEmpty ? (livePartial, false) : ("识别中…", true)
        case "polishing":
            barContent = !livePartial.isEmpty ? (livePartial, false) : ("润色中…", true)
        case "pasted":
            barContent = !transcript.isEmpty ? (transcript, false) : ("已上屏", false)
        case "copied":
            barContent = !transcript.isEmpty ? ("已复制 · ⌘V  \(transcript)", false) : ("已复制到剪贴板 · ⌘V 粘贴", false)
        case "error":
            barContent = (!problem.isEmpty ? problem : "语音输入出错", false)
        default:
            let fallback = !transcript.isEmpty ? transcript : (!livePartial.isEmpty ? livePartial : "聆听中…")
            barContent = (fallback, true)
        }
        hideTimer?.invalidate()
        hideTimer = nil
        let shouldShow = enabled && (approval != nil || feedback != nil || isActive(effective)
            || effective == "pasted" || effective == "copied" || effective == "error"
            || (!immediateHide && wasActive))
        guard shouldShow else {
            wasActive = false
            dictationFlow = false
            panel.show(false)
            return
        }
        panel.approval(approval, hint: feedback ?? (voiceApproval ? "点击按钮，或按住 " + approvalKey + " 说「允许 / 拒绝」" : "请选择授权范围")) { [weak self] id, option in
            guard self?.approval?.id == id else { return }
            self?.send(["type": "approval_action", "requestId": id, "optionId": option])
        }
        panel.update(state: effective, hint: approval == nil ? feedback ?? hint : hint,
                     dictationBar: useDictationBar, barText: barContent.0, barMuted: barContent.1, barBadge: dirBadge)
        if approval != nil || feedback != nil || isActive(effective) {
            wasActive = true
            panel.show(true)
            return
        }
        if effective == "pasted" || effective == "copied" {
            // The coordinator clears this transient state after 1.2s (pasted) or 2.4s (copied).
            wasActive = false
            panel.show(true)
            return
        }
        if effective == "error" {
            wasActive = false
            panel.show(true)
            hideTimer = Timer.scheduledTimer(withTimeInterval: 3.5, repeats: false) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, !self.isActive(self.source == nil ? self.state : "listening") else { return }
                    self.dictationFlow = false
                    self.panel.show(false)
                }
            }
            return
        }
        wasActive = false
        hideTimer = Timer.scheduledTimer(withTimeInterval: 1.2, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, !self.isActive(self.source == nil ? self.state : "listening") else { return }
                self.dictationFlow = false
                self.panel.show(false)
            }
        }
    }

    private func refreshWarmth() {
        capture.warm(enabled && (warmMode == "always" || (warmMode == "smart" && (source != nil || isActive(state) || inCooldown))))
    }

    private func startCooldown() {
        cooldown?.cancel()
        inCooldown = true
        cooldown = Task {
            do { try await Task.sleep(for: .seconds(180)) } catch { return }
            inCooldown = false
            refreshWarmth()
        }
    }

    private func begin(_ from: String, latched: Bool = false) {
        guard enabled, NSScreen.main != nil, source == nil, !releasing, !["listening", "dictating", "transcribing", "polishing"].contains(state) else { return }
        if approval != nil && !voiceApproval { return }
        source = from
        toggleLatched = latched
        readyCuePlayed = false
        readyCueTimer?.invalidate()
        readyCueTimer = nil
        directiveTimer?.invalidate()
        directiveTimer = nil
        directivePhase = latched && holdDirective && from == hotkey && approval == nil ? .pending : .none
        directiveText = ""
        historyPanel.dismiss()
        panel.dismissResultCard()
        activeCardCaptureId = nil
        livePartial = ""
        intent = from == secondary ? secondaryAction : inputMode == "smart" ? "auto" : inputMode
        dictationFlow = approval == nil && intent == "dictation"
        if approval == nil {
            context = VoiceContext(screenContext: screenContext) { [weak self] in self?.render() }
        }
        problem = ""
        // Render the floating capsule immediately before IPC/CoreAudio work so wake-up feels instant.
        render()
        if capture.isReady {
            let sharesCustomDouble = customPrimary != nil && customHistory != nil && customPrimary!.sameSingleKey(as: customHistory!) && from == hotkey
            if sharesCustomDouble || (historyHotkey == "double_f5" && from == "f5") || (historyHotkey == "double_right_option" && from == "right_option") {
                // Defer ready earcon slightly so a rapid double-tap F5 opens History silently with zero beep.
                readyCueTimer = Timer.scheduledTimer(withTimeInterval: 0.24, repeats: false) { [weak self] _ in
                    MainActor.assumeIsolated {
                        guard let self, self.source == from, !self.releasing, !self.readyCuePlayed, self.directivePhase != .recording else { return }
                        self.readyCuePlayed = true
                        self.sound.play(.ready)
                    }
                }
            } else {
                readyCuePlayed = true
                sound.play(.ready)
            }
        }
        var event = ["type": "ptt_start", "source": from, "intent": intent, "holdId": capture.holdID.uuidString]
        event["requestId"] = approval?.id
        send(event)
        capture.begin(preRoll: approval == nil, deferChunks: directivePhase == .pending || approval != nil)
        if source != nil { refreshWarmth() }
    }

    private func release(_ from: String) {
        guard source == from, !releasing, directivePhase != .pending else { return }
        directiveTimer?.invalidate()
        directiveTimer = nil
        // A forced stop (e.g. the recording limit) cannot submit a directive as body PCM.
        let selectionDirect = directivePhase == .recording && context?.value.selection.isEmpty == false
        if directivePhase == .recording {
            directivePhase = .none
            if !selectionDirect { return finishDirective() }
        }
        let holdId = capture.holdID.uuidString
        let wasToggle = toggleLatched && !selectionDirect
        releasing = true
        toggleLatched = false
        readyCueTimer?.invalidate()
        readyCueTimer = nil
        startCooldown()
        // Switch immediately to transcribing UI so the user gets 0ms confirmation that F5 stopped capture.
        render()
        // Toggle mode (tap-to-stop) only needs a crisp 45ms tail since the user already finished speaking
        // before pressing F5; hold-to-talk keeps a 145ms tail to protect trailing consonants on lift.
        capture.release(tailMs: wasToggle ? 45 : 145) { [weak self] result in
            guard let self else { return }
            releasing = false
            source = nil
            let snapshot = context?.value.message
            context = nil
            let silentDirect = selectionDirect && cancelEmptyDirective && (result == nil || !Self.hasSpeechEnergy(result!.full))
            if let result, !silentDirect {
                state = "transcribing"
                activeStateSince = ProcessInfo.processInfo.systemUptime
                var event: [String: Any] = ["type": "ptt_audio", "holdId": holdId, "pcmBase64": result.full.base64EncodedString(),
                                            "durationMs": result.full.count / 32, "sampleRate": 16000]
                if !result.tail.isEmpty { event["tailPcmBase64"] = result.tail.base64EncodedString() }
                if selectionDirect { event["selectionDirect"] = true }
                event["context"] = snapshot
                send(event)
            } else {
                if silentDirect { sound.play(.cancel) }
                livePartial = ""
                directivePhase = .none
                directiveText = ""
                dictationFlow = false
                state = "idle"
                send(["type": "ptt_cancel", "holdId": holdId, "reason": silentDirect ? "empty_directive" : "too_short"])
            }
            refreshWarmth()
            render(immediateHide: result == nil || silentDirect)
        }
    }

    private func cancel(_ reason: String, notify: Bool = true) {
        guard source != nil else { return }
        releasing = false
        toggleLatched = false
        readyCuePlayed = false
        readyCueTimer?.invalidate()
        readyCueTimer = nil
        directiveTimer?.invalidate()
        directiveTimer = nil
        directivePhase = .none
        directiveText = ""
        livePartial = ""
        dictationFlow = false
        let holdId = capture.holdID.uuidString
        capture.cancel()
        context = nil
        source = nil
        state = "idle"
        startCooldown()
        if notify { send(["type": "ptt_cancel", "holdId": holdId, "reason": reason]) }
        render(immediateHide: true)
    }

    private func fail(_ code: String, _ detail: String) {
        let wasDictation = dictationFlow || intent == "dictation"
        cancel(code, notify: false)
        dictationFlow = wasDictation && approval == nil
        state = "error"
        problem = detail
        render()
        send(["type": "error", "code": code, "message": detail])
    }

    private func stop() {
        let active = source != nil || isActive(state)
        if active { sound.play(.cancel) }
        if source != nil {
            cancel("stop", notify: false)
        } else {
            releasing = false
            toggleLatched = false
            readyCuePlayed = false
            readyCueTimer?.invalidate()
            readyCueTimer = nil
            directiveTimer?.invalidate()
            directiveTimer = nil
            directivePhase = .none
            directiveText = ""
            livePartial = ""
            dictationFlow = false
            state = "idle"
            render(immediateHide: true)
        }
        send(["type": "stop"])
    }

    private func unmonitor() {
        if let keyTap { CFMachPortInvalidate(keyTap) }
        keyTap = nil
    }

    private func monitor() {
        unmonitor()
        guard enabled, !noKeys || source == "button" || isActive(state) else { return }
        // A passive NSEvent monitor lets Option-Space replace the selection with
        // a non-breaking space before AX can read it. Consume configured chords
        // when Accessibility allows, retaining listen-only PTT for Input Monitoring.
        let trusted = AXIsProcessTrusted()
        guard trusted || CGPreflightListenEventAccess() else { return }
        let mask: CGEventMask = (1 << CGEventType.flagsChanged.rawValue) | (1 << CGEventType.keyDown.rawValue)
            | (1 << CGEventType.keyUp.rawValue)
        keyTap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
            options: trusted ? .defaultTap : .listenOnly, eventsOfInterest: mask, callback: { _, type, event, data in
                let owner = Unmanaged<VoiceMain>.fromOpaque(data!).takeUnretainedValue()
                return MainActor.assumeIsolated {
                    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                        if let tap = owner.keyTap { CGEvent.tapEnable(tap: tap, enable: true) }
                    } else if event.getIntegerValueField(.eventSourceUnixProcessID) == 0,
                              let key = NSEvent(cgEvent: event), owner.key(key) { return nil }
                    return Unmanaged.passUnretained(event)
                }
            }, userInfo: Unmanaged.passUnretained(self).toOpaque())
        if let keyTap {
            CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, keyTap, 0), .commonModes)
        }
    }

    private func isF5Code(_ code: UInt16) -> Bool {
        // 96 = standard kVK_F5; 176 (0xB0) = Apple Silicon MacBook physical Dictation (mic) key on F5.
        code == 96 || code == 176
    }

    private func modeFor(_ key: String) -> String {
        key == hotkey ? triggerMode : secondaryTriggerMode
    }

    private func pasteHistoryEntry(_ entry: VoiceHistoryEntry) {
        let target = historyTargetPid
        historyTargetPid = nil
        paste.paste(entry.text, targetPid: target) { [weak self] outcome in
            guard let self else { return }
            switch outcome {
            case .pasted:
                self.sound.play(.done)
                self.transcript = entry.text
                self.dictationFlow = true
                self.state = "pasted"
                self.render()
                self.hideTimer?.invalidate()
                self.hideTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: false) { [weak self] _ in
                    MainActor.assumeIsolated {
                        guard let self, self.source == nil, self.state == "pasted" else { return }
                        self.state = "idle"
                        self.render(immediateHide: true)
                    }
                }
            case .copied:
                self.sound.play(.done)
                self.transcript = entry.text
                self.dictationFlow = true
                self.state = "copied"
                self.render()
                self.hideTimer?.invalidate()
                self.hideTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: false) { [weak self] _ in
                    MainActor.assumeIsolated {
                        guard let self, self.source == nil, self.state == "copied" else { return }
                        self.state = "idle"
                        self.render(immediateHide: true)
                    }
                }
            case .failed(let err):
                self.dictationFlow = true
                self.problem = err
                self.state = "error"
                self.render()
            }
        }
    }

    private func toggleHistoryPanel() {
        if historyPanel.isVisible {
            historyPanel.dismiss()
            return
        }
        guard enabled, source == nil, !isActive(state), approval == nil else { return }
        historyTargetPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
        historyPanel.present(items: historyEntries)
    }

    private func handleTriggerDown(_ key: String) {
        if source == key {
            let now = ProcessInfo.processInfo.systemUptime
            let sharesCustomDouble = customPrimary != nil && customHistory != nil && customPrimary!.sameSingleKey(as: customHistory!) && key == hotkey
            if (sharesCustomDouble || (key == "f5" && historyHotkey == "double_f5") || (key == "right_option" && historyHotkey == "double_right_option")) && directivePhase == .none && (now - pressedAt) < 0.42 {
                swallowDoubleTapUp = true
                cancel("double_tap")
                toggleHistoryPanel()
                return
            }
            if toggleLatched || modeFor(key) == "toggle" { release(key) }
            return
        }
        guard source == nil, !releasing else { return }
        if ProcessInfo.processInfo.systemUptime - lastAutoFinishAt < 0.8 { return }
        pressedAt = ProcessInfo.processInfo.systemUptime
        let latched = modeFor(key) == "toggle"
        begin(key, latched: latched)
        guard source == key, directivePhase == .pending else { return }
        directiveTimer = Timer.scheduledTimer(withTimeInterval: 0.35, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.startDirective(key) }
        }
    }

    private func startDirective(_ key: String) {
        guard source == key, !releasing, directivePhase == .pending else { return }
        directivePhase = .recording
        sound.play(.directive)
        send(["type": "ptt_directive_start"])
        render()
        // Some editors hide AXSelectedText. Bind the probe to this hold and its app.
        guard let live = context?.value, live.selection.isEmpty, !live.isSecureField else { return }
        let holdId = capture.holdID
        paste.probeSelection(targetPid: live.pid) { [weak self] selected in
            guard let self, self.capture.holdID == holdId, self.directivePhase == .recording,
                  let selected, let context = self.context, !context.value.isSecureField else { return }
            context.probedSelection = selected
            self.render()
        }
    }

    private static func hasSpeechEnergy(_ pcm: Data) -> Bool {
        // Check 32ms (512-sample) frames for minimal voice energy so silent long-presses cancel in 0ms.
        let count = pcm.count / 2
        guard count >= 3200 else { return false }
        var maxRms = 0.0
        pcm.withUnsafeBytes { raw in
            guard let ptr = raw.bindMemory(to: Int16.self).baseAddress else { return }
            let step = 512
            var i = 0
            while i < count {
                let end = min(count, i + step)
                var sum = 0.0
                for j in i..<end {
                    let v = Double(ptr[j]) / 32768.0
                    sum += v * v
                }
                let rms = sqrt(sum / Double(end - i))
                if rms > maxRms { maxRms = rms }
                i = end
            }
        }
        return maxRms >= 0.008
    }

    private func finishDirective() {
        let dirPcm = capture.splitDirective()
        if cancelEmptyDirective && !Self.hasSpeechEnergy(dirPcm) {
            sound.play(.cancel)
            cancel("empty_directive")
            return
        }
        toggleLatched = true
        livePartial = ""
        if dirPcm.count >= 6_400 {
            directivePhase = .transcribing
            send(["type": "ptt_directive_audio", "pcmBase64": dirPcm.base64EncodedString(), "sampleRate": 16000])
        }
        sound.play(.ready)
        render()
    }

    private func handleTriggerUp(_ key: String) {
        guard source == key else { return }
        if directivePhase == .pending {
            directiveTimer?.invalidate()
            directiveTimer = nil
            directivePhase = .none
            capture.confirmDictation()
            return
        }
        if directivePhase == .recording { return release(key) }
        switch modeFor(key) {
        case "toggle":
            // Stay recording hands-free until the user presses the hotkey again (or Esc to cancel).
            return
        case "hybrid":
            if ProcessInfo.processInfo.systemUptime - pressedAt < 0.35 {
                toggleLatched = true
                render()
            } else {
                release(key)
            }
        default:
            release(key)
        }
    }

    private func historyNumberIndex(_ code: UInt16) -> Int? {
        // US QWERTY digit keyCodes 1..9
        switch code {
        case 18: return 0
        case 19: return 1
        case 20: return 2
        case 21: return 3
        case 23: return 4
        case 22: return 5
        case 26: return 6
        case 28: return 7
        case 25: return 8
        default: return nil
        }
    }

    private func key(_ event: NSEvent) -> Bool {
        let code = event.keyCode, flags = event.modifierFlags
        let mods = flags.intersection([.command, .control, .shift, .option])

        // Dismiss Dynamic Island Result Card cleanly on Escape without leaking Escape to active app.
        if panel.isShowingResultCard {
            if event.type == .keyDown && code == 53 {
                panel.dismissResultCard()
                swallowEscapeUp = true
                return true
            }
            if event.type == .keyUp && code == 53 && swallowEscapeUp {
                swallowEscapeUp = false
                return true
            }
        }

        // Global History Quick-Paste Picker key interception when visible.
        if historyPanel.isVisible {
            if event.type == .keyDown {
                if code == 53 {
                    historyPanel.dismiss()
                    swallowEscapeUp = true
                    return true
                }
                if isF5Code(code) && mods.isEmpty && !event.isARepeat {
                    historyPanel.dismiss()
                    swallowDoubleTapUp = true
                    return true
                }
                if code == 126 { historyPanel.move(-1); return true }
                if code == 125 { historyPanel.move(1); return true }
                if code == 36 || code == 76 { historyPanel.pickSelected(); return true }
                if mods.isEmpty, let idx = historyNumberIndex(code) {
                    historyPanel.pick(index: idx)
                    return true
                }
            }
            if event.type == .keyUp && code == 53 && swallowEscapeUp {
                swallowEscapeUp = false
                return true
            }
            if event.type == .keyUp && isF5Code(code) && swallowDoubleTapUp {
                swallowDoubleTapUp = false
                return true
            }
        }

        if event.type == .keyUp && isF5Code(code) && swallowDoubleTapUp {
            swallowDoubleTapUp = false
            return true
        }

        // Toggle History Quick-Paste Picker (presets + custom single/chord/double-tap)
        if let ch = customHistory {
            let sharesPrimary = customPrimary != nil && customPrimary!.sameSingleKey(as: ch)
            if !sharesPrimary {
                if ch.isModifierOnly && event.type == .flagsChanged && code == ch.keyCode {
                    if flags.rawValue & ch.deviceMask != 0 && mods == ch.mods {
                        if ch.isDoubleTap {
                            let now = ProcessInfo.processInfo.systemUptime
                            if now - lastStandaloneCustomHistAt < 0.42 {
                                lastStandaloneCustomHistAt = 0
                                toggleHistoryPanel()
                            } else {
                                lastStandaloneCustomHistAt = now
                            }
                        } else {
                            toggleHistoryPanel()
                        }
                        return false
                    }
                } else if !ch.isModifierOnly && event.type == .keyDown && !event.isARepeat && code == ch.keyCode && mods == ch.mods {
                    if ch.isDoubleTap {
                        let now = ProcessInfo.processInfo.systemUptime
                        if now - lastStandaloneCustomHistAt < 0.42 {
                            lastStandaloneCustomHistAt = 0
                            toggleHistoryPanel()
                            return true
                        }
                        lastStandaloneCustomHistAt = now
                        return false
                    }
                    toggleHistoryPanel()
                    return true
                }
            }
        }
        if event.type == .keyDown && !event.isARepeat {
            if mods == .option && ((historyHotkey == "option+h" && code == 4) || (historyHotkey == "option+v" && code == 9)) {
                toggleHistoryPanel()
                return true
            }
            if historyHotkey == "double_f5" && ![hotkey, secondary].contains("f5") && isF5Code(code) && mods.isEmpty {
                let now = ProcessInfo.processInfo.systemUptime
                if now - lastStandaloneF5At < 0.42 {
                    lastStandaloneF5At = 0
                    toggleHistoryPanel()
                    return true
                }
                lastStandaloneF5At = now
                return false
            }
        }

        if code == 53 {
            if event.type == .keyDown {
                if source != nil || isActive(state) {
                    if !event.isARepeat {
                        if source != nil {
                            sound.play(.cancel)
                            cancel("escape")
                        } else {
                            stop()
                        }
                    }
                    swallowEscapeUp = true
                    return true
                }
                return false
            }
            if event.type == .keyUp && swallowEscapeUp {
                swallowEscapeUp = false
                return true
            }
        }
        guard !noKeys, source != "button" else { return false }
        let f5Enabled = [hotkey, secondary].contains("f5")
        if event.type == .keyUp {
            if code == 49 { handleTriggerUp("option+space") }
            if isF5Code(code) && f5Enabled {
                handleTriggerUp("f5")
                return true
            }
            for (slot, ck) in [(hotkey, customPrimary), (secondary, customSecondary)] {
                if let ck, !ck.isModifierOnly, code == ck.keyCode {
                    handleTriggerUp(slot)
                    return true
                }
            }
            return false
        }
        if event.type == .flagsChanged {
            if source == "option+space" {
                if !flags.contains(.option) { handleTriggerUp("option+space") }
                return false
            }
            for (slot, ck) in [(hotkey, customPrimary), (secondary, customSecondary)] {
                guard let ck else { continue }
                if !ck.isModifierOnly && source == slot && !ck.mods.isEmpty && !flags.contains(ck.mods) {
                    handleTriggerUp(slot)
                    return false
                }
                if ck.isModifierOnly && code == ck.keyCode {
                    if flags.rawValue & ck.deviceMask == 0 {
                        handleTriggerUp(slot)
                        return false
                    }
                    if mods == ck.mods {
                        handleTriggerDown(slot)
                        return false
                    }
                }
            }
            if code == 61 && flags.rawValue & UInt(NX_DEVICERALTKEYMASK) == 0 {
                handleTriggerUp("right_option")
                return false
            }
            if code == 61 && mods == .option && [hotkey, secondary].contains("right_option") {
                handleTriggerDown("right_option")
            } else if (source == "right_option" || (customPrimary?.isModifierOnly == true && source == hotkey)) && !toggleLatched {
                cancel("shortcut")
            }
            return false
        }
        for (slot, ck) in [(hotkey, customPrimary), (secondary, customSecondary)] {
            if let ck, !ck.isModifierOnly, code == ck.keyCode, mods == ck.mods {
                if event.isARepeat { return true }
                handleTriggerDown(slot)
                return true
            }
        }
        let key = code == 49 && mods == .option ? "option+space" : isF5Code(code) && mods.isEmpty ? "f5" : nil
        if let key, [hotkey, secondary].contains(key) {
            if event.isARepeat { return true }
            // Right Option may be the first part of the other configured chord.
            if source == "right_option" && !toggleLatched && key == "option+space" { cancel("shortcut") }
            handleTriggerDown(key)
            return true
        }
        if !event.isARepeat && !toggleLatched { cancel("shortcut") }
        return false
    }
}
