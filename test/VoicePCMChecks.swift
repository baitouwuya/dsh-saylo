import AVFoundation
import Foundation

// Run with VoiceCapture.swift, without opening a microphone.
@main struct VoicePCMChecks {
    static func main() throws {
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
        store.begin(preRoll: false)
        store.append(Data(repeating: 5, count: 12_798), level: 0)
        precondition(store.drainChunk() == nil)
        store.append(Data([5, 5]), level: 0)
        let chunk = store.drainChunk()
        precondition(chunk?.count == 12_800 && store.drainChunk() == nil)
        store.append(Data([6, 6]), level: 0)
        let result = store.finishWithTail()
        precondition(result.tail == Data([6, 6]) && result.full == chunk! + result.tail)
        checkDeferredDictation()
        checkDirectiveIsolation()
        try checkConverterReuse()
        print("PCM pre-roll, short-hold, chunk/tail conservation, directive isolation and converter reuse checks passed")
    }

    private static func checkConverterReuse() throws {
        let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 2, interleaved: false)!
        let converter = VoiceTapConverter(format: format, useAec: true)!
        let input = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 6_400)!
        let store = VoicePCM()
        store.begin()
        func convert(_ sample: Int16, frames: AVAudioFrameCount) throws -> Bool {
            input.frameLength = frames
            input.int16ChannelData![0].update(repeating: sample, count: Int(frames))
            input.int16ChannelData![1].update(repeating: -sample, count: Int(frames))
            return try converter.convert(AVReadOnlyAudioPCMBuffer(copying: input), into: store)
        }
        let first = try convert(0x0101, frames: 6_400)
        guard let chunk = store.drainChunk() else {
            fatalError("No complete chunk after conversion: \(input.frameLength) frames in, \(store.finish().count) bytes stored")
        }
        let second = try convert(0x0202, frames: 240)
        let result = store.finishWithTail()
        precondition(first && !second)
        precondition(chunk == Data(repeating: 1, count: 12_800) && result.tail == Data(repeating: 2, count: 480))
        precondition(result.full == chunk + result.tail)
    }

    private static func checkDeferredDictation() {
        let store = VoicePCM()
        let warm = Data(repeating: 1, count: VoicePCM.historyBytes)
        let pending = Data(repeating: 2, count: 8_000)
        let body = Data(repeating: 3, count: 16_000)
        let tail = Data([4, 4])
        store.append(warm, level: 0)
        store.begin(deferChunks: true)
        precondition(store.drainChunk() == nil)
        store.append(pending, level: 0)
        precondition(store.drainChunk() == nil)
        let prefix = store.drainChunk(confirmDictation: true)!
        precondition(prefix == warm + pending && store.drainChunk() == nil)
        store.append(body, level: 0)
        let chunk = store.drainChunk()!
        store.append(tail, level: 0)
        let result = store.finishWithTail()
        precondition(result.full == warm + pending + body + tail)
        precondition(result.full == prefix + chunk + result.tail && result.tail == tail)

        // A cold tap can resolve before a normal chunk is full.
        store.begin(preRoll: false, deferChunks: true)
        store.append(pending, level: 0)
        precondition(store.drainChunk(confirmDictation: true) == pending)
        precondition(store.finishWithTail().tail.isEmpty)
    }

    private static func checkDirectiveIsolation() {
        let store = VoicePCM()
        let warm = Data(repeating: 1, count: VoicePCM.historyBytes)
        let pending = Data(repeating: 2, count: 11_200)
        let directive = Data(repeating: 3, count: 32_000)
        let body = Data(repeating: 4, count: 14_400)
        let tail = Data(repeating: 5, count: 480)
        store.append(warm, level: 0)
        store.begin(deferChunks: true)
        store.append(pending, level: 0)
        precondition(store.drainChunk() == nil)
        store.append(directive, level: 0)
        precondition(store.drainChunk() == nil)
        precondition(store.splitDirective() == warm + pending + directive)
        precondition(store.drainChunk() == nil && !store.acceptsRelease(held: 1))
        store.append(body, level: 0)
        let chunk = store.drainChunk()!
        store.append(tail, level: 0)
        let result = store.finishWithTail()
        precondition(chunk == body && result.tail == tail)
        precondition(result.full == body + tail && result.full == chunk + result.tail)

        // A selection directive finishes without ever entering the body stream.
        store.begin(preRoll: false, deferChunks: true)
        store.append(directive, level: 0)
        precondition(store.drainChunk() == nil)
        let selection = store.finishWithTail()
        precondition(selection.full == directive && selection.tail == directive)
    }
}
