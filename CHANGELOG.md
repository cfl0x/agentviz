# Changelog

## 1.8.3: The board no longer freezes

- The board builds its state in a worker thread. In a large repository a build reads git and the transcripts for seconds to minutes; the server now keeps serving the page and the live updates meanwhile, and runs one build at a time instead of queueing one on every poll and hook event.
- The board starts listening at once and sends the first state when it is ready, so the VS Code extension no longer gives up after 30 s on a large repository.
- New commits no longer trigger a full re-read of the git history: the last commit per component, the ticking commits and the commits and lines per day are updated from just the new commits. A full read happens once a day or after a rebase or reset.

## 1.8.2: UI optimizations

- Each agent circle shows its share done as a number under its id, next to the ring.
- Less violet on Live: activity is green, completion is the one violet, and the rest is neutral. Subagents are smaller circles on dashed links. Plan-area tags, "+N files" pills and pressed buttons are grey.
- The map fills the window below the figures, and the inspector matches its height. The drawing starts below its toolbar, so nothing hides under it. Conflict labels sit on top of the circles. Labels grow less in narrow windows.
- New files glide out of their agent without bouncing. The figure cards are more compact.

## 1.8.1: Live moves

- The Live map shows work as it happens. Working agents send out ripples, and the edges to them flow. Sparks fly from an agent into the files it is writing. A new file flies out of its agent into place, and a file that grows bumps. When a task is done, a burst runs around the agent and the middle.
- With reduced motion set in the system, only soft fades remain.

## 1.8.0: A radial Live page, a new look

- **Live** shows the agents as a radial map on a dot grid. The lead sits in the middle with the plan's share done as a ring, its subagents around it (with several leads, the project in the middle) and the files each agent wrote in the last half hour around it. A file's size follows the square root of the lines written today. More than 4 files fold into a "+N files" pill; click it to unfold. Conflicts between agents show as dashed chords. Drag to pan, scroll or use the buttons to zoom, hover for details.
- Each agent circle has a ring with its component's share done. A click on a circle opens its task in the plan, else its component, else the plans.
- An inspector beside the map shows the selected agent: what it does, its tasks, its effort, tokens and lines, and its files with their lines. Without a selection, it lists all agents.
- Five figures on top of Live: total effort with today's hours, tasks done of all, an estimate for the rest at the pace so far, tokens spent in total and today, lines of code in total and today.
- The **Dashboard** page is gone: its figures moved to Live. Links to it open Live.
- With many plans, the plans with agents at work come first and nothing runs off the side (the cause of "no activity on Live" in large repositories).
- The **Chat** looks like a messenger: each agent in its own colour on the left, grouped by sender, your messages in violet on the right, the time between longer pauses.
- A new look in the manner of Untitled UI: white cards with a 1px border on a light grey canvas, one brand violet, soft status pills (emerald active, violet subagent, amber idle, rose for what needs you), and a matching dark mode.
- Narrow windows (half a screen, a VS Code side column): the pages scroll in a row under the name, the figures wrap in full rows, the map fills its box and keeps its words readable, and an "Agents" button opens the inspector.

## 1.7.2: Subagents keep their claims, Chat

- Parallel subagents of one session each keep their own claims. An agent's hook records only the plan lines that agent's own tool call wrote. A sibling's fresh `[~]` or `[x]` is no longer taken over within the second before the sibling's hook runs. A `[~]` whose by: line names another agent stays that agent's claim.
- A plan file saved moments ago is not rewritten for 20 s, so the writer's hook records the change first. A lead's `[x]` no longer falls back to `[~]` and then to `[ ]` when the subagent's claim ends.
- PLAN.md with Windows line ends: the by: line is found and replaced, not added again on every sync. `check --write` works on such files.
- One REQUIREMENTS.md with several plans: a PLAN.md in a subfolder (three levels) counts as a plan even when no `## plans` list names it, with or without a PLAN.md at the root.
- The Inbox is now **Chat**: one conversation, oldest first. Agents on the left, you on the right. Answer a question in place; Enter sends to the agents.
- On Live, a speech bubble on each component counts its open chat messages, red when a question waits for you. Click it to open the Chat.

## 1.7.1: Portable hooks, a board that starts at once

- The hooks in `.claude/settings.json` always call the repository's copy through `$CLAUDE_PROJECT_DIR/.agentviz/hook.js`, never a path of one machine. `init` or `update` run from another copy (a plugin, a global install, the npx cache) copied agentviz there or replaced the repository's copy; before, they pointed the shared hooks at their own folder. From a plugin without a copy in the repository `init` adds no hooks: the plugin registers them.
- `update` always updates the repository's own copy, whichever agentviz runs it.
- The board answers at once and sends the figures right after: in a large repository it took longer than the 30 s the VS Code extension waits. The git figures read one line per commit and the last commit of each component is looked up once per HEAD, not on every refresh.

