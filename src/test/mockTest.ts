// Standalone test: fake herdr socket server + real client + normalizer. No VS Code needed.
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import * as assert from 'assert';
import { HerdrClient, HerdrError, DEFAULT_SUBSCRIPTIONS, listSessions, subscriptionsFor } from '../herdrClient';
import { answerChoice, choices, choicesKey } from '../agentTalk';
import { normalize } from '../model';
import { ActivityWatcher } from '../activity';
import { HerdrActions, agentName, agentSlug, agentTitle } from '../herdrActions';

import type { AgentInfo, PaneInfo, SessionSnapshotResult, TabInfo, WorkspaceInfo } from '../herdrTypes';

const sock = path.join(os.tmpdir(), `herdr-mock-${process.pid}.sock`);
try { fs.unlinkSync(sock); } catch {}

// Real `herdr api snapshot` output (herdr 0.9.1, protocol 22), saved verbatim.
const fixture: { result: SessionSnapshotResult } = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', 'test', 'fixtures', 'snapshot-herdr-0.9.1.json'), 'utf8'),
);

// Synthetic records typed against the generated schema, so a schema change breaks the build here.
const ws = (workspace_id: string, label: string, extra: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({
  workspace_id, label, number: 1, focused: false, pane_count: 1, tab_count: 1, active_tab_id: `${workspace_id}:t1`, agent_status: 'unknown', ...extra,
});
const tab = (tab_id: string, label: string): TabInfo => ({
  tab_id, workspace_id: tab_id.split(':')[0], label, number: 1, focused: false, pane_count: 1, agent_status: 'unknown',
});
const pane = (pane_id: string, tab_id: string, extra: Partial<PaneInfo> = {}): PaneInfo => ({
  pane_id, tab_id, workspace_id: pane_id.split(':')[0], terminal_id: `term_${pane_id}`, focused: false, agent_status: 'unknown', revision: 1, ...extra,
});
const agent = (p: PaneInfo, extra: Partial<AgentInfo>): AgentInfo => ({ ...p, agent_status: 'idle', ...extra });
const snap = (s: Partial<SessionSnapshotResult['snapshot']>): SessionSnapshotResult => ({
  type: 'session_snapshot',
  snapshot: { version: '0.9.1', protocol: 22, workspaces: [], tabs: [], panes: [], layouts: [], agents: [], ...s },
});

const paneA1 = pane('w1:p1', 'w1:t1', { focused: true, cwd: '/repo/api', agent: 'claude' });
const paneB1 = pane('w2:p1', 'w2:t1', { cwd: '/repo/web', foreground_cwd: '/repo/web/pkg', agent: 'codex' });
const snapA = snap({
  focused_workspace_id: 'w1',
  focused_pane_id: 'w1:p1',
  workspaces: [ws('w1', 'api'), ws('w2', 'web')],
  tabs: [tab('w1:t1', 'main'), tab('w2:t1', 'main'), tab('w2:t2', 'logs')],
  panes: [paneA1, pane('w1:p2', 'w1:t1', { cwd: '/repo/api' }), paneB1, pane('w2:p2', 'w2:t2', { cwd: '/repo/web' })],
  agents: [agent(paneA1, { name: 'reviewer', agent_status: 'working' }), agent(paneB1, { agent_status: 'blocked' })],
});

const snapshot = snapA;
let reads = 0;
/** What `pane.read` answers for a pane, when a test sets it. */
const screens: Record<string, string> = {};
let busyStarts = 2;
/** Requests the mock received for the create/rename/close methods, in order. */
const calls: { method: string; params: any }[] = [];
let subscriber: net.Socket | undefined;
const server = net.createServer((c) => {
  c.setEncoding('utf8');
  let buf = '';
  c.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const req = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
      const reply = (o: any) => c.write(JSON.stringify({ id: req.id, ...o }) + '\n');
      switch (req.method) {
        case 'session.snapshot':
          // split the response across two writes to test line buffering
          { const s = JSON.stringify({ id: req.id, result: snapshot }) + '\n'; c.write(s.slice(0, 7)); setTimeout(() => c.write(s.slice(7)), 5); }
          break;
        case 'workspace.focus':
          if (!snapshot.snapshot.workspaces.find((w) => w.workspace_id === req.params.workspace_id))
            reply({ error: { code: 'not_found', message: 'workspace not found' } });
          else { snapshot.snapshot.focused_workspace_id = req.params.workspace_id; reply({ result: { type: 'ok' } }); }
          break;
        case 'pane.process_info':
          reply({ result: { type: 'pane_process_info', process_info: {
            pane_id: req.params.pane_id, foreground_process_group_id: 42,
            foreground_processes: [{ pid: 42, name: 'Python', argv: ['/usr/local/bin/Python', 'app.py'] }],
          } } });
          break;
        case 'pane.read':
          assert.ok(['recent_unwrapped', 'detection'].includes(req.params.source));
          reply({ result: { type: 'pane_read', read: {
            pane_id: req.params.pane_id, workspace_id: 'w1', tab_id: 'w1:t1', source: req.params.source, format: 'text',
            revision: 0, truncated: false, text: screens[req.params.pane_id] ?? `GET / 200\nGET /x 500 Internal Server Error\n${reads++}`,
          } } });
          break;
        // Talking to agents. Like herdr 0.9.5: a prompt only goes to an agent, and not to a blocked one;
        // keys reach a blocked agent; an unknown key name is refused.
        case 'agent.prompt': {
          calls.push(req);
          const a = snapshot.snapshot.agents.find((x) => x.pane_id === req.params.target);
          if (!a) reply({ error: { code: 'agent_not_found', message: `agent target ${req.params.target} not found` } });
          else if (a.agent_status === 'blocked') reply({ error: { code: 'agent_blocked', message: `agent ${req.params.target} is blocked and requires interactive input` } });
          else reply({ result: { type: 'agent_info', agent: a } });
          break;
        }
        case 'agent.send_keys':
          calls.push(req);
          if (req.params.keys.some((k: string) => !/^([0-9a-z]|Enter|Escape|Tab|Up|Down)$/.test(k))) reply({ error: { code: 'invalid_key', message: 'unsupported key' } });
          else reply({ result: { type: 'ok' } });
          break;
        case 'pane.send_text':
          calls.push(req);
          reply({ result: { type: 'ok' } });
          break;
        case 'workspace.create':
          calls.push(req);
          reply({ result: { type: 'workspace_created',
            workspace: ws('w9', req.params.label ?? 'new'), tab: tab('w9:t1', '1'),
            root_pane: pane('w9:p1', 'w9:t1', { cwd: req.params.cwd }) } });
          break;
        case 'tab.create':
          calls.push(req);
          reply({ result: { type: 'tab_created', tab: tab(`${req.params.workspace_id}:t7`, req.params.label ?? '7'),
            root_pane: pane(`${req.params.workspace_id}:p7`, `${req.params.workspace_id}:t7`) } });
          break;
        case 'worktree.create':
          calls.push(req);
          reply({ result: { type: 'worktree_created', workspace: ws('w8', req.params.branch), tab: tab('w8:t1', '1'),
            root_pane: pane('w8:p1', 'w8:t1'),
            worktree: { path: '/wt/x', branch: req.params.branch, is_bare: false, is_detached: false, is_prunable: false, is_linked_worktree: true, label: req.params.branch } } });
          break;
        case 'agent.start':
          // A brand-new pane isn't at its prompt yet: Herdr answers busy until it is.
          if (busyStarts > 0) {
            busyStarts--;
            reply({ error: { code: 'agent_pane_busy', message: `agent target pane ${req.params.pane_id} is not an available shell` } });
            break;
          }
          calls.push(req);
          // agent.start blocks until the agent is ready; answer after the client's default 5s would have passed.
          setTimeout(() => reply({ result: { type: 'agent_started', argv: [req.params.kind],
            agent: { ...pane(req.params.pane_id, 'w1:t7', { agent: req.params.kind }), agent_status: 'idle', name: req.params.name } } }), 5200);
          break;
        case 'worktree.remove':
          calls.push(req);
          reply({ result: { type: 'worktree_removed', workspace_id: req.params.workspace_id, path: '/wt/x', forced: !!req.params.force } });
          break;
        case 'workspace.rename': case 'workspace.close': case 'tab.rename': case 'tab.close': case 'pane.rename':
          calls.push(req);
          reply({ result: { type: 'ok' } });
          break;
        case 'events.subscribe': {
          // Like herdr 0.9.1: pane-scoped events need a pane_id, and one unknown pane rejects the whole request.
          assert.ok(Array.isArray(req.params.subscriptions));
          const PANE_SCOPED = ['pane.agent_status_changed', 'pane.output_matched', 'pane.scroll_changed'];
          const bad = req.params.subscriptions.find((x: any) => PANE_SCOPED.includes(x.type) && !x.pane_id);
          if (bad) { reply({ error: { code: 'invalid_request', message: 'invalid request: missing field `pane_id`' } }); break; }
          const unknown = req.params.subscriptions.find((x: any) => x.pane_id && !snapshot.snapshot.panes.some((p) => p.pane_id === x.pane_id));
          if (unknown) { reply({ error: { code: 'pane_not_found', message: `pane ${unknown.pane_id} not found` } }); break; }
          reply({ result: { type: 'subscription_started' } });
          subscriber = c;
          break;
        }
        default:
          reply({ error: { code: 'unknown_method', message: req.method } });
      }
    }
  });
});

