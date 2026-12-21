#pragma once

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QLocalServer>
#include <QLocalSocket>
#include <QObject>
#include <QSocketNotifier>
#include <QString>
#include <QStringList>
#include <QTimer>
#include <cerrno>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <functional>
#include <linux/input.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

namespace saylo {

struct ModState {
    bool ctrl = false;
    bool alt = false;
    bool shift = false;
    bool super = false;
};

struct ParsedHotkey {
    int keyCode = -1;
    bool needCtrl = false;
    bool needAlt = false;
    bool needShift = false;
    bool needSuper = false;
    bool isModifierOnly = false;
    bool isDoubleTap = false;

    bool valid() const { return keyCode >= 0; }
    bool hasChordMods() const { return needCtrl || needAlt || needShift || needSuper; }

    bool sameSingleKey(const ParsedHotkey &other) const {
        return valid() && other.valid() && !hasChordMods() && !other.hasChordMods() && keyCode == other.keyCode;
    }

    bool matchesDown(int code, const ModState &mods) const {
        if (!valid() || code != keyCode) return false;
        if (isModifierOnly) {
            // Single modifier trigger: require no OTHER modifier family held.
            const bool otherCtrl = (code != KEY_LEFTCTRL && code != KEY_RIGHTCTRL) && mods.ctrl;
            const bool otherAlt = (code != KEY_LEFTALT && code != KEY_RIGHTALT) && mods.alt;
            const bool otherShift = (code != KEY_LEFTSHIFT && code != KEY_RIGHTSHIFT) && mods.shift;
            const bool otherSuper = (code != KEY_LEFTMETA && code != KEY_RIGHTMETA) && mods.super;
            return !otherCtrl && !otherAlt && !otherShift && !otherSuper;
        }
        return mods.ctrl == needCtrl && mods.alt == needAlt && mods.shift == needShift && mods.super == needSuper;
    }
};

inline bool isEvdevModifierCode(int code) {
    return code == KEY_LEFTCTRL || code == KEY_RIGHTCTRL
        || code == KEY_LEFTALT || code == KEY_RIGHTALT
        || code == KEY_LEFTSHIFT || code == KEY_RIGHTSHIFT
        || code == KEY_LEFTMETA || code == KEY_RIGHTMETA;
}

inline int domCodeToEvdev(const QString &code) {
    if (code == QStringLiteral("ControlLeft")) return KEY_LEFTCTRL;
    if (code == QStringLiteral("ControlRight")) return KEY_RIGHTCTRL;
    if (code == QStringLiteral("AltLeft")) return KEY_LEFTALT;
    if (code == QStringLiteral("AltRight")) return KEY_RIGHTALT;
    if (code == QStringLiteral("ShiftLeft")) return KEY_LEFTSHIFT;
    if (code == QStringLiteral("ShiftRight")) return KEY_RIGHTSHIFT;
    if (code == QStringLiteral("MetaLeft")) return KEY_LEFTMETA;
    if (code == QStringLiteral("MetaRight")) return KEY_RIGHTMETA;

    if (code == QStringLiteral("Space")) return KEY_SPACE;
    if (code == QStringLiteral("Tab")) return KEY_TAB;
    if (code == QStringLiteral("CapsLock")) return KEY_CAPSLOCK;
    if (code == QStringLiteral("Insert")) return KEY_INSERT;
    if (code == QStringLiteral("Delete")) return KEY_DELETE;
    if (code == QStringLiteral("Home")) return KEY_HOME;
    if (code == QStringLiteral("End")) return KEY_END;
    if (code == QStringLiteral("PageUp")) return KEY_PAGEUP;
    if (code == QStringLiteral("PageDown")) return KEY_PAGEDOWN;
    if (code == QStringLiteral("Pause")) return KEY_PAUSE;
    if (code == QStringLiteral("ScrollLock")) return KEY_SCROLLLOCK;
    if (code == QStringLiteral("PrintScreen")) return KEY_SYSRQ;
    if (code == QStringLiteral("Backquote")) return KEY_GRAVE;
    if (code == QStringLiteral("Minus")) return KEY_MINUS;
    if (code == QStringLiteral("Equal")) return KEY_EQUAL;
    if (code == QStringLiteral("BracketLeft")) return KEY_LEFTBRACE;
    if (code == QStringLiteral("BracketRight")) return KEY_RIGHTBRACE;
    if (code == QStringLiteral("Backslash")) return KEY_BACKSLASH;
    if (code == QStringLiteral("Semicolon")) return KEY_SEMICOLON;
    if (code == QStringLiteral("Quote")) return KEY_APOSTROPHE;
    if (code == QStringLiteral("Comma")) return KEY_COMMA;
    if (code == QStringLiteral("Period")) return KEY_DOT;
    if (code == QStringLiteral("Slash")) return KEY_SLASH;

    static const int fKeys[20] = {
        KEY_F1, KEY_F2, KEY_F3, KEY_F4, KEY_F5, KEY_F6, KEY_F7, KEY_F8, KEY_F9, KEY_F10,
        KEY_F11, KEY_F12, KEY_F13, KEY_F14, KEY_F15, KEY_F16, KEY_F17, KEY_F18, KEY_F19, KEY_F20,
    };
    if (code.startsWith(QLatin1Char('F')) && code.size() <= 3) {
        bool ok = false;
        const int n = code.mid(1).toInt(&ok);
        if (ok && n >= 1 && n <= 20) return fKeys[n - 1];
    }

    static const int alphaKeys[26] = {
        KEY_A, KEY_B, KEY_C, KEY_D, KEY_E, KEY_F, KEY_G, KEY_H, KEY_I, KEY_J,
        KEY_K, KEY_L, KEY_M, KEY_N, KEY_O, KEY_P, KEY_Q, KEY_R, KEY_S, KEY_T,
        KEY_U, KEY_V, KEY_W, KEY_X, KEY_Y, KEY_Z,
    };
    if (code.startsWith(QStringLiteral("Key")) && code.size() == 4) {
        const char ch = code.at(3).toLatin1();
        if (ch >= 'A' && ch <= 'Z') return alphaKeys[ch - 'A'];
    }

    static const int digitKeys[10] = {
        KEY_0, KEY_1, KEY_2, KEY_3, KEY_4, KEY_5, KEY_6, KEY_7, KEY_8, KEY_9,
    };
    if (code.startsWith(QStringLiteral("Digit")) && code.size() == 6) {
        const char ch = code.at(5).toLatin1();
        if (ch >= '0' && ch <= '9') return digitKeys[ch - '0'];
    }
    return -1;
}

inline ParsedHotkey parseHotkeySpec(const QString &name) {
    ParsedHotkey hk;
    if (name.isEmpty() || name == QStringLiteral("off")) return hk;

    // Presets
    if (name == QStringLiteral("f5")) { hk.keyCode = KEY_F5; return hk; }
    if (name == QStringLiteral("right_control")) { hk.keyCode = KEY_RIGHTCTRL; hk.isModifierOnly = true; return hk; }
    if (name == QStringLiteral("right_option")) { hk.keyCode = KEY_RIGHTALT; hk.isModifierOnly = true; return hk; }
    if (name == QStringLiteral("left_option")) { hk.keyCode = KEY_LEFTALT; hk.isModifierOnly = true; return hk; }
    if (name == QStringLiteral("right_command")) { hk.keyCode = KEY_RIGHTMETA; hk.isModifierOnly = true; return hk; }
    if (name == QStringLiteral("fn")) { hk.keyCode = KEY_FN; return hk; }
    if (name == QStringLiteral("option+space")) { hk.keyCode = KEY_SPACE; hk.needAlt = true; return hk; }
    if (name == QStringLiteral("option+h")) { hk.keyCode = KEY_H; hk.needAlt = true; return hk; }
    if (name == QStringLiteral("option+v")) { hk.keyCode = KEY_V; hk.needAlt = true; return hk; }
    if (name == QStringLiteral("double_f5")) { hk.keyCode = KEY_F5; hk.isDoubleTap = true; return hk; }
    if (name == QStringLiteral("double_right_control")) { hk.keyCode = KEY_RIGHTCTRL; hk.isModifierOnly = true; hk.isDoubleTap = true; return hk; }
    if (name == QStringLiteral("double_right_option")) { hk.keyCode = KEY_RIGHTALT; hk.isModifierOnly = true; hk.isDoubleTap = true; return hk; }

    // Custom format: `custom:<spec>` or `double:custom:<singleKey>`
    QString raw;
    if (name.startsWith(QStringLiteral("double:custom:"))) {
        hk.isDoubleTap = true;
        raw = name.mid(14);
    } else if (name.startsWith(QStringLiteral("custom:"))) {
        raw = name.mid(7);
    } else {
        return hk;
    }

    const QStringList parts = raw.split(QLatin1Char('+'), Qt::SkipEmptyParts);
    if (parts.isEmpty()) return hk;
    const int base = domCodeToEvdev(parts.last());
    if (base < 0) return hk;
    hk.keyCode = base;
    if (parts.size() == 1) {
        hk.isModifierOnly = isEvdevModifierCode(base);
        return hk;
    }
    for (int i = 0; i < parts.size() - 1; ++i) {
        const QString &m = parts.at(i);
        if (m == QStringLiteral("Ctrl")) hk.needCtrl = true;
        else if (m == QStringLiteral("Alt")) hk.needAlt = true;
        else if (m == QStringLiteral("Shift")) hk.needShift = true;
        else if (m == QStringLiteral("Super")) hk.needSuper = true;
    }
    return hk;
}

class GlobalInputMonitor : public QObject {
public:
    std::function<void(int, int, ModState, qint64)> onKeyDown;
    std::function<void(int, int, qint64)> onKeyUp;
    std::function<void(int)> onDeviceRemoved;
    std::function<void()> onSystemWake;
    std::function<void(QString)> onControlCommand;

