#pragma once

#include "VoiceWinJson.h"

#include <algorithm>
#include <cctype>
#include <cstring>
#include <initializer_list>
#include <string>

namespace saylo {

inline constexpr ULONG_PTR kSayloInjectedTag = 0x5341594C4FULL; // "SAYLO"

struct WinContext {
    std::string appName;
    std::string windowTitle;
    std::string selectedText;
    DWORD pid = 0;
    bool isEditableText = true;
    bool selectionTruncated = false;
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
        if (selectionTruncated) out += ",\"selectionTruncated\":true";
        if (isSecureField) out += ",\"isSecureField\":true";
        out += std::string(",\"isDshFrontmost\":") + (isDshFrontmost ? "true" : "false");
        out += "}";
        return out;
    }
};

struct PasteResult {
    bool ok;
    std::string mode;
    std::string error;
};

class WinClipboardAndContext {
    // EmptyClipboard requires a real owner for subsequent SetClipboardData.
    struct ClipboardLock {
        bool open = false;
        explicit ClipboardLock(HWND owner) {
            for (int attempt = 0; attempt < 6; ++attempt) {
                if (OpenClipboard(owner)) { open = true; break; }
                Sleep(12);
            }
        }
        ~ClipboardLock() { if (open) CloseClipboard(); }
    };

    static DWORD windowPid(HWND window) {
        DWORD pid = 0;
        if (window) GetWindowThreadProcessId(window, &pid);
        return pid;
    }

    static bool readText(std::wstring &text) {
        HANDLE data = GetClipboardData(CF_UNICODETEXT);
        if (!data) return false;
        const auto *ptr = static_cast<const wchar_t *>(GlobalLock(data));
        if (!ptr) return false;
        const auto *end = ptr + GlobalSize(data) / sizeof(wchar_t);
        text.assign(ptr, std::find(ptr, end, L'\0'));
        GlobalUnlock(data);
        return true;
    }

    static bool writeData(UINT format, const void *data, size_t bytes) {
        if (!format) return false;
        HGLOBAL mem = GlobalAlloc(GMEM_MOVEABLE, bytes);
        if (!mem) return false;
        if (void *dst = GlobalLock(mem)) {
            std::memcpy(dst, data, bytes);
            GlobalUnlock(mem);
            if ((format != CF_UNICODETEXT || EmptyClipboard()) && SetClipboardData(format, mem)) return true;
        }
        GlobalFree(mem); // ownership transfers only on success
        return false;
    }

    static bool writeText(const std::wstring &text) {
        return writeData(CF_UNICODETEXT, text.c_str(), (text.size() + 1) * sizeof(wchar_t));
    }

