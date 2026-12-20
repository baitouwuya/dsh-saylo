#pragma once

#include <QDBusConnection>
#include <QDBusInterface>
#include <QDBusReply>
#include <QJsonObject>
#include <QProcess>
#include <QRegularExpression>
#include <QStandardPaths>
#include <QString>
#include <QThread>
#include <QTimer>
#include <QUuid>
#include <QStringList>

namespace saylo {

struct LinuxContext {
    QString appName;
    QString windowTitle;
    QString windowId;
    int pid = 0;
    QString selectedText;
    bool selectionTruncated = false;
    bool isEditableText = true;
    bool isSecureField = false;
    bool isDshFrontmost = false;

    QJsonObject toJson() const {
        QJsonObject obj;
        if (!appName.isEmpty()) obj[QStringLiteral("appName")] = appName;
        if (!windowTitle.isEmpty()) obj[QStringLiteral("windowTitle")] = windowTitle;
        if (pid > 0) obj[QStringLiteral("pid")] = pid;
        if (selectionTruncated) obj[QStringLiteral("selectionTruncated")] = true;
        if (!selectedText.isEmpty()) obj[QStringLiteral("selectedText")] = selectedText;
        obj[QStringLiteral("isEditableText")] = isEditableText;
        if (isSecureField) obj[QStringLiteral("isSecureField")] = true;
        obj[QStringLiteral("isDshFrontmost")] = isDshFrontmost;
        return obj;
    }
};

struct PasteResult {
    bool ok;
    QString mode;
    QString error;
};

struct FcitxFocusInfo {
    bool available = false;
    bool hasFocusedInput = false;
    bool isPasswordField = false;
    QString focusedProgram;
};

class ClipboardAndContext {
public:
    static bool isWayland() {
        return qEnvironmentVariableIsSet("WAYLAND_DISPLAY") && !qEnvironmentVariable("WAYLAND_DISPLAY").isEmpty();
    }

    static bool isTerminalApp(const QString &appHint) {
        static const QRegularExpression terminalApps(
            QStringLiteral("(konsole|alacritty|kitty|wezterm|ghostty|foot|gnome-terminal|tilix|terminator|xterm)")
        );
        return terminalApps.match(appHint.toLower()).hasMatch();
    }

    static QString runQuick(const QString &program, const QStringList &args, int timeoutMs = 220) {
        if (QStandardPaths::findExecutable(program).isEmpty()) return {};
        QProcess proc;
        proc.start(program, args);
        if (!proc.waitForFinished(timeoutMs)) {
            proc.kill();
            proc.waitForFinished(50);
            return {};
        }
        if (proc.exitStatus() != QProcess::NormalExit || proc.exitCode() != 0) return {};
        return QString::fromUtf8(proc.readAllStandardOutput());
    }

    // Queries fcitx5 over Session D-Bus (<3ms, zero subprocess) for compositor-level text-input-v3 focus truth.
    static FcitxFocusInfo queryFcitxFocus() {
        FcitxFocusInfo info;
        QDBusInterface iface(
            QStringLiteral("org.fcitx.Fcitx5"),
            QStringLiteral("/controller"),
            QStringLiteral("org.fcitx.Fcitx.Controller1"),
            QDBusConnection::sessionBus()
        );
        if (!iface.isValid()) return info;
        const QDBusReply<QString> reply = iface.call(QStringLiteral("DebugInfo"));
        if (!reply.isValid()) return info;
        info.available = true;
        static const QRegularExpression icRe(
            QStringLiteral("program:(\\S*)\\s+frontend:\\S+\\s+cap:([0-9a-fA-F]+)\\s+focus:([01])")
        );
        auto it = icRe.globalMatch(reply.value());
        while (it.hasNext()) {
            const auto m = it.next();
            if (m.captured(3) == QStringLiteral("1")) {
                info.hasFocusedInput = true;
                info.focusedProgram = m.captured(1);
                bool ok = false;
                const quint64 cap = m.captured(2).toULongLong(&ok, 16);
                // Fcitx5 CapabilityFlag::Password = 1 << 3 (0x08).
                if (ok && (cap & 0x08ULL) != 0) {
                    info.isPasswordField = true;
                }
                break;
            }
        }
        return info;
    }

