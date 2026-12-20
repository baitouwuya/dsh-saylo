#pragma once

#include <LayerShellQt/Window>
#include <QApplication>
#include <QDateTime>
#include <QFont>
#include <QFontMetrics>
#include <QGuiApplication>
#include <QHBoxLayout>
#include <QHideEvent>
#include <QJsonArray>
#include <QJsonObject>
#include <QKeyEvent>
#include <QLabel>
#include <QLinearGradient>
#include <QListWidget>
#include <QMouseEvent>
#include <QPainter>
#include <QPainterPath>
#include <QPushButton>
#include <QRadialGradient>
#include <QRegion>
#include <QScreen>
#include <QStyledItemDelegate>
#include <QTextBrowser>
#include <QTimer>
#include <QVBoxLayout>
#include <QWidget>
#include <QWindow>
#include <algorithm>
#include <array>
#include <cmath>
#include <dlfcn.h>
#include <functional>
#include <vector>

namespace saylo {

inline bool isWaylandPlatform() {
    return QGuiApplication::platformName().startsWith(QStringLiteral("wayland"));
}

// Optional KDE Plasma 6 (KWin) real frosted-glass blur behind custom rounded regions.
// Loaded at runtime via dlopen so zero hard KF6 dependency is added on non-KDE desktops.
inline bool setKWinBlurRegion(QWindow *win, const QRegion &region, bool enable = true) {
    if (!win) return false;
    using EnableBlurFn = bool (*)(QWindow *, bool, const QRegion &);
    static EnableBlurFn fn = []() -> EnableBlurFn {
        void *handle = ::dlopen("libKF6WindowSystem.so.6", RTLD_LAZY | RTLD_LOCAL);
        if (!handle) return nullptr;
        return reinterpret_cast<EnableBlurFn>(
            ::dlsym(handle, "_ZN14KWindowEffects16enableBlurBehindEP7QWindowbRK7QRegion")
        );
    }();
    if (!fn) return false;
    return fn(win, enable, region);
}

inline bool hasKWinBlurSupport() {
    static const bool supported = []() -> bool {
        void *handle = ::dlopen("libKF6WindowSystem.so.6", RTLD_LAZY | RTLD_LOCAL);
        if (!handle) return false;
        return ::dlsym(handle, "_ZN14KWindowEffects16enableBlurBehindEP7QWindowbRK7QRegion") != nullptr;
    }();
    return supported && isWaylandPlatform();
}

inline QRegion roundedRectRegion(const QRectF &r, qreal radius) {
    QPainterPath path;
    path.addRoundedRect(r, radius, radius);
    return QRegion(path.toFillPolygon().toPolygon());
}

// Apple Dark Mode system color palette (matches macOS VoicePanel.swift 1:1).
namespace palette {
    inline QColor mint()   { return QColor(102, 212, 207); }
    inline QColor cyan()   { return QColor(100, 210, 255); }
    inline QColor yellow() { return QColor(255, 214, 10);  }
    inline QColor orange() { return QColor(255, 159, 10);  }
    inline QColor purple() { return QColor(191, 90, 242);  }
    inline QColor violet() { return QColor(165, 124, 255); }
    inline QColor indigo() { return QColor(107, 118, 255); }
    inline QColor amber()  { return QColor(255, 190, 75);  }
    inline QColor pink()   { return QColor(255, 55, 95);   }

    inline QColor blend(const QColor &a, const QColor &b, float t) {
        const float k = std::clamp(t, 0.0f, 1.0f);
        return QColor(
            static_cast<int>(std::round(a.red()   + (b.red()   - a.red())   * k)),
            static_cast<int>(std::round(a.green() + (b.green() - a.green()) * k)),
            static_cast<int>(std::round(a.blue()  + (b.blue()  - a.blue())  * k)),
            static_cast<int>(std::round(a.alpha() + (b.alpha() - a.alpha()) * k))
        );
    }

    inline QColor withAlpha(QColor c, float a) {
        c.setAlphaF(std::clamp(a, 0.0f, 1.0f));
        return c;
    }
} // namespace palette

// Smooth multi-layered Gaussian-like drop shadow (matches NSShadow blur 10~18, offsetY 2~5).
inline void drawSoftShadow(QPainter &p, const QRectF &r, qreal radius, int layers, qreal spread, qreal offsetY, float maxAlpha) {
    p.save();
    p.setPen(Qt::NoPen);
    for (int i = layers; i >= 1; --i) {
        const qreal t = static_cast<qreal>(i) / static_cast<qreal>(layers);
        const qreal grow = spread * t;
        const qreal dy = offsetY * (0.45 + 0.55 * t);
        const float alpha = maxAlpha * static_cast<float>((1.0 - t) * (1.0 - t) * 0.42 + 0.035);
        QRectF sr = r.adjusted(-grow, -grow * 0.45 + dy, grow, grow + dy);
        QPainterPath sp;
        sp.addRoundedRect(sr, radius + grow * 0.72, radius + grow * 0.72);
        p.fillPath(sp, QColor(0, 0, 0, static_cast<int>(std::round(alpha * 255.0f))));
    }
    p.restore();
}

// Frosted dark glass surface with vertical luminance gradient, state tint wash,
// delicate top inner glass highlight, and crisp inset stroke.
inline void drawGlassSurface(
    QPainter &p,
    const QRectF &r,
    qreal radius,
    const QColor &tintWash,
    const QColor &borderColor,
    qreal borderWidth,
    bool blurredBg
) {
    p.save();
    QPainterPath path;
    path.addRoundedRect(r, radius, radius);

    // Base dark glass fill (more translucent when KWin real frosted blur is active behind it).
    QLinearGradient bg(r.topLeft(), r.bottomLeft());
    if (blurredBg) {
        bg.setColorAt(0.0, QColor(30, 33, 44, 182));
        bg.setColorAt(0.45, QColor(18, 20, 28, 196));
        bg.setColorAt(1.0, QColor(13, 15, 22, 208));
    } else {
        bg.setColorAt(0.0, QColor(30, 33, 44, 232));
        bg.setColorAt(0.45, QColor(18, 20, 28, 240));
        bg.setColorAt(1.0, QColor(13, 15, 22, 246));
    }
    p.fillPath(path, bg);

    // State color wash (matches Mac barTint / badgeTint / resultTint).
    if (tintWash.alpha() > 0) {
        p.fillPath(path, tintWash);
    }

    // Subtle specular glass sheen along the top edge.
    p.save();
    p.setClipPath(path);
    QLinearGradient sheen(r.topLeft(), QPointF(r.left(), r.top() + std::min(r.height() * 0.45, 20.0)));
    sheen.setColorAt(0.0, QColor(255, 255, 255, 26));
    sheen.setColorAt(0.35, QColor(255, 255, 255, 8));
    sheen.setColorAt(1.0, QColor(255, 255, 255, 0));
    p.fillRect(r, sheen);
    p.restore();

    // Razor-sharp inner-aligned border.
    const QRectF br = r.adjusted(0.6, 0.6, -0.6, -0.6);
    QPainterPath bp;
    bp.addRoundedRect(br, std::max(0.0, radius - 0.6), std::max(0.0, radius - 0.6));
    p.setPen(QPen(borderColor, borderWidth));
    p.setBrush(Qt::NoBrush);
    p.drawPath(bp);

    p.restore();
}

// Crisp Apple SF-Symbols-style 4-point sparkle vector icon.
inline void drawSparkleIcon(QPainter &p, const QPointF &center, qreal r, const QColor &color) {
    p.save();
    p.setPen(Qt::NoPen);
    p.setBrush(color);
    auto drawStar = [&](const QPointF &c, qreal s) {
        QPainterPath star;
        const qreal k = s * 0.24;
        star.moveTo(c.x(), c.y() - s);
        star.quadTo(c.x() + k, c.y() - k, c.x() + s, c.y());
        star.quadTo(c.x() + k, c.y() + k, c.x(), c.y() + s);
        star.quadTo(c.x() - k, c.y() + k, c.x() - s, c.y());
        star.quadTo(c.x() - k, c.y() - k, c.x(), c.y() - s);
        p.drawPath(star);
    };
    drawStar(QPointF(center.x() - r * 0.14, center.y() + r * 0.06), r * 0.86);
    drawStar(QPointF(center.x() + r * 0.56, center.y() - r * 0.48), r * 0.36);
    p.restore();
}

inline void configureOverlayWindow(QWidget *w, int topMargin, bool interactive) {
    w->setAttribute(Qt::WA_TranslucentBackground, true);
    w->setAttribute(Qt::WA_ShowWithoutActivating, !interactive);
    Qt::WindowFlags flags = Qt::FramelessWindowHint | Qt::WindowStaysOnTopHint;
    if (!interactive) {
        flags |= Qt::Tool | Qt::WindowDoesNotAcceptFocus;
    } else {
        flags |= Qt::Tool;
    }
    w->setWindowFlags(flags);
    w->winId(); // Ensure QWindow exists before configuring LayerShellQt.
    if (isWaylandPlatform()) {
        if (auto *ls = LayerShellQt::Window::get(w->windowHandle())) {
            ls->setLayer(LayerShellQt::Window::LayerOverlay);
            ls->setAnchors(LayerShellQt::Window::AnchorTop);
            ls->setMargins(QMargins(0, topMargin, 0, 0));
            ls->setExclusiveZone(-1);
            ls->setWantsToBeOnActiveScreen(true);
            ls->setScope(QStringLiteral("dsh-saylo"));
            ls->setActivateOnShow(interactive);
            ls->setKeyboardInteractivity(
                interactive ? LayerShellQt::Window::KeyboardInteractivityOnDemand
                            : LayerShellQt::Window::KeyboardInteractivityNone
            );
        }
    }
}

inline void centerTopX11(QWidget *w, int topMargin) {
    if (isWaylandPlatform()) return;
    if (QScreen *scr = QGuiApplication::primaryScreen()) {
        const QRect g = scr->availableGeometry();
        w->move(g.x() + (g.width() - w->width()) / 2, g.y() + topMargin);
    }
}

inline void syncLayerSize(QWidget *w, const QSize &sz) {
    w->setFixedSize(sz);
    if (isWaylandPlatform() && w->windowHandle()) {
        if (auto *ls = LayerShellQt::Window::get(w->windowHandle())) {
            ls->setDesiredSize(sz);
        }
    }
}

// 1. Top-Center 60fps Dynamic Island Pill + Detached Left Directive Mini-Pill.
// Pixel-matched to macOS VoicePanel.swift: critically-damped spring physics,
// Mac MiniWave 5-bar gradient waveform + aura glow, vector state badges,
// real KWin frosted blur (with glass gradient fallback), and silky fade/slide transitions.
class DynamicIslandPill : public QWidget {
public:
    static constexpr int kStageWidth = 860;
    static constexpr int kStageHeight = 76;
    static constexpr float kActiveHeight = 34.0f;
    static constexpr float kPreparingHeight = 28.0f;
    static constexpr float kMinWidth = 108.0f;
    static constexpr float kMaxWidthCap = 620.0f;
    static constexpr float kBadgeMaxCap = 164.0f;
    static constexpr float kBadgeGap = 8.0f;
    static constexpr float kTopPad = 10.0f;

