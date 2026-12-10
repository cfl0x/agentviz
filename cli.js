#!/usr/bin/env node
'use strict';
/**
 * agentviz - see what your coding agents actually do: the plan convention for parallel agents, as one command for any git repository.
 *
 *   agentviz setup    the one step: copies agentviz into <repo>/.agentviz (committed with the repository, so the whole
 *                      team has it), runs init from there and opens the board           [--no-board] [--port n]
 *                      npx -y github:cfl0x/agentviz setup
 *   agentviz update   to the newest GitHub release, or a named one       [version] [--check] [--dry-run]
 *   agentviz uninstall  takes it out of the repository again (PLAN.md stays)  [--dry-run]
 *   agentviz init     writes the convention into CLAUDE.md and AGENTS.md, a PLAN.md skeleton when none exists, the
 *                      Claude Code hooks into .claude/settings.json and the npm scripts into package.json (when present)
 *   agentviz board    the live view (agentviz/board.js)         [--port n] [--open] [--tests]
 *   agentviz check    the evidence and claims check (check.js)      [--write] [--tests] [--json]
 *   agentviz advise   does this plan qualify for multi-agent work? verdict, number of agents, lanes (advise.js)   [--json]
 *   agentviz publish  a tool's panel on the board's Tools page (ext.js)    <name> [file] [--remove]
 *   agentviz note / ask / notes   notes between agents, questions to the person (talk.js, inbox.js)
 *   agentviz hook     the Claude Code hook entry point (hook.js); registered by init, not called by hand
 *
 * Everything depends only on PLAN.md and git, nothing on this repository, so the folder can be copied, installed
 * (`npm install -g <folder>`) or run with npx from a clone. The hooks always call the copy in <repo>/.agentviz through
 * $CLAUDE_PROJECT_DIR, so .claude/settings.json works in every clone; `init` from elsewhere copies agentviz there first.
 */
const fs = require('fs');
const path = require('path');

const [cmd, ...rest] = process.argv.slice(2);
process.argv = [process.argv[0], process.argv[1], ...rest];

const { CONVENTION, PARALLEL } = require('./convention');
const SKELETON = `# <project>

Map of the codebase. Components are parts one agent can own for a session; every [x] names its evidence on the tech: line.

## Set up the project {#setup}
tech: scaffolding
files: [**]
- [ ] Describe the first component {#setup-first}
  from: agent

## decisions
- ${new Date().toISOString().slice(0, 10)}: PLAN.md created by agentviz init; backfill it from the code before trusting any status.
`;

function upsertSection(file, marker, text) {
  let s = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (s.includes(marker)) {
    // agentviz owns this section: bring it up to date, up to the next heading of the same level
    const start = s.indexOf(marker), next = s.indexOf('\n## ', start + marker.length);
    const end = next < 0 ? s.length : next;
    if (s.slice(start, end).trim() === text.trim()) return false;
    fs.writeFileSync(file, s.slice(0, start) + text.trim() + '\n' + (next < 0 ? '' : s.slice(end)));
    return true;
  }
  fs.writeFileSync(file, (s ? s.replace(/\s*$/, '\n\n') : '') + text);
  return true;
}

/**
 * The one-step setup. A copy inside the repository keeps the hooks working: they point at
 * $CLAUDE_PROJECT_DIR/.agentviz/hook.js, which neither a cleaned npx cache nor a missing global install can break, and
 * every clone of the repository has it. Running setup again updates the copy.
 */
/**
 * agentviz uninstall [--dry-run]: takes agentviz out of this repository, the reverse of setup / init:
 *   .claude/settings.json   the agentviz hooks (other hooks stay; empty groups and events go)
 *   CLAUDE.md, AGENTS.md    the two sections init added (a file that held nothing else goes)
 *   package.json            the plan:* scripts that call agentviz
 *   .agentviz/              the copy setup made
 *   <git common dir>/agentviz/   the shared state: events, claims, locks, briefs
 * PLAN.md stays: it is the owner's plan, not agentviz's. A global install is removed with npm uninstall -g agentviz.
 */
