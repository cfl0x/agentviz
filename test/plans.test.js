'use strict';
/**
 * Sub-plans: a PLAN.md lists PLAN.md files in subfolders under `## plans`; the hooks, the sync, the evidence check and
 * the board treat them as one plan whose paths are relative to each plan's folder.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const lib = require('../lib');
const board = require('../board');
const check = require('../check');

const HOOK = path.join(__dirname, '..', 'hook.js');
const ROOT_PLAN = `# Platform

## Share the contracts {#contracts}
files: [contracts/**]
- [x] Publish the event schema {#contracts-schema}
  tech: contracts/schema.json

## plans
- [Event app](app/PLAN.md)
- srv/
- [Elsewhere](../other/PLAN.md)
- [Gone](gone/PLAN.md)

## decisions
- 2026-12-01: one plan per deployable.
`;
const APP_PLAN = `# Event app

## Show the events {#app-ui}
tech: UI5 freestyle
files: [src/**]
needs: [contracts]
- [ ] Draw the event list {#app-list}
- [x] Load the events {#app-load}
  tech: src/load.js:1-2

## plans
- [Widgets](widgets/PLAN.md)
- [Back to the root](../PLAN.md)

## decisions
- 2026-12-02: UI5, not React.
`;
const WIDGET_PLAN = `# Widgets

## Build widgets {#widgets}
files: [lib/**]
- [ ] Chart widget {#widget-chart}
`;
const SRV_PLAN = `# Service

## Serve the events {#srv-api}
files: [/srv/**]
- [ ] Expose the API {#srv-expose}
- [ ] Draw the event list {#app-list}
`;

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentviz-plans-'));
  const g = a => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  g(['init', '-q']); g(['config', 'user.email', 't@example.com']); g(['config', 'user.name', 't']);
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  put('PLAN.md', ROOT_PLAN); put('app/PLAN.md', APP_PLAN); put('app/widgets/PLAN.md', WIDGET_PLAN); put('srv/PLAN.md', SRV_PLAN);
  put('contracts/schema.json', '{}\n'); put('app/src/load.js', 'a\nb\n');
  g(['add', '.']); g(['commit', '-q', '-m', 'plans']);
  return dir;
}
const hook = (dir, event) => {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: dir, ...event }), encoding: 'utf8', env: { ...process.env, AGENTVIZ_HOOK: '' } });
  let out = null; try { out = r.stdout ? JSON.parse(r.stdout) : null; } catch { /* plain */ }
  return { code: r.status, stderr: r.stderr, context: out?.hookSpecificOutput?.additionalContext || '' };
};

test('PLAN.md lists sub-plans under ## plans: links, bare folders, nested, each file once, nothing outside the repository', () => {
  const dir = repo();
  const p = lib.loadPlans(dir);
  assert.deepEqual(p.plans.map(x => [x.path, x.title, x.parent, x.missing]), [
    ['PLAN.md', 'Platform', null, false],
    ['app/PLAN.md', 'Event app', 'PLAN.md', false],
    ['app/widgets/PLAN.md', 'Widgets', 'app/PLAN.md', false],
    ['srv/PLAN.md', 'Service', 'PLAN.md', false],
    ['gone/PLAN.md', 'Gone', 'PLAN.md', true],
  ]);
  const comp = id => p.components.find(c => c.id === id);
  assert.deepEqual(comp('app-ui').files, ['app/src/**'], "a sub-plan's files: are relative to its folder");
  assert.deepEqual(comp('widgets').files, ['app/widgets/lib/**']);
  assert.deepEqual(comp('srv-api').files, ['srv/**'], 'a leading slash stays relative to the repository root');
  assert.deepEqual(comp('app-ui').needs, ['contracts']);
  assert.equal(comp('app-ui').tech, 'UI5 freestyle');
  assert.equal(p.tasks.find(t => t.id === 'app-load').plan, 'app/PLAN.md');
  assert.deepEqual(p.duplicates, ['app-list'], 'an id used in two plans is reported');
  assert.deepEqual(p.decisions, ['2026-12-01: one plan per deployable.', 'app: 2026-12-02: UI5, not React.']);
  assert.deepEqual(lib.componentsOf(p, 'app/src/list.js'), ['app-ui']);
  assert.equal(lib.isPlanFile(dir, 'app/widgets/PLAN.md'), true);
  assert.equal(lib.isPlanFile(dir, 'docs/PLAN.md'), false, 'a PLAN.md nobody lists is just a file');
});

