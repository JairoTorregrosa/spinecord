# Architecture: packages and their boundaries

## Name

**spinecord**: the spinal cord between a brain (the model) and a body (the robot). The model decides; the runtime runs fast reflexes next to the hardware. Package scope `@spinecord/*`.

## Two products

One process (`apps/local`) serves both. They meet at the `Provider` interface and at the robot file.

| Product | What it is | Packages and apps |
|---|---|---|
| **The MCP server** | The fixed tool catalog a model calls, the runtime that runs it next to the hardware, and the robots of the real world behind it | `protocol`, `runtime`, `driver-ev3`, `driver-ev3dev`, `driver-esp32`, `page-hub`, `apps/local`, `apps/robot-page`, `apps/peripheral-page` |
| **The 3D simulator** | The twin: an emulated EV3 brick or ESP32 board in a world with physics, sensors and terrain, and the 3D page that draws them and takes a person's hand | `sim-ev3`, `sim-esp32`, `sim-world`, `lego-parts`, `apps/twin-view` (`apps/chat-sdk`: its experimental chat) |

The twin is a robot of the MCP server like any other: `sim-ev3` implements `driver-ev3`'s Transport, so the server reaches a twin through the real `Ev3Provider` (`sim-esp32` does the same for `driver-esp32`), and `sim-world`'s `SimWorldProvider` adds the devices no hardware has (`sim.world`, `sim.camera`, `sim.speaker`). The runtime never branches on whether a robot is simulated, and the tools only report it (`backend: sim`); `apps/local` alone acts on it, to build a twin and to stream it to the 3D page.

## Dependency direction

```
protocol ← driver-ev3 ← sim-ev3 → sim-world → protocol
protocol ← driver-ev3dev
protocol ← driver-esp32 ← sim-esp32 → sim-world
protocol ← runtime        (talks to drivers only through the Provider interface)
protocol ← page-hub
protocol, runtime, driver-ev3, driver-ev3dev, driver-esp32, sim-ev3, sim-esp32, sim-world, page-hub ← apps/local   (it also builds and serves apps/robot-page's bridge page, apps/peripheral-page and apps/twin-view)
driver-ev3 ← apps/robot-page
protocol ← apps/peripheral-page   (types; its tests also use protocol's validators)
apps/twin-view ← apps/local   (its message types; the page itself imports only three.js)
lego-parts ← apps/twin-view   (only src/lego.ts, a Bun macro run when the page is built; its tests may read the map too)
examples/assistant/setup.ts ← apps/local   (only `--doctor --assistant`: which credential pays ahead of an ant profile; and `--chat`: who pays, and the spend of a session)
@anthropic-ai/claude-agent-sdk ← apps/chat-sdk ← apps/local   (only `--chat`, loaded by a dynamic import: the chat's Claude, experimental; apps/chat-sdk is its own package, so the server's install leaves the SDK out)
packages, apps/local, examples/assistant/setup.ts ← scripts/   (the repository's tools; nothing imports a script but its own test)
```

