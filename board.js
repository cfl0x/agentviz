#!/usr/bin/env node
'use strict';
/**
 * The plan board: one live view of PLAN.md and of the agents working on it (npm run plan:board).
 *
 * A view only. It reads what already exists and writes nothing:
 *   PLAN.md                       components, edges, tasks (agentviz/lib.js parser)
 *   REQUIREMENTS.md               the idea before the plan: which sections are written (agentviz/requirements.js)
 *   <git common dir>/agentviz/    the hook events (which session touched which file, holds which claim) and locks
 *   git                           uncommitted changes and the last commit per component
 *   agentviz/check.js         evidence behind every [x] (paths and line ranges; tests only with --tests)
 *
 * From those it derives what agenttrail could not: conflicts. Two live sessions in one file, two live sessions in one
 * component, a claim on a task whose component another session holds, files changed without a claimed task. File
 * activity comes from the hooks (attributed to a session) and from the working tree (uncommitted changes, attributed to
 * nobody); a file counts as changed only when its modification time moved, never because something read it.
 *
 *   node agentviz/board.js [--port 5340] [--open] [--tests]
 *
 * GET /            the page (agentviz/board.html)
 * GET /api/state   the state as JSON
 * GET /events      server-sent events: a `state` event on every change, a `ping` every 15 s
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const lib = require('./lib');
const check = require('./check');
const activity = require('./activity');
const kpi = require('./kpi');
const actions = require('./actions');
const requirements = require('./requirements');
const ext = require('./ext');
const inbox = require('./inbox');
const crypto = require('crypto');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

/** This copy's version, and the plugin that bundles it (a Claude Code plugin with agentviz/ next to .claude-plugin/). */
const TOOL = (() => {
  const read = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
  const own = read(path.join(__dirname, 'package.json'));
  const plugin = read(path.join(__dirname, '..', '.claude-plugin', 'plugin.json'));
  return { version: own?.version || null, bundle: plugin?.name ? { name: plugin.name, version: plugin.version || null } : null };
})();

const args = process.argv.slice(2);
const flag = n => args.includes(n);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const PORT = Number(opt('--port', process.env.AGENTVIZ_PORT || 5340));
// a port you chose is taken as given; the default one moves on to the next free port
const PORT_CHOSEN = flag('--port') || !!process.env.AGENTVIZ_PORT;
const PORT_TRIES = 20;
const RUN_TESTS = flag('--tests');
const ACTIVITY_WINDOW_MS = 24 * 3600e3;

// ---------- git ----------

