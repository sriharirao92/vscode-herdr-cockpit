// Runs inside the test editor started by run.ts: the Cockpit window, against the throwaway hb-vsc Herdr session.
import * as assert from 'assert';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { HerdrClient } from '../../herdrClient';
import { writeClaim } from '../../hubFiles';

const SESSION = process.env.HERDR_HUB_TEST_SESSION ?? '';
const [S1, S2] = (process.env.HERDR_HUB_TEST_SPACES ?? '').split(',');
const BIN = process.env.HERDR_BIN ?? 'herdr';

// The editor runs with a temporary HOME (its Cockpit window); the herdr CLI needs the real one to find the session.
const herdr = (...args: string[]) =>
  JSON.parse(execFileSync(BIN, args, { env: { ...process.env, HOME: process.env.HERDR_HUB_TEST_REAL_HOME, HERDR_SESSION: SESSION }, encoding: 'utf8' }));
/** For herdr commands that print nothing. */
const herdrRun = (...args: string[]) => void execFileSync(BIN, args, { env: { ...process.env, HOME: process.env.HERDR_HUB_TEST_REAL_HOME, HERDR_SESSION: SESSION } });
const panesOf = (ws: string): string[] =>
  herdr('api', 'snapshot')
    .result.snapshot.panes.filter((p: any) => p.workspace_id === ws)
    .map((p: any) => p.pane_id);
const pane = (id: string): any => herdr('api', 'snapshot').result.snapshot.panes.find((p: any) => p.pane_id === id);
/** The end of a pane's output, as text. */
const paneText = (id: string): string =>
  execFileSync(BIN, ['pane', 'read', id, '--source', 'recent-unwrapped', '--lines', '30'], { env: { ...process.env, HOME: process.env.HERDR_HUB_TEST_REAL_HOME, HERDR_SESSION: SESSION }, encoding: 'utf8' });
const lastLine = (id: string) => paneText(id).split('\n').map((l) => l.trim()).filter(Boolean).pop();
/** What the window under test knows about a pane (its model, not Herdr's). */
const known = (id: string) => vscode.commands.executeCommand<{ status?: string; isAgent: boolean; number: string; space: string; cwd?: string } | undefined>('herdr.test.pane', id);
/** A window shortcut as a Herdr tab receives it (the keybinding sends this sequence to the terminal). */
const shortcut = (action: string) => `\x1b]777;herdr-cockpit;${action}\x07`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if (await ok()) return;
    } catch {
      // not yet
    }
    await sleep(200);
  }
  throw new Error(`timed out waiting for: ${what}`);
}
const hubStatus = () => JSON.parse(fs.readFileSync(path.join(os.homedir(), '.herdr-cockpit', 'status', `${vscode.env.uriScheme}.json`), 'utf8'));
/** Herdr Cockpit's tabs: drawn by the extension (a pty), never a shell process. */
const ours = () => vscode.window.terminals.filter((t) => 'pty' in (t.creationOptions as object));
const step = (s: string) => console.log(`[herdr-cockpit test] ${s}`);

export async function run(): Promise<void> {
  try {
    await steps();
  } catch (e) {
    console.log('folders:', JSON.stringify(vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath)));
    console.log('terminals:', JSON.stringify(vscode.window.terminals.map((t) => ({ name: t.name, pty: 'pty' in (t.creationOptions as object), opts: Object.keys(t.creationOptions), exit: t.exitStatus }))));
    console.log('active terminal:', vscode.window.activeTerminal?.name);
    console.log('tabs:', JSON.stringify(vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => `${t.label} <${(t.input as object | undefined)?.constructor?.name ?? 'none'}>`))));
    for (const t of vscode.window.terminals) console.log(`exit ${t.name}:`, JSON.stringify(t.exitStatus));
    for (const t of ours()) {
      const pty: any = (t.creationOptions as vscode.ExtensionTerminalOptions).pty;
      const b = pty.screen?.term.buffer.active;
      const lines = b ? Array.from({ length: pty.screen.rows }, (_, y) => b.getLine(b.viewportY + y)?.translateToString(true)).filter((l: string) => l?.trim()) : 'no screen';
      console.log(`tab ${t.name}: ended=${pty.ended} stream=${!!pty.stream} size=${pty.screen?.cols}x${pty.screen?.rows} screen=`, JSON.stringify(lines));
    }
    console.log('default profile:', JSON.stringify(vscode.workspace.getConfiguration('terminal.integrated').inspect(`defaultProfile.${process.platform === 'darwin' ? 'osx' : 'linux'}`)));
    try {
      console.log('herdr panes S1:', JSON.stringify(panesOf(S1)), 'status:', JSON.stringify(hubStatus()));
    } catch (x) {
      console.log('status unavailable', x);
    }
    throw e;
  }
}

