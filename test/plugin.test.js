'use strict';
/** agentviz bundled in a Claude Code plugin: `agentviz hook --plugin` runs for every repository, acts only where it belongs. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const lib = require('../lib');
const inbox = require('../inbox');

const CLI = path.join(__dirname, '..', 'cli.js');
const PLAN = '# Shop\n\n## Order API {#api}\nfiles: [api/**]\n- [ ] Delivery window {#api-window}\n';

function repo({ plan = true, claude = null, settings = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentviz-plugin-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  if (plan) fs.writeFileSync(path.join(dir, 'PLAN.md'), PLAN);
  if (claude) fs.writeFileSync(path.join(dir, 'CLAUDE.md'), claude);
  if (settings) { fs.mkdirSync(path.join(dir, '.claude')); fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify(settings)); }
  return dir;
}
const hook = (dir, event, env = {}) => {
  const r = spawnSync(process.execPath, [CLI, 'hook', '--plugin'], { input: JSON.stringify({ cwd: dir, ...event }), encoding: 'utf8', env: { ...process.env, AGENTVIZ_HOOK: '', ...env } });
  let out = null; try { out = r.stdout ? JSON.parse(r.stdout) : null; } catch { /* plain */ }
  return { code: r.status, context: out?.hookSpecificOutput?.additionalContext || '', stderr: r.stderr };
};
const events = dir => lib.readEvents(lib.locate(dir).stateDir);

test('without a PLAN.md the plugin hook does nothing at all', () => {
  const dir = repo({ plan: false });
  const r = hook(dir, { hook_event_name: 'SessionStart', session_id: 'aaaa1111' });
  assert.equal(r.context, '');
  assert.equal(events(dir).length, 0);
  assert.equal(fs.existsSync(path.join(dir, '.git', 'agentviz')), false);
});

test('with a PLAN.md it works like the repository hook, and gives the convention when CLAUDE.md lacks it', () => {
  const dir = repo();
  const r = hook(dir, { hook_event_name: 'SessionStart', session_id: 'aaaa1111' });
  assert.match(r.context, /You are claude#aaaa/);
  assert.match(r.context, /## agentviz plan convention/);
  assert.doesNotMatch(r.context, /\.agentviz\/cli\.js/, 'the bundled copy is called by its path');
  assert.equal(events(dir).filter(e => e.type === 'start').length, 1);
  // the claim guard holds as well
  const edit = hook(dir, { hook_event_name: 'PreToolUse', session_id: 'aaaa1111', tool_name: 'Write', tool_input: { file_path: path.join(dir, 'api', 'x.js') } });
  assert.equal(edit.code, 2);
  assert.match(edit.stderr, /you hold no task of it/);
});

test('a CLAUDE.md with the convention is not repeated', () => {
  const dir = repo({ claude: '# Mine\n\n## agentviz plan convention\n- rules\n' });
  assert.doesNotMatch(hook(dir, { hook_event_name: 'SessionStart', session_id: 'aaaa1111' }).context, /## agentviz plan convention/);
});

test("a repository that registers agentviz's hooks itself is left to them (no event twice)", () => {
  const dir = repo({ settings: { hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'node .agentviz/cli.js hook' }] }] } } });
  fs.mkdirSync(path.join(dir, '.agentviz')); fs.writeFileSync(path.join(dir, '.agentviz', 'cli.js'), '');
  assert.equal(hook(dir, { hook_event_name: 'SessionStart', session_id: 'aaaa1111' }).context, '');
  assert.equal(events(dir).length, 0);
});

test('hook entries for a .agentviz/ copy that is not there (a fresh clone) do not keep the plugin out', () => {
  const dir = repo({ settings: { hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.agentviz/hook.js"' }] }] } } });
  assert.match(hook(dir, { hook_event_name: 'SessionStart', session_id: 'aaaa1111' }).context, /You are claude#aaaa/);
});

test('AGENTVIZ_INBOX=off: no inbox hint and no delivery', () => {
  const dir = repo();
  const loc = lib.locate(dir);
  inbox.post(loc.stateDir, { kind: 'note', text: 'Prices in cents', from: { session: 'bbbb2222', agent: 'claude#bbbb' }, to: 'all' });
  const off = hook(dir, { hook_event_name: 'SessionStart', session_id: 'aaaa1111' }, { AGENTVIZ_INBOX: 'off' });
  assert.doesNotMatch(off.context, /Prices in cents|cli\.js note/);
  const on = hook(dir, { hook_event_name: 'UserPromptSubmit', session_id: 'aaaa1111' });
  assert.match(on.context, /Prices in cents/);
});

test('the board carries its own version, and the plugin that bundles it', () => {
  const board = require('../board');
  const s = board.build(lib.locate(repo()));
  assert.equal(s.tool.version, require('../package.json').version);
  assert.equal(s.tool.bundle, null, 'not bundled here: no ../.claude-plugin/plugin.json');
  // bundled: a copy next to .claude-plugin/plugin.json names the plugin
  const plug = fs.mkdtempSync(path.join(os.tmpdir(), 'agentviz-bundle-'));
  fs.mkdirSync(path.join(plug, '.claude-plugin'));
  fs.writeFileSync(path.join(plug, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'devkit', version: '9.9.9' }));
  fs.cpSync(path.join(__dirname, '..'), path.join(plug, 'agentviz'), { recursive: true, filter: f => !/[\/](\.git|node_modules|test|docs|vscode)([\/]|$)/.test(f.slice(path.join(__dirname, '..').length)) });
  const out = spawnSync(process.execPath, ['-e', `const b=require(${JSON.stringify(path.join(plug, 'agentviz', 'board.js'))});const lib=require(${JSON.stringify(path.join(plug, 'agentviz', 'lib.js'))});console.log(JSON.stringify(b.build(lib.locate(${JSON.stringify(repo())})).tool))`], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out.stdout).bundle, { name: 'devkit', version: '9.9.9' }, out.stderr);
});
