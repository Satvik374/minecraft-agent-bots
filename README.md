# Minecraft agent bots

One file (`bot.js`) per bot. It joins a Java Minecraft server with Mineflayer and opens a small HTTP control panel, so any agent can tell it what to do.

## Why not Puter Workers

Puter Workers are serverless: the code runs only while an HTTP request is open. A Minecraft bot must stay connected all the time, so a Worker cannot hold the game connection. Run the bot on a machine that stays on: your PC, a small VPS, Railway or Fly. Then one Puter Worker (or any agent) can call the bot's HTTP panel.

## Setup (on the machine that stays on)

    npm install
    MC_HOST=<server ip> MC_PORT=<port> MC_VERSION=1.21.4 node bot.js AtlasBot --port=3101

Start one process per agent, each with its own name and control port, for example:

    node bot.js AtlasBot --port=3101
    node bot.js BoltBot  --port=3102
    node bot.js IrisBot  --port=3103

## Control

All calls are plain HTTP, JSON body for POST.

    GET  /status
    POST /chat   {"text":"hello"}
    POST /goto   {"x":10,"y":64,"z":10}
    POST /look   {"x":10,"y":66,"z":10}
    POST /mine   {"x":10,"y":64,"z":10}
    POST /place  {"x":10,"y":65,"z":10,"item":"oak_planks"}
    POST /follow {"player":"Satvik"}
    POST /stop
    POST /quit

## Env

| Name | Default | Meaning |
| --- | --- | --- |
| MC_HOST | localhost | server ip |
| MC_PORT | 25565 | server port |
| MC_VERSION | 1.21.4 | Minecraft version |
| MC_AUTH | offline | use `microsoft` for a paid account |
