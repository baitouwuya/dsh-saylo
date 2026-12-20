#pragma once

#include "VoiceWinJson.h"

#include <objidl.h>
#include <gdiplus.h>
#include <algorithm>
#include <cmath>
#include <functional>
#include <string>
#include <vector>

namespace saylo {

inline void addRoundedRectPath(Gdiplus::GraphicsPath &path, float x, float y, float w, float h, float r) {
    const float d = std::min(r * 2.0f, std::min(w, h));
    path.AddArc(x, y, d, d, 180.0f, 90.0f);
    path.AddArc(x + w - d, y, d, d, 270.0f, 90.0f);
    path.AddArc(x + w - d, y + h - d, d, d, 0.0f, 90.0f);
    path.AddArc(x, y + h - d, d, d, 90.0f, 90.0f);
    path.CloseFigure();
}

inline HWND createOverlay(HINSTANCE instance, const wchar_t *name, WNDPROC proc, void *owner, DWORD extraStyle = WS_EX_NOACTIVATE) {
    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = proc;
    wc.hInstance = instance;
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.lpszClassName = name;
    RegisterClassExW(&wc);
    return CreateWindowExW(WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | extraStyle,
                           name, name, WS_POPUP, 0, 0, 0, 0, nullptr, nullptr, instance, owner);
}

inline void positionOverlay(HWND hwnd, int width, int height, int top) {
    POINT pt{};
    GetCursorPos(&pt);
    MONITORINFO mi{};
    mi.cbSize = sizeof(mi);
    GetMonitorInfoW(MonitorFromPoint(pt, MONITOR_DEFAULTTOPRIMARY), &mi);
    const int x = mi.rcWork.left + (mi.rcWork.right - mi.rcWork.left - width) / 2;
    SetWindowPos(hwnd, HWND_TOPMOST, x, mi.rcWork.top + top, width, height, SWP_NOACTIVATE | SWP_NOOWNERZORDER);
}

template <typename Draw>
void paintOverlay(HWND hwnd, int width, int height, Draw draw) {
    if (!hwnd) return;
    HDC screen = GetDC(nullptr);
    HDC dc = CreateCompatibleDC(screen);
    BITMAPINFO bmi{};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = width;
    bmi.bmiHeader.biHeight = -height;
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    void *bits = nullptr;
    HBITMAP image = CreateDIBSection(screen, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (image) {
        HGDIOBJ old = SelectObject(dc, image);
        {
            Gdiplus::Bitmap surface(width, height, width * 4, PixelFormat32bppPARGB, static_cast<BYTE *>(bits));
            Gdiplus::Graphics g(&surface);
            g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
            g.SetTextRenderingHint(Gdiplus::TextRenderingHintAntiAliasGridFit);
            g.Clear(Gdiplus::Color(0, 0, 0, 0));
            draw(g);
        }
        POINT origin{};
        SIZE size{width, height};
        BLENDFUNCTION blend{AC_SRC_OVER, 0, 255, AC_SRC_ALPHA};
        UpdateLayeredWindow(hwnd, screen, nullptr, &size, dc, &origin, 0, &blend, ULW_ALPHA);
        SelectObject(dc, old);
        DeleteObject(image);
    }
    DeleteDC(dc);
    ReleaseDC(nullptr, screen);
}

inline int wrappedHeight(Gdiplus::Graphics &g, const std::wstring &text, const Gdiplus::Font &font, float width) {
    if (text.empty()) return 0;
    Gdiplus::RectF bounds;
    const Gdiplus::RectF layout(0, 0, width, (text.size() + 1) * font.GetHeight(&g));
    g.MeasureString(text.c_str(), -1, &font, layout, nullptr, &bounds);
    return static_cast<int>(std::ceil(bounds.Height));
}

// 1. 60fps Per-Pixel Alpha Dynamic Island Pill + Detached Left Directive Mini-Pill.
// Fixed 840x52 transparent top-center stage so expansion never flickers and empty margins pass clicks through.
class DynamicIslandPill {
public:
    static constexpr int kStageW = 840;
    static constexpr int kStageH = 52;
    static constexpr UINT_PTR kAnimTimer = 101;
    static constexpr UINT_PTR kHideTimer = 102;

    std::function<void()> onCancelClicked;

    void create(HINSTANCE hInst) {
        hwnd_ = createOverlay(hInst, L"DshSayloWinPill", wndProc, this);
    }

    void destroy() {
        if (hwnd_) {
            KillTimer(hwnd_, kAnimTimer);
            KillTimer(hwnd_, kHideTimer);
            DestroyWindow(hwnd_);
            hwnd_ = nullptr;
        }
    }

    void setAudioLevel(float lvl) { targetLevel_ = std::clamp(lvl, 0.0f, 1.0f); }

    void setDirective(const std::string &text) {
        directiveText_ = text;
        recomputeTargetWidth();
        if (visible_) paintLayered();
    }

    void setPartialText(const std::string &text) {
        partialText_ = text;
        recomputeTargetWidth();
        if (visible_) paintLayered();
    }

    void setState(const std::string &state, const std::string &message = {}) {
        state_ = state;
        if (!message.empty()) statusMessage_ = message;
        if (hwnd_) KillTimer(hwnd_, kHideTimer);

        if (state == "idle") {
            directiveText_.clear();
            partialText_.clear();
            statusMessage_.clear();
            hideIsland();
            return;
        }
        if (state == "preparing" || state == "listening" || state == "dictating") {
            statusMessage_.clear();
            if (state == "preparing") partialText_.clear();
        }
        recomputeTargetWidth();
        if (!visible_) {
            currentWidth_ = targetWidth_;
            positionTopCenter();
            visible_ = true;
            paintLayered();
            ShowWindow(hwnd_, SW_SHOWNOACTIVATE);
            SetTimer(hwnd_, kAnimTimer, 16, nullptr);
        } else {
            paintLayered();
        }
        if (state == "pasted") SetTimer(hwnd_, kHideTimer, 1200, nullptr);
        else if (state == "copied") SetTimer(hwnd_, kHideTimer, 2400, nullptr);
        else if (state == "error") SetTimer(hwnd_, kHideTimer, 2800, nullptr);
    }

    void hideIsland() {
        visible_ = false;
        if (hwnd_) {
            KillTimer(hwnd_, kAnimTimer);
            KillTimer(hwnd_, kHideTimer);
            ShowWindow(hwnd_, SW_HIDE);
        }
    }

private:
    void positionTopCenter() {
        if (!hwnd_) return;
        positionOverlay(hwnd_, kStageW, kStageH, 14);
    }

    Gdiplus::Color accentColor() const {
        if (state_ == "listening" || state_ == "dictating") return Gdiplus::Color(255, 94, 234, 212);
        if (state_ == "directive") return Gdiplus::Color(255, 196, 152, 255);
        if (state_ == "preparing") return Gdiplus::Color(255, 250, 204, 21);
        if (state_ == "transcribing") return Gdiplus::Color(255, 165, 124, 255);
        if (state_ == "polishing") return Gdiplus::Color(255, 191, 90, 242);
        if (state_ == "pasted") return Gdiplus::Color(255, 74, 222, 128);
        if (state_ == "copied") return Gdiplus::Color(255, 56, 189, 248);
        if (state_ == "error") return Gdiplus::Color(255, 248, 113, 113);
        return Gdiplus::Color(255, 148, 163, 184);
    }

    std::wstring displayTextW() const {
        if (!partialText_.empty() && (state_ == "listening" || state_ == "dictating" || state_ == "polishing" || state_ == "transcribing")) {
            return utf8ToWide(partialText_);
        }
        if (state_ == "preparing") return L"准备麦克风…";
        if (state_ == "listening" || state_ == "dictating") return L"聆听中…";
        if (state_ == "directive") return L"请说出润色或翻译指令…";
        if (state_ == "transcribing") return L"转写中…";
        if (state_ == "polishing") return L"智能润色中…";
        if (state_ == "pasted") return L"已上屏";
        if (state_ == "copied") return L"已复制 · Ctrl+V";
        if (state_ == "error") return statusMessage_.empty() ? L"识别失败" : utf8ToWide(statusMessage_);
        return L"声落";
    }

    static int measureTextPx(const std::wstring &text, float pxSize, bool bold) {
        Gdiplus::Bitmap bmp(1, 1, PixelFormat32bppPARGB);
        Gdiplus::Graphics g(&bmp);
        Gdiplus::Font font(L"Microsoft YaHei UI", pxSize, bold ? Gdiplus::FontStyleBold : Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
        Gdiplus::RectF box;
        g.MeasureString(text.c_str(), static_cast<INT>(text.size()), &font, Gdiplus::PointF(0, 0), &box);
        return static_cast<int>(std::ceil(box.Width));
    }

    int computeDirectiveWidth() const {
        if (directiveText_.empty()) return 0;
        const int tw = measureTextPx(L"✦ " + utf8ToWide(directiveText_), 12.0f, true);
        return std::clamp(tw + 28, 76, 200);
    }

    void recomputeTargetWidth() {
        const int tw = measureTextPx(displayTextW(), 13.5f, false);
        const int mainW = std::clamp(tw + 112, 188, 620);
        const int dirW = computeDirectiveWidth();
        targetWidth_ = static_cast<float>(std::min(kStageW - 12, mainW + (dirW > 0 ? dirW + 8 : 0)));
    }

    void paintLayered() {
        paintOverlay(hwnd_, kStageW, kStageH, [this](Gdiplus::Graphics &g) {
            const float pillH = 40.0f;
            const float y = (kStageH - pillH) / 2.0f;
            const int totalW = std::clamp(static_cast<int>(std::round(currentWidth_)), 170, kStageW - 12);
            const float startX = (kStageW - totalW) / 2.0f;
            pillBounds_ = {static_cast<LONG>(startX), static_cast<LONG>(y), static_cast<LONG>(startX + totalW), static_cast<LONG>(y + pillH)};

            float mainX = startX;
            float mainW = static_cast<float>(totalW);
            if (!directiveText_.empty()) {
                const float dirW = static_cast<float>(computeDirectiveWidth());
                Gdiplus::GraphicsPath dp;
                addRoundedRectPath(dp, startX, y, dirW, pillH, pillH / 2.0f);
                Gdiplus::SolidBrush dirBg(Gdiplus::Color(238, 24, 18, 36));
                Gdiplus::Pen dirPen(Gdiplus::Color(185, 196, 152, 255), 1.4f);
                g.FillPath(&dirBg, &dp);
                g.DrawPath(&dirPen, &dp);

                Gdiplus::Font df(L"Microsoft YaHei UI", 12.0f, Gdiplus::FontStyleBold, Gdiplus::UnitPixel);
                Gdiplus::SolidBrush dt(Gdiplus::Color(255, 238, 218, 255));
                Gdiplus::StringFormat sf;
                sf.SetLineAlignment(Gdiplus::StringAlignmentCenter);
                sf.SetTrimming(Gdiplus::StringTrimmingEllipsisCharacter);
                sf.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap);
                const std::wstring dl = L"✦ " + utf8ToWide(directiveText_);
                g.DrawString(dl.c_str(), -1, &df, Gdiplus::RectF(startX + 12, y, dirW - 22, pillH), &sf, &dt);

                mainX = startX + dirW + 8.0f;
                mainW = std::max(140.0f, static_cast<float>(totalW) - dirW - 8.0f);
            }

            Gdiplus::GraphicsPath mp;
            addRoundedRectPath(mp, mainX, y, mainW, pillH, pillH / 2.0f);
            Gdiplus::SolidBrush mainBg(Gdiplus::Color(240, 14, 16, 22));
            const bool processing = state_ == "transcribing" || state_ == "polishing";
            const auto start = accentColor();
            const auto end = state_ == "transcribing" ? Gdiplus::Color(255, 107, 118, 255)
                : state_ == "polishing" ? Gdiplus::Color(255, 255, 190, 75) : start;
            Gdiplus::LinearGradientBrush rim(Gdiplus::PointF(mainX, y), Gdiplus::PointF(mainX + mainW, y), start, end);
            Gdiplus::Pen mainPen(&rim, 1.5f);
            g.FillPath(&mainBg, &mp);
            g.DrawPath(&mainPen, &mp);

            const float iconX = mainX + 15.0f;
            const float centerY = y + pillH / 2.0f;
            const bool isCapturing = (state_ == "listening" || state_ == "dictating" || state_ == "directive");
            if (isCapturing || processing) {
                Gdiplus::LinearGradientBrush accentBr(Gdiplus::PointF(iconX, y), Gdiplus::PointF(iconX + 24, y), start, end);
                static constexpr float wts[5] = {0.62f, 0.88f, 1.00f, 0.84f, 0.58f};
                for (int i = 0; i < 5; ++i) {
                    const float wave = 0.30f + 0.70f * std::abs(std::sin(phase_ * 2.4f + i * 0.85f));
                    const float amp = (processing ? 0.55f : std::max(0.24f, smoothedLevel_)) * wave * wts[i];
                    const float bh = std::max(4.0f, 4.0f + amp * 18.0f);
                    Gdiplus::GraphicsPath bp;
                    addRoundedRectPath(bp, iconX + i * 5.0f, centerY - bh / 2.0f, 3.0f, bh, 1.5f);
                    g.FillPath(&accentBr, &bp);
                }
            } else {
                const BYTE a = static_cast<BYTE>((0.65f + 0.35f * std::sin(phase_ * 3.0f)) * 255.0f);
                Gdiplus::Color ac = accentColor();
                Gdiplus::SolidBrush dotBr(Gdiplus::Color(a, ac.GetR(), ac.GetG(), ac.GetB()));
                g.FillEllipse(&dotBr, iconX + 5.0f, centerY - 5.0f, 10.0f, 10.0f);
            }

            const bool showCancel = isCapturing || state_ == "preparing" || processing;
            const float rightPad = showCancel ? 38.0f : 16.0f;
            Gdiplus::Font tf(L"Microsoft YaHei UI", 13.5f, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
            Gdiplus::SolidBrush txtBr(Gdiplus::Color(255, 242, 246, 255));
            Gdiplus::StringFormat tsf;
            tsf.SetLineAlignment(Gdiplus::StringAlignmentCenter);
            tsf.SetTrimming(Gdiplus::StringTrimmingEllipsisCharacter);
            tsf.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap);
            std::wstring caption = displayTextW();
            // For long live transcripts, keep the latest tail visible just like macOS/Linux.
            const float textBoxW = std::max(40.0f, mainW - 46.0f - rightPad);
            while (caption.size() > 14 && measureTextPx(caption, 13.5f, false) > static_cast<int>(textBoxW)) {
                caption = L"…" + caption.substr(2);
            }
            g.DrawString(caption.c_str(), -1, &tf, Gdiplus::RectF(iconX + 32.0f, y, textBoxW, pillH), &tsf, &txtBr);

            if (showCancel) {
                const float cx = mainX + mainW - 30.0f;
                const float cy = y + (pillH - 22.0f) / 2.0f;
                cancelRect_ = {static_cast<LONG>(cx), static_cast<LONG>(cy), static_cast<LONG>(cx + 22), static_cast<LONG>(cy + 22)};
                Gdiplus::SolidBrush xBg(Gdiplus::Color(30, 255, 255, 255));
                g.FillEllipse(&xBg, cx, cy, 22.0f, 22.0f);
                Gdiplus::Pen xPen(Gdiplus::Color(255, 220, 226, 240), 1.6f);
                xPen.SetStartCap(Gdiplus::LineCapRound);
                xPen.SetEndCap(Gdiplus::LineCapRound);
                g.DrawLine(&xPen, cx + 7.0f, cy + 7.0f, cx + 15.0f, cy + 15.0f);
                g.DrawLine(&xPen, cx + 15.0f, cy + 7.0f, cx + 7.0f, cy + 15.0f);
            } else {
                cancelRect_ = {0, 0, 0, 0};
            }
        });
    }

    static LRESULT CALLBACK wndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
        auto *self = reinterpret_cast<DynamicIslandPill *>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
        if (msg == WM_NCCREATE) {
            auto *cs = reinterpret_cast<CREATESTRUCTW *>(lp);
            self = static_cast<DynamicIslandPill *>(cs->lpCreateParams);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
        }
        if (!self) return DefWindowProcW(hwnd, msg, wp, lp);

        switch (msg) {
            case WM_NCHITTEST: {
                POINT pt{static_cast<short>(LOWORD(lp)), static_cast<short>(HIWORD(lp))};
                ScreenToClient(hwnd, &pt);
                return PtInRect(&self->pillBounds_, pt) ? HTCLIENT : HTTRANSPARENT;
            }
            case WM_MOUSEACTIVATE:
                return MA_NOACTIVATE;
            case WM_LBUTTONDOWN: {
                POINT pt{static_cast<short>(LOWORD(lp)), static_cast<short>(HIWORD(lp))};
                if (PtInRect(&self->cancelRect_, pt) && self->onCancelClicked) {
                    self->onCancelClicked();
                }
                return 0;
            }
            case WM_TIMER:
                if (wp == kAnimTimer) {
                    self->phase_ += 0.12f;
                    self->smoothedLevel_ += (self->targetLevel_ - self->smoothedLevel_) * 0.25f;
                    const float diff = self->targetWidth_ - self->currentWidth_;
                    if (std::abs(diff) > 0.6f) self->currentWidth_ += diff * 0.22f;
                    if (self->visible_) self->paintLayered();
                    return 0;
                }
                if (wp == kHideTimer) {
                    self->hideIsland();
                    return 0;
                }
                break;
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    }

    HWND hwnd_ = nullptr;
    bool visible_ = false;
    std::string state_ = "idle";
    std::string partialText_;
    std::string directiveText_;
    std::string statusMessage_;
    RECT pillBounds_{0, 0, 0, 0};
    RECT cancelRect_{0, 0, 0, 0};
    float phase_ = 0.0f;
    float targetLevel_ = 0.0f;
    float smoothedLevel_ = 0.0f;
    float currentWidth_ = 220.0f;
    float targetWidth_ = 220.0f;
};

// 2. Streaming Dynamic Island Markdown Result Card (for Read-Only Selection actions).
class ResultCardWindow {
public:
    std::function<bool(const std::string &)> onCopy;

    void create(HINSTANCE hInst) {
        hwnd_ = createOverlay(hInst, L"DshSayloWinCard", wndProc, this, 0);
    }

    void destroy() {
        if (hwnd_) { DestroyWindow(hwnd_); hwnd_ = nullptr; }
    }

    bool isVisible() const { return visible_; }
    void hide() {
        if (!captureId_.empty()) dismissedCaptureId_ = captureId_;
        visible_ = false;
        if (hwnd_) ShowWindow(hwnd_, SW_HIDE);
    }

    void beginCapture() {
        hide();
        captureId_.clear();
        scroll_ = 0;
    }

    // Keep ownership of a dismissed stream until its terminal event, but do
    // not let its late deltas bind to a different submission.
    bool matchesCapture(const std::string &id) {
        if (id.empty()) return false;
        if (captureId_.empty() && id != dismissedCaptureId_) captureId_ = id;
        return captureId_ == id;
    }

    bool showResult(const std::string &title, const std::string &markdown, bool streaming) {
        if (captureId_ == dismissedCaptureId_) return false;
        title_ = title;
        rawText_ = markdown;
        streaming_ = streaming;
        copiedFlash_ = false;
        lines_ = formatMarkdownLines(markdown);
        layoutBody();
        positionOverlay(hwnd_, kCardW, cardH_, 18);
        paintLayered();
        if (!visible_) {
            visible_ = true;
            ShowWindow(hwnd_, SW_SHOWNOACTIVATE);
        }
        return true;
    }

private:
    static constexpr int kCardW = 560;
    static constexpr int kBodyTop = 48;
    static constexpr int kBodyWidth = kCardW - 40;
    static constexpr int kBodyBottom = 16;
    struct StyledLine {
        std::wstring text;
        bool heading = false;
        bool code = false;
        bool quote = false;
        int height = 0;
    };

    struct BodyFonts {
        Gdiplus::Font body{L"Microsoft YaHei UI", 13.5f, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel};
        Gdiplus::Font head{L"Microsoft YaHei UI", 14.0f, Gdiplus::FontStyleBold, Gdiplus::UnitPixel};
        Gdiplus::Font code{L"Consolas", 12.5f, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel};
        const Gdiplus::Font &forLine(const StyledLine &line) const {
            return line.heading ? head : line.code ? code : body;
        }
    };

    int viewportHeight() const { return cardH_ - kBodyTop - kBodyBottom; }
    float maxScroll() const { return static_cast<float>(std::max(0, contentH_ - viewportHeight())); }

    void layoutBody() {
        Gdiplus::Bitmap bmp(1, 1, PixelFormat32bppPARGB);
        Gdiplus::Graphics g(&bmp);
        g.SetTextRenderingHint(Gdiplus::TextRenderingHintAntiAliasGridFit);
        BodyFonts fonts;
        contentH_ = 0;
        for (auto &line : lines_) {
            line.height = std::max(22, wrappedHeight(g, line.text, fonts.forLine(line), kBodyWidth) + 3);
            contentH_ += line.height;
        }
        cardH_ = std::clamp(kBodyTop + contentH_ + kBodyBottom, 136, 480);
        scroll_ = std::min(scroll_, maxScroll());
    }

    static std::string stripInlineMd(const std::string &in) {
        std::string out;
        out.reserve(in.size());
        for (size_t i = 0; i < in.size(); ++i) {
            if (i + 1 < in.size() && in[i] == '*' && in[i + 1] == '*') { ++i; continue; }
            if (in[i] == '`') continue;
            out.push_back(in[i]);
        }
        return out;
    }

    static std::vector<StyledLine> formatMarkdownLines(const std::string &md) {
        std::vector<StyledLine> res;
        bool inCode = false;
        size_t pos = 0;
        while (pos <= md.size()) {
            size_t nl = md.find('\n', pos);
            std::string line = (nl == std::string::npos) ? md.substr(pos) : md.substr(pos, nl - pos);
            if (!line.empty() && line.back() == '\r') line.pop_back();
            if (line.rfind("```", 0) == 0) {
                inCode = !inCode;
            } else {
                StyledLine sl;
                sl.code = inCode;
                if (!inCode && !line.empty() && line[0] == '#') {
                    sl.heading = true;
                    size_t p = 0;
                    while (p < line.size() && (line[p] == '#' || line[p] == ' ')) ++p;
                    line = stripInlineMd(line.substr(p));
                } else if (!inCode && line.rfind("> ", 0) == 0) {
                    sl.quote = true;
                    line = "▎ " + stripInlineMd(line.substr(2));
                } else if (!inCode && (line.rfind("- ", 0) == 0 || line.rfind("* ", 0) == 0)) {
                    line = "• " + stripInlineMd(line.substr(2));
                } else if (!inCode) {
                    line = stripInlineMd(line);
                }
                sl.text = utf8ToWide(line);
                res.push_back(std::move(sl));
            }
            if (nl == std::string::npos) break;
            pos = nl + 1;
        }
        return res;
    }

    void paintLayered() {
        paintOverlay(hwnd_, kCardW, cardH_, [this](Gdiplus::Graphics &g) {
            Gdiplus::GraphicsPath bgPath;
            addRoundedRectPath(bgPath, 2, 2, static_cast<float>(kCardW - 4), static_cast<float>(cardH_ - 4), 18.0f);
            Gdiplus::SolidBrush bgBr(Gdiplus::Color(244, 14, 17, 24));
            Gdiplus::Pen borderPen(streaming_ ? Gdiplus::Color(210, 129, 140, 248) : Gdiplus::Color(200, 94, 234, 212), 1.6f);
            g.FillPath(&bgBr, &bgPath);
            g.DrawPath(&borderPen, &bgPath);

            // Header
            Gdiplus::Font hf(L"Microsoft YaHei UI", 13.0f, Gdiplus::FontStyleBold, Gdiplus::UnitPixel);
            Gdiplus::SolidBrush hBr(Gdiplus::Color(255, 226, 232, 240));
            std::wstring hdr = title_.empty() ? L"✦ 声落" : (L"✦ " + utf8ToWide(title_));
            if (streaming_) hdr += L" · 生成中…";
            Gdiplus::StringFormat sf;
            sf.SetTrimming(Gdiplus::StringTrimmingEllipsisCharacter);
            sf.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap);
            g.DrawString(hdr.c_str(), -1, &hf, Gdiplus::RectF(18, 14, kCardW - 135, 24), &sf, &hBr);

            // Copy button
            copyBtn_ = {kCardW - 102, 12, kCardW - 46, 36};
            Gdiplus::GraphicsPath cp;
            addRoundedRectPath(cp, static_cast<float>(copyBtn_.left), static_cast<float>(copyBtn_.top), 56, 24, 10);
            Gdiplus::SolidBrush cpBg(Gdiplus::Color(48, 94, 234, 212));
            Gdiplus::Pen cpPen(Gdiplus::Color(130, 94, 234, 212), 1.0f);
            g.FillPath(&cpBg, &cp);
            g.DrawPath(&cpPen, &cp);
            Gdiplus::Font bf(L"Microsoft YaHei UI", 11.5f, Gdiplus::FontStyleBold, Gdiplus::UnitPixel);
            Gdiplus::SolidBrush cpTxt(Gdiplus::Color(255, 94, 234, 212));
            Gdiplus::StringFormat csf;
            csf.SetAlignment(Gdiplus::StringAlignmentCenter);
            csf.SetLineAlignment(Gdiplus::StringAlignmentCenter);
            g.DrawString(copiedFlash_ ? L"已复制" : L"复制", -1, &bf,
                         Gdiplus::RectF(static_cast<float>(copyBtn_.left), static_cast<float>(copyBtn_.top), 56, 24), &csf, &cpTxt);

            // Close button
            closeBtn_ = {kCardW - 38, 12, kCardW - 14, 36};
            Gdiplus::SolidBrush clBg(Gdiplus::Color(26, 255, 255, 255));
            g.FillEllipse(&clBg, static_cast<float>(closeBtn_.left), static_cast<float>(closeBtn_.top), 24.0f, 24.0f);
            Gdiplus::SolidBrush clTxt(Gdiplus::Color(255, 203, 213, 225));
            g.DrawString(L"×", -1, &hf, Gdiplus::RectF(static_cast<float>(closeBtn_.left), static_cast<float>(closeBtn_.top), 24, 24), &csf, &clTxt);

            BodyFonts fonts;
            Gdiplus::SolidBrush bodyBr(Gdiplus::Color(255, 241, 245, 249));
            Gdiplus::SolidBrush headBr(Gdiplus::Color(255, 153, 246, 228));
            Gdiplus::SolidBrush codeBr(Gdiplus::Color(255, 125, 211, 252));
            Gdiplus::SolidBrush quoteBr(Gdiplus::Color(255, 203, 213, 225));

            const float viewport = static_cast<float>(viewportHeight());
            g.SetClip(Gdiplus::RectF(18, kBodyTop, kBodyWidth, viewport));
            float y = kBodyTop - scroll_;
            for (const auto &line : lines_) {
                if (y >= kBodyTop + viewport) break;
                if (y + line.height > kBodyTop) {
                    const auto &brush = line.heading ? headBr : line.code ? codeBr : line.quote ? quoteBr : bodyBr;
                    g.DrawString(line.text.c_str(), -1, &fonts.forLine(line),
                                 Gdiplus::RectF(18, y, kBodyWidth, static_cast<float>(line.height)), nullptr, &brush);
                }
                y += line.height;
            }
            g.ResetClip();
            if (maxScroll() > 0) {
                const float h = std::max(20.0f, viewport * viewport / contentH_);
                const float top = kBodyTop + (viewport - h) * scroll_ / maxScroll();
                Gdiplus::SolidBrush thumb(Gdiplus::Color(120, 203, 213, 225));
                g.FillRectangle(&thumb, kCardW - 11.0f, top, 3.0f, h);
            }
        });
    }

    static LRESULT CALLBACK wndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
        auto *self = reinterpret_cast<ResultCardWindow *>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
        if (msg == WM_NCCREATE) {
            auto *cs = reinterpret_cast<CREATESTRUCTW *>(lp);
            self = static_cast<ResultCardWindow *>(cs->lpCreateParams);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
        }
        if (!self) return DefWindowProcW(hwnd, msg, wp, lp);
        if (msg == WM_LBUTTONDOWN) {
            POINT pt{static_cast<short>(LOWORD(lp)), static_cast<short>(HIWORD(lp))};
            if (PtInRect(&self->closeBtn_, pt)) { self->hide(); return 0; }
            if (PtInRect(&self->copyBtn_, pt)) {
                self->copiedFlash_ = self->onCopy(self->rawText_);
                self->paintLayered();
                return 0;
            }
        } else if (msg == WM_MOUSEWHEEL) {
            const float delta = static_cast<short>(HIWORD(wp)) * 66.0f / WHEEL_DELTA;
            self->scroll_ = std::clamp(self->scroll_ - delta, 0.0f, self->maxScroll());
            self->paintLayered();
            return 0;
        } else if (msg == WM_CLOSE || (msg == WM_KEYDOWN && wp == VK_ESCAPE)) {
            self->hide();
            return 0;
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    }

    HWND hwnd_ = nullptr;
    bool visible_ = false;
    bool streaming_ = false;
    bool copiedFlash_ = false;
    int cardH_ = 200;
    int contentH_ = 0;
    float scroll_ = 0;
    std::string captureId_;
    std::string dismissedCaptureId_;
    std::string title_;
    std::string rawText_;
    std::vector<StyledLine> lines_;
    RECT copyBtn_{0, 0, 0, 0};
    RECT closeBtn_{0, 0, 0, 0};
};

// 3. Quick History Picker (Double-tap primary key / Alt+H).
class HistoryPickerWindow {
public:
    std::function<void(std::string)> onPick;

