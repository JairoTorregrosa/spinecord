// The board: pins, interrupts and the control task.
#include "board.h"

#include <esp_log.h>
#include <esp_random.h>
#include <esp_task_wdt.h>
#include <esp_timer.h>
#include <soc/gpio_sig_map.h>
#include <soc/gpio_struct.h>

#include "../core/core.h"

namespace board {
namespace {
using namespace sc;

constexpr int kPwmHz = 20000;  // above hearing, within what a DRV8833 follows
constexpr int kPwmBits = 10;
constexpr uint32_t kHangMs = 500;  // a control task that does not run for this long restarts the board
constexpr uint64_t kEchoStartUs = 5000, kEchoMaxUs = 40000;
constexpr uint64_t kEchoStuckUs = 250000;  // no sensor holds its echo this long: the pin is stuck

// Pins that a motor driver may hang from and that no boot function needs: pulled down until a hello says what they are.
constexpr uint8_t kFreePins[] = {4, 5, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 32, 33};

struct EncoderPins {
  portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
  uint8_t a = 0, b = 0;
  bool quadrature = false;
  SingleEncoder single;
  QuadratureEncoder quad;
} encoders[kMaxMotors];

struct EchoPin {
  portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
  uint8_t pin = 0;
  bool waiting = false;
  bool late = false;  // the echo of the ping before was not over when this one was sent
  uint64_t asked = 0, rose = 0, fell = 0, changed = 0;
} echoes[kMaxSensors];

inline __attribute__((always_inline)) bool pinHigh(uint8_t pin) {
  return pin < 32 ? GPIO.in >> pin & 1 : GPIO.in1.val >> (pin - 32) & 1;
}

void IRAM_ATTR onEncoder(void* arg) {
  EncoderPins& e = *static_cast<EncoderPins*>(arg);
  portENTER_CRITICAL_ISR(&e.mux);
  const uint64_t now = static_cast<uint64_t>(esp_timer_get_time());
  if (e.quadrature) e.quad.edge(pinHigh(e.a), pinHigh(e.b), now);
  else e.single.edge(pinHigh(e.a), now);
  portEXIT_CRITICAL_ISR(&e.mux);
}

void IRAM_ATTR onEcho(void* arg) {
  EchoPin& e = *static_cast<EchoPin*>(arg);
  portENTER_CRITICAL_ISR(&e.mux);
  const uint64_t now = static_cast<uint64_t>(esp_timer_get_time());
  e.changed = now;
  if (e.waiting) {
    if (pinHigh(e.pin)) e.rose = now;
    else if (e.rose) e.fell = now, e.waiting = false;
  }
  portEXIT_CRITICAL_ISR(&e.mux);
}

// The inputs of the motor drivers, for the panic handler: a hang or a crash must not leave them as they were.
DRAM_ATTR uint8_t motorPins[2 * kMaxMotors];
DRAM_ATTR volatile int motorPinCount = 0;

/** Runs before a crash is printed; the task watchdog ends here too. The PWM would go on by itself. */
void IRAM_ATTR motorsOff(arduino_panic_info_t*, void*) {
  for (int i = 0; i < motorPinCount; i++) {
    const uint8_t pin = motorPins[i];
    GPIO.func_out_sel_cfg[pin].val = SIG_GPIO_OUT_IDX;  // the pin follows its own bit and no longer the PWM
    if (pin < 32) GPIO.out_w1tc = 1u << pin;
    else GPIO.out1_w1tc.val = 1u << (pin - 32);
  }
}

class Board final : public Hal {
 public:
  uint64_t nowUs() override { return static_cast<uint64_t>(esp_timer_get_time()); }
  void random(uint8_t* out, size_t n) override { esp_fill_random(out, n); }

  bool send(int conn, const char* line, size_t n) override {
    return (conn == kSerial ? toSerial : toNet).post(Event::Line, conn, line, n, 0);
  }
  void close(int conn) override { net::close(conn); }

