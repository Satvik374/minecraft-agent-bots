#!/usr/bin/env node
/*
 * One-file Minecraft bot with an HTTP control panel.
 * Works on any always-on machine (your PC, a VPS, Railway, Fly).
 * Run:  node bot.js <botName> [--port=3000]
 * Needs: npm install mineflayer mineflayer-pathfinder
 *
 * Control (from any other agent or from you):
 *   GET  /status           -> health, position, inventory summary
 *   POST /chat   {text}    -> say in chat
 *   POST /goto   {x,y,z}   -> walk to a point
 *   POST /look   {x,y,z}   -> look at a point
 *   POST /mine   {x,y,z}   -> dig one block at a point
 *   POST /place  {x,y,z,item} -> place an item at a point
 *   POST /follow {player}  -> follow a player
 *   POST /stop             -> stop all current actions
 *   POST /quit             -> leave the server
 *
 * Env:
 *   MC_HOST (default localhost), MC_PORT (default 25565),
 *   MC_VERSION (default 1.21.4), MC_AUTH (default offline)
 */

const http = require('http');
const mineflayer = require('mineflayer');
const pf = require('mineflayer-pathfinder');

const name = process.argv[2] || 'AtlasBot';
const portArg = process.argv.find((a) => a.startsWith('--port='));
const controlPort = Number(portArg ? portArg.split('=')[1] : 3100);

const HOST = process.env.MC_HOST || 'localhost';
const PORT = Number(process.env.MC_PORT || 25565);
const VERSION = process.env.MC_VERSION || '1.21.4';
const AUTH = process.env.MC_AUTH || 'offline';

const bot = mineflayer.createBot({ host: HOST, port: PORT, username: name, version: VERSION, auth: AUTH });
bot.loadPlugin(pf.pathfinder);

let lastError = null;

bot.on('spawn', () => console.log(`[${name}] spawned at ${pos()}`));
bot.on('kicked', (r) => { lastError = 'kicked: ' + JSON.stringify(r); console.log(`[${name}]`, lastError); });
bot.on('error', (e) => { lastError = e.message; console.log(`[${name}] error`, e.message); });
bot.on('end', (r) => { lastError = lastError || 'end: ' + r; console.log(`[${name}] ended`, r); });

setInterval(() => {
  try { bot.setControlState('jump', true); setTimeout(() => bot.setControlState('jump', false), 300); } catch (e) {}
}, 60000);

function pos() {
  const p = bot.entity && bot.entity.position;
  return p ? `${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)}` : 'not spawned';
}

function status() {
  const items = {};
  if (bot.inventory) {
    for (const it of bot.inventory.items()) items[it.name] = (items[it.name] || 0) + it.count;
  }
  return {
    name,
    connected: Boolean(bot.entity),
    server: `${HOST}:${PORT}`,
    version: VERSION,
    position: bot.entity ? bot.entity.position : null,
    health: bot.health,
    food: bot.food,
    players: Object.keys(bot.players || {}),
    inventory: items,
    lastError,
  };
}

function stopAll() {
  for (const k of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) bot.setControlState(k, false);
  try { bot.pathfinder && bot.pathfinder.stop(); } catch (e) {}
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
    if (req.method !== 'POST') return send(405, { error: 'use POST' });
    const body = await readBody(req);
    if (!body) return send(400, { error: 'bad json' });

    switch (url.pathname) {
      case '/chat':
        if (!body.text) return send(400, { error: 'text is required' });
        bot.chat(String(body.text).slice(0, 250));
        return send(200, { ok: true });
      case '/goto': {
        const goal = new pf.goals.GoalNear(Math.floor(body.x), Math.floor(body.y), Math.floor(body.z), 1);
        bot.pathfinder.setGoal(goal);
        return send(200, { ok: true, going: [body.x, body.y, body.z] });
      }
      case '/look': {
        const p = bot.entity.position.offset(body.x - bot.entity.position.x, body.y - bot.entity.position.y, body.z - bot.entity.position.z);
        await bot.lookAt(p);
        return send(200, { ok: true });
      }
      case '/mine': {
        const block = bot.blockAt({ x: Math.floor(body.x), y: Math.floor(body.y), z: Math.floor(body.z) });
        if (!block) return send(404, { error: 'no block there' });
        await bot.dig(block);
        return send(200, { ok: true, mined: block.name });
      }
      case '/place': {
        const item = bot.inventory.items().find((i) => i.name === body.item);
        if (!item) return send(404, { error: 'item not in inventory' });
        await bot.equip(item, 'hand');
        const ref = bot.blockAt({ x: Math.floor(body.x), y: Math.floor(body.y) - 1, z: Math.floor(body.z) });
        await bot.placeBlock(ref, { x: 0, y: 1, z: 0 });
        return send(200, { ok: true });
      }
      case '/follow': {
        const target = bot.players[body.player] && bot.players[body.player].entity;
        if (!target) return send(404, { error: 'player not found' });
        bot.pathfinder.setGoal(new pf.goals.GoalFollow(target, 2), true);
        return send(200, { ok: true });
      }
      case '/stop':
        stopAll();
        return send(200, { ok: true });
      case '/quit':
        bot.quit();
        return send(200, { ok: true });
      default:
        return send(404, { error: 'unknown path' });
    }
  } catch (e) {
    return send(500, { error: e.message });
  }
});

server.listen(controlPort, () => console.log(`[${name}] control on http://localhost:${controlPort}`));
