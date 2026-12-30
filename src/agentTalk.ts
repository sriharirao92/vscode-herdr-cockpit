// Words for an agent, from the editor: a prompt about a file or selection, the choices a blocked agent is
// offering (so the sidebar can answer it), review comments as one message, and a branch name for a task.
// Herdr facts (0.9.5, tried on a throwaway session with a stand-in agent that prints the bytes it gets):
//  - `agent.prompt {target, text}` types the text and Enter (CR); newlines inside arrive as LF, which Claude Code
//    and Codex take as a new line in the input. It only sends when an agent is the pane's foreground process
//    (`agent_not_found` / `agent_not_ready` otherwise), so it can't type a prompt into a plain shell, and it
//    refuses a blocked agent (`agent_blocked`: "requires interactive input").
//  - `pane.send_text {pane_id, text}` types text as it is, without Enter.
//  - `agent.send_keys {target, keys}` takes key names: digits and letters as themselves, "Enter" (CR), "Escape",
//    "Tab", "Up", "Down"; an unknown name answers `invalid_key`. It does reach a blocked agent.
//  - Both take a pane id as the target, for agents Herdr detected as well as ones it started.
// No vscode imports (tested standalone).

import * as path from 'path';

/** What the prompt is about: a file, optionally some lines of it. Lines are 1-based. */
export interface PromptContext {
  file: string;
  startLine?: number;
  endLine?: number;
  /** The lines themselves, sent along when the agent can't read them from disk (unsaved changes). */
  text?: string;
}

/** Longer selections than this are referred to, not pasted. */
const INLINE_MAX_CHARS = 6000;

/** `src/foo.ts:10-24`, relative to the agent's folder when the file is inside it. */
export function fileRef(ctx: PromptContext, cwd?: string): string {
  const rel = cwd ? path.relative(cwd, ctx.file) : '';
  const file = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : ctx.file;
  if (!ctx.startLine) return file;
  return `${file}:${ctx.startLine}${ctx.endLine && ctx.endLine !== ctx.startLine ? `-${ctx.endLine}` : ''}`;
}

/**
 * The message for an agent: what you typed, about the file or lines you were on.
 * "src/foo.ts:10-24: why is this slow?" on one line, since every agent reads a path with line numbers; the
 * lines themselves follow only when they aren't on disk yet.
 */
export function composePrompt(text: string, ctx?: PromptContext, cwd?: string): string {
  const say = text.trim();
  if (!ctx) return say;
  const ref = fileRef(ctx, cwd);
  const head = say ? `${ref}: ${say}` : ref;
  const body = ctx.text?.trim() && ctx.text.length <= INLINE_MAX_CHARS ? ctx.text.replace(/\s+$/, '') : undefined;
  return body ? `${head}\n\n(Not saved yet. The lines as they are in my editor:)\n${body}` : head;
}

/** A diagnostic as a request: "fix this error: Type 'string' is not assignable… [ts(2322)]". */
export function diagnosticAsk(d: { message: string; severity: 'error' | 'warning' | 'info' | 'hint'; source?: string; code?: string | number }): string {
  const tag = [d.source, d.code !== undefined && d.code !== '' ? `(${d.code})` : ''].filter(Boolean).join('');
  const what = d.severity === 'error' ? 'fix this error' : d.severity === 'warning' ? 'fix this warning' : 'look at this';
  return `${what}: ${d.message.replace(/\s+/g, ' ').trim()}${tag ? ` [${tag}]` : ''}`;
}

/** One answer a blocked agent offers: the key that picks it and what it says. */
export interface Choice {
  key: string;
  label: string;
}

/** `❯ 1. Yes`, `  2. Yes, and don't ask again`, `3) No`: a marker, the number, the text. */
const CHOICE = /^\s*(?:[❯›>▶▸►‣➜→●◉*]\s*)?(\d)[.)]\s+(\S.*?)\s*$/;

/**
 * The numbered choices at the bottom of an agent's screen ("1. Yes / 2. Yes, and don't ask again / 3. No"),
 * as agents ask for permission. Only a clean list counting up from 1 qualifies: anything else is left for you
 * to answer in the tab.
 */
