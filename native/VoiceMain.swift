import AppKit
import ApplicationServices
import IOKit.hidsystem

@main @MainActor final class VoiceMain: NSObject, NSApplicationDelegate {
    private var monitors: [Any] = []
    private var hotkey = "off"
    private var enabled = false
    private let capture = VoiceCapture()
    private var warmMode = "smart"
    private var cooldown: Task<Void, Never>?
    private var inCooldown = false
    private var source: String? {
        didSet {
            // With PTT disabled, only active work needs an Escape monitor.
            if hotkey == "off" { monitor() }
        }
    }
    private var state = "idle", transcript = "", problem = ""
    private var approval: VoiceApproval?
    private var voiceApproval = true
    private var feedback: String?
    private var feedbackTimer: Timer?
    private var hideTimer: Timer?
    private var wasActive = false
    private lazy var panel = VoicePanel(press: { [weak self] in self?.begin("button") },
        release: { [weak self] in self?.release("button") }, cancel: { [weak self] in self?.stop() },
        focus: { [weak self] in self?.send(["type": "focus_session"]) })

    static func main() {
        let app = NSApplication.shared, delegate = VoiceMain()
        app.setActivationPolicy(.accessory)
        app.delegate = delegate
        // Start IPC on the first main-loop turn, independently of GUI launch notifications.
        DispatchQueue.main.async { delegate.start() }
        withExtendedLifetime(delegate) { app.run() }
    }

    private func start() {
        capture.onError = { [weak self] code, message in self?.fail(code, message) }
        capture.onLevel = { [weak self] value in self?.panel.meter(value) }
        capture.onLimit = { [weak self] in self?.cancel("time_limit") }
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
        unmonitor()
        cooldown?.cancel()
        capture.shutdown()
    }

    private func send(_ message: [String: Any]) {
        do {
            var bytes = try JSONSerialization.data(withJSONObject: message)
            bytes.append(10)
            try FileHandle.standardOutput.write(contentsOf: bytes)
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
            if next != hotkey || !enabled {
                cancel("settings")
                hotkey = next
                monitor()
            }
            refreshWarmth()
            render(immediateHide: true)
            send(["type": "settings_applied", "micWarmMode": warmMode])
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
        case "status":
            let prevState = state
            let prevTranscript = transcript
            state = msg["state"] as? String ?? "idle"
            problem = msg["error"] as? String ?? ""
            transcript = msg["lastTranscript"] as? String ?? ""
            if isActive(prevState) && !isActive(state) { startCooldown() }
            refreshWarmth()
            if hotkey == "off" && isActive(prevState) != isActive(state) { monitor() }
            let silentFinish = prevState == "transcribing" && state == "idle" && problem.isEmpty && transcript == prevTranscript
            render(immediateHide: silentFinish)
        case "stop": cancel("host", notify: false)
        case "hide": cancel("hidden"); hideTimer?.invalidate(); hideTimer = nil; wasActive = false; if NSScreen.main != nil { panel.show(false) }
        case "show": if enabled, NSScreen.main != nil { hideTimer?.invalidate(); hideTimer = nil; panel.show(true) }
        case "quit": NSApp.terminate(nil)
        default: send(["type": "error", "code": "protocol_error", "message": "Unknown command"])
        }
    }

    private func isActive(_ s: String) -> Bool {
        ["listening", "transcribing", "executing", "steering"].contains(s)
    }

