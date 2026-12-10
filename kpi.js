'use strict';
/** The statistics outlive the transcripts: per day and field the highest value ever seen is kept in the state directory. */
const LEDGER_FIELDS = ['written', 'erased', 'busy', 'wait', 'agents', 'tokens', 'output', 'cacheRead', 'answers', 'cost', 'done', 'commits', 'added', 'removed'];
function remember(stateDir, rows, now) {
  const file = stateDir && path.join(stateDir, 'stats.json');
  let kept = {};
  if (file) { try { kept = JSON.parse(fs.readFileSync(file, 'utf8')).days || {}; } catch {} }
  const merged = {};
  let changed = false;
  for (const row of rows) {
    const old = kept[row.day] || {}, m = { day: row.day };
    for (const f of LEDGER_FIELDS) { m[f] = Math.max(row[f] || 0, old[f] || 0); if (m[f] !== (old[f] || 0)) changed = true; }
    merged[row.day] = m;
  }
  for (const d of Object.keys(kept)) if (!merged[d]) merged[d] = { day: d, ...Object.fromEntries(LEDGER_FIELDS.map(f => [f, kept[d][f] || 0])) };
  if (file && changed) {
    try { fs.mkdirSync(stateDir, { recursive: true }); const tmp = file + '.' + process.pid + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ version: 1, days: merged })); fs.renameSync(tmp, file); } catch {}
  }
  return Object.keys(merged).sort().map(d => merged[d]);
}

/** Totals over the whole history: since the first active day. */
function projectOf(ledger) {
  const active = ledger.filter(d => LEDGER_FIELDS.some(f => d[f]));
  const totals = Object.fromEntries(LEDGER_FIELDS.map(f => [f, active.reduce((s, d) => s + d[f], 0)]));
  totals.activeDays = active.length;
  return { since: active[0]?.day || null, days: active, totals };
}

