import AppKit
import Foundation

// Uses authentic macOS studio-recorded system sounds (Apple Dictation / Siri / AirPods)
// instead of synthetic sine-wave beeps for an organic, native Apple feel.
@MainActor final class VoiceSound {
    enum Cue { case ready, directive, done, cancel }

    private static let coreAudioDir = "/System/Library/Components/CoreAudio.component/Contents/SharedSupport/SystemSounds/system/"

    var enabled = true
    private var cache: [Cue: NSSound] = [:]
    private var activeSound: NSSound?

    func play(_ cue: Cue) {
        guard enabled else { return }
        guard let template = load(cue), let sound = template.copy() as? NSSound else { return }
        activeSound?.stop()
        sound.volume = Self.volume(for: cue)
        activeSound = sound
        sound.play()
    }

    private func load(_ cue: Cue) -> NSSound? {
        if let cached = cache[cue] { return cached }
        for path in Self.candidates(for: cue) {
            if FileManager.default.fileExists(atPath: path),
               let sound = NSSound(contentsOfFile: path, byReference: true) {
                cache[cue] = sound
                return sound
            }
        }
        if let named = NSSound(named: NSSound.Name(Self.fallbackName(for: cue))) {
            cache[cue] = named
            return named
        }
        return nil
    }

    private static func candidates(for cue: Cue) -> [String] {
        switch cue {
        case .ready:
            return [coreAudioDir + "begin_record.caf", "/System/Library/Sounds/Tink.aiff"]
        case .directive:
            return [coreAudioDir + "mic_unmute.caf", "/System/Library/Sounds/Pop.aiff"]
        case .done:
            return [coreAudioDir + "acknowledgment_sent.caf", "/System/Library/Sounds/Tink.aiff"]
        case .cancel:
            return [coreAudioDir + "end_record.caf", "/System/Library/Sounds/Morse.aiff"]
        }
    }

    private static func fallbackName(for cue: Cue) -> String {
        switch cue {
        case .ready, .done: return "Tink"
        case .directive: return "Pop"
        case .cancel: return "Morse"
        }
    }

    private static func volume(for cue: Cue) -> Float {
        switch cue {
        case .ready: return 0.65
        case .directive: return 0.72
        case .done: return 0.52
        case .cancel: return 0.56
        }
    }
}
