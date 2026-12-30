#pragma once
#include <algorithm>
#include <cerrno>

#include "sim.h"
#include "soc/gpio_struct.h"

#define IRAM_ATTR
#define DRAM_ATTR
#define LOW 0
#define HIGH 1
#define INPUT 0x01
#define OUTPUT 0x03
#define INPUT_PULLUP 0x05
#define INPUT_PULLDOWN 0x09
#define CHANGE 3
#define ESP_OK 0
#define pdPASS 1
#define pdTRUE 1
#define portMAX_DELAY 0xffffffffu
#define configMAX_PRIORITIES 25
#define pdMS_TO_TICKS(ms) (ms)
#define portMUX_INITIALIZER_UNLOCKED 0
#define portENTER_CRITICAL(mux) (void)(mux)
#define portEXIT_CRITICAL(mux) (void)(mux)
#define portENTER_CRITICAL_ISR(mux) (void)(mux)
#define portEXIT_CRITICAL_ISR(mux) (void)(mux)
#define ets_printf printf
using std::max;
using std::min;
using esp_err_t = int;
using portMUX_TYPE = int;
using TickType_t = uint32_t;

inline uint32_t millis() { return static_cast<uint32_t>(sim::now / 1000); }
inline void delayMicroseconds(uint32_t us) { sim::now += us; }

inline TickType_t xTaskGetTickCount() { return millis(); }
inline void vTaskDelay(TickType_t ticks) { sim::sleepMs(ticks); }
inline void vTaskDelayUntil(TickType_t* last, TickType_t ticks) {
  *last += ticks;
  sim::sleepMs(*last > millis() ? *last - millis() : 1);
}
inline void vTaskDelete(void*) { sim::fatal("a task was deleted"); }
inline int xTaskCreatePinnedToCore(void (*run)(void*), const char* name, int, void*, int priority, void*, int core) {
  sim::create(run, name, priority, core);
  return pdPASS;
}

struct SimQueue {
  size_t item, length;
  std::deque<std::string> items;
};
using QueueHandle_t = SimQueue*;
inline QueueHandle_t xQueueCreate(size_t length, size_t item) { return new SimQueue{item, length, {}}; }
inline void xQueueReset(QueueHandle_t q) { q->items.clear(); }
inline int xQueueSend(QueueHandle_t q, const void* item, TickType_t) {
  if (q->items.size() == q->length) return 0;
  q->items.emplace_back(static_cast<const char*>(item), q->item);
  return pdTRUE;
}
inline int xQueueReceive(QueueHandle_t q, void* out, TickType_t) {
  if (q->items.empty()) return 0;
  memcpy(out, q->items.front().data(), q->item);
  q->items.pop_front();
  return pdTRUE;
}

inline void pinMode(uint8_t pin, int mode) {
  sim::Pin& p = sim::pins[pin];
  if (p.channel >= 0) sim::fatal("pinMode on a pin the PWM still has");
  p.mode = mode;
}
inline void digitalWrite(uint8_t pin, int high) {
  const bool fell = sim::pins[pin].out && !high;
  sim::pins[pin].out = high != 0;
  if (fell && sim::on_fall) sim::on_fall(pin);
}
inline void attachInterruptArg(uint8_t pin, void (*isr)(void*), void* arg, int) {
  sim::pins[pin].isr = isr, sim::pins[pin].arg = arg;
}
inline void detachInterrupt(uint8_t pin) { sim::pins[pin].isr = nullptr; }
inline uint32_t analogReadMilliVolts(uint8_t pin) { return static_cast<uint32_t>(sim::pins[pin].millivolts); }

inline bool ledcAttach(uint8_t pin, uint32_t hz, uint8_t bits) {
  if (hz != 20000 || bits != 10) sim::fatal("the PWM of a motor is 20 kHz with 10 bits");
  for (int c = 0; c < 16; c++) {
    if (sim::channel_used[c]) continue;
    for (const sim::Pin& other : sim::pins)
      if (other.channel >= 0 && !other.written) sim::fatal("a pin was left at the duty its PWM channel had before");
    sim::channel_used[c] = true;
    sim::pins[pin].channel = c;
    sim::pins[pin].written = false;
    sim::pins[pin].first_duty = sim::duties[c];
    return true;
  }
  return false;
}
inline bool ledcDetach(uint8_t pin) {
  if (sim::pins[pin].channel < 0) sim::fatal("ledcDetach of a pin without PWM");
  sim::channel_used[sim::pins[pin].channel] = false;
  sim::pins[pin].channel = -1;
  return true;
}
/** The channel shows a new duty from its next period on, and only while it runs. */
inline bool ledcWrite(uint8_t pin, uint32_t duty) {
  const int c = sim::pins[pin].channel;
  if (c < 0 || duty > 1024) sim::fatal("ledcWrite to a pin without PWM, or over the full duty");
  sim::pins[pin].written = true;
  sim::at(50, [c, duty] {
    if (sim::channel_used[c]) sim::duties[c] = duty;
  });
  return true;
}

inline void set_arduino_panic_handler(void (*handler)(arduino_panic_info_t*, void*), void*) {
  sim::panic = handler;
}

class SimSerial {
 public:
  void setRxBufferSize(size_t n) { rx_ = n; }
  void setTxBufferSize(size_t) {}
  void begin(int baud) { sim::uart.on = baud == 115200 && rx_ > 2048; }
  void end() { sim::uart.on = false; }
  int available() { return static_cast<int>(sim::uart.in.size()); }
  size_t read(char* out, size_t n) {
    n = std::min(n, sim::uart.in.size());
    memcpy(out, sim::uart.in.data(), n);
    sim::uart.in.erase(0, n);
    return n;
  }
  size_t write(const char* s, size_t n) {
    if (!sim::uart.on) sim::fatal("a write to the serial port while it is off");
    sim::uart.out.append(s, n);
    return n;
  }

 private:
  size_t rx_ = 0;
};
inline SimSerial Serial;
