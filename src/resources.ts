// Memory and CPU of what runs in each pane: one `ps` for the whole machine, summed over each pane's processes.
// A pane's processes are its shell and everything started from it (an agent, its tools, a dev server and its
// workers), plus anything else on the pane's terminal (a process whose parent has exited). No vscode imports.
//
// Memory is resident memory (RSS) as `ps` reports it: pages shared between processes are counted in each, so a
// total is an upper bound, good for telling which tab is the heavy one. CPU is percent of one core, as in `top`.
import { execFile } from 'child_process';
import * as fs from 'fs';
import type { HerdrClient } from './herdrClient';
import type { PaneProcessInfoResult } from './herdrTypes';

export interface Proc {
  pid: number;
  ppid: number;
  /** Resident memory, bytes. */
  memory: number;
  /** Percent of one core. */
  cpu: number;
  /** The controlling terminal without /dev/ ("ttys012", "pts/3"); empty for none. */
  tty: string;
  /** The program's name (not its path). */
  name: string;
}

export interface PaneUsage {
  memory: number;
  cpu: number;
  processes: number;
  /** The heaviest programs by memory, same-named processes added up. */
  top: { name: string; memory: number; cpu: number; count: number }[];
}

export interface PaneRoot {
  shellPid?: number | null;
  tty?: string | null;
}

const ttyName = (t?: string | null) => {
  const s = (t ?? '').trim().replace(/^\/dev\//, '');
  return !s || s === '?' || s === '??' || s === '-' ? '' : s;
};

/** `ps -axo pid=,ppid=,rss=,pcpu=,tty=,comm=`: comm comes last because it can hold spaces (a macOS app's path). */
export function parsePs(out: string): Proc[] {
  const procs: Proc[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.,]+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const comm = m[6];
    // A path's last part; a login shell shows as "-zsh".
    const name = (comm.startsWith('/') ? comm.slice(comm.lastIndexOf('/') + 1) : comm).replace(/^-/, '') || comm;
    procs.push({ pid: Number(m[1]), ppid: Number(m[2]), memory: Number(m[3]) * 1024, cpu: Number(m[4].replace(',', '.')) || 0, tty: ttyName(m[5]), name });
  }
  return procs;
}

/** The system's own `ps`, by its full path: never one that merely comes first on PATH. */
const PS = ['/bin/ps', '/usr/bin/ps'].find((f) => fs.existsSync(f));

/** The machine's processes; an empty list where there's no `ps` (Windows) or it fails. */
export function readProcesses(timeoutMs = 4000): Promise<Proc[]> {
  if (process.platform === 'win32' || !PS) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(PS, ['-axo', 'pid=,ppid=,rss=,pcpu=,tty=,comm='], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout) =>
      resolve(err ? [] : parsePs(stdout)),
    );
  });
}

/** What a pane's processes use: its shell's process tree and whatever else sits on its terminal. */
export function usageOf(procs: Proc[], root: PaneRoot, children = childrenOf(procs)): PaneUsage | undefined {
  const mine = new Map<number, Proc>();
  const byPid = new Map(procs.map((p) => [p.pid, p] as const));
  const add = (pid: number) => {
    const stack = [pid];
    while (stack.length) {
      const id = stack.pop()!;
      const p = byPid.get(id);
      if (!p || mine.has(id)) continue;
      mine.set(id, p);
      for (const c of children.get(id) ?? []) stack.push(c);
    }
  };
  if (root.shellPid) add(root.shellPid);
  const tty = ttyName(root.tty) || (root.shellPid ? byPid.get(root.shellPid)?.tty : '') || '';
  if (tty) for (const p of procs) if (p.tty === tty) add(p.pid);
  if (!mine.size) return;
  let memory = 0;
  let cpu = 0;
  const names = new Map<string, { name: string; memory: number; cpu: number; count: number }>();
  for (const p of mine.values()) {
    memory += p.memory;
    cpu += p.cpu;
    const n = names.get(p.name) ?? { name: p.name, memory: 0, cpu: 0, count: 0 };
    n.memory += p.memory;
    n.cpu += p.cpu;
    n.count++;
    names.set(p.name, n);
  }
  const top = [...names.values()].sort((a, b) => b.memory - a.memory).slice(0, 4);
  return { memory, cpu: Math.round(cpu * 10) / 10, processes: mine.size, top };
}

