// Pure tests for shell/agent summaries and the sidebar view state. Inputs are real outputs
// captured from herdr 0.9.1 panes. No VS Code or socket needed.
import * as fs from 'fs';
import * as path from 'path';
import * as assert from 'assert';
import { describeProcess, isShellProcess, summarizeAgent, summarizeShell } from '../activity';
import * as vm from 'vm';
import { attachOrder, mostUrgent, normalize } from '../model';
import { attentionOrder, buildViewState, headline, nameFromTitle, orderByActivity, orderSpaces, paneName, paneTitle } from '../viewState';
import { choicesKey } from '../agentTalk';
import type { PaneActivity } from '../activity';
import type { PaneProcessInfo, SessionSnapshotResult } from '../herdrTypes';

const zsh: PaneProcessInfo = { pane_id: 'w2:p5', foreground_process_group_id: 1, foreground_processes: [{ pid: 1, name: 'zsh', argv: ['-zsh'] }] };
const P = 'dev@laptop api-service %';

// ---- processes
assert.strictEqual(
  describeProcess({ pid: 1, name: 'Python', argv: ['/Library/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python', 'app.py'] }),
  'python app.py',
);
assert.strictEqual(describeProcess({ pid: 1, name: 'vim', argv: ['vi', '/Users/dev/code/api-service/config.yaml'] }), 'vi config.yaml');
assert.strictEqual(describeProcess({ pid: 1, name: 'node', argv: ['/opt/homebrew/bin/npm', 'run', 'dev'] }), 'npm run dev');
assert.strictEqual(describeProcess({ pid: 1, name: 'python3', argv: ['python3', '-m', 'http.server', '8000'] }), 'python3 -m http.server');
assert.ok(isShellProcess('zsh (kiro-cli-term)') && isShellProcess('zsh (kiro-cli-t') && isShellProcess('-zsh') && !isShellProcess('python'), 'wrapped shells are shells, even with the name truncated');
console.log('✓ describeProcess');

// ---- shell at prompt: last command, its output, failure detection
let s = summarizeShell(zsh, ['AUTOSSH_GATETIME=0 autossh -M 0 -f -N -i /Users/dev/.ssh/tunnel.pem \\', 'Connection to localhost port 5433 [tcp/*] succeeded!', 'tunnel up', P].map((l, i) => (i === 0 ? `${P} ${l}` : l)).join('\n'));
assert.deepStrictEqual(s, { state: 'prompt', command: 'autossh -M 0 -f -N -i tunnel.pem', typed: undefined, output: ['Connection to localhost port 5433 [tcp/*] succeeded!', 'tunnel up'], failed: false });
s = summarizeShell(zsh, [`${P} ssh -i /k/key.pem host`, 'ssh: connect to host 192.0.2.10 port 22: Connection refused', `${P} ssh -i /k/key.pem host`].join('\n'));
assert.strictEqual(s.command, 'ssh -i key.pem host');
assert.strictEqual(s.typed, undefined, 'recalled history equal to last command is not "typed"');
assert.strictEqual(s.failed, true);
s = summarizeShell(zsh, [`${P} ls`, 'a b', `${P} git push`].join('\n'));
assert.strictEqual(s.typed, 'git push');
s = summarizeShell(zsh, ['Restored session: Fri Oct  2', `${P} cd ~/Desktop`, P, ''].join('\n'));
assert.deepStrictEqual([s.command, s.output], ['cd ~/Desktop', []]);
// venv-prefixed prompts and activation commands typed by an editor extension (real herdr output)
const V = '(api-service) dev@laptop api-service %';
s = summarizeShell(zsh, [`${P} autossh -M 0 -f -N jumphost`, 'tunnel up', 'agent/.venv/bin/activate',
  `${V}  source /Users/dev/code/api-service/`, `${V}  source /Users/dev/code/api-service/`, V].join('\n'));