  void begin(const Config& config) override {
    c_ = config;
    if (c_.uart_pins) serial::release();
    for (int i = 0; i < c_.motors; i++) {
      const MotorConfig& m = c_.motor[i];
      for (const uint8_t pin : {m.in1, m.in2}) {
        digitalWrite(pin, LOW);
        pinMode(pin, OUTPUT);
        digitalWrite(pin, LOW);
        if (!ledcAttach(pin, kPwmHz, kPwmBits)) die("no PWM channel");
        ledcWrite(pin, 0);
        motorPins[motorPinCount] = pin;
        motorPinCount = motorPinCount + 1;
      }
      EncoderPins& e = encoders[i];
      e.a = m.a, e.b = m.b, e.quadrature = m.quadrature;
      pinMode(m.a, INPUT);
      if (m.quadrature) pinMode(m.b, INPUT);
      e.single.begin(m.edges, glitchUs(m.rated_deg_s, m.counts_per_turn, m.edges), pinHigh(m.a));
      e.quad.begin(pinHigh(m.a), pinHigh(m.b));
      attachInterruptArg(m.a, onEncoder, &e, CHANGE);
      if (m.quadrature) attachInterruptArg(m.b, onEncoder, &e, CHANGE);
    }
    for (int i = 0; i < c_.sensors; i++) {
      const SensorConfig& s = c_.sensor[i];
      if (s.type == SensorConfig::Type::Ultrasonic) {
        digitalWrite(s.pin, LOW);
        pinMode(s.pin, OUTPUT);
        pinMode(s.pin2, INPUT);
        echoes[i].pin = s.pin2;
        echoes[i].waiting = false;
        echoes[i].changed = nowUs();
        attachInterruptArg(s.pin2, onEcho, &echoes[i], CHANGE);
      }
      if (s.type == SensorConfig::Type::Touch)
        pinMode(s.pin, s.pull == SensorConfig::Pull::Up     ? INPUT_PULLUP
                       : s.pull == SensorConfig::Pull::Down ? INPUT_PULLDOWN
                                                            : INPUT);
    }
    gyro::open(c_);
    open_ = true;
  }

  bool end() override {
    const bool gyroClosed = gyro::close();
    if (!open_) return gyroClosed;
    // a PWM channel keeps its duty for whoever takes it next, so it goes to 0 while it still runs: the gyro's task takes
    // a tick or more to close, and a period of the PWM is much shorter
    for (int i = 0; i < c_.motors; i++) drive(i, 0, 0);
    if (!gyroClosed) return false;
    open_ = false;
    motorPinCount = 0;
    for (int i = 0; i < c_.motors; i++) {
      const MotorConfig& m = c_.motor[i];
      for (const uint8_t pin : {m.in1, m.in2}) {
        ledcDetach(pin);
        pinMode(pin, INPUT_PULLDOWN);
      }
      detachInterrupt(m.a);
      if (m.quadrature) detachInterrupt(m.b);
    }
    for (int i = 0; i < c_.sensors; i++) {
      const SensorConfig& s = c_.sensor[i];
      if (s.type != SensorConfig::Type::Ultrasonic) continue;
      pinMode(s.pin, INPUT_PULLDOWN);
      detachInterrupt(s.pin2);
    }
    return true;
  }

  void drive(int motor, float in1, float in2) override {
    const MotorConfig& m = c_.motor[motor];
    constexpr float full = 1 << kPwmBits;
    ledcWrite(m.in1, static_cast<uint32_t>(in1 * full + 0.5f));
    ledcWrite(m.in2, static_cast<uint32_t>(in2 * full + 0.5f));
  }

  EncoderCount encoder(int i) override {
    EncoderPins& e = encoders[i];
    portENTER_CRITICAL(&e.mux);
    if (!e.quadrature) e.single.settle(static_cast<uint64_t>(esp_timer_get_time()));
    const EncoderCount count = e.quadrature ? e.quad.read() : e.single.read();
    portEXIT_CRITICAL(&e.mux);
    return count;
  }

  void ping(int i) override {
    EchoPin& e = echoes[i];
    const uint8_t trig = c_.sensor[i].pin;
    portENTER_CRITICAL(&e.mux);
    e.waiting = true, e.late = pinHigh(e.pin), e.asked = nowUs(), e.rose = e.fell = 0;
    portEXIT_CRITICAL(&e.mux);
    digitalWrite(trig, HIGH);
    delayMicroseconds(10);
    digitalWrite(trig, LOW);
  }

  bool echo(int i, Echo* out) override {
    EchoPin& e = echoes[i];
    portENTER_CRITICAL(&e.mux);
    const uint64_t asked = e.asked, rose = e.rose, fell = e.fell;
    const bool high = pinHigh(e.pin), late = e.late;
    const uint64_t changed = e.changed;
    portEXIT_CRITICAL(&e.mux);
    if (!asked) return false;
    const uint64_t now = nowUs(), age = now - asked;
    if (fell) *out = {Echo::Kind::Pulse, static_cast<uint32_t>(fell - rose)};
    else if (high && now > changed + kEchoStuckUs) *out = {Echo::Kind::Dead, 0};
    else if (high && !rose && late) return false;  // it never rose for this ping: stuck, or soon low
    else if (!rose && !high && !late && age > kEchoStartUs) *out = {Echo::Kind::Dead, 0};
    else if (age > kEchoMaxUs) *out = {Echo::Kind::Absent, 0};  // high: still listening for an object far away
    else return false;
    portENTER_CRITICAL(&e.mux);
    e.waiting = false, e.asked = 0;
    portEXIT_CRITICAL(&e.mux);
    return true;
  }

