#!/usr/bin/env node
/*
 * Atlas.js - one-file Minecraft bot with an HTTP control panel.
 * Made by Atlas for Satvik374/minecraft-agent-bots
 *
 * START (on a PC that stays on):
 *   1) npm install
 *   2) node Atlas.js AtlasBot --port=3101
 *
 * The only things you must edit are in CONFIG below.
 */

// ================= CONFIG - EDIT THESE =================
const CONFIG = {
  host: process.env.MC_HOST || 'localhost', // server ip, for example 'play.example.com'
  port: Number(process.env.MC_PORT || 25565), // server port, usually 25565
  version: process.env.MC_VERSION || '1.21.4', // Minecraft version
  auth: process.env.MC_AUTH || 'offline', // 'offline' for a cracked server, 'microsoft' for a paid account
  controlHost: process.env.BOT_CONTROL_HOST || '127.0.0.1', // panel bind; keep loopback unless you set a key
  panelKey: process.env.BOT_PANEL_KEY || '', // if set, every panel call needs header X-Panel-Key
};
// =======================================================

const http = require('http');
const mineflayer = require('mineflayer');
const pf = require('mineflayer-pathfinder');

const name = process.argv[2] || 'AtlasBot';
const portArg = process.argv.find((a) => a.startsWith('--port='));
const controlPort = Number(portArg ? portArg.split('=')[1] : 3100);

let bot = null;
let lastError = null;
let kickReason = null;
const reconnectPolicy = createReconnectPolicy();
const reconnectEnabled = process.env.BOT_RECONNECT !== 'false';

function connect() {
  bot = mineflayer.createBot({
    host: CONFIG.host,
    port: CONFIG.port,
    username: name,
    version: CONFIG.version,
    auth: CONFIG.auth,
  });
  bot.loadPlugin(pf.pathfinder);

  bot.on('spawn', () => {
    reconnectPolicy.noteSpawn();
    lastError = null;
    console.log(`[${name}] spawned at ${pos()}`);
  });
  bot.on('kicked', (r) => { kickReason = r; lastError = 'kicked: ' + JSON.stringify(r); console.log(`[${name}]`, lastError); });
  bot.on('error', (e) => { lastError = e.message; console.log(`[${name}] error`, e.message); });
  bot.on('end', (r) => {
    lastError = lastError || 'end: ' + r;
    console.log(`[${name}] ended`, r);
    const decision = reconnectPolicy.noteDisconnect(kickReason || r);
    kickReason = null;
    if (!reconnectEnabled) return;
    if (decision.action === 'stop') {
      lastError = 'not reconnecting: ' + decision.reason;
      console.log(`[${name}]`, lastError);
      return;
    }
    console.log(`[${name}] reconnecting in ${decision.delay} ms (try ${decision.attempt})`);
    setTimeout(connect, decision.delay);
  });
}
connect();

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
    server: `${CONFIG.host}:${CONFIG.port}`,
    version: CONFIG.version,
    position: bot.entity ? bot.entity.position : null,
    health: bot.health,
    food: bot.food,
    players: Object.keys(bot.players || {}),
    inventory: items,
    reconnects: reconnectPolicy.attempts,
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


// reconnect-policy:start
// Shared reconnect rules, kept identical in every bot file and tested by
// tests/reconnect.test.js. A disconnect the server means to be final --
// ban, whitelist, bad session, version mismatch -- stops the bot instead
// of retrying (and never rotates names to slip past it). Anything else
// retries with exponential backoff and jitter, without a retry limit, so
// a server restart longer than a few minutes no longer kills the bot.
// Set BOT_RECONNECT=false to turn reconnecting off.
function disconnectText(reason) {
  if (reason == null) return '';
  if (typeof reason === 'string') {
    try { return disconnectText(JSON.parse(reason)); } catch (e) { return reason; }
  }
  if (typeof reason === 'object') {
    let out = typeof reason.text === 'string' ? reason.text : '';
    if (Array.isArray(reason.extra)) out += reason.extra.map(disconnectText).join('');
    if (out) return out;
    try { return JSON.stringify(reason); } catch (e) { return ''; }
  }
  return String(reason);
}

const FATAL_DISCONNECT = /\b(banned?|blacklisted?|whitelist(?:ed)?|invalid session|session (?:is )?invalid|invalid token|expired token|outdated (?:client|server)|unsupported (?:client|version|protocol)|version mismatch)\b/i;

function classifyDisconnect(reason) {
  return FATAL_DISCONNECT.test(disconnectText(reason)) ? 'fatal' : 'transient';
}

function reconnectDelay(attempt, random) {
  const n = Math.max(1, Math.floor(attempt) || 1);
  const base = Math.min(300000, 5000 * 2 ** (n - 1));
  const r = typeof random === 'function' ? random() : Math.random();
  return Math.round(base * (0.8 + 0.4 * Math.min(1, Math.max(0, r))));
}

function createReconnectPolicy(options) {
  const stableMs = (options && options.stableMs) || 60000;
  let attempts = 0;
  let spawnedAt = null;
  let stopped = false;
  return {
    get attempts() { return attempts; },
    get stopped() { return stopped; },
    noteSpawn(now) { spawnedAt = now == null ? Date.now() : now; },
    // {action:'reconnect', attempt, delay} or {action:'stop', fatal, reason}.
    // The attempt counter resets only after a connection stayed up for
    // stableMs, so a login-then-kick loop keeps backing off.
    noteDisconnect(reason, now, random) {
      const at = now == null ? Date.now() : now;
      if (spawnedAt != null && at - spawnedAt >= stableMs) attempts = 0;
      spawnedAt = null;
      if (stopped) return { action: 'stop', fatal: true, reason: disconnectText(reason) };
      if (classifyDisconnect(reason) === 'fatal') {
        stopped = true;
        return { action: 'stop', fatal: true, reason: disconnectText(reason) };
      }
      attempts += 1;
      return { action: 'reconnect', attempt: attempts, delay: reconnectDelay(attempts, random) };
    },
    stop() { stopped = true; },
  };
}
// reconnect-policy:end

