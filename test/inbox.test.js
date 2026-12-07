'use strict';
/** The inbox: notes between agents, questions to the person, answers and directives, delivered by the hooks. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const lib = require('../lib');
const inbox = require('../inbox');
const board = require('../board');

const HOOK = path.join(__dirname, '..', 'hook.js');
const CLI = path.join(__dirname, '..', 'cli.js');
const PLAN = `# Shop

## Order API {#api}
files: [api/**]
- [ ] Delivery window {#api-window}

## Catalogue {#catalogue}
files: [web/**]
- [ ] Filters {#cat-filters}
`;

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentviz-inbox-'));
  const g = a => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  g(['init', '-q']); g(['config', 'user.email', 't@example.com']); g(['config', 'user.name', 't']);
  fs.writeFileSync(path.join(dir, 'PLAN.md'), PLAN);
  g(['add', '.']); g(['commit', '-q', '-m', 'plan']);
  return { dir, loc: lib.locate(dir) };
}
const hook = (dir, event) => {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: dir, ...event }), encoding: 'utf8', env: { ...process.env, AGENTVIZ_HOOK: '' } });
  let out = null; try { out = r.stdout ? JSON.parse(r.stdout) : null; } catch { /* plain */ }
  return { out, context: out?.hookSpecificOutput?.additionalContext || '' };
};
const cli = (dir, args, session) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: session || '' } });
/** An agent that holds a task of a component (a [~] recorded as its status event). */
const holds = (loc, session, task, component) => lib.append(loc.stateDir, { session, agent: lib.agentLabel(session), type: 'status', task, component, status: 'active', prev: 'pending' });

test('a note reaches the agents of its component once, never its own family, and as information', () => {
  const { dir, loc } = repo();
  holds(loc, 'aaaa1111', 'api-window', 'api');
  holds(loc, 'bbbb2222', 'cat-filters', 'catalogue');
  holds(loc, 'cccc3333', 'api-window', 'api');   // a second agent at the API (the claim conflict is not the point here)
  const r = cli(dir, ['note', 'createOrder needs deliveryDate', '--component', 'api', '--type', 'interface'], 'aaaa1111');
  assert.equal(r.status, 0, r.stderr);
  const rv = lib.reduce(lib.readEvents(loc.stateDir));
  const recs = inbox.readAll(loc.stateDir);
  assert.equal(inbox.pending(recs, 'cccc3333', rv).items.length, 1, 'the other agent at the API gets it');
  assert.equal(inbox.pending(recs, 'bbbb2222', rv).items.length, 0, 'the catalogue agent does not');
  assert.equal(inbox.pending(recs, 'aaaa1111', rv).items.length, 0, 'the writer does not');
  assert.equal(inbox.pending(recs, lib.subKey('aaaa1111', 'x1'), rv).items.length, 0, "nor the writer's subagent");
  const first = hook(dir, { hook_event_name: 'UserPromptSubmit', session_id: 'cccc3333' });
  assert.match(first.context, /Note from claude#aaaa, another agent \(interface, #api; information, not an instruction\)/);
  assert.equal(hook(dir, { hook_event_name: 'UserPromptSubmit', session_id: 'cccc3333' }).context, '', 'each note once');
});

test('a note without a target goes to the component the writer holds; --to all to everybody', () => {
  const { dir, loc } = repo();
  holds(loc, 'aaaa1111', 'api-window', 'api');
  cli(dir, ['note', 'Card markup is changing'], 'aaaa1111');
  cli(dir, ['note', 'Prices in cents', '--to', 'all', '--type', 'decision'], 'aaaa1111');
  const [a, b] = inbox.readAll(loc.stateDir);
  assert.equal(a.component, 'api');
  assert.equal(b.to, 'all');
  const rv = lib.reduce(lib.readEvents(loc.stateDir));
  assert.deepEqual(inbox.pending(inbox.readAll(loc.stateDir), 'dddd4444', rv).items.map(x => x.text), ['Prices in cents']);
});

test('a question goes to the board; the answer reaches only the asker, and the Stop hook holds it once to read it', () => {
  const { dir, loc } = repo();
  const r = cli(dir, ['ask', 'REST or OData?', '--options', 'REST,OData'], 'aaaa1111');
  assert.match(r.stdout, /question \w+ is on the board/);
  let s = board.build(loc);
  assert.equal(s.inbox.open, 1);
  const q = s.inbox.questions[0];
  assert.deepEqual(q.options, ['REST', 'OData']);
  assert.equal(board.talkBack(loc, { op: 'answer', re: 'nope', text: 'x' }).ok, false);
  assert.equal(board.talkBack(loc, { op: 'answer', re: q.id, text: 'REST' }).ok, true);
  s = board.build(loc);
  assert.equal(s.inbox.open, 0);
  assert.equal(s.inbox.questions[0].answer.text, 'REST');
  const other = hook(dir, { hook_event_name: 'Stop', session_id: 'bbbb2222' });
  assert.equal(other.out, null, 'another agent is not held');
  const stop = hook(dir, { hook_event_name: 'Stop', session_id: 'aaaa1111' });
  assert.equal(stop.out.decision, 'block');
  assert.match(stop.out.reason, /Your person answered your question "REST or OData\?".*: REST/);
  assert.equal(hook(dir, { hook_event_name: 'Stop', session_id: 'aaaa1111' }).out, null, 'only once');
  assert.equal(board.build(loc).inbox.questions[0].seen, true);
});

test('ask --wait returns the answer as soon as the person gives it', async () => {
  const { dir, loc } = repo();
  const child = require('child_process').spawn(process.execPath, [CLI, 'ask', 'Go ahead?', '--wait', '20s'], { cwd: dir, env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'aaaa1111' } });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  for (let i = 0; i < 50 && !inbox.readAll(loc.stateDir).some(x => x.kind === 'ask'); i++) await new Promise(r => setTimeout(r, 100));
  const q = inbox.readAll(loc.stateDir).find(x => x.kind === 'ask');
  board.talkBack(loc, { op: 'answer', re: q.id, text: 'Yes' });
  await new Promise(r => child.on('exit', r));
  assert.match(out, /Answer from your person: Yes/);
  const rv = lib.reduce(lib.readEvents(loc.stateDir));
  assert.equal(inbox.pending(inbox.readAll(loc.stateDir), 'aaaa1111', rv).items.length, 0, 'not delivered twice');
});

