'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const st = require('../status');

const s = (id, state, kind, extra = {}) => ({ id, agent: `claude#${id}`, name: `Agent ${id}`, state, activity: kind ? { kind, text: `${kind} text`, at: 1 } : null, ...extra });

test('counts working agents: active or open, not waiting or idle', () => {
  const state = { sessions: [s('a', 'active', 'editing'), s('b', 'open', 'thinking'), s('c', 'open', 'waiting'), s('d', 'open', 'idle'), s('e', 'ended', 'editing'), s('f', 'gone', 'running'), s('g', 'open', null)] };
  assert.deepEqual(st.working(state).map(x => x.id), ['a', 'b']);
});

test('a session with working subagents counts through them, not itself', () => {
  const state = { sessions: [s('p', 'open', 'delegating'), s('p1', 'active', 'editing', { parent: 'p' }), s('p2', 'open', 'reading', { parent: 'p' }), s('p3', 'open', 'idle', { parent: 'p' })] };
  assert.deepEqual(st.working(state).map(x => x.id), ['p1', 'p2']);
  // subagents done: the parent counts again
  const later = { sessions: [s('p', 'open', 'thinking'), s('p1', 'ended', null, { parent: 'p' })] };
  assert.deepEqual(st.working(later).map(x => x.id), ['p']);
});

test('status text and tooltip', () => {
  assert.equal(st.statusOf(null).text, '$(circle-outline) AgentViz');
  assert.equal(st.statusOf({ sessions: [], summary: { total: 0 } }).text, '$(circle-outline) AgentViz');
  const state = { repo: 'demo', summary: { total: 10, done: 4 }, sessions: [s('a', 'active', 'editing'), s('b', 'open', 'thinking'), s('c', 'open', 'running'), s('w', 'open', 'waiting')] };
  const out = st.statusOf(state);
  assert.equal(out.text, '$(pulse) 3 working, 1 waits for you');
  assert.match(out.tooltip, /AgentViz: demo/);
  assert.match(out.tooltip, /4\/10 done/);
  assert.match(out.tooltip, /Waiting for you: Agent w/);
  assert.equal(st.statusOf({ sessions: [s('w', 'open', 'waiting'), s('v', 'open', 'waiting')] }).text, '$(pulse) 2 wait for you');
});

test("waiting: the board's own list decides, with name and id", () => {
  const state = {
    sessions: [s('lead', 'open', 'waiting'), { ...s('lead~x1', 'open', 'running'), agent: 'claude#lead › x1', parent: 'lead' }, s('w', 'open', 'waiting', { name: 'Fix login' })],
    attention: { waiting: [{ session: 'w', agent: 'claude#w', name: 'Fix login', since: 5, text: 'asks: which DB?' }], quiet: [] },
  };
  assert.deepEqual(st.waiting(state).map(w => [w.key, w.id, w.name, w.text]), [['agent:claude#w', 'w', 'Fix login #w', 'asks: which DB?']], 'the lead whose subagent works does not wait');
  assert.equal(st.statusOf(state).waiting, 1);
});

test('waiting: sessions, enriched by state.attention, and attention without a session', () => {
  const state = { sessions: [s('w', 'open', 'waiting')], attention: [{ agent: 'claude#w', name: 'Fix login', since: 5, text: 'asks: which DB?' }, { agent: 'codex#1', name: 'Codex', since: 6, text: 'approve rm?' }] };
  const ws = st.waiting(state);
  assert.deepEqual(ws.map(w => [w.key, w.name, w.text]), [['session:w', 'Fix login', 'asks: which DB?'], ['attention:codex#1:6', 'Codex', 'approve rm?']]);
  assert.equal(st.waiting({ sessions: [] }).length, 0);
  assert.equal(st.waiting({}).length, 0);
});

test('newlyWaiting fires once per waiting spell', () => {
  let r = st.newlyWaiting(new Set(), { sessions: [s('w', 'open', 'waiting')] });
  assert.equal(r.fresh.length, 1);
  r = st.newlyWaiting(r.keys, { sessions: [s('w', 'open', 'waiting')] });
  assert.equal(r.fresh.length, 0);
  r = st.newlyWaiting(r.keys, { sessions: [s('w', 'open', 'editing')] });
  assert.equal(r.fresh.length, 0);
  r = st.newlyWaiting(r.keys, { sessions: [s('w', 'open', 'waiting')] });
  assert.equal(r.fresh.length, 1, 'a new spell after working again');
});

test('waitMessage', () => {
  assert.equal(st.waitMessage({ name: 'A', text: 'which  DB?\n' }), 'A waits for you: which DB?');
  assert.equal(st.waitMessage({ name: 'A', text: '' }), 'A waits for you.');
});

test('truncatePrompt cuts at a line boundary and marks it', () => {
  assert.equal(st.truncatePrompt('short'), 'short');
  const lines = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(10)}`).join('\n');
  const out = st.truncatePrompt(lines, 5000);
  assert.ok(out.length <= 5000, `length ${out.length}`);
  assert.ok(out.endsWith('\n(brief shortened)'));
  const body = out.slice(0, -'\n(brief shortened)'.length);
  assert.ok(lines.startsWith(`${body}\n`), 'cut at a line boundary');
  // one long line: hard cut, still within the limit
  const one = st.truncatePrompt('y'.repeat(9000), 5000);
  assert.ok(one.length <= 5000 && one.endsWith('(brief shortened)'));
});

test('parseBoardUrl', () => {
  assert.equal(st.parseBoardUrl('agentviz · demo · http://localhost:51234'), 'http://localhost:51234');
  assert.equal(st.parseBoardUrl('Starting...'), null);
});

test('repoSegments keeps paths inside the repository', () => {
  assert.deepEqual(st.repoSegments('src/a.js'), ['src', 'a.js']);
  assert.deepEqual(st.repoSegments('./src\\b.js'), ['src', 'b.js']);
  assert.equal(st.repoSegments('../etc/passwd'), null);
  assert.equal(st.repoSegments('/etc/passwd'), null);
  assert.equal(st.repoSegments('C:/x'), null);
  assert.equal(st.repoSegments(''), null);
});

test('open questions on the Inbox: counted in the status bar, each new one once', () => {
  const q = (id, extra = {}) => ({ id, from: { agent: 'claude#a' }, text: 'REST or OData?', answer: null, done: false, ...extra });
  const state = { repo: 'demo', sessions: [], inbox: { questions: [q('q1'), q('q2', { answer: { text: 'REST' } }), q('q3', { done: true })] } };
  assert.equal(st.statusOf(state).questions, 1);
  assert.match(st.statusOf(state).text, /1 question/);
  let r = st.newQuestions(null, state);
  assert.deepEqual(r.fresh.map(x => x.id), ['q1']);
  r = st.newQuestions(r.ids, state);
  assert.equal(r.fresh.length, 0);
  assert.equal(st.questionMessage(st.questions(state)[0]), 'claude#a asks: REST or OData?');
  assert.equal(st.questions({}).length, 0);
});