    explicit GlobalInputMonitor(QObject *parent = nullptr) : QObject(parent) {
        lastWall_ = std::chrono::system_clock::now();
        lastMono_ = std::chrono::steady_clock::now();
        setupControlSocket();
        scanKeyboards();
        rescanTimer_.setInterval(4000);
        connect(&rescanTimer_, &QTimer::timeout, this, &GlobalInputMonitor::scanKeyboards);
        rescanTimer_.start();
    }

    ~GlobalInputMonitor() override {
        closeDevices();
        if (server_.isListening()) updateControlPath(false);
    }

    bool hasKeyboardAccess() const { return !devices_.empty(); }
    QString controlSocketPath() const { return socketPath_; }

private:
    struct Device {
        int fd = -1;
        QString path;
        QSocketNotifier *notifier = nullptr;
    };

    static bool isBitSet(const uint8_t *bits, int bit) {
        return (bits[bit / 8] & (1U << (bit % 8))) != 0;
    }

    static bool looksLikeKeyboard(int fd) {
        char nameBuf[256]{};
        if (ioctl(fd, EVIOCGNAME(sizeof(nameBuf)), nameBuf) >= 0) {
            const QString devName = QString::fromUtf8(nameBuf).toLower();
            // Skip ydotool's virtual uinput keyboard so our own Ctrl+C/Ctrl+V probes never echo back.
            if (devName.contains(QStringLiteral("ydotool"))) return false;
        }
        uint8_t evBits[(EV_MAX / 8) + 1]{};
        if (ioctl(fd, EVIOCGBIT(0, sizeof(evBits)), evBits) < 0) return false;
        if (!isBitSet(evBits, EV_KEY)) return false;
        uint8_t keyBits[(KEY_MAX / 8) + 1]{};
        if (ioctl(fd, EVIOCGBIT(EV_KEY, sizeof(keyBits)), keyBits) < 0) return false;
        return isBitSet(keyBits, KEY_F5) || isBitSet(keyBits, KEY_ENTER) || isBitSet(keyBits, KEY_SPACE);
    }

