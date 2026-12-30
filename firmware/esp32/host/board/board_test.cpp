// hal_esp32/ on this computer: the whole program, from setup() on, with a board made of variables (arduino/). Prints
// one line per check; the exit code says whether all held.
#include <Arduino.h>

#include "../../core/config.cpp"
#include "../../core/core.cpp"
#include "../../core/gyro.cpp"
#include "../../core/json.cpp"
#include "../../core/sha256.cpp"
#include "../../core/wheel.cpp"
#include "../../hal_esp32/board.h"

void setup();

void sim::set(int pin, bool high) {
  uint32_t& bank = pin < 32 ? GPIO.in : GPIO.in1.val;
  const uint32_t bit = 1u << (pin & 31);
  if (((bank & bit) != 0) == high) return;
  bank = high ? bank | bit : bank & ~bit;
  if (pins[pin].isr) pins[pin].isr(pins[pin].arg);
}

namespace {
using std::string;
using std::vector;

int failures = 0;
void check(bool ok, const string& what) {
  printf("%s %s\n", ok ? "ok  " : "FAIL", what.c_str());
  if (!ok) failures++;
}
bool has(const string& text, const string& part) { return text.find(part) != string::npos; }

/** Beats the heart of the serial client while the time passes, and returns what the board said meanwhile. */
string cable(int ms) {
  for (; ms > 0; ms -= 100) {
    sim::uart.in += "{\"op\":\"hb\"}\n";
    sim::advance(std::min(ms, 100));
  }
  string out;
  out.swap(sim::uart.out);
  return out;
}
/** A line on the cable, and everything the board says in the time after it. */
string ask(const string& line, int ms = 20) {
  sim::uart.in += line + "\n";
  return cable(ms);
}
string read(const string& device) { return ask("{\"op\":\"read\",\"id\":7,\"device\":\"" + device + "\"}"); }

constexpr const char* kMotors =
    R"("left":{"in1":25,"in2":26,"encoder":{"pin":34,"counts_per_rev":20},"rated_deg_s":1200},)"
    R"("right":{"in1":27,"in2":33,"encoder":{"a":35,"b":13,"counts_per_rev":1440},"rated_deg_s":1200})";
constexpr const char* kSensors =
    R"("front":{"type":"hc-sr04","trig":23,"echo":32},"gyro":{"type":"mpu6050","sda":21,"scl":22},)"
    R"("bumper":{"type":"digital","pin":4,"pull":"up"},"light":{"type":"analog","pin":36})";
string config(const string& motors = kMotors, const string& sensors = kSensors,
              const string& heading = R"(,"heading":"gyro")") {
  return R"({"bounds":{"max_speed_pct":60,"max_op_ms":3000},"hardware":{"motors":{)" + motors + R"(},"sensors":{)" +
         sensors + R"(},"battery":{"pin":39,"ratio":3,"low_v":6}},"pair":{"left":"left","right":"right"})" + heading + "}";
}
string hello(const string& conf, const string& mac = "") {
  return R"({"op":"hello","id":1,"mac":")" + mac + R"(","config":)" + conf + "}";
}
bool low(int pin) { return sim::pins[pin].channel >= 0 && sim::duties[sim::pins[pin].channel] == 0; }
bool full(int pin) { return sim::pins[pin].channel >= 0 && sim::duties[sim::pins[pin].channel] == 1024; }

// ---- an HC-SR04: what its echo does after a ping ----
enum class Echoes { Object, Nothing, Dead, Clone };
Echoes sonar = Echoes::Object;
void listen(int pin) {
  if (pin != 23 || sonar == Echoes::Dead) return;
  if (GPIO.in1.val & 1) return;  // busy: a ping while the echo is high is not heard
  const uint64_t width = sonar == Echoes::Object ? 40 * 58 : sonar == Echoes::Nothing ? 38000 : 65000;
  sim::at(450, [] { sim::set(32, true); });
  sim::at(450 + width, [] { sim::set(32, false); });
}

void boot() {
  sim::mpus[{21, 0x68}].power();
  sim::mpus[{21, 0x68}].rate = 1.5f;
  sim::on_fall = listen;
  sim::set(34, true);  // a disc that rests with a slot open
  sim::set(4, true);   // a button that is not pressed
  for (uint32_t& duty : sim::duties) duty = 700;  // as a restart may leave the PWM
  setup();
  bool pulled = true;
  for (const int pin : {25, 26, 27, 33, 23, 21, 4, 14}) pulled = pulled && sim::pins[pin].mode == INPUT_PULLDOWN;
  check(pulled, "at boot every free pin is an input pulled down");
  check(sim::watchdog.timeout_ms == 500 && sim::watchdog.panic, "a hang of 500 ms restarts the board");
  check(!sim::logs, "no log line can land inside an answer");
  bool apart = true;
  for (const sim::Task* t : sim::tasks) apart = apart && (t->core == 1) == (t->name == "control");
  check(apart && sim::tasks.front()->name == "control", "the control task is alone on its processor and first in line");
  sim::advance(50);
  check(sim::watchdog.task == "control" && sim::watchdog.longest <= 1000, "the control task feeds the watchdog every ms");
  check(!sim::radio.touched, "without a network the radio stays off");
  check(has(ask(R"({"op":"hi"})"), R"("ev":"hi")"), "serial answers");
  const string status = ask(R"({"op":"status","id":1})");
  check(has(status, R"("wifi":"off")") && has(status, R"("provisioned":false)"), "status without a network");
}

void helloAndPins() {
  const string ready = ask(hello(config()), 900);
  check(has(ready, R"("ok":true)") && !has(ready, "error"), "hello finds every device");
  bool all = true;
  for (const int pin : {25, 26, 27, 33}) all = all && low(pin);
  check(all, "a hello leaves the inputs of the drivers low");
  check(sim::pins[4].mode == INPUT_PULLUP && sim::pins[34].mode == INPUT, "pull resistors as configured");

  ask(R"({"op":"command","id":2,"device":"pair","command":"brake"})");
  check(full(25) && full(26) && full(27) && full(33), "a brake holds both inputs high");
  ask(hello(config()), 900);
  bool clean = true;
  for (const int pin : {25, 26, 27, 33}) clean = clean && sim::pins[pin].first_duty == 0 && low(pin);
  check(clean, "the PWM takes the pins at duty 0 after a brake");
}

void encoders() {
  check(has(read("left"), R"("position_deg","value":0)"), "a disc that rests with a slot open is no count");
  ask(R"({"op":"command","id":2,"device":"left","command":"run_time","args":{"ms":1000,"speed_pct":40}})", 10);
  sim::advance(1);
  check(full(25) && !full(26) && !low(26), "forward: one input high, the other pulses");
  for (int i = 0; i < 5; i++) {
    sim::at(7500 + 15000 * i, [] { sim::set(34, false); });
    sim::at(15000 + 15000 * i, [] { sim::set(34, true); });
    // the edge bounces
    sim::at(15050 + 15000 * i, [] { sim::set(34, false); });
    sim::at(15100 + 15000 * i, [] { sim::set(34, true); });
  }
  sim::advance(90);
  sim::uart.out.clear();
  check(has(read("left"), R"("position_deg","value":90)"), "five slots are five counts, bounces and all");
  ask(R"({"op":"stop","id":3})", 200);
  check(full(25) && full(26), "stop brakes");

  const auto turn = [](int steps, int first, int second) {
    // four edges a cycle; a pulse of each channel, one ahead of the other
    for (int i = 0; i < steps; i++) {
      const int pin = i % 2 ? second : first;
      const bool high = i % 4 < 2;
      sim::at(250 + 250 * i, [pin, high] { sim::set(pin, high); });
    }
    sim::advance(steps / 4 + 2);
  };
  turn(40, 35, 13);
  check(has(read("right"), R"("position_deg","value":10)"), "two channels, a first: forward");
  turn(80, 13, 35);
  check(has(read("right"), R"("position_deg","value":-10)"), "two channels, b first: backward");

  // at the next hello the other way around: the disc rests with its slot closed
  sim::set(34, false);
  ask(hello(config()), 900);
  for (int i = 0; i < 5; i++) {
    sim::at(7500 + 15000 * i, [] { sim::set(34, true); });
    sim::at(15000 + 15000 * i, [] { sim::set(34, false); });
  }
  cable(100);
  check(has(read("left"), R"("position_deg","value":90)"), "and five from a slot that was closed");
  // two channels rest in each of their four states in turn; four steps forward are one degree
  const auto step = [](int i) { sim::set(i % 2 ? 13 : 35, i % 4 < 2); };
  for (int rest = 0; rest < 4; rest++) {
    ask(hello(config()), 900);
    for (int i = 0; i < 4; i++) sim::at(1000 + 1000 * i, [=] { step(rest + i); });
    cable(100);
    check(has(read("right"), R"("position_deg","value":1})"), "the first step from any rest is a count");
    step(rest);
  }
  sim::set(34, true);
}

void ultrasonic() {
  cable(200);
  check(has(read("front"), R"("value":40)"), "an object at 40 cm");
  sonar = Echoes::Nothing;
  cable(200);
  check(has(read("front"), R"("absent":true)"), "an echo of 38 ms is open space");
  sonar = Echoes::Clone;
  bool dead = false;
  for (int i = 0; i < 30; i++) dead = dead || !has(read("front"), R"("absent":true)");
  check(!dead, "an echo still high at the next ping is open space, not a broken wire");
  sonar = Echoes::Dead;
  cable(300);
  check(has(read("front"), "echo pin does not move"), "an echo pin that never rises is an error");
  sim::set(32, true);
  cable(400);
  const string stuck = read("front");
  check(has(stuck, "echo pin does not move") && !has(stuck, "absent"), "an echo pin stuck high is an error, not open space");
  sim::set(32, false);
  sonar = Echoes::Object;
  cable(200);
  check(has(read("front"), R"("value":40)"), "and works again");
  sim::set(32, true);
  const string ready = ask(hello(config(kMotors, R"("front":{"type":"hc-sr04","trig":23,"echo":32})", "")), 900);
  check(has(ready, "echo pin does not move"), "a hello lists an echo pin that is stuck high");
  sim::set(32, false);
  ask(hello(config()), 900);
}

void otherInputs() {
  check(has(read("bumper"), R"("value":false)"), "a button up");
  sim::set(4, false);
  cable(20);
  check(has(read("bumper"), R"("value":true)"), "a button pressed, on its own pin");
  sim::pins[36].millivolts = 1250, sim::pins[39].millivolts = 1900;
  check(has(read("light"), R"("value":1.25)"), "an analog pin in volts");
  const string battery = read("battery");
  check(has(battery, R"("value":5.7)") && has(battery, R"("low","value":true)"), "the battery through its divider");
}

double angle() {
  const string line = read("gyro");
  const size_t at = line.find(R"("angle_deg","value":)");
  return at == string::npos || line[at + 20] == 'n' ? NAN : atof(line.c_str() + at + 20);
}
void gyroscope() {
  sim::Mpu& chip = sim::mpus[{21, 0x68}];
  const double before = angle();
  chip.rate = 91.5f;
  cable(1000);
  chip.rate = 1.5f;
  cable(100);
  check(std::fabs(angle() - before - 90) < 2, "90 deg/s for a second is 90 degrees, without the bias");
  chip.power();
  cable(300);
  check(chip.regs[0x6B] == 1 && chip.regs[0x1B] == 0x10, "a gyro that lost its power is set up again");
  chip.present = false;
  cable(300);
  check(has(read("gyro"), "stopped answering"), "a gyro that is gone is an error");
  chip.present = true;
  cable(300);
  check(!std::isnan(angle()), "and works again");

  const string two = R"("one":{"type":"mpu6050","sda":21,"scl":22},"two":{"type":"mpu6050","sda":18,"scl":19},)"
                     R"("three":{"type":"mpu6050","sda":18,"scl":19,"address":105})";
  sim::mpus[{18, 0x68}].power();
  sim::mpus[{18, 0x68}].rate = -8.5f;
  string conf = config(kMotors, two);
  check(has(ask(hello(conf), 900), "at most 2 mpu6050"), "a third gyro is refused");
  conf = config(kMotors, R"("gyro":{"type":"mpu6050","sda":21,"scl":22},"two":{"type":"mpu6050","sda":18,"scl":19})");
  check(!has(ask(hello(conf), 900), "error"), "two gyros on two buses");
  sim::mpus[{18, 0x68}].rate = 11.5f;
  cable(500);
  sim::mpus[{18, 0x68}].rate = -8.5f;
  check(has(read("two"), R"("angle_deg","value":10)") || has(read("two"), R"("angle_deg","value":9.)"), "each its own");
  check(std::fabs(angle()) < 1, "and the first one still at rest");
  conf = config(kMotors, R"("gyro":{"type":"mpu6050","sda":21,"scl":22,"address":105})");
  check(has(ask(hello(conf), 900), "no MPU6050 answers at address 0x69"), "no chip at the address");
  check(!sim::pins[32].isr && !sim::pins[23].isr, "a hello without the ultrasonic lets go of its pins");
}

void crash() {
  ask(hello(config()), 900);
  ask(R"({"op":"command","id":2,"device":"left","command":"run_time","args":{"ms":1000,"speed_pct":40}})", 10);
  GPIO.out_w1tc = 0, GPIO.out1_w1tc.val = 0;
  for (const int pin : {25, 26, 27, 33}) GPIO.func_out_sel_cfg[pin].val = 71 + pin;
  // the registers clear one pin at a time: the last one of each bank stays in the variable
  sim::panic(nullptr, nullptr);
  bool off = true;
  for (const int pin : {25, 26, 27, 33}) off = off && GPIO.func_out_sel_cfg[pin].val == 256;
  check(off && GPIO.out_w1tc == 1u << 27 && GPIO.out1_w1tc.val == 1u << 1, "a crash takes every driver input from the PWM, low");
  ask(R"({"op":"stop","id":3})", 200);
}

// ---- the network ----
int listener() {
  for (auto& [fd, s] : sim::sockets)
    if (s.open && s.listener) return fd;
  return -1;
}
int dial() {
  static int next = 1000;
  sim::sockets[next];
  sim::sockets[listener()].backlog.push_back(next);
  return next++;
}
string macFor(const string& token, const string& hi) {
  char mac[65];
  const string nonce = hi.substr(hi.find("\"nonce\":\"") + 9, 32);
  sc::hmacSha256Hex(token.data(), token.size(), nonce.data(), nonce.size(), mac);
  return mac;
}
string heard(int fd) {
  string out;
  out.swap(sim::sockets[fd].out);
  return out;
}
/** Lets time pass with a client that beats its heart. */
void beat(int fd, int ms) {
  for (; ms > 0; ms -= 100) {
    sim::sockets[fd].in += "{\"op\":\"hb\"}\n";
    sim::advance(std::min(ms, 100));
  }
}

const string kToken = "not-a-secret-test-token";
string provisioning(const string& suffix) {
  return R"({"op":"provision","id":5,"ssid":"example)" + suffix + R"(","password":"example-password)" + suffix +
         R"(","token":")" + kToken + suffix + R"(","name":"car"})";
}
string flashText() {
  string all = sim::flash.attic;
  for (const auto& [key, value] : sim::flash.keys) all += value;
  return all;
}

