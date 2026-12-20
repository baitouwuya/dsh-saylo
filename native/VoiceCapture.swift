import AVFoundation
import Foundation

// Only converted PCM crosses between the hardware tap and the UI. A retired tap
// keeps its own buffer and can never append to the replacement input device.
final class VoicePCM: @unchecked Sendable {
    private let lock = NSLock()
    private var history = [UInt8](repeating: 0, count: historyBytes)
    private var head = 0, used = 0
    private var recording: Data?
    private var prefixBytes = 0
    private var sentCursor = 0
    private var rms: CGFloat = 0
    static let historyBytes = 12_800

    func append(_ bytes: Data, level: CGFloat) {
        lock.withLock {
            rms = level
            let n = min(bytes.count, Self.historyBytes)
            let end = bytes.endIndex, start = end - n, first = min(n, Self.historyBytes - head)
            history.withUnsafeMutableBytes { dest in
                guard let ptr = dest.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
                bytes.copyBytes(to: ptr + head, from: start..<(start + first))
                bytes.copyBytes(to: ptr, from: (start + first)..<end)
            }
            head = (head + n) % Self.historyBytes
            used = min(Self.historyBytes, used + n)
            if recording != nil {
                let space = 3_840_000 - recording!.count
                recording!.append(bytes.prefix(space))
            }
        }
    }
    func begin(preRoll: Bool = true) {
        lock.withLock {
            sentCursor = 0
            if !preRoll { prefixBytes = 0; recording = Data(); return }
            let start = (head - used + Self.historyBytes) % Self.historyBytes
            let first = min(used, Self.historyBytes - start)
            var prefix = Data(history[start..<(start + first)])
            prefix.append(contentsOf: history.prefix(used - first))
            prefixBytes = used
            recording = prefix
        }
    }
    func drainChunk(minBytes: Int = 12_800) -> Data? {
        lock.withLock {
            guard let recording else { return nil }
            let avail = (recording.count - sentCursor) & ~1
            guard avail >= minBytes else { return nil }
            let end = sentCursor + avail
            let chunk = Data(recording[sentCursor..<end])
            sentCursor = end
            return chunk
        }
    }
    func acceptsRelease(held: TimeInterval) -> Bool {
        lock.withLock { held >= 0.220 && (recording?.count ?? 0) - prefixBytes >= 7_000 }
    }
    func finishWithTail() -> (full: Data, tail: Data) {
        lock.withLock {
            defer { recording = nil; prefixBytes = 0; sentCursor = 0 }
            let full = recording ?? Data()
            let tail = sentCursor < full.count ? Data(full[sentCursor..<full.count]) : Data()
            return (full, tail)
        }
    }
    func finish() -> Data {
        finishWithTail().full
    }
    // Extract recorded directive audio and immediately start fresh body recording without closing the mic.
    func splitDirective() -> Data {
        lock.withLock {
            let full = recording ?? Data()
            recording = Data()
            prefixBytes = 0
            sentCursor = 0
            return full
        }
    }
    func discard() {
        lock.withLock {
            recording = nil; prefixBytes = 0; sentCursor = 0
            head = 0; used = 0
        }
    }
    var level: CGFloat { lock.withLock { rms } }
}

private final class ReadyLatch: @unchecked Sendable {
    private let lock = NSLock()
    private var fired = false
    func trip() -> Bool {
        lock.withLock {
            if fired { return false }
            fired = true
            return true
        }
    }
}

final class SoftAGC: @unchecked Sendable {
    private var gain: Double = 2.4
    func process(_ ptr: UnsafeMutablePointer<Int16>, count: Int) -> CGFloat {
        guard count > 0 else { return 0 }
        var sum = 0.0
        for i in 0..<count {
            let x = Double(ptr[i]) / 32768.0
            sum += x * x
        }
        let rawRms = sqrt(sum / Double(count))
        // Gently normalize quiet raw MacBook mics (when hardware VoiceProcessingIO AGC is off)
        // toward ~0.12 RMS so GTCRN, Silero VAD, and CAM++ receive full-bodied speech without distortion.
        if rawRms > 0.004 {
            let target = min(4.8, max(1.0, 0.12 / rawRms))
            let alpha = target < gain ? 0.35 : 0.08
            gain += (target - gain) * alpha
        }
        var outSum = 0.0
        for i in 0..<count {
            let scaled = (Double(ptr[i]) / 32768.0) * gain
            // Smooth soft-clipper prevents harsh digital clipping on sudden plosives.
            let y = abs(scaled) > 0.85 ? tanh(scaled) : scaled
            outSum += y * y
            ptr[i] = Int16(max(-32767.0, min(32767.0, y * 32767.0)))
        }
        return min(1, sqrt(outSum / Double(count)) * 5.2)
    }
}