    static void closeDevice(const Device &dev) {
        dev.notifier->setEnabled(false);
        dev.notifier->deleteLater();
        ::close(dev.fd);
    }

    void closeDevices() {
        for (const auto &dev : devices_) closeDevice(dev);
        devices_.clear();
    }

    std::vector<Device>::iterator removeDevice(std::vector<Device>::iterator it) {
        const int fd = it->fd;
        closeDevice(*it);
        it = devices_.erase(it);
        leftCtrl_ = rightCtrl_ = false;
        leftAlt_ = rightAlt_ = false;
        leftShift_ = rightShift_ = false;
        leftSuper_ = rightSuper_ = false;
        if (onDeviceRemoved) onDeviceRemoved(fd);
        return it;
    }

    void removeDeviceByFd(int fd) {
        for (auto it = devices_.begin(); it != devices_.end(); ++it) {
            if (it->fd == fd) {
                removeDevice(it);
                return;
            }
        }
    }

    static bool isDeviceAlive(const Device &dev) {
        if (dev.fd < 0) return false;
        char nameBuf[64]{};
        if (ioctl(dev.fd, EVIOCGNAME(sizeof(nameBuf)), nameBuf) < 0) return false;
        struct stat fdSt{};
        struct stat pathSt{};
        if (::fstat(dev.fd, &fdSt) != 0) return false;
        const QByteArray p = dev.path.toUtf8();
        if (::stat(p.constData(), &pathSt) != 0) return false;
        if (fdSt.st_dev != pathSt.st_dev || fdSt.st_ino != pathSt.st_ino || fdSt.st_rdev != pathSt.st_rdev) {
            return false;
        }
        return true;
    }

