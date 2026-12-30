import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HerdrClient, herdrConfigDir, listSessions, resolveSocketPath, Subscription, subscriptionsFor } from './herdrClient';
import { AgentStatus, attachOrder, Model, mostUrgent, normalize, Pane, Space } from './model';
import type { PaneProcessInfoResult, SessionSnapshotResult } from './herdrTypes';
import { HerdrPanel, PanelAction } from './panel';
import { ActivityTarget, ActivityWatcher, describeProcess, isShellProcess, leaderProcess } from './activity';
import { attentionOrder, buildViewState, nameFromTitle, orderSpaces, paneName, paneTitle, ViewConnection } from './viewState';
import { formatBytes, ResourceWatcher } from './resources';
import { AgentNotes, shortTopic } from './agentNotes';
import { agentLogo } from './agentLogos';
import { gitInfo } from './gitInfo';
import { isMounted, mountSpace, unmountSpace } from './folders';
import { AttachTerminals, TerminalLocationSetting, TerminalLook } from './terminals';
import { TabAction, WindowAction } from './builtinTerminal';
import { findFileRefs } from './termLinks';
import { backoffDelay, binaryFound, diagnose, Diagnosis, DownReason, herdrEnv, resolveBinary, serverStatus, sessionOfSocket, startServer } from './connection';
import { claimant, claimNotice, editorCli, ensureHubWorkspace, hubDir, hubOpen, hubWorkspaceFile, HubStatus, isInsideRoots, legacyHubWorkspaceFile, OfferHubSetting, pruneClaims, pruneNotices, readClaim, removeClaim, writeClaim, shouldOfferHub, LINK_VERSION, LinkRequest, parseLink, removeHubStatus, takePendingLink, writeEditorRecord, writeHubStatus, writePendingLink } from './hubFiles';
import { HERDR_PROTOCOL } from './herdrTypes';
import { openAll, repositoryAt, reviewChanges, reviewPlan, scopeTitle } from './review';
import { showHelp } from './help';
import { agentSlug, HerdrActions } from './herdrActions';
import { closeInHerdr, ManageDeps, newSpace, newTab, rename } from './manage';
import { answerAgent, messageAgent, quickFixProvider, sendToAgent, SendArg, TalkDeps } from './talk';
import { ReviewNotes } from './reviewNotes';
import { createTask, finishTask, newTask, pushBranch, pushPlan, TaskDeps } from './task';
import { registerProfiles, SHELL_PROFILE_TITLE } from './profiles';
import { codexBinary, codexLiveUsage, ProviderUsage, readUsage } from './usage';
import { setUpClaudeUsage } from './usageSetup';

const MANAGED_KEY = 'herdr.managedWindow';
const REVEALED_KEY = 'herdr.hubViewRevealed';
/** The user chose to switch spaces in this (non-hub) window rather than the Cockpit window. */
const THIS_WINDOW_KEY = 'herdr.useThisWindow';

/** The extension's view of the Herdr server. */
export type Conn =
  | { kind: 'connecting' }
  | { kind: 'connected'; protocol?: number; version?: string }
  | { kind: 'reconnecting'; since: number }
  | { kind: 'starting' }
  | ({ kind: 'down' } & Diagnosis);

/** One line per reason Herdr is unreachable (status bar, menus). */
const DOWN_TEXT: Record<DownReason, string> = {
  'not-installed': "Herdr isn't installed.",
  'not-running': "Herdr isn't running.",
  crashed: 'Herdr stopped unexpectedly.',
  incompatible: "This Herdr version isn't compatible with Herdr Cockpit.",
  unreachable: "Herdr is running but isn't answering.",
};
/** terminal.integrated.defaultProfile.<key> for this OS. */
const PLATFORM_KEY = process.platform === 'darwin' ? 'osx' : process.platform === 'win32' ? 'windows' : 'linux';
/** `herdr plugin install` source of the companion plugin (plugin/ in this repository). */
const PLUGIN_SOURCE = 'sriharirao92/vscode-herdr-cockpit/plugin';
/** Quote for a POSIX shell. */
const shellQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
/** Only task terminals get a description; others show just their name. */
const HUB_TAB_DESCRIPTION = '${task}';

/** What a command acts on: from the webview, its context menu, or nothing (then ask). */
type Target = { spaceId?: string; paneId?: string };

/** Webview action -> command id. */
const PANEL_COMMANDS: Record<string, string> = {
  switch: 'herdr.switchSpace',
  pinSpace: 'herdr.pinSpace',
  resources: 'herdr.showResources',
  unmountSpace: 'herdr.unmountSpace',
  attach: 'herdr.attach',
  review: 'herdr.reviewChanges',
  attention: 'herdr.focusAttention',
  toggleShellPanes: 'herdr.toggleShellPanes',
  openSettings: 'herdr.openSettings',
  openHelp: 'herdr.openHelp',
  setupClaudeUsage: 'herdr.setupClaudeUsage',
  setKiroCredits: 'herdr.setKiroCredits',
  newTab: 'herdr.newTab',
  newSpace: 'herdr.newSpace',
  openTui: 'herdr.openTui',
  refresh: 'herdr.refresh',
  setupHub: 'herdr.setupHub',
  startServer: 'herdr.startServer',
  copyDiagnostics: 'herdr.copyDiagnostics',
  openInstallDocs: 'herdr.openInstallDocs',
};

