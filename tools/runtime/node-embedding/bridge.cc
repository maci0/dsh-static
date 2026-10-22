#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include <sys/stat.h>
#include "node.h"

extern "C" int32_t dsh_node_run(const uint8_t *entry, size_t entry_length,
                                 const uint8_t *span, size_t span_length) {
  static bool started;
  if (started || !entry || !entry_length || std::memchr(entry, 0, entry_length) ||
      !span || !span_length || span[span_length - 1]) return 1;
  started = true;
  std::vector<std::string> raw;
  for (size_t at = 0; at < span_length;) {
    const auto text = reinterpret_cast<const char *>(span + at);
    const size_t size = std::strlen(text);
    raw.emplace_back(text, size);
    at += size + 1;
  }
  if (raw.empty() || raw[0].empty()) return 1;
  struct stat script_stat;
  const bool script_entry = raw.size() > 1 && raw[1][0] == '/' &&
      (raw[1].ends_with(".js") || raw[1].ends_with(".mjs") || raw[1].ends_with(".cjs")) &&
      stat(raw[1].c_str(), &script_stat) == 0 && S_ISREG(script_stat.st_mode);
  const bool ptc_entry = raw.size() > 2 && raw[1].starts_with("--max-old-space-size=");
  if (!std::getenv("NODE_CHANNEL_FD") && !std::getenv("DSH_SUBPROCESS_RUNNER") && !script_entry && !ptc_entry) {
    raw.insert(raw.begin() + 1, {"--expose-internals", std::string(reinterpret_cast<const char *>(entry), entry_length)});
  }
  // Node/libuv requires contiguous argv storage for process.title writes.
  std::string storage;
  for (const auto &argument : raw) { storage.append(argument); storage.push_back('\0'); }
  std::vector<char *> arguments;
  size_t offset = 0;
  for (const auto &argument : raw) {
    arguments.push_back(storage.data() + offset);
    offset += argument.size() + 1;
  }
  arguments.push_back(nullptr);
  return node::Start(static_cast<int>(raw.size()), arguments.data());
}