    std::function<void()> onCancelClicked;

    explicit DynamicIslandPill(QWidget *parent = nullptr) : QWidget(parent) {
        setMouseTracking(true);
        configureOverlayWindow(this, 6, false);
        syncLayerSize(this, QSize(kStageWidth, kStageHeight));
        animTimer_.setInterval(16);
        connect(&animTimer_, &QTimer::timeout, this, &DynamicIslandPill::tickAnimation);
        hideTimer_.setSingleShot(true);
        connect(&hideTimer_, &QTimer::timeout, this, [this]() {
            if (state_ == QStringLiteral("pasted") || state_ == QStringLiteral("copied")
                || state_ == QStringLiteral("error") || state_ == QStringLiteral("idle")) {
                hideIsland(true);
            }
        });
    }

    void setAudioLevel(float lvl) {
        targetLevel_ = std::clamp(lvl, 0.0f, 1.0f);
    }

    void setDirective(const QString &text) {
        directiveText_ = text.trimmed();
        recomputeTargets(false);
        update();
    }

    void setPartialText(const QString &text) {
        partialText_ = text.trimmed();
        recomputeTargets(false);
        update();
    }

    void setState(const QString &state, const QString &message = {}) {
        const QString prevState = state_;
        state_ = state;
        if (!message.isEmpty()) statusMessage_ = message;
        hideTimer_.stop();

        if (state == QStringLiteral("idle")) {
            directiveText_.clear();
            partialText_.clear();
            statusMessage_.clear();
            hideIsland(true);
            return;
        }
        if (state == QStringLiteral("preparing") || state == QStringLiteral("listening")
            || state == QStringLiteral("dictating")) {
            statusMessage_.clear();
            if (state == QStringLiteral("preparing")) partialText_.clear();
        }
        if (state != QStringLiteral("listening") && state != QStringLiteral("dictating")
            && state != QStringLiteral("directive")) {
            targetLevel_ = 0.0f;
        }
        if ((state == QStringLiteral("pasted") || state == QStringLiteral("copied")
             || state == QStringLiteral("error")) && prevState != state) {
            badgePop_ = 0.0f;
        }

        const bool entering = !isVisible() || hiding_;
        hiding_ = false;
        recomputeTargets(entering);

        if (entering) {
            currentWidth_ = targetWidth_;
            currentHeight_ = targetHeight_;
            currentBadgeWidth_ = targetBadgeWidth_;
            widthVel_ = 0.0f;
            heightVel_ = 0.0f;
            badgeVel_ = 0.0f;
            opacity_ = 0.0f;
            slideY_ = -6.0f;
            centerTopX11(this, 6);
            show();
            updateMaskAndBlur(true);
        }
        if (!animTimer_.isActive()) animTimer_.start();

        if (state == QStringLiteral("pasted")) {
            hideTimer_.start(1250);
        } else if (state == QStringLiteral("copied")) {
            hideTimer_.start(2400);
        } else if (state == QStringLiteral("error")) {
            hideTimer_.start(2800);
        }
        update();
    }

