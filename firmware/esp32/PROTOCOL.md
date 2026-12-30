# ESP32 line protocol, version 1

One JSON object per line (UTF-8, `\n`), over TCP (port 8770) and over the board's USB serial (115200 baud). A line from the computer is at most 2048 bytes, one from the board 4096, newline not counted; a line nests at most 16 levels. Device names on the wire are local (`left`, `pair`, `gyro`); the provider adds `esp32.`. Angles: counter-clockwise positive seen from above; motor degrees are positive in the motor's own forward direction, and both motors of a pair turn forward to drive the robot forward (`invert` makes it so). Numbers from the board have at most 2 decimals.

## Opening

Board → on a TCP connect (on serial: in answer to `{"op":"hi"}`, because serial carries boot text; a serial reader skips every line that is not a JSON object):

`{"ev":"hi","proto":1,"fw":"0.1.0","name":"car","nonce":"<32 hex>","auth":true}`

On serial `auth` is false and there is no nonce: a cable is physical access. `hi` on serial changes nothing and may come at any time.

Computer → `{"op":"hello","id":1,"mac":"<hex HMAC-SHA256(token, nonce as ASCII)>","polite"?:bool,"config":CONFIG}`, the mac in lower case.

- On TCP, any first line but a hello with the right mac (a line that is not JSON and an `hb` included), or no line in 5 s: one error line, code `unauthorized` (`id` null when the line had none), then the board closes. The mac is compared in constant time. After 5 wrong macs with no right one between them, the board closes every new TCP connection at once, without a line, for 10 s. A board without a stored token refuses TCP the same way.
- On serial there is no mac and no 5 s. Before a hello, `read`, `read_many` and `command` answer `unauthorized`; `hi`, `hb`, `stop`, `provision`, `forget` and `status` are served.
- A right mac with a bad configuration answers `misconfigured`; the connection stays open for another hello, for 5 s from then.

```
CONFIG = {"bounds":{"max_speed_pct","max_op_ms"},"hardware":HW,"pair"?:{"left":name,"right":name},"heading"?:sensor name}
HW = {"motors":{name:{"in1","in2","encoder":{"pin","counts_per_rev","edges"?:1|2}|{"a","b","counts_per_rev"},"rated_deg_s","min_duty_pct"?,"invert"?}},
      "sensors":{name:{"type":"hc-sr04","trig","echo"}|{"type":"mpu6050","sda","scl","address"?,"up"?:"z"|"-z"}
                     |{"type":"digital","pin","pull"?:"up"|"down","active"?:"low"|"high"}|{"type":"analog","pin"}},
      "battery"?:{"pin","ratio","low_v"}}
```

- `motors` and `sensors` are required and may be empty; at most 4 motors, 8 sensors, 2 of them `mpu6050`. A field that is not listed here is an error.
- A name has 1 to 24 of `A-Za-z0-9_-`, starts with a letter, is not `pair` or `battery`, and names one device.
- `max_speed_pct` 1 to 100. `max_op_ms` 1 or more; above 3000 the board uses 3000 and the reply says so.
- `counts_per_rev` = slots (single channel) or counts of the output shaft per turn (two channels, after ×4). `edges` 2 counts both edges of a slot (the resolution is then 360/(2·counts_per_rev)). Two channels: `a` leads `b` when the shaft turns forward (before `invert`, which reverses the motor and its encoder).
- `rated_deg_s` = the speed at full power. `min_duty_pct` (0 to 90, default 15) = the power under which the motor does not turn.
- `address` 0x68 (default) or 0x69. `up` = the chip's axis that points up (default `z`).
- `digital` is a button or a switch, pressed at the `active` level: default `low`, or `high` with `pull` `down`. Without `pull` there is no internal resistor.

The board validates every pin: it exists on the chip; 6-11 (flash) are refused; 34-39 are refused as outputs, for I2C and with a `pull`; analog and battery pins are 32-39, because the chip's other converter does not work while Wi-Fi is on; one use per pin except an I2C bus shared by two `mpu6050` of different address; strapping pins 0, 2, 5, 12, 15 and serial 1, 3 give a warning each, in the order of their numbers (1 and 3 are refused while the client is on serial). A bad config → `misconfigured`, naming the field; nothing is driven.