void provisioningAndFlash() {
  sim::flash.broken = true;
  check(has(ask(provisioning(""), 100), R"("code":"internal")"), "a flash that does not write is an error");
  check(!sim::radio.touched, "and nothing is joined");
  sim::flash.broken = false;
  sim::flash.attic = "example-password of an earlier firmware";
  check(has(ask(provisioning("-1"), 100), R"("provisioned":true)"), "provisioned");
  check(!has(flashText(), "earlier"), "what an earlier write left is wiped");
  check(has(ask(provisioning("-2"), 200), R"("provisioned":true)"), "provisioned again");
  check(!has(flashText(), "-1") && has(flashText(), "example-password-2"), "the flash holds only the credentials in use");
  sc::Provision loaded{};
  check(sim::flash.committed && board::serial::load(&loaded) && kToken + "-2" == loaded.token, "a restart finds them");
  check(sim::radio.ssid == "example-2" && sim::radio.password == "example-password-2" && sim::radio.host == "car", "joins");
  check(!sim::radio.persistent, "the radio library keeps no copy of the password");
  check(has(ask(R"({"op":"status","id":6})"), R"("wifi":"joining")"), "status while joining");
  cable(15500);
  check(sim::radio.reconnects == 1, "a network that is not there is asked for again after 15 s");
  sim::radio.connected = true;
  cable(100);
  const string on = ask(R"({"op":"status","id":6})");
  check(has(on, R"("wifi":"on")") && has(on, R"("ip":"192.0.2.10")"), "status on the network");
  check(sim::radio.mdns == "car" && sim::radio.service_port == 8770, "announced by mDNS");
  check(listener() >= 0 && sim::sockets[listener()].port == 8770, "listens on port 8770");
}