assert.deepStrictEqual([s.command, s.typed, s.output], ['autossh -M 0 -f -N jumphost', undefined, ['tunnel up']], 'activation noise skipped');
s = summarizeShell(zsh, ['stopped job 7', `${P}  source /Users/dev/code/api-service/.venv/bin/acti(api-service`].join('\n'));
assert.deepStrictEqual([s.typed, s.output], [undefined, ['stopped job 7']], 'half-typed activation is not "typed"');
s = summarizeShell(zsh, [`${V} npm run dev`, 'ready on :3000', V].join('\n'));
assert.deepStrictEqual([s.command, s.output], ['npm run dev', ['ready on :3000']], 'venv prompt recognized');
// running a full-screen program: no screen preview
s = summarizeShell({ pane_id: 'x', foreground_process_group_id: 7, foreground_processes: [{ pid: 7, name: 'vim', argv: ['vi', 'a.yaml'] }] }, '      - "mysql * -e *DROP*"');
assert.deepStrictEqual([s.state, s.command, s.output], ['running', 'vi a.yaml', []]);
console.log('✓ summarizeShell');

// ---- agent screens: drop the input box / footer unless blocked
const claudeDone = ['  Sources:', '  - API reference overview', '', '✻ Crunched for 1m 59s · done Saturday 5:02 PM', '   ', '────────', '❯', '────────', '  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent', ''].join('\n');
assert.deepStrictEqual(summarizeAgent(claudeDone, 'idle'), ['Sources:', '- API reference overview', '✻ Crunched for 1m 59s · done Saturday 5:02 PM']);
const survey = ['Done, tests pass.', '', '● How is Claude doing this session? (optional)', '  1: Bad    2: Fine   3: Good   0: Dismiss', '────', '❯', '────'].join('\n');
assert.deepStrictEqual(summarizeAgent(survey, 'idle'), ['Done, tests pass.'], 'feedback survey dropped');
const blocked = ['╭──────────╮', '│ Bash command │', '│ Do you want to proceed? │', '│ ❯ 1. Yes │', '│   2. No │', '╰──────────╯'].join('\n');
assert.deepStrictEqual(summarizeAgent(blocked, 'blocked'), ['Bash command', 'Do you want to proceed?', '❯ 1. Yes', '2. No']);
assert.strictEqual(headline(['x', '※ recap: You are making the app', 'consistent. Next, review it.', 'new task? /clear']), 'You are making the app consistent. Next, review it. new task? /clear');
assert.strictEqual(headline(['One note: your API token expires soon. If', 'you ever hit an error, re-auth.']), 'One note: your API token expires soon. If you ever hit an error, re-auth.');
assert.strictEqual(headline(['Otherwise run it in a separate terminal window.', '✻ Churned for 5s · done 12:18 PM']), 'Otherwise run it in a separate terminal window.', 'timing line skipped');
assert.strictEqual(headline(['✻ Baked for 35s · done 10:30 AM']), '✻ Baked for 35s · done 10:30 AM', 'only a timing line: keep it');
console.log('✓ summarizeAgent / headline');

