'use strict';
/**
 * The agents' side of the inbox (inbox.js), called from a shell inside a Claude Code session:
 *
 *   agentviz note "<text>"  tells other agents what they need     [--component id] [--task id] [--file path]
 *                           [--to <agent>|all] [--type interface|decision|warning|handoff|info]
 *   agentviz note --done <id>   a note or question needs no more attention
 *   agentviz ask "<text>"   asks your person without stopping      [--options "A,B"] [--task id] [--component id]
 *                           [--wait [5m]] blocks until the answer comes (at most 9 minutes)
 *   agentviz notes          what concerns you, newest first         [--all] [--json]
 *
 * The sender is the Claude Code session (CLAUDE_CODE_SESSION_ID); outside Claude Code it is the person at the terminal.
 */
const os = require('os');
const lib = require('./lib');
const inbox = require('./inbox');

function opt(args, name) {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, v !== undefined && !String(v).startsWith('--') ? 2 : 1);
  return v !== undefined && !String(v).startsWith('--') ? v : true;
}

function sender() {
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  if (sid) return { session: sid, agent: lib.agentLabel(sid) };
  return { session: `human:${os.userInfo().username || 'you'}`.replace(/[^a-z0-9:_-]/gi, '_'), agent: 'your person (terminal)' };
}

const fail = msg => { console.error(`agentviz: ${msg}`); process.exit(1); };
const ms = v => { const m = String(v).match(/^(\d+(?:\.\d+)?)\s*(s|m|min)?$/i); if (!m) return 5 * 60e3; return Number(m[1]) * (/^s$/i.test(m[2] || 'm') ? 1e3 : 60e3); };

function note(args, loc, now) {
  const done = opt(args, '--done');
  const from = sender();
  if (done) { inbox.markDone(loc.stateDir, String(done), from, now); console.log(`marked ${done} done`); return; }
  let component = opt(args, '--component'), task = opt(args, '--task');
  const file = opt(args, '--file'), to = opt(args, '--to'), type = opt(args, '--type');
  const text = args.join(' ');
  if (!text) fail('agentviz note "<text>" [--component id] [--task id] [--file path] [--to agent|all] [--type interface|decision|warning|handoff|info]');
  let plan = null;
  try { plan = lib.loadPlans(loc.root); } catch { /* no plan */ }
  if (task && !component && plan) component = plan.tasks.find(t => t.id === task)?.component;
  if (file && !component && plan) component = lib.componentsOf(plan, lib.relPath(loc.root, require('path').resolve(String(file))) || String(file))[0];
  if (!component && !task && !to) {
    // about the work the sender holds, when that is one component
    const claims = lib.reduce(lib.readEvents(loc.stateDir, now), now).claims.filter(c => lib.related(c.session, from.session));
    const comps = [...new Set(claims.map(c => c.component).filter(Boolean))];
    if (comps.length === 1) component = comps[0];
  }
  const r = inbox.post(loc.stateDir, { kind: 'note', text, from, to: to === true ? null : to, component, task, file, type }, now);
  const who = r.to === 'all' || (!r.to && !r.component && !r.task) ? 'every agent' : [r.to, r.task && `#${r.task}`, r.component && `#${r.component}`].filter(Boolean).join(', ');
  console.log(`note ${r.id} for ${who}`);
}

async function ask(args, loc, now) {
  const wait = opt(args, '--wait'), options = opt(args, '--options');
  const task = opt(args, '--task'), component = opt(args, '--component');
  const text = args.join(' ');
  if (!text) fail('agentviz ask "<question>" [--options "A,B"] [--task id] [--wait 5m]');
  const from = sender();
  const r = inbox.post(loc.stateDir, { kind: 'ask', text, from, to: 'human', task, component, options: typeof options === 'string' ? options.split(',') : null }, now);
  if (!wait) { console.log(`question ${r.id} is on the board; the answer reaches you through the hooks. Go on with other work meanwhile.`); return; }
  const until = Date.now() + Math.min(ms(wait === true ? '5m' : wait), 9 * 60e3);
  console.log(`question ${r.id} is on the board; waiting for the answer…`);
  while (Date.now() < until) {
    await new Promise(res => setTimeout(res, 2000));
    const all = inbox.readAll(loc.stateDir);
    const a = all.find(x => x.kind === 'answer' && x.re === r.id);
    if (a) { inbox.markDelivered(loc.stateDir, from.session, [a.id]); console.log(`Answer from your person: ${a.text}`); return; }
    if (all.some(x => x.kind === 'done' && x.re === r.id)) { console.log('Your person closed the question without an answer.'); return; }
  }
  console.log(`No answer yet. Question ${r.id} stays on the board; the answer reaches you through the hooks.`);
}

function notes(args, loc, now) {
  const all = !!opt(args, '--all'), json = !!opt(args, '--json');
  const recs = inbox.readAll(loc.stateDir, now);
  const rv = lib.reduce(lib.readEvents(loc.stateDir, now), now);
  const me = sender();
  const v = inbox.view(recs, rv);
  const mine = m => all || inbox.concerns(m, me.session, rv) || lib.related(m.from.session, me.session);
  const out = { questions: v.questions.filter(q => all || lib.related(q.from.session, me.session)), directives: v.directives.filter(mine), notes: v.notes.filter(mine) };
  if (json) { console.log(JSON.stringify(out, null, 2)); return; }
  const when = t => new Date(t).toLocaleString();
  const lines = [];
  for (const d of out.directives) lines.push(`[${d.id}] ${when(d.at)} from your person: ${d.text}`);
  for (const q of out.questions) lines.push(`[${q.id}] ${when(q.at)} question${q.from.session === me.session ? '' : ' of ' + q.from.agent}: ${q.text}\n        ${q.answer ? 'answer: ' + q.answer.text : q.done ? 'closed' : 'no answer yet'}`);
  for (const n of out.notes) lines.push(`[${n.id}] ${when(n.at)} ${n.type} note from ${n.from.agent}${n.component ? ' #' + n.component : ''}${n.done ? ' (done)' : ''}: ${n.text}`);
  console.log(lines.join('\n') || 'Nothing in the inbox for you.');
}

async function main(cmd) {
  const args = process.argv.slice(2);
  const loc = lib.locate(process.cwd());
  if (!loc) fail('not inside a git repository');
  const now = Date.now();
  try {
    if (cmd === 'note') note(args, loc, now);
    else if (cmd === 'ask') await ask(args, loc, now);
    else notes(args, loc, now);
  } catch (e) { fail(e.message); }
}

module.exports = { main };
