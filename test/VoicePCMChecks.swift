import Foundation

// Run with VoiceCapture.swift, without opening a microphone.
@main struct VoicePCMChecks {
    static func main() {
        let store = VoicePCM()
        store.append(Data(repeating: 1, count: 16000), level: 0)
        store.begin()
        precondition(!store.acceptsRelease(held: 0.5))
        store.append(Data(repeating: 2, count: 6998), level: 0.5)
        precondition(!store.acceptsRelease(held: 0.5))
        store.append(Data([2, 2]), level: 0.5)
        precondition(!store.acceptsRelease(held: 0.21))
        precondition(store.acceptsRelease(held: 0.221))
        store.append(Data(repeating: 3, count: 5120), level: 0.25)
        let bytes = store.finish()
        precondition(bytes == Data(repeating: 1, count: 12800) + Data(repeating: 2, count: 7000) + Data(repeating: 3, count: 5120))
        store.begin()
        precondition(!store.acceptsRelease(held: 0.5))
        precondition(store.finish() == bytes.suffix(12800))
        store.begin(preRoll: false)
        store.append(Data([4, 4]), level: 0)
        precondition(store.finish() == Data([4, 4])) // approvals exclude audio from before the gesture
        store.discard()
        store.begin()
        precondition(store.finish().isEmpty)
        print("PCM pre-roll, tail and short-hold checks passed")
    }
}
