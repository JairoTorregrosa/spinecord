// The three pieces of the board and what they share. The control task (core 1) owns the firmware core and the pins;
// the serial, network and gyro tasks (core 0) reach it only through these queues and flags.
#pragma once
#include <Arduino.h>
#include <freertos/message_buffer.h>

#include <atomic>

#include "../core/hal.h"
#include "../core/json.h"

namespace board {

/** What a task tells the core about a connection, in the order it happened. */
enum class Event : uint8_t { Connect, Line, TooLong, Closed };
struct Header {
  Event event;
  uint8_t conn;
};

/** A queue of events or lines from one task to another. */
class Mailbox {
 public:
  /** Room for `bytes` in all, and for payloads of `longest`. */
  void create(size_t bytes, size_t longest);
  /** False when it does not fit within `wait`. */
  bool post(Event event, int conn, const char* data, size_t n, TickType_t wait);
  /** The payload's length, or -1 when there is none. `data` is good until the next take, with room for one more byte. */
  int take(Header* header, char** data);

 private:
  MessageBufferHandle_t handle_ = nullptr;
  size_t item_ = 0;
  char *out_ = nullptr, *in_ = nullptr;  // one task writes and one reads
};

extern Mailbox fromSerial, toSerial, fromNet, toNet;

/** Stops the program where it is, with the reason on the serial port; the board restarts. */
[[noreturn]] void die(const char* why);

namespace serial {
void start();
/** Gives GPIO 1 and 3 up until the board restarts. */
void release();
/** Writes the provisioning to NVS (null: erases it) in the serial task: the flash is slow. */
void store(const sc::Provision* p);
sc::Progress stored();
bool load(sc::Provision* p);
}  // namespace serial

namespace net {
/** Joins the network of `p` and listens on TCP; with an empty ssid the radio stays off. */
void start(const sc::Provision& p);
/** Leaves the network and starts again with `p`, once the core has closed every connection. */
void restart(const sc::Provision& p);
void close(int conn);
sc::Wifi wifi(char ip[16]);
}  // namespace net

namespace gyro {
void start();
/** Takes the I2C pins and looks for the sensors of `config`. */
void open(const sc::Config& config);
/** Gives the pins back; true when the task let go of them. */
bool close();
sc::Progress probe(int sensor);
bool sample(int sensor, sc::GyroSample* out);
}  // namespace gyro

}  // namespace board
