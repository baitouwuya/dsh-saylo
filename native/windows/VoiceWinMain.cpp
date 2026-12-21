#include "VoiceWinCapture.h"
#include "VoiceWinClipboard.h"
#include "VoiceWinInput.h"
#include "VoiceWinJson.h"
#include "VoiceWinPanel.h"
#include "VoiceWinSound.h"

#include <atomic>
#include <chrono>
#include <process.h>
#include <mutex>
#include <queue>
#include <string>
#include <utility>
#include <vector>

using namespace saylo;

namespace {

constexpr UINT WM_SAYLO_HOST_MSG = WM_APP + 1;
constexpr UINT WM_SAYLO_AUDIO_CHUNK = WM_APP + 2;
constexpr UINT WM_SAYLO_AUDIO_LEVEL = WM_APP + 3;
constexpr UINT WM_SAYLO_AUDIO_ERROR = WM_APP + 4;
constexpr UINT WM_SAYLO_STDIN_EOF = WM_APP + 5;

constexpr UINT_PTR kTimerIdleCooldown = 4;
constexpr UINT_PTR kTimerHoldThreshold = 1;
constexpr UINT_PTR kTimerReadyCue = 2;
constexpr UINT_PTR kTimerFinishTail = 3;
constexpr UINT kHoldMs = 350;
constexpr UINT kWmWtsSessionChange = 0x02B1;
constexpr WPARAM kWtsSessionUnlock = 0x8;
constexpr WPARAM kWtsSessionLock = 0x7;
constexpr DWORD kNotifyForThisSession = 0;

struct Settings {
    bool enabled = true;
    bool floatingWidget = true;
    bool soundCues = true;
    bool hardwareAec = true;
    bool holdDirective = true;
    bool cancelEmptyDirective = true;
    bool voiceApproval = true;
    std::string historyHotkey = "double_right_option";
    std::string pttHotkey = "right_option";
    std::string triggerMode = "toggle";
    std::string secondaryHotkey = "off";
    std::string secondaryAction = "agent";
    std::string secondaryTriggerMode = "hold";
    std::string micWarmMode = "smart";
};

class VoiceWinBridge {
    enum class Session { Idle, Recording, DrainingTail, Submitting };
    enum class Binding { Primary, Secondary };
    enum class Directive { None, Pending, Recording, Selection };

public:
    static VoiceWinBridge *instance;