## 1.7.0: Live

- A new first page, **Live**: the project as an org chart that grows with the plan. The project on top, its plans (or, in one plan, its top folders) below, each component with its share done.
- Each component shows who works in it right now and what they do (editing, running, thinking, waiting for you), the task they are on and the files that changed in the last minutes. A component an agent works in glows; a new component grows in.
- Beside it the requirements: each id with its tasks done, the components that deliver it, and the ones not in the plan yet. Point at a requirement to light up its components, at a component to light up its requirements.
- The dashboard with its statistics stays one page further down.

## 1.6.1: R-ids for requirements

- Requirements and checks are numbered with one prefix: `R1`, `R2`, … (`### R1 Title (P1)`, `- **R3** (R1) Given ..., when ..., then ...`, `meets: [R1, R3]`). The priority stays `(P1)` to `(P3)`: P1 must have, P2 should have, P3 nice to have. The older UC, AC, FR, NFR and SC ids still count, so existing files keep working.
- The template, the review and planning briefs and the plan convention use the new ids.

## 1.6.0: Progress first

- The dashboard opens with the project's progress: the share of the plan done, the tasks by stage, the effort so far (agent hours), per finished task, an estimate for the open tasks at that rate, and the requirements done. Below it the share done and the agent hours by day, and each plan's bar when there are several.
- The day's figures and the usage to date (lines, tokens, agent hours) follow further down.
- The board shows the AgentViz version at the bottom left, and the plugin that bundles it.

## 1.5.2: Requirements you can trace

- REQUIREMENTS.md gives use cases and checks ids: `### UC1 Title (P1)`, `- **AC1** (UC1) Given ..., when ..., then ...`. `[OPEN: ...]` marks what is undecided. The template shows how.
- Tasks name the ids they deliver on a `meets: [UC1, AC1]` line. The Requirements page shows per id whether it is planned and done, which ids no task covers, and the open points.
- The review and planning briefs ask for ids and `meets:` lines.

## 1.5.1: Bundled in a plugin

- `agentviz hook --plugin`: a Claude Code plugin can bundle agentviz and register its hooks for every repository. They act only where a PLAN.md exists, stay out of a repository that registers agentviz itself, and give the agent the convention when CLAUDE.md lacks it.
- The VS Code extension also finds a copy bundled in a Claude Code plugin.
- `AGENTVIZ_INBOX=off` switches the inbox off (no notes, questions or directives delivered).
- `agentviz init` / `update` bring the agentviz sections in CLAUDE.md and AGENTS.md up to date.

## 1.5.0: The inbox

