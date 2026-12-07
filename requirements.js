'use strict';
/**
 * REQUIREMENTS.md: the idea in the developer's own words, before there is a plan. The board shows it, says which of
 * its sections are written and which are missing, and hands it to an agent for review or for planning. It never edits
 * the file; it only creates it from the template when there is none.
 *
 * The file follows a template of six sections (the same one the ASAPIO toolkit writes):
 *   1 Business goal and use case   2 User persona   3 Input and output   4 Technical information (optional)
 *   5 Constraints and open questions   6 Done when
 * A section counts as written when it holds text besides its HTML comment. A block headed "## Example" is the worked
 * sample of the template: it counts for nothing. Sections 1 and 3 written: ready for planning.
 *
 * Requirement ids make the idea traceable: a heading or list item that starts with an id (`### R1 Order PDF to order
 * (P1)`, `- **R3** (R1) Given ..., when ..., then ...`) defines it; tasks in PLAN.md name the ids they deliver on a
 * `meets: [R1, R3]` line. Requirements and checks are all R-numbers; the older UC, AC, FR, NFR and SC ids still count. `[OPEN: ...]` marks what is still undecided. The board shows which id is in the plan
 * and done, and which is not planned yet.
 */
const fs = require('fs');
const path = require('path');

const FILE = 'REQUIREMENTS.md';
const MAX_BYTES = 256e3;

const SECTIONS = [
  { n: 1, key: 'goal', title: 'Business goal and use case', match: /\b(goals?|use cases?|why|purpose)\b/i, required: true, ask: 'Why does this exist? What problem does it solve, and what happens today without it?' },
  { n: 2, key: 'persona', title: 'User persona', match: /\b(personas?|users?|who)\b/i, ask: 'Who uses it? Their role, what they do day to day, what they care about, how technical they are.' },
  { n: 3, key: 'io', title: 'Input and output', match: /\b(inputs?|outputs?)\b/i, required: true, ask: 'Per use case: what goes in (source, format, an example) and what comes out (target, format, an example)?' },
  { n: 4, key: 'tech', title: 'Technical information', match: /\b(technical|tech|technology)\b/i, optional: true, ask: 'Systems, APIs, services, authentication, volumes, existing code. "Don\'t know" is a valid answer.' },
  { n: 5, key: 'constraints', title: 'Constraints and open questions', match: /\b(constraints?|open questions?|risks?)\b/i, ask: 'Deadlines, who must approve, what you are unsure about.' },
  { n: 6, key: 'done', title: 'Done when', match: /\b(done|acceptance|success)\b/i, ask: 'How do we know it works? Two or three checks anyone can observe.' },
];

const TEMPLATE = `# Requirements: <title>

> Write down your idea in your own words. Rough is fine, gaps are fine: the review asks about what is missing.
> Think in this order: who needs it, what goes in, what comes out, what do we already know technically.
> Delete the "Example" block when you have written your own.

## 1. Business goal and use case
<!-- Why does this exist? What problem does it solve, what happens today without it?
     One requirement (use case) per heading with an id and a priority: ### R1 Short title (P1). Priority: P1 = must have, alone already worth having; P2 = should have; P3 = nice to have. -->

## 2. User persona
<!-- Who uses it? Role, what they do day to day, what they care about, how technical they are. -->

## 3. Input and output
<!-- Per use case: what goes in (source, format, example record), what comes out (target, format, example). -->

## 4. Technical information (optional)
<!-- Systems, APIs, services, auth, volumes, existing code or issues. "Don't know" is a valid answer. -->

## 5. Constraints and open questions
<!-- Deadlines, who must approve, what you are unsure about. Mark undecided points in any section with [OPEN: question]. -->

## 6. Done when
<!-- How do we know it works? Observable checks, each with its own id and the requirement it checks: - **R3** (R1) Given ..., when ..., then ... -->

---

## Example (delete me)

### Business goal and use case
Company X receives purchase orders as PDFs by e-mail and types them into its order system by hand: 20 minutes per order, frequent typos.

#### R1 Order PDF becomes an order (P1)
An order PDF arrives, the system creates the order and tells the clerk the result.

#### R2 Doubtful orders wait for review (P2)
An order with a missing or doubtful field goes to a review list instead of the order system.

### User persona
Jane Doe, sales clerk at Company X. Works in the order system all day, not technical, wants to see only the orders that need her attention.

### Input and output
- Input: PDF by e-mail (one order per mail, sometimes several pages). Customer number and item list are in the text.
- Output: an order in the order system; a list "Orders needing review" with missing or doubtful fields; a confirmation mail to the customer.

### Technical information
The order system has a documented REST API; the mailbox is reachable over IMAP.

### Constraints and open questions
Live before the end of the quarter. [OPEN: who maintains the customer number mapping?]

### Done when
- **R3** (R1) Given 10 sample PDFs, when they arrive by e-mail, then 10 correct orders exist.
- **R4** (R2) Given a PDF with an unknown customer, when it arrives, then it is in the review list and not in the order system.
`;