    static QString readClipboard() {
        if (isWayland() && !QStandardPaths::findExecutable(QStringLiteral("wl-paste")).isEmpty()) {
            return runQuick(QStringLiteral("wl-paste"), {QStringLiteral("--no-newline")}, 150);
        }
        if (!QStandardPaths::findExecutable(QStringLiteral("xclip")).isEmpty()) {
            return runQuick(QStringLiteral("xclip"), {QStringLiteral("-o"), QStringLiteral("-selection"), QStringLiteral("clipboard")}, 150);
        }
        return runQuick(QStringLiteral("xsel"), {QStringLiteral("--clipboard"), QStringLiteral("--output")}, 150);
    }

    static bool writeClipboard(const QString &program, const QStringList &args, const QByteArray &bytes) {
        QProcess proc;
        proc.start(program, args);
        if (!proc.waitForStarted(200)) return false;
        if (!bytes.isEmpty() && proc.write(bytes) != bytes.size()) return false;
        proc.closeWriteChannel();
        return proc.waitForFinished(350) && proc.exitStatus() == QProcess::NormalExit
            && proc.exitCode() == 0 && proc.bytesToWrite() == 0;
    }

    static bool copyToClipboard(const QString &text, bool sensitive = false) {
        QString program;
        QStringList args;
        if (isWayland() && !QStandardPaths::findExecutable(QStringLiteral("wl-copy")).isEmpty()) {
            program = QStringLiteral("wl-copy");
            args = {QStringLiteral("--type"), QStringLiteral("text/plain;charset=utf-8")};
            if (sensitive) args << QStringLiteral("--sensitive");
        } else if (!QStandardPaths::findExecutable(QStringLiteral("xclip")).isEmpty()) {
            program = QStringLiteral("xclip");
            args = {QStringLiteral("-selection"), QStringLiteral("clipboard"), QStringLiteral("-in")};
        } else {
            program = QStringLiteral("xsel");
            args = {QStringLiteral("--clipboard"), QStringLiteral("--input")};
        }
        return writeClipboard(program, args, text.toUtf8());
    }

    static bool clearClipboard() {
        if (isWayland() && !QStandardPaths::findExecutable(QStringLiteral("wl-copy")).isEmpty()) {
            return writeClipboard(QStringLiteral("wl-copy"), {QStringLiteral("--clear")}, {});
        }
        if (!QStandardPaths::findExecutable(QStringLiteral("xsel")).isEmpty()) {
            return writeClipboard(QStringLiteral("xsel"), {QStringLiteral("--clipboard"), QStringLiteral("--clear")}, {});
        }
        return copyToClipboard({}); // xclip takes ownership with an empty selection.
    }

    static bool restoreIfUnchanged(const QString &saved, const QString &expected) {
        if (readClipboard() != expected) return false;
        return saved.isEmpty() ? clearClipboard() : copyToClipboard(saved, true);
    }

    static bool hasKeyInjector() {
        return !QStandardPaths::findExecutable(QStringLiteral("ydotool")).isEmpty()
            || (isWayland() && !QStandardPaths::findExecutable(QStringLiteral("wtype")).isEmpty())
            || (!isWayland() && !QStandardPaths::findExecutable(QStringLiteral("xdotool")).isEmpty());
    }

    static QString readPrimarySelection() {
        if (isWayland() && !QStandardPaths::findExecutable(QStringLiteral("wl-paste")).isEmpty()) {
            return runQuick(QStringLiteral("wl-paste"), {QStringLiteral("--primary"), QStringLiteral("--no-newline")}, 120);
        }
        if (!QStandardPaths::findExecutable(QStringLiteral("xclip")).isEmpty()) {
            return runQuick(QStringLiteral("xclip"), {QStringLiteral("-o"), QStringLiteral("-selection"), QStringLiteral("primary")}, 120);
        }
        return runQuick(QStringLiteral("xsel"), {QStringLiteral("--primary"), QStringLiteral("--output")}, 120);
    }