    private func render(immediateHide: Bool = false) {
        guard NSScreen.main != nil else { return }
        let key = ["right_option": "右 ⌥", "option+space": "⌥ Space", "f5": "F5"][hotkey] ?? "光球"
        let hint = !problem.isEmpty ? problem : transcript.isEmpty ? "按住 \(key) 说话" : transcript
        let effective = source == nil ? state : "listening"
        panel.approval(approval, hint: feedback ?? (voiceApproval ? "点击按钮，或按住 " + key + " 说「允许 / 拒绝」" : "请选择授权范围")) { [weak self] id, option in
            guard self?.approval?.id == id else { return }
            self?.send(["type": "approval_action", "requestId": id, "optionId": option])
        }
        panel.update(state: effective, hint: approval == nil ? feedback ?? hint : hint)
        hideTimer?.invalidate()
        hideTimer = nil
        guard enabled else {
            wasActive = false
            panel.show(false)
            return
        }
        if approval != nil || feedback != nil || isActive(effective) {
            wasActive = true
            panel.show(true)
            return
        }
        if effective == "error" {
            wasActive = false
            panel.show(true)
            hideTimer = Timer.scheduledTimer(withTimeInterval: 3.5, repeats: false) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, !self.isActive(self.source == nil ? self.state : "listening") else { return }
                    self.panel.show(false)
                }
            }
            return
        }
        if immediateHide || !wasActive {
            wasActive = false
            panel.show(false)
            return
        }
        wasActive = false
        hideTimer = Timer.scheduledTimer(withTimeInterval: 1.2, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, !self.isActive(self.source == nil ? self.state : "listening") else { return }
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
            do { try await Task.sleep(for: .seconds(30)) } catch { return }
            inCooldown = false
            refreshWarmth()
        }
    }

    private func begin(_ from: String) {
        guard enabled, NSScreen.main != nil, source == nil, !["listening", "transcribing"].contains(state) else { return }
        if approval != nil && !voiceApproval { return }
        source = from
        problem = ""
        // Render the floating capsule immediately before IPC/CoreAudio work so wake-up feels instant.
        render()
        var event = ["type": "ptt_start", "source": from]
        event["requestId"] = approval?.id
        send(event)
        capture.begin(preRoll: approval == nil)
        if source != nil { refreshWarmth() }
    }

    private func release(_ from: String) {
        guard source == from else { return }
        startCooldown()
        capture.release { [weak self] data in
            guard let self else { return }
            source = nil
            if let data {
                state = "transcribing"
                send(["type": "ptt_audio", "pcmBase64": data.base64EncodedString(),
                      "durationMs": data.count / 32, "sampleRate": 16000])
            } else {
                state = "idle"
                send(["type": "ptt_cancel", "reason": "too_short"])
            }
            refreshWarmth()
            render(immediateHide: data == nil)
        }
    }

    private func cancel(_ reason: String, notify: Bool = true) {
        guard source != nil else { return }
        capture.cancel()
        source = nil
        state = "idle"
        startCooldown()
        if notify { send(["type": "ptt_cancel", "reason": reason]) }
        render(immediateHide: true)
    }

    private func fail(_ code: String, _ detail: String) {
        cancel(code, notify: false)
        state = "error"
        problem = detail
        render()
        send(["type": "error", "code": code, "message": detail])
    }

    private func stop() {
        cancel("stop", notify: false)
        send(["type": "stop"])
    }

    private func unmonitor() {
        monitors.forEach(NSEvent.removeMonitor)
        monitors.removeAll()
    }

    private func monitor() {
        unmonitor()
        guard enabled, hotkey != "off" || source == "button" || isActive(state) else { return }
        let mask: NSEvent.EventTypeMask = [.flagsChanged, .keyDown, .keyUp]
        if let global = NSEvent.addGlobalMonitorForEvents(matching: mask, handler: { [weak self] in self?.key($0) }) {
            monitors.append(global)
        }
        if let local = NSEvent.addLocalMonitorForEvents(matching: mask, handler: { [weak self] event in
            self?.key(event)
            return event
        }) { monitors.append(local) }
    }

    private func key(_ event: NSEvent) {
        guard event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) == 0 else { return }
        let code = event.keyCode, flags = event.modifierFlags
        if event.type == .keyDown && code == 53 && !event.isARepeat {
            if source != nil { cancel("escape") }
            else if isActive(state) { stop() }
            return
        }
        guard hotkey != "off", source != "button" else { return }
        let mods = flags.intersection([.command, .control, .shift, .option])
        if hotkey == "right_option" {
            if event.type == .flagsChanged && code == 61 {
                if flags.rawValue & UInt(NX_DEVICERALTKEYMASK) == 0 { release("hotkey") }
                else if mods == .option { begin("hotkey") }
            } else if event.type != .keyUp { cancel("shortcut") }
            return
        }
        let trigger: UInt16 = hotkey == "f5" ? 96 : 49
        if event.type == .keyUp && code == trigger { return release("hotkey") }
        if event.type == .flagsChanged && hotkey == "option+space" && !flags.contains(.option) {
            return release("hotkey")
        }
        guard event.type == .keyDown, !event.isARepeat else { return }
        if code == trigger && mods == (hotkey == "f5" ? [] : .option) { begin("hotkey") }
        else { cancel("shortcut") }
    }
}
