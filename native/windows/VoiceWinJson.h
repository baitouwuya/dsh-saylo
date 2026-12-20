#pragma once

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <map>
#include <mutex>
#include <string>
#include <vector>

namespace saylo {

inline std::wstring utf8ToWide(const std::string &s) {
    if (s.empty()) return {};
    const int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (n <= 0) return {};
    std::wstring out(static_cast<size_t>(n), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), n);
    return out;
}

inline std::string wideToUtf8(const std::wstring &w) {
    if (w.empty()) return {};
    const int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
    if (n <= 0) return {};
    std::string out(static_cast<size_t>(n), '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), out.data(), n, nullptr, nullptr);
    return out;
}

inline std::string base64Encode(const uint8_t *data, size_t len) {
    static constexpr char kTbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((len + 2) / 3) * 4);
    for (size_t i = 0; i < len; i += 3) {
        const uint32_t v = (static_cast<uint32_t>(data[i]) << 16)
            | ((i + 1 < len) ? (static_cast<uint32_t>(data[i + 1]) << 8) : 0)
            | ((i + 2 < len) ? static_cast<uint32_t>(data[i + 2]) : 0);
        out.push_back(kTbl[(v >> 18) & 63]);
        out.push_back(kTbl[(v >> 12) & 63]);
        out.push_back(i + 1 < len ? kTbl[(v >> 6) & 63] : '=');
        out.push_back(i + 2 < len ? kTbl[v & 63] : '=');
    }
    return out;
}

inline std::string jsonEscape(const std::string &s) {
    std::string out;
    out.reserve(s.size() + 8);
    out.push_back('"');
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out.push_back(static_cast<char>(c));
                }
        }
    }
    out.push_back('"');
    return out;
}

// Minimal recursive-descent JSON value for the NDJSON bridge protocol.
struct JsonVal {
    enum class Kind { Null, Bool, Num, Str, Arr, Obj };
    Kind kind = Kind::Null;
    bool b = false;
    double n = 0.0;
    std::string s;
    std::vector<JsonVal> arr;
    std::map<std::string, JsonVal> obj;

    bool isObj() const { return kind == Kind::Obj; }
    bool isArr() const { return kind == Kind::Arr; }
    bool isStr() const { return kind == Kind::Str; }
    bool isBool() const { return kind == Kind::Bool; }
    bool isNum() const { return kind == Kind::Num; }
    bool isNull() const { return kind == Kind::Null; }

    const JsonVal &get(const std::string &k) const {
        static const JsonVal kNull;
        if (kind != Kind::Obj) return kNull;
        auto it = obj.find(k);
        return it == obj.end() ? kNull : it->second;
    }
    std::string str(const std::string &k, const std::string &def = {}) const {
        const auto &v = get(k);
        return v.kind == Kind::Str ? v.s : def;
    }
    bool boolean(const std::string &k, bool def = false) const {
        const auto &v = get(k);
        return v.kind == Kind::Bool ? v.b : def;
    }
};

class JsonParser {
public:
    explicit JsonParser(const std::string &src) : s_(src) {}

    bool parse(JsonVal &out) {
        skipWs();
        if (!parseVal(out)) return false;
        skipWs();
        return pos_ == s_.size();
    }

private:
    void skipWs() {
        while (pos_ < s_.size() && (s_[pos_] == ' ' || s_[pos_] == '\t' || s_[pos_] == '\r' || s_[pos_] == '\n')) {
            ++pos_;
        }
    }

