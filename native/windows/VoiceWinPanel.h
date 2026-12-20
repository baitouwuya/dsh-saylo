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
        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = wndProc;
        wc.hInstance = hInst;
        wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        wc.lpszClassName = L"DshSayloWinPill";
        RegisterClassExW(&wc);

        hwnd_ = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            wc.lpszClassName, L"DSH-Saylo", WS_POPUP,
            0, 0, kStageW, kStageH, nullptr, nullptr, hInst, this
        );
        positionTopCenter();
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
        POINT pt{};
        GetCursorPos(&pt);
        HMONITOR mon = MonitorFromPoint(pt, MONITOR_DEFAULTTOPRIMARY);
        MONITORINFO mi{};
        mi.cbSize = sizeof(mi);
        GetMonitorInfoW(mon, &mi);
        const int x = mi.rcWork.left + ((mi.rcWork.right - mi.rcWork.left) - kStageW) / 2;
        const int y = mi.rcWork.top + 14;
        SetWindowPos(hwnd_, HWND_TOPMOST, x, y, kStageW, kStageH, SWP_NOACTIVATE | SWP_NOOWNERZORDER);
    }

    Gdiplus::Color accentColor() const {
        if (state_ == "listening" || state_ == "dictating") return Gdiplus::Color(255, 94, 234, 212);
        if (state_ == "directive") return Gdiplus::Color(255, 196, 152, 255);
        if (state_ == "preparing") return Gdiplus::Color(255, 250, 204, 21);
        if (state_ == "polishing" || state_ == "transcribing") return Gdiplus::Color(255, 129, 140, 248);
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
        if (!hwnd_) return;
        HDC screenDc = GetDC(nullptr);
        HDC memDc = CreateCompatibleDC(screenDc);
        BITMAPINFO bmi{};
        bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        bmi.bmiHeader.biWidth = kStageW;
        bmi.bmiHeader.biHeight = -kStageH;
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;
        void *bits = nullptr;
        HBITMAP hBmp = CreateDIBSection(screenDc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
        HGDIOBJ oldBmp = SelectObject(memDc, hBmp);

        {
            Gdiplus::Graphics g(memDc);
            g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
            g.SetTextRenderingHint(Gdiplus::TextRenderingHintAntiAliasGridFit);
            g.Clear(Gdiplus::Color(0, 0, 0, 0));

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
            Gdiplus::Pen mainPen(accentColor(), 1.5f);
            g.FillPath(&mainBg, &mp);
            g.DrawPath(&mainPen, &mp);

            const float iconX = mainX + 15.0f;
            const float centerY = y + pillH / 2.0f;
            const bool isCapturing = (state_ == "listening" || state_ == "dictating" || state_ == "directive");
            Gdiplus::SolidBrush accentBr(accentColor());
            if (isCapturing) {
                static constexpr float wts[5] = {0.62f, 0.88f, 1.00f, 0.84f, 0.58f};
                for (int i = 0; i < 5; ++i) {
                    const float wave = 0.30f + 0.70f * std::abs(std::sin(phase_ * 2.4f + i * 0.85f));
                    const float amp = std::max(0.24f, smoothedLevel_) * wave * wts[i];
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

            const bool showCancel = (isCapturing || state_ == "preparing" || state_ == "polishing" || state_ == "transcribing");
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
        }

        POINT ptSrc{0, 0};
        SIZE sz{kStageW, kStageH};
        BLENDFUNCTION bf{AC_SRC_OVER, 0, 255, AC_SRC_ALPHA};
        UpdateLayeredWindow(hwnd_, screenDc, nullptr, &sz, memDc, &ptSrc, 0, &bf, ULW_ALPHA);

        SelectObject(memDc, oldBmp);
        DeleteObject(hBmp);
        DeleteDC(memDc);
        ReleaseDC(nullptr, screenDc);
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
    std::function<void(std::string)> onCopy;

    void create(HINSTANCE hInst) {
        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = wndProc;
        wc.hInstance = hInst;
        wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        wc.lpszClassName = L"DshSayloWinCard";
        RegisterClassExW(&wc);

        hwnd_ = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
            wc.lpszClassName, L"DSH-Saylo Result", WS_POPUP,
            0, 0, kCardW, 200, nullptr, nullptr, hInst, this
        );
    }

    void destroy() {
        if (hwnd_) { DestroyWindow(hwnd_); hwnd_ = nullptr; }
    }

    bool isVisible() const { return visible_; }
    void hide() {
        visible_ = false;
        if (hwnd_) ShowWindow(hwnd_, SW_HIDE);
    }

    void showResult(const std::string &title, const std::string &markdown, bool streaming) {
        title_ = title;
        rawText_ = markdown;
        streaming_ = streaming;
        copiedFlash_ = false;
        lines_ = formatMarkdownLines(markdown);
        cardH_ = std::clamp(74 + static_cast<int>(lines_.size()) * 22, 136, 480);

        POINT pt{};
        GetCursorPos(&pt);
        HMONITOR mon = MonitorFromPoint(pt, MONITOR_DEFAULTTOPRIMARY);
        MONITORINFO mi{};
        mi.cbSize = sizeof(mi);
        GetMonitorInfoW(mon, &mi);
        const int x = mi.rcWork.left + ((mi.rcWork.right - mi.rcWork.left) - kCardW) / 2;
        const int y = mi.rcWork.top + 18;
        SetWindowPos(hwnd_, HWND_TOPMOST, x, y, kCardW, cardH_, SWP_NOACTIVATE | SWP_NOOWNERZORDER);
        paintLayered();
        if (!visible_) {
            visible_ = true;
            ShowWindow(hwnd_, SW_SHOWNOACTIVATE);
        }
    }

private:
    static constexpr int kCardW = 560;
    struct StyledLine {
        std::wstring text;
        bool heading = false;
        bool code = false;
        bool quote = false;
    };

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
        while (pos <= md.size() && res.size() < 22) {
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
        if (!hwnd_) return;
        HDC screenDc = GetDC(nullptr);
        HDC memDc = CreateCompatibleDC(screenDc);
        BITMAPINFO bmi{};
        bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        bmi.bmiHeader.biWidth = kCardW;
        bmi.bmiHeader.biHeight = -cardH_;
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;
        void *bits = nullptr;
        HBITMAP hBmp = CreateDIBSection(screenDc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
        HGDIOBJ oldBmp = SelectObject(memDc, hBmp);

        {
            Gdiplus::Graphics g(memDc);
            g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
            g.SetTextRenderingHint(Gdiplus::TextRenderingHintAntiAliasGridFit);
            g.Clear(Gdiplus::Color(0, 0, 0, 0));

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

            // Body lines
            Gdiplus::Font bodyF(L"Microsoft YaHei UI", 13.5f, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
            Gdiplus::Font headF(L"Microsoft YaHei UI", 14.0f, Gdiplus::FontStyleBold, Gdiplus::UnitPixel);
            Gdiplus::Font codeF(L"Consolas", 12.5f, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
            Gdiplus::SolidBrush bodyBr(Gdiplus::Color(255, 241, 245, 249));
            Gdiplus::SolidBrush headBr(Gdiplus::Color(255, 153, 246, 228));
            Gdiplus::SolidBrush codeBr(Gdiplus::Color(255, 125, 211, 252));
            Gdiplus::SolidBrush quoteBr(Gdiplus::Color(255, 203, 213, 225));

            float y = 48.0f;
            for (const auto &line : lines_) {
                if (y > cardH_ - 26) break;
                const Gdiplus::Font &f = line.heading ? headF : line.code ? codeF : bodyF;
                const Gdiplus::SolidBrush &br = line.heading ? headBr : line.code ? codeBr : line.quote ? quoteBr : bodyBr;
                g.DrawString(line.text.c_str(), -1, &f, Gdiplus::RectF(18, y, kCardW - 36, 22), &sf, &br);
                y += 22.0f;
            }
        }

        POINT ptSrc{0, 0};
        SIZE sz{kCardW, cardH_};
        BLENDFUNCTION bf{AC_SRC_OVER, 0, 255, AC_SRC_ALPHA};
        UpdateLayeredWindow(hwnd_, screenDc, nullptr, &sz, memDc, &ptSrc, 0, &bf, ULW_ALPHA);
        SelectObject(memDc, oldBmp);
        DeleteObject(hBmp);
        DeleteDC(memDc);
        ReleaseDC(nullptr, screenDc);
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
                if (self->onCopy) self->onCopy(self->rawText_);
                self->copiedFlash_ = true;
                self->paintLayered();
                return 0;
            }
        } else if (msg == WM_KEYDOWN && wp == VK_ESCAPE) {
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
        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = wndProc;
        wc.hInstance = hInst;
        wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        wc.lpszClassName = L"DshSayloWinHistory";
        RegisterClassExW(&wc);

        hwnd_ = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            wc.lpszClassName, L"DSH-Saylo History", WS_POPUP,
            0, 0, kW, 120, nullptr, nullptr, hInst, this
        );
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
        POINT pt{};
        GetCursorPos(&pt);
        HMONITOR mon = MonitorFromPoint(pt, MONITOR_DEFAULTTOPRIMARY);
        MONITORINFO mi{};
        mi.cbSize = sizeof(mi);
        GetMonitorInfoW(mon, &mi);
        const int x = mi.rcWork.left + ((mi.rcWork.right - mi.rcWork.left) - kW) / 2;
        const int y = mi.rcWork.top + 64;
        SetWindowPos(hwnd_, HWND_TOPMOST, x, y, kW, h_, SWP_NOACTIVATE | SWP_NOOWNERZORDER);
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
        if (!hwnd_) return;
        HDC screenDc = GetDC(nullptr);
        HDC memDc = CreateCompatibleDC(screenDc);
        BITMAPINFO bmi{};
        bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        bmi.bmiHeader.biWidth = kW;
        bmi.bmiHeader.biHeight = -h_;
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;
        void *bits = nullptr;
        HBITMAP hBmp = CreateDIBSection(screenDc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
        HGDIOBJ oldBmp = SelectObject(memDc, hBmp);

        {
            Gdiplus::Graphics g(memDc);
            g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
            g.SetTextRenderingHint(Gdiplus::TextRenderingHintAntiAliasGridFit);
            g.Clear(Gdiplus::Color(0, 0, 0, 0));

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
        }

        POINT ptSrc{0, 0};
        SIZE sz{kW, h_};
        BLENDFUNCTION bf{AC_SRC_OVER, 0, 255, AC_SRC_ALPHA};
        UpdateLayeredWindow(hwnd_, screenDc, nullptr, &sz, memDc, &ptSrc, 0, &bf, ULW_ALPHA);
        SelectObject(memDc, oldBmp);
        DeleteObject(hBmp);
        DeleteDC(memDc);
        ReleaseDC(nullptr, screenDc);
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

} // namespace saylo
