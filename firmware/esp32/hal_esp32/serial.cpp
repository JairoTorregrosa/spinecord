// The USB serial port and the provisioning in NVS, both slow, in one task on core 0.
#include "board.h"

#include <nvs.h>

namespace board::serial {
namespace {
using namespace sc;

constexpr const char* kSpace = "spinecord";
constexpr const char* kKey = "provision";

LineAssembler lines;
std::atomic<bool> release_{false}, released{false};
// Idle -> Asked (control task) -> Done or Failed (this task) -> Idle (control task, when it has seen it)
enum class Job : uint8_t { Idle, Asked, Done, Failed };
std::atomic<Job> job{Job::Idle};
Provision incoming{};
bool forget = false;

bool write() {
  // NVS only marks what it replaces or erases: purged, the flash holds no password and no token that is not in use
  nvs_handle_t space;
  if (nvs_open(kSpace, NVS_READWRITE, &space) != ESP_OK) return false;
  esp_err_t done = forget ? nvs_erase_key(space, kKey) : nvs_set_blob(space, kKey, &incoming, sizeof incoming);
  if (forget && done == ESP_ERR_NVS_NOT_FOUND) done = ESP_OK;
  if (done == ESP_OK) done = nvs_purge_all(space);
  if (done == ESP_OK) done = nvs_commit(space);
  nvs_close(space);
  incoming = Provision{};
  return done == ESP_OK;
}

void run(void*) {
  for (;;) {
    vTaskDelay(pdMS_TO_TICKS(1));
    if (job == Job::Asked) job = write() ? Job::Done : Job::Failed;
    if (released) continue;
    if (release_) {
      Serial.end();
      released = true;
      continue;
    }
    char in[128];
    const int n = Serial.available() ? static_cast<int>(Serial.read(in, sizeof in)) : 0;
    if (n > 0)
      lines.feed(
          in, static_cast<size_t>(n),
          [](const char* line, size_t len) { fromSerial.post(Event::Line, kSerial, line, len, portMAX_DELAY); },
          [] { fromSerial.post(Event::TooLong, kSerial, "", 0, portMAX_DELAY); });
    Header h;
    char* out;
    const int len = toSerial.take(&h, &out);
    if (len >= 0) {
      out[len] = '\n';
      Serial.write(out, static_cast<size_t>(len) + 1);
    }
  }
}
}  // namespace

void start() {
  Serial.setRxBufferSize(4096);
  Serial.setTxBufferSize(8192);
  Serial.begin(115200);
  if (xTaskCreatePinnedToCore(run, "serial", 6144, nullptr, 4, nullptr, 0) != pdPASS) die("no memory for the serial task");
}

void release() {
  release_ = true;
  // it may be in the middle of a line; the watchdog bounds this wait
  while (!released) vTaskDelay(1);
}

void store(const Provision* p) {
  forget = p == nullptr;
  incoming = p ? *p : Provision{};
  job = Job::Asked;
}

Progress stored() {
  const Job j = job;
  if (j == Job::Asked) return Progress::Pending;
  job = Job::Idle;
  return j == Job::Done ? Progress::Done : Progress::Failed;
}

bool load(Provision* p) {
  nvs_handle_t space;
  if (nvs_open(kSpace, NVS_READONLY, &space) != ESP_OK) return false;  // nothing was ever stored
  size_t n = sizeof *p;
  const bool ok = nvs_get_blob(space, kKey, p, &n) == ESP_OK && n == sizeof *p;
  nvs_close(space);
  return ok;
}

}  // namespace board::serial