function git(root, a) {
  const r = spawnSync('git', a, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  return r.status === 0 ? r.stdout : '';
}

/** Uncommitted changes of the working tree: [{ file, status }] (status: M, A, D, ?, R…). */
function workingTree(root) {
  return git(root, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter(Boolean).map(l => {
    const status = l.slice(0, 2).trim() || 'M';
    let file = l.slice(3).trim();
    if (file.includes(' -> ')) file = file.split(' -> ').pop();
    return { file: file.replace(/^"|"$/g, ''), status };
  });
}

/** Last commit touching the files of a component: { hash, subject, at } or null. */
function lastCommitFor(root, files) {
  if (!files.length) return null;
  const globs = files.map(g => g.replace(/\*\*$/, '').replace(/\*/g, ''));
  const out = git(root, ['log', '-1', '--format=%h%x1f%s%x1f%ct', '--', ...globs]).trim();
  if (!out) return null;
  const [hash, subject, ct] = out.split('\x1f');
  return { hash, subject, at: Number(ct) * 1000 };
}

/**
 * The commit that last ticked each task: one `git log -p` over PLAN.md, newest first. A commit counts for a task when it
 * adds the task's line as [x] and either removes it with another status or adds the task new. Cached per HEAD.
 */
function tickCommits(root, cache, files = ['PLAN.md']) {
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  if (!head) return {};
  const key = head + '|' + files.join('|');
  cache.headSha = head;
  if (cache.head === key && cache.ticks) return cache.ticks;
  // HEAD moved on from the cached one (new commits on top): read only the new commits; their ticks are the newer ones
  const before = cache.ticks && cache.head && cache.head.slice(cache.head.indexOf('|')) === key.slice(key.indexOf('|')) ? cache.head.slice(0, cache.head.indexOf('|')) : null;
  const onTop = before && isAncestor(root, before, head);
  const out = git(root, ['log', ...(onTop ? [`${before}..${head}`] : ['-n', '500']), '--format=%x1e%h%x1f%ct%x1f%s', '-p', '--unified=0', '--no-color', '--', ...files]);
  const ticks = {};
  const LINE = /^([+-])\s*[-*]\s+\[( |x|X|~|!)\]\s+.*?\{#([a-z0-9][a-z0-9-]*)\}\s*$/gim;
  for (const chunk of out.split('\x1e').slice(1)) {
    const nl = chunk.indexOf('\n');
    const [hash, ct, subject] = chunk.slice(0, nl < 0 ? chunk.length : nl).split('\x1f');
    const removed = {}, added = {};
    for (const m of chunk.slice(nl < 0 ? chunk.length : nl).matchAll(LINE)) (m[1] === '+' ? added : removed)[m[3]] = m[2].toLowerCase();
    for (const [id, ch] of Object.entries(added)) if (ch === 'x' && !ticks[id] && removed[id] !== 'x') ticks[id] = { hash, at: Number(ct) * 1000, subject };
  }
  cache.head = key; cache.ticks = onTop ? { ...cache.ticks, ...ticks } : ticks; cache.headSha = head;
  return cache.ticks;
}

/** Whether commit `a` is an ancestor of `b` (b was reached from a by new commits, no rebase or reset in between). */
function isAncestor(root, a, b) {
  if (!a || !b) return false;
  return spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: root, windowsHide: true }).status === 0;
}

/**
 * The last commits per component after HEAD moved from `before` to `head` by new commits: one `git log before..head`
 * with the changed files, matched against each component's paths the way lastCommitFor's pathspecs match them.
 * Updates `cache` (keyed by the joined files) in place.
 */
function advanceLastCommits(root, cache, before, head) {
  const out = git(root, ['log', `${before}..${head}`, '--format=%x1e%h%x1f%s%x1f%ct', '--name-only', '--no-renames']);
  const commits = out.split('\x1e').slice(1).map(chunk => {
    const [line, ...names] = chunk.split('\n');
    const [hash, subject, ct] = line.split('\x1f');
    return { hash, subject, at: Number(ct) * 1000, names: names.map(n => n.trim()).filter(Boolean) };
  });   // newest first
  for (const key of Object.keys(cache)) {
    if (key.startsWith('\0')) continue;
    const specs = key.split('|').filter(Boolean).map(g => g.replace(/\*\*$/, '').replace(/\*/g, ''));
    const hits = f => specs.some(s => s === '' || f === s.replace(/\/$/, '') || f.startsWith(s.endsWith('/') ? s : s + '/'));
    const c = commits.find(x => x.names.some(hits));
    if (c) cache[key] = { hash: c.hash, subject: c.subject, at: c.at };
  }
}

/** The web address of the origin remote on GitHub, GitLab or Bitbucket: { base, commit } (commit is the path prefix), or null. */
function webOf(root) {
  const url = git(root, ['remote', 'get-url', 'origin']).trim();
  const m = url.match(/^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)([^/:]+)[/:](.+?)(?:\.git)?\/?$/);
  if (!m || !/github|gitlab|bitbucket/i.test(m[1])) return null;
  return { base: `https://${m[1]}/${m[2]}`, commit: /gitlab/i.test(m[1]) ? '/-/commit/' : /bitbucket/i.test(m[1]) ? '/commits/' : '/commit/' };
}

// ---------- plan status ----------

/**
 * Where a task stands: done, active (claimed), blocked, planned (open and meant for now: plain or `from: agent`) or
 * roadmap (open, `from: roadmap`: intent for later, not part of the current scope).
 */
const stageOf = t => t.status === 'done' ? 'done' : t.status === 'active' ? 'active' : t.status === 'blocked' ? 'blocked' : t.from === 'roadmap' ? 'roadmap' : 'planned';

/**
 * How many agents can work at once without stepping on each other. Components own disjoint files, so each takes at most
 * one agent. A component is a lane when it has planned, unclaimed work, nobody is in it, nothing there is in conflict, and
 * every component it needs has started. Lanes are picked greedily (most planned work first); a candidate that shares a
 * needs: or links: edge with a busy or already picked component is held back, because coupled components change the
 * same surface. suggested = the agents running now + the lanes. `roadmap` repeats the count for roadmap tasks, for when
 * nothing is planned for now.
 */
function capacity(components, tasks, live) {
  const now = lanesFor(components, tasks, live, 'planned');
  // nothing planned for now: what pulling roadmap items in would allow
  return { ...now, roadmap: lanesFor(components, tasks, live, 'roadmap') };
}