const stripComments = s => s.replace(/<!--[\s\S]*?-->/g, '');
/** An id defined at the start of a heading or a list item: `### R1 Title (P1)`, `- **R3** (R1) Given ...`, `- FR-3: ...`. Older prefixes (UC, AC, FR, NFR, SC) still count. */
const ID_RE = /^(?:#{2,5}\s+|\s*[-*+]\s+|\s*\d+[.)]\s+)(?:\*\*)?((?:UC|AC|FR|NFR|SC|R)-?\d+)(?:\*\*)?(?![\w-])[:.)\s-]*(.*)$/i;
const words = s => (s.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).length;

/** The file in parts: title, the six sections (line, words, written or not), other headings, the example block. */
function parse(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const title = (lines.find(l => /^#\s+\S/.test(l)) || '').replace(/^#\s+/, '').replace(/^requirements\s*:\s*/i, '').trim();
  // level-2 headings, outside fenced code
  const heads = [];
  let fence = false;
  lines.forEach((l, i) => { if (/^\s*(```|~~~)/.test(l)) fence = !fence; else if (!fence && /^##\s+\S/.test(l)) heads.push({ line: i + 1, text: l.replace(/^##\s+/, '').trim() }); });
  const bodyOf = k => { const from = heads[k].line, to = k + 1 < heads.length ? heads[k + 1].line - 1 : lines.length; return lines.slice(from, to).join('\n'); };
  const isExample = h => /^example\b/i.test(h.text);
  const exIdx = heads.findIndex(isExample);
  const taken = new Set();
  const sections = SECTIONS.map(def => {
    // by its words, never by its number alone: a file numbered its own way ("## 3. Scope") keeps its sections apart.
    // Of several headings that fit, the one with the template's number wins, else the first.
    const fits = heads.map((h, i) => i).filter(i => !taken.has(i) && !isExample(heads[i]) && def.match.test(heads[i].text.replace(/^\d+[.)]?\s*/, '')));
    const k = fits.find(i => new RegExp(`^${def.n}[.)]?\\s`).test(heads[i].text)) ?? (fits.length ? fits[0] : -1);
    if (k >= 0) taken.add(k);
    const body = k >= 0 ? stripComments(bodyOf(k)).replace(/^\s*---\s*$/gm, '').trim() : '';
    const n = words(body);
    return { n: def.n, key: def.key, title: def.title, heading: k >= 0 ? heads[k].text : null, line: k >= 0 ? heads[k].line : null, words: n, written: n > 0, required: !!def.required, optional: !!def.optional, ask: def.ask };
  });
  const other = heads.filter((h, i) => !taken.has(i) && !isExample(h)).map(h => ({ title: h.text, line: h.line }));
  const written = sections.filter(x => x.written).length;
  // requirement ids and open points, outside fenced code, comments and the worked example
  const exFrom = exIdx >= 0 ? heads[exIdx].line : Infinity;
  const exTo = exIdx >= 0 && exIdx + 1 < heads.length ? heads[exIdx + 1].line : Infinity;
  const ids = [], open = [], seen = new Set();
  fence = false;
  let comment = false;
  lines.forEach((raw, i) => {
    if (/^\s*(```|~~~)/.test(raw)) { fence = !fence; return; }
    const n = i + 1;
    if (fence || (n >= exFrom && n < exTo)) return;
    // comments out, also when they span lines
    let l = '';
    for (let rest = raw; rest;) {
      if (comment) { const e = rest.indexOf('-->'); if (e < 0) { rest = ''; } else { comment = false; rest = rest.slice(e + 3); } }
      else { const s = rest.indexOf('<!--'); if (s < 0) { l += rest; rest = ''; } else { l += rest.slice(0, s); comment = true; rest = rest.slice(s + 4); } }
    }
    if (!l.trim()) return;
    const m = l.match(ID_RE);
    if (m) {
      const id = m[1].toUpperCase().replace('-', '');
      if (!seen.has(id)) { seen.add(id); const rest = m[2].trim(); const p = rest.match(/\(P(\d)\)|\bP(\d)\b/); ids.push({ id, kind: id.replace(/\d+$/, ''), text: rest.replace(/\*\*/g, '').trim(), priority: p ? Number(p[1] || p[2]) : null, line: n }); }
    }
    for (const o of l.matchAll(/\[OPEN(?::\s*([^\]]*))?\]/gi)) open.push({ text: (o[1] || '').trim(), line: n });
  });
  return {
    title, sections, other, written, total: sections.length, ids, open,
    example: exIdx >= 0 ? { line: heads[exIdx].line } : null,
    ready: sections.filter(x => x.required).every(x => x.written),
  };
}

/** REQUIREMENTS.md of a repository for the board; the template when there is none. */
function read(root) {
  const file = path.join(root, FILE);
  let st;
  try { st = fs.statSync(file); } catch { return { file: FILE, exists: false, template: TEMPLATE }; }
  if (!st.isFile()) return { file: FILE, exists: false, template: TEMPLATE };
  let text = fs.readFileSync(file, 'utf8');
  const cut = text.length > MAX_BYTES;
  if (cut) text = text.slice(0, MAX_BYTES);
  return { file: FILE, exists: true, at: st.mtimeMs, cut, markdown: text, ...parse(text) };
}

/**
 * Each requirement id with the tasks that name it on their `meets:` line: planned (some task), done (all of its tasks
 * done), or not planned. Ids the tasks name that REQUIREMENTS.md does not define are listed as unknown.
 */
function trace(rq, tasks) {
  if (!rq?.exists || !rq.ids) return rq;
  const pub = t => ({ id: t.id, title: t.title, status: t.status, plan: t.plan || null, line: t.line });
  const ids = rq.ids.map(r => {
    const ts = tasks.filter(t => (t.meets || []).includes(r.id)).map(pub);
    return { ...r, tasks: ts, state: !ts.length ? 'unplanned' : ts.every(t => t.status === 'done') ? 'done' : 'planned' };
  });
  const known = new Set(rq.ids.map(r => r.id));
  const unknown = [...new Set(tasks.flatMap(t => (t.meets || []).filter(x => !known.has(x))))];
  const count = k => ids.filter(r => r.state === k).length;
  return { ...rq, ids, unknown, coverage: { total: ids.length, done: count('done'), planned: count('planned'), unplanned: count('unplanned') } };
}

/** Writes the template, never over an existing file. */
function create(root) {
  const file = path.join(root, FILE);
  try { fs.writeFileSync(file, TEMPLATE, { flag: 'wx' }); } catch (e) {
    if (e.code === 'EEXIST') return { ok: false, error: `${FILE} exists already` };
    throw e;
  }
  return { ok: true, file: FILE };
}

module.exports = { FILE, SECTIONS, TEMPLATE, parse, read, create, trace };