    void create(HINSTANCE hInst) {
        hwnd_ = createOverlay(hInst, L"DshSayloWinHistory", wndProc, this);
    }

    void destroy() {
        if (hwnd_) { DestroyWindow(hwnd_); hwnd_ = nullptr; }
    }

    bool isVisible() const { return visible_; }
    void hide() {
        visible_ = false;
        if (hwnd_) ShowWindow(hwnd_, SW_HIDE);
    }

    void setItems(const std::vector<std::string> &items) {
        items_ = items;
        if (items_.size() > 9) items_.resize(9);
        selected_ = 0;
    }

    void toggleShow() {
        if (visible_) { hide(); return; }
        selected_ = 0;
        const int rows = std::max(1, static_cast<int>(items_.size()));
        h_ = std::clamp(48 + rows * 34, 100, 380);
        positionOverlay(hwnd_, kW, h_, 64);
        visible_ = true;
        paintLayered();
        ShowWindow(hwnd_, SW_SHOWNOACTIVATE);
    }

    bool handleHookKey(int vk) {
        if (!visible_) return false;
        if (vk == VK_ESCAPE) { hide(); return true; }
        if (vk >= '1' && vk <= '9') {
            const size_t idx = static_cast<size_t>(vk - '1');
            if (idx < items_.size()) {
                const std::string chosen = items_[idx];
                hide();
                if (onPick) onPick(chosen);
                return true;
            }
        }
        if (vk == VK_UP && !items_.empty()) {
            selected_ = (selected_ + static_cast<int>(items_.size()) - 1) % static_cast<int>(items_.size());
            paintLayered();
            return true;
        }
        if (vk == VK_DOWN && !items_.empty()) {
            selected_ = (selected_ + 1) % static_cast<int>(items_.size());
            paintLayered();
            return true;
        }
        if (vk == VK_RETURN && !items_.empty()) {
            const std::string chosen = items_[static_cast<size_t>(selected_)];
            hide();
            if (onPick) onPick(chosen);
            return true;
        }
        return false;
    }

private:
    static constexpr int kW = 440;