void network() {
  const string token = kToken + "-2";
  const int a = dial();
  cable(50);
  const string hi = heard(a);
  check(has(hi, R"("name":"car")") && has(hi, R"("auth":true)"), "a TCP client is greeted");
  const string line = hello(config(), macFor(token, hi)) + "\n";
  // the line comes in pieces
  sim::sockets[a].in = line.substr(0, 300);
  sim::advance(30);
  sim::sockets[a].in += line.substr(300);
  sim::advance(900);
  const string ready = heard(a);
  check(has(ready, R"("id":1,"ok":true)") && ready.back() == '\n', "its hello is answered, whole");

  const int b = dial(), c = dial(), d = dial();
  beat(a, 100);
  check(has(heard(b), "nonce") && has(heard(c), "nonce"), "two more may wait for their hello");
  check(!sim::sockets[d].open && sim::sockets[d].out.empty(), "a fourth connection is closed");
  sim::sockets[b].in += hello(config(), string(64, '0')) + "\n";
  beat(a, 100);
  check(has(heard(b), "unauthorized") && !sim::sockets[b].open && sim::sockets[b].shut, "a wrong mac hears why, then is closed");
  const int e = dial();
  beat(a, 100);
  check(has(heard(e), "nonce"), "and its place is free");

  sim::sockets[a].in += R"({"op":"command","id":2,"device":"left","command":"run_time","args":{"ms":2000,"speed_pct":40}})" "\n";
  sim::advance(20);
  check(full(25) && !full(26), "it drives");
  sim::sockets[a].peer_closed = true;
  sim::advance(20);
  check(full(25) && full(26) && !sim::sockets[a].open, "a client that hangs up leaves the motors braked");

  sim::sockets[c].in += "not json\n";
  sim::advance(20);
  check(has(heard(c), "unauthorized") && !sim::sockets[c].open, "a first line that is no hello");

  const int f = dial();
  sim::advance(50);
  sim::sockets[f].in += hello(config(), macFor(token, heard(f))) + "\n";
  sim::advance(900);
  check(has(heard(f), R"("ok":true)"), "the next client is served");
  sim::sockets[f].in += R"({"op":"command","id":2,"device":"left","command":"run_time","args":{"ms":2000,"speed_pct":40}})" "\n";
  sim::advance(20);
  sim::sockets[f].full = true;  // it stops reading, and goes on talking
  beat(f, 100);
  sim::sockets[e].in += "x\n";
  sim::advance(400);
  check(!sim::sockets[f].open && full(25) && full(26), "a client that does not read is closed, the motors braked");
  sim::advance(100);
  check(!sim::sockets[e].open && has(heard(e), "unauthorized"), "and does not keep the others from their answers");

  const int g = dial();
  sim::advance(50);
  sim::sockets[g].in += hello(config(), macFor(token, heard(g))) + "\n";
  sim::advance(900);
  sim::sockets[g].in += R"({"op":"command","id":2,"device":"left","command":"run_time","args":{"ms":3000,"speed_pct":40}})" "\n";
  sim::advance(100);
  const bool ran = full(25) && !full(26);
  sim::advance(1000);
  const string last = heard(g);
  check(ran && has(last, "\"stalled\"") && has(last, "watchdog") && !sim::sockets[g].open, "a silent client: the watchdog, then closed");
}

