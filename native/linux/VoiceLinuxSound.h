#pragma once

#include <QDir>
#include <QFile>
#include <QProcess>
#include <QStandardPaths>
#include <QString>
#include <QStringList>
#include <cmath>
#include <cstdint>
#include <vector>

namespace saylo {

class SoundCues {
public:
    enum class Cue {
        Ready,
        Directive,
        Done,
        Cancel,
        Error,
    };

    bool enabled = true;

    void play(Cue cue) {
        if (!enabled) return;
        const QString path = resolveCuePath(cue);
        if (path.isEmpty()) return;
        if (!QStandardPaths::findExecutable(QStringLiteral("paplay")).isEmpty()) {
            QProcess::startDetached(QStringLiteral("paplay"), {QStringLiteral("--volume=36000"), path});
        } else if (!QStandardPaths::findExecutable(QStringLiteral("pw-play")).isEmpty()) {
            QProcess::startDetached(QStringLiteral("pw-play"), {QStringLiteral("--volume=0.55"), path});
        }
    }

private:
    static QString resolveCuePath(Cue cue) {
        QStringList candidates;
        switch (cue) {
            case Cue::Ready:
                candidates = {
                    QStringLiteral("/usr/share/sounds/ocean/stereo/message-new-instant.oga"),
                    QStringLiteral("/usr/share/sounds/freedesktop/stereo/message-new-instant.oga"),
                    QStringLiteral("/usr/share/sounds/freedesktop/stereo/audio-volume-change.oga"),
                };
                break;
            case Cue::Directive:
                candidates = {
                    QStringLiteral("/usr/share/sounds/ocean/stereo/dialog-information.oga"),
                    QStringLiteral("/usr/share/sounds/freedesktop/stereo/dialog-information.oga"),
                };
                break;
            case Cue::Done:
                candidates = {
                    QStringLiteral("/usr/share/sounds/ocean/stereo/complete.oga"),
                    QStringLiteral("/usr/share/sounds/freedesktop/stereo/complete.oga"),
                    QStringLiteral("/usr/share/sounds/freedesktop/stereo/message.oga"),
                };
                break;
            case Cue::Cancel:
                candidates = {
                    QStringLiteral("/usr/share/sounds/ocean/stereo/audio-volume-change.oga"),
                    QStringLiteral("/usr/share/sounds/freedesktop/stereo/audio-volume-change.oga"),
                };
                break;
            case Cue::Error:
                candidates = {
                    QStringLiteral("/usr/share/sounds/ocean/stereo/dialog-error.oga"),
                    QStringLiteral("/usr/share/sounds/freedesktop/stereo/dialog-error.oga"),
                };
                break;
        }
        for (const QString &p : candidates) {
            if (QFile::exists(p)) return p;
        }
        return ensureSynthWav(cue);
    }

    static QString ensureSynthWav(Cue cue) {
        const QString dir = QDir::tempPath() + QStringLiteral("/dsh-saylo-earcons");
        QDir().mkpath(dir);
        QString name;
        double f1 = 587.33, f2 = 880.0;
        int durMs = 95;
        switch (cue) {
            case Cue::Ready:     name = QStringLiteral("ready.wav");     f1 = 523.25; f2 = 783.99; durMs = 85;  break;
            case Cue::Directive: name = QStringLiteral("directive.wav"); f1 = 659.25; f2 = 987.77; durMs = 100; break;
            case Cue::Done:      name = QStringLiteral("done.wav");      f1 = 783.99; f2 = 1046.5; durMs = 110; break;
            case Cue::Cancel:    name = QStringLiteral("cancel.wav");    f1 = 440.0;  f2 = 329.63; durMs = 80;  break;
            case Cue::Error:     name = QStringLiteral("error.wav");     f1 = 293.66; f2 = 220.0;  durMs = 130; break;
        }
        const QString file = dir + QStringLiteral("/") + name;
        if (QFile::exists(file)) return file;
        constexpr int sr = 24000;
        const int n = sr * durMs / 1000;
        std::vector<int16_t> samples(n);
        for (int i = 0; i < n; ++i) {
            const double t = static_cast<double>(i) / sr;
            const double progress = static_cast<double>(i) / n;
            const double freq = progress < 0.45 ? f1 : f2;
            const double env = std::sin(3.141592653589793 * progress) * std::exp(-2.2 * progress);
            const double v = (0.7 * std::sin(2.0 * 3.141592653589793 * freq * t)
                            + 0.25 * std::sin(4.0 * 3.141592653589793 * freq * t)) * env * 0.35;
            samples[i] = static_cast<int16_t>(std::max(-1.0, std::min(1.0, v)) * 32767.0);
        }
        QFile out(file);
        if (!out.open(QIODevice::WriteOnly)) return {};
        const uint32_t dataSize = static_cast<uint32_t>(samples.size() * 2);
        const uint32_t riffSize = 36 + dataSize;
        const uint16_t pcmFmt = 1, channels = 1, blockAlign = 2, bits = 16;
        const uint32_t fmtSize = 16, sampleRate = sr, byteRate = sr * 2;
        out.write("RIFF", 4);
        out.write(reinterpret_cast<const char *>(&riffSize), 4);
        out.write("WAVEfmt ", 8);
        out.write(reinterpret_cast<const char *>(&fmtSize), 4);
        out.write(reinterpret_cast<const char *>(&pcmFmt), 2);
        out.write(reinterpret_cast<const char *>(&channels), 2);
        out.write(reinterpret_cast<const char *>(&sampleRate), 4);
        out.write(reinterpret_cast<const char *>(&byteRate), 4);
        out.write(reinterpret_cast<const char *>(&blockAlign), 2);
        out.write(reinterpret_cast<const char *>(&bits), 2);
        out.write("data", 4);
        out.write(reinterpret_cast<const char *>(&dataSize), 4);
        out.write(reinterpret_cast<const char *>(samples.data()), static_cast<qint64>(dataSize));
        out.close();
        return file;
    }
};

} // namespace saylo