// ---- view state from the real snapshot
const fixture: { result: SessionSnapshotResult } = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', 'test', 'fixtures', 'snapshot-herdr-0.9.1.json'), 'utf8'),
);
const model = normalize(fixture.result);
const acts: Record<string, PaneActivity> = {
  'w5:p3': { state: 'running', command: 'python app.py', output: ['GET / 200'], failed: false },
  'w2:pA': { state: 'prompt', command: 'cd ~', output: [], failed: false },
  'w4:p1': { output: ['To be clear about how I operate', 'What would you like to do next?'], failed: false },
};
const vs = buildViewState({
  model, showShells: true,
  since: () => undefined, git: () => undefined, mounted: (sp) => sp.id === 'w6', attached: () => false,
  activity: (id) => acts[id],
  usage: ['claude', 'codex', 'kiro', 'gemini'].map((id) => ({ id, name: id, windows: [] })),
  connection: { kind: 'connected', expectedProtocol: 22 },
});
const sp = (id: string) => vs.spaces.find((x) => x.id === id)!;
assert.strictEqual(vs.totals.agents, 5);
assert.strictEqual(vs.totals.shells, 10);
assert.deepStrictEqual(sp('w2').shells.map((x) => x.name), ['DB Tunnel', 'Git Review', 'reviewr', 'Cloud Login', 'Tab 5', 'Tab 6']);
assert.strictEqual(sp('w2').shells.find((x) => x.id === 'w2:p8')!.tab, 'Git Review', 'tab chip when it differs from the name');
assert.strictEqual(sp('w5').shells.find((x) => x.id === 'w5:p3')!.name, 'Tab 3', 'numbered tab, even while running (tab names must stay stable)');
const kiro = sp('w4').agents[0];
assert.deepStrictEqual([kiro.name, kiro.detail, kiro.headline], ['Kiro', undefined, 'What would you like to do next?'], 'kiro: ~/path title is dropped');
assert.strictEqual(sp('w2').agents[0].detail, 'Add pagination to the orders API');
assert.strictEqual(sp('w6').mounted, true);
assert.strictEqual(sp('w8').agents.length, 0);
assert.deepStrictEqual(vs.attention, []);
assert.deepStrictEqual(vs.usage.map((u) => u.id), ['claude', 'kiro'], 'usage only for agents running in Herdr (fixture: claude, kiro)');
const hidden = buildViewState({ model, showShells: false, since: () => undefined, git: () => undefined, mounted: () => false, attached: () => false, activity: () => undefined, usage: [], connection: { kind: 'connected', expectedProtocol: 22 } });
assert.ok(hidden.spaces.every((x) => x.shells.length === 0));
console.log('✓ view state from real snapshot');

// ---- switching to a space opens every pane: agents by urgency, then shells in tab order
const ka = model.spaces.find((x) => x.id === 'w2')!;
assert.deepStrictEqual(attachOrder(ka, true).map((p) => p.id), ['w2:p1', 'w2:p5', 'w2:p7', 'w2:p8', 'w2:p9', 'w2:pA', 'w2:pC']);
assert.deepStrictEqual(attachOrder(ka, false).map((p) => p.id), ['w2:p1']);
const mixed = { ...ka, agents: ['idle', 'blocked', 'working', 'done'].map((status, n) => ({ ...ka.agents[0], id: `a${n}`, status: status as any })) };
assert.deepStrictEqual(attachOrder(mixed, false).map((p) => p.status), ['blocked', 'done', 'working', 'idle']);
console.log('✓ attach order');

// ---- agent display names: generated names read as titles, chosen names as-is
const named = (name: string | null, kind = 'claude', display: string | null = null) =>
  paneName(undefined, { ...ka.agents[0], agentKind: kind, raw: { agent: { ...ka.agents[0].raw.agent!, agent: kind, name, display_agent: display } } });
assert.deepStrictEqual(
  [named(null), named('claude'), named('claude-2'), named('reviewer'), named(null, 'agy'), named('claude', 'claude', 'Claude (auth)')],
  ['Claude', 'Claude', 'Claude 2', 'reviewer', 'Antigravity', 'Claude (auth)'],
);
console.log('✓ agent display names');

// ---- numbered tabs: Herdr's tab order, a letter for the other panes of a split tab
const pn = (pane_id: string, tab_id: string, agent: string | null = null, label: string | null = null) =>
  ({ pane_id, tab_id, workspace_id: 'w1', terminal_id: `t-${pane_id}`, agent, label, agent_status: agent ? 'idle' : 'unknown', focused: false, revision: 0 }) as any;