/**
 * The figures behind the board, from what already exists: Claude Code transcripts (token usage of every answer, with
 * its model and time), the hook events (claims, ticks, fall-backs) and git (commits and lines per day).
 *
 *   tokens     per agent, task, plan, model and day, and the share read from the cache
 *   cost       an estimate at Claude API list prices, priced per answer by the model that wrote it, so an agent on
 *              Haiku costs less than one on Opus. On a subscription or a provider's own rates it is what the work would
 *              cost on the API, not a bill. AGENTVIZ_PRICES (a JSON file) replaces or adds prices.
 *   output     tasks finished per day, time from claim to tick, rework (ticks that fell back), commits and lines
 *   attention  agents waiting for their person (longest first) and agents gone quiet while holding a task
 *   timeline   when each agent worked today, and what was claimed, finished or released when
 *
 * Transcripts are read incrementally: each file remembers how far it was read, so a refresh parses only new lines.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// $ per million tokens at Claude API list prices (as of 2026-11-03); cache writes cost 1.25x input (5 min) or 2x
// (1 h), cache reads as listed or 0.1x input. AGENTVIZ_PRICES: { "<model id>": { "in": 4, "out": 20, "read": 0.2 } }
const PRICES = {
  'claude-fable-5-2': { in: 8, out: 40, read: 0.2 }, 'claude-mythos-5-2': { in: 8, out: 40, read: 0.2 },
  'claude-fable-5-1': { in: 10, out: 50 }, 'claude-mythos-5-1': { in: 10, out: 50 }, 'claude-fable-5': { in: 10, out: 50 },
  'claude-opus-5-5': { in: 4, out: 20, read: 0.2 }, 'claude-opus-5': { in: 5, out: 25 },
  'claude-opus-4-8': { in: 5, out: 25 }, 'claude-opus-4-7': { in: 5, out: 25 }, 'claude-opus-4-6': { in: 5, out: 25 },
  'claude-sonnet-5-5': { in: 2, out: 10, read: 0.1 }, 'claude-sonnet-5': { in: 2, out: 10 }, 'claude-sonnet-4-6': { in: 3, out: 15 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5 }, 'claude-haiku-4-5': { in: 1, out: 5 },
};
try { if (process.env.AGENTVIZ_PRICES) Object.assign(PRICES, JSON.parse(fs.readFileSync(process.env.AGENTVIZ_PRICES, 'utf8'))); } catch { /* keep the list */ }
/** The price of a model id as transcripts write it (a date suffix or a [1m] context mark is ignored), or null. */
const priceOf = model => { const m = String(model || '').replace(/\[.*$/, '').replace(/-\d{8}$/, ''); return PRICES[m] || Object.entries(PRICES).sort((a, b) => b[0].length - a[0].length).find(([k]) => m.startsWith(k))?.[1] || null; };
/** Estimated $ of one answer at list prices, or null when its model has no price. */
function costOf(model, u) {
  const p = priceOf(model);
  if (!p) return null;
  const w1 = u.cache_creation?.ephemeral_1h_input_tokens || 0;
  const w5 = u.cache_creation ? u.cache_creation.ephemeral_5m_input_tokens || 0 : u.cache_creation_input_tokens || 0;
  return ((u.input_tokens || 0) * p.in + (u.output_tokens || 0) * p.out + w5 * p.in * 1.25 + w1 * p.in * 2 + (u.cache_read_input_tokens || 0) * (p.read ?? p.in * 0.1)) / 1e6;
}

const WAIT_MAX = 2 * 3600e3;   // a longer pause is time away, not an agent waiting
const readers = new Map();   // transcript -> what was read so far (see read())
const linesIn = s => typeof s === 'string' && s.length ? s.split('\n').length - (s.endsWith('\n') ? 1 : 0) : 0;
/** Lines one file-changing tool call adds and removes, as a diff would count them; null for other tools. */
function editOf(b) {
  const i = b.input || {};
  if (b.name === 'Edit') return { added: linesIn(i.new_string), removed: linesIn(i.old_string), file: i.file_path || null };
  if (b.name === 'MultiEdit') return { added: (i.edits || []).reduce((n, e) => n + linesIn(e.new_string), 0), removed: (i.edits || []).reduce((n, e) => n + linesIn(e.old_string), 0), file: i.file_path || null };
  if (b.name === 'Write') return { added: linesIn(i.content), removed: 0, file: i.file_path || null };
  if (b.name === 'NotebookEdit') return { added: linesIn(i.new_source), removed: 0, file: i.notebook_path || null };
  return null;
}
const isPrompt = e => {
  if (e.type !== 'user' || e.isMeta || e.isCompactSummary || e.toolUseResult) return false;
  const c = e.message?.content;
  if (typeof c === 'string') return !c.startsWith('<local-command');
  return Array.isArray(c) && c.length > 0 && !c.some(b => b.type === 'tool_result');
};
/**
 * Everything a transcript tells, read incrementally (each file remembers how far it was read):
 *   answers  one per assistant message, with its usage (streamed answers write several lines with one message id)
 *   edits    one per file-changing tool call that did not fail: { at, added, removed, file }
 *   turns    [from, to]: from a prompt of its person to the end of the agent's turn (busy)
 *   waits    [from, to]: from the end of a turn to the next prompt (the agent waited for its person)
 *   open     the turn going on: { from, last } (last = the latest line of work), or null
 *   lastEnd  when the last turn ended, while no prompt followed yet
 */
function read(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  let r = readers.get(file);
  if (!r || st.size < r.offset) { r = { offset: 0, rest: '', answers: new Map(), edits: new Map(), turns: [], waits: [], open: null, lastEnd: null }; readers.set(file, r); }
  if (st.size <= r.offset) return r;
  const fd = fs.openSync(file, 'r');
  try {
    let pos = r.offset;
    const buf = Buffer.alloc(1 << 20);
    while (pos < st.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - pos), pos);
      if (!n) break;
      pos += n;
      const lines = (r.rest + buf.toString('utf8', 0, n)).split('\n');
      r.rest = lines.pop();
      for (const l of lines) {
        if (!l.includes('"type":"assistant"') && !l.includes('"type":"user"')) continue;
        let e; try { e = JSON.parse(l); } catch { continue; }
        const at = Date.parse(e.timestamp) || null;
        if (!at || (e.type !== 'assistant' && e.type !== 'user')) continue;
        if (isPrompt(e)) {
          // a prompt (or an interrupt) ends the turn going on and the wait before it, and starts a turn
          if (r.open) r.turns.push([r.open.from, r.open.last]);
          if (r.lastEnd && at - r.lastEnd <= WAIT_MAX) r.waits.push([r.lastEnd, at]);
          const text = typeof e.message.content === 'string' ? e.message.content : e.message.content.map(b => b.text || '').join('');
          if (/^\[Request interrupted/.test(text)) { r.open = null; r.lastEnd = at; continue; }
          r.open = { from: at, last: at }; r.lastEnd = null;
          continue;
        }
        if (!r.open) { r.open = { from: at, last: at }; r.lastEnd = null; }
        r.open.last = at;
        const m = e.message;
        if (e.type === 'user') {
          // a failed edit wrote nothing
          for (const b of Array.isArray(m?.content) ? m.content : []) if (b.type === 'tool_result' && b.is_error) r.edits.delete(b.tool_use_id);
          continue;
        }
        if (m?.usage) r.answers.set(m.id || e.uuid, { at, model: m.model || null, input: m.usage.input_tokens || 0, output: m.usage.output_tokens || 0, cacheRead: m.usage.cache_read_input_tokens || 0, cacheWrite: m.usage.cache_creation_input_tokens || 0, cost: costOf(m.model, m.usage) });
        for (const b of Array.isArray(m?.content) ? m.content : []) if (b.type === 'tool_use') { const ed = editOf(b); if (ed) r.edits.set(b.id, { at, ...ed }); }
        if (m?.stop_reason === 'end_turn') { r.turns.push([r.open.from, at]); r.open = null; r.lastEnd = at; }
      }
    }
    r.offset = pos;
  } finally { fs.closeSync(fd); }
  return r;
}
/** The answers of a transcript: [{ at, model, input, output, cacheRead, cacheWrite, cost }]. */
const answersOf = file => [...(read(file)?.answers.values() || [])];
/** The file changes of a transcript: [{ at, added, removed, file }]. */
const editsOf = file => [...(read(file)?.edits.values() || [])];
/**
 * When the agent of a transcript was busy and when it waited for its person, up to now: { busy: [[from, to]], waits }.
 * A turn without a line for 15 minutes ended with its last line (the agent was stopped); a wait longer than
 * WAIT_MAX is time away, not waiting; `live` says whether the session is still open (only then does a wait go on).
 */
