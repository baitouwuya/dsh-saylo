import AppKit
import Foundation

// Lightweight synthesized earcons (~40–55ms) with smooth cosine envelopes.
// No external sound files, zero disk I/O, subtle volume so VoiceProcessingIO AEC suppresses it cleanly.
@MainActor final class VoiceSound {
    enum Cue { case ready, directive, done, cancel }

    var enabled = true
    private var cache: [Cue: Data] = [:]
    private var activeSound: NSSound?

    func play(_ cue: Cue) {
        guard enabled else { return }
        let data = cache[cue] ?? {
            let wav = Self.synthesize(cue)
            cache[cue] = wav
            return wav
        }()
        activeSound?.stop()
        guard let sound = NSSound(data: data) else { return }
        switch cue {
        case .ready: sound.volume = 0.28
        case .directive: sound.volume = 0.28
        case .done: sound.volume = 0.24
        case .cancel: sound.volume = 0.22
        }
        activeSound = sound
        sound.play()
    }

    private static func synthesize(_ cue: Cue) -> Data {
        let rate = 44_100
        let pcm: [Int16]
        switch cue {
        case .ready:
            // Bright soft upward two-tone chime (D5 -> A5, 52ms total)
            let n = Int(Double(rate) * 0.052)
            pcm = (0..<n).map { i in
                let t = Double(i) / Double(rate)
                let u = Double(i) / Double(n)
                let env = sin(.pi * min(1, u / 0.14)) * exp(-3.4 * max(0, u - 0.14))
                let f = u < 0.42 ? 587.33 : 880.0
                let s = 0.78 * sin(2 * .pi * f * t) + 0.22 * sin(4 * .pi * f * t)
                return Int16(max(-32767, min(32767, s * env * 22000)))
            }
        case .directive:
            // Distinct crystalline shimmer chord (F#5 -> B5, 62ms) for Hold-to-Direct mode
            let n = Int(Double(rate) * 0.062)
            pcm = (0..<n).map { i in
                let t = Double(i) / Double(rate)
                let u = Double(i) / Double(n)
                let env = sin(.pi * min(1, u / 0.12)) * exp(-3.0 * max(0, u - 0.12))
                let f = u < 0.48 ? 739.99 : 987.77
                let s = 0.70 * sin(2 * .pi * f * t) + 0.30 * sin(2 * .pi * (f * 1.5) * t)
                return Int16(max(-32767, min(32767, s * env * 21000)))
            }
        case .done:
            // Warm gentle confirmation pop (E5 + subtle octave, 56ms)
            let n = Int(Double(rate) * 0.056)
            pcm = (0..<n).map { i in
                let t = Double(i) / Double(rate)
                let u = Double(i) / Double(n)
                let env = sin(.pi * min(1, u / 0.12)) * exp(-4.2 * max(0, u - 0.12))
                let s = 0.75 * sin(2 * .pi * 659.25 * t) + 0.25 * sin(2 * .pi * 1318.5 * t)
                return Int16(max(-32767, min(32767, s * env * 20000)))
            }
        case .cancel:
            // Soft muted downward tick (G4 -> D4, 46ms)
            let n = Int(Double(rate) * 0.046)
            pcm = (0..<n).map { i in
                let t = Double(i) / Double(rate)
                let u = Double(i) / Double(n)
                let env = sin(.pi * min(1, u / 0.15)) * exp(-4.5 * max(0, u - 0.15))
                let f = 415.0 - 135.0 * u
                let s = sin(2 * .pi * f * t)
                return Int16(max(-32767, min(32767, s * env * 19000)))
            }
        }
        return encodeWav(pcm: pcm, sampleRate: rate)
    }

    private static func encodeWav(pcm: [Int16], sampleRate: Int) -> Data {
        let dataSize = UInt32(pcm.count * 2)
        var wav = Data(capacity: 44 + Int(dataSize))
        func appendLE<T: FixedWidthInteger>(_ v: T) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { wav.append(contentsOf: $0) }
        }
        wav.append(contentsOf: "RIFF".utf8)
        appendLE(dataSize + 36)
        wav.append(contentsOf: "WAVEfmt ".utf8)
        appendLE(UInt32(16))
        appendLE(UInt16(1))
        appendLE(UInt16(1))
        appendLE(UInt32(sampleRate))
        appendLE(UInt32(sampleRate * 2))
        appendLE(UInt16(2))
        appendLE(UInt16(16))
        wav.append(contentsOf: "data".utf8)
        appendLE(dataSize)
        for sample in pcm { appendLE(sample) }
        return wav
    }
}