const numberedSnap = {
  type: 'session_snapshot',
  snapshot: {
    version: '0.9.5',
    protocol: 22,
    workspaces: [{ workspace_id: 'w1', label: 'shop', number: 1, focused: true, agent_status: 'idle', pane_count: 5, tab_count: 4 }],
    // Herdr labels a tab with its position when it was made and never renumbers: "4" is now the third tab.
    tabs: [
      { tab_id: 'w1:t1', workspace_id: 'w1', label: 'Claude', number: 1, focused: true, agent_status: 'idle', pane_count: 1 },
      { tab_id: 'w1:t5', workspace_id: 'w1', label: '2', number: 5, focused: false, agent_status: 'unknown', pane_count: 2 },
      { tab_id: 'w1:t7', workspace_id: 'w1', label: '4', number: 7, focused: false, agent_status: 'idle', pane_count: 1 },
      { tab_id: 'w1:t8', workspace_id: 'w1', label: 'logs', number: 8, focused: false, agent_status: 'unknown', pane_count: 1 },
    ],
    panes: [pn('w1:p1', 'w1:t1', 'claude'), pn('w1:p5', 'w1:t5'), pn('w1:p9', 'w1:t5', null, 'watcher'), pn('w1:p7', 'w1:t7', 'claude'), pn('w1:p8', 'w1:t8')],
    agents: [
      { ...pn('w1:p1', 'w1:t1', 'claude'), name: 'claude', state_change_seq: 1, agent_status: 'done' },
      { ...pn('w1:p7', 'w1:t7', 'claude'), name: 'claude-2', state_change_seq: 2, agent_status: 'blocked' },
    ],
    layouts: [],
    focused_workspace_id: 'w1',
    focused_tab_id: 'w1:t1',
    focused_pane_id: 'w1:p1',
  },
} as unknown as SessionSnapshotResult;
const nm = normalize(numberedSnap);
const shop = nm.spaces[0];
const byId = (id: string) => shop.tabs.flatMap((t) => t.panes).find((p) => p.id === id)!;
const tabFor = (id: string) => shop.tabs.find((t) => t.panes.some((p) => p.id === id));
assert.deepStrictEqual(shop.tabs.flatMap((t) => t.panes.map((p) => [p.id, p.number])), [['w1:p1', '1'], ['w1:p5', '2'], ['w1:p9', '2b'], ['w1:p7', '3'], ['w1:p8', '4']]);
const title = (id: string, o: { numbered?: boolean; topic?: string } = { numbered: true }) => paneTitle(tabFor(id), byId(id), o);
assert.deepStrictEqual(
  ['w1:p1', 'w1:p5', 'w1:p9', 'w1:p7', 'w1:p8'].map((id) => title(id)),
  ['1 Claude', '2 Shell', '2b watcher', '3 Claude', '4 logs'],
  'numbered: no "Claude 2" or "Tab 4" counters next to the number',
);
assert.deepStrictEqual(['w1:p5', 'w1:p7'].map((id) => title(id, {})), ['Tab 2', 'Claude 2'], 'unnumbered: the names as before');
assert.strictEqual(title('w1:p7', { numbered: true, topic: 'add retries to the uploader' }), '3 Claude · add retries to the uploader');
assert.strictEqual(title('w1:p7', { numbered: true, topic: 'two\nlines\t here ' }), '3 Claude · two lines here', 'one line: the title comes back as the terminal name');
// A tab renamed by the user: what they meant, without our number and topic.
assert.strictEqual(nameFromTitle('3 reviewer · add retries to the uploader', '3'), 'reviewer');
assert.strictEqual(nameFromTitle('reviewer', '3'), 'reviewer');
assert.strictEqual(nameFromTitle('3 Claude · add retries', '3'), 'Claude', 'unchanged: nothing to rename');
assert.strictEqual(nameFromTitle('30 days report', '3'), '30 days report', "only the pane's own number is ours");
assert.strictEqual(nameFromTitle('2b notes', '2b'), 'notes');
// Opening a space: in tab order when numbered, the most urgent agent in front either way.
assert.deepStrictEqual(attachOrder(shop, true, true).map((p) => p.number), ['1', '2', '2b', '3', '4']);
assert.deepStrictEqual(attachOrder(shop, false, true).map((p) => p.number), ['1', '3']);
assert.deepStrictEqual(attachOrder(shop, true).map((p) => p.number), ['3', '1', '2', '2b', '4'], 'unnumbered: agents by urgency, then shells');
assert.strictEqual(mostUrgent(shop)?.id, 'w1:p7', 'the blocked agent is shown first');
const nv = buildViewState({ model: nm, showShells: true, since: () => undefined, git: () => undefined, mounted: () => false, attached: () => false, activity: () => undefined, usage: [], connection: { kind: 'connected', expectedProtocol: 22 }, numbered: true, note: (id) => (id === 'w1:p7' ? 'add retries to the uploader' : undefined) });
assert.deepStrictEqual(nv.spaces[0].agents.map((a) => [a.number, a.name, a.prompt]), [['1', 'Claude', undefined], ['3', 'Claude', 'add retries to the uploader']]);
assert.deepStrictEqual(nv.spaces[0].shells.map((a) => [a.number, a.name]), [['2', 'Shell'], ['2b', 'watcher'], ['4', 'logs']]);
const plain = buildViewState({ model: nm, showShells: true, since: () => undefined, git: () => undefined, mounted: () => false, attached: () => false, activity: () => undefined, usage: [], connection: { kind: 'connected', expectedProtocol: 22 } });
assert.deepStrictEqual(plain.spaces[0].agents.map((a) => [a.number, a.name, a.prompt]), [[undefined, 'Claude', undefined], [undefined, 'Claude 2', undefined]]);
console.log('✓ numbered tabs: numbers, titles with a topic, renames, opening order');

