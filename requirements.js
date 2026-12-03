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
<!-- Why does this exist? What problem does it solve, what happens today without it? One use case per heading. -->

## 2. User persona
<!-- Who uses it? Role, what they do day to day, what they care about, how technical they are. -->

## 3. Input and output
<!-- Per use case: what goes in (source, format, example record), what comes out (target, format, example). -->

## 4. Technical information (optional)
<!-- Systems, APIs, services, auth, volumes, existing code or issues. "Don't know" is a valid answer. -->

## 5. Constraints and open questions
<!-- Deadlines, who must approve, what you are unsure about. -->

## 6. Done when
<!-- How do we know it works? Two or three observable checks. -->

---

## Example (delete me)

### Business goal and use case
Company X receives purchase orders as PDFs by e-mail and types them into its order system by hand: 20 minutes per order, frequent typos.
Use case 1: an order PDF arrives, the system creates the order and tells the clerk the result.

### User persona
Jane Doe, sales clerk at Company X. Works in the order system all day, not technical, wants to see only the orders that need her attention.

### Input and output
- Input: PDF by e-mail (one order per mail, sometimes several pages). Customer number and item list are in the text.
- Output: an order in the order system; a list "Orders needing review" with missing or doubtful fields; a confirmation mail to the customer.

### Technical information
The order system has a documented REST API; the mailbox is reachable over IMAP.

### Constraints and open questions
Live before the end of the quarter. Open: who maintains the customer number mapping?

### Done when
- 10 sample PDFs create 10 correct orders.
- A PDF with an unknown customer lands in the review list, not in the order system.
`;

const stripComments = s => s.replace(/<!--[\s\S]*?-->/g, '');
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
  return {
    title, sections, other, written, total: sections.length,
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

/** Writes the template, never over an existing file. */
function create(root) {
  const file = path.join(root, FILE);
  try { fs.writeFileSync(file, TEMPLATE, { flag: 'wx' }); } catch (e) {
    if (e.code === 'EEXIST') return { ok: false, error: `${FILE} exists already` };
    throw e;
  }
  return { ok: true, file: FILE };
}

module.exports = { FILE, SECTIONS, TEMPLATE, parse, read, create };