    void paintLayered() {
        paintOverlay(hwnd_, kW, h_, [this](Gdiplus::Graphics &g) {
            Gdiplus::GraphicsPath bg;
            addRoundedRectPath(bg, 2, 2, static_cast<float>(kW - 4), static_cast<float>(h_ - 4), 16.0f);
            Gdiplus::SolidBrush bgBr(Gdiplus::Color(246, 15, 18, 26));
            Gdiplus::Pen border(Gdiplus::Color(120, 148, 163, 184), 1.2f);
            g.FillPath(&bgBr, &bg);
            g.DrawPath(&border, &bg);

            Gdiplus::Font hf(L"Microsoft YaHei UI", 12.0f, Gdiplus::FontStyleBold, Gdiplus::UnitPixel);
            Gdiplus::SolidBrush hBr(Gdiplus::Color(255, 148, 163, 184));
            g.DrawString(L"声落 · 历史快贴  (按 1-9 或 Enter 粘贴 · Esc 关闭)", -1, &hf, Gdiplus::PointF(14, 12), &hBr);

            Gdiplus::Font rf(L"Microsoft YaHei UI", 13.0f, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
            Gdiplus::SolidBrush txtBr(Gdiplus::Color(255, 241, 245, 249));
            Gdiplus::StringFormat sf;
            sf.SetLineAlignment(Gdiplus::StringAlignmentCenter);
            sf.SetTrimming(Gdiplus::StringTrimmingEllipsisCharacter);
            sf.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap);

            if (items_.empty()) {
                g.DrawString(L"暂无语音历史记录", -1, &rf, Gdiplus::RectF(16, 42, kW - 32, 32), &sf, &hBr);
            } else {
                for (size_t i = 0; i < items_.size(); ++i) {
                    const float ry = 40.0f + static_cast<float>(i) * 34.0f;
                    if (static_cast<int>(i) == selected_) {
                        Gdiplus::GraphicsPath sp;
                        addRoundedRectPath(sp, 10, ry, kW - 20, 30, 8);
                        Gdiplus::SolidBrush selBr(Gdiplus::Color(50, 94, 234, 212));
                        g.FillPath(&selBr, &sp);
                    }
                    std::string preview = items_[i];
                    std::replace(preview.begin(), preview.end(), '\n', ' ');
                    std::wstring row = L"[" + std::to_wstring(i + 1) + L"]  " + utf8ToWide(preview);
                    g.DrawString(row.c_str(), -1, &rf, Gdiplus::RectF(18, ry, kW - 36, 30), &sf, &txtBr);
                }
            }
        });
    }