test("an agent claims a task in a sub-plan; the claim guard names that plan; the sync writes back into it", () => {
  const dir = repo();
  const p = path.join(dir, 'app', 'PLAN.md');
  const refused = hook(dir, { session_id: 'aaaa1111', hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(dir, 'app', 'src', 'list.js') } });
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /in app\/PLAN\.md mark the task/);
  assert.equal(hook(dir, { session_id: 'aaaa1111', hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: p } }).code, 0, 'a sub-plan is never refused');
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('- [ ] Draw the event list', '- [~] Draw the event list'));
  hook(dir, { session_id: 'aaaa1111', hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: p } });
  const { stateDir } = lib.locate(dir);
  assert.deepEqual(lib.reduce(lib.readEvents(stateDir)).claims.map(c => [c.task, c.component]), [['app-list', 'app-ui']]);
  assert.match(fs.readFileSync(p, 'utf8'), /- \[~\] Draw the event list \{#app-list\}\n  by: claude#aaaa/);
  assert.equal(hook(dir, { session_id: 'aaaa1111', hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(dir, 'app', 'src', 'list.js') } }).code, 0, 'with the claim the edit passes');
  hook(dir, { session_id: 'aaaa1111', hook_event_name: 'SessionEnd' });
  assert.match(fs.readFileSync(p, 'utf8'), /- \[ \] Draw the event list \{#app-list\}/, 'the released claim falls back in the sub-plan');
});

test('evidence in a sub-plan resolves from its folder, and --write marks the failed tick in that file', () => {
  const dir = repo();
  const plan = lib.loadPlans(dir);
  let r = check.checkEvidence(dir, plan, { runTests: false });
  assert.deepEqual(r['app-load'].problems, []);
  assert.equal(r['app-load'].refs[0].file, 'app/src/load.js');
  fs.unlinkSync(path.join(dir, 'app', 'src', 'load.js'));
  r = check.checkEvidence(dir, plan, { runTests: false });
  assert.match(r['app-load'].problems[0], /not found/);
  assert.equal(check.writeEvidence(path.join(dir, 'PLAN.md'), r, dir), true);
  assert.match(fs.readFileSync(path.join(dir, 'app', 'PLAN.md'), 'utf8'), /- \[!\] Load the events \{#app-load\}\n  tech: src\/load.js:1-2\n  check: evidence failed/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'PLAN.md'), 'utf8'), /check:/);
});

test('the board shows every plan with its own counts, and tasks and components say which plan they are in', () => {
  const dir = repo();
  const s = board.build(lib.locate(dir));
  assert.deepEqual(s.plans.map(p => [p.path, p.counts.total, p.counts.done, p.missing]), [
    ['PLAN.md', 1, 1, false], ['app/PLAN.md', 2, 1, false], ['app/widgets/PLAN.md', 1, 0, false], ['srv/PLAN.md', 2, 0, false], ['gone/PLAN.md', 0, 0, true],
  ]);
  assert.equal(s.components.find(c => c.id === 'app-ui').plan, 'app/PLAN.md');
  assert.deepEqual(s.components.find(c => c.id === 'app-ui').needs, ['contracts']);
  assert.equal(s.tasks.find(t => t.id === 'widget-chart').plan, 'app/widgets/PLAN.md');
  assert.match(s.tasks.find(t => t.id === 'app-load').tick.subject, /plans/, 'ticks are read from the sub-plans too');
  assert.deepEqual(s.duplicates, ['app-list']);
});

test('one REQUIREMENTS.md, several PLAN.md in subfolders nobody lists, with or without a root plan', () => {
  for (const withRoot of [true, false]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentviz-plans-'));
    spawnSync('git', ['init', '-q'], { cwd: dir });
    const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
    if (withRoot) put('PLAN.md', '# Root\n\n## Core {#core}\nfiles: [core/**]\n- [x] Base {#core-base}\n  meets: [R1]\n');
    put('eventstudio/PLAN.md', '# Studio\n\n## Designer {#es}\nfiles: [src/**]\n- [ ] Draw it {#es-draw}\n  meets: [R1, R2]\n');
    put('ui5-ext/PLAN.md', '# UI5\n\n## Text diff {#ux}\nfiles: [src/**]\n- [x] Diff it {#ux-diff}\n  meets: [R2]\n');
    put('node_modules/x/PLAN.md', '# not a plan\n');
    put('REQUIREMENTS.md', '# Requirements\n\n## 1. Business goal and use case\n### R1 First (P1)\nText.\n### R2 Second (P2)\nText.\n\n## 3. Input and output\nIn, out.\n');
    const p = lib.loadPlans(dir);
    assert.deepEqual(p.plans.map(x => [x.path, x.parent]), [...(withRoot ? [['PLAN.md', null]] : []), ['eventstudio/PLAN.md', withRoot ? 'PLAN.md' : null], ['ui5-ext/PLAN.md', withRoot ? 'PLAN.md' : null]]);
    assert.deepEqual(lib.componentsOf(p, 'eventstudio/src/a.js'), ['es']);
    assert.equal(lib.isPlanFile(dir, 'ui5-ext/PLAN.md'), true);
    const s = board.build(lib.locate(dir), { now: Date.now(), light: true });
    assert.deepEqual(s.requirements.ids.map(r => [r.id, r.state, r.tasks.map(t => t.plan)]), [
      ['R1', 'planned', [...(withRoot ? ['PLAN.md'] : []), 'eventstudio/PLAN.md']],
      ['R2', 'planned', ['eventstudio/PLAN.md', 'ui5-ext/PLAN.md']],
    ]);
    // a claim in a discovered plan is recorded and guards its files
    const pf = path.join(dir, 'eventstudio', 'PLAN.md');
    fs.writeFileSync(pf, fs.readFileSync(pf, 'utf8').replace('- [ ] Draw it', '- [~] Draw it'));
    hook(dir, { session_id: 'aaaa1111', hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: pf, old_string: '- [ ] Draw it', new_string: '- [~] Draw it' } });
    assert.equal(hook(dir, { session_id: 'aaaa1111', hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(dir, 'eventstudio', 'src', 'a.js') } }).code, 0);
    assert.equal(hook(dir, { session_id: 'bbbb2222', hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(dir, 'ui5-ext', 'src', 'a.js') } }).code, 2);
    assert.match(fs.readFileSync(pf, 'utf8'), /- \[~\] Draw it \{#es-draw\}\n  meets: \[R1, R2\]\n  by: claude#aaaa/);
  }
});