    void hideIsland(bool animate = false) {
        hideTimer_.stop();
        if (!isVisible()) {
            animTimer_.stop();
            hiding_ = false;
            return;
        }
        if (!animate) {
            hiding_ = false;
            animTimer_.stop();
            opacity_ = 0.0f;
            currentBadgeWidth_ = 0.0f;
            targetBadgeWidth_ = 0.0f;
            badgeVel_ = 0.0f;
            setKWinBlurRegion(windowHandle(), QRegion(), false);
            hide();
            return;
        }
        hiding_ = true;
        if (!animTimer_.isActive()) animTimer_.start();
    }

protected:
    void paintEvent(QPaintEvent *) override {
        if (opacity_ <= 0.01f) return;

        QPainter p(this);
        p.setRenderHint(QPainter::Antialiasing, true);
        p.setRenderHint(QPainter::TextAntialiasing, true);
        p.setOpacity(std::clamp(opacity_, 0.0f, 1.0f));

        const qreal w = std::round(std::clamp(currentWidth_, kMinWidth, kMaxWidthCap));
        const qreal h = std::round(std::clamp(currentHeight_, kPreparingHeight, kActiveHeight));
        const qreal bw = std::round(std::max(0.0f, currentBadgeWidth_));
        const bool showBadge = bw >= 8.0;
        const qreal gap = showBadge ? std::round(kBadgeGap * std::min(1.0, static_cast<double>(currentBadgeWidth_) / 28.0)) : 0.0;
        const qreal totalW = (showBadge ? bw + gap : 0.0) + w;
        const qreal startX = std::round((width() - totalW) / 2.0);
        const qreal y = std::round(kTopPad + slideY_);
        const bool blurActive = hasKWinBlurSupport();

        // 1. Detached Left Directive Mini-Pill (Mac badgeGlass parity)
        if (showBadge) {
            const float badgeAlpha = std::clamp(currentBadgeWidth_ / 34.0f, 0.0f, 1.0f);
            p.save();
            p.setOpacity(p.opacity() * badgeAlpha);
            const QRectF badgeRect(startX, y, bw, h);
            drawSoftShadow(p, badgeRect, h / 2.0, 5, 9.0, 2.5, 0.36f);
            drawGlassSurface(
                p, badgeRect, h / 2.0,
                palette::withAlpha(palette::purple(), 0.18f),
                palette::withAlpha(palette::yellow(), 0.76f),
                1.35, blurActive
            );
            // Sparkle vector icon + warm pale-gold directive text
            drawSparkleIcon(p, QPointF(startX + 16.0, y + h / 2.0), 5.8, palette::blend(palette::yellow(), Qt::white, 0.30f));
            QFont bf = font();
            bf.setPixelSize(12);
            bf.setWeight(QFont::DemiBold);
            p.setFont(bf);
            p.setPen(palette::blend(palette::yellow(), Qt::white, 0.62f));
            const QRectF bTextRect(startX + 26.0, y, std::max(6.0, bw - 36.0), h);
            p.drawText(bTextRect, Qt::AlignVCenter | Qt::AlignLeft,
                       p.fontMetrics().elidedText(directiveText_, Qt::ElideRight, static_cast<int>(bTextRect.width())));
            p.restore();
        }

        // 2. Main Dynamic Island Capsule (Mac barGlass parity)
        const qreal mainX = showBadge ? (startX + bw + gap) : startX;
        const QRectF mainRect(mainX, y, w, h);
        const StyleSpec st = currentStyle();

        drawSoftShadow(p, mainRect, h / 2.0, 6, 11.5, 3.2, 0.42f);
        drawGlassSurface(p, mainRect, h / 2.0, st.wash, st.border, st.borderWidth, blurActive);

        // 3. Left Status Icon / 5-Bar Gradient MiniWave + Aura Glow
        const QPointF iconCenter(mainX + 20.0, y + h / 2.0);
        drawMiniWave(p, iconCenter);

        // 4. Caption Text (left-elided during live streaming so latest spoken words stay visible)
        const bool showCancel = isCancellableState();
        const qreal rightInset = showCancel ? 32.0 : 14.0;
        const qreal textX = mainX + 38.0;
        const QRectF textRect(textX, y, std::max(24.0, w - 38.0 - rightInset), h);
        QFont tf = font();
        tf.setPixelSize(13);
        tf.setWeight(QFont::Medium);
        p.setFont(tf);
        p.setPen(st.textColor);
        const QString text = displayText();
        const Qt::TextElideMode elide = (state_ == QStringLiteral("listening")
                                      || state_ == QStringLiteral("dictating")
                                      || state_ == QStringLiteral("polishing")
                                      || state_ == QStringLiteral("transcribing"))
            ? Qt::ElideLeft : Qt::ElideRight;
        p.drawText(textRect, Qt::AlignVCenter | Qt::AlignLeft,
                   p.fontMetrics().elidedText(text, elide, static_cast<int>(textRect.width())));

        // 5. Mac-style subtle circular × cancel button
        if (showCancel) {
            cancelRect_ = QRect(static_cast<int>(mainX + w - 28.0), static_cast<int>(y + (h - 22.0) / 2.0), 22, 22);
            const QPointF cc = QRectF(cancelRect_).center();
            p.setPen(Qt::NoPen);
            p.setBrush(QColor(255, 255, 255, cancelHover_ ? 72 : 38));
            p.drawEllipse(cc, 7.6, 7.6);
            p.setPen(QPen(QColor(18, 20, 28, cancelHover_ ? 245 : 215), 1.55, Qt::SolidLine, Qt::RoundCap));
            p.drawLine(QPointF(cc.x() - 2.9, cc.y() - 2.9), QPointF(cc.x() + 2.9, cc.y() + 2.9));
            p.drawLine(QPointF(cc.x() + 2.9, cc.y() - 2.9), QPointF(cc.x() - 2.9, cc.y() + 2.9));
        } else {
            cancelRect_ = QRect();
            cancelHover_ = false;
        }
    }

    void mouseMoveEvent(QMouseEvent *ev) override {
        const bool over = cancelRect_.isValid() && cancelRect_.contains(ev->pos());
        if (over != cancelHover_) {
            cancelHover_ = over;
            setCursor(over ? Qt::PointingHandCursor : Qt::ArrowCursor);
            update();
        }
        QWidget::mouseMoveEvent(ev);
    }

    void leaveEvent(QEvent *ev) override {
        if (cancelHover_) {
            cancelHover_ = false;
            setCursor(Qt::ArrowCursor);
            update();
        }
        QWidget::leaveEvent(ev);
    }

    void mousePressEvent(QMouseEvent *ev) override {
        if (cancelRect_.isValid() && cancelRect_.contains(ev->pos())) {
            if (onCancelClicked) onCancelClicked();
            ev->accept();
            return;
        }
        QWidget::mousePressEvent(ev);
    }

private:
    struct StyleSpec {
        QColor border;
        qreal borderWidth;
        QColor wash;
        QColor textColor;
    };

    bool isCancellableState() const {
        return state_ == QStringLiteral("listening")
            || state_ == QStringLiteral("dictating")
            || state_ == QStringLiteral("preparing")
            || state_ == QStringLiteral("directive")
            || state_ == QStringLiteral("polishing")
            || state_ == QStringLiteral("transcribing");
    }

    StyleSpec currentStyle() const {
        if (state_ == QStringLiteral("preparing")) {
            return {
                palette::withAlpha(palette::orange(), 0.65f), 1.25,
                palette::withAlpha(palette::orange(), 0.11f),
                palette::blend(palette::orange(), Qt::white, 0.45f)
            };
        }
        if (state_ == QStringLiteral("directive")) {
            return {
                palette::withAlpha(palette::yellow(), 0.84f), 1.55,
                palette::withAlpha(palette::purple(), 0.16f),
                palette::blend(palette::yellow(), Qt::white, 0.55f)
            };
        }
        if (state_ == QStringLiteral("listening") || state_ == QStringLiteral("dictating")) {
            const bool muted = partialText_.isEmpty();
            return {
                palette::withAlpha(palette::mint(), 0.78f), 1.5,
                palette::withAlpha(palette::mint(), 0.10f),
                muted ? palette::blend(palette::mint(), Qt::white, 0.65f) : QColor(255, 255, 255)
            };
        }
        if (state_ == QStringLiteral("transcribing") || state_ == QStringLiteral("polishing")) {
            const QColor tint = state_ == QStringLiteral("transcribing") ? palette::violet()
                : palette::blend(palette::purple(), palette::amber(), 0.25f);
            return {
                palette::withAlpha(tint, 0.68f), 1.4,
                palette::withAlpha(tint, 0.11f),
                QColor(255, 255, 255, 235)
            };
        }
        if (state_ == QStringLiteral("pasted")) {
            return {
                palette::withAlpha(palette::mint(), 0.88f), 1.5,
                palette::withAlpha(palette::mint(), 0.15f),
                QColor(255, 255, 255)
            };
        }
        if (state_ == QStringLiteral("copied")) {
            return {
                palette::withAlpha(palette::cyan(), 0.88f), 1.5,
                palette::withAlpha(palette::cyan(), 0.15f),
                QColor(255, 255, 255)
            };
        }
        if (state_ == QStringLiteral("error")) {
            return {
                palette::withAlpha(palette::pink(), 0.82f), 1.5,
                palette::withAlpha(palette::pink(), 0.14f),
                QColor(255, 255, 255)
            };
        }
        return { QColor(255, 255, 255, 52), 1.0, QColor(0, 0, 0, 0), QColor(255, 255, 255, 192) };
    }

