# ESP32 firmware

One program for any small robot built on an ESP32: up to 4 DC motors with encoders on DRV8833-type drivers, HC-SR04 and MPU6050 sensors, buttons, analog inputs and a battery voltage. No pin is compiled in. The computer sends the wiring from the robot file when it connects, the board checks every pin and then takes them. `PROTOCOL.md` is what it speaks, over Wi-Fi (TCP) and over USB.

| Path | What it is |
| --- | --- |
| `core/` | The firmware without its board, portable C++17: JSON lines, configuration, HMAC, connections, commands, motor control, safety. No Arduino, no heap, no exceptions. |
| `core/hal.h` | What the core asks of a board. Nothing in it waits. |
| `hal_esp32/` | That board: Arduino-ESP32. The 1 kHz control task runs the core on processor 1; Wi-Fi, serial and I2C have their tasks on processor 0. |
| `host/` | The same core on a computer, with a fake robot and a clock the test moves. |
| `conformance/` | Transcripts that say what a board answers, their runner (`run.ts`), and the test that runs them on `host/`. |

## Flash it

With [PlatformIO](https://platformio.org) and the board on USB, in this folder:

```
pio run -e esp32dev -t upload
```

Any board with a classic ESP32 and 4 MB of flash works as `esp32dev`. The ESP32-S3, C3 and C6 have other pins and are not supported.

## Give it a network, over USB

Open the serial port (`pio device monitor`) and send one line. The board stores it in its own flash and never sends it back:

```
{"op":"provision","id":1,"ssid":"<your network>","password":"<its password>","token":"<a long random secret>","name":"car"}
```

The answer is `{"id":1,"ok":true,"result":{"name":"car","provisioned":true}}`. The computer proves with the token that it may drive the robot, so make it random (16 to 128 characters) and keep it out of the robot file. The board then answers as `car.local`, port 8770. `{"op":"status","id":2}` says whether it joined and its address; `{"op":"forget","id":3}` erases everything. The ESP32 joins 2.4 GHz networks only.

What the network can and cannot do: a client without the token cannot drive the robot, but nothing is encrypted, so whoever is on the same network can read the traffic. The password and the token are in the flash unencrypted: `forget` before you give the board away.

Without a network the whole protocol works over USB, and there no token is asked for.

## Wiring of the example

| Part | Pins of the ESP32 |
| --- | --- |
| Left motor, driver inputs | 25 (`in1`), 26 (`in2`) |
| Right motor, driver inputs | 27 (`in1`), 33 (`in2`) |
| Left encoder, one channel, 20 slots | 34 |
| Right encoder, one channel, 20 slots | 35 |
| HC-SR04 | trig 23, echo 32 |
| MPU6050 | SDA 21, SCL 22, on 3.3 V |

- **DRV8833:** its sleep pin (`EEP`, `nSLEEP` or `SLP`) must be high (3.3 V), or no motor turns. Motor power goes to `VM`, and its ground is joined to the ESP32's.
- **Level shifting:** the pins of an ESP32 take 3.3 V. An HC-SR04 on 5 V answers with 5 V, so its echo needs a divider (1 kΩ from echo to the pin, 2 kΩ from the pin to ground) or a level shifter. Feed the encoder modules with 3.3 V, or shift them too. Pins 34 to 39 have no pull resistors inside.
- **A motor that turns the wrong way:** set `invert` for it in the robot file, or swap its two wires. Both motors must turn forward to drive the robot forward.
- **Pins to avoid for motors:** 0, 2, 5, 12, 14 and 15 change level or decide how the board starts while it is powered on.
- **An encoder with one channel** does not see the direction: the board takes it from the command, or from the last one while the wheel coasts. A wheel pushed by hand counts in that direction too.
- **The gyro** measures its bias each time the computer connects: keep the robot still for the first second.

## Safety

The motors brake when the client goes silent for 1 s or its connection closes, when a command reaches its time bound (3 s at most), and on `stop`. A wheel that is driven and does not turn is switched off. If the control task hangs for 0.5 s the chip switches the motors off and restarts. `PROTOCOL.md` has the exact rules. While the board starts, its pins float for a moment and then are pulled down; a DRV8833 pulls its own inputs down too.

This is not an emergency stop. Keep a switch in the motor supply within reach.

## Test it without a board

```
bun test
```

It compiles `host/main.cpp` with the local compiler (`$CXX`, else clang++, g++ or c++) and runs every transcript. Without a compiler the tests are skipped with a message; with `SPINECORD_REQUIRE_CXX=1` they fail instead. `SPINECORD_CXXFLAGS="-fsanitize=address,undefined -fno-sanitize-recover=all"` adds the sanitizers. The host program by hand:

```
c++ -std=c++17 -o firmware-host host/main.cpp
```

On Windows with MinGW add `-static`.
