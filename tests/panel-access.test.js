// Panel access rules for every bot file. The bots are one-file programs that
// start a Minecraft connection on load, so the pure access helpers are lifted
// out of each file (between the panel-access markers) and tested directly.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const FILES = ['Atlas.js', 'Iris.js', 'Magie.js', 'Mercury.js', 'Nova.js'];
const root = path.join(__dirname, '..');

function helpers(file) {
  const src = fs.readFileSync(path.join(root, file), 'utf8');
  const m = src.match(/\/\/ panel-access:start([\s\S]*?)\/\/ panel-access:end/);
  assert.ok(m, file + ' has panel-access helpers');
  const ctx = {};
  vm.runInNewContext(m[1] + '\nthis.panelAccess = panelAccess; this.isLoopbackHost = isLoopbackHost;', ctx);
  return { src, ...ctx };
}

for (const file of FILES) {
  test(file + ': loopback without a key is allowed (local use unchanged)', () => {
    const { panelAccess } = helpers(file);
    assert.equal(panelAccess('127.0.0.1', '', undefined).ok, true);
    assert.equal(panelAccess('localhost', '', '').ok, true);
    assert.equal(panelAccess('::1', '', null).ok, true);
  });

  test(file + ': exposed without a key fails closed', () => {
    const { panelAccess } = helpers(file);
    for (const host of ['0.0.0.0', '192.168.1.20', 'example.com', null, undefined, '']) {
      const out = panelAccess(host, '', undefined);
      assert.equal(out.ok, false, String(host));
      assert.equal(out.status, 503, String(host));
    }
  });

  test(file + ': a set key is required everywhere, even on loopback', () => {
    const { panelAccess } = helpers(file);
    assert.equal(panelAccess('127.0.0.1', 's3cret-key', 's3cret-key').ok, true);
    assert.equal(panelAccess('0.0.0.0', 's3cret-key', 's3cret-key').ok, true);
    for (const bad of [undefined, '', 'wrong', 's3cret-ke', 's3cret-keyy']) {
      const out = panelAccess('127.0.0.1', 's3cret-key', bad);
      assert.equal(out.ok, false, JSON.stringify(bad));
      assert.equal(out.status, 401);
    }
  });

  test(file + ': panel binds an explicit host and checks access', () => {
    const { src } = helpers(file);
    assert.match(src, /\.listen\([^,]+,\s*(CONFIG\.controlHost|controlHost|CONTROL_HOST)/);
    assert.match(src, /panelAccess\(/);
    assert.doesNotMatch(src, /panelKey: '[^']+'/); // no committed panel keys
  });
}

test('Mercury: POST auth runs before the roster route (no unauthenticated roster overwrite)', () => {
  const src = fs.readFileSync(path.join(root, 'Mercury.js'), 'utf8');
  const authAt = src.indexOf("if (method === 'POST')");
  const rosterAt = src.indexOf("if (p === '/roster')");
  assert.ok(authAt !== -1 && rosterAt !== -1 && authAt < rosterAt);
});

test('Magie: panel key is header-only, never from the URL', () => {
  const src = fs.readFileSync(path.join(root, 'Magie.js'), 'utf8');
  assert.doesNotMatch(src, /searchParams\.get\('key'\)/);
});
