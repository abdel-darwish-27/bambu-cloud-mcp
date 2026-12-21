// Test harness for agent/json_fields.h: each stdin line is "<key>\t<json>", each stdout line is jstr(json, key, "<none>").
#include "../../agent/json_fields.h"
#include <iostream>

int main() {
    std::string line;
    while (std::getline(std::cin, line)) {
        auto t = line.find('\t');
        std::cout << jstr(line.substr(t + 1), line.substr(0, t), "<none>") << "\n";
    }
}