function workOf(file, now, live) {
  const r = read(file); if (!r) return { busy: [], waits: [] };
  const busy = [...r.turns], waits = [...r.waits];
  if (r.open) busy.push([r.open.from, now - r.open.last > 15 * 60e3 ? r.open.last : now]);
  if (live && r.lastEnd && now - r.lastEnd <= WAIT_MAX) waits.push([r.lastEnd, now]);
  return { busy, waits };
}

const day = ms => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
// fresh tokens: what the model newly read or wrote (input, cache writes, output); cache reads are counted apart
const add = (o, a) => { o.input += a.input; o.output += a.output; o.cacheRead += a.cacheRead; o.cacheWrite += a.cacheWrite; o.fresh += a.input + a.cacheWrite + a.output; o.cost += a.cost || 0; if (a.cost == null) o.unpriced++; o.answers++; return o; };
const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, fresh: 0, cost: 0, unpriced: 0, answers: 0 });

/**
 * Which tasks a session held when: from the status events, [{ task, from, to }] (to = null while still held). A
 * subagent works on its parent's claims when it holds none itself; `works` (from its brief) narrows that.
 */
function holdings(events, now) {
  const open = {}, out = [];
  for (const e of events) {
    if (e.type !== 'status' || !e.task) continue;
    const key = `${e.session}|${e.task}`;
    if (e.status === 'active') { if (!open[key]) open[key] = { session: e.session, task: e.task, from: e.at, to: null }; }
    else if (open[key]) { open[key].to = e.at; out.push(open[key]); delete open[key]; }
    else for (const k of Object.keys(open)) if (k.endsWith(`|${e.task}`)) { open[k].to = e.at; out.push(open[k]); delete open[k]; }
  }
  return [...out, ...Object.values(open).map(h => ({ ...h, to: null }))].map(h => ({ ...h, to: h.to ?? now }));
}