    void pruneDeadDevices() {
        for (auto it = devices_.begin(); it != devices_.end();) {
            if (!isDeviceAlive(*it)) it = removeDevice(it);
            else ++it;
        }
    }

    void scanKeyboards() {
        const auto nowWall = std::chrono::system_clock::now();
        const auto nowMono = std::chrono::steady_clock::now();
        const auto wallDeltaMs = std::chrono::duration_cast<std::chrono::milliseconds>(nowWall - lastWall_).count();
        const auto monoDeltaMs = std::chrono::duration_cast<std::chrono::milliseconds>(nowMono - lastMono_).count();
        lastWall_ = nowWall;
        lastMono_ = nowMono;
        const bool wokeFromSleep = (wallDeltaMs - monoDeltaMs) > 10000;
        if (wokeFromSleep) {
            closeDevices();
            leftCtrl_ = rightCtrl_ = false;
            leftAlt_ = rightAlt_ = false;
            leftShift_ = rightShift_ = false;
            leftSuper_ = rightSuper_ = false;
        } else {
            pruneDeadDevices();
        }
        QDir dir(QStringLiteral("/dev/input"));
        const QStringList entries = dir.entryList({QStringLiteral("event*")}, QDir::System | QDir::Readable);
        for (const QString &entry : entries) {
            const QString path = dir.filePath(entry);
            bool already = false;
            for (const auto &d : devices_) {
                if (d.path == path) { already = true; break; }
            }
            if (already) continue;

            const QByteArray p = path.toUtf8();
            int fd = ::open(p.constData(), O_RDONLY | O_NONBLOCK | O_CLOEXEC);
            if (fd < 0) continue;
            if (!looksLikeKeyboard(fd)) {
                ::close(fd);
                continue;
            }
            auto *notifier = new QSocketNotifier(fd, QSocketNotifier::Read, this);
            connect(notifier, &QSocketNotifier::activated, this, [this, fd]() { readEvents(fd); });
            devices_.push_back(Device{fd, path, notifier});
        }
        if (wokeFromSleep) {
            syncModifiersFromHardware();
            if (onSystemWake) onSystemWake();
        }
    }

    void syncModifiersFromHardware() {
        bool lc = false, rc = false, la = false, ra = false, ls = false, rs = false, lm = false, rm = false;
        uint8_t keyState[(KEY_MAX / 8) + 1]{};
        for (const auto &dev : devices_) {
            if (dev.fd < 0) continue;
            std::memset(keyState, 0, sizeof(keyState));
            if (ioctl(dev.fd, EVIOCGKEY(sizeof(keyState)), keyState) < 0) continue;
            lc = lc || isBitSet(keyState, KEY_LEFTCTRL);
            rc = rc || isBitSet(keyState, KEY_RIGHTCTRL);
            la = la || isBitSet(keyState, KEY_LEFTALT);
            ra = ra || isBitSet(keyState, KEY_RIGHTALT);
            ls = ls || isBitSet(keyState, KEY_LEFTSHIFT);
            rs = rs || isBitSet(keyState, KEY_RIGHTSHIFT);
            lm = lm || isBitSet(keyState, KEY_LEFTMETA);
            rm = rm || isBitSet(keyState, KEY_RIGHTMETA);
        }
        leftCtrl_ = lc; rightCtrl_ = rc;
        leftAlt_ = la; rightAlt_ = ra;
        leftShift_ = ls; rightShift_ = rs;
        leftSuper_ = lm; rightSuper_ = rm;
    }

    ModState currentMods() const {
        return ModState{
            leftCtrl_ || rightCtrl_,
            leftAlt_ || rightAlt_,
            leftShift_ || rightShift_,
            leftSuper_ || rightSuper_,
        };
    }

