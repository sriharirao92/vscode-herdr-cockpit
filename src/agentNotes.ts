// What each agent was last asked. An agent's terminal title is written once, from its first prompt, and stays
// there while the work moves on (checked in Claude Code 2.1: one distinct `ai-title` per session, over thousands
// of records), so the sidebar and tab titles take the newest prompt from the agent's own session log instead:
//  - Claude Code: ~/.claude/projects/<folder>/<session id>.jsonl, `last-prompt` records (else `user` messages);
//  - Codex: ~/.codex/sessions/**/rollout-*-<session id>.jsonl, `response_item` user messages.
// Herdr names the session of each pane (`agent_session`). Only prompt records are read, and only their text is
// kept. Kiro's session files hold other data (tool arguments, even tokens) and are never opened here.
// No vscode imports (tested standalone).

import * as fs from 'fs';
import * as path from 'path';

export interface AgentNote {
  /** The newest prompt worth showing, on one line. */
  prompt: string;
}

export interface NoteTarget {
  paneId: string;
  /** Herdr's agent kind ("claude", "codex", …). */
  kind?: string;
  /** The agent's session, as Herdr reports it. */
  session?: string;
  cwd?: string;
}

type Kind = 'claude' | 'codex';

/** Session ids come from the snapshot (agents report their own): only ever used as a UUID in a file name. */
const SESSION_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** The first read looks further back each time until it finds a prompt (tool output can run to megabytes). */
const TAIL_STEPS = [256 * 1024, 2 * 1024 * 1024, 16 * 1024 * 1024];
/** A log that grew by more than this since the last look: only its end is read. */
const MAX_APPEND = 8 * 1024 * 1024;
/** How often to look again for a session file that wasn't there. */
const LOCATE_EVERY_MS = 30_000;
const PROMPT_MAX = 300;

const kindOf = (kind?: string): Kind | undefined => {
  const k = (kind ?? '').toLowerCase().split(/[^a-z0-9]/)[0];
  return k === 'claude' || k === 'codex' ? k : undefined;
};