    // 1:1 port of macOS MiniWave.draw(_:)
    void drawMiniWave(QPainter &p, const QPointF &center) const {
        p.save();
        const double t = elapsedSec_;

        if (state_ == QStringLiteral("pasted")) {
            const qreal sc = 0.68 + 0.32 * std::min(1.0f, badgePop_);
            p.translate(center);
            p.scale(sc, sc);
            p.setPen(Qt::NoPen);
            p.setBrush(palette::withAlpha(palette::mint(), 0.24f));
            p.drawEllipse(QPointF(0, 0), 9.0, 9.0);
            p.setBrush(palette::withAlpha(palette::mint(), 0.96f));
            p.drawEllipse(QPointF(0, 0), 7.0, 7.0);
            QPainterPath check;
            check.moveTo(-3.2, 0.1);
            check.lineTo(-0.8, 2.6);
            check.lineTo(3.5, -2.4);
            p.setPen(QPen(QColor(15, 16, 20, 242), 1.75, Qt::SolidLine, Qt::RoundCap, Qt::RoundJoin));
            p.setBrush(Qt::NoBrush);
            p.drawPath(check);
            p.restore();
            return;
        }

        if (state_ == QStringLiteral("copied")) {
            const qreal sc = 0.68 + 0.32 * std::min(1.0f, badgePop_);
            p.translate(center);
            p.scale(sc, sc);
            p.setPen(Qt::NoPen);
            p.setBrush(palette::withAlpha(palette::cyan(), 0.24f));
            p.drawEllipse(QPointF(0, 0), 9.0, 9.0);
            p.setBrush(palette::withAlpha(palette::cyan(), 0.96f));
            p.drawEllipse(QPointF(0, 0), 7.0, 7.0);
            p.setPen(QPen(QColor(15, 16, 20, 242), 1.35, Qt::SolidLine, Qt::RoundCap, Qt::RoundJoin));
            p.setBrush(Qt::NoBrush);
            p.drawRoundedRect(QRectF(-3.1, -2.9, 6.2, 7.0), 1.3, 1.3);
            p.setPen(Qt::NoPen);
            p.setBrush(QColor(15, 16, 20, 242));
            p.drawRoundedRect(QRectF(-1.7, -4.1, 3.4, 1.8), 0.7, 0.7);
            p.restore();
            return;
        }

        if (state_ == QStringLiteral("error")) {
            const qreal sc = 0.72 + 0.28 * std::min(1.0f, badgePop_);
            p.translate(center);
            p.scale(sc, sc);
            p.setPen(Qt::NoPen);
            p.setBrush(palette::withAlpha(palette::pink(), 0.22f));
            p.drawEllipse(QPointF(0, 0), 9.0, 9.0);
            p.setBrush(palette::withAlpha(palette::pink(), 0.92f));
            p.drawEllipse(QPointF(0, 0), 6.4, 6.4);
            p.setBrush(Qt::white);
            p.drawRoundedRect(QRectF(-0.85, -3.5, 1.7, 4.0), 0.85, 0.85);
            p.drawEllipse(QPointF(0, 2.3), 0.95, 0.95);
            p.restore();
            return;
        }

        if (state_ == QStringLiteral("preparing")) {
            // Distinct glowing rotating amber arc so preparing is unmistakable from live listening.
            const qreal r = 6.4;
            const float pulse = 0.5f + 0.5f * static_cast<float>(std::sin(t * 5.0));
            p.setPen(Qt::NoPen);
            p.setBrush(palette::withAlpha(palette::orange(), 0.16f + 0.12f * pulse));
            p.drawEllipse(center, 9.0, 9.0);

            p.setBrush(Qt::NoBrush);
            p.setPen(QPen(palette::withAlpha(palette::orange(), 0.24f), 2.0));
            p.drawEllipse(center, r, r);

            const double startDeg = std::fmod(t * 280.0, 360.0);
            p.setPen(QPen(palette::orange(), 2.2, Qt::SolidLine, Qt::RoundCap));
            p.drawArc(QRectF(center.x() - r, center.y() - r, r * 2.0, r * 2.0),
                      static_cast<int>(-startDeg * 16.0), -135 * 16);
            p.restore();
            return;
        }

        // 5-bar gradient waveform + radial aura glow (listening / dictating / directive / polishing / transcribing)
        static constexpr float maxHeights[5] = {9.0f, 14.0f, 17.0f, 14.0f, 9.0f};
        const bool processing = (state_ == QStringLiteral("transcribing") || state_ == QStringLiteral("polishing"));
        const bool directive = (state_ == QStringLiteral("directive"));
        const bool transcribing = state_ == QStringLiteral("transcribing");
        const QColor startColor = transcribing ? palette::violet() : palette::purple();
        const QColor endColor = transcribing ? palette::indigo() : palette::amber();
        const QColor auraBase = directive ? palette::yellow() : (processing ? startColor : palette::mint());
        const float auraAlpha = processing ? 0.20f : std::min(0.34f, 0.16f + amplitude_ * 0.18f);

        QRadialGradient aura(center, 10.5);
        aura.setColorAt(0.0, palette::withAlpha(auraBase, auraAlpha));
        aura.setColorAt(0.7, palette::withAlpha(auraBase, auraAlpha * 0.45f));
        aura.setColorAt(1.0, palette::withAlpha(auraBase, 0.0f));
        p.setPen(Qt::NoPen);
        p.setBrush(aura);
        p.drawEllipse(center, 10.5, 10.5);

        for (int i = 0; i < 5; ++i) {
            const float ph = static_cast<float>(std::sin(t * (processing ? 6.5 : 4.6) - static_cast<double>(i) * 0.85));
            float energy = 0.0f;
            if (processing) {
                energy = 0.25f + 0.72f * (0.5f + 0.5f * ph);
            } else {
                const float live = history_[static_cast<size_t>(i)];
                const float breath = 0.20f + 0.12f * (0.5f + 0.5f * ph);
                energy = std::min(1.0f, std::max(breath, live * 1.25f));
            }
            const float bh = 3.6f + (maxHeights[i] - 3.6f) * energy;
            const float frac = static_cast<float>(i) / 4.0f;
            QColor barColor;
            if (directive) {
                barColor = palette::blend(palette::yellow(), palette::purple(), frac);
            } else if (processing) {
                barColor = palette::blend(startColor, endColor, frac);
            } else {
                barColor = palette::blend(palette::mint(), palette::cyan(), frac);
            }
            p.setBrush(palette::withAlpha(barColor, 0.96f));
            const qreal bx = center.x() + static_cast<qreal>(i - 2) * 3.6 - 1.05;
            p.drawRoundedRect(QRectF(bx, center.y() - bh / 2.0, 2.1, bh), 1.05, 1.05);
        }
        p.restore();
    }

    QString displayText() const {
        if (!partialText_.isEmpty() && (state_ == QStringLiteral("listening") || state_ == QStringLiteral("dictating")
            || state_ == QStringLiteral("polishing") || state_ == QStringLiteral("transcribing"))) {
            return partialText_;
        }
        if (state_ == QStringLiteral("preparing")) return QStringLiteral("启动中…");
        if (state_ == QStringLiteral("listening") || state_ == QStringLiteral("dictating"))
            return QStringLiteral("请说话…");
        if (state_ == QStringLiteral("directive")) return QStringLiteral("请说出润色或翻译指令…");
        if (state_ == QStringLiteral("transcribing")) return QStringLiteral("转写中…");
        if (state_ == QStringLiteral("polishing")) return QStringLiteral("润色中…");
        if (state_ == QStringLiteral("pasted")) return QStringLiteral("已上屏");
        if (state_ == QStringLiteral("copied")) return QStringLiteral("已复制 · Ctrl+V");
        if (state_ == QStringLiteral("error")) return statusMessage_.isEmpty() ? QStringLiteral("识别失败") : statusMessage_;
        return QStringLiteral("声落");
    }

    void recomputeTargets(bool entering) {
        QFont f = font();
        f.setPixelSize(13);
        f.setWeight(QFont::Medium);
        const int tw = QFontMetrics(f).horizontalAdvance(displayText()) + 8;
        const float rightInset = isCancellableState() ? 32.0f : 14.0f;
        const float rawWidth = std::clamp(38.0f + static_cast<float>(tw) + rightInset, kMinWidth, kMaxWidthCap);

        // Monotonic anti-jitter growth during live dictating (matches Mac VoicePanel.swift).
        const bool isLive = (state_ == QStringLiteral("listening") || state_ == QStringLiteral("dictating"));
        if (!entering && isVisible() && isLive && rawWidth < targetWidth_ && (targetWidth_ - rawWidth) < 24.0f) {
            // Keep smooth monotonic growth during minor 1-char ASR self-revisions.
        } else {
            targetWidth_ = rawWidth;
        }
        targetHeight_ = (state_ == QStringLiteral("preparing")) ? kPreparingHeight : kActiveHeight;

        const bool showBadgeState = !directiveText_.isEmpty()
            && (state_ == QStringLiteral("listening") || state_ == QStringLiteral("dictating")
                || state_ == QStringLiteral("transcribing") || state_ == QStringLiteral("polishing"));
        if (showBadgeState) {
            QFont bf = font();
            bf.setPixelSize(12);
            bf.setWeight(QFont::DemiBold);
            const int btw = QFontMetrics(bf).horizontalAdvance(directiveText_) + 4;
            targetBadgeWidth_ = std::clamp(27.0f + static_cast<float>(btw) + 12.0f, 58.0f, kBadgeMaxCap);
        } else {
            targetBadgeWidth_ = 0.0f;
        }
    }

