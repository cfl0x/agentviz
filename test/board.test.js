'use strict';
/**
 * The plan board (agentviz/board.js): the state it derives from PLAN.md, the hook events, git and the evidence
 * check, and the conflicts it reports. Two sessions are played in a scratch repository as in plan-tooling.test.js.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const lib = require('../lib');
const board = require('../board');

const PLAN = `# Demo

## Take in events {#ingest}
tech: webhook and broker ingress
files: [src/ingest/**]
needs: [engine]
- [ ] Accept webhooks {#ingest-webhook}
  tech: src/ingest/webhook.js
- [x] Keep a history {#ingest-history}
  tech: src/ingest/history.js

## Run workflows {#engine}
tech: the state machine
files: [src/engine/**]
links: [ingest]
- [ ] Run steps {#engine-core}

## decisions
- first
`;

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aip-board-'));
  const g = a => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  g(['init', '-q']); g(['config', 'user.email', 't@example.com']); g(['config', 'user.name', 't']);
  fs.mkdirSync(path.join(dir, 'src', 'ingest'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'engine'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'PLAN.md'), PLAN);
  fs.writeFileSync(path.join(dir, 'src', 'ingest', 'history.js'), 'a\n');
  g(['add', '.']); g(['commit', '-q', '-m', 'Release 0.0.1: first']);
  return dir;
}
const touch = (stateDir, session, file, components, at) => lib.append(stateDir, { at, session, agent: lib.agentLabel(session), type: 'touch', file, components });
const claim = (stateDir, session, task, component, at) => lib.append(stateDir, { at, session, agent: lib.agentLabel(session), type: 'status', task, component, status: 'active', prev: 'pending' });

test('new commits on top update the last commits, the ticks and the git figures as a fresh read does', () => {
  const dir = repo();
  const g = a => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  const gitCache = {}, tickCache = {};
  board.build(lib.locate(dir), { gitCache, tickCache });
  // two commits on top: one in the engine component, one that ticks a task
  fs.writeFileSync(path.join(dir, 'src', 'engine', 'core.js'), 'x\n');
  g(['add', '.']); g(['commit', '-q', '-m', 'engine core']);
  fs.writeFileSync(path.join(dir, 'PLAN.md'), PLAN.replace('- [ ] Run steps {#engine-core}', '- [x] Run steps {#engine-core}\n  tech: src/engine/core.js'));
  g(['add', '.']); g(['commit', '-q', '-m', 'tick engine-core']);
  const step = board.build(lib.locate(dir), { gitCache, tickCache });
  const freshTicks = {};
  const fresh = board.build(lib.locate(dir), { tickCache: freshTicks });
  const pick = s => s.components.map(c => [c.id, c.lastCommit && c.lastCommit.hash]);
  assert.deepEqual(pick(step), pick(fresh));
  assert.equal(step.components.find(c => c.id === 'engine').lastCommit.subject, 'engine core');
  assert.equal(step.tasks.find(t => t.id === 'engine-core').tick.subject, 'tick engine-core');
  assert.deepEqual(step.tasks.map(t => [t.id, t.tick && t.tick.hash]), fresh.tasks.map(t => [t.id, t.tick && t.tick.hash]));
  // commits and lines per day: the two new commits added to the first read, as a full read counts them
  assert.deepEqual(tickCache.kpi.git.days, freshTicks.kpi.git.days);
  assert.equal(Object.values(tickCache.kpi.git.days).reduce((n, d) => n + d.commits, 0), 3);
});

test('the state carries components with counts, edges, last commit and evidence', () => {
  const dir = repo();
  const s = board.build(lib.locate(dir));
  assert.equal(s.components.length, 2);
  const ingest = s.components.find(c => c.id === 'ingest');
  assert.deepEqual(ingest.counts, { done: 1, active: 0, blocked: 0, open: 1, planned: 1, roadmap: 0, total: 2 });
  assert.deepEqual(ingest.needs, ['engine']);
  assert.equal(ingest.tech, 'webhook and broker ingress');
  assert.match(ingest.lastCommit.subject, /first/);
  assert.equal(s.conflicts.length, 0);
  assert.equal(s.changes.length, 0, 'clean working tree');
});

test('a ticked task whose evidence is gone is reported on the task and the component', () => {
  const dir = repo();
  fs.unlinkSync(path.join(dir, 'src', 'ingest', 'history.js'));
  const s = board.build(lib.locate(dir));
  assert.deepEqual(s.components.find(c => c.id === 'ingest').evidenceFailed, ['ingest-history']);
  assert.match(s.tasks.find(t => t.id === 'ingest-history').problems[0], /not found/);
  assert.equal(s.changes[0].file, 'src/ingest/history.js', 'the deletion shows as an uncommitted change');
});

test('two live sessions in one file is a high conflict, in one component a medium one, unplanned work a low one', () => {
  const dir = repo();
  const { stateDir } = lib.locate(dir);
  const now = Date.now();
  claim(stateDir, 'aaaa1111', 'ingest-webhook', 'ingest', now - 60e3);
  touch(stateDir, 'aaaa1111', 'src/ingest/webhook.js', ['ingest'], now - 50e3);
  touch(stateDir, 'bbbb2222', 'src/ingest/webhook.js', ['ingest'], now - 20e3);
  touch(stateDir, 'cccc3333', 'src/engine/x.js', ['engine'], now - 10e3);
  const s = board.build(lib.locate(dir), { now });
  const kinds = s.conflicts.map(c => c.kind + ':' + c.severity);
  assert.ok(kinds.includes('file:high'), kinds.join());
  assert.ok(kinds.includes('claim:medium'), 'bbbb changes #ingest while aaaa holds a task there');
  assert.ok(kinds.includes('unplanned:low'), 'cccc changed #engine without a claim');
  assert.equal(s.components.find(c => c.id === 'ingest').conflict, 'high');
  assert.deepEqual(s.components.find(c => c.id === 'ingest').agents.sort(), ['claude#aaaa', 'claude#bbbb']);
  assert.deepEqual(s.components.find(c => c.id === 'ingest').claims, [{ task: 'ingest-webhook', by: 'claude#aaaa' }]);
  assert.equal(s.sessions.length, 3);
});

test('a session is active, open, ended or gone depending on its hooks and its Claude Code transcript', () => {
  const dir = repo();
  const { stateDir } = lib.locate(dir);
  const now = Date.now();
  const transcript = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  // open: edits are old, but the transcript was written just now
  lib.append(stateDir, { at: now - 2 * lib.LEASE_MS, session: 'oooo1111', agent: 'claude#oooo', type: 'touch', file: 'src/engine/a.js', components: ['engine'], transcript });
  // gone: edits are old and the transcript does not exist any more
  lib.append(stateDir, { at: now - 2 * lib.LEASE_MS, session: 'gggg2222', agent: 'claude#gggg', type: 'touch', file: 'src/engine/b.js', components: ['engine'], transcript: path.join(dir, 'missing.jsonl') });
  // ended: said goodbye
  lib.append(stateDir, { at: now - 3 * lib.LEASE_MS, session: 'eeee3333', agent: 'claude#eeee', type: 'end', transcript });
  // active: edited a moment ago
  touch(stateDir, 'aaaa4444', 'src/engine/c.js', ['engine'], now - 5e3);
  // too old to show at all
  touch(stateDir, 'zzzz5555', 'src/engine/d.js', ['engine'], now - 30 * 3600e3);
  const s = board.build(lib.locate(dir), { now });
  const states = Object.fromEntries(s.sessions.map(x => [x.id, x.state]));
  assert.deepEqual(states, { aaaa4444: 'active', oooo1111: 'open', gggg2222: 'gone', eeee3333: 'ended' });
  assert.equal(s.sessions[0].id, 'aaaa4444', 'active sessions come first');
  assert.equal(s.sessions.find(x => x.id === 'gggg2222').transcript.exists, false);
});

test('a session carries the name Claude Code gave it: the custom title next to the transcript, else the transcript summary', () => {
  const dir = repo();
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(path.join(projects, 'sess-a'), { recursive: true });
  fs.writeFileSync(path.join(projects, 'sess-a.jsonl'), '{"type":"queue-operation"}\n');
  fs.writeFileSync(path.join(projects, 'sess-a', 'custom-title.json'), JSON.stringify({ customTitle: 'AI Platform' }));
  fs.writeFileSync(path.join(projects, 'sess-b.jsonl'), '{"type":"summary","summary":"Fix the broker topic matching","leafUuid":"x"}\n{"type":"user"}\n');
  fs.writeFileSync(path.join(projects, 'sess-c.jsonl'), '{"type":"user"}\n');
  assert.equal(board.sessionName(path.join(projects, 'sess-a.jsonl'), 'sess-a'), 'AI Platform');
  assert.equal(board.sessionName(path.join(projects, 'sess-b.jsonl'), 'sess-b'), 'Fix the broker topic matching');
  assert.equal(board.sessionName(path.join(projects, 'sess-c.jsonl'), 'sess-c'), null);
  assert.equal(board.sessionName(null, 'x'), null);
  const { stateDir } = lib.locate(dir);
  lib.append(stateDir, { at: Date.now(), session: 'sess-a', agent: 'claude#sess', type: 'touch', file: 'src/engine/a.js', components: ['engine'], transcript: path.join(projects, 'sess-a.jsonl') });
  assert.equal(board.build(lib.locate(dir)).sessions[0].name, 'AI Platform');
});

test('an ended session leaves the conflicts and shows as ended in the lanes', () => {
  const dir = repo();
  const { stateDir } = lib.locate(dir);
  const now = Date.now();
  touch(stateDir, 'aaaa1111', 'src/ingest/webhook.js', ['ingest'], now - 50e3);
  lib.append(stateDir, { at: now - 40e3, session: 'aaaa1111', agent: 'claude#aaaa', type: 'end' });
  touch(stateDir, 'bbbb2222', 'src/ingest/webhook.js', ['ingest'], now - 20e3);
  const s = board.build(lib.locate(dir), { now });
  assert.equal(s.conflicts.filter(c => c.kind === 'file').length, 0);
  assert.equal(s.sessions.find(x => x.id === 'aaaa1111').ended, true);
});

test('the server answers the page, the state and a first SSE event, and a change to PLAN.md is pushed', { timeout: 90000 }, async () => {
  const dir = repo();
  const { server, url } = await board.serve(lib.locate(dir), { port: 0, open: false });
  try {
    const page = await fetch(url + '/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>AgentViz<\/title>/);
    const state = await (await fetch(url + '/api/state')).json();
    assert.equal(state.components.length, 2);
    const res = await fetch(url + '/events');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = dec.decode((await reader.read()).value);
    assert.match(buf, /^event: state\n/);
    fs.appendFileSync(path.join(dir, 'PLAN.md'), '\n## Decide {#inbox}\nfiles: [src/inbox/**]\nneeds: [engine]\n- [ ] Approve {#inbox-approve}\n');
    // the state is built in a worker, possibly after a first full build: allow for a slow git. One read stays pending
    // across the waits (a read left behind by a lost race would swallow its chunk)
    const until = Date.now() + 45000;
    let pushed = false, pending = null;
    while (Date.now() < until && !pushed) {
      pending = pending || reader.read();
      const r = await Promise.race([pending, new Promise(res => setTimeout(() => res(null), 1000))]);
      if (!r) continue;
      pending = null;
      if (r.done) break;
      if (r.value) { buf += dec.decode(r.value); pushed = /"id":"inbox"/.test(buf); }
    }
    assert.ok(pushed, 'the new component arrived over SSE');
    reader.cancel();
  } finally { server.close(); }
});

test('open tasks split into planned and roadmap: the from: line is read, and the summary counts every stage', () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'PLAN.md'), PLAN.replace('- [ ] Run steps {#engine-core}', '- [ ] Run steps {#engine-core}\n  from: roadmap\n- [ ] Retry steps {#engine-retry}\n  from: agent'));
  const s = board.build(lib.locate(dir));
  const t = id => s.tasks.find(x => x.id === id);
  assert.equal(t('engine-core').from, 'roadmap');
  assert.equal(t('engine-core').stage, 'roadmap');
  assert.equal(t('engine-retry').stage, 'planned');
  assert.equal(t('ingest-history').stage, 'done');
  assert.equal(t('engine-core').line, 16, 'the 1-based line of the task in PLAN.md');
  assert.deepEqual(s.summary, { total: 4, done: 1, active: 0, blocked: 0, planned: 2, roadmap: 1 });
  assert.deepEqual(s.components.find(c => c.id === 'engine').counts, { done: 0, active: 0, blocked: 0, open: 2, planned: 1, roadmap: 1, total: 2 });
});

test('a ticked task names the commit that ticked it, and its evidence resolves to files', () => {
  const dir = repo();
  const g = a => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  fs.mkdirSync(path.join(dir, 'src', 'ingest'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'ingest', 'webhook.js'), 'x\n');
  fs.writeFileSync(path.join(dir, 'PLAN.md'), PLAN.replace('- [ ] Accept webhooks', '- [x] Accept webhooks'));
  g(['add', '.']); g(['commit', '-q', '-m', 'Tick the webhook']);
  const s = board.build(lib.locate(dir));
  const t = s.tasks.find(x => x.id === 'ingest-webhook');
  assert.equal(t.tick.subject, 'Tick the webhook');
  assert.match(s.tasks.find(x => x.id === 'ingest-history').tick.subject, /first/, 'a task added as done counts from the commit that added it');
  assert.deepEqual(t.refs.map(r => r.file), ['src/ingest/webhook.js']);
  assert.equal(s.tasks.find(x => x.id === 'engine-core').tick, null);
});

test('the capacity: one agent per free component, coupled components held back, roadmap counted apart', () => {
  const comp = (id, needs = [], links = []) => ({ id, needs, links, agents: [], claims: [], conflict: null, counts: { done: 1, total: 2 } });
  const task = (id, component, stage) => ({ id, component, stage, claim: null });
  const components = [comp('a'), comp('b', ['a']), comp('c'), comp('d', [], ['c']), comp('e')];
  const tasks = [task('a1', 'a', 'planned'), task('a2', 'a', 'planned'), task('b1', 'b', 'planned'), task('c1', 'c', 'planned'), task('d1', 'd', 'planned'), task('e1', 'e', 'roadmap')];
  const cap = board.capacity(components, tasks, []);
  assert.deepEqual(cap.lanes.map(l => l.component), ['a', 'c']);
  assert.deepEqual(cap.held.map(h => [h.component, h.reason, h.on]).sort(), [['b', 'coupled', 'a'], ['d', 'coupled', 'c']]);
  assert.equal(cap.suggested, 2);
  assert.deepEqual(cap.roadmap.lanes.map(l => l.component), ['e']);
  // an agent in a: b is next to a busy component, c and e stay free
  components[0].agents = ['claude#x'];
  const busy = board.capacity(components, tasks, [{ agent: 'claude#x' }]);
  assert.deepEqual(busy.lanes.map(l => l.component), ['c']);
  assert.deepEqual(busy.held.find(h => h.component === 'b'), { component: 'b', planned: 1, reason: 'busy', on: 'a' });
  assert.equal(busy.suggested, 2);
  // a component whose needs have not started waits
  components[0].agents = []; components[0].counts = { done: 0, total: 2 };
  assert.equal(board.capacity(components, tasks, []).held.find(h => h.component === 'b').reason, 'waits');
});

test('a live session changing files no component owns is reported as work outside the plan', () => {
  const dir = repo();
  const { stateDir } = lib.locate(dir);
  const now = Date.now();
  touch(stateDir, 'aaaa1111', 'tools/script.js', [], now - 10e3);
  touch(stateDir, 'aaaa1111', 'PLAN.md', [], now - 5e3);
  const s = board.build(lib.locate(dir), { now });
  const out = s.conflicts.filter(c => c.kind === 'outside');
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].files, ['tools/script.js'], 'PLAN.md is everybody\'s file');
});

test('the web address of the origin remote', () => {
  const dir = repo();
  const g = a => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  assert.equal(board.webOf(dir), null);
  g(['remote', 'add', 'origin', 'git@github.com:acme/widgets.git']);
  assert.deepEqual(board.webOf(dir), { base: 'https://github.com/acme/widgets', commit: '/commit/' });
  g(['remote', 'set-url', 'origin', 'https://gitlab.example.com/team/app.git']);
  assert.deepEqual(board.webOf(dir), { base: 'https://gitlab.example.com/team/app', commit: '/-/commit/' });
});

test('setup copies agentviz into .agentviz and points the hooks and scripts there', () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x"}\n');
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'cli.js'), 'setup', '--no-board'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  for (const f of ['cli.js', 'board.html', 'hook.js', 'lib.js', 'package.json']) assert.ok(fs.existsSync(path.join(dir, '.agentviz', f)), f);
  assert.match(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'), /\$CLAUDE_PROJECT_DIR\/\.agentviz\/hook\.js/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts['plan:board'], 'node .agentviz/cli.js board');
  const again = spawnSync(process.execPath, [path.join(dir, '.agentviz', 'cli.js'), 'setup', '--no-board'], { cwd: dir, encoding: 'utf8' });
  assert.equal(again.status, 0, again.stderr);
  const hooks = fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8').match(/agentviz\/hook\.js/g);
  assert.equal(hooks.length, 8, 'running setup again adds no second hook (eight events)');
});

test('subagents: nested under their session, no conflict with their parent, a conflict between siblings', () => {
  const dir = repo();
  const { stateDir } = lib.locate(dir);
  const now = Date.now();
  const sub = (id, file, at) => lib.append(stateDir, { at, session: lib.subKey('aaaa1111', id), agent: lib.subLabel('aaaa1111', id), parent: 'aaaa1111', subagent: id, subagentType: 'general-purpose', type: 'touch', file, components: ['ingest'] });
  touch(stateDir, 'aaaa1111', 'src/ingest/webhook.js', ['ingest'], now - 60e3);
  sub('agent-a623f0', 'src/ingest/webhook.js', now - 30e3);
  let s = board.build(lib.locate(dir), { now });
  assert.equal(s.conflicts.filter(c => c.kind === 'file' || c.kind === 'component').length, 0, 'parent and child share the file');
  const child = s.sessions.find(x => x.subagent === 'agent-a623f0');
  assert.equal(child.parent, 'aaaa1111');
  assert.equal(child.agent, 'claude#aaaa › a623');
  assert.equal(child.name, 'general-purpose');
  assert.equal(s.capacity.running, 1, 'a session whose subagent works counts through it');
  sub('agent-b7c1d2', 'src/ingest/webhook.js', now - 10e3);
  s = board.build(lib.locate(dir), { now });
  const file = s.conflicts.find(c => c.kind === 'file');
  assert.ok(file, 'two sibling subagents in one file');
  assert.equal(s.capacity.running, 2);
});

test('a taken port: the default one moves on to the next free port, a chosen one fails', async () => {
  const net = require('net');
  const dir = repo();
  const blocker = net.createServer();
  await new Promise(res => blocker.listen(0, '127.0.0.1', res));
  const taken = blocker.address().port;
  try {
    const { server, url } = await board.serve(lib.locate(dir), { port: taken, tries: 20, open: false });
    try {
      const got = Number(new URL(url).port);
      assert.ok(got > taken && got <= taken + 19, `took ${got} after ${taken}`);
      assert.equal((await fetch(url + '/api/state')).status, 200);
      // an http server carries one listener of its own
      assert.equal(server.listenerCount('listening'), require('http').createServer().listenerCount('listening'), 'the failed attempt left no listener behind');
      assert.equal(server.listenerCount('error'), 1);
    } finally { await new Promise(res => server.close(res)); }
    await assert.rejects(board.serve(lib.locate(dir), { port: taken, tries: 1, open: false }), e => e.code === 'EADDRINUSE');
  } finally { blocker.close(); }
});
