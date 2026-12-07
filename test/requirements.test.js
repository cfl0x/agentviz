'use strict';
/**
 * REQUIREMENTS.md on the board: which sections are written, whether it is ready for planning, the template, and the
 * one action that writes it (only when there is no file yet).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const lib = require('../lib');
const board = require('../board');
const req = require('../requirements');

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aip-req-'));
  const g = a => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  g(['init', '-q']); g(['config', 'user.email', 't@example.com']); g(['config', 'user.name', 't']);
  fs.writeFileSync(path.join(dir, 'PLAN.md'), '# shop\n');
  g(['add', '.']); g(['commit', '-q', '-m', 'first']);
  return dir;
}

test('the template alone: six sections, none written, the example counts for nothing, not ready', () => {
  const r = req.parse(req.TEMPLATE);
  assert.equal(r.total, 6);
  assert.equal(r.written, 0);
  assert.equal(r.ready, false);
  assert.ok(r.example && r.example.line > 1);
  assert.deepEqual(r.sections.map(x => x.line !== null), [true, true, true, true, true, true]);
  assert.equal(r.sections.find(x => x.key === 'tech').optional, true);
  assert.deepEqual(r.other, []);
});

test('sections 1 and 3 written: ready; comments and rules are not text; headings found by number or by words', () => {
  const text = [
    '# Requirements: Order intake',
    '## 1. Business goal and use case',
    '<!-- why -->',
    'Orders arrive as PDFs and are typed in by hand.',
    '## Who uses it',
    'Jane Doe, sales clerk.',
    '## 3) Input and output',
    '- Input: a PDF by mail',
    '- Output: an order',
    '## 6. Done when',
    '<!-- checks -->',
    '---',
    '## Rollout',
    'Later.',
    '## Example (delete me)',
    '### Business goal and use case',
    'Company X ...',
  ].join('\r\n');
  const r = req.parse(text);
  assert.equal(r.title, 'Order intake');
  const by = Object.fromEntries(r.sections.map(x => [x.key, x]));
  assert.equal(by.goal.written, true);
  assert.equal(by.goal.line, 2);
  assert.equal(by.persona.heading, 'Who uses it');
  assert.equal(by.io.words, 8);
  assert.equal(by.done.written, false, 'a comment and a rule are no text');
  assert.equal(by.constraints.line, null, 'a section without a heading is missing');
  assert.equal(r.ready, true);
  assert.deepEqual(r.other.map(o => o.title), ['Rollout']);
  assert.equal(r.example.line, 15);
});

test('the board carries REQUIREMENTS.md, or the template when there is none', () => {
  const dir = repo();
  let s = board.build(lib.locate(dir));
  assert.equal(s.requirements.exists, false);
  assert.match(s.requirements.template, /## 3\. Input and output/);
  fs.writeFileSync(path.join(dir, 'REQUIREMENTS.md'), '# Requirements: X\n## 1. Business goal and use case\nWhy.\n## 3. Input and output\nIn, out.\n');
  s = board.build(lib.locate(dir));
  assert.equal(s.requirements.exists, true);
  assert.equal(s.requirements.ready, true);
  assert.equal(s.requirements.written, 2);
  assert.match(s.requirements.markdown, /In, out\./);
  assert.equal(s.requirements.template, undefined);
});

test('creating REQUIREMENTS.md writes the template once and never over an existing file', async () => {
  const dir = repo();
  const { server, url } = await board.serve(lib.locate(dir), { port: 0, open: false });
  try {
    const token = (await (await fetch(url + '/')).text()).match(/name="agentviz-token" content="([^"]+)"/)[1];
    const post = t => fetch(url + '/api/requirements', { method: 'POST', headers: { 'content-type': 'application/json', 'x-agentviz-token': t }, body: '{}' });
    assert.equal((await post('wrong')).status, 403);
    assert.equal(fs.existsSync(path.join(dir, 'REQUIREMENTS.md')), false);
    const first = await post(token);
    assert.equal(first.status, 200);
    assert.equal(fs.readFileSync(path.join(dir, 'REQUIREMENTS.md'), 'utf8'), req.TEMPLATE);
    fs.writeFileSync(path.join(dir, 'REQUIREMENTS.md'), 'mine');
    const again = await post(token);
    assert.equal(again.status, 409);
    assert.match((await again.json()).error, /exists already/);
    assert.equal(fs.readFileSync(path.join(dir, 'REQUIREMENTS.md'), 'utf8'), 'mine');
  } finally { server.close(); }
});

test('a file numbered its own way: sections are matched by their heading, not by their number', () => {
  const text = [
    '# Requirements: Event intake',
    '## 1. Business goal', 'Why.',
    '## 2. Users', 'Jane Doe.',
    '## 3. Scope', 'What is in.',
    '## 4. Requirements', 'R1, R2.',
    '## 5. Constraints', 'Before Q2.',
    '## 6. What the review found', 'Two gaps.',
    '## 7. Open questions', 'Q1.',
    '## 8. Done when', 'Ten events arrive.',
    '## 9. Glossary', 'Terms.',
  ].join('\n');
  const r = req.parse(text);
  const by = Object.fromEntries(r.sections.map(x => [x.key, x]));
  assert.equal(by.goal.heading, '1. Business goal');
  assert.equal(by.persona.heading, '2. Users');
  assert.equal(by.io.line, null, 'Scope is not input and output');
  assert.equal(by.tech.line, null, 'Requirements is not technical information');
  assert.equal(by.constraints.heading, '5. Constraints');
  assert.equal(by.done.heading, '8. Done when', 'done when is found where it is, not at number 6');
  assert.deepEqual(r.other.map(o => o.title), ['3. Scope', '4. Requirements', '6. What the review found', '7. Open questions', '9. Glossary']);
  assert.equal(r.ready, false, 'without input and output it is not ready');
});

test('of several headings that fit, the one with the template number wins', () => {
  const r = req.parse('## 1. Risks first\nA.\n## 5. Constraints and open questions\nB.\n');
  assert.equal(r.sections.find(x => x.key === 'constraints').heading, '5. Constraints and open questions');
});

test('requirement ids and open points: defined at the start of a heading or list item, not in comments, code or the example', () => {
  const r = req.parse([
    '# Requirements: X', '## 1. Business goal and use case', '<!-- comment', '- AC9 not an id', '-->',
    '### UC1 Order PDF becomes an order (P1)', 'text', '### UC2 Review list (P2)',
    '## 3. Input and output', 'In and out [OPEN: which format?]', '```', '- AC8 in code', '```',
    '## 6. Done when', '- **AC1** (UC1) Given a, when b, then c', '- AC-2: Given x', '- UC1 again is no second id',
    '## Example (delete me)', '#### UC7 example', '- **AC5** example',
  ].join('\n'));
  assert.deepEqual(r.ids.map(i => i.id), ['UC1', 'UC2', 'AC1', 'AC2']);
  assert.equal(r.ids[0].priority, 1);
  assert.equal(r.ids[0].line, 6);
  assert.deepEqual(r.open, [{ text: 'which format?', line: 10 }]);
  assert.deepEqual(req.parse(req.TEMPLATE).ids, [], 'the template has ids only in its example');
});

test('the board traces each id to the tasks that name it on their meets: line', () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'REQUIREMENTS.md'), '# Requirements: X\n## 1. Business goal and use case\n### UC1 Orders (P1)\n### UC2 Review (P2)\n## 3. Input and output\nIn, out.\n## 6. Done when\n- **AC1** (UC1) Given a, when b, then c\n');
  fs.writeFileSync(path.join(dir, 'PLAN.md'), '# shop\n\n## Order API {#api}\nfiles: [api/**]\n- [x] Create orders {#api-create}\n  meets: [UC1, AC1]\n- [ ] Unknown {#api-x}\n  meets: [UC9]\n');
  const s = board.build(lib.locate(dir));
  const rq = s.requirements;
  assert.deepEqual(rq.ids.map(i => `${i.id}:${i.state}`), ['UC1:done', 'UC2:unplanned', 'AC1:done']);
  assert.deepEqual(rq.coverage, { total: 3, done: 2, planned: 0, unplanned: 1 });
  assert.deepEqual(rq.unknown, ['UC9']);
  assert.deepEqual(s.tasks.find(t => t.id === 'api-create').meets, ['UC1', 'AC1']);
});

test('R ids: requirements and checks are all R-numbers, the template uses them, the older prefixes still count', () => {
  const r = req.parse([
    '# Requirements: X', '## 1. Business goal and use case',
    '### R1 Order PDF becomes an order (P1)', 'text', '### R2 Review list (P3)',
    '## 6. Done when', '- **R3** (R1) Given a, when b, then c', '- R-4: Given x', '- R3 again is no second id', '- R2D2 is no id', '- UC9 Old id (P2)',
  ].join('\n'));
  assert.deepEqual(r.ids.map(i => i.id), ['R1', 'R2', 'R3', 'R4', 'UC9']);
  assert.deepEqual(r.ids.map(i => i.kind), ['R', 'R', 'R', 'R', 'UC']);
  assert.equal(r.ids[1].priority, 3);
  assert.match(req.TEMPLATE, /### R1 Short title \(P1\)/);
  assert.doesNotMatch(req.TEMPLATE, /\bUC\d|\bAC\d/);
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'REQUIREMENTS.md'), '# Requirements: X\n## 1. Business goal and use case\n### R1 Orders (P1)\n### R2 Review (P2)\n## 3. Input and output\nIn, out.\n## 6. Done when\n- **R3** (R1) Given a, when b, then c\n');
  fs.writeFileSync(path.join(dir, 'PLAN.md'), '# shop\n\n## Order API {#api}\nfiles: [api/**]\n- [x] Create orders {#api-create}\n  meets: [R1, R3]\n- [ ] Unknown {#api-x}\n  meets: [R9]\n');
  const rq = board.build(lib.locate(dir)).requirements;
  assert.deepEqual(rq.ids.map(i => `${i.id}:${i.state}`), ['R1:done', 'R2:unplanned', 'R3:done']);
  assert.deepEqual(rq.unknown, ['R9']);
});
