#pragma once

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <mmsystem.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <thread>
#include <vector>

namespace saylo {

// Warm 48kHz wooden-glass acoustic studio earcons played directly via WinMM waveOut.
class SoundCues {
public:
    enum class Cue { Ready, Directive, Done, Cancel, Error };
    bool enabled = true;

    void play(Cue cue) {
        if (!enabled) return;
        std::vector<int16_t> pcm = synth(cue);
        if (pcm.empty()) return;
        std::thread([samples = std::move(pcm)]() {
            WAVEFORMATEX wf{};
            wf.wFormatTag = WAVE_FORMAT_PCM;
            wf.nChannels = 1;
            wf.nSamplesPerSec = kSampleRate;
            wf.wBitsPerSample = 16;
            wf.nBlockAlign = 2;
            wf.nAvgBytesPerSec = kSampleRate * 2;

            HANDLE ev = CreateEventW(nullptr, FALSE, FALSE, nullptr);
            HWAVEOUT hwo = nullptr;
            if (waveOutOpen(&hwo, WAVE_MAPPER, &wf, reinterpret_cast<DWORD_PTR>(ev), 0, CALLBACK_EVENT) != MMSYSERR_NOERROR) {
                if (ev) CloseHandle(ev);
                return;
            }
            WAVEHDR hdr{};
            hdr.lpData = reinterpret_cast<LPSTR>(const_cast<int16_t *>(samples.data()));
            hdr.dwBufferLength = static_cast<DWORD>(samples.size() * sizeof(int16_t));
            if (waveOutPrepareHeader(hwo, &hdr, sizeof(hdr)) == MMSYSERR_NOERROR) {
                waveOutWrite(hwo, &hdr, sizeof(hdr));
                while ((hdr.dwFlags & WHDR_DONE) == 0) {
                    if (WaitForSingleObject(ev, 500) != WAIT_OBJECT_0) break;
                }
                waveOutUnprepareHeader(hwo, &hdr, sizeof(hdr));
            }
            waveOutClose(hwo);
            if (ev) CloseHandle(ev);
        }).detach();
    }

private:
    static constexpr int kSampleRate = 48000;
    static constexpr double kPi = 3.14159265358979323846;

    struct ToneNote {
        double freq, startSec, durSec, amp, decay, overtone;
    };

    static std::vector<int16_t> renderNotes(const std::vector<ToneNote> &notes) {
        double totalSec = 0.0;
        for (const auto &n : notes) totalSec = std::max(totalSec, n.startSec + n.durSec);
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
                const double body = std::sin(2.0 * kPi * n.freq * t)
                    + n.overtone * std::exp(-n.decay * 1.9 * t) * std::sin(4.0 * kPi * n.freq * t)
                    + (n.overtone * 0.25) * std::exp(-n.decay * 3.2 * t) * std::sin(6.0 * kPi * n.freq * t);
                mix[static_cast<size_t>(startIdx + i)] += body * env * n.amp;
            }
        }
        std::vector<int16_t> out(static_cast<size_t>(totalSamples));
        for (int i = 0; i < totalSamples; ++i) {
            out[static_cast<size_t>(i)] = static_cast<int16_t>(std::clamp(mix[static_cast<size_t>(i)], -0.95, 0.95) * 32767.0);
        }
        return out;
    }

    static std::vector<int16_t> synth(Cue cue) {
        switch (cue) {
            case Cue::Ready:
                return renderNotes({{659.25, 0.0, 0.085, 0.20, 26.0, 0.16}, {987.77, 0.042, 0.130, 0.22, 20.0, 0.14}});
            case Cue::Directive:
                return renderNotes({{783.99, 0.0, 0.095, 0.18, 22.0, 0.22}, {1174.66, 0.046, 0.155, 0.20, 16.0, 0.20}});
            case Cue::Done:
                return renderNotes({{880.00, 0.0, 0.090, 0.18, 24.0, 0.14}, {1318.51, 0.048, 0.165, 0.21, 15.0, 0.16}});
            case Cue::Cancel:
                return renderNotes({{659.25, 0.0, 0.070, 0.14, 30.0, 0.10}, {493.88, 0.038, 0.105, 0.13, 24.0, 0.08}});
            case Cue::Error:
                return renderNotes({{329.63, 0.0, 0.095, 0.18, 22.0, 0.12}, {261.63, 0.070, 0.130, 0.18, 18.0, 0.10}});
        }
        return {};
    }
};

} // namespace saylo
