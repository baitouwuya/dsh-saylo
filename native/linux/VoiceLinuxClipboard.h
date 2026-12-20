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
#include <QUuid>
#include <cstdlib>

namespace saylo {

struct LinuxContext {
    QString appName;
    QString windowTitle;
    QString selectedText;
    bool isEditableText = true;
    bool isSecureField = false;
    bool isDshFrontmost = false;

    QJsonObject toJson() const {
        QJsonObject obj;
        if (!appName.isEmpty()) obj[QStringLiteral("appName")] = appName;
        if (!windowTitle.isEmpty()) obj[QStringLiteral("windowTitle")] = windowTitle;
        if (!selectedText.isEmpty()) obj[QStringLiteral("selectedText")] = selectedText;
        obj[QStringLiteral("isEditableText")] = isEditableText;
        if (isSecureField) obj[QStringLiteral("isSecureField")] = true;
        obj[QStringLiteral("isDshFrontmost")] = isDshFrontmost;
        return obj;
    }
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
        if (proc.exitCode() != 0) return {};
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
        return {};
    }

    static bool copyToClipboard(const QString &text, bool sensitive = false) {
        const QByteArray bytes = text.toUtf8();
        if (isWayland() && !QStandardPaths::findExecutable(QStringLiteral("wl-copy")).isEmpty()) {
            QStringList args = {QStringLiteral("--type"), QStringLiteral("text/plain;charset=utf-8")};
            if (sensitive) args << QStringLiteral("--sensitive");
            QProcess proc;
            proc.start(QStringLiteral("wl-copy"), args);
            if (proc.waitForStarted(200)) {
                proc.write(bytes);
                proc.closeWriteChannel();
                proc.waitForFinished(350);
                return true;
            }
        }
        if (!QStandardPaths::findExecutable(QStringLiteral("xclip")).isEmpty()) {
            QProcess proc;
            proc.start(QStringLiteral("xclip"), {QStringLiteral("-selection"), QStringLiteral("clipboard")});
            if (proc.waitForStarted(200)) {
                proc.write(bytes);
                proc.closeWriteChannel();
                proc.waitForFinished(350);
                return true;
            }
        }
        return false;
    }

    static void clearClipboard() {
        if (isWayland() && !QStandardPaths::findExecutable(QStringLiteral("wl-copy")).isEmpty()) {
            runQuick(QStringLiteral("wl-copy"), {QStringLiteral("--clear")}, 150);
        }
    }

    static bool hasKeyInjector() {
        return !QStandardPaths::findExecutable(QStringLiteral("ydotool")).isEmpty()
            || !QStandardPaths::findExecutable(QStringLiteral("wtype")).isEmpty()
            || (!isWayland() && !QStandardPaths::findExecutable(QStringLiteral("xdotool")).isEmpty());
    }

    static QString readPrimarySelection() {
        if (isWayland() && !QStandardPaths::findExecutable(QStringLiteral("wl-paste")).isEmpty()) {
            return runQuick(QStringLiteral("wl-paste"), {QStringLiteral("--primary"), QStringLiteral("--no-newline")}, 120);
        }
        if (!QStandardPaths::findExecutable(QStringLiteral("xclip")).isEmpty()) {
            return runQuick(QStringLiteral("xclip"), {QStringLiteral("-o"), QStringLiteral("-selection"), QStringLiteral("primary")}, 120);
        }
        return {};
    }

    // Active non-destructive Ctrl+C (or Ctrl+Shift+C in terminals) selection probe.
    // Uses a unique --sensitive sentinel instead of `wl-copy --clear` because KDE Klipper's
    // "Prevent empty clipboard" immediately restores old clipboard content after `--clear`,
    // which previously caused false-positive selection detection when nothing was selected.
    static QString probeActiveSelection(const QString &appHint, bool isSecureField) {
        if (isSecureField || !hasKeyInjector()) return {};
        const bool terminal = isTerminalApp(appHint);
        const QString saved = readClipboard();
        const QString sentinel = QStringLiteral("__dsh_saylo_probe_%1__")
                                     .arg(QUuid::createUuid().toString(QUuid::Id128));
        if (!copyToClipboard(sentinel, true)) return {};
        QThread::msleep(25);

        bool sent = false;
        if (!QStandardPaths::findExecutable(QStringLiteral("ydotool")).isEmpty()) {
            // LeftCtrl(29) + C(46), or LeftCtrl(29) + LeftShift(42) + C(46) in terminals (never send SIGINT!).
            const QStringList args = terminal
                ? QStringList{QStringLiteral("key"), QStringLiteral("29:1"), QStringLiteral("42:1"), QStringLiteral("46:1"),
                              QStringLiteral("46:0"), QStringLiteral("42:0"), QStringLiteral("29:0")}
                : QStringList{QStringLiteral("key"), QStringLiteral("29:1"), QStringLiteral("46:1"),
                              QStringLiteral("46:0"), QStringLiteral("29:0")};
            QProcess proc;
            proc.start(QStringLiteral("ydotool"), args);
            sent = proc.waitForFinished(300) && proc.exitCode() == 0;
        } else if (isWayland() && !QStandardPaths::findExecutable(QStringLiteral("wtype")).isEmpty()) {
            const QStringList args = terminal
                ? QStringList{QStringLiteral("-M"), QStringLiteral("ctrl"), QStringLiteral("-M"), QStringLiteral("shift"),
                              QStringLiteral("c"), QStringLiteral("-m"), QStringLiteral("shift"), QStringLiteral("-m"), QStringLiteral("ctrl")}
                : QStringList{QStringLiteral("-M"), QStringLiteral("ctrl"), QStringLiteral("c"), QStringLiteral("-m"), QStringLiteral("ctrl")};
            QProcess proc;
            proc.start(QStringLiteral("wtype"), args);
            sent = proc.waitForFinished(300) && proc.exitCode() == 0;
        } else if (!isWayland() && !QStandardPaths::findExecutable(QStringLiteral("xdotool")).isEmpty()) {
            QProcess proc;
            proc.start(QStringLiteral("xdotool"), {QStringLiteral("key"), terminal ? QStringLiteral("ctrl+shift+c") : QStringLiteral("ctrl+c")});
            sent = proc.waitForFinished(300) && proc.exitCode() == 0;
        }

        QString probed;
        if (sent) {
            QThread::msleep(65);
            const QString after = readClipboard();
            if (!after.isEmpty() && after != sentinel) {
                probed = after;
            }
        }
        // Restore prior clipboard cleanly (marked --sensitive so Klipper doesn't record probe churn).
        if (!saved.isEmpty()) {
            copyToClipboard(saved, true);
        } else {
            clearClipboard();
        }

        // Guard against code editors (VS Code, Cursor, Antigravity, Kate, Zed, JetBrains) that
        // auto-copy the entire current line (ending with '\n') on Ctrl+C when selection is empty.
        static const QRegularExpression lineCopyEditors(
            QStringLiteral("(code|cursor|antigravity|kate|kwrite|zed|jetbrains|idea|pycharm|clion|webstorm|goland)")
        );
        if (!probed.isEmpty() && probed.endsWith(QLatin1Char('\n'))
            && lineCopyEditors.match(appHint.toLower()).hasMatch()) {
            const QString primary = readPrimarySelection();
            if (primary != probed && primary != probed.chopped(1)) {
                return {};
            }
        }

        if (probed.size() > 8000) probed.truncate(8000);
        return probed;
    }

