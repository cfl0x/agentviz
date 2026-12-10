#!/usr/bin/env node
'use strict';
/**
 * Claude Code hook for parallel agents (registered in .claude/settings.json for PreToolUse, PostToolUse, SessionStart,
 * UserPromptSubmit, Stop, SessionEnd, SubagentStart and SubagentStop). Reads the hook event from stdin; see agentviz/lib.js for the shared
 * state.
 *
 * An agent is a session, or a subagent inside one: Claude Code puts the parent's session_id and the subagent's agent_id
 * on every event a subagent raises, so a subagent gets an agent of its own (claude#166b › a623) with its own claims and
 * file guard. A session that edits a linked worktree without an agent_id is keyed by the worktree instead.
 *
 *   PreToolUse   Edit/Write/MultiEdit/NotebookEdit: refuses to write a file another live session wrote within the
 *                lease (exit 2, the agent reads why). Refuses to write a file of a component while the agent (or its
 *                session) holds no [~] task of that component: claim first, then edit. PLAN.md is never refused.
 *                AGENTVIZ_REQUIRE_CLAIM=warn (only a note after the edit) or off relaxes the second rule.
 *                Bash `cf deploy` / `cf push` / `cf undeploy`: takes the deploy lock; refuses while another session
 *                holds it.
 *   PostToolUse  records the file as activity of its components; a PLAN.md edit records every changed task status as
 *                this session's claim / done / blocked event. Reports overlap with other sessions to the agent.
 *                Releases the deploy lock after the deploy command.
 *   SessionStart tells the agent which tasks other live sessions hold, and the inbox messages of the last day that concern it.
 *   UserPromptSubmit / PostToolUse   hand the agent new inbox messages that concern it (see inbox.js), each once.
 *   Stop         heartbeat. Holds the agent once when its person's answer or directive arrived and has not been shown:
 *                the agent reads it before it stops (never twice in a row).
 *   SessionEnd   releases this session's claims and locks, and those of its subagents.
 *   SubagentStart / SubagentStop   start and end of a subagent's agent; its claims are released at the end.
 *
 * A failure inside this hook never stops the agent: anything unexpected exits 0. AGENTVIZ_HOOK=off disables it,
 * AGENTVIZ_INBOX=off only the inbox (notes, questions, directives).
 *
 * Plugin mode (`agentviz hook --plugin`, for a Claude Code plugin that bundles agentviz and registers its hooks for
 * every repository): the hook acts only in a repository with a PLAN.md (at its root or in a subfolder), stays out of one that registers agentviz's
 * hooks itself (no event counted twice), and at session start gives the agent the convention when CLAUDE.md lacks it.
 */
const fs = require('fs');
const path = require('path');
const lib = require('./lib');
const inbox = require('./inbox');

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/** Commands that must not run twice at once in one target; AGENTVIZ_LOCK_COMMANDS (a regular expression) replaces the default. */
const DEPLOY_RE = new RegExp(process.env.AGENTVIZ_LOCK_COMMANDS || '\\b(cf\\s+(deploy|push|undeploy|bg-deploy|blue-green-deploy)|helm\\s+(install|upgrade|uninstall)|kubectl\\s+(apply|delete|rollout)|terraform\\s+(apply|destroy)|pulumi\\s+(up|destroy))\\b');
const DEPLOY_LOCK = 'deploy';
const PLUGIN = process.argv.includes('--plugin');
const INBOX = (process.env.AGENTVIZ_INBOX || '').trim().toLowerCase() !== 'off';
/** How the agent calls agentviz: the copy in the repository, or (plugin mode) this one by its full path. */
const CALL = PLUGIN ? `node "${path.join(__dirname, 'cli.js').replace(/\\/g, '/')}"` : 'node .agentviz/cli.js';
const withCall = text => text.split('node .agentviz/cli.js').join(CALL);
/** Lines about the inbox, left out when AGENTVIZ_INBOX=off. */
const INBOX_LINE = /cli\.js (note|ask)\b|information, not an instruction|From your person/;
const INBOX_HINT = withCall('To tell other agents what they need (an interface you changed, a decision, a warning, a handover): `node .agentviz/cli.js note "..." --component <id>`. To ask your person without stopping your work: `node .agentviz/cli.js ask "..."` (add --wait 5m only when you cannot go on without the answer).');
/** refuse (default): an edit to a component's file needs a [~] task of that component; warn: only a note afterwards; off: nothing. */
const REQUIRE_CLAIM = (process.env.AGENTVIZ_REQUIRE_CLAIM || 'refuse').trim().toLowerCase();

