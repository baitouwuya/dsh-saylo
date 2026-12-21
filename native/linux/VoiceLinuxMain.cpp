#include "VoiceLinuxCapture.h"
#include "VoiceLinuxClipboard.h"
#include "VoiceLinuxInput.h"
#include "VoiceLinuxPanel.h"
#include "VoiceLinuxSound.h"

#include <QApplication>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSocketNotifier>
#include <QTimer>
#include <cerrno>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <mutex>
#include <fcntl.h>
#include <unistd.h>

using namespace saylo;

namespace {

struct Settings {
    bool enabled = true;
    bool floatingWidget = true;
    bool soundCues = true;
    bool hardwareAec = true;
    bool holdDirective = true;
    bool cancelEmptyDirective = true;
    bool voiceApproval = true;
    QString historyHotkey = QStringLiteral("double_right_option");
    QString pttHotkey = QStringLiteral("right_option");
    QString triggerMode = QStringLiteral("toggle");
    QString secondaryHotkey = QStringLiteral("off");
    QString secondaryAction = QStringLiteral("agent");
    QString secondaryTriggerMode = QStringLiteral("hold");
    QString micWarmMode = QStringLiteral("smart");
};

void emitJson(const QJsonObject &obj) {
    const QByteArray line = QJsonDocument(obj).toJson(QJsonDocument::Compact) + '\n';
    static std::mutex output;
    std::lock_guard lock(output);
    const char *next = line.constData();
    std::size_t remaining = static_cast<std::size_t>(line.size());
    while (remaining > 0) {
        const ssize_t n = ::write(STDOUT_FILENO, next, remaining);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) {
            if (n == 0) errno = EIO;
            std::perror("voice helper stdout");
            std::exit(EXIT_FAILURE);
        }
        next += n;
        remaining -= static_cast<std::size_t>(n);
    }
}

