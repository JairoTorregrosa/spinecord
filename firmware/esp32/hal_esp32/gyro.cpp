// MPU6050 sampling, in its own task on core 0: a bus that hangs delays this task and nothing else.
#include <Wire.h>
#include <esp_timer.h>

#include "board.h"

namespace board::gyro {
namespace {
using namespace sc;

constexpr int kPeriodMs = 4;  // 250 Hz
constexpr float kLsbPerDegS = 32.8f;
constexpr uint8_t kSampleDivider = 0x19, kFilter = 0x1A, kRange = 0x1B, kRateZ = 0x47, kPower = 0x6B, kWhoAmI = 0x75;
constexpr uint8_t kRange1000 = 0x10, kFilter44Hz = 3, kClockFromGyro = 1;

struct Chip {
  std::atomic<Progress> probe{Progress::Pending};
  bool used = false;
  TwoWire* bus = nullptr;
  uint8_t address = 0;
  QueueHandle_t samples = nullptr;
} chips[kMaxSensors];

// Closed -> Opening (control task) -> Open (this task) -> Closing (control task) -> Closed (this task)
enum class State : uint8_t { Closed, Opening, Open, Closing };
std::atomic<State> state{State::Closed};
Config config{};

bool write(const Chip& c, uint8_t reg, uint8_t value) {
  c.bus->beginTransmission(c.address);
  c.bus->write(reg);
  c.bus->write(value);
  return c.bus->endTransmission() == 0;
}
bool read(const Chip& c, uint8_t reg, uint8_t* out, size_t n) {
  c.bus->beginTransmission(c.address);
  c.bus->write(reg);
  if (c.bus->endTransmission(false) != 0 || c.bus->requestFrom(c.address, n) != n) return false;
  for (size_t i = 0; i < n; i++) out[i] = static_cast<uint8_t>(c.bus->read());
  return true;
}
bool setUp(const Chip& c) {
  return write(c, kPower, kClockFromGyro) && write(c, kFilter, kFilter44Hz) && write(c, kSampleDivider, kPeriodMs - 1) &&
         write(c, kRange, kRange1000);
}
/** A sensor that lost its power for a moment sleeps and reads 0: that is not a robot at rest. */
bool configured(const Chip& c) {
  uint8_t power, range;
  return read(c, kPower, &power, 1) && read(c, kRange, &range, 1) && power == kClockFromGyro && range == kRange1000;
}

void open() {
  TwoWire* const wires[] = {&Wire, &Wire1};
  int buses = 0;
  for (int i = 0; i < config.sensors; i++) {
    Chip& c = chips[i];
    const SensorConfig& s = config.sensor[i];
    c.used = s.type == SensorConfig::Type::Gyro;
    if (!c.used) continue;
    c.bus = nullptr;
    for (int k = 0; k < i; k++)
      if (chips[k].used && config.sensor[k].pin == s.pin) c.bus = chips[k].bus;
    if (!c.bus) {
      c.bus = wires[buses++];
      if (!c.bus->begin(s.pin, s.pin2, 400000)) die("I2C does not start");
      c.bus->setTimeOut(5);
    }
    c.address = s.address;
    uint8_t who;
    // the answer is 0x68 on an MPU6050; its clones and successors answer other numbers and have the same registers
    c.probe = read(c, kWhoAmI, &who, 1) && who != 0 && who != 0xFF && setUp(c) ? Progress::Done : Progress::Failed;
  }
}

void close() {
  for (int i = 0; i < config.sensors; i++) chips[i].used = false;
  Wire.end();
  Wire1.end();
}

void run(void*) {
  TickType_t last = xTaskGetTickCount();
  for (uint32_t turn = 0;; turn++) {
    vTaskDelayUntil(&last, pdMS_TO_TICKS(kPeriodMs));
    if (state == State::Opening) open(), state = State::Open;
    if (state == State::Closing) close(), state = State::Closed;
    if (state != State::Open) continue;
    for (Chip& c : chips) {
      if (!c.used || c.probe != Progress::Done) continue;
      if (turn % 25 == 0 && !configured(c)) {
        setUp(c);
        continue;
      }
      uint8_t raw[2];
      if (!read(c, kRateZ, raw, 2)) continue;  // no sample: the core sees the silence
      const GyroSample s = {static_cast<uint64_t>(esp_timer_get_time()),
                            static_cast<float>(static_cast<int16_t>(raw[0] << 8 | raw[1])) / kLsbPerDegS};
      xQueueSend(c.samples, &s, 0);
    }
  }
}
}  // namespace

void start() {
  for (Chip& c : chips)
    if (!(c.samples = xQueueCreate(16, sizeof(GyroSample)))) die("no memory for the gyro's queue");
  if (xTaskCreatePinnedToCore(run, "gyro", 4096, nullptr, 10, nullptr, 0) != pdPASS) die("no memory for the gyro task");
}

void open(const Config& c) {
  config = c;
  for (Chip& chip : chips) {
    chip.probe = Progress::Pending;
    xQueueReset(chip.samples);
  }
  state = State::Opening;
}

bool close() {
  if (state == State::Open) state = State::Closing;
  return state == State::Closed;
}

Progress probe(int sensor) { return chips[sensor].probe; }
bool sample(int sensor, GyroSample* out) { return xQueueReceive(chips[sensor].samples, out, 0) == pdTRUE; }

}  // namespace board::gyro
