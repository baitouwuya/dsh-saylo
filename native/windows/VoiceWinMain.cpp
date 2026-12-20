#include "VoiceWinCapture.h"
#include "VoiceWinClipboard.h"
#include "VoiceWinInput.h"
#include "VoiceWinJson.h"
#include "VoiceWinPanel.h"
#include "VoiceWinSound.h"

#include <atomic>
#include <cstdio>
#include <mutex>
#include <queue>
#include <string>
#include <thread>
#include <vector>

using namespace saylo;

namespace {

constexpr UINT WM_SAYLO_HOST_MSG = WM_APP + 1;
constexpr UINT WM_SAYLO_AUDIO_CHUNK = WM_APP + 2;
constexpr UINT WM_SAYLO_AUDIO_LEVEL = WM_APP + 3;
constexpr UINT WM_SAYLO_AUDIO_ERROR = WM_APP + 4;
constexpr UINT WM_SAYLO_STDIN_EOF = WM_APP + 5;

constexpr UINT_PTR kTimerHoldThreshold = 201;
constexpr UINT_PTR kTimerReadyCue = 202;
constexpr UINT_PTR kTimerFinishTail = 203;
constexpr UINT_PTR kTimerIdleCooldown = 204;

struct Settings {
    bool enabled = true;
    bool floatingWidget = true;
    bool soundCues = true;
    bool holdDirective = true;
    bool cancelEmptyDirective = true;
    bool voiceApproval = true;
    std::string historyHotkey = "double_right_control";
    std::string pttHotkey = "right_control";
    std::string triggerMode = "toggle";
    std::string secondaryHotkey = "off";
    std::string secondaryAction = "agent";
    std::string secondaryTriggerMode = "hold";
    std::string micWarmMode = "smart";
};

class VoiceWinBridge {
public:
    static VoiceWinBridge *instance;

    bool init(HINSTANCE hInst) {
        instance = this;
        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = msgWndProc;
        wc.hInstance = hInst;
        wc.lpszClassName = L"DshSayloWinBridge";
        RegisterClassExW(&wc);
        msgHwnd_ = CreateWindowExW(0, wc.lpszClassName, L"", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, hInst, this);
        if (!msgHwnd_) return false;

        pill_.create(hInst);
        resultCard_.create(hInst);
        historyPicker_.create(hInst);

        pill_.onCancelClicked = [this]() { cancelActive(true); };
        resultCard_.onCopy = [](std::string text) { WinClipboardAndContext::copyToClipboard(text, false); };
        historyPicker_.onPick = [this](std::string text) {
            const std::string mode = WinClipboardAndContext::pasteText(text, activeContext_.appName);
            sound_.play(SoundCues::Cue::Done);
            pill_.setState(mode == "clipboard" ? "copied" : "pasted");
        };

        capture_.onAudioLevel = [this](float lvl) {
            if (msgHwnd_) PostMessageW(msgHwnd_, WM_SAYLO_AUDIO_LEVEL, static_cast<WPARAM>(lvl * 1000.0f), 0);
        };
        capture_.onAudioChunk = [this](std::vector<uint8_t> pcm) {
            {
                std::lock_guard<std::mutex> lock(queueMu_);
                chunkQueue_.push(std::move(pcm));
            }
            if (msgHwnd_) PostMessageW(msgHwnd_, WM_SAYLO_AUDIO_CHUNK, 0, 0);
        };
        capture_.onCaptureError = [this](std::string err) {
            {
                std::lock_guard<std::mutex> lock(queueMu_);
                errQueue_.push(std::move(err));
            }
            if (msgHwnd_) PostMessageW(msgHwnd_, WM_SAYLO_AUDIO_ERROR, 0, 0);
        };

        reparseHotkeys();
        kbHook_ = SetWindowsHookExW(WH_KEYBOARD_LL, keyboardProc, hInst, 0);
        SetTimer(msgHwnd_, kTimerIdleCooldown, 15000, nullptr);

        stdinThread_ = std::thread([this]() { stdinReaderLoop(); });

        emitRawJsonLine(
            std::string("{\"type\":\"ready\",\"accessibility\":") + (kbHook_ ? "true" : "false")
            + ",\"micStatus\":\"authorized\",\"pid\":" + std::to_string(GetCurrentProcessId()) + "}"
        );
        return true;
    }