export function childrenOf(procs: Proc[]): Map<number, number[]> {
  const kids = new Map<number, number[]>();
  for (const p of procs) {
    const list = kids.get(p.ppid);
    if (list) list.push(p.pid);
    else kids.set(p.ppid, [p.pid]);
  }
  return kids;
}

/** "850 MB", "1.2 GB": short enough for a sidebar line. */
export function formatBytes(n: number): string {
  const mb = n / (1024 * 1024);
  if (mb < 1) return '<1 MB';
  if (mb < 1000) return `${Math.round(mb)} MB`;
  const gb = mb / 1024;
  return `${gb < 10 ? gb.toFixed(1) : Math.round(gb)} GB`;
}

type Requester = Pick<HerdrClient, 'request'>;

/**
 * Keeps each pane's usage. A pane's shell and terminal are asked from Herdr once (pane.process_info) and again
 * only when that shell is gone; every poll after that is one `ps`.
 */
export class ResourceWatcher {
  private roots = new Map<string, PaneRoot>();
  private usage = new Map<string, PaneUsage>();
  private busy = false;

  constructor(
    private client: Requester,
    private read: () => Promise<Proc[]> = readProcesses,
    private concurrency = 6,
  ) {}

  get(paneId: string): PaneUsage | undefined {
    return this.usage.get(paneId);
  }
  clear() {
    this.roots.clear();
    this.usage.clear();
  }

  /** Refresh the given panes. Resolves true when a number worth redrawing changed. */
  async poll(paneIds: string[]): Promise<boolean> {
    if (this.busy) return false;
    this.busy = true;
    try {
      const want = new Set(paneIds);
      for (const id of [...this.roots.keys()]) if (!want.has(id)) this.roots.delete(id);
      const unknown = paneIds.filter((id) => !this.roots.has(id));
      for (let i = 0; i < unknown.length; i += this.concurrency)
        await Promise.all(
          unknown.slice(i, i + this.concurrency).map(async (id) => {
            try {
              const r = await this.client.request<PaneProcessInfoResult>('pane.process_info', { pane_id: id });
              this.roots.set(id, { shellPid: r.process_info.shell_pid, tty: r.process_info.tty });
            } catch {
              // The pane went away, or Herdr is busy: next time.
            }
          }),
        );
      const procs = await this.read();
      const next = new Map<string, PaneUsage>();
      if (procs.length) {
        const pids = new Set(procs.map((p) => p.pid));
        const kids = childrenOf(procs);
        for (const id of paneIds) {
          const root = this.roots.get(id);
          if (!root) continue;
          // The shell was replaced (Herdr restarted the pane): ask again next time.
          if (root.shellPid && !pids.has(root.shellPid)) {
            this.roots.delete(id);
            continue;
          }
          const u = usageOf(procs, root, kids);
          if (u) next.set(id, u);
        }
      }
      const changed = signature(next) !== signature(this.usage);
      this.usage = next;
      return changed;
    } finally {
      this.busy = false;
    }
  }
}

/** What the sidebar shows of it: small moves in a number that reads the same don't redraw. */
const signature = (m: Map<string, PaneUsage>) =>
  [...m]
    .map(([id, u]) => `${id}:${formatBytes(u.memory)}:${Math.round(u.cpu / 5)}:${u.top.map((t) => `${t.name}=${formatBytes(t.memory)}`).join(',')}`)
    .sort()
    .join('|');