- Agents leave each other notes: `agentviz note "…"` (`--type interface|decision|warning|handoff`, `--component`, `--task`, `--to <agent>|all`). The hooks hand each agent only the notes that concern it (its component, its task, or everybody), once, marked as information and never as an instruction. Subagents included.
- Agents ask their person without stopping: `agentviz ask "…"` (`--options`, `--wait 5m`). The question appears on the board's new Inbox page and under "Needs you"; the answer reaches the agent at its next step, or holds it once at its stop to read it.
- From the Inbox you tell all agents, the agents of a component, or one agent something; the board shows who has not seen it yet, with Resume.
- Delivery at session start (the last day's notes), on every prompt and after tool calls (new `UserPromptSubmit` hook; `agentviz update` adds it). `agentviz notes` lists what concerns an agent.
- VS Code: open questions in the status bar and as a notification.

## 1.4.0: Statistics that stay, tools on the board

- Statistics persist per project: lines, tokens, agent and idle hours, tasks finished and commits are kept per day in the repository's state folder (`stats.json`), so they survive Claude Code cleaning up its transcripts. The dashboard gets a "Project to date" card with totals and a history (30 days, 12 weeks, all).
- Other tools can add a panel: `agentviz publish <name>` (JSON on stdin or from a file) shows tiles and lists on a new Tools page, which appears once a tool has published. `--remove` drops a panel.
- DESIGN.md files next to the plans are linked on the Plans page, per plan and in the overview.
- VS Code: opening a file from the board also marks it in the Explorer.

## 1.3.4: Consolidated views for better oversight

- Four pages instead of seven: the dashboard (which agents work on what, and agents, lines, idle time and tokens over the day by the hour and over the week), Plans (all plans at a glance, each one in detail with its components and tasks by phase), the map, and requirements.
- Time agents wait for their person is called idle time.
- Input and output tokens per hour and per day. Removed: the tasks board, Today, the per-day tables and rankings.

## 1.3.3: The VS Code extension's README and licence

- The extension's README describes the current board (requirements, resume, theme switch) and carries the licence; the package now includes the LICENSE file.

## 1.3.2: Resume opens the session, a light/dark switch, better advice

- Requirements: sections are matched by their heading, not by their number, so a file numbered its own way ("3. Scope") keeps its sections apart.
- *Resume* opens the session in the Claude Code panel instead of copying a command line (*Copy command* stays for a terminal).
- `advise` and the board judge the roadmap lanes when nothing is planned for now: several independent plans with roadmap work now get a multi-agent verdict.
- A switch for Auto, Light and Dark in the sidebar.

## 1.3.1: Requirements on the board, the map as a page

- A Requirements page: REQUIREMENTS.md rendered, which of its six sections are written or missing, and what each one asks. Create it from the template, edit a section in the editor, review the gaps with Claude, and send it to planning as one PLAN.md, sub-plans per folder, or a split the agent proposes.
- The map has its own place in the navigation (key m).

## 1.3.0: A calmer board, sample data, and the next free port

- A calmer, native look: the system font, soft surfaces instead of outlines, a translucent sidebar, rounder bars and tags. No external fonts or libraries.
- Opened as a file or before its server answers, the board says how to start it instead of showing empty boxes. `board.html?demo=1` shows sample data.
- `agentviz board` takes the next free port when 5340 is busy; a port you choose stays as given.
- A calmer dark theme; agent tags on the map are readable again.
- A short README with screenshots.

## 1.2.0: Sub-plans, a visual board of output and agent time, and AgentViz in VS Code

**Sub-plans**
- PLAN.md can list PLAN.md files in subfolders under `## plans` (`- [Explorer app](app/PLAN.md)` or `- srv/`); sub-plans may list their own, four levels deep, each file once, nothing outside the repository. A sub-plan's `files:` and evidence paths are relative to its folder (a leading `/` means the repository root).
- The hooks record claims and ticks in any sub-plan and never refuse a plan file; the claim guard names the plan file of the component. The sync writes statuses back into each plan file, `check --write` marks a failed tick in the file it is written in, tick commits are read from all plan files, and the board watches them. An id used in two plans is reported.
- Component `tech:`, `needs:` and `links:` are read by the parser; decisions are collected from every plan.

**The board, rebuilt**
- Five pages with navigation on the left: Overview, Plan (bars per component, grouped by sub-plan), Tasks (by stage or as the map), Dashboard and Today. Light and dark in ASAPIO's colours; no logo, no icons, no ornament. It lays out by its own width, so it reads in half a screen or a VS Code editor.
- Pictures before words. Overview: four tiles with a small chart each (agents at work, lines written today, agent hours today, the plan as a ring), a lane per agent across the day (busy, waiting for you, tasks finished), the last four hours as a live chart, and the busiest components.
- Every agent shows its name and its id, the same everywhere: a session by its title (`Explorer rework #e46e`), a subagent by its brief, else its type (`general-purpose #a715`).
- *Needs you*: agents waiting for their person, longest first, with *Resume*, and agents gone quiet while holding a task. The browser can notify you when an agent starts to wait.

**Output, agent time, tokens and cost**
- Lines written: what the agents' edits added and removed, read live from their transcripts (failed edits left out), per agent, task, plan and day, next to the lines committed to git.
- Agent time: busy from a prompt to the end of the agent's turn, waiting for you from there to the next prompt (a pause over two hours is time away).
- Tokens per answer from the Claude Code transcripts (read incrementally), attributed to agents, models, days, and to the task an agent held at the time (a subagent counts for its session's claim), and from there to plans.
- An estimated cost at Claude API list prices, priced per answer by the model that wrote it; `AGENTVIZ_PRICES` replaces or adds prices.
- Output: tasks finished per day, lines per finished task, time from claim to tick, rework (ticks that fell back), commits.
- Dashboard over 7, 14 or 30 days against the period before: lines, agent hours, tasks and tokens per day, and who and where by lines, hours or tokens. Today shows every agent of the day as a lane and every change to the plan.

**VS Code**
- The AgentViz extension (in `vscode/`): the board in an editor tab, its server started with the workspace, a status bar item, notices when an agent starts to wait (the board's own list: a lead whose subagents still work does not wait), files opened in the editor, and *Open in Claude Code*: a new Claude Code conversation with the task's brief filled in.

**Removed**
- *Start agent* and its terminal launch: agents are started and steered in your own sessions; the board hands them the brief.

## 1.1.1: init registers its hooks next to the hooks of other tools

**Fixed**
- `init` and `setup` skipped the `PostToolUse` hook whenever another tool already had a hook command containing `hook.js` there (for example `scripts/cf-route-hook.js`). A claim in PLAN.md was then never recorded, and the claim guard refused every edit with no way out. Only a command that names agentviz and `hook.js` counts now.
- The claim refusal says so when agentviz is not registered for `PostToolUse` in `.claude/settings.json` (project, local or user settings), and points to `agentviz init`.
- `init` adds the `plan:*` scripts to `package.json` in place: three added lines instead of a reformatted file; one-line objects, indent and CRLF line endings stay. The JSON is only rewritten when the `scripts` block is not a plain multi-line object. `.claude/settings.json` keeps its line ending too, and an `init` that has nothing to change no longer rewrites it.
- `setup` no longer tells you to commit `.agentviz/` when the repository gitignores it; it says that every clone runs `agentviz setup` once.

## 1.1.0: See what every agent does, and start agents from the board

**What is going on, at a glance**
- The board is rebuilt around the questions it has to answer: the repository, its branch and version large in the top bar; then one card per working agent; then the plan. The sidebar is gone; conflicts and missing evidence are alerts under the top bar.
- Each agent card says what the agent does right now, read from the tail of its Claude Code transcript: thinking, editing a file, running a command, reading or searching, delegating to subagents, or waiting for you (turn over, a question, or a tool call waiting for approval). It shows the tasks the agent works on, its branch and version, and when it last acted.
- Subagents get a card each inside their session's group, with the tasks their brief names (from the `#ids` in their prompt and description, read from the meta file Claude Code writes next to their transcript). A finished subagent counts as finished even without a SubagentStop. A lead session whose subagents work shows as delegating, not as waiting.
- Session names come from the custom or generated title at the end of the transcript.

**Act from the board**
- *Start agent* on a task (or *Start an agent* for a list with recommended tasks first) opens a new terminal window with `claude -n "<task>" --session-id <id>`, optionally in its own worktree, reading a brief written for the task. The agent shows as starting until its session begins. *Copy the command instead* for running it yourself.
- *Mark in progress* claims a task for you (`[~]`, `by:` your git name); the claim does not expire, an agent takes it over by writing its name on the `by:` line, *Release* opens the task again.
- The actions are guarded: a token only the served page carries, a localhost Host header, same-origin requests. `AGENTVIZ_ACTIONS=off` disables them.

**Updating and uninstalling**
- `agentviz uninstall` (or `node .agentviz/cli.js uninstall`) takes agentviz out of a repository: its hooks, the convention sections, the `plan:*` scripts, `.agentviz/` and the shared state. PLAN.md and the hooks of other tools stay. `--dry-run` lists what it would remove.
- `agentviz update` (or `node .agentviz/cli.js update`) brings the repository's copy, or a global install, to the newest GitHub release or a named one; `--check` only looks, `--dry-run` prints the commands.

**Plan**
- A board view by default (ready, in progress, then blocked, done and roadmap when they hold tasks) with the actions on each card; the map stays one key away, its long layers wrap into sub-columns.
- A session that started in a linked worktree (`claude -w`) is keyed by its session, not by the worktree.

## 1.0.4: Claim before you edit, and advice on multi-agent work

**An agent must claim a task before it edits**
- The hook now refuses (exit 2) to write a file of a component while the agent holds no `[~]` task of that component. The message names the open tasks of the component and says what to do: mark the task `[~]`, add the `by:` line, save `PLAN.md`, retry. Before, the only signal was a note after the edit, which agents could ignore, so work ended up unclaimed and invisible on the board.
- A claim of a session covers its subagents (parent and subagents are one family); a subagent's own claim covers itself. Another component's claim does not help. `PLAN.md` and files no component owns are never refused. Finishing a task (`[x]`, `[!]`) ends the permission: the next edit needs a new claim.
- `AGENTVIZ_REQUIRE_CLAIM=warn` brings back the reminder after the edit, `off` says nothing. The session start message and the convention text now tell agents to claim before they edit.

**`agentviz advise`: does this plan qualify for multi-agent work?**
- Prints a verdict, the number of agents and the lanes, from the same lane count as the board: **multi-agent** (two or more free lanes and at least three planned tasks, one agent per lane, at most six), **single-agent** (fewer lanes or too little work, with what holds the other components back) or **not-ready** (no plan, no components or only the skeleton: backfill first). `--json` for scripts.

## 1.0.3

[I] marks a task in progress

- `[I]` (or `[i]`) marks a task in progress like `[~]`, for keyboards where `~` is hard to type. A sync leaves the character as the owner wrote it.

## 1.0.2: Subagent detection fixed

**Subagents are agents of their own**
- Claude Code raises a subagent's hook events with its parent's session id plus an `agent_id`. AgentViz counted all of them as the parent session, so four parallel subagents showed as one agent, could not block each other, and the board could not say which of them worked or finished.
- An agent is now keyed by session and subagent and labelled `claude#166b › a623`. Each subagent has its own claims and file guard; a session and its own subagents never block each other, sibling subagents do. A session in a linked worktree without a subagent id is keyed by the worktree (`claude#166b › wt-<folder>`), and file paths count relative to their worktree.
- `SubagentStart` and `SubagentStop` are registered by `setup` / `init` and mark a subagent's start and end; its claims are released when it ends. `SessionEnd` ends the session's remaining subagents.
- The board nests subagents under their session (working and finished), counts a session whose subagents work through them, raises no conflict between a session and its own subagents, and offers the parent session's `claude --resume` command.

**Updating**
- `init` (and so `setup`) moves hooks an earlier install left at another copy, an old `agentviz/` folder, the npx cache or a global install, to the current copy. The README explains the update: run `setup` again with the version tag.

**A calmer, navigable map**
- Cards show only title, state, progress and the agents in them; a click opens the component in a side panel with its tasks by stage and its details (builds on, used by, coupled, files, last change). `#comp=<id>` links to it.
- Zoom controls (+, -, Reset view), Ctrl and the wheel, keys `+` `-` `0`, a minimap, and dragging the canvas to pan.
- More room between columns and rows, stronger edges and arrowheads, brighter secondary text.
- The sidebar sections (Parallel agents, Agents, Blocked, Conflicts, Uncommitted changes) are set apart as blocks with a coloured marker.
- Colours and type after the ASAPIO documentation (dark mode): navy surfaces, ASAPIO red for the brand mark and primary actions, blue links, emerald, amber and violet for the states, Inter and Fira Code. Fonts are not loaded from the web: the board stays local.

## 1.0.1

**One-step setup**
- `npx -y github:cfl0x/agentviz setup` copies agentviz into `.agentviz/` in the repository, installs the convention, the hooks and the npm scripts from there, and opens the board. The hooks no longer depend on a global install or the npx cache. Running it again updates the copy.

**The status of the whole plan**
- An overview strip: the share of tasks done, the current scope without the roadmap, one bar across all tasks and a count per stage (done, in progress, blocked, planned, roadmap) that filters the board.
- A status board next to the map: every task in a column per stage, grouped by component (keys `m` and `b`).
- Cards say what they mean: agent working, blocked, scope done, work planned, not started, roadmap only; their bars show planned and roadmap work apart.
- A *Blocked* section in the sidebar with the reason of each stuck task.
- `from: roadmap` is read from PLAN.md again. It was dropped by the parser, so roadmap tasks showed as plain open tasks.

**How many agents to run**
- A *Parallel agents* panel: the free lanes (one agent per component with planned work, nobody in it, no conflict, its needs started, no edge to a busy or suggested component), the next task in each with its brief, all briefs in one copy, and why the other components are held back. Without planned work it shows what pulling roadmap work in would allow.

**From tasks to agents, sessions and commits**
- The task popover links the holding agent, the files it changed in the component, its session with a `claude --resume` command, the commit that ticked the task (linked on GitHub, GitLab or Bitbucket), the evidence and the task's line in PLAN.md (opened in the editor, `AGENTVIZ_EDITOR`). Briefs name the components a task builds on. `#task=<id>` links to a task, `#agent=<label>` to an agent's work.
- Agent lanes link the tasks an agent holds and finished, its components and files.
- Work in files no component owns is a conflict (*outside the plan*) and is marked in the lanes and the changes.

**Board quality**
- Keyboard focus and the open popover survive live updates; the popover returns focus, keeps Tab inside, fits the window and follows its row.
- Cards are measured before layout, columns are ordered to cross fewer edges, the edges of a card light up on hover, and the map no longer shrinks below 75 %.
- When the connection drops, the board says how old its data is instead of a fresh-looking time.
- A clearer type scale, a legend for the edges, task titles on two lines with the full title on hover, changed tasks flash once, an empty plan explains what to do.

## 1.0.0

- The PLAN.md convention for parallel coding agents, Claude Code hooks that share claims and keep agents out of each other's files, the evidence check and the live board.
