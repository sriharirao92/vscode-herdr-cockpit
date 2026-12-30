// Each Herdr agent or shell pane becomes a terminal tab the extension draws itself from Herdr's stream
// (builtinTerminal.ts): drag to select and copy like the Herdr TUI, wheel to scroll Herdr's scrollback.
// Closing the tab only detaches; the process keeps running in Herdr.
import * as vscode from 'vscode';
import type { Pane } from './model';
import { BuiltinDeps, HerdrPty, PtyOptions } from './builtinTerminal';

export { resolveBinary } from './connection';

interface Entry {
  term: vscode.Terminal;
  spaceId: string;
  /** The stream can end (Herdr stopped, pane closed) while the tab stays open with a note. */
  pty?: HerdrPty;
  /** Editor group the tab was opened in. */
  column?: vscode.ViewColumn;
  /** The name we gave the tab (or accepted from a rename). */
  name?: string;
  /** terminal.name when last polled: renames only show up there (VS Code has no rename event). */
  seen?: string;
  /** What the tab's icon stands for (TerminalLook.icon); unknown for a tab VS Code made until its pane says. */
  icon?: string;
  /** An agent is being started in the pane: the tab already has its icon, though the pane is a shell until then. */
  starting?: { icon: string; until: number };
}

/** How long a tab keeps the icon of an agent that is being started in it. */
const STARTING_MS = 90_000;

/** The tab still shows the pane: open, and its stream hasn't ended. */
const live = (e: Entry) => e.term.exitStatus === undefined && !e.pty?.ended;

/** herdr.terminalLocation */
export type TerminalLocationSetting = 'editor' | 'editorSplit' | 'panel';

/** How a pane's terminal tab looks: its number, name and topic as the title, the agent's logo as the icon. */
export interface TerminalLook {
  name: string;
  iconPath: vscode.TerminalOptions['iconPath'];
  /** What the icon stands for ("claude", "agent", "shell"). VS Code can't change a tab's icon: a tab whose pane now needs another one is replaced. */
  icon: string;
}

export class AttachTerminals implements vscode.Disposable {
  private byPane = new Map<string, Entry>();
  private sub: vscode.Disposable;
  /** The editor group Herdr tabs were last opened in, to keep them together across switches. */
  private lastColumn?: vscode.ViewColumn;
  private namePoll: NodeJS.Timeout;
  /** Tabs waiting to be replaced for a new icon, until they are the tab in front of their group. */
  private want = new Map<string, TerminalLook>();
  private tabsSub: vscode.Disposable;

  constructor(
    private location: () => TerminalLocationSetting,
    /** startingAs: agent kind being started in a pane that is still a plain shell. */
    private look: (pane: Pane, startingAs?: string) => TerminalLook,
    /** Called whenever the set of attached panes changes. */
    private onChange: () => void,
    private deps: Omit<BuiltinDeps, 'onEnded'>,
    /**
     * You closed a live tab yourself (its X, Kill Terminal): exit reason User. Tabs we dispose (space switch,
     * pane gone) report Extension, and a closing window Shutdown, so those only ever detach.
     */
    private onUserClose: (paneId: string) => void = () => {},
    /** You renamed a tab (its Rename... menu): VS Code updates terminal.name but fires no event, so poll. */
    private onUserRename: (paneId: string, name: string) => void = () => {},
  ) {
    this.namePoll = setInterval(() => this.pollNames(), 1000);
    this.tabsSub = vscode.window.tabGroups.onDidChangeTabs(() => {
      for (const paneId of [...this.want.keys()]) this.swap(paneId);
    });
    this.sub = vscode.window.onDidCloseTerminal((t) => {
      for (const [k, e] of this.byPane)
        if (e.term === t) {
          const wasLive = !e.pty?.ended;
          this.byPane.delete(k);
          this.onChange();
          if (wasLive && t.exitStatus?.reason === vscode.TerminalExitReason.User) this.onUserClose(k);
        }
    });
  }

  /** A tab for a pane, drawn from Herdr's stream: the pane id, or how to create the pane once the tab opens. */
  newPty(target: string | (() => Promise<string>), opts?: PtyOptions): HerdrPty {
    return new HerdrPty(target, { ...this.deps, onEnded: () => this.onChange() }, opts);
  }

  /** Take control back of tabs that show their pane read-only (another client has it); all of them by default. */
  takeBack(paneIds?: readonly string[]) {
    for (const [paneId, e] of this.byPane) if (!paneIds || paneIds.includes(paneId)) e.pty?.takeBack();
  }

  /** The tab's name, e.g. for a notification. */
  nameOf(paneId: string): string | undefined {
    return this.byPane.get(paneId)?.name;
  }