export function activate(ctx: vscode.ExtensionContext) {
  const cfg = () => vscode.workspace.getConfiguration('herdr');
  const log = vscode.window.createOutputChannel('Herdr Cockpit');
  // The integration test (src/test/vscode) reads the log from the console.
  if (process.env.HERDR_HUB_TEST_SESSION) {
    const append = log.appendLine.bind(log);
    log.appendLine = (line: string) => (console.log(`[herdr-cockpit log] ${line}`), append(line));
  }
  const client = new HerdrClient(() => resolveSocketPath(cfg().get<string>('socketPath')));
  // When did each agent enter its current state? (observed locally; Herdr exposes only a sequence number)
  const stateSince = new Map<string, { status?: AgentStatus; at: number }>();
  const showShells = () => cfg().get<boolean>('showShellPanes', true);
  const panel = new HerdrPanel(ctx.extensionUri, (a: PanelAction) => {
    if (a.command === 'reply') return void vscode.commands.executeCommand('herdr.messageAgent', { paneId: a.paneId, text: a.text });
    if (a.command === 'answer') return void vscode.commands.executeCommand('herdr.answerAgent', { paneId: a.paneId, key: a.key, expect: a.expect });
    const id = PANEL_COMMANDS[a.command];
    if (id) vscode.commands.executeCommand(id, { spaceId: a.spaceId, paneId: a.paneId } satisfies Target);
  });
  const activity = new ActivityWatcher(client);
  const resources = new ResourceWatcher(client);
  // What each agent was last asked, from its own session log: descriptions that follow the work.
  const notes = new AgentNotes(os.homedir());
  const logoUri = (f: string) => vscode.Uri.joinPath(ctx.extensionUri, 'media', 'agent-logos', `${f}.svg`);
  /** The agent's logo as a tab / quick pick icon, or undefined when there's none. */
  const agentIcon = (kind?: string) => {
    const logo = agentLogo(kind);
    return !logo ? undefined : logo.mono ? { light: logoUri(`${logo.file}-light`), dark: logoUri(`${logo.file}-dark`) } : logoUri(logo.file);
  };
  /** herdr.numberTabs: sidebar rows and terminal tabs carry the pane's number. */
  const numbered = () => cfg().get<boolean>('numberTabs', true);
  /** The agent's latest prompt, unless descriptions are set to the agent's own title. */
  /** Whether the agents' session logs are read at all (the user's choice: `agentTitle` leaves them alone). */
  const readsPrompts = () => cfg().get<string>('agentDescription', 'latestPrompt') === 'latestPrompt';
  const noteOf = (paneId: string) => (readsPrompts() ? notes.get(paneId)?.prompt : undefined);
  const tabOf = (pane: Pane) => model?.spaces.flatMap((s) => s.tabs).find((t) => t.id === pane.tabId);
  /** A pane's name where a sentence mentions it: "3 Claude". */
  const labelOf = (pane: Pane) => paneTitle(tabOf(pane), pane, { numbered: numbered() });
  /** A pane's terminal tab: title ("3 Claude · add retries to the uploader") and icon (the agent's logo). */
  const lookOf = (pane: Pane, startingAs?: string): TerminalLook => {
    const kind = pane.isAgent ? pane.agentKind : startingAs;
    const logo = agentLogo(kind);
    const agent = pane.isAgent || !!startingAs;
    return {
      // Only an agent has a topic: Herdr keeps a pane's session id after its agent has exited.
      name: paneTitle(tabOf(pane), pane, { numbered: numbered(), topic: pane.isAgent && cfg().get<boolean>('describeTabs', true) ? shortTopic(noteOf(pane.id)) : undefined }),
      iconPath: agentIcon(kind) ?? new vscode.ThemeIcon(agent ? 'hubot' : 'terminal'),
      icon: logo ? logo.file : agent ? 'agent' : 'shell',
    };
  };
  const terms = new AttachTerminals(
    () => cfg().get<TerminalLocationSetting>('terminalLocation', 'editor'),
    lookOf,
    () => scheduleRender(),
    {
      binary: () => resolveBinary(cfg().get<string>('binaryPath')),
      env: () => herdrEnvNow(),
      log: (line) => log.appendLine(line),
      // Herdr doesn't say who took a pane over: windows record the panes they take (hubFiles.ts, claims).
      claim: (paneId) => writeClaim(socketPath(), paneId, { editor: vscode.env.appName, scheme: vscode.env.uriScheme, pid: process.pid, at: Date.now() }),
      unclaim: (paneId) => removeClaim(socketPath(), paneId, process.pid),
      holder: (paneId, since) => claimant(readClaim(socketPath(), paneId), { scheme: vscode.env.uriScheme, pid: process.pid }, since),
      onTakenOver: (paneId, who, expected) => !expected && tookOver(paneId, who),
      request: (method, params, timeoutMs) => client.request(method, params, timeoutMs),
      windowAction: (a) => windowAction(a),
    },
    (paneId) => void closedTabByUser(paneId).catch((e) => log.appendLine(`close in Herdr: ${e?.message ?? e}`)),
    (paneId, name) => void renamedTabByUser(paneId, name).catch((e) => log.appendLine(`rename in Herdr: ${e?.message ?? e}`)),
  );
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'herdr.focusAttention';
  status.show();

  let model: Model | undefined;
  /** Set further down: write the Cockpit window's status file for the Herdr plugin (debounced). */
  let scheduleHubStatus = () => {};
  let eventsLive = false;
  let sub: Subscription | undefined;
  let lastStatus = new Map<string, AgentStatus | undefined>();
  let lastFocusedSpace: string | undefined;
  let firstLoad = true;
  let switching = false;

  // The Cockpit window is our own ~/.herdr-cockpit workspace (or, from before the rename, ~/.herdr-hub's); a repo's
  // settings claiming `herdr.hubWindow` don't make it one (the Cockpit window writes terminal settings into its file).
  const hubFiles = [hubWorkspaceFile(), legacyHubWorkspaceFile()];
  const isHubWindow = () => !!cfg().get<boolean>('hubWindow') && hubFiles.includes(vscode.workspace.workspaceFile?.fsPath ?? '');
  const isManagedWindow = () => isHubWindow() || ctx.workspaceState.get<boolean>(MANAGED_KEY, false);
  // git reads each repo's own config; only run it once the window is trusted (see gitInfo.ts).
  const git = (cwd?: string) => (vscode.workspace.isTrusted ? gitInfo(cwd, scheduleRender) : undefined);

  // ---------- connection ----------
  // connecting (startup) / connected → request fails → reconnecting: keep the last view, greyed, for a few
  // seconds (Herdr updates hand off live) → down: diagnose why (connection.ts) and keep retrying with backoff.
  const RECONNECT_GRACE_MS = 4000;
  const socketPath = () => resolveSocketPath(cfg().get<string>('socketPath'));
  const binary = () => resolveBinary(cfg().get<string>('binaryPath'));
  const herdrEnvNow = () => herdrEnv(cfg().get<string>('socketPath') || undefined);
  let conn: Conn = { kind: 'connecting' };
  let failures = 0;
  let lastDiagnosis = 0;
  /** The space whose tabs were open when Herdr went away, to offer reopening them. */
  let lostSpace: { id: string; label: string } | undefined;
  let lostNotified = false;
  const isConnected = () => conn.kind === 'connected';

  let inFlight = false;
  let again = false;
  async function refresh() {
    if (inFlight) {
      again = true;
      return;
    }
    inFlight = true;
    try {
      do {
        again = false;
        const res = await client.request<SessionSnapshotResult>('session.snapshot');
        const next = normalize(res);
        const wasConnected = isConnected();
        conn = { kind: 'connected', protocol: res.snapshot.protocol, version: res.snapshot.version };
        failures = 0;
        apply(next);
        if (!wasConnected) onConnected();
        // Panes came or went: move the live subscription to the new set. (Only a live one: restarting a
        // failed stream is the poll's job, so a stream that keeps failing can't loop through here.)
        if (sub && [...paneIdsOf(next)].sort().join(' ') !== subscribedPanes) startEvents();
      } while (again);
    } catch (e) {
      await onFailure(e);
    } finally {
      inFlight = false;
    }
  }

  function onConnected() {
    log.appendLine(`connected to herdr ${conn.kind === 'connected' ? (conn.version ?? '') : ''}`.trim());
    stopWatchingSocket();
    lostNotified = false;
    const lost = lostSpace;
    lostSpace = undefined;
    if (lost) offerReopen(lost);
  }

  async function onFailure(e: unknown) {
    failures++;
    const now = Date.now();
    if (conn.kind === 'connected') {
      log.appendLine(`lost herdr: ${e instanceof Error ? e.message : e}`);
      const attached = terms.spaces()[0];
      const sp = model?.spaces.find((s) => s.id === attached);
      lostSpace = sp ? { id: sp.id, label: sp.label } : undefined;
      conn = { kind: 'reconnecting', since: now };
      render();
      renderStatus();
      return;
    }
    if (conn.kind === 'starting') return; // startHerdr owns the state until it's done
    if (conn.kind === 'reconnecting' && now - conn.since < RECONNECT_GRACE_MS) return;
    const lost = conn.kind === 'reconnecting';
    // Diagnosing runs `herdr status`; while it stays down, do that at most every 10s.
    if (conn.kind === 'down' && now - lastDiagnosis < 10_000) return;
    lastDiagnosis = now;
    const before = conn.kind === 'down' ? conn.reason : undefined;
    model = undefined;
    conn = { kind: 'down', ...(await diagnose(binary(), socketPath(), !!cfg().get<string>('socketPath'), herdrEnvNow(), e)) };
    if (conn.reason !== before) log.appendLine(`herdr unavailable: ${conn.reason}${conn.detail ? ` (${conn.detail})` : ''}`);
    render();
    renderStatus();
    watchSocket();
    if (lost && !lostNotified) notifyLost();
  }

  /** Herdr was connected and went away: say so once, since the agents stopped with it. */
  async function notifyLost() {
    if (conn.kind !== 'down') return;
    lostNotified = true;
    const msg =
      conn.reason === 'crashed'
        ? 'Herdr stopped unexpectedly. Your agents run inside Herdr, so they stopped too.'
        : conn.reason === 'not-running'
          ? 'Herdr stopped. Your agents run inside Herdr, so they stopped too.'
          : `Lost the connection to Herdr${conn.detail ? `: ${conn.detail}` : ''}.`;
    const pick = await vscode.window.showWarningMessage(msg, ...(conn.reason === 'not-running' || conn.reason === 'crashed' ? ['Start Herdr', 'Open Herdr TUI'] : ['Retry']));
    if (pick === 'Start Herdr') startHerdr();
    else if (pick === 'Open Herdr TUI') vscode.commands.executeCommand('herdr.openTui');
    else if (pick === 'Retry') kick();
  }

  /**
   * You closed a Herdr tab yourself: close the pane in Herdr too (herdr.closeTabInHerdr). Asks first for an
   * agent, a shell running something, or the last tab of a space (Herdr then closes the whole space).
   */
  async function closedTabByUser(paneId: string) {
    const mode = cfg().get<'ask' | 'always' | 'never'>('closeTabInHerdr', 'ask');
    const hit = paneOf({ paneId });
    if (mode === 'never' || !hit || !isConnected()) return;
    const { space, pane } = hit;
    const name = labelOf(pane);
    let running: string | undefined;
    if (!pane.isAgent) {
      const info = await client.request<PaneProcessInfoResult>('pane.process_info', { pane_id: paneId }).then((r) => r.process_info).catch(() => undefined);
      const lead = leaderProcess(info);
      if (lead && !isShellProcess(lead.name)) running = describeProcess(lead);
    }
    const last = space.tabs.flatMap((t) => t.panes).length === 1;
    if (last || (mode === 'ask' && (pane.isAgent || running))) {
      const detail = [
        pane.isAgent ? `${name} is an agent: closing it in Herdr stops it.` : running ? `It's running ${running}.` : undefined,
        last ? `It's the last tab of "${space.label}", so Herdr closes the space too.` : undefined,
        'Keep Running leaves it in Herdr; click it in the sidebar to open it again.',
      ]
        .filter(Boolean)
        .join(' ');
      const pick = await vscode.window.showWarningMessage(`Close ${name} in Herdr too?`, { modal: true, detail }, 'Close in Herdr', 'Keep Running');
      if (pick !== 'Close in Herdr') return;
    }
    await manage.actions.closePane(paneId);
    log.appendLine(`closed ${paneId} in Herdr (tab closed)`);
    kick();
  }

  /** You renamed a Herdr tab: rename the shell's pane, or the agent, in Herdr to match. */
  async function renamedTabByUser(paneId: string, name: string) {
    const hit = paneOf({ paneId });
    if (!hit || !isConnected()) return;
    // The title was ours ("3 Claude · topic"): what you typed is the name without that number and topic.
    const label = nameFromTitle(name, numbered() ? hit.pane.number : undefined);
    // Unchanged (you edited only our part, or VS Code handed the title back differently): the next snapshot puts the title right.
    if (!label || label === paneName(tabOf(hit.pane), hit.pane, numbered())) return;
    if (hit.pane.isAgent) {
      // Herdr agent names are identifiers (they're also CLI targets).
      const slug = agentSlug(label);
      if (!slug) return void vscode.window.showWarningMessage(`Herdr: agent names use lowercase letters, digits, - and _; "${label}" stays a VS Code tab name only.`);
      await manage.actions.renameAgent(paneId, slug);
    } else await manage.actions.renamePane(paneId, label);
    log.appendLine(`renamed ${paneId} in Herdr: "${label}" (tab renamed)`);
    kick();
  }

  /** Back after an outage: the space's tabs died with Herdr; offer to open them again. */
  async function offerReopen(lost: { id: string; label: string }) {
    if (!terms.hasExited()) return; // a quick handoff: the tabs survived
    const pick = await vscode.window.showInformationMessage(`Herdr is back. Reopen the tabs for ${lost.label}?`, 'Reopen Tabs');
    if (!pick) return;
    terms.disposeExited();
    // Pane (and possibly space) ids change when Herdr restarts; fall back to the name.
    const sp = model?.spaces.find((s) => s.id === lost.id) ?? model?.spaces.find((s) => s.label === lost.label);
    if (sp) await switchTo(sp);
    else vscode.window.showWarningMessage(`Herdr: "${lost.label}" isn't in Herdr anymore.`);
  }

  // Poll: fast without an event stream, every 5s as a safety net with one (Herdr sends no event for pane
  // renames, so that's how they arrive), backing off while Herdr is down.
  let pollTimer: NodeJS.Timeout | undefined;
  function schedulePoll() {
    clearTimeout(pollTimer);
    const delay = isConnected() ? (eventsLive ? 5000 : 1500) : conn.kind === 'reconnecting' ? 1000 : backoffDelay(failures);
    pollTimer = setTimeout(async () => {
      await refresh();
      startEvents();
      schedulePoll();
    }, delay);
  }
  /** Try right now (Retry, window focus, sidebar shown, socket appeared, Herdr started). */
  async function kick() {
    clearTimeout(pollTimer);
    lastDiagnosis = 0;
    await refresh();
    startEvents();
    schedulePoll();
  }

  // While Herdr is down, reconnect the moment its socket appears.
  let socketWatch: fs.FSWatcher | undefined;
  function watchSocket() {
    if (socketWatch) return;
    try {
      socketWatch = fs.watch(path.dirname(socketPath()), () => {
        if (!isConnected() && !inFlight && fs.existsSync(socketPath())) kick();
      });
    } catch {
      // The folder doesn't exist yet: backoff polling covers it.
    }
  }
  function stopWatchingSocket() {
    socketWatch?.close();
    socketWatch = undefined;
  }

  /** Start the headless server in the background (it outlives VS Code), then connect. */
  async function startHerdr(): Promise<boolean> {
    if (isConnected()) return true;
    const bin = binary();
    if (!binaryFound(bin)) {
      const pick = await vscode.window.showErrorMessage(`Herdr isn't installed (looked for ${bin}).`, 'Install Herdr', 'Settings');
      if (pick === 'Install Herdr') vscode.commands.executeCommand('herdr.openInstallDocs');
      else if (pick === 'Settings') vscode.commands.executeCommand('herdr.openSettings');
      return false;
    }
    const prev = conn;
    conn = { kind: 'starting' };
    render();
    renderStatus();
    const logFile = vscode.Uri.joinPath(ctx.globalStorageUri, 'herdr-server.log').fsPath;
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Starting Herdr…' }, () =>
      startServer(bin, herdrEnvNow(), logFile),
    );
    conn = prev.kind === 'starting' ? { kind: 'connecting' } : prev;
    if (!r.ok) {
      log.appendLine(`start herdr failed: ${r.error}`);
      render();
      renderStatus();
      const pick = await vscode.window.showErrorMessage(`Herdr: couldn't start the server. ${r.error ?? ''}`, 'Show Log');
      if (pick) vscode.window.showTextDocument(vscode.Uri.file(logFile));
      return false;
    }
    log.appendLine(r.already ? 'herdr was already running' : `started herdr server in the background (log: ${logFile})`);
    await kick();
    return isConnected();
  }

  /** The Cockpit window opened with Herdr stopped: start it, per herdr.startServer (asked once, then remembered). */
  async function maybeAutoStart() {
    if (!isHubWindow() || conn.kind !== 'down' || (conn.reason !== 'not-running' && conn.reason !== 'crashed')) return;
    const mode = cfg().get<'ask' | 'always' | 'never'>('startServer', 'ask');
    if (mode === 'never') return;
    if (mode === 'always') return void startHerdr();
    const pick = await vscode.window.showInformationMessage(
      "Herdr isn't running. Start it in the background whenever the Herdr Cockpit window opens?",
      'Always Start Herdr',
      'Not Now',
      'Never',
    );
    if (pick === 'Always Start Herdr') {
      await cfg().update('startServer', 'always', vscode.ConfigurationTarget.Global);
      startHerdr();
    } else if (pick === 'Never') await cfg().update('startServer', 'never', vscode.ConfigurationTarget.Global);
  }

  /** Herdr isn't connected: offer to start it. True once connected. */
  async function ensureConnected(): Promise<boolean> {
    if (isConnected()) return true;
    const pick = await vscode.window.showWarningMessage("Herdr isn't running.", 'Start Herdr');
    return pick ? startHerdr() : false;
  }

  let debounce: NodeJS.Timeout | undefined;
  const scheduleRefresh = () => {
    clearTimeout(debounce);
    debounce = setTimeout(refresh, 120);
  };

  // Agent status events are per pane (see subscriptionsFor), so the subscription follows the pane set.
  const paneIdsOf = (m: Model | undefined) => (m?.spaces ?? []).flatMap((s) => s.tabs.flatMap((t) => t.panes.map((p) => p.id)));
  let subscribedPanes = '';
  function startEvents() {
    const panes = paneIdsOf(model);
    const key = [...panes].sort().join(' ');
    if (sub && key !== subscribedPanes) {
      sub.dispose(); // dispose() doesn't call onEnd: no "ended" log, no fast polling
      sub = undefined;
    }
    if (sub || !isConnected()) return;
    subscribedPanes = key;
    const self: Subscription = client.subscribe(
      subscriptionsFor(panes),
      () => scheduleRefresh(),
      (err) => {
        if (sub !== self) return;
        sub = undefined;
        if (eventsLive || err) log.appendLine(`event stream ended${err ? `: ${err.message}` : ''}; polling`);
        eventsLive = false;
        scheduleRefresh(); // events_lost or reconnect => re-read authoritative state
        schedulePoll(); // poll fast again until the stream is back
      },
    );
    sub = self;
    eventsLive = true;
  }

  // ---------- sidebar ----------
  /** When each space (by name: ids change across Herdr restarts) was last active, kept across reloads. */
  const ACTIVITY_KEY = 'herdr.spaceActivity';
  const spaceActivity = new Map<string, number>(Object.entries(ctx.globalState.get<Record<string, number>>(ACTIVITY_KEY, {})));
  let activitySave: NodeJS.Timeout | undefined;
  function touchSpace(label: string) {
    spaceActivity.set(label, Date.now());
    clearTimeout(activitySave);
    activitySave = setTimeout(() => {
      const keep = [...spaceActivity].sort((a, b) => b[1] - a[1]).slice(0, 200);
      void ctx.globalState.update(ACTIVITY_KEY, Object.fromEntries(keep));
    }, 2000);
  }

  /** Spaces kept at the top of the sidebar, by name, in the order they were pinned (shared by all windows). */
  const PINS_KEY = 'herdr.pinnedSpaces';
  const pins = () => ctx.globalState.get<string[]>(PINS_KEY, []);
  const spaceOrder = () => cfg().get<'activity' | 'herdr'>('spaceOrder', 'activity');
  /** The spaces in the order the sidebar lists them. */
  const sidebarOrder = (): Space[] => orderSpaces(model?.spaces ?? [], { order: spaceOrder(), lastActive: (sp) => spaceActivity.get(sp.label), pinned: pins() });
  const showResources = () => cfg().get<boolean>('showResources', true);

  function render() {
    scheduleHubStatus();
    panel.update(
      buildViewState({
        model,
        showShells: showShells(),
        since: (id) => stateSince.get(id)?.at,
        git,
        mounted: isMounted,
        attached: (id) => terms.has(id),
        activity: (id) => activity.get(id),
        usage,
        connection: { ...(conn as object), kind: conn.kind, expectedProtocol: HERDR_PROTOCOL } as ViewConnection,
        order: spaceOrder(),
        lastActive: (sp) => spaceActivity.get(sp.label),
        pinned: pins(),
        resources: showResources() ? (id) => resources.get(id) : undefined,
        // In the sidebar itself: the secondary sidebar shows a single view as a tab and drops its description.
        versions: { cockpit: String(ctx.extension.packageJSON.version), herdr: conn.kind === 'connected' ? (conn.version ?? undefined) : undefined },
        numbered: numbered(),
        note: noteOf,
        replies: cfg().get<boolean>('replyFromSidebar', true),
        answers: cfg().get<boolean>('answerFromSidebar', true),
      }),
    );
  }
  let renderTimer: NodeJS.Timeout | undefined;
  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(render, 50);
  }

  // What shells are running and what agents last said, polled only while the sidebar is visible.
  async function pollActivity() {
    if (!model || !panel.visible) return;
    const targets: ActivityTarget[] = model.spaces.flatMap((sp) =>
      sp.tabs.flatMap((t) =>
        t.panes
          .filter((p) => p.isAgent || showShells())
          .map((p): ActivityTarget => ({ paneId: p.id, kind: p.isAgent ? 'agent' : 'shell', status: p.status })),
      ),
    );
    if (await activity.poll(targets)) scheduleRender();
  }
  const activityTimer = setInterval(pollActivity, 4000);

  // Memory and CPU of each pane's processes: one `ps` every 10s, only while the sidebar is visible.
  async function pollResources() {
    if (!model || !panel.visible || !showResources()) return;
    const ids = model.spaces.flatMap((sp) => sp.tabs.flatMap((t) => t.panes.map((p) => p.id)));
    if (await resources.poll(ids)) scheduleRender();
  }
  const resourceTimer = setInterval(pollResources, 10_000);

  // Agents' plan usage from their local files: once a minute, only while the sidebar is visible.
  let usage: ProviderUsage[] = [];
  // Live Codex limits start a short-lived `codex app-server`, so ask at most every 5 minutes.
  let codexLive: { at: number; data?: ProviderUsage } = { at: 0 };
  /** Agent kinds running in Herdr right now: only their usage is shown (and read). */
  const runningKinds = () => new Set(model?.spaces.flatMap((s) => s.agents.map((a) => (a.agentKind ?? '').toLowerCase())) ?? []);
  async function pollUsage() {
    if (!panel.visible || !model) return;
    const only = runningKinds();
    if (only.has('codex') && Date.now() - codexLive.at > 5 * 60_000) {
      codexLive = { at: Date.now(), data: await codexLiveUsage(codexBinary(os.homedir())) };
      if (!codexLive.data) log.appendLine('usage: live Codex limits unavailable; using its session logs');
    }
    const opts = { codexLive: codexLive.data, only, kiroMonthlyCredits: cfg().get<number>('kiroMonthlyCredits', 0) };
    const next = await readUsage(os.homedir(), Date.now(), opts).catch((e) => {
      log.appendLine(`usage: ${e?.message ?? e}`);
      return usage;
    });
    if (JSON.stringify(next) !== JSON.stringify(usage)) {
      usage = next;
      scheduleRender();
    }
  }
  const usageTimer = setInterval(pollUsage, 60_000);

  // Keep git branch/changes fresh even without Herdr events (gitInfo re-renders when they change).
  const redrawTimer = setInterval(() => model && render(), 15000);

  /**
   * Open tabs follow their panes: renamed or renumbered in Herdr (TUI, CLI, sidebar), a new prompt, or the pane
   * turned into an agent (its tab then gets the agent's icon). Titles change in place, without focusing the tab.
   */
  function syncTabs() {
    for (const sp of model?.spaces ?? [])
      for (const tab of sp.tabs) for (const p of tab.panes) if (terms.has(p.id)) terms.update(p.id, lookOf(p));
  }

  // The agents' latest prompts: a file size check per agent, and a read only when its log grew.
  async function pollNotes() {
    if (!model || !readsPrompts()) return;
    const targets = model.spaces.flatMap((sp) => sp.agents.map((a) => ({ paneId: a.id, kind: a.agentKind, session: a.session, cwd: a.cwd ?? sp.cwd })));
    if (!(await notes.poll(targets).catch(() => false))) return;
    syncTabs();
    scheduleRender();
  }
  const notesTimer = setInterval(pollNotes, 5000);

  // ---------- applying a new snapshot ----------
  function apply(next: Model) {
    const prev = model;
    model = next;
    syncTabs();
    renderStatus();

    // Notifications on agent transitions.
    const notifyOn = new Set(cfg().get<string[]>('notifyOn', ['blocked', 'done']));
    const nextStatus = new Map<string, AgentStatus | undefined>();
    for (const sp of next.spaces)
      for (const a of sp.agents) {
        nextStatus.set(a.id, a.status);
        const seen = stateSince.get(a.id);
        if (!seen || seen.status !== a.status) {
          stateSince.set(a.id, { status: a.status, at: Date.now() });
          if (!firstLoad) touchSpace(sp.label); // an agent started, finished, needs you
        }
        const before = lastStatus.get(a.id);
        if (!firstLoad && before && a.status && before !== a.status && notifyOn.has(a.status)) notify(sp, a);
      }
    lastStatus = nextStatus;
    // Focused in Herdr or switched to here: recently used.
    const inFocus = next.spaces.find((s) => s.focused);
    if (inFocus && (firstLoad ? !spaceActivity.has(inFocus.label) : prev?.spaces.find((s) => s.focused)?.id !== inFocus.id)) touchSpace(inFocus.label);
    for (const id of [...stateSince.keys()]) if (!nextStatus.has(id)) stateSince.delete(id);

    // Detach VS Code terminals for panes that no longer exist.
    const live = new Set(next.spaces.flatMap((s) => s.tabs.flatMap((t) => t.panes.map((p) => p.id))));
    if (live.size > 0) terms.prune(live);

    // Follow mode: Herdr focus moved (e.g. you switched spaces in the Mac terminal).
    const focused = next.focusedSpaceId;
    if (
      !firstLoad &&
      prev &&
      focused &&
      focused !== lastFocusedSpace &&
      !switching &&
      cfg().get<boolean>('followMode', true) &&
      isManagedWindow()
    ) {
      const sp = next.spaces.find((s) => s.id === focused);
      if (sp) {
        log.appendLine(`follow: herdr focused ${sp.label}`);
        switchTo(sp, { fromHerdr: true }).catch((e) => log.appendLine(`follow: switching to ${sp.label} failed: ${e instanceof Error ? (e.stack ?? e.message) : e}`));
      }
    }
    lastFocusedSpace = focused;
    firstLoad = false;
    render();
    // New panes or a status change deserve fresh activity now, not on the next tick.
    const shape = (m?: Model) => m?.spaces.flatMap((s) => s.agents.map((a) => `${a.id}=${a.status}`).concat(s.tabs.flatMap((t) => t.panes.map((p) => p.id)))).join();
    if (shape(prev) !== shape(next)) pollActivity();
    const kinds = (m?: Model) => [...new Set(m?.spaces.flatMap((s) => s.agents.map((a) => a.agentKind)) ?? [])].sort().join();
    if (kinds(prev) !== kinds(next)) pollUsage();
    // A new agent, or one that started another session: its description shouldn't wait for the next tick.
    const sessions = (m?: Model) => m?.spaces.flatMap((s) => s.agents.map((a) => `${a.id}=${a.session ?? ''}`)).join();
    if (sessions(prev) !== sessions(next)) void pollNotes();
  }

  async function notify(space: Space, agent: Pane) {
    // Every open editor window sees the change. The one you're in shows it; when you're in none of them, the
    // Cockpit window does, else whichever window gets there first: one toast, not one per window.
    const seq = agent.raw.agent?.state_change_seq;
    if (typeof seq === 'number') {
      const wait = vscode.window.state.focused ? 0 : isHubWindow() ? 300 : 700;
      if (wait) await sleep(wait);
      if (!claimNotice(`${socketPath()}\n${agent.id}\n${agent.status}\n${seq}`)) return;
    }
    const msg = `${labelOf(agent)} in ${space.label} is ${agent.status}`;
    const actions = agent.status === 'done' ? ['Review changes', 'Attach'] : ['Attach'];
    const show = agent.status === 'blocked' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    const pick = await show(`Herdr: ${msg}`, ...actions);
    if (pick === 'Attach') await attachPane(space, agent);
    if (pick === 'Review changes') await reviewChanges(agent.cwd ?? space.cwd, labelOf(agent));
  }

  function renderStatus() {
    if (!isConnected() || !model) {
      // Nothing current to count: no stale badge or "blocked" color while Herdr is away.
      panel.badge = undefined;
      status.backgroundColor = undefined;
      status.text = conn.kind === 'down' ? '$(debug-disconnect) Herdr' : `$(sync~spin) ${conn.kind === 'starting' ? 'Starting Herdr' : 'Herdr'}`;
      status.tooltip =
        conn.kind === 'down' ? `${DOWN_TEXT[conn.reason]} Click for options.` : conn.kind === 'starting' ? 'Starting Herdr…' : 'Connecting to Herdr…';
      status.command = 'herdr.connectionMenu';
      vscode.commands.executeCommand('setContext', 'herdr.connected', false);
      vscode.commands.executeCommand('setContext', 'herdr.hasAgents', false);
      return;
    }
    vscode.commands.executeCommand('setContext', 'herdr.connected', true);
    const agents = model.spaces.flatMap((s) => s.agents);
    // "Send to Agent" in the editor's menus only while there is one.
    vscode.commands.executeCommand('setContext', 'herdr.hasAgents', agents.length > 0);
    const count = (s: AgentStatus) => agents.filter((a) => a.status === s).length;
    const blocked = count('blocked');
    const done = count('done');
    const working = count('working');
    status.text = [
      `$(hubot) ${agents.length}`,
      working ? `$(sync~spin) ${working}` : '',
      blocked ? `$(warning) ${blocked}` : '',
      done ? `$(pass-filled) ${done}` : '',
    ]
      .filter(Boolean)
      .join('  ');
    status.backgroundColor = blocked ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    status.tooltip = `Herdr: ${agents.length} agents, ${working} working, ${blocked} blocked, ${done} done.\nClick to jump to the one that needs you.`;
    status.command = 'herdr.focusAttention';
    panel.badge = blocked + done ? { value: blocked + done, tooltip: `${blocked} blocked, ${done} done` } : undefined;
  }

  // ---------- actions ----------
  async function ensureMounted(space: Space, pin = false): Promise<boolean> {
    const r = await mountSpace(space, pin);
    if (r !== 'already') log.appendLine(`mount ${space.label}: ${r}`);
    if (r === 'no-window') {
      const pick = await vscode.window.showWarningMessage(
        'Herdr: open a folder or the Herdr Cockpit window first, so spaces can be mounted next to it.',
        'Set up Cockpit window',
      );
      if (pick) vscode.commands.executeCommand('herdr.setupHub');
      return false;
    }
    if (r === 'no-cwd') {
      vscode.window.showWarningMessage(`Herdr: no working directory known for space "${space.label}".`);
      return false;
    }
    if (r === 'failed') {
      vscode.window.showErrorMessage(`Herdr: VS Code refused to mount ${space.cwd}.`);
      return false;
    }
    await ctx.workspaceState.update(MANAGED_KEY, true);
    terminalDefaults();
    render();
    return true;
  }

  /**
   * Switching spaces outside the Cockpit window turns the window into an untitled workspace (or adds folders to
   * the user's own workspace). The first time, offer the Cockpit window instead; a window with no folder can't
   * take spaces, so it goes straight to the hub. True: go ahead here.
   */
  async function useThisWindow(space: Space, pane?: Pane): Promise<boolean> {
    if (isHubWindow() || ctx.workspaceState.get<boolean>(THIS_WINDOW_KEY)) return true;
    const toHub = async () => {
      const q = new URLSearchParams({ v: String(LINK_VERSION), space: space.id, label: space.label, ...(pane && { pane: pane.id }) });
      writePendingLink(scheme, '/open', q.toString());
      await openHub();
      return false;
    };
    if (!vscode.workspace.workspaceFolders?.length) return toHub();
    const wsf = vscode.workspace.workspaceFile;
    const why = !wsf
      ? 'Switching spaces here makes this window an untitled workspace.'
      : wsf.scheme === 'untitled'
        ? 'This window is an untitled workspace.'
        : `Switching spaces here adds folders to your workspace "${vscode.workspace.name}".`;
    const pick = await vscode.window.showInformationMessage(
      `${why} Open the Herdr Cockpit window instead?`,
      { modal: true, detail: "The Cockpit window's first folder never changes, so switching spaces there never restarts your extensions. This window remembers your choice." },
      'Open Cockpit Window',
      'Use This Window',
    );
    if (pick === 'Open Cockpit Window') return toHub();
    if (pick !== 'Use This Window') return false;
    await ctx.workspaceState.update(THIS_WINDOW_KEY, true);
    return true;
  }

  /** False when the switch didn't happen in this window (handed to the Cockpit window, or cancelled). */
  /**
   * The editor's Welcome / walkthrough page is in the way once a space is open: close it. The tab API shows
   * it as a tab without an input (like other built-in editors), so it's recognized by its label.
   */
  function closeWelcome() {
    const welcome = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input === undefined && /^(Welcome|Get(ting)? Started)\b/.test(t.label));
    if (welcome.length) vscode.window.tabGroups.close(welcome).then(undefined, () => undefined);
  }

  async function switchTo(space: Space, opts: { fromHerdr?: boolean; pin?: boolean; autoAttach?: boolean; pane?: Pane } = {}): Promise<boolean> {
    if (!opts.fromHerdr && !(await useThisWindow(space, opts.pane))) return false;
    switching = true;
    try {
      if (!(await ensureMounted(space, !!opts.pin))) return true;
      closeWelcome();
      if (space.cwd) vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(space.cwd)).then(undefined, () => {});
      if (!opts.fromHerdr) {
        await client.request('workspace.focus', { workspace_id: space.id }).catch((e) => log.appendLine(`workspace.focus: ${e.message}`));
        lastFocusedSpace = space.id; // don't let follow-mode bounce us
      }
      if (!opts.pin && cfg().get<boolean>('closeTerminalsOnSwitch', true)) terms.closeOtherSpaces(space.id);
      if (opts.autoAttach ?? cfg().get<boolean>('autoAttachOnSwitch', true)) {
        // Every pane gets its own tab: agents (most urgent first), then shells in Herdr's tab order.
        // Tabs appear in the order they're opened (editor and panel alike): open all, then focus the first.
        // Numbered tabs open in Herdr's tab order instead, so they read 1, 2, 3 like the sidebar.
        const panes = attachOrder(space, cfg().get<boolean>('autoAttachShells', true), numbered());
        // Following Herdr, a pane another editor's Cockpit window has stays with it (shown read-only here).
        const polite = !!opts.fromHerdr;
        for (const p of panes) terms.attach(p, { preserveFocus: true, polite });
        // In front: the agent that most needs you, whatever order the tabs are in.
        const first = mostUrgent(space) ?? panes[0];
        if (first) terms.attach(first, { polite });
      }
    } finally {
      switching = false;
    }
    return true;
  }

  // ---------- another client took a pane over ----------
  // The tabs keep showing their panes read-only (builtinTerminal.ts). Say so once for the panes lost together
  // (a space switch in another window takes all of them).
  const takenOver = new Map<string, string | undefined>();
  let takenOverTimer: NodeJS.Timeout | undefined;
  function tookOver(paneId: string, who: string | undefined) {
    if (!cfg().get<boolean>('notifyOnTakeover', true)) return;
    takenOver.set(paneId, who);
    clearTimeout(takenOverTimer);
    takenOverTimer = setTimeout(() => void showTakenOver(), 600);
  }
  async function showTakenOver() {
    const lost = [...takenOver];
    takenOver.clear();
    if (!lost.length) return;
    const whos = [...new Set(lost.map(([, w]) => w ?? 'another Herdr client'))];
    const who = whos.length === 1 ? whos[0] : 'other Herdr clients';
    const names = lost.map(([paneId]) => terms.nameOf(paneId) ?? paneId);
    const list = names.length === 1 ? names[0] : names.length <= 3 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
    const one = names.length === 1;
    const pick = await vscode.window.showWarningMessage(
      `${who[0].toUpperCase()}${who.slice(1)} took over the Herdr ${one ? 'pane' : 'panes'} ${list}. ${one ? 'Its tab shows it' : 'Their tabs show them'} read-only here; type in a tab to take it back.`,
      'Take Back',
      "Don't Show Again",
    );
    if (pick === 'Take Back') terms.takeBack(lost.map(([paneId]) => paneId));
    else if (pick === "Don't Show Again") await cfg().update('notifyOnTakeover', false, vscode.ConfigurationTarget.Global);
  }

  async function attachPane(space: Space, pane: Pane, startingAs?: string) {
    if (!terms.has(pane.id) && space.cwd && !(await switchTo(space, { autoAttach: false, pane }))) return;
    terms.attach(pane, { startingAs });
    if (pane.isAgent) client.request('agent.focus', { target: pane.id }).catch(() => {});
  }

  const paneOf = (t?: Target): { space: Space; pane: Pane } | undefined => {
    for (const space of model?.spaces ?? [])
      for (const tab of space.tabs) {
        const pane = tab.panes.find((p) => p.id === t?.paneId);
        if (pane) return { space, pane };
      }
  };
  const spaceFrom = async (t?: Target): Promise<Space | undefined> => {
    const hit = model?.spaces.find((s) => s.id === t?.spaceId) ?? paneOf(t)?.space;
    if (hit) return hit;
    if (!isConnected()) {
      if (await ensureConnected()) return spaceFrom(t);
      return;
    }
    if (!model?.spaces.length) {
      vscode.window.showWarningMessage('Herdr: no spaces yet. Create one with the + next to Spaces.');
      return;
    }
    const here = currentSpace()?.id;
    const pinned = new Set(pins());
    const pick = await vscode.window.showQuickPick(
      sidebarOrder().map((s) => ({
        label: `${pinned.has(s.label) ? '$(pinned) ' : ''}${s.label}`,
        description: [s.id === here ? 'you are here' : undefined, s.status, s.agents.length ? `${s.agents.length} agent${s.agents.length === 1 ? '' : 's'}` : undefined, s.cwd].filter(Boolean).join(' · '),
        s,
      })),
      { title: 'Switch to Herdr space', placeHolder: 'A space, in the order of the sidebar', matchOnDescription: true },
    );
    return pick?.s;
  };

  // ---------- create / rename / close ----------
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const manage: ManageDeps = {
    actions: new HerdrActions(client),
    async findPane(paneId) {
      for (let i = 0; i < 15; i++) {
        await refresh();
        const hit = paneOf({ paneId });
        if (hit) return hit;
        await sleep(200);
      }
    },
    attach: attachPane,
    agentIcon,
    spaces: () => model?.spaces ?? [],
    branchOf: (cwd) => {
      const g = git(cwd);
      return g && !g.detached ? g.branch : undefined;
    },
    agentNames: () => model?.spaces.flatMap((s) => s.agents.map((a) => a.raw.agent?.name).filter((n): n is string => !!n)) ?? [],
    agents: () => cfg().get<string[]>('agents', ['claude', 'codex', 'kiro', 'cursor']),
    labelOf,
    ensureConnected: () => ensureConnected(),
    log: (m) => log.appendLine(m),
  };
  // ---------- talking to agents, tasks ----------
  const setting = <T,>(key: string, fallback: T): T => cfg().get<T>(key, fallback);
  const talk: TalkDeps = {
    actions: manage.actions,
    spaces: () => model?.spaces ?? [],
    paneOf: (paneId) => paneOf({ paneId }),
    labelOf,
    noteOf: (paneId) => noteOf(paneId),
    agentIcon,
    attach: (space, pane) => attachPane(space, pane),
    refresh: () => refresh(),
    ensureConnected: () => ensureConnected(),
    setting,
    state: ctx.workspaceState,
    log: (m) => log.appendLine(m),
  };
  const reviewNotes = new ReviewNotes(talk);
  const tasks: TaskDeps = { ...manage, setting, state: ctx.globalState, log: (line) => log.appendLine(line), review: (space) => vscode.commands.executeCommand('herdr.reviewChanges', { spaceId: space.id } satisfies Target) };

  /** The space you're working in: the one of the Herdr tab in front, else the one mounted space, else Herdr's focused one. */
  const currentSpace = (): Space | undefined => {
    const mounted = model?.spaces.filter(isMounted) ?? [];
    const id = terms.spaceOf(vscode.window.activeTerminal) ?? (mounted.length === 1 ? mounted[0].id : undefined) ?? model?.focusedSpaceId;
    return model?.spaces.find((s) => s.id === id);
  };

  /** A window shortcut pressed while a Herdr tab had the keyboard (the tab passes it on: see WINDOW_ACTIONS). */
  function windowAction(a: WindowAction) {
    if (a === 'go-to') return void vscode.commands.executeCommand('herdr.goTo');
    if (a === 'next-attention') return void vscode.commands.executeCommand('herdr.focusAttention');
    if (a === 'send') return void vscode.commands.executeCommand('herdr.messageAgent');
    if (a === 'space') return void vscode.commands.executeCommand('herdr.switchSpace');
    if (a === 'space-next') return void vscode.commands.executeCommand('herdr.nextSpace');
    if (a === 'space-previous') return void vscode.commands.executeCommand('herdr.previousSpace');
    if (a === 'new-space') return void vscode.commands.executeCommand('herdr.newSpace');
    if (a === 'new-tab') return void vscode.commands.executeCommand('herdr.newTab');
    return void vscode.commands.executeCommand('herdr.focusTab', Number(a.slice(4)));
  }

  /**
   * The next / previous space in the sidebar's order. That order moves a space up the moment it becomes active,
   * so the list is taken when the first key is pressed and kept while the keys keep coming: pressing it again
   * goes on to the next one instead of back to the one just left.
   */
  let cycle: { ids: string[]; at: number } | undefined;
  async function cycleSpace(step: 1 | -1) {
    if (!model && !(await ensureConnected())) return;
    if (!model?.spaces.length) return;
    const now = Date.now();
    const known = new Set(model.spaces.map((s) => s.id));
    if (!cycle || now - cycle.at > 5000 || cycle.ids.length !== known.size || cycle.ids.some((id) => !known.has(id))) cycle = { ids: sidebarOrder().map((s) => s.id), at: now };
    cycle.at = now;
    const { ids } = cycle;
    const i = ids.indexOf(currentSpace()?.id ?? '');
    const next = ids[i < 0 ? (step > 0 ? 0 : ids.length - 1) : (i + step + ids.length) % ids.length];
    const sp = model.spaces.find((s) => s.id === next);
    if (!sp) return;
    vscode.window.setStatusBarMessage(`$(layers) ${sp.label}  (${ids.indexOf(next) + 1} of ${ids.length})`, 2500);
    await switchTo(sp);
  }

  async function setPinned(sp: Space, on: boolean) {
    const now = pins().filter((l) => l !== sp.label);
    if (on) now.push(sp.label);
    await ctx.globalState.update(PINS_KEY, now.slice(-100));
    render();
  }

  /** Memory and CPU by tab, heaviest first; picking one goes to it. */
  async function showResourceList(only?: Space) {
    if (!model && !(await ensureConnected())) return;
    if (!model) return;
    await resources.poll(model.spaces.flatMap((sp) => sp.tabs.flatMap((t) => t.panes.map((p) => p.id))));
    type Item = vscode.QuickPickItem & { space: Space; pane: Pane; memory: number };
    const items: Item[] = [];
    for (const space of only ? [only] : model.spaces)
      for (const pane of attachOrder(space, true, true)) {
        const u = resources.get(pane.id);
        if (!u) continue;
        items.push({
          label: labelOf(pane),
          description: [formatBytes(u.memory), `${Math.round(u.cpu)}% CPU`, only ? undefined : space.label].filter(Boolean).join(' · '),
          detail: u.top.map((t) => `${t.name}${t.count > 1 ? ` ×${t.count}` : ''} ${formatBytes(t.memory)}`).join('   ') + (u.processes > u.top.reduce((n, t) => n + t.count, 0) ? `   … ${u.processes} processes` : ''),
          iconPath: pane.isAgent ? (agentIcon(pane.agentKind) ?? new vscode.ThemeIcon('hubot')) : new vscode.ThemeIcon('terminal'),
          space,
          pane,
          memory: u.memory,
        });
      }
    if (!items.length) return void vscode.window.showInformationMessage(process.platform === 'win32' ? "Herdr: memory and CPU by tab aren't available on Windows yet." : 'Herdr: nothing to measure yet.');
    items.sort((a, b) => b.memory - a.memory);
    const total = items.reduce((n, i) => n + i.memory, 0);
    const pick = await vscode.window.showQuickPick(items, {
      title: `Memory and CPU by tab${only ? ` — ${only.label}` : ''}: ${formatBytes(total)} of ${formatBytes(os.totalmem())}`,
      placeHolder: 'Heaviest first. Memory is resident memory of everything started in the tab; CPU is percent of one core. Enter goes to the tab.',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (pick) await attachPane(pick.space, pick.pane);
  }

  /**
   * Talk to another Herdr session. Pane ids repeat across sessions ("w1:p1" exists in each), so the open tabs
   * are detached first and what was known about agents' states is forgotten: no tab shows the wrong pane and
   * no "agent is done" fires for a pane of the other session.
   */
  async function useSession(socket: string | undefined) {
    terms.prune(new Set());
    stateSince.clear();
    resources.clear();
    lastStatus = new Map();
    firstLoad = true;
    await cfg().update('socketPath', socket, vscode.ConfigurationTarget.Global);
    await kick();
  }

  /** A space or pane from a sidebar/context-menu target. */
  const itemOf = (t?: Target): { space: Space; pane?: Pane } | undefined => {
    const space = model?.spaces.find((s) => s.id === t?.spaceId);
    return paneOf(t) ?? (space && { space });
  };

  /** Where a "+" terminal goes: the space of the Herdr terminal you're in, the one mounted space, Herdr's focused space, or ask. */
  async function targetSpace(): Promise<Space | undefined> {
    if (!model) await refresh();
    if (!model) return;
    const mounted = model.spaces.filter(isMounted);
    const id = terms.spaceOf(vscode.window.activeTerminal) ?? (mounted.length === 1 ? mounted[0].id : undefined) ?? model.focusedSpaceId;
    return model.spaces.find((s) => s.id === id) ?? (await spaceFrom());
  }

  ctx.subscriptions.push(
    registerProfiles({
      ...manage,
      targetSpace,
      newPty: (target) => terms.newPty(target),
      // A "+" tab starting an agent already has that agent's icon.
      adopt: (paneId, spaceId, term, pty, name, startingAs) => terms.adopt(paneId, spaceId, term, pty, name, startingAs ? (agentLogo(startingAs)?.file ?? 'agent') : undefined),
      paneOf: (term) => terms.paneOf(term),
      startHerdr: () => startHerdr(),
    }),
    log,
    panel,
    vscode.window.registerWebviewViewProvider(HerdrPanel.viewId, panel),
    panel.onDidChangeVisibility((visible) => {
      if (!visible) return;
      if (!isConnected()) kick();
      render();
      pollActivity();
      pollUsage();
      void pollResources();
    }),
    vscode.window.onDidChangeWindowState((w) => w.focused && !isConnected() && kick()),
    status,
    terms,
    { dispose: () => { clearTimeout(pollTimer); clearInterval(redrawTimer); clearInterval(activityTimer); clearInterval(resourceTimer); clearInterval(usageTimer); clearInterval(notesTimer); clearTimeout(renderTimer); stopWatchingSocket(); sub?.dispose(); } },
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('herdr')) return;
      syncTabs();
      render();
      if (e.affectsConfiguration('herdr.showShellPanes')) pollActivity();
      if (e.affectsConfiguration('herdr.showResources')) void pollResources();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => render()),
    vscode.workspace.onDidGrantWorkspaceTrust(() => render()),

    vscode.commands.registerCommand('herdr.refresh', () => kick()),
    vscode.commands.registerCommand('herdr.startServer', () => startHerdr()),
    vscode.commands.registerCommand('herdr.openInstallDocs', () => vscode.env.openExternal(vscode.Uri.parse('https://herdr.dev'))),
    vscode.commands.registerCommand('herdr.copyDiagnostics', async () => {
      const st = await serverStatus(binary(), herdrEnvNow());
      const text = [
        `Herdr Cockpit ${ctx.extension.packageJSON.version} · VS Code ${vscode.version} · ${process.platform}`,
        `connection: ${JSON.stringify(conn)}`,
        `binary: ${binary()} (${binaryFound(binary()) ? 'found' : 'NOT FOUND'})`,
        `socket: ${socketPath()}${cfg().get<string>('socketPath') ? ' (herdr.socketPath)' : ''} (${fs.existsSync(socketPath()) ? 'exists' : 'missing'})`,
        `herdr status server: ${st ? JSON.stringify(st) : 'no answer'}`,
        `expected protocol: ${HERDR_PROTOCOL}`,
      ].join('\n');
      await vscode.env.clipboard.writeText(text);
      vscode.window.showInformationMessage('Herdr Cockpit: diagnostics copied to the clipboard.');
    }),
    vscode.commands.registerCommand('herdr.connectionMenu', async () => {
      if (isConnected()) return vscode.commands.executeCommand('herdr.focusAttention');
      const down = conn.kind === 'down' ? conn : undefined;
      type Item = vscode.QuickPickItem & { cmd: string };
      const items: Item[] = [
        ...(down?.reason === 'not-installed'
          ? [{ label: '$(link-external) Install Herdr', cmd: 'herdr.openInstallDocs' }]
          : [{ label: '$(play) Start Herdr', description: 'in the background', cmd: 'herdr.startServer' }]),
        { label: '$(window) Open Herdr TUI', cmd: 'herdr.openTui' },
        { label: '$(refresh) Retry', cmd: 'herdr.refresh' },
        { label: '$(copy) Copy Diagnostics', cmd: 'herdr.copyDiagnostics' },
        { label: '$(settings-gear) Settings', cmd: 'herdr.openSettings' },
      ];
      const pick = await vscode.window.showQuickPick(items, { title: down ? DOWN_TEXT[down.reason] : 'Connecting to Herdr…' });
      if (pick) vscode.commands.executeCommand(pick.cmd);
    }),

    vscode.commands.registerCommand('herdr.switchSpace', async (t?: Target) => {
      const sp = await spaceFrom(t);
      if (sp) await switchTo(sp);
    }),
    vscode.commands.registerCommand('herdr.pinSpace', async (t?: Target) => {
      const sp = await spaceFrom(t);
      if (sp) await switchTo(sp, { pin: true });
    }),
    vscode.commands.registerCommand('herdr.unmountSpace', async (t?: Target) => {
      const sp = await spaceFrom(t);
      if (sp) {
        await unmountSpace(sp);
        render();
      }
    }),
    vscode.commands.registerCommand('herdr.attach', async (t?: Target) => {
      const hit = paneOf(t);
      if (hit) await attachPane(hit.space, hit.pane);
    }),
    vscode.commands.registerCommand('herdr.reviewChanges', async (t?: Target) => {
      // The changed files of a review take notes for the agent (reviewNotes.ts).
      const reviewing = (plan: Parameters<ReviewNotes['reviewing']>[0]) => reviewNotes.reviewing(plan);
      const hit = paneOf(t);
      if (hit) return reviewChanges(hit.pane.cwd ?? hit.space.cwd, labelOf(hit.pane), reviewing);
      const sp = await spaceFrom(t);
      if (sp) await reviewChanges(sp.cwd, sp.label, reviewing);
    }),
    // For the integration test (src/test/vscode): what Review would offer, and one scope opened, without the picker.
    ...(process.env.HERDR_HUB_TEST_SESSION
      ? [
          vscode.commands.registerCommand('herdr.test.reviewPlan', (cwd: string) => reviewPlan(cwd)),
          vscode.commands.registerCommand('herdr.test.reviewOpen', async (cwd: string, id: string) => {
            const plan = await reviewPlan(cwd);
            const scope = typeof plan === 'string' ? undefined : plan.scopes.find((s) => s.id === id);
            if (typeof plan === 'string' || !scope) return;
            const title = scopeTitle(scope, plan, 'test');
            return { title, how: await openAll(scope, title) };
          }),
          // The sidebar's space order, the pinned spaces, and the memory measured per pane.
          vscode.commands.registerCommand('herdr.test.sidebar', async () => {
            const ids = (model?.spaces ?? []).flatMap((sp) => sp.tabs.flatMap((t) => t.panes.map((p) => p.id)));
            await resources.poll(ids);
            return { order: sidebarOrder().map((sp) => sp.id), pinned: pins(), memory: Object.fromEntries(ids.map((id) => [id, resources.get(id)?.memory ?? 0])) };
          }),
          // What this window knows about a pane.
          vscode.commands.registerCommand('herdr.test.pane', (paneId: string) => {
            const hit = paneOf({ paneId });
            return hit && { status: hit.pane.status, isAgent: hit.pane.isAgent, number: hit.pane.number, space: hit.space.id, cwd: hit.pane.cwd ?? hit.space.cwd };
          }),
          vscode.commands.registerCommand('herdr.test.note', (file: string, startLine: number, endLine: number, text: string) =>
            reviewNotes.addAt(vscode.Uri.file(file), new vscode.Range(startLine - 1, 0, endLine - 1, 0), text),
          ),
          vscode.commands.registerCommand('herdr.test.notes', () => reviewNotes.count),
          vscode.commands.registerCommand('herdr.test.createTask', async (spaceId: string, branch: string, kind: string, task: string) => {
            // The space was made a moment ago with the CLI: a refresh already under way may not have it yet.
            let base: Space | undefined;
            for (let i = 0; i < 25 && !base; i++) {
              await refresh();
              base = model?.spaces.find((s) => s.id === spaceId);
              if (!base) await new Promise((r) => setTimeout(r, 200));
            }
            if (!base) log.appendLine(`test: space ${spaceId} isn't in the snapshot (${model?.spaces.map((s) => s.id).join(', ')})`);
            return base && createTask(tasks, base, branch, kind, task);
          }),
          vscode.commands.registerCommand('herdr.test.pushPlan', async (cwd: string) => {
            const at = await repositoryAt(cwd);
            return typeof at === 'string' ? at : pushPlan(at.repo);
          }),
          vscode.commands.registerCommand('herdr.test.push', async (cwd: string) => {
            const at = await repositoryAt(cwd);
            if (typeof at === 'string') return at;
            const plan = pushPlan(at.repo);
            if (typeof plan === 'string') return plan;
            await pushBranch(at.repo, plan);
            return 'pushed';
          }),
        ]
      : []),
    vscode.commands.registerCommand('herdr.toggleShellPanes', () =>
      cfg().update('showShellPanes', !showShells(), vscode.ConfigurationTarget.Global),
    ),
    vscode.commands.registerCommand('herdr.openHelp', () => showHelp(ctx)),
    vscode.commands.registerCommand('herdr.setKiroCredits', async () => {
      const current = cfg().get<number>('kiroMonthlyCredits', 0);
      const v = await vscode.window.showInputBox({
        title: 'Kiro monthly credits',
        prompt: "Your plan's monthly credit allowance (Kiro shows it in /usage). 0 hides the bar.",
        value: current ? String(current) : '',
        validateInput: (s) => (s.trim() === '' || (Number.isFinite(Number(s)) && Number(s) >= 0) ? undefined : 'Enter a number'),
      });
      if (v === undefined) return;
      await cfg().update('kiroMonthlyCredits', Number(v) || 0, vscode.ConfigurationTarget.Global);
      pollUsage();
    }),
    vscode.commands.registerCommand('herdr.setupClaudeUsage', async () => {
      if (await setUpClaudeUsage(os.homedir(), (m) => log.appendLine(m))) pollUsage();
    }),
    vscode.commands.registerCommand('herdr.newSpace', () => newSpace(manage)),
    vscode.commands.registerCommand('herdr.newTab', async (t?: Target) => {
      // From the keyboard: the space you're in.
      const sp = t?.spaceId || t?.paneId ? await spaceFrom(t) : (currentSpace() ?? (await spaceFrom()));
      if (sp) await newTab(manage, sp);
    }),
    vscode.commands.registerCommand('herdr.nextSpace', () => cycleSpace(1)),
    vscode.commands.registerCommand('herdr.previousSpace', () => cycleSpace(-1)),
    vscode.commands.registerCommand('herdr.pinToTop', async (t?: Target) => {
      const sp = await spaceFrom(t);
      if (sp) await setPinned(sp, true);
    }),
    vscode.commands.registerCommand('herdr.unpinFromTop', async (t?: Target) => {
      const sp = model?.spaces.find((s) => s.id === t?.spaceId) ?? (await spaceFrom(t));
      if (sp) await setPinned(sp, false);
    }),
    vscode.commands.registerCommand('herdr.showResources', (t?: Target) => showResourceList(model?.spaces.find((s) => s.id === t?.spaceId))),
    vscode.commands.registerCommand('herdr.rename', async (t?: Target) => {
      const it = itemOf(t);
      if (it) await rename(manage, it);
    }),
    vscode.commands.registerCommand('herdr.closeInHerdr', async (t?: Target) => {
      const it = itemOf(t);
      if (it) await closeInHerdr(manage, it);
    }),
    vscode.commands.registerCommand('herdr.openSettings', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${ctx.extension.id}`),
    ),
    vscode.commands.registerCommand('herdr.showRaw', async (t?: Target) => {
      const hit = paneOf(t);
      const raw = hit ? { pane: hit.pane.raw.pane, agent: hit.pane.raw.agent, activity: activity.get(hit.pane.id) } : model?.spaces.find((s) => s.id === t?.spaceId)?.raw;
      if (!raw) return;
      const doc = await vscode.workspace.openTextDocument({ language: 'json', content: JSON.stringify(raw, null, 2) });
      vscode.window.showTextDocument(doc);
    }),
    vscode.commands.registerCommand('herdr.focusAttention', async () => {
      if (!model) return refresh();
      // The sidebar's "Needs you" order. Run it again from one of them and it goes on to the next.
      const waiting = attentionOrder(model.spaces, (id) => stateSince.get(id)?.at);
      if (!waiting.length) return void vscode.window.showInformationMessage('Herdr: no agent needs attention right now.');
      const here = terms.paneOf(vscode.window.activeTerminal)?.paneId;
      const next = waiting[(waiting.findIndex((w) => w.pane.id === here) + 1) % waiting.length];
      return attachPane(next.space, next.pane);
    }),
    // ---------- talking to agents ----------
    reviewNotes,
    vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, quickFixProvider(talk), { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
    vscode.commands.registerCommand('herdr.sendToAgent', (arg?: SendArg) => sendToAgent(talk, arg)),
    vscode.commands.registerCommand('herdr.messageAgent', (arg?: { paneId?: string; text?: string }) => messageAgent(talk, arg)),
    vscode.commands.registerCommand('herdr.answerAgent', (arg?: { paneId?: string; key?: string; expect?: string }) => answerAgent(talk, arg)),
    vscode.commands.registerCommand('herdr.note.add', (reply: vscode.CommentReply) => reviewNotes.add(reply)),
    vscode.commands.registerCommand('herdr.note.addAndSend', (reply: vscode.CommentReply) => {
      reviewNotes.add(reply);
      return reviewNotes.send(reply.thread);
    }),
    // From a thread's title bar (the thread), the status bar or the palette (nothing).
    vscode.commands.registerCommand('herdr.note.send', (arg?: vscode.CommentThread | vscode.CommentReply) => reviewNotes.send(arg && 'thread' in arg ? arg.thread : arg)),
    vscode.commands.registerCommand('herdr.note.delete', (note: vscode.Comment) => reviewNotes.delete(note)),
    vscode.commands.registerCommand('herdr.note.deleteThread', (thread: vscode.CommentThread) => reviewNotes.deleteThread(thread)),
    vscode.commands.registerCommand('herdr.note.discardAll', () => reviewNotes.discardAll()),

    // ---------- tasks ----------
    vscode.commands.registerCommand('herdr.newTask', (t?: Target) => newTask(tasks, model?.spaces.find((s) => s.id === t?.spaceId) ?? currentSpace())),
    vscode.commands.registerCommand('herdr.finishTask', async (t?: Target) => {
      const sp = model?.spaces.find((s) => s.id === t?.spaceId) ?? currentSpace() ?? (await spaceFrom(t));
      if (sp) await finishTask(tasks, sp);
    }),

    // ---------- getting around ----------
    vscode.commands.registerCommand('herdr.goTo', async () => {
      if (!model && !(await ensureConnected())) return;
      if (!model) return;
      type Item = vscode.QuickPickItem & { space?: Space; pane?: Pane };
      const here = terms.paneOf(vscode.window.activeTerminal)?.paneId;
      const items: Item[] = [];
      for (const space of model.spaces) {
        const panes = attachOrder(space, true, true);
        if (!panes.length) continue;
        items.push({ label: space.label, kind: vscode.QuickPickItemKind.Separator });
        for (const pane of panes) {
          const act = activity.get(pane.id);
          items.push({
            label: labelOf(pane),
            // The space is in each row too, so typing its name narrows the list.
            description: [space.label, pane.isAgent ? pane.status : 'shell', pane.id === here ? 'you are here' : undefined].filter(Boolean).join(' · '),
            detail: pane.isAgent ? (noteOf(pane.id) ?? pane.title) : act?.command ? `$ ${act.command}` : undefined,
            iconPath: pane.isAgent ? (agentIcon(pane.agentKind) ?? new vscode.ThemeIcon('hubot')) : new vscode.ThemeIcon('terminal'),
            space,
            pane,
          });
        }
      }
      if (!items.length) return void vscode.window.showInformationMessage('Herdr: no agents or shells yet.');
      const pick = await vscode.window.showQuickPick(items, { title: 'Go to an agent or shell', placeHolder: 'A number, a name, a space, or words from what it was asked', matchOnDescription: true, matchOnDetail: true });
      if (pick?.space && pick.pane) await attachPane(pick.space, pick.pane);
    }),
    vscode.commands.registerCommand('herdr.focusTab', async (n?: number) => {
      if (!model) await refresh();
      const space = currentSpace();
      if (!space) return void vscode.window.showInformationMessage('Herdr: switch to a space first.');
      const typed = typeof n === 'number' ? n : Number(await vscode.window.showInputBox({ title: `Go to tab in ${space.label}`, prompt: 'Tab number, as shown in the sidebar and on the terminal tabs', validateInput: (v) => (/^[1-9]\d?$/.test(v.trim()) ? undefined : 'A number') }));
      if (!typed) return;
      const pane = space.tabs[typed - 1]?.panes[0];
      if (!pane) return void vscode.window.setStatusBarMessage(`Herdr: ${space.label} has no tab ${typed}`, 3000);
      await attachPane(space, pane);
    }),
    vscode.commands.registerCommand('herdr.pickSession', async () => {
      const sessions = await listSessions();
      const current = socketPath();
      type Item = vscode.QuickPickItem & { socket: string; isDefault: boolean };
      const items: Item[] = sessions.map((s) => ({
        label: `${s.socket === current ? '$(check) ' : ''}${s.name ?? 'Default session'}`,
        description: s.running ? 'running' : 'not running',
        detail: s.socket,
        socket: s.socket,
        isDefault: !s.name,
      }));
      const pick = await vscode.window.showQuickPick(items, { title: 'Herdr session', placeHolder: 'Which Herdr session should this editor show? (applies to all its windows)' });
      if (!pick || pick.socket === current) return;
      // The default session needs no setting, unless the environment points this editor somewhere else.
      await useSession(pick.isDefault && resolveSocketPath(undefined) === pick.socket ? undefined : pick.socket);
    }),

    vscode.commands.registerCommand('herdr.openTui', () => {
      const t = vscode.window.createTerminal({
        name: 'herdr',
        shellPath: resolveBinary(cfg().get<string>('binaryPath')),
        iconPath: new vscode.ThemeIcon('layout-sidebar-left'),
        location: { viewColumn: vscode.ViewColumn.Active },
      });
      t.show();
      setTimeout(() => kick(), 1500);
    }),
    vscode.commands.registerCommand('herdr.toggleFollow', async () => {
      const on = !cfg().get<boolean>('followMode', true);
      await cfg().update('followMode', on, vscode.ConfigurationTarget.Global);
      if (on) await ctx.workspaceState.update(MANAGED_KEY, true);
      vscode.window.setStatusBarMessage(`Herdr follow mode ${on ? 'on' : 'off'}`, 2500);
      render();
    }),
    vscode.commands.registerCommand('herdr.setupHub', async () => {
      await openHub();
    }),
    vscode.commands.registerCommand('herdr.installPlugin', () => {
      // Herdr previews what the plugin runs and asks before installing; the user confirms in this terminal.
      const t = vscode.window.createTerminal({ name: 'Install Herdr plugin', iconPath: new vscode.ThemeIcon('extensions') });
      t.show();
      t.sendText(`${shellQuote(binary())} plugin install ${PLUGIN_SOURCE}`, true);
    }),
    vscode.commands.registerCommand('herdr.dumpSnapshot', async () => {
      try {
        const raw = await client.request('session.snapshot');
        const doc = await vscode.workspace.openTextDocument({ language: 'json', content: JSON.stringify(raw, null, 2) });
        vscode.window.showTextDocument(doc);
      } catch (e: any) {
        vscode.window.showErrorMessage(`Herdr: ${e.message}`);
      }
    }),
  );

  // ---------- Cockpit window, deep links, files for the Herdr plugin (hubFiles.ts) ----------
  const scheme = vscode.env.uriScheme;
  const extensionVersion: string = ctx.extension.packageJSON.version;

  /** Create the hub workspace if needed and open it (an editor focuses it if it's already open). */
  async function openHub(newWindow = true) {
    const file = ensureHubWorkspace({
      'herdr.hubWindow': true,
      'files.exclude': { 'herdr-cockpit.code-workspace': true },
      // Cockpit window = editor + Herdr; hide the built-in AI chat here only.
      'chat.disableAIFeatures': true,
      'workbench.secondarySideBar.defaultVisibility': 'visible',
      'terminal.integrated.tabs.description': HUB_TAB_DESCRIPTION,
      [`terminal.integrated.defaultProfile.${PLATFORM_KEY}`]: SHELL_PROFILE_TITLE,
      // The hub opens on your spaces, not the editor's Welcome page.
      'workbench.startupEditor': 'none',
    });
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(file), { forceNewWindow: newWindow });
  }

  /** The Herdr session this window talks to; undefined = the default session. */
  const currentSession = () => sessionOfSocket(socketPath());

  /**
   * A link from the Herdr plugin (or anywhere: links are validated in parseLink and can only pick a space,
   * pane or file). Links act in the Cockpit window; another window hands them over and opens the hub.
   */
  async function handleLink(uri: vscode.Uri) {
    let req: LinkRequest;
    try {
      req = parseLink(uri.path, uri.query);
    } catch (e: any) {
      vscode.window.showWarningMessage(`Herdr Cockpit: can't open this link: ${e.message}.`);
      return;
    }
    if (!isHubWindow()) {
      writePendingLink(scheme, uri.path, uri.query);
      await openHub();
      return;
    }
    await runLink(req);
  }

  async function runLink(req: LinkRequest) {
    log.appendLine(`link: ${req.kind} ${JSON.stringify(req)}`);
    if (req.session !== undefined && req.session !== currentSession()) {
      const pick = await vscode.window.showWarningMessage(
        `This link is for the Herdr session "${req.session}", but Herdr Cockpit is connected to ${currentSession() ? `"${currentSession()}"` : 'the default session'}.`,
        `Switch to "${req.session}"`,
      );
      if (!pick) return;
      await useSession(path.join(herdrConfigDir(), 'sessions', req.session, 'herdr.sock'));
    }
    if (req.kind === 'file') {
      // Files in your spaces, panes or open folders open directly; anything else asks.
      const roots = [
        ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
        ...(model?.spaces ?? []).flatMap((s) => [s.cwd, ...s.tabs.flatMap((t) => t.panes.map((p) => p.cwd))]),
      ].filter((r): r is string => !!r && r !== '/' && r !== os.homedir());
      if (!isInsideRoots(req.path, roots)) {
        const ok = await vscode.window.showWarningMessage(
          `A link asks to open ${req.path}, which isn't in a Herdr space or an open folder.`,
          { modal: true },
          'Open',
        );
        if (ok !== 'Open') return;
      }
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(req.path)).then(undefined, () => undefined);
      if (!doc) return void vscode.window.showWarningMessage(`Herdr Cockpit: can't open ${req.path}.`);
      const pos = new vscode.Position(Math.max(0, (req.line ?? 1) - 1), Math.max(0, (req.col ?? 1) - 1));
      await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos), preview: false });
      return;
    }
    if (!isConnected()) await kick();
    if (!isConnected() && !(await ensureConnected())) return;
    const hit = req.pane ? paneOf({ paneId: req.pane }) : undefined;
    const sp = hit?.space ?? model?.spaces.find((s) => s.id === req.space) ?? (req.label ? model?.spaces.find((s) => s.label === req.label) : undefined);
    vscode.commands.executeCommand('herdr.spaces.focus').then(undefined, () => {});
    if (!sp) {
      if (req.space || req.label || req.pane) vscode.window.showWarningMessage(`Herdr Cockpit: that space or pane isn't in Herdr anymore.`);
      return;
    }
    if (req.kind === 'review') return reviewChanges(hit?.pane.cwd ?? sp.cwd, hit?.pane.label ?? sp.label);
    await ctx.workspaceState.update(MANAGED_KEY, true);
    if (terms.spaces()[0] !== sp.id || !isMounted(sp)) await switchTo(sp);
    if (hit) await attachPane(sp, hit.pane);
  }

  // ---------- the built-in tabs' own commands: find, scrolling the history, output, file links ----------

  /** `herdr.terminalActive`: the focused terminal is a Herdr tab (its keybindings apply). */
  const terminalContext = () => void vscode.commands.executeCommand('setContext', 'herdr.terminalActive', !!terms.ptyOf(vscode.window.activeTerminal));
  const tabAction = (a: TabAction) => () => {
    const pty = terms.ptyOf(vscode.window.activeTerminal);
    if (pty) pty.action(a);
    else void vscode.window.showInformationMessage('Focus a Herdr terminal tab first.');
  };
  /** Opening a file from a tab in the editor area puts it beside the tab, not over it. */
  const besideTerminal = () => (vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTerminal ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active);
  type FileLink = vscode.TerminalLink & { uri: vscode.Uri; line?: number; col?: number };
  ctx.subscriptions.push(
    vscode.window.onDidChangeActiveTerminal(terminalContext),
    vscode.window.onDidOpenTerminal(() => setTimeout(terminalContext, 200)), // adopted a moment after it opens
    vscode.commands.registerCommand('herdr.terminal.find', tabAction('find')),
    vscode.commands.registerCommand('herdr.terminal.findNext', tabAction('find-next')),
    vscode.commands.registerCommand('herdr.terminal.findPrevious', tabAction('find-previous')),
    vscode.commands.registerCommand('herdr.terminal.pageUp', tabAction('page-up')),
    vscode.commands.registerCommand('herdr.terminal.pageDown', tabAction('page-down')),
    vscode.commands.registerCommand('herdr.terminal.scrollToTop', tabAction('top')),
    vscode.commands.registerCommand('herdr.terminal.scrollToBottom', tabAction('bottom')),
    vscode.commands.registerCommand('herdr.terminal.openOutput', tabAction('output')),
    vscode.window.registerTerminalLinkProvider({
      // `src/foo.ts:42` printed in a pane, resolved against the pane's folder (the editor's own links don't know it).
      async provideTerminalLinks(context) {
        const at = terms.paneOf(context.terminal);
        if (!at) return [];
        const hit = paneOf({ paneId: at.paneId });
        const bases = [...new Set([hit?.pane.cwd, hit?.space.cwd].filter((d): d is string => !!d))];
        const links: FileLink[] = [];
        for (const ref of findFileRefs(context.line).slice(0, 50)) {
          const p = ref.path.startsWith('~/') ? path.join(os.homedir(), ref.path.slice(2)) : ref.path;
          for (const base of path.isAbsolute(p) ? [''] : bases) {
            const file = path.resolve(base, p);
            const st = await fs.promises.stat(file).catch(() => undefined);
            if (!st?.isFile()) continue;
            links.push({ startIndex: ref.start, length: ref.length, tooltip: `Open ${ref.path}${ref.line ? ` at line ${ref.line}` : ''}`, uri: vscode.Uri.file(file), line: ref.line, col: ref.col });
            break;
          }
        }
        return links;
      },
      async handleTerminalLink(l) {
        const link = l as FileLink;
        const pos = new vscode.Position(Math.max(0, (link.line ?? 1) - 1), Math.max(0, (link.col ?? 1) - 1));
        await vscode.window.showTextDocument(link.uri, { viewColumn: besideTerminal(), preview: false, ...(link.line && { selection: new vscode.Range(pos, pos) }) });
      },
    }),
  );
  terminalContext();

  ctx.subscriptions.push(
    vscode.window.registerUriHandler({ handleUri: (uri) => void handleLink(uri).catch((e) => log.appendLine(`link failed: ${e?.message ?? e}`)) }),
  );

  /** A link handed over by another window of this editor. */
  function takeHandoff() {
    if (!isHubWindow()) return;
    const p = takePendingLink(scheme);
    if (!p) return;
    try {
      runLink(parseLink(p.path, p.query)).catch((e) => log.appendLine(`link failed: ${e?.message ?? e}`));
    } catch {
      // validated before it was written; a stale or edited file is ignored
    }
  }
  let handoffWatch: fs.FSWatcher | undefined;
  if (isHubWindow())
    try {
      fs.mkdirSync(hubDir(), { recursive: true }); // a pre-rename Cockpit window may not have it yet
      handoffWatch = fs.watch(hubDir(), (_e, name) => {
        if (name === 'pending-link.json') setTimeout(takeHandoff, 100);
      });
    } catch {
      // no hub folder yet
    }

  // Tell the Herdr plugin this editor has Herdr Cockpit, and how to start it from a terminal.
  try {
    let applicationName: string | undefined;
    try {
      applicationName = JSON.parse(fs.readFileSync(path.join(vscode.env.appRoot, 'product.json'), 'utf8')).applicationName;
    } catch {
      // no product.json: fall back to `code`
    }
    writeEditorRecord({
      name: vscode.env.appName,
      scheme,
      cli: editorCli(vscode.env.appRoot, applicationName),
      extensionId: ctx.extension.id,
      extensionVersion,
      linkVersion: LINK_VERSION,
      platform: process.platform,
      updated: Date.now(),
    });
  } catch (e: any) {
    log.appendLine(`could not write the editor record: ${e?.message ?? e}`);
  }
  try {
    pruneClaims();
    pruneNotices();
  } catch {
    // best effort
  }

  // The Cockpit window's state, for the plugin's status pane: written on change, plus a heartbeat.
  let lastHubStatus = '';
  let hubStatusAt = 0;
  function writeStatusNow() {
    if (!isHubWindow()) return;
    const counts = { working: 0, blocked: 0, done: 0, idle: 0 };
    for (const sp of model?.spaces ?? [])
      for (const tab of sp.tabs)
        for (const p of tab.panes) if (p.isAgent && p.status && p.status in counts) counts[p.status as keyof typeof counts]++;
    const attached = terms.spaces()[0];
    const s: Omit<HubStatus, 'updated'> = {
      editor: vscode.env.appName,
      scheme,
      pid: process.pid,
      connected: isConnected(),
      state: conn.kind === 'down' ? conn.reason : conn.kind,
      session: currentSession(),
      space: model?.spaces.find((x) => x.id === attached)?.label,
      tabs: terms.count(),
      agents: counts,
      extensionVersion,
    };
    const key = JSON.stringify(s);
    if (key === lastHubStatus && Date.now() - hubStatusAt < 30_000) return;
    lastHubStatus = key;
    hubStatusAt = Date.now();
    try {
      writeHubStatus({ ...s, updated: hubStatusAt });
    } catch {
      // best effort
    }
  }
  let hubStatusTimer: NodeJS.Timeout | undefined;
  scheduleHubStatus = () => {
    clearTimeout(hubStatusTimer);
    hubStatusTimer = setTimeout(writeStatusNow, 500);
  };
  const heartbeat = setInterval(writeStatusNow, 30_000);
  ctx.subscriptions.push({
    dispose: () => {
      clearInterval(heartbeat);
      clearTimeout(hubStatusTimer);
      handoffWatch?.close();
      if (isHubWindow()) removeHubStatus(scheme, process.pid);
    },
  });

  /**
   * Terminal settings that suit Herdr tabs, for this workspace only: in the hub, and in any window you've
   * switched spaces from that is a saved or untitled workspace (they then live in its workspace file, never in
   * a repository's .vscode/settings.json). Set once; a value you chose (here, or in user settings for those
   * marked so) is left alone.
   *  - tabs.description: tabs show just their name; the default adds the cwd folder and can't be set per terminal.
   */
  function terminalDefaults() {
    const hub = isHubWindow();
    if (!hub && !(isManagedWindow() && vscode.workspace.workspaceFile)) return;
    const term = vscode.workspace.getConfiguration('terminal.integrated');
    const once = (key: string, value: unknown, respectUser: boolean) => {
      const set = term.inspect(key);
      if (set?.workspaceValue !== undefined || (respectUser && set?.globalValue !== undefined)) return;
      term.update(key, value, vscode.ConfigurationTarget.Workspace).then(undefined, (e) =>
        log.appendLine(`could not set terminal.integrated.${key}: ${e?.message ?? e}`),
      );
    };
    once('tabs.description', HUB_TAB_DESCRIPTION, !hub);
  }
  terminalDefaults();

  // Cockpit window: make "+" create Herdr tabs here: "Herdr Shell" becomes this workspace's default profile.
  // VS Code only applies a workspace default profile in a trusted workspace.
  if (isHubWindow()) {
    const term = vscode.workspace.getConfiguration('terminal.integrated');
    const once = (key: string, value: string) => {
      if (term.inspect(key)?.workspaceValue !== undefined) return;
      term.update(key, value, vscode.ConfigurationTarget.Workspace).then(undefined, (e) =>
        log.appendLine(`could not set terminal.integrated.${key}: ${e?.message ?? e}`),
      );
    };
    once(`defaultProfile.${PLATFORM_KEY}`, SHELL_PROFILE_TITLE);
    // No Welcome page when the Cockpit window opens (a value you set is left alone).
    const wb = vscode.workspace.getConfiguration('workbench');
    const startup = wb.inspect('startupEditor');
    if (startup?.workspaceValue === undefined && startup?.globalValue === undefined)
      wb.update('startupEditor', 'none', vscode.ConfigurationTarget.Workspace).then(undefined, (e) => log.appendLine(`could not set workbench.startupEditor: ${e?.message ?? e}`));
    if (!vscode.workspace.isTrusted) log.appendLine('hub workspace is not trusted: VS Code ignores its default terminal profile, so "+" opens local shells');
    // Open the sidebar the first time this Cockpit window opens. Editors with a horizontal activity bar (Cursor) hide
    // extension icons behind an overflow menu, so new users can't find it. Once only: after that, wherever the
    // user put (or closed) the view is left alone.
    if (!ctx.workspaceState.get<boolean>(REVEALED_KEY)) {
      ctx.workspaceState.update(REVEALED_KEY, true);
      vscode.commands.executeCommand('herdr.spaces.focus').then(undefined, (e) => log.appendLine(`could not open the sidebar: ${e?.message ?? e}`));
    }
  }

  refresh().then(() => {
    startEvents();
    schedulePoll();
    maybeAutoStart();
    takeHandoff();
    void maybeOfferHub();
  });

  /**
   * A window just opened without a folder (a new window, or the editor's first launch): offer to make it the
   * hub, so you don't have to find the sidebar or run Set Up Cockpit Window (herdr.offerHubOnStartup).
   */
  async function maybeOfferHub() {
    const hasFolder = !!vscode.workspace.workspaceFolders?.length || !!vscode.workspace.workspaceFile;
    const offer = shouldOfferHub({
      mode: cfg().get<OfferHubSetting>('offerHubOnStartup', 'emptyWindows'),
      isHub: isHubWindow(),
      hasFolder,
      herdrInstalled: binaryFound(binary()),
      hubOpenElsewhere: hubOpen(scheme),
    });
    if (!offer) return;
    const pick = await vscode.window.showInformationMessage(
      'Working with agents? Open Herdr Cockpit here to see your Herdr spaces, agents and shells.',
      'Open Herdr Cockpit',
      'Not Now',
      "Don't Ask Again",
    );
    // An empty window becomes the hub; one with your project keeps it and the hub opens in a new window.
    if (pick === 'Open Herdr Cockpit') await openHub(hasFolder);
    else if (pick === "Don't Ask Again") await cfg().update('offerHubOnStartup', 'never', vscode.ConfigurationTarget.Global);
  }
}

export function deactivate() {}
