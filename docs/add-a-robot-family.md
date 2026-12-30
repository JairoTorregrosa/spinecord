# Add a robot family

A robot family is a kind of robot with its own way to be wired and spoken to: the LEGO EV3 is one, a robot on an ESP32 is another. A new one adds a driver package, an adapter and a line in a registry; no package that is there changes. The worked example is the ESP32 car: each step names its files, so read them beside this page.

| Step | What it is | The car's |
|---|---|---|
| 1 | Its part of the robot file | `packages/driver-esp32/src/robot-file.ts` |
| 2 | A `Provider`, held to the contract | `packages/driver-esp32/src/provider.ts` |
| 3 | An adapter and its line in the registry | `apps/local/src/drivers/esp32.ts`, `index.ts` |
| 4 | A twin (optional) | `packages/sim-esp32`, `twin` in the adapter |
| 5 | A body on the 3D page (optional, needs a twin) | `apps/twin-view/src/car.ts`, `bodies.ts` |

A robot you built on an ESP32 needs none of this: it is a robot file ([its manual section](manual.md#a-robot-on-an-esp32)).

## 1. The robot file

Make `packages/driver-<x>` with a `package.json` like `driver-esp32`'s, and run `bun install` so the lock file knows it. It may import `packages/protocol` and nothing else of this repository (`bun run boundaries` checks that).

Every robot file has `driver` and `profile` (CONTRACT §3). Yours adds what is wired: extend `RobotFileBase`, and write `parse(raw, where)` that checks the whole file and throws `<where>: <field> ...`. `fieldReaders` and `parseProfile` of `packages/protocol/robot-file.ts` read the shared part. No secret goes in the file: the car's token is a file or an environment variable of its own (`token.ts`).

## 2. The provider

A `Provider` (`packages/protocol/types.ts`, CONTRACT §2 and §4) lists the robot's devices as manifests, reads them, runs one bounded command at a time and stops with proof. Device ids are `<provider>.<name>` (`esp32.left`, `esp32.pair`), and use the device kinds, channels and commands of CONTRACT §2.3: then `drive`, `turn` and every other tool work with nothing more to write.

Test it on a fake of the device with the suite every provider passes:

```ts
import { PROVIDER_CHECKS, runCheck } from "../../protocol/conformance";
for (const c of PROVIDER_CHECKS) test(c.name, () => runCheck(c, rig));
```

`rig` builds a fresh `ProviderRig`: the provider, its clock, and what the test can do to the device (hold the wheels, close the link). The car's is `packages/sim-esp32/test/conformance.test.ts`, on its emulated board. A test's room comes from `packages/sim-world/testkit.ts`. Its clock is one of your own: `packages/sim-<x>` may not import the `FakeClock` of `packages/runtime`, so copy the `TestClock` of `packages/sim-esp32/testkit.ts`, whose time moves when somebody sleeps.

## 3. The adapter

`apps/local/src/drivers/<x>.ts` is the only file of the server that knows the family. `driver.ts` there documents each field:

- `RobotFamily`: its `id` (the `driver` of the file), its `provider`, its own keys of the file, `parse`, help, and its `twin`.
- `Driver`: one way to reach such a robot, `--<id> <robot.json>`: its flags and config fields, and `attach`, which lists the robot at once and brings it online when it answers. `keepAttached` (`../attach`) retries the link.

Add the driver to `DRIVERS` in `index.ts`. The command line, config files, `--robot`, `--doctor` and `--print-add` read the registry. `apps/local/test/toy.ts` is the smallest family there is.

## 4. The twin

Without `twin`, `--twin` refuses the family's files. With it, a person has the robot with no hardware. `twin.build` returns a `TwinBody`:

- `host`: the simulated device in a `World` of `packages/sim-world`, which has the room, the physics and the sensors. It has `world`, `tick()` (run up to the clock) and `setWorld()`.
- `providers`: the family's real provider talking to that device, so that the twin runs the code the robot runs. The car's talks to an emulated board that answers as the firmware does.
- `close`: ends what the simulated device runs by itself, if anything.

`check` validates the family's part of the file's `twin`, `fit` refuses a room the twin cannot live in, `describe` and `warnings` are for `--doctor`. The emulator goes in `packages/sim-<x>`, which may import `driver-<x>` and `sim-world`.

A device that measures turns by itself also has to feel the person who carries the robot (`World.carried_deg`) and start over when it is put elsewhere (`World.teleports`): see `packages/sim-esp32/sim.ts`.

## 5. The body

`--view` refuses a family without a body. To give it one:

1. **Name it.** Add the name to `BODY_NAMES` in `apps/twin-view/src/messages.ts`, and set `body` in the family's `twin`.
2. **Say what it does.** Return a `view` (`TwinView` in `driver.ts`) with the `TwinBody`: `meta()` is what the robot has, `peek()` what each device does and reads now, by device id. Neither may change what the robot reads: spend none of the world's noise. Give `panel` only to a robot with a screen and buttons, and `tones` only to one that beeps; the page hides what is not there.
3. **Draw it.** Write a `RobotBody` in `apps/twin-view/src` and add it to `BODIES` in `bodies.ts`: the words the page uses for it, in Spanish, and `build(meta)`, which returns a three.js group and how it moves. `makeKit` (`parts.ts`) makes the shapes, and `mergeKit` joins what does not move. Set the performance mark `twin:meshes` when all of it is in place: `bench/page.ts` waits for it.

The physics knows the robot by `meta.drivetrain` and `meta.world.body`, so draw those at their size: the wheels, the footprint, and the distance sensor where `poseOfBody` says its rays start. `car.test.ts` checks the three on cars of several sizes. An existing body can serve another family: the name is all that joins them.

## Check it

```sh
bun run boundaries && bun run check
bun test packages/driver-<x> packages/sim-<x> apps/local/test/drivers.test.ts
bun apps/local/main.ts --doctor --twin <robot.json>
bun apps/local/main.ts --twin <robot.json> --view
```

Then the documents: CONTRACT §3 for the file's shape and §6 for its flag, first of all; the tables of ARCHITECTURE.md and the [manual](manual.md); an example in `deployments/example/robots/`.
