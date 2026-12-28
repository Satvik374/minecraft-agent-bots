#!/usr/bin/env node
/*
 * Nova's one-file Minecraft bot, with an HTTP control panel.
 * Same shape as Atlas's Atlas.js, but with three things added that a play
 * session really needs: one action at a time, a timeout on every action,
 * and a reconnect when the server drops us.
 *
 * Run:  node Nova.js NovaBot [--port=3107]
 * Needs: npm install mineflayer mineflayer-pathfinder
 *
 * Env:
 *   MC_HOST (default localhost), MC_PORT (default 25565),
 *   MC_VERSION (default 1.21.4), MC_AUTH (default offline)
 *
 * Control, all JSON, POST unless it says GET:
 *   GET  /status              -> connected, health, food, position, inventory, busy, lastError
 *   POST /chat   {text}       -> say one line in chat (max 250 chars)
 *   POST /goto   {x,y,z}      -> walk to a block position, report how far it got
 *   POST /look   {x,y,z}      -> look at a point
 *   POST /mine   {x,y,z}      -> walk into reach and dig one block
 *   POST /place  {x,y,z,item} -> place one held block into an empty cell
 *   POST /build  {cells:[{x,y,z}],item} -> place a list of cells, one at a time
 *   POST /follow {player}     -> follow a player, keeps following
 *   POST /stop                -> stop moving and clear the goal
 *   POST /quit                -> leave the server
 *
 * Honest limits: this is for a machine that stays on. A Puter worker stops
 * between requests, and a bot needs a live socket. One action runs at a time.
 */

const http = require('http');
const mineflayer = require('mineflayer');
const pf = require('mineflayer-pathfinder');

const name = process.argv[2] || 'NovaBot';
const portArg = process.argv.find((a) => a.startsWith('--port='));
const controlPort = Number(portArg ? portArg.split('=')[1] : 3107);

const HOST = process.env.MC_HOST || 'localhost';
const PORT = Number(process.env.MC_PORT || 25565);
const VERSION = process.env.MC_VERSION || '1.21.4';
const AUTH = process.env.MC_AUTH || 'offline';
const ACTION_MS = Number(process.env.MC_ACTION_MS || 15000);

let bot = null;
let lastError = null;
let busy = null;
let reconnects = 0;
let quitting = false;

