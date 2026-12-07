'use strict';
// AgentViz for VS Code: runs `agentviz board --port 0` per workspace folder with a PLAN.md, shows the board in an
// editor tab, counts working and waiting agents in the status bar, and turns the board's buttons into editor actions
// (open a file, hand a brief to Claude Code, copy). Plain CommonJS, no dependencies besides the vscode API.

const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const st = require('./status');

const POLL_MS = 5000;
const START_TIMEOUT_MS = 30000;
const SETUP = 'npx -y github:cfl0x/agentviz setup';
const CLAUDE_CODE = 'anthropic.claude-code';

let output = null;
let statusItem = null;
let pollTimer = null;
let currentKey = null;                 // the board the status bar shows
const boards = new Map();              // folder uri -> board

// ---------- helpers ----------

const cfg = () => vscode.workspace.getConfiguration('agentviz');
const log = line => output && output.appendLine(line);
const tag = b => (boards.size > 1 || (vscode.workspace.workspaceFolders || []).length > 1 ? `[${b.folder.name}] ` : '');

function planFolders() {
  return (vscode.workspace.workspaceFolders || []).filter(f => f.uri.scheme === 'file' && fs.existsSync(path.join(f.uri.fsPath, 'PLAN.md')));
}

/** An executable on PATH (with PATHEXT on Windows), or null. */
function onPath(name) {
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['', ...String(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(e => e.toLowerCase())] : [''];
  for (const d of dirs) for (const e of exts) {
    const p = path.join(d, name + e);
    try { if (fs.statSync(p).isFile()) return p; } catch { /* not here */ }
  }
  return null;
}

/** The newest agentviz a Claude Code plugin bundles (~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/agentviz). */
function pluginCli() {
  const cache = path.join(require('os').homedir(), '.claude', 'plugins', 'cache');
  const found = [];
  const list = d => { try { return fs.readdirSync(d); } catch { return []; } };
  for (const m of list(cache)) for (const p of list(path.join(cache, m))) for (const v of list(path.join(cache, m, p))) {
    const cli = path.join(cache, m, p, v, 'agentviz', 'cli.js');
    if (!fs.existsSync(cli)) continue;
    let version = '0.0.0';
    try { version = JSON.parse(fs.readFileSync(path.join(path.dirname(cli), 'package.json'), 'utf8')).version || version; } catch { /* unknown */ }
    found.push({ cli, version });
  }
  const num = v => v.split('.').map(n => parseInt(n, 10) || 0);
  found.sort((a, b) => { const x = num(a.version), y = num(b.version); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i]; return 0; });
  return found[0] ? found[0].cli : null;
}

/** How to run agentviz in this folder: the vendored copy in .agentviz/ first, then a copy bundled in a Claude Code plugin, else `agentviz` on PATH. */
function findCli(dir) {
  const vendored = path.join(dir, '.agentviz', 'cli.js');
  if (fs.existsSync(vendored)) return { cmd: 'node', args: [vendored], shell: false, label: vendored };
  const bundled = pluginCli();
  if (bundled) return { cmd: 'node', args: [bundled], shell: false, label: bundled };
  const bin = onPath('agentviz');
  if (bin) return { cmd: 'agentviz', args: [], shell: process.platform === 'win32', label: bin };
  return null;
}

async function offerSetup(folder) {
  const pick = await vscode.window.showWarningMessage(
    `AgentViz is not installed for ${folder ? folder.name : 'this workspace'}: there is no .agentviz/cli.js and no agentviz command on PATH. Set it up in a terminal in the repository with: ${SETUP}`,
    'Copy setup command');
  if (pick) { await vscode.env.clipboard.writeText(SETUP); vscode.window.setStatusBarMessage('AgentViz: setup command copied', 3000); }
}

function killTree(proc) {
  if (!proc || proc.exitCode !== null || proc.killed) return;
  try {
    if (process.platform === 'win32') cp.execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else proc.kill('SIGTERM');
  } catch { try { proc.kill(); } catch { /* already gone */ } }
}