    // Ctrl+Shift+C/V in terminals: plain Ctrl+C would send SIGINT.
    static bool sendShortcut(bool paste, bool terminal) {
        const QString key = paste ? QStringLiteral("v") : QStringLiteral("c");
        QProcess proc;
        if (!QStandardPaths::findExecutable(QStringLiteral("ydotool")).isEmpty()) {
            const QString code = paste ? QStringLiteral("47") : QStringLiteral("46");
            QStringList args{QStringLiteral("key"), QStringLiteral("29:1")};
            if (terminal) args << QStringLiteral("42:1");
            args << (code + QStringLiteral(":1")) << (code + QStringLiteral(":0"));
            if (terminal) args << QStringLiteral("42:0");
            args << QStringLiteral("29:0");
            proc.start(QStringLiteral("ydotool"), args);
        } else if (isWayland()) {
            QStringList args{QStringLiteral("-M"), QStringLiteral("ctrl")};
            if (terminal) args << QStringLiteral("-M") << QStringLiteral("shift");
            args << key;
            if (terminal) args << QStringLiteral("-m") << QStringLiteral("shift");
            args << QStringLiteral("-m") << QStringLiteral("ctrl");
            proc.start(QStringLiteral("wtype"), args);
        } else {
            const QString mods = terminal ? QStringLiteral("ctrl+shift+") : QStringLiteral("ctrl+");
            proc.start(QStringLiteral("xdotool"), {QStringLiteral("key"), mods + key});
        }
        return proc.waitForFinished(paste ? 500 : 300) && proc.exitStatus() == QProcess::NormalExit
            && proc.exitCode() == 0;
    }

    // Active non-destructive Ctrl+C (or Ctrl+Shift+C in terminals) selection probe.
    // Uses a unique --sensitive sentinel instead of `wl-copy --clear` because KDE Klipper's
    // "Prevent empty clipboard" immediately restores old clipboard content after `--clear`,
    // which previously caused false-positive selection detection when nothing was selected.
    static void probeActiveSelection(LinuxContext &ctx) {
        if (ctx.isSecureField || !hasKeyInjector()) return;
        const QString saved = readClipboard();
        const QString sentinel = QStringLiteral("__dsh_saylo_probe_%1__")
                                     .arg(QUuid::createUuid().toString(QUuid::Id128));
        if (!copyToClipboard(sentinel, true)) return;
        QThread::msleep(25);

        if (readClipboard() != sentinel) return;
        QString probed;
        if (sendShortcut(false, isTerminalApp(ctx.appName))) {
            QThread::msleep(65);
            const QString after = readClipboard();
            if (after != sentinel) probed = after;
        }
        // Compare immediately before restoring: a later user copy owns the clipboard.
        const QString &expected = probed.isEmpty() ? sentinel : probed;
        if (!restoreIfUnchanged(saved, expected)) return;

        // Guard against code editors (VS Code, Cursor, Antigravity, Kate, Zed, JetBrains) that
        // auto-copy the entire current line (ending with '\n') on Ctrl+C when selection is empty.
        static const QRegularExpression lineCopyEditors(
            QStringLiteral("(code|cursor|antigravity|kate|kwrite|zed|jetbrains|idea|pycharm|clion|webstorm|goland)")
        );
        if (!probed.isEmpty() && probed.endsWith(QLatin1Char('\n'))
            && lineCopyEditors.match(ctx.appName.toLower()).hasMatch()) {
            const QString primary = readPrimarySelection();
            if (primary != probed && primary != probed.chopped(1)) {
                return;
            }
        }
        ctx.selectionTruncated = probed.size() > 8000;
        ctx.selectedText = probed.left(8000);
    }

