// What the core needs from a board. Every call returns at once: no bus, no echo and no socket is waited for.
#pragma once
#include <cstddef>
#include <cstdint>

#include "config.h"
#include "encoder.h"

namespace sc {

constexpr int kSerial = 0;    // connection 0 is the USB serial port; it is always there
constexpr int kMaxConns = 4;  // and up to 3 TCP connections, 1 to 3

struct Provision {
  char ssid[33];
  char password[65];
  char token[129];
  char name[32];
};

enum class Wifi { Off, Joining, On };
enum class Progress { Pending, Done, Failed };

struct Echo {
  enum class Kind { Pulse, Absent, Dead };  // Absent: no object answered. Dead: the echo pin never rose.
  Kind kind;
  uint32_t width_us;
};

struct GyroSample {
  uint64_t t_us;
  float rate_deg_s;  // about the chip's z axis, counter-clockwise positive seen from its top, bias included
};

class Hal {
 public:
  virtual uint64_t nowUs() = 0;
  virtual void random(uint8_t* out, size_t n) = 0;

  /** Queues a line (without its newline). False when the queue is full: the core then closes the connection. */
  virtual bool send(int conn, const char* line, size_t n) = 0;
  /** Closes a TCP connection once its queued lines are out. The core calls it exactly once per connection, also
   *  after the other side went away; until then the number is not used again. */
  virtual void close(int conn) = 0;

  /** Takes the pins of a valid configuration: motor inputs low first. */
  virtual void begin(const Config& config) = 0;
  /** Gives every pin back (as inputs, pulled down). Called until it returns true. */
  virtual bool end() = 0;

  /** Duty of the two inputs of a motor's driver, 0 to 1. Both 1 = brake, both 0 = coast. */
  virtual void drive(int motor, float in1, float in2) = 0;
  virtual EncoderCount encoder(int motor) = 0;
  /** Starts a measurement; echo() returns true once when it is over. */
  virtual void ping(int sensor) = 0;
  virtual bool echo(int sensor, Echo* out) = 0;
  virtual Progress gyroProbe(int sensor) = 0;
  /** Takes the oldest sample not yet taken. */
  virtual bool gyroSample(int sensor, GyroSample* out) = 0;
  virtual bool level(int sensor) = 0;
  virtual float volts(int sensor) = 0;
  virtual float batteryVolts() = 0;

  /** Stores (or, with null, forgets) the provisioning; stored() says when it is done. */
  virtual void store(const Provision* p) = 0;
  virtual Progress stored() = 0;
  virtual Wifi wifi(char ip[16]) = 0;

 protected:
  ~Hal() = default;
};

}  // namespace sc