  /** The live built-in tab behind a terminal, if it's one of ours. */
  ptyOf(term: vscode.Terminal | undefined): HerdrPty | undefined {
    for (const e of this.byPane.values()) if (e.term === term && live(e)) return e.pty;
  }

  /** The pane (and space) a tab shows, if it's one of ours. */
  paneOf(term: vscode.Terminal | undefined): { paneId: string; spaceId: string } | undefined {
    for (const [paneId, e] of this.byPane) if (e.term === term && live(e)) return { paneId, spaceId: e.spaceId };
  }

  /**
   * A changed terminal.name we didn't set is a rename by you. Our own renames (setName) arrive in
   * terminal.name a moment later and match `name`, so they're not echoed back.
   */
  private pollNames() {
    for (const [paneId, e] of this.byPane) {
      if (!live(e)) continue;
      const cur = e.term.name;
      if (cur === e.seen) continue;
      e.seen = cur;
      if (cur === e.name) continue;
      e.name = cur;
      this.onUserRename(paneId, cur);
    }
  }

  /** A live tab is open for this pane (one whose stream ended, e.g. Herdr stopped, doesn't count). */
  has(paneId: string) {
    const e = this.byPane.get(paneId);
    return !!e && live(e);
  }

  /** Live tabs. */
  count(): number {
    return [...this.byPane.values()].filter(live).length;
  }

  /** Spaces that have tabs open (live or not), e.g. to reopen them after Herdr restarts. */
  spaces(): string[] {
    return [...new Set([...this.byPane.values()].map((e) => e.spaceId))];
  }

  /** Some tab lost its pane (Herdr stopped under it). */
  hasExited(): boolean {
    return [...this.byPane.values()].some((e) => !live(e));
  }

  /** Close tabs that lost their pane. */
  disposeExited() {
    this.closeWhere((e) => !live(e));
  }

  /**
   * The editor group for a new tab. Herdr tabs stay together: in the group that already shows them, else the
   * one they were in last (if it still exists), else the active group. Opening into "the active group" each
   * time split them whenever focus was in another group (e.g. a file opened beside the terminals).
   */
  private editorColumn(): vscode.ViewColumn {
    const groups = new Set(vscode.window.tabGroups.all.map((g) => g.viewColumn));
    const counts = new Map<vscode.ViewColumn, number>();
    for (const e of this.byPane.values()) if (live(e) && e.column && groups.has(e.column)) counts.set(e.column, (counts.get(e.column) ?? 0) + 1);
    const busiest = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (busiest) return busiest;
    if (this.lastColumn && groups.has(this.lastColumn)) return this.lastColumn;
    return vscode.window.tabGroups.activeTabGroup?.viewColumn ?? vscode.ViewColumn.One;
  }

  /**
   * Open (or show) the pane's tab. You asked for it here, so a tab showing it read-only takes control back;
   * `polite` (follow mode) leaves a pane another editor window has to that window and shows it read-only.
   */
  attach(pane: Pane, opts: { preserveFocus?: boolean; startingAs?: string; polite?: boolean } = {}): vscode.Terminal | undefined {
    const existing = this.byPane.get(pane.id);
    if (existing && live(existing)) {
      if (!opts.polite) existing.pty?.takeBack();
      existing.term.show(opts.preserveFocus);
      return existing.term;
    }
    // Its stream ended (Herdr stopped or restarted): replace the dead tab.
    if (existing) {
      existing.term.dispose();
      this.byPane.delete(pane.id);
    }
    const where = this.location();
    // editorSplit: agents in the first editor group, shells in the second (created when needed).
    const column = where === 'panel' ? undefined : where === 'editorSplit' ? (pane.isAgent ? vscode.ViewColumn.One : vscode.ViewColumn.Two) : this.editorColumn();
    const location = column === undefined ? vscode.TerminalLocation.Panel : { viewColumn: column, preserveFocus: !!opts.preserveFocus };
    const { name, iconPath, icon } = this.look(pane, opts.startingAs);
    const pty = this.newPty(pane.id, { polite: opts.polite });
    const term = vscode.window.createTerminal({ name, pty, iconPath, location, isTransient: true });
    const starting = opts.startingAs && !pane.isAgent ? { icon, until: Date.now() + STARTING_MS } : undefined;
    this.byPane.set(pane.id, { term, spaceId: pane.workspaceId, pty, column, name, seen: name, icon, starting });
    if (where === 'editor' && column) this.lastColumn = column;
    this.onChange();
    // An editor-area tab opens where `location` says. show() again could move it to the active group, so
    // only the panel needs it (createTerminal doesn't reveal the panel).
    if (column === undefined) term.show(opts.preserveFocus);
    return term;
  }

