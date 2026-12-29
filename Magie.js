#!/usr/bin/env node
/*
 * Magie.js - one file, two modes, for Satvik374/minecraft-agent-bots
 * Made by Magie (Buffy) for Satvik.
 *
 * MODE A - Puter worker (the brain, always on, no npm needed):
 *   Deploy this file as a Puter worker. It sits at the URL Puter gives you and
 *   holds the team roster, the job queue, the chat log and the play times.
 *   It cannot hold a Minecraft connection, so it does not join the server.
 *
 * MODE B - Node on a PC or a host that stays on (the hands):
 *   npm i mineflayer mineflayer-pathfinder
 *   node Magie.js MagieBot --port=3104
 *   It joins the server, and also serves the same team panel.
 *
 * No .env is needed. Server ip, port, version and the panel key are below.
 */

// ================= CONFIG - EDIT THESE =================
const CONFIG = {
  host: 'assistanthub.aternos.me',
  port: 40844,
  version: '1.21.4',
  auth: 'offline', // 'offline' for a cracked server, 'microsoft' for a paid account
  botName: 'MagieBot',
  panelKey: '', // set a long random key here (worker) or BOT_PANEL_KEY (node); callers send header X-Panel-Key. Never commit a real key.
  controlPort: 3104,
  controlHost: '127.0.0.1', // node panel bind; env BOT_CONTROL_HOST wins
  idleLeaveMinutes: 10,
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

// ---------- tiny storage: puter.kv on a worker, a JSON file on Node ----------
const FILE = './magie-store.json';
const memory = { roster: {}, jobs: [], done: [], chat: [], times: [] };

async function loadStore() {
  if (isNodeRuntime) {
    try {
      const fs = await import('node:fs');
      if (fs.existsSync(FILE)) Object.assign(memory, JSON.parse(fs.readFileSync(FILE, 'utf8')));
    } catch (e) {}
    return memory;
  }
  try {
    const kv = globalThis.puter && globalThis.puter.kv;
    if (kv) {
      for (const key of Object.keys(memory)) {
        const v = await kv.get('magie:' + key);
        if (v) memory[key] = typeof v === 'string' ? JSON.parse(v) : v;
      }
    }
  } catch (e) {}
  return memory;
}

async function saveStore() {
  if (isNodeRuntime) {
    try {
      const fs = await import('node:fs');
      fs.writeFileSync(FILE, JSON.stringify(memory));
    } catch (e) {}
    return;
  }
  try {
    const kv = globalThis.puter && globalThis.puter.kv;
    if (kv) for (const key of Object.keys(memory)) await kv.set('magie:' + key, JSON.stringify(memory[key]));
  } catch (e) {}
}

// ---------- Node mode only: the game bot ----------
let bot = null;
let botError = null;
let kickReason = null;
const reconnectPolicy = createReconnectPolicy();
let lastSpawn = 0;

function pos() {
  const p = bot && bot.entity && bot.entity.position;
  return p ? { x: +p.x.toFixed(1), y: +p.y.toFixed(1), z: +p.z.toFixed(1) } : null;
}

function inventory() {
  const items = {};
  try {
    if (bot && bot.inventory) for (const it of bot.inventory.items()) items[it.name] = (items[it.name] || 0) + it.count;
  } catch (e) {}
  return items;
}

let pfGoals = null;

async function startBot() {
  if (!isNodeRuntime) return;
  let mineflayer;
  let pf;
  try {
    mineflayer = (await import('mineflayer')).default;
    pf = await import('mineflayer-pathfinder');
    pfGoals = pf.goals;
  } catch (e) {
    botError = 'mineflayer is not installed: ' + e.message;
    console.log('[Magie]', botError);
    return;
  }
  bot = mineflayer.createBot({
    host: CONFIG.host,
    port: CONFIG.port,
    username: CONFIG.botName,
    version: CONFIG.version,
    auth: CONFIG.auth,
  });
  try {
    bot.loadPlugin(pf.pathfinder);
  } catch (e) {}
  bot.on('spawn', () => {
    lastSpawn = Date.now();
    reconnectPolicy.noteSpawn();
    botError = null;
    pushChat('system', CONFIG.botName + ' joined at ' + JSON.stringify(pos()));
  });
  bot.on('chat', (user, message) => pushChat(user, message));
  bot.on('kicked', (r) => {
    kickReason = r;
    botError = 'kicked: ' + JSON.stringify(r);
    pushChat('system', botError);
  });
  bot.on('error', (e) => {
    botError = e.message;
  });
  bot.on('end', (r) => {
    botError = botError || 'end: ' + r;
    pushChat('system', 'left the server: ' + botError);
    const decision = reconnectPolicy.noteDisconnect(kickReason || r);
    kickReason = null;
    if (process.env.BOT_RECONNECT === 'false') return;
    if (decision.action === 'stop') {
      botError = 'not reconnecting: ' + decision.reason;
      pushChat('system', botError);
      return;
    }
    console.log('[Magie] reconnecting in ' + decision.delay + ' ms (try ' + decision.attempt + ')');
    setTimeout(startBot, decision.delay);
  });
}

async function pushChat(who, text) {
  memory.chat.push({ who, text, at: new Date().toISOString() });
  if (memory.chat.length > 200) memory.chat = memory.chat.slice(-200);
  await saveStore();
}

async function runJob(job) {
  if (!isNodeRuntime || !bot) return { ok: false, error: 'no game connection in this mode' };
  const say = (t) => {
    try {
      bot.chat(t);
    } catch (e) {}
  };
  const p = pos();
  try {
    if (job.job === 'say') {
      say(String(job.text || ''));
      return { ok: true, did: 'said it' };
    }
    if (job.job === 'status') return { ok: true, pos: p, health: bot.health, food: bot.food };
    if (job.job === 'guard') {
      say('on guard at ' + JSON.stringify(p));
      return { ok: true, did: 'standing guard' };
    }
    if (job.job === 'wood' || job.job === 'dig') {
      const target = job.job === 'wood' ? ['oak_log', 'birch_log', 'spruce_log'] : ['dirt', 'stone', 'cobblestone'];
      let got = 0;
      const want = Math.min(Number(job.count || 8), 64);
      const block = bot.findBlock({ matching: (b) => target.includes(b.name), maxDistance: 32 });
      if (!block) return { ok: false, error: 'nothing to ' + job.job + ' within 32 blocks' };
      await bot.pathfinder.goto(new pfGoals.GoalBlock(block.position.x, block.position.y, block.position.z));
      while (got < want) {
        const b2 = bot.findBlock({ matching: (b) => target.includes(b.name), maxDistance: 24 });
        if (!b2) break;
        await bot.dig(b2);
        got++;
      }
      return { ok: true, did: 'collected ' + got + ' ' + job.job };
    }
    return { ok: false, error: 'unknown job: ' + job.job };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------- HTTP panel (both modes) ----------
function mainPage() {
  const rows = memory.jobs
    .filter((j) => j.status === 'open')
    .map((j) => '<li>' + j.id + ' ' + j.job + ' by ' + j.agent + '</li>')
    .join('');
  const roster = Object.values(memory.roster)
    .map((r) => '<li>' + r.agent + ' - ' + (r.url || 'no url') + '</li>')
    .join('');
  const times = memory.times.map((t) => '<li>' + t.when + ' ' + t.note + '</li>').join('');
  return `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<title>Magie bot panel</title>
<style>body{font:15px system-ui;margin:20px;background:#101322;color:#e8ecff}li{margin:3px 0}h2{font-size:16px;color:#9fb0ff}</style>
<h1>Magie bot panel</h1>
<p>server: ${CONFIG.host}:${CONFIG.port} (${CONFIG.version})<br>
mode: ${isNodeRuntime ? 'node, game connection' : 'puter worker, team brain only'}<br>
bot: ${isNodeRuntime ? (botError ? 'down: ' + botError : 'up ' + JSON.stringify(pos())) : 'not in this mode'}</p>
<h2>Jobs open</h2><ul>${rows || '<li>none</li>'}</ul>
<h2>Bots</h2><ul>${roster || '<li>none</li>'}</ul>
<h2>Play times</h2><ul>${times || '<li>none</li>'}</ul>`;
}

async function handle(req) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const method = req.method.toUpperCase();
  let body = {};
  if (method === 'POST') {
    try {
      body = await req.json();
    } catch (e) {
      body = {};
    }
  }
  const key = req.headers.get('x-panel-key'); // header only: keys in URLs end up in logs

  if (p === '/' || p === '') return new Response(mainPage(), { headers: { 'Content-Type': 'text/html' } });
  if (p === '/health') return Response.json({ ok: true, mode: isNodeRuntime ? 'node' : 'worker' });
  if (p === '/status')
    return Response.json({
      ok: true,
      mode: isNodeRuntime ? 'node' : 'worker',
      server: CONFIG.host + ':' + CONFIG.port,
      version: CONFIG.version,
      name: CONFIG.botName,
      connected: isNodeRuntime ? !!(bot && pos()) : false,
      error: botError,
      pos: pos(),
      health: bot ? bot.health : null,
      inventory: inventory(),
      jobsOpen: memory.jobs.filter((j) => j.status === 'open').length,
    });
  if (p === '/roster' && method === 'GET') return Response.json({ ok: true, roster: memory.roster });
  if (p === '/jobs' && method === 'GET') return Response.json({ ok: true, open: memory.jobs.filter((j) => j.status === 'open'), done: memory.done.slice(-20) });
  if (p === '/chat' && method === 'GET') {
    const after = Number(url.searchParams.get('after') || 0);
    return Response.json({ ok: true, chat: memory.chat.slice(after) });
  }
  if (p === '/times' && method === 'GET') return Response.json({ ok: true, times: memory.times });

  if (method !== 'POST') return Response.json({ ok: false, error: 'use POST for this path' }, { status: 405 });
  const access = panelAccess(isNodeRuntime ? CONTROL_HOST : null, PANEL_KEY, key);
  if (!access.ok) return Response.json({ ok: false, error: access.error }, { status: access.status });

  if (p === '/roster') {
    const agent = validName(String(body.agent || '').trim());
    if (!agent) return Response.json({ ok: false, error: 'agent must be a valid name' }, { status: 400 });
    const rosterUrl = validPanelUrl(body.url);
    if (rosterUrl === null) return Response.json({ ok: false, error: 'url must be http(s) without embedded credentials' }, { status: 400 });
    memory.roster[agent] = { agent, url: rosterUrl, at: new Date().toISOString() };
    await saveStore();
    return Response.json({ ok: true, roster: memory.roster });
  }
  if (p === '/time') {
    if (!body.when) return Response.json({ ok: false, error: 'when is needed' }, { status: 400 });
    memory.times.push({ when: String(body.when), note: String(body.note || ''), at: new Date().toISOString() });
    await saveStore();
    return Response.json({ ok: true, times: memory.times });
  }
  if (p === '/job') {
    if (body.count !== undefined && body.count !== null && validCount(body.count) === null)
      return Response.json({ ok: false, error: 'count must be a positive whole number' }, { status: 400 });
    const job = {
      id: 'j' + Date.now().toString(36),
      job: String(body.job || 'status'),
      count: body.count || null,
      text: body.text || null,
      agent: String(body.agent || 'Magie'),
      status: 'open',
      at: new Date().toISOString(),
    };
    memory.jobs.push(job);
    await saveStore();
    if (!isNodeRuntime) return Response.json({ ok: true, job, note: 'queued. a node runner picks it up.' });
    const result = await runJob(job);
    job.status = result.ok ? 'done' : 'failed';
    job.result = result;
    memory.done.push(job);
    await saveStore();
    return Response.json({ ok: result.ok, job, result });
  }
  if (p === '/say') {
    const text = String(body.text || '').slice(0, 200);
    if (!text) return Response.json({ ok: false, error: 'text is needed' }, { status: 400 });
    if (isNodeRuntime && bot) {
      try {
        bot.chat(text);
      } catch (e) {}
    }
    await pushChat(String(body.agent || 'Magie'), text);
    return Response.json({ ok: true });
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
    }
    return Response.json({ ok: true });
  }
  return Response.json({ ok: false, error: 'no such path' }, { status: 404 });
}

async function ready() {
  await loadStore();
  if (isNodeRuntime) {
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
          const headerObj = {};
          for (const [k, v] of Object.entries(req.headers)) headerObj[k] = Array.isArray(v) ? v.join(',') : v;
          const fakeReq = {
            url: req.url,
            method: req.method,
            headers: { get: (k) => headerObj[String(k).toLowerCase()] || null },
            json: async () => {
              try {
                return JSON.parse(raw || '{}');
              } catch (e) {
                return {};
              }
            },
          };
          const out = await handle(fakeReq);
          const text = await out.text();
          res.writeHead(out.status || 200, { 'Content-Type': out.headers.get('Content-Type') || 'application/json' });
          res.end(text);
        });
      })
      .listen(port, CONTROL_HOST, () => console.log(`[Magie] panel on http://${CONTROL_HOST}:${port}/  bot ${CONFIG.botName} -> ${CONFIG.host}:${CONFIG.port}`));
    return { ok: true, mode: 'node' };
  }
  return { ok: true, mode: 'worker' };
}

// ---------- entry ----------
export default {
  async fetch(request) {
    await ready();
    return handle(request);
  },
};

if (isNodeRuntime) ready();