    void updateMaskAndBlur(bool force = false) {
        if (!windowHandle()) return;
        const int w = static_cast<int>(std::round(std::clamp(currentWidth_, kMinWidth, kMaxWidthCap)));
        const int h = static_cast<int>(std::round(std::clamp(currentHeight_, kPreparingHeight, kActiveHeight)));
        const int bw = static_cast<int>(std::round(std::max(0.0f, currentBadgeWidth_)));
        const int sy = static_cast<int>(std::round(slideY_));
        if (!force && std::abs(w - lastMaskW_) < 2 && h == lastMaskH_ && std::abs(bw - lastMaskBW_) < 2 && sy == lastMaskY_) {
            return;
        }
        lastMaskW_ = w;
        lastMaskH_ = h;
        lastMaskBW_ = bw;
        lastMaskY_ = sy;

        const bool showBadge = bw >= 8;
        const int gap = showBadge ? static_cast<int>(std::round(kBadgeGap * std::min(1.0, bw / 28.0))) : 0;
        const int totalW = (showBadge ? bw + gap : 0) + w;
        const int startX = (width() - totalW) / 2;
        const int y = static_cast<int>(kTopPad) + sy;

        // Generous click-through mask covering pill + soft drop shadow area.
        QRegion inputMask(QRect(startX - 16, 0, totalW + 32, height()));
        windowHandle()->setMask(inputMask);

        // Precise rounded capsule blur region for KDE Plasma 6 KWin frosted glass.
        if (hasKWinBlurSupport()) {
            QRegion blurRegion;
            if (showBadge) {
                blurRegion += roundedRectRegion(QRectF(startX, y, bw, h), h / 2.0);
            }
            const int mainX = showBadge ? (startX + bw + gap) : startX;
            blurRegion += roundedRectRegion(QRectF(mainX, y, w, h), h / 2.0);
            setKWinBlurRegion(windowHandle(), blurRegion, true);
        }
    }

    void tickAnimation() {
        constexpr float dt = 1.0f / 60.0f;
        elapsedSec_ += dt;

        // Smooth amplitude ring buffer (1:1 Mac MiniWave.tick())
        amplitude_ += (targetLevel_ - amplitude_) * (targetLevel_ > amplitude_ ? 0.65f : 0.25f);
        for (size_t i = 0; i < 4; ++i) history_[i] = history_[i + 1];
        history_[4] = amplitude_;

        // Pop-in spring for pasted / copied / error badges
        if (badgePop_ < 1.0f) {
            badgePop_ = std::min(1.0f, badgePop_ + dt * 6.5f);
        }

        // Fade/slide entrance & exit
        if (hiding_) {
            opacity_ = std::max(0.0f, opacity_ - dt * 8.5f);
            slideY_ += (-4.0f - slideY_) * 0.28f;
            if (opacity_ <= 0.01f) {
                hideIsland(false);
                return;
            }
        } else {
            if (opacity_ < 1.0f) opacity_ = std::min(1.0f, opacity_ + dt * 6.5f);
            slideY_ += (0.0f - slideY_) * 0.28f;
            if (std::abs(slideY_) < 0.1f) slideY_ = 0.0f;
        }

        // Critically-damped spring physics (k=260, c=32, matches Mac VoicePanel.swift!)
        constexpr float k = 260.0f;
        constexpr float c = 32.0f;
        const float dw = targetWidth_ - currentWidth_;
        const float dh = targetHeight_ - currentHeight_;
        const float db = targetBadgeWidth_ - currentBadgeWidth_;
        if (std::abs(dw) > 0.15f || std::abs(widthVel_) > 0.5f
            || std::abs(dh) > 0.15f || std::abs(heightVel_) > 0.5f
            || std::abs(db) > 0.15f || std::abs(badgeVel_) > 0.5f) {
            widthVel_ += (dw * k - widthVel_ * c) * dt;
            currentWidth_ += widthVel_ * dt;
            heightVel_ += (dh * k - heightVel_ * c) * dt;
            currentHeight_ += heightVel_ * dt;
            badgeVel_ += (db * k - badgeVel_ * c) * dt;
            currentBadgeWidth_ = std::max(0.0f, currentBadgeWidth_ + badgeVel_ * dt);
        } else {
            currentWidth_ = targetWidth_;
            currentHeight_ = targetHeight_;
            currentBadgeWidth_ = targetBadgeWidth_;
            widthVel_ = heightVel_ = badgeVel_ = 0.0f;
        }

        updateMaskAndBlur(false);
        update();
    }

    QString state_ = QStringLiteral("idle");
    QString partialText_;
    QString directiveText_;
    QString statusMessage_;
    QRect cancelRect_;
    bool cancelHover_ = false;
    QTimer animTimer_;
    QTimer hideTimer_;
    double elapsedSec_ = 0.0;
    float targetLevel_ = 0.0f;
    float amplitude_ = 0.0f;
    std::array<float, 5> history_{0.0f, 0.0f, 0.0f, 0.0f, 0.0f};
    float currentWidth_ = 160.0f;
    float targetWidth_ = 160.0f;
    float widthVel_ = 0.0f;
    float currentHeight_ = kActiveHeight;
    float targetHeight_ = kActiveHeight;
    float heightVel_ = 0.0f;
    float currentBadgeWidth_ = 0.0f;
    float targetBadgeWidth_ = 0.0f;
    float badgeVel_ = 0.0f;
    float opacity_ = 0.0f;
    float slideY_ = 0.0f;
    float badgePop_ = 1.0f;
    bool hiding_ = false;
    int lastMaskW_ = -1, lastMaskH_ = -1, lastMaskBW_ = -1, lastMaskY_ = -999;
};

// 2. Streaming Dynamic Island Markdown Result Card (1:1 parity with Mac resultGlass).
class MarkdownResultCard : public QWidget {
public:
    static constexpr int kCardWidth = 540;
    static constexpr int kShadowPad = 18;

    std::function<bool(QString)> onCopy;