// ---- talking from the sidebar: answers only for a blocked agent with a question on screen, a message box for the rest
const asking = { output: ['Do you want to proceed?'], failed: false, choices: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }] };
const talkInputs = { model: nm, showShells: true, since: () => undefined, git: () => undefined, mounted: () => false, attached: () => false, usage: [], connection: { kind: 'connected' as const, expectedProtocol: 22 } };
const talk = buildViewState({ ...talkInputs, activity: () => asking, replies: true, answers: true });
const [doneAgent, blockedAgent] = talk.spaces[0].agents;
assert.deepStrictEqual([doneAgent.status, doneAgent.reply, doneAgent.choices], ['done', true, undefined], 'a finished agent takes a message; old numbered text on its screen is no question');
assert.deepStrictEqual(blockedAgent.choices, asking.choices, "a blocked agent's answers");
assert.strictEqual(blockedAgent.choicesKey, choicesKey(asking.choices), 'with the key a click is checked against');
assert.strictEqual(blockedAgent.reply, false, "no message box while it's blocked: Herdr refuses to type into it");
assert.ok(talk.spaces[0].shells.every((x) => !x.reply && !x.choices), 'shells have neither');
const quiet = buildViewState({ ...talkInputs, activity: () => asking }).spaces[0].agents;
assert.ok(quiet.every((a) => !a.reply && !a.choices && !a.choicesKey), 'both can be switched off (herdr.replyFromSidebar, herdr.answerFromSidebar)');
const noQuestion = buildViewState({ ...talkInputs, activity: () => ({ output: [], failed: false }), replies: true, answers: true }).spaces[0].agents[1];
assert.deepStrictEqual([noQuestion.choices, noQuestion.reply], [undefined, false], 'blocked on something else (a y/n, free text): no buttons, answered in its tab');
console.log('✓ sidebar talk: answers for a blocked agent, a message box otherwise');

// ---- agents that need you: blocked first, then done; the longest-waiting first
const waitSince: Record<string, number> = { 'w1:p1': 50, 'w1:p7': 90 };
assert.deepStrictEqual(attentionOrder(nm.spaces, (id) => waitSince[id]).map((w) => w.pane.id), ['w1:p7', 'w1:p1']);
assert.deepStrictEqual(nv.attention.map((a) => a.id), ['w1:p7', 'w1:p1'], 'the same order as the sidebar list');
console.log('✓ attention order');

