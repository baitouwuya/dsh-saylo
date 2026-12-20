#pragma once

#include "VoiceWinClipboard.h"
#include "VoiceWinJson.h"

#include <string>
#include <vector>

namespace saylo {

struct WinModState {
    bool ctrl = false;
    bool alt = false;
    bool shift = false;
    bool super = false;
};

struct ParsedWinHotkey {
    int vk = 0;
    bool needCtrl = false;
    bool needAlt = false;
    bool needShift = false;
    bool needSuper = false;
    bool isModifierOnly = false;
    bool isDoubleTap = false;

    bool valid() const { return vk > 0; }
    bool hasChordMods() const { return needCtrl || needAlt || needShift || needSuper; }

    bool sameSingleKey(const ParsedWinHotkey &other) const {
        return valid() && other.valid() && !hasChordMods() && !other.hasChordMods() && vk == other.vk;
    }

    bool matchesDown(int code, const WinModState &mods) const {
        if (!valid() || code != vk) return false;
        if (isModifierOnly) {
            const bool otherCtrl = (code != VK_LCONTROL && code != VK_RCONTROL) && mods.ctrl;
            const bool otherAlt = (code != VK_LMENU && code != VK_RMENU) && mods.alt;
            const bool otherShift = (code != VK_LSHIFT && code != VK_RSHIFT) && mods.shift;
            const bool otherSuper = (code != VK_LWIN && code != VK_RWIN) && mods.super;
            return !otherCtrl && !otherAlt && !otherShift && !otherSuper;
        }
        return mods.ctrl == needCtrl && mods.alt == needAlt && mods.shift == needShift && mods.super == needSuper;
    }
};

inline bool isWinModifierVk(int vk) {
    return vk == VK_LCONTROL || vk == VK_RCONTROL
        || vk == VK_LMENU || vk == VK_RMENU
        || vk == VK_LSHIFT || vk == VK_RSHIFT
        || vk == VK_LWIN || vk == VK_RWIN;
}

inline int domCodeToWinVk(const std::string &code) {
    if (code == "ControlLeft") return VK_LCONTROL;
    if (code == "ControlRight") return VK_RCONTROL;
    if (code == "AltLeft") return VK_LMENU;
    if (code == "AltRight") return VK_RMENU;
    if (code == "ShiftLeft") return VK_LSHIFT;
    if (code == "ShiftRight") return VK_RSHIFT;
    if (code == "MetaLeft") return VK_LWIN;
    if (code == "MetaRight") return VK_RWIN;

    if (code == "Space") return VK_SPACE;
    if (code == "Tab") return VK_TAB;
    if (code == "CapsLock") return VK_CAPITAL;
    if (code == "Insert") return VK_INSERT;
    if (code == "Delete") return VK_DELETE;
    if (code == "Home") return VK_HOME;
    if (code == "End") return VK_END;
    if (code == "PageUp") return VK_PRIOR;
    if (code == "PageDown") return VK_NEXT;
    if (code == "Pause") return VK_PAUSE;
    if (code == "ScrollLock") return VK_SCROLL;
    if (code == "PrintScreen") return VK_SNAPSHOT;
    if (code == "Backquote") return VK_OEM_3;
    if (code == "Minus") return VK_OEM_MINUS;
    if (code == "Equal") return VK_OEM_PLUS;
    if (code == "BracketLeft") return VK_OEM_4;
    if (code == "BracketRight") return VK_OEM_6;
    if (code == "Backslash") return VK_OEM_5;
    if (code == "Semicolon") return VK_OEM_1;
    if (code == "Quote") return VK_OEM_7;
    if (code == "Comma") return VK_OEM_COMMA;
    if (code == "Period") return VK_OEM_PERIOD;
    if (code == "Slash") return VK_OEM_2;

    if (code.size() >= 2 && code.size() <= 3 && code[0] == 'F') {
        const int n = std::atoi(code.c_str() + 1);
        if (n >= 1 && n <= 20) return VK_F1 + (n - 1);
    }
    if (code.size() == 4 && code.compare(0, 3, "Key") == 0) {
        const char ch = code[3];
        if (ch >= 'A' && ch <= 'Z') return static_cast<int>(ch);
    }
    if (code.size() == 6 && code.compare(0, 5, "Digit") == 0) {
        const char ch = code[5];
        if (ch >= '0' && ch <= '9') return static_cast<int>(ch);
    }
    return 0;
}

inline ParsedWinHotkey parseWinHotkey(const std::string &name) {
    ParsedWinHotkey hk;
    if (name.empty() || name == "off") return hk;

    if (name == "f5") { hk.vk = VK_F5; return hk; }
    if (name == "right_control") { hk.vk = VK_RCONTROL; hk.isModifierOnly = true; return hk; }
    if (name == "right_option") { hk.vk = VK_RMENU; hk.isModifierOnly = true; return hk; }
    if (name == "left_option") { hk.vk = VK_LMENU; hk.isModifierOnly = true; return hk; }
    if (name == "right_command") { hk.vk = VK_RWIN; hk.isModifierOnly = true; return hk; }
    if (name == "option+space") { hk.vk = VK_SPACE; hk.needAlt = true; return hk; }
    if (name == "option+h") { hk.vk = 'H'; hk.needAlt = true; return hk; }
    if (name == "option+v") { hk.vk = 'V'; hk.needAlt = true; return hk; }
    if (name == "double_f5") { hk.vk = VK_F5; hk.isDoubleTap = true; return hk; }
    if (name == "double_right_control") { hk.vk = VK_RCONTROL; hk.isModifierOnly = true; hk.isDoubleTap = true; return hk; }
    if (name == "double_right_option") { hk.vk = VK_RMENU; hk.isModifierOnly = true; hk.isDoubleTap = true; return hk; }

    std::string raw;
    if (name.rfind("double:custom:", 0) == 0) {
        hk.isDoubleTap = true;
        raw = name.substr(14);
    } else if (name.rfind("custom:", 0) == 0) {
        raw = name.substr(7);
    } else {
        return hk;
    }

    std::vector<std::string> parts;
    size_t pos = 0;
    while (pos < raw.size()) {
        size_t next = raw.find('+', pos);
        if (next == std::string::npos) {
            parts.push_back(raw.substr(pos));
            break;
        }
        parts.push_back(raw.substr(pos, next - pos));
        pos = next + 1;
    }
    if (parts.empty()) return hk;
    const int base = domCodeToWinVk(parts.back());
    if (base <= 0) return hk;
    hk.vk = base;
    if (parts.size() == 1) {
        hk.isModifierOnly = isWinModifierVk(base);
        return hk;
    }
    for (size_t i = 0; i + 1 < parts.size(); ++i) {
        if (parts[i] == "Ctrl") hk.needCtrl = true;
        else if (parts[i] == "Alt") hk.needAlt = true;
        else if (parts[i] == "Shift") hk.needShift = true;
        else if (parts[i] == "Super") hk.needSuper = true;
    }
    return hk;
}

} // namespace saylo