    explicit MarkdownResultCard(QWidget *parent = nullptr) : QWidget(parent) {
        configureOverlayWindow(this, 6, true);
        setFixedWidth(kCardWidth + kShadowPad * 2);

        auto *root = new QVBoxLayout(this);
        root->setContentsMargins(kShadowPad + 16, kShadowPad + 11, kShadowPad + 16, kShadowPad + 13);
        root->setSpacing(0);

        auto *header = new QHBoxLayout();
        header->setContentsMargins(20, 0, 0, 10); // Leave 20px left for painted Mint sparkle icon
        header->setSpacing(8);

        titleLabel_ = new QLabel(this);
        titleLabel_->setStyleSheet(QStringLiteral(
            "color: rgba(255,255,255,0.95); font-size: 13px; font-weight: 600; background: transparent;"
        ));

        copyBtn_ = new QPushButton(QStringLiteral("复制"), this);
        copyBtn_->setCursor(Qt::PointingHandCursor);
        copyBtn_->setStyleSheet(QStringLiteral(
            "QPushButton { background: rgba(102,212,207,0.18); color: #b7f5f0; border: 1px solid rgba(102,212,207,0.45);"
            " border-radius: 11px; padding: 3px 12px; font-size: 11.5px; font-weight: 600; }"
            "QPushButton:hover { background: rgba(102,212,207,0.30); border-color: rgba(102,212,207,0.72); }"
        ));
        connect(copyBtn_, &QPushButton::clicked, this, [this]() {
            const bool copied = onCopy && onCopy(rawText_);
            copyBtn_->setText(copied ? QStringLiteral("✓ 已复制") : QStringLiteral("复制失败"));
            QTimer::singleShot(1400, this, [this]() { copyBtn_->setText(QStringLiteral("复制")); });
        });

        auto *closeBtn = new QPushButton(QStringLiteral("×"), this);
        closeBtn->setFixedSize(22, 22);
        closeBtn->setCursor(Qt::PointingHandCursor);
        closeBtn->setStyleSheet(QStringLiteral(
            "QPushButton { background: rgba(255,255,255,0.10); color: rgba(255,255,255,0.65); border: none;"
            " border-radius: 11px; font-size: 14px; font-weight: 600; }"
            "QPushButton:hover { background: rgba(255,255,255,0.22); color: #ffffff; }"
        ));
        connect(closeBtn, &QPushButton::clicked, this, &QWidget::hide);

        header->addWidget(titleLabel_, 1);
        header->addWidget(copyBtn_);
        header->addWidget(closeBtn);
        root->addLayout(header);

        auto *divider = new QWidget(this);
        divider->setFixedHeight(1);
        divider->setStyleSheet(QStringLiteral("background: rgba(255,255,255,0.10);"));
        root->addWidget(divider);
        root->addSpacing(8);

        browser_ = new QTextBrowser(this);
        browser_->setOpenExternalLinks(true);
        browser_->setFrameShape(QFrame::NoFrame);
        browser_->setStyleSheet(QStringLiteral(
            "QTextBrowser { background: transparent; color: rgba(255,255,255,0.95); font-size: 13.5px;"
            " selection-background-color: rgba(102,212,207,0.28); }"
            "QScrollBar:vertical { background: transparent; width: 6px; margin: 2px 0; }"
            "QScrollBar::handle:vertical { background: rgba(255,255,255,0.22); border-radius: 3px; min-height: 24px; }"
            "QScrollBar::handle:vertical:hover { background: rgba(255,255,255,0.38); }"
            "QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical { height: 0; }"
            "QScrollBar::add-page:vertical, QScrollBar::sub-page:vertical { background: none; }"
        ));
        browser_->document()->setDefaultStyleSheet(QStringLiteral(
            "body { color: rgba(255,255,255,0.95); font-size: 13.5px; line-height: 1.55; }"
            "h1 { color: #ffffff; font-size: 15px; font-weight: 700; margin-top: 8px; margin-bottom: 4px; }"
            "h2, h3 { color: #ffffff; font-size: 14px; font-weight: 600; margin-top: 6px; margin-bottom: 4px; }"
            "code { background-color: rgba(255,255,255,0.11); color: #9df0ea; padding: 1px 5px; border-radius: 4px; font-family: monospace; font-size: 12.2px; }"
            "pre { background-color: rgba(0,0,0,0.28); color: #a7f3ee; padding: 8px 10px; border-radius: 8px; font-family: monospace; font-size: 12.2px; }"
            "blockquote { border-left: 3px solid rgba(102,212,207,0.7); padding-left: 10px; color: rgba(255,255,255,0.74); margin-left: 2px; }"
            "li { margin-bottom: 3px; }"
        ));
        root->addWidget(browser_, 1);

        animTimer_.setInterval(16);
        connect(&animTimer_, &QTimer::timeout, this, &MarkdownResultCard::tickAnim);
    }

    void beginCapture() {
        hide();
        captureId_.clear();
    }

    // A dismissed stream still owns its terminal message, but cannot reopen the card.
    bool matchesCapture(const QString &captureId) {
        if (captureId_.isEmpty() && captureId != dismissedCaptureId_) captureId_ = captureId;
        return captureId == captureId_;
    }

    bool showResult(const QString &title, const QString &markdown, bool streaming) {
        if (!captureId_.isEmpty() && captureId_ == dismissedCaptureId_) return false;
        const bool alreadyOpen = isVisible();
        streaming_ = streaming;
        targetBorderBlend_ = streaming ? 0.0f : 1.0f; // 0 = purple, 1 = mint
        rawText_ = markdown;
        const QString heading = title.isEmpty() ? QStringLiteral("声落") : title;
        titleLabel_->setText(streaming ? (heading + QStringLiteral(" · 生成中…")) : heading);
        browser_->document()->setMarkdown(markdown);

        browser_->document()->setTextWidth(kCardWidth - 40);
        const int docH = static_cast<int>(std::ceil(browser_->document()->size().height()));
        const int cardH = std::clamp(docH + 74, 114, 410);
        const int stageH = cardH + kShadowPad * 2;
        syncLayerSize(this, QSize(kCardWidth + kShadowPad * 2, stageH));
        applyBlur();

        if (!alreadyOpen) {
            copyBtn_->setText(QStringLiteral("复制"));
            borderBlend_ = targetBorderBlend_;
            fade_ = 0.0f;
            setWindowOpacity(0.0);
            centerTopX11(this, 6);
            show();
            applyBlur();
        }
        if (!animTimer_.isActive()) animTimer_.start();
        update();
        return true;
    }

    void endStream() {
        dismissedCaptureId_ = captureId_;
        hide();
    }

protected:
    void hideEvent(QHideEvent *event) override {
        dismissedCaptureId_ = captureId_;
        QWidget::hideEvent(event);
    }

    void paintEvent(QPaintEvent *) override {
        QPainter p(this);
        p.setRenderHint(QPainter::Antialiasing, true);
        const QRectF cardRect = rect().adjusted(kShadowPad, kShadowPad, -kShadowPad, -kShadowPad);
        const QColor borderCol = palette::withAlpha(
            palette::blend(palette::purple(), palette::mint(), borderBlend_), 0.62f
        );
        drawSoftShadow(p, cardRect, 18.0, 7, 16.0, 5.0, 0.48f);
        drawGlassSurface(
            p, cardRect, 18.0,
            palette::withAlpha(palette::mint(), 0.06f),
            borderCol, 1.25, hasKWinBlurSupport()
        );
        // Header sparkle icon aligned with titleLabel_
        drawSparkleIcon(p, QPointF(cardRect.left() + 22.0, cardRect.top() + 22.0), 6.2,
                        streaming_ ? palette::purple() : palette::mint());
    }

    void keyPressEvent(QKeyEvent *ev) override {
        if (ev->key() == Qt::Key_Escape) {
            hide();
            ev->accept();
            return;
        }
        QWidget::keyPressEvent(ev);
    }

private:
    void applyBlur() {
        if (!hasKWinBlurSupport() || !windowHandle()) return;
        const QRectF cardRect = rect().adjusted(kShadowPad, kShadowPad, -kShadowPad, -kShadowPad);
        setKWinBlurRegion(windowHandle(), roundedRectRegion(cardRect, 18.0), true);
    }

    void tickAnim() {
        bool active = false;
        if (fade_ < 1.0f) {
            fade_ = std::min(1.0f, fade_ + 0.095f);
            setWindowOpacity(fade_);
            active = true;
        }
        if (std::abs(targetBorderBlend_ - borderBlend_) > 0.01f) {
            borderBlend_ += (targetBorderBlend_ - borderBlend_) * 0.16f;
            update();
            active = true;
        } else {
            borderBlend_ = targetBorderBlend_;
        }
        if (!active) animTimer_.stop();
    }

    QLabel *titleLabel_ = nullptr;
    QPushButton *copyBtn_ = nullptr;
    QTextBrowser *browser_ = nullptr;
    QTimer animTimer_;
    QString rawText_;
    QString captureId_;
    QString dismissedCaptureId_;
    bool streaming_ = false;
    float fade_ = 1.0f;
    float borderBlend_ = 1.0f;
    float targetBorderBlend_ = 1.0f;
};

// Custom delegate for QuickHistoryPicker rows (1:1 parity with macOS VoiceHistoryPanel.swift).
class HistoryRowDelegate : public QStyledItemDelegate {
public:
    using QStyledItemDelegate::QStyledItemDelegate;

    QSize sizeHint(const QStyleOptionViewItem &, const QModelIndex &index) const override {
        const bool isEmpty = index.data(Qt::UserRole + 3).toBool();
        return QSize(360, isEmpty ? 48 : 48);
    }

