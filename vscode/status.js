'use strict';
// Pure helpers for the AgentViz extension: no vscode API here, so node:test can run them without VS Code.

const LIVE = new Set(['active', 'open']);
const RESTING = new Set(['waiting', 'idle']);
const PROMPT_MAX = 5000;
const SHORTENED = '(brief shortened)';

/** An agent's short id as the board shows it: "#e46e" for "claude#e46e", "#a4dd" for "claude#e46e › a4dd". */
const idOf = agent => { const m = /[#›]\s*([^#›\s]+)\s*$/.exec(String(agent || '')); return m ? `#${m[1]}` : ''; };
/** Name and id, as the board shows them: a session by its title, a subagent by its brief (else its type). */
function nameOf(s) {
  if (!s) return 'An agent';
  const sub = !!s.parent || String(s.agent || '').includes('›');
  const name = sub ? s.description || s.subagentType : s.name;
  return [name, idOf(s.agent)].filter(Boolean).join(' ') || s.agent || s.id || 'An agent';
}
const kindOf = s => (s && s.activity && s.activity.kind) || null;
const live = s => !!s && LIVE.has(s.state);

/** An agent works when its session is up and it is not waiting for its person or idle. */
function works(s) {
  const k = kindOf(s);
  return live(s) && !!k && !RESTING.has(k);
}

/**
 * The agents that work right now. A session whose subagents work counts through its subagents, not itself:
 * one agent delegating to three subagents is three agents at work.
 */
function working(state) {
  const sessions = (state && Array.isArray(state.sessions)) ? state.sessions : [];
  const hasWorkingChild = new Set(sessions.filter(s => s.parent && works(s)).map(s => s.parent));
  return sessions.filter(s => works(s) && !hasWorkingChild.has(s.id));
}

/**
 * The agents that wait for their person. The board decides (state.attention.waiting: it leaves out a lead whose
 * subagents still work). Without that list: sessions that are up with activity.kind 'waiting' (keyed by session id),
 * with the text from a list state.attention where there is one, and its entries without such a session.
 */
function waiting(state) {
  const sessions = (state && Array.isArray(state.sessions)) ? state.sessions : [];
  const att = state && state.attention;
  if (att && Array.isArray(att.waiting)) {
    return att.waiting.filter(Boolean).map(a => {
      const s = sessions.find(x => x.agent === a.agent);
      return { key: `agent:${a.agent}`, id: s ? s.id : a.session || null, agent: a.agent, name: nameOf(s || a), text: a.text || '' };
    });
  }
  const attention = Array.isArray(att) ? att : [];
  const out = [];
  const seen = new Set();
  for (const s of sessions) {
    if (!live(s) || kindOf(s) !== 'waiting') continue;
    const a = attention.find(x => x && (x.agent === s.agent || x.agent === s.id));
    if (a) seen.add(a);
    out.push({ key: `session:${s.id}`, id: s.id, agent: s.agent, name: (a && a.name) || nameOf(s), text: (a && a.text) || (s.activity && s.activity.text) || '' });
  }
  for (const a of attention) {
    if (!a || seen.has(a)) continue;
    out.push({ key: `attention:${a.agent || a.name}:${a.since || ''}`, id: null, agent: a.agent, name: a.name || a.agent || 'An agent', text: a.text || '' });
  }
  return out;
}

/** The waiters that were not waiting at the last poll. `prev` is the Set of keys returned as `keys` last time. */
function newlyWaiting(prev, state) {
  const now = waiting(state);
  const keys = new Set(now.map(w => w.key));
  return { fresh: prev ? now.filter(w => !prev.has(w.key)) : now, keys };
}

/** The agents' open questions on the board's Inbox: [{ id, from, text }]. */
function questions(state) {
  const qs = state && state.inbox && Array.isArray(state.inbox.questions) ? state.inbox.questions : [];
  return qs.filter(q => q && !q.answer && !q.done).map(q => ({ id: String(q.id), from: String(q.from && q.from.agent || 'an agent'), text: String(q.text || '') }));
}

/** Questions that were not open at the last poll. `prev` is the Set of ids returned as `ids` last time. */
function newQuestions(prev, state) {
  const now = questions(state);
  return { fresh: prev ? now.filter(q => !prev.has(q.id)) : now, ids: new Set(now.map(q => q.id)) };
}

/** The notification line for a new question. */
function questionMessage(q) {
  const t = q.text.replace(/\s+/g, ' ').trim();
  return `${q.from} asks: ${t.length > 200 ? `${t.slice(0, 199)}…` : t}`;
}

/** The status bar: text and tooltip from a /api/state answer (null while the server is not up). */
function statusOf(state) {
  if (!state) return { text: '$(circle-outline) AgentViz', tooltip: 'AgentViz: the board is not running', working: 0, waiting: 0, questions: 0 };
  const w = working(state).length;
  const ws = waiting(state);
  const parts = [];
  if (w) parts.push(`${w} working`);
  if (ws.length) parts.push(`${ws.length} ${ws.length === 1 ? 'waits' : 'wait'} for you`);
  const qs = questions(state);
  if (qs.length) parts.push(`${qs.length} ${qs.length === 1 ? 'question' : 'questions'}`);
  const text = parts.length ? `$(pulse) ${parts.join(', ')}` : '$(circle-outline) AgentViz';
  const sum = state.summary || {};
  const total = Number(sum.total) || 0;
  const done = Number(sum.done) || 0;
  const lines = [`AgentViz: ${state.repo || 'repository'}`];
  lines.push(total ? `Plan: ${done}/${total} done (${Math.round((done / total) * 100)}%)` : 'Plan: no tasks yet');
  lines.push(`${w} working`);
  if (ws.length) lines.push(`Waiting for you: ${ws.map(x => x.name).join(', ')}`);
  if (qs.length) lines.push(`Open questions on the Inbox: ${qs.length}`);
  lines.push('Click to open the board');
  return { text, tooltip: lines.join('\n'), working: w, waiting: ws.length, questions: qs.length };
}

/** The notification line for an agent that starts waiting. */
function waitMessage(w) {
  const text = String(w.text || '').replace(/\s+/g, ' ').trim();
  return text ? `${w.name} waits for you: ${text.length > 200 ? `${text.slice(0, 199)}…` : text}` : `${w.name} waits for you.`;
}

/**
 * A prompt for the Claude Code URI handler: at most `max` characters. A longer one is cut at the last line break
 * that fits and ends with a line "(brief shortened)".
 */
function truncatePrompt(prompt, max = PROMPT_MAX) {
  const p = String(prompt == null ? '' : prompt);
  if (p.length <= max) return p;
  const tail = `\n${SHORTENED}`;
  const room = Math.max(0, max - tail.length);
  let cut = p.slice(0, room);
  const nl = cut.lastIndexOf('\n');
  if (nl > 0) cut = cut.slice(0, nl);
  return `${cut.replace(/\s+$/, '')}${tail}`;
}

/** The board URL from a line of `agentviz board` output (`agentviz · <repo> · http://localhost:<port>`). */
function parseBoardUrl(line) {
  const m = /(https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+)/.exec(String(line || ''));
  return m ? m[1] : null;
}

/** A repository-relative path (forward slashes) as safe path segments, or null if it leaves the repository. */
function repoSegments(rel) {
  const p = String(rel || '').replace(/\\/g, '/');
  if (!p || p.startsWith('/') || /^[a-z]:/i.test(p)) return null;
  const segs = p.split('/').filter(s => s && s !== '.');
  if (!segs.length || segs.includes('..')) return null;
  return segs;
}

module.exports = { works, working, waiting, newlyWaiting, questions, newQuestions, questionMessage, statusOf, waitMessage, truncatePrompt, parseBoardUrl, repoSegments, PROMPT_MAX, SHORTENED };