async function steps(): Promise<void> {
  await vscode.extensions.getExtension('sriharirao.herdr-cockpit')!.activate();
  assert.strictEqual(vscode.workspace.workspaceFile?.fsPath, path.join(os.homedir(), '.herdr-cockpit', 'herdr-cockpit.code-workspace'), 'runs in the Cockpit window');
  await until('connected to Herdr', () => hubStatus().connected === true);
  step('connected');

  // 0. The Welcome page (open in a new window) is closed when a space opens.
  await vscode.commands.executeCommand('workbench.action.openWalkthrough');
  await until('the Welcome page', () => vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => t.label === 'Welcome')));

  // 1. Switching to a space opens its pane as a built-in tab.
  await vscode.commands.executeCommand('herdr.switchSpace', { spaceId: S1 });
  try {
    await until('the space tab (a fresh editor can be slow to mount the first space)', () => ours().length === 1, 30_000);
  } catch (e) {
    console.log('folders:', JSON.stringify(vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath)));
    console.log('terminals:', JSON.stringify(vscode.window.terminals.map((t) => ({ name: t.name, pty: 'pty' in (t.creationOptions as object), exit: t.exitStatus }))));
    console.log('status:', JSON.stringify(hubStatus()));
    throw e;
  }
  const first = ours()[0];
  assert.strictEqual(vscode.window.terminals.length, 1, 'no other terminals');
  assert.strictEqual(first.name, '1 Shell', "numbered like its row in the sidebar; Herdr's own tab label (a bare number) isn't repeated");
  await until('the Welcome page closed', () => !vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => t.label === 'Welcome')), 5000);
  step('switch space: built-in tab opened, Welcome page closed');

  // 2. The editor group's "+" (default profile "Herdr Shell") creates a Herdr tab and a built-in tab, tracked.
  // The editor refreshes its list of profiles at most every 2 seconds, so for a moment after the Cockpit window's
  // default-profile setting is first written it doesn't know "Herdr Shell" yet and "+" opens a local shell (seen
  // once the editor started fast enough to get here that early): close that one and press again.
  first.show();
  await sleep(300);
  for (let attempt = 0; ; attempt++) {
    const before = new Set(vscode.window.terminals);
    await vscode.commands.executeCommand('workbench.action.createTerminalEditorSameGroup');
    await until('"+" opened a terminal', () => vscode.window.terminals.some((t) => !before.has(t)));
    const made = vscode.window.terminals.find((t) => !before.has(t))!;
    if ('pty' in (made.creationOptions as object)) break;
    assert.ok(attempt < 5, '"+" keeps opening a local shell instead of a Herdr tab');
    made.dispose();
    await until('the local shell closed', () => !vscode.window.terminals.includes(made));
    first.show();
    await sleep(1000);
  }
  await until('"+" created a Herdr tab and a built-in tab', () => ours().length === 2 && panesOf(S1).length === 2);
  const plus = ours().find((t) => t !== first)!;
  await until('the "+" tab is tracked', () => hubStatus().tabs === 2);
  await until('the "+" tab is numbered', () => plus.name === '2 Shell');
  step('"+": Herdr tab created, built-in tab, tracked, numbered');

  // 3. Selecting in it copies (double-click a word).
  const pty: any = (plus.creationOptions as vscode.ExtensionTerminalOptions).pty;
  pty.handleInput('echo SELECT-ME-42\r');
  const rowOf = () => {
    const b = pty.screen.term.buffer.active;
    for (let y = 0; y < pty.screen.rows; y++) if (b.getLine(b.viewportY + y)?.translateToString(true).trimEnd() === 'SELECT-ME-42') return y; // Herdr paints rows with real spaces
    return -1;
  };
  await until('the output row', () => rowOf() >= 0);
  const y = rowOf() + 1;
  const saved = await vscode.env.clipboard.readText();
  try {
    pty.handleInput(`\x1b[<0;3;${y}M\x1b[<0;3;${y}m`);
    pty.handleInput(`\x1b[<0;3;${y}M\x1b[<0;3;${y}m`);
    await until('the word on the clipboard', async () => (await vscode.env.clipboard.readText()) === 'SELECT-ME-42', 5000);
  } finally {
    await vscode.env.clipboard.writeText(saved);
  }
  step('double-click copied the word');

  // 3a. A drag held on the top row scrolls Herdr's scrollback and keeps selecting; Backspace deletes a selection
  //     on the line being typed.
  const rows = (): string[] => {
    const b = pty.screen.term.buffer.active;
    return Array.from({ length: pty.screen.rows }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true).trimEnd() ?? '');
  };
  pty.handleInput('clear; seq 1 200\r');
  await until('the seq output', () => rows().includes('195'));
  const from = rows().indexOf('195') + 1;
  const top = Number(rows()[0]) || 200; // the first number on screen (the tab may be taller than the output)
  const saved2 = await vscode.env.clipboard.readText();
  try {
    pty.handleInput(`\x1b[<0;3;${from}M\x1b[<32;3;${from - 1}M\x1b[<32;1;1M`);
    await until('scrolled back while the drag is held on the top row', () => Number(rows()[0]) < Math.max(2, top - 10), 8000);
    pty.handleInput('\x1b[<0;1;1m');
    let lines: string[] = [];
    await until('the selection on the clipboard', async () => (lines = (await vscode.env.clipboard.readText()).split('\n')).at(-1) === '195', 5000);
    assert.ok(Number(lines[0]) < top && lines.every((l, i) => Number(l) === Number(lines[0]) + i), `contiguous rows from the scrollback (top was ${top}): ${lines.join(',')}`);
    step(`a drag held on the top row scrolled and selected ${lines.length} rows`);

    pty.handleInput('\x03echo hello world');
    const at = () => rows().findIndex((l) => l.endsWith('echo hello world'));
    await until('the typed line', () => at() >= 0);
    const yy = at() + 1;
    const xx = rows()[at()].lastIndexOf('hello') + 2;
    pty.handleInput(`\x1b[<0;${xx};${yy}M\x1b[<0;${xx};${yy}m\x1b[<0;${xx};${yy}M\x1b[<0;${xx};${yy}m`);
    await until('"hello" selected', async () => (await vscode.env.clipboard.readText()) === 'hello', 5000);
    pty.handleInput('\x7f');
    await until('Backspace deleted the selection', () => rows()[yy - 1].endsWith('echo  world'), 5000);
    pty.handleInput('\x03');
  } finally {
    await vscode.env.clipboard.writeText(saved2);
  }
  step('Backspace deleted the selected word from the line being typed');

  // 3a'. Find: ⌘F's keybinding runs sendSequence with the tab's private sequence. It searches the whole history in
  //      Herdr and scrolls Herdr's view to each match.
  const seq = (a: string) => `\x1b]777;herdr-cockpit;${a}\x07`;
  const pid: string = pty.paneId;
  const scrollOf = () => pane(pid)?.scroll ?? {};
  plus.show();
  await sleep(300);
  pty.handleInput('clear; for i in $(seq 1 300); do echo "item $i"; done; echo FINDME-77\r');
  await until('the output', () => rows().includes('FINDME-77'));
  await vscode.commands.executeCommand('workbench.action.terminal.sendSequence', { text: seq('find') });
  await until('the find bar is open', () => !!pty.find);
  pty.handleInput('item 42');
  await until('"item 42" found and scrolled to', () => pty.find?.cur === 0 && rows().includes('item 42'), 8000);
  assert.strictEqual(pty.find.matches.length, 1);
  assert.ok(scrollOf().offset_from_bottom > 0, 'Herdr scrolled back to it');
  pty.handleInput('\x15/item 1\\d$/');
  await until('a regex: 10 matches, starting at the one above the last', () => pty.find?.matches.length === 10 && pty.find.cur === 9 && rows().includes('item 19'), 8000);
  pty.handleInput('\r');
  await until('Enter: the older one', () => pty.find.cur === 8 && rows().includes('item 18'), 5000);
  pty.handleInput('\x1b[B');
  await until('↓: the newer one', () => pty.find.cur === 9, 5000);
  pty.handleInput('\x1b');
  await until('Esc closes the bar', () => !pty.find);
  step('find: whole history, regex, Enter / ↓ between matches, Esc closes');

  pty.handleInput(seq('top'));
  await until('scrolled to the top of the history', () => scrollOf().offset_from_bottom > 0 && scrollOf().offset_from_bottom === scrollOf().max_offset_from_bottom);
  pty.handleInput(seq('bottom'));
  await until('back at the bottom', () => scrollOf().offset_from_bottom === 0);
  step('scroll to top / bottom of the history');

  await vscode.commands.executeCommand('herdr.terminal.openOutput');
  await until('the output in an editor', () => !!vscode.window.activeTextEditor?.document.getText().includes('FINDME-77'));
  assert.ok(vscode.window.activeTextEditor!.document.getText().includes('item 1\n'), 'the whole history, not just the screen');
  await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  step('Open Output in Editor: the whole history in a document');

  plus.show();
  await sleep(300);
  const saved3 = await vscode.env.clipboard.readText();
  try {
    pty.handleInput('\x03echo hello world');
    const at2 = () => rows().findIndex((l) => l.endsWith('echo hello world'));
    await until('the typed line', () => at2() >= 0);
    const y2 = at2() + 1;
    const x2 = rows()[at2()].lastIndexOf('hello') + 2;
    pty.handleInput(`\x1b[<0;${x2};${y2}M\x1b[<0;${x2};${y2}m\x1b[<0;${x2};${y2}M\x1b[<0;${x2};${y2}m`);
    await until('"hello" selected', async () => (await vscode.env.clipboard.readText()) === 'hello', 5000);
    pty.handleInput('X');
    await until('typing replaced the selection', () => rows()[y2 - 1].endsWith('echo X world'), 5000);
    const xe = rows()[y2 - 1].lastIndexOf('echo') + 1;
    pty.handleInput(`\x1b[<8;${xe};${y2}M\x1b[<8;${xe};${y2}m`); // Option+click on "echo"
    await sleep(300);
    pty.handleInput('Y');
    await until('Option+click moved the cursor', () => rows()[y2 - 1].endsWith('Yecho X world'), 5000);
    pty.handleInput('\x03');

    // The same in a command that runs over three rows, with the cursor at its end: the tab walks the cursor up
    // to the selection, checks where it is, and only then deletes.
    const cols: number = pty.screen.cols;
    const words = Array.from({ length: Math.ceil((cols * 2 + 10) / 8) }, (_, i) => `w${String(i).padStart(3, '0')}xx`);
    const squashed = () => rows().join('').replace(/\s+/g, '');
    pty.handleInput('clear\r');
    await until('a clear screen', () => !squashed().includes('Yecho'));
    pty.handleInput(`echo FARWORD ${words.join(' ')}`);
    await until('the long line', () => squashed().includes(`echoFARWORD${words.join('')}`));
    const far = rows().findIndex((l) => l.includes('echo FARWORD'));
    assert.ok(rows().findIndex((l) => l.includes(words[words.length - 1])) >= far + 2, 'the line runs over three rows');
    const fx = rows()[far].indexOf('FARWORD') + 3;
    pty.handleInput(`\x1b[<0;${fx};${far + 1}M\x1b[<0;${fx};${far + 1}m\x1b[<0;${fx};${far + 1}M\x1b[<0;${fx};${far + 1}m`);
    await until('"FARWORD" selected', async () => (await vscode.env.clipboard.readText()) === 'FARWORD', 5000);
    pty.handleInput('\x7f');
    await until('Backspace deleted a selection two rows above the cursor', () => squashed().includes(`echo${words.join('')}`));
    assert.ok(rows()[far].includes('echo  w000xx'), 'exactly the word: the spaces around it stay');
    const fe = rows()[far].indexOf('echo') + 1;
    pty.handleInput(`\x1b[<8;${fe};${far + 1}M\x1b[<8;${fe};${far + 1}m`); // Option+click on "echo", two rows up
    await sleep(1200);
    pty.handleInput('Z');
    await until('Option+click moved the cursor up two rows', () => squashed().includes(`Zecho${words.join('')}`));
    pty.handleInput('\x03');
  } finally {
    await vscode.env.clipboard.writeText(saved3);
  }
  step('typing replaced a selection; Option+click moved the cursor; both also across the rows of a long command');

  // 3b. Renaming the tab (its Rename... = renameWithArg on the active terminal) renames the pane in Herdr.
  const plusPane = panesOf(S1).find((id) => id !== panesOf(S1)[0])!;
  plus.show();
  await sleep(300);
  await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name: 'logs here' });
  await until('the pane renamed in Herdr', () => pane(plusPane)?.label === 'logs here');
  await until('the tab keeps its number', () => plus.name === '2 logs here');
  // Editing a numbered title: the number and the topic are ours, the rest is the name.
  await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name: '2 build logs · whatever' });
  await until('only the name went to Herdr', () => pane(plusPane)?.label === 'build logs' && plus.name === '2 build logs');
  await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name: 'logs here' });
  await until('renamed back', () => pane(plusPane)?.label === 'logs here' && plus.name === '2 logs here');
  step('renaming a tab renamed the pane in Herdr; the number stays'); 

  // 3c. A pane renamed in Herdr renames its tab, without taking focus.
  const firstPane = panesOf(S1).find((id) => id !== plusPane)!;
  herdr('pane', 'rename', firstPane, 'from herdr');
  await until('the tab renamed (Herdr sends no rename event: the 5s poll picks it up)', () => first.name === '1 from herdr', 12_000);
  assert.strictEqual(vscode.window.activeTerminal, plus, 'focus stayed on the active tab');
  step('a pane renamed in Herdr renamed its tab, focus unchanged');

  // 3d. Split Terminal on a Herdr tab splits that pane in Herdr (same Herdr tab), in a new editor group.
  first.show();
  await sleep(300);
  const groups = vscode.window.tabGroups.all.length;
  await vscode.commands.executeCommand('workbench.action.terminal.split');
  await until('the split pane in Herdr', () => panesOf(S1).length === 3);
  const splitPane = panesOf(S1).find((id) => id !== firstPane && id !== plusPane)!;
  assert.strictEqual(pane(splitPane).tab_id, pane(firstPane).tab_id, 'split into the same Herdr tab');
  await until('a third built-in tab, tracked', () => ours().length === 3 && hubStatus().tabs === 3);
  assert.ok(vscode.window.tabGroups.all.length > groups, 'beside it, in a new editor group');
  step('Split Terminal split the pane in Herdr');

  // 3e. An agent started in a shell tab. VS Code can't change a tab's icon, so the tab is replaced by one with the
  // agent's logo, in the same place, without touching the pane. (`claude` here is cat under that name: Herdr
  // detects agents by their process.)
  const termOf = (id: string) => ours().find((t) => ((t.creationOptions as vscode.ExtensionTerminalOptions).pty as any).paneId === id);
  const iconOf = (t: vscode.Terminal | undefined): string => {
    const i: any = (t?.creationOptions as vscode.ExtensionTerminalOptions | undefined)?.iconPath;
    return i instanceof vscode.ThemeIcon ? `$(${i.id})` : String(i?.path ?? i?.light?.path ?? i);
  };
  const terminalTabs = () => vscode.window.tabGroups.all.map((g) => g.tabs.filter((t) => t.input instanceof vscode.TabInputTerminal).map((t) => t.label));
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hba.'));
  fs.symlinkSync('/bin/cat', path.join(agentDir, 'claude'));
  plus.show();
  await sleep(400);
  assert.strictEqual(iconOf(plus), '$(terminal)');
  const tabsBefore = terminalTabs();
  pty.handleInput(`clear; ${path.join(agentDir, 'claude')}\r`);
  await until('Herdr sees an agent in the pane', () => pane(plusPane)?.agent === 'claude');
  await until('the tab was replaced by one with the Claude logo', () => !!termOf(plusPane) && termOf(plusPane) !== plus && /claude-color\.svg$/.test(iconOf(termOf(plusPane))));
  const agentTab = termOf(plusPane)!;
  await until('the old tab is gone', () => !ours().includes(plus) && hubStatus().tabs === 3);
  assert.strictEqual(plus.exitStatus?.reason, vscode.TerminalExitReason.Extension, 'replaced by us: nothing closes in Herdr');
  assert.ok(panesOf(S1).includes(plusPane), 'the pane is untouched');
  await until('named after the agent', () => agentTab.name === '2 Claude');
  assert.deepStrictEqual(terminalTabs(), tabsBefore.map((g) => g.map((l) => (l === '2 logs here' ? '2 Claude' : l))), 'in the same place among the tabs');
  assert.strictEqual(vscode.window.activeTerminal, agentTab, 'and still the tab in front');
  const agentPty: any = (agentTab.creationOptions as vscode.ExtensionTerminalOptions).pty;
  await until('the new tab shows the pane', () => agentPty.screen && !agentPty.ended && agentPty.observing === false);
  step("an agent started in a shell tab: the tab got the agent's logo, in place");

  // 3f. The title follows what the agent was last asked (from the agent's own session log).
  const sessionId = '0a1b2c3d-1111-2222-3333-444455556666';
  const logFile = path.join(os.homedir(), '.claude', 'projects', 'p', `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, JSON.stringify({ type: 'last-prompt', lastPrompt: 'Can you add retries to the uploader? Thanks.' }) + '\n');
  // Over the socket, for `resume_argv`: after a restart Herdr resumes a pane that has an agent session, and for a
  // "claude" pane that is the real `claude --resume <id>`. With this it runs `true` instead.
  await new HerdrClient(() => vscode.workspace.getConfiguration('herdr').get<string>('socketPath')!).request('pane.report_agent_session', {
    pane_id: plusPane,
    source: 'herdr:claude',
    agent: 'claude',
    agent_session_id: sessionId,
    resume_argv: ['true'],
  });
  await until('the title says what it was asked', () => agentTab.name === '2 Claude · add retries to the uploader', 20_000);
  fs.appendFileSync(logFile, JSON.stringify({ type: 'last-prompt', lastPrompt: 'now fix the flaky login test' }) + '\n');
  await until('and follows the next prompt', () => agentTab.name === '2 Claude · fix the flaky login test', 20_000);
  assert.strictEqual(pane(plusPane)?.label, 'logs here', "our titles are never taken for a rename: the pane's label is untouched");
  assert.strictEqual(vscode.window.activeTerminal, agentTab, 'retitled without moving focus');
  step("the tab's title follows the agent's latest prompt");

  // 3f2. Messages. A reply typed in the agent's row (the sidebar sends this command), and a file's lines with a
  // request from the editor: the only agent working in that file's folder gets it, as "file:lines: request".
  await vscode.commands.executeCommand('herdr.messageAgent', { paneId: plusPane, text: 'hello from the sidebar' });
  await until('the reply reached the agent', () => paneText(plusPane).includes('hello from the sidebar'));
  const agentCwd = (await known(plusPane))!.cwd!;
  const notesFile = path.join(agentCwd, 'notes.txt');
  fs.writeFileSync(notesFile, 'one\ntwo\nthree\nfour\n');
  const quickFix = vscode.commands.executeCommand('herdr.sendToAgent', { uri: vscode.Uri.file(notesFile), range: new vscode.Range(1, 0, 2, 5), ask: 'tidy these lines' });
  await sleep(800); // its input box, with the request filled in
  await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
  await quickFix;
  await until('the lines and the request reached the agent', () => paneText(plusPane).includes('notes.txt:2-3: tidy these lines'));
  // With nothing to say yet, only the reference lands in its input box (no Enter), and its tab comes forward.
  first.show();
  await until('another tab in front', () => vscode.window.activeTerminal === first);
  const refOnly = vscode.commands.executeCommand('herdr.sendToAgent', vscode.Uri.file(notesFile));
  await sleep(800);
  await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
  await refOnly;
  await until('the reference is in its input, unsent', () => lastLine(plusPane) === 'notes.txt');
  await until('and its tab is in front', () => vscode.window.activeTerminal === agentTab);
  agentPty.handleInput('\x15'); // clear what was typed (Ctrl+U)
  step('messages: a reply from the sidebar, a file with a request, a bare reference');

  // 3f3. Notes on a reviewed file go to the agent as one message, in line order, and are cleared.
  await vscode.commands.executeCommand('herdr.test.note', notesFile, 3, 4, 'this one second');
  await vscode.commands.executeCommand('herdr.test.note', notesFile, 1, 1, 'this one first');
  assert.strictEqual(await vscode.commands.executeCommand('herdr.test.notes'), 2);
  await vscode.commands.executeCommand('herdr.note.send');
  await until('the notes reached the agent', () => /Review comments on your changes:\s+- notes\.txt:1: this one first\s+- notes\.txt:3-4: this one second/.test(paneText(plusPane)));
  assert.strictEqual(await vscode.commands.executeCommand('herdr.test.notes'), 0, 'sent notes are cleared');
  step('review notes went to the agent as one message');

  // 3f4. The window's shortcuts work while a Herdr tab has the keyboard: the tab passes them on.
  agentPty.handleInput(shortcut('tab-1'));
  await until('tab 1 of the space', () => vscode.window.activeTerminal === first);
  ((first.creationOptions as vscode.ExtensionTerminalOptions).pty as any).handleInput(shortcut('tab-2'));
  await until('tab 2 of the space', () => vscode.window.activeTerminal === agentTab);
  assert.ok(!paneText(plusPane).includes('herdr-cockpit;'), 'the program never sees the shortcut');
  agentPty.handleInput(shortcut('go-to'));
  await sleep(600); // the list of agents and shells
  await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
  step('shortcuts pressed in a Herdr tab: tab 1, tab 2, the go-to list');

  // 3f5. A blocked agent's numbered question, answered from the sidebar. In a pane of its own: Herdr keeps the
  // agent label on a pane that was given a reported state, even after the program exits.
  const asked: string = herdr('tab', 'create', '--workspace', S1).result.root_pane.pane_id;
  herdrRun('pane', 'send-text', asked, `clear; ${path.join(agentDir, 'claude')}\n`);
  await until('an agent in the new pane', () => pane(asked)?.agent === 'claude');
  herdrRun('pane', 'send-text', asked, 'Do you want to proceed?\n1. Yes\n2. No\n');
  herdrRun('pane', 'report-agent', asked, '--source', 'cockpit-test', '--agent', 'claude', '--state', 'blocked', '--seq', '1');
  await until('the window sees it blocked', async () => (await known(asked))?.status === 'blocked');
  await until('its question is on screen', () => lastLine(asked) === '2. No');
  // A click on a button drawn from another question presses nothing ("1" could approve something else).
  void vscode.commands.executeCommand('herdr.answerAgent', { paneId: asked, key: '1', expect: '1. Approve\n2. Deny' });
  // Text can't be typed into a blocked agent either: Herdr refuses, and so do we.
  void vscode.commands.executeCommand('herdr.messageAgent', { paneId: asked, text: 'never typed' });
  await sleep(2000);
  assert.strictEqual(lastLine(asked), '2. No', 'nothing was pressed or typed');
  await vscode.commands.executeCommand('herdr.answerAgent', { paneId: asked, key: '2', expect: '1. Yes\n2. No' });
  await until('the answer was pressed', () => lastLine(asked) === '2');
  assert.ok(!paneText(asked).includes('never typed'));
  herdr('pane', 'close', asked);
  await until('its pane is gone', () => !pane(asked));
  await vscode.commands.executeCommand('notifications.clearAll');
  step("a blocked agent's question: answered only when it's the one shown");

  // 3g. The agent exits: the tab goes back to a shell's icon and name.
  herdrRun('pane', 'send-text', plusPane, '\x04');
  await until('Herdr sees a shell again', () => !pane(plusPane)?.agent);
  await until('the tab is a shell tab again', () => !!termOf(plusPane) && termOf(plusPane) !== agentTab && iconOf(termOf(plusPane)) === '$(terminal)' && termOf(plusPane)!.name === '2 logs here');
  await until('one tab per pane', () => !ours().includes(agentTab) && hubStatus().tabs === 3);
  fs.rmSync(agentDir, { recursive: true, force: true });
  step('the agent exited: back to a shell tab');

  // 3h. Review: what's uncommitted, and everything on the branch since it left its base (agents sometimes commit).
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hbr.'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'one\n');
  fs.writeFileSync(path.join(repo, 'gone.txt'), 'one\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'feat/work');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(repo, 'c.txt'), 'new\n');
  git('rm', '-q', 'gone.txt');
  git('add', '.');
  git('commit', '-q', '-m', 'the agent committed this');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'two\n'); // and left this uncommitted
  fs.writeFileSync(path.join(repo, 'd.txt'), 'untracked\n');
  const plan: any = await vscode.commands.executeCommand('herdr.test.reviewPlan', repo);
  assert.strictEqual(typeof plan, 'object', `a plan, not: ${plan}`);
  const shape = (id: string) => plan.scopes.find((s: any) => s.id === id)?.files.map((f: any) => `${f.letter} ${f.rel}${f.left ? '' : ' (new)'}${f.right ? '' : ' (deleted)'}`);
  assert.deepStrictEqual(shape('uncommitted'), ['M b.txt', 'U d.txt (new)']);
  assert.deepStrictEqual(shape('branch'), ['M a.txt', 'M b.txt', 'A c.txt (new)', 'U d.txt (new)', 'D gone.txt (deleted)'], 'committed and uncommitted work since the branch left main');
  assert.deepStrictEqual([plan.branch, plan.scopes.find((s: any) => s.id === 'branch').baseName, plan.scopes.find((s: any) => s.id === 'branch').commits], ['feat/work', 'main', 1]);
  const opened = await vscode.commands.executeCommand<{ title: string; how: string }>('herdr.test.reviewOpen', repo, 'branch');
  const reviewTitle = opened.title;
  assert.strictEqual(opened.how, 'multi', "the editor's multi-file diff took it");
  // The editor adds the count to the title: "… (5 files)".
  const isReview = (t: vscode.Tab) => t.label.startsWith(reviewTitle);
  await until(`all of it in one multi-file diff editor ("${reviewTitle}")`, () => vscode.window.tabGroups.all.some((g) => g.tabs.some(isReview)));
  const reviewTabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(isReview);
  assert.deepStrictEqual(reviewTabs.map((t) => t.label), [`${reviewTitle} (5 files)`], 'one tab for the five files, not one per file');
  await vscode.window.tabGroups.close(reviewTabs);
  fs.rmSync(repo, { recursive: true, force: true });
  step('review: uncommitted and whole-branch scopes; a scope opens as one multi-file diff');

  // 3i. Finishing a task pushes its branch: the first push sets the upstream, and then there's nothing left.
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hbp.'));
  const remoteDir = path.join(work, 'remote.git');
  // A name of its own: Herdr puts worktrees in ~/.herdr/worktrees/<repository name>, next to your real ones.
  const taskRepo = path.join(work, `hb-vsc-task-${process.pid}`);
  fs.mkdirSync(taskRepo);
  const tgit = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  tgit(work, 'init', '-q', '--bare', remoteDir);
  tgit(taskRepo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(taskRepo, 'a.txt'), 'one\n');
  tgit(taskRepo, 'add', '.');
  tgit(taskRepo, 'commit', '-q', '-m', 'base');
  tgit(taskRepo, 'remote', 'add', 'origin', remoteDir);
  tgit(taskRepo, 'push', '-q', '-u', 'origin', 'main');
  tgit(taskRepo, 'checkout', '-q', '-b', 'feat/retries');
  fs.writeFileSync(path.join(taskRepo, 'a.txt'), 'two\n');
  tgit(taskRepo, 'commit', '-q', '-am', 'work');
  fs.writeFileSync(path.join(taskRepo, 'left.txt'), 'not committed\n');
  const before: any = await vscode.commands.executeCommand('herdr.test.pushPlan', taskRepo);
  assert.deepStrictEqual(
    [before.branch, before.remote?.name, before.needed, before.setUpstream, before.what, before.dirty],
    ['feat/retries', 'origin', true, true, 'the new branch', 1],
    'a branch the remote has never seen, and one uncommitted file to warn about',
  );
  assert.strictEqual(await vscode.commands.executeCommand('herdr.test.push', taskRepo), 'pushed');
  assert.strictEqual(tgit(remoteDir, 'rev-parse', 'feat/retries').trim(), tgit(taskRepo, 'rev-parse', 'HEAD').trim(), 'the remote has the branch');
  const after: any = await vscode.commands.executeCommand('herdr.test.pushPlan', taskRepo);
  assert.deepStrictEqual([after.needed, after.setUpstream], [false, false], 'pushed and tracking: nothing left to push');
  step('finish task: the branch is pushed and tracks its remote');

  // 3j. A new task: a worktree space on a new branch, an agent in it, the task as its first prompt. The agent is
  // a stand-in (cat under the name of an agent kind that isn't installed here), put on the panes' PATH by run.ts.
  const fakeBin = process.env.HERDR_HUB_TEST_FAKE_BIN;
  if (fakeBin) {
    const baseSpace: string = herdr('workspace', 'create', '--cwd', taskRepo, '--label', 'vsc-task').result.workspace.workspace_id;
    const spaceIds = () => herdr('api', 'snapshot').result.snapshot.workspaces.map((w: any) => w.workspace_id as string);
    const spacesBefore = spaceIds();
    const taskPane = await vscode.commands.executeCommand<string | undefined>('herdr.test.createTask', baseSpace, 'feat/first-task', 'muse', 'add retries to the uploader');
    assert.ok(taskPane, 'the task was set up');
    const taskSpace = spaceIds().find((id: string) => !spacesBefore.includes(id))!;
    assert.ok(taskSpace, 'a new space');
    const taskInfo = pane(taskPane);
    const taskWs = herdr('api', 'snapshot').result.snapshot.workspaces.find((w: any) => w.workspace_id === taskSpace);
    assert.strictEqual(taskWs.label, 'feat/first-task', 'named after the branch');
    assert.strictEqual(tgit(taskInfo.cwd, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'feat/first-task', 'its folder is a checkout of the new branch');
    assert.notStrictEqual(fs.realpathSync(taskInfo.cwd), fs.realpathSync(taskRepo), "a worktree of its own: the original checkout isn't touched");
    assert.strictEqual(taskInfo.agent, 'muse', 'the agent runs in it');
    await until('the task is its first prompt', () => paneText(taskPane).includes('add retries to the uploader'));
    await until('the window moved to the new space, the agent in a tab with its number', () => !!termOf(taskPane) && termOf(taskPane)!.name.startsWith('1 Muse'));
    // Clean up: Herdr deletes the worktree folder with the space.
    herdr('worktree', 'remove', '--workspace', taskSpace, '--force');
    await until('the worktree is gone', () => !fs.existsSync(taskInfo.cwd) && !spaceIds().includes(taskSpace));
    // The folder Herdr made for this repository's worktrees, if it's ours and empty (rmdir refuses otherwise).
    for (let dir = path.dirname(taskInfo.cwd); dir.includes(path.basename(taskRepo)); dir = path.dirname(dir)) {
      try {
        fs.rmdirSync(dir);
      } catch {
        break;
      }
    }
    herdr('workspace', 'close', baseSpace);
    await vscode.commands.executeCommand('herdr.switchSpace', { spaceId: S1 });
    await until('back in the first space', () => hubStatus().space === 'vsc-int-1' && hubStatus().tabs === 3);
    step('new task: worktree space, agent started, first prompt sent');
  } else {
    console.log('[herdr-cockpit test] (skipped: new task — the Herdr session was already running, without the stand-in agent on its PATH)');
  }
  fs.rmSync(work, { recursive: true, force: true });

  // 4. Closing the tab yourself (its X: close that exact tab) closes the idle shell in Herdr.
  const plusTab = vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.input instanceof vscode.TabInputTerminal && t.label === '2 logs here');
  assert.ok(plusTab, 'the tab is in the editor area');
  // (The space was left and opened again for the new task, so its tabs are new ones.)
  const closing = termOf(plusPane)!;
  await vscode.window.tabGroups.close(plusTab);
  await until('the tab closed', () => !ours().includes(closing));
  assert.strictEqual(closing.exitStatus?.reason, vscode.TerminalExitReason.User, 'closed by the user');
  await until('the pane closed in Herdr', () => panesOf(S1).length === 2 && !panesOf(S1).includes(plusPane));
  step('closing the tab closed the shell in Herdr');

  // 4b. Pinned spaces lead the sidebar in the order they were pinned, and every pane's programs are measured.
  type Sidebar = { order: string[]; pinned: string[]; memory: Record<string, number> };
  const sidebar = () => vscode.commands.executeCommand<Sidebar>('herdr.test.sidebar');
  await vscode.commands.executeCommand('herdr.pinToTop', { spaceId: S2 });
  await vscode.commands.executeCommand('herdr.pinToTop', { spaceId: S1 });
  const pinned = await sidebar();
  assert.deepStrictEqual(pinned.order.slice(0, 2), [S2, S1], 'pinned spaces first, in pin order');
  assert.strictEqual(pinned.pinned.length, 2);
  if (process.platform !== 'win32')
    for (const id of panesOf(S1)) assert.ok(pinned.memory[id] > 0, `memory of ${id}'s shell and what it runs`);
  step('pinned spaces lead the sidebar; memory is measured per pane');

  // 5. Switching spaces only detaches: the first space's pane keeps running. The switch is the "previous space"
  // shortcut pressed in a Herdr tab: from the second place in the sidebar to the first.
  const firstNow = termOf(panesOf(S1)[0])!;
  assert.ok(ours().includes(firstNow), "the first pane's tab is open");
  ((firstNow.creationOptions as vscode.ExtensionTerminalOptions).pty as any).handleInput(shortcut('space-previous'));
  await until('the other space tab', () => ours().length === 1 && ours()[0] !== firstNow);
  assert.strictEqual(firstNow.exitStatus?.reason, vscode.TerminalExitReason.Extension);
  await sleep(500);
  assert.strictEqual(panesOf(S1).length, 2, 'still running in Herdr');
  await vscode.commands.executeCommand('herdr.unpinFromTop', { spaceId: S1 });
  await vscode.commands.executeCommand('herdr.unpinFromTop', { spaceId: S2 });
  assert.deepStrictEqual((await sidebar()).pinned, [], 'unpinned');
  step('the previous-space shortcut switched spaces; switching only detached');

  // 5b. Another client takes the pane over: the tab keeps showing it read-only and says who has it (from the
  // claim that client's Cockpit window wrote), and typing in it takes control back.
  const s2tab = ours()[0];
  const s2pane = panesOf(S2)[0];
  const s2pty: any = (s2tab.creationOptions as vscode.ExtensionTerminalOptions).pty;
  const realEnv = { ...process.env, HOME: process.env.HERDR_HUB_TEST_REAL_HOME, HERDR_SESSION: SESSION };
  const kiro = spawn('sleep', ['120']); // stands in for Kiro's extension host
  // Like a Cockpit window: the claim first, then take the pane.
  writeClaim(vscode.workspace.getConfiguration('herdr').get<string>('socketPath')!, s2pane, { editor: 'Kiro', scheme: 'kiro', pid: kiro.pid!, at: Date.now() });
  const other = spawn(BIN, ['terminal', 'session', 'control', s2pane, '--takeover', '--cols', '80', '--rows', '24'], { env: realEnv });
  let otherOut = '';
  other.stdout.on('data', (d) => (otherOut += d));
  try {
    await until('the tab shows the pane read-only', () => s2pty.observing === true);
    assert.ok(ours().includes(s2tab) && !s2pty.ended, 'the tab stays open');
    assert.match(s2pty.note(), /Kiro is using this pane · type here to take it back/);
    execFileSync(BIN, ['pane', 'send-text', s2pane, 'echo SEEN-READ-ONLY\n'], { env: realEnv });
    const screenHas = (text: string) => {
      const b = s2pty.screen.term.buffer.active;
      for (let y = 0; y < s2pty.screen.rows; y++) if (b.getLine(b.viewportY + y)?.translateToString(true).includes(text)) return true;
      return false;
    };
    await until('read-only output keeps coming', () => screenHas('SEEN-READ-ONLY'));
    step('taken over: the tab shows the pane read-only and names who has it');

    s2pty.handleInput('x'); // takes control back; the keystroke itself isn't sent
    await until('control taken back', () => s2pty.observing === false && /taken over/.test(otherOut));
    s2pty.handleInput('echo BACK-IN-CONTROL\r');
    await until('typing works again', () => screenHas('BACK-IN-CONTROL'));
    assert.ok(!screenHas('xecho BACK'), 'the keystroke that took control back was not sent');
    step('typing took control back');
  } finally {
    other.kill();
    kiro.kill();
  }

  // (For 7: another editor's Cockpit window has S1's first pane. Closing S2's last pane below makes Herdr focus S1,
  // which this window follows, so the claim must exist first.)
  const [p1, p2] = panesOf(S1);
  const kiro2 = spawn('sleep', ['120']);
  writeClaim(vscode.workspace.getConfiguration('herdr').get<string>('socketPath')!, p1, { editor: 'Kiro', scheme: 'kiro', pid: kiro2.pid!, at: Date.now() });

  // 6. A pane closed in Herdr closes its tab here (reason Extension: nothing is closed back in Herdr).
  herdr('pane', 'close', panesOf(S2)[0]);
  await until('the tab of the closed pane closed', () => !ours().includes(s2tab));
  assert.strictEqual(s2tab.exitStatus?.reason, vscode.TerminalExitReason.Extension);
  assert.strictEqual(panesOf(S1).length, 2, 'other spaces untouched');
  step('a pane closed in Herdr closed its tab');

  // 7. Following a space switch made in Herdr, a pane another editor's Cockpit window has stays with it: shown
  // read-only here. The space's other panes are taken as usual.
  try {
    execFileSync(BIN, ['workspace', 'focus', S1], { env: realEnv });
    const ptyOf = (id: string): any => ours().map((t) => (t.creationOptions as vscode.ExtensionTerminalOptions).pty as any).find((x) => x.paneId === id);
    await until('followed to the space, both panes as tabs', () => !!ptyOf(p1)?.screen && !!ptyOf(p2)?.screen);
    await until("Kiro's pane read-only, the other one controlled", () => ptyOf(p1).observing === true && ptyOf(p2).observing === false);
    assert.match(ptyOf(p1).note(), /^.*Kiro is using this pane/);
    step('following Herdr: a pane another window has is shown read-only, the others are taken');
  } finally {
    kiro2.kill();
  }
}
