#pragma once

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <mmsystem.h>

#include "../VoicePCMBuffer.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstring>
#include <functional>
#include <mutex>
#include <string>
#include <system_error>
#include <thread>

namespace saylo {

struct CaptureResult {
    VoicePCMBuffer::Bytes fullPcm;
    VoicePCMBuffer::Bytes tailPcm;
    int durationMs = 0;
};

// WinMM PCM16 mono. Only the UI thread starts, stops or replaces a stream.
class AudioCapture {
public:
    static constexpr int kSampleRate = 16000;
    static constexpr int kBytesPerMs = (kSampleRate * 2) / 1000;
    static constexpr int kChunkBytes = 160 * kBytesPerMs;
    static constexpr int kBufBytes = 20 * kBytesPerMs;
    static constexpr int kNumBufs = 6;

    std::function<void()> onChunksReady;
    std::function<void(float)> onAudioLevel;
    std::function<void(UINT_PTR, std::string)> onCaptureError;

    ~AudioCapture() { stopStream(); }

    enum class WarmMode { Off, Smart, Always };

    void setWarmMode(const std::string &mode) {
        if (mode == "always") warmMode_ = WarmMode::Always;
        else if (mode == "off") warmMode_ = WarmMode::Off;
        else warmMode_ = WarmMode::Smart;

        if (warmMode_ == WarmMode::Always) ensureStreamRunning();
        else if (warmMode_ == WarmMode::Off && !recording_) stopStream();
    }

    bool startRecording(bool includePreRoll, bool withholdStreaming) {
        const bool warm = running_ && warmMode_ != WarmMode::Off;
        if (!ensureStreamRunning()) return false;
        std::lock_guard lock(mu_);
        pcm_.startRecording(warm && includePreRoll, withholdStreaming);
        recording_ = true;
        return true;
    }

    void setStreamingAllowed(bool allowed) {
        std::lock_guard lock(mu_);
        pcm_.setStreamingAllowed(allowed);
    }

    // A posted message is only a wake-up. Advance the cursor on the UI thread
    // immediately before writing the chunk, never when posting the message.
    VoicePCMBuffer::Bytes drainReadyChunk() {
        std::lock_guard lock(mu_);
        return pcm_.drainReadyChunk(kChunkBytes);
    }

    VoicePCMBuffer::Bytes splitDirective() {
        std::lock_guard lock(mu_);
        return pcm_.splitDirectiveAndResetBody();
    }

    CaptureResult finishRecording() {
        CaptureResult res;
        {
            std::lock_guard lock(mu_);
            recording_ = false;
            res.fullPcm = pcm_.fullRecording();
            res.tailPcm = pcm_.consumeTail();
            res.durationMs = static_cast<int>(res.fullPcm.size() / kBytesPerMs);
            pcm_.reset();
        }
        if (warmMode_ == WarmMode::Off) stopStream();
        return res;
    }

    void cancelRecording() {
        {
            std::lock_guard lock(mu_);
            recording_ = false;
            pcm_.reset();
        }
        if (warmMode_ == WarmMode::Off) stopStream();
    }

    void maybeIdleCooldown(uint64_t idleMs) {
        if (!recording_ && warmMode_ == WarmMode::Smart && worker_.joinable() && idleMs >= 90000) stopStream();
    }

    bool isCurrentStream(UINT_PTR id) const { return id == streamId_; }

    void stopStream() {
        running_ = false;
        if (stopEv_) SetEvent(stopEv_);
        if (worker_.joinable()) worker_.join();
        if (stopEv_) { CloseHandle(stopEv_); stopEv_ = nullptr; }
        ++streamId_;
        recording_ = false;
        pcm_.reset();
    }

    static double computeRms(const VoicePCMBuffer::Bytes &pcm) {
        return computeRms(pcm.data(), pcm.size());
    }

private:
    static double computeRms(const uint8_t *bytes, size_t size) {
        const size_t count = size / 2;
        if (count == 0) return 0.0;
        double sum = 0.0;
        for (size_t i = 0; i < count; ++i) {
            int16_t sample;
            std::memcpy(&sample, bytes + 2 * i, sizeof(sample));
            const double v = static_cast<double>(sample) / 32768.0;
            sum += v * v;
        }
        return std::sqrt(sum / static_cast<double>(count));
    }