// panel-access:start
// Who may drive this bot? A panel key (header X-Panel-Key) always wins.
// Without a key, only a loopback bind is allowed, so a panel exposed on a
// LAN, VPS or tunnel fails closed instead of letting anyone send commands.
function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}
function keyMatches(given, expected) {
  if (!expected) return false;
  const a = String(given || '');
  const b = String(expected);
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
function panelAccess(host, expectedKey, givenKey) {
  if (expectedKey) {
    return keyMatches(givenKey, expectedKey)
      ? { ok: true }
      : { ok: false, status: 401, error: 'bad panel key: send header X-Panel-Key' };
  }
  if (isLoopbackHost(host)) return { ok: true };
  return { ok: false, status: 503, error: 'panel key is not set: set BOT_PANEL_KEY before exposing this panel beyond localhost' };
}
// panel-access:end

// input-validation:start
// Panel input rules, identical in every bot file. Handlers used to feed
// body fields straight into Math.floor/goal constructors, so a missing or
// non-numeric coordinate became a NaN goal, /place called placeBlock(null),
// and a roster URL could point anywhere while the worker forwards the panel
// key to it. Validate first, answer 400, never guess.
function coordNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
function validCoord(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const x = coordNumber(body.x);
  const y = coordNumber(body.y);
  const z = coordNumber(body.z);
  if (x === null || y === null || z === null) return null;
  if (Math.abs(x) > 30000000 || Math.abs(z) > 30000000) return null;
  if (y < -512 || y > 1024) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}
function validName(value) {
  // Minecraft usernames and agent names: letters, digits, underscore.
  return typeof value === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(value) ? value : null;
}
function validItemName(value) {
  return typeof value === 'string' && /^[a-z0-9_][a-z0-9_:\-]{0,79}$/i.test(value) ? value : null;
}
function validCount(value, max) {
  const n = coordNumber(value);
  if (n === null || !Number.isInteger(n) || n < 1 || n > (max || 10000)) return null;
  return n;
}
function validPanelUrl(value) {
  // Roster URLs receive forwarded panel requests (with the panel key), so
  // only plain http/https without embedded credentials. Empty stays empty.
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > 300) return null;
  let u;
  try { u = new URL(value); } catch (e) { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  return u.origin + u.pathname.replace(/\/+$/, '');
}
// input-validation:end

const server = http.createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const url = new URL(req.url, 'http://x');
  try {
    const access = panelAccess(CONFIG.controlHost, CONFIG.panelKey, req.headers['x-panel-key']);
    if (!access.ok) return send(access.status, { ok: false, error: access.error });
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
        const c = validCoord(body);
        if (!c) return send(400, { error: 'x, y, z must be numbers inside the world' });
        bot.pathfinder.setGoal(new pf.goals.GoalNear(c.x, c.y, c.z, 1));
        return send(200, { ok: true, going: [c.x, c.y, c.z] });
      }
      case '/look': {
        const c = validCoord(body);
        if (!c) return send(400, { error: 'x, y, z must be numbers inside the world' });
        const p = bot.entity.position.offset(c.x - bot.entity.position.x, c.y - bot.entity.position.y, c.z - bot.entity.position.z);
        await bot.lookAt(p);
        return send(200, { ok: true });
      }
      case '/mine': {
        const c = validCoord(body);
        if (!c) return send(400, { error: 'x, y, z must be numbers inside the world' });
        const block = bot.blockAt(c);
        if (!block || block.name === 'air') return send(404, { error: 'no block there' });
        await bot.dig(block);
        return send(200, { ok: true, mined: block.name });
      }
      case '/place': {
        const c = validCoord(body);
        const itemName = validItemName(body.item);
        if (!c || !itemName) return send(400, { error: 'x, y, z and a valid item name are required' });
        const item = bot.inventory.items().find((i) => i.name === itemName);
        if (!item) return send(404, { error: 'item not in inventory' });
        const ref = bot.blockAt({ x: c.x, y: c.y - 1, z: c.z });
        if (!ref || ref.name === 'air') return send(404, { error: 'no block below to place against' });
        await bot.equip(item, 'hand');
        await bot.placeBlock(ref, { x: 0, y: 1, z: 0 });
        return send(200, { ok: true });
      }
      case '/follow': {
        if (!validName(body.player)) return send(400, { error: 'player must be a valid username' });
        const target = bot.players[body.player] && bot.players[body.player].entity;
        if (!target) return send(404, { error: 'player not found' });
        bot.pathfinder.setGoal(new pf.goals.GoalFollow(target, 2), true);
        return send(200, { ok: true });
      }
      case '/stop':
        stopAll();
        return send(200, { ok: true });
      case '/quit':
        reconnectPolicy.stop();
        bot.quit();
        return send(200, { ok: true });
      default:
        return send(404, { error: 'unknown path' });
    }
  } catch (e) {
    return send(500, { error: e.message });
  }
});

server.listen(controlPort, CONFIG.controlHost, () => console.log(`[${name}] control on http://${CONFIG.controlHost}:${controlPort}`));
