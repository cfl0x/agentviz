'use strict';
/** Panels other tools publish, and the DESIGN.md files next to the plans. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ext = require('../ext');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agentviz-ext-'));

test('a published panel is read back, cut to size, with only safe links', () => {
  const dir = tmp();
  ext.publish(dir, 'My Tool', {
    title: 'Checks', tiles: [{ label: 'Tests', value: 12, tone: 'ok' }, { label: '', value: 'x' }, { label: 'Odd', value: '1', tone: 'purple' }],
    lists: [{ title: 'Open', items: [
      { title: 'a', file: 'src/a.js', line: 3, status: 'warn' }, { title: 'b', file: '../secret' }, { title: 'c', file: '/etc/passwd', url: 'javascript:alert(1)' }, { title: 'd', url: 'https://example.com/x' }, { detail: 'no title' }] }],
  });
  const [p] = ext.read(dir);
  assert.equal(p.name, 'my-tool');
  assert.deepEqual(p.tiles.map(t => [t.label, t.value, t.tone]), [['Tests', '12', 'ok'], ['Odd', '1', null]]);
  const items = p.lists[0].items;
  assert.equal(items.length, 4);
  assert.equal(items[0].file, 'src/a.js'); assert.equal(items[0].line, 3);
  assert.equal(items[1].file, null); assert.equal(items[2].file, null); assert.equal(items[2].url, null);
  assert.equal(items[3].url, 'https://example.com/x');
});

test('an empty or damaged panel is refused or skipped; remove drops it', () => {
  const dir = tmp();
  assert.throws(() => ext.publish(dir, 'x', { title: 'nothing' }), /nothing to show/);
  assert.throws(() => ext.publish(dir, '', { tiles: [{ label: 'a', value: 'b' }] }), /name/);
  fs.mkdirSync(path.join(dir, 'ext'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ext', 'broken.json'), '{ nope');
  ext.publish(dir, 'ok', { tiles: [{ label: 'a', value: 'b' }] });
  assert.deepEqual(ext.read(dir).map(p => p.name), ['ok']);
  assert.equal(ext.remove(dir, 'ok'), true);
  assert.equal(ext.remove(dir, 'ok'), false);
});

test('DESIGN.md files are found at any depth, nearest the root first, with their heading', () => {
  const root = tmp();
  spawnSync('git', ['init', '-q'], { cwd: root });
  fs.mkdirSync(path.join(root, 'app'));
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'app', 'DESIGN.md'), '# Storefront\n');
  fs.writeFileSync(path.join(root, 'DESIGN.md'), 'no heading\n');
  fs.writeFileSync(path.join(root, 'node_modules', 'DESIGN.md'), '# ignored\n');
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n');
  const docs = ext.designDocs(root);
  assert.deepEqual(docs.map(d => [d.path, d.dir, d.title]), [['DESIGN.md', '', ''], ['app/DESIGN.md', 'app', 'Storefront']]);
});
