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
    private var chunksDeferred = false
    private var rms: CGFloat?
    static let historyBytes = 12_800
    private static let maxBytes = 3_840_000

    // The tap lends its output only for this call. Report the first live buffer
    // under the same lock rather than taking a second readiness lock on every tap.
    @discardableResult func append<Bytes: ContiguousBytes>(_ bytes: Bytes, level: CGFloat) -> Bool {
        bytes.withUnsafeBytes { raw in
            guard !raw.isEmpty, let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return false }
            let n = min(raw.count, Self.historyBytes)
            let start = base + (raw.count - n)
            return lock.withLock {
                let firstBuffer = rms == nil
                rms = level
                let first = min(n, Self.historyBytes - head)
                history.withUnsafeMutableBufferPointer { dest in
                    (dest.baseAddress! + head).update(from: start, count: first)
                    dest.baseAddress!.update(from: start + first, count: n - first)
                }
                head = (head + n) % Self.historyBytes
                used = min(Self.historyBytes, used + n)
                if let count = recording?.count {
                    recording?.append(base, count: min(raw.count, Self.maxBytes - count))
                }
                return firstBuffer
            }
        }
    }
    func begin(preRoll: Bool = true, deferChunks: Bool = false) {
        var buffer = Data(capacity: Self.maxBytes)
        lock.withLock {
            chunksDeferred = deferChunks
            sentCursor = 0
            if preRoll {
                let start = (head - used + Self.historyBytes) % Self.historyBytes
                let first = min(used, Self.historyBytes - start)
                buffer.append(contentsOf: history[start..<(start + first)])
                buffer.append(contentsOf: history.prefix(used - first))
            }
            prefixBytes = buffer.count
            recording = buffer
        }
    }
    func drainChunk(confirmDictation: Bool = false) -> Data? {
        lock.withLock {
            // Until key-up, even a full warm pre-roll may belong to a directive.
            if confirmDictation { chunksDeferred = false }
            guard !chunksDeferred, let recording else { return nil }
            let avail = (recording.count - sentCursor) & ~1
            guard avail >= (confirmDictation ? 2 : 12_800) else { return nil }
            let end = sentCursor + avail
            let chunk = recording.subdata(in: sentCursor..<end)
            sentCursor = end
            return chunk
        }
    }
    func acceptsRelease(held: TimeInterval) -> Bool {
        lock.withLock { held >= 0.220 && (recording?.count ?? 0) - prefixBytes >= 7_000 }
    }
    func finishWithTail() -> (full: Data, tail: Data) {
        let (full, cursor) = lock.withLock {
            defer { recording = nil; prefixBytes = 0; sentCursor = 0 }
            return (recording ?? Data(), sentCursor)
        }
        return (full, cursor == 0 ? full : full.subdata(in: cursor..<full.count))
    }
    func finish() -> Data {
        finishWithTail().full
    }
    // Extract recorded directive audio and immediately start fresh body recording without closing the mic.
    func splitDirective() -> Data {
        let body = Data(capacity: Self.maxBytes)
        return lock.withLock {
            let full = recording ?? Data()
            recording = body
            head = 0; used = 0
            chunksDeferred = false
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
    var level: CGFloat { lock.withLock { rms ?? 0 } }
}

private final class SoftAGC {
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

// One converter and its scratch buffers belong to one input tap. Only copied
// Int16 samples leave the tap, never a reference to either reusable buffer.
final class VoiceTapConverter: @unchecked Sendable {
    private let converter: AVAudioConverter
    private let input: AVAudioPCMBuffer
    private let output: AVAudioPCMBuffer
    private let bytesPerFrame: Int
    private let agc: SoftAGC?

    init?(format: AVAudioFormat, useAec: Bool) {
        let capacity: AVAudioFrameCount = 4_096
        guard format.channelCount > 0, format.sampleRate > 0,
              let mono = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: format, to: mono),
              let input = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity),
              let output = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: capacity) else { return nil }
        // VoiceProcessingIO exposes the AEC-processed voice signal on channel zero.
        if format.channelCount > 1 { converter.channelMap = [0] }
        self.converter = converter
        self.input = input
        self.output = output
        bytesPerFrame = Int(format.streamDescription.pointee.mBytesPerFrame)
        agc = useAec ? nil : SoftAGC()
    }

    func convert(_ block: AVReadOnlyAudioPCMBuffer, into sink: VoicePCM) throws -> Bool {
        let frames = block.frameLength
        guard frames > 0 else { return false }
        guard block.format == input.format else { throw NSError(domain: "PCM format changed", code: 1) }
        return try block.withUnsafeAudioBufferList { buffers in
            let source = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: buffers))
            let dest = UnsafeMutableAudioBufferListPointer(input.mutableAudioBufferList)
            var offset = 0, firstBuffer = false
            // Tap sizes are advisory. Supplying more than requested can leave
            // samples buffered until the next tap, across a directive split.
            while true {
                output.frameLength = 0
                var error: NSError?
                let result = converter.convert(to: output, error: &error) { [input, bytesPerFrame] requested, status in
                    guard offset < frames else { status.pointee = .noDataNow; return nil }
                    let count = min(frames - offset, Int(requested), Int(input.frameCapacity))
                    input.frameLength = AVAudioFrameCount(count)
                    for i in dest.indices {
                        dest[i].mData!.copyMemory(from: source[i].mData! + offset * bytesPerFrame,
                                                 byteCount: count * bytesPerFrame)
                    }
                    offset += count
                    status.pointee = .haveData
                    return input
                }
                guard result != .error, let ptr = output.int16ChannelData?[0] else {
                    throw error ?? NSError(domain: "PCM conversion", code: 1)
                }
                let count = Int(output.frameLength)
                guard count > 0 else { return firstBuffer }
                let level = agc?.process(ptr, count: count) ?? rmsLevel(ptr, count: count)
                let bytes = UnsafeRawBufferPointer(start: ptr, count: count * MemoryLayout<Int16>.stride)
                if sink.append(bytes, level: level) { firstBuffer = true }
                if result != .haveData { return firstBuffer }
            }
        }
    }

    private func rmsLevel(_ ptr: UnsafePointer<Int16>, count: Int) -> CGFloat {
        var sum = 0.0
        for i in 0..<count { let x = Double(ptr[i]) / 32768; sum += x * x }
        return min(1, sqrt(sum / Double(count)) * 6)
    }
}

