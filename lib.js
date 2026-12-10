'use strict';
/**
 * agentviz: shared state for coding agents working on one repository in parallel (PLAN.md convention).
 *
 * Agents keep editing PLAN.md as the convention says ([~] + by:, [x], [!]). The Claude Code hooks (agentviz/hook.js)
 * turn every status change and every file an agent writes into an event in a file of its own:
 *
 *   <git common dir>/agentviz/sessions/<session>.jsonl   one file per agent session, append-only
 *   <git common dir>/agentviz/locks/<name>.json          shared resources (deployments)
 *
 * The git common dir is the same for the main checkout and every `git worktree` of the clone, so parallel sessions in
 * different worktrees see each other; nothing here is committed. Because each session only appends to its own file,
 * no session can overwrite another's state. `reduce()` folds all events into one view: a task's status is the latest
 * status event, and a claim ([~]) is a lease — it holds while its session shows activity and ends with the session.
 * `applyStatuses()` writes that view back into PLAN.md, changing only checkbox characters and `by:` lines.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const LEASE_MS = Number(process.env.AGENTVIZ_LEASE_MINUTES || 30) * 60e3;
/** How long a just-written plan file is left alone by the sync, so its writer's hook can record the change first. */
const SYNC_GRACE_MS = Number(process.env.AGENTVIZ_SYNC_GRACE_SECONDS || 20) * 1000;
const SESSION_FILES_MAX_AGE_MS = 7 * 24 * 3600e3;
const STATUS_CHAR = { pending: ' ', done: 'x', active: '~', blocked: '!' };
const CHAR_STATUS = { ' ': 'pending', x: 'done', X: 'done', '~': 'active', I: 'active', i: 'active', '!': 'blocked' };

// ---------- repository and state directory ----------

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * { root, stateDir, worktree } for a working directory inside the repository, or null outside git. A linked worktree
 * (`git worktree add`) shares the state directory of the main checkout; `worktree` is its folder name, null in the main
 * checkout.
 */
function locate(cwd) {
  const root = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!root) return null;
  const common = path.resolve(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']) || path.join(root, '.git'));
  const main = path.basename(common) === '.git' ? path.dirname(common) : null;
  const here = path.resolve(root);
  const worktree = main && path.relative(main, here) !== '' ? path.basename(here) : null;
  return { root: here, stateDir: path.join(common, 'agentviz'), worktree };
}

const agentLabel = (sessionId, agent = 'claude') => `${agent}#${String(sessionId || 'manual').replace(/[^a-z0-9]/gi, '').slice(0, 4) || 'anon'}`;

/**
 * Subagents. Claude Code runs a subagent inside its parent's session: its hook events carry the parent's session_id
 * plus an agent_id. An agent is therefore keyed by session and subagent, `<session>~<sub>`, and labelled
 * `claude#166b › a623`. `sub` is the subagent id, or `wt-<folder>` for a session working in a linked worktree without a
 * subagent id. Parent and child count as one family: they never block each other; siblings do.
 */
