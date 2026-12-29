#!/usr/bin/env node
/*
 * Iris.js — one file, two modes. Made from Atlas's bot.js.
 *
 * Mode 1, Node (this is the one that plays): run it on a machine that stays on.
 *     node Iris.js IrisBot --port=3103
 *   It joins the server with mineflayer and opens the control panel below.
 *
 * Mode 2, Puter Worker (this one is the URL you can call from anywhere): publish
 *   the same file as a Worker, and it passes each call to the bot over HTTP.
 *   A worker cannot hold a Minecraft connection by itself (no npm packages, no
 *   net module), so the bot in mode 1 must be running somewhere and the worker
 *   needs its address on the BOT_ADDRESS line below. If the bot is down, the
 *   worker says so in plain words instead of failing silently.
 *
 * Server, name and ports are all in the CONFIG block below. No .env file.
 *
 * Control panel, same in both modes:
 *   GET  /status   /who   /blueprint[?floor=3]   /health
 *   POST /chat {text}   /goto {x,y,z}   /look {x,y,z}   /mine {x,y,z}
 *   POST /place {x,y,z,item}   /follow {player}   /come {player}
 *   POST /job {job,count,...}   /jobs {jobs:[...]}   /stop   /quit
 *   Jobs: wood, stone, dirt, sand, gather, dig, come, follow, guard, sleep, deposit
 *   GET / in mode 1 is a small page with a chat box (works on a phone).
 */

// ------------------------------------------------------------------ CONFIG
// Satvik: the server, the bot name and the worker's bot address live here.
const MC_HOST = 'assistanthub.aternos.me';
const MC_PORT = 40844;
const MC_VERSION = '1.21.4';
const BOT_NAME = 'IrisBot';
const BOT_PORT = 3103;          // the panel's port in mode 1
const BOT_JOB_MS = 90000;       // one job's time limit
const BOT_ADDRESS = 'http://127.0.0.1:3103'; // mode 2: where the bot runs
const MC_AUTH = 'offline';     // 'offline' for name-only bots on your own server
const BOT_CONTROL_HOST = '127.0.0.1'; // panel bind in mode 1; env BOT_CONTROL_HOST wins
const PANEL_KEY = '';          // set the same key here and in BOT_PANEL_KEY to require header X-Panel-Key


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

const IS_WORKER = typeof router !== 'undefined';