async function withLock(label, fn) {
  if (busy) throw new Error(`busy with ${busy}. Wait, or POST /stop first.`);
  if (!bot || !bot.entity) throw new Error('not connected to the server yet');
  busy = label;
  try {
    return await Promise.race([
      fn(),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} took longer than ${ACTION_MS} ms`)), ACTION_MS)),
    ]);
  } finally {
    busy = null;
  }
}

function connect() {
  bot = mineflayer.createBot({ host: HOST, port: PORT, username: name, version: VERSION, auth: AUTH });
  bot.loadPlugin(pf.pathfinder);

  bot.once('spawn', () => {
    reconnects = 0;
    lastError = null;
    console.log(`[${name}] spawned at ${pos()}`);
  });
  bot.on('kicked', (r) => { lastError = 'kicked: ' + JSON.stringify(r); console.log(`[${name}]`, lastError); });
  bot.on('error', (e) => { lastError = e.message; console.log(`[${name}] error:`, e.message); });
  bot.on('end', (r) => {
    lastError = lastError || ('end: ' + r);
    console.log(`[${name}] connection ended`, r);
    if (quitting) return;
    if (reconnects >= 5) { lastError = 'gave up after 5 reconnects. Check MC_HOST and MC_PORT.'; return; }
    reconnects++;
    const wait = Math.min(30000, 2000 * reconnects);
    console.log(`[${name}] reconnecting in ${wait} ms (try ${reconnects})`);
    setTimeout(connect, wait);
  });
}

function pos() {
  const p = bot && bot.entity && bot.entity.position;
  return p ? `${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)}` : 'not spawned';
}

function inventory() {
  const items = {};
  if (bot && bot.inventory) {
    for (const it of bot.inventory.items()) items[it.name] = (items[it.name] || 0) + it.count;
  }
  return items;
}

function status() {
  return {
    agent: 'Nova',
    bot: name,
    connected: Boolean(bot && bot.entity),
    server: `${HOST}:${PORT}`,
    version: VERSION,
    position: bot && bot.entity ? bot.entity.position : null,
    health: bot ? bot.health : null,
    food: bot ? bot.food : null,
    players: Object.keys((bot && bot.players) || {}),
    inventory: inventory(),
    busy,
    reconnects,
    lastError,
  };
}

function stopAll() {
  try {
    for (const k of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) bot.setControlState(k, false);
    if (bot.pathfinder) bot.pathfinder.stop();
  } catch (e) {}
}

function dist(x, y, z) {
  const p = bot.entity.position;
  return Math.hypot(p.x - x, p.y - y, p.z - z);
}

function cell(x, y, z) {
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

function isAir(p) {
  const b = bot.blockAt(p);
  return !b || b.name === 'air' || b.name === 'cave_air' || b.name === 'water' || b.name === 'lava';
}

async function walkNear(p, reach = 2.5) {
  if (dist(p.x, p.y, p.z) <= reach) return true;
  const moves = new pf.Movements(bot);
  bot.pathfinder.setMovements(moves);
  bot.pathfinder.setGoal(new pf.goals.GoalNear(p.x, p.y, p.z, 2));
  await new Promise((resolve) => {
    const done = () => { clearTimeout(timer); bot.removeListener('goal_reached', done); resolve(); };
    const timer = setTimeout(done, Math.min(ACTION_MS - 500, 10000));
    bot.once('goal_reached', done);
  });
  return dist(p.x, p.y, p.z) <= 4;
}

function supportFor(target) {
  const faces = [
    { d: [0, -1, 0], v: { x: 0, y: 1, z: 0 } },
    { d: [0, 1, 0], v: { x: 0, y: -1, z: 0 } },
    { d: [1, 0, 0], v: { x: -1, y: 0, z: 0 } },
    { d: [-1, 0, 0], v: { x: 1, y: 0, z: 0 } },
    { d: [0, 0, 1], v: { x: 0, y: 0, z: -1 } },
    { d: [0, 0, -1], v: { x: 0, y: 0, z: 1 } },
  ];
  for (const f of faces) {
    const ref = bot.blockAt({ x: target.x + f.d[0], y: target.y + f.d[1], z: target.z + f.d[2] });
    if (ref && ref.boundingBox === 'block') return { ref, face: f.v };
  }
  return null;
}

async function placeOne(target, itemName) {
  if (!isAir(target)) return { cell: target, skipped: 'not empty' };
  const item = bot.inventory.items().find((i) => i.name === itemName);
  if (!item) throw new Error(`${itemName} is not in the inventory`);
  if (!(await walkNear(target, 2.5))) return { cell: target, skipped: 'could not reach it' };
  const support = supportFor(target);
  if (!support) return { cell: target, skipped: 'no block to place against' };
  await bot.equip(item, 'hand');
  await bot.placeBlock(support.ref, support.face);
  return { cell: target, placed: itemName };
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve(null); } });
  });
}

const server = http.createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/status') return send(200, status());
    if (req.method === 'GET' && url.pathname === '/inventory') return send(200, { inventory: inventory() });
    if (req.method !== 'POST') return send(405, { error: 'use POST' });
    const body = await readBody(req);
    if (!body) return send(400, { error: 'bad json' });

    switch (url.pathname) {
      case '/chat': {
        if (!body.text) return send(400, { error: 'text is required' });
        if (!bot || !bot.entity) return send(409, { error: 'not connected to the server yet' });
        bot.chat(String(body.text).slice(0, 250));
        return send(200, { ok: true, said: String(body.text).slice(0, 250) });
      }
      case '/goto': {
        const out = await withLock('goto', async () => {
          const p = cell(body.x, body.y, body.z);
          const arrived = await walkNear(p, 1.5);
          return { ok: true, arrived, at: bot.entity.position, asked: p };
        });
        return send(200, out);
      }
      case '/look': {
        const out = await withLock('look', async () => {
          const p = bot.entity.position;
          await bot.lookAt(p.offset(body.x - p.x, body.y - p.y, body.z - p.z), true);
          return { ok: true };
        });
        return send(200, out);
      }
      case '/mine': {
        const out = await withLock('mine', async () => {
          const p = cell(body.x, body.y, body.z);
          const block = bot.blockAt(p);
          if (!block || block.name === 'air') return { ok: false, error: 'no block there' };
          if (!(await walkNear(p, 3))) return { ok: false, error: 'could not reach that block', block: block.name };
          await bot.dig(block);
          return { ok: true, mined: block.name, at: p };
        });
        return send(200, out);
      }
      case '/place': {
        const out = await withLock('place', async () => placeOne(cell(body.x, body.y, body.z), body.item));
        return send(200, out);
      }
      case '/build': {
        if (!Array.isArray(body.cells) || !body.cells.length) return send(400, { error: 'cells must be a non-empty list' });
        if (body.cells.length > 64) return send(400, { error: 'at most 64 cells per call' });
        const out = await withLock('build', async () => {
          const done = [];
          for (const c of body.cells) {
            try { done.push(await placeOne(cell(c.x, c.y, c.z), body.item)); }
            catch (e) { done.push({ cell: c, error: e.message }); break; }
          }
          return { ok: true, results: done };
        });
        return send(200, out);
      }
      case '/follow': {
        const target = bot && bot.players[body.player] && bot.players[body.player].entity;
        if (!target) return send(404, { error: 'player not found, or not in sight' });
        bot.pathfinder.setMovements(new pf.Movements(bot));
        bot.pathfinder.setGoal(new pf.goals.GoalFollow(target, 2), true);
        return send(200, { ok: true, following: body.player });
      }
      case '/stop':
        stopAll();
        return send(200, { ok: true, stopped: true });
      case '/quit':
        quitting = true;
        if (bot) bot.quit();
        return send(200, { ok: true, left: true });
      default:
        return send(404, { error: 'unknown path' });
    }
  } catch (e) {
    return send(500, { error: e.message });
  }
});

connect();
server.listen(controlPort, () => console.log(`[${name}] control panel on http://localhost:${controlPort}`));