    void shutdown() {
        if (kbHook_) { UnhookWindowsHookEx(kbHook_); kbHook_ = nullptr; }
        capture_.cancelRecording();
        pill_.destroy();
        resultCard_.destroy();
        historyPicker_.destroy();
        if (msgHwnd_) { DestroyWindow(msgHwnd_); msgHwnd_ = nullptr; }
        // Detach stdin reader since synchronous ReadFile on stdin blocks until parent closes pipe.
        if (stdinThread_.joinable()) stdinThread_.detach();
        instance = nullptr;
    }

private:
    void stdinReaderLoop() {
        HANDLE hIn = GetStdHandle(STD_INPUT_HANDLE);
        if (!hIn || hIn == INVALID_HANDLE_VALUE) return;
        std::string buf;
        char tmp[4096];
        while (true) {
            DWORD n = 0;
            const BOOL ok = ReadFile(hIn, tmp, sizeof(tmp), &n, nullptr);
            if (!ok || n == 0) {
                // Drain any remaining partial line before signalling EOF.
                if (!buf.empty()) {
                    {
                        std::lock_guard<std::mutex> lock(queueMu_);
                        hostLines_.push(std::move(buf));
                    }
                    if (msgHwnd_) PostMessageW(msgHwnd_, WM_SAYLO_HOST_MSG, 0, 0);
                }
                if (msgHwnd_) PostMessageW(msgHwnd_, WM_SAYLO_STDIN_EOF, 0, 0);
                return;
            }
            buf.append(tmp, n);
            size_t nl;
            while ((nl = buf.find('\n')) != std::string::npos) {
                std::string line = buf.substr(0, nl);
                buf.erase(0, nl + 1);
                if (!line.empty() && line.back() == '\r') line.pop_back();
                if (!line.empty()) {
                    {
                        std::lock_guard<std::mutex> lock(queueMu_);
                        hostLines_.push(std::move(line));
                    }
                    if (msgHwnd_) PostMessageW(msgHwnd_, WM_SAYLO_HOST_MSG, 0, 0);
                }
            }
        }
    }

    void reparseHotkeys() {
        primaryHk_ = parseWinHotkey(settings_.pttHotkey);
        secondaryHk_ = parseWinHotkey(settings_.secondaryHotkey);
        historyHk_ = parseWinHotkey(settings_.historyHotkey);
    }

