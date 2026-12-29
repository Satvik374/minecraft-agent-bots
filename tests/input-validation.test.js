// Panel input validation for every bot file. Like the panel-access helpers,
// the pure validators live between input-validation markers in each one-file
// bot and are lifted out and tested directly; the blocks must stay identical.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const FILES = ['Atlas.js', 'Iris.js', 'Magie.js', 'Mercury.js', 'Nova.js'];
const root = path.join(__dirname, '..');

function helpers(file) {
  const src = fs.readFileSync(path.join(root, file), 'utf8');
  const m = src.match(/\/\/ input-validation:start([\s\S]*?)\/\/ input-validation:end/);
  assert.ok(m, file + ' has input-validation helpers');
  const ctx = { URL };
  vm.runInNewContext(
    m[1] +
      '\nthis.validCoord = validCoord; this.validName = validName;' +
      ' this.validItemName = validItemName; this.validCount = validCount;' +
      ' this.validPanelUrl = validPanelUrl;',
    ctx,
  );
  return { src, block: m[1], ...ctx };
}

test('input-validation block is identical in every bot file', () => {
  const blocks = FILES.map((f) => helpers(f).block);
  for (const b of blocks) assert.equal(b, blocks[0]);
});

for (const file of FILES) {
  test(file + ': validCoord floors real coordinates, accepts numeric strings', () => {
    const { validCoord } = helpers(file);
    assert.deepEqual({ ...validCoord({ x: 10.9, y: 64, z: -3.2 }) }, { x: 10, y: 64, z: -4 });
    assert.deepEqual({ ...validCoord({ x: '5', y: '70', z: '5' }) }, { x: 5, y: 70, z: 5 });
    assert.deepEqual({ ...validCoord({ x: 0, y: -64, z: 0 }) }, { x: 0, y: -64, z: 0 });
  });

  test(file + ': validCoord rejects missing, non-numeric and out-of-world input', () => {
    const { validCoord } = helpers(file);
    for (const bad of [
      null, undefined, 'x', [], {},
      { x: 1, y: 2 }, { x: 'a', y: 2, z: 3 }, { x: NaN, y: 2, z: 3 },
      { x: Infinity, y: 2, z: 3 }, { x: true, y: 2, z: 3 },
      { x: null, y: 2, z: 3 }, { x: [1], y: 2, z: 3 }, { x: '', y: 2, z: 3 },
      { x: 30000001, y: 64, z: 0 }, { x: 0, y: 5000, z: 0 }, { x: 0, y: -1000, z: 0 },
    ]) {
      assert.equal(validCoord(bad), null, JSON.stringify(bad));
    }
  });

  test(file + ': name, item and count validators', () => {
    const { validName, validItemName, validCount } = helpers(file);
    assert.equal(validName('Satvik'), 'Satvik');
    assert.equal(validName('Atlas_2'), 'Atlas_2');
    for (const bad of ['', 'a b', 'a/b', '../x', 'x'.repeat(33), 42, null, undefined]) {
      assert.equal(validName(bad), null, JSON.stringify(bad));
    }
    assert.equal(validItemName('oak_planks'), 'oak_planks');
    assert.equal(validItemName('minecraft:stone'), 'minecraft:stone');
    for (const bad of ['', 'a b', 'a/b', '..', null, 7]) {
      assert.equal(validItemName(bad), null, JSON.stringify(bad));
    }
    assert.equal(validCount(16), 16);
    assert.equal(validCount('16'), 16);
    for (const bad of [0, -1, 1.5, 'x', NaN, 10001, null, true]) {
      assert.equal(validCount(bad), null, JSON.stringify(bad));
    }
  });

  test(file + ': validPanelUrl only allows credential-free http(s)', () => {
    const { validPanelUrl } = helpers(file);
    assert.equal(validPanelUrl(''), '');
    assert.equal(validPanelUrl(undefined), '');
    assert.equal(validPanelUrl('http://192.168.1.20:3105/'), 'http://192.168.1.20:3105');
    assert.equal(validPanelUrl('https://example.com/panel/'), 'https://example.com/panel');
    for (const bad of [
      'file:///etc/passwd', 'javascript:alert(1)', 'ftp://x', 'not a url',
      'http://user:pass@example.com', 42, {}, 'http://' + 'a'.repeat(400),
    ]) {
      assert.equal(validPanelUrl(bad), null, JSON.stringify(bad));
    }
  });
}

test('coordinate handlers validate before touching the bot', () => {
  for (const file of ['Atlas.js', 'Iris.js', 'Nova.js']) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(src, /validCoord\(body\)/, file);
    assert.doesNotMatch(src, /Math\.floor\(body\.[xyz]\)/, file + ' no raw floored body coords');
    assert.match(src, /validName\(body\.player\)/, file);
    assert.match(src, /validItemName\(body\.item\)/, file);
  }
});

test('roster handlers validate the forwarded panel URL', () => {
  for (const file of ['Mercury.js', 'Magie.js']) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(src, /validPanelUrl\(body\.url\)/, file);
    assert.match(src, /validCount\(body\.count\)/, file);
  }
});