    bool ensureStreamRunning() {
        if (running_) return true;
        // A failed worker is still joinable and still owns its stop event.
        stopStream();
        stopEv_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!stopEv_) {
            onCaptureError(streamId_, "Windows microphone stop event creation failed");
            return false;
        }
        running_ = true;
        try {
            worker_ = std::thread([this]() {
                const char *error = captureLoop();
                running_ = false;
                if (error) onCaptureError(streamId_, error);
            });
        } catch (const std::system_error &error) {
            stopStream();
            onCaptureError(streamId_, error.what());
            return false;
        }
        return true;
    }

    void appendBuffer(const uint8_t *bytes, size_t size, int &levelCounter) {
        bool ready;
        {
            std::lock_guard lock(mu_);
            if (!recording_) {
                pcm_.appendPreRoll(bytes, size);
                return;
            }
            const auto before = pcm_.fullRecording().size() / kChunkBytes;
            pcm_.appendRecording(bytes, size);
            ready = pcm_.fullRecording().size() / kChunkBytes > before;
        }
        if (ready) onChunksReady();
        if (++levelCounter == 2) {
            levelCounter = 0;
            onAudioLevel(static_cast<float>(std::min(1.0, computeRms(bytes, size) * 5.0)));
        }
    }

    const char *captureLoop() {
        WAVEFORMATEX wf{};
        wf.wFormatTag = WAVE_FORMAT_PCM;
        wf.nChannels = 1;
        wf.nSamplesPerSec = kSampleRate;
        wf.wBitsPerSample = 16;
        wf.nBlockAlign = 2;
        wf.nAvgBytesPerSec = kSampleRate * 2;

        HANDLE dataEv = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        if (!dataEv) return "Windows microphone data event creation failed";
        HWAVEIN hwi = nullptr;
        if (waveInOpen(&hwi, WAVE_MAPPER, &wf, reinterpret_cast<DWORD_PTR>(dataEv), 0, CALLBACK_EVENT) != MMSYSERR_NOERROR) {
            CloseHandle(dataEv);
            return "Windows microphone open failed (waveInOpen)";
        }

        uint8_t bufs[kNumBufs][kBufBytes];
        WAVEHDR hdrs[kNumBufs]{};
        const char *error = nullptr;
        for (int i = 0; i < kNumBufs; ++i) {
            hdrs[i].lpData = reinterpret_cast<LPSTR>(bufs[i]);
            hdrs[i].dwBufferLength = kBufBytes;
            if (waveInPrepareHeader(hwi, &hdrs[i], sizeof(WAVEHDR)) != MMSYSERR_NOERROR ||
                waveInAddBuffer(hwi, &hdrs[i], sizeof(WAVEHDR)) != MMSYSERR_NOERROR) {
                error = "Windows microphone buffer setup failed";
                break;
            }
        }
        if (!error && waveInStart(hwi) != MMSYSERR_NOERROR) error = "Windows microphone start failed";

        HANDLE waits[2] = {stopEv_, dataEv};
        int levelCounter = 0;
        int next = 0;
        while (!error && running_) {
            const DWORD w = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
            if (w == WAIT_OBJECT_0) break;
            if (w != WAIT_OBJECT_0 + 1) { error = "Windows microphone wait failed"; break; }
            // WinMM can signal once for multiple completed buffers, including across wraparound.
            while (running_ && (hdrs[next].dwFlags & WHDR_DONE)) {
                if (hdrs[next].dwBytesRecorded) appendBuffer(bufs[next], hdrs[next].dwBytesRecorded, levelCounter);
                if (waveInAddBuffer(hwi, &hdrs[next], sizeof(WAVEHDR)) != MMSYSERR_NOERROR) {
                    error = "Windows microphone buffer submission failed";
                    break;
                }
                next = (next + 1) % kNumBufs;
            }
        }

        waveInReset(hwi);
        for (auto &hdr : hdrs) {
            if (hdr.dwFlags & WHDR_PREPARED) waveInUnprepareHeader(hwi, &hdr, sizeof(WAVEHDR));
        }
        waveInClose(hwi);
        CloseHandle(dataEv);
        return error;
    }

    std::atomic<bool> running_{false};
    bool recording_ = false;
    WarmMode warmMode_ = WarmMode::Smart;
    UINT_PTR streamId_ = 0;
    HANDLE stopEv_ = nullptr;
    std::mutex mu_;
    VoicePCMBuffer pcm_;
    std::thread worker_;
};

} // namespace saylo
