#pragma once

#include <LayerShellQt/Window>
#include <QApplication>
#include <QFont>
#include <QFontMetrics>
#include <QGuiApplication>
#include <QHBoxLayout>
#include <QJsonArray>
#include <QJsonObject>
#include <QKeyEvent>
#include <QLabel>
#include <QListWidget>
#include <QMouseEvent>
#include <QPainter>
#include <QPainterPath>
#include <QPushButton>
#include <QScreen>
#include <QTextBrowser>
#include <QTimer>
#include <QVBoxLayout>
#include <QWidget>
#include <algorithm>
#include <cmath>
#include <functional>
#include <vector>

namespace saylo {

inline bool isWaylandPlatform() {
    return QGuiApplication::platformName().startsWith(QStringLiteral("wayland"));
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
// Uses a fixed transparent stage so the capsule expands smoothly at 60fps on Wayland
// without triggering compositor resize flicker or truncation.
class DynamicIslandPill : public QWidget {
public:
    static constexpr int kStageWidth = 840;
    static constexpr int kStageHeight = 48;

    std::function<void()> onCancelClicked;

    explicit DynamicIslandPill(QWidget *parent = nullptr) : QWidget(parent) {
        configureOverlayWindow(this, 14, false);
        syncLayerSize(this, QSize(kStageWidth, kStageHeight));
        animTimer_.setInterval(16);
        connect(&animTimer_, &QTimer::timeout, this, &DynamicIslandPill::tickAnimation);
        hideTimer_.setSingleShot(true);
        connect(&hideTimer_, &QTimer::timeout, this, [this]() {
            if (state_ == QStringLiteral("pasted") || state_ == QStringLiteral("copied")
                || state_ == QStringLiteral("error") || state_ == QStringLiteral("idle")) {
                hideIsland();
            }
        });
    }

    void setAudioLevel(float lvl) {
        targetLevel_ = std::clamp(lvl, 0.0f, 1.0f);
    }

    void setDirective(const QString &text) {
        directiveText_ = text.trimmed();
        recomputeTargetWidth();
        update();
    }

    void setPartialText(const QString &text) {
        partialText_ = text.trimmed();
        recomputeTargetWidth();
        update();
    }

    void setState(const QString &state, const QString &message = {}) {
        state_ = state;
        if (!message.isEmpty()) statusMessage_ = message;
        hideTimer_.stop();

        if (state == QStringLiteral("idle")) {
            directiveText_.clear();
            partialText_.clear();
            statusMessage_.clear();
            hideIsland();
            return;
        }
        if (state == QStringLiteral("preparing") || state == QStringLiteral("listening")
            || state == QStringLiteral("dictating")) {
            statusMessage_.clear();
            if (state == QStringLiteral("preparing")) partialText_.clear();
        }
        recomputeTargetWidth();
        if (!isVisible()) {
            currentWidth_ = targetWidth_;
            updateInputRegion();
            centerTopX11(this, 14);
            show();
        }
        if (!animTimer_.isActive()) animTimer_.start();
        if (state == QStringLiteral("pasted")) {
            hideTimer_.start(1200);
        } else if (state == QStringLiteral("copied")) {
            hideTimer_.start(2400);
        } else if (state == QStringLiteral("error")) {
            hideTimer_.start(2800);
        }
        update();
    }

    void hideIsland() {
        animTimer_.stop();
        hideTimer_.stop();
        hide();
    }

protected:
    void paintEvent(QPaintEvent *) override {
        QPainter p(this);
        p.setRenderHint(QPainter::Antialiasing, true);

        const int pillH = 38;
        const int y = (height() - pillH) / 2;
        const int totalW = std::clamp(static_cast<int>(std::round(currentWidth_)), 160, kStageWidth - 8);
        const int startX = (width() - totalW) / 2;

        // Detached Left Directive Mini-Pill (8px gap)
        int mainX = startX;
        int mainW = totalW;
        if (!directiveText_.isEmpty()) {
            const int dirW = computeDirectiveWidth();
            const QRectF dirRect(startX, y, dirW, pillH);
            QPainterPath dirPath;
            dirPath.addRoundedRect(dirRect, pillH / 2.0, pillH / 2.0);
            p.fillPath(dirPath, QColor(24, 18, 36, 234));
            p.setPen(QPen(QColor(196, 152, 255, 180), 1.3));
            p.drawPath(dirPath);

            QFont f = font();
            f.setPixelSize(12);
            f.setWeight(QFont::DemiBold);
            p.setFont(f);
            p.setPen(QColor(238, 218, 255));
            const QString label = QStringLiteral("✦ ") + directiveText_;
            p.drawText(dirRect.adjusted(12, 0, -10, 0), Qt::AlignVCenter | Qt::AlignLeft,
                       p.fontMetrics().elidedText(label, Qt::ElideRight, dirW - 22));
            mainX = startX + dirW + 8;
            mainW = std::max(140, totalW - dirW - 8);
        }

        const QRectF mainRect(mainX, y, mainW, pillH);
        QPainterPath mainPath;
        mainPath.addRoundedRect(mainRect, pillH / 2.0, pillH / 2.0);
        p.fillPath(mainPath, QColor(14, 16, 22, 238));
        p.setPen(QPen(accentColor(), 1.4));
        p.drawPath(mainPath);

        // Left indicator: animated 5-bar waveform while capturing speech, pulsing dot otherwise.
        const int iconX = mainX + 14;
        const int centerY = y + pillH / 2;
        const bool isCapturing = (state_ == QStringLiteral("listening")
                               || state_ == QStringLiteral("dictating")
                               || state_ == QStringLiteral("directive"));
        if (isCapturing) {
            p.setPen(Qt::NoPen);
            p.setBrush(accentColor());
            static constexpr float barWeights[5] = {0.62f, 0.88f, 1.00f, 0.84f, 0.58f};
            for (int i = 0; i < 5; ++i) {
                const float wave = 0.30f + 0.70f * std::abs(std::sin(phase_ * 2.4f + i * 0.85f));
                const float amp = std::max(0.24f, smoothedLevel_) * wave * barWeights[i];
                const int barH = std::max(4, static_cast<int>(4 + amp * 18));
                p.drawRoundedRect(QRectF(iconX + i * 5, centerY - barH / 2.0, 3.0, barH), 1.5, 1.5);
            }
        } else {
            const float pulse = 0.65f + 0.35f * std::sin(phase_ * 3.0f);
            QColor dot = accentColor();
            dot.setAlphaF(pulse);
            p.setPen(Qt::NoPen);
            p.setBrush(dot);
            p.drawEllipse(QPointF(iconX + 10, centerY), 5.0, 5.0);
        }

        // Caption text
        QFont f = font();
        f.setPixelSize(13);
        f.setWeight(QFont::Medium);
        p.setFont(f);
        p.setPen(QColor(242, 246, 255));
        const QString text = displayText();
        const bool showCancel = (state_ == QStringLiteral("listening") || state_ == QStringLiteral("dictating")
                              || state_ == QStringLiteral("preparing") || state_ == QStringLiteral("directive")
                              || state_ == QStringLiteral("polishing") || state_ == QStringLiteral("transcribing"));
        const int rightPad = showCancel ? 36 : 16;
        const QRectF textRect(iconX + 30, y, std::max(40, mainW - 44 - rightPad), pillH);
        p.drawText(textRect, Qt::AlignVCenter | Qt::AlignLeft,
                   p.fontMetrics().elidedText(text, Qt::ElideLeft, static_cast<int>(textRect.width())));

        // Clickable × cancel button
        if (showCancel) {
            cancelRect_ = QRect(mainX + mainW - 30, y + (pillH - 22) / 2, 22, 22);
            p.setPen(Qt::NoPen);
            p.setBrush(QColor(255, 255, 255, 26));
            p.drawEllipse(cancelRect_);
            p.setPen(QPen(QColor(220, 226, 240), 1.6, Qt::SolidLine, Qt::RoundCap));
            const int cx = cancelRect_.center().x(), cy = cancelRect_.center().y();
            p.drawLine(cx - 4, cy - 4, cx + 4, cy + 4);
            p.drawLine(cx + 4, cy - 4, cx - 4, cy + 4);
        } else {
            cancelRect_ = QRect();
        }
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
    QColor accentColor() const {
        if (state_ == QStringLiteral("listening") || state_ == QStringLiteral("dictating"))
            return QColor(94, 234, 212);                                             // mint/teal
        if (state_ == QStringLiteral("directive")) return QColor(196, 152, 255);     // violet
        if (state_ == QStringLiteral("preparing")) return QColor(250, 204, 21);      // amber
        if (state_ == QStringLiteral("polishing") || state_ == QStringLiteral("transcribing"))
            return QColor(129, 140, 248);                                            // indigo
        if (state_ == QStringLiteral("pasted")) return QColor(74, 222, 128);         // green
        if (state_ == QStringLiteral("copied")) return QColor(56, 189, 248);         // cyan
        if (state_ == QStringLiteral("error")) return QColor(248, 113, 113);         // red
        return QColor(148, 163, 184);
    }

    QString displayText() const {
        if (!partialText_.isEmpty() && (state_ == QStringLiteral("listening") || state_ == QStringLiteral("dictating")
            || state_ == QStringLiteral("polishing") || state_ == QStringLiteral("transcribing"))) {
            return partialText_;
        }
        if (state_ == QStringLiteral("preparing")) return QStringLiteral("准备麦克风…");
        if (state_ == QStringLiteral("listening") || state_ == QStringLiteral("dictating"))
            return QStringLiteral("聆听中…");
        if (state_ == QStringLiteral("directive")) return QStringLiteral("请说出润色或翻译指令…");
        if (state_ == QStringLiteral("transcribing")) return QStringLiteral("转写中…");
        if (state_ == QStringLiteral("polishing")) return QStringLiteral("智能润色中…");
        if (state_ == QStringLiteral("pasted")) return QStringLiteral("已上屏");
        if (state_ == QStringLiteral("copied")) return QStringLiteral("已复制 · Ctrl+V");
        if (state_ == QStringLiteral("error")) return statusMessage_.isEmpty() ? QStringLiteral("识别失败") : statusMessage_;
        return QStringLiteral("声落");
    }

    int computeDirectiveWidth() const {
        if (directiveText_.isEmpty()) return 0;
        QFont f = font();
        f.setPixelSize(12);
        f.setWeight(QFont::DemiBold);
        const int tw = QFontMetrics(f).horizontalAdvance(QStringLiteral("✦ ") + directiveText_);
        return std::clamp(tw + 28, 72, 200);
    }

    void recomputeTargetWidth() {
        QFont f = font();
        f.setPixelSize(13);
        f.setWeight(QFont::Medium);
        const int tw = QFontMetrics(f).horizontalAdvance(displayText());
        const int mainW = std::clamp(tw + 104, 184, 620);
        const int dirW = computeDirectiveWidth();
        targetWidth_ = static_cast<float>(std::min(kStageWidth - 8, mainW + (dirW > 0 ? dirW + 8 : 0)));
    }

    void updateInputRegion() {
        if (!windowHandle()) return;
        const int totalW = std::clamp(static_cast<int>(std::round(currentWidth_)), 160, kStageWidth - 8);
        const int startX = (width() - totalW) / 2;
        windowHandle()->setMask(QRegion(QRect(startX - 2, 0, totalW + 4, height())));
    }

    void tickAnimation() {
        phase_ += 0.12f;
        smoothedLevel_ += (targetLevel_ - smoothedLevel_) * 0.25f;
        const float diff = targetWidth_ - currentWidth_;
        if (std::abs(diff) > 0.6f) {
            currentWidth_ += diff * 0.22f;
            updateInputRegion();
        }
        update();
    }

    QString state_ = QStringLiteral("idle");
    QString partialText_;
    QString directiveText_;
    QString statusMessage_;
    QRect cancelRect_;
    QTimer animTimer_;
    QTimer hideTimer_;
    float phase_ = 0.0f;
    float targetLevel_ = 0.0f;
    float smoothedLevel_ = 0.0f;
    float currentWidth_ = 220.0f;
    float targetWidth_ = 220.0f;
};

// 2. Streaming Dynamic Island Markdown Result Card (for Read-Only Selection actions).
class MarkdownResultCard : public QWidget {
public:
    std::function<void(QString)> onCopy;

    explicit MarkdownResultCard(QWidget *parent = nullptr) : QWidget(parent) {
        configureOverlayWindow(this, 18, true);
        setFixedWidth(560);

        auto *root = new QVBoxLayout(this);
        root->setContentsMargins(16, 14, 16, 14);
        root->setSpacing(10);

        auto *header = new QHBoxLayout();
        titleLabel_ = new QLabel(this);
        titleLabel_->setStyleSheet(QStringLiteral("color: #e2e8f0; font-size: 13px; font-weight: 600; background: transparent;"));

        copyBtn_ = new QPushButton(QStringLiteral("复制"), this);
        copyBtn_->setCursor(Qt::PointingHandCursor);
        copyBtn_->setStyleSheet(QStringLiteral(
            "QPushButton { background: rgba(94,234,212,0.18); color: #5eead4; border: 1px solid rgba(94,234,212,0.45);"
            " border-radius: 10px; padding: 3px 12px; font-size: 12px; font-weight: 600; }"
            "QPushButton:hover { background: rgba(94,234,212,0.3); }"
        ));
        connect(copyBtn_, &QPushButton::clicked, this, [this]() {
            if (onCopy) onCopy(rawText_);
            copyBtn_->setText(QStringLiteral("已复制"));
            QTimer::singleShot(1200, this, [this]() { copyBtn_->setText(QStringLiteral("复制")); });
        });

        auto *closeBtn = new QPushButton(QStringLiteral("×"), this);
        closeBtn->setFixedSize(24, 24);
        closeBtn->setCursor(Qt::PointingHandCursor);
        closeBtn->setStyleSheet(QStringLiteral(
            "QPushButton { background: rgba(255,255,255,0.08); color: #cbd5e1; border: none; border-radius: 12px; font-size: 15px; }"
            "QPushButton:hover { background: rgba(255,255,255,0.18); }"
        ));
        connect(closeBtn, &QPushButton::clicked, this, &QWidget::hide);

        header->addWidget(titleLabel_, 1);
        header->addWidget(copyBtn_);
        header->addWidget(closeBtn);
        root->addLayout(header);

        browser_ = new QTextBrowser(this);
        browser_->setOpenExternalLinks(true);
        browser_->setFrameShape(QFrame::NoFrame);
        browser_->setStyleSheet(QStringLiteral(
            "QTextBrowser { background: transparent; color: #f1f5f9; font-size: 14px; line-height: 1.5; selection-background-color: #334155; }"
        ));
        browser_->document()->setDefaultStyleSheet(QStringLiteral(
            "body { color: #f1f5f9; font-size: 14px; }"
            "h1, h2, h3 { color: #99f6e4; margin-top: 8px; margin-bottom: 4px; }"
            "code { background-color: #1e293b; color: #7dd3fc; padding: 1px 4px; border-radius: 4px; font-family: monospace; }"
            "pre { background-color: #0f172a; color: #e2e8f0; padding: 8px; border-radius: 8px; font-family: monospace; }"
            "blockquote { border-left: 3px solid #818cf8; padding-left: 8px; color: #cbd5e1; }"
        ));
        root->addWidget(browser_, 1);
    }

    void showResult(const QString &title, const QString &markdown, bool streaming) {
        streaming_ = streaming;
        rawText_ = markdown;
        const QString heading = title.isEmpty() ? QStringLiteral("✦ 声落") : (QStringLiteral("✦ ") + title);
        titleLabel_->setText(streaming ? (heading + QStringLiteral(" · 生成中…")) : heading);
        browser_->document()->setMarkdown(markdown);

        // Compute ideal card height smoothly (capped at 460px).
        browser_->document()->setTextWidth(width() - 40);
        const int docH = static_cast<int>(browser_->document()->size().height());
        const int targetH = std::clamp(docH + 74, 120, 460);
        syncLayerSize(this, QSize(560, targetH));
        if (!isVisible()) {
            centerTopX11(this, 18);
            show();
        }
        update();
    }

protected:
    void paintEvent(QPaintEvent *) override {
        QPainter p(this);
        p.setRenderHint(QPainter::Antialiasing, true);
        const QRectF r = rect().adjusted(2, 2, -2, -2);
        QPainterPath path;
        path.addRoundedRect(r, 18.0, 18.0);
        p.fillPath(path, QColor(14, 17, 24, 242));
        p.setPen(QPen(streaming_ ? QColor(129, 140, 248, 200) : QColor(94, 234, 212, 195), 1.5));
        p.drawPath(path);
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
    QLabel *titleLabel_ = nullptr;
    QPushButton *copyBtn_ = nullptr;
    QTextBrowser *browser_ = nullptr;
    QString rawText_;
    bool streaming_ = false;
};

// 3. Quick History Picker (Double-tap F5).
class QuickHistoryPicker : public QWidget {
public:
    std::function<void(QString)> onPick;

    explicit QuickHistoryPicker(QWidget *parent = nullptr) : QWidget(parent) {
        configureOverlayWindow(this, 64, true);
        setFixedWidth(440);

        auto *root = new QVBoxLayout(this);
        root->setContentsMargins(14, 12, 14, 12);
        root->setSpacing(8);

        auto *header = new QLabel(QStringLiteral("声落 · 历史快贴  (按 1-9 或 Enter 粘贴 · Esc 关闭)"), this);
        header->setStyleSheet(QStringLiteral("color: #94a3b8; font-size: 12px; font-weight: 600; background: transparent;"));
        root->addWidget(header);

        list_ = new QListWidget(this);
        list_->setFrameShape(QFrame::NoFrame);
        list_->setStyleSheet(QStringLiteral(
            "QListWidget { background: transparent; color: #f1f5f9; font-size: 13px; outline: none; }"
            "QListWidget::item { padding: 7px 10px; border-radius: 8px; }"
            "QListWidget::item:selected { background: rgba(94,234,212,0.18); color: #ffffff; }"
            "QListWidget::item:hover { background: rgba(255,255,255,0.08); }"
        ));
        connect(list_, &QListWidget::itemActivated, this, [this](QListWidgetItem *item) {
            if (!item) return;
            const QString text = item->data(Qt::UserRole).toString();
            hide();
            if (!text.isEmpty() && onPick) onPick(text);
        });
        connect(list_, &QListWidget::itemClicked, this, [this](QListWidgetItem *item) {
            if (!item) return;
            const QString text = item->data(Qt::UserRole).toString();
            hide();
            if (!text.isEmpty() && onPick) onPick(text);
        });
        root->addWidget(list_);
    }

    void setItems(const QJsonArray &items) {
        items_.clear();
        for (const QJsonValue &v : items) {
            const QJsonObject obj = v.toObject();
            const QString text = obj.value(QStringLiteral("text")).toString().trimmed();
            if (!text.isEmpty()) items_.push_back(text);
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
            list_->addItem(empty);
        } else {
            for (size_t i = 0; i < items_.size(); ++i) {
                QString preview = items_[i];
                preview.replace(QLatin1Char('\n'), QLatin1Char(' '));
                if (preview.size() > 64) preview = preview.left(64) + QStringLiteral("…");
                auto *item = new QListWidgetItem(QStringLiteral("[%1]  %2").arg(i + 1).arg(preview));
                item->setData(Qt::UserRole, items_[i]);
                list_->addItem(item);
            }
            list_->setCurrentRow(0);
        }
        const int h = std::clamp(static_cast<int>(std::max<size_t>(1, items_.size())) * 36 + 56, 100, 380);
        syncLayerSize(this, QSize(440, h));
        centerTopX11(this, 64);
        show();
        raise();
        activateWindow();
        list_->setFocus();
    }

protected:
    void paintEvent(QPaintEvent *) override {
        QPainter p(this);
        p.setRenderHint(QPainter::Antialiasing, true);
        const QRectF r = rect().adjusted(2, 2, -2, -2);
        QPainterPath path;
        path.addRoundedRect(r, 16.0, 16.0);
        p.fillPath(path, QColor(15, 18, 26, 244));
        p.setPen(QPen(QColor(148, 163, 184, 110), 1.2));
        p.drawPath(path);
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
                const QString text = items_[idx];
                hide();
                if (onPick) onPick(text);
                ev->accept();
                return;
            }
        }
        QWidget::keyPressEvent(ev);
    }

private:
    QListWidget *list_ = nullptr;
    std::vector<QString> items_;
};

// 4. Compact Top-Center Approval Card.
class ApprovalCard : public QWidget {
public:
    std::function<void(QString, QString)> onAction;

    explicit ApprovalCard(QWidget *parent = nullptr) : QWidget(parent) {
        configureOverlayWindow(this, 66, true);
        setFixedWidth(440);
        layout_ = new QVBoxLayout(this);
        layout_->setContentsMargins(16, 12, 16, 12);
        layout_->setSpacing(8);

        title_ = new QLabel(this);
        title_->setWordWrap(true);
        title_->setStyleSheet(QStringLiteral("color: #f8fafc; font-size: 13px; font-weight: 600; background: transparent;"));
        layout_->addWidget(title_);

        btnRow_ = new QHBoxLayout();
        layout_->addLayout(btnRow_);
    }

    void setApproval(const QJsonValue &val) {
        if (!val.isObject()) {
            requestId_.clear();
            hide();
            return;
        }
        const QJsonObject obj = val.toObject();
        requestId_ = obj.value(QStringLiteral("requestId")).toString();
        if (requestId_.isEmpty()) {
            hide();
            return;
        }
        const QString t = obj.value(QStringLiteral("title")).toString(QStringLiteral("等待授权"));
        const QString s = obj.value(QStringLiteral("summary")).toString();
        title_->setText(s.isEmpty() ? t : (t + QStringLiteral("\n") + s));

        while (QLayoutItem *child = btnRow_->takeAt(0)) {
            if (child->widget()) child->widget()->deleteLater();
            delete child;
        }
        const QJsonArray opts = obj.value(QStringLiteral("options")).toArray();
        for (const QJsonValue &ov : opts) {
            const QJsonObject o = ov.toObject();
            const QString id = o.value(QStringLiteral("id")).toString();
            const QString label = o.value(QStringLiteral("label")).toString(id);
            const bool primary = o.value(QStringLiteral("primary")).toBool();
            auto *btn = new QPushButton(label, this);
            btn->setCursor(Qt::PointingHandCursor);
            btn->setStyleSheet(primary
                ? QStringLiteral("QPushButton { background: #14b8a6; color: #042f2e; border: none; border-radius: 8px; padding: 5px 12px; font-weight: 600; }")
                : QStringLiteral("QPushButton { background: rgba(255,255,255,0.1); color: #e2e8f0; border: none; border-radius: 8px; padding: 5px 12px; }"));
            connect(btn, &QPushButton::clicked, this, [this, id]() {
                const QString req = requestId_;
                hide();
                if (onAction) onAction(req, id);
            });
            btnRow_->addWidget(btn);
        }
        adjustSize();
        centerTopX11(this, 66);
        show();
    }

    QString activeRequestId() const { return requestId_; }

protected:
    void paintEvent(QPaintEvent *) override {
        QPainter p(this);
        p.setRenderHint(QPainter::Antialiasing, true);
        const QRectF r = rect().adjusted(2, 2, -2, -2);
        QPainterPath path;
        path.addRoundedRect(r, 14.0, 14.0);
        p.fillPath(path, QColor(18, 22, 32, 244));
        p.setPen(QPen(QColor(250, 204, 21, 180), 1.4));
        p.drawPath(path);
    }

private:
    QVBoxLayout *layout_ = nullptr;
    QLabel *title_ = nullptr;
    QHBoxLayout *btnRow_ = nullptr;
    QString requestId_;
};

} // namespace saylo