    void paint(QPainter *p, const QStyleOptionViewItem &opt, const QModelIndex &index) const override {
        p->save();
        p->setRenderHint(QPainter::Antialiasing, true);
        p->setRenderHint(QPainter::TextAntialiasing, true);

        const QRectF r = QRectF(opt.rect).adjusted(2, 2, -2, -2);
        const bool isEmpty = index.data(Qt::UserRole + 3).toBool();
        if (isEmpty) {
            QFont f = opt.font;
            f.setPixelSize(12.5);
            p->setFont(f);
            p->setPen(QColor(255, 255, 255, 150));
            p->drawText(r, Qt::AlignCenter, index.data(Qt::DisplayRole).toString());
            p->restore();
            return;
        }

        const bool selected = opt.state.testFlag(QStyle::State_Selected);
        const bool hovered = opt.state.testFlag(QStyle::State_MouseOver);
        if (selected || hovered) {
            QPainterPath bg;
            bg.addRoundedRect(r, 9.0, 9.0);
            p->fillPath(bg, selected ? palette::withAlpha(palette::mint(), 0.17f) : QColor(255, 255, 255, 18));
            if (selected) {
                p->setPen(QPen(palette::withAlpha(palette::mint(), 0.36f), 1.0));
                p->drawPath(bg);
            }
        }

        // Rounded number pill badge [1..9]
        const int num = index.row() + 1;
        const QRectF badge(r.left() + 8.0, r.top() + (r.height() - 20.0) / 2.0, 20.0, 20.0);
        QPainterPath bp;
        bp.addRoundedRect(badge, 6.0, 6.0);
        p->setPen(Qt::NoPen);
        p->fillPath(bp, selected ? palette::withAlpha(palette::mint(), 0.88f) : QColor(255, 255, 255, 24));
        QFont nf = opt.font;
        nf.setPixelSize(11);
        nf.setWeight(QFont::DemiBold);
        p->setFont(nf);
        p->setPen(selected ? QColor(12, 16, 20) : QColor(255, 255, 255, 185));
        p->drawText(badge, Qt::AlignCenter, QString::number(num));

        // Main preview text + muted metadata line
        const QString preview = index.data(Qt::DisplayRole).toString();
        const QString meta = index.data(Qt::UserRole + 1).toString();
        const qreal textLeft = r.left() + 36.0;
        const qreal textW = std::max(40.0, r.right() - textLeft - 10.0);

        QFont tf = opt.font;
        tf.setPixelSize(13);
        tf.setWeight(selected ? QFont::Medium : QFont::Normal);
        p->setFont(tf);
        p->setPen(QColor(255, 255, 255, selected ? 250 : 230));
        if (meta.isEmpty()) {
            const QRectF tr(textLeft, r.top(), textW, r.height());
            p->drawText(tr, Qt::AlignVCenter | Qt::AlignLeft,
                        p->fontMetrics().elidedText(preview, Qt::ElideRight, static_cast<int>(textW)));
        } else {
            const QRectF tr(textLeft, r.top() + 5.0, textW, 20.0);
            p->drawText(tr, Qt::AlignVCenter | Qt::AlignLeft,
                        p->fontMetrics().elidedText(preview, Qt::ElideRight, static_cast<int>(textW)));
            QFont mf = opt.font;
            mf.setPixelSize(11);
            p->setFont(mf);
            p->setPen(QColor(255, 255, 255, 125));
            const QRectF mr(textLeft, r.top() + 25.0, textW, 16.0);
            p->drawText(mr, Qt::AlignVCenter | Qt::AlignLeft,
                        p->fontMetrics().elidedText(meta, Qt::ElideRight, static_cast<int>(textW)));
        }
        p->restore();
    }
};

// 3. Quick History Picker (1:1 parity with macOS VoiceHistoryPanel.swift).
class QuickHistoryPicker : public QWidget {
public:
    static constexpr int kCardWidth = 404;
    static constexpr int kShadowPad = 14;

    std::function<void(QString)> onPick;

    explicit QuickHistoryPicker(QWidget *parent = nullptr) : QWidget(parent) {
        configureOverlayWindow(this, 56, true);
        setFixedWidth(kCardWidth + kShadowPad * 2);

        auto *root = new QVBoxLayout(this);
        root->setContentsMargins(kShadowPad + 10, kShadowPad + 10, kShadowPad + 10, kShadowPad + 10);
        root->setSpacing(6);

        auto *header = new QHBoxLayout();
        header->setContentsMargins(6, 0, 6, 4);
        auto *title = new QLabel(QStringLiteral("声落 · 历史快贴"), this);
        title->setStyleSheet(QStringLiteral("color: rgba(255,255,255,0.95); font-size: 12.5px; font-weight: 600; background: transparent;"));
        auto *hint = new QLabel(QStringLiteral("1–9 / ↵ 粘贴 · Esc"), this);
        hint->setStyleSheet(QStringLiteral("color: rgba(255,255,255,0.52); font-size: 11px; background: transparent;"));
        header->addWidget(title, 1);
        header->addWidget(hint);
        root->addLayout(header);

        auto *divider = new QWidget(this);
        divider->setFixedHeight(1);
        divider->setStyleSheet(QStringLiteral("background: rgba(255,255,255,0.09);"));
        root->addWidget(divider);

        list_ = new QListWidget(this);
        list_->setFrameShape(QFrame::NoFrame);
        list_->setMouseTracking(true);
        list_->setHorizontalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
        list_->setItemDelegate(new HistoryRowDelegate(list_));
        list_->setStyleSheet(QStringLiteral(
            "QListWidget { background: transparent; outline: none; border: none; }"
            "QScrollBar:vertical { background: transparent; width: 5px; }"
            "QScrollBar::handle:vertical { background: rgba(255,255,255,0.20); border-radius: 2px; }"
            "QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical { height: 0; }"
        ));
        connect(list_, &QListWidget::itemActivated, this, [this](QListWidgetItem *item) {
            if (!item || item->data(Qt::UserRole + 3).toBool()) return;
            const QString text = item->data(Qt::UserRole).toString();
            hide();
            if (!text.isEmpty() && onPick) onPick(text);
        });
        connect(list_, &QListWidget::itemClicked, this, [this](QListWidgetItem *item) {
            if (!item || item->data(Qt::UserRole + 3).toBool()) return;
            const QString text = item->data(Qt::UserRole).toString();
            hide();
            if (!text.isEmpty() && onPick) onPick(text);
        });
        root->addWidget(list_);

        fadeTimer_.setInterval(16);
        connect(&fadeTimer_, &QTimer::timeout, this, [this]() {
            fade_ = std::min(1.0f, fade_ + 0.13f);
            setWindowOpacity(fade_);
            if (fade_ >= 1.0f) fadeTimer_.stop();
        });
    }

    void setItems(const QJsonArray &items) {
        items_.clear();
        for (const QJsonValue &v : items) {
            const QJsonObject obj = v.toObject();
            const QString text = obj.value(QStringLiteral("text")).toString().trimmed();
            if (text.isEmpty()) continue;
            Entry e;
            e.text = text;
            e.appName = obj.value(QStringLiteral("appName")).toString().trimmed();
            const qint64 ts = static_cast<qint64>(obj.value(QStringLiteral("createdAt")).toDouble(0));
            if (ts > 0) {
                e.timeLabel = QDateTime::fromMSecsSinceEpoch(ts).toString(QStringLiteral("HH:mm"));
            }
            items_.push_back(std::move(e));
            if (items_.size() >= 9) break;
        }
    }

    void toggleShow() {
        if (isVisible()) {
            hide();
            return;
        }
        list_->clear();
        if (items_.empty()) {
            auto *empty = new QListWidgetItem(QStringLiteral("暂无语音历史记录"));
            empty->setFlags(Qt::NoItemFlags);
            empty->setData(Qt::UserRole + 3, true);
            list_->addItem(empty);
        } else {
            for (const auto &entry : items_) {
                QString preview = entry.text;
                preview.replace(QLatin1Char('\n'), QLatin1Char(' '));
                QString meta = entry.appName;
                if (!entry.timeLabel.isEmpty()) {
                    meta = meta.isEmpty() ? entry.timeLabel : (meta + QStringLiteral(" · ") + entry.timeLabel);
                }
                auto *item = new QListWidgetItem(preview);
                item->setData(Qt::UserRole, entry.text);
                item->setData(Qt::UserRole + 1, meta);
                item->setData(Qt::UserRole + 3, false);
                list_->addItem(item);
            }
            list_->setCurrentRow(0);
        }
        const int rows = static_cast<int>(std::max<size_t>(1, items_.size()));
        const int cardH = std::clamp(rows * 48 + 54, 108, 490);
        syncLayerSize(this, QSize(kCardWidth + kShadowPad * 2, cardH + kShadowPad * 2));
        if (hasKWinBlurSupport() && windowHandle()) {
            const QRectF cardRect = rect().adjusted(kShadowPad, kShadowPad, -kShadowPad, -kShadowPad);
            setKWinBlurRegion(windowHandle(), roundedRectRegion(cardRect, 14.0), true);
        }
        fade_ = 0.0f;
        setWindowOpacity(0.0);
        centerTopX11(this, 56);
        show();
        if (hasKWinBlurSupport() && windowHandle()) {
            const QRectF cardRect = rect().adjusted(kShadowPad, kShadowPad, -kShadowPad, -kShadowPad);
            setKWinBlurRegion(windowHandle(), roundedRectRegion(cardRect, 14.0), true);
        }
        raise();
        activateWindow();
        list_->setFocus();
        fadeTimer_.start();
    }

protected:
    void paintEvent(QPaintEvent *) override {
        QPainter p(this);
        p.setRenderHint(QPainter::Antialiasing, true);
        const QRectF cardRect = rect().adjusted(kShadowPad, kShadowPad, -kShadowPad, -kShadowPad);
        drawSoftShadow(p, cardRect, 14.0, 6, 13.0, 4.0, 0.45f);
        drawGlassSurface(
            p, cardRect, 14.0,
            QColor(0, 0, 0, 0),
            QColor(255, 255, 255, 48),
            1.1, hasKWinBlurSupport()
        );
    }

