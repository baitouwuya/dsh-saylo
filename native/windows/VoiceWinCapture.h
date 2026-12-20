#pragma once

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <mmsystem.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <deque>
#include <functional>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace saylo {

struct CaptureResult {
    std::vector<uint8_t> fullPcm;
    std::vector<uint8_t> tailPcm;
    int durationMs = 0;
};

// 16kHz mono PCM16 WinMM waveIn capture with 320ms pre-roll, 160ms live chunks, and directive split.
class AudioCapture {
public:
    static constexpr int kSampleRate = 16000;
    static constexpr int kBytesPerMs = (kSampleRate * 2) / 1000; // 32 bytes/ms
    static constexpr int kPreRollBytes = 320 * kBytesPerMs;
    static constexpr int kChunkBytes = 160 * kBytesPerMs;
    static constexpr int kBufBytes = 20 * kBytesPerMs;           // 20 ms buffers
    static constexpr int kNumBufs = 6;
    static constexpr int kMaxCaptureBytes = 120 * 1000 * kBytesPerMs;

    std::function<void(std::vector<uint8_t>)> onAudioChunk;
    std::function<void(float)> onAudioLevel;
    std::function<void(std::string)> onCaptureError;

    ~AudioCapture() { stopStream(); }

    enum class WarmMode { Off, Smart, Always };

    void setWarmMode(const std::string &mode) {
        if (mode == "always") warmMode_ = WarmMode::Always;
        else if (mode == "off") warmMode_ = WarmMode::Off;
        else warmMode_ = WarmMode::Smart;

        if (warmMode_ == WarmMode::Always) {
            ensureStreamRunning();
        } else if (warmMode_ == WarmMode::Off && !recording_.load()) {
            stopStream();
        }
    }

    bool startRecording(bool emitChunks = true) {
        if (!ensureStreamRunning()) return false;
        std::lock_guard<std::mutex> lock(mu_);
        recorded_.clear();
        pendingChunk_.clear();
        tailAnchor_ = 0;
        emitChunks_ = emitChunks;
        if (!preRoll_.empty()) {
            recorded_.insert(recorded_.end(), preRoll_.begin(), preRoll_.end());
        }
        recording_.store(true);
        return true;
    }

    std::vector<uint8_t> splitDirective(bool emitChunksForBody = true) {
        std::lock_guard<std::mutex> lock(mu_);
        std::vector<uint8_t> directive = std::move(recorded_);
        recorded_.clear();
        pendingChunk_.clear();
        tailAnchor_ = 0;
        emitChunks_ = emitChunksForBody;
        return directive;
    }

    void beginTail() {
        std::lock_guard<std::mutex> lock(mu_);
        tailAnchor_ = recorded_.size();
        emitChunks_ = false;
    }

    CaptureResult finishRecording() {
        CaptureResult res;
        {
            std::lock_guard<std::mutex> lock(mu_);
            recording_.store(false);
            res.fullPcm = std::move(recorded_);
            if (tailAnchor_ <= res.fullPcm.size()) {
                res.tailPcm.assign(res.fullPcm.begin() + static_cast<ptrdiff_t>(tailAnchor_), res.fullPcm.end());
            }
            res.durationMs = static_cast<int>(res.fullPcm.size() / kBytesPerMs);
            recorded_.clear();
            pendingChunk_.clear();
            tailAnchor_ = 0;
        }
        if (warmMode_ == WarmMode::Off) stopStream();
        return res;
    }

    void cancelRecording() {
        {
            std::lock_guard<std::mutex> lock(mu_);
            recording_.store(false);
            recorded_.clear();
            pendingChunk_.clear();
            tailAnchor_ = 0;
            emitChunks_ = false;
        }
        if (warmMode_ == WarmMode::Off) stopStream();
    }

    void maybeIdleCooldown(uint64_t idleMs) {
        if (!recording_.load() && warmMode_ == WarmMode::Smart && running_.load() && idleMs >= 90000) {
            stopStream();
        }
    }

    static double computeRms(const std::vector<uint8_t> &pcm) {
        const size_t count = pcm.size() / 2;
        if (count == 0) return 0.0;
        const auto *s = reinterpret_cast<const int16_t *>(pcm.data());
        double sum = 0.0;
        for (size_t i = 0; i < count; ++i) {
            const double v = static_cast<double>(s[i]) / 32768.0;
            sum += v * v;
        }
        return std::sqrt(sum / static_cast<double>(count));
    }

private:
    bool ensureStreamRunning() {
        if (running_.load()) return true;
        running_.store(true);
        stopEv_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        worker_ = std::thread([this]() { captureLoop(); });
        return true;
    }

    void stopStream() {
        running_.store(false);
        recording_.store(false);
        if (stopEv_) SetEvent(stopEv_);
        if (worker_.joinable()) worker_.join();
        if (stopEv_) { CloseHandle(stopEv_); stopEv_ = nullptr; }
    }

