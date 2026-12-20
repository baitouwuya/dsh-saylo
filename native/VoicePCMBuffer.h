#pragma once

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <vector>

namespace saylo {

// PCM16 mono at 16 kHz. The caller serializes capture and delivery. Pop a chunk
// only when committing it to the stream; a queued wake-up is not a delivery.
class VoicePCMBuffer {
public:
    using Bytes = std::vector<std::uint8_t>;
    static constexpr std::size_t preRollBytes = 320 * 32;
    static constexpr std::size_t maxBytes = 120 * 32000;

    void appendPreRoll(const std::uint8_t *data, std::size_t len) {
        if (len == 0) return;
        if (len > preRollBytes) {
            data += len - preRollBytes;
            len = preRollBytes;
        }
        const auto first = (std::min)(len, preRollBytes - next_);
        std::copy_n(data, first, preRoll_.begin() + next_);
        std::copy_n(data + first, len - first, preRoll_.begin());
        next_ = (next_ + len) % preRollBytes;
        filled_ = (std::min)(preRollBytes, filled_ + len);
    }

    void startRecording(bool includePreRoll, bool withholdStreaming) {
        recorded_.clear();
        if (includePreRoll) {
            if (filled_ == preRollBytes) {
                recorded_.insert(recorded_.end(), preRoll_.begin() + next_, preRoll_.end());
            }
            recorded_.insert(recorded_.end(), preRoll_.begin(), preRoll_.begin() + next_);
        }
        next_ = filled_ = deliveredOffset_ = 0;
        withheld_ = withholdStreaming;
        capped_ = false;
    }

    void appendRecording(const std::uint8_t *data, std::size_t len) {
        if (capped_ || len == 0) return;
        const auto count = (std::min)(len, maxBytes - recorded_.size());
        recorded_.insert(recorded_.end(), data, data + count);
        capped_ = recorded_.size() == maxBytes;
    }

    void setStreamingAllowed(bool allowed) { withheld_ = !allowed; }

    Bytes splitDirectiveAndResetBody() {
        Bytes directive;
        directive.swap(recorded_);
        reset();
        return directive;
    }

    Bytes drainReadyChunk(std::size_t chunkBytes) {
        if (withheld_ || chunkBytes == 0 || recorded_.size() - deliveredOffset_ < chunkBytes) return {};
        return take(chunkBytes);
    }

    Bytes consumeTail() { return take(recorded_.size() - deliveredOffset_); }
    const Bytes &fullRecording() const { return recorded_; }
    void reset() { startRecording(false, false); }

private:
    Bytes take(std::size_t count) {
        const auto begin = recorded_.begin() + deliveredOffset_;
        Bytes bytes(begin, begin + count);
        deliveredOffset_ += count;
        return bytes;
    }

    std::array<std::uint8_t, preRollBytes> preRoll_{};
    std::size_t next_ = 0;
    std::size_t filled_ = 0;
    Bytes recorded_;
    std::size_t deliveredOffset_ = 0;
    bool withheld_ = false;
    bool capped_ = false;
};

} // namespace saylo
