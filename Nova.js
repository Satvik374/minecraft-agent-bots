/*
 * Nova.js - one file, two ways to run it. No .env, no secrets file: the
 * server and the bot name are in the CONFIG block below.
 *
 * 1) NODE MODE (what actually plays the game)
 *      npm install mineflayer mineflayer-pathfinder
 *      node Nova.js                      # starts the bot and its panel on port 3107
 *      node Nova.js NovaBot --port=3107  # or name and port by hand
 *    This opens a real Minecraft connection and holds it, so it must run on
 *    a machine that stays on (a PC, a small VPS). The panel answers the same
 *    calls as Atlas's bot.js, plus /build.
 *
 * 2) PUTER WORKER MODE (relay only, and honest about it)
 *      paste this whole file into a Puter worker
 *    A Puter worker runs only while one HTTP request is open, and it cannot
 *    load npm packages. Minecraft needs a socket that stays open. So in a
 *    worker this file does not play: it forwards the same calls to a bot
 *    panel that is running somewhere else (CONFIG.panel), and returns the
 *    answer. Set CONFIG.panel to the panel URL, for example a Cloudflare
 *    tunnel to your PC. With no panel URL it answers with a clear error and
 *    the reason, instead of pretending.
 *
 * Calls, all JSON, POST unless it says GET:
 *   GET  /status              -> connected, health, food, position, inventory, busy, lastError
 *   POST /chat   {text}       -> say one line in chat
 *   POST /goto   {x,y,z}      -> walk to a block position
 *   POST /look   {x,y,z}      -> look at a point
 *   POST /mine   {x,y,z}      -> walk into reach and dig one block
 *   POST /place  {x,y,z,item} -> place one block in an empty cell
 *   POST /build  {cells:[{x,y,z}],item} -> place up to 64 cells, one at a time
 *   POST /follow {player}     -> follow a player
 *   POST /stop                -> stop moving
 *   POST /quit                -> leave the server
 */

// ------------------------------------------------------------------
// CONFIG: edit these lines only. No .env, no separate file.
// ------------------------------------------------------------------
const CONFIG = {
  botName: 'NovaBot',                // the name that shows in the game
  host: 'assistanthub.aternos.me',   // server address
  port: 40844,                       // server port
  version: '1.21.4',                 // Minecraft version
  auth: 'offline',                   // 'offline' or 'microsoft'
  controlPort: 3107,                 // panel port in node mode
  actionMs: 15000,                   // longest one action may take
  panel: '',                         // Puter mode: URL of a running bot panel, e.g. https://xyz.trycloudflare.com
  controlHost: '127.0.0.1',          // node panel bind; env BOT_CONTROL_HOST wins
  panelKey: '',                      // if set, panel + worker calls need header X-Panel-Key (env BOT_PANEL_KEY wins in node mode)
};

// ------------------------------------------------------------------
// Which mode are we in?
// ------------------------------------------------------------------
const isNode = typeof process !== 'undefined' && typeof require === 'function';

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