    void updateModifier(int code, bool down) {
        if (code == KEY_LEFTCTRL) leftCtrl_ = down;
        else if (code == KEY_RIGHTCTRL) rightCtrl_ = down;
        else if (code == KEY_LEFTALT) leftAlt_ = down;
        else if (code == KEY_RIGHTALT) rightAlt_ = down;
        else if (code == KEY_LEFTSHIFT) leftShift_ = down;
        else if (code == KEY_RIGHTSHIFT) rightShift_ = down;
        else if (code == KEY_LEFTMETA) leftSuper_ = down;
        else if (code == KEY_RIGHTMETA) rightSuper_ = down;
    }

    void readEvents(int fd) {
        struct input_event ev{};
        while (true) {
            const ssize_t n = ::read(fd, &ev, sizeof(ev));
            if (n < 0) {
                if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) break;
                // Device disconnected / suspended (ENODEV, EIO, EBADF): drop stale fd & schedule fast reconnect.
                removeDeviceByFd(fd);
                QTimer::singleShot(600, this, &GlobalInputMonitor::scanKeyboards);
                QTimer::singleShot(2000, this, &GlobalInputMonitor::scanKeyboards);
                return;
            }
            if (n == 0) {
                removeDeviceByFd(fd);
                QTimer::singleShot(600, this, &GlobalInputMonitor::scanKeyboards);
                return;
            }
            if (n != static_cast<ssize_t>(sizeof(ev))) break;
            if (ev.type != EV_KEY) continue;
            const int code = static_cast<int>(ev.code);
            // Context lookup can block the Qt thread longer than a hybrid tap.
            const qint64 atMs = static_cast<qint64>(ev.input_event_sec) * 1000 + ev.input_event_usec / 1000;
            if (ev.value == 1) {
                syncModifiersFromHardware();
                updateModifier(code, true);
                if (onKeyDown) onKeyDown(fd, code, currentMods(), atMs);
            } else if (ev.value == 0) {
                updateModifier(code, false);
                if (onKeyUp) onKeyUp(fd, code, atMs);
            }
        }
    }

    // Serialize publication and compare/unlink across overlapping helper processes.
    // QLocalServer owns only the private name, never the shared path it would
    // otherwise unlink unconditionally in close()/destruction.
    bool updateControlPath(bool publish) {
        const auto directory = QFile::encodeName(QFileInfo(socketPath_).absolutePath());
        const int dir = ::open(directory.constData(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        if (dir < 0) return false;
        bool ok = false;
        if (::flock(dir, LOCK_EX) == 0) {
            const auto path = QFile::encodeName(socketPath_);
            if (publish) {
                const auto bound = QFile::encodeName(server_.fullServerName());
                ok = ::lstat(bound.constData(), &boundSocket_) == 0
                    && ::rename(bound.constData(), path.constData()) == 0;
            } else {
                struct stat current{};
                ok = ::lstat(path.constData(), &current) == 0
                    && current.st_dev == boundSocket_.st_dev && current.st_ino == boundSocket_.st_ino
                    && ::unlink(path.constData()) == 0;
            }
        }
        ::close(dir);
        return ok;
    }

    void setupControlSocket() {
        const QString base = QDir::homePath() + QStringLiteral("/.dsh/voice-enhance");
        QDir().mkpath(base);
        socketPath_ = base + QStringLiteral("/control.sock");
        const QString privatePath = socketPath_ + QLatin1Char('.') + QString::number(::getpid());
        if (!server_.listen(privatePath)) return;
        if (!updateControlPath(true)) {
            server_.close();
            return;
        }
        connect(&server_, &QLocalServer::newConnection, this, [this]() {
            while (QLocalSocket *sock = server_.nextPendingConnection()) {
                connect(sock, &QLocalSocket::readyRead, this, [this, sock]() {
                    const QString data = QString::fromUtf8(sock->readAll()).trimmed();
                    if (!data.isEmpty() && onControlCommand) onControlCommand(data);
                    sock->disconnectFromServer();
                });
                connect(sock, &QLocalSocket::disconnected, sock, &QObject::deleteLater);
            }
        });
    }

    std::vector<Device> devices_;
    QTimer rescanTimer_;
    std::chrono::system_clock::time_point lastWall_{};
    std::chrono::steady_clock::time_point lastMono_{};
    bool leftCtrl_ = false, rightCtrl_ = false;
    bool leftAlt_ = false, rightAlt_ = false;
    bool leftShift_ = false, rightShift_ = false;
    bool leftSuper_ = false, rightSuper_ = false;
    QLocalServer server_;
    QString socketPath_;
    struct stat boundSocket_{};
};

} // namespace saylo