const subKey = (sessionId, sub) => `${sessionId}~${String(sub)}`;
const subShort = sub => { const s = String(sub); return s.startsWith('wt-') ? s.slice(0, 16) : s.replace(/^agent-/, '').replace(/[^a-z0-9]/gi, '').slice(0, 4) || 'sub'; };
const subLabel = (sessionId, sub, agent = 'claude') => `${agentLabel(sessionId, agent)} › ${subShort(sub)}`;
const rootOf = key => String(key).split('~')[0];
const related = (a, b) => a === b || rootOf(a) === b || rootOf(b) === a;
/** The agent a by: line names, normalized (`claude#e580 › a980`, `claude#e580 > a980` and extra words after it are one agent). */
const byKey = text => (String(text || '').replace(/[›>]/g, '>').replace(/\s+/g, '').toLowerCase().match(/^[a-z0-9_.-]+#[a-z0-9]+(?:>[a-z0-9_-]+)?/) || [''])[0];
/** Whether a by: line names the agent with this label. */
const sameAgent = (by, label) => !!byKey(by) && byKey(by) === byKey(label);

// ---------- PLAN.md ----------

const NODE_RE = /^##\s+(.+?)\s*\{#([a-z0-9][a-z0-9-]*)\}\s*$/i;
const TASK_RE = /^(\s*[-*]\s+\[)( |x|X|~|I|i|!)(\]\s+(.+?)\s*\{#([a-z0-9][a-z0-9-]*)\}\s*)$/;
const FILES_RE = /^files:\s*\[([^\]]*)\]\s*$/i;
const SUB_RE = /^\s+(tech|by|from|horizon|check|meets):\s*(.*)$/i;

const COMP_RE = /^(tech|needs|links):\s*(.*)$/i;
const list = s => (s.match(/^\[([^\]]*)\]\s*$/) || [null, s])[1].split(',').map(x => x.trim()).filter(Boolean);

/**
 * Components (id, title, files, tech, needs, links), tasks (id, component, status, tech, by, line index), the
 * sub-plans listed under `## plans` ({ path, title }) and the lines under `## decisions` of one PLAN.md text.
 */
function parsePlan(text) {
  const lines = text.split('\n');
  const components = [];
  const tasks = [];
  const plans = [];
  const decisions = [];
  let comp = null;
  let task = null;
  let section = null;   // 'decisions' | 'plans' | null
  lines.forEach((raw, i) => {
    const line = raw.replace(/\r$/, '');
    let m;
    if ((m = line.match(/^##\s+(decisions|plans)\s*$/i))) { section = m[1].toLowerCase(); comp = null; task = null; return; }
    if ((m = line.match(NODE_RE))) { section = null; comp = { id: m[2], title: m[1], files: [], tech: '', needs: [], links: [] }; components.push(comp); task = null; return; }
    if (/^##\s/.test(line)) { section = null; task = null; return; }   // another heading ends decisions / plans, as before it keeps the component
    if (section === 'decisions') { if ((m = line.match(/^\s*[-*]\s+(.*)$/))) decisions.push(m[1]); return; }
    if (section === 'plans') {
      // - [Title](path/PLAN.md)   or   - path/PLAN.md   or   - path/ (a folder holding a PLAN.md)
      if ((m = line.match(/^\s*[-*]\s+\[([^\]]+)\]\(([^)\s]+)\)/))) plans.push({ title: m[1].trim(), path: m[2] });
      else if ((m = line.match(/^\s*[-*]\s+`?([^\s`]+)`?\s*$/))) plans.push({ title: null, path: m[1] });
      return;
    }
    if ((m = line.match(TASK_RE))) { task = { id: m[5], title: m[4], component: comp?.id || null, status: CHAR_STATUS[m[2]], line: i, tech: '', by: '', from: '', horizon: '', check: '', meets: [] }; tasks.push(task); return; }
    if ((m = line.match(FILES_RE))) { if (comp) comp.files = m[1].split(',').map(s => s.trim()).filter(Boolean); return; }
    if (comp && !task && (m = line.match(COMP_RE))) { const k = m[1].toLowerCase(); comp[k] = k === 'tech' ? m[2].trim() : list(m[2]); return; }
    if (task && (m = line.match(SUB_RE))) {
      const k = m[1].toLowerCase();
      // meets: [R1, R3] - the requirement ids of REQUIREMENTS.md this task delivers
      if (k === 'meets') task.meets = list(m[2].trim()).map(x => x.toUpperCase()).filter(x => /^[A-Z]{1,4}-?\d+$/.test(x)).map(x => x.replace('-', ''));
      else if (k in task) task[k] = m[2].trim();
      return;
    }
    if (line.trim() && !/^\s/.test(line)) task = null;
  });
  return { components, tasks, plans, decisions };
}

/**
 * The plan of a repository: PLAN.md at its root and every sub-plan it lists under `## plans`, recursively (four levels,
 * each file once). A sub-plan's paths are relative to its folder: its `files:` globs are prefixed with it (a glob that
 * starts with `/` stays relative to the repository root). Task and component ids are shared by all plans; an id used in
 * two plans is reported in `duplicates`.
 *
 *   { plans: [{ path, dir, title, parent, depth, missing }], components, tasks, decisions, duplicates }
 *
 * Every component and task carries `plan`: the repository-relative path of the PLAN.md it is written in.
 */
function loadPlans(root, { maxDepth = 4 } = {}) {
  const plans = [];
  const seen = new Set();
  const components = [], tasks = [], decisions = [];
  const visit = (rel, title, depth, parent) => {
    if (seen.has(rel.toLowerCase())) return;
    seen.add(rel.toLowerCase());
    const dir = path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel);
    let text;
    try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { if (parent) plans.push({ path: rel, dir, title: title || rel, parent, depth, missing: true }); return; }
    const p = parsePlan(text);
    const heading = (text.match(/^#\s+(.+?)\s*$/m) || [])[1] || null;
    plans.push({ path: rel, dir, title: title || heading || (dir || 'PLAN.md'), heading, parent, depth, missing: false });
    const at = g => g.startsWith('/') ? g.slice(1) : dir ? `${dir}/${g.replace(/^\.\//, '')}` : g;
    for (const c of p.components) components.push({ ...c, files: c.files.map(at), plan: rel });
    for (const t of p.tasks) tasks.push({ ...t, plan: rel });
    for (const d of p.decisions) decisions.push(parent ? `${dir}: ${d}` : d);
    if (depth >= maxDepth) return;
    for (const sub of p.plans) {
      let target = path.posix.normalize(path.posix.join(dir, sub.path.replace(/\\/g, '/').replace(/^\.\//, '')));
      if (target.startsWith('..') || path.posix.isAbsolute(target)) continue;   // outside the repository
      if (!/\.md$/i.test(target)) target = path.posix.join(target, 'PLAN.md');
      visit(target, sub.title, depth + 1, rel);
    }
  };
  visit('PLAN.md', null, 0, null);
  // a PLAN.md in a subfolder that no plan lists is a plan as well (under the root plan, when there is one)
  const top = plans.find(p => p.path === 'PLAN.md' && !p.missing) ? 'PLAN.md' : null;
  for (const rel of discoverPlans(root)) visit(rel, null, top ? 1 : 0, top);
  const count = {};
  for (const x of [...components.map(c => 'c:' + c.id), ...tasks.map(t => 't:' + t.id)]) count[x] = (count[x] || 0) + 1;
  const duplicates = Object.entries(count).filter(([, n]) => n > 1).map(([k]) => k.slice(2));
  return { plans, components, tasks, decisions, duplicates };
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'gen', 'out', 'target', 'vendor', 'coverage', 'mta_archives', 'resources', 'bin', 'obj']);
const discovered = new Map();   // root -> { at, list }: one walk per few seconds, the hook calls loadPlans several times
/** The PLAN.md files in subfolders of `root` (three levels, no dot-folders or build output). AGENTVIZ_DISCOVER_PLANS=off: none. */
function discoverPlans(root, now = Date.now()) {
  if ((process.env.AGENTVIZ_DISCOVER_PLANS || '').trim().toLowerCase() === 'off') return [];
  const hit = discovered.get(root);
  if (hit && now - hit.at < 5e3) return hit.list;
  const list = [];
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (depth > 0 && e.isFile() && e.name === 'PLAN.md') list.push(dir ? `${dir}/PLAN.md` : 'PLAN.md');
      else if (e.isDirectory() && depth < 3 && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) walk(dir ? `${dir}/${e.name}` : e.name, depth + 1);
    }
  };
  walk('', 0);
  list.sort();
  discovered.set(root, { at: now, list });
  return list;
}

/** Whether a repository-relative path is one of the plan's files (PLAN.md or a listed sub-plan). */
function isPlanFile(root, rel) {
  if (!rel) return false;
  if (rel === 'PLAN.md') return true;
  if (!/(^|\/)PLAN\.md$/i.test(rel)) return false;
  return loadPlans(root).plans.some(p => p.path.toLowerCase() === rel.toLowerCase());
}

function globToRe(g) {
  if (!/[*?]/.test(g)) return new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&') + '(/|$)');
  const esc = g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '.*');
  return new RegExp('^' + esc + '$');
}

/** Component ids whose `files:` globs cover a repository-relative path (forward slashes). */
function componentsOf(plan, rel) {
  return plan.components.filter(c => c.files.some(g => globToRe(g).test(rel))).map(c => c.id);
}

/** Repository-relative path with forward slashes, or null when the file lies outside the repository. */
function relPath(root, file) {
  if (!file) return null;
  const abs = path.resolve(root, String(file));
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

/**
 * Writes statuses into a PLAN.md text: `statuses` maps task id -> { status, by? }. Only the checkbox character and,
 * for an active claim, the task's `by:` line change; every other line stays as the owner wrote it.
 */
function applyStatuses(text, statuses) {
  const lines = text.split('\n');
  const plan = parsePlan(text);
  // bottom-up so inserted lines do not shift the indices still to be visited
  for (const t of [...plan.tasks].sort((a, b) => b.line - a.line)) {
    const want = statuses[t.id];
    if (!want) continue;
    const m = lines[t.line].match(TASK_RE);
    if (!m) continue;
    const ch = STATUS_CHAR[want.status];
    if (ch !== undefined && CHAR_STATUS[m[2]] !== want.status) lines[t.line] = m[1] + ch + m[3];
    if (want.status === 'active' && want.by) {
      // a CRLF file keeps its line ends; the sub-lines are matched without the \r, so an existing by: line is found
      const eol = lines[t.line].endsWith('\r') ? '\r' : '';
      const bare = l => l.replace(/\r$/, '');
      let j = t.line + 1;
      let byAt = -1;
      while (j < lines.length && SUB_RE.test(bare(lines[j]))) { if (/^\s+by:/i.test(lines[j])) byAt = j; j++; }
      const indent = (lines[t.line].match(/^\s*/)[0]) + '  ';
      if (byAt >= 0) { if (!sameAgent(bare(lines[byAt]).replace(/^\s+by:\s*/i, ''), want.by)) lines[byAt] = `${indent}by: ${want.by}${eol}`; }
      else lines.splice(j, 0, `${indent}by: ${want.by}${eol}`);
    }
  }
  return lines.join('\n');
}

// ---------- events ----------

function sessionFile(stateDir, session) { return path.join(stateDir, 'sessions', `${String(session).replace(/[^a-z0-9_-]/gi, '_')}.jsonl`); }

function append(stateDir, event) {
  const file = sessionFile(stateDir, event.session);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ at: Date.now(), ...event }) + '\n');
}

function readEvents(stateDir, now = Date.now()) {
  const dir = path.join(stateDir, 'sessions');
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => n.endsWith('.jsonl')); } catch { return []; }
  const out = [];
  for (const n of names) {
    const file = path.join(dir, n);
    try {
      if (now - fs.statSync(file).mtimeMs > SESSION_FILES_MAX_AGE_MS) continue;
      for (const l of fs.readFileSync(file, 'utf8').split('\n')) if (l.trim()) { try { out.push(JSON.parse(l)); } catch { /* torn line */ } }
    } catch { /* removed meanwhile */ }
  }
  return out.sort((a, b) => a.at - b.at);
}

/**
 * Folds the events into the current picture:
 *   sessions  id -> { agent, lastAt, ended, alive, files: Map(rel -> at), components: Set }
 *   statuses  task id -> { status, by, session, at }   (an expired or ended claim falls back to its `prev` status)
 *   claims    live claims: [{ task, by, session, at }]
 *   released  claims that ended without the task being finished: [{ task, by, session, reason }]
 */
function reduce(events, now = Date.now()) {
  const sessions = {};
  const last = {};
  for (const e of events) {
    const s = sessions[e.session] || (sessions[e.session] = { id: e.session, agent: e.agent, parent: String(e.session).includes('~') ? rootOf(e.session) : null, subagent: null, subagentType: null, worktree: null, lastAt: 0, ended: false, transcript: null, files: new Map(), components: new Set(), planned: new Set() });
    s.lastAt = Math.max(s.lastAt, e.at);
    if (e.agent) s.agent = e.agent;
    if (e.subagent) s.subagent = e.subagent;
    if (e.subagentType) s.subagentType = e.subagentType;
    if (e.worktree) s.worktree = e.worktree;
    if (e.transcript) s.transcript = e.transcript;
    if (e.type === 'end') s.ended = true;
    else if (e.type === 'start') s.ended = false;
    if (e.type === 'touch' && e.file) { s.files.set(e.file, e.at); for (const c of e.components || []) s.components.add(c); }
    if (e.type === 'status' && e.task) { last[e.task] = e; if (e.component) s.planned.add(e.component); }
  }
  // the owner's claims (session human:<name>, made on the board) hold until the owner or an agent releases them
  for (const s of Object.values(sessions)) s.alive = !s.ended && (now - s.lastAt < LEASE_MS || String(s.id).startsWith('human:'));
  // a session waiting on its subagents is still working, and its claims hold
  for (const s of Object.values(sessions)) if (s.alive && s.parent && sessions[s.parent] && !sessions[s.parent].ended) sessions[s.parent].alive = true;
  const statuses = {};
  const claims = [];
  const released = [];
  for (const [task, e] of Object.entries(last)) {
    if (e.status === 'active') {
      const s = sessions[e.session];
      if (s?.alive) { statuses[task] = { status: 'active', by: e.agent, session: e.session, at: e.at }; claims.push({ task, by: e.agent, session: e.session, at: e.at, component: e.component || null }); }
      else {
        statuses[task] = { status: e.prev && e.prev !== 'active' ? e.prev : 'pending', session: e.session, at: e.at };
        released.push({ task, by: e.agent, session: e.session, reason: s?.ended ? 'session ended' : `no activity for ${Math.round(LEASE_MS / 60e3)} minutes` });
      }
    } else statuses[task] = { status: e.status, by: e.agent, session: e.session, at: e.at };
  }
  return { sessions, statuses, claims, released };
}

// ---------- locks ----------

function lockFile(stateDir, name) { return path.join(stateDir, 'locks', `${name.replace(/[^a-z0-9_-]/gi, '_')}.json`); }

function readLock(stateDir, name) {
  try { return JSON.parse(fs.readFileSync(lockFile(stateDir, name), 'utf8')); } catch { return null; }
}

/** Takes a named lock for a session. Returns { ok, holder } — holder is the other live owner when ok is false. */
function acquireLock(stateDir, name, { session, agent, ttlMs = 45 * 60e3, note = '' }, now = Date.now()) {
  const file = lockFile(stateDir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const held = readLock(stateDir, name);
  if (held && !related(held.session, session) && held.expiresAt > now) return { ok: false, holder: held };
  const lock = { name, session, agent, at: now, expiresAt: now + ttlMs, note };
  // exclusive create when free; a stale or own lock is replaced
  try {
    if (!held) fs.writeFileSync(file, JSON.stringify(lock), { flag: 'wx' });
    else fs.writeFileSync(file, JSON.stringify(lock));
  } catch (e) {
    if (e.code === 'EEXIST') { const other = readLock(stateDir, name); if (other && !related(other.session, session)) return { ok: false, holder: other }; }
    else throw e;
  }
  return { ok: true, holder: lock };
}

function releaseLock(stateDir, name, session) {
  const held = readLock(stateDir, name);
  if (held && related(held.session, session)) { try { fs.unlinkSync(lockFile(stateDir, name)); } catch { /* gone */ } return true; }
  return false;
}

function locksOf(stateDir) {
  const dir = path.join(stateDir, 'locks');
  try { return fs.readdirSync(dir).filter(n => n.endsWith('.json')).map(n => { try { return JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { return null; } }).filter(Boolean); } catch { return []; }
}

// ---------- sync ----------

/** Brings PLAN.md and its sub-plans in `root` in line with the shared events. Returns true when a file changed. */
function syncPlan(root, stateDir, now = Date.now(), { own = () => false } = {}) {
  const { statuses } = reduce(readEvents(stateDir, now), now);
  if (!Object.keys(statuses).length) return false;
  let changed = false;
  for (const p of loadPlans(root).plans.filter(x => !x.missing)) {
    const file = path.join(root, p.path);
    let text, mtime;
    try { text = fs.readFileSync(file, 'utf8'); mtime = fs.statSync(file).mtimeMs; } catch { continue; }
    // a plan file written moments ago may hold a change its writer's hook has not recorded yet (a [~] or an [x]):
    // a shared status older than the file waits that long instead of overwriting it
    // (`own` names the tasks the caller itself just wrote and has handled: those are synced at once)
    let want = statuses;
    if (now - mtime < SYNC_GRACE_MS) {
      const tasks = new Map(parsePlan(text).tasks.map(t => [t.id, { ...t, plan: p.path }]));
      want = Object.fromEntries(Object.entries(statuses).filter(([id, v]) => !(v.at < mtime) || (tasks.has(id) && own(tasks.get(id)))));
    }
    const next = applyStatuses(text, want);
    if (next !== text) { fs.writeFileSync(file, next); changed = true; }
  }
  return changed;
}

module.exports = {
  LEASE_MS, SYNC_GRACE_MS, locate, agentLabel, subKey, subLabel, rootOf, related, byKey, sameAgent, parsePlan, loadPlans, isPlanFile, globToRe, componentsOf, relPath, applyStatuses,
  append, readEvents, reduce, acquireLock, releaseLock, readLock, locksOf, syncPlan,
};
