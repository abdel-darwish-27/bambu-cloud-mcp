// Tiny JSON field readers for the request lines the MCP sends the agent (one object per line).
// Only keys of the top-level object count: a key name inside a string value or a nested object is never read.
#pragma once
#include <algorithm>
#include <cstdlib>
#include <string>

inline std::string jstr(const std::string &j, const std::string &k, const std::string &def = "") {
    int depth = 0;  // open { and [; in valid JSON a string followed by ':' at depth 1 is a top-level key
    for (size_t p = 0; p < j.size(); p++) {
        if (j[p] == '{' || j[p] == '[') { depth++; continue; }
        if (j[p] == '}' || j[p] == ']') { depth--; continue; }
        if (j[p] != '"') continue;
        size_t s = ++p;
        while (p < j.size() && j[p] != '"') p += j[p] == '\\' ? 2 : 1;
        if (p >= j.size()) return def;
        size_t colon = j.find_first_not_of(" \t\r\n", p + 1);
        if (depth != 1 || colon == std::string::npos || j[colon] != ':' || j.compare(s, p - s, k) != 0) continue;
        for (p = colon; p < j.size() && (j[p] == ':' || j[p] == ' '); p++) {}
        if (p >= j.size()) return def;
        if (j[p] != '"') {  // number / bool
            auto e = j.find_first_of(",}", p);
            return j.substr(p, e - p);
        }
        std::string o;
        for (p++; p < j.size() && j[p] != '"'; p++) {
            if (j[p] == '\\' && p + 1 < j.size()) {
                p++;
                if (j[p] == 'n') o += '\n'; else if (j[p] == 't') o += '\t'; else o += j[p];
            } else o += j[p];
        }
        return o;
    }
    return def;
}
// From the first nested object on, or "" if there is none: {"print":{"command":..}} -> {"command":..}}
inline std::string jinner(const std::string &j) { return j.substr(std::min(j.find('{', 1), j.size())); }
inline long jnum(const std::string &j, const std::string &k, long def) {
    std::string v = jstr(j, k, "");
    return v.empty() ? def : atol(v.c_str());
}
inline bool jbool(const std::string &j, const std::string &k, bool def) {
    std::string v = jstr(j, k, "");
    return v.empty() ? def : v == "true";
}