/** Spans of work: answers closer than `gap` apart join into one span [from, to]. */
function spansOf(ats, gap = 3 * 60e3) {
  const out = [];
  for (const at of [...ats].sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && at - last[1] <= gap) last[1] = at; else out.push([at, at]);
  }
  return out;
}

/** Commits and lines changed per day over the last `days` days (one git call). */
function gitDays(root, days, now, range = null, out = {}) {
  const since = new Date(now - days * 86400e3).toISOString();
  // --shortstat: one line per commit, not one per file (a large repository's --numstat over a year is huge and slow)
  const r = spawnSync('git', ['log', ...(range ? [range] : []), `--since=${since}`, '--no-merges', '--format=%x1e%ct', '--shortstat'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (r.status !== 0) return out;
  for (const chunk of r.stdout.split('\x1e').slice(1)) {
    const [head, ...rows] = chunk.trim().split('\n');
    const d = day(Number(head) * 1000);
    const o = out[d] = out[d] || { commits: 0, added: 0, removed: 0 };
    o.commits++;
    for (const row of rows) { const a = row.match(/(\d+) insertion/), b = row.match(/(\d+) deletion/); if (a) o.added += Number(a[1]); if (b) o.removed += Number(b[1]); }
  }
  return out;
}

/**
 * gitDays, kept current cheaply: the full read (slow in a long history) once a day or after a rebase or reset; new commits
 * on top of the last read HEAD are added with a read of just those commits. A repository without commits reads nothing.
 */
function gitFigures(root, days, now, prev) {
  const run = a => spawnSync('git', a, { cwd: root, encoding: 'utf8', windowsHide: true });
  const r = run(['rev-parse', 'HEAD']);
  const head = r.status === 0 ? r.stdout.trim() : null;
  const today = day(now);
  if (prev && prev.day === today && prev.head === head) return prev;
  if (prev && prev.day === today && prev.head && head && run(['merge-base', '--is-ancestor', prev.head, head]).status === 0) {
    return { at: now, day: today, head, days: gitDays(root, days, now, `${prev.head}..${head}`, prev.days) };
  }
  return { at: now, day: today, head, days: head ? gitDays(root, days, now) : {} };
}

const RECENT_STEP = 10 * 60e3, RECENT_BINS = 24;   // the last four hours in ten-minute bins
/** Spans cut to [from, to]; empty ones dropped. */
const clip = (spans, from, to) => spans.map(([a, b]) => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b > a);
/** Adds the milliseconds of a span to the days it touches. */
function perDay(a, b, into) {
  while (a < b) {
    const next = new Date(a); next.setHours(24, 0, 0, 0);
    const end = Math.min(b, +next); into[day(a)] = (into[day(a)] || 0) + end - a; a = end;
  }
}

const median = xs => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/**
 * All figures for the board. `sessions` are the board's sessions (with transcript files resolved by the caller as
 * `file`), `events` the hook events, `tasks` the board's tasks.
 */
function figures({ root, sessions, events, tasks, now = Date.now(), days = 400, stateDir = null, cache = {} }) {
  const today = day(now);
  const since = now - days * 86400e3;
  const held = holdings(events, now);
  const taskPlan = Object.fromEntries(tasks.map(t => [t.id, t.plan || 'PLAN.md']));
  const byAgent = {}, byTask = {}, byPlan = {}, byModel = {}, byDay = {}, total = zero(), todayT = zero();
  const timeline = [];
  const lineDays = {}, busyDays = {}, waitDays = {};
  const t0 = now - RECENT_BINS * RECENT_STEP;
  const recent = Array.from({ length: RECENT_BINS }, (_, i) => ({ at: t0 + i * RECENT_STEP, added: 0, removed: 0, busy: 0, waiting: 0 }));
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
  // today by the hour: agents active in it, and the tokens read (new input and cache writes) and written
  const hours = Array.from({ length: 24 }, (_, i) => ({ at: +dayStart + i * 3600e3, agents: 0, input: 0, output: 0 }));
  for (const s of sessions) {
    if (!s.file) continue;
    const answers = answersOf(s.file).filter(a => a.at && a.at >= since);
    const edits = editsOf(s.file).filter(e => e.at >= since);
    // only a session with a person waits for one; a subagent's end of turn is its end
    const work = workOf(s.file, now, !s.parent && (s.state === 'active' || s.state === 'open'));
    const busy = clip(work.busy, since, now), waits = s.parent ? [] : clip(work.waits, since, now);
    if (!answers.length && !edits.length && !busy.length) continue;
    const mine = held.filter(h => h.session === s.id);
    // a subagent without claims of its own works on what its brief names, else on its parent's claims
    const fromParent = s.parent ? held.filter(h => h.session === s.parent && (!s.works?.length || s.works.includes(h.task))) : [];
    const hold = mine.length ? mine : fromParent;
    const a0 = byAgent[s.id] = { agent: s.agent, name: s.name, parent: s.parent || null, subagentType: s.subagentType || null, description: s.description || null, ...zero(), days: {}, costDays: {}, models: {}, added: 0, removed: 0, lineDays: {}, busy: 0, wait: 0, busyDays: {}, waitDays: {} };
    // output: lines the agent wrote, for itself, the day, the tasks it held and their plans
    // today's lines per file (repository-relative), for the files drawn around the agent on the Live page
    const files = {};
    for (const e of edits) {
      const d = day(e.at);
      if (d === today && e.file) {
        const rel = path.relative(root, String(e.file)).split(path.sep).join('/');
        if (rel && !rel.startsWith('..')) { const f = files[rel] = files[rel] || { added: 0, removed: 0, at: 0 }; f.added += e.added; f.removed += e.removed; f.at = Math.max(f.at, e.at); }
      }
      a0.added += e.added; a0.removed += e.removed; a0.lineDays[d] = (a0.lineDays[d] || 0) + e.added;
      const ld = lineDays[d] = lineDays[d] || { added: 0, removed: 0 }; ld.added += e.added; ld.removed += e.removed;
      const on = hold.filter(h => e.at >= h.from && e.at <= h.to).map(h => h.task);
      for (const id of on) {
        const t = byTask[id] = byTask[id] || zero(); t.added = (t.added || 0) + e.added / on.length; t.removed = (t.removed || 0) + e.removed / on.length;
        const p = byPlan[taskPlan[id] || 'PLAN.md'] = byPlan[taskPlan[id] || 'PLAN.md'] || zero();
        p.lineDays = p.lineDays || {}; p.lineDays[d] = (p.lineDays[d] || 0) + e.added / on.length;
      }
      if (e.at >= t0) { const b = recent[Math.min(RECENT_BINS - 1, Math.floor((e.at - t0) / RECENT_STEP))]; b.added += e.added; b.removed += e.removed; }
    }
    a0.files = Object.fromEntries(Object.entries(files).sort((x, y) => y[1].at - x[1].at).slice(0, 40));
    // time: busy and waiting per day, the last hours in bins, today's lanes
    for (const [a, b] of busy) { a0.busy += b - a; perDay(a, b, a0.busyDays); perDay(a, b, busyDays); }
    for (const [a, b] of waits) { a0.wait += b - a; perDay(a, b, a0.waitDays); perDay(a, b, waitDays); }
    for (const bin of recent) { const end = bin.at + RECENT_STEP; if (busy.some(([a, b]) => a < end && b > bin.at)) bin.busy++; else if (waits.some(([a, b]) => a < end && b > bin.at)) bin.waiting++; }
    for (const h of hours) { const end = h.at + 3600e3; if (h.at <= now && (busy.some(([a, b]) => a < end && b > h.at) || answers.some(a => a.at >= h.at && a.at < end))) h.agents++; }
    for (const a of answers) if (a.at >= +dayStart) { const h = hours[Math.min(23, Math.floor((a.at - +dayStart) / 3600e3))]; h.input += a.input + a.cacheWrite; h.output += a.output; }
    const todayBusy = clip(busy, +dayStart, now), todayWaits = clip(waits, +dayStart, now);
    if (todayBusy.length || todayWaits.length) timeline.push({ session: s.id, agent: s.agent, name: s.name, parent: s.parent || null, subagentType: s.subagentType || null, description: s.description || null, spans: todayBusy, waits: todayWaits });
    for (const a of answers) {
      add(a0, a); add(total, a);
      const d = day(a.at); add(byDay[d] = byDay[d] || zero(), a);
      // fresh tokens per day, so the dashboard can show any period
      a0.days[d] = (a0.days[d] || 0) + a.input + a.cacheWrite + a.output;
      a0.costDays[d] = (a0.costDays[d] || 0) + (a.cost || 0);
      a0.models[a.model || 'unknown'] = (a0.models[a.model || 'unknown'] || 0) + 1;
      if (d === today) add(todayT, a);
      const mo = byModel[a.model || 'unknown'] = byModel[a.model || 'unknown'] || zero(); add(mo, a);
      mo.days = mo.days || {}; mo.days[d] = (mo.days[d] || 0) + a.input + a.cacheWrite + a.output;
      mo.costDays = mo.costDays || {}; mo.costDays[d] = (mo.costDays[d] || 0) + (a.cost || 0); mo.priced = !!priceOf(a.model);
      const on = hold.filter(h => a.at >= h.from && a.at <= h.to).map(h => h.task);
      const share = on.length ? 1 / on.length : 0;
      for (const id of on) {
        const t = byTask[id] = byTask[id] || zero();
        const part = { input: a.input * share, output: a.output * share, cacheRead: a.cacheRead * share, cacheWrite: a.cacheWrite * share, cost: a.cost == null ? null : a.cost * share };
        add(t, part); t.answers += share - 1;
        const p = byPlan[taskPlan[id] || 'PLAN.md'] = byPlan[taskPlan[id] || 'PLAN.md'] || zero();
        add(p, part); p.answers += share - 1;
        p.days = p.days || {}; p.days[d] = (p.days[d] || 0) + part.input + part.cacheWrite + part.output;
        p.costDays = p.costDays || {}; p.costDays[d] = (p.costDays[d] || 0) + (part.cost || 0);
      }
    }
  }
  const hit = t => { const all = t.input + t.cacheRead + t.cacheWrite; return all ? t.cacheRead / all : null; };

  // output: finished per day, claim-to-tick time, rework
  const done = {}, claimedAt = {}, lead = [], rework = [], log = [];
  for (const e of events) {
    if (e.type !== 'status' || !e.task || e.at < since) continue;
    if (e.status === 'active' && !(e.task in claimedAt)) claimedAt[e.task] = e.at;
    if (e.status === 'done') { const d = day(e.at); done[d] = (done[d] || 0) + 1; if (claimedAt[e.task]) lead.push(e.at - claimedAt[e.task]); }
    if (e.status === 'blocked' && e.prev === 'done') rework.push({ task: e.task, at: e.at });
    if (day(e.at) === today) log.push({ at: e.at, task: e.task, status: e.status, prev: e.prev || null, by: e.agent, human: !!e.human, reason: e.reason || null });
  }
  // the board's own ticks count too when no hook saw them (a tick made by hand, committed)
  for (const t of tasks) if (t.tick && t.tick.at >= since && !events.some(e => e.type === 'status' && e.task === t.id && e.status === 'done')) { const d = day(t.tick.at); done[d] = (done[d] || 0) + 1; }
  cache.git = gitFigures(root, days, now, cache.git);
  const dayList = Array.from({ length: days }, (_, i) => day(now - (days - 1 - i) * 86400e3));
  // agents that worked (or answered) on a day
  const agentsOn = d => Object.values(byAgent).filter(a => (a.busyDays?.[d] || 0) > 0 || (a.days?.[d] || 0) > 0).length;
  // tokens per finished task: the fresh tokens of the tasks that got finished, over how many
  const finishedTasks = tasks.filter(t => t.stage === 'done' && byTask[t.id]);
  const perTask = finishedTasks.length ? finishedTasks.reduce((s, t) => s + byTask[t.id].fresh, 0) / finishedTasks.length : null;
  const costPerTask = finishedTasks.length ? finishedTasks.reduce((s, t) => s + byTask[t.id].cost, 0) / finishedTasks.length : null;
  const written = tasks.filter(t => t.stage === 'done' && byTask[t.id]?.added);
  const linesPerTask = written.length ? written.reduce((s, t) => s + byTask[t.id].added, 0) / written.length : null;

  const ledger = remember(stateDir, dayList.map(d => ({ day: d, written: Math.round(lineDays[d]?.added || 0), erased: Math.round(lineDays[d]?.removed || 0), busy: busyDays[d] || 0, wait: waitDays[d] || 0, agents: agentsOn(d), tokens: byDay[d]?.fresh || 0, output: byDay[d]?.output || 0, cacheRead: byDay[d]?.cacheRead || 0, answers: byDay[d]?.answers || 0, cost: byDay[d]?.cost || 0, done: done[d] || 0, commits: cache.git.days[d]?.commits || 0, added: cache.git.days[d]?.added || 0, removed: cache.git.days[d]?.removed || 0 })), now);

  return {
    // written/erased: lines the agents wrote and removed; added/removed/commits: what git holds
    days: ledger.slice(-60),
    project: projectOf(ledger),
    total: { ...total, hit: hit(total) }, today: { ...todayT, hit: hit(todayT) },
    byAgent, byTask, byPlan, byModel,
    tokensPerFinishedTask: perTask, costPerFinishedTask: costPerTask, linesPerFinishedTask: linesPerTask, pricesAsOf: '2026-11-03', leadTimeMedian: median(lead), leadTimes: lead, rework,
    recent: { step: RECENT_STEP, bins: recent }, hours, timeline, log: log.sort((a, b) => a.at - b.at),
  };
}

/** Agents that need their person: waiting (longest first), and agents quiet for 10 minutes while holding a task. */
function attention(sessions, now = Date.now()) {
  const who = s => ({ session: s.parent || s.id, agent: s.agent, name: s.name || null, parent: s.parent || null, subagentType: s.subagentType || null, description: s.description || null });
  const live = sessions.filter(s => s.state === 'active' || s.state === 'open');
  const busyKids = s => live.some(k => k.parent === s.id && k.activity && k.activity.kind !== 'waiting');
  const waiting = live.filter(s => s.activity?.kind === 'waiting' && !busyKids(s))
    .map(s => ({ ...who(s), since: s.activity.at || s.lastAt, text: s.activity.text }))
    .sort((a, b) => a.since - b.since);
  const quiet = live.filter(s => s.claims.length && s.activity && s.activity.kind !== 'waiting' && s.activity.at && now - s.activity.at > 10 * 60e3)
    .map(s => ({ ...who(s), since: s.activity.at, text: s.activity.text, tasks: s.claims }));
  return { waiting, quiet };
}

module.exports = { figures, attention, answersOf, editsOf, workOf, holdings, spansOf, day, costOf, priceOf, PRICES };
