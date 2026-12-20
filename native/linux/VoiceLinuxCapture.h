#pragma once

#include <QByteArray>
#include <QObject>
#include <QTimer>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <deque>
#include <functional>
#include <mutex>
#include <thread>
#include <vector>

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
    static constexpr int kPreRollBytes = 320 * kBytesPerMs;      // 320 ms
    static constexpr int kChunkBytes = 160 * kBytesPerMs;        // 160 ms
    static constexpr int kReadBytes = 20 * kBytesPerMs;          // 20 ms low-latency frames
    static constexpr int kMaxCaptureBytes = 120 * 1000 * kBytesPerMs;

    explicit AudioCapture(QObject *parent = nullptr) : QObject(parent) {
        smartIdleTimer_.setSingleShot(true);
        connect(&smartIdleTimer_, &QTimer::timeout, this, [this]() {
            if (!recording_.load() && warmMode_ == WarmMode::Smart) {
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
            ensureStreamRunning();
        } else if (warmMode_ == WarmMode::Off && !recording_.load()) {
            smartIdleTimer_.stop();
            stopStream();
        }
    }

    bool startRecording(bool emitChunks = true) {
        smartIdleTimer_.stop();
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

    // Split currently recorded audio as directive and keep recording seamlessly for the body.
    QByteArray splitDirective(bool emitChunksForBody = true) {
        std::lock_guard<std::mutex> lock(mu_);
        QByteArray directive(recorded_.data(), static_cast<int>(recorded_.size()));
        recorded_.clear();
        pendingChunk_.clear();
        tailAnchor_ = 0;
        emitChunks_ = emitChunksForBody;
        return directive;
    }

    void stopAfterTail(int tailMs, std::function<void(CaptureResult)> onDone) {
        {
            std::lock_guard<std::mutex> lock(mu_);
            tailAnchor_ = recorded_.size();
            emitChunks_ = false;
        }
        const int waitMs = std::max(0, tailMs);
        QTimer::singleShot(waitMs, this, [this, onDone = std::move(onDone)]() {
            CaptureResult res;
            {
                std::lock_guard<std::mutex> lock(mu_);
                recording_.store(false);
                res.fullPcm = QByteArray(recorded_.data(), static_cast<int>(recorded_.size()));
                if (tailAnchor_ <= recorded_.size()) {
                    const size_t tailLen = recorded_.size() - tailAnchor_;
                    res.tailPcm = QByteArray(recorded_.data() + tailAnchor_, static_cast<int>(tailLen));
                }
                res.durationMs = static_cast<int>(recorded_.size() / kBytesPerMs);
                recorded_.clear();
                pendingChunk_.clear();
                tailAnchor_ = 0;
            }
            scheduleIdleCooldown();
            onDone(std::move(res));
        });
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
        scheduleIdleCooldown();
    }

    static double computeRms(const QByteArray &pcm) {
        const int count = pcm.size() / 2;
        if (count <= 0) return 0.0;
        const auto *samples = reinterpret_cast<const int16_t *>(pcm.constData());
        double sum = 0.0;
        for (int i = 0; i < count; ++i) {
            const double v = static_cast<double>(samples[i]) / 32768.0;
            sum += v * v;
        }
        return std::sqrt(sum / count);
    }

private:
    bool ensureStreamRunning() {
        if (running_.load()) return true;
        running_.store(true);
        worker_ = std::thread([this]() { captureLoop(); });
        return true;
    }

    void stopStream() {
        running_.store(false);
        recording_.store(false);
        if (worker_.joinable()) {
            worker_.join();
        }
    }

    void scheduleIdleCooldown() {
        if (warmMode_ == WarmMode::Off) {
            stopStream();
        } else if (warmMode_ == WarmMode::Smart) {
            smartIdleTimer_.start(90 * 1000);
        }
    }

    void captureLoop() {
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
            running_.store(false);
            const QString msg = QStringLiteral("PipeWire/PulseAudio capture failed: %1")
                                    .arg(QString::fromUtf8(pa_strerror(err)));
            QMetaObject::invokeMethod(this, [this, msg]() { if (onCaptureError) onCaptureError(msg); }, Qt::QueuedConnection);
            return;
        }

        std::vector<char> buf(kReadBytes);
        int levelCounter = 0;
        while (running_.load()) {
            if (pa_simple_read(pa, buf.data(), buf.size(), &err) < 0) {
                const QString msg = QStringLiteral("Audio read failed: %1")
                                        .arg(QString::fromUtf8(pa_strerror(err)));
                QMetaObject::invokeMethod(this, [this, msg]() { if (onCaptureError) onCaptureError(msg); }, Qt::QueuedConnection);
                break;
            }

            // Compute instantaneous level every ~40ms for the Dynamic Island waveform.
            if (++levelCounter >= 2) {
                levelCounter = 0;
                const auto *s = reinterpret_cast<const int16_t *>(buf.data());
                const int n = static_cast<int>(buf.size() / 2);
                double sum = 0.0;
                for (int i = 0; i < n; ++i) {
                    const double v = static_cast<double>(s[i]) / 32768.0;
                    sum += v * v;
                }
                const float lvl = static_cast<float>(std::min(1.0, std::sqrt(sum / std::max(1, n)) * 5.0));
                if (recording_.load()) {
                    QMetaObject::invokeMethod(this, [this, lvl]() { if (onAudioLevel) onAudioLevel(lvl); }, Qt::QueuedConnection);
                }
            }

            QByteArray emitChunk;
            {
                std::lock_guard<std::mutex> lock(mu_);
                if (recording_.load()) {
                    if (recorded_.size() + buf.size() <= static_cast<size_t>(kMaxCaptureBytes)) {
                        recorded_.insert(recorded_.end(), buf.begin(), buf.end());
                    }
                    if (emitChunks_) {
                        pendingChunk_.insert(pendingChunk_.end(), buf.begin(), buf.end());
                        if (pendingChunk_.size() >= static_cast<size_t>(kChunkBytes)) {
                            emitChunk = QByteArray(pendingChunk_.data(), static_cast<int>(pendingChunk_.size()));
                            pendingChunk_.clear();
                        }
                    }
                } else {
                    preRoll_.insert(preRoll_.end(), buf.begin(), buf.end());
                    while (preRoll_.size() > static_cast<size_t>(kPreRollBytes)) {
                        preRoll_.pop_front();
                    }
                }
            }
            if (!emitChunk.isEmpty()) {
                QMetaObject::invokeMethod(
                    this,
                    [this, chunk = std::move(emitChunk)]() mutable { if (onAudioChunk) onAudioChunk(std::move(chunk)); },
                    Qt::QueuedConnection
                );
            }
        }

        pa_simple_free(pa);
        running_.store(false);
    }

    std::atomic<bool> running_{false};
    std::atomic<bool> recording_{false};
    std::thread worker_;
    std::mutex mu_;
    std::deque<char> preRoll_;
    std::vector<char> recorded_;
    std::vector<char> pendingChunk_;
    size_t tailAnchor_ = 0;
    bool emitChunks_ = false;
    WarmMode warmMode_ = WarmMode::Smart;
    QTimer smartIdleTimer_;
};

} // namespace saylo