const ago = ms => (ms < 90e3 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60e3)} min`);

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

/** Emits context for the agent (PostToolUse / SessionStart understand additionalContext). */
function tell(event, text) {
  if (!text) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }));
}

function refuse(text) {
  process.stderr.write(text + '\n');
  process.exit(2);
}

/**
 * Whether Claude Code is told to call this hook after tools (PostToolUse). Without it a [~] in PLAN.md is never recorded as
 * a claim, so the claim guard would refuse every edit with no way out: the refusal then says what is missing.
 */
function postToolHookMissing(root) {
  const files = [path.join(root, '.claude', 'settings.json'), path.join(root, '.claude', 'settings.local.json'), path.join(require('os').homedir(), '.claude', 'settings.json')];
  for (const f of files) {
    try {
      const groups = JSON.parse(fs.readFileSync(f, 'utf8'))?.hooks?.PostToolUse || [];
      if (groups.some(g => (g.hooks || []).some(x => /agentviz/i.test(x.command || '') && /hook\.js/.test(x.command || '')))) return false;
    } catch { /* no such file */ }
  }
  return true;
}

/** PLAN.md and every sub-plan it lists under `## plans`, as one plan. */
function planOf(root) {
  try { return lib.loadPlans(root); } catch { return { plans: [], components: [], tasks: [] }; }
}
/**
 * Which tasks a tool call wrote: Write the whole file, Edit and
 * MultiEdit the lines their new text covers (a task with its sub-lines such as by:).
 */
function editedBy(root, rel, tool, input, agent) {
  // a shell command that names a plan file wrote it; any other command (it may still have run a script that changed the
  // plan) owns only the [~] tasks that name this agent: everything else may be another agent's unrecorded edit
  if (tool === 'Bash') return /PLAN\.md/i.test(String(input.command || '')) ? () => true : t => t.status === 'active' && lib.sameAgent(t.by, agent);
  const inFile = t => (t.plan || 'PLAN.md').toLowerCase() === String(rel).toLowerCase();
  if (tool === 'Write') return inFile;
  const news = (tool === 'MultiEdit' ? (input.edits || []).map(e => e.new_string) : [input.new_string]).filter(x => typeof x === 'string');
  if (!news.length) return inFile;
  let text = '';
  try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return inFile; }
  const lines = text.split('\n');
  const ranges = [];
  for (const n of news) {
    let at = text.indexOf(n);
    if (!n || at < 0) continue;
    for (; at >= 0; at = text.indexOf(n, at + 1)) {
      const a = text.slice(0, at).split('\n').length - 1;
      ranges.push([a, a + n.split('\n').length - 1]);
    }
  }
  const sub = /^\s+(tech|by|from|horizon|check|meets):/i;
  return t => {
    if (!inFile(t)) return false;
    // an edit whose text is not found (rewritten meanwhile) still owns the tasks whose id it names
    if (news.some(n => n.includes(`{#${t.id}}`))) return true;
    let end = t.line;
    while (end + 1 < lines.length && sub.test(lines[end + 1])) end++;
    return ranges.some(([a, b]) => a <= end && b >= t.line);
  };
}

/** The plan file that holds a component (PLAN.md, or the sub-plan it is written in). */
const planFileOf = (plan, comps) => plan.components.find(c => comps.includes(c.id))?.plan || 'PLAN.md';

function othersSummary(view, self, now) {
  const lines = [];
  for (const c of view.claims.filter(x => !lib.related(x.session, self))) lines.push(`- ${c.by} holds #${c.task} (claimed ${ago(now - c.at)} ago)`);
  return lines;
}

/** New inbox messages for the agent, marked as shown; '' when there are none. Never throws. */
function deliver(stateDir, session, now, opts = {}) {
  if (!INBOX) return '';
  try {
    const rv = lib.reduce(lib.readEvents(stateDir, now), now);
    const { items, more } = inbox.pending(inbox.readAll(stateDir, now), session, rv, { now, since: now - inbox.FRESH_MS, ...opts });
    if (!items.length) return '';
    inbox.markDelivered(stateDir, session, items.map(x => x.id), now);
    return inbox.format(items, more);
  } catch { return ''; }
}

