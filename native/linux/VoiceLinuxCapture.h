#pragma once

#include "../VoicePCMBuffer.h"

#include <QByteArray>
#include <QObject>
#include <QString>
#include <QTimer>
#include <QtEndian>
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <functional>
#include <mutex>
#include <thread>

#include <pulse/error.h>
#include <pulse/simple.h>

namespace saylo {

struct CaptureResult {
    QByteArray fullPcm;
    QByteArray tailPcm;
    int durationMs = 0;
};

class AudioCapture : public QObject {
public:
    std::function<void(QByteArray)> onAudioChunk;
    std::function<void(float)> onAudioLevel;
    std::function<void(QString)> onCaptureError;
    static constexpr int kSampleRate = 16000;
    static constexpr int kBytesPerMs = (kSampleRate * 2) / 1000; // 32 bytes/ms
    static constexpr int kChunkBytes = 160 * kBytesPerMs;        // 160 ms
    static constexpr int kReadBytes = 20 * kBytesPerMs;          // 20 ms low-latency frames

    explicit AudioCapture(QObject *parent = nullptr) : QObject(parent) {
        smartIdleTimer_.setSingleShot(true);
        connect(&smartIdleTimer_, &QTimer::timeout, this, [this]() {
            if (!recording_ && warmMode_ == WarmMode::Smart) {
                stopStream();
            }
        });
    }

    ~AudioCapture() override {
        stopStream();
    }

    enum class WarmMode { Off, Smart, Always };

    void setWarmMode(const QString &mode) {
        if (mode == QStringLiteral("always")) warmMode_ = WarmMode::Always;
        else if (mode == QStringLiteral("off")) warmMode_ = WarmMode::Off;
        else warmMode_ = WarmMode::Smart;

        if (warmMode_ == WarmMode::Always) {
            smartIdleTimer_.stop();
            if (!recording_) ensureStreamRunning();
        } else if (warmMode_ == WarmMode::Off && !recording_) {
            smartIdleTimer_.stop();
            stopStream();
        }
    }

    void startRecording(bool includePreRoll, bool withholdStreaming) {
        smartIdleTimer_.stop();
        const bool warm = running_.load() && warmMode_ != WarmMode::Off;
        ensureStreamRunning();
        std::lock_guard lock(mu_);
        pcm_.startRecording(warm && includePreRoll, withholdStreaming);
        recording_ = true;
    }

    void setStreamingAllowed(bool allowed) {
        {
            std::lock_guard lock(mu_);
            pcm_.setStreamingAllowed(allowed);
        }
        if (allowed) drainChunks();
    }

    QByteArray splitDirective() {
        std::lock_guard lock(mu_);
        return toByteArray(pcm_.splitDirectiveAndResetBody());
    }

    CaptureResult finishRecording() {
        CaptureResult result;
        {
            std::lock_guard lock(mu_);
            recording_ = false;
            result.fullPcm = toByteArray(pcm_.fullRecording());
            result.tailPcm = toByteArray(pcm_.consumeTail());
            result.durationMs = static_cast<int>(result.fullPcm.size() / kBytesPerMs);
            pcm_.reset();
        }
        scheduleIdleCooldown();
        return result;
    }

    void cancelRecording() {
        {
            std::lock_guard lock(mu_);
            recording_ = false;
            pcm_.reset();
        }
        scheduleIdleCooldown();
    }

    static double computeRms(const QByteArray &pcm) {
        const qsizetype count = pcm.size() / 2;
        if (count <= 0) return 0.0;
        double sum = 0.0;
        for (qsizetype i = 0; i < count; ++i) {
            const double v = qFromLittleEndian<qint16>(pcm.constData() + 2 * i) / 32768.0;
            sum += v * v;
        }
        return std::sqrt(sum / count);
    }

private:
    static QByteArray toByteArray(const VoicePCMBuffer::Bytes &bytes) {
        return QByteArray(reinterpret_cast<const char *>(bytes.data()), static_cast<qsizetype>(bytes.size()));
    }