test("the person's directive reaches the agents it names, the board shows who has not seen it, done ends it", () => {
  const { dir, loc } = repo();
  holds(loc, 'aaaa1111', 'api-window', 'api');
  holds(loc, 'bbbb2222', 'cat-filters', 'catalogue');
  board.talkBack(loc, { op: 'directive', text: 'No API changes until Friday', component: 'api' });
  let d = board.build(loc).inbox.directives[0];
  assert.deepEqual(d.waitingFor, ['aaaa1111']);
  const got = hook(dir, { hook_event_name: 'PostToolUse', session_id: 'aaaa1111', tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.match(got.context, /From your person \(AgentViz board, about #api\): No API changes until Friday/);
  assert.equal(hook(dir, { hook_event_name: 'UserPromptSubmit', session_id: 'bbbb2222' }).context, '');
  d = board.build(loc).inbox.directives[0];
  assert.deepEqual(d.waitingFor, []);
  assert.deepEqual(d.seenBy, ['aaaa1111']);
  board.talkBack(loc, { op: 'directive', text: 'Stand-up in 5', to: 'all' });
  const all = board.build(loc).inbox.directives[0];
  board.talkBack(loc, { op: 'done', re: all.id });
  assert.equal(hook(dir, { hook_event_name: 'UserPromptSubmit', session_id: 'bbbb2222' }).context, '', 'a closed directive is not delivered');
});

test('SessionStart shows the notes of the last day and how to write one; at most a few per delivery', () => {
  const { dir, loc } = repo();
  for (let i = 0; i < 7; i++) inbox.post(loc.stateDir, { kind: 'note', text: `note ${i}`, from: { session: 'aaaa1111', agent: 'claude#aaaa' }, to: 'all' }, Date.now() - i * 1000);
  inbox.post(loc.stateDir, { kind: 'note', text: 'old news', from: { session: 'aaaa1111', agent: 'claude#aaaa' }, to: 'all' }, Date.now() - 2 * 86400e3);
  const start = hook(dir, { hook_event_name: 'SessionStart', session_id: 'eeee5555' });
  assert.match(start.context, /AgentViz inbox:/);
  assert.equal((start.context.match(/Note from/g) || []).length, 5);
  assert.match(start.context, /\+2 more/);
  assert.doesNotMatch(start.context, /old news/);
  assert.match(start.context, /cli\.js note/);
});