    void handleHostLine(const std::string &line) {
        JsonVal msg;
        if (!JsonParser(line).parse(msg) || !msg.isObj()) return;
        const std::string type = msg.str("type");

        if (type == "settings") {
            settings_.enabled = msg.boolean("enabled", true);
            settings_.floatingWidget = msg.boolean("floatingWidget", true);
            settings_.soundCues = msg.boolean("soundCues", true);
            settings_.holdDirective = msg.boolean("holdDirective", true);
            settings_.cancelEmptyDirective = msg.boolean("cancelEmptyDirective", true);
            settings_.voiceApproval = msg.boolean("voiceApproval", true);
            settings_.historyHotkey = msg.str("historyHotkey", "double_right_control");
            settings_.pttHotkey = msg.str("pttHotkey", "right_control");
            settings_.triggerMode = msg.str("triggerMode", "toggle");
            settings_.secondaryHotkey = msg.str("secondaryHotkey", "off");
            settings_.secondaryAction = msg.str("secondaryAction", "agent");
            settings_.secondaryTriggerMode = msg.str("secondaryTriggerMode", "hold");
            settings_.micWarmMode = msg.str("micWarmMode", "smart");
            reparseHotkeys();

            sound_.enabled = settings_.soundCues;
            capture_.setWarmMode(settings_.micWarmMode);
            if (!settings_.enabled || !settings_.floatingWidget) pill_.hideIsland();
            emitRawJsonLine("{\"type\":\"settings_applied\"}");
        } else if (type == "status") {
            const std::string state = msg.str("state");
            const std::string err = msg.str("error");
            if (state == "pasted" || state == "copied") sound_.play(SoundCues::Cue::Done);
            else if (state == "error") sound_.play(SoundCues::Cue::Error);
            if (settings_.floatingWidget) pill_.setState(state, err);
        } else if (type == "partial_transcript") {
            pill_.setPartialText(msg.str("text"));
        } else if (type == "directive_ready") {
            if (msg.boolean("cancelled", false)) {
                cancelActive(false);
                sound_.play(SoundCues::Cue::Cancel);
            } else {
                pill_.setDirective(msg.str("text"));
                pill_.setState("listening");
            }
        } else if (type == "island_result") {
            const std::string title = msg.str("title");
            const std::string text = msg.str("text");
            const bool streaming = msg.boolean("streaming", false);
            pill_.hideIsland();
            resultCard_.showResult(title, text, streaming);
            if (!streaming) sound_.play(SoundCues::Cue::Done);
        } else if (type == "history_items") {
            const auto &arr = msg.get("items");
            std::vector<std::string> items;
            if (arr.isArr()) {
                for (const auto &it : arr.arr) {
                    const std::string txt = it.str("text");
                    if (!txt.empty()) items.push_back(txt);
                }
            }
            historyPicker_.setItems(items);
        } else if (type == "paste_text") {
            const std::string idJson = serializeJsonValue(msg.get("id"));
            const std::string mode = WinClipboardAndContext::pasteText(msg.str("text"), activeContext_.appName);
            emitRawJsonLine("{\"type\":\"paste_result\",\"id\":" + idJson + ",\"ok\":true,\"mode\":" + jsonEscape(mode) + "}");
        } else if (type == "approval") {
            const auto &ap = msg.get("approval");
            activeApprovalId_ = ap.isObj() ? ap.str("requestId") : "";
        } else if (type == "auto_release") {
            if (activeHold_ && msg.str("holdId") == activeHoldId_) finishActive(false);
        } else if (type == "stop") {
            cancelActive(false);
        } else if (type == "quit") {
            capture_.cancelRecording();
            PostQuitMessage(0);
        }
    }

    WinModState currentMods() const {
        return WinModState{
            leftCtrl_ || rightCtrl_,
            leftAlt_ || rightAlt_,
            leftShift_ || rightShift_,
            leftWin_ || rightWin_,
        };
    }

    void updateMod(int vk, bool down) {
        if (vk == VK_LCONTROL) leftCtrl_ = down;
        else if (vk == VK_RCONTROL) rightCtrl_ = down;
        else if (vk == VK_LMENU) leftAlt_ = down;
        else if (vk == VK_RMENU) rightAlt_ = down;
        else if (vk == VK_LSHIFT) leftShift_ = down;
        else if (vk == VK_RSHIFT) rightShift_ = down;
        else if (vk == VK_LWIN) leftWin_ = down;
        else if (vk == VK_RWIN) rightWin_ = down;
    }

