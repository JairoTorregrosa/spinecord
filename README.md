# spinecord

Talk to a LEGO EV3 robot through Claude. No robot? You get its twin in 3D, in your browser.

[Español](README.es.md)

![The simulated twin of an EV3 robot in its room](docs/images/twin.jpg)

## Two products, one install

| | What it is | What it does for you |
|---|---|---|
| **The MCP server** | How Claude reaches the real world: one fixed set of tools (look, move, stop) that Claude calls through MCP | Claude drives a real EV3 over USB. It can also borrow the camera, microphone and speaker of a phone or a computer ([how](docs/manual.md#peripheral-pages-devices-lent-by-a-browser)) |
| **The 3D simulator** | Your robot's twin: an EV3 brick, or a car with an ESP32, emulated in a room with walls, boxes, ramps and physics, drawn in a 3D page | Claude drives the twin with the same tools. You watch it, pick it up, put boxes in its way, and ask Claude for another map |

The twin runs the same program spinecord uses for a real EV3, against a brick that exists only in the computer, so Claude uses the same tools on the screen and on the floor. One robot or the other, or both at once.

## Start

1. Open a coding agent on macOS, Windows or Linux: the Code tab of the Claude desktop app, Claude Code, Codex or another one.
2. Paste this:

   ```text
   Read https://raw.githubusercontent.com/JairoTorregrosa/spinecord/main/.claude/skills/setup-spinecord/SKILL.md and follow it.
   ```

3. The agent installs everything. You do a few things:

| When | You |
|---|---|
| It asks | Say who pays (your Claude plan, or the workshop's API credits), if you have an EV3, a name for the robot if you want, and yes to the plan |
| Credits only: a browser page opens | Sign in to platform.claude.com, pick the organization with your credits, click Authorize |
| Credits only: it names who pays | Say yes |
| It starts the robot's Claude Code | Allow the folder. In a terminal: press the down arrow to *Yes, I trust this folder*, then Enter |
| The 3D page opens | Type what it tells you and watch the robot move |

Nobody makes or copies an API key.

## Talk to your robot

Say it in your own words, in your language:

- "Drive until you are 15 cm from the wall."
- "Turn left 90 degrees."
- "What do you see in front of you?"
- "Stop."

In the 3D page you can pick the robot up, put boxes in its way, press the buttons of its brick (an EV3's) and change the camera.

## Make it yours

| You want | Say to Claude |
|---|---|
| The twin to be the robot you built | "This is my robot, make the twin match it", with a photo |
| Another name | "Call the robot Rayo" |
| The real EV3 | Plug it in with the USB cable and say "I have an EV3 now" |
| Another map | "Use the laberinto map" (or sala, pista, slalom, reparto, bodega; with ramps and heights: rampa, puente, escalones, colina, circuito) |

Claude asks only what the photo does not show: which port, which side, which wheels.

## Stop the robot

| Do | What happens |
|---|---|
| Say "stop" | Every motor brakes. This is the way to stop |
| Close Claude Code | The motors stop |
| Pull the USB cable | The EV3 stops by itself |

Keep a hand near a real robot the first time.

## Something does not work

Say to your coding agent: "spinecord does not work. Run its doctor and fix it."

## More

A robot is described by one file, and `--robot <file>` starts the robot of that file with the driver it names ([how](docs/manual.md#choose-the-robots)). The LEGO EV3 is one kind of robot; a car with an ESP32 is another ([how](docs/manual.md#a-robot-on-an-esp32)), and [Add a robot family](docs/add-a-robot-family.md) shows how to teach spinecord one more.

Everything else is written for coding agents and developers: the [manual](docs/manual.md), [`AGENTS.md`](AGENTS.md), [`CONTRACT.md`](CONTRACT.md) and [`ARCHITECTURE.md`](ARCHITECTURE.md).

MIT license. The 3D parts come from the LDraw library, CC BY 4.0 ([attribution](apps/twin-view/meshes/ATTRIBUTION.md)). Third-party code and its licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
