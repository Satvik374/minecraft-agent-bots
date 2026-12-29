// Reconnect rules for every bot file. Like the panel-access helpers, the
// pure policy is lifted out of each one-file bot (between the
// reconnect-policy markers) and tested directly.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const FILES = ['Atlas.js', 'Iris.js', 'Magie.js', 'Mercury.js', 'Nova.js'];
const root = path.join(__dirname, '..');

function policy(file) {
  const src = fs.readFileSync(path.join(root, file), 'utf8');
  const m = src.match(/\/\/ reconnect-policy:start([\s\S]*?)\/\/ reconnect-policy:end/);
  assert.ok(m, file + ' has reconnect-policy helpers');
  const ctx = {};
  vm.runInNewContext(
    m[1] + '\nthis.classifyDisconnect = classifyDisconnect;' +
      '\nthis.reconnectDelay = reconnectDelay;' +
      '\nthis.createReconnectPolicy = createReconnectPolicy;',
    ctx,
  );
  return { src, block: m[1], ...ctx };
}

test('the policy block is identical in every bot file', () => {
  const blocks = FILES.map((f) => policy(f).block);
  for (const b of blocks) assert.equal(b, blocks[0]);
});

for (const file of FILES) {
  test(file + ': final disconnects are fatal, the rest transient', () => {
    const { classifyDisconnect } = policy(file);
    for (const reason of [
      'You are banned from this server',
      'You have been blacklisted',
      'You are not whitelisted on this server!',
      'Invalid session (Try restarting your game)',
      'Outdated client! Please use 1.21.4',
      '{"text":"You are banned: griefing"}',
      { text: '', extra: [{ text: 'Banned: ' }, { text: 'spam' }] },
    ]) {
      assert.equal(classifyDisconnect(reason), 'fatal', JSON.stringify(reason));
    }
    for (const reason of [
      'Server closed',
      'Connection lost',
      'The server is full',
      'You logged in from another location',
      'socketClosed',
      'Kicked for idling',
      '',
      null,
      undefined,
    ]) {
      assert.equal(classifyDisconnect(reason), 'transient', JSON.stringify(reason));
    }
  });

  test(file + ': backoff doubles from 5s, caps at 5min, jitter stays in bounds', () => {
    const { reconnectDelay } = policy(file);
    assert.equal(reconnectDelay(1, () => 0.5), 5000);
    assert.equal(reconnectDelay(2, () => 0.5), 10000);
    assert.equal(reconnectDelay(3, () => 0.5), 20000);
    assert.equal(reconnectDelay(20, () => 0.5), 300000);
    assert.equal(reconnectDelay(1, () => 0), 4000);
    assert.equal(reconnectDelay(1, () => 1), 6000);
    assert.ok(reconnectDelay(0, () => 0.5) >= 4000);
  });

  test(file + ': policy retries transient drops and stops on fatal ones', () => {
    const { createReconnectPolicy } = policy(file);
    const p = createReconnectPolicy();
    p.noteSpawn(0);
    // Login-then-kick loop: attempts keep growing, delay keeps doubling.
    let d = p.noteDisconnect('Connection lost', 1000, () => 0.5);
    assert.deepEqual({ ...d }, { action: 'reconnect', attempt: 1, delay: 5000 });
    p.noteSpawn(2000);
    d = p.noteDisconnect('Connection lost', 3000, () => 0.5);
    assert.deepEqual({ ...d }, { action: 'reconnect', attempt: 2, delay: 10000 });
    // A connection that stayed up a minute resets the counter.
    p.noteSpawn(4000);
    d = p.noteDisconnect('Server closed', 4000 + 61000, () => 0.5);
    assert.deepEqual({ ...d }, { action: 'reconnect', attempt: 1, delay: 5000 });
    // Fatal: stop, and stay stopped.
    d = p.noteDisconnect('You are banned from this server', 70000, () => 0.5);
    assert.equal(d.action, 'stop');
    assert.equal(d.fatal, true);
    assert.match(d.reason, /banned/);
    assert.equal(p.stopped, true);
    d = p.noteDisconnect('Connection lost', 80000, () => 0.5);
    assert.equal(d.action, 'stop');
  });

  test(file + ': /quit stops the policy so the bot stays out', () => {
    const { src, createReconnectPolicy } = policy(file);
    assert.match(src, /reconnectPolicy\.stop\(\)/);
    const p = createReconnectPolicy();
    p.stop();
    assert.equal(p.noteDisconnect('socketClosed', 0, () => 0.5).action, 'stop');
  });
}