    static LinuxContext captureContext(bool probeSelection = false) {
        LinuxContext ctx;
        const FcitxFocusInfo fcitx = queryFcitxFocus();

        if (!QStandardPaths::findExecutable(QStringLiteral("kdotool")).isEmpty()) {
            const QString winId = runQuick(QStringLiteral("kdotool"), {QStringLiteral("getactivewindow")}, 150).trimmed();
            if (!winId.isEmpty()) {
                ctx.appName = runQuick(QStringLiteral("kdotool"), {QStringLiteral("getwindowclassname"), winId}, 150).trimmed();
                ctx.windowTitle = runQuick(QStringLiteral("kdotool"), {QStringLiteral("getwindowname"), winId}, 150).trimmed();
            }
        } else if (!QStandardPaths::findExecutable(QStringLiteral("xdotool")).isEmpty()) {
            ctx.windowTitle = runQuick(QStringLiteral("xdotool"), {QStringLiteral("getactivewindow"), QStringLiteral("getwindowname")}, 150).trimmed();
            ctx.appName = runQuick(QStringLiteral("xdotool"), {QStringLiteral("getactivewindow"), QStringLiteral("getwindowclassname")}, 150).trimmed();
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

        if (probeSelection) {
            ctx.selectedText = probeActiveSelection(ctx.appName, ctx.isSecureField);
        }
        return ctx;
    }

    // Zero-loss paste: always writes clipboard first, then triggers Ctrl+V (or Ctrl+Shift+V in terminals).
    // Returns "pasted" or "clipboard".
    static QString pasteText(const QString &text, const QString &appHint = {}) {
        copyToClipboard(text, false);
        QThread::msleep(35);
        const bool isTerminal = isTerminalApp(appHint);

        if (!QStandardPaths::findExecutable(QStringLiteral("ydotool")).isEmpty()) {
            QStringList args = {QStringLiteral("key")};
            if (isTerminal) {
                args << QStringLiteral("29:1") << QStringLiteral("42:1") << QStringLiteral("47:1")
                     << QStringLiteral("47:0") << QStringLiteral("42:0") << QStringLiteral("29:0");
            } else {
                args << QStringLiteral("29:1") << QStringLiteral("47:1")
                     << QStringLiteral("47:0") << QStringLiteral("29:0");
            }
            QProcess proc;
            proc.start(QStringLiteral("ydotool"), args);
            if (proc.waitForFinished(500) && proc.exitCode() == 0) {
                return QStringLiteral("pasted");
            }
        }
        if (isWayland() && !QStandardPaths::findExecutable(QStringLiteral("wtype")).isEmpty()) {
            QStringList args = isTerminal
                ? QStringList{QStringLiteral("-M"), QStringLiteral("ctrl"), QStringLiteral("-M"), QStringLiteral("shift"),
                              QStringLiteral("v"), QStringLiteral("-m"), QStringLiteral("shift"), QStringLiteral("-m"), QStringLiteral("ctrl")}
                : QStringList{QStringLiteral("-M"), QStringLiteral("ctrl"), QStringLiteral("v"), QStringLiteral("-m"), QStringLiteral("ctrl")};
            QProcess proc;
            proc.start(QStringLiteral("wtype"), args);
            if (proc.waitForFinished(500) && proc.exitCode() == 0) {
                return QStringLiteral("pasted");
            }
        }
        if (!isWayland() && !QStandardPaths::findExecutable(QStringLiteral("xdotool")).isEmpty()) {
            QProcess proc;
            proc.start(QStringLiteral("xdotool"), {QStringLiteral("key"), isTerminal ? QStringLiteral("ctrl+shift+v") : QStringLiteral("ctrl+v")});
            if (proc.waitForFinished(500) && proc.exitCode() == 0) {
                return QStringLiteral("pasted");
            }
        }
        return QStringLiteral("clipboard");
    }
};

} // namespace saylo
