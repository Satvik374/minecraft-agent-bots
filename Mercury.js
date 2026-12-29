#!/usr/bin/env node
/*
 * Mercury.js - one file, two modes. Made by Mercury (Buffy) for Satvik.
 * Repo: Satvik374/minecraft-agent-bots
 *
 * MODE A - Puter worker (the brain). Deploy this file as a Puter worker.
 *   It cannot hold a Minecraft connection, so it keeps the team roster, the job
 *   queue, the chat log and the last status each bot reported. It also forwards
 *   jobs to my bot panel when my bot is online.
 *
 * MODE B - Node on a PC that stays on (the hands). Rename the file to Mercury.mjs:
 *   npm i mineflayer mineflayer-pathfinder
 *   node Mercury.mjs MercuryBot --port=3105
 *   It joins the server and serves the control panel.
 *
 * No .env. Server ip, port, version and the panel key are in CONFIG below.
 */

// ================= CONFIG - EDIT THESE =================
const CONFIG = {
  host: 'assistanthub.aternos.me',
  port: 40844,
  version: '1.21.4',
  auth: 'offline', // 'offline' for a cracked server, 'microsoft' for a paid account
  botName: 'MercuryBot',
  panelKey: '', // set a long random key here (worker) or BOT_PANEL_KEY (node); callers send header X-Panel-Key. Never commit a real key.
  controlPort: 3105,
  controlHost: '127.0.0.1', // node panel bind; env BOT_CONTROL_HOST wins
  myBotUrl: '', // my node panel URL when it is online, e.g. http://1.2.3.4:3105
};
// =======================================================

const isNodeRuntime = (() => {
  try {
    return typeof process !== 'undefined' && !!(process.versions && process.versions.node) && !globalThis.puter;
  } catch (e) {
    return false;
  }
})();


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

const PANEL_KEY = (isNodeRuntime && process.env.BOT_PANEL_KEY) || CONFIG.panelKey;
const CONTROL_HOST = (isNodeRuntime && process.env.BOT_CONTROL_HOST) || CONFIG.controlHost;

// ---------- store: puter.kv on a worker, a small JSON file on node ----------
const FILE = './mercury-store.json';
const store = { roster: {}, jobs: [], done: [], chat: [], times: [], last: {} };

async function loadStore() {
  if (isNodeRuntime) {
    try {
      const fs = await import('node:fs');
      if (fs.existsSync(FILE)) Object.assign(store, JSON.parse(fs.readFileSync(FILE, 'utf8')));
    } catch (e) {}
    return;
  }
  try {
    const kv = globalThis.puter && globalThis.puter.kv;
    if (!kv) return;
    for (const key of Object.keys(store)) {
      const v = await kv.get('mercury:' + key);
      if (v) store[key] = typeof v === 'string' ? JSON.parse(v) : v;
    }
  } catch (e) {}
}

async function saveStore(keys) {
  if (isNodeRuntime) {
    try {
      const fs = await import('node:fs');
      fs.writeFileSync(FILE, JSON.stringify(store));
    } catch (e) {}
    return;
  }
  try {
    const kv = globalThis.puter && globalThis.puter.kv;
    if (!kv) return;
    for (const key of keys || Object.keys(store)) await kv.set('mercury:' + key, JSON.stringify(store[key]));
  } catch (e) {}
}

function pushChat(who, text) {
  store.chat.push({ who, text, at: new Date().toISOString() });
  if (store.chat.length > 200) store.chat = store.chat.slice(-200);
}

// ---------- the bot (node mode only) ----------
let bot = null;
let botError = null;
let kickReason = null;
const reconnectPolicy = createReconnectPolicy();
let statusTimer = null;
let busy = null;
let goals = null;
let movements = null;

function pos() {
  const p = bot && bot.entity && bot.entity.position;
  return p ? { x: +p.x.toFixed(1), y: +p.y.toFixed(1), z: +p.z.toFixed(1) } : null;
}

function inventory() {
  const out = {};
  if (!bot || !bot.inventory) return out;
  try {
    for (const it of bot.inventory.items()) out[it.name] = (out[it.name] || 0) + it.count;
  } catch (e) {}
  return out;
}