    void keyPressEvent(QKeyEvent *ev) override {
        if (ev->key() == Qt::Key_Escape) {
            hide();
            ev->accept();
            return;
        }
        if (ev->key() >= Qt::Key_1 && ev->key() <= Qt::Key_9) {
            const size_t idx = static_cast<size_t>(ev->key() - Qt::Key_1);
            if (idx < items_.size()) {
                const QString text = items_[idx].text;
                hide();
                if (onPick) onPick(text);
                ev->accept();
                return;
            }
        }
        QWidget::keyPressEvent(ev);
    }

private:
    struct Entry {
        QString text;
        QString appName;
        QString timeLabel;
    };
    QListWidget *list_ = nullptr;
    QTimer fadeTimer_;
    float fade_ = 1.0f;
    std::vector<Entry> items_;
};

// 4. Compact Top-Center Approval Card (unified frosted glass + amber accent).
class ApprovalCard : public QWidget {
public:
    static constexpr int kCardWidth = 420;
    static constexpr int kShadowPad = 14;

    std::function<void(QString, QString)> onAction;

    explicit ApprovalCard(QWidget *parent = nullptr) : QWidget(parent) {
        configureOverlayWindow(this, 60, true);
        setFixedWidth(kCardWidth + kShadowPad * 2);
        layout_ = new QVBoxLayout(this);
        layout_->setContentsMargins(kShadowPad + 16, kShadowPad + 14, kShadowPad + 16, kShadowPad + 14);
        layout_->setSpacing(10);

        title_ = new QLabel(this);
        title_->hide();
        title_->setTextFormat(Qt::PlainText);
        title_->setWordWrap(true);
        title_->setStyleSheet(QStringLiteral(
            "color: rgba(255,255,255,0.95); font-size: 13px; font-weight: 600; background: transparent;"
        ));
        layout_->addWidget(title_);
        feedback_ = new QLabel(this);
        feedback_->setTextFormat(Qt::PlainText);
        feedback_->setWordWrap(true);
        feedback_->setStyleSheet(QStringLiteral("color: #b7f5f0; font-size: 12px; background: transparent;"));
        feedback_->hide();
        layout_->addWidget(feedback_);
        feedbackTimer_.setSingleShot(true);
        connect(&feedbackTimer_, &QTimer::timeout, this, [this]() {
            feedback_->hide();
            if (requestId_.isEmpty()) hide();
            else resizeCard();
        });

        btnRow_ = new QHBoxLayout();
        btnRow_->setSpacing(8);
        layout_->addLayout(btnRow_);

        fadeTimer_.setInterval(16);
        connect(&fadeTimer_, &QTimer::timeout, this, [this]() {
            fade_ = std::min(1.0f, fade_ + 0.13f);
            setWindowOpacity(fade_);
            if (fade_ >= 1.0f) fadeTimer_.stop();
        });
    }

    void setApproval(const QJsonValue &val) {
        feedbackTimer_.stop();
        feedback_->hide();
        while (QLayoutItem *child = btnRow_->takeAt(0)) {
            delete child->widget();
            delete child;
        }
        const QJsonObject obj = val.toObject();
        requestId_ = obj.value(QStringLiteral("id")).toString();
        title_->setVisible(!requestId_.isEmpty());
        if (requestId_.isEmpty()) {
            hide();
            return;
        }
        const QString title = obj.value(QStringLiteral("title")).toString(QStringLiteral("等待授权"));
        const QString detail = obj.value(QStringLiteral("detail")).toString();
        title_->setText(detail.isEmpty() ? title : title + QLatin1Char('\n') + detail);

        const QJsonArray opts = obj.value(QStringLiteral("options")).toArray();
        for (const QJsonValue &ov : opts) {
            const QJsonObject o = ov.toObject();
            const QString id = o.value(QStringLiteral("id")).toString();
            const QString label = o.value(QStringLiteral("label")).toString(id);
            const bool primary = o.value(QStringLiteral("role")).toString() == QStringLiteral("allow");
            auto *btn = new QPushButton(label, this);
            btn->setCursor(Qt::PointingHandCursor);
            btn->setStyleSheet(primary
                ? QStringLiteral(
                    "QPushButton { background: rgba(102,212,207,0.88); color: #08201e; border: none;"
                    " border-radius: 9px; padding: 6px 14px; font-size: 12.5px; font-weight: 600; }"
                    "QPushButton:hover { background: rgba(102,212,207,1.0); }")
                : QStringLiteral(
                    "QPushButton { background: rgba(255,255,255,0.10); color: rgba(255,255,255,0.9);"
                    " border: 1px solid rgba(255,255,255,0.14); border-radius: 9px; padding: 6px 14px; font-size: 12.5px; }"
                    "QPushButton:hover { background: rgba(255,255,255,0.18); }"));
            connect(btn, &QPushButton::clicked, this, [this, id]() {
                for (int i = 0; i < btnRow_->count(); ++i) btnRow_->itemAt(i)->widget()->setEnabled(false);
                if (onAction) onAction(requestId_, id);
            });
            btnRow_->addWidget(btn);
        }
        present();
    }

    void setFeedback(const QString &requestId, const QString &message) {
        if (requestId != requestId_ || message.isEmpty()) return;
        feedback_->setText(message);
        feedback_->show();
        present();
        feedbackTimer_.start(3000);
    }

    QString activeRequestId() const { return requestId_; }

protected:
    void paintEvent(QPaintEvent *) override {
        QPainter p(this);
        p.setRenderHint(QPainter::Antialiasing, true);
        const QRectF cardRect = rect().adjusted(kShadowPad, kShadowPad, -kShadowPad, -kShadowPad);
        drawSoftShadow(p, cardRect, 15.0, 6, 13.0, 4.0, 0.45f);
        drawGlassSurface(
            p, cardRect, 15.0,
            palette::withAlpha(palette::orange(), 0.08f),
            palette::withAlpha(palette::orange(), 0.62f),
            1.25, hasKWinBlurSupport()
        );
    }

private:
    void resizeCard() {
        const int w = kCardWidth + kShadowPad * 2;
        syncLayerSize(this, QSize(w, layout_->totalHeightForWidth(w)));
        if (hasKWinBlurSupport() && windowHandle()) {
            const QRectF cardRect = rect().adjusted(kShadowPad, kShadowPad, -kShadowPad, -kShadowPad);
            setKWinBlurRegion(windowHandle(), roundedRectRegion(cardRect, 15.0), true);
        }
    }

    void present() {
        resizeCard();
        if (isVisible()) return;
        fade_ = 0.0f;
        setWindowOpacity(0.0);
        centerTopX11(this, 60);
        show();
        resizeCard();
        fadeTimer_.start();
    }

    QVBoxLayout *layout_ = nullptr;
    QLabel *title_ = nullptr;
    QLabel *feedback_ = nullptr;
    QTimer feedbackTimer_;
    QHBoxLayout *btnRow_ = nullptr;
    QTimer fadeTimer_;
    float fade_ = 1.0f;
    QString requestId_;
};

} // namespace saylo