function lanesFor(components, tasks, live, stage) {
  const byId = Object.fromEntries(components.map(c => [c.id, c]));
  const near = (a, b) => (byId[a] && (byId[a].needs.includes(b) || byId[a].links.includes(b))) || (byId[b] && (byId[b].needs.includes(a) || byId[b].links.includes(a)));
  const busy = components.filter(c => c.agents.length || c.claims.length).map(c => c.id);
  const taken = [...busy];
  const lanes = [], held = [];
  const cands = components.map(c => ({ c, open: tasks.filter(t => t.component === c.id && t.stage === stage && !t.claim) }))
    .filter(x => x.open.length && !busy.includes(x.c.id))
    .sort((a, b) => b.open.length - a.open.length || a.c.needs.length - b.c.needs.length);
  for (const { c, open } of cands) {
    const waits = c.needs.find(n => byId[n] && byId[n].counts.total && !byId[n].counts.done);
    const conflict = c.conflict === 'high' || c.conflict === 'medium';
    const near1 = taken.find(x => near(x, c.id));
    if (waits) held.push({ component: c.id, planned: open.length, reason: 'waits', on: waits });
    else if (conflict) held.push({ component: c.id, planned: open.length, reason: 'conflict' });
    else if (near1) held.push({ component: c.id, planned: open.length, reason: busy.includes(near1) ? 'busy' : 'coupled', on: near1 });
    else { lanes.push({ component: c.id, planned: open.length, next: open[0].id }); taken.push(c.id); }
  }
  // a session whose subagents work counts through them, not as one more agent
  const running = live.filter(s => !live.some(x => x.parent && x.parent === s.id)).length;
  return { running, busy, lanes, held, suggested: running + lanes.length };
}

// ---------- session names ----------

/**
 * The name a Claude Code session carries: the custom title (`/rename`, stored next to the transcript in
 * <session-id>/custom-title.json), else the generated summary at the head of a resumed transcript, else nothing.
 * Reads at most 64 KB of the transcript, never the whole file.
 */
function sessionName(transcriptPath, sessionId) {
  if (!transcriptPath) return null;
  const dir = path.dirname(transcriptPath);
  try {
    const t = JSON.parse(fs.readFileSync(path.join(dir, sessionId, 'custom-title.json'), 'utf8'));
    const name = typeof t === 'string' ? t : t.customTitle || t.title || t.name;
    if (name) return String(name).slice(0, 80);
  } catch { /* no custom title */ }
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    for (const line of buf.toString('utf8', 0, n).split('\n')) {
      if (!/"type":"(summary|custom-title)"/.test(line)) continue;
      try { const j = JSON.parse(line); const name = j.customTitle || j.summary; if (name) return String(name).slice(0, 80); } catch { /* torn line at the end of the window */ }
    }
  } catch { /* unreadable */ }
  return null;
}

// ---------- state ----------

/**
 * The board's state. `light` leaves out what takes long in a large repository (the transcripts' figures, the last
 * commit of each component): the server answers with it at once and sends the full state right after.
 */