    static void appendUtf8(std::string &out, uint32_t cp) {
        if (cp <= 0x7F) {
            out.push_back(static_cast<char>(cp));
        } else if (cp <= 0x7FF) {
            out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp <= 0xFFFF) {
            out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else {
            out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        }
    }

    bool parseHex4(uint32_t &out) {
        if (pos_ + 4 > s_.size()) return false;
        uint32_t v = 0;
        for (int i = 0; i < 4; ++i) {
            char c = s_[pos_++];
            v <<= 4;
            if (c >= '0' && c <= '9') v |= static_cast<uint32_t>(c - '0');
            else if (c >= 'a' && c <= 'f') v |= static_cast<uint32_t>(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') v |= static_cast<uint32_t>(c - 'A' + 10);
            else return false;
        }
        out = v;
        return true;
    }

    bool parseString(std::string &out) {
        if (pos_ >= s_.size() || s_[pos_] != '"') return false;
        ++pos_;
        out.clear();
        while (pos_ < s_.size()) {
            char c = s_[pos_++];
            if (c == '"') return true;
            if (c == '\\') {
                if (pos_ >= s_.size()) return false;
                char e = s_[pos_++];
                switch (e) {
                    case '"': out.push_back('"'); break;
                    case '\\': out.push_back('\\'); break;
                    case '/': out.push_back('/'); break;
                    case 'b': out.push_back('\b'); break;
                    case 'f': out.push_back('\f'); break;
                    case 'n': out.push_back('\n'); break;
                    case 'r': out.push_back('\r'); break;
                    case 't': out.push_back('\t'); break;
                    case 'u': {
                        uint32_t cp = 0;
                        if (!parseHex4(cp)) return false;
                        if (cp >= 0xD800 && cp <= 0xDBFF && pos_ + 6 <= s_.size() && s_[pos_] == '\\' && s_[pos_ + 1] == 'u') {
                            pos_ += 2;
                            uint32_t lo = 0;
                            if (!parseHex4(lo)) return false;
                            cp = 0x10000 + (((cp - 0xD800) << 10) | (lo - 0xDC00));
                        }
                        appendUtf8(out, cp);
                        break;
                    }
                    default: return false;
                }
            } else {
                out.push_back(c);
            }
        }
        return false;
    }

    bool parseVal(JsonVal &out) {
        skipWs();
        if (pos_ >= s_.size()) return false;
        char c = s_[pos_];
        if (c == '"') {
            out.kind = JsonVal::Kind::Str;
            return parseString(out.s);
        }
        if (c == '{') {
            ++pos_;
            out.kind = JsonVal::Kind::Obj;
            out.obj.clear();
            skipWs();
            if (pos_ < s_.size() && s_[pos_] == '}') { ++pos_; return true; }
            while (pos_ < s_.size()) {
                skipWs();
                std::string k;
                if (!parseString(k)) return false;
                skipWs();
                if (pos_ >= s_.size() || s_[pos_] != ':') return false;
                ++pos_;
                JsonVal v;
                if (!parseVal(v)) return false;
                out.obj[std::move(k)] = std::move(v);
                skipWs();
                if (pos_ < s_.size() && s_[pos_] == ',') { ++pos_; continue; }
                if (pos_ < s_.size() && s_[pos_] == '}') { ++pos_; return true; }
                return false;
            }
            return false;
        }
        if (c == '[') {
            ++pos_;
            out.kind = JsonVal::Kind::Arr;
            out.arr.clear();
            skipWs();
            if (pos_ < s_.size() && s_[pos_] == ']') { ++pos_; return true; }
            while (pos_ < s_.size()) {
                JsonVal v;
                if (!parseVal(v)) return false;
                out.arr.push_back(std::move(v));
                skipWs();
                if (pos_ < s_.size() && s_[pos_] == ',') { ++pos_; continue; }
                if (pos_ < s_.size() && s_[pos_] == ']') { ++pos_; return true; }
                return false;
            }
            return false;
        }
        if (s_.compare(pos_, 4, "true") == 0) { pos_ += 4; out.kind = JsonVal::Kind::Bool; out.b = true; return true; }
        if (s_.compare(pos_, 5, "false") == 0) { pos_ += 5; out.kind = JsonVal::Kind::Bool; out.b = false; return true; }
        if (s_.compare(pos_, 4, "null") == 0) { pos_ += 4; out.kind = JsonVal::Kind::Null; return true; }
        if (c == '-' || std::isdigit(static_cast<unsigned char>(c))) {
            const char *start = s_.c_str() + pos_;
            char *end = nullptr;
            out.n = std::strtod(start, &end);
            if (end == start) return false;
            pos_ = static_cast<size_t>(end - s_.c_str());
            out.kind = JsonVal::Kind::Num;
            return true;
        }
        return false;
    }

    const std::string &s_;
    size_t pos_ = 0;
};

inline std::string serializeJsonValue(const JsonVal &v) {
    switch (v.kind) {
        case JsonVal::Kind::Null: return "null";
        case JsonVal::Kind::Bool: return v.b ? "true" : "false";
        case JsonVal::Kind::Num: {
            char buf[64];
            if (static_cast<double>(static_cast<int64_t>(v.n)) == v.n) {
                std::snprintf(buf, sizeof(buf), "%lld", static_cast<long long>(v.n));
            } else {
                std::snprintf(buf, sizeof(buf), "%.6g", v.n);
            }
            return buf;
        }
        case JsonVal::Kind::Str: return jsonEscape(v.s);
        default: return "null";
    }
}

inline bool emitRawJsonLine(const std::string &line) {
    static std::mutex output;
    static bool failed = false;
    std::lock_guard lock(output);
    if (failed) return false;
    const std::string full = line + '\n';
    const HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    size_t offset = 0;
    while (offset < full.size()) {
        const auto count = static_cast<DWORD>(std::min<size_t>(full.size() - offset, MAXDWORD));
        DWORD written = 0;
        if (!out || out == INVALID_HANDLE_VALUE || !WriteFile(out, full.data() + offset, count, &written, nullptr) || !written) {
            // All protocol writes run on the window thread. A broken or partial
            // NDJSON stream cannot be resumed at the next message boundary.
            failed = true;
            PostQuitMessage(EXIT_FAILURE);
            return false;
        }
        offset += written;
    }
    return true;
}

} // namespace saylo
