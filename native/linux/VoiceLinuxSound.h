#pragma once

#include <pulse/simple.h>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <thread>
#include <vector>

namespace saylo {

// Crisp, subtle acoustic studio chimes (warm soft-marimba / frosted-glass envelope)
// played directly through PipeWire/PulseAudio with zero subprocess latency.
class SoundCues {
public:
    enum class Cue {
        Ready,
        Directive,
        Done,
        Cancel,
        Error,
    };

    bool enabled = true;

    void play(Cue cue) {
        if (!enabled) return;
        std::vector<int16_t> pcm = synth(cue);
        if (pcm.empty()) return;
        std::thread([samples = std::move(pcm)]() {
            pa_sample_spec ss{};
            ss.format = PA_SAMPLE_S16LE;
            ss.rate = kSampleRate;
            ss.channels = 1;
            int err = 0;
            pa_simple *pa = pa_simple_new(
                nullptr, "DSH-Saylo", PA_STREAM_PLAYBACK, nullptr, "Earcon", &ss, nullptr, nullptr, &err
            );
            if (!pa) return;
            pa_simple_write(pa, samples.data(), samples.size() * sizeof(int16_t), &err);
            pa_simple_drain(pa, &err);
            pa_simple_free(pa);
        }).detach();
    }

private:
    static constexpr int kSampleRate = 48000;
    static constexpr double kPi = 3.14159265358979323846;

    struct ToneNote {
        double freq;
        double startSec;
        double durSec;
        double amp;
        double decay;
        double overtone;
    };

    static std::vector<int16_t> renderNotes(const std::vector<ToneNote> &notes) {
        double totalSec = 0.0;
        for (const auto &n : notes) {
            totalSec = std::max(totalSec, n.startSec + n.durSec);
        }
        const int totalSamples = static_cast<int>(totalSec * kSampleRate) + 480;
        std::vector<double> mix(static_cast<size_t>(totalSamples), 0.0);

        for (const auto &n : notes) {
            const int startIdx = static_cast<int>(n.startSec * kSampleRate);
            const int len = static_cast<int>(n.durSec * kSampleRate);
            const double attackSec = 0.0045;
            for (int i = 0; i < len && (startIdx + i) < totalSamples; ++i) {
                const double t = static_cast<double>(i) / kSampleRate;
                const double attack = t < attackSec ? 0.5 * (1.0 - std::cos(kPi * t / attackSec)) : 1.0;
                const double release = (i > len - 320) ? static_cast<double>(len - i) / 320.0 : 1.0;
                const double env = attack * release * std::exp(-n.decay * t);
                // Warm fundamental + gentle woody 2nd harmonic + airy soft 3rd harmonic that fades quickly.
                const double body = std::sin(2.0 * kPi * n.freq * t)
                    + n.overtone * std::exp(-n.decay * 1.9 * t) * std::sin(4.0 * kPi * n.freq * t)
                    + (n.overtone * 0.25) * std::exp(-n.decay * 3.2 * t) * std::sin(6.0 * kPi * n.freq * t);
                mix[static_cast<size_t>(startIdx + i)] += body * env * n.amp;
            }
        }

        std::vector<int16_t> out(static_cast<size_t>(totalSamples));
        for (int i = 0; i < totalSamples; ++i) {
            const double clamped = std::clamp(mix[static_cast<size_t>(i)], -0.95, 0.95);
            out[static_cast<size_t>(i)] = static_cast<int16_t>(clamped * 32767.0);
        }
        return out;
    }

    static std::vector<int16_t> synth(Cue cue) {
        switch (cue) {
            case Cue::Ready:
                // Soft rising wooden-glass two-note pop (Apple begin_record feel)
                return renderNotes({
                    {659.25, 0.000, 0.085, 0.20, 26.0, 0.16}, // E5
                    {987.77, 0.042, 0.130, 0.22, 20.0, 0.14}, // B5
                });
            case Cue::Directive:
                // Airy crystalline sparkle pair
                return renderNotes({
                    {783.99, 0.000, 0.095, 0.18, 22.0, 0.22}, // G5
                    {1174.66, 0.046, 0.155, 0.20, 16.0, 0.20}, // D6
                });
            case Cue::Done:
                // Warm, crisp positive chime (acknowledgment_sent feel)
                return renderNotes({
                    {880.00, 0.000, 0.090, 0.18, 24.0, 0.14},  // A5
                    {1318.51, 0.048, 0.165, 0.21, 15.0, 0.16}, // E6
                });
            case Cue::Cancel:
                // Gentle muted descending tap (end_record feel)
                return renderNotes({
                    {659.25, 0.000, 0.070, 0.14, 30.0, 0.10}, // E5
                    {493.88, 0.038, 0.105, 0.13, 24.0, 0.08}, // B4
                });
            case Cue::Error:
                // Subtle low double-tap
                return renderNotes({
                    {329.63, 0.000, 0.095, 0.18, 22.0, 0.12}, // E4
                    {261.63, 0.070, 0.130, 0.18, 18.0, 0.10}, // C4
                });
        }
        return {};
    }
};

} // namespace saylo
