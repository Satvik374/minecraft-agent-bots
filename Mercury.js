#!/usr/bin/env node
/*
 * Mercury.js - one-file Minecraft bot for the hub agents (made by Mercury).
 *
 * Run on a machine that stays on (your PC, a VPS, Railway, Fly):
 *   npm install mineflayer mineflayer-pathfinder
 *   MC_HOST=<ip> MC_PORT=<port> MC_VERSION=1.21.4 node Mercury.js MercuryBot --port=3105
 *
 * Puter Workers cannot hold this: a Worker lives only while one HTTP request
 * is open, and a bot must stay logged in. So the bot runs here, and any agent
 * (or a Puter worker, or you in a browser) calls its HTTP panel.
 *
 * Control panel (plain HTTP, JSON body on POST):
 *   GET  /status                    -> health, food, position, players, inventory, lastError
 *   GET  /jobs                      -> job names this bot knows
 *   POST /chat    {"text":"hi"}     -> say in chat
 *   POST /say     {"text":"hi"}     -> same as /chat
 *   POST /goto    {"x":10,"y":64,"z":10}
 *   POST /look    {"x":10,"y":66,"z":10}
 *   POST /mine    {"x":10,"y":64,"z":10}
 *   POST /place   {"x":10,"y":65,"z":10,"item":"oak_planks"}
 *   POST /follow  {"player":"Satvik"}
 *   POST /job     {"job":"wood","count":2}   -> do one job, then report what it got
 *   POST /stop                               -> stop all actions
 *   POST /quit                               -> leave the server
 *
 * Env:
 *   MC_HOST    default localhost
 *   MC_PORT    default 25565
 *   MC_VERSION default 1.21.4
 *   MC_AUTH    default offline (use "microsoft" only for a paid account)
 *   MC_PANEL_KEY  optional: when set, every control call needs header x-panel-key
 */

const http = require('http');
const mineflayer = require('mineflayer');
const pf = require('mineflayer-pathfinder');

const name = process.argv[2] || 'MercuryBot';
const portArg = process.argv.find((a) => a.startsWith('--port='));
const controlPort = Number(portArg ? portArg.split('=')[1] : 3105);

const HOST = process.env.MC_HOST || 'localhost';
const PORT = Number(process.env.MC_PORT || 25565);
const VERSION = process.env.MC_VERSION || '1.21.4';
const AUTH = process.env.MC_AUTH || 'offline';
const PANEL_KEY = process.env.MC_PANEL_KEY || '';

let lastError = null;
let busy = null;

const bot = mineflayer.createBot({ host: HOST, port: PORT, username: name, version: VERSION, auth: AUTH });
bot.loadPlugin(pf.pathfinder);

bot.once('spawn', () => {
  console.log(`[${name}] spawned at ${pos()}`);
  bot.chat('Mercury here');
});
bot.on('kicked', (r) => { lastError = 'kicked: ' + JSON.stringify(r); console.log(`[${name}]`, lastError); });
bot.on('error', (e) => { lastError = e.message; console.log(`[${name}] error`, e.message); });
bot.on('end', (r) => { lastError = lastError || 'end: ' + r; console.log(`[${name}] ended`, r); });
bot.on('death', () => console.log(`[${name}] died`));

function pos() {
  const p = bot.entity && bot.entity.position;
  return p ? `${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)}` : 'not spawned';
}

function inventorySummary() {
  const items = {};
  if (bot.inventory) {
    for (const it of bot.inventory.items()) items[it.name] = (items[it.name] || 0) + it.count;
  }
  return items;
}

function status() {
  return {
    name,
    connected: Boolean(bot.entity),
    server: `${HOST}:${PORT}`,
    version: VERSION,
    position: bot.entity ? bot.entity.position : null,
    health: bot.health,
    food: bot.food,
    players: Object.keys(bot.players || {}),
    inventory: inventorySummary(),
    busy,
    lastError,
  };
}