    static LRESULT CALLBACK wndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
        auto *self = reinterpret_cast<HistoryPickerWindow *>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
        if (msg == WM_NCCREATE) {
            auto *cs = reinterpret_cast<CREATESTRUCTW *>(lp);
            self = static_cast<HistoryPickerWindow *>(cs->lpCreateParams);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
        }
        if (!self) return DefWindowProcW(hwnd, msg, wp, lp);
        if (msg == WM_MOUSEACTIVATE) return MA_NOACTIVATE;
        if (msg == WM_LBUTTONDOWN) {
            const int y = static_cast<short>(HIWORD(lp));
            if (y >= 40) {
                const size_t idx = static_cast<size_t>((y - 40) / 34);
                if (idx < self->items_.size()) {
                    const std::string chosen = self->items_[idx];
                    self->hide();
                    if (self->onPick) self->onPick(chosen);
                }
            }
            return 0;
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    }

    HWND hwnd_ = nullptr;
    bool visible_ = false;
    int h_ = 120;
    int selected_ = 0;
    std::vector<std::string> items_;
};

// 4. Non-activating approval card below the recording pill.
class ApprovalCardWindow {
public:
    std::function<void(const std::string &, const std::string &)> onAction;

    void create(HINSTANCE instance) {
        hwnd_ = createOverlay(instance, L"DshSayloWinApproval", wndProc, this);
    }