async function main() {
  await new Promise<void>((r) => server.listen(sock, r));
  const client = new HerdrClient(() => sock);

  // 1. snapshot + normalize (synthetic, schema-typed)
  const m = normalize(await client.request<SessionSnapshotResult>('session.snapshot'));
  assert.strictEqual(m.spaces.length, 2);
  assert.strictEqual(m.focusedSpaceId, 'w1');
  const api = m.spaces.find((s) => s.id === 'w1')!;
  assert.strictEqual(api.cwd, '/repo/api');
  assert.strictEqual(api.agents.length, 1);
  assert.strictEqual(api.agents[0].label, 'reviewer');
  assert.strictEqual(api.agents[0].status, 'working');
  assert.strictEqual(api.agents[0].terminalId, 'term_w1:p1');
  assert.strictEqual(api.tabs[0].panes.find((p) => p.id === 'w1:p2')!.isAgent, false);
  assert.strictEqual(api.tabs[0].panes.find((p) => p.id === 'w1:p2')!.status, undefined, 'shells have no status');
  const web = m.spaces.find((s) => s.id === 'w2')!;
  assert.strictEqual(web.cwd, '/repo/web/pkg', 'cwd falls back to first pane (foreground_cwd preferred)');
  assert.strictEqual(web.status, 'blocked', 'rollup');
  assert.strictEqual(web.tabs.length, 2);
  console.log('✓ synthetic snapshot normalizes');

  // 2. real snapshot from herdr 0.9.1
  const real = normalize(fixture.result);
  assert.strictEqual(real.spaces.length, 6);
  assert.strictEqual(real.focusedSpaceId, 'w6');
  for (const w of fixture.result.snapshot.workspaces) {
    const sp = real.spaces.find((x) => x.id === w.workspace_id)!;
    assert.strictEqual(sp.label, w.label);
    assert.strictEqual(sp.tabs.length, w.tab_count, `${w.workspace_id} tab_count`);
    assert.strictEqual(sp.tabs.flatMap((t) => t.panes).length, w.pane_count, `${w.workspace_id} pane_count`);
  }
  const allPanes = real.spaces.flatMap((s) => s.tabs.flatMap((t) => t.panes));
  assert.deepStrictEqual(allPanes.filter((p) => p.isAgent).map((p) => `${p.id}=${p.agentKind}/${p.status}`).sort(), [
    'w2:p1=claude/idle', 'w4:p1=kiro/idle', 'w5:p1=kiro/idle', 'w6:p1=claude/idle', 'w7:p1=claude/idle',
  ]);
  const ka = real.spaces.find((s) => s.id === 'w2')!;
  assert.strictEqual(ka.cwd, '/Users/dev/code/api-service');
  assert.strictEqual(ka.agents[0].label, 'Add pagination to the orders API', 'falls back to stripped terminal title');
  assert.strictEqual(ka.agents[0].session, '11111111-1111-4111-8111-111111111111');
  assert.strictEqual(allPanes.find((p) => p.id === 'w2:p8')!.label, 'reviewr', 'shell pane label');
  assert.strictEqual(allPanes.find((p) => p.id === 'w6:p1')!.focused, true);
  const lm = real.spaces.find((s) => s.id === 'w8')!;
  assert.strictEqual(lm.status, undefined, 'no agents -> no rollup');
  assert.strictEqual(lm.agents.length, 0);
  console.log('✓ real herdr 0.9.1 snapshot normalizes');

  // 2b. metadata: display_agent, state_labels, tokens, done, worktree
  const metaPane = pane('w9:p1', 'w9:t1', {
    agent: 'claude', terminal_title_stripped: 'claude: fixing tests', display_agent: 'Claude: auth',
    state_labels: { working: 'refactoring auth', done: 'review ready' }, tokens: { summary: 'refactor auth' },
    agent_session: { source: 'herdr:claude', agent: 'claude', kind: 'id', value: 'abc' },
  });
  const mc = normalize(snap({
    focused_workspace_id: 'w9',
    workspaces: [ws('w9', 'meta', {
      worktree: { checkout_path: '/m/wt', is_linked_worktree: true, repo_key: 'k', repo_name: 'm', repo_root: '/m' },
      tokens: { jj_status: '2 changes' },
    })],
    tabs: [tab('w9:t1', 'main')],
    panes: [metaPane],
    agents: [agent(metaPane, { agent_status: 'done', tokens: { model: 'opus' } })],
  }));
  const ag = mc.spaces[0].agents[0];
  assert.strictEqual(ag.label, 'Claude: auth');
  assert.strictEqual(ag.status, 'done');
  assert.strictEqual(ag.stateLabel, 'review ready');
  assert.strictEqual(ag.tokens.summary, 'refactor auth', 'pane tokens');
  assert.strictEqual(ag.tokens.model, 'opus', 'agent tokens merged');
  assert.strictEqual(ag.terminalTitle, 'claude: fixing tests');
  assert.strictEqual(ag.session, 'abc');
  assert.strictEqual(mc.spaces[0].cwd, '/m/wt', 'worktree checkout_path is the space cwd');
  assert.strictEqual(mc.spaces[0].worktree?.is_linked_worktree, true);
  assert.strictEqual(mc.spaces[0].tokens.jj_status, '2 changes');
  assert.strictEqual(mc.spaces[0].counts.done, 1);
  console.log('✓ metadata: labels, tokens, done, worktree');

  // 2c. a response that isn't a snapshot fails loudly instead of rendering an empty tree
  assert.throws(() => normalize({ type: 'ok' } as any), /unexpected session.snapshot shape/);
  console.log('✓ malformed snapshot rejected');

  // 3. error path
  await assert.rejects(client.request('workspace.focus', { workspace_id: 'nope' }), (e: any) => e instanceof HerdrError && e.code === 'not_found');
  await client.request('workspace.focus', { workspace_id: 'w2' });
  assert.strictEqual(normalize(await client.request<SessionSnapshotResult>('session.snapshot')).focusedSpaceId, 'w2');
  console.log('✓ requests, errors, focus');

  // 3b. pane activity via pane.process_info + pane.read
  const watcher = new ActivityWatcher(client);
  assert.strictEqual(await watcher.poll([{ paneId: 'w1:p2', kind: 'shell' }]), true);
  const act = watcher.get('w1:p2')!;
  assert.strictEqual(act.state, 'running');
  assert.strictEqual(act.command, 'python app.py');
  assert.strictEqual(act.failed, true, 'error in output');
  assert.strictEqual(act.changedAt, undefined, 'no change seen yet');
  await watcher.poll([{ paneId: 'w1:p2', kind: 'shell' }]);
  assert.ok(watcher.get('w1:p2')!.changedAt, 'output changed between polls');
  await watcher.poll([]);
  assert.strictEqual(watcher.get('w1:p2'), undefined, 'forgets panes that are gone');
  console.log('✓ pane activity (process_info + read)');

  // 3c. create / start / rename / close
  const actions = new HerdrActions(client);
  const sp9 = await actions.createSpace({ cwd: '/repo/new', label: 'new' });
  assert.deepStrictEqual([sp9.workspace.workspace_id, sp9.pane.pane_id, sp9.pane.terminal_id], ['w9', 'w9:p1', 'term_w9:p1']);
  const t7 = await actions.createTab({ workspace_id: 'w1', cwd: '/repo/api' });
  assert.deepStrictEqual([t7.tab.tab_id, t7.pane.pane_id], ['w1:t7', 'w1:p7']);
  const wt = await actions.createWorktreeSpace({ workspace_id: 'w1', branch: 'feat/y' });
  assert.strictEqual(wt.worktree.branch, 'feat/y');
  const started = await actions.startAgent('w1:p7', 'claude', agentName('claude', ['claude']));
  assert.deepStrictEqual([started.agent, started.name], ['claude', 'claude-2'], 'agent.start outlives the 5s default timeout');
  await actions.renameTab('w1:t7', 'tests');
  await actions.closeTab('w1:t7');
  await actions.renameSpace('w9', 'renamed');
  await actions.closeSpace('w9');
  await actions.closeSpace('w9', true);
  await actions.removeWorktree('w8');
  await actions.removeWorktree('w8', true);
  assert.deepStrictEqual(
    calls.map((c) => [c.method, c.params]),
    [
      ['workspace.create', { focus: false, cwd: '/repo/new', label: 'new' }],
      ['tab.create', { focus: false, workspace_id: 'w1', cwd: '/repo/api' }],
      ['worktree.create', { focus: false, workspace_id: 'w1', branch: 'feat/y' }],
      ['agent.start', { pane_id: 'w1:p7', kind: 'claude', name: 'claude-2', timeout_ms: 60000 }],
      ['tab.rename', { tab_id: 'w1:t7', label: 'tests' }],
      ['tab.close', { tab_id: 'w1:t7' }],
      ['workspace.rename', { workspace_id: 'w9', label: 'renamed' }],
      ['workspace.close', { workspace_id: 'w9' }],
      ['workspace.close', { workspace_id: 'w9', close_group: true }],
      ['worktree.remove', { workspace_id: 'w8' }],
      ['worktree.remove', { workspace_id: 'w8', force: true }],
    ],
    'creates never steal Herdr focus',
  );
  assert.deepStrictEqual([agentTitle('kiro'), agentTitle('agy'), agentTitle('newagent')], ['Kiro', 'Antigravity', 'Newagent']);
  assert.deepStrictEqual([agentName('claude', []), agentName('claude', ['claude', 'claude-2']), agentName('Mastra Code', [])], ['claude', 'claude-3', 'mastra-code']);
  assert.deepStrictEqual(['Reviewer Bot', '  2nd try!', 'ok_name-1', '???', 'É'].map(agentSlug), ['reviewer-bot', 'nd-try', 'ok_name-1', undefined, undefined]);
  console.log('✓ create space/tab/worktree, start agent, rename, close');

  // 3d. talking to agents: a prompt, a reference left in the input box, keys, reading the screen
  calls.length = 0;
  const anAgent = snapshot.snapshot.agents[0];
  const aShell = snapshot.snapshot.panes.find((p) => !p.agent)!;
  await actions.promptAgent(anAgent.pane_id, 'src/a.ts:3-9: why is this slow?');
  await assert.rejects(actions.promptAgent(aShell.pane_id, 'ls'), (e: any) => e.code === 'agent_not_found', "a prompt can't be typed into a shell");
  await actions.typeText(anAgent.pane_id, 'src/a.ts:3-9 ');
  await actions.sendKeys(anAgent.pane_id, ['2']);
  await assert.rejects(actions.sendKeys(anAgent.pane_id, ['NotAKey']), (e: any) => e.code === 'invalid_key');
  assert.deepStrictEqual(
    calls.map((c) => [c.method, c.params]),
    [
      ['agent.prompt', { target: anAgent.pane_id, text: 'src/a.ts:3-9: why is this slow?' }],
      ['agent.prompt', { target: aShell.pane_id, text: 'ls' }],
      ['pane.send_text', { pane_id: anAgent.pane_id, text: 'src/a.ts:3-9 ' }],
      ['agent.send_keys', { target: anAgent.pane_id, keys: ['2'] }],
      ['agent.send_keys', { target: anAgent.pane_id, keys: ['NotAKey'] }],
    ],
  );
  // Answering a blocked agent from the sidebar: only its numbered answer is pressed, and only if the agent is
  // still blocked on the list the button was drawn from.
  const question = ['Bash command', '  npm test', 'Do you want to proceed?', '❯ 1. Yes', "  2. Yes, and don't ask again", '  3. No'];
  screens[anAgent.pane_id] = question.join('\n');
  assert.deepStrictEqual(await actions.readScreen(anAgent.pane_id), question);
  const shown = choicesKey(choices(question));
  const io = (status: string) => ({ status: async () => status, readScreen: () => actions.readScreen(anAgent.pane_id), sendKeys: (keys: string[]) => actions.sendKeys(anAgent.pane_id, keys) });
  calls.length = 0;
  assert.strictEqual(await answerChoice(io('blocked'), '3', shown), 'sent');
  assert.deepStrictEqual(calls.map((c) => [c.method, c.params.keys]), [['agent.send_keys', ['3']]], 'the number alone: no Enter');
  calls.length = 0;
  assert.strictEqual(await answerChoice(io('working'), '1', shown), 'not-blocked', 'answered meanwhile: nothing pressed');
  screens[anAgent.pane_id] = ['Edit file', 'Do you want to make this edit?', '❯ 1. Yes', '  2. No'].join('\n');
  assert.strictEqual(await answerChoice(io('blocked'), '1', shown), 'changed', 'another question now: "1" would approve something else');
  assert.strictEqual(await answerChoice(io('blocked'), '9', choicesKey(choices(['1. Yes', '2. No']))), 'changed', 'not one of its answers');
  screens[anAgent.pane_id] = 'thinking…';
  assert.strictEqual(await answerChoice(io('blocked'), '1', shown), 'changed', 'no question on screen');
  assert.strictEqual(await answerChoice(io('blocked'), '1', ''), 'changed', 'nothing to compare with');
  assert.deepStrictEqual(calls, [], 'none of these pressed a key');
  // The sidebar gets the choices from the same read (the preview keeps only the last lines).
  screens[anAgent.pane_id] = question.join('\n');
  const asking = new ActivityWatcher(client);
  await asking.poll([{ paneId: anAgent.pane_id, kind: 'agent', status: 'blocked' }]);
  assert.deepStrictEqual(asking.get(anAgent.pane_id)?.choices?.map((c) => c.key), ['1', '2', '3']);
  await asking.poll([{ paneId: anAgent.pane_id, kind: 'agent', status: 'idle' }]);
  assert.strictEqual(asking.get(anAgent.pane_id)?.choices, undefined, 'a list on an agent that is not blocked is not a question');
  delete screens[anAgent.pane_id];
  console.log('✓ talking to agents: prompt, reference, keys; a blocked agent is answered only on the question shown');

  // 3e. sessions on this machine: the default one and each named one, with whether a server answers
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-sessions-'));
  for (const name of ['work', 'stopped', '.hidden', 'bad name']) fs.mkdirSync(path.join(cfgDir, 'sessions', name), { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'sessions', 'not-a-folder'), '');
  fs.writeFileSync(path.join(cfgDir, 'sessions', 'stopped', 'herdr.sock'), ''); // left behind by a crash
  if (process.platform !== 'win32') fs.symlinkSync(sock, path.join(cfgDir, 'sessions', 'work', 'herdr.sock'));
  const listed = await listSessions(cfgDir);
  assert.deepStrictEqual(
    listed.map((s) => [s.name, s.running]),
    process.platform === 'win32' ? [[undefined, false], ['stopped', false], ['work', false]] : [[undefined, false], ['work', true], ['stopped', false]],
    'running sessions first; a socket file nobody listens on is not running; odd names skipped',
  );
  assert.strictEqual(listed[0].socket, path.join(cfgDir, 'herdr.sock'));
  fs.rmSync(cfgDir, { recursive: true, force: true });
  console.log('✓ sessions: default and named, running or not');

  // 4. subscription: ack is swallowed, events delivered, close reported
  const events: any[] = [];
  const ended = new Promise<void>((resolve) => {
    client.subscribe(DEFAULT_SUBSCRIPTIONS, (e) => events.push(e), () => resolve());
  });
  await new Promise((r) => setTimeout(r, 50));
  subscriber!.write(JSON.stringify({ event: 'pane.agent_status_changed', data: { pane_id: 'w1:p1', agent_status: 'done' } }) + '\n');
  subscriber!.write(JSON.stringify({ event: 'workspace.focused', data: { workspace_id: 'w1' } }) + '\n');
  await new Promise((r) => setTimeout(r, 50));
  subscriber!.end();
  await ended;
  assert.strictEqual(events.length, 2);
  console.log('✓ event subscription (ack, events, close)');

  // 5. events_lost error ends subscription with error
  const err = await new Promise<Error | undefined>((resolve) => {
    client.subscribe(DEFAULT_SUBSCRIPTIONS, () => {}, resolve);
    setTimeout(() => subscriber!.write(JSON.stringify({ id: 'x', error: { code: 'events_lost', message: 'fell behind' } }) + '\n'), 50);
  });
  assert.ok(err instanceof HerdrError && err.code === 'events_lost');
  console.log('✓ events_lost surfaces as error');

  // 5b. agent status is subscribed per pane: the snapshot's panes are accepted, a stale pane id is not
  const subscribeResult = (subs: Parameters<HerdrClient['subscribe']>[0]) =>
    new Promise<string>((resolve) => {
      const s = client.subscribe(subs, () => {}, (e) => resolve(e instanceof HerdrError ? e.code : 'closed'));
      setTimeout(() => { s.dispose(); resolve('live'); }, 100);
    });
  const livePanes = snapshot.snapshot.panes.map((p) => p.pane_id);
  assert.strictEqual(await subscribeResult(subscriptionsFor(livePanes)), 'live');
  assert.strictEqual(subscriptionsFor(livePanes).filter((x) => x.type === 'pane.agent_status_changed').length, livePanes.length);
  assert.strictEqual(await subscribeResult(subscriptionsFor([...livePanes, 'w9:p9'])), 'pane_not_found');
  console.log('✓ per-pane agent status subscriptions (stale pane id rejected)');

  // 6. no server -> rejects quickly
  const dead = new HerdrClient(() => sock + '.missing');
  await assert.rejects(dead.request('ping'));
  console.log('✓ unreachable server rejects');

  server.close();
  try { fs.unlinkSync(sock); } catch {}
  console.log('\nall tests passed');
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