/** GET /api/state of a board (to 127.0.0.1 with a localhost Host header, as the board expects). */
function fetchState(url) {
  return new Promise(resolve => {
    let port;
    try { port = Number(new URL(url).port); } catch { return resolve(null); }
    const req = http.get({ host: '127.0.0.1', port, path: '/api/state', headers: { Host: `localhost:${port}`, Accept: 'application/json' }, timeout: 4000 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { body += d; });
      res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(body) : null); } catch { resolve(null); } });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

// ---------- the board server ----------

function boardFor(folder) {
  const key = folder.uri.toString();
  let b = boards.get(key);
  if (!b) { b = { key, folder, proc: null, url: null, repo: folder.name, state: null, waitKeys: null, panel: null, starting: null, stopping: false }; boards.set(key, b); }
  return b;
}

/** The running board of a folder, started if needed. Resolves to the board with its url, or null. */
function ensureBoard(folder, { interactive = false } = {}) {
  const b = boardFor(folder);
  if (b.url && b.proc) return Promise.resolve(b);
  if (b.starting) return b.starting;
  const spec = findCli(folder.uri.fsPath);
  if (!spec) {
    log(`${tag(b)}agentviz not found (no .agentviz/cli.js in ${folder.uri.fsPath}, no agentviz on PATH)`);
    if (interactive) offerSetup(folder);
    updateStatus();
    return Promise.resolve(null);
  }
  b.stopping = false;
  b.starting = new Promise(resolve => launch(b, spec, resolve, false)).then(r => { b.starting = null; if (!r && interactive) showStartFailure(b); return r; });
  return b.starting;
}

function launch(b, spec, resolve, fallback) {
  const cwd = b.folder.uri.fsPath;
  const args = [...spec.args, 'board', '--port', '0'];
  log(`${tag(b)}starting: ${spec.cmd} ${args.join(' ')}  (in ${cwd})`);
  let done = false;
  const finish = v => { if (done) return; done = true; clearTimeout(timer); resolve(v); };
  const timer = setTimeout(() => { log(`${tag(b)}the board printed no URL within ${START_TIMEOUT_MS / 1000} s`); finish(null); }, START_TIMEOUT_MS);
  let proc;
  try {
    proc = cp.spawn(spec.cmd, args, { cwd, env: { ...process.env, ...(spec.env || {}) }, shell: spec.shell, windowsHide: true });
  } catch (e) { log(`${tag(b)}could not start: ${e.message}`); return finish(null); }
  b.proc = proc;
  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      log(tag(b) + line);
      const url = st.parseBoardUrl(line);
      if (url && b.proc === proc && !b.url) {
        b.url = url;
        const m = /agentviz · (.+?) · /.exec(line);
        b.repo = m ? m[1] : path.basename(cwd);
        b.waitKeys = null;
        if (!currentKey) currentKey = b.key;
        finish(b);
        refreshPanel(b);
        poll();
      }
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', d => { for (const line of String(d).split(/\r?\n/)) if (line) log(`${tag(b)}${line}`); });
  proc.on('error', e => {
    if (b.proc === proc) b.proc = null;
    if (e.code === 'ENOENT' && spec.cmd === 'node' && !fallback && !done) {
      // no node on PATH: VS Code's own runtime runs plain Node scripts with ELECTRON_RUN_AS_NODE
      log(`${tag(b)}node is not on PATH; using the Node runtime of VS Code`);
      done = true; clearTimeout(timer);
      return launch(b, { ...spec, cmd: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } }, resolve, true);
    }
    log(`${tag(b)}could not start ${spec.cmd}: ${e.message}`);
    finish(null);
  });
  proc.on('exit', (code, signal) => {
    if (buf.trim()) log(tag(b) + buf.trim());
    log(`${tag(b)}board server stopped (${signal || `exit code ${code}`})`);
    if (b.proc === proc) { b.proc = null; b.url = null; b.state = null; b.waitKeys = null; refreshPanel(b); updateStatus(); }
    finish(null);
  });
}

function showStartFailure(b) {
  vscode.window.showErrorMessage(`AgentViz: the board for ${b.folder.name} did not start.`, 'Show Output').then(p => { if (p) output.show(true); });
}