function build(loc, { runTests = false, now = Date.now(), gitCache = {}, tickCache = {}, light = false } = {}) {
  const { root, stateDir } = loc;
  // PLAN.md and every sub-plan it lists under `## plans`
  const plan = lib.loadPlans(root);
  const planFiles = new Set(plan.plans.filter(p => !p.missing).map(p => p.path));
  const events = lib.readEvents(stateDir, now);
  const view = lib.reduce(events, now);
  const compOf = f => lib.componentsOf(plan, f);

  // tasks by component with evidence
  const evidence = check.checkEvidence(root, plan, { runTests });
  // the light state leaves out the ticking commits (one `git log -p` over the plans, slow in a long history)
  const ticks = light ? (tickCache.ticks || {}) : tickCommits(root, tickCache, planFiles.size ? [...planFiles] : ['PLAN.md']);
  // the last commits per component hold until HEAD moves (one git log per component is slow: not on every refresh);
  // new commits on top update them with one git log, anything else (rebase, reset, checkout) reads them again
  if (!light && gitCache['\0head'] !== tickCache.headSha) {
    if (gitCache['\0head'] && isAncestor(root, gitCache['\0head'], tickCache.headSha)) advanceLastCommits(root, gitCache, gitCache['\0head'], tickCache.headSha);
    else for (const k of Object.keys(gitCache)) delete gitCache[k];
    gitCache['\0head'] = tickCache.headSha;
  }
  const tasks = plan.tasks.map(t => {
    const last = view.statuses[t.id];
    const task = {
      id: t.id, title: t.title, component: t.component, plan: t.plan, status: t.status, tech: t.tech, by: t.by, from: t.from || '', horizon: t.horizon || '', check: t.check, meets: t.meets || [], line: t.line + 1,
      problems: evidence[t.id] ? evidence[t.id].problems : [],
      refs: evidence[t.id] ? evidence[t.id].refs : check.evidenceOf(t.tech).map(e => ({ token: e.token, path: e.path, file: null, from: e.from, to: e.to })),
      claim: last?.status === 'active' ? last : null,
      // the session that last changed the status through the hooks (within the event window), and the commit that ticked it
      changedBy: last ? { session: last.session, agent: last.by || null, status: last.status, at: last.at } : null,
      tick: t.status === 'done' ? ticks[t.id] || null : null,
    };
    task.stage = stageOf(task);
    return task;
  });

  // sessions with their recent file activity (newest first) and whether they still exist:
  //   active  hook events within the lease (the agent is editing)
  //   open    no recent edits, but the Claude Code transcript is still being written: the session is up, thinking or waiting
  //   ended   the session said goodbye (SessionEnd)
  //   gone    no goodbye, and the transcript is missing or silent for a day: the session no longer exists
  const sessions = Object.values(view.sessions).filter(s => !String(s.id).startsWith('human:')).map(s => {
    let transcript = null;
    if (s.transcript) { try { const st = fs.statSync(s.transcript); transcript = { path: s.transcript, exists: true, at: st.mtimeMs }; } catch { transcript = { path: s.transcript, exists: false, at: null }; } }
    const transcriptLive = transcript?.exists && now - transcript.at < lib.LEASE_MS;
    const state = s.alive ? 'active' : s.ended ? 'ended' : transcriptLive ? 'open' : (transcript && (!transcript.exists || now - transcript.at > ACTIVITY_WINDOW_MS)) ? 'gone' : (now - s.lastAt > ACTIVITY_WINDOW_MS ? 'gone' : 'open');
    // what it does right now, from the tail of its transcript (a subagent writes its own next to its parent's)
    const isSub = s.subagent && !String(s.subagent).startsWith('wt-');
    const tfile = isSub ? activity.subagentTranscript(view.sessions[s.parent]?.transcript, s.parent, s.subagent) : s.transcript;
    // a subagent's meta file says what it was asked (and whether it finished, even without a SubagentStop); the #ids in
    // its brief say which tasks it works on: named tasks, or the claimed tasks of a named component
    const info = isSub ? activity.subagentInfo(tfile) : null;
    const finished = !!info?.finished && state !== 'gone';
    const st = finished ? 'ended' : state;
    const works = [];
    for (const id of info?.refs || []) {
      if (tasks.some(t => t.id === id)) works.push(id);
      else if (plan.components.some(c => c.id === id)) works.push(...tasks.filter(t => t.component === id && t.status === 'active').map(t => t.id));
    }
    const act = st === 'ended' || st === 'gone' ? null : activity.activityOf(tfile, now);
    return {
      // a subagent (or a worktree agent) names its parent session; its name is its type (Explore, general-purpose, …)
      id: s.id, agent: s.agent, parent: s.parent, subagent: s.subagent, subagentType: s.subagentType || info?.type || null, worktree: s.worktree,
      description: info?.description || null, works: [...new Set(works)],
      name: s.parent ? s.subagentType || info?.type || (s.worktree ? `worktree ${s.worktree}` : null) : act?.title || sessionName(s.transcript, s.id), alive: finished ? false : s.alive, ended: s.ended || finished, state: st, lastAt: s.lastAt, transcript,
      activity: act ? { kind: act.kind, text: act.text, at: act.at, tool: act.tool || null } : null,
      file: tfile || null,   // its transcript, for the token figures
      branch: act?.branch || null, cwd: act?.cwd || null, version: act?.cwd ? activity.projectVersion(act.cwd, null) : null,
      files: [...s.files].filter(([, at]) => now - at < ACTIVITY_WINDOW_MS).sort((a, b) => b[1] - a[1]).map(([file, at]) => ({ file, at, components: compOf(file) })),
      components: [...s.components], planned: [...s.planned],
      claims: view.claims.filter(c => c.session === s.id).map(c => c.task),
      finished: Object.entries(view.statuses).filter(([, st]) => st.session === s.id && st.status === 'done').map(([task]) => task),
    };
  }).filter(s => s.alive || now - Math.max(s.lastAt, s.transcript?.at || 0) < ACTIVITY_WINDOW_MS).sort((a, b) => (a.state === 'active') === (b.state === 'active') ? b.lastAt - a.lastAt : a.state === 'active' ? -1 : 1);

  // working tree: changes nobody's hook attributed (or everybody's — the files are what matters)
  const changes = workingTree(root).map(c => ({ ...c, components: compOf(c.file) }));

  // conflicts
  const conflicts = [];
  const live = sessions.filter(s => s.alive);   // human claims are not sessions: build() leaves them out of `sessions`
  // a parent session and its subagents are one family: they share files and claims without a conflict; siblings do not
  const apart = who => who.some((a, i) => who.some((b, j) => j > i && !lib.related(a.id, b.id)));
  const plannedBy = s => new Set(sessions.filter(x => lib.related(x.id, s.id)).flatMap(x => x.planned));
  const byFile = {};
  for (const s of live) for (const f of s.files) if (now - f.at < lib.LEASE_MS) (byFile[f.file] = byFile[f.file] || []).push({ id: s.id, agent: s.agent, at: f.at });
  for (const [file, who] of Object.entries(byFile)) if (apart(who)) conflicts.push({ kind: 'file', severity: 'high', file, components: compOf(file), agents: who.map(w => w.agent), text: `${who.map(w => w.agent).join(' and ')} both changed ${file}` });
  const byComp = {};
  for (const s of live) for (const c of new Set(s.files.filter(f => now - f.at < lib.LEASE_MS).flatMap(f => f.components))) (byComp[c] = byComp[c] || []).push({ id: s.id, agent: s.agent });
  for (const [c, who] of Object.entries(byComp)) if (apart(who) && !conflicts.some(x => x.kind === 'file' && x.components.includes(c))) conflicts.push({ kind: 'component', severity: 'medium', component: c, agents: who.map(w => w.agent), text: `${who.map(w => w.agent).join(' and ')} are both working in #${c}` });
  for (const s of live) {
    const touched = new Set(s.files.filter(f => now - f.at < lib.LEASE_MS).flatMap(f => f.components));
    const planned = plannedBy(s);
    for (const c of touched) {
      const holder = view.claims.find(x => x.component === c && !lib.related(x.session, s.id));
      if (holder && !planned.has(c)) conflicts.push({ kind: 'claim', severity: 'medium', component: c, agents: [s.agent, holder.by], text: `${s.agent} changes #${c} while ${holder.by} holds #${holder.task} there` });
      else if (!planned.has(c)) conflicts.push({ kind: 'unplanned', severity: 'low', component: c, agents: [s.agent], text: `${s.agent} changes #${c} without a claimed task there` });
    }
  }
  for (const s of live) {
    if (s.human) continue;
    const outside = s.files.filter(f => now - f.at < lib.LEASE_MS && !f.components.length && !planFiles.has(f.file) && f.file !== 'PLAN.md');
    if (outside.length) conflicts.push({ kind: 'outside', severity: 'low', agents: [s.agent], files: outside.map(f => f.file), text: `${s.agent} changes ${outside.length === 1 ? outside[0].file : `${outside.length} files`} that no component of the plan owns` });
  }
  for (const r of view.released) conflicts.push({ kind: 'released', severity: 'low', agents: [r.by], task: r.task, text: `#${r.task} fell back: ${r.by} ${r.reason}` });

  // components
  const components = plan.components.map(c => {
    const ts = tasks.filter(t => t.component === c.id);
    const key = c.files.join('|');
    if (!light && !(key in gitCache)) gitCache[key] = lastCommitFor(root, c.files);
    const touchedAt = Math.max(0, ...sessions.flatMap(s => s.files.filter(f => f.components.includes(c.id)).map(f => f.at)));
    return {
      id: c.id, title: c.title, plan: c.plan, tech: c.tech || '',
      files: c.files, needs: c.needs || [], links: c.links || [],
      counts: { done: ts.filter(t => t.status === 'done').length, active: ts.filter(t => t.status === 'active').length, blocked: ts.filter(t => t.status === 'blocked').length, open: ts.filter(t => t.status === 'pending').length, planned: ts.filter(t => t.stage === 'planned').length, roadmap: ts.filter(t => t.stage === 'roadmap').length, total: ts.length },
      agents: live.filter(s => s.files.some(f => f.components.includes(c.id) && now - f.at < lib.LEASE_MS) || s.claims.some(k => ts.some(t => t.id === k))).map(s => s.agent),
      claims: ts.filter(t => t.claim).map(t => ({ task: t.id, by: t.claim.by })),
      uncommitted: changes.filter(ch => ch.components.includes(c.id)).length,
      lastCommit: gitCache[key] ?? null, touchedAt: touchedAt || null,
      evidenceFailed: ts.filter(t => t.problems.length).map(t => t.id),
      conflict: conflicts.filter(x => x.component === c.id || (x.components || []).includes(c.id)).reduce((m, x) => (x.severity === 'high' ? 'high' : m === 'high' ? m : x.severity === 'medium' ? 'medium' : m || 'low'), null),
    };
  });

  if (!('repoInfo' in tickCache) || now - tickCache.repoInfo.at > 15e3) {
    tickCache.repoInfo = { at: now, branch: git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim() || null, version: activity.projectVersion(root, root), owner: actions.ownerName(root) };
  }
  const STAGES = ['done', 'active', 'blocked', 'planned', 'roadmap'];
  const summary = { total: tasks.length };
  for (const k of STAGES) summary[k] = tasks.filter(t => t.stage === k).length;
  // each plan file with its own counts: a repository split into sub-plans reads as one plan with parts
  const plans = plan.plans.map(p => {
    const ts = tasks.filter(t => t.plan === p.path);
    const counts = { total: ts.length };
    for (const k of STAGES) counts[k] = ts.filter(t => t.stage === k).length;
    return { path: p.path, dir: p.dir, title: p.title, parent: p.parent, depth: p.depth, missing: p.missing, components: components.filter(c => c.plan === p.path).length, counts };
  });
  if (!tickCache.designs || now - tickCache.designs.at > 30e3) tickCache.designs = { at: now, list: ext.designDocs(root) };
  if (!('web' in tickCache)) tickCache.web = webOf(root);
  const editor = (process.env.AGENTVIZ_EDITOR || 'vscode').trim();

  return {
    at: now, repo: path.basename(root), root, planPath: path.join(root, 'PLAN.md'), leaseMs: lib.LEASE_MS, testsRun: runTests,
    branch: tickCache.repoInfo.branch, version: tickCache.repoInfo.version, owner: tickCache.repoInfo.owner,
    tool: TOOL,   // agentviz's own version (and its plugin's), for the footer
    actions: process.env.AGENTVIZ_ACTIONS !== 'off',
    web: tickCache.web, editor: /^(none|off|)$/i.test(editor) ? null : editor.replace(/[^a-z0-9+.-]/gi, ''),
    summary, capacity: capacity(components, tasks, live),
    components, tasks, sessions, changes, conflicts, locks: lib.locksOf(stateDir).filter(l => l.expiresAt > now),
    plans, duplicates: plan.duplicates, decisions: plan.decisions,
    // the idea, with its requirement ids traced to the tasks that name them (meets:)
    requirements: requirements.trace(requirements.read(root), tasks),
    // panels other tools published, and the DESIGN.md files next to the plans
    ext: ext.read(stateDir), designs: tickCache.designs.list,
    // notes between agents, questions to the person, the person's answers and directives
    inbox: inbox.view(inbox.readAll(stateDir, now), view),
    // tokens, cost, output and the day's timeline; who needs their person
    kpi: light ? null : kpi.figures({ root, stateDir, sessions, events, tasks, now, cache: tickCache.kpi = tickCache.kpi || {} }),
    attention: kpi.attention(sessions, now),
  };
}