    void destroy() {
        if (hwnd_) { DestroyWindow(hwnd_); hwnd_ = nullptr; }
    }

    const std::string &activeRequestId() const { return requestId_; }

    void setApproval(const JsonVal &approval) {
        KillTimer(hwnd_, kFeedbackTimer);
        feedback_.clear();
        options_.clear();
        answered_ = false;
        requestId_ = approval.str("id", approval.str("requestId"));
        title_ = utf8ToWide(approval.str("title", "等待授权"));
        detail_ = utf8ToWide(approval.str("detail", approval.str("summary")));
        for (const auto &option : approval.get("options").arr) {
            const auto id = option.str("id");
            options_.push_back({id, utf8ToWide(option.str("label", id)), option.str("role") == "allow"});
        }
        present();
    }

    void setFeedback(const std::string &requestId, const std::string &message) {
        if (requestId != requestId_ || message.empty()) return;
        feedback_ = utf8ToWide(message);
        present();
        SetTimer(hwnd_, kFeedbackTimer, 3000, nullptr);
    }

private:
    static constexpr int kWidth = 420;
    static constexpr int kContentWidth = kWidth - 36;
    static constexpr UINT_PTR kFeedbackTimer = 1;
    struct Option {
        std::string id;
        std::wstring label;
        bool allow;
        RECT bounds{};
    };