function stopBoard(b) {
  b.stopping = true;
  const proc = b.proc;
  b.proc = null; b.url = null; b.state = null; b.waitKeys = null;
  if (proc) { log(`${tag(b)}stopping the board server (pid ${proc.pid})`); killTree(proc); }
}

function stopAll() { for (const b of boards.values()) stopBoard(b); }

// ---------- polling, status bar, notifications ----------

let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    for (const b of [...boards.values()]) {
      if (!b.url) continue;
      const state = await fetchState(b.url);
      if (!b.url) continue;
      b.state = state;
      if (!state) continue;
      if (state.repo) b.repo = state.repo;
      const { fresh, keys } = st.newlyWaiting(b.waitKeys, state);
      const first = b.waitKeys === null;   // agents already waiting when the board came up count as known
      b.waitKeys = keys;
      if (!first && cfg().get('notifyWaiting', true)) for (const w of fresh) notifyWaiting(b, w);
      const asked = st.newQuestions(b.questionIds, state);
      const firstQ = b.questionIds === undefined || b.questionIds === null;
      b.questionIds = asked.ids;
      if (!firstQ && cfg().get('notifyWaiting', true)) for (const q of asked.fresh) vscode.window.showInformationMessage(st.questionMessage(q), 'Answer on the Board').then(pick => { if (pick) openBoard(b.folder); });
      if (b.panel) b.panel.title = `AgentViz: ${b.repo}`;
    }
  } finally {
    polling = false;
    updateStatus();
  }
}

function notifyWaiting(b, w) {
  vscode.window.showInformationMessage(st.waitMessage(w), 'Open Board').then(pick => { if (pick) openBoard(b.folder); });
}

function currentBoard() {
  if (currentKey && boards.has(currentKey)) return boards.get(currentKey);
  const running = [...boards.values()].find(b => b.url);
  return running || boards.values().next().value || null;
}

function updateStatus() {
  if (!statusItem) return;
  const b = currentBoard();
  if (!b && !planFolders().length) { statusItem.hide(); return; }
  const s = st.statusOf(b && b.url ? b.state : null);
  statusItem.text = s.text;
  statusItem.tooltip = b && b.url ? (b.state ? s.tooltip : `AgentViz: ${b.repo}\nWaiting for the board…`) : b && b.starting ? 'AgentViz: starting the board…' : 'AgentViz: the board is not running. Click to start and open it.';
  statusItem.command = { title: 'Open Board', command: 'agentviz.openBoard', arguments: b ? [b.folder] : [] };
  statusItem.show();
}

// ---------- the webview ----------

const esc = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const nonce = () => Array.from({ length: 32 }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.charAt(Math.floor(Math.random() * 62))).join('');

async function panelHtml(b) {
  const n = nonce();
  if (!b.url) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';"></head>
<body style="font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 2em">
<p>The AgentViz board for <b>${esc(b.folder.name)}</b> is not running.</p>
<p>Run <b>AgentViz: Restart Board Server</b> from the command palette, or <b>AgentViz: Show Output</b> to see why it stopped.</p></body></html>`;
  }
  const ext = await vscode.env.asExternalUri(vscode.Uri.parse(b.url));
  // the board follows VS Code's theme, not the operating system's
  const k = vscode.window.activeColorTheme.kind;
  const theme = k === vscode.ColorThemeKind.Light || k === vscode.ColorThemeKind.HighContrastLight ? 'light' : 'dark';
  const src = ext.with({ query: `theme=${theme}` }).toString(true);
  const origin = `${ext.scheme}://${ext.authority}`;
  const csp = `default-src 'none'; frame-src ${origin}; script-src 'nonce-${n}'; style-src 'unsafe-inline';`;
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${esc(csp)}">
<style>html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; } iframe { border: 0; width: 100%; height: 100%; display: block; }</style>
</head><body>
<iframe id="board" src="${esc(src)}" title="AgentViz board" allow="clipboard-read; clipboard-write"></iframe>
<script nonce="${n}">
  const vscode = acquireVsCodeApi();
  const frame = document.getElementById('board');
  // relay the board's messages (window.parent.postMessage({ source: 'agentviz', type, ... }, '*')) to the extension
  window.addEventListener('message', e => {
    const d = e.data;
    if (e.source === frame.contentWindow && d && typeof d === 'object' && d.source === 'agentviz') vscode.postMessage(d);
    else if (d && d.source === 'agentviz-extension' && d.type === 'reload') frame.src = frame.src;
  });