/** The person's side of the inbox, from the board: answer a question, tell agents something, close a message. */
function talkBack(loc, input, now = Date.now()) {
  const me = { session: inbox.HUMAN, agent: 'your person' };
  const records = inbox.readAll(loc.stateDir, now);
  const re = String(input.re || '');
  if (input.op === 'answer') {
    const q = records.find(x => x.kind === 'ask' && x.id === re);
    if (!q) return { ok: false, error: 'no such question' };
    return { ok: true, id: inbox.post(loc.stateDir, { kind: 'answer', text: input.text, from: me, to: q.from.session, re, task: q.task, component: q.component }, now).id };
  }
  if (input.op === 'directive') {
    const to = input.to ? String(input.to) : (input.component ? null : 'all');
    return { ok: true, id: inbox.post(loc.stateDir, { kind: 'directive', text: input.text, from: me, to, component: input.component || null, task: input.task || null }, now).id };
  }
  if (input.op === 'done') {
    if (!records.some(x => x.id === re)) return { ok: false, error: 'no such message' };
    inbox.markDone(loc.stateDir, re, me, now);
    return { ok: true };
  }
  return { ok: false, error: 'unknown inbox action' };
}

// ---------- server ----------

function serve(loc, { port = PORT, tries = PORT_CHOSEN ? 1 : PORT_TRIES, runTests = RUN_TESTS, open = flag('--open'), log = false } = {}) {
  const page = path.join(__dirname, 'board.html');
  // actions change PLAN.md and start processes: only the page this server served may call them (a token in the page,
  // a localhost Host header against DNS rebinding, a same-origin Origin against other sites)
  const token = crypto.randomBytes(18).toString('hex');
  const clients = new Set();
  // no state yet: the server listens at once (the extension waits 30 s for the address, a build of a large repository
  // can take longer); the worker sends the light state first, the full one right after. Until then the page shows its
  // empty board and /api/state waits for the first state
  let lastJson = null;
  const waiting = new Set();

  // a refresh builds the state in a worker thread: in a large repository a build reads git and the transcripts for
  // seconds to minutes, and the server must keep answering the page and the event stream meanwhile. One build at a
  // time; whatever asks while one runs gets one more build after it (a poll needs none: the next poll comes anyway)
  const publish = json => {
    if (json === lastJson) return;
    lastJson = json;
    for (const res of clients) res.write(`event: state\ndata: ${json}\n\n`);
    for (const send of waiting) send();
    waiting.clear();
  };
  let worker = null, busy = false, again = null, closed = false;
  const startWorker = () => {
    worker = new Worker(__filename, { workerData: { agentvizBuild: { loc, runTests } } });
    worker.unref();
    worker.on('message', m => {
      busy = false;
      if (m.error) process.stderr.write(`board: refresh failed: ${m.error}\n`);
      else publish(m.json);
      if (again && !closed) { const why = again; again = null; refresh(why); }
    });
    worker.on('error', e => process.stderr.write(`board: refresh worker failed: ${e.message}\n`));
    worker.on('exit', () => { worker = null; busy = false; });
  };
  const refresh = (why, light = false) => {
    if (closed) return;
    if (busy) { if (why !== 'poll') again = why; return; }
    if (!worker) startWorker();
    busy = true;
    worker.postMessage({ why, light });
  };
  // the light state first (no transcripts' figures, no git history), then the full one
  refresh('start', true);
  again = 'start';

  // watch what can change the picture: PLAN.md, the hook state, the git index; file content elsewhere is seen through
  // `git status`, polled, so a read never counts as a change
  let timer = null;
  const schedule = why => { clearTimeout(timer); timer = setTimeout(() => refresh(why), 300); };
  const watchers = [];
  const watch = (p, recursive) => { try { watchers.push(fs.watch(p, { recursive }, () => schedule(p))); } catch { /* not there yet */ } };
  // PLAN.md and its sub-plans; a sub-plan added later is seen by the 5 s poll
  watch(path.join(loc.root, 'PLAN.md'), false);
  watch(path.join(loc.root, requirements.FILE), false);   // created later: seen by the poll
  for (const p of lib.loadPlans(loc.root).plans.filter(x => !x.missing && x.path !== 'PLAN.md')) watch(path.join(loc.root, p.path), false);
  fs.mkdirSync(path.join(loc.stateDir, 'sessions'), { recursive: true });
  watch(loc.stateDir, true);
  const poll = setInterval(() => refresh('poll'), 5000).unref();
  const ping = setInterval(() => { for (const res of clients) res.write('event: ping\ndata: {}\n\n'); }, 15000).unref();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(page, 'utf8').replace('<meta name="agentviz-token" content="">', `<meta name="agentviz-token" content="${token}">`));
    }
    if (url.pathname.startsWith('/api/') && req.method === 'POST') return act(req, res, url.pathname.slice(5));
    if (url.pathname === '/api/state') {
      const send = () => { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(lastJson); };
      if (lastJson !== null) return send();
      waiting.add(send);
      req.on('close', () => waiting.delete(send));
      return;
    }
    if (url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      if (lastJson !== null) res.write(`event: state\ndata: ${lastJson}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  function act(req, res, name) {
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    const host = String(req.headers.host || '').replace(/:\d+$/, '');
    const origin = req.headers.origin;
    if (process.env.AGENTVIZ_ACTIONS === 'off') return send(403, { ok: false, error: 'actions are switched off (AGENTVIZ_ACTIONS=off)' });
    if (!['localhost', '127.0.0.1'].includes(host) || (origin && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) || req.headers['x-agentviz-token'] !== token) return send(403, { ok: false, error: 'not allowed' });
    let body = '';
    req.on('data', d => { body += d; if (body.length > 256e3) req.destroy(); });
    req.on('end', () => {
      let input = {};
      try { input = JSON.parse(body || '{}'); } catch { return send(400, { ok: false, error: 'bad request' }); }
      const id = String(input.task || '');
      if (name !== 'requirements' && name !== 'inbox' && !/^[a-z0-9][a-z0-9-]*$/i.test(id)) return send(400, { ok: false, error: 'no task' });
      let out;
      try {
        if (name === 'requirements') out = requirements.create(loc.root);   // the template, never over an existing file
        else if (name === 'inbox') out = talkBack(loc, input);
        else if (name === 'claim') out = actions.claim(loc, id);
        else if (name === 'release') out = actions.release(loc, id);
        else return send(404, { ok: false, error: 'unknown action' });
      } catch (e) { return send(500, { ok: false, error: e.message }); }
      refresh('action');
      send(out.ok ? 200 : 409, out);
    });
  }

  // stop everything that would keep the process alive: watchers, timers, open event streams
  const shutdown = () => { closed = true; if (worker) worker.terminate(); clearTimeout(timer); clearInterval(poll); clearInterval(ping); for (const w of watchers) w.close(); for (const res of clients) res.end(); clients.clear(); };
  server.on('close', shutdown);
  const close = server.close.bind(server);
  server.close = cb => { shutdown(); if (server.closeAllConnections) server.closeAllConnections(); return close(cb); };
  return new Promise((resolve, reject) => {
    // a taken port: try the next one, up to `tries` ports (port 0 lets the system choose and never needs it)
    // each attempt removes its own pair of listeners, so a failed one cannot fire when a later one succeeds
    const attempt = (p, left) => {
      const ok = () => {
        server.removeListener('error', failed);
        server.on('error', e => process.stderr.write(`board: ${e.message}\n`));
        listening();
      };
      const failed = e => {
        server.removeListener('listening', ok);
        if (e.code === 'EADDRINUSE' && left > 1 && p) return attempt(p + 1, left - 1);
        shutdown();
        e.ports = [port, p];
        reject(e);
      };
      server.once('error', failed);
      server.once('listening', ok);
      server.listen(p, '127.0.0.1');
    };
    const listening = () => {
      const url = `http://localhost:${server.address().port}`;
      if (log) {
        if (port && server.address().port !== port) console.log(`port ${port} is in use; the board took the next free one`);
        console.log(`agentviz · ${path.basename(loc.root)} · ${url}`);
        if (open) {
          const cp = require('child_process');
          const [cmd, a] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
          const p = cp.spawn(cmd, a, { stdio: 'ignore', detached: true }); p.on('error', () => {}); p.unref();
        }
      }
      resolve({ server, url, refresh });
    };
    attempt(port, Math.max(1, tries));
  });
}

/** The command: serve the board for the repository around the current directory. */
function start() {
  const loc = lib.locate(process.cwd());
  if (!loc) { console.error('not inside a git repository'); process.exit(2); }
  return serve(loc, { log: true }).catch(e => {
    const [from, to] = e.ports || [PORT, PORT];
    console.error(e.code !== 'EADDRINUSE' ? e.message : from === to ? `port ${from} is in use; pass another --port <n>` : `ports ${from} to ${to} are in use; pass a free one with --port <n>`);
    process.exit(1);
  });
}

// the refresh worker of serve(): builds the full state on request, keeping the git caches between builds
if (!isMainThread && workerData && workerData.agentvizBuild) {
  const { loc, runTests } = workerData.agentvizBuild;
  const gitCache = {}, tickCache = {};
  parentPort.on('message', m => {
    try { parentPort.postMessage({ json: JSON.stringify(build(loc, { runTests, gitCache, tickCache, light: !!m.light })) }); }
    catch (e) { parentPort.postMessage({ error: e.message }); }
  });
} else if (require.main === module) start();

module.exports = { build, serve, start, talkBack, workingTree, lastCommitFor, sessionName, tickCommits, webOf, capacity, stageOf };