// ---- generated agent logos cover the agents in use
const sandbox: { window: { HERDR_AGENT_ICONS?: Record<string, string> } } = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'agent-icons.js'), 'utf8'), sandbox);
const logos = sandbox.window.HERDR_AGENT_ICONS!;
for (const k of ['claude', 'codex', 'kiro', 'cursor', 'copilot', 'gemini', 'opencode', 'antigravity_cli'])
  assert.match(logos[k] ?? '', /^<svg class="agent-logo"/, `logo for ${k}`);
assert.ok(Object.values(logos).every((s) => !/<script|\son[a-z]+=|style=/i.test(s)), 'logos are inert');
console.log('✓ agent logos');
// Space order: busy (an agent working or waiting on you) first, then the most recently active, then Herdr's order.
const space = (id: string, statuses: string[]) => ({ id, label: id, agents: statuses.map((status) => ({ status })) }) as any;
const at: Record<string, number> = { a: 5, b: 9, c: 1, d: 3 };
const ordered = orderByActivity([space('a', ['idle']), space('b', []), space('c', ['working']), space('d', ['blocked', 'idle']), space('e', ['done']), space('f', [])], (s) => at[s.id]);
assert.deepStrictEqual(ordered.map((s) => s.id), ['d', 'c', 'b', 'a', 'e', 'f']);
console.log('✓ space order: working / blocked first, then most recently active, then Herdr order');

// ---- pinned spaces come first, in the order they were pinned; the rest keep their order
const six = [space('a', ['idle']), space('b', []), space('c', ['working']), space('d', ['blocked', 'idle']), space('e', ['done']), space('f', [])];
assert.deepStrictEqual(orderSpaces(six, { order: 'activity', lastActive: (s) => at[s.id], pinned: ['f', 'a'] }).map((s) => s.id), ['f', 'a', 'd', 'c', 'b', 'e']);
assert.deepStrictEqual(orderSpaces(six, { order: 'herdr', pinned: ['e', 'gone'] }).map((s) => s.id), ['e', 'a', 'b', 'c', 'd', 'f'], "Herdr's order; a pin without a space is ignored");
assert.deepStrictEqual(orderSpaces(six, { order: 'activity', lastActive: (s) => at[s.id] }).map((s) => s.id), ['d', 'c', 'b', 'a', 'e', 'f'], 'no pins: as before');
const pinnedView = buildViewState({
  model, showShells: false, since: () => undefined, git: () => undefined, mounted: () => false, attached: () => false, activity: () => undefined, usage: [],
  connection: { kind: 'connected', expectedProtocol: 22 }, order: 'herdr', pinned: [model.spaces[2].label],
  // Every pane uses 100 MB and 2.5% CPU.
  resources: () => ({ memory: 100 * 1048576, cpu: 2.5, processes: 2, top: [{ name: 'node', memory: 100 * 1048576, cpu: 2.5, count: 2 }] }),
});
assert.strictEqual(pinnedView.spaces[0].id, model.spaces[2].id);
assert.deepStrictEqual(pinnedView.spaces.map((x) => x.pinned), [true, ...model.spaces.slice(1).map(() => false)]);
console.log('✓ space order: pinned spaces stay at the top');

// ---- memory and CPU: on each row, and added up per space with the shells that aren't shown
const w2 = pinnedView.spaces.find((x) => x.id === 'w2')!;
const w2panes = model.spaces.find((x) => x.id === 'w2')!.tabs.flatMap((t) => t.panes).length;
assert.strictEqual(w2.shells.length, 0, 'shells hidden');
assert.deepStrictEqual(w2.usage, { memory: w2panes * 100 * 1048576, cpu: w2panes * 2.5, panes: w2panes });
assert.strictEqual(w2.agents[0].usage!.top[0].name, 'node');
assert.strictEqual(vs.spaces[0].usage, undefined, 'nothing measured: nothing shown');
assert.strictEqual(vs.spaces[0].pinned, false);
console.log('✓ memory and CPU per tab and per space');
console.log('\nview tests passed');