    bool init(HINSTANCE hInst) {
        instance = this;
        hInst_ = hInst;
        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = msgWndProc;
        wc.hInstance = hInst;
        wc.lpszClassName = L"DshSayloWinBridge";
        RegisterClassExW(&wc);
        // Hidden top-level tool window receives WM_POWERBROADCAST and WM_WTSSESSION_CHANGE
        // (HWND_MESSAGE windows do not receive system broadcast messages).
        msgHwnd_ = CreateWindowExW(WS_EX_TOOLWINDOW, wc.lpszClassName, L"", WS_POPUP, 0, 0, 0, 0, nullptr, nullptr, hInst, this);
        if (!msgHwnd_) return false;
        registerSessionNotifications();

        pill_.create(hInst);
        resultCard_.create(hInst);
        historyPicker_.create(hInst);
        approvalCard_.create(hInst);

        pill_.onCancelClicked = [this]() { cancelActive(true); };
        resultCard_.onCopy = [this](const std::string &text) {
            return WinClipboardAndContext::copyToClipboard(msgHwnd_, text);
        };
        historyPicker_.onPick = [this](const std::string &text) {
            const auto result = WinClipboardAndContext::pasteText(msgHwnd_, text, historyContext_, historyContext_.pid);
            sound_.play(result.ok ? SoundCues::Cue::Done : SoundCues::Cue::Error);
            if (!result.ok) pill_.setState("error", result.error);
            else pill_.setState(result.mode == "clipboard" ? "copied" : "pasted");
        };
        approvalCard_.onAction = [](const std::string &requestId, const std::string &optionId) {
            emitRawJsonLine("{\"type\":\"approval_action\",\"requestId\":" + jsonEscape(requestId)
                            + ",\"optionId\":" + jsonEscape(optionId) + "}");
        };

        capture_.onAudioLevel = [this](float lvl) {
            PostMessageW(msgHwnd_, WM_SAYLO_AUDIO_LEVEL, static_cast<WPARAM>(lvl * 1000.0f), 0);
        };
        capture_.onChunksReady = [this]() { PostMessageW(msgHwnd_, WM_SAYLO_AUDIO_CHUNK, 0, 0); };
        capture_.onCaptureError = [this](UINT_PTR stream, std::string err) {
            {
                std::lock_guard lock(queueMu_);
                errQueue_.emplace(stream, std::move(err));
            }
            PostMessageW(msgHwnd_, WM_SAYLO_AUDIO_ERROR, 0, 0);
        };

        reparseHotkeys();
        reinstallKeyboardHook();
        lastWallCheck_ = std::chrono::system_clock::now();
        lastTickCheckMs_ = GetTickCount64();
        SetTimer(msgHwnd_, kTimerIdleCooldown, 15000, nullptr);

        stdinThread_ = reinterpret_cast<HANDLE>(_beginthreadex(nullptr, 0, readStdin, this, 0, nullptr));
        if (!stdinThread_) return false;

        return emitRawJsonLine(
            std::string("{\"type\":\"ready\",\"accessibility\":") + (kbHook_ ? "true" : "false")
            + ",\"micStatus\":\"authorized\",\"pid\":" + std::to_string(GetCurrentProcessId()) + "}"
        );
    }

    ~VoiceWinBridge() {
        if (kbHook_) UnhookWindowsHookEx(kbHook_);
        unregisterSessionNotifications();
        capture_.stopStream(); // includes smart/always pre-roll, even when idle
        if (stdinThread_) {
            stopping_ = true;
            // _beginthreadex returns a real Win32 thread handle on every toolchain.
            // Join it, covering the race between the stop check and entering ReadFile.
            do {
                CancelSynchronousIo(stdinThread_);
            } while (WaitForSingleObject(stdinThread_, 10) == WAIT_TIMEOUT);
            CloseHandle(stdinThread_);
        }
        pill_.destroy();
        resultCard_.destroy();
        historyPicker_.destroy();
        approvalCard_.destroy();
        if (msgHwnd_) DestroyWindow(msgHwnd_);
        instance = nullptr;
    }

private:
    static unsigned __stdcall readStdin(void *arg) {
        static_cast<VoiceWinBridge *>(arg)->stdinReaderLoop();
        return 0;
    }

