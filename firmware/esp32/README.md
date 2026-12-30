# ESP32 firmware

One program for any small robot built on an ESP32: up to 4 DC motors with encoders on DRV8833-type drivers, HC-SR04 and MPU6050 sensors, buttons, analog inputs and a battery voltage. No pin is compiled in. The computer sends the wiring from the robot file when it connects, the board checks every pin and then takes them. `PROTOCOL.md` is what it speaks, over Wi-Fi (TCP) and over USB.

**No real board has run this firmware.** Its logic is tested on a computer with a fake robot, `hal_esp32/` with a simulated board, and the built program starts and answers on its serial port in the QEMU emulator. Wi-Fi has not run on the chip at all, not even in the emulator, and no motor, encoder or sensor has been connected to it. Take the first run with that in mind: wheels off the ground, low speed, a hand on the power switch.

| Path | What it is |
| --- | --- |
| `core/` | The firmware without its board, portable C++17: JSON lines, configuration, HMAC, connections, commands, motor control, safety. No Arduino, no heap, no exceptions. |
| `core/hal.h` | What the core asks of a board. Nothing in it waits. |
| `hal_esp32/` | That board: Arduino-ESP32. The 1 kHz control task runs the core on processor 1; Wi-Fi, serial and I2C have their tasks on processor 0. |
| `host/` | The same core on a computer, with a fake robot and a clock the test moves. |
| `host/board/` | `hal_esp32/` on a computer, with a simulated chip: pins, PWM, I2C, flash, sockets, tasks. |
| `conformance/` | Transcripts that say what a board answers, their runner (`run.ts`), and the tests of `host/` and `host/board/`. |

From a new board to a robot that moves: flash it, wire it, move it over USB, measure its motors, then give it a network.

## 1. Flash it

