# Changelog

Herdr Cockpit (the editor extension) and its Herdr plugin (`plugin/`) are released together from this repository.
Versions up to 0.1.2 were published as **Herdr Hub** (`sriharirao.herdr-hub`).

## 0.3.3 (2026-12-30)

The agent workflow release: tell your agents apart, talk to them without leaving your file, review what they changed whether they committed it or not, and take a task from a prompt to a pull request. On a Mac, `Ctrl+Alt` is Control+Option; every shortcut also works while a Herdr terminal tab has the keyboard. The **?** at the top of the sidebar opens the guide with all of this.

### Telling agents apart

- **Numbers on rows and tabs.** Every agent and shell has its place in the space (1, 2, 3 in Herdr's tab order; 2b for the second pane of a split), on its sidebar row and at the start of its terminal tab. **`Ctrl+Alt+1`…`9`** goes to that tab. Tabs open in that order. Setting: `herdr.numberTabs`.
- **Descriptions that follow the work.** The line under an agent is now what you last asked it, read from the agent's own session log on this machine (Claude Code and Codex), instead of the title it set when it started. A reply like "yes" doesn't replace the request it answers. The agent's own title moves to the row's details (the chevron). Other agents keep the line they had (their title, or the last thing they said). Setting: `herdr.agentDescription` (`agentTitle` restores the old line and stops reading the logs).
- **The topic in the tab title.** Tabs read `3 Claude · add retries to the uploader` and update as you give new prompts. Setting: `herdr.describeTabs`.
- **Agent logos on tabs right away.** Type `claude` (or any agent) in a shell tab and the tab gets its logo as soon as Herdr detects the agent; it goes back to a terminal icon when the agent exits. The editor can't change a tab's icon, so the tab is replaced in place: a background tab when you next look at it; tabs in the bottom panel keep the icon they opened with.
- **Go to Agent or Shell…** (`Ctrl+Alt+G`, or the sidebar's **⋯** menu): every agent and shell in every space in one list. Type a number, a name, a space, or words from what the agent was asked.

### Talking to agents

- **Send to Agent…** Right-click in an editor or on a file in the Explorer, or press **`Ctrl+Alt+M`**. Type a question and the agent receives the file, or the lines you selected, with it: `src/upload.ts:10-24: why is this slow?`. The one agent working in that folder gets it; otherwise you pick from a list. Leave the message empty to only put the reference in the agent's input and finish there.
- **Ask an agent to fix.** The lightbulb on an error or warning offers it, with the problem's message filled in for you to edit. Setting: `herdr.quickFixSendToAgent`.
- **A message box on agent rows.** Open a row with its chevron (or use a finished agent's card under **Needs you**), type, press Enter. Or right-click an agent → **Message Agent…**. Setting: `herdr.replyFromSidebar`.
- **Answer a blocked agent from the sidebar.** When its screen ends in a numbered question, the answers appear as buttons on its **Needs you** card. A click presses that number only if the agent is still blocked on that same question; if it has moved on, nothing is pressed. Setting: `herdr.answerFromSidebar`.
- **Review notes.** In a review, hover a line number of a changed file, click the **+**, write what should change and choose **Add Note**. **Send Notes to Agent** (on a note, or the notes counter in the status bar) sends all of them as one message, in file and line order.

Herdr types a message into the agent and submits it, as if you had typed it in its tab. Neither Herdr nor Herdr Cockpit types into an agent that is blocked on a question.

### Review

- **Review shows committed work too.** Click **Review** on a space's git line (or right-click a space or agent → **Review Agent Changes**) and choose **Uncommitted changes** or **Everything on the branch** since it left its base, committed or not. Review used to go empty as soon as an agent committed.
- **A set opens as one scrolling diff** of all its files, with no limit on their number (it was one tab per file, and no "open all" above 20).

### Tasks

- **New Task…** (sidebar **⋯** menu, or right-click a space): say what the agent should do, accept or edit the suggested branch name, pick the agent. You get a git worktree on that branch as a new space, the agent started in it, and your task as its first prompt. If the agent opens on a question of its own (trusting the folder, signing in), the task waits: answer the agent, then click **Send Task Now**. Setting: `herdr.taskBranchPrefix` (for example `feat/`).
- **Finish Task…** (right-click a space): pushes the space's branch after asking, warning first about uncommitted changes. Then it offers the pull request page (GitHub remotes) and deleting the worktree.

### Spaces

- **Pin a space to the top.** Right-click a space → **Pin Space to Top**. It stays first whatever the other spaces are doing, with a pin mark on its header; several pinned spaces keep the order you pinned them in. **Unpin Space from Top** is in the same menu.
- **Memory and CPU.** Each space's line ends with what everything running in its tabs uses, for example `1.9 GB · 50%`: the agents, the tools and servers they started, your shells. Click it (or right-click a space → **Show Memory and CPU by Tab**) for the list by tab, heaviest first, with the biggest programs in each; Enter goes to that tab. A row's details and tooltip show its own figure. Read from the system's process list every 10 seconds while the sidebar is open; memory is resident memory, CPU is percent of one core. macOS and Linux. Setting: `herdr.showResources`.
- **Switch spaces from the keyboard.** **`Ctrl+Alt+]`** / **`Ctrl+Alt+[`** go to the next / previous space in the sidebar's order; **`Ctrl+Alt+S`** opens the list of spaces.
- **Create from the keyboard.** **`Ctrl+Alt+T`** opens **New Tab…** for the space you're in, with the choice of a shell or an agent. **`Ctrl+Alt+N`** opens **New Space…** (a folder or a git worktree).
- **Choose Herdr Session…** (sidebar **⋯** menu): lists Herdr's default and named sessions on this machine and connects to the one you pick.
- "Mount Space Alongside (Pin)" in a space's right-click menu is now **Mount Space Alongside**, to keep it apart from pinning.

### All new shortcuts

| Key | Does |
|---|---|
| `Ctrl+Alt+1` … `9` | Go to that tab of the current space |
| `Ctrl+Alt+G` | Go to Agent or Shell… |
| `Ctrl+Alt+A` | The next agent that needs you (blocked first, then done); press again for the one after |
| `Ctrl+Alt+M` | Send to Agent…; from a terminal tab, a message to an agent you pick |
| `Ctrl+Alt+]` / `Ctrl+Alt+[` | Next / previous space |
| `Ctrl+Alt+S` | Switch to Space… |
| `Ctrl+Alt+T` | New Tab… in the current space |
| `Ctrl+Alt+N` | New Space… |

Change them under **Keyboard Shortcuts** (search for "Herdr Cockpit").

### Selecting text in terminal tabs

- **The screen holds still while you select.** From pressing the mouse button to letting go, the tab stops drawing new output. An agent that kept printing used to scroll the text away mid-drag, so the selection ended on other text. What was held back appears when you let go. A finished selection now moves with its text when more is printed.
- **Selections after an emoji are no longer one character off.** The tab measured ✅ or 🚀 as one cell where the editor draws two, which shifted everything after them on the line (agents that print them, such as Kiro, showed it most). It now measures like the editor.
- **Backspace / Delete on a selection works in a prompt that runs over several lines** (Claude Code, Codex, a long shell command): select on any of its lines, or across them, and press Backspace or Delete, or type to replace it. It used to work only on the line the cursor was on, so in a long prompt it deleted one character and you had to hold Backspace. The tab moves the cursor to the selection and checks where it is before deleting, which takes about half a second; if it can't be sure, it deletes nothing and says so.
- **Option+click** (Alt+click) moves the cursor to any line of what you're typing.

### Fixes

- With several editor windows open, an agent's "blocked" / "done" notification shows in one of them instead of all.
- The status bar's jump and the sidebar's counters cycle through the agents that need you; they used to land on the same one every time.
- The confirmation for closing an agent no longer says that closing the tab only detaches (it has closed the pane since 0.0.35).
- A tab renamed before it finished opening keeps the name.
- Switching to a space in a window that is still starting up no longer stops with "refused to mount" and no tabs.

### Good to know

- Descriptions from your latest prompt are for Claude Code and Codex (Codex's hasn't been tried with a live Codex agent yet). Nothing is read from other agents' logs.
- Answer buttons appear for clean numbered questions only; a `[y/n]` prompt is answered in the agent's tab.
- Memory and CPU aren't available on Windows.
- The pull request page is offered for GitHub remotes.
- New settings: `herdr.numberTabs`, `herdr.describeTabs`, `herdr.agentDescription`, `herdr.replyFromSidebar`, `herdr.answerFromSidebar`, `herdr.quickFixSendToAgent`, `herdr.taskBranchPrefix`, `herdr.showResources`. All are on by default except the branch prefix, which is empty.

## 0.2.7 (2026-12-28)

- **New Space on a git worktree works with Herdr 0.9.5**, which refuses a request naming both the space and its folder. Thanks @rafaelferreira-provi (#9, #10).
- **Windows: Cockpit connects to Herdr** through its named pipe, and looks for the socket under `%APPDATA%\herdr`. Connection only so far: the Herdr plugin and the rest of the features aren't verified on Windows. Thanks @doha-230 (#5) and @carlosvioletachacon (#14).
- Windows: `herdr.exe` on PATH is recognised, instead of being reported as not installed.
- Build tools updated for security advisories (nothing of them ships in the extension).

## 0.2.6 (2026-10-19)

- **A tab whose pane is taken over stays live.** Herdr lets one client control a pane. When another one takes it (a Cockpit window in another editor, `herdr attach`), the tab used to end with "the stream ended (terminal attach taken over)". Now it keeps showing the pane, read-only, with a note on its bottom row saying who has it ("Kiro is using this pane · type here to take it back"). The first key you press takes control back, without sending that key. Selecting and copying still work.
- A notification says which panes another client took, with **Take Back** (`herdr.notifyOnTakeover`). Cockpit windows record the panes they take in `~/.herdr-cockpit/claims`, since Herdr doesn't say who has a pane; other clients show as "another Herdr client".
- Cockpit windows in several editors can follow Herdr together: following a space switch, a pane another window already has stays with it and shows read-only, instead of the windows taking panes from each other.

- **Delete selected text.** Select part of the line you're typing in a terminal tab (a shell command, or the input of Claude Code or Codex) and press Backspace or Delete to erase it. One line at a time.
- **Selecting scrolls.** Drag past the top or bottom of a terminal tab and it scrolls the pane's scrollback, selecting as it goes (faster the longer you hold), for as long as you hold it there. It also works in full-screen programs that scroll themselves (less, an agent's transcript). The copied text includes the rows that scrolled away.

- **Find in the whole history** (⌘F / Ctrl+F in a Herdr tab). Searches everything Herdr keeps for the pane, not just the screen: a bar with the count, every match highlighted, Enter / ↑ for older and ↓ for newer (⌘G / ⇧⌘G, F3 / Shift+F3), each one scrolled to the middle. Tab lists every matching line to filter and jump. Smart case, `/regex/`.
- **Typing replaces a selection** on the line you're typing; **Option+click** moves the cursor there; **Shift+click** extends a selection.
- **Scroll the history from the keyboard**: Shift+PageUp / PageDown, ⌘Home / ⌘End (Ctrl+Home / End).
- **Open Terminal Output in Editor**: the pane's whole history as a document (right-click in the tab, or the Command Palette).
- **⌘+click a file path** printed in a pane (`src/app.ts:42`) to open it at that line, beside the tab; paths resolve from the pane's folder.

- **Busy and recent spaces first.** The sidebar puts spaces with an agent working or waiting on you at the top, then the most recently active ones (an agent changed state, or you switched to the space). Remembered across reloads; `herdr.spaceOrder` = `herdr` keeps Herdr's order.
- The bottom of the sidebar shows the versions: **Herdr Cockpit v0.2.6 · Herdr 0.9.3**.

## 0.2.1 (2026-10-08)

- README and store page: images of moving from Herdr's terminal to the same space in VS Code with the plugin, the Cockpit window, and the sidebar (from a demo session; `docs/screenshots/render.sh` rebuilds them).
- Release workflow: Open VSX Trusted Publishing when the repository variable `OVSX_TRUSTED_PUBLISHING` is `true` (see RELEASING.md).

## 0.2.0 (2026-10-08)

- **Renamed to Herdr Cockpit.** Another Herdr plugin is already called "Herdr Hub", so the extension is now **Herdr Cockpit** (`sriharirao.herdr-cockpit`, a new Marketplace listing: uninstall Herdr Hub and install Herdr Cockpit) and the Herdr plugin is **Herdr Cockpit for VS Code** (`sriharirao.vscode-herdr-cockpit`; install with `herdr plugin install sriharirao92/vscode-herdr-cockpit/plugin`). The repository is `sriharirao92/vscode-herdr-cockpit`. The "hub window" is now the **Cockpit window**.
- Settings (`herdr.*`) carry over. Files move to `~/.herdr-cockpit`; a Cockpit window set up before the rename (`~/.herdr-hub`) is still recognized, and the Claude plan-limits status line set up before it keeps working.
- README, store and plugin descriptions lead with what it's for: one VS Code window instead of several Herdr plugins and windows, every VS Code extension next to your agents, and agent usage across Claude Code, Codex and Kiro.
- Release workflow: publishes to the Marketplace with Microsoft Entra ID (personal access tokens stop working on 2026-12-01; see RELEASING.md), re-runs are safe, and actions are pinned and kept current by Dependabot.

## 0.1.2 (2026-10-06)

- A window opened without a folder (a new window, or the editor's first launch) offers **Open Herdr Hub**, which turns it into the hub window (`herdr.offerHubOnStartup`: `emptyWindows`, `allWindows`, `never`). It stays quiet when Herdr isn't installed or a hub window is already open.
- Opening a space closes the editor's Welcome page, and the hub window opens without one (`workbench.startupEditor` = `none` for the hub workspace, unless you set it).
- Help page: a Getting started section, and coverage of Split Terminal, tab renames, closing tabs in Herdr and copy feedback.

## 0.1.0 (2026-10-06)

First public release. Tested with Herdr 0.9.3 on macOS: in VS Code by hand and with an automated real-editor test, in Positron by hand, and started in Cursor. Kiro installs it but hasn't been tried by hand yet. Unit tests run on macOS and Linux.

### Extension
- **Links from Herdr**: `<editor>://sriharirao.herdr-hub/open|review|file`, used by the Herdr plugin. Links act in the hub window; a link that reaches another window is handed over to it (and the hub window is created or focused).
- **Get started walkthrough**: connect to Herdr, open the hub window, find the sidebar, install the Herdr plugin, plan limits, the guide.
- **Install the Herdr Plugin** command.
- **Agents left, shells right**: `herdr.terminalLocation` = `editorSplit`.
- Terminal tabs show just their name in any saved or untitled workspace you've switched spaces from, not only the hub window.
- **Terminal tabs work like the Herdr TUI**: Herdr Hub draws each tab from Herdr's live stream of the pane (instead of running `herdr attach` in it). Drag, double-click or triple-click selects and copies, with a "Copied to clipboard" note; the wheel scrolls Herdr's scrollback; a click goes to the program in the pane (Herdr 0.9.2+). The terminal "+" opens the same kind of tab.
- **Tabs and Herdr stay in sync**: closing a tab with its X closes the pane in Herdr (`herdr.closeTabInHerdr`: idle shells at once; agents, busy shells and a space's last tab ask first). Switching spaces and closing the window only detach. Verified in a real VS Code by `npm run test:vscode`.
- **Split Terminal** on a Herdr tab splits that pane in Herdr (same Herdr tab); **renaming** a tab renames the pane (or agent) in Herdr, and Herdr renames update the tab without taking focus.
- Herdr tabs stay in one editor group (the one already showing them, else the last one used) instead of following the active group.
- Tested with Herdr 0.9.3 (protocol 22, unchanged from 0.9.1).
- Clicking a space outside the hub window asks first: **Open Hub Window** (the space and pane open there) or **Use This Window** (remembered per window). A window with no folder goes straight to the hub window.
- **Linux**: Herdr, git and Codex are found in Linux install locations (`~/.local/bin`, Linuxbrew, `/usr/bin`, Nix, Snap); help shows Ctrl+Shift+P on Linux.
- **Remote**: the extension runs where your workspace is (`extensionKind: workspace`), so with Remote-SSH it runs on the server next to Herdr.
- Publisher is now `sriharirao` (extension id `sriharirao.herdr-hub`). Uninstall the earlier `srihari-local.herdr-hub` build.

### Plugin (new)
- **Open in editor**, **Open selected file in editor** (`path:line:col`, `path(line,col)`, `path#L42`, Python tracebacks), **Review changes in editor**, **Status** and **Set up editor** actions.
- Setup finds VS Code, Cursor, Kiro and Positron (and VS Code Insiders, VSCodium, Windsurf), installs the extension, and can add Herdr keybindings.
- Optional: open an agent's changes when it finishes (`review_on_done`).

## 0.0.26
- Herdr not installed, not running, crashed or incompatible: each has its own screen; **Start Herdr** runs the server in the background; reconnects with backoff and offers to reopen the space's tabs when Herdr is back. Setting `herdr.startServer`.
- Started servers get a terminal-like environment, so Kiro's shell integration no longer hides agents.
- Live updates: agent status changes now arrive as events (they silently fell back to polling before).
- The hub window opens the sidebar the first time (Cursor hides extension icons behind an overflow menu).

## 0.0.20
- Git safety fails closed: no lazy fetches, no hooks, every repository-defined filter disabled; git runs only in trusted windows.

## 0.0.19
- Repository-defined programs (clean filters, gpg) can't run from the sidebar's git calls.
- Help page: header, privacy and troubleshooting sections.

## 0.0.18
- Renamed from Herdr Bridge to Herdr Hub. Tidier header. `herdr.binaryPath` and `herdr.socketPath` are machine-scoped.

## 0.0.2 – 0.0.17
- Sidebar of spaces, agents and shells with live status, shell activity, agent logos, usage (Claude Code, Codex, Kiro), create/rename/close spaces and tabs, the terminal **+** creating Herdr tabs, follow mode, the hub window and a help page.