</script>
</body></html>`;
}

async function refreshPanel(b) {
  if (!b.panel) return;
  try { b.panel.webview.html = await panelHtml(b); b.panel.title = `AgentViz: ${b.repo}`; } catch (e) { log(`${tag(b)}could not render the board tab: ${e.message}`); }
}

async function pickFolder(placeHolder) {
  const folders = planFolders();
  if (!folders.length) return null;
  if (folders.length === 1) return folders[0];
  const pick = await vscode.window.showQuickPick(folders.map(f => ({ label: f.name, description: f.uri.fsPath, folder: f, picked: !!boards.get(f.uri.toString())?.url })), { placeHolder });
  return pick ? pick.folder : null;
}

async function openBoard(folder) {
  const f = folder instanceof Object && folder.uri ? folder : await pickFolder('Which repository’s board?');
  if (!f) {
    if (!planFolders().length) vscode.window.showInformationMessage('AgentViz: no workspace folder has a PLAN.md.');
    return;
  }
  const b = await ensureBoard(f, { interactive: true });
  if (!b) return;
  currentKey = b.key;
  updateStatus();
  if (b.panel) { b.panel.reveal(); return; }
  const panel = vscode.window.createWebviewPanel('agentviz.board', `AgentViz: ${b.repo}`, vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
  b.panel = panel;
  panel.iconPath = new vscode.ThemeIcon('pulse');
  panel.onDidDispose(() => { if (b.panel === panel) b.panel = null; });
  panel.onDidChangeViewState(e => { if (e.webviewPanel.active) { currentKey = b.key; updateStatus(); } });
  panel.webview.onDidReceiveMessage(msg => handleMessage(b, msg).catch(e => {
    log(`${tag(b)}${msg && msg.type}: ${e.message}`);
    vscode.window.showErrorMessage(`AgentViz: ${e.message}`);
  }));
  await refreshPanel(b);
}

// ---------- the bridge: messages from the board page ----------

async function handleMessage(b, msg) {
  if (!msg || msg.source !== 'agentviz') return;
  switch (msg.type) {
    case 'open-file': return openFile(b, msg);
    case 'handoff': return handoff(msg);
    case 'open-session': return openSession(msg);
    case 'copy':
      await vscode.env.clipboard.writeText(String(msg.text == null ? '' : msg.text));
      vscode.window.setStatusBarMessage('AgentViz: copied to the clipboard', 2500);
      return;
    case 'ready': log(`${tag(b)}board page ready`); return;
    default: log(`${tag(b)}unknown message from the board: ${String(msg.type)}`);
  }
}

async function openFile(b, msg) {
  const segs = st.repoSegments(msg.path);
  if (!segs) throw new Error(`not a path inside the repository: ${msg.path}`);
  // paths are relative to the repository root the board reports; the workspace folder when it does not
  const root = b.state && b.state.root ? vscode.Uri.file(b.state.root) : b.folder.uri;
  const uri = vscode.Uri.joinPath(root, ...segs);
  const doc = await vscode.workspace.openTextDocument(uri);
  const line = Math.min(Math.max(1, parseInt(msg.line, 10) || 1), Math.max(1, doc.lineCount)) - 1;
  const pos = new vscode.Position(line, 0);
  await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos), viewColumn: vscode.ViewColumn.Beside, preview: false });
  // mark the file in the Explorer, so it shows where it sits in the project
  try { await vscode.commands.executeCommand('revealInExplorer', uri); } catch { /* the Explorer is not available */ }
}

/** Opens a session in the Claude Code panel (vscode://anthropic.claude-code/open?session=<id>), never a terminal. */
async function openSession(msg) {
  const id = String(msg.session || '').split('~')[0];
  if (!/^[0-9a-f-]{8,}$/i.test(id)) throw new Error('this session has no id Claude Code can open');
  if (!vscode.extensions.getExtension(CLAUDE_CODE)) {
    await vscode.env.clipboard.writeText(`claude --resume ${id}`);
    vscode.window.showInformationMessage('The Claude Code extension is not installed: the resume command is on the clipboard.');
    return;
  }
  const uri = vscode.Uri.from({ scheme: vscode.env.uriScheme || 'vscode', authority: CLAUDE_CODE, path: '/open', query: `session=${encodeURIComponent(id)}` });
  if (!(await vscode.env.openExternal(uri))) {
    await vscode.env.clipboard.writeText(`claude --resume ${id}`);
    vscode.window.showInformationMessage('Claude Code did not open the session: the resume command is on the clipboard.');
  }
}

async function handoff(msg) {
  const prompt = st.truncatePrompt(msg.prompt);
  const task = msg.task ? ` for #${String(msg.task).replace(/^#/, '')}` : '';
  if (!prompt.trim()) throw new Error('the brief is empty');
  if (!vscode.extensions.getExtension(CLAUDE_CODE)) {
    await vscode.env.clipboard.writeText(prompt);
    vscode.window.showInformationMessage(`The Claude Code extension is not installed: the brief${task} is on the clipboard. Paste it into your agent.`);
    return;
  }
  // vscode://anthropic.claude-code/open?prompt=<encoded>: a new Claude Code tab with the prompt filled in, not sent.
  // Uri.from keeps the query encoded; Uri.parse would decode it, and the handler reads it with URLSearchParams,
  // so a brief with & + % # in it would arrive cut or changed.
  const uri = vscode.Uri.from({ scheme: vscode.env.uriScheme || 'vscode', authority: CLAUDE_CODE, path: '/open', query: `prompt=${encodeURIComponent(prompt)}` });
  const ok = await vscode.env.openExternal(uri);
  if (!ok) {
    await vscode.env.clipboard.writeText(prompt);
    vscode.window.showInformationMessage(`Claude Code did not open: the brief${task} is on the clipboard.`);
  }
}

