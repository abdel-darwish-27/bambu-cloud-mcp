// X2D chamber previews using Studio's file transfer ABI v1
// (v02.09.02.65 FileTransferUtils.hpp and MediaPlayCtrl.cpp). No cloud profile.
#ifdef _WIN32
#include <winsock2.h>  // before windows.h (dl_compat.h)
#include <ws2tcpip.h>
#include <fcntl.h>
#include <io.h>
#pragma comment(lib, "ws2_32.lib")
#else
#include <arpa/inet.h>
#include <sys/resource.h>
#include <unistd.h>
#endif
#include "dl_compat.h"
#include <cstdint>
#include <cstring>
#include <cwchar>
#include <cstdio>
#include <cstdlib>
#include <functional>
#include <iostream>
#include <string>
#include <thread>

using Handle = void *;
struct Result {
    int ec, response_ec;
    void *json;
    const unsigned char *bytes;
    uint32_t size;
};

static void *module;
template<class T> static T symbol(const char *name) {
    auto p = dlsym(module, name);
    if (!p) quit(1);
    return reinterpret_cast<T>(p);
}

static bool write_all(int out, const unsigned char *data, uint32_t size) {
    while (size > 0) {
#ifdef _WIN32
        auto n = _write(out, data, size);
#else
        auto n = write(out, data, size);
#endif
        if (n <= 0) return false;
        data += n;
        size -= static_cast<uint32_t>(n);
    }
    return true;
}

// This is a disposable process. Never send plugin output or error strings to MCP.
static bool capture(const char *plugin, const char *profile, int out, bool watch) {
    std::string host, code;
    in_addr ip{};
    if (!std::getline(std::cin, host) || !std::getline(std::cin, code) ||
        inet_pton(AF_INET, host.c_str(), &ip) != 1 || code.empty() || code.size() > 64 ||
        code.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") != std::string::npos)
        return false;

    module = dlopen(plugin, RTLD_LAZY | RTLD_GLOBAL);
    if (!module || symbol<int (*)()>("ft_abi_version")() != 1) return false;
    auto create = symbol<int (*)(const char *, Handle *)>("ft_tunnel_create");
    auto connect = symbol<int (*)(Handle)>("ft_tunnel_sync_connect");
    auto job_create = symbol<int (*)(const char *, Handle *)>("ft_job_create");
    auto start = symbol<int (*)(Handle, Handle)>("ft_tunnel_start_job");
    auto get = symbol<int (*)(Handle, uint32_t, Result *)>("ft_job_get_result");
    auto destroy = symbol<void (*)(Result *)>("ft_job_result_destroy");
    auto release = symbol<void (*)(Handle)>("ft_job_release");
    auto shutdown = symbol<int (*)(Handle)>("ft_tunnel_shutdown");
    auto close_tunnel = symbol<void (*)(Handle)>("ft_tunnel_release");

    // Initialise the plugin before creating a tunnel. The profile starts empty.
    using Queue = std::function<void(std::function<void()>)>;
    auto agent = symbol<Handle (*)(std::string)>("bambu_network_create_agent")(profile);
    if (!agent) return false;
    symbol<int (*)(Handle, std::string)>("bambu_network_set_config_dir")(agent, profile);
    symbol<int (*)(Handle, Queue)>("bambu_network_set_queue_on_main_fn")(
        agent, [](std::function<void()> f) { std::thread(f).detach(); });
    symbol<int (*)(Handle)>("bambu_network_start")(agent);

    const auto url = "bambu:///local/" + host + "?port=6000&user=bblp&passwd=" + code;
    const char *request = R"({"cmd_type":4,"path":"mem:/26","is_mem_file":true,"target_path":""})";
    Handle tunnel = nullptr;
    if (create(url.c_str(), &tunnel) || !tunnel) return false;
    auto read_one = [&]() {
        Handle job = nullptr;
        if (job_create(request, &job) || !job) return false;
        Result r{};
        bool ok = false;
        if (!start(tunnel, job) && !get(job, 15000, &r)) {
            if (!r.ec && !r.response_ec && r.bytes && r.size >= 100 && r.size <= 8 * 1024 * 1024) {
                // One-shot callers still receive the raw JPEG. Watch reads are length-prefixed.
                const uint32_t size = htonl(r.size);
                ok = (!watch || write_all(out, reinterpret_cast<const unsigned char *>(&size), sizeof size))
                    && write_all(out, r.bytes, r.size);
            }
            destroy(&r);
        }
        release(job);
        return ok;
    };
    bool ok = !connect(tunnel);
    if (!watch) ok = ok && read_one();
    else {
        // Pull only. The parent controls the cadence and closes stdin to release the tunnel.
        std::string command;
        while (ok && std::getline(std::cin, command))
            ok = command == "next" && read_one();
    }
    shutdown(tunnel);
    close_tunnel(tunnel);
    return ok;
}

#ifdef _WIN32
// wmain: argv in UTF-16, so a profile under C:\Users\Jörg survives; the plugin takes UTF-8.
int wmain(int argc, wchar_t **wargv) {
    // no crash dialog or core: the Windows side of RLIMIT_CORE 0
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
    WSADATA wsa;
    // the JPEG goes out through a binary duplicate of stdout; never newline-translated
    _setmode(_fileno(stdout), _O_BINARY);
    int out = _dup(_fileno(stdout));
    const bool watch = argc == 4 && std::wcscmp(wargv[3], L"--watch") == 0;
    if ((argc != 3 && !watch) || out < 0 || _setmode(out, _O_BINARY) == -1 || WSAStartup(MAKEWORD(2, 2), &wsa) ||
        !freopen("NUL", "w", stdout) || !freopen("NUL", "w", stderr)) return 1;
    const std::string plugin = wide_to_u8(wargv[1]), profile = wide_to_u8(wargv[2]);
    const bool ok = capture(plugin.c_str(), profile.c_str(), out, watch);
    quit(_close(out) == 0 && ok ? 0 : 1);
}
#else
int main(int argc, char **argv) {
    const rlimit limit{0, 0};
    int out = dup(STDOUT_FILENO);
    const bool watch = argc == 4 && std::strcmp(argv[3], "--watch") == 0;
    if ((argc != 3 && !watch) || out < 0 || setrlimit(RLIMIT_CORE, &limit) ||
        !freopen("/dev/null", "w", stdout) || !freopen("/dev/null", "w", stderr)) return 1;
    // The vendor agent owns background threads. Exit without static destructors.
    quit(capture(argv[1], argv[2], out, watch) ? 0 : 1);
}
#endif
