#include "../native/VoicePCMBuffer.h"

#include <cassert>
#include <iostream>

namespace {
using saylo::VoicePCMBuffer;
using Bytes = VoicePCMBuffer::Bytes;
constexpr std::size_t ms = 32;
constexpr std::size_t chunk = 160 * ms;

Bytes pattern(std::size_t size) {
    Bytes bytes(size);
    for (std::size_t i = 0; i < size; ++i) bytes[i] = static_cast<std::uint8_t>((i * 31 + i / 251) % 253);
    return bytes;
}

void drain(VoicePCMBuffer &pcm, Bytes &out) {
    for (;;) {
        const auto bytes = pcm.drainReadyChunk(chunk);
        if (bytes.empty()) return;
        assert(bytes.size() == chunk);
        out.insert(out.end(), bytes.begin(), bytes.end());
    }
}

void checkTail(VoicePCMBuffer &pcm, Bytes &out, const Bytes &expected) {
    const auto tail = pcm.consumeTail();
    out.insert(out.end(), tail.begin(), tail.end());
    assert(out == expected);
    assert(out == pcm.fullRecording());
    assert(pcm.consumeTail().empty());
    assert(pcm.drainReadyChunk(chunk).empty());
}

void warmRelease() {
    VoicePCMBuffer pcm;
    const auto audio = pattern((320 + 380 + 45) * ms);
    pcm.appendPreRoll(audio.data(), 320 * ms);
    pcm.startRecording(true, false);
    Bytes out;
    for (std::size_t i = 320; i < 700; i += 20) {
        pcm.appendRecording(audio.data() + i * ms, 20 * ms);
        drain(pcm, out);
    }
    assert(out.size() == 4 * chunk);
    pcm.setStreamingAllowed(false);
    pcm.appendRecording(audio.data() + 700 * ms, 45 * ms);
    checkTail(pcm, out, audio); // 60 ms of unstreamed speech + 45 ms of release audio.
}

void classification() {
    VoicePCMBuffer pcm;
    const auto prefix = pattern((320 + 300) * ms);
    for (bool directive : {false, true}) {
        pcm.appendPreRoll(prefix.data(), 320 * ms);
        pcm.startRecording(true, true);
        pcm.appendRecording(prefix.data() + 320 * ms, 300 * ms);
        assert(pcm.drainReadyChunk(chunk).empty());
        Bytes out;
        if (directive) {
            const Bytes more(100 * ms, 253);
            pcm.appendRecording(more.data(), more.size());
            assert(pcm.drainReadyChunk(chunk).empty());
            auto expected = prefix;
            expected.insert(expected.end(), more.begin(), more.end());
            const auto extracted = pcm.splitDirectiveAndResetBody();
            assert(extracted == expected);
            assert(pcm.fullRecording().empty());
            const Bytes body(375 * ms, 255);
            pcm.appendRecording(body.data(), body.size());
            drain(pcm, out);
            assert(out.size() == 2 * chunk);
            checkTail(pcm, out, body);
        } else {
            pcm.setStreamingAllowed(true);
            drain(pcm, out);
            assert(out.size() == 3 * chunk);
            pcm.setStreamingAllowed(false);
            pcm.setStreamingAllowed(true);
            checkTail(pcm, out, prefix);
        }
        pcm.reset();
    }
}

void preRollAndQueuedRelease() {
    VoicePCMBuffer pcm;
    const auto idle = pattern(777 * ms);
    const Bytes latest(idle.end() - 320 * ms, idle.end());
    for (std::size_t frame : {17 * ms, idle.size()}) {
        for (std::size_t i = 0; i < idle.size(); i += frame) {
            pcm.appendPreRoll(idle.data() + i, std::min(frame, idle.size() - i));
        }
        pcm.startRecording(true, false);
        // Release wins the race with a queued chunk wake-up: all bytes belong to the tail.
        pcm.setStreamingAllowed(false);
        assert(pcm.drainReadyChunk(chunk).empty());
        Bytes out;
        checkTail(pcm, out, latest);
    }
    pcm.appendPreRoll(idle.data(), 20 * ms);
    pcm.startRecording(false, false);
    assert(pcm.fullRecording().empty());
    pcm.appendPreRoll(idle.data(), 40 * ms);
    pcm.startRecording(true, true);
    assert(pcm.fullRecording() == Bytes(idle.begin(), idle.begin() + 40 * ms));
    pcm.reset();
    assert(pcm.fullRecording().empty());
    assert(pcm.consumeTail().empty());
}

void recordingCeiling() {
    VoicePCMBuffer pcm;
    constexpr std::size_t limit = 120 * 32000;
    const auto audio = pattern(limit + 3 * chunk);
    pcm.appendPreRoll(audio.data(), 320 * ms);
    pcm.startRecording(true, false);
    Bytes out;
    constexpr std::size_t frame = 19 * ms; // straddles the cap
    for (std::size_t i = 320 * ms; i < audio.size(); i += frame) {
        pcm.appendRecording(audio.data() + i, std::min(frame, audio.size() - i));
        drain(pcm, out);
    }
    assert(out.size() == limit);
    checkTail(pcm, out, Bytes(audio.begin(), audio.begin() + limit));
    pcm.reset();
    pcm.startRecording(true, false);
    pcm.appendRecording(audio.data(), chunk);
    assert(pcm.drainReadyChunk(chunk) == Bytes(audio.begin(), audio.begin() + chunk));
}
} // namespace

int main() {
    warmRelease();
    classification();
    preRollAndQueuedRelease();
    recordingCeiling();
    std::cout << "VoicePCMBuffer checks passed\n";
}