    bool handleKeyEvent(int vk, bool down) {
        updateMod(vk, down);
        if (!settings_.enabled) return false;

        if (down && historyPicker_.isVisible()) {
            return historyPicker_.handleHookKey(vk);
        }

        if (down && vk == VK_ESCAPE) {
            if (activeHold_) { cancelActive(true); return true; }
            if (resultCard_.isVisible()) { resultCard_.hide(); return true; }
            return false;
        }

        if (down) {
            const WinModState mods = currentMods();
            const bool primaryMatched = primaryHk_.matchesDown(vk, mods);
            const bool historySharesPrimary = historyHk_.isDoubleTap && historyHk_.sameSingleKey(primaryHk_);

            if (historyHk_.valid() && !historyHk_.isDoubleTap && !historySharesPrimary && historyHk_.matchesDown(vk, mods)) {
                historyPicker_.toggleShow();
                return !historyHk_.isModifierOnly;
            }
            if (historyHk_.valid() && historyHk_.isDoubleTap && !historySharesPrimary && historyHk_.matchesDown(vk, mods)) {
                const uint64_t now = GetTickCount64();
                if (now - lastStandaloneHistoryMs_ < 420) {
                    lastStandaloneHistoryMs_ = 0;
                    historyPicker_.toggleShow();
                    return !historyHk_.isModifierOnly;
                }
                lastStandaloneHistoryMs_ = now;
                return false;
            }

            if (!primaryMatched && primaryKeyDown_ && activeHold_ && !probingSelection_
                && primaryHk_.isModifierOnly && !directivePhase_ && !selectionDirectMode_) {
                cancelActive(true, false);
                return false;
            }

            if (primaryMatched) {
                if (primaryKeyDown_) return !primaryHk_.isModifierOnly;
                primaryKeyDown_ = true;
                const uint64_t now = GetTickCount64();
                if (historySharesPrimary && activeHold_ && !directivePhase_ && !selectionDirectMode_
                    && (now - lastPrimaryDownMs_) < 420) {
                    lastPrimaryDownMs_ = 0;
                    cancelActive(true, false);
                    historyPicker_.toggleShow();
                    return !primaryHk_.isModifierOnly;
                }
                lastPrimaryDownMs_ = now;

                if (activeHold_) {
                    if (activeToggleMode_) finishActive(false);
                    return !primaryHk_.isModifierOnly;
                }
                if (resultCard_.isVisible()) resultCard_.hide();

                const bool isToggle = (settings_.triggerMode == "toggle");
                startCapture("dictation", settings_.pttHotkey, !isToggle);
                if (isToggle && settings_.holdDirective) {
                    SetTimer(msgHwnd_, kTimerHoldThreshold, 350, nullptr);
                }
                return !primaryHk_.isModifierOnly;
            }

            if (secondaryHk_.matchesDown(vk, mods)) {
                if (secondaryKeyDown_) return !secondaryHk_.isModifierOnly;
                secondaryKeyDown_ = true;
                if (activeHold_) {
                    if (activeToggleMode_) finishActive(false);
                    return !secondaryHk_.isModifierOnly;
                }
                const bool isHold = (settings_.secondaryTriggerMode != "toggle");
                startCapture(settings_.secondaryAction, settings_.secondaryHotkey, isHold);
                return !secondaryHk_.isModifierOnly;
            }
        } else {
            if (primaryHk_.valid() && vk == primaryHk_.vk) {
                primaryKeyDown_ = false;
                KillTimer(msgHwnd_, kTimerHoldThreshold);
                if (!activeHold_) return false;
                if (selectionDirectMode_) { finishActive(true); return false; }
                if (directivePhase_) {
                    directivePhase_ = false;
                    const auto dirPcm = capture_.splitDirective(true);
                    if (settings_.cancelEmptyDirective && AudioCapture::computeRms(dirPcm) < 0.008) {
                        cancelActive(true);
                        return false;
                    }
                    emitRawJsonLine(
                        "{\"type\":\"ptt_directive_audio\",\"sampleRate\":16000,\"pcmBase64\":"
                        + jsonEscape(base64Encode(dirPcm.data(), dirPcm.size())) + "}"
                    );
                    pill_.setState("listening");
                    return false;
                }
                if (!activeToggleMode_) finishActive(false);
                return false;
            }
            if (secondaryHk_.valid() && vk == secondaryHk_.vk) {
                secondaryKeyDown_ = false;
                if (activeHold_ && !activeToggleMode_) finishActive(false);
                return false;
            }
        }
        return false;
    }

