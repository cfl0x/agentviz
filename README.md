# agentviz

See what your coding agents actually do.

For repositories where several Claude Code sessions work at once: one shared plan, no agent in another's files, finished work backed by evidence, and one live board.

![Live: the project as an org chart, each component with its share done and the agents at work in it, the requirements beside it](docs/live.png)

- **From idea to plan.** Write the idea in `REQUIREMENTS.md`; the board shows which parts are missing, has an agent review the gaps with you, and sends it to planning: one `PLAN.md` or sub-plans per folder. Requirements and checks with ids (`R1`, `R2`, …) are traced to the tasks that name them (`meets:`).
- **One plan.** `PLAN.md` holds the components of the system, the files each owns and their tasks. Agents keep it current.
- **Claims.** An agent marks a task `[~]` before it edits a component's files; other sessions see the claim and are kept out.
- **Evidence.** Every `[x]` cites files and tests; `agentviz check` turns a tick whose evidence is gone into `[!]`.
- **Inbox.** Agents leave each other notes (a changed interface, a decision, a handover) and ask you questions without stopping; you answer on the board and tell all agents, or those of one component, what they need to know. The hooks hand each agent only what concerns it, once.
- **The board.** Live first: the project as an org chart that grows, each component with its share done, the agents at work in it and what they do right now, and beside it each requirement with how far the plan has brought it. Then the dashboard (first the project's progress: how much of the plan is done against the agent hours it took, with an estimate for the rest; then which agents work on what right now; the day's and the project's usage below), all plans with each one in detail by phase, the map of the components, the inbox, the requirements, and a Tools page once a tool publishes to it.

No dependencies. Node 20+, git, Claude Code.

## Setup

In your repository:

```bash
npx -y github:cfl0x/agentviz setup
```

It copies agentviz into `.agentviz/` (commit it), adds the hooks, the plan convention in `CLAUDE.md` and a `PLAN.md` skeleton, and opens the board. Then ask your agent to backfill `PLAN.md` from the code.

```bash
node .agentviz/cli.js update      # newest release; --check only looks
node .agentviz/cli.js uninstall   # removes everything but PLAN.md; --dry-run lists it
```

Not on npm (the name is taken there): install from GitHub.

**Bundled in a Claude Code plugin:** register `node <plugin>/agentviz/cli.js hook --plugin` for the hook events in the plugin's `hooks.json`. It then acts in every repository with a `PLAN.md`, stays out of one that has its own agentviz hooks, and gives the agent the convention when `CLAUDE.md` lacks it. The VS Code extension finds such a copy too. `AGENTVIZ_INBOX=off` switches the inbox off.

## Use

```bash
agentviz board     # http://localhost:5340, or the next free port; --open, --port n
agentviz check     # verifies every [x]; --write marks failed ones [!], --tests runs cited tests
agentviz advise    # should this plan run several agents, and how many?
agentviz publish <name> [file]   # a tool's panel on the board's Tools page (JSON on stdin)
agentviz note "…"  # tells the other agents (--component, --to, --type); agents call it
agentviz ask "…"   # asks you on the board without stopping (--options, --wait 5m)
```

With the copy in `.agentviz/`, call `node .agentviz/cli.js …` instead. `check` exits 1 when evidence fails, so it fits CI.

Open `board.html?demo=1` to see the board with sample data.

| Dashboard | Plans | Map | Inbox | Requirements |
| --- | --- | --- | --- | --- |
| ![The dashboard: how much of the plan is done against the effort it took, the agents at work, the usage](docs/dashboard.png) | ![A plan in detail: its components with the tasks by phase](docs/plan.png) | ![Map: components along their dependency edges](docs/map.png) | ![Inbox: questions of the agents, your word to them, notes between agents](docs/inbox.png) | ![Requirements: the sections written and missing, each use case and check traced to its tasks](docs/requirements.png) |

**In VS Code:** the extension in [vscode/](vscode/) shows the board in an editor tab, waiting agents and open questions in the status bar, and hands a task's brief to Claude Code. Get the `.vsix` from the [latest release](https://github.com/cfl0x/agentviz/releases/latest).

## The plan

```markdown
## Take in events {#ingest}
files: [src/ingest/**]
needs: [security]
- [x] Accept signed webhooks {#ingest-webhook}
  tech: src/ingest/webhook.js:20-60, test/webhook.test.js
- [~] Consume the message broker {#ingest-broker}
  by: claude#a1b2
- [ ] Dead-letter failed messages {#ingest-dlq}
```

`## Title {#id}` is a component, `files:` what it owns, `needs:` what it builds on. Tasks: `[ ]` open, `[~]` in progress, `[x]` done with evidence, `[!]` stuck. Large repositories can list sub-plans under `## plans`. The full convention is what `init` writes into `CLAUDE.md` (see [cli.js](cli.js)).

**Other tools** show their results on the board with `agentviz publish`: tiles (`label`, `value`, `detail`, `tone`) and lists of items (`title`, `status`, `file`, `line`, `url`) as JSON. DESIGN.md files next to the plans are linked on the Plans page. Statistics are kept per project in `.git/agentviz/stats.json`.

Everything stays on your machine: hook events go to `.git/agentviz/`, the board reads them with git and the plan.

## Development

```bash
npm test
```

MIT © 2026 Florian Farr