function uninstall() {
  const lib = require('./lib');
  const loc = lib.locate(process.cwd());
  if (!loc) { console.error('agentviz uninstall: run it inside a git repository'); process.exit(2); }
  const dry = process.argv.includes('--dry-run');
  const root = loc.root;
  const out = [];
  const write = (file, text, what) => { out.push(what); if (!dry) fs.writeFileSync(file, text); };
  const remove = (p, what) => { if (!fs.existsSync(p)) return; out.push(what); if (!dry) fs.rmSync(p, { recursive: true, force: true }); };

  const settingsPath = path.join(root, '.claude', 'settings.json');
  try {
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    let n = 0;
    const ours = isOurHook;
    for (const [ev, groups] of Object.entries(settings.hooks || {})) {
      const kept = (groups || []).map(g => { const hs = (g.hooks || []).filter(x => !(ours(x) && ++n)); return { ...g, hooks: hs }; }).filter(g => g.hooks.length);
      if (kept.length) settings.hooks[ev] = kept; else delete settings.hooks[ev];
    }
    if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
    if (n) write(settingsPath, JSON.stringify(settings, null, 2) + '\n', `.claude/settings.json: ${n} agentviz hook${n === 1 ? '' : 's'} removed`);
  } catch { /* no settings */ }

  for (const f of ['CLAUDE.md', 'AGENTS.md']) {
    const p = path.join(root, f);
    let text; try { text = fs.readFileSync(p, 'utf8'); } catch { continue; }
    // a section runs from its heading to the next heading of the same or a higher level
    const cut = (t, heading) => { const i = t.indexOf(heading); if (i < 0) return t; const rest = t.slice(i + heading.length); const j = rest.search(/\n#{1,2} /); return t.slice(0, i).replace(/\s*$/, '\n') + (j < 0 ? '' : rest.slice(j + 1)); };
    const next = cut(cut(text, '## agentviz plan convention'), '## Working in parallel (this repository)');
    if (next === text) continue;
    if (!next.trim()) remove(p, `${f}: removed (it held only the agentviz convention)`);
    else write(p, next.replace(/\n{3,}/g, '\n\n'), `${f}: the agentviz convention removed`);
  }

  const pkgPath = path.join(root, 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const gone = Object.keys(pkg.scripts || {}).filter(k => /^plan:/.test(k) && /agentviz/.test(pkg.scripts[k]));
    for (const k of gone) delete pkg.scripts[k];
    if (gone.length) write(pkgPath, JSON.stringify(pkg, null, 2) + '\n', `package.json: scripts ${gone.join(', ')} removed`);
  } catch { /* no package.json */ }

  remove(path.join(root, '.agentviz'), '.agentviz/: the copy removed');
  remove(loc.stateDir, `${path.relative(root, loc.stateDir).split(path.sep).join('/') || loc.stateDir}: the shared agent state removed`);

  console.log((out.length ? out.join('\n') : 'nothing to remove: agentviz is not installed here') + (dry ? '\n(dry run: nothing changed)' : ''));
  console.log('PLAN.md stays: it is your plan.' + (path.resolve(__dirname).toLowerCase().startsWith(path.join(root, '.agentviz').toLowerCase()) ? '' : ' To remove a global install as well: npm uninstall -g agentviz'));
}

/**
 * agentviz update [version] [--check] [--dry-run]: brings this repository's copy (or the global install) to the newest
 * release on GitHub, or to the version named. A copy in <repo>/.agentviz is replaced by running that release's setup;
 * a global install is reinstalled from GitHub and then runs init here. --check only says whether a newer release
 * exists; --dry-run prints the commands instead of running them.
 */
async function update() {
  const { spawnSync } = require('child_process');
  const pkg = require('./package.json');
  const slug = (pkg.repository?.url || '').match(/github\.com[/:](.+?)(?:\.git)?$/)?.[1] || 'cfl0x/agentviz';
  const args = process.argv.slice(2);
  const dry = args.includes('--dry-run'), checkOnly = args.includes('--check');
  let want = args.find(a => !a.startsWith('--'));
  if (!want) {
    try {
      const r = await fetch(`https://api.github.com/repos/${slug}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'agentviz' } });
      if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
      want = (await r.json()).tag_name;
    } catch (e) { console.error(`agentviz update: could not ask GitHub for the newest release (${e.message}). Name the version: agentviz update 1.1.0`); process.exit(1); }
  }
  const tag = want.startsWith('v') ? want : `v${want}`;
  const newer = (a, b) => { const p = s => s.replace(/^v/, '').split('.').map(Number); const [x, y] = [p(a), p(b)]; for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
  console.log(`agentviz ${pkg.version} here; ${args.find(a => !a.startsWith('--')) ? 'asked for' : 'newest release'} ${tag}`);
  if (checkOnly) { console.log(newer(tag, pkg.version) ? `An update is available: agentviz update` : 'Up to date.'); return; }
  if (!newer(tag, pkg.version) && !args.find(a => !a.startsWith('--'))) { console.log('Up to date.'); return; }
  const lib = require('./lib');
  const loc = lib.locate(process.cwd());
  // the repository's own copy is what an update replaces, whichever agentviz runs it (the plugin's, a global one): a
  // global install plus init would point the repository's hooks at a path that exists only on this machine
  const vendored = loc && (path.resolve(__dirname).toLowerCase() === path.join(loc.root, '.agentviz').toLowerCase() || fs.existsSync(path.join(loc.root, '.agentviz', 'cli.js')));
  const steps = vendored || !loc
    ? [['npx', ['-y', `github:${slug}#${tag}`, 'setup', '--no-board']]]
    : [['npm', ['install', '-g', `github:${slug}#${tag}`]], ['agentviz', ['init']]];
  if (!loc && !vendored) steps.splice(0, steps.length, ['npm', ['install', '-g', `github:${slug}#${tag}`]]);
  for (const [cmd, a] of steps) {
    console.log(`> ${cmd} ${a.join(' ')}`);
    if (dry) continue;
    const r = spawnSync(cmd, a, { cwd: process.cwd(), stdio: 'inherit', shell: process.platform === 'win32' });
    if (r.status) { console.error(`agentviz update: ${cmd} failed`); process.exit(r.status || 1); }
  }
  if (!dry) console.log(vendored ? `\n.agentviz/ is now ${tag}. Commit it, so the team gets it too; restart a running board.` : `\nagentviz is now ${tag}; restart a running board.`);
}

/** An agentviz hook entry in settings.json: its command names agentviz and hook.js (another tool's `cf-route-hook.js` is not one). */
const isOurHook = x => /agentviz/i.test(x.command || '') && /hook\.js/.test(x.command || '');

/** JSON text as the file had it: indent 2, and the line ending `before` used (LF when there was no file). */
function jsonLike(obj, before) {
  const eol = /\r\n/.test(before || '') ? '\r\n' : '\n';
  return JSON.stringify(obj, null, 2).replace(/\n/g, eol) + eol;
}

/**
 * Adds entries to the "scripts" object of package.json text without reformatting the rest of the file: a one-line change
 * in the user's diff instead of the whole file. Null when the block is not a plain multi-line object (the caller then
 * falls back to rewriting the JSON).
 */
function addScriptsText(text, add) {
  const m = /"scripts"\s*:\s*\{/.exec(text);
  if (!m) return null;
  const start = m.index + m[0].length;
  let i = start, depth = 1, inStr = false;
  for (; i < text.length && depth; i++) {
    const c = text[i];
    if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; }
    else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') depth--;
  }
  if (depth) return null;
  const close = i - 1;
  const body = text.slice(start, close);
  const indent = /\r?\n([ \t]+)"/.exec(body)?.[1];
  if (!indent) return null;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const closingIndent = /([ \t]*)$/.exec(body)[1];
  const entries = Object.entries(add).map(([k, v]) => `${indent}${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',' + eol);
  const out = text.slice(0, start) + body.replace(/\s+$/, '') + ',' + eol + entries + eol + closingIndent + text.slice(close);
  try { const s = JSON.parse(out).scripts; if (Object.keys(add).every(k => s && s[k] === add[k])) return out; } catch { /* fall through */ }
  return null;
}

/** Copies this agentviz into <root>/.agentviz (nothing when it runs from there) and returns that folder. */
function copyInto(root) {
  const { spawnSync } = require('child_process');
  const here = path.resolve(__dirname);
  const dest = path.join(root, '.agentviz');
  const pkg = require('./package.json');
  if (path.resolve(dest).toLowerCase() !== here.toLowerCase()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const f of [...new Set([...pkg.files, 'package.json'])]) fs.copyFileSync(path.join(here, f), path.join(dest, f));
    // the hooks run .agentviz/hook.js: a clone has them only when the folder is committed, otherwise it runs setup once
    const ignored = spawnSync('git', ['check-ignore', '-q', dest], { cwd: root }).status === 0;
    console.log(`.agentviz/: agentviz ${pkg.version} copied into the repository (${ignored ? 'it is gitignored here: every clone runs `agentviz setup` once for the hooks to work' : 'commit it, so every clone has the hooks'})`);
  }
  return dest;
}

function setup() {
  const lib = require('./lib');
  const { spawnSync } = require('child_process');
  const loc = lib.locate(process.cwd());
  if (!loc) { console.error('agentviz setup: run it inside a git repository'); process.exit(2); }
  const dest = copyInto(loc.root);
  const cli = path.join(dest, 'cli.js');
  const r = spawnSync(process.execPath, [cli, 'init'], { cwd: process.cwd(), stdio: 'inherit' });
  if (r.status) process.exit(r.status);
  if (process.argv.includes('--no-board')) return;
  const port = process.argv.includes('--port') ? ['--port', process.argv[process.argv.indexOf('--port') + 1]] : [];
  console.log('\nStarting the board (Ctrl+C stops it; start it again with `node .agentviz/cli.js board --open`).');
  spawnSync(process.execPath, [cli, 'board', '--open', ...port], { cwd: process.cwd(), stdio: 'inherit' });
}

function init() {
  const lib = require('./lib');
  const loc = lib.locate(process.cwd());
  if (!loc) { console.error('agentviz init: run it inside a git repository'); process.exit(2); }
  const root = loc.root;
  const here = path.resolve(__dirname);
  const rel = path.relative(root, here).split(path.sep).join('/');
  const inside = rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  // the hooks always call a copy inside the repository through $CLAUDE_PROJECT_DIR: .claude/settings.json is shared, so a
  // path of this machine (a global install, the npx cache, a plugin's folder) would break every other clone.
  // A plugin that bundles agentviz registers the hooks itself: then the repository needs none, unless it has its own copy.
  const plugin = !inside && fs.existsSync(path.join(here, '..', '.claude-plugin', 'plugin.json'));
  // the repository's settings may already call .agentviz/ (often gitignored: a fresh clone lacks the copy): then it gets one
  let calls = false;
  try { calls = Object.values(JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.json'), 'utf8')).hooks || {}).flat().flatMap(g => g?.hooks || []).some(x => isOurHook(x) && /\.agentviz[\\/]hook\.js/.test(x.command || '')); } catch { /* none */ }
  let ownCopy = fs.existsSync(path.join(root, '.agentviz', 'hook.js'));
  if (!inside && !ownCopy && (!plugin || calls)) { copyInto(root); ownCopy = true; }
  const hookRel = inside ? rel : '.agentviz';
  const hookCmd = `node "$CLAUDE_PROJECT_DIR/${hookRel}/hook.js"`;
  const withHooks = inside || ownCopy || !plugin;
  const out = [];
  for (const f of ['CLAUDE.md', 'AGENTS.md']) {
    if (upsertSection(path.join(root, f), '## agentviz plan convention', CONVENTION)) out.push(`${f}: convention added`);
    if (upsertSection(path.join(root, f), '## Working in parallel', PARALLEL)) out.push(`${f}: parallel rules added`);
  }
  const plan = path.join(root, 'PLAN.md');
  // sub-plans in subfolders are a plan already: no skeleton next to them
  if (!fs.existsSync(plan) && !lib.loadPlans(root).plans.some(p => !p.missing)) { fs.writeFileSync(plan, SKELETON.replace('<project>', path.basename(root))); out.push('PLAN.md: skeleton written - backfill it from the code'); }
  const settingsPath = path.join(root, '.claude', 'settings.json');
  let settings = {}, settingsText = '';
  try { settingsText = fs.readFileSync(settingsPath, 'utf8'); settings = JSON.parse(settingsText); } catch { /* new */ }
  const settingsBefore = JSON.stringify(settings);
  settings.hooks = settings.hooks || {};
  const entry = { type: 'command', command: hookCmd, timeout: 15 };
  // only agentviz's own hook counts: another tool's hook that happens to be called hook.js (cf-route-hook.js) must not hide it
  const has = arr => (arr || []).some(h => (h.hooks || []).some(isOurHook));
  // an update repoints hooks an earlier install left at another copy (an old folder, the npx cache, a global install);
  // from a plugin without a copy in the repository those hooks go: the plugin's own hooks take over
  let repointed = 0, dropped = 0;
  for (const [ev, arr] of Object.entries(settings.hooks)) {
    for (const h of arr || []) {
      if (!withHooks) { const n = (h.hooks || []).length; h.hooks = (h.hooks || []).filter(x => !isOurHook(x)); dropped += n - h.hooks.length; continue; }
      for (const x of h.hooks || []) if (isOurHook(x) && x.command !== hookCmd) { x.command = hookCmd; repointed++; }
    }
    if (!withHooks) { settings.hooks[ev] = (arr || []).filter(h => (h.hooks || []).length); if (!settings.hooks[ev].length) delete settings.hooks[ev]; }
  }
  if (repointed) out.push(`.claude/settings.json: ${repointed} hook${repointed === 1 ? '' : 's'} moved to ${hookCmd}`);
  if (dropped) out.push(`.claude/settings.json: ${dropped} agentviz hook${dropped === 1 ? '' : 's'} removed: the plugin registers them`);
  if (!withHooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  if (withHooks) for (const ev of ['PreToolUse', 'PostToolUse']) if (!has(settings.hooks[ev])) (settings.hooks[ev] = settings.hooks[ev] || []).push({ matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash', hooks: [entry] });
  // SubagentStart / SubagentStop make each subagent an agent of its own (start and end, claims released at the end)
  if (withHooks) for (const ev of ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd', 'SubagentStart', 'SubagentStop']) if (!has(settings.hooks[ev])) (settings.hooks[ev] = settings.hooks[ev] || []).push({ hooks: [entry] });
  if (JSON.stringify(settings) !== settingsBefore || (!settingsText && withHooks)) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, jsonLike(settings, settingsText));
    if (withHooks) out.push(`.claude/settings.json: hooks -> ${hookCmd}`);
  }
  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkgText = fs.readFileSync(pkgPath, 'utf8');
    const pkg = JSON.parse(pkgText);
    const bin = inside ? `node ${rel}/cli.js` : 'agentviz';
    const missing = {};
    for (const [k, v] of Object.entries({ 'plan:board': `${bin} board`, 'plan:check': `${bin} check`, 'plan:check:tests': `${bin} check --tests` })) if (!(pkg.scripts || {})[k]) missing[k] = v;
    if (Object.keys(missing).length) {
      // add the lines in place so the user's diff is three lines, not the whole file; rewrite the JSON only as a fallback
      let next = addScriptsText(pkgText, missing);
      if (next === null) { pkg.scripts = { ...(pkg.scripts || {}), ...missing }; next = jsonLike(pkg, pkgText); }
      fs.writeFileSync(pkgPath, next);
      out.push('package.json: scripts plan:board, plan:check, plan:check:tests');
    }
  }
  console.log(out.length ? out.join('\n') : 'nothing to do: already initialised');
  const board = fs.existsSync(pkgPath) ? 'npm run plan:board' : inside ? `node ${rel}/cli.js board --open` : 'agentviz board --open';
  console.log(`\nNext: ask your agent to backfill PLAN.md from the code (every [x] must cite its evidence), then \`${board}\`.`);
}

/** agentviz publish <name> [file|-]: shows a tool's panel on the board's Tools page (JSON from a file or stdin); --remove drops it. */
function publish() {
  const ext = require('./ext'), lib = require('./lib');
  const args = process.argv.slice(2).filter(a => a !== '--remove');
  const name = args[0], src = args[1];
  const loc = lib.locate(process.cwd());
  if (!loc) { console.error('agentviz publish: not inside a git repository'); process.exit(1); }
  if (process.argv.includes('--remove')) { console.log(ext.remove(loc.stateDir, name) ? 'removed' : 'no such panel'); return; }
  let text;
  try { text = fs.readFileSync(src && src !== '-' ? src : 0, 'utf8'); } catch (e) { console.error('agentviz publish: cannot read the panel: ' + e.message); process.exit(1); }
  try { const p = ext.publish(loc.stateDir, name, JSON.parse(text)); console.log(`published "${p.name}": ${p.tiles.length} tiles, ${p.lists.length} lists`); }
  catch (e) { console.error('agentviz publish: ' + e.message); process.exit(1); }
}

switch (cmd) {
  case 'setup': setup(); break;
  case 'update': update(); break;
  case 'uninstall': uninstall(); break;
  case 'init': init(); break;
  case 'board': require('./board').start(); break;
  case 'check': require('./check').main(); break;
  case 'advise': require('./advise').main(); break;
  case 'publish': publish(); break;
  case 'note': case 'ask': case 'notes': require('./talk').main(cmd); break;
  case 'hook': require('./hook'); break;
  case '--version': case '-v': console.log(require('./package.json').version); break;
  default:
    console.log([
      'usage: agentviz <setup|update|uninstall|init|board|check|advise|publish|note|ask|notes|hook> [options]',
      '  setup      one step: copy agentviz into .agentviz/, install it and open the board   --no-board  --port n',
      '  update     to the newest release, or a named one (update 1.1.0)   --check  --dry-run',
      '  uninstall  take agentviz out of this repository (hooks, convention, scripts, .agentviz/, state); PLAN.md stays   --dry-run',
      '  init       install the convention, hooks and npm scripts into this repository',
      '  board      live view            --port n  --open  --tests',
      '  check      evidence and claims  --write  --tests  --json',
      '  advise     does this plan qualify for multi-agent work, and with how many agents?  --json',
      '  publish    a tool panel on the board: agentviz publish <name> [file]   --remove',
      '  note       tell other agents: agentviz note "<text>"   --component id  --task id  --to agent|all  --type interface|decision|warning|handoff  --done <id>',
      '  ask        ask your person without stopping: agentviz ask "<question>"   --options "A,B"  --wait 5m',
      '  notes      what the inbox holds for you   --all  --json',
    ].join('\n'));
    process.exit(cmd ? 1 : 0);
}