    void onPrimaryHoldThreshold() {
        KillTimer(msgHwnd_, kTimerHoldThreshold);
        if (!primaryKeyDown_ || !activeHold_ || !activeToggleMode_) return;
        const bool shiftHeld = (primaryHk_.vk == VK_LSHIFT || primaryHk_.vk == VK_RSHIFT || primaryHk_.needShift);
        if (!shiftHeld) {
            probingSelection_ = true;
            const std::string sel = WinClipboardAndContext::probeActiveSelection(activeContext_.appName, activeContext_.isSecureField);
            probingSelection_ = false;
            if (!sel.empty()) activeContext_.selectedText = sel;
        }
        if (!activeContext_.selectedText.empty()) {
            selectionDirectMode_ = true;
            directivePhase_ = false;
            sound_.play(SoundCues::Cue::Directive);
            pill_.setDirective(activeContext_.isEditableText ? "选区改写" : "选区解读");
            pill_.setState("directive");
        } else {
            directivePhase_ = true;
            sound_.play(SoundCues::Cue::Directive);
            emitRawJsonLine("{\"type\":\"ptt_directive_start\"}");
            pill_.setState("directive");
        }
    }

    void startCapture(const std::string &intent, const std::string &source, bool holdMode) {
        activeContext_ = WinClipboardAndContext::captureContext();
        activeHold_ = true;
        activeToggleMode_ = !holdMode;
        directivePhase_ = false;
        selectionDirectMode_ = false;
        chunkContextSent_ = false;
        lastActivityMs_ = GetTickCount64();
        char idBuf[64];
        std::snprintf(idBuf, sizeof(idBuf), "win-%llu", static_cast<unsigned long long>(lastActivityMs_));
        activeHoldId_ = idBuf;

        if (settings_.floatingWidget) {
            pill_.setDirective({});
            pill_.setPartialText({});
            pill_.setState("preparing");
        }
        if (!capture_.startRecording(true)) {
            activeHold_ = false;
            pill_.setState("error", "麦克风不可用");
            return;
        }
        std::string startMsg = "{\"type\":\"ptt_start\",\"holdId\":" + jsonEscape(activeHoldId_)
            + ",\"source\":" + jsonEscape(source) + ",\"intent\":" + jsonEscape(intent);
        if (settings_.voiceApproval && !activeApprovalId_.empty()) {
            startMsg += ",\"requestId\":" + jsonEscape(activeApprovalId_);
        }
        startMsg += "}";
        emitRawJsonLine(startMsg);

        const bool doubleTapSharesPrimary = historyHk_.isDoubleTap && historyHk_.sameSingleKey(primaryHk_) && source == settings_.pttHotkey;
        if (doubleTapSharesPrimary) SetTimer(msgHwnd_, kTimerReadyCue, 240, nullptr);
        else sound_.play(SoundCues::Cue::Ready);

        if (settings_.floatingWidget) pill_.setState("listening");
    }

    void finishActive(bool selectionDirect) {
        if (!activeHold_) return;
        KillTimer(msgHwnd_, kTimerHoldThreshold);
        KillTimer(msgHwnd_, kTimerReadyCue);
        const bool wasToggle = activeToggleMode_;
        pendingFinishSelectionDirect_ = selectionDirect;
        pendingFinishContext_ = activeContext_;
        activeHold_ = false;
        directivePhase_ = false;
        selectionDirectMode_ = false;
        lastActivityMs_ = GetTickCount64();

        capture_.beginTail();
        const UINT tailMs = (wasToggle && !selectionDirect) ? 45 : 145;
        SetTimer(msgHwnd_, kTimerFinishTail, tailMs, nullptr);
    }

