#pragma once

#include "VoiceWinJson.h"

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <string>

namespace saylo {

inline constexpr ULONG_PTR kSayloInjectedTag = 0x5341594C4FULL; // "SAYLO"

struct WinContext {
    std::string appName;
    std::string windowTitle;
    std::string selectedText;
    DWORD pid = 0;
    bool isEditableText = true;
    bool isSecureField = false;
    bool isDshFrontmost = false;

    std::string toJsonObject() const {
        std::string out = "{";
        bool first = true;
        auto addStr = [&](const char *k, const std::string &v) {
            if (v.empty()) return;
            if (!first) out += ",";
            first = false;
            out += "\""; out += k; out += "\":"; out += jsonEscape(v);
        };
        addStr("appName", appName);
        addStr("windowTitle", windowTitle);
        addStr("selectedText", selectedText);
        if (pid != 0) {
            if (!first) out += ",";
            first = false;
            out += "\"pid\":" + std::to_string(pid);
        }
        if (!first) out += ",";
        out += std::string("\"isEditableText\":") + (isEditableText ? "true" : "false");
        if (isSecureField) out += ",\"isSecureField\":true";
        out += std::string(",\"isDshFrontmost\":") + (isDshFrontmost ? "true" : "false");
        out += "}";
        return out;
    }
};

class WinClipboardAndContext {
public:
    static std::string toLower(std::string s) {
        std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
        return s;
    }

    static bool containsAny(const std::string &haystack, const std::initializer_list<const char *> &needles) {
        for (const char *n : needles) {
            if (haystack.find(n) != std::string::npos) return true;
        }
        return false;
    }

    static bool isTerminalApp(const std::string &appHint) {
        const std::string low = toLower(appHint);
        return containsAny(low, {"windowsterminal", "wt.exe", "cmd.exe", "powershell", "pwsh", "mintty", "alacritty", "wezterm", "kitty", "conemu"});
    }

    static std::string readClipboard() {
        std::string out;
        for (int attempt = 0; attempt < 5; ++attempt) {
            if (OpenClipboard(nullptr)) {
                if (HANDLE h = GetClipboardData(CF_UNICODETEXT)) {
                    if (const wchar_t *p = static_cast<const wchar_t *>(GlobalLock(h))) {
                        out = wideToUtf8(std::wstring(p));
                        GlobalUnlock(h);
                    }
                }
                CloseClipboard();
                return out;
            }
            Sleep(12);
        }
        return out;
    }

    // Writes UTF-16 text to Win32 clipboard. When `excludeHistory` is true, sets Windows 10/11
    // official clipboard exclusion formats so Win+V history never records probe churn.
    static bool copyToClipboard(const std::string &utf8, bool excludeHistory = false) {
        const std::wstring wide = utf8ToWide(utf8);
        for (int attempt = 0; attempt < 6; ++attempt) {
            if (!OpenClipboard(nullptr)) {
                Sleep(12);
                continue;
            }
            EmptyClipboard();
            const size_t bytes = (wide.size() + 1) * sizeof(wchar_t);
            HGLOBAL hMem = GlobalAlloc(GMEM_MOVEABLE, bytes);
            if (hMem) {
                void *dst = GlobalLock(hMem);
                if (dst) {
                    memcpy(dst, wide.c_str(), bytes);
                    GlobalUnlock(hMem);
                    SetClipboardData(CF_UNICODETEXT, hMem);
                } else {
                    GlobalFree(hMem);
                }
            }
            if (excludeHistory) {
                static const UINT fmtExclude = RegisterClipboardFormatW(L"ExcludeClipboardContentFromMonitorProcessing");
                static const UINT fmtHistory = RegisterClipboardFormatW(L"CanIncludeInClipboardHistory");
                static const UINT fmtCloud = RegisterClipboardFormatW(L"CanUploadToCloudClipboard");
                auto setDword = [](UINT fmt, DWORD val) {
                    if (!fmt) return;
                    if (HGLOBAL g = GlobalAlloc(GMEM_MOVEABLE, sizeof(DWORD))) {
                        if (void *p = GlobalLock(g)) {
                            *static_cast<DWORD *>(p) = val;
                            GlobalUnlock(g);
                            SetClipboardData(fmt, g);
                        } else {
                            GlobalFree(g);
                        }
                    }
                };
                setDword(fmtExclude, 1);
                setDword(fmtHistory, 0);
                setDword(fmtCloud, 0);
            }
            CloseClipboard();
            return true;
        }
        return false;
    }

    static bool sendKeyChord(WORD vkKey, bool withShift) {
        INPUT inputs[8]{};
        int n = 0;
        auto push = [&](WORD vk, DWORD flags) {
            inputs[n].type = INPUT_KEYBOARD;
            inputs[n].ki.wVk = vk;
            inputs[n].ki.dwFlags = flags;
            inputs[n].ki.dwExtraInfo = kSayloInjectedTag;
            ++n;
        };
        push(VK_CONTROL, 0);
        if (withShift) push(VK_SHIFT, 0);
        push(vkKey, 0);
        push(vkKey, KEYEVENTF_KEYUP);
        if (withShift) push(VK_SHIFT, KEYEVENTF_KEYUP);
        push(VK_CONTROL, KEYEVENTF_KEYUP);
        return SendInput(static_cast<UINT>(n), inputs, sizeof(INPUT)) == static_cast<UINT>(n);
    }