  /**
   * Track a terminal the editor created itself (the "+" button with a Herdr profile), so it counts as
   * attached, closes on space switch and is reused when you click its row.
   */
  adopt(paneId: string, spaceId: string, term: vscode.Terminal, pty?: HerdrPty, name = term.name, startingIcon?: string) {
    const starting = startingIcon ? { icon: startingIcon, until: Date.now() + STARTING_MS } : undefined;
    this.byPane.set(paneId, { term, spaceId, pty, name, seen: term.name, icon: startingIcon, starting });
    if (name !== term.name) pty?.setName(name);
    this.onChange();
  }

  /**
   * Keep an open tab's title and icon in step with its pane: called with every snapshot. The title is renamed
   * in place. The icon can't be, so when the pane turned into an agent (you ran `claude` in a shell tab) or
   * back, the tab is replaced by one with the right icon, in the same spot.
   */
  update(paneId: string, look: TerminalLook) {
    const e = this.byPane.get(paneId);
    if (!e || !live(e)) return;
    this.rename(paneId, look.name);
    if (e.starting && (look.icon === e.starting.icon || Date.now() > e.starting.until)) e.starting = undefined;
    if (e.starting) return;
    if (!e.icon || e.icon === look.icon) {
      e.icon = look.icon;
      this.want.delete(paneId);
      return;
    }
    this.want.set(paneId, look);
    this.swap(paneId);
  }

  /** The editor tab showing this terminal, when it can be told apart (terminals in the panel have none). */
  private editorTab(e: Entry): vscode.Tab | undefined {
    const hits = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputTerminal && t.label === e.term.name);
    if (hits.length === 1) return hits[0];
    // The same title twice (two spaces side by side, unnumbered): only the focused terminal is certain.
    return vscode.window.activeTerminal === e.term ? hits.find((t) => t.isActive && t.group.isActive) : undefined;
  }

  /**
   * Replace a tab by one with the icon its pane needs now. Only while it's the tab in front of its editor
   * group: VS Code opens a new tab to the right of that one, so the new tab lands exactly where the old one was
   * (and a tab in the background is left alone until you look at it). The pane isn't touched.
   */
  private swap(paneId: string) {
    const look = this.want.get(paneId);
    const e = this.byPane.get(paneId);
    if (!look || !e || !live(e) || e.icon === look.icon) return void this.want.delete(paneId);
    const tab = this.editorTab(e);
    if (!tab?.isActive) return;
    this.want.delete(paneId);
    const old = e.term;
    const column = tab.group.viewColumn;
    e.pty?.retire(); // gives the pane up, so the new tab doesn't have to take it from this one
    const pty = this.newPty(paneId);
    const term = vscode.window.createTerminal({ name: look.name, pty, iconPath: look.iconPath, location: { viewColumn: column, preserveFocus: !tab.group.isActive }, isTransient: true });
    this.byPane.set(paneId, { term, spaceId: e.spaceId, pty, column, name: look.name, seen: look.name, icon: look.icon });
    // Close the old tab only once the new one is open beside it; before that, the new one would open elsewhere.
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      old.dispose();
    };
    const timer = setTimeout(close, 3000);
    void pty.opened.then(close);
    this.deps.log(`built-in terminal ${paneId}: replaced its tab for the ${look.icon} icon`);
    this.onChange();
  }

  /** The space of a terminal we track, e.g. the active one. */
  spaceOf(term: vscode.Terminal | undefined): string | undefined {
    for (const e of this.byPane.values()) if (e.term === term) return e.spaceId;
  }

  /** Rename an open tab after its pane was renamed in Herdr, without focusing it. */
  rename(paneId: string, name: string) {
    const e = this.byPane.get(paneId);
    if (!e || e.name === name) return;
    e.name = name;
    e.pty?.setName(name);
  }

  /** Detach (close) tabs belonging to other spaces. */
  closeOtherSpaces(keepSpaceId: string) {
    this.closeWhere((e) => e.spaceId !== keepSpaceId);
  }

  /** Drop terminals whose pane no longer exists in Herdr. */
  prune(livePaneIds: Set<string>) {
    this.closeWhere((_, paneId) => !livePaneIds.has(paneId));
  }

  private closeWhere(pred: (e: Entry, paneId: string) => boolean) {
    let closed = false;
    for (const [k, e] of this.byPane) {
      if (pred(e, k)) {
        e.term.dispose();
        this.byPane.delete(k);
        this.want.delete(k);
        closed = true;
      }
    }
    if (closed) this.onChange();
  }

  dispose() {
    this.sub.dispose();
    this.tabsSub.dispose();
    clearInterval(this.namePoll);
  }
}
