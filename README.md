# Herdr Cockpit

Run your [Herdr](https://herdr.dev) agents and do everything around them in **one VS Code window**.

Herdr keeps your coding agents (Claude Code, Codex, Kiro, Cursor Agent, Copilot, Gemini and more) running in its terminal multiplexer. Herdr Cockpit brings its spaces, agents and shells into VS Code, so the editor around them is the real one.

![Herdr Cockpit: a Herdr space in VS Code, with its agents as terminal tabs, the files they changed, and the Herdr Cockpit sidebar on the right](docs/images/vscode.png)

## Why Herdr Cockpit

- **One window instead of a stack of plugins and windows.** No need to add separate Herdr plugins for a file explorer, a web UI or a git reviewer, or to juggle a terminal and several VS Code windows. Switch a space and its folder, files, Source Control, diffs and every agent and shell (as terminal tabs) are right there.
- **Everything VS Code can do, next to your agents.** Your extensions, language servers, debuggers, notebooks, Markdown preview, image and PDF viewers, and side-by-side diffs work on the files your agents are changing.
- **Know which agent is which.** Every agent and shell has a number, on its sidebar row and on its tab (`3 Claude · add retries to the uploader`), and the line under an agent is what you last asked it, not the topic it started on.
- **Talk to agents without leaving your file.** Send a file or a selection with a question, answer a blocked agent's question from the sidebar, or leave notes on its diff and send them back in one message.
- **From task to pull request.** *New Task…* makes a git worktree, starts an agent in it and hands it your prompt. *Review* shows what it changed, committed or not. *Finish Task…* pushes the branch and opens the pull request page.
- **Usage and load in one place.** Plan limits for Claude Code, Codex and Kiro side by side, and the memory and CPU each space and tab is using on your machine.
- **Terminal tabs that behave like Herdr.** Select and copy with the mouse while an agent keeps printing, delete or replace a selection in the prompt you're typing, search a pane's whole history with ⌘F, and keep tabs and Herdr in sync: **+** and **Split** create panes, renames go both ways, and closing a tab closes it in Herdr.

**From Herdr's terminal to VS Code in one keystroke.** The companion [Herdr plugin](#the-herdr-plugin) opens the space you're on, with its folder and every agent and shell as a tab:

![The same Herdr space, in Herdr's terminal and in VS Code. The Herdr Cockpit plugin's Open in editor key (ctrl+b, then shift+E) takes you from one to the other](docs/images/terminal-to-vscode.png)

**The sidebar** shows what every agent is doing, what each agent's plan has left, who is waiting for you, and each space's git state:

![The Herdr Cockpit sidebar: agent counters, usage for Claude Code, Codex and Kiro, a Needs you list with the end of each agent's screen, answer buttons and a message box, and spaces with their branch, changes, memory use and numbered agents](docs/images/sidebar.png)

<sub>Images from a demo session (`docs/screenshots`): real Herdr and the real sidebar, with made-up repos, agent screens and usage numbers.</sub>

Works in **VS Code, Cursor, Kiro and Positron** on **macOS and Linux**. A community project, not affiliated with Herdr.

**New in 0.3:** numbered tabs, descriptions that follow your latest prompt, agent logos on tabs, Send to Agent, answers and messages from the sidebar, review notes, tasks, pinned spaces, memory and CPU per space, more shortcuts, and steadier text selection. Each is explained below; the [changelog](CHANGELOG.md) has the list.

## Requirements

- Herdr 0.9 (socket protocol 22; tested with 0.9.5), running on the same machine as the extension. A newer protocol shows an "incompatible" screen until Herdr Cockpit is updated. With Remote-SSH, the extension runs on the server next to Herdr.
- macOS or Linux. On Windows only the connection works so far: see [Windows](#windows-connection-compatibility).

## Get started

1. Install **Herdr Cockpit** from the Extensions view (VS Code Marketplace; Open VSX for Cursor, Kiro and Positron), or download the `.vsix` from [Releases](https://github.com/sriharirao92/vscode-herdr-cockpit/releases) and run `code --install-extension herdr-cockpit.vsix` (or `cursor`, `kiro`, `positron`).
2. Run Herdr as usual, or click **Start Herdr** in the sidebar.
3. Run **Herdr Cockpit: Set Up Cockpit Window**. The Cockpit window's first folder (`~/.herdr-cockpit`) never changes, so switching spaces never restarts your extensions.
4. Click a space.

The **Get started with Herdr Cockpit** walkthrough covers the same steps (Command Palette: **Welcome: Open Walkthrough…**).

**Can't see the sidebar?** In Cursor the activity bar is a row of icons across the top of the sidebar, and Herdr Cockpit may be behind the **⌄** arrow at its end. The Command Palette always works: **Herdr Cockpit: Focus on Spaces & Agents View**.

## Using Herdr Cockpit

The **?** at the top of the sidebar opens the full guide, *How to Read the Sidebar*, inside the editor. Every action below is also in the Command Palette under **Herdr Cockpit:**. Shortcuts are listed in one table [further down](#keyboard-shortcuts); on a Mac, `Ctrl+Alt` is Control+Option.

### The sidebar

| Part | Shows | What you can do there |
|---|---|---|
| **Counters** (top) | Your agents by status, across all spaces | Click **blocked** or **done** to go to the agent that needs you; click again for the next one |
| **Usage** | Plan limits for the agents running now: 5-hour and weekly windows with reset times, session tokens, Kiro credits | Click the heading to fold it. **Show plan limits…** adds Claude Code's bars, **Set monthly credits…** adds Kiro's |
| **Needs you** | Agents that are blocked or done, with the end of their screen | Click a card to open the agent, press an answer button, or type the next instruction in its message box |
| **Space card** | Branch, last commit, commits to push or pull, changed files, memory and CPU | Click the name to switch to it; the chevron folds the card; **Review** opens the diffs; right-click for everything else |
| **Agent row** | Number, logo, status and time in it, and what you last asked | Click to open its tab; the chevron shows its latest reply, a message box and details; the diff icon on hover reviews its changes |
| **Shell row** | `$` the last command, or `▶` the program running now | Click to open its tab; the chevron shows its last output. The terminal button at the top hides all shells |

- **Order.** Spaces with an agent working or waiting on you come first, then the most recently active. Set `herdr.spaceOrder` to `herdr` to keep Herdr's own order.
- **Pin a space to the top.** Right-click a space → **Pin Space to Top**. It stays first whatever the other spaces are doing, and a pin mark shows on its header. Several pinned spaces keep the order you pinned them in. **Unpin Space from Top** is in the same menu.
- **Memory and CPU.** Each space's line ends with a figure such as `1.9 GB · 50%`: everything running in its tabs (each agent, the tools and servers it started, your shells). Click it for the list by tab, heaviest first, with the biggest programs in each; Enter goes to that tab. An agent's or shell's own figure is in its details and in its tooltip. Memory is resident memory, CPU is percent of one core, measured every 10 seconds while the sidebar is open. macOS and Linux. Setting: `herdr.showResources`.
- **What each agent is doing.** The line under an agent is your latest prompt to it, read from the agent's own session log on your machine (Claude Code and Codex), so it follows the work as it moves on; a short reply like "yes" doesn't replace the request it answers. Other agents show their own title or the last thing they said. Setting: `herdr.agentDescription` (`agentTitle` shows the agent's title instead and stops reading the logs).

### Spaces and tabs

- **Switch to a space**: click it, press `Ctrl+Alt+S` for a list, or `Ctrl+Alt+]` / `Ctrl+Alt+[` for the next / previous one in the sidebar's order. Its folder replaces the previous space's in Explorer, Search and Source Control, and each of its agents and shells opens as a terminal tab, with the most urgent agent in front.
- **New space**: the **+** beside **Spaces**, or `Ctrl+Alt+N`. Choose a folder, or a new git worktree of an existing space (a separate checkout on a new branch).
- **New tab**: the **New tab** row at the bottom of a space card, right-click a space → **New Tab…**, or `Ctrl+Alt+T` for the space you're in. Pick **Shell**, **Shell with a name…** or an agent (`herdr.agents` decides which are listed first). In the Cockpit window the terminal's own **+** makes a Herdr shell tab, and **Split Terminal** splits the pane in Herdr.
- **Numbers.** Every agent and shell has its place in the space (1, 2, 3 in Herdr's tab order; 2b for the second pane of a split) on its row and at the start of its tab title. `Ctrl+Alt+1`…`9` goes to that tab. Setting: `herdr.numberTabs`.
- **Tab titles and icons.** A tab reads `3 Claude · add retries to the uploader`: number, name, and a few words of what the agent was last asked (`herdr.describeTabs`). Its icon is the agent's logo; start an agent in a shell tab and the logo appears as soon as Herdr detects it.
- **Go to any agent or shell**: `Ctrl+Alt+G`, or **Go to Agent or Shell…** in the sidebar's **⋯** menu. Type a number, a name, a space, or words from what the agent was asked.
- **Rename and close**: right-click a space, agent or shell → **Rename…** or **Close in Herdr…**. Renaming a terminal tab renames it in Herdr too. Closing a tab with its **X** closes it in Herdr: an idle shell at once, an agent or a busy shell after asking (`herdr.closeTabInHerdr`). Switching spaces and closing the window only detach.
- **Two spaces at once**: right-click a space → **Mount Space Alongside** adds its folder without replacing the current one; **Unmount Space** removes it.
- **Where tabs open**: `herdr.terminalLocation` = `editor`, `editorSplit` (agents left, shells right) or `panel`.
- **Follow mode**: switch spaces in Herdr's terminal and the Cockpit window follows (**⋯ → Follow Herdr Focus**).

### Terminal tabs

A tab is Herdr's live view of the pane, so every key goes straight to the agent or shell.

- **Select and copy**: drag, double-click a word, triple-click a line. The text is copied when you let go. Drag past the top or bottom edge to keep selecting through the scrollback.
- **The screen holds still while you select.** From pressing the mouse button to letting go, the tab stops drawing new output, so a working agent can't move the text from under the pointer. What it held back appears when you let go.
- **Delete or replace what you selected**: select part of what you're typing (a shell command, or the prompt of Claude Code or Codex) and press Backspace or Delete, or just type over it. It works on any line of a prompt that runs over several lines; there the tab moves the cursor to the selection and checks where it is before deleting, which takes about half a second, and deletes nothing if it can't be sure.
- **Move the cursor**: Option+click (Alt+click) anywhere in what you're typing. Shift+click extends a selection.
- **Find**: ⌘F / Ctrl+F searches the pane's **whole history** in Herdr, with every match highlighted. Enter or ↑ for older matches, ↓ for newer, Tab for a list of matching lines, `/…/` for a regular expression.
- **Scroll**: the mouse wheel, Shift+PageUp / PageDown, ⌘Home / ⌘End (Ctrl+Home / End).
- **Open a file**: ⌘+click (Ctrl+click) a path such as `src/app.ts:42`.
- **Whole history as a document**: right-click in the tab → **Open Terminal Output in Editor**.
- **Shared panes**: when another window or `herdr attach` takes a pane, the tab stays live but read-only and says who has it. Type in it to take it back.

### Talking to agents

- **Send to Agent…**: right-click in an editor or on a file in the Explorer, or press `Ctrl+Alt+M`. Type a question; the agent receives the file or the selected lines with it, as `src/upload.ts:10-24: why is this slow?`. If one agent is working in that folder it goes to that one, otherwise you pick. Leave the message empty to only put the reference into the agent's input.
- **Ask an agent to fix**: the lightbulb on an error or warning offers it, with the problem's message filled in (`herdr.quickFixSendToAgent`).
- **Message an agent from the sidebar**: open an agent's row with its chevron (or use a finished agent's card under **Needs you**), type, press Enter. Or right-click an agent → **Message Agent…** (`herdr.replyFromSidebar`).
- **Answer a blocked agent**: when its screen ends in a numbered question, the answers show as buttons under **Needs you**. A click presses that number, and only if the agent is still showing that same question (`herdr.answerFromSidebar`).
- **The next agent that needs you**: `Ctrl+Alt+A`, the status bar item, or the counters. Blocked agents first, then finished ones; press again for the one after.

### Reviewing what agents changed

- **Open a review**: **Review** on a space's git line, the diff icon on an agent's row, or right-click → **Review Agent Changes**.
- **Two sets**, because agents sometimes commit and sometimes don't: **Uncommitted changes**, and **Everything on the branch** since it left its base, committed or not. A set opens as one scrolling diff of all its files.
- **Notes for the agent**: in the review, hover a line number, click the **+**, write what should change and choose **Add Note**. Add as many as you like, in any changed file. **Send Notes to Agent** (on a note, or the notes counter in the status bar) sends them as one message, in file and line order.

### Tasks

- **New Task…** (sidebar **⋯** menu, or right-click a space): say what the agent should do, accept or edit the suggested branch name, pick the agent. You get a git worktree on that branch as a new space, the agent started in it, and your task as its first prompt. If the agent opens on a question of its own (trusting the folder, signing in), answer it and click **Send Task Now**. Setting: `herdr.taskBranchPrefix`, for example `feat/`.
- **Finish Task…** (right-click a space): pushes the space's branch after asking, warning first about uncommitted changes. Then it offers the pull request page (GitHub remotes) and deleting the worktree.

### Alerts, status bar, sessions

- **Notifications** when an agent becomes blocked or done, with **Attach** and **Review changes** buttons (`herdr.notifyOn`). With several editor windows open, one of them shows it.
- **Status bar** (bottom left): agent counts by status; it turns yellow when something is blocked, and a click goes to the agent that needs you. The sidebar's icon carries a badge with the number of blocked and done agents.
- **Sessions**: **⋯ → Choose Herdr Session…** lists Herdr's default and named sessions and connects to the one you pick.
- **When Herdr isn't running**, the sidebar says why (not installed, not running, crashed, incompatible), offers **Start Herdr**, and reconnects by itself when it's back.

## Keyboard shortcuts

These work anywhere in the window, including while a Herdr terminal tab has the keyboard. Change any of them under **Keyboard Shortcuts** (search for "Herdr Cockpit").

| Key | Does |
|---|---|
| `Ctrl+Alt+1` … `9` | Go to that tab of the current space, by its number |
| `Ctrl+Alt+G` | Go to Agent or Shell…: every agent and shell in every space |
| `Ctrl+Alt+A` | The next agent that needs you |
| `Ctrl+Alt+M` | Send to Agent… with the file or selection you're on; from a terminal tab, a message to an agent you pick |
| `Ctrl+Alt+]` / `Ctrl+Alt+[` | Next / previous space |
| `Ctrl+Alt+S` | Switch to Space…: pick from a list |
| `Ctrl+Alt+T` | New Tab… in the current space: a shell or an agent |
| `Ctrl+Alt+N` | New Space…: a folder or a git worktree |
| `⌘F` / `Ctrl+F` in a Herdr tab | Find in the pane's whole history (`⌘G` / `⇧⌘G` or `F3` / `Shift+F3` for next / previous) |
| `Shift+PageUp` / `PageDown`, `⌘Home` / `⌘End` in a Herdr tab | Scroll the history |

In the sidebar itself: `↑` `↓` move between rows, `Enter` does what a click does, `←` `→` fold and unfold.

## The Herdr plugin

Working in Herdr's terminal? The companion plugin jumps from Herdr to the editor:

```bash
herdr plugin install sriharirao92/vscode-herdr-cockpit/plugin
```

- **Open in editor**: the space and pane you're on, in the Cockpit window.
- **Open selected file in editor**: select `src/app.ts:42:7` (or `app.py", line 12`, `file.ts(42,7)`, `file.ts#L42`) in any pane.
- **Review changes in editor**, **Status**, and **Set up editor** (finds your editors, installs the extension, offers keybindings).

See [plugin/README.md](plugin/README.md).

## Settings

All settings start with `herdr.`; **⋯ → Settings** in the sidebar opens them.

| Setting | |
|---|---|
| `herdr.terminalLocation` | Where tabs open: `editor`, `editorSplit` (agents left, shells right) or `panel` |
| `herdr.autoAttachOnSwitch`, `herdr.autoAttachShells` | Open a space's panes as tabs when switching to it; include plain shells |
| `herdr.closeTerminalsOnSwitch` | Close the previous space's tabs when switching (the panes keep running in Herdr) |
| `herdr.closeTabInHerdr` | Closing a tab's X closes it in Herdr: `ask` (idle shells close at once; agents and busy shells ask), `always`, `never` |
| `herdr.numberTabs`, `herdr.describeTabs` | Numbers on rows and tabs; the agent's current topic in its tab title |
| `herdr.agentDescription` | The line under an agent: `latestPrompt` (what you last asked; read from the agent's session log) or `agentTitle` |
| `herdr.replyFromSidebar`, `herdr.answerFromSidebar` | The message box on agent rows; answer buttons for a blocked agent's numbered question |
| `herdr.quickFixSendToAgent` | Offer "Ask an agent to fix" on errors and warnings |
| `herdr.taskBranchPrefix` | Put in front of the branch name *New Task…* suggests, for example `feat/` |
| `herdr.showResources` | Memory and CPU of what runs in each space and tab (macOS and Linux) |
| `herdr.spaceOrder` | Order of spaces: `activity` (busy and recent first) or `herdr` |
| `herdr.showShellPanes` | Show plain shells under each space |
| `herdr.agents` | The agents offered first when creating a tab or space |
| `herdr.notifyOn`, `herdr.notifyOnTakeover` | Which agent states notify you; whether to say when another client takes a pane |
| `herdr.followMode` | Follow space switches made in Herdr |
| `herdr.kiroMonthlyCredits` | Your Kiro plan's monthly credits, for the Kiro usage bar |
| `herdr.offerHubOnStartup` | Offer to open Herdr Cockpit when a window opens: `emptyWindows` (default), `allWindows`, `never` |
| `herdr.startServer` | Start Herdr when the Cockpit window opens: `ask`, `always`, `never` |
| `herdr.binaryPath`, `herdr.socketPath` | A herdr binary or socket (named session) Herdr Cockpit doesn't find itself |

## Windows connection compatibility

The socket client also supports Windows Herdr 0.9.3 (protocol 22). API requests and event subscriptions use Windows named pipes; the logical socket path defaults to `%APPDATA%/herdr/herdr.sock`, or `%APPDATA%/herdr/sessions/<name>/herdr.sock` for a named session. The Unix socket behavior on macOS/Linux is unchanged.

If configuring Windows paths, set `herdr.binaryPath` to the full `herdr.exe` path (not its directory), and use the logical socket file path for `herdr.socketPath`, without a `\\.\pipe\` prefix. In JSON settings, escape backslashes or use forward slashes. Reload the window after installing an updated VSIX.

This is connection compatibility, not a claim of complete Windows support: session snapshots, event subscriptions and the VS Code sidebar have been verified locally with Herdr 0.9.3. The POSIX companion plugin and the full feature set have not been validated on Windows, and the memory and CPU figures aren't available there. The existing full test suite uses Unix shell fixtures; the standalone transport regression test can also be run on Windows with `npm run compile` followed by `node out/test/transportTest.js`.

## Privacy and security

Nothing leaves your machine unless you send it. Herdr Cockpit talks to your local Herdr server, runs read-only git in trusted windows, and reads usage from your agents' local files (never credentials). To say what an agent is working on it reads the last prompt you typed from that agent's own session log (Claude Code, Codex), shows it in the sidebar and tab titles and keeps it nowhere else; set `herdr.agentDescription` to `agentTitle` to turn that off. For memory and CPU it reads the system's process list (program names and sizes, never their arguments); `herdr.showResources` turns that off. The one thing that reaches a network is *Finish Task…*: it pushes a branch with the editor's Git support after you confirm, and opens the pull request page only when you click it. See [SECURITY.md](SECURITY.md).

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md). `npm test` needs no editor.

## License

[MIT](LICENSE). Agent logos and bundled libraries: see [media/THIRD_PARTY_NOTICES.md](media/THIRD_PARTY_NOTICES.md).