    void present() {
        if (requestId_.empty() && feedback_.empty()) {
            ShowWindow(hwnd_, SW_HIDE);
            return;
        }
        Gdiplus::Bitmap bmp(1, 1, PixelFormat32bppPARGB);
        Gdiplus::Graphics metrics(&bmp);
        metrics.SetTextRenderingHint(Gdiplus::TextRenderingHintAntiAliasGridFit);
        Gdiplus::Font heading(L"Microsoft YaHei UI", 13.5f, Gdiplus::FontStyleBold, Gdiplus::UnitPixel);
        Gdiplus::Font body(L"Microsoft YaHei UI", 12.5f, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
        const int titleH = requestId_.empty() ? 0 : wrappedHeight(metrics, title_, heading, kContentWidth);
        const int detailH = requestId_.empty() ? 0 : wrappedHeight(metrics, detail_, body, kContentWidth);
        const int feedbackH = wrappedHeight(metrics, feedback_, body, kContentWidth);
        const int buttonsY = 16 + (titleH ? titleH + 8 : 0) + (detailH ? detailH + 8 : 0) + (feedbackH ? feedbackH + 8 : 0);
        const int height = buttonsY + (options_.empty() ? 8 : 46);
        positionOverlay(hwnd_, kWidth, height, 68);
        paintOverlay(hwnd_, kWidth, height, [&](Gdiplus::Graphics &g) {
            Gdiplus::GraphicsPath bg;
            addRoundedRectPath(bg, 2, 2, kWidth - 4, static_cast<float>(height - 4), 15);
            Gdiplus::SolidBrush fill(Gdiplus::Color(246, 26, 22, 24));
            Gdiplus::Pen rim(Gdiplus::Color(172, 255, 171, 71), 1.4f);
            g.FillPath(&fill, &bg);
            g.DrawPath(&rim, &bg);
            float y = 16;
            auto draw = [&](const std::wstring &text, const Gdiplus::Font &font, int h, Gdiplus::Color color) {
                if (!h) return;
                Gdiplus::SolidBrush ink(color);
                g.DrawString(text.c_str(), -1, &font, Gdiplus::RectF(18, y, kContentWidth, h + 2.0f), nullptr, &ink);
                y += h + 8;
            };
            draw(title_, heading, titleH, Gdiplus::Color(255, 255, 246, 232));
            draw(detail_, body, detailH, Gdiplus::Color(255, 213, 216, 226));
            draw(feedback_, body, feedbackH, Gdiplus::Color(255, 183, 245, 240));

            Gdiplus::StringFormat center;
            center.SetAlignment(Gdiplus::StringAlignmentCenter);
            center.SetLineAlignment(Gdiplus::StringAlignmentCenter);
            const int count = static_cast<int>(options_.size());
            for (int i = 0; i < count; ++i) {
                auto &option = options_[i];
                const int left = 18 + i * (kContentWidth + 8) / count;
                const int right = 18 + (i + 1) * (kContentWidth + 8) / count - 8;
                option.bounds = {left, buttonsY, right, buttonsY + 30};
                Gdiplus::GraphicsPath button;
                addRoundedRectPath(button, left, buttonsY, right - left, 30, 9);
                Gdiplus::SolidBrush bgBrush(option.allow ? Gdiplus::Color(answered_ ? 110 : 230, 102, 212, 207)
                                                        : Gdiplus::Color(32, 255, 255, 255));
                Gdiplus::SolidBrush label(option.allow ? Gdiplus::Color(255, 8, 32, 30)
                                                      : Gdiplus::Color(answered_ ? 110 : 240, 255, 255, 255));
                g.FillPath(&bgBrush, &button);
                g.DrawString(option.label.c_str(), -1, &body, Gdiplus::RectF(left, buttonsY, right - left, 30), &center, &label);
            }
        });
        ShowWindow(hwnd_, SW_SHOWNOACTIVATE);
    }

    static LRESULT CALLBACK wndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
        auto *self = reinterpret_cast<ApprovalCardWindow *>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
        if (msg == WM_NCCREATE) {
            auto *cs = reinterpret_cast<CREATESTRUCTW *>(lp);
            self = static_cast<ApprovalCardWindow *>(cs->lpCreateParams);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
        }
        if (!self) return DefWindowProcW(hwnd, msg, wp, lp);
        if (msg == WM_MOUSEACTIVATE) return MA_NOACTIVATE;
        if (msg == WM_TIMER && wp == kFeedbackTimer) {
            KillTimer(hwnd, wp);
            self->feedback_.clear();
            self->present();
            return 0;
        }
        if (msg == WM_LBUTTONDOWN && !self->answered_) {
            POINT pt{static_cast<short>(LOWORD(lp)), static_cast<short>(HIWORD(lp))};
            for (const auto &option : self->options_) {
                if (!PtInRect(&option.bounds, pt)) continue;
                self->answered_ = true;
                self->onAction(self->requestId_, option.id);
                self->present();
                break;
            }
            return 0;
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    }

    HWND hwnd_ = nullptr;
    std::string requestId_;
    std::wstring title_, detail_, feedback_;
    std::vector<Option> options_;
    bool answered_ = false;
};

} // namespace saylo