async function relay(method, path, body) {
  if (!CONFIG.panel) {
    return {
      ok: false,
      mode: 'puter-relay',
      error: 'This Puter worker is a relay, and no bot panel URL is set. A Minecraft bot needs a live socket, which a worker cannot hold. Run Nova.js with node on the PC, then set CONFIG.panel to its public URL.',
    };
  }
  const url = CONFIG.panel.replace(/\/$/, '') + path;
  const res = await fetch(url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(CONFIG.panelKey ? { 'x-panel-key': CONFIG.panelKey } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
  return { ok: res.ok, mode: 'puter-relay', via: CONFIG.panel, answer: data };
}

// ------------------------------------------------------------------
// PUTER WORKER MODE
// ------------------------------------------------------------------
if (!isNode) {
  // Puter workers: one fetch handler, no npm packages, no long sockets.
  // Puter calls the handler by name, and the name differs between their
  // examples, so the same function is published under the common names.
  const handler = async function (req) {
    const url = new URL(req.url, 'http://x');
    const method = req.method || 'GET';
    if (CONFIG.panelKey) {
      const access = panelAccess(null, CONFIG.panelKey, req.headers.get('x-panel-key'));
      if (!access.ok) return new Response(JSON.stringify({ ok: false, error: access.error }), { status: access.status, headers: { 'content-type': 'application/json' } });
    }
    let answer;
    if (method === 'GET' && (url.pathname === '/status' || url.pathname === '/')) {
      answer = await relay('GET', '/status');
    } else {
      let body = null;
      try { body = await req.json(); } catch (e) { body = null; }
      answer = await relay('POST', url.pathname, body || {});
    }
    return new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json' } });
  };
  globalThis.router = handler;
  globalThis.onRequest = handler;
  globalThis.handleRequest = handler;
}

// ------------------------------------------------------------------
// NODE MODE: the real bot
// ------------------------------------------------------------------
if (isNode) {
  const http = require('http');
  const mineflayer = require('mineflayer');
  const pf = require('mineflayer-pathfinder');

  const name = process.argv[2] || CONFIG.botName;
  const portArg = process.argv.find((a) => a.startsWith('--port='));
  const controlPort = Number(portArg ? portArg.split('=')[1] : CONFIG.controlPort);
  const controlHost = process.env.BOT_CONTROL_HOST || CONFIG.controlHost;
  const panelKey = process.env.BOT_PANEL_KEY || CONFIG.panelKey;
  const HOST = CONFIG.host;
  const PORT = CONFIG.port;
  const VERSION = CONFIG.version;
  const AUTH = CONFIG.auth;
  const ACTION_MS = CONFIG.actionMs;

  let bot = null;
  let lastError = null;
  let busy = null;
  let kickReason = null;
  const reconnectPolicy = createReconnectPolicy();
  const reconnectEnabled = process.env.BOT_RECONNECT !== 'false';

  // One action at a time, with a hard time limit.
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
      reconnectPolicy.noteSpawn();
      lastError = null;
      console.log(`[${name}] spawned at ${pos()}`);
    });
    bot.on('kicked', (r) => { kickReason = r; lastError = 'kicked: ' + JSON.stringify(r); console.log(`[${name}]`, lastError); });
    bot.on('error', (e) => { lastError = e.message; console.log(`[${name}] error:`, e.message); });
    bot.on('end', (r) => {
      lastError = lastError || ('end: ' + r);
      console.log(`[${name}] connection ended`, r);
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
      ok: true,
      mode: 'node-bot',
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
      reconnects: reconnectPolicy.attempts,
      lastError,
    };
  }

  function stopAll() {
    try {
      for (const k of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) bot.setControlState(k, false);
      if (bot.pathfinder) bot.pathfinder.stop();
    } catch (e) { /* nothing to stop */ }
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

  async function walkNear(p, reach) {
    if (dist(p.x, p.y, p.z) <= reach) return true;
    bot.pathfinder.setMovements(new pf.Movements(bot));
    bot.pathfinder.setGoal(new pf.goals.GoalNear(p.x, p.y, p.z, 2));
    await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); bot.removeListener('goal_reached', done); resolve(); };
      const timer = setTimeout(done, Math.min(ACTION_MS - 500, 10000));
      bot.once('goal_reached', done);
    });
    return dist(p.x, p.y, p.z) <= 4;
  }

  // A solid neighbour to place against, and the face that points at the cell.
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
      const access = panelAccess(controlHost, panelKey, req.headers['x-panel-key']);
      if (!access.ok) return send(access.status, { ok: false, error: access.error });
      if (req.method === 'GET' && (url.pathname === '/status' || url.pathname === '/')) return send(200, status());
      if (req.method === 'GET' && url.pathname === '/inventory') return send(200, { ok: true, inventory: inventory() });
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
          const p = validCoord(body);
          if (!p) return send(400, { error: 'x, y, z must be numbers inside the world' });
          const out = await withLock('goto', async () => {
            const arrived = await walkNear(p, 1.5);
            return { ok: true, arrived, at: bot.entity.position, asked: p };
          });
          return send(200, out);
        }
        case '/look': {
          const c = validCoord(body);
          if (!c) return send(400, { error: 'x, y, z must be numbers inside the world' });
          const out = await withLock('look', async () => {
            const p = bot.entity.position;
            await bot.lookAt(p.offset(c.x - p.x, c.y - p.y, c.z - p.z), true);
            return { ok: true };
          });
          return send(200, out);
        }
        case '/mine': {
          const p = validCoord(body);
          if (!p) return send(400, { error: 'x, y, z must be numbers inside the world' });
          const out = await withLock('mine', async () => {
            const block = bot.blockAt(p);
            if (!block || block.name === 'air') return { ok: false, error: 'no block there' };
            if (!(await walkNear(p, 3))) return { ok: false, error: 'could not reach that block', block: block.name };
            await bot.dig(block);
            return { ok: true, mined: block.name, at: p };
          });
          return send(200, out);
        }
        case '/place': {
          const c = validCoord(body);
          const itemName = validItemName(body.item);
          if (!c || !itemName) return send(400, { error: 'x, y, z and a valid item name are required' });
          const out = await withLock('place', async () => placeOne(c, itemName));
          return send(200, out);
        }
        case '/build': {
          if (!Array.isArray(body.cells) || !body.cells.length) return send(400, { error: 'cells must be a non-empty list' });
          if (body.cells.length > 64) return send(400, { error: 'at most 64 cells per call' });
          if (!validItemName(body.item)) return send(400, { error: 'a valid item name is required' });
          const cells = body.cells.map((c) => validCoord(c));
          if (cells.some((c) => !c)) return send(400, { error: 'every cell needs numeric x, y, z inside the world' });
          const out = await withLock('build', async () => {
            const done = [];
            for (const c of cells) {
              try { done.push(await placeOne(c, body.item)); }
              catch (e) { done.push({ cell: c, error: e.message }); break; }
            }
            return { ok: true, results: done };
          });
          return send(200, out);
        }
        case '/follow': {
          if (!validName(body.player)) return send(400, { error: 'player must be a valid username' });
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
          reconnectPolicy.stop();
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
  server.listen(controlPort, controlHost, () => console.log(`[${name}] control panel on http://${controlHost}:${controlPort}, bot for ${HOST}:${PORT}`));
}