void forget() {
  const int fd = listener();
  check(has(ask(R"({"op":"forget","id":5})", 200), R"("provisioned":false)"), "forget");
  check(flashText().empty() || !has(flashText(), "example"), "forget leaves no credential in the flash");
  sc::Provision loaded{};
  check(sim::flash.committed && !board::serial::load(&loaded), "a restart finds nothing");
  check(!sim::sockets[fd].open && listener() < 0 && sim::radio.left && sim::radio.mdns.empty(), "forget leaves the network");
}

void uartPins() {
  // a board with its left motor on the pins of the serial port: only for a client on the network
  ask(provisioning("-3"), 200);
  sim::radio.connected = true;
  sim::advance(100);
  const int a = dial();
  sim::advance(50);
  string motors = kMotors;
  motors.replace(motors.find("\"in1\":25"), 8, "\"in1\":1");
  sim::uart.out.clear();
  sim::sockets[a].in += hello(config(motors), macFor(kToken + "-3", heard(a))) + "\n";
  sim::advance(900);
  check(has(heard(a), "GPIO 1 is the USB serial port") && !sim::uart.on && low(1), "a motor on GPIO 1 takes the serial port off");
}
}  // namespace

int main() {
  setvbuf(stdout, nullptr, _IONBF, 0);
  boot();
  helloAndPins();
  encoders();
  ultrasonic();
  otherInputs();
  gyroscope();
  crash();
  provisioningAndFlash();
  network();
  forget();
  uartPins();
  check(sim::watchdog.longest <= 60000, "the control task never waited longer than a hello may take");
  printf("%d failed\n", failures);
  fflush(stdout);
  _Exit(failures ? 1 : 0);  // the tasks never end
}
