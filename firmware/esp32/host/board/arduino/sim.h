// A board made of variables, for hal_esp32/: pins with interrupts, PWM channels, I2C, flash, sockets, and FreeRTOS
// tasks that run one at a time on a clock the test moves. Only what hal_esp32/ uses, with the habits of the chip that
// it must live with (a PWM channel keeps its duty, NVS keeps what it replaced).
#pragma once
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <functional>
#include <map>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

struct arduino_panic_info_t;

namespace sim {

[[noreturn]] inline void fatal(const std::string& why) {
  printf("FAIL the simulated board: %s\n", why.c_str());
  fflush(stdout);
  _Exit(1);
}

// ---- time and tasks: the highest priority that is due runs until it waits ----
inline uint64_t now = 1000000;  // microseconds
struct Task {
  void (*run)(void*);
  std::string name;
  int priority, core;
  uint64_t wake;
};
inline std::vector<Task*> tasks;
inline Task* running = nullptr;
inline std::mutex mutex;
inline std::condition_variable turn;
inline std::multimap<uint64_t, std::function<void()>> events;  // what happens outside, at its microsecond

inline void waitFor(Task* task, std::unique_lock<std::mutex>& lock) {
  turn.wait(lock, [task] { return running == task; });
}
inline void sleepMs(uint32_t ms) {
  Task* const me = running;
  if (!me) fatal("a wait outside a task");
  std::unique_lock<std::mutex> lock(mutex);
  me->wake = now + 1000ull * (ms ? ms : 1);
  running = nullptr;
  turn.notify_all();
  waitFor(me, lock);
}
inline void create(void (*run)(void*), const char* name, int priority, int core) {
  Task* const t = new Task{run, name, priority, core, now};
  auto at = tasks.begin();
  while (at != tasks.end() && (*at)->priority >= priority) ++at;
  tasks.insert(at, t);
  std::thread([t] {
    {
      std::unique_lock<std::mutex> lock(mutex);
      waitFor(t, lock);
    }
    t->run(nullptr);
    fatal("a task returned");
  }).detach();
}
/** Lets `ms` milliseconds pass. */
inline void advance(int ms) {
  for (int i = 0; i < ms; i++) {
    const uint64_t tick = now / 1000 * 1000 + 1000;
    while (!events.empty() && events.begin()->first <= tick) {
      auto next = events.extract(events.begin());
      now = next.key();
      next.mapped()();
    }
    now = tick;
    for (Task* t : std::vector<Task*>(tasks)) {
      if (t->wake > now) continue;
      std::unique_lock<std::mutex> lock(mutex);
      running = t;
      turn.notify_all();
      waitFor(nullptr, lock);
    }
  }
}
inline void at(uint64_t us_from_here, std::function<void()> what) { events.emplace(now + us_from_here, std::move(what)); }

// ---- pins and PWM ----
struct Pin {
  int mode = 0;
  bool out = false;
  void (*isr)(void*) = nullptr;
  void* arg = nullptr;
  int channel = -1;
  uint32_t first_duty = 0;  // what the PWM showed when it took the pin
  bool written = false;     // and whether it was told another one
  int millivolts = 0;
};
inline Pin pins[40];
inline uint32_t duties[16];
inline bool channel_used[16];
inline std::function<void(int)> on_fall;  // an output went from high to low: the trigger of an HC-SR04
void set(int pin, bool high);

// ---- the rest ----
struct Mpu {
  bool present = true;
  uint8_t regs[128] = {};
  float rate = 0;
  void power() {
    memset(regs, 0, sizeof regs);
    regs[0x6B] = 0x40;  // asleep
    regs[0x75] = 0x68;
  }
};
inline std::map<std::pair<int, int>, Mpu> mpus;  // by SDA pin and address
struct Uart {
  std::string in, out;
  bool on = false;
};
inline Uart uart;
struct Flash {
  std::map<std::string, std::string> keys;
  std::string attic;  // replaced and erased values that are still in the chip
  bool broken = false, committed = true;
};
inline Flash flash;
struct Radio {
  bool touched = false, persistent = true, connected = false, left = false;
  std::string ssid, password, host, mdns;
  int reconnects = 0, begins = 0, service_port = 0;
};
inline Radio radio;
struct Socket {
  bool open = true, listener = false, peer_closed = false, shut = false, full = false;
  int port = 0;
  std::deque<int> backlog;
  std::string in, out;
};
inline std::map<int, Socket> sockets;
struct Watchdog {
  uint32_t timeout_ms = 0;
  bool panic = false;
  std::string task;
  uint64_t fed = 0, longest = 0;
};
inline Watchdog watchdog;
inline void (*panic)(arduino_panic_info_t*, void*) = nullptr;
inline bool logs = true;

}  // namespace sim