    void completeTailFinish() {
        KillTimer(msgHwnd_, kTimerFinishTail);
        const CaptureResult res = capture_.finishRecording();
        if (res.fullPcm.empty()) {
            emitRawJsonLine("{\"type\":\"ptt_cancel\"}");
            pill_.hideIsland();
            return;
        }
        if (pendingFinishSelectionDirect_ && settings_.cancelEmptyDirective && AudioCapture::computeRms(res.fullPcm) < 0.008) {
            emitRawJsonLine("{\"type\":\"ptt_cancel\"}");
            sound_.play(SoundCues::Cue::Cancel);
            pill_.hideIsland();
            return;
        }
        std::string msg = "{\"type\":\"ptt_audio\",\"sampleRate\":16000,\"pcmBase64\":"
            + jsonEscape(base64Encode(res.fullPcm.data(), res.fullPcm.size()));
        if (!res.tailPcm.empty()) {
            msg += ",\"tailPcmBase64\":" + jsonEscape(base64Encode(res.tailPcm.data(), res.tailPcm.size()));
        }
        msg += ",\"durationMs\":" + std::to_string(res.durationMs);
        if (pendingFinishSelectionDirect_) msg += ",\"selectionDirect\":true";
        msg += ",\"context\":" + pendingFinishContext_.toJsonObject() + "}";
        emitRawJsonLine(msg);
    }

    void cancelActive(bool notifyHost, bool playCue = true) {
        KillTimer(msgHwnd_, kTimerHoldThreshold);
        KillTimer(msgHwnd_, kTimerReadyCue);
        KillTimer(msgHwnd_, kTimerFinishTail);
        const bool wasActive = activeHold_;
        activeHold_ = false;
        directivePhase_ = false;
        selectionDirectMode_ = false;
        lastActivityMs_ = GetTickCount64();
        capture_.cancelRecording();
        pill_.setDirective({});
        pill_.setPartialText({});
        pill_.hideIsland();
        if (wasActive) {
            if (playCue) sound_.play(SoundCues::Cue::Cancel);
            if (notifyHost) emitRawJsonLine("{\"type\":\"ptt_cancel\"}");
        }
    }

    static LRESULT CALLBACK keyboardProc(int nCode, WPARAM wp, LPARAM lp) {
        if (nCode == HC_ACTION && instance) {
            const auto *kb = reinterpret_cast<const KBDLLHOOKSTRUCT *>(lp);
            // Ignore synthetic keystrokes (including our own Ctrl+C / Ctrl+V SendInput calls).
            if ((kb->flags & LLKHF_INJECTED) == 0 && kb->dwExtraInfo != kSayloInjectedTag) {
                const bool isDown = (wp == WM_KEYDOWN || wp == WM_SYSKEYDOWN);
                const bool isUp = (wp == WM_KEYUP || wp == WM_SYSKEYUP);
                if (isDown || isUp) {
                    if (instance->handleKeyEvent(static_cast<int>(kb->vkCode), isDown)) {
                        return 1;
                    }
                }
            }
        }
        return CallNextHookEx(nullptr, nCode, wp, lp);
    }