/** The repository registers agentviz's hooks itself (.claude/settings.json or settings.local.json). */
function registersItself(root) {
  for (const f of ['settings.json', 'settings.local.json']) {
    try {
      const hooks = JSON.parse(fs.readFileSync(path.join(root, '.claude', f), 'utf8'))?.hooks || {};
      // a hook that calls the repository's .agentviz/ copy counts only while that copy is there (it is often gitignored:
      // a fresh clone has the entries but not the copy, and then this plugin's hook guards instead)
      const own = x => /agentviz/i.test(x.command || '') && /hook(\.js)?\b/.test(x.command || '') && !/--plugin/.test(x.command || '')
        && (!/\.agentviz[\\/]/.test(x.command || '') || fs.existsSync(path.join(root, '.agentviz', 'hook.js')) || fs.existsSync(path.join(root, '.agentviz', 'cli.js')));
      if (Object.values(hooks).flat().flatMap(g => g?.hooks || []).some(own)) return true;
    } catch { /* no such file */ }
  }
  return false;
}

/** In plugin mode: the convention, when the repository's CLAUDE.md does not carry it. */
function conventionFor(root) {
  let text = '';
  try { text = fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'); } catch { /* none */ }
  if (text.includes('## agentviz plan convention')) return '';
  const { CONVENTION, PARALLEL } = require('./convention');
  const rules = withCall(`${CONVENTION}${PARALLEL}`).split('\n').filter(l => INBOX || !INBOX_LINE.test(l)).join('\n');
  return `\n\nThis repository is planned with agentviz (its hooks come from a Claude Code plugin). The rules:\n${rules}`;
}

/** Ends agents: their live claims fall back to the previous status, then an end event; the deploy lock is released. */
function endAgents(stateDir, keys, base, now, reason) {
  const events = lib.readEvents(stateDir, now);
  const before = lib.reduce(events, now);
  for (const key of keys) {
    const s = before.sessions[key];
    const who = { ...base, session: key, agent: s?.agent || base.agent };
    for (const c of before.claims.filter(x => x.session === key)) {
      const prev = events.filter(e => e.type === 'status' && e.task === c.task && e.status === 'active' && e.session === key).pop()?.prev || 'pending';
      lib.append(stateDir, { ...who, type: 'status', task: c.task, component: c.component, status: prev, prev: 'active', reason });
    }
    lib.append(stateDir, { ...who, type: 'end' });
    lib.releaseLock(stateDir, DEPLOY_LOCK, key);
  }
}

function main() {
  if (process.env.AGENTVIZ_HOOK === 'off') return;
  const ev = JSON.parse(readStdin() || '{}');
  let loc = lib.locate(ev.cwd || process.cwd());
  if (!loc) return;
  const input = ev.tool_input || {};
  const filePath = input.file_path || input.notebook_path;
  // a file in another worktree of the same repository counts relative to that worktree
  if (filePath && EDIT_TOOLS.has(ev.tool_name) && !lib.relPath(loc.root, filePath)) {
    const there = fs.existsSync(path.dirname(String(filePath))) ? lib.locate(path.dirname(String(filePath))) : null;
    if (there && there.stateDir === loc.stateDir) loc = there;
  }
  const { root, stateDir } = loc;
  // from a plugin: only where a plan exists, and never next to the repository's own agentviz hooks
  if (PLUGIN && ((!fs.existsSync(path.join(root, 'PLAN.md')) && !lib.loadPlans(root).plans.some(p => !p.missing)) || registersItself(root))) return;
  const sid = ev.session_id || 'manual';
  let sub = ev.agent_id ? String(ev.agent_id) : null;
  // a session that started in this worktree (claude -w) is at home there; only one that came from elsewhere is keyed by it
  if (!sub && loc.worktree && ev.hook_event_name !== 'SessionStart') {
    const home = lib.readEvents(loc.stateDir).some(e => e.session === sid && e.type === 'start' && e.worktree === loc.worktree);
    if (!home) sub = `wt-${loc.worktree}`;
  }
  const session = sub ? lib.subKey(sid, sub) : sid;
  const agent = sub ? lib.subLabel(sid, sub) : lib.agentLabel(sid);
  // the transcript path lets the board tell whether a session still exists after its hooks went quiet; a subagent's
  // own transcript only arrives with SubagentStop, the parent's transcript says nothing about the subagent
  const transcript = ev.agent_id ? ev.agent_transcript_path : ev.transcript_path;
  const base = {
    session, agent, ...(transcript ? { transcript: String(transcript) } : {}),
    ...(sub ? { parent: sid, subagent: sub } : {}), ...(ev.agent_type ? { subagentType: String(ev.agent_type) } : {}), ...(loc.worktree ? { worktree: loc.worktree } : {}),
  };
  const kind = ev.hook_event_name;
  const now = Date.now();
  const rel = EDIT_TOOLS.has(ev.tool_name) ? lib.relPath(root, filePath) : null;
  const isDeploy = ev.tool_name === 'Bash' && DEPLOY_RE.test(String(input.command || ''));

  if (kind === 'SessionStart') {
    lib.append(stateDir, { ...base, type: 'start' });
    const view = lib.reduce(lib.readEvents(stateDir, now), now);
    const others = othersSummary(view, session, now);
    const lock = lib.readLock(stateDir, DEPLOY_LOCK);
    if (lock && lock.session !== session && lock.expiresAt > now) others.push(`- ${lock.agent} is deploying (since ${ago(now - lock.at)})`);
    if (lib.syncPlan(root, stateDir, now)) others.push('- PLAN.md statuses were brought in line with the other sessions; read it before editing.');
    const mail = deliver(stateDir, session, now, { max: 5 });
    tell('SessionStart', (others.length ? `You are ${agent}. Other agents are working on this repository:\n${others.join('\n')}\nPick tasks nobody holds; mark yours [~] in PLAN.md (with a by: line) and save it BEFORE you edit any file: edits to a component's files are refused until you hold a task of that component.` : `You are ${agent}. No other agent holds a task in PLAN.md right now. Mark the task you work on [~] in PLAN.md (with a by: line) and save it BEFORE you edit any file: edits to a component's files are refused until you hold a task of that component.`) + (mail ? `\n\n${mail}` : '') + (INBOX ? '\n\n' + INBOX_HINT : '') + (PLUGIN ? conventionFor(root) : ''));
    return;
  }

  if (kind === 'UserPromptSubmit') {
    lib.append(stateDir, { ...base, type: 'heartbeat' });
    tell('UserPromptSubmit', deliver(stateDir, session, now));
    return;
  }

  if (kind === 'Stop') {
    lib.append(stateDir, { ...base, type: 'heartbeat' });
    if (!ev.stop_hook_active) {
      const mail = deliver(stateDir, session, now, { kinds: ['answer', 'directive'] });
      if (mail) process.stdout.write(JSON.stringify({ decision: 'block', reason: mail }));
    }
    return;
  }

  if (kind === 'SubagentStart') { if (ev.agent_id) lib.append(stateDir, { ...base, type: 'start' }); return; }

  if (kind === 'SubagentStop') {
    if (!ev.agent_id) return;
    endAgents(stateDir, [session], base, now, 'subagent finished');
    lib.syncPlan(root, stateDir, now);
    return;
  }

  if (kind === 'SessionEnd') {
    // the session and every subagent or worktree agent of it that has not ended yet
    const view = lib.reduce(lib.readEvents(stateDir, now), now);
    const keys = [sid, ...Object.values(view.sessions).filter(s => s.id !== sid && lib.rootOf(s.id) === sid && !s.ended).map(s => s.id)];
    endAgents(stateDir, keys, { ...base, session: sid, agent: lib.agentLabel(sid) }, now, 'session ended');
    lib.syncPlan(root, stateDir, now);
    return;
  }

  if (kind === 'PreToolUse') {
    if (isDeploy) {
      const r = lib.acquireLock(stateDir, DEPLOY_LOCK, { ...base, note: String(input.command).slice(0, 200) }, now);
      if (!r.ok) refuse(`The deployment is locked by ${r.holder.agent} (since ${ago(now - r.holder.at)}, expires in ${ago(r.holder.expiresAt - now)}): ${r.holder.note}\nWait for it to finish, then retry. Two deployments into the same target at once break each other.`);
      return;
    }
    // the plan files (PLAN.md and its sub-plans) are everybody's: never refused
    if (!rel || rel === 'PLAN.md' || (/(^|\/)PLAN\.md$/i.test(rel) && lib.isPlanFile(root, rel))) return;
    const view = lib.reduce(lib.readEvents(stateDir, now), now);
    for (const s of Object.values(view.sessions)) {
      // the agent itself and its family (a parent and its subagents) never block each other
      if (lib.related(s.id, session) || !s.alive) continue;
      const at = s.files.get(rel);
      if (at && now - at < lib.LEASE_MS && process.env.AGENTVIZ_ALLOW_SHARED_FILES !== '1') {
        refuse(`${rel} was changed ${ago(now - at)} ago by ${s.agent}, which is still working. Writing it now would mix two agents' changes in one file.\nCoordinate first: pick another task, or wait until ${s.agent} has finished (its claims are listed in PLAN.md).`);
      }
    }
    // claim first, then edit: a file of a component is only written by an agent that holds a task of that component
    if (REQUIRE_CLAIM === 'refuse') {
      const plan = planOf(root);
      const comps = lib.componentsOf(plan, rel);
      if (comps.length && !view.claims.some(c => lib.related(c.session, session) && comps.includes(c.component))) {
        const open = plan.tasks.filter(t => comps.includes(t.component) && t.status === 'pending').slice(0, 5).map(t => `  - #${t.id} ${t.title}`);
        const pf = planFileOf(plan, comps);
        refuse(`${rel} belongs to component #${comps.join(', #')}, and you hold no task of it. Claim before you edit: in ${pf} mark the task you are working on [~], add an indented "by: ${agent}" line under it, save ${pf}, then retry this edit.\n${open.length ? `Open tasks there:\n${open.join('\n')}\n` : 'No open task there: add one under that component first.\n'}${postToolHookMissing(root) ? 'If you did mark a task [~] and still land here: agentviz is not registered for PostToolUse in .claude/settings.json, so the claim is never recorded. Run `agentviz init` (or add the PostToolUse hook for Edit|Write|MultiEdit|NotebookEdit|Bash next to the PreToolUse one).\n' : ''}(AGENTVIZ_REQUIRE_CLAIM=warn only reminds after the edit.)`);
      }
    }
    return;
  }

  if (kind === 'PostToolUse') {
    if (isDeploy) lib.releaseLock(stateDir, DEPLOY_LOCK, session);
    // a shell command can change PLAN.md too (sed, a script): its status changes count like an Edit's; a sub-plan is a
    // plan file like PLAN.md
    const planChanged = rel === 'PLAN.md' || ev.tool_name === 'Bash' || (!!rel && /(^|\/)PLAN\.md$/i.test(rel) && lib.isPlanFile(root, rel));
    if (!rel && !planChanged) { lib.append(stateDir, { ...base, type: 'heartbeat' }); tell('PostToolUse', deliver(stateDir, session, now)); return; }
    const plan = planOf(root);
    const notes = [];
    let mine = () => false;
    if (planChanged) {
      // every task whose checkbox differs from the shared view is this session's status change
      const view = lib.reduce(lib.readEvents(stateDir, now), now);
      mine = editedBy(root, rel, ev.tool_name, input, agent);
      for (const t of plan.tasks) {
        // only the tasks this tool call wrote are this agent's changes; a sibling's fresh [~] or [x] elsewhere in the
        // plan is recorded by the sibling's own hook
        if (!mine(t)) continue;
        // a [~] whose by: line names another agent that is not this one's family is that agent's claim
        if (t.status === 'active' && t.by && !lib.sameAgent(t.by, agent) && Object.values(view.sessions).some(s => s.agent && lib.sameAgent(t.by, s.agent) && !lib.related(s.id, session))) continue;
        const shared = view.statuses[t.id];
        const before = shared ? shared.status : null;
        // an agent takes over the owner's claim (made on the board) by writing its own name on the by: line of the [~] task
        const takeover = t.status === 'active' && shared?.status === 'active' && String(shared.session).startsWith('human:') && !!t.by && !lib.sameAgent(t.by, shared.by);
        if ((before === t.status && !takeover) || (!shared && t.status !== 'active')) continue;
        if (t.status === 'active' && shared?.status === 'active' && !takeover && !lib.related(shared.session, session) && !String(shared.session).startsWith('human:')) {
          notes.push(`#${t.id} is already claimed by ${shared.by}; your [~] was not recorded. Pick another task or ask ${shared.by}'s owner.`);
          continue;
        }
        lib.append(stateDir, { ...base, type: 'status', task: t.id, component: t.component, status: t.status, prev: before || 'pending' });
      }
    } else {
      const components = lib.componentsOf(plan, rel);
      lib.append(stateDir, { ...base, type: 'touch', file: rel, components });
      const view = lib.reduce(lib.readEvents(stateDir, now), now);
      for (const c of view.claims.filter(x => !lib.related(x.session, session) && components.includes(x.component))) {
        notes.push(`${rel} belongs to #${c.component}, where ${c.by} holds #${c.task}. Keep to files that task does not need, or coordinate.`);
      }
      const mine = view.sessions[session];
      const family = Object.values(view.sessions).filter(s => lib.related(s.id, session));
      if (components.length && mine && !components.some(c => family.some(s => s.planned.has(c)))) {
        notes.push(`You changed ${rel} (#${components.join(', #')}) without a task of that component marked [~] by you in ${planFileOf(plan, components)}. Mark the task you are working on.`);
      }
    }
    lib.syncPlan(root, stateDir, now, { own: mine });
    const mail = deliver(stateDir, session, now);
    tell('PostToolUse', [[...new Set(notes)].join('\n'), mail].filter(Boolean).join('\n\n'));
  }
}

try { main(); } catch (e) {
  if (process.env.AGENTVIZ_DEBUG) process.stderr.write(`plan hook: ${e.stack}\n`);
}