    static WinContext captureContext() {
        WinContext ctx;
        HWND fg = GetForegroundWindow();
        if (!fg) return ctx;

        DWORD pid = 0;
        const DWORD tid = GetWindowThreadProcessId(fg, &pid);
        ctx.pid = pid;

        wchar_t titleBuf[512]{};
        if (GetWindowTextW(fg, titleBuf, 512) > 0) {
            ctx.windowTitle = wideToUtf8(std::wstring(titleBuf));
        }

        if (pid != 0) {
            if (HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid)) {
                wchar_t pathBuf[MAX_PATH]{};
                DWORD len = MAX_PATH;
                if (QueryFullProcessImageNameW(hProc, 0, pathBuf, &len) && len > 0) {
                    std::wstring full(pathBuf, len);
                    const size_t slash = full.find_last_of(L"\\/");
                    ctx.appName = wideToUtf8(slash == std::wstring::npos ? full : full.substr(slash + 1));
                }
                CloseHandle(hProc);
            }
        }

        const std::string combined = toLower(ctx.appName + " " + ctx.windowTitle);
        ctx.isDshFrontmost = containsAny(combined, {"deepseek-harness", "deepseek harness"});

        GUITHREADINFO gui{};
        gui.cbSize = sizeof(gui);
        bool hasCaret = false;
        if (GetGUIThreadInfo(tid, &gui)) {
            hasCaret = (gui.hwndCaret != nullptr);
            if (gui.hwndFocus) {
                const LONG_PTR style = GetWindowLongPtrW(gui.hwndFocus, GWL_STYLE);
                wchar_t cls[128]{};
                GetClassNameW(gui.hwndFocus, cls, 128);
                const std::string clsLow = toLower(wideToUtf8(std::wstring(cls)));
                if (clsLow.find("edit") != std::string::npos) {
                    hasCaret = true;
                    if ((style & ES_PASSWORD) != 0) ctx.isSecureField = true;
                    if ((style & ES_READONLY) != 0) hasCaret = false;
                }
            }
        }

        const bool knownReadOnly = containsAny(combined, {"acrobat", "sumatrapdf", "foxit", "calibre", "photos"});
        const bool knownEditable = containsAny(combined, {
            "code.exe", "cursor.exe", "antigravity", "notepad", "deepseek", "wechat", "weixin",
            "feishu", "lark", "slack", "discord", "telegram", "obsidian", "zed", "windowsterminal",
            "wt.exe", "powershell", "cmd.exe", "winword", "excel", "idea", "pycharm",
        });
        if (hasCaret) {
            ctx.isEditableText = true;
        } else if (knownReadOnly) {
            ctx.isEditableText = false;
        } else if (knownEditable) {
            ctx.isEditableText = true;
        } else {
            // Browsers (Chrome/Edge/Firefox) don't expose a native Win32 caret even inside textareas;
            // default editable=false ONLY on long-press selection probe if not in a known editor.
            const bool isBrowser = containsAny(combined, {"chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "vivaldi.exe", "arc.exe"});
            ctx.isEditableText = !isBrowser;
        }
        return ctx;
    }

    // Active non-destructive Ctrl+C selection probe (called ONLY on deliberate long-press >= 350ms).
    static std::string probeActiveSelection(const std::string &appHint, bool isSecureField) {
        if (isSecureField) return {};
        const bool terminal = isTerminalApp(appHint);
        const std::string saved = readClipboard();
        char sentinelBuf[64];
        std::snprintf(sentinelBuf, sizeof(sentinelBuf), "__dsh_saylo_probe_%llu__", static_cast<unsigned long long>(GetTickCount64()));
        const std::string sentinel = sentinelBuf;
        if (!copyToClipboard(sentinel, true)) return {};
        Sleep(25);

        const bool sent = sendKeyChord('C', terminal);
        std::string probed;
        if (sent) {
            Sleep(65);
            const std::string after = readClipboard();
            if (!after.empty() && after != sentinel) {
                probed = after;
            }
        }
        if (!saved.empty()) {
            copyToClipboard(saved, true);
        } else if (OpenClipboard(nullptr)) {
            EmptyClipboard();
            CloseClipboard();
        }
        if (probed.size() > 8000) probed.resize(8000);
        return probed;
    }

    static std::string pasteText(const std::string &text, const std::string &appHint = {}) {
        copyToClipboard(text, false);
        Sleep(35);
        const bool terminal = isTerminalApp(appHint);
        return sendKeyChord('V', terminal) ? "pasted" : "clipboard";
    }
};

} // namespace saylo