    void captureLoop() {
        WAVEFORMATEX wf{};
        wf.wFormatTag = WAVE_FORMAT_PCM;
        wf.nChannels = 1;
        wf.nSamplesPerSec = kSampleRate;
        wf.wBitsPerSample = 16;
        wf.nBlockAlign = 2;
        wf.nAvgBytesPerSec = kSampleRate * 2;

        HANDLE dataEv = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        HWAVEIN hwi = nullptr;
        const MMRESULT rc = waveInOpen(&hwi, WAVE_MAPPER, &wf, reinterpret_cast<DWORD_PTR>(dataEv), 0, CALLBACK_EVENT);
        if (rc != MMSYSERR_NOERROR) {
            running_.store(false);
            if (dataEv) CloseHandle(dataEv);
            if (onCaptureError) onCaptureError("Windows microphone open failed (waveInOpen)");
            return;
        }

        std::vector<std::vector<uint8_t>> bufs(kNumBufs, std::vector<uint8_t>(kBufBytes));
        std::vector<WAVEHDR> hdrs(kNumBufs);
        for (int i = 0; i < kNumBufs; ++i) {
            hdrs[i] = {};
            hdrs[i].lpData = reinterpret_cast<LPSTR>(bufs[i].data());
            hdrs[i].dwBufferLength = kBufBytes;
            waveInPrepareHeader(hwi, &hdrs[i], sizeof(WAVEHDR));
            waveInAddBuffer(hwi, &hdrs[i], sizeof(WAVEHDR));
        }
        waveInStart(hwi);

        HANDLE waits[2] = {dataEv, stopEv_};
        int levelCounter = 0;
        while (running_.load()) {
            const DWORD w = WaitForMultipleObjects(2, waits, FALSE, 200);
            if (w == WAIT_OBJECT_0 + 1 || !running_.load()) break;
            for (int i = 0; i < kNumBufs && running_.load(); ++i) {
                if ((hdrs[i].dwFlags & WHDR_DONE) == 0) continue;
                const size_t nbytes = hdrs[i].dwBytesRecorded;
                if (nbytes > 0) {
                    const uint8_t *ptr = bufs[i].data();
                    if (++levelCounter >= 2) {
                        levelCounter = 0;
                        const auto *s = reinterpret_cast<const int16_t *>(ptr);
                        const size_t ns = nbytes / 2;
                        double sum = 0.0;
                        for (size_t k = 0; k < ns; ++k) {
                            const double v = static_cast<double>(s[k]) / 32768.0;
                            sum += v * v;
                        }
                        const float lvl = static_cast<float>(std::min(1.0, std::sqrt(sum / std::max<size_t>(1, ns)) * 5.0));
                        if (recording_.load() && onAudioLevel) onAudioLevel(lvl);
                    }
                    std::vector<uint8_t> emitChunk;
                    {
                        std::lock_guard<std::mutex> lock(mu_);
                        if (recording_.load()) {
                            if (recorded_.size() + nbytes <= static_cast<size_t>(kMaxCaptureBytes)) {
                                recorded_.insert(recorded_.end(), ptr, ptr + nbytes);
                            }
                            if (emitChunks_) {
                                pendingChunk_.insert(pendingChunk_.end(), ptr, ptr + nbytes);
                                if (pendingChunk_.size() >= static_cast<size_t>(kChunkBytes)) {
                                    emitChunk = std::move(pendingChunk_);
                                    pendingChunk_.clear();
                                }
                            }
                        } else {
                            preRoll_.insert(preRoll_.end(), ptr, ptr + nbytes);
                            while (preRoll_.size() > static_cast<size_t>(kPreRollBytes)) {
                                preRoll_.pop_front();
                            }
                        }
                    }
                    if (!emitChunk.empty() && onAudioChunk) {
                        onAudioChunk(std::move(emitChunk));
                    }
                }
                waveInAddBuffer(hwi, &hdrs[i], sizeof(WAVEHDR));
            }
        }

        waveInStop(hwi);
        waveInReset(hwi);
        for (int i = 0; i < kNumBufs; ++i) {
            waveInUnprepareHeader(hwi, &hdrs[i], sizeof(WAVEHDR));
        }
        waveInClose(hwi);
        if (dataEv) CloseHandle(dataEv);
        running_.store(false);
    }

    std::atomic<bool> running_{false};
    std::atomic<bool> recording_{false};
    HANDLE stopEv_ = nullptr;
    std::thread worker_;
    std::mutex mu_;
    std::deque<uint8_t> preRoll_;
    std::vector<uint8_t> recorded_;
    std::vector<uint8_t> pendingChunk_;
    size_t tailAnchor_ = 0;
    bool emitChunks_ = false;
    WarmMode warmMode_ = WarmMode::Smart;
};

} // namespace saylo