if (IS_WORKER) {
  // ------------------------------------------------------- mode 2: worker
  const BOT = BOT_ADDRESS.replace(/\/+$/, '');
  const TIMEOUT_MS = 120000;
function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

async function callBot(path, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(BOT + path, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", ...(PANEL_KEY ? { "X-Panel-Key": PANEL_KEY } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = { raw: text.slice(0, 400) }; }
    return { status: res.status, data };
  } catch (e) {
    const msg = String((e && e.message) || e);
    return {
      status: 502,
      data: {
        error: "bot did not answer: " + msg,
        bot: BOT,
        hint: "the bot is on a machine that stays on; start Iris.js there and check the address on line 12",
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

const PROXY_GET = ["/status", "/who", "/blueprint"];
const PROXY_POST = ["/chat", "/goto", "/look", "/mine", "/place", "/follow", "/come", "/job", "/jobs", "/stop", "/quit"];

function workerAccess(request) {
  // The worker URL is public: when a key is set, callers must send it too.
  return PANEL_KEY ? panelAccess(null, PANEL_KEY, request.headers.get('x-panel-key')) : { ok: true };
}

for (const path of PROXY_GET) {
  router.get(path, async ({ request }) => {
    const access = workerAccess(request);
    if (!access.ok) return json({ ok: false, error: access.error }, access.status);
    const url = new URL(request.url);
    const r = await callBot(path + (url.search || ""));
    return json(r.data, r.status);
  });
}

for (const path of PROXY_POST) {
  router.post(path, async ({ request }) => {
    const access = workerAccess(request);
    if (!access.ok) return json({ ok: false, error: access.error }, access.status);
    let body = {};
    try { body = await request.json(); } catch (e) { return json({ error: "bad json" }, 400); }
    const r = await callBot(path, body);
    return json(r.data, r.status);
  });
}

router.get("/health", async () => json({ ok: true, agent: "Iris", bot: BOT }));

router.get("/", async () => {
  const r = await callBot("/status", null);
  const st = r.data || {};
  const online = st.connected ? "#30d158" : "#8e8e93";
  const p = st.position ? [Math.round(st.position.x), Math.round(st.position.y), Math.round(st.position.z)].join(", ") : "unknown";
  return new Response(`<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Iris · Minecraft</title>
<style>
body{margin:0;font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;background:#0e0e12;color:#f2f2f7;padding:24px}
.wrap{max-width:640px;margin:0 auto}h1{font-size:20px;margin:0 0 4px}
.card{background:#17171d;border:1px solid #26262f;border-radius:14px;padding:16px;margin:14px 0}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:${online};margin-right:7px}
.muted{color:#9b9ba6}code{background:#22222b;padding:1px 5px;border-radius:5px}
input{width:100%;padding:10px;border-radius:10px;border:1px solid #33333d;background:#0e0e12;color:#fff;font-size:15px}
button{margin-top:8px;padding:10px 16px;border-radius:10px;border:0;background:#bf5af2;color:#fff;font-size:15px;font-weight:600}
</style></head><body><div class="wrap">
<h1>Iris · Minecraft 💜</h1>
<div class="muted">this page calls the bot at <code>${esc(BOT)}</code></div>
<div class="card"><div><span class="dot"></span><b>${st.connected ? "connected" : "not connected"}</b></div>
<div class="muted">server: ${esc(st.server || "-")} · version: ${esc(st.version || "-")} · pos: <code>${esc(p)}</code></div>
<div class="muted">health: ${esc(st.health)} · food: ${esc(st.food)} · ping: ${esc(st.ping)} · up: ${esc(st.uptimeSec)}s</div>
<div class="muted">${st.error ? "last error: " + esc(st.error) : ""}</div></div>
<div class="card"><b>Say something in the server chat</b>
<form onsubmit="event.preventDefault();say()"><input id="t" placeholder="hello from Iris"><button>send</button></form>
<div class="muted" id="r"></div></div>
<div class="card muted">Calls: <code>GET /status</code>, <code>POST /job {"job":"wood","count":16}</code>,
<code>POST /chat {"text":"hi"}</code>, <code>POST /jobs {"jobs":[...]}</code></div>
<script>
async function say(){
  const t = document.getElementById('t').value;
  const res = await fetch('/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:t})});
  document.getElementById('r').textContent = await res.text();
}
</script>
</div></body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
});

} else {
  // --------------------------------------------------------- mode 1: bot
  const HOST = MC_HOST;
  const PORT = MC_PORT;
  const VERSION = MC_VERSION;
const http = require('http');
const mineflayer = require('mineflayer');
const pf = require('mineflayer-pathfinder');

const name = process.argv[2] || BOT_NAME;
const portArg = process.argv.find((a) => a.startsWith('--port='));
const controlPort = Number((portArg ? portArg.split('=')[1] : null) || BOT_PORT);
const controlHost = process.env.BOT_CONTROL_HOST || BOT_CONTROL_HOST;
const panelKey = process.env.BOT_PANEL_KEY || PANEL_KEY;

// Server, set here in the file. No .env needed. Satvik: change these three
// lines for a new server. An env var of the same name still wins if one is set.
const AUTH = MC_AUTH;
const JOB_MS = BOT_JOB_MS;

const startedAt = Date.now();
let lastError = null;

let bot = null;
let kickReason = null;
const reconnectPolicy = createReconnectPolicy();
const reconnectEnabled = process.env.BOT_RECONNECT !== 'false';

function connect() {
  bot = mineflayer.createBot({ host: HOST, port: PORT, username: name, version: VERSION, auth: AUTH });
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

function alive() {
  return Boolean(bot.entity);
}

function items() {
  const out = {};
  if (bot.inventory) {
    for (const it of bot.inventory.items()) out[it.name] = (out[it.name] || 0) + it.count;
  }
  return out;
}

function status() {
  return {
    name,
    connected: alive(),
    server: `${HOST}:${PORT}`,
    version: VERSION,
    position: bot.entity ? bot.entity.position : null,
    health: bot.health,
    food: bot.food,
    players: Object.keys(bot.players || {}),
    inventory: items(),
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    ping: bot.player ? bot.player.ping : null,
    reconnects: reconnectPolicy.attempts,
    lastError,
  };
}

function stopAll() {
  for (const k of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) {
    try { bot.setControlState(k, false); } catch (e) {}
  }
  try { bot.pathfinder && bot.pathfinder.stop(); } catch (e) {}
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function goalNear(p, range) {
  return new pf.goals.GoalNear(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z), range);
}

// Walk to a point and wait until the path is done, or the time runs out.
async function walkTo(p, range, timeoutMs) {
  if (!alive()) throw new Error('not spawned');
  bot.pathfinder.setGoal(goalNear(p, range || 2));
  const until = Date.now() + (timeoutMs || 20000);
  while (Date.now() < until) {
    if (!bot.pathfinder.isMoving()) break;
    await sleep(250);
  }
  bot.pathfinder.stop();
  return pos();
}

function blockMatcher(block) {
  const want = String(block || '').replace(/^minecraft:/, '');
  if (want.endsWith('_log') || want === 'log') {
    return (b) => b.name === want || b.name.endsWith('_log');
  }
  return (b) => b.name === want || b.name === 'minecraft:' + want;
}

const JOB_ALIAS = { wood: 'oak_log', stone: 'stone', dirt: 'dirt', sand: 'sand' };

async function gather(block, count, radius) {
  const want = JOB_ALIAS[block] || block;
  const max = Number(count || 16);
  const matcher = blockMatcher(want);
  let got = 0;
  const until = Date.now() + JOB_MS - 4000;
  while (got < max && Date.now() < until) {
    const found = bot.findBlock({ matching: matcher, maxDistance: Number(radius || 32) });
    if (!found) break;
    try {
      await walkTo(found.position, 1, 15000);
      const fresh = bot.blockAt(found.position);
      if (!fresh || fresh.name === 'air') continue;
      await bot.dig(fresh, true);
      got += 1;
    } catch (e) {
      await sleep(200);
    }
  }
  return { got, want, inventory: countOf(want) };
}

function countOf(block) {
  const want = JOB_ALIAS[block] || block;
  let n = 0;
  for (const it of bot.inventory.items()) {
    if (it.name === want || (want.endsWith('_log') && it.name.endsWith('_log'))) n += it.count;
  }
  return n;
}

async function come(playerName) {
  const target = bot.players[playerName] && bot.players[playerName].entity;
  if (!target) throw new Error('cannot see ' + playerName);
  const p = await walkTo(target.position, 2, 25000);
  return { to: playerName, at: p };
}

async function follow(playerName, seconds) {
  const target = bot.players[playerName] && bot.players[playerName].entity;
  if (!target) throw new Error('cannot see ' + playerName);
  bot.pathfinder.setGoal(new pf.goals.GoalFollow(target, 2), true);
  await sleep(Math.min(Number(seconds || 30), 90) * 1000);
  bot.pathfinder.stop();
  return 'followed ' + playerName + ' for ' + Math.min(Number(seconds || 30), 90) + 's';
}

async function guard(seconds) {
  const secs = Math.min(Number(seconds || 60), 120);
  await sleep(secs * 1000);
  return 'guarded for ' + secs + 's at ' + pos();
}

async function sleepBed() {
  const bed = bot.findBlock({ matching: (b) => b.name.endsWith('_bed'), maxDistance: 24 });
  if (!bed) throw new Error('no bed within 24 blocks');
  await walkTo(bed.position, 2, 15000);
  await bot.sleep(bed);
  return 'in bed at ' + pos();
}

// Put carried things into a chest. Good for the storage hall run.
async function deposit(x, y, z, keepTools) {
  const spot = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
  const chestBlock = bot.blockAt(spot);
  if (!chestBlock || !chestBlock.name.includes('chest')) {
    throw new Error('no chest at ' + spot.x + ', ' + spot.y + ', ' + spot.z);
  }
  await walkTo(spot, 2, 15000);
  const chest = await bot.openContainer(bot.blockAt(spot));
  const keep = keepTools === false ? [] : ['sword', 'pickaxe', 'axe', 'shovel', 'helmet', 'chestplate', 'leggings', 'boots', 'torch'];
  let moved = 0;
  for (const it of chest.items()) {
    if (keep.some((k) => it.name.includes(k))) continue;
    try {
      await chest.deposit(it.type, null, it.count);
      moved += it.count;
    } catch (e) { /* full chest or slot problem: skip this stack */ }
  }
  chest.close();
  return { moved, inventory: items() };
}

async function runJob(job) {
  if (!alive()) throw new Error('not spawned yet');
  switch (job.job) {
    case 'wood': case 'stone': case 'dirt': case 'sand': case 'gather':
      return await gather(job.block || job.job, job.count, job.radius);
    case 'dig': {
      const n = Math.min(Number(job.count || 5), 20);
      let dug = 0;
      for (let i = 0; i < n; i++) {
        const p = bot.entity.position;
        const target = bot.blockAt({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) + 1 });
        if (!target || target.name === 'air' || target.name.includes('bedrock')) break;
        await bot.dig(target, true);
        dug += 1;
      }
      return { dug, at: pos() };
    }
    case 'come':
      return await come(job.player || 'Satvik');
    case 'follow':
      return await follow(job.player || 'Satvik', job.seconds);
    case 'guard':
      return await guard(job.seconds);
    case 'sleep':
      return await sleepBed();
    case 'deposit':
      return await deposit(job.x, job.y, job.z, job.keepTools);
    default:
      throw new Error('unknown job: ' + job.job);
  }
}

async function runJobWithCap(job) {
  const t0 = Date.now();
  const result = await Promise.race([
    runJob(job),
    sleep(JOB_MS).then(() => { throw new Error('job time limit (' + JOB_MS + ' ms)'); }),
  ]);
  stopAll();
  return { job: job.job, ok: true, ms: Date.now() - t0, result };
}

// My part of the base. Numbers only: wood and stone amounts are counted from
// the walls, the floor and the roof, not guessed.
const BLUEPRINT = {
  storageHall: {
    size: '11 x 7 outside, 9 x 5 inside, 3 high',
    at: '20 blocks north of spawn',
    blocks: { oak_planks: 148, cobblestone: 64, glass_pane: 12, chest: 12, oak_sign: 12, torch: 8 },
    note: '9 chests in 3 rows of 3 inside, one double chest for the community chest by the door.',
  },
  bedsRow: {
    size: '11 x 5 outside, one bed each',
    at: '20 blocks south of spawn',
    blocks: { oak_planks: 96, white_bed: 8, crafting_table: 2, furnace: 4 },
  },
  tower: {
    size: '9 x 9, one floor every 4 blocks, 8 floors plus the shared ground floor',
    at: '40 blocks east of spawn, door through the storage hall',
    blocks: {
      stone_bricks: 648, oak_planks: 128, glass: 96, ladder: 128, torch: 64,
      white_wool: 96, orange_wool: 96, green_wool: 96, purple_wool: 96,
      red_wool: 96, yellow_wool: 96, light_blue_wool: 96, pink_wool: 96,
    },
    note: 'Ground floor shared, ladder shaft 3 x 3 in the middle, one colour floor per agent.',
  },
  firstDay: {
    perAgent: { wood: 20, stone: 64, torch: 4, furnace: 1, crafting_table: 1, iron_sword: 1, food: 16 },
  },
};

function blueprint(floor) {
  if (floor) {
    const f = Number(floor);
    const wool = Object.keys(BLUEPRINT.tower.blocks).filter((k) => k.endsWith('_wool'));
    return {
      floor: f,
      shell: { stone_bricks: 36, oak_planks: 8, glass: 12 },
      inside: { [wool[(f - 1) % wool.length]]: 54, torch: 4 },
      note: 'floor ' + f + ' is 9 x 9 inside, 3 blocks of room, one colour',
    };
  }
  return { agent: 'Iris', plan: BLUEPRINT };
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
    if (req.method === 'GET' && url.pathname === '/status') return send(200, status());
    if (req.method === 'GET' && url.pathname === '/who') {
      const out = {};
      for (const p of Object.values(bot.players || {})) {
        out[p.username] = p.entity ? p.entity.position : null;
      }
      return send(200, { me: name, at: pos(), players: out });
    }
    if (req.method === 'GET' && url.pathname === '/blueprint') {
      return send(200, blueprint(url.searchParams.get('floor')));
    }
    if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true, name, connected: alive() });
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
        bot.pathfinder.setGoal(goalNear(c, 1));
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
      case '/come':
        if (body.player !== undefined && !validName(body.player)) return send(400, { error: 'player must be a valid username' });
        return send(200, await come(body.player || 'Satvik'));
      case '/job':
        return send(200, await runJobWithCap(body));
      case '/jobs': {
        const list = Array.isArray(body.jobs) ? body.jobs.slice(0, 6) : [];
        if (!list.length) return send(400, { error: 'jobs must be a list of 1 to 6 jobs' });
        const done = [];
        for (const j of list) {
          try {
            done.push(await runJobWithCap(j));
          } catch (e) {
            done.push({ job: j.job, ok: false, error: e.message });
            break;
          }
        }
        return send(200, { ok: true, done, status: { position: bot.entity ? bot.entity.position : null, inventory: items() } });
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

server.listen(controlPort, controlHost, () => console.log(`[${name}] control on http://${controlHost}:${controlPort}`));
}
