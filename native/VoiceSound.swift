import AppKit
import Foundation

// Crisp, musical macOS earcons inspired by Apple Dictation / Siri / Glass UI sounds.
// Synthesized in-memory once (44.1 kHz PCM16 WAV) with overlapping harmonic bell notes
// so each state is unmistakable, airy, and pleasant rather than a dull short click.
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
        case .ready: sound.volume = 0.62
        case .directive: sound.volume = 0.64
        case .done: sound.volume = 0.56
        case .cancel: sound.volume = 0.52
        }
        activeSound = sound
        sound.play()
    }

    private struct Note {
        let startSec: Double
        let durSec: Double
        let freq: Double
        let amp: Double
        let bright: Double
    }

    private static func renderNotes(_ notes: [Note], totalSec: Double, sampleRate: Int = 44_100) -> [Int16] {
        let total = Int(Double(sampleRate) * totalSec)
        var mix = [Double](repeating: 0, count: total)
        for note in notes {
            let startIdx = max(0, Int(note.startSec * Double(sampleRate)))
            let len = Int(note.durSec * Double(sampleRate))
            let endIdx = min(total, startIdx + len)
            guard endIdx > startIdx else { continue }
            let attack = max(1, Int(0.006 * Double(sampleRate))) // crisp 6ms mallet/glass attack
            for i in startIdx..<endIdx {
                let local = i - startIdx
                let t = Double(local) / Double(sampleRate)
                let u = Double(local) / Double(len)
                let atk = local < attack ? sin((Double(local) / Double(attack)) * (.pi / 2)) : 1.0
                // Smooth singing bell decay + gentle tail fade-out to zero (zero clicks)
                let tailFade = u > 0.85 ? max(0, (1.0 - u) / 0.15) : 1.0
                let env = atk * exp(-5.2 * u) * tailFade
                let h1 = sin(2.0 * .pi * note.freq * t)
                let h2 = sin(2.0 * .pi * note.freq * 2.0 * t) * (0.28 * note.bright) * exp(-4.0 * u)
                let h3 = sin(2.0 * .pi * note.freq * 3.0 * t) * (0.11 * note.bright) * exp(-7.5 * u)
                mix[i] += (h1 + h2 + h3) * env * note.amp
            }
        }
        return mix.map { sample in
            // Gentle soft-clip limiter so overlapping chords stay silky clean
            let limited = tanh(sample * 1.15)
            return Int16(max(-32767, min(32767, limited * 27000.0)))
        }
    }

    private static func synthesize(_ cue: Cue) -> Data {
        let pcm: [Int16]
        switch cue {
        case .ready:
            // Bright Apple Dictation / Siri-like ascending fifth (A5 -> E6, airy & unmistakable)
            pcm = renderNotes([
                Note(startSec: 0.000, durSec: 0.140, freq: 880.00, amp: 0.58, bright: 1.0),
                Note(startSec: 0.068, durSec: 0.190, freq: 1318.51, amp: 0.68, bright: 1.15),
            ], totalSec: 0.27)
        case .directive:
            // Sparkling major-triad shimmer arpeggio (G5 -> B5 -> D6) for Hold-to-Direct / Selection Rewrite
            pcm = renderNotes([
                Note(startSec: 0.000, durSec: 0.140, freq: 783.99, amp: 0.50, bright: 1.0),
                Note(startSec: 0.052, durSec: 0.155, freq: 987.77, amp: 0.56, bright: 1.1),
                Note(startSec: 0.104, durSec: 0.210, freq: 1174.66, amp: 0.66, bright: 1.25),
            ], totalSec: 0.32)
        case .done:
            // Crisp glassy completion chime (C6 -> G6, clean light drop)
            pcm = renderNotes([
                Note(startSec: 0.000, durSec: 0.120, freq: 1046.50, amp: 0.50, bright: 1.0),
                Note(startSec: 0.056, durSec: 0.175, freq: 1567.98, amp: 0.60, bright: 1.15),
            ], totalSec: 0.24)
        case .cancel:
            // Clean soft descending fourth (E5 -> B4, clear without sounding harsh)
            pcm = renderNotes([
                Note(startSec: 0.000, durSec: 0.115, freq: 659.25, amp: 0.55, bright: 0.75),
                Note(startSec: 0.065, durSec: 0.155, freq: 493.88, amp: 0.58, bright: 0.65),
            ], totalSec: 0.23)
        }
        return encodeWav(pcm: pcm, sampleRate: 44_100)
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