class VoiceLinuxBridge {
    enum class Session { Idle, Recording, DrainingTail, Submitting };
    enum class Binding { Primary, Secondary, Socket };
    enum class Directive { None, Pending, Recording, Selection };
    struct Press {
        int fd = -1;
        int code = -1;
    };
    static constexpr int kHoldMs = 350;

public:
    VoiceLinuxBridge() {
        sound_.enabled = settings_.soundCues;

        capture_.onAudioLevel = [this](float lvl) {
            pill_.setAudioLevel(lvl);
        };
        capture_.onAudioChunk = [this](QByteArray pcm) {
            QJsonObject msg;
            msg[QStringLiteral("type")] = QStringLiteral("ptt_chunk");
            msg[QStringLiteral("holdId")] = activeHoldId_;
            msg[QStringLiteral("sampleRate")] = AudioCapture::kSampleRate;
            msg[QStringLiteral("pcmBase64")] = QString::fromLatin1(pcm.toBase64());
            if (!chunkContextSent_) {
                chunkContextSent_ = true;
                msg[QStringLiteral("context")] = activeContext_.toJson();
            }
            emitJson(msg);
        };
        capture_.onCaptureError = [this](QString message) {
            if (session_ == Session::Recording || session_ == Session::DrainingTail) cancelActive(true);
            QJsonObject err;
            err[QStringLiteral("type")] = QStringLiteral("error");
            err[QStringLiteral("code")] = QStringLiteral("audio_capture");
            err[QStringLiteral("message")] = message;
            emitJson(err);
        };

        pill_.onCancelClicked = [this]() { cancelActive(true); };
        resultCard_.onCopy = [](const QString &text) { return ClipboardAndContext::copyToClipboard(text); };
        historyPicker_.onPick = [this](const QString &text) {
            const auto result = ClipboardAndContext::pasteText(text, historyContext_);
            sound_.play(result.ok ? SoundCues::Cue::Done : SoundCues::Cue::Error);
            if (!result.ok) pill_.setState(QStringLiteral("error"), result.error);
            else pill_.setState(result.mode == QStringLiteral("clipboard") ? QStringLiteral("copied") : QStringLiteral("pasted"));
        };
        approvalCard_.onAction = [](QString reqId, QString optId) {
            QJsonObject msg;
            msg[QStringLiteral("type")] = QStringLiteral("approval_action");
            msg[QStringLiteral("requestId")] = reqId;
            msg[QStringLiteral("optionId")] = optId;
            emitJson(msg);
        };

        input_.onKeyDown = [this](int fd, int code, ModState mods, qint64 atMs) { handleKeyDown(fd, code, mods, atMs); };
        input_.onKeyUp = [this](int fd, int code, qint64 atMs) { handleKeyUp(fd, code, atMs); };
        input_.onDeviceRemoved = [this](int fd) {
            if (primaryPress_.fd == fd) primaryPress_ = {};
            if (secondaryPress_.fd == fd) secondaryPress_ = {};
            if (ownerFd_ == fd) cancelActive(true);
        };
        input_.onSystemWake = [this]() {
            primaryPress_ = {};
            secondaryPress_ = {};
            if (session_ == Session::Submitting) cancelActive(true, false);
        };
        input_.onControlCommand = [this](QString cmd) { handleControlCommand(cmd); };
        reparseHotkeys();

        watchdogTimer_.setInterval(15000);
        QObject::connect(&watchdogTimer_, &QTimer::timeout, &capture_, [this]() {
            if (session_ == Session::Submitting && submittingSinceMs_ > 0
                && QDateTime::currentMSecsSinceEpoch() - submittingSinceMs_ >= 90000) {
                cancelActive(true, false);
            }
        });
        watchdogTimer_.start();

        tailTimer_.setSingleShot(true);
        tailTimer_.setTimerType(Qt::PreciseTimer);
        holdThresholdTimer_.setSingleShot(true);
        holdThresholdTimer_.setTimerType(Qt::PreciseTimer);
        QObject::connect(&holdThresholdTimer_, &QTimer::timeout, &capture_, [this]() {
            onPrimaryHoldThreshold();
        });
        readyCueTimer_.setSingleShot(true);
        QObject::connect(&readyCueTimer_, &QTimer::timeout, &capture_, [this]() {
            if (session_ == Session::Recording && directive_ != Directive::Recording && directive_ != Directive::Selection) {
                sound_.play(SoundCues::Cue::Ready);
            }
        });

        setupStdinReader();

        QJsonObject ready;
        ready[QStringLiteral("type")] = QStringLiteral("ready");
        ready[QStringLiteral("accessibility")] = input_.hasKeyboardAccess();
        ready[QStringLiteral("micStatus")] = QStringLiteral("authorized");
        ready[QStringLiteral("pid")] = static_cast<int>(::getpid());
        emitJson(ready);
    }

private:
    void setupStdinReader() {
        const int flags = ::fcntl(STDIN_FILENO, F_GETFL, 0);
        if (flags >= 0) ::fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK);
        stdinNotifier_ = new QSocketNotifier(STDIN_FILENO, QSocketNotifier::Read, &capture_);
        QObject::connect(stdinNotifier_, &QSocketNotifier::activated, &capture_, [this]() {
            char buf[4096];
            bool eof = false;
            while (true) {
                const ssize_t n = ::read(STDIN_FILENO, buf, sizeof(buf));
                if (n > 0) {
                    stdinBuf_.append(buf, static_cast<int>(n));
                } else if (n == 0) {
                    eof = true;
                    break;
                } else {
                    break;
                }
            }
            while (true) {
                const int idx = stdinBuf_.indexOf('\n');
                if (idx < 0) break;
                const QByteArray line = stdinBuf_.left(idx).trimmed();
                stdinBuf_.remove(0, idx + 1);
                if (!line.isEmpty()) handleHostMessage(line);
            }
            if (eof) {
                stdinNotifier_->setEnabled(false);
                QApplication::quit();
            }
        });
    }

    void handleHostMessage(const QByteArray &line) {
        QJsonParseError err{};
        const QJsonDocument doc = QJsonDocument::fromJson(line, &err);
        if (err.error != QJsonParseError::NoError || !doc.isObject()) return;
        const QJsonObject msg = doc.object();
        const QString type = msg.value(QStringLiteral("type")).toString();

        if (type == QStringLiteral("settings")) {
            settings_.enabled = msg.value(QStringLiteral("enabled")).toBool(true);
            settings_.floatingWidget = msg.value(QStringLiteral("floatingWidget")).toBool(true);
            settings_.soundCues = msg.value(QStringLiteral("soundCues")).toBool(true);
            settings_.hardwareAec = msg.value(QStringLiteral("hardwareAec")).toBool(true);
            settings_.holdDirective = msg.value(QStringLiteral("holdDirective")).toBool(true);
            settings_.cancelEmptyDirective = msg.value(QStringLiteral("cancelEmptyDirective")).toBool(true);
            settings_.voiceApproval = msg.value(QStringLiteral("voiceApproval")).toBool(true);
            settings_.historyHotkey = msg.value(QStringLiteral("historyHotkey")).toString(QStringLiteral("double_right_option"));
            settings_.pttHotkey = msg.value(QStringLiteral("pttHotkey")).toString(QStringLiteral("right_option"));
            settings_.triggerMode = msg.value(QStringLiteral("triggerMode")).toString(QStringLiteral("toggle"));
            settings_.secondaryHotkey = msg.value(QStringLiteral("secondaryHotkey")).toString(QStringLiteral("off"));
            settings_.secondaryAction = msg.value(QStringLiteral("secondaryAction")).toString(QStringLiteral("agent"));
            settings_.secondaryTriggerMode = msg.value(QStringLiteral("secondaryTriggerMode")).toString(QStringLiteral("hold"));
            settings_.micWarmMode = msg.value(QStringLiteral("micWarmMode")).toString(QStringLiteral("smart"));
            reparseHotkeys();

            sound_.enabled = settings_.soundCues;
            capture_.setWarmMode(settings_.micWarmMode);
            if (!settings_.enabled || !settings_.floatingWidget) {
                pill_.hideIsland();
            }
            emitJson({{QStringLiteral("type"), QStringLiteral("settings_applied")},
                      {QStringLiteral("hardwareAec"), settings_.hardwareAec}});
        } else if (type == QStringLiteral("status")) {
            handleStatus(msg);
        } else if (type == QStringLiteral("partial_transcript")) {
            if (session_ != Session::Idle) pill_.setPartialText(msg.value(QStringLiteral("text")).toString());
        } else if (type == QStringLiteral("directive_ready")) {
            if (session_ == Session::Idle) return;
            if (msg.value(QStringLiteral("cancelled")).toBool()) {
                cancelActive(false);
            } else {
                pill_.setDirective(msg.value(QStringLiteral("text")).toString());
                if (settings_.floatingWidget && session_ == Session::Recording) pill_.setState(QStringLiteral("listening"));
            }
        } else if (type == QStringLiteral("island_result")) {
            handleIslandResult(msg);
        } else if (type == QStringLiteral("history_items")) {
            historyPicker_.setItems(msg.value(QStringLiteral("items")).toArray());
        } else if (type == QStringLiteral("paste_text")) {
            const auto result = session_ == Session::Submitting
                ? ClipboardAndContext::pasteText(msg.value(QStringLiteral("text")).toString(), activeContext_,
                                                 msg.value(QStringLiteral("targetPid")).toInt())
                : PasteResult{false, QStringLiteral("failed"), QStringLiteral("语音输入已取消")};
            QJsonObject res{{QStringLiteral("type"), QStringLiteral("paste_result")},
                            {QStringLiteral("id"), msg.value(QStringLiteral("id"))},
                            {QStringLiteral("ok"), result.ok}, {QStringLiteral("mode"), result.mode}};
            if (!result.ok) res[QStringLiteral("error")] = result.error;
            emitJson(res);
        } else if (type == QStringLiteral("approval")) {
            approvalCard_.setApproval(msg.value(QStringLiteral("approval")));
        } else if (type == QStringLiteral("approval_feedback")) {
            approvalCard_.setFeedback(msg.value(QStringLiteral("requestId")).toString(),
                                      msg.value(QStringLiteral("message")).toString());
        } else if (type == QStringLiteral("auto_release")) {
            if (msg.value(QStringLiteral("holdId")).toString() == activeHoldId_) finishActive();
        } else if (type == QStringLiteral("stop")) {
            cancelActive(false);
        } else if (type == QStringLiteral("quit")) {
            cancelActive(false, false);
            QApplication::quit();
        }
    }

    void handleStatus(const QJsonObject &msg) {
        const QString state = msg.value(QStringLiteral("state")).toString();
        // A queued processing status must not reopen a cancelled island.
        if (session_ == Session::Idle && (state == QStringLiteral("transcribing") || state == QStringLiteral("polishing")
                                       || state == QStringLiteral("dictating") || state == QStringLiteral("listening"))) return;
        const bool done = state == QStringLiteral("pasted") || state == QStringLiteral("copied");
        const bool error = state == QStringLiteral("error");
        if (done || error || state == QStringLiteral("idle")) {
            if (session_ == Session::Submitting) {
                // A final card releases ownership itself; only an unfinished stream can remain here.
                resultCard_.hide();
                releaseOwnership();
            } else if (session_ != Session::Idle) {
                if (!error) return;
                cancelActive(false, false);
            }
            if (done) sound_.play(SoundCues::Cue::Done);
            if (error) sound_.play(SoundCues::Cue::Error);
        }
        if (settings_.floatingWidget) pill_.setState(state, msg.value(QStringLiteral("error")).toString());
    }

    void handleIslandResult(const QJsonObject &msg) {
        const QString captureId = msg.value(QStringLiteral("captureId")).toString();
        const QString status = msg.value(QStringLiteral("status")).toString();
        if (session_ != Session::Submitting || !resultCard_.matchesCapture(captureId)) return;
        const bool ended = status == QStringLiteral("cancelled") || status == QStringLiteral("error");
        const bool streaming = !ended && msg.value(QStringLiteral("streaming")).toBool(status == QStringLiteral("streaming"));
        pill_.hideIsland();
        if (!streaming) releaseOwnership();
        if (ended) {
            resultCard_.endStream();
            return;
        }
        const bool shown = resultCard_.showResult(msg.value(QStringLiteral("title")).toString(),
                                                  msg.value(QStringLiteral("text")).toString(), streaming);
        if (shown && !streaming) sound_.play(SoundCues::Cue::Done);
    }

    void handleControlCommand(const QString &cmd) {
        if (cmd == QStringLiteral("toggle")) {
            if (session_ == Session::Recording) finishActive();
            else if (session_ == Session::Idle) startCapture(Binding::Socket, -1);
        } else if (cmd == QStringLiteral("history")) {
            toggleHistory();
        } else if (cmd == QStringLiteral("cancel")) {
            cancelActive(true);
        }
    }

    void toggleHistory() {
        if (!historyPicker_.isVisible()) historyContext_ = ClipboardAndContext::captureContext();
        historyPicker_.toggleShow();
    }

    void reparseHotkeys() {
        primaryHk_ = parseHotkeySpec(settings_.pttHotkey);
        secondaryHk_ = parseHotkeySpec(settings_.secondaryHotkey);
        historyHk_ = parseHotkeySpec(settings_.historyHotkey);
    }

    void handleKeyDown(int fd, int code, ModState mods, qint64 now) {
        if (code == KEY_ESC) {
            if (session_ != Session::Idle) cancelActive(true);
            else {
                historyPicker_.hide();
                resultCard_.hide();
            }
            return;
        }
        if (!settings_.enabled) return;

        const bool primary = primaryHk_.matchesDown(code, mods);
        const bool sharedHistory = historyHk_.isDoubleTap && historyHk_.sameSingleKey(primaryHk_);
        if (!sharedHistory && historyHk_.matchesDown(code, mods)) {
            if (historyHk_.isDoubleTap && now - lastStandaloneHistoryMs_ >= 420) {
                lastStandaloneHistoryMs_ = now;
                return;
            }
            lastStandaloneHistoryMs_ = 0;
            toggleHistory();
            return;
        }

        // A modifier used as a normal shortcut (e.g. Right Ctrl+C) isn't a PTT hold.
        if (!primary && primaryPress_.fd == fd && owner_ == Binding::Primary && session_ == Session::Recording
            && primaryHk_.isModifierOnly && directive_ != Directive::Recording && directive_ != Directive::Selection) {
            cancelActive(true, false);
            return;
        }
        if (!primary && !secondaryHk_.matchesDown(code, mods)) return;
        const Binding binding = primary ? Binding::Primary : Binding::Secondary;
        Press &press = primary ? primaryPress_ : secondaryPress_;
        if (press.fd >= 0) return;
        press = {fd, code};

        if (session_ == Session::Idle) {
            pressedAtMs_ = now;
            startCapture(binding, fd);
        } else if (session_ == Session::Recording && owner_ == binding) {
            if (primary && sharedHistory && directive_ == Directive::None && now - pressedAtMs_ < 420) {
                cancelActive(true, false);
                toggleHistory();
            } else if (activeMode_ == QStringLiteral("toggle")) {
                finishActive();
            }
        }
    }

    void handleKeyUp(int fd, int code, qint64 now) {
        Binding binding;
        if (primaryPress_.fd == fd && primaryPress_.code == code) {
            primaryPress_ = {};
            binding = Binding::Primary;
        } else if (secondaryPress_.fd == fd && secondaryPress_.code == code) {
            secondaryPress_ = {};
            binding = Binding::Secondary;
        } else {
            return;
        }
        if (session_ != Session::Recording || owner_ != binding || ownerFd_ != fd) return;
        holdThresholdTimer_.stop();
        if (directive_ == Directive::Pending) {
            if (now - pressedAtMs_ >= kHoldMs) onPrimaryHoldThreshold();
            else {
                directive_ = Directive::None;
                capture_.setStreamingAllowed(true);
            }
        }
        if (directive_ == Directive::Selection) {
            finishActive();
        } else if (directive_ == Directive::Recording) {
            const QByteArray directive = capture_.splitDirective();
            directive_ = Directive::None;
            if (settings_.cancelEmptyDirective && AudioCapture::computeRms(directive) < 0.008) {
                cancelActive(true);
                return;
            }
            emitJson({{QStringLiteral("type"), QStringLiteral("ptt_directive_audio")},
                      {QStringLiteral("holdId"), activeHoldId_},
                      {QStringLiteral("sampleRate"), AudioCapture::kSampleRate},
                      {QStringLiteral("pcmBase64"), QString::fromLatin1(directive.toBase64())}});
            if (settings_.floatingWidget) pill_.setState(QStringLiteral("listening"));
        } else if (activeMode_ == QStringLiteral("hybrid") && now - pressedAtMs_ < kHoldMs) {
            activeMode_ = QStringLiteral("toggle");
        } else if (activeMode_ != QStringLiteral("toggle")) {
            finishActive();
        }
    }

    void onPrimaryHoldThreshold() {
        if (session_ != Session::Recording || directive_ != Directive::Pending) return;
        // Don't inject Ctrl+Shift+C into a browser when Shift is the actual hotkey.
        const bool shiftHeld = primaryHk_.keyCode == KEY_LEFTSHIFT || primaryHk_.keyCode == KEY_RIGHTSHIFT
            || primaryHk_.needShift;
        if (!shiftHeld) ClipboardAndContext::probeActiveSelection(activeContext_);
        if (!activeContext_.selectedText.trimmed().isEmpty()) {
            directive_ = Directive::Selection;
            pill_.setDirective(activeContext_.isEditableText ? QStringLiteral("选区改写") : QStringLiteral("选区解读"));
        } else {
            directive_ = Directive::Recording;
            emitJson({{QStringLiteral("type"), QStringLiteral("ptt_directive_start")},
                      {QStringLiteral("holdId"), activeHoldId_}});
        }
        sound_.play(SoundCues::Cue::Directive);
        if (settings_.floatingWidget) pill_.setState(QStringLiteral("directive"));
    }

    void startCapture(Binding binding, int fd) {
        const bool secondary = binding == Binding::Secondary;
        const QString source = binding == Binding::Socket ? QStringLiteral("socket")
            : (secondary ? settings_.secondaryHotkey : settings_.pttHotkey);
        const QString requestId = approvalCard_.activeRequestId();
        owner_ = binding;
        ownerFd_ = fd;
        activeMode_ = binding == Binding::Socket ? QStringLiteral("toggle")
            : (secondary ? settings_.secondaryTriggerMode : settings_.triggerMode);
        const bool pending = binding == Binding::Primary && activeMode_ == QStringLiteral("toggle")
            && settings_.holdDirective && requestId.isEmpty();
        directive_ = pending ? Directive::Pending : Directive::None;
        chunkContextSent_ = false;
        activeHoldId_ = QString::number(++holdSequence_);
        session_ = Session::Recording;
        historyPicker_.hide();
        resultCard_.beginCapture();
        if (settings_.floatingWidget) {
            pill_.setDirective({});
            pill_.setPartialText({});
            pill_.setState(QStringLiteral("preparing"));
        }
        capture_.startRecording(requestId.isEmpty(), pending);
        if (pending) holdThresholdTimer_.start(kHoldMs);
        activeContext_ = ClipboardAndContext::captureContext();

        QJsonObject start;
        start[QStringLiteral("type")] = QStringLiteral("ptt_start");
        start[QStringLiteral("holdId")] = activeHoldId_;
        start[QStringLiteral("source")] = source;
        start[QStringLiteral("intent")] = secondary ? settings_.secondaryAction : QStringLiteral("dictation");
        start[QStringLiteral("context")] = activeContext_.toJson();
        if (settings_.voiceApproval && !requestId.isEmpty()) start[QStringLiteral("requestId")] = requestId;
        emitJson(start);

        if (binding == Binding::Primary && historyHk_.isDoubleTap && historyHk_.sameSingleKey(primaryHk_)) {
            readyCueTimer_.start(240);
        } else {
            sound_.play(SoundCues::Cue::Ready);
        }
        if (settings_.floatingWidget) pill_.setState(QStringLiteral("listening"));
    }

    void finishActive() {
        if (session_ != Session::Recording || directive_ == Directive::Recording) return;
        holdThresholdTimer_.stop();
        readyCueTimer_.stop();
        capture_.setStreamingAllowed(false);
        session_ = Session::DrainingTail;
        const int tailMs = activeMode_ == QStringLiteral("toggle") && directive_ != Directive::Selection ? 45 : 145;
        QObject::connect(&tailTimer_, &QTimer::timeout, &capture_, [this, holdId = activeHoldId_]() {
            if (session_ == Session::DrainingTail && holdId == activeHoldId_) submitRecording();
        }, Qt::SingleShotConnection);
        tailTimer_.start(tailMs);
    }

    void submitRecording() {
        const auto result = capture_.finishRecording();
        session_ = Session::Submitting;
        submittingSinceMs_ = QDateTime::currentMSecsSinceEpoch();
        const bool selectionDirect = directive_ == Directive::Selection;
        if (result.fullPcm.isEmpty() || (selectionDirect && settings_.cancelEmptyDirective
                                        && AudioCapture::computeRms(result.fullPcm) < 0.008)) {
            cancelActive(true, !result.fullPcm.isEmpty());
            return;
        }
        QJsonObject msg;
        msg[QStringLiteral("type")] = QStringLiteral("ptt_audio");
        msg[QStringLiteral("holdId")] = activeHoldId_;
        msg[QStringLiteral("sampleRate")] = AudioCapture::kSampleRate;
        msg[QStringLiteral("pcmBase64")] = QString::fromLatin1(result.fullPcm.toBase64());
        if (!result.tailPcm.isEmpty()) msg[QStringLiteral("tailPcmBase64")] = QString::fromLatin1(result.tailPcm.toBase64());
        msg[QStringLiteral("durationMs")] = result.durationMs;
        if (selectionDirect) msg[QStringLiteral("selectionDirect")] = true;
        msg[QStringLiteral("context")] = activeContext_.toJson();
        if (settings_.floatingWidget) pill_.setState(QStringLiteral("transcribing"));
        emitJson(msg);
    }

    void releaseOwnership() {
        session_ = Session::Idle;
        submittingSinceMs_ = 0;
        activeHoldId_.clear();
        ownerFd_ = -1;
        directive_ = Directive::None;
    }

    void cancelActive(bool notifyHost, bool playCue = true) {
        holdThresholdTimer_.stop();
        readyCueTimer_.stop();
        tailTimer_.stop();
        tailTimer_.disconnect(&capture_);
        if (session_ == Session::Recording || session_ == Session::DrainingTail) capture_.cancelRecording();
        if (session_ != Session::Idle) {
            if (notifyHost) {
                emitJson({{QStringLiteral("type"), QStringLiteral("ptt_cancel")},
                          {QStringLiteral("holdId"), activeHoldId_}});
            }
            if (playCue) sound_.play(SoundCues::Cue::Cancel);
        }
        releaseOwnership();
        resultCard_.hide();
        pill_.setDirective({});
        pill_.setPartialText({});
        pill_.hideIsland();
    }

    Settings settings_;
    ParsedHotkey primaryHk_;
    ParsedHotkey secondaryHk_;
    ParsedHotkey historyHk_;
    SoundCues sound_;
    AudioCapture capture_;
    GlobalInputMonitor input_;
    DynamicIslandPill pill_;
    MarkdownResultCard resultCard_;
    QuickHistoryPicker historyPicker_;
    ApprovalCard approvalCard_;
    QTimer tailTimer_;
    QTimer holdThresholdTimer_;
    QTimer readyCueTimer_;
    QTimer watchdogTimer_;
    QSocketNotifier *stdinNotifier_ = nullptr;
    QByteArray stdinBuf_;

    Session session_ = Session::Idle;
    qint64 submittingSinceMs_ = 0;
    Directive directive_ = Directive::None;
    Binding owner_ = Binding::Socket;
    int ownerFd_ = -1;
    Press primaryPress_;
    Press secondaryPress_;
    qint64 pressedAtMs_ = 0;
    QString activeMode_;
    bool chunkContextSent_ = false;
    qint64 lastStandaloneHistoryMs_ = 0;
    quint64 holdSequence_ = 0;
    QString activeHoldId_;
    LinuxContext activeContext_;
    LinuxContext historyContext_;
};

} // namespace

int main(int argc, char *argv[]) {
    std::signal(SIGPIPE, SIG_IGN);
    QApplication app(argc, argv);
    app.setQuitOnLastWindowClosed(false);
    app.setApplicationName(QStringLiteral("dsh-saylo"));

    VoiceLinuxBridge bridge;
    return app.exec();
}
