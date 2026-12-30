// Creating, renaming and closing Herdr spaces/tabs and starting agents. Typed wrappers over the
// socket API; every create defaults to focus:false so Herdr's own view (e.g. in your terminal)
// doesn't jump. No vscode imports (tested against the mock server).

import type { HerdrClient } from './herdrClient';
import type {
  AgentInfo,
  AgentPromptParams,
  AgentSendKeysParams,
  AgentStartedResult,
  PaneInfo,
  PaneInfoResult,
  PaneReadParams,
  PaneReadResponse,
  PaneSendTextParams,
  PaneSplitParams,
  TabCreatedResult,
  TabCreateParams,
  TabInfo,
  WorkspaceCreatedResult,
  WorkspaceCreateParams,
  WorkspaceInfo,
  WorktreeCreatedResult,
  WorktreeCreateParams,
  WorktreeInfo,
} from './herdrTypes';

/** Agent kinds `herdr agent start --kind` accepts (herdr 0.9.1), with display names. */
export const AGENT_KINDS: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  kiro: 'Kiro',
  cursor: 'Cursor',
  gemini: 'Gemini',
  copilot: 'Copilot',
  opencode: 'OpenCode',
  amp: 'Amp',
  agy: 'Antigravity',
  cline: 'Cline',
  devin: 'Devin',
  droid: 'Droid',
  grok: 'Grok',
  hermes: 'Hermes',
  kilo: 'Kilo Code',
  kimi: 'Kimi',
  mastracode: 'Mastra Code',
  qodercli: 'Qoder',
  qwen: 'Qwen',
  pi: 'Pi',
  omp: 'omp',
  letta: 'Letta',
  maki: 'Maki',
  muse: 'Muse',
};

/** Herdr's rule for agent names (they double as CLI targets): lowercase, digits, - and _. */
export const AGENT_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** A valid agent name from any text ("Reviewer Bot" -> "reviewer-bot"); undefined when nothing usable is left. */
export function agentSlug(text: string): string | undefined {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  return AGENT_NAME.test(s) ? s : undefined;
}

/** A free agent name for a new agent of this kind: "claude", then "claude-2", "claude-3", ... */
export function agentName(kind: string, taken: Iterable<string>): string {
  const base = kind.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[^a-z]+/, '').slice(0, 28) || 'agent';
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** "claude" -> "Claude"; unknown kinds are title-cased. */
export const agentTitle = (kind: string) => AGENT_KINDS[kind.toLowerCase()] ?? kind.charAt(0).toUpperCase() + kind.slice(1);

/** How long to wait for an agent to be ready (Herdr's default is 30s, max 300s). */
const AGENT_START_TIMEOUT_MS = 60_000;
/** A pane Herdr just created isn't at its prompt yet ("agent_pane_busy"); retry this long. */
const PANE_READY_TIMEOUT_MS = 15_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Requester = Pick<HerdrClient, 'request'>;

export interface Created {
  tab: TabInfo;
  /** The new tab's first pane: attach it with `herdr terminal attach <terminal_id>`. */
  pane: PaneInfo;
}

export class HerdrActions {
  constructor(private client: Requester) {}

  /** New tab in a space (a fresh shell in `cwd`, or the space's default directory). */
  async createTab(params: TabCreateParams): Promise<Created> {
    const r = await this.client.request<TabCreatedResult>('tab.create', { focus: false, ...params });
    return { tab: r.tab, pane: r.root_pane };
  }

  /** New space (workspace) rooted at `cwd`. */
  async createSpace(params: WorkspaceCreateParams): Promise<Created & { workspace: WorkspaceInfo }> {
    const r = await this.client.request<WorkspaceCreatedResult>('workspace.create', { focus: false, ...params });
    return { workspace: r.workspace, tab: r.tab, pane: r.root_pane };
  }

  /** New space on a new git worktree of `workspace_id`'s repo, or of the repo at `cwd`: Herdr 0.9.5 refuses both together. */
  async createWorktreeSpace(params: WorktreeCreateParams & ({ cwd?: never } | { workspace_id?: never })): Promise<Created & { workspace: WorkspaceInfo; worktree: WorktreeInfo }> {
    const r = await this.client.request<WorktreeCreatedResult>('worktree.create', { focus: false, ...params }, 30_000);
    return { workspace: r.workspace, tab: r.tab, pane: r.root_pane, worktree: r.worktree };
  }