    void postHostLine(std::string line) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty()) return;
        {
            std::lock_guard lock(queueMu_);
            hostLines_.push(std::move(line));
        }
        PostMessageW(msgHwnd_, WM_SAYLO_HOST_MSG, 0, 0);
    }

    void stdinReaderLoop() {
        HANDLE hIn = GetStdHandle(STD_INPUT_HANDLE);
        std::string buf;
        char tmp[4096];
        while (!stopping_) {
            DWORD n = 0;
            if (!ReadFile(hIn, tmp, sizeof(tmp), &n, nullptr) || !n) {
                if (!stopping_) {
                    postHostLine(std::move(buf));
                    PostMessageW(msgHwnd_, WM_SAYLO_STDIN_EOF, 0, 0);
                }
                return;
            }
            buf.append(tmp, n);
            size_t nl;
            while ((nl = buf.find('\n')) != std::string::npos) {
                postHostLine(buf.substr(0, nl));
                buf.erase(0, nl + 1);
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
            settings_.hardwareAec = msg.boolean("hardwareAec", true);
            settings_.holdDirective = msg.boolean("holdDirective", true);
            settings_.cancelEmptyDirective = msg.boolean("cancelEmptyDirective", true);
            settings_.voiceApproval = msg.boolean("voiceApproval", true);
            settings_.historyHotkey = msg.str("historyHotkey", "double_right_option");
            settings_.pttHotkey = msg.str("pttHotkey", "right_option");
            settings_.triggerMode = msg.str("triggerMode", "toggle");
            settings_.secondaryHotkey = msg.str("secondaryHotkey", "off");
            settings_.secondaryAction = msg.str("secondaryAction", "agent");
            settings_.secondaryTriggerMode = msg.str("secondaryTriggerMode", "hold");
            settings_.micWarmMode = msg.str("micWarmMode", "smart");
            reparseHotkeys();

            sound_.enabled = settings_.soundCues;
            capture_.setWarmMode(settings_.micWarmMode);
            if (!settings_.enabled || !settings_.floatingWidget) pill_.hideIsland();
            emitRawJsonLine(std::string("{\"type\":\"settings_applied\",\"hardwareAec\":")
                            + (settings_.hardwareAec ? "true}" : "false}"));
        } else if (type == "status") {
            handleStatus(msg);
        } else if (type == "partial_transcript") {
            if (session_ != Session::Idle) pill_.setPartialText(msg.str("text"));
        } else if (type == "directive_ready") {
            if (session_ == Session::Idle) return;
            if (msg.boolean("cancelled")) cancelActive(false);
            else {
                pill_.setDirective(msg.str("text"));
                if (settings_.floatingWidget && session_ == Session::Recording) pill_.setState("listening");
            }
        } else if (type == "island_result") {
            handleIslandResult(msg);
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
            const auto &pid = msg.get("targetPid");
            const DWORD targetPid = pid.isNum() && pid.n > 0 && pid.n <= MAXDWORD
                ? static_cast<DWORD>(pid.n) : activeContext_.pid;
            const auto result = session_ == Session::Submitting
                ? WinClipboardAndContext::pasteText(msgHwnd_, msg.str("text"), activeContext_, targetPid)
                : PasteResult{false, "failed", "语音输入已取消"};
            std::string reply = "{\"type\":\"paste_result\",\"id\":" + serializeJsonValue(msg.get("id"))
                + ",\"ok\":" + (result.ok ? "true" : "false") + ",\"mode\":" + jsonEscape(result.mode);
            if (!result.ok) reply += ",\"error\":" + jsonEscape(result.error);
            emitRawJsonLine(reply + "}");
        } else if (type == "approval") {
            approvalCard_.setApproval(msg.get("approval"));
        } else if (type == "approval_feedback") {
            approvalCard_.setFeedback(msg.str("requestId"), msg.str("message"));
        } else if (type == "auto_release") {
            if (msg.str("holdId") == holdId()) finishActive();
        } else if (type == "stop") {
            cancelActive(false);
        } else if (type == "quit") {
            cancelActive(false, false);
            PostQuitMessage(0);
        }
    }

    void handleStatus(const JsonVal &msg) {
        const auto state = msg.str("state");
        const bool done = state == "pasted" || state == "copied";
        const bool error = state == "error";
        if (done || error || state == "idle") {
            if (session_ == Session::Submitting) {
                resultCard_.hide();
                releaseOwnership();
            } else if (session_ != Session::Idle) {
                if (!error) return;
                cancelActive(false, false);
            }
            if (done) sound_.play(SoundCues::Cue::Done);
            if (error) sound_.play(SoundCues::Cue::Error);
        } else if (session_ == Session::Idle) {
            return; // a queued processing status must not reopen a cancelled island
        }
        if (settings_.floatingWidget) pill_.setState(state, msg.str("error"));
    }

    void handleIslandResult(const JsonVal &msg) {
        if (session_ != Session::Submitting || !resultCard_.matchesCapture(msg.str("captureId"))) return;
        const auto status = msg.str("status");
        const bool ended = status == "cancelled" || status == "error";
        const bool streaming = !ended && msg.boolean("streaming", status == "streaming");
        pill_.hideIsland();
        if (!streaming) releaseOwnership();
        if (ended) {
            resultCard_.hide();
            return;
        }
        const bool shown = resultCard_.showResult(msg.str("title"), msg.str("text"), streaming);
        if (shown && !streaming) sound_.play(SoundCues::Cue::Done);
    }

    void toggleHistory() {
        if (!historyPicker_.isVisible()) historyContext_ = WinClipboardAndContext::captureContext();
        historyPicker_.toggleShow();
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
        if (!down) {
            handleKeyUp(vk);
            return false;
        }
        if (vk == VK_ESCAPE && session_ != Session::Idle) {
            cancelActive(true);
            return true;
        }
        if (historyPicker_.isVisible()) return historyPicker_.handleHookKey(vk);
        if (vk == VK_ESCAPE && resultCard_.isVisible()) {
            resultCard_.hide();
            return true;
        }
        if (!settings_.enabled) return false;

        const auto mods = currentMods();
        const bool primary = primaryHk_.matchesDown(vk, mods);
        const bool sharedHistory = historyHk_.isDoubleTap && historyHk_.sameSingleKey(primaryHk_);
        const auto now = GetTickCount64();
        if (!sharedHistory && historyHk_.matchesDown(vk, mods)) {
            if (historyHk_.isDoubleTap && now - lastStandaloneHistoryMs_ >= 420) {
                lastStandaloneHistoryMs_ = now;
                return false;
            }
            lastStandaloneHistoryMs_ = 0;
            toggleHistory();
            return !historyHk_.isModifierOnly;
        }
        if (!primary && primaryPress_ && owner_ == Binding::Primary && session_ == Session::Recording
            && primaryHk_.isModifierOnly && directive_ != Directive::Recording && directive_ != Directive::Selection) {
            cancelActive(true, false);
            return false;
        }
        if (!primary && !secondaryHk_.matchesDown(vk, mods)) return false;
        const auto binding = primary ? Binding::Primary : Binding::Secondary;
        const bool intercept = !(primary ? primaryHk_ : secondaryHk_).isModifierOnly;
        int &press = primary ? primaryPress_ : secondaryPress_;
        if (press) return intercept;
        press = vk;
        if (session_ == Session::Idle) {
            if (vk == VK_RMENU || vk == VK_LMENU) WinClipboardAndContext::suppressAltMenuActivation();
            pressedAtMs_ = now;
            startCapture(binding);
        } else if (session_ == Session::Recording && owner_ == binding) {
            if (vk == VK_RMENU || vk == VK_LMENU) WinClipboardAndContext::suppressAltMenuActivation();
            if (primary && sharedHistory && directive_ == Directive::None && now - pressedAtMs_ < 420) {
                cancelActive(true, false);
                toggleHistory();
            } else if (activeMode_ == "toggle") {
                finishActive();
            }
        }
        return intercept;
    }

    void handleKeyUp(int vk) {
        Binding binding;
        if (primaryPress_ == vk) {
            primaryPress_ = 0;
            binding = Binding::Primary;
        } else if (secondaryPress_ == vk) {
            secondaryPress_ = 0;
            binding = Binding::Secondary;
        } else return;
        if (session_ != Session::Recording || owner_ != binding) return;
        KillTimer(msgHwnd_, timerId(kTimerHoldThreshold));
        const bool tap = GetTickCount64() - pressedAtMs_ < kHoldMs;
        if (directive_ == Directive::Pending) {
            if (!tap) onPrimaryHoldThreshold();
            else {
                directive_ = Directive::None;
                capture_.setStreamingAllowed(true);
                drainChunks();
            }
        }
        if (directive_ == Directive::Selection) {
            finishActive();
        } else if (directive_ == Directive::Recording) {
            const auto pcm = capture_.splitDirective();
            directive_ = Directive::None;
            if (settings_.cancelEmptyDirective && AudioCapture::computeRms(pcm) < 0.008) {
                cancelActive(true);
                return;
            }
            emitRawJsonLine(pcmMessage("ptt_directive_audio", pcm) + "}");
            if (settings_.floatingWidget) pill_.setState("listening");
        } else if (activeMode_ == "hybrid" && tap) {
            activeMode_ = "toggle";
        } else if (activeMode_ != "toggle") {
            finishActive();
        }
    }

    void onPrimaryHoldThreshold() {
        if (session_ != Session::Recording || directive_ != Directive::Pending) return;
        const bool shiftHeld = primaryHk_.vk == VK_LSHIFT || primaryHk_.vk == VK_RSHIFT || primaryHk_.needShift;
        if (!shiftHeld) WinClipboardAndContext::probeActiveSelection(msgHwnd_, activeContext_);
        if (activeContext_.selectionTruncated || activeContext_.selectedText.find_first_not_of(" \t\r\n") != std::string::npos) {
            directive_ = Directive::Selection;
            pill_.setDirective(activeContext_.isEditableText ? "选区改写" : "选区解读");
        } else {
            directive_ = Directive::Recording;
            emitRawJsonLine(pttMessage("ptt_directive_start") + "}");
        }
        sound_.play(SoundCues::Cue::Directive);
        if (settings_.floatingWidget) pill_.setState("directive");
    }

    // KillTimer does not remove a WM_TIMER already in the queue. Encode the
    // owning hold in each timer so an old tail can never submit a new capture.
    UINT_PTR timerId(UINT_PTR kind) const { return (holdSequence_ << 2) | kind; }
    std::string holdId() const { return std::to_string(holdSequence_); }

    std::string pttMessage(const std::string &type) const {
        return "{\"type\":" + jsonEscape(type) + ",\"holdId\":" + jsonEscape(holdId());
    }

    std::string pcmMessage(const std::string &type, const VoicePCMBuffer::Bytes &pcm) const {
        return pttMessage(type) + ",\"sampleRate\":16000,\"pcmBase64\":" + jsonEscape(base64Encode(pcm.data(), pcm.size()));
    }

    void drainChunks() {
        while (session_ == Session::Recording) {
            const auto pcm = capture_.drainReadyChunk();
            if (pcm.empty()) return;
            auto msg = pcmMessage("ptt_chunk", pcm);
            if (!chunkContextSent_) msg += ",\"context\":" + activeContext_.toJsonObject();
            if (!emitRawJsonLine(msg + "}")) return;
            chunkContextSent_ = true;
        }
    }

    void startCapture(Binding binding) {
        const bool secondary = binding == Binding::Secondary;
        const auto &source = secondary ? settings_.secondaryHotkey : settings_.pttHotkey;
        const auto requestId = approvalCard_.activeRequestId();
        owner_ = binding;
        activeMode_ = secondary ? settings_.secondaryTriggerMode : settings_.triggerMode;
        const bool pending = !secondary && activeMode_ == "toggle" && settings_.holdDirective && requestId.empty();
        directive_ = pending ? Directive::Pending : Directive::None;
        chunkContextSent_ = false;
        ++holdSequence_;
        session_ = Session::Recording;
        resultCard_.beginCapture();
        if (settings_.floatingWidget) {
            pill_.setDirective({});
            pill_.setPartialText({});
            pill_.setState("preparing");
        }
        if (!capture_.startRecording(requestId.empty(), pending)) {
            releaseOwnership();
            if (settings_.floatingWidget) pill_.setState("error", "麦克风不可用");
            return;
        }
        if (pending) SetTimer(msgHwnd_, timerId(kTimerHoldThreshold), kHoldMs, nullptr);
        activeContext_ = WinClipboardAndContext::captureContext();
        auto start = pttMessage("ptt_start") + ",\"source\":" + jsonEscape(source)
            + ",\"intent\":" + jsonEscape(secondary ? settings_.secondaryAction : "dictation")
            + ",\"context\":" + activeContext_.toJsonObject();
        if (settings_.voiceApproval && !requestId.empty()) start += ",\"requestId\":" + jsonEscape(requestId);
        if (!emitRawJsonLine(start + "}")) return;
        drainChunks(); // any complete warm pre-roll chunks, unless classification is pending

        if (!secondary && historyHk_.isDoubleTap && historyHk_.sameSingleKey(primaryHk_)) {
            SetTimer(msgHwnd_, timerId(kTimerReadyCue), 240, nullptr);
        } else sound_.play(SoundCues::Cue::Ready);
        if (settings_.floatingWidget) pill_.setState("listening");
    }

    void finishActive() {
        if (session_ != Session::Recording || directive_ == Directive::Recording) return;
        KillTimer(msgHwnd_, timerId(kTimerHoldThreshold));
        KillTimer(msgHwnd_, timerId(kTimerReadyCue));
        capture_.setStreamingAllowed(false);
        session_ = Session::DrainingTail;
        const UINT tailMs = activeMode_ == "toggle" && directive_ != Directive::Selection ? 45 : 145;
        if (!SetTimer(msgHwnd_, timerId(kTimerFinishTail), tailMs, nullptr)) cancelActive(true);
    }

    void completeTailFinish(UINT_PTR timer) {
        if (session_ != Session::DrainingTail || timer != timerId(kTimerFinishTail)) return;
        KillTimer(msgHwnd_, timer);
        const auto res = capture_.finishRecording();
        lastActivityMs_ = GetTickCount64();
        submittingSinceMs_ = lastActivityMs_;
        session_ = Session::Submitting;
        const bool selectionDirect = directive_ == Directive::Selection;
        if (res.fullPcm.empty() || (selectionDirect && settings_.cancelEmptyDirective && AudioCapture::computeRms(res.fullPcm) < 0.008)) {
            cancelActive(true, !res.fullPcm.empty());
            return;
        }
        auto msg = pcmMessage("ptt_audio", res.fullPcm);
        if (!res.tailPcm.empty()) {
            msg += ",\"tailPcmBase64\":" + jsonEscape(base64Encode(res.tailPcm.data(), res.tailPcm.size()));
        }
        msg += ",\"durationMs\":" + std::to_string(res.durationMs);
        if (selectionDirect) msg += ",\"selectionDirect\":true";
        msg += ",\"context\":" + activeContext_.toJsonObject() + "}";
        if (settings_.floatingWidget) pill_.setState("transcribing");
        emitRawJsonLine(msg);
    }

    void releaseOwnership() {
        session_ = Session::Idle;
        submittingSinceMs_ = 0;
        directive_ = Directive::None;
    }

    void registerSessionNotifications() {
        wtsLib_ = LoadLibraryW(L"wtsapi32.dll");
        if (!wtsLib_) return;
        using RegisterFn = BOOL(WINAPI *)(HWND, DWORD);
        const auto proc = GetProcAddress(wtsLib_, "WTSRegisterSessionNotification");
        if (!proc) return;
        const auto fn = reinterpret_cast<RegisterFn>(reinterpret_cast<void *>(proc));
        wtsRegistered_ = fn(msgHwnd_, kNotifyForThisSession) != FALSE;
    }

    void unregisterSessionNotifications() {
        if (wtsRegistered_ && wtsLib_ && msgHwnd_) {
            using UnregisterFn = BOOL(WINAPI *)(HWND);
            if (const auto proc = GetProcAddress(wtsLib_, "WTSUnRegisterSessionNotification")) {
                const auto fn = reinterpret_cast<UnregisterFn>(reinterpret_cast<void *>(proc));
                fn(msgHwnd_);
            }
            wtsRegistered_ = false;
        }
        if (wtsLib_) {
            FreeLibrary(wtsLib_);
            wtsLib_ = nullptr;
        }
    }

    void reinstallKeyboardHook() {
        if (kbHook_) {
            UnhookWindowsHookEx(kbHook_);
            kbHook_ = nullptr;
        }
        if (hInst_) kbHook_ = SetWindowsHookExW(WH_KEYBOARD_LL, keyboardProc, hInst_, 0);
    }

    void syncModifiersFromHardware() {
        leftCtrl_ = (GetAsyncKeyState(VK_LCONTROL) & 0x8000) != 0;
        rightCtrl_ = (GetAsyncKeyState(VK_RCONTROL) & 0x8000) != 0;
        leftAlt_ = (GetAsyncKeyState(VK_LMENU) & 0x8000) != 0;
        rightAlt_ = (GetAsyncKeyState(VK_RMENU) & 0x8000) != 0;
        leftShift_ = (GetAsyncKeyState(VK_LSHIFT) & 0x8000) != 0;
        rightShift_ = (GetAsyncKeyState(VK_RSHIFT) & 0x8000) != 0;
        leftWin_ = (GetAsyncKeyState(VK_LWIN) & 0x8000) != 0;
        rightWin_ = (GetAsyncKeyState(VK_RWIN) & 0x8000) != 0;
    }

    void recoverAfterWake() {
        primaryPress_ = 0;
        secondaryPress_ = 0;
        syncModifiersFromHardware();
        reinstallKeyboardHook();
        if (session_ == Session::Submitting) cancelActive(true, false);
        lastWallCheck_ = std::chrono::system_clock::now();
        lastTickCheckMs_ = GetTickCount64();
    }

    void cancelActive(bool notifyHost, bool playCue = true) {
        KillTimer(msgHwnd_, timerId(kTimerHoldThreshold));
        KillTimer(msgHwnd_, timerId(kTimerReadyCue));
        KillTimer(msgHwnd_, timerId(kTimerFinishTail));
        if (session_ == Session::Recording || session_ == Session::DrainingTail) {
            capture_.cancelRecording();
            lastActivityMs_ = GetTickCount64();
        }
        if (session_ != Session::Idle) {
            if (notifyHost) emitRawJsonLine(pttMessage("ptt_cancel") + "}");
            if (playCue) sound_.play(SoundCues::Cue::Cancel);
        }
        releaseOwnership();
        resultCard_.hide();
        pill_.setState("idle");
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
            case WM_SAYLO_AUDIO_CHUNK:
                self->drainChunks();
                return 0;
            case WM_SAYLO_AUDIO_LEVEL:
                if (self->session_ == Session::Recording) self->pill_.setAudioLevel(static_cast<float>(wp) / 1000.0f);
                return 0;
            case WM_SAYLO_AUDIO_ERROR: {
                decltype(errQueue_) errors;
                {
                    std::lock_guard lock(self->queueMu_);
                    std::swap(errors, self->errQueue_);
                }
                while (!errors.empty()) {
                    const auto &[stream, error] = errors.front();
                    if (self->capture_.isCurrentStream(stream)) {
                        if (self->session_ == Session::Recording || self->session_ == Session::DrainingTail) self->cancelActive(true);
                        emitRawJsonLine("{\"type\":\"error\",\"code\":\"audio_capture\",\"message\":" + jsonEscape(error) + "}");
                    }
                    errors.pop();
                }
                return 0;
            }
            case WM_SAYLO_STDIN_EOF:
                PostQuitMessage(0);
                return 0;
            case WM_POWERBROADCAST:
                if (wp == PBT_APMRESUMEAUTOMATIC || wp == PBT_APMRESUMESUSPEND) {
                    self->recoverAfterWake();
                }
                return TRUE;
            case kWmWtsSessionChange:
                if (wp == kWtsSessionUnlock || wp == kWtsSessionLock) {
                    self->recoverAfterWake();
                }
                return 0;
            case WM_TIMER:
                if (wp == self->timerId(kTimerHoldThreshold)) {
                    KillTimer(hwnd, wp);
                    self->onPrimaryHoldThreshold();
                    return 0;
                }
                if (wp == self->timerId(kTimerReadyCue)) {
                    KillTimer(hwnd, wp);
                    if (self->session_ == Session::Recording && self->directive_ != Directive::Recording && self->directive_ != Directive::Selection) {
                        self->sound_.play(SoundCues::Cue::Ready);
                    }
                    return 0;
                }
                if (wp == self->timerId(kTimerFinishTail)) { self->completeTailFinish(wp); return 0; }
                if (wp == kTimerIdleCooldown) {
                    const uint64_t nowTick = GetTickCount64();
                    const auto nowWall = std::chrono::system_clock::now();
                    const auto wallDeltaMs = std::chrono::duration_cast<std::chrono::milliseconds>(nowWall - self->lastWallCheck_).count();
                    const int64_t tickDeltaMs = static_cast<int64_t>(nowTick - self->lastTickCheckMs_);
                    self->lastWallCheck_ = nowWall;
                    self->lastTickCheckMs_ = nowTick;
                    if (wallDeltaMs - tickDeltaMs > 15000 || !self->kbHook_) {
                        self->recoverAfterWake();
                    }
                    if (self->session_ == Session::Submitting && self->submittingSinceMs_ > 0 && nowTick - self->submittingSinceMs_ >= 90000) {
                        self->cancelActive(true, false);
                    }
                    self->capture_.maybeIdleCooldown(nowTick - self->lastActivityMs_);
                    return 0;
                }
                break;
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    }

    HINSTANCE hInst_ = nullptr;
    HWND msgHwnd_ = nullptr;
    HHOOK kbHook_ = nullptr;
    HMODULE wtsLib_ = nullptr;
    bool wtsRegistered_ = false;
    std::chrono::system_clock::time_point lastWallCheck_{};
    uint64_t lastTickCheckMs_ = 0;
    uint64_t submittingSinceMs_ = 0;
    Settings settings_;
    ParsedWinHotkey primaryHk_;
    ParsedWinHotkey secondaryHk_;
    ParsedWinHotkey historyHk_;
    SoundCues sound_;
    DynamicIslandPill pill_;
    ResultCardWindow resultCard_;
    HistoryPickerWindow historyPicker_;
    ApprovalCardWindow approvalCard_;

    bool leftCtrl_ = false, rightCtrl_ = false;
    bool leftAlt_ = false, rightAlt_ = false;
    bool leftShift_ = false, rightShift_ = false;
    bool leftWin_ = false, rightWin_ = false;

    Session session_ = Session::Idle;
    Directive directive_ = Directive::None;
    Binding owner_ = Binding::Primary;
    int primaryPress_ = 0, secondaryPress_ = 0;
    std::string activeMode_;
    bool chunkContextSent_ = false;
    UINT_PTR holdSequence_ = 0;
    uint64_t pressedAtMs_ = 0;
    uint64_t lastStandaloneHistoryMs_ = 0;
    uint64_t lastActivityMs_ = 0;
    WinContext activeContext_;
    WinContext historyContext_;

    // Workers are stopped in the destructor body and precede their callback
    // queues, lock and windows in reverse member destruction order.
    std::mutex queueMu_;
    std::queue<std::string> hostLines_;
    std::queue<std::pair<UINT_PTR, std::string>> errQueue_;
    std::atomic<bool> stopping_{false};
    HANDLE stdinThread_ = nullptr;
    AudioCapture capture_;
};

VoiceWinBridge *VoiceWinBridge::instance = nullptr;

} // namespace

int WINAPI WinMain(HINSTANCE hInst, HINSTANCE, LPSTR, int) {
    SetProcessDPIAware();
    Gdiplus::GdiplusStartupInput gsi;
    ULONG_PTR gdipToken = 0;
    Gdiplus::GdiplusStartup(&gdipToken, &gsi, nullptr);

    int result = EXIT_FAILURE;
    {
        VoiceWinBridge bridge;
        if (bridge.init(hInst)) {
            MSG msg{};
            BOOL rc;
            while ((rc = GetMessageW(&msg, nullptr, 0, 0)) > 0) {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            if (rc == 0) result = static_cast<int>(msg.wParam);
        }
    }
    Gdiplus::GdiplusShutdown(gdipToken);
    return result;
}