    // Only the Qt thread advances the cursor, immediately before synchronous emission.
    // If key-up beats a queued wake-up, the unpopped bytes go into consumeTail().
    void drainChunks() {
        if (!onAudioChunk) return;
        for (;;) {
            VoicePCMBuffer::Bytes chunk;
            {
                std::lock_guard lock(mu_);
                if (!recording_) return;
                chunk = pcm_.drainReadyChunk(kChunkBytes);
            }
            if (chunk.empty()) return;
            onAudioChunk(toByteArray(chunk));
        }
    }

    void ensureStreamRunning() {
        if (running_.load()) return;
        // A failed PulseAudio open/read leaves a finished but still joinable thread.
        if (worker_.joinable()) worker_.join();
        pcm_.reset();
        running_.store(true);
        worker_ = std::thread([this, stream = ++streamId_]() { captureLoop(stream); });
    }

    void stopStream() {
        running_.store(false);
        if (worker_.joinable()) worker_.join();
        ++streamId_;
    }

    void reportFailure(quint64 stream, const QString &message) {
        running_.store(false);
        QMetaObject::invokeMethod(this, [this, stream, message]() {
            if (stream == streamId_ && onCaptureError) onCaptureError(message);
        }, Qt::QueuedConnection);
    }

    void scheduleIdleCooldown() {
        if (warmMode_ == WarmMode::Off) {
            stopStream();
        } else if (warmMode_ == WarmMode::Smart) {
            smartIdleTimer_.start(90 * 1000);
        }
    }

    void captureLoop(quint64 stream) {
        pa_sample_spec ss{};
        ss.format = PA_SAMPLE_S16LE;
        ss.rate = kSampleRate;
        ss.channels = 1;

        pa_buffer_attr attr{};
        attr.maxlength = static_cast<uint32_t>(-1);
        attr.fragsize = kReadBytes;

        int err = 0;
        pa_simple *pa = pa_simple_new(
            nullptr,
            "DSH-Saylo",
            PA_STREAM_RECORD,
            nullptr,
            "Voice Input",
            &ss,
            nullptr,
            &attr,
            &err
        );
        if (!pa) {
            const QString msg = QStringLiteral("PipeWire/PulseAudio capture failed: %1")
                                    .arg(QString::fromUtf8(pa_strerror(err)));
            reportFailure(stream, msg);
            return;
        }

        std::array<std::uint8_t, kReadBytes> buf;
        int levelCounter = 0;
        while (running_.load()) {
            if (pa_simple_read(pa, buf.data(), buf.size(), &err) < 0) {
                const QString msg = QStringLiteral("Audio read failed: %1")
                                        .arg(QString::fromUtf8(pa_strerror(err)));
                reportFailure(stream, msg);
                break;
            }

            {
                std::lock_guard lock(mu_);
                if (!recording_) {
                    pcm_.appendPreRoll(buf.data(), buf.size());
                    continue;
                }
                pcm_.appendRecording(buf.data(), buf.size());
            }

            // Coalesce chunk wake-ups with the ~40 ms Dynamic Island level updates.
            if (++levelCounter >= 2) {
                levelCounter = 0;
                const auto frame = QByteArray::fromRawData(reinterpret_cast<const char *>(buf.data()), kReadBytes);
                const float level = static_cast<float>(std::min(1.0, computeRms(frame) * 5.0));
                QMetaObject::invokeMethod(this, [this, level]() {
                    if (recording_ && onAudioLevel) onAudioLevel(level);
                    drainChunks();
                }, Qt::QueuedConnection);
            }
        }

        pa_simple_free(pa);
        running_.store(false);
    }

    std::atomic<bool> running_{false};
    quint64 streamId_ = 0;
    std::thread worker_;
    std::mutex mu_;
    bool recording_ = false;
    VoicePCMBuffer pcm_;
    WarmMode warmMode_ = WarmMode::Smart;
    QTimer smartIdleTimer_;
};

} // namespace saylo
