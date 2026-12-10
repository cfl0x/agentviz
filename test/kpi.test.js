'use strict';
/** The figures: tokens read incrementally from transcripts, cost by each answer's model, tokens per task held. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const kpi = require('../kpi');

const answer = (id, at, model, u) => JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { id, model, usage: u } }) + '\n';

test('a transcript is read once and then only its new lines; a streamed answer counts once', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agentviz-kpi-')), 't.jsonl');
  const t = Date.now();
  fs.writeFileSync(f, answer('m1', t, 'claude-opus-5-5', { input_tokens: 10, output_tokens: 1 }) + answer('m1', t, 'claude-opus-5-5', { input_tokens: 10, output_tokens: 50 }));
  assert.deepEqual(kpi.answersOf(f).map(a => a.output), [50], 'the last line of a streamed answer wins');
  fs.appendFileSync(f, answer('m2', t + 1, 'claude-haiku-5-5', { input_tokens: 5, output_tokens: 5 }));
  assert.equal(kpi.answersOf(f).length, 2);
});

test('cost is priced by the model that wrote the answer, with cache writes and reads at their rates', () => {
  const u = { input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_creation: { ephemeral_5m_input_tokens: 1e6, ephemeral_1h_input_tokens: 0 } };
  assert.equal(kpi.costOf('claude-opus-5-5', u), 4 + 20 + 0.2 + 5);       // in, out, read, 5-min write at 1.25x
  assert.equal(kpi.costOf('claude-haiku-5-5', u), 0.1 + 0.5 + 0.01 + 0.125);
  assert.equal(kpi.costOf('claude-opus-5-5[1m]', { output_tokens: 1e6 }), 20, 'the context mark is ignored');
  assert.equal(kpi.costOf('some-other-model', u), null, 'an unknown model has no price, not a wrong one');
});

test("tokens count for the task the agent held at the time; a subagent counts for its parent's claim", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentviz-kpi-'));
  const t0 = Date.now() - 3600e3;
  const lead = path.join(dir, 'lead.jsonl'), sub = path.join(dir, 'sub.jsonl');
  fs.writeFileSync(lead, answer('a', t0 + 60e3, 'claude-opus-5-5', { input_tokens: 100, output_tokens: 0 }) + answer('b', t0 + 20 * 60e3, 'claude-opus-5-5', { input_tokens: 1000, output_tokens: 0 }));
  fs.writeFileSync(sub, answer('c', t0 + 5 * 60e3, 'claude-sonnet-5-5', { input_tokens: 10, output_tokens: 0 }));
  const events = [
    { type: 'status', session: 'L', task: 'x', status: 'active', at: t0 + 30e3 },
    { type: 'status', session: 'L', task: 'x', status: 'done', at: t0 + 10 * 60e3 },
  ];
  const f = kpi.figures({ root: dir, events, now: Date.now(), tasks: [{ id: 'x', plan: 'PLAN.md', stage: 'done' }],
    sessions: [{ id: 'L', agent: 'claude#L', file: lead, works: [] }, { id: 'L~s', agent: 'claude#L › s', parent: 'L', file: sub, works: [] }] });
  assert.equal(f.byTask.x.fresh, 110, "the lead's first answer and the subagent's answer, not the lead's answer after the tick");
  assert.equal(f.byAgent.L.fresh, 1100);
  assert.deepEqual(Object.keys(f.byAgent['L~s'].models), ['claude-sonnet-5-5']);
  assert.equal(f.tokensPerFinishedTask, 110);
  assert.equal(f.leadTimeMedian, 10 * 60e3 - 30e3);
});

const line = (type, at, extra) => JSON.stringify({ type, timestamp: new Date(at).toISOString(), ...extra }) + '\n';
const prompt = (at, text) => line('user', at, { message: { role: 'user', content: text } });
const tool = (at, id, name, input, stop = 'tool_use') => line('assistant', at, { message: { id: 'm' + id, model: 'claude-opus-5-5', stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', id, name, input }] } });
const result = (at, id, error) => line('user', at, { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: !!error }] } });
const said = (at, id) => line('assistant', at, { message: { id, model: 'claude-opus-5-5', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'done' }] } });

test('lines written come from the edits that did not fail; busy runs from a prompt to the end of the turn, waiting from there to the next prompt', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agentviz-kpi-')), 't.jsonl');
  const t = Date.now() - 3 * 3600e3, min = 60e3;
  fs.writeFileSync(f,
    prompt(t, 'build it') +
    tool(t + min, 'e1', 'Edit', { file_path: 'a.js', old_string: 'x', new_string: 'x\ny\nz' }) + result(t + min + 1, 'e1') +
    tool(t + 2 * min, 'e2', 'Write', { file_path: 'b.js', content: 'one\ntwo\n' }) + result(t + 2 * min + 1, 'e2') +
    tool(t + 3 * min, 'e3', 'Edit', { file_path: 'a.js', old_string: 'nope', new_string: '1\n2\n3\n4' }) + result(t + 3 * min + 1, 'e3', true) +
    said(t + 10 * min, 's1') +
    prompt(t + 40 * min, 'and now?') + said(t + 45 * min, 's2'));
  const edits = kpi.editsOf(f);
  assert.deepEqual(edits.map(e => [e.added, e.removed]), [[3, 1], [2, 0]], 'the failed edit wrote nothing');
  const w = kpi.workOf(f, t + 50 * min, true);
  assert.deepEqual(w.busy, [[t, t + 10 * min], [t + 40 * min, t + 45 * min]]);
  assert.deepEqual(w.waits, [[t + 10 * min, t + 40 * min], [t + 45 * min, t + 50 * min]], 'an open session goes on waiting');
  assert.deepEqual(kpi.workOf(f, t + 50 * min, false).waits.length, 1, 'a closed session does not wait');
  const fig = kpi.figures({ root: path.dirname(f), events: [], tasks: [], now: t + 50 * min, sessions: [{ id: 'L', agent: 'claude#L', file: f, state: 'active', works: [] }] });
  assert.equal(fig.byAgent.L.added, 5);
  assert.equal(fig.byAgent.L.busy, 15 * min);
  assert.equal(fig.byAgent.L.wait, 35 * min);
  assert.equal(fig.hours.length, 24);
  assert.equal(fig.days[fig.days.length - 1].agents, 1, 'one agent worked today');
  assert.ok(fig.hours.reduce((n, h) => n + h.agents, 0) >= 1, 'the hours it was active count it');
});

test("today's lines per file, repository-relative, for the files drawn around an agent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentviz-kpi-')), f = path.join(dir, 't.jsonl');
  const t = Date.now() - 2 * 60e3;
  fs.writeFileSync(f,
    prompt(t, 'build it') +
    tool(t + 1, 'e1', 'Write', { file_path: path.join(dir, 'src', 'a.js'), content: 'a\nb\nc\n' }) + result(t + 2, 'e1') +
    tool(t + 3, 'e2', 'Edit', { file_path: path.join(dir, 'src', 'a.js'), old_string: 'a', new_string: 'a\nx' }) + result(t + 4, 'e2') +
    tool(t + 5, 'e3', 'Write', { file_path: path.join(os.tmpdir(), 'elsewhere.js'), content: 'z\n' }) + result(t + 6, 'e3'));
  const fig = kpi.figures({ root: dir, events: [], tasks: [], now: t + 60e3, sessions: [{ id: 'L', agent: 'claude#L', file: f, state: 'active', works: [] }] });
  assert.deepEqual(Object.keys(fig.byAgent.L.files), ['src/a.js'], 'a file outside the repository is left out');
  assert.equal(fig.byAgent.L.files['src/a.js'].added, 5);
  assert.equal(fig.byAgent.L.files['src/a.js'].removed, 1);
});