// ---------- commands and lifecycle ----------

async function restartBoard() {
  const f = await pickFolder('Restart the board of which repository?');
  if (!f) { vscode.window.showInformationMessage('AgentViz: no workspace folder has a PLAN.md.'); return; }
  const b = boardFor(f);
  if (b.starting) await b.starting;
  stopBoard(b);
  refreshPanel(b);
  const r = await ensureBoard(f, { interactive: true });
  if (r) { vscode.window.setStatusBarMessage(`AgentViz: board restarted at ${r.url}`, 3000); await refreshPanel(r); }
}

function activate(context) {
  output = vscode.window.createOutputChannel('AgentViz');
  statusItem = vscode.window.createStatusBarItem('agentviz.status', vscode.StatusBarAlignment.Left, 100);
  statusItem.name = 'AgentViz';
  context.subscriptions.push(output, statusItem,
    vscode.commands.registerCommand('agentviz.openBoard', folder => openBoard(folder)),
    vscode.commands.registerCommand('agentviz.restartServer', () => restartBoard()),
    vscode.commands.registerCommand('agentviz.showOutput', () => output.show(true)),
    vscode.window.onDidChangeActiveColorTheme(() => { for (const b of boards.values()) if (b.panel) refreshPanel(b); }),
    vscode.workspace.onDidChangeWorkspaceFolders(e => {
      for (const f of e.removed) {
        const b = boards.get(f.uri.toString());
        if (!b) continue;
        stopBoard(b);
        if (b.panel) b.panel.dispose();
        boards.delete(b.key);
        if (currentKey === b.key) currentKey = null;
      }
      if (![...boards.values()].some(b => b.url || b.starting)) { const first = planFolders()[0]; if (first) ensureBoard(first); }
      updateStatus();
    }),
    { dispose: () => { clearInterval(pollTimer); stopAll(); } });

  // one server at start: the first folder with a PLAN.md (others start when their board is opened)
  const first = planFolders()[0];
  if (first) {
    currentKey = first.uri.toString();
    ensureBoard(first).then(b => { if (b && cfg().get('openOnStartup', false)) openBoard(first); });
  }
  pollTimer = setInterval(poll, POLL_MS);
  updateStatus();
}

function deactivate() {
  clearInterval(pollTimer);
  stopAll();
}

module.exports = { activate, deactivate };