Reply: `{"id":1,"ok":true,"result":{"proto":1,"fw","name","watchdog_ms":1000,"max_op_ms","devices":[DEV],"warnings":[…]}}`; DEV = `{"name","kind":"motor"|"motor_pair"|"ultrasonic"|"gyro"|"touch"|"analog"|"battery","resolution_deg"?,"signed"?:bool,"rotate"?:true,"error"?}`, in the order motors, `pair`, sensors, `battery`. `resolution_deg` and `signed` are on motors and the pair (the coarser of its two). A sensor that does not answer (no MPU6050 at the address, an echo pin that never rises, or stays high) is listed with `error`, and the rest works; `rotate` is on the pair when its heading sensor answers. `signed:false` = a one-channel encoder: its sign is the commanded direction (or the last one while coasting).

**The reply comes when the devices can be read:** after the first echo and after each gyro has measured its bias (about half a second at rest), at most 900 ms after the pins are taken. A gyro still without a bias then (somebody is moving the robot) gives a warning, reads as an error, and finds its bias when the robot rests. Until the reply, `read`, `read_many`, `command` and another hello answer `busy`. The 1000 ms watchdog starts at the reply.

One client at a time, serial included. A connection whose hello has the right mac takes over: the board brakes, answers the old client's commands as `preempted`, sends it `{"ev":"taken_over"}`, closes it, waits until the encoders are silent, then answers. A hello with `"polite":true` does not take over: while another client is active it is answered `busy`, and the board closes the connection; the active client notices nothing. Clients that come back by themselves must be polite, or two of them take the board from each other for ever. A client that is gone without a word leaves its place after the 1000 ms of the watchdog. A connection that has not said hello changes nothing for the active client. A second hello on one connection reconfigures (brakes first, ends commands as `preempted`). Every hello starts positions and angles at 0 and forgets `stalled`.

## Requests

Each has a unique `id` (a whole number from 0 to 2^53-1), answered `{"id","ok":true,"result":…}` or `{"id","ok":false,"code","message"}`; without a valid id the answer is `invalid_argument` with `id` null. Requests are served in the order they arrive; a read sent before a command shows the device before that command starts.

- `read {device, channels?}` → `{"readings":[{"channel","value"|null,"error"?}],"t_ms"}`; `read_many {reads:[{device,channels?}]}`, at most 16 → `{"results":[…]}`, each `{"ok":true,"result":…}` or `{"ok":false,"code","message"}` as that read alone answers. No side effects: sensors are sampled all the time (the ultrasonic every 60 ms, shared in turn by all of them), and a read shows the last sample. A null value always has an `error`. A channel the device does not have → `invalid_argument`.
  Channels: motor `position_deg speed_deg_s stalled power_pct`; motor_pair `left_deg right_deg`; ultrasonic `distance_cm` (2..400; 2 = 2 cm or closer; no echo from 400 cm or nearer → value null, `absent:true`; an echo pin that does not move → value null without `absent`: that is the wiring, not open space); gyro `angle_deg rate_deg_s`; touch `pressed`; analog `volts`; battery `voltage_v low`.
  `stalled` = the motor's last motion ended stalled. `power_pct` = the power being applied, signed. `t_ms` = the board's clock.