  Progress gyroProbe(int sensor) override { return gyro::probe(sensor); }
  bool gyroSample(int sensor, GyroSample* out) override { return gyro::sample(sensor, out); }
  bool level(int sensor) override { return pinHigh(c_.sensor[sensor].pin); }
  float volts(int sensor) override { return static_cast<float>(analogReadMilliVolts(c_.sensor[sensor].pin)) / 1000; }
  float batteryVolts() override { return static_cast<float>(analogReadMilliVolts(c_.battery_pin)) / 1000; }

  void store(const Provision* p) override {
    storing_ = p ? *p : Provision{};
    serial::store(p);
  }
  Progress stored() override {
    const Progress p = serial::stored();
    if (p == Progress::Done) net::restart(storing_);
    return p;
  }
  Wifi wifi(char ip[16]) override { return net::wifi(ip); }

 private:
  Config c_{};
  Provision storing_{};
  bool open_ = false;  // the pins of c_ are taken
};

Board hal;
Core core(&hal);
Provision atBoot{};

void take(Mailbox& from) {
  // two a tick: a client that floods the board delays itself, not the control
  for (int i = 0; i < 2; i++) {
    Header h;
    char* text;
    const int n = from.take(&h, &text);
    if (n < 0) return;
    if (h.event == Event::Connect) core.onConnect(h.conn);
    if (h.event == Event::Line) core.onLine(h.conn, text, static_cast<size_t>(n));
    if (h.event == Event::TooLong) core.onTooLong(h.conn);
    if (h.event == Event::Closed) core.onClosed(h.conn);
  }
}

void control(void*) {
  if (esp_task_wdt_add(nullptr) != ESP_OK) die("no task watchdog for the control task");
  core.begin(atBoot);
  TickType_t last = xTaskGetTickCount();
  for (;;) {
    vTaskDelayUntil(&last, pdMS_TO_TICKS(1));
    esp_task_wdt_reset();
    take(fromSerial);
    take(fromNet);
    core.tick();
  }
}
}  // namespace

void Mailbox::create(size_t bytes, size_t longest) {
  item_ = sizeof(Header) + longest;
  handle_ = xMessageBufferCreate(bytes);
  out_ = static_cast<char*>(malloc(item_));
  in_ = static_cast<char*>(malloc(item_ + 1));
  if (!handle_ || !out_ || !in_) die("no memory for a queue");
}
bool Mailbox::post(Event event, int conn, const char* data, size_t n, TickType_t wait) {
  const Header h{event, static_cast<uint8_t>(conn)};
  memcpy(out_, &h, sizeof h);
  memcpy(out_ + sizeof h, data, n);
  return xMessageBufferSend(handle_, out_, sizeof h + n, wait) != 0;
}
int Mailbox::take(Header* header, char** data) {
  const size_t n = xMessageBufferReceive(handle_, in_, item_, 0);
  if (n < sizeof(Header)) return -1;
  memcpy(header, in_, sizeof(Header));
  *data = in_ + sizeof(Header);
  return static_cast<int>(n - sizeof(Header));
}

Mailbox fromSerial, toSerial, fromNet, toNet;

void die(const char* why) {
  ets_printf("spinecord: %s\n", why);
  abort();
}

void begin() {
  for (const uint8_t pin : kFreePins) pinMode(pin, INPUT_PULLDOWN);
  esp_log_level_set("*", ESP_LOG_NONE);  // a log line would land inside an answer: both leave by the same port
  set_arduino_panic_handler(motorsOff, nullptr);
  const esp_task_wdt_config_t watchdog = {.timeout_ms = kHangMs, .idle_core_mask = 0, .trigger_panic = true};
  if (esp_task_wdt_reconfigure(&watchdog) != ESP_OK) die("no task watchdog");

  if (!serial::load(&atBoot)) atBoot = Provision{};
  fromSerial.create(8192, kMaxLineIn);
  toSerial.create(12288, kMaxLineOut);
  fromNet.create(8192, kMaxLineIn);
  toNet.create(12288, kMaxLineOut);
  serial::start();
  gyro::start();
  net::start(atBoot);
  if (xTaskCreatePinnedToCore(control, "control", 8192, nullptr, configMAX_PRIORITIES - 2, nullptr, 1) != pdPASS)
    die("no memory for the control task");
}
}  // namespace board

void setup() { board::begin(); }
void loop() { vTaskDelete(nullptr); }