@MainActor final class VoiceCapture {
    private static let audioQueue = DispatchQueue(label: "dsh.voice.audio", qos: .userInteractive)
    private var engine: AVAudioEngine?
    private var opening = false
    private(set) var hasLiveAudio = false
    var isReady: Bool { engine?.isRunning == true && hasLiveAudio }
    private var engineEpoch: UInt64 = 0
    private var observer: NSObjectProtocol?
    private var samples = VoicePCM()
    private var press: TimeInterval?
    private(set) var holdID = UUID()
    private var timer: Timer?
    private var tail: Task<Void, Never>?
    private var keepWarm = false
    private var hardwareAec = true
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

    func begin(preRoll: Bool, deferChunks: Bool) {
        guard press == nil else { return }
        let id = holdID
        press = ProcessInfo.processInfo.systemUptime
        samples.begin(preRoll: preRoll, deferChunks: deferChunks)
        let clock = Timer(timeInterval: 1 / 30, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, let press = self.press else { return }
                if ProcessInfo.processInfo.systemUptime - press >= 120 { self.onLimit() }
                else {
                    self.onLevel(self.samples.level)
                    if self.tail == nil, let chunk = self.samples.drainChunk() {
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

    func handleSystemWake() {
        guard press == nil else { return }
        if opening || (engine != nil && (engine?.isRunning != true || !hasLiveAudio)) {
            close()
            if keepWarm && Self.micStatus == "authorized" { open() }
        }
    }

    private func open() {
        if let existing = engine, !existing.isRunning { close() }
        guard engine == nil, !opening else { return }
        opening = true
        let epoch = engineEpoch
        let sink = samples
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
            guard let converter = VoiceTapConverter(format: format, useAec: useAec) else {
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.engineEpoch == epoch else { return }
                    self.opening = false
                    self.onError("input_error", "No usable microphone")
                }
                return
            }
            do {
                try input.installAudioTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] block, _ in
                    do {
                        if try converter.convert(block, into: sink) {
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

    func confirmDictation() {
        if let chunk = samples.drainChunk(confirmDictation: true) { onChunk(chunk) }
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