`protocol` imports nothing. Apps import packages; no package imports an app. Inside `apps/local/src` only the adapters (`drivers/`) and the EV3 bridge (`hid-bridge.ts`) import a family's packages. A family's packages are named `driver-<x>` and `sim-<x>` (`sim-world` is everybody's), and none imports another family's; only tests read `firmware/`. `scripts/check-boundaries.ts` enforces this graph.

## Responsibilities

| Package | Owns | Never does |
|---|---|---|
| `protocol` | Types, FSM transition tables, the MCP tool catalog (`TOOLS`, with input and output schemas and the server instructions), and pure dependency-free validators shared by everyone (`validate.ts`: programs, conditions, loops; `schema.ts`: the one JSON Schema validator; `robot-file.ts`: the part of a robot file every family shares), and the law of a loop (`loop.ts`: planning and one tick, pure; `loop-golden.json`: the vectors every implementation of the law passes). `conformance.ts`: the checks every `Provider` passes, run by each driver's own tests on a fake of its device. | I/O, state, defaults for a specific robot. |
| `driver-ev3` | EV3 direct-command encoding/decoding, transports (WebHID, any byte Transport), serial link, `Ev3Provider` (EV3 ports → DeviceSpecs, bounded commands, verified stop, a loop's tick as one direct command), the EV3's part of the robot file. | Kinematics, conditions, programs, MCP, robot state. |
| `driver-ev3dev` | ev3dev bridge (Python 3.5, stdlib) over SSH stdio, on-brick watchdog and guard, the device executor of a loop (a scheduler task on held sysfs attributes, the law's Python port), `Ev3devProvider` with the same device ids as `driver-ev3`. | Anything `driver-ev3` does not expose to a model. |
| `driver-esp32` | The ESP32's part of the robot file (which pin does what, checked by the board's rules), the board's token, the TCP link, and `Esp32Provider`: the board's line protocol as devices `esp32.<name>`, heartbeats under the board's watchdog, whole operations the board closes by itself. | Printing the token; loops. |
| `sim-world` | World model loaded from JSON, physics, sensor models, how a motor follows its command (`motor.ts`, with each motor's constants given by its emulator), `SimWorldProvider` (`sim.world`, `sim.camera`, `sim.speaker`), what a drivetrain physically is (`twin.drive`), declarative training, viewer pieces. | Hardware protocols; hardcoded worlds or tasks. |
| `sim-ev3` | `SimBrick`: byte-level EV3 firmware emulator implementing the `driver-ev3` Transport on top of `sim-world`; demo page. | Tool semantics: the twin runs the real `Ev3Provider`. |
| `sim-esp32` | `SimEsp32`: the firmware's core ported to TypeScript, on motors, slotted encoders, a gyro and an echo in a `sim-world` world, behind `driver-esp32`'s LineTransport. The firmware's transcripts hold both to the same answers. | Tool semantics: the twin runs the real `Esp32Provider`; an answer the firmware would not give. |
| `runtime` | Executes the tools that address one robot, next to the hardware: device registry, role resolution, reads, sampling, conditions, kinematics for any `motor_pair` drivetrain the profile declares (heading from the channel the profile names, else from the wheel encoders), arg validation and clamping, chunking, program interpreter, the host executor of a loop (its ticks, duration, overrun rule and report), the runtime's side of a loop on a device (`DeviceLoop`: the plan handed to the provider, the report built from the device's telemetry). | MCP, link and activity state, anything EV3-specific. |
| `page-hub` | `PageHub`, a `Provider`: the peripheral pages of one robot (CONTRACT §2.4), their manifests, the pushed-value cache, requests with deadlines, frames and their limits, `stop`, a loop's tick of inputs only (pushed values, nothing written). It talks to a page through a `PageSocket`, so a test hands it a fake. | Listening on a port, tokens, the page state machine and its ping timers (they are `apps/local`'s). |
| `lego-parts` | The map of real LEGO parts as data (`data/*.json`): the unit system, every EV3 electronic part (ids, mass, its ports, outputs and sensing elements in its LDraw frame), what rolls, the structural parts, the inventories of 31313, 45544 and 45560, the official builds, and the LDraw geometry they point into (generated by `tools/extract-ldraw.ts` from a library outside the repo). Every number carries its source. A loader and the test of the data's consistency. | Importing any other package; drawing; estimating a number it has no source for. |
| `apps/local` | The server (CONTRACT §6): MCP over stdio with the runtime and the robots (twin, ev3dev over SSH, an ESP32 over Wi-Fi, stock EV3 behind the bridge page, a robot with no body whose devices pages lend) in one bun process. Robots on hardware and their twins come through a registry (`src/drivers`): one adapter per driver, with its family's robot file, its flags and config fields, how it attaches, what `--doctor` checks for it, and its twin. With `--view`: the listener of the 3D view on loopback, which streams what each twin's adapter says of it, the worlds and the calls, and applies the person's hand to a twin's world; with `--chat` (`src/chat.ts`, experimental), one conversation with Claude for the person at that view. With pages on: the page listener on loopback (and, with `--lan`, the TLS listener on one private interface with its certificate; with `--page-origin`, the listener a tunnel forwards to), the pairing token and its link as a QR code, the limit on wrong tokens, the Host and Origin checks, the page state machine. Serves the catalog verbatim, validates inputs and results, owns the link and activity state of its robots (the `looping` activity included), the backstop behind every call and behind a loop, a loop's attention window, and the stop at exit. | Device semantics, kinematics, condition evaluation, robot-specific limits (they come from the profile). |
| `apps/robot-page` | The bridge page a person opens in Chrome or Edge to lend a stock EV3 over USB: WebHID reports ⇄ one WebSocket on `127.0.0.1`, and a brake of every motor when that socket closes. | Running a runtime, timers on the path of a command. |
| `apps/twin-view` | The 3D page a person opens to watch the twins (`--view`): the scene in three.js (the world from its file, and the robot by the model its family names, `src/bodies.ts`: an EV3 from its drivetrain, its ports and its look, which is the robot file's `twin.view`, else the world's `extensions.view`; an ESP32 car from its drivetrain, footprint and sensors), the state it is sent drawn as it moves (tread, wheels and hubs from the motors' angles, LED, screen, sensor lights, the sensors' rays), the tones and phrases played, the MCP tool calls listed (Claude's calls only: not the hand, not the world's events), the top bar quiet but for a problem, the robot's name as its title and a draft's unconfirmed parts, the person's hand (carry the robot, boxes, the buttons of a robot that has some) sent as requests, and with `--chat` the chat, typed or spoken (`src/chat.ts`). | Running physics or a runtime; deciding anything a twin reads. |
| `apps/twin-view/meshes` | The real meshes of the EV3's brick, motors and sensors, converted from the LDraw parts library by `scripts/ldraw-meshes.ts` (the library is downloaded to a temporary folder, never committed) with their attribution (`ATTRIBUTION.md`, CC BY 4.0, modified); the page fetches them after drawing the robot from boxes. The page's sizes come from `packages/lego-parts`, read when the page is built by one Bun macro (`src/lego.ts`): the page gets the numbers, never the map. | Hand edits; parts the page draws itself (beams, axles, wheels, tracks). |
| `apps/peripheral-page` | The page a person opens to lend a robot the devices of a computer or phone (CONTRACT §2.4): the kit (`src/kit.ts`: socket, hello, pongs, the device registry, pushes, pause and stop lending, joining again after the socket closed), the shipped kinds (`src/devices/`: camera, microphone, speaker, display, touch_panel, imu, vibrator, torch), feature detection and the one tap (`src/browser.ts`), the banner, and `window.spinecord`, the extension API. | Anything of a runtime or the hub; storing what it captures; a timer on the path of a ping, a read or a command. |
| `firmware/esp32` | The program of an ESP32 board: its line protocol (`PROTOCOL.md`), the portable C++ core, the board support, the same core built for a computer, and the transcripts that say what a board answers. | Pins, networks or tokens compiled in; importing a package or an app. |
| `scripts/` | The repository's tools: `ci.ts`, `typecheck.ts`, `test-shards.ts`, `affected.ts`, `check-boundaries.ts`, `gitleaks-staged.ts`; `setup.ts`, the steps of the setup skill (`.claude/skills/setup-spinecord`); `twin-bench.ts` and `twin-bench/`, the twin against a real EV3 (`docs/twin-fidelity.md`); `ldraw-meshes.ts`, the meshes of `apps/twin-view/meshes`. | Being imported by a package or an app. |
| `deployments/<name>/` | Robot files (profile, hardware, and `pair` for a robot with a synchronized motor pair) and worlds. | Code. |

## Rules

- A new device kind = a manifest. A new robot = a robot file. A new robot family = a driver package, an adapter in `apps/local/src/drivers` (`driver.ts` documents the interface) and its line in `drivers/index.ts`: the configuration, the sources, the doctor, `--print-add` and the twin's build iterate over the registry and name no driver; for the 3D page, a body in `apps/twin-view` ([docs/add-a-robot-family.md](docs/add-a-robot-family.md) goes through all of it). A new use = a deployment folder. None of them changes an existing package.
- Limits and thresholds come from the profile; packages ship no use-specific defaults beyond a documented example profile for each provider.
- Each FSM has exactly one owner (`apps/local`: link, activity and life of the robots in its process, and each page's state; runtime: execution of one call; `apps/robot-page`: the page's device and socket; `apps/peripheral-page`: its kit's lending state). Others read state, never write it.
- Errors cross boundaries only as contract `ErrorCode`s.