/** One line, single spaces, no control characters; cut at `max`. */
export function tidy(text: string, max = PROMPT_MAX): string {
  // eslint-disable-next-line no-control-regex -- control characters are what it removes
  const s = text.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** Text the user typed, not what the agent's own app wrote into the log as a "user" entry. */
function typed(text: unknown): string | undefined {
  if (typeof text !== 'string') return;
  const s = text.trim();
  // <command-name>, <local-command-stdout>, <system-reminder>, <environment_context>, …; an interrupt marker;
  // a slash command (/model, /compact), which isn't work either.
  if (!s || s.startsWith('<') || s.startsWith('[Request interrupted') || s.startsWith('Caveat:') || /^\/[\w:-]+(?:\s|$)/.test(s)) return;
  return s;
}

/** The prompt a log line records, if it records one. */
export function promptOf(line: string, kind: Kind): string | undefined {
  // Most lines are tool output, some very long: look before parsing.
  if (kind === 'claude' ? !line.includes('"last-prompt"') && !line.includes('"type":"user"') : !line.includes('"role":"user"')) return;
  let o: any;
  try {
    o = JSON.parse(line);
  } catch {
    return;
  }
  if (!o || typeof o !== 'object') return;
  if (kind === 'codex') {
    const p = o.payload;
    if (o.type !== 'response_item' || p?.type !== 'message' || p.role !== 'user' || !Array.isArray(p.content)) return;
    return typed(p.content.filter((b: any) => b?.type === 'input_text' && typeof b.text === 'string').map((b: any) => b.text).join('\n'));
  }
  if (o.type === 'last-prompt') return typed(o.lastPrompt);
  if (o.type !== 'user' || o.isMeta || o.isSidechain || o.isCompactSummary || o.toolUseResult !== undefined) return;
  const c = o.message?.content;
  if (typeof c === 'string') return typed(c);
  if (!Array.isArray(c) || c.some((b: any) => b?.type === 'tool_result')) return;
  return typed(c.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n'));
}

/** "yes", "continue", "do it" say nothing about the work: the prompt before them still describes it. */
export const isSubstantive = (prompt: string) => prompt.length >= 16 || prompt.split(/\s+/).length >= 3;

/** The newest prompt in these log lines (oldest first), preferring one that says something. */
export function latestPrompt(lines: string[], kind: Kind): { prompt: string; substantive: boolean } | undefined {
  let fallback: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const p = promptOf(lines[i], kind);
    if (!p) continue;
    if (isSubstantive(p)) return { prompt: tidy(p), substantive: true };
    fallback ??= p;
  }
  return fallback === undefined ? undefined : { prompt: tidy(fallback), substantive: false };
}

const FILLER = /^(?:(?:ok(?:ay)?|yes|yeah|yep|no|hey|hi|so|now|also|and|then|next|please|pls|great|thanks|cool|alright|right)[,.!]?\s+)+/i;
const ASK = /^(?:(?:can|could|would|will) you(?: please)?|i(?: would|'d)? (?:want|like|need)(?: you)? to|i want you to|let'?s|we (?:need|should|have) to|go ahead and|please)\s+/i;

/**
 * A few words for a tab title: the prompt's first clause without its opening pleasantries, cut at a word.
 * "Can you add retries to the uploader? Also…" -> "add retries to the uploader".
 */
export function shortTopic(prompt: string | undefined, max = 30): string | undefined {
  if (!prompt) return;
  let s = tidy(prompt, 400);
  for (let prev = ''; prev !== s; ) {
    prev = s;
    s = s.replace(FILLER, '').replace(ASK, '');
  }
  if (!s) s = tidy(prompt, 400);
  // The first sentence or clause, when it's long enough to mean something on its own.
  const clause = /^(.{12,}?)(?:[.?!;:](?:\s|$)|\s[-–—]\s)/.exec(s)?.[1];
  if (clause) s = clause;
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const at = cut.lastIndexOf(' ');
  return `${(at >= max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.-]+$/, '')}…`;
}

async function exists(file: string): Promise<boolean> {
  return fs.promises.stat(file).then((s) => s.isFile(), () => false);
}

/** Claude Code names a project's folder after its path, every other character replaced by "-". */
const claudeFolder = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, '-');

/** The session's log file, looked up by id under the agent's own folder (never a path taken from the snapshot). */
export async function locate(home: string, kind: Kind, id: string, cwd?: string): Promise<string | undefined> {
  if (kind === 'claude') {
    const projects = path.join(home, '.claude', 'projects');
    const name = `${id}.jsonl`;
    if (cwd && (await exists(path.join(projects, claudeFolder(cwd), name)))) return path.join(projects, claudeFolder(cwd), name);
    // Started in another folder than the pane is in now.
    for (const d of await fs.promises.readdir(projects, { withFileTypes: true }).catch(() => []))
      if (d.isDirectory() && (await exists(path.join(projects, d.name, name)))) return path.join(projects, d.name, name);
    return;
  }
  const suffix = `-${id}.jsonl`.toLowerCase();
  const walk = async (dir: string, depth: number): Promise<string | undefined> => {
    const entries = (await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])).sort((a, b) => (a.name < b.name ? 1 : -1)); // newest dates first
    for (const e of entries) {
      if (e.isFile() && e.name.startsWith('rollout-') && e.name.toLowerCase().endsWith(suffix)) return path.join(dir, e.name);
      if (e.isDirectory() && depth < 4) {
        const hit = await walk(path.join(dir, e.name), depth + 1);
        if (hit) return hit;
      }
    }
  };
  return walk(path.join(home, '.codex', 'sessions'), 0);
}

/**
 * Bytes [start, end) of a file as whole lines: a line cut off at the end is left out, and so is the first one
 * unless `aligned` says `start` is where a line begins.
 */
