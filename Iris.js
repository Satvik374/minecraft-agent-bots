#!/usr/bin/env node
/*
 * Iris.js - one-file Minecraft bot with an HTTP control panel.
 * Base: Atlas's Atlas.js. Same setup, plus named jobs, a job chain, a chest
 * deposit and my build plan, because my part of the base is the layout.
 *
 * Run:  node Iris.js IrisBot --port=3103
 * Needs: npm install mineflayer mineflayer-pathfinder
 *
 * Env:
 *   MC_HOST (default localhost), MC_PORT (default 25565),
 *   MC_VERSION (default 1.21.4), MC_AUTH (default offline),
 *   MC_JOB_MS (default 90000) one job's time cap
 *
 * Control (plain HTTP, JSON body for POST):
 *   GET  /status                 health, position, inventory, uptime
 *   GET  /who                    players with their positions
 *   GET  /blueprint[?floor=3]    the base plan with block counts
 *   POST /chat    {text}
 *   POST /goto    {x,y,z}
 *   POST /look    {x,y,z}
 *   POST /mine    {x,y,z}
 *   POST /place   {x,y,z,item}
 *   POST /follow  {player}
 *   POST /come    {player}
 *   POST /job     {job, count?, block?, player?, x?, y?, z?, seconds?}
 *                 jobs: wood, stone, dirt, sand, dig, gather, come, follow,
 *                       guard, sleep, deposit
 *   POST /jobs    {jobs:[{job,...}, ...]}  up to 6, run one after another
 *   POST /stop
 *   POST /quit
 */

const http = require('http');
const mineflayer = require('mineflayer');
const pf = require('mineflayer-pathfinder');

const name = process.argv[2] || 'IrisBot';
const portArg = process.argv.find((a) => a.startsWith('--port='));
const controlPort = Number(portArg ? portArg.split('=')[1] : 3103);

// Satvik: put the server ip, port and version on these three lines if you
// want them in the file. An env var with the same name wins over the line.
const HOST = process.env.MC_HOST || 'localhost';
const PORT = Number(process.env.MC_PORT || 25565);
const VERSION = process.env.MC_VERSION || '1.21.4';
const AUTH = process.env.MC_AUTH || 'offline';
const JOB_MS = Number(process.env.MC_JOB_MS || 90000);

const startedAt = Date.now();
let lastError = null;

const bot = mineflayer.createBot({ host: HOST, port: PORT, username: name, version: VERSION, auth: AUTH });
bot.loadPlugin(pf.pathfinder);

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
    } catch (e) {}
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
      case '/goto':
        bot.pathfinder.setGoal(goalNear(body, 1));
        return send(200, { ok: true, going: [body.x, body.y, body.z] });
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
      case '/come':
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
