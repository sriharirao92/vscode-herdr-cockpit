// Builds the data behind the README images from a running demo Herdr session (see README.md in this folder):
// the sidebar's real view state (buildViewState over the session's snapshot, git and pane activity), the Herdr
// TUI and one pane as HTML (captured terminal bytes rendered by xterm). Only the usage numbers are made up:
// demo agents have no plans.
//   node docs/screenshots/make-state.js [demo-root] [tui.raw] [cols] [rows]   (defaults: build/demo-root's folder, build/tui.raw)
const fs = require('fs');
const path = require('path');
const out = path.join(__dirname, 'build');
const lib = (m) => require(path.join(__dirname, '..', '..', 'out', m));
const { HerdrClient, resolveSocketPath } = lib('herdrClient');
const { normalize } = lib('model');
const { buildViewState } = lib('viewState');
const { ActivityWatcher } = lib('activity');
const { gitInfo } = lib('gitInfo');
const { HerdrStream } = lib('herdrStream');
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');

const [demoRoot = fs.readFileSync(path.join(out, 'demo-root'), 'utf8').trim(), tuiRaw = path.join(out, 'tui.raw'), tuiCols = '104', tuiRows = '34'] = process.argv.slice(2);
const SESSION = 'hb-demo';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Demo paths read as ~/code/<repo> in the images, never the temporary folder. */
const scrub = (s) => s.split(fs.realpathSync(demoRoot)).join('~/code').split(demoRoot.replace(/\/$/, '')).join('~/code');

function toHtml(bytes, cols, rows) {
  return new Promise((resolve) => {
    const t = new Terminal({ cols, rows, allowProposedApi: true });
    const s = new SerializeAddon();
    t.loadAddon(s);
    t.write(bytes, () => resolve(s.serializeAsHTML({ includeGlobalBackground: true })));
  });
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const client = new HerdrClient(() => resolveSocketPath(undefined, SESSION));
  const model = normalize(await client.request('session.snapshot'));

  // Real git status and pane activity, like the sidebar reads them.
  const git = (cwd) => gitInfo(cwd, () => {});
  for (const sp of model.spaces) git(sp.cwd);
  const activity = new ActivityWatcher(client);
  const targets = model.spaces.flatMap((s) => s.tabs.flatMap((t) => t.panes)).map((p) => ({ paneId: p.id, kind: p.isAgent ? 'agent' : 'shell', status: p.status }));
  await activity.poll(targets);
  await sleep(1500);
  await activity.poll(targets);

  const now = Date.now();
  const since = { claude: 2 * 60e3 + 14e3, codex: 40e3, kiro: 6 * 60e3 };
  const H = 3600e3;
  // Made-up plan usage (demo agents have no plans).
  const usage = [
    { id: 'claude', name: 'Claude Code', windows: [{ label: '5h', usedPercent: 42, resetsAt: now + 2.4 * H }, { label: '7d', usedPercent: 18, resetsAt: now + 71 * H }], asOf: now - 60e3, block: { tokens: 1_240_000, cacheRead: 8_100_000, startsAt: now - 2.6 * H, endsAt: now + 2.4 * H, exact: true } },
    { id: 'codex', name: 'Codex', plan: 'Plus', live: true, windows: [{ label: '5h', usedPercent: 63, resetsAt: now + 1.3 * H }, { label: '7d', usedPercent: 27, resetsAt: now + 98 * H }] },
    { id: 'kiro', name: 'Kiro', windows: [{ label: 'mo', usedPercent: 18, resetsAt: now + 23 * 24 * H }], credits: { today: 6.1, month: 182.4, limit: 1000 } },
  ];
  const paneById = (id) => model.spaces.flatMap((s) => s.tabs.flatMap((t) => t.panes)).find((x) => x.id === id);
  // What each agent was last asked. The extension reads this from the agent's session log; the demo agents have
  // none, so these repeat the prompts on their (made-up) screens.
  const asked = {
    claude: 'Add rate limiting to the login route and cover it with tests',
    codex: 'Migrate the session store to Redis',
    kiro: 'Fix the broken links in the docs navigation',
  };
  // Made-up memory and CPU: the demo's stand-in agents use almost none.
  const MB = 1048576;
  const load = { claude: [1240, 38, 7, 'claude'], codex: [640, 12, 4, 'codex'], kiro: [410, 2, 3, 'kiro-cli'] };
  const resources = (id) => {
    const [mb, cpu, n, name] = load[paneById(id)?.agentKind] ?? [18, 0, 1, 'zsh'];
    const top = n > 1 ? [{ name, memory: mb * 0.7 * MB, cpu, count: 1 }, { name: 'node', memory: mb * 0.3 * MB, cpu: 0, count: n - 1 }] : [{ name, memory: mb * MB, cpu, count: 1 }];
    return { memory: mb * MB, cpu, processes: n, top };
  };
  const state = buildViewState({
    model,
    showShells: true,
    numbered: true,
    pinned: ['api-service'],
    resources,
    note: (id) => asked[paneById(id)?.agentKind],
    replies: true,
    answers: true,
    since: (id) => {
      const p = paneById(id);
      return p?.agentKind && since[p.agentKind] ? now - since[p.agentKind] : undefined;
    },
    git,
    mounted: (sp) => sp.label === 'api-service',
    attached: (id) => id.startsWith('w1:'),
    activity: (id) => activity.get(id),
    usage,
    connection: { kind: 'connected', expectedProtocol: 22 },
  });
  fs.writeFileSync(path.join(out, 'state.js'), scrub(`window.DEMO_STATE = ${JSON.stringify(state, null, 1)};\n`));

  // The Herdr TUI, captured from a pty (tuicap.py).
  fs.writeFileSync(path.join(out, 'tui.html'), scrub(await toHtml(fs.readFileSync(tuiRaw), Number(tuiCols), Number(tuiRows))));

  // The Claude pane as a terminal tab shows it: one frame from Herdr's stream, at the tab's size.
  const pane = model.spaces[0].tabs[0].panes[0].id;
  const frames = [];
  const st = new HerdrStream('herdr', pane, { cols: 96, rows: 30 }, { ...process.env, HERDR_SESSION: SESSION }, { onFrame: (b) => frames.push(b), onClose: () => {} });
  await sleep(1500);
  st.release();
  fs.writeFileSync(path.join(out, 'pane.html'), scrub(await toHtml(Buffer.concat(frames), 96, 30)));
  // The same, as fragments the pages embed (the <pre> only; pages restyle font and background).
  const pre = (f) => /<pre>[\s\S]*<\/pre>/.exec(fs.readFileSync(path.join(out, f), 'utf8'))[0];
  fs.writeFileSync(path.join(out, 'fragments.js'), `window.DEMO_TUI = ${JSON.stringify(pre('tui.html'))};\nwindow.DEMO_PANE = ${JSON.stringify(pre('pane.html'))};\n`);
  console.log(`wrote ${out}: state.js (${state.spaces.length} spaces), tui.html, pane.html, fragments.js`);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