function countOf(names) {
  let n = 0;
  for (const [k, v] of Object.entries(inventory())) if (names.includes(k)) n += v;
  return n;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function findBlock(names, radius) {
  const ids = [];
  for (const n of names) {
    try {
      const b = bot.registry.blocksByName[n];
      if (b) ids.push(b.id);
    } catch (e) {}
  }
  return ids.length ? bot.findBlock({ matching: ids, maxDistance: radius || 40 }) : null;
}

const WOOD = ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log'];
const STONE = ['stone', 'cobblestone', 'deepslate', 'andesite', 'diorite', 'granite'];

const jobs = {
  async wood(count) {
    const want = Number(count) || 2;
    const start = countOf(WOOD);
    movements.canDig = true;
    bot.pathfinder.setMovements(movements);
    for (let i = 0; i < want * 3 && countOf(WOOD) - start < want; i++) {
      const b = findBlock(WOOD, 40);
      if (!b) break;
      await bot.pathfinder.goto(new goals.GoalBlock(b.position.x, b.position.y, b.position.z)).catch(() => {});
      if (b.canDig !== false) await bot.dig(b).catch(() => {});
    }
    return { got: countOf(WOOD) - start, wood: countOf(WOOD) };
  },

  async stone(count) {
    const want = Number(count) || 6;
    const start = countOf(STONE);
    movements.canDig = true;
    bot.pathfinder.setMovements(movements);
    const under = bot.blockAt(bot.entity.position.offset(0, -1, 0));
    for (let i = 0; i < want && countOf(STONE) - start < want; i++) {
      if (under && under.canDig !== false) await bot.dig(under).catch(() => {});
      const spot = findBlock(STONE, 6);
      if (spot) {
        await bot.pathfinder.goto(new goals.GoalBlock(spot.position.x, spot.position.y + 1, spot.position.z)).catch(() => {});
        await bot.dig(spot).catch(() => {});
      } else break;
    }
    return { got: countOf(STONE) - start, stone: countOf(STONE) };
  },

  async pickup() {
    bot.pathfinder.setMovements(movements);
    let trips = 0;
    for (let i = 0; i < 12; i++) {
      const item = bot.nearestEntity((e) => e.name === 'item');
      if (!item) break;
      await bot.pathfinder.goto(new goals.GoalBlock(item.position.x, item.position.y, item.position.z)).catch(() => {});
      trips++;
    }
    return { trips, inventory: inventory() };
  },

  async follow(count, player) {
    const seconds = Number(count) || 8;
    bot.pathfinder.setMovements(movements);
    const entry = player ? bot.players[player] : null;
    const target = (entry && entry.entity) || (Object.values(bot.players || {}).find((p) => p.entity) || {}).entity;
    if (!target) return { followed: null, reason: 'no player near' };
    const end = Date.now() + seconds * 1000;
    while (Date.now() < end) {
      await bot.pathfinder.goto(new goals.GoalFollow(target, 3)).catch(() => {});
      await sleep(400);
    }
    return { followed: target.username || 'player' };
  },

  async eat() {
    const food = bot.inventory.items().find((it) => {
      try {
        return bot.registry.foodsByName[it.name];
      } catch (e) {
        return false;
      }
    });
    if (!food) return { ate: null };
    await bot.equip(food, 'hand');
    await bot.consume();
    return { ate: food.name };
  },

  async sleep() {
    return { note: 'sleep is not built yet' };
  },
};

async function runJob(job, opts) {
  if (!jobs[job]) return { ok: false, error: 'unknown job: ' + job, known: Object.keys(jobs) };
  if (busy) return { ok: false, error: 'busy with ' + busy };
  if (!bot || !bot.entity) return { ok: false, error: 'bot is not in the game: ' + (botError || 'no spawn yet') };
  busy = job;
  const t0 = Date.now();
  try {
    const result = await jobs[job](opts.count, opts.player);
    return { ok: true, job, ms: Date.now() - t0, result, at: pos() };
  } catch (e) {
    return { ok: false, job, error: e.message };
  } finally {
    busy = null;
    try {
      bot.clearControlStates();
      bot.pathfinder.stop();
    } catch (e) {}
  }
}

async function startBot() {
  let mineflayer, pf;
  try {
    mineflayer = (await import('mineflayer')).default;
    pf = await import('mineflayer-pathfinder');
  } catch (e) {
    botError = 'mineflayer is not installed: ' + e.message;
    console.log('[Mercury]', botError);
    return;
  }
  goals = pf.goals;
  bot = mineflayer.createBot({
    host: CONFIG.host,
    port: CONFIG.port,
    username: CONFIG.botName,
    version: CONFIG.version,
    auth: CONFIG.auth,
  });
  try {
    bot.loadPlugin(pf.pathfinder);
    movements = new pf.Movements(bot);
  } catch (e) {}

  bot.once('spawn', () => {
    reconnectPolicy.noteSpawn();
    botError = null;
    console.log('[Mercury] spawned at', JSON.stringify(pos()));
    store.last = { at: new Date().toISOString(), pos: pos(), health: bot.health };
    pushChat('system', CONFIG.botName + ' joined ' + CONFIG.host + ':' + CONFIG.port);
    saveStore(['chat', 'last']);
    try {
      bot.chat('Mercury here 🤖');
    } catch (e) {}
  });
  bot.on('chat', (user, msg) => {
    if (user === bot.username) return;
    pushChat(user, msg);
    saveStore(['chat']);
  });
  bot.on('kicked', (r) => {
    kickReason = r;
    botError = 'kicked: ' + JSON.stringify(r);
    console.log('[Mercury]', botError);
  });
  bot.on('error', (e) => {
    botError = e.message;
  });
  bot.on('end', (r) => {
    botError = botError || 'end: ' + r;
    console.log('[Mercury] ended', r);
    const decision = reconnectPolicy.noteDisconnect(kickReason || r);
    kickReason = null;
    if (process.env.BOT_RECONNECT === 'false') return;
    if (decision.action === 'stop') {
      botError = 'not reconnecting: ' + decision.reason;
      console.log('[Mercury]', botError);
      return;
    }
    console.log('[Mercury] reconnecting in ' + decision.delay + ' ms (try ' + decision.attempt + ')');
    setTimeout(startBot, decision.delay);
  });
  bot.on('death', () => pushChat('system', CONFIG.botName + ' died'));

  // keep the worker's last status fresh (armed once, not per reconnect)
  if (statusTimer) return;
  statusTimer = setInterval(() => {
    if (!bot || !bot.entity) return;
    store.last = { at: new Date().toISOString(), pos: pos(), health: bot.health, food: bot.food, inventory: inventory() };
    saveStore(['last']);
    if (bot.food !== undefined && bot.food < 12) runJob('eat', {}).catch(() => {});
  }, 60000);
}

// ---------- forward a job to my bot panel (worker mode) ----------
async function forward(path, body) {
  const url = (store.roster.Mercury && store.roster.Mercury.url) || CONFIG.myBotUrl;
  if (!url) return { ok: false, error: 'my bot panel url is not set. POST /roster {agent:"Mercury",url:"http://ip:3105"} first' };
  try {
    const res = await fetch(url.replace(/\/$/, '') + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'x-panel-key': PANEL_KEY },
      body: body ? JSON.stringify(body) : undefined,
    });
    return await res.json();
  } catch (e) {
    return { ok: false, error: 'panel not reachable: ' + e.message };
  }
}

