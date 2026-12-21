// Test harness for agent/json_fields.h: each stdin line is "<key>\t<json>", each stdout line is jstr(json, key, "<none>").
// "inner:<key>" reads the key from jinner(json); "inner:" alone prints jinner(json).
#include "../../agent/json_fields.h"
#include <iostream>

int main() {
    std::string line;
    while (std::getline(std::cin, line)) {
        auto t = line.find('\t');
        std::string key = line.substr(0, t), json = line.substr(t + 1);
        if (key.compare(0, 6, "inner:") == 0) { json = jinner(json); key.erase(0, 6); }
        std::cout << (key.empty() ? json : jstr(json, key, "<none>")) << "\n";
    }
}
