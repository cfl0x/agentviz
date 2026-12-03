'use strict';
/**
 * What the board can do, besides showing: the owner marks a task in progress or releases it. Starting an agent is the
 * developer's own step, in their session; the board hands it the task's brief. Every action goes through the same
 * shared state the hooks write, so agents see it at once.
 *
 *   claim    the owner takes a task: an event of the session `human:<name>` (a claim that never expires; an agent may
 *            take it over) and [~] with `by: <name>` in PLAN.md
 *   release  the owner's claim ends, the task falls back to its previous status
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const lib = require('./lib');

const human = name => `human:${String(name || 'owner').replace(/[^a-z0-9._-]/gi, '_').slice(0, 40) || 'owner'}`;

function ownerName(root) {
  const r = spawnSync('git', ['config', 'user.name'], { cwd: root, encoding: 'utf8', windowsHide: true });
  return (r.status === 0 && r.stdout.trim()) || require('os').userInfo().username || 'owner';
}

function planOf(root) {
  try { return lib.loadPlans(root); } catch { return { plans: [], components: [], tasks: [] }; }   // PLAN.md and its sub-plans
}

function claim(loc, taskId, now = Date.now()) {
  const t = planOf(loc.root).tasks.find(x => x.id === taskId);
  if (!t) return { ok: false, error: `#${taskId} is not in the plan` };
  if (t.status === 'done') return { ok: false, error: `#${taskId} is done` };
  const view = lib.reduce(lib.readEvents(loc.stateDir, now), now);
  const held = view.claims.find(c => c.task === taskId);
  if (held) return { ok: false, error: `#${taskId} is already held by ${held.by}` };
  const name = ownerName(loc.root);
  lib.append(loc.stateDir, { at: now, session: human(name), agent: name, human: true, type: 'status', task: t.id, component: t.component, status: 'active', prev: t.status === 'active' ? 'pending' : t.status });
  lib.syncPlan(loc.root, loc.stateDir, now);
  return { ok: true, by: name };
}

function release(loc, taskId, now = Date.now()) {
  const view = lib.reduce(lib.readEvents(loc.stateDir, now), now);
  const held = view.claims.find(c => c.task === taskId);
  if (!held) return { ok: false, error: `#${taskId} is not claimed` };
  if (!String(held.session).startsWith('human:')) return { ok: false, error: `#${taskId} is held by the agent ${held.by}; it releases its own claims` };
  const prev = lib.readEvents(loc.stateDir, now).filter(e => e.type === 'status' && e.task === taskId && e.status === 'active' && e.session === held.session).pop()?.prev || 'pending';
  lib.append(loc.stateDir, { at: now, session: held.session, agent: held.by, human: true, type: 'status', task: taskId, component: held.component, status: prev, prev: 'active', reason: 'released by the owner' });
  lib.syncPlan(loc.root, loc.stateDir, now);
  return { ok: true };
}

module.exports = { claim, release, ownerName, human };