export function choices(lines: string[]): Choice[] {
  const found: Choice[] = [];
  // From the bottom: skip what follows the list (hints, blank lines), then take the run of numbered lines.
  let i = lines.length - 1;
  while (i >= 0 && !CHOICE.test(lines[i])) i--;
  for (; i >= 0; i--) {
    const m = CHOICE.exec(lines[i]);
    if (!m) break;
    found.unshift({ key: m[1], label: m[2].replace(/\s+/g, ' ') });
  }
  const ok = found.length >= 2 && found.length <= 9 && found.every((c, n) => c.key === String(n + 1));
  return ok ? found : [];
}

/** What the sidebar showed when an answer was clicked: compared with the screen as it is now. */
export const choicesKey = (list: Choice[]) => list.map((c) => `${c.key}. ${c.label}`).join('\n');

export type AnswerResult = 'sent' | 'changed' | 'not-blocked';

/**
 * Answer a blocked agent with one of its numbered choices, pressing only that key. A wrong key can approve
 * something, so nothing is pressed unless the agent is still blocked and its screen still ends in exactly the
 * list the answer was picked from.
 */
export async function answerChoice(
  io: { status(): Promise<string | undefined>; readScreen(): Promise<string[]>; sendKeys(keys: string[]): Promise<unknown> },
  key: string,
  expected: string,
): Promise<AnswerResult> {
  if ((await io.status()) !== 'blocked') return 'not-blocked';
  const now = choices(await io.readScreen());
  if (!expected || choicesKey(now) !== expected || !now.some((c) => c.key === key)) return 'changed';
  await io.sendKeys([key]);
  return 'sent';
}

/** A review comment: where it is and what it says. Lines are 1-based. */
export interface ReviewNote {
  file: string;
  startLine: number;
  endLine: number;
  text: string;
}

/** Review comments as one message for the agent, in file and line order. */
export function composeReview(notes: ReviewNote[], cwd?: string, intro = 'Review comments on your changes:'): string {
  const sorted = [...notes].filter((n) => n.text.trim()).sort((a, b) => a.file.localeCompare(b.file) || a.startLine - b.startLine);
  const items = sorted.map((n) => `- ${fileRef({ file: n.file, startLine: n.startLine, endLine: n.endLine }, cwd)}: ${n.text.trim().replace(/\s*\n\s*/g, ' ')}`);
  return items.length ? `${intro}\n${items.join('\n')}` : '';
}

/**
 * The page that opens a pull request for a branch, for GitHub remotes ("git@github.com:owner/repo.git",
 * "https://github.com/owner/repo"). Built only from the owner, repository and branch: anything else in the
 * remote's URL (a user name, a token) is left out. Undefined for other hosts.
 */
export function pullRequestUrl(remoteUrl: string | undefined, branch: string): string | undefined {
  const m = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/(?:[^@/\s]+@)?github\.com\/)([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec((remoteUrl ?? '').trim());
  if (!m || !branch) return;
  return `https://github.com/${m[1]}/${m[2]}/compare/${branch.split('/').map(encodeURIComponent).join('/')}?expand=1`;
}

const SMALL = new Set(['a', 'an', 'the', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'with', 'so', 'that', 'this', 'it', 'is', 'be', 'please', 'can', 'you', 'i', 'we', 'want', 'need', 'should']);

/** A branch name from a task: "Add retries to the uploader, please" -> "add-retries-uploader". */
export function branchSlug(task: string, max = 40): string {
  const words = task
    .toLowerCase()
    .replace(/[^a-z0-9\s/_-]+/g, ' ')
    .split(/[\s/_-]+/)
    .filter(Boolean);
  const kept = words.filter((w) => !SMALL.has(w));
  let slug = '';
  for (const w of kept.length ? kept : words) {
    if (slug && slug.length + 1 + w.length > max) break;
    slug = slug ? `${slug}-${w}` : w.slice(0, max);
  }
  return slug.replace(/^-+|-+$/g, '');
}
