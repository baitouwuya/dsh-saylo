#pragma once

#include <QDir>
#include <QFile>
#include <QLocalServer>
#include <QLocalSocket>
#include <QObject>
#include <QSocketNotifier>
#include <QString>
#include <QTimer>
#include <cstdint>
#include <functional>
#include <fcntl.h>
#include <linux/input.h>
#include <sys/ioctl.h>
#include <unistd.h>
#include <vector>

namespace saylo {

// Maps Saylo hotkey names to Linux evdev keycodes.
inline int hotkeyNameToEvdev(const QString &name) {
    if (name == QStringLiteral("f5")) return KEY_F5;
    if (name == QStringLiteral("right_option")) return KEY_RIGHTALT;
    if (name == QStringLiteral("left_option")) return KEY_LEFTALT;
    if (name == QStringLiteral("right_command")) return KEY_RIGHTMETA;
    if (name == QStringLiteral("right_control")) return KEY_RIGHTCTRL;
    if (name == QStringLiteral("fn")) return KEY_FN;
    return -1;
}

class GlobalInputMonitor : public QObject {
public:
    std::function<void(int, bool)> onKeyDown;
    std::function<void(int)> onKeyUp;
    std::function<void(QString)> onControlCommand;
    explicit GlobalInputMonitor(QObject *parent = nullptr) : QObject(parent) {
        setupControlSocket();
        scanKeyboards();
        rescanTimer_.setInterval(12000);
        connect(&rescanTimer_, &QTimer::timeout, this, &GlobalInputMonitor::scanKeyboards);
        rescanTimer_.start();
    }

    ~GlobalInputMonitor() override {
        closeDevices();
        if (!socketPath_.isEmpty()) {
            QLocalServer::removeServer(socketPath_);
        }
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
        uint8_t evBits[(EV_MAX / 8) + 1]{};
        if (ioctl(fd, EVIOCGBIT(0, sizeof(evBits)), evBits) < 0) return false;
        if (!isBitSet(evBits, EV_KEY)) return false;
        uint8_t keyBits[(KEY_MAX / 8) + 1]{};
        if (ioctl(fd, EVIOCGBIT(EV_KEY, sizeof(keyBits)), keyBits) < 0) return false;
        return isBitSet(keyBits, KEY_F5) || isBitSet(keyBits, KEY_ENTER) || isBitSet(keyBits, KEY_SPACE);
    }

    void closeDevices() {
        for (auto &dev : devices_) {
            if (dev.notifier) {
                dev.notifier->setEnabled(false);
                dev.notifier->deleteLater();
            }
            if (dev.fd >= 0) ::close(dev.fd);
        }
        devices_.clear();
    }

    void scanKeyboards() {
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
    }

    void readEvents(int fd) {
        struct input_event ev{};
        while (true) {
            const ssize_t n = ::read(fd, &ev, sizeof(ev));
            if (n != static_cast<ssize_t>(sizeof(ev))) break;
            if (ev.type != EV_KEY) continue;
            if (ev.code == KEY_LEFTALT || ev.code == KEY_RIGHTALT) {
                if (ev.value == 1) altHeld_ = true;
                else if (ev.value == 0) altHeld_ = false;
            }
            if (ev.value == 1) {
                if (onKeyDown) onKeyDown(static_cast<int>(ev.code), altHeld_);
            } else if (ev.value == 0) {
                if (onKeyUp) onKeyUp(static_cast<int>(ev.code));
            }
            // Ignore ev.value == 2 (auto-repeat).
        }
    }

    // Allows KDE Global Shortcuts (or CLI: `echo toggle | socat - UNIX-CONNECT:~/.dsh/voice-enhance/control.sock`)
    // to trigger Saylo even if the user hasn't joined the `input` group yet.
    void setupControlSocket() {
        const QString base = QDir::homePath() + QStringLiteral("/.dsh/voice-enhance");
        QDir().mkpath(base);
        socketPath_ = base + QStringLiteral("/control.sock");
        QLocalServer::removeServer(socketPath_);
        if (!server_.listen(socketPath_)) return;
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
    bool altHeld_ = false;
    QLocalServer server_;
    QString socketPath_;
};

} // namespace saylo
