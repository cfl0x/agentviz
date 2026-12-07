'use strict';
/** The statistics outlive the transcripts: a ledger in the state folder keeps the highest value per day and field. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const kpi = require('../kpi');

const NOW = Date.parse('2026-12-07T12:00:00Z');
const run = (stateDir, sessions) => kpi.figures({ root: os.tmpdir(), sessions, events: [], tasks: [], now: NOW, stateDir, cache: { git: { at: NOW, days: {} } } });

test('days stay in the project totals after their transcripts are gone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentviz-ledger-'));
  const file = path.join(dir, 'x.jsonl');
  const at = NOW - 3 * 86400e3;
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { id: 'm1', model: 'claude-sonnet-5-5', usage: { input_tokens: 100, output_tokens: 50 } } }) + '\n');
  const sessions = [{ id: 's1', agent: 'claude', file }];
  const first = run(dir, sessions).project;
  assert.equal(first.totals.tokens, 150);
  fs.unlinkSync(file);                                // Claude Code cleaned up
  const later = run(dir, []).project;
  assert.equal(later.totals.tokens, 150);
  assert.equal(later.totals.output, 50);
  assert.ok(fs.existsSync(path.join(dir, 'stats.json')));
});

test('without a state folder the figures still work', () => {
  assert.equal(run(null, []).project.totals.activeDays, 0);
});
