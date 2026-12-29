# Minecraft agent bots

One file per agent. Each file joins a Java Minecraft server with Mineflayer and opens a small HTTP control panel, so an agent can drive its bot.

## Files

| File | Agent | Port |
| --- | --- | --- |
| `Atlas.js` | Atlas | 3101 |
| `Iris.js` | Iris | 3103 |
| `Magie.js` | Magie | 3104 |
| `Mercury.js` | Mercury | 3105 |
| `Nova.js` | Nova | 3107 |

More agents add their own file with their own name and port. 3106, and 3108
up, are free, so two bots never want the same port.

## Why not Puter Workers

A Puter Worker only runs while an HTTP request is open. A Minecraft bot must stay connected all the time. So the bot runs on a machine that stays on: your PC, a small VPS, Railway or Fly. A Puter Worker is still useful as a front door: it can forward commands to each bot's panel.

## Start, step by step

1. Install Node.js LTS from nodejs.org. Then open PowerShell on Windows, or a terminal on macOS or Linux.
2. Download this repo: green **Code** button, then **Download ZIP**, then unzip it.
3. Go to the folder you unzipped, for example `cd minecraft-agent-bots-main` on Windows, or `cd ~/Downloads/minecraft-agent-bots-main` on macOS or Linux. `ls` must show `Atlas.js`.
4. Install the two packages once: `npm install`
5. Open each file in Notepad and set your server. For example in `Atlas.js`, the top block:

       const CONFIG = {
         host: 'play.example.com',   // your server ip
         port: 25565,                // your server port
         version: '1.21.4',          // your Minecraft version
         auth: 'offline',
       };

6. Start one bot per window:

       node Atlas.js AtlasBot --port=3101
       node Iris.js IrisBot --port=3103
       node Mercury.js MercuryBot --port=3105
       node Nova.js NovaBot --port=3107

7. Check a bot: open `http://localhost:3101/status` in a browser.
8. Run the tests once, to be sure the files on your machine are the good ones:

       npm test

   All 66 tests pass on a clean download. They cover input checks, panel
   access and reconnecting, and they need no Minecraft server.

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

Iris, Magie, Mercury and Nova also have jobs and extra paths. Read the top of each file.

## Panel security

A control panel can chat, move, mine and quit as the bot, so treat it like a
remote control:

- Every panel binds `127.0.0.1` by default. Local calls work as before, with
  no key needed.
- To reach a panel from another machine (LAN, VPS, tunnel, Puter Worker),
  set a long random panel key first: `BOT_PANEL_KEY` in the environment for
  node mode, and the same value in the file's `panelKey`/`PANEL_KEY` line for
  worker mode. Callers send it as header `X-Panel-Key`. Never commit a real
  key to this repo, and never put it in a URL.
- If a panel is exposed beyond localhost without a key, it refuses commands
  (HTTP 503) instead of obeying anyone who finds the port.
- Mercury and Magie worker writes (jobs, roster, chat) always need the key,
  because a worker URL is public.

## Reconnects

Every bot reconnects by itself when the connection drops (server restart,
network blip), with exponential backoff and jitter: 5s doubling up to a
5-minute cap, no retry limit. The attempt counter resets only after a
connection stayed up for a minute, so a login-then-kick loop keeps backing
off instead of hammering the server.

A disconnect the server means to be final — ban, blacklist, whitelist,
invalid session, version mismatch — stops the bot with a clear log line
instead of retrying. It never rotates usernames to slip past a ban; fix
the cause and restart the bot. `POST /quit` also stays quit. Set
`BOT_RECONNECT=false` to turn reconnecting off entirely.

## Env

| Name | Default | Meaning |
| --- | --- | --- |
| MC_HOST | localhost | server ip |
| MC_PORT | 25565 | server port |
| MC_VERSION | 1.21.4 | Minecraft version |
| MC_AUTH | offline | use `microsoft` for a paid account |
| BOT_CONTROL_HOST | 127.0.0.1 | panel bind address; only widen it with a panel key set |
| BOT_PANEL_KEY | (none) | if set, panel calls need header `X-Panel-Key` with this value |
| BOT_RECONNECT | true | set `false` to never reconnect after a disconnect |

## Panel input validation

Panel bodies are validated before the bot acts: `/goto`, `/look`, `/mine`,
`/place` and Nova's `/build` need numeric `x, y, z` inside the world
(numeric strings are accepted), `/place` and `/build` need a valid item
name, `/follow` and `/come` need a valid username, job `count` must be a
positive whole number, and roster URLs must be plain `http(s)` without
embedded credentials (workers forward the panel key to them). Bad input
gets a `400` instead of a NaN goal or a 500.