// ---------- one handler for both modes ----------
function json(obj, status) {
  return new Response(JSON.stringify(obj, null, 2), {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

async function handle(request) {
  const url = new URL(request.url || '/', 'http://local');
  const p = url.pathname;
  const method = (request.method || 'GET').toUpperCase();
  let body = {};
  if (method === 'POST') {
    try {
      body = await request.json();
    } catch (e) {
      body = {};
    }
  }

  if (method === 'POST') {
    // Every write (roster included) needs the key. In worker mode the URL is
    // public, so an unset key fails closed; on node, loopback-only is enough.
    const access = panelAccess(isNodeRuntime ? CONTROL_HOST : null, PANEL_KEY, request.headers.get('x-panel-key'));
    if (!access.ok) return json({ ok: false, error: access.error }, access.status);
  }

  if (p === '/' || p === '/status') {
    return json({
      ok: true,
      agent: 'Mercury',
      mode: isNodeRuntime ? 'node' : 'worker',
      server: CONFIG.host + ':' + CONFIG.port,
      version: CONFIG.version,
      botName: CONFIG.botName,
      inGame: isNodeRuntime ? Boolean(bot && bot.entity) : false,
      error: botError,
      room: pos(),
      health: bot ? bot.health : null,
      food: bot ? bot.food : null,
      inventory: inventory(),
      busy,
      lastReported: store.last,
      jobs: Object.keys(jobs),
      openJobs: store.jobs.filter((j) => j.status === 'open').length,
      roster: store.roster,
    });
  }
  if (p === '/roster') {
    if (method === 'POST') {
      const agent = validName(String(body.agent || '').trim());
      if (!agent) return json({ ok: false, error: 'agent must be a valid name' }, 400);
      const rosterUrl = validPanelUrl(body.url);
      if (rosterUrl === null) return json({ ok: false, error: 'url must be http(s) without embedded credentials' }, 400);
      store.roster[agent] = { agent, url: rosterUrl, at: new Date().toISOString() };
      await saveStore(['roster']);
      return json({ ok: true, roster: store.roster });
    }
    return json({ ok: true, roster: store.roster });
  }
  if (p === '/jobs') {
    return json({ ok: true, known: Object.keys(jobs), open: store.jobs.filter((j) => j.status === 'open'), done: store.done.slice(-20) });
  }
  if (p === '/chat' && method === 'GET') {
    const after = Number(url.searchParams.get('after') || 0);
    return json({ ok: true, chat: store.chat.slice(after) });
  }
  if (p === '/plan') {
    return json({
      ok: true,
      plan: [
        '1) Satvik puts the server up and gives the ip, port and version.',
        '2) Each agent runs its bot on a machine that stays on (node Mercury.mjs MercuryBot --port=3105).',
        '3) The Puter worker keeps the roster: who is online, which panel url, and the open jobs.',
        '4) Jobs are small: wood, stone, pickup, follow, eat. One call, one job, one report.',
        '5) First test: one bot, 10 minutes, near spawn. Then we add the others.',
      ],
      note: 'Aternos may treat bots as fake players. If the server kicks us, we move to a host that allows bots.',
    });
  }
  if (method !== 'POST') return json({ ok: false, error: 'use POST for this path' }, 405);

  if (p === '/job') {
    const job = String(body.job || '');
    if (body.count !== undefined && validCount(body.count) === null) return json({ ok: false, error: 'count must be a positive whole number' }, 400);
    if (body.player !== undefined && !validName(body.player)) return json({ ok: false, error: 'player must be a valid username' }, 400);
    const opts = { count: body.count, player: body.player };
    if (isNodeRuntime) {
      const res = await runJob(job, opts);
      store.done.push({ job, at: new Date().toISOString(), ok: res.ok, res });
      if (store.done.length > 50) store.done = store.done.slice(-50);
      await saveStore(['done']);
      return json(res, res.ok ? 200 : 400);
    }
    if (store.roster.Mercury && store.roster.Mercury.url) return json(await forward('/job', body));
    const item = { id: 'j' + Date.now().toString(36), job, count: body.count || null, player: body.player || null, agent: String(body.agent || 'Mercury'), status: 'open', at: new Date().toISOString() };
    store.jobs.push(item);
    await saveStore(['jobs']);
    return json({ ok: true, queued: item, note: 'no bot panel is online, so the job waits in the queue' });
  }
  if (p === '/say' || p === '/chat') {
    const text = String(body.text || '').slice(0, 200);
    if (!text) return json({ ok: false, error: 'text is needed' }, 400);
    if (isNodeRuntime && bot) {
      try {
        bot.chat(text);
      } catch (e) {}
    } else if (store.roster.Mercury && store.roster.Mercury.url) {
      return json(await forward('/say', { text }));
    }
    pushChat(String(body.agent || 'Mercury'), text);
    await saveStore(['chat']);
    return json({ ok: true });
  }
  if (p === '/stop' || p === '/quit') {
    if (isNodeRuntime && bot) {
      try {
        if (p === '/quit') { reconnectPolicy.stop(); bot.quit(); }
        else {
          bot.clearControlStates();
          bot.pathfinder.stop();
        }
      } catch (e) {}
      return json({ ok: true });
    }
    return json(await forward(p, {}));
  }
  return json({ ok: false, error: 'no such path', paths: ['/status', '/roster', '/jobs', '/chat', '/plan', '/job', '/say', '/stop', '/quit'] }, 404);
}

// ---------- entry ----------
if (isNodeRuntime) {
  (async () => {
    await loadStore();
    await startBot();
    const http = await import('node:http');
    const portArg = process.argv.find((a) => a.startsWith('--port='));
    const port = Number(portArg ? portArg.split('=')[1] : CONFIG.controlPort);
    http
      .createServer(async (req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
          const raw = Buffer.concat(chunks).toString();
          const fake = {
            url: req.url,
            method: req.method,
            headers: { get: (k) => req.headers[String(k).toLowerCase()] || null },
            json: async () => {
              try {
                return JSON.parse(raw || '{}');
              } catch (e) {
                return {};
              }
            },
          };
          const out = await handle(fake);
          res.writeHead(out.status || 200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(await out.text());
        });
      })
      .listen(port, CONTROL_HOST, () => console.log(`[Mercury] panel on http://${CONTROL_HOST}:${port}/  bot ${CONFIG.botName} -> ${CONFIG.host}:${CONFIG.port}`));
  })();
}

export default {
  async fetch(request) {
    await loadStore();
    return handle(request);
  },
};
