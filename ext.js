'use strict';
/**
 * What other tools add to the board, and the documents next to the plans.
 *
 * A tool publishes a panel with `agentviz publish <name>` (JSON on stdin or from a file); it lands in
 * <state dir>/ext/<name>.json and the board shows it on the Tools page. The format is generic:
 *
 *   { "title": "Build", "tiles": [{ "label": "Tests", "value": "42", "detail": "all green", "tone": "ok" }],
 *     "lists": [{ "title": "Open items", "items": [{ "title": "...", "detail": "...", "status": "warn",
 *                                                    "file": "src/a.js", "line": 3, "url": "https://..." }] }] }
 *
 * tone and status: ok, warn, bad, info or none. Everything is cut to a sensible size, links are repository
 * paths or http(s) URLs only.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TONES = new Set(['ok', 'warn', 'bad', 'info']);
const str = (v, n) => (typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, n) : '');
const tone = v => (TONES.has(v) ? v : null);
const relFile = v => { const f = str(v, 300).replace(/\\/g, '/'); return f && !f.startsWith('/') && !/^[a-z]:/i.test(f) && !f.split('/').includes('..') ? f : null; };
const httpUrl = v => { const u = str(v, 500); return /^https?:\/\//i.test(u) ? u : null; };
const nameOf = n => String(n || '').toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

/** A panel as the board may show it; anything that does not fit is dropped. Null when nothing is left. */
function clean(raw, name) {
  if (!raw || typeof raw !== 'object') return null;
  const tiles = (Array.isArray(raw.tiles) ? raw.tiles : []).slice(0, 8)
    .map(t => ({ label: str(t?.label, 40), value: str(t?.value, 24), detail: str(t?.detail, 80), tone: tone(t?.tone) })).filter(t => t.label && t.value);
  const lists = (Array.isArray(raw.lists) ? raw.lists : []).slice(0, 6).map(l => ({
    title: str(l?.title, 60),
    items: (Array.isArray(l?.items) ? l.items : []).slice(0, 50).map(i => ({
      title: str(i?.title, 140), detail: str(i?.detail, 200), status: tone(i?.status),
      file: relFile(i?.file), line: Number.isInteger(i?.line) && i.line > 0 ? i.line : null, url: httpUrl(i?.url),
    })).filter(i => i.title),
  })).filter(l => l.title && l.items.length);
  if (!tiles.length && !lists.length) return null;
  return { name, title: str(raw.title, 60) || name, tiles, lists };
}

const dir = stateDir => path.join(stateDir, 'ext');

/** Writes a panel; returns what was kept. Throws with a reason the caller can print. */
function publish(stateDir, name, raw, now = Date.now()) {
  const id = nameOf(name);
  if (!id) throw new Error('give the panel a name: agentviz publish <name>');
  const panel = clean(raw, id);
  if (!panel) throw new Error('nothing to show: the panel needs tiles ({label, value}) or lists ({title, items})');
  panel.at = now;
  fs.mkdirSync(dir(stateDir), { recursive: true });
  const file = path.join(dir(stateDir), `${id}.json`), tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(panel)); fs.renameSync(tmp, file);
  return panel;
}

function remove(stateDir, name) {
  try { fs.unlinkSync(path.join(dir(stateDir), `${nameOf(name)}.json`)); return true; } catch { return false; }
}

/** All published panels, oldest name first. A damaged file is skipped. */
function read(stateDir) {
  let names = [];
  try { names = fs.readdirSync(dir(stateDir)).filter(f => f.endsWith('.json')).sort(); } catch { return []; }
  const out = [];
  for (const f of names) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir(stateDir), f), 'utf8'));
      const p = clean(raw, f.slice(0, -5));
      if (p) out.push({ ...p, at: Number(raw.at) || 0 });
    } catch { /* skip */ }
  }
  return out;
}

/** DESIGN.md files in the repository (tracked or not ignored), with their first heading. */
function designDocs(root) {
  const r = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (r.status !== 0) return [];
  return r.stdout.split('\0').filter(f => /(^|\/)design\.md$/i.test(f)).sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1)).slice(0, 50).map(f => {
    let title = '';
    try { title = (fs.readFileSync(path.join(root, f), 'utf8').match(/^#\s+(.+)$/m) || [])[1] || ''; } catch { /* unreadable */ }
    return { path: f, dir: path.posix.dirname(f) === '.' ? '' : path.posix.dirname(f), title: title.trim().slice(0, 100) };
  });
}

module.exports = { clean, publish, remove, read, designDocs, nameOf };
