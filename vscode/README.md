# AgentViz for VS Code

The [AgentViz](https://github.com/cfl0x/agentviz) board inside VS Code, for teams that run Claude Code in the VS Code sidebar: which agents work, which one waits for you, how far the plan has come, and what the requirements say, without a terminal or a browser tab.

## What it does

- **Starts the board for you.** In a workspace with a `PLAN.md` the extension runs `agentviz board --port 0` in the background (one server per repository) and stops it when VS Code closes. It uses the repository's own copy in `.agentviz/cli.js` first, else an `agentviz` command on your PATH. Neither there? It offers to copy the setup command `npx -y github:cfl0x/agentviz setup`.
- **AgentViz: Open Board** shows the live board in an editor tab: dashboard, plans, map, inbox and requirements. In a multi-root workspace it asks which repository. The board follows the VS Code theme; a switch in its sidebar sets Auto, Light or Dark.
- **Status bar.** "3 working, 1 waits for you", refreshed every 5 seconds; the tooltip names the repository, the share of the plan done and the agents that wait. A click opens the board.
- **Questions.** An agent's question on the board's Inbox shows in the status bar ("1 question") and as a notification with *Answer on the Board*.
- **Waiting agents.** When an agent starts waiting for you (it asks a question, a tool call needs your approval, or its turn is over), a notification says so once, with *Open Board*.
- **Into Claude Code.** *Resume* on the board opens that session in the Claude Code panel. The task and requirements buttons open a new Claude Code tab with the brief filled in, for you to read and send. Without the Claude Code extension the brief or the resume command goes to the clipboard.
- **Into the editor.** Evidence, plan, design and requirements links open the file at the line and mark it in the Explorer.
- **AgentViz: Restart Board Server** and **AgentViz: Show Output** (the board server's log).

## Install

The extension is not on the Marketplace. Download `agentviz-vscode-<version>.vsix` from the [AgentViz releases](https://github.com/cfl0x/agentviz/releases/latest), then:

```
code --install-extension agentviz-vscode-<version>.vsix
```

or *Extensions* › `...` › *Install from VSIX...*. Set up AgentViz in the repository once (`npx -y github:cfl0x/agentviz setup`), so `.agentviz/cli.js` exists. Node 20 or later on the PATH is best; without one the extension runs the board with VS Code's own Node runtime.

To build the package yourself: `cd vscode && npx -y @vscode/vsce package --no-dependencies --allow-missing-repository`.

## Settings

| Setting | Default | |
|---|---|---|
| `agentviz.openOnStartup` | `false` | Open the board in an editor tab when the workspace opens. |
| `agentviz.notifyWaiting` | `true` | Notify when an agent starts waiting for you. |

## Notes

- The board listens on `127.0.0.1` only. In a remote window (SSH, WSL, containers) VS Code forwards the port for the board tab.
- Nothing leaves your machine: the extension reads the same local state as the board.
- The page talks to the extension through `postMessage` (`{ source: 'agentviz', type: 'open-file' | 'open-session' | 'handoff' | 'copy' | 'ready', ... }`); the board in a normal browser works as before.
- Tests: `node --test vscode/test`.

## License

MIT, see [LICENSE](LICENSE). © 2026 Florian Farr.