  /**
   * Delete a worktree space: closes the space and removes its worktree folder. Herdr refuses when the
   * worktree has uncommitted changes unless `force` (which discards them).
   */
  removeWorktree(workspaceId: string, force = false) {
    return this.client.request('worktree.remove', { workspace_id: workspaceId, ...(force && { force: true }) }, 30_000);
  }

  /**
   * Start an agent in a pane that is at its shell prompt; resolves once the agent is ready.
   * `name` must match AGENT_NAME and be unused (see agentName()).
   */
  async startAgent(paneId: string, kind: string, name: string): Promise<AgentInfo> {
    const deadline = Date.now() + PANE_READY_TIMEOUT_MS;
    for (;;) {
      try {
        const r = await this.client.request<AgentStartedResult>(
          'agent.start',
          { pane_id: paneId, kind, name, timeout_ms: AGENT_START_TIMEOUT_MS },
          AGENT_START_TIMEOUT_MS + 5_000,
        );
        return r.agent;
      } catch (e: any) {
        if (e?.code !== 'agent_pane_busy' || Date.now() > deadline) throw e;
        await sleep(250);
      }
    }
  }

  /**
   * Type a prompt into an agent and submit it. `target` is a pane id (or an agent's name). Herdr only sends
   * while an agent is the pane's foreground program: `agent_not_found` for a shell, `agent_not_ready` while the
   * agent is starting or gone.
   */
  promptAgent(target: string, text: string) {
    return this.client.request('agent.prompt', { target, text } satisfies AgentPromptParams, 15_000);
  }

  /** Type text into a pane as it is, without Enter: a file reference left in an agent's input box for you to finish. */
  typeText(paneId: string, text: string) {
    return this.client.request('pane.send_text', { pane_id: paneId, text } satisfies PaneSendTextParams);
  }

  /** Press keys in an agent: "1", "y", "Enter", "Escape", "Tab", "Up", "Down" (`invalid_key` for anything else). */
  sendKeys(target: string, keys: string[]) {
    return this.client.request('agent.send_keys', { target, keys } satisfies AgentSendKeysParams);
  }

  /** The bottom of a pane's screen as Herdr's agent detection reads it, as lines. */
  async readScreen(paneId: string, lines = 60): Promise<string[]> {
    const r = await this.client.request<PaneReadResponse>('pane.read', { pane_id: paneId, source: 'detection', lines } satisfies PaneReadParams);
    return r.read.text.split('\n');
  }

  renameSpace(workspaceId: string, label: string) {
    return this.client.request('workspace.rename', { workspace_id: workspaceId, label });
  }

  renameTab(tabId: string, label: string) {
    return this.client.request('tab.rename', { tab_id: tabId, label });
  }

  /** Clearing the label (null) falls back to the tab name / "Tab N". */
  renamePane(paneId: string, label: string | null) {
    return this.client.request('pane.rename', { pane_id: paneId, label });
  }

  /** Rename an agent (its name in Herdr and in the sidebar). */
  renameAgent(paneId: string, name: string | null) {
    return this.client.request('agent.rename', { target: paneId, name });
  }

  /** Split a pane: a new shell next to it in the same Herdr tab. */
  async splitPane(params: PaneSplitParams): Promise<PaneInfo> {
    const r = await this.client.request<PaneInfoResult>('pane.split', { focus: false, ...params });
    return r.pane;
  }

  /** Closes one pane in Herdr: its process ends. */
  closePane(paneId: string) {
    return this.client.request('pane.close', { pane_id: paneId });
  }

  /** Closes the tab in Herdr: its panes' processes end. */
  closeTab(tabId: string) {
    return this.client.request('tab.close', { tab_id: tabId });
  }

  /**
   * Closes the space in Herdr: every tab and process in it ends. A space with linked worktree
   * spaces fails with code "workspace_group_close_required" unless `group` closes them too.
   */
  closeSpace(workspaceId: string, group = false) {
    return this.client.request('workspace.close', { workspace_id: workspaceId, ...(group && { close_group: true }) });
  }
}