@MainActor final class VoiceCapture {
    private static let audioQueue = DispatchQueue(label: "dsh.voice.audio", qos: .userInteractive)
    private var engine: AVAudioEngine?
    private var opening = false
    private(set) var hasLiveAudio = false
    var isReady: Bool { engine != nil && hasLiveAudio }
    private var engineEpoch: UInt64 = 0
    private var observer: NSObjectProtocol?
    private var samples = VoicePCM()
    private var press: TimeInterval?
    private(set) var holdID = UUID()
    private var timer: Timer?
    private var tail: Task<Void, Never>?
    private var keepWarm = false
    private var hardwareAec = true
    var suppressChunks = false
    var onReady: () -> Void = {}
    var onLevel: (CGFloat) -> Void = { _ in }
    var onChunk: (Data) -> Void = { _ in }
    var onError: (String, String) -> Void = { _, _ in }
    var onLimit: () -> Void = {}

    static var micStatus: String {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return "authorized"
        case .notDetermined: return "notDetermined"
        case .restricted: return "restricted"
        default: return "denied"
        }
    }

    func warm(_ wanted: Bool) {
        guard wanted != keepWarm else { return }
        keepWarm = wanted
        if wanted && Self.micStatus == "authorized" { open() }
        if !wanted && press == nil { close() }
    }

    func setHardwareAec(_ enabled: Bool) {
        guard enabled != hardwareAec else { return }
        hardwareAec = enabled
        if press == nil && (engine != nil || opening) {
            close()
            if keepWarm && Self.micStatus == "authorized" { open() }
        }
    }

    func begin(preRoll: Bool = true) {
        guard press == nil else { return }
        let id = holdID
        press = ProcessInfo.processInfo.systemUptime
        samples.begin(preRoll: preRoll)
        let clock = Timer(timeInterval: 1 / 30, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, let press = self.press else { return }
                if ProcessInfo.processInfo.systemUptime - press >= 120 { self.onLimit() }
                else {
                    self.onLevel(self.samples.level)
                    if self.tail == nil, !self.suppressChunks, let chunk = self.samples.drainChunk() {
                        self.onChunk(chunk)
                    }
                }
            }
        }
        timer = clock
        RunLoop.main.add(clock, forMode: .common)
        if Self.micStatus == "notDetermined" {
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] allowed in
                DispatchQueue.main.async {
                    guard let self, self.press != nil, self.holdID == id else { return }
                    self.startAuthorized(allowed)
                }
            }
        } else { startAuthorized(Self.micStatus == "authorized") }
    }

    private func startAuthorized(_ allowed: Bool) {
        guard allowed else { return onError("permission_error", "请允许麦克风访问 · Allow microphone access") }
        open()
    }

    private func open() {
        guard engine == nil, !opening else { return }
        opening = true
        let epoch = engineEpoch
        let sink = samples
        let latch = ReadyLatch()
        let useAec = hardwareAec
        // AVAudioEngine startup (especially VoiceProcessingIO when hardwareAec is on) can block CoreAudio;
        // run it off @MainActor so the floating capsule appears on the very first frame.
        Self.audioQueue.async { [weak self] in
            let audio = AVAudioEngine(), input = audio.inputNode
            if useAec {
                do {
                    try input.setVoiceProcessingEnabled(true)
                    input.isVoiceProcessingBypassed = false
                    input.isVoiceProcessingAGCEnabled = true
                    if #available(macOS 14.0, *) {
                        input.voiceProcessingOtherAudioDuckingConfiguration = .init(
                            enableAdvancedDucking: false,
                            duckingLevel: .min
                        )
                    }
                } catch {
                    // Fall back cleanly if an external/virtual audio device does not support VoiceProcessingIO.
                }
            }
            let format = input.outputFormat(forBus: 0)
            guard format.channelCount > 0, format.sampleRate > 0,
                  let mono = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true),
                  let converter = AVAudioConverter(from: format, to: mono) else {
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.engineEpoch == epoch else { return }
                    self.opening = false
                    self.onError("input_error", "No usable microphone")
                }
                return
            }
            // VoiceProcessingIO on Apple Silicon exposes a multi-channel bus (e.g. 9 ch) where
            // channel 0 is the hardware AEC-processed voice signal; isolate channel 0 cleanly.
            if format.channelCount > 1 { converter.channelMap = [0] }
            let agc = useAec ? nil : SoftAGC()
            do {
                try input.installAudioTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] block, _ in
                    do {
                        try Self.convert(AVAudioPCMBuffer(copying: block), converter, sink, agc: agc)
                        if latch.trip() {
                            DispatchQueue.main.async { [weak self] in
                                guard let self, self.engineEpoch == epoch else { return }
                                self.hasLiveAudio = true
                                self.onReady()
                            }
                        }
                    }
                    catch {
                        DispatchQueue.main.async {
                            guard let self, self.samples === sink else { return }
                            self.close()
                            self.onError("conversion_error", error.localizedDescription)
                        }
                    }
                }
                try audio.start()
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.engineEpoch == epoch else {
                        Self.audioQueue.async {
                            audio.stop()
                            audio.inputNode.removeTap(onBus: 0)
                        }
                        return
                    }
                    self.opening = false
                    self.engine = audio
                    if self.hasLiveAudio { self.onReady() }
                    self.observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: audio, queue: .main) { [weak self] _ in
                        MainActor.assumeIsolated {
                            guard let self, self.samples === sink else { return }
                            let held = self.press != nil
                            self.close()
                            if held { self.onError("input_changed", "Microphone changed during capture") }
                            if self.keepWarm && Self.micStatus == "authorized" { self.open() }
                        }
                    }
                }
            } catch {
                audio.stop()
                audio.inputNode.removeTap(onBus: 0)
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.engineEpoch == epoch else { return }
                    self.opening = false
                    self.close()
                    self.onError("capture_error", error.localizedDescription)
                }
            }
        }
    }

    nonisolated private static func convert(_ input: AVAudioPCMBuffer, _ converter: AVAudioConverter, _ sink: VoicePCM, agc: SoftAGC? = nil) throws {
        let frames = ceil(Double(input.frameLength) * 16000 / input.format.sampleRate)
        guard let out = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: AVAudioFrameCount(frames) + 32)
        else { throw NSError(domain: "PCM allocation", code: 1) }
        var supplied = false, error: NSError?
        let result = converter.convert(to: out, error: &error) { _, status in
            if supplied { status.pointee = .noDataNow; return nil }
            supplied = true
            status.pointee = .haveData
            return input
        }
        guard result != .error, let ptr = out.int16ChannelData?[0] else {
            throw error ?? NSError(domain: "PCM conversion", code: 1)
        }
        let count = Int(out.frameLength)
        guard count > 0 else { return }
        let level: CGFloat
        if let agc {
            level = agc.process(ptr, count: count)
        } else {
            var sum = 0.0
            for i in 0..<count { let x = Double(ptr[i]) / 32768; sum += x * x }
            level = min(1, sqrt(sum / Double(count)) * 6)
        }
        sink.append(Data(bytes: ptr, count: count * 2), level: level)
    }

    func splitDirective() -> Data {
        press = ProcessInfo.processInfo.systemUptime
        return samples.splitDirective()
    }

    func release(tailMs: Int = 150, _ callback: @escaping ((full: Data, tail: Data)?) -> Void) {
        guard tail == nil, let press else { return }
        guard samples.acceptsRelease(held: ProcessInfo.processInfo.systemUptime - press) else {
            cancel()
            callback(nil)
            return
        }
        tail = Task {
            do { try await Task.sleep(for: .milliseconds(max(20, tailMs))) } catch { return }
            guard !Task.isCancelled else { return }
            let result = samples.finishWithTail()
            endHold()
            callback(result)
        }
    }
    private func endHold() {
        holdID = UUID()
        timer?.invalidate(); timer = nil
        tail = nil; press = nil
        if !keepWarm { close() }
    }
    func cancel() {
        tail?.cancel()
        samples.discard()
        endHold()
    }
    private func close() {
        engineEpoch &+= 1
        opening = false
        hasLiveAudio = false
        if let observer { NotificationCenter.default.removeObserver(observer); self.observer = nil }
        if let old = engine {
            self.engine = nil
            Self.audioQueue.async {
                old.stop()
                old.inputNode.removeTap(onBus: 0)
            }
        }
        samples = VoicePCM()
    }
    func shutdown() { keepWarm = false; cancel() }
}
