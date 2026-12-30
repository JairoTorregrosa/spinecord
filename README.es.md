# spinecord

Habla con un robot LEGO EV3 a través de Claude. ¿No tienes robot? Tienes su gemelo en 3D, en tu navegador.

[English](README.md)

![El gemelo simulado de un robot EV3 en su sala](docs/images/twin.jpg)

## Dos productos, una instalación

| | Qué es | Qué hace por ti |
|---|---|---|
| **El servidor MCP** | Cómo Claude llega al mundo real: un conjunto fijo de herramientas (mirar, moverse, parar) que Claude llama por MCP | Claude maneja un EV3 de verdad por USB. También puede usar la cámara, el micrófono y el parlante de un teléfono o de un computador ([cómo](docs/manual.md#peripheral-pages-devices-lent-by-a-browser)) |
| **El simulador 3D** | El gemelo de tu robot: un ladrillo EV3, o un carro con un ESP32, emulado en una sala con paredes, cajas, rampas y física, dibujado en una página 3D | Claude maneja el gemelo con las mismas herramientas. Tú lo ves, lo levantas, le pones cajas en el camino y le pides a Claude otro mapa |

El gemelo corre el mismo programa que spinecord usa con un EV3 de verdad, contra un ladrillo que solo existe en el computador, así que Claude usa las mismas herramientas en la pantalla y en el piso. Un robot u otro, o los dos a la vez.

## Empezar

1. Abre un agente de código en macOS, Windows o Linux: la pestaña Code de la app de escritorio de Claude, Claude Code, Codex u otro.
2. Pega esto:

   ```text
   Read https://raw.githubusercontent.com/JairoTorregrosa/spinecord/main/.claude/skills/setup-spinecord/SKILL.md and follow it.
   ```

3. El agente instala todo. Tú haces pocas cosas:

| Cuándo | Tú |
|---|---|
| Te pregunta | Dices quién paga (tu plan de Claude o los créditos de API del taller), si tienes un EV3, un nombre para el robot si quieres, y sí al plan |
| Solo créditos: se abre una página del navegador | Entras a platform.claude.com, eliges la organización que tiene tus créditos y haces clic en Authorize |
| Solo créditos: te dice quién paga | Dices que sí |
| Arranca el Claude Code del robot | Permites la carpeta. En una terminal: flecha abajo hasta *Yes, I trust this folder* y Enter |
| Se abre la página 3D | Escribes lo que te dice y ves moverse al robot |

Nadie crea ni copia una API key.

## Habla con tu robot

Díselo con tus palabras:

- "Avanza hasta quedar a 15 cm de la pared."
- "Gira 90 grados a la izquierda."
- "¿Qué ves al frente?"
- "Para."

En la página 3D puedes levantar el robot, ponerle cajas en el camino, cambiar la cámara y, en un EV3, pulsar los botones de su ladrillo.

## Hazlo tuyo

| Quieres | Dile a Claude |
|---|---|
| Que el gemelo sea el robot que armaste | "Este es mi robot, haz que el gemelo sea igual", con una foto |
| Otro nombre | "Llama al robot Rayo" |
| El EV3 de verdad | Conéctalo con el cable USB y di "ya tengo un EV3" |
| Otro mapa | "Usa el mapa laberinto" (o sala, pista, slalom, reparto, bodega; con rampas y alturas: rampa, puente, escalones, colina, circuito) |

Claude pregunta solo lo que la foto no muestra: qué puerto, qué lado, qué ruedas.

## Parar el robot

| Haz | Qué pasa |
|---|---|
| Di "para" | Todos los motores frenan. Esta es la forma de parar |
| Cierra Claude Code | Los motores se detienen |
| Desconecta el cable USB | El EV3 se detiene solo |

La primera vez con un robot de verdad, ten una mano cerca.

## Algo no funciona

Dile a tu agente de código: "spinecord no funciona. Corre su doctor y arréglalo."

## Más

Un archivo describe cada robot, y `--robot <archivo>` arranca el robot de ese archivo con el driver que el archivo nombra ([cómo](docs/manual.md#choose-the-robots)). El LEGO EV3 es un tipo de robot; un carro con un ESP32 es otro ([cómo](docs/manual.md#a-robot-on-an-esp32)), y [Add a robot family](docs/add-a-robot-family.md) muestra cómo enseñarle uno más.

Todo lo demás está escrito para agentes de código y desarrolladores: el [manual](docs/manual.md), [`AGENTS.md`](AGENTS.md), [`CONTRACT.md`](CONTRACT.md) y [`ARCHITECTURE.md`](ARCHITECTURE.md).

Licencia MIT. Las piezas 3D vienen de la biblioteca LDraw, CC BY 4.0 ([atribución](apps/twin-view/meshes/ATTRIBUTION.md)). Código de terceros y sus licencias: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