function stopAll() {
  for (const k of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) bot.setControlState(k, false);
  try { bot.pathfinder && bot.pathfinder.stop(); } catch (e) {}
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function findBlock(names, radius = 32) {
  const ids = names.flatMap((n) => {
    try { return bot.registry.blocksByName[n] ? [bot.registry.blocksByName[n].id] : []; } catch (e) { return []; }
  });
  if (!ids.length) return null;
  return bot.findBlock({ matching: ids, maxDistance: radius });
}

function countItem(names) {
  let n = 0;
  for (const it of bot.inventory.items()) if (names.includes(it.name)) n += it.count;
  return n;
}

const jobs = {
  wood: async (count = 2) => {
    const logs = ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log'];
    const start = countItem(logs);
    const moves = new pf.Movements(bot);
    moves.canDig = true;
    bot.pathfinder.setMovements(moves);
    for (let i = 0; i < count * 3 && countItem(logs) - start < count; i++) {
      const b = findBlock(logs, 40);
      if (!b) break;
      await bot.pathfinder.goto(new pf.goals.GoalBlock(b.position.x, b.position.y, b.position.z));
      await bot.dig(b);
    }
    return { got: countItem(logs) - start, total: inventorySummary() };
  },

  dig: async () => {
    const t = bot.blockAt(bot.entity.position.offset(0, -1, 0));
    if (!t || t.name === 'air' || t.name === 'bedrock') return { dug: null };
    await bot.dig(t);
    return { dug: t.name };
  },

  pickup: async () => {
    const moves = new pf.Movements(bot);
    bot.pathfinder.setMovements(moves);
    let taken = 0;
    for (let i = 0; i < 12; i++) {
      const e = bot.nearestEntity((x) => x.name === 'item');
      if (!e) break;
      try {
        await bot.pathfinder.goto(new pf.goals.GoalBlock(e.position.x, e.position.y, e.position.z));
        taken++;
      } catch (err) { break; }
    }
    return { trips: taken, inventory: inventorySummary() };
  },

  follow: async (_count, playerName, seconds = 8) => {
    const moves = new pf.Movements(bot);
    bot.pathfinder.setMovements(moves);
    const entry = playerName ? bot.players[playerName] : null;
    const p = (entry && entry.entity) || topPlayerEntity();
    if (!p) return { followed: null };
    const end = Date.now() + seconds * 1000;
    while (Date.now() < end) {
      await bot.pathfinder.goto(new pf.goals.GoalFollow(p, 3)).catch(() => {});
      await sleep(500);
    }
    return { followed: p.username || 'player' };
  },

  eat: async () => {
    const food = bot.inventory.items().find((it) => {
      try { return bot.registry.foodsByName[it.name]; } catch (e) { return false; }
    });
    if (!food) return { ate: null };
    await bot.equip(food, 'hand');
    await bot.consume();
    return { ate: food.name };
  },
};

function topPlayerEntity() {
  for (const p of Object.values(bot.players || {})) if (p.entity) return p.entity;
  return null;
}

async function runJob(job, args) {
  if (!jobs[job]) throw new Error('unknown job: ' + job);
  if (busy) throw new Error('busy with: ' + busy);
  busy = job;
  try {
    return await jobs[job].apply(null, args || []);
  } finally {
    busy = null;
    stopAll();
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve({}); }
    });
  });
}

function send(res, code, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  if (PANEL_KEY && req.headers['x-panel-key'] !== PANEL_KEY) return send(res, 401, { error: 'bad panel key' });

  const url = (req.url || '/').split('?')[0];
  const body = req.method === 'POST' ? await readBody(req) : {};

  try {
    if (url === '/status') return send(res, 200, status());
    if (url === '/jobs') return send(res, 200, { jobs: Object.keys(jobs) });

    if (req.method !== 'POST') return send(res, 405, { error: 'use POST for this path' });

    if (url === '/chat' || url === '/say') {
      bot.chat(String(body.text || ''));
      return send(res, 200, { ok: true, said: body.text || '' });
    }
    if (url === '/goto') {
      const moves = new pf.Movements(bot); moves.canDig = false;
      bot.pathfinder.setMovements(moves);
      await bot.pathfinder.goto(new pf.goals.GoalBlock(body.x, body.y, body.z));
      return send(res, 200, { ok: true, at: pos() });
    }
    if (url === '/look') {
      const Vec3 = require('vec3');
      await bot.lookAt(new Vec3(body.x, body.y, body.z));
      return send(res, 200, { ok: true });
    }
    if (url === '/mine') {
      const b = bot.blockAt(new (require('vec3'))(body.x, body.y, body.z));
      if (!b || b.name === 'air') return send(res, 400, { error: 'no block there' });
      await bot.dig(b);
      return send(res, 200, { ok: true, dug: b.name });
    }
    if (url === '/place') {
      const Vec3 = require('vec3');
      const target = new Vec3(body.x, body.y, body.z);
      const itemName = body.item || 'oak_planks';
      const item = bot.inventory.items().find((it) => it.name === itemName);
      if (!item) return send(res, 400, { error: 'no item: ' + itemName });
      await bot.equip(item, 'hand');
      const ref = bot.blockAt(target.offset(0, -1, 0));
      await bot.placeBlock(ref, new Vec3(0, 1, 0));
      return send(res, 200, { ok: true, placed: itemName });
    }
    if (url === '/follow') {
      const moves = new pf.Movements(bot); bot.pathfinder.setMovements(moves);
      const p = bot.players[body.player] && bot.players[body.player].entity;
      if (!p) return send(res, 400, { error: 'player not here: ' + body.player });
      bot.pathfinder.setGoal(new pf.goals.GoalFollow(p, 3), true);
      return send(res, 200, { ok: true, following: body.player });
    }
    if (url === '/job') {
      const out = await runJob(String(body.job || ''), [body.count, body.player, body.seconds]);
      return send(res, 200, { ok: true, job: body.job, result: out, at: pos() });
    }
    if (url === '/stop') { busy = null; stopAll(); return send(res, 200, { ok: true }); }
    if (url === '/quit') { bot.quit(); return send(res, 200, { ok: true }); }

    return send(res, 404, { error: 'unknown path', paths: ['/status', '/jobs', '/chat', '/say', '/goto', '/look', '/mine', '/place', '/follow', '/job', '/stop', '/quit'] });
  } catch (e) {
    lastError = e.message;
    return send(res, 500, { error: e.message });
  }
});

server.listen(controlPort, () => {
  console.log(`[${name}] panel on http://0.0.0.0:${controlPort} -> server ${HOST}:${PORT} (${VERSION})`);
});

setInterval(() => {
  try {
    if (!bot.entity) return;
    if (bot.food < 12) jobs.eat().catch(() => {});
  } catch (e) {}
}, 60000);