    static QString windowTool() {
        return QStandardPaths::findExecutable(QStringLiteral("kdotool")).isEmpty()
            ? QStringLiteral("xdotool") : QStringLiteral("kdotool");
    }

    static QString activeWindow(const QString &tool) {
        return runQuick(tool, {QStringLiteral("getactivewindow")}, 150).trimmed();
    }

    static int windowPid(const QString &tool, const QString &window) {
        return runQuick(tool, {QStringLiteral("getwindowpid"), window}, 150).trimmed().toInt();
    }

    static LinuxContext captureContext() {
        LinuxContext ctx;
        const FcitxFocusInfo fcitx = queryFcitxFocus();
        const QString tool = windowTool();
        ctx.windowId = activeWindow(tool);
        if (!ctx.windowId.isEmpty()) {
            ctx.pid = windowPid(tool, ctx.windowId);
            ctx.appName = runQuick(tool, {QStringLiteral("getwindowclassname"), ctx.windowId}, 150).trimmed();
            ctx.windowTitle = runQuick(tool, {QStringLiteral("getwindowname"), ctx.windowId}, 150).trimmed();
        }
        if (ctx.appName.isEmpty() && !fcitx.focusedProgram.isEmpty()) {
            ctx.appName = fcitx.focusedProgram;
        }

        const QString combined = (ctx.appName + QStringLiteral(" ") + ctx.windowTitle).toLower();
        ctx.isDshFrontmost = combined.contains(QStringLiteral("deepseek-harness"))
                          || combined.contains(QStringLiteral("deepseek harness"));
        ctx.isSecureField = fcitx.isPasswordField;

        // Ground truth for editable input focus:
        // 1. If fcitx5 is running on Wayland, `focus:1` reflects zwp_text_input_v3 accurately across
        //    browsers (textarea vs static article!), Electron, Qt, GTK, and terminals.
        // 2. Fallback heuristic only if fcitx5 is unavailable.
        if (fcitx.available) {
            ctx.isEditableText = fcitx.hasFocusedInput;
        } else {
            static const QRegularExpression readOnlyApps(
                QStringLiteral("(okular|evince|zathura|calibre|foliate|yelp|khelpcenter)")
            );
            ctx.isEditableText = !readOnlyApps.match(combined).hasMatch();
        }

        return ctx;
    }

    static bool targetStillActive(const LinuxContext &ctx, int targetPid) {
        const int expectedPid = targetPid > 0 ? targetPid : ctx.pid;
        if (ctx.windowId.isEmpty() && expectedPid <= 0) {
            // With no window tool, the only app identity came from Fcitx.
            return ctx.appName.isEmpty() || queryFcitxFocus().focusedProgram == ctx.appName;
        }
        const QString tool = windowTool();
        const QString current = activeWindow(tool);
        if (current.isEmpty() || (!ctx.windowId.isEmpty() && current != ctx.windowId)) return false;
        return expectedPid <= 0 || windowPid(tool, current) == expectedPid;
    }

    static PasteResult pasteText(const QString &text, const LinuxContext &ctx, int targetPid = 0) {
        const QString saved = readClipboard();
        if (!copyToClipboard(text)) {
            return {false, QStringLiteral("failed"), QStringLiteral("写入剪贴板失败")};
        }
        QThread::msleep(35);
        if (readClipboard() != text) {
            return {false, QStringLiteral("failed"), QStringLiteral("剪贴板内容已更改")};
        }
        if (!hasKeyInjector() || !targetStillActive(ctx, targetPid) || !sendShortcut(true, isTerminalApp(ctx.appName))) {
            return {true, QStringLiteral("clipboard"), {}};
        }
        // Let the target consume the temporary paste before restoring, as on macOS.
        QTimer::singleShot(220, [saved, text]() { restoreIfUnchanged(saved, text); });
        return {true, QStringLiteral("pasted"), {}};
    }
};

} // namespace saylo
