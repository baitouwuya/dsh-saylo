#pragma once

#include <QJsonObject>
#include <QProcess>
#include <QRegularExpression>
#include <QStandardPaths>
#include <QString>
#include <QThread>
#include <cstdlib>

namespace saylo {

struct LinuxContext {
    QString appName;
    QString windowTitle;
    QString selectedText;
    bool isEditableText = true;
    bool isDshFrontmost = false;

    QJsonObject toJson() const {
        QJsonObject obj;
        if (!appName.isEmpty()) obj[QStringLiteral("appName")] = appName;
        if (!windowTitle.isEmpty()) obj[QStringLiteral("windowTitle")] = windowTitle;
        if (!selectedText.isEmpty()) obj[QStringLiteral("selectedText")] = selectedText;
        obj[QStringLiteral("isEditableText")] = isEditableText;
        obj[QStringLiteral("isDshFrontmost")] = isDshFrontmost;
        return obj;
    }
};

class ClipboardAndContext {
public:
    static bool isWayland() {
        return qEnvironmentVariableIsSet("WAYLAND_DISPLAY") && !qEnvironmentVariable("WAYLAND_DISPLAY").isEmpty();
    }

    static QString runQuick(const QString &program, const QStringList &args, int timeoutMs = 250) {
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

    static QString readPrimarySelection() {
        QString text;
        if (isWayland()) {
            text = runQuick(QStringLiteral("wl-paste"), {QStringLiteral("--primary"), QStringLiteral("--no-newline")}, 180);
        }
        if (text.isEmpty() && !QStandardPaths::findExecutable(QStringLiteral("xclip")).isEmpty()) {
            text = runQuick(QStringLiteral("xclip"), {QStringLiteral("-o"), QStringLiteral("-selection"), QStringLiteral("primary")}, 180);
        }
        if (text.size() > 8000) text.truncate(8000);
        return text;
    }

    static LinuxContext captureContext() {
        LinuxContext ctx;
        ctx.selectedText = readPrimarySelection();

        // Try kdotool (KDE Wayland) or xdotool (X11) for active window metadata.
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

        const QString combined = (ctx.appName + QStringLiteral(" ") + ctx.windowTitle).toLower();
        ctx.isDshFrontmost = combined.contains(QStringLiteral("deepseek-harness"))
                          || combined.contains(QStringLiteral("deepseek harness"));

        // On Wayland, per-widget AXValue settable isn't exposed; infer read-only viewers/browsers
        // so highlighting web articles/PDFs opens the streaming Dynamic Island Markdown Card.
        static const QRegularExpression readOnlyApps(
            QStringLiteral("(firefox|chromium|google-chrome|brave|vivaldi|edge|okular|evince|zathura|calibre|foliate|yelp|khelpcenter)")
        );
        static const QRegularExpression editableApps(
            QStringLiteral("(code|cursor|antigravity|kate|kwrite|konsole|alacritty|kitty|wezterm|ghostty|zed|obsidian|notion|wechat|weixin|feishu|slack|discord|telegram|deepseek-harness|libreoffice|nvim|vim|emacs)")
        );
        if (!ctx.selectedText.isEmpty()) {
            if (readOnlyApps.match(combined).hasMatch() && !editableApps.match(combined).hasMatch()) {
                ctx.isEditableText = false;
            } else {
                // Without active window metadata on Wayland, default to read-only card only if
                // neither ydotool nor wtype is available to paste back into selection.
                const bool canInject = hasKeyInjector();
                ctx.isEditableText = canInject;
            }
        }
        return ctx;
    }

    static bool hasKeyInjector() {
        return !QStandardPaths::findExecutable(QStringLiteral("ydotool")).isEmpty()
            || !QStandardPaths::findExecutable(QStringLiteral("wtype")).isEmpty()
            || (!isWayland() && !QStandardPaths::findExecutable(QStringLiteral("xdotool")).isEmpty());
    }

    static bool copyToClipboard(const QString &text) {
        const QByteArray bytes = text.toUtf8();
        if (isWayland() && !QStandardPaths::findExecutable(QStringLiteral("wl-copy")).isEmpty()) {
            // wl-copy forks into background to serve clipboard requests; use pipe without blocking on child daemon.
            QProcess proc;
            proc.start(QStringLiteral("wl-copy"), {QStringLiteral("--type"), QStringLiteral("text/plain;charset=utf-8")});
            if (proc.waitForStarted(200)) {
                proc.write(bytes);
                proc.closeWriteChannel();
                proc.waitForFinished(400);
                return true;
            }
        }
        if (!QStandardPaths::findExecutable(QStringLiteral("xclip")).isEmpty()) {
            QProcess proc;
            proc.start(QStringLiteral("xclip"), {QStringLiteral("-selection"), QStringLiteral("clipboard")});
            if (proc.waitForStarted(200)) {
                proc.write(bytes);
                proc.closeWriteChannel();
                proc.waitForFinished(400);
                return true;
            }
        }
        return false;
    }

    // Zero-loss paste: always writes clipboard first, then triggers Ctrl+V (or Ctrl+Shift+V in terminals).
    // Returns "pasted" or "clipboard".
    static QString pasteText(const QString &text, const QString &appHint = {}) {
        copyToClipboard(text);
        QThread::msleep(35);

        static const QRegularExpression terminalApps(
            QStringLiteral("(konsole|alacritty|kitty|wezterm|ghostty|foot|gnome-terminal|tilix|terminator|xterm)")
        );
        const bool isTerminal = terminalApps.match(appHint.toLower()).hasMatch();

        // 1. ydotool (works across Wayland KDE/GNOME/Hyprland & Electron/XWayland via uinput)
        if (!QStandardPaths::findExecutable(QStringLiteral("ydotool")).isEmpty()) {
            QStringList args = {QStringLiteral("key")};
            if (isTerminal) {
                // LeftCtrl (29) + LeftShift (42) + V (47)
                args << QStringLiteral("29:1") << QStringLiteral("42:1") << QStringLiteral("47:1")
                     << QStringLiteral("47:0") << QStringLiteral("42:0") << QStringLiteral("29:0");
            } else {
                // LeftCtrl (29) + V (47)
                args << QStringLiteral("29:1") << QStringLiteral("47:1")
                     << QStringLiteral("47:0") << QStringLiteral("29:0");
            }
            QProcess proc;
            proc.start(QStringLiteral("ydotool"), args);
            if (proc.waitForFinished(500) && proc.exitCode() == 0) {
                return QStringLiteral("pasted");
            }
        }

        // 2. wtype (wlroots Wayland)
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

        // 3. xdotool (X11)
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