- `command {device, command, args}` → `{"measured":{…},"reason","ms","clamped":bool}` when it has ended. One command at a time per motor; a pair owns both its motors. Else `busy`, `brake` included. An unknown or missing argument → `invalid_argument`.
  motor: `run_degrees{degrees,speed_pct,brake?}`, `run_time{ms,speed_pct,brake?}`, `brake{}`, `reset_position{}`. motor_pair: `run_pair{left_deg,right_deg,speed_pct,brake?}`, `rotate{angle_deg,speed_pct}`, `brake{}`. gyro: `reset{}`.
  `speed_pct` is above 0 (`run_time`: signed, not 0) and is cut to `max_speed_pct`, which sets `clamped`. `brake` is true by default; false leaves the wheels coasting and answers at once.
  reason: `completed | timeout | stalled | preempted`. Every motion is bounded by max_op_ms on the board (≤ 3000); at the bound → brake, `timeout` with `measured.time_limited:true` and what was done. A `run_time` longer than the bound ends that way too.
  After a brake the answer waits until the wheels are still (their encoders silent for 40 ms, at most 150 ms), so `measured` includes the last counts, `ms` includes that wait, and a computer waits for an answer at least max_op_ms + 500 ms. A motion against wheels that still turn the other way brakes them first (at most 200 ms, inside its time).
  measured: `run_degrees` and `run_time` `{degrees}`; `run_pair` `{left_deg,right_deg}`; `rotate` `{angle_deg,left_deg,right_deg}`, all relative to when the command was accepted. `brake`, `reset_position` and `reset` answer at once with `{}`.
  run_degrees, run_pair: targets are rounded to the nearest count; a target of 0 counts is `completed` with nothing done. With run_pair both wheels arrive together (speeds in proportion, counts kept in step). With a heading sensor that works and equal targets it holds the heading instead: wheels that differ a little then end with different counts, and the move is over when the two together did what was asked. A sensor that goes silent during the move does not end it: the wheels go on by their counts.
  rotate: turns in place until the heading sensor changed by angle_deg, slowing down near the end, brakes, waits until the rate is under 2 deg/s (at most 400 ms). Counter-clockwise: the left wheel goes backward and the right one forward. Heading sensor silent for 100 ms → brake, error `sensor_lost` with `measured`; silent or without a bias when the command comes → `sensor_lost`, nothing moves. Without a `heading` in the configuration → `unsupported`. A heading that goes 15 degrees the other way → brake, error `misconfigured` with `measured` (a wrong `invert`, `pair` or `up`).
  stalled: a driven wheel does not turn: motors off (coasting). The board adds up what it asked of each wheel since that wheel's last count forward. At 1.5 counts without one it waits 100 ms more, raises the power over 200 ms to a limit (a weak motor breaks loose here, and the move goes on), and gives up after 150 ms at that limit; never before 300 ms without a count.
  The limit is 60 % of the power, or `max_speed_pct` or `min_duty_pct` when one of them is higher, and it holds from the start of a motion to the first count and whenever a count is overdue. The board cannot tell a wheel that is held from one that turns and is not counted (a broken encoder wire): without a count no wheel gets more. With 1200 deg/s and 20 % asked, an uncounted wheel in the air reaches 700 deg/s.
  A push that ended in `stalled` is the last one that way for 5 s, however many motions try it. One that the end of its motion cut short (its time, `stop`, `abort`, or the other wheel's stall when this one had been at the limit for 75 ms or less) says nothing of the wheel and the next motion pushes again, up to three times that way in the 5 s after the first of them. A count forward or a new hello forgets both ways. In between the wheel gets the power for the speed asked of it, not under `min_duty_pct`, and is given up after the same time. So a robot stopped by a wall backs away at once, a jam that is gone ends by itself, a long slow move goes on over several commands, and a wheel nobody counts speeds up at most three times each way in those 5 s. An encoder that shakes on an edge and counts now and then ends the wait each time: such a wheel is pushed on every motion, each push within the limit above.
  A blocked wheel is therefore off after the time of 1.5 counts at the speed asked of it, plus 450 ms. With counts of 18 degrees and 1200 deg/s: 0.7 s at 10 %, 0.5 s at 60 %. The inner wheel of a tight arc is asked for less than `speed_pct`: 2.7 s in the slowest case found, 9 deg/s. When max_op_ms comes first the command ends `timeout`, and a next motion the same way goes on from what was already asked.
- `abort {target}` → no reply of its own; the target command brakes and answers `preempted` with measured. An unknown target, another client's command, or one that is already braking at its end: ignored.
- `stop {}` → brakes everything, ends every command as `preempted`, answers when every encoder was silent for 60 ms, within 800 ms: `{"motors_stopped":bool}`. The answers of the commands it ended come first, whoever sent them; a `rotate` then ends when its wheels are still and does not wait for the heading. A stop from serial is answered the same way when the TCP client whose motion it ended is gone. Always allowed, on serial also while a TCP client is active. Until the answer, commands that move are `busy`.
- `hb {}` (no id) → `{"ev":"hb"}`.

Serial only: `provision {ssid,password,token,name}` (stored in NVS, never echoed; `ssid` 1 to 32 bytes, `password` 8 to 63 characters or empty for an open network, `token` 16 to 128 characters, `name` = mDNS host `<name>.local`, `[a-z][a-z0-9-]{0,30}`) → `{name,provisioned:true}`; `forget {}` → `{name,provisioned:false}`; both close every TCP connection and answer `busy` while a motor runs, and neither leaves the credentials before it in the flash. `status {}` → `{wifi:"off"|"joining"|"on", ip?, name, provisioned}`. Over TCP they answer `unsupported`. A board that is not provisioned is named `esp32` and keeps its radio off.

Codes: `invalid_argument misconfigured unauthorized unknown_device unsupported busy sensor_lost internal`. An op or a command that does not exist → `unsupported`. A line that is not a JSON object, or too long: `{"ev":"bad_line"}` and it is dropped (a line over the limit is answered as soon as it passes it).

## Safety on the board

Pins are unknown until a hello, so at boot, before anything else, every free pin is an input pulled down: the inputs of a motor driver stay low. A valid hello takes the motor pins as low outputs. No line from the active client for 1000 ms while configured → every motor braked, commands ended (`preempted`, answered), `{"ev":"watchdog"}`, connection closed, slot freed; on serial, which cannot close, the client says hello again. A bad line counts as a line. Connection closed → brake. After either, the motors stay braked until the next hello. A client that does not read what the board sends is closed. The control task (1 kHz) owns deadlines and does not wait for Wi-Fi, echo or I2C. The chip's task watchdog resets the board if the control task hangs; reset = outputs released, pulled low. Echo timing by interrupt.

## Conformance transcripts

`conformance/*.json`, run by one test against the emulator (packages/sim-esp32) and against the firmware core built for the host. `{"name","transport"?:"serial"|"tcp","config","steps":[…]}` (transport: `serial` by default); a step is one of:

- `{"send":{…}}`: a line. Two values are filled in by the runner: `"config":"$config"` is the transcript's `config`, and `"mac":"$mac"` the right mac for the last nonce the board gave to the current client, with the test token `not-a-secret-test-token`.
- `{"send_text":"…","repeat"?:n}`: a line that is not JSON, the text n times.
- `{"advance_ms":n}`: time moves only this way. A transcript that needs more than a second of a live session sends its own `hb`.
- `{"world":{…}}` sets the fake plant: `{"wall_cm":40|null}`, `{"block":"left"|"right"|"both"|null}` (the wheel stops at once), `{"unplugged":"left"|"right"|"both"|null}` (the wheel turns and its encoder gives no edge), `{"turn_by_hand_deg":n}` (heading only, over 200 ms), `{"gyro":"silent"|"ok"|"absent"}`, `{"slip":0..1}` (the share of the wheels' motion the body does not make), `{"pressed":true|false}`. Also who speaks: `{"client":"b"}` makes `b` the client the next lines come from, and opens a TCP connection the first time a name (or one that was closed) is used; `serial` is the serial port. `{"hang_up":"b"}` closes b's connection from the computer's side. The first client of a `tcp` transcript is `a`, already connected.
- `{"expect":{…}}` matches the next line that is not an `hb`: exact values, or `{"near":x,"tol":y}`, `{"any":true}`, `{"min":a,"max":b}`, `{"missing":true}` (the field is not there), `{"contains":"text"}`; a field not named is ignored, a list has the same length. `{"expect_nothing":true}`: there is no such line.

A test of the firmware alone may use more of its fake robot (`host/main.cpp`); a transcript in `conformance/` may not.

At the end no line may be left. When the board closes a connection the harness adds the line `{"ev":"closed"}`, which is not on the wire. After the first `client` step every line also has a field `client`: whom it was sent to.

The host build speaks the serial form on stdin/stdout; lines starting with `#` control the plant and the clock: `#advance 100`, `#world {…}`, and answer `#ok`. The board answers a line before it reads the next one, so `#advance 0` marks the end of the answers. `--tcp-auth` makes it start as a provisioned board named `car` with TCP client `a` connected (hi with a fixed nonce).

The plant (same constants on both sides): wheel speed follows power as a first-order lag of 80 ms, rated 1200 deg/s at 100 %, dead below 15 % duty (it coasts), coasts to rest from full speed in 600 ms, brakes in 60 ms, both at a constant deceleration; body: wheels 6.5 cm, track 13.8 cm, rate = (right − left) · 3.25 / 13.8; gyro bias 1.5 deg/s before calibration; distance to the wall starts at 100 cm and shrinks as the robot drives forward, whatever its heading. A single-channel wheel's first count comes 13.5 degrees of an 18-degree slot from where it starts, either way.