    static bool restoreText(const std::wstring &saved, bool wasEmpty, DWORD probeSequence) {
        // The check and replacement run under the same clipboard lock.
        if (!probeSequence || GetClipboardSequenceNumber() != probeSequence) return false;
        if (wasEmpty) return EmptyClipboard() != FALSE;
        if (!writeText(saved)) return false;
        const DWORD yes = 1, no = 0;
        return writeData(RegisterClipboardFormatW(L"ExcludeClipboardContentFromMonitorProcessing"), &yes, sizeof(yes)) &&
               writeData(RegisterClipboardFormatW(L"CanIncludeInClipboardHistory"), &no, sizeof(no)) &&
               writeData(RegisterClipboardFormatW(L"CanUploadToCloudClipboard"), &no, sizeof(no));
    }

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
        // cmd.exe, powershell and Windows Terminal accept Ctrl+V natively; only POSIX-style terminals need Ctrl+Shift+V.
        return containsAny(low, {"mintty", "alacritty", "wezterm", "kitty", "conemu"});
    }

    static bool copyToClipboard(HWND owner, const std::string &text) {
        ClipboardLock lock(owner);
        return lock.open && writeText(utf8ToWide(text));
    }

    static INPUT makeKeyInput(WORD vk, DWORD flags) {
        INPUT in{};
        in.type = INPUT_KEYBOARD;
        in.ki.wVk = vk;
        in.ki.wScan = static_cast<WORD>(MapVirtualKeyW(vk, MAPVK_VK_TO_VSC));
        in.ki.dwFlags = flags;
        in.ki.dwExtraInfo = kSayloInjectedTag;
        return in;
    }

    // Neutralizes Windows SC_KEYMENU menu-bar activation after tapping a bare Alt key.
    static void suppressAltMenuActivation() {
        INPUT seq[2] = { makeKeyInput(0xE8, 0), makeKeyInput(0xE8, KEYEVENTF_KEYUP) };
        SendInput(2, seq, sizeof(INPUT));
    }

    static bool sendKeyChord(WORD vkKey, bool withShift) {
        // Wait briefly if the user is still lifting Right/Left Alt so apps never receive Ctrl+Alt+V.
        const auto waitEnd = GetTickCount64() + 140;
        while (((GetAsyncKeyState(VK_MENU) & 0x8000) != 0 || (GetAsyncKeyState(VK_RMENU) & 0x8000) != 0)
               && GetTickCount64() < waitEnd) {
            Sleep(10);
        }
        INPUT down[2]{};
        int nd = 0;
        down[nd++] = makeKeyInput(VK_CONTROL, 0);
        if (withShift) down[nd++] = makeKeyInput(VK_SHIFT, 0);
        if (SendInput(static_cast<UINT>(nd), down, sizeof(INPUT)) != static_cast<UINT>(nd)) return false;
        Sleep(12);

        INPUT keyDown = makeKeyInput(vkKey, 0);
        const bool okKeyDown = SendInput(1, &keyDown, sizeof(INPUT)) == 1;
        Sleep(12);

        INPUT keyUp = makeKeyInput(vkKey, KEYEVENTF_KEYUP);
        const bool okKeyUp = SendInput(1, &keyUp, sizeof(INPUT)) == 1;
        Sleep(8);

        INPUT up[2]{};
        int nu = 0;
        if (withShift) up[nu++] = makeKeyInput(VK_SHIFT, KEYEVENTF_KEYUP);
        up[nu++] = makeKeyInput(VK_CONTROL, KEYEVENTF_KEYUP);
        const bool okModsUp = SendInput(static_cast<UINT>(nu), up, sizeof(INPUT)) == static_cast<UINT>(nu);
        return okKeyDown && okKeyUp && okModsUp;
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

    static void probeActiveSelection(HWND owner, WinContext &ctx) {
        if (ctx.isSecureField || !ctx.pid) return;
        std::wstring saved;
        bool wasEmpty;
        DWORD before;
        {
            ClipboardLock lock(owner);
            if (!lock.open) return;
            wasEmpty = CountClipboardFormats() == 0;
            if (!wasEmpty && !readText(saved)) return;
            before = GetClipboardSequenceNumber();
        }
        // A sequence transition detects even a copy of identical text, without
        // writing a sentinel over the user's clipboard when nothing is selected.
        if (!before || windowPid(GetForegroundWindow()) != ctx.pid || GetClipboardSequenceNumber() != before ||
            !sendKeyChord('C', isTerminalApp(ctx.appName))) return;
        const auto deadline = GetTickCount64() + 65;
        DWORD probeSequence;
        do {
            Sleep(5);
            probeSequence = GetClipboardSequenceNumber();
        } while (probeSequence == before && GetTickCount64() < deadline);
        if (!probeSequence || probeSequence == before) return;

        std::wstring selected;
        {
            ClipboardLock lock(owner);
            if (!lock.open || GetClipboardSequenceNumber() != probeSequence ||
                windowPid(GetClipboardOwner()) != ctx.pid || windowPid(GetForegroundWindow()) != ctx.pid ||
                !readText(selected) || !restoreText(saved, wasEmpty, probeSequence)) return;
        }
        ctx.selectedText = wideToUtf8(selected);
        constexpr size_t limit = 8000;
        ctx.selectionTruncated = ctx.selectedText.size() > limit;
        if (ctx.selectionTruncated) {
            size_t end = limit;
            while ((static_cast<unsigned char>(ctx.selectedText[end]) & 0xC0) == 0x80) --end;
            ctx.selectedText.resize(end);
        }
    }

    static PasteResult pasteText(HWND owner, const std::string &text, const WinContext &ctx, DWORD targetPid) {
        const std::wstring wide = utf8ToWide(text);
        {
            ClipboardLock lock(owner);
            if (!lock.open || !writeText(wide)) return {false, "failed", "写入剪贴板失败"};
        }
        // Read sequence number AFTER CloseClipboard() (CloseClipboard synthesizes CF_TEXT/CF_LOCALE
        // and bumps the sequence counter on Windows). If a clipboard monitor bumps the counter again
        // during the brief settle window, verify the actual clipboard text before aborting.
        const DWORD sequence = GetClipboardSequenceNumber();
        Sleep(25);
        if (sequence != GetClipboardSequenceNumber()) {
            std::wstring current;
            ClipboardLock lock(owner);
            if (!lock.open || !readText(current) || current != wide) {
                return {false, "failed", "剪贴板内容已更改"};
            }
        }
        const DWORD foreground = windowPid(GetForegroundWindow());
        if (!targetPid || foreground != targetPid || (ctx.pid && targetPid != ctx.pid) ||
            !sendKeyChord('V', isTerminalApp(ctx.appName))) return {true, "clipboard", {}};
        return {true, "pasted", {}};
    }
};

} // namespace saylo
