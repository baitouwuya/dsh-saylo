#include "VoiceLinuxCapture.h"
#include "VoiceLinuxClipboard.h"
#include "VoiceLinuxInput.h"
#include "VoiceLinuxPanel.h"
#include "VoiceLinuxSound.h"

#include <QApplication>
#include <QDateTime>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSocketNotifier>
#include <QTimer>
#include <QUuid>
#include <cstdio>
#include <fcntl.h>
#include <unistd.h>

using namespace saylo;

namespace {

struct Settings {
    bool enabled = true;
    bool floatingWidget = true;
    bool soundCues = true;
    bool holdDirective = true;
    bool cancelEmptyDirective = true;
    bool voiceApproval = true;
    QString historyHotkey = QStringLiteral("double_right_control");
    QString pttHotkey = QStringLiteral("right_control");
    QString triggerMode = QStringLiteral("toggle");
    QString secondaryHotkey = QStringLiteral("off");
    QString secondaryAction = QStringLiteral("agent");
    QString secondaryTriggerMode = QStringLiteral("hold");
    QString micWarmMode = QStringLiteral("smart");
};

void emitJson(const QJsonObject &obj) {
    const QByteArray line = QJsonDocument(obj).toJson(QJsonDocument::Compact) + '\n';
    const ssize_t ignored = ::write(STDOUT_FILENO, line.constData(), static_cast<size_t>(line.size()));
    (void)ignored;
}

class VoiceLinuxBridge {
public:
    VoiceLinuxBridge() {
        sound_.enabled = settings_.soundCues;

        capture_.onAudioLevel = [this](float lvl) {
            pill_.setAudioLevel(lvl);
        };
        capture_.onAudioChunk = [this](QByteArray pcm) {
            if (!activeHold_ || directivePhase_) return;
            QJsonObject msg;
            msg[QStringLiteral("type")] = QStringLiteral("ptt_chunk");
            msg[QStringLiteral("sampleRate")] = AudioCapture::kSampleRate;
            msg[QStringLiteral("pcmBase64")] = QString::fromLatin1(pcm.toBase64());
            if (!chunkContextSent_) {
                chunkContextSent_ = true;
                msg[QStringLiteral("context")] = activeContext_.toJson();
            }
            emitJson(msg);
        };
        capture_.onCaptureError = [this](QString message) {
            cancelActive(true);
            QJsonObject err;
            err[QStringLiteral("type")] = QStringLiteral("error");
            err[QStringLiteral("code")] = QStringLiteral("audio_capture");
            err[QStringLiteral("message")] = message;
            emitJson(err);
        };

        pill_.onCancelClicked = [this]() { cancelActive(true); };
        resultCard_.onCopy = [](QString text) { ClipboardAndContext::copyToClipboard(text); };
        historyPicker_.onPick = [this](QString text) {
            const QString mode = ClipboardAndContext::pasteText(text, activeContext_.appName);
            sound_.play(SoundCues::Cue::Done);
            pill_.setState(mode == QStringLiteral("clipboard") ? QStringLiteral("copied") : QStringLiteral("pasted"));
        };
        approvalCard_.onAction = [](QString reqId, QString optId) {
            QJsonObject msg;
            msg[QStringLiteral("type")] = QStringLiteral("approval_action");
            msg[QStringLiteral("requestId")] = reqId;
            msg[QStringLiteral("optionId")] = optId;
            emitJson(msg);
        };

        input_.onKeyDown = [this](int code, bool altHeld) { handleKeyDown(code, altHeld); };
        input_.onKeyUp = [this](int code) { handleKeyUp(code); };
        input_.onControlCommand = [this](QString cmd) { handleControlCommand(cmd); };

        holdThresholdTimer_.setSingleShot(true);
        QObject::connect(&holdThresholdTimer_, &QTimer::timeout, &capture_, [this]() {
            onPrimaryHoldThreshold();
        });
        readyCueTimer_.setSingleShot(true);
        QObject::connect(&readyCueTimer_, &QTimer::timeout, &capture_, [this]() {
            if (activeHold_ && !directivePhase_ && !selectionDirectMode_) {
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
            settings_.holdDirective = msg.value(QStringLiteral("holdDirective")).toBool(true);
            settings_.cancelEmptyDirective = msg.value(QStringLiteral("cancelEmptyDirective")).toBool(true);
            settings_.voiceApproval = msg.value(QStringLiteral("voiceApproval")).toBool(true);
            settings_.historyHotkey = msg.value(QStringLiteral("historyHotkey")).toString(QStringLiteral("double_right_control"));
            settings_.pttHotkey = msg.value(QStringLiteral("pttHotkey")).toString(QStringLiteral("right_control"));
            settings_.triggerMode = msg.value(QStringLiteral("triggerMode")).toString(QStringLiteral("toggle"));
            settings_.secondaryHotkey = msg.value(QStringLiteral("secondaryHotkey")).toString(QStringLiteral("off"));
            settings_.secondaryAction = msg.value(QStringLiteral("secondaryAction")).toString(QStringLiteral("agent"));
            settings_.secondaryTriggerMode = msg.value(QStringLiteral("secondaryTriggerMode")).toString(QStringLiteral("hold"));
            settings_.micWarmMode = msg.value(QStringLiteral("micWarmMode")).toString(QStringLiteral("smart"));

            sound_.enabled = settings_.soundCues;
            capture_.setWarmMode(settings_.micWarmMode);
            if (!settings_.enabled || !settings_.floatingWidget) {
                pill_.hideIsland();
            }
            emitJson({{QStringLiteral("type"), QStringLiteral("settings_applied")}});
        } else if (type == QStringLiteral("status")) {
            const QString state = msg.value(QStringLiteral("state")).toString();
            const QString errMsg = msg.value(QStringLiteral("error")).toString();
            if (state == QStringLiteral("pasted") || state == QStringLiteral("copied")) {
                sound_.play(SoundCues::Cue::Done);
            } else if (state == QStringLiteral("error")) {
                sound_.play(SoundCues::Cue::Error);
            }
            if (settings_.floatingWidget) {
                pill_.setState(state, errMsg);
            }
        } else if (type == QStringLiteral("partial_transcript")) {
            pill_.setPartialText(msg.value(QStringLiteral("text")).toString());
        } else if (type == QStringLiteral("directive_ready")) {
            if (msg.value(QStringLiteral("cancelled")).toBool()) {
                cancelActive(false);
                sound_.play(SoundCues::Cue::Cancel);
            } else {
                pill_.setDirective(msg.value(QStringLiteral("text")).toString());
                pill_.setState(QStringLiteral("listening"));
            }
        } else if (type == QStringLiteral("island_result")) {
            const QString title = msg.value(QStringLiteral("title")).toString();
            const QString text = msg.value(QStringLiteral("text")).toString();
            const bool streaming = msg.value(QStringLiteral("streaming")).toBool(false);
            pill_.hideIsland();
            resultCard_.showResult(title, text, streaming);
            if (!streaming) sound_.play(SoundCues::Cue::Done);
        } else if (type == QStringLiteral("history_items")) {
            historyPicker_.setItems(msg.value(QStringLiteral("items")).toArray());
        } else if (type == QStringLiteral("paste_text")) {
            const QJsonValue id = msg.value(QStringLiteral("id"));
            const QString text = msg.value(QStringLiteral("text")).toString();
            const QString mode = ClipboardAndContext::pasteText(text, activeContext_.appName);
            QJsonObject res;
            res[QStringLiteral("type")] = QStringLiteral("paste_result");
            res[QStringLiteral("id")] = id;
            res[QStringLiteral("ok")] = true;
            res[QStringLiteral("mode")] = mode;
            emitJson(res);
        } else if (type == QStringLiteral("approval")) {
            approvalCard_.setApproval(msg.value(QStringLiteral("approval")));
        } else if (type == QStringLiteral("auto_release")) {
            const QString holdId = msg.value(QStringLiteral("holdId")).toString();
            if (activeHold_ && holdId == activeHoldId_) {
                finishActive(false);
            }
        } else if (type == QStringLiteral("stop")) {
            cancelActive(false);
        } else if (type == QStringLiteral("quit")) {
            capture_.cancelRecording();
            QApplication::quit();
        }
    }

    void handleControlCommand(const QString &cmd) {
        if (cmd == QStringLiteral("toggle")) {
            if (activeHold_) finishActive(false);
            else startCapture(QStringLiteral("dictation"), QStringLiteral("socket"), false);
        } else if (cmd == QStringLiteral("history")) {
            historyPicker_.toggleShow();
        } else if (cmd == QStringLiteral("cancel")) {
            cancelActive(true);
        }
    }

    void handleKeyDown(int code, bool altHeld) {
        if (!settings_.enabled) return;

        // Esc cancels active dictation or closes overlays.
        if (code == KEY_ESC) {
            if (activeHold_) {
                cancelActive(true);
                return;
            }
            if (historyPicker_.isVisible()) historyPicker_.hide();
            if (resultCard_.isVisible()) resultCard_.hide();
            return;
        }

        // Alt+H / Alt+V history picker
        if (altHeld && ((settings_.historyHotkey == QStringLiteral("option+h") && code == KEY_H)
                     || (settings_.historyHotkey == QStringLiteral("option+v") && code == KEY_V))) {
            historyPicker_.toggleShow();
            return;
        }

        // Standalone double-tap history key when it differs from primary hotkey
        if (settings_.historyHotkey == QStringLiteral("double_right_control")
            && settings_.pttHotkey != QStringLiteral("right_control") && code == KEY_RIGHTCTRL) {
            const qint64 now = QDateTime::currentMSecsSinceEpoch();
            if (now - lastStandaloneHistoryMs_ < 420) {
                lastStandaloneHistoryMs_ = 0;
                historyPicker_.toggleShow();
                return;
            }
            lastStandaloneHistoryMs_ = now;
        } else if (settings_.historyHotkey == QStringLiteral("double_right_option")
            && settings_.pttHotkey != QStringLiteral("right_option") && code == KEY_RIGHTALT) {
            const qint64 now = QDateTime::currentMSecsSinceEpoch();
            if (now - lastStandaloneHistoryMs_ < 420) {
                lastStandaloneHistoryMs_ = 0;
                historyPicker_.toggleShow();
                return;
            }
            lastStandaloneHistoryMs_ = now;
        } else if (settings_.historyHotkey == QStringLiteral("double_f5")
            && settings_.pttHotkey != QStringLiteral("f5") && code == KEY_F5) {
            const qint64 now = QDateTime::currentMSecsSinceEpoch();
            if (now - lastStandaloneHistoryMs_ < 420) {
                lastStandaloneHistoryMs_ = 0;
                historyPicker_.toggleShow();
                return;
            }
            lastStandaloneHistoryMs_ = now;
        }

        const bool primaryIsChord = (settings_.pttHotkey == QStringLiteral("option+space"));
        const int primaryCode = primaryIsChord ? KEY_SPACE : hotkeyNameToEvdev(settings_.pttHotkey);
        const int secondaryCode = hotkeyNameToEvdev(settings_.secondaryHotkey);
        const bool primaryMatched = primaryIsChord ? (altHeld && code == KEY_SPACE)
                                                   : (primaryCode >= 0 && code == primaryCode);

        // If user holds a modifier primary key (Right Ctrl / Right Alt) and presses another key
        // (e.g. Right Ctrl + C), treat it as a normal keyboard shortcut and cancel dictation silently.
        if (!primaryMatched && primaryKeyDown_ && activeHold_
            && (settings_.pttHotkey == QStringLiteral("right_control") || settings_.pttHotkey == QStringLiteral("right_option"))
            && !directivePhase_ && !selectionDirectMode_) {
            cancelActive(true, false);
            return;
        }

        if (primaryMatched) {
            if (primaryKeyDown_) return;
            primaryKeyDown_ = true;
            const qint64 now = QDateTime::currentMSecsSinceEpoch();

            // Double-tap primary key (Right Ctrl, Right Alt, or F5) → cancel first tap silently & open Quick History Picker.
            const bool doubleTapMatchesPrimary =
                (settings_.historyHotkey == QStringLiteral("double_right_control") && settings_.pttHotkey == QStringLiteral("right_control"))
                || (settings_.historyHotkey == QStringLiteral("double_right_option") && settings_.pttHotkey == QStringLiteral("right_option"))
                || (settings_.historyHotkey == QStringLiteral("double_f5") && settings_.pttHotkey == QStringLiteral("f5"));
            if (doubleTapMatchesPrimary
                && activeHold_ && !directivePhase_ && !selectionDirectMode_
                && (now - lastPrimaryDownMs_) < 420) {
                lastPrimaryDownMs_ = 0;
                cancelActive(true, false);
                historyPicker_.toggleShow();
                return;
            }
            lastPrimaryDownMs_ = now;

            if (activeHold_) {
                // Second tap in toggle mode finishes recording immediately (45ms tail).
                if (activeToggleMode_) {
                    finishActive(false);
                }
                return;
            }

            if (historyPicker_.isVisible()) historyPicker_.hide();
            if (resultCard_.isVisible()) resultCard_.hide();

            const bool isToggle = (settings_.triggerMode == QStringLiteral("toggle"));
            startCapture(QStringLiteral("dictation"), settings_.pttHotkey, !isToggle);
            if (isToggle && settings_.holdDirective) {
                holdThresholdTimer_.start(350);
            }
            return;
        }

        if (secondaryCode >= 0 && code == secondaryCode) {
            if (secondaryKeyDown_) return;
            secondaryKeyDown_ = true;
            if (activeHold_) {
                if (activeToggleMode_) finishActive(false);
                return;
            }
            const bool isHold = (settings_.secondaryTriggerMode != QStringLiteral("toggle"));
            startCapture(settings_.secondaryAction, settings_.secondaryHotkey, isHold);
        }
    }

    void handleKeyUp(int code) {
        const bool primaryIsChord = (settings_.pttHotkey == QStringLiteral("option+space"));
        const int primaryCode = primaryIsChord ? KEY_SPACE : hotkeyNameToEvdev(settings_.pttHotkey);
        const int secondaryCode = hotkeyNameToEvdev(settings_.secondaryHotkey);

        if (primaryCode >= 0 && code == primaryCode) {
            primaryKeyDown_ = false;
            holdThresholdTimer_.stop();
            if (!activeHold_) return;

            if (selectionDirectMode_) {
                finishActive(true);
                return;
            }
            if (directivePhase_) {
                // End directive phase, keep recording seamlessly for the main body!
                directivePhase_ = false;
                const QByteArray dirPcm = capture_.splitDirective(true);
                if (settings_.cancelEmptyDirective && AudioCapture::computeRms(dirPcm) < 0.008) {
                    cancelActive(true);
                    return;
                }
                QJsonObject msg;
                msg[QStringLiteral("type")] = QStringLiteral("ptt_directive_audio");
                msg[QStringLiteral("sampleRate")] = AudioCapture::kSampleRate;
                msg[QStringLiteral("pcmBase64")] = QString::fromLatin1(dirPcm.toBase64());
                emitJson(msg);
                pill_.setState(QStringLiteral("listening"));
                return;
            }
            if (!activeToggleMode_) {
                finishActive(false);
            }
            return;
        }

        if (secondaryCode >= 0 && code == secondaryCode) {
            secondaryKeyDown_ = false;
            if (activeHold_ && !activeToggleMode_) {
                finishActive(false);
            }
        }
    }

    void onPrimaryHoldThreshold() {
        if (!primaryKeyDown_ || !activeHold_ || !activeToggleMode_) return;
        // User held F5 >= 350ms!
        if (!activeContext_.selectedText.trimmed().isEmpty()) {
            // Hold-to-Rewrite / Read-Only Selection Card: single phase until release!
            selectionDirectMode_ = true;
            directivePhase_ = false;
            sound_.play(SoundCues::Cue::Directive);
            pill_.setDirective(activeContext_.isEditableText ? QStringLiteral("选区改写") : QStringLiteral("选区解读"));
            pill_.setState(QStringLiteral("directive"));
        } else {
            // Hold-to-Direct: record one-turn polish directive until release, then continue body.
            directivePhase_ = true;
            sound_.play(SoundCues::Cue::Directive);
            emitJson({{QStringLiteral("type"), QStringLiteral("ptt_directive_start")}});
            pill_.setState(QStringLiteral("directive"));
        }
    }

    void startCapture(const QString &intent, const QString &source, bool holdMode) {
        activeContext_ = ClipboardAndContext::captureContext();
        activeHold_ = true;
        activeToggleMode_ = !holdMode;
        directivePhase_ = false;
        selectionDirectMode_ = false;
        chunkContextSent_ = false;
        activeHoldId_ = QUuid::createUuid().toString(QUuid::WithoutBraces);

        if (settings_.floatingWidget) {
            pill_.setDirective({});
            pill_.setPartialText({});
            pill_.setState(QStringLiteral("preparing"));
        }

        if (!capture_.startRecording(true)) {
            activeHold_ = false;
            pill_.setState(QStringLiteral("error"), QStringLiteral("麦克风不可用"));
            return;
        }

        QJsonObject start;
        start[QStringLiteral("type")] = QStringLiteral("ptt_start");
        start[QStringLiteral("holdId")] = activeHoldId_;
        start[QStringLiteral("source")] = source;
        start[QStringLiteral("intent")] = intent;
        if (settings_.voiceApproval && !approvalCard_.activeRequestId().isEmpty()) {
            start[QStringLiteral("requestId")] = approvalCard_.activeRequestId();
        }
        emitJson(start);

        const bool doubleTapSharesPrimary =
            (settings_.historyHotkey == QStringLiteral("double_right_control") && source == QStringLiteral("right_control"))
            || (settings_.historyHotkey == QStringLiteral("double_right_option") && source == QStringLiteral("right_option"))
            || (settings_.historyHotkey == QStringLiteral("double_f5") && source == QStringLiteral("f5"));
        if (doubleTapSharesPrimary) {
            readyCueTimer_.start(240);
        } else {
            sound_.play(SoundCues::Cue::Ready);
        }
        if (settings_.floatingWidget) {
            pill_.setState(QStringLiteral("listening"));
        }
    }

    void finishActive(bool selectionDirect) {
        if (!activeHold_) return;
        holdThresholdTimer_.stop();
        const bool wasToggle = activeToggleMode_;
        const LinuxContext ctx = activeContext_;
        activeHold_ = false;
        directivePhase_ = false;
        selectionDirectMode_ = false;

        // 45ms snappy release tail for toggle dictation; 145ms for hold / selectionDirect.
        const int tailMs = (wasToggle && !selectionDirect) ? 45 : 145;
        capture_.stopAfterTail(tailMs, [this, ctx, selectionDirect](CaptureResult res) {
            if (res.fullPcm.isEmpty()) {
                emitJson({{QStringLiteral("type"), QStringLiteral("ptt_cancel")}});
                pill_.hideIsland();
                return;
            }
            if (selectionDirect && settings_.cancelEmptyDirective && AudioCapture::computeRms(res.fullPcm) < 0.008) {
                emitJson({{QStringLiteral("type"), QStringLiteral("ptt_cancel")}});
                sound_.play(SoundCues::Cue::Cancel);
                pill_.hideIsland();
                return;
            }
            QJsonObject msg;
            msg[QStringLiteral("type")] = QStringLiteral("ptt_audio");
            msg[QStringLiteral("sampleRate")] = AudioCapture::kSampleRate;
            msg[QStringLiteral("pcmBase64")] = QString::fromLatin1(res.fullPcm.toBase64());
            if (!res.tailPcm.isEmpty()) {
                msg[QStringLiteral("tailPcmBase64")] = QString::fromLatin1(res.tailPcm.toBase64());
            }
            msg[QStringLiteral("durationMs")] = res.durationMs;
            if (selectionDirect) {
                msg[QStringLiteral("selectionDirect")] = true;
            }
            msg[QStringLiteral("context")] = ctx.toJson();
            emitJson(msg);
        });
    }

    void cancelActive(bool notifyHost, bool playCue = true) {
        holdThresholdTimer_.stop();
        readyCueTimer_.stop();
        const bool wasActive = activeHold_;
        activeHold_ = false;
        directivePhase_ = false;
        selectionDirectMode_ = false;
        capture_.cancelRecording();
        pill_.setDirective({});
        pill_.setPartialText({});
        pill_.hideIsland();
        if (wasActive) {
            if (playCue) sound_.play(SoundCues::Cue::Cancel);
            if (notifyHost) {
                emitJson({{QStringLiteral("type"), QStringLiteral("ptt_cancel")}});
            }
        }
    }

    Settings settings_;
    SoundCues sound_;
    AudioCapture capture_;
    GlobalInputMonitor input_;
    DynamicIslandPill pill_;
    MarkdownResultCard resultCard_;
    QuickHistoryPicker historyPicker_;
    ApprovalCard approvalCard_;
    QTimer holdThresholdTimer_;
    QTimer readyCueTimer_;
    QSocketNotifier *stdinNotifier_ = nullptr;
    QByteArray stdinBuf_;

    bool activeHold_ = false;
    bool activeToggleMode_ = true;
    bool directivePhase_ = false;
    bool selectionDirectMode_ = false;
    bool chunkContextSent_ = false;
    bool primaryKeyDown_ = false;
    bool secondaryKeyDown_ = false;
    qint64 lastPrimaryDownMs_ = 0;
    qint64 lastStandaloneHistoryMs_ = 0;
    QString activeHoldId_;
    LinuxContext activeContext_;
};

} // namespace

int main(int argc, char *argv[]) {
    QApplication app(argc, argv);
    app.setQuitOnLastWindowClosed(false);
    app.setApplicationName(QStringLiteral("dsh-saylo"));

    VoiceLinuxBridge bridge;
    return app.exec();
}