async function readLines(file: string, start: number, end: number, aligned: boolean): Promise<{ lines: string[]; consumed: number }> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    const data = buf.subarray(0, bytesRead);
    const lastNl = data.lastIndexOf(0x0a);
    if (lastNl < 0) return { lines: [], consumed: 0 };
    const from = aligned || start === 0 ? 0 : data.indexOf(0x0a) + 1;
    return { lines: from > lastNl ? [] : data.subarray(from, lastNl).toString('utf8').split('\n'), consumed: lastNl + 1 };
  } finally {
    await fh.close();
  }
}

interface FileState {
  file?: string;
  lookedAt: number;
  /** Bytes already read (up to the end of the last whole line). */
  size: number;
  prompt?: string;
  substantive: boolean;
}

/** Follows the session logs of the agents given to poll() and remembers each one's newest prompt. */
export class AgentNotes {
  private bySession = new Map<string, FileState>();
  private byPane = new Map<string, string>();
  private busy = false;

  constructor(private home: string) {}

  get(paneId: string): AgentNote | undefined {
    const prompt = this.bySession.get(this.byPane.get(paneId) ?? '')?.prompt;
    return prompt ? { prompt } : undefined;
  }

  /** Returns true when a prompt changed (or a pane's note came or went). */
  async poll(targets: NoteTarget[], now = Date.now()): Promise<boolean> {
    if (this.busy) return false;
    this.busy = true;
    try {
      const before = new Map([...this.byPane].map(([pane, key]) => [pane, this.bySession.get(key)?.prompt]));
      const next = new Map<string, string>();
      for (const t of targets) {
        const kind = kindOf(t.kind);
        const id = SESSION_ID.exec(t.session ?? '')?.[0].toLowerCase();
        if (!kind || !id) continue;
        const key = `${kind}:${id}`;
        next.set(t.paneId, key);
        const st = this.bySession.get(key) ?? { lookedAt: 0, size: 0, substantive: false };
        this.bySession.set(key, st);
        await this.read(st, kind, id, t.cwd, now).catch(() => undefined);
      }
      this.byPane = next;
      const used = new Set(next.values());
      for (const key of [...this.bySession.keys()]) if (!used.has(key)) this.bySession.delete(key);
      const after = new Map([...next].map(([pane, key]) => [pane, this.bySession.get(key)?.prompt]));
      return before.size !== after.size || [...after].some(([pane, p]) => before.get(pane) !== p || !before.has(pane));
    } finally {
      this.busy = false;
    }
  }

  private async read(st: FileState, kind: Kind, id: string, cwd: string | undefined, now: number) {
    if (!st.file) {
      if (now - st.lookedAt < LOCATE_EVERY_MS && st.lookedAt) return;
      st.lookedAt = now;
      st.file = await locate(this.home, kind, id, cwd);
      if (!st.file) return;
    }
    const stat = await fs.promises.stat(st.file).catch(() => undefined);
    if (!stat) {
      // Moved or deleted: look for it again later, and keep what we knew meanwhile.
      st.file = undefined;
      st.size = 0;
      return;
    }
    if (stat.size === st.size) return;
    if (stat.size < st.size) st.size = 0; // rewritten: start over
    if (st.size === 0) {
      // First look: from the end, further back each time, until a prompt turns up.
      for (const step of TAIL_STEPS) {
        const start = Math.max(0, stat.size - step);
        const { lines, consumed } = await readLines(st.file, start, stat.size, false);
        const hit = latestPrompt(lines, kind);
        if (consumed) st.size = start + consumed;
        if (hit) {
          st.prompt = hit.prompt;
          st.substantive = hit.substantive;
        }
        if (hit?.substantive || start === 0) break;
      }
      return;
    }
    const start = Math.max(st.size, stat.size - MAX_APPEND);
    const { lines, consumed } = await readLines(st.file, start, stat.size, start === st.size);
    if (!consumed) return; // a line still being written
    st.size = start + consumed;
    const hit = latestPrompt(lines, kind);
    // "yes" after a real prompt: the real one still describes the work.
    if (hit && (hit.substantive || !st.substantive)) {
      st.prompt = hit.prompt;
      st.substantive = hit.substantive;
    }
  }
}