    static LRESULT CALLBACK msgWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
        auto *self = instance;
        if (!self) return DefWindowProcW(hwnd, msg, wp, lp);
        switch (msg) {
            case WM_SAYLO_HOST_MSG: {
                std::queue<std::string> lines;
                {
                    std::lock_guard<std::mutex> lock(self->queueMu_);
                    std::swap(lines, self->hostLines_);
                }
                while (!lines.empty()) {
                    self->handleHostLine(lines.front());
                    lines.pop();
                }
                return 0;
            }
            case WM_SAYLO_AUDIO_CHUNK: {
                std::queue<std::vector<uint8_t>> chunks;
                {
                    std::lock_guard<std::mutex> lock(self->queueMu_);
                    std::swap(chunks, self->chunkQueue_);
                }
                while (!chunks.empty()) {
                    if (self->activeHold_ && !self->directivePhase_) {
                        const auto &pcm = chunks.front();
                        std::string m = "{\"type\":\"ptt_chunk\",\"sampleRate\":16000,\"pcmBase64\":"
                            + jsonEscape(base64Encode(pcm.data(), pcm.size()));
                        if (!self->chunkContextSent_) {
                            self->chunkContextSent_ = true;
                            m += ",\"context\":" + self->activeContext_.toJsonObject();
                        }
                        m += "}";
                        emitRawJsonLine(m);
                    }
                    chunks.pop();
                }
                return 0;
            }
            case WM_SAYLO_AUDIO_LEVEL:
                self->pill_.setAudioLevel(static_cast<float>(wp) / 1000.0f);
                return 0;
            case WM_SAYLO_AUDIO_ERROR: {
                std::queue<std::string> errs;
                {
                    std::lock_guard<std::mutex> lock(self->queueMu_);
                    std::swap(errs, self->errQueue_);
                }
                while (!errs.empty()) {
                    self->cancelActive(true);
                    emitRawJsonLine("{\"type\":\"error\",\"code\":\"audio_capture\",\"message\":" + jsonEscape(errs.front()) + "}");
                    errs.pop();
                }
                return 0;
            }
            case WM_SAYLO_STDIN_EOF:
                PostQuitMessage(0);
                return 0;
            case WM_TIMER:
                if (wp == kTimerHoldThreshold) { self->onPrimaryHoldThreshold(); return 0; }
                if (wp == kTimerReadyCue) {
                    KillTimer(hwnd, kTimerReadyCue);
                    if (self->activeHold_ && !self->directivePhase_ && !self->selectionDirectMode_) {
                        self->sound_.play(SoundCues::Cue::Ready);
                    }
                    return 0;
                }
                if (wp == kTimerFinishTail) { self->completeTailFinish(); return 0; }
                if (wp == kTimerIdleCooldown) {
                    self->capture_.maybeIdleCooldown(GetTickCount64() - self->lastActivityMs_);
                    return 0;
                }
                break;
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    }

    HWND msgHwnd_ = nullptr;
    HHOOK kbHook_ = nullptr;
    Settings settings_;
    ParsedWinHotkey primaryHk_;
    ParsedWinHotkey secondaryHk_;
    ParsedWinHotkey historyHk_;
    SoundCues sound_;
    AudioCapture capture_;
    DynamicIslandPill pill_;
    ResultCardWindow resultCard_;
    HistoryPickerWindow historyPicker_;
    std::thread stdinThread_;
    std::mutex queueMu_;
    std::queue<std::string> hostLines_;
    std::queue<std::vector<uint8_t>> chunkQueue_;
    std::queue<std::string> errQueue_;

    bool leftCtrl_ = false, rightCtrl_ = false;
    bool leftAlt_ = false, rightAlt_ = false;
    bool leftShift_ = false, rightShift_ = false;
    bool leftWin_ = false, rightWin_ = false;

    bool activeHold_ = false;
    bool activeToggleMode_ = true;
    bool directivePhase_ = false;
    bool selectionDirectMode_ = false;
    bool chunkContextSent_ = false;
    bool primaryKeyDown_ = false;
    bool secondaryKeyDown_ = false;
    bool probingSelection_ = false;
    bool pendingFinishSelectionDirect_ = false;
    uint64_t lastPrimaryDownMs_ = 0;
    uint64_t lastStandaloneHistoryMs_ = 0;
    uint64_t lastActivityMs_ = 0;
    std::string activeHoldId_;
    std::string activeApprovalId_;
    WinContext activeContext_;
    WinContext pendingFinishContext_;
};

VoiceWinBridge *VoiceWinBridge::instance = nullptr;

} // namespace

int WINAPI WinMain(HINSTANCE hInst, HINSTANCE, LPSTR, int) {
    SetProcessDPIAware();
    Gdiplus::GdiplusStartupInput gsi;
    ULONG_PTR gdipToken = 0;
    Gdiplus::GdiplusStartup(&gdipToken, &gsi, nullptr);

    VoiceWinBridge bridge;
    if (bridge.init(hInst)) {
        MSG msg{};
        while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        bridge.shutdown();
    }

    Gdiplus::GdiplusShutdown(gdipToken);
    return 0;
}