With [PlatformIO](https://platformio.org) and the board on USB, in this folder:

```
pio run -e esp32dev -t upload
```

Any board with a classic ESP32 and 4 MB of flash works as `esp32dev`. The ESP32-S3, C3 and C6 have other pins and are not supported. If the upload waits at `Connecting...`, hold the board's BOOT button until it goes on.

Check it before you wire anything. Open the serial port with `pio device monitor`, type this line and press Enter (the monitor does not show what you type):

```
{"op":"hi"}
```

The board answers `{"ev":"hi","proto":1,"fw":"0.1.0","name":"esp32","auth":false}`. Text before it is the chip's own start message.

## 2. Wire it

Disconnect the USB cable and the battery first.

| Part | Pins of the ESP32 |
| --- | --- |
| Left motor, driver inputs | 25 (`in1`), 26 (`in2`) |
| Right motor, driver inputs | 27 (`in1`), 33 (`in2`) |
| Left encoder, one channel, 20 slots | 34 |
| Right encoder, one channel, 20 slots | 35 |
| HC-SR04 | trig 23, echo 32 through a divider (see Signals); its VCC on the 5 V that feeds the ESP32, at the `5V` (`VIN`) pin, and its GND on a `GND` of the ESP32 |
| MPU6050 | SDA 21, SCL 22, on 3.3 V |

**Power.** The motors and the ESP32 are fed apart, and their grounds are joined:

- **Motors:** from the battery to `VM` of the DRV8833, which takes 2.7 to 10.8 V and about 1.5 A per motor. Choose the battery for the motors: the usual yellow gear motors are made for 3 to 6 V, and four AA cells do. Never feed a motor or `VM` from the 3.3 V or the 5 V pin of the ESP32: a motor that starts takes more than they give, and the board restarts or breaks.
- **ESP32:** on the bench, from USB. On the robot, from a power bank on its USB port, or from the battery through a converter to 5 V on its `5V` (`VIN`) pin. Use one of the two at a time: on many boards the pin and the USB port are joined. Never put the battery on the `3V3` pin.
- **Ground:** the battery's minus, the driver's `GND` and a `GND` of the ESP32 together. Without this the inputs of the driver mean nothing.
- **A switch in the battery's plus wire**, within reach. It is the only real emergency stop.

**Signals.**

- **DRV8833:** its sleep pin (`EEP`, `nSLEEP` or `SLP`) must be high (3.3 V), or no motor turns.
- **Level shifting:** the pins of an ESP32 take 3.3 V. An HC-SR04 on 5 V answers with 5 V, so its echo needs a divider (1 kΩ from echo to the pin, 2 kΩ from the pin to ground) or a level shifter. Feed the encoder modules with 3.3 V, or shift them too. Pins 34 to 39 have no pull resistors inside.
- **Pins to avoid for motors:** 0, 2, 5, 12, 14 and 15 change level or decide how the board starts while it is powered on.
- **An encoder with one channel** does not see the direction: the board takes it from the command, or from the last one while the wheel coasts. A wheel pushed by hand counts in that direction too.
- **The gyro** measures its bias each time a client connects: keep the robot still for the first second.

## 3. First motion, over USB

Put the robot on a box with **both wheels in the air** and nothing near them. Connect USB, switch the motors' power on. No wheel may move; if one does, switch off and check the driver's inputs.

The board brakes and forgets the client when it hears nothing for 1 second, which is faster than you type. So paste two lines at once into `pio device monitor`: the hello, and the command **without** its Enter. The board answers the hello in less than a second; press Enter as soon as you see that answer, and the command goes.

```
{"op":"hello","id":1,"config":{"bounds":{"max_speed_pct":30,"max_op_ms":1000},"hardware":{"motors":{"left":{"in1":25,"in2":26,"encoder":{"pin":34,"counts_per_rev":20},"rated_deg_s":1200},"right":{"in1":27,"in2":33,"encoder":{"pin":35,"counts_per_rev":20},"rated_deg_s":1200}},"sensors":{}},"pair":{"left":"left","right":"right"}}}
{"op":"command","id":2,"device":"left","command":"run_time","args":{"ms":900,"speed_pct":20}}
```

The left wheel turns for almost a second, and this comes back:

- `{"id":1,"ok":true,"result":{…}}`, the answer to the hello, with the list of devices.
- `{"id":2,"ok":true,"result":{"measured":{"degrees":216},"reason":"completed",…}}`, with your number of degrees.
- `{"ev":"watchdog"}` a second after your last line. It is normal here: nobody was talking to the board. Every try starts with the hello again.

Then the same with `"device":"right"`, and both with `"device":"pair","command":"run_pair","args":{"left_deg":180,"right_deg":180,"speed_pct":20}`. `{"op":"stop","id":9}` stops everything at any time, and needs no hello.

| What you see | What it is |
| --- | --- |
| `"code":"unauthorized"`, `say hello first` | You pressed Enter more than a second after the answer to the hello. |
| `"code":"busy"` | You pressed Enter before that answer. |
| `"code":"misconfigured"` | The message names the field of the hello that is wrong. |
| `"reason":"stalled"` and the wheel did not turn | No motor power, the driver asleep, a loose wire, something holds the wheel, or the motor needs more power to start than the board gives it: measure its `min_duty_pct` (step 4). |
| `"reason":"stalled"` and the wheel did turn | The encoder does not count: its power, its pin, the disc in its slot. The first time the wheel speeds up before it is switched off: the board takes it for a blocked one and gives it more power, once. |
| The wheel turns backward | Add `"invert":true` to that motor, or swap its two wires. Both motors must turn forward to drive the robot forward. |
| The other wheel turns | The two motors are swapped. |

## 4. Measure your motors

Two numbers describe a motor. Wheels in the air, a charged battery, the hello above with three changes: `"max_speed_pct":100`, and in both motors `"rated_deg_s":5000` (more than the motor can do, so that the board holds nothing back) and `"min_duty_pct":0`.

- **`rated_deg_s`**, the speed at full power. Run `{"ms":400,"speed_pct":100}` and then `{"ms":900,"speed_pct":100}`, each after its own hello. The difference takes the start and the brake out: `rated_deg_s` = (degrees of the second − degrees of the first) / 0.5. For example (1008 − 414) / 0.5 = 1188. A little less than your number is a good choice: a battery that runs down reaches it for longer.
- **`min_duty_pct`**, the power under which the motor does not turn. Put the `rated_deg_s` you measured in the hello first, and leave `"min_duty_pct":0`. Run `{"ms":140,"speed_pct":10}`, then 15, 20 and so on until it turns, up to 90, each after its own hello (`"ms":100` with a two-channel encoder). It is the first power that did not measure 0 degrees. In such a short run the board does not correct the power yet, so `speed_pct` is the power. Without this number the board uses 15. With a number that is too low the wheel starts late, because the board raises the power of a wheel that does not start to 60 %, and only the first time: after a `stalled` it does so again when the wheel has given a count, or after a new hello. A motor that needs more than 60 % never starts without its number.

Put both numbers in the hello, lower `max_speed_pct` again, and repeat step 3. Then the first drive on the floor: the robot in open space, `run_pair` of 180 degrees at 20 %.

## 5. Give it a network, over USB

In the serial monitor send one line. The board stores it in its own flash and never sends it back:

```
{"op":"provision","id":1,"ssid":"<your network>","password":"<its password>","token":"<a long random secret>","name":"car"}
```

The answer is `{"id":1,"ok":true,"result":{"name":"car","provisioned":true}}`. A client proves with the token that it may drive the robot, so make it random (16 to 128 characters) and keep it out of the robot file. The board then answers as `car.local`, port 8770. `{"op":"status","id":2}` says whether it joined and its address. The ESP32 joins 2.4 GHz networks only.

`{"op":"forget","id":3}` erases the credentials, and so does another `provision` with the ones before it. The password and the token are in the flash unencrypted: `forget` before you give the board away.

What the network can and cannot do:

- A client without the token cannot drive the robot or stop one that drives.
- Nothing is encrypted: whoever is on the same network can read the traffic, and could change it on its way.
- The board does not prove that it is the board. Whoever answers as `car.local` in its place is sent the wiring and can invent every answer, and by passing on what your board asks it can get your computer's proof and drive the robot. The token itself is never sent.
- Anyone on the network can keep new clients out. After 5 wrong tokens in a row the board refuses every new TCP connection for 10 seconds, yours included, and whoever sent them can go on; so can someone who only opens connections and leaves no place free. A client that is already connected keeps the robot, and the USB cable always works.

So use a network whose people you trust, not a public one. Without a network the whole protocol works over USB, and there no token is asked for.

## 6. Connect it to the server

Write a robot file from `deployments/example/robots/car.json`: your pins, wheel diameter, axle track and limits, and `address` as `<name>.local` with the name you gave it (or its IP address). Put the token, alone, in a file only you can read. Then, from the root of the repository:

```
bun apps/local/main.ts --doctor --esp32 ~/my-robot/car.json --token-file ~/car-token
bun apps/local/main.ts --print-add --esp32 ~/my-robot/car.json --token-file ~/car-token
```

The first says whether the board answers and what is wrong when it does not; the second prints the command that adds the robot to Claude Code. `--twin ~/my-robot/car.json --view` instead runs the same file against an emulated board, in a 3D page, with no robot at all.

## Safety

The motors brake when the client goes silent for 1 s or its connection closes, when a command reaches its time bound (3 s at most), and on `stop`. A wheel that is driven and gives no count gets more power for about a third of a second, up to 60 % (or `max_speed_pct` or `min_duty_pct`, when one is higher), and is then switched off: a blocked wheel pushes for a moment, and one with a broken encoder spins faster than it was told, 700 deg/s on a motor of 1200. The next tries give it no extra power until it counts again or a client says hello. If the control task hangs for 0.5 s the chip switches the motors off and restarts. `PROTOCOL.md` has the exact rules. While the board starts, its pins float for a moment and then are pulled down; a DRV8833 pulls its own inputs down too.

This is not an emergency stop. Keep a switch in the motor supply within reach.

## Test it without a board

```
bun test
```

It compiles `host/main.cpp` with the local compiler (`$CXX`, else clang++, g++ or c++) and runs every transcript, then `hal_esp32/` against the simulated chip of `host/board/`, which needs a compiler with `std::thread` (some builds of MinGW have none, and there it is skipped). Without a compiler the tests are skipped with a message; with `SPINECORD_REQUIRE_CXX=1` they fail instead. `SPINECORD_CXXFLAGS="-fsanitize=address,undefined -fno-sanitize-recover=all"` adds the sanitizers to the transcripts; the simulated chip uses them wherever the compiler has them. The host program by hand:

```
c++ -std=c++17 -o firmware-host host/main.cpp
```

On Windows with MinGW add `-static`.

What no test here covers: real timing (interrupts, the PWM's wave, I2C on a long wire), races between the chip's two processors (the simulated chip runs one task at a time), the radio, the TCP stack of the chip, and everything electrical.
