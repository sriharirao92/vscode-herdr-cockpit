// "Review changes" for a space or an agent. Agents sometimes commit their work and sometimes leave it in the
// working tree, so there are two things to look at, and both are offered when they differ:
//  - uncommitted: HEAD <-> working tree (staged, modified, new files);
//  - the branch: everything since it left its base branch (merge-base <-> working tree), committed or not.
// "Open all" shows a scope in one multi-file diff editor instead of a tab per file.
// Uses VS Code's built-in git extension (its API runs git; we don't).
import * as vscode from 'vscode';
import * as path from 'path';

// Subset of the vscode.git API (extensions/git/src/api/git.d.ts) we rely on.
const enum Status {
  INDEX_ADDED = 1,
  INDEX_DELETED = 2,
  DELETED = 6,
  UNTRACKED = 7,
  INTENT_TO_ADD = 9,
}
interface Change {
  uri: vscode.Uri;
  originalUri?: vscode.Uri;
  renameUri?: vscode.Uri;
  status: number;
}
interface Ref {
  name?: string;
  commit?: string;
  remote?: string;
  /** Branches only: where it pushes to, and how far it is from there. */
  upstream?: { remote: string; name: string };
  ahead?: number;
  behind?: number;
}
export interface Repository {
  rootUri: vscode.Uri;
  state: { HEAD?: Ref; indexChanges: Change[]; workingTreeChanges: Change[]; untrackedChanges?: Change[]; remotes?: { name: string; fetchUrl?: string; pushUrl?: string }[] };
  status(): Promise<void>;
  push?(remoteName?: string, branchName?: string, setUpstream?: boolean): Promise<void>;
  diffWith?(ref: string): Promise<Change[]>;
  getMergeBase?(ref1: string, ref2: string): Promise<string | undefined>;
  getBranchBase?(name: string): Promise<Ref | undefined>;
  log?(options?: { range?: string; maxEntries?: number }): Promise<unknown[]>;
}
interface GitAPI {
  getRepository(uri: vscode.Uri): Repository | null;
  openRepository?(uri: vscode.Uri): Promise<Repository | null>;
  toGitUri(uri: vscode.Uri, ref: string): vscode.Uri;
}

async function gitApi(): Promise<GitAPI | undefined> {
  const ext = vscode.extensions.getExtension<any>('vscode.git');
  if (!ext) return;
  const exports = ext.isActive ? ext.exports : await ext.activate();
  return exports?.getAPI?.(1);
}

const LETTER: Record<number, string> = { 0: 'M', 1: 'A', 2: 'D', 3: 'R', 4: 'C', 5: 'M', 6: 'D', 7: 'U', 9: 'A' };
const ADDED = new Set<number>([Status.INDEX_ADDED, Status.UNTRACKED, Status.INTENT_TO_ADD]);
const DELETED = new Set<number>([Status.INDEX_DELETED, Status.DELETED]);

/** One changed file of a scope: what to put on each side of its diff. */
export interface ReviewFile {
  /** Where the file is now (or was, when deleted). */
  uri: vscode.Uri;
  /** Path inside the repository. */
  rel: string;
  /** M, A, D, R, U (untracked), … */
  letter: string;
  /** The base version; unset for a file that didn't exist there. */
  left?: vscode.Uri;
  /** The working-tree file; unset when it's deleted. */
  right?: vscode.Uri;
}

export interface ReviewScope {
  id: 'uncommitted' | 'branch';
  /** The ref the scope compares the working tree with: HEAD, or the commit the branch left its base at. */
  base: string;
  /** What the base is, in words: "HEAD", "origin/main". */
  baseName: string;
  files: ReviewFile[];
  /** Commits on the branch since the base (branch scope), when known. */
  commits?: number;
}

export interface ReviewPlan {
  root: string;
  branch?: string;
  scopes: ReviewScope[];
}

function fileOf(git: GitAPI, root: string, c: Change, ref: string): ReviewFile {
  const now = c.renameUri ?? c.uri;
  const was = c.originalUri ?? c.uri;
  return {
    uri: now,
    rel: path.relative(root, now.fsPath),
    letter: LETTER[c.status] ?? '•',
    left: ADDED.has(c.status) ? undefined : git.toGitUri(was, ref),
    right: DELETED.has(c.status) ? undefined : now,
  };
}

/** Each file once, in path order. */
function unique(files: ReviewFile[]): ReviewFile[] {
  const seen = new Set<string>();
  return files.filter((f) => !seen.has(f.uri.fsPath) && seen.add(f.uri.fsPath)).sort((a, b) => a.rel.localeCompare(b.rel));
}

/**
 * Where the current branch left its base: the base branch git knows for it, else the remote's default branch,
 * else main / master. Undefined when HEAD is on (or behind) every candidate: there's no branch work to show.
 */
async function branchBase(repo: Repository): Promise<{ commit: string; name: string } | undefined> {
  const head = repo.state.HEAD;
  if (!head?.commit || !repo.getMergeBase) return;
  const names: string[] = [];
  const known = head.name ? await Promise.resolve(repo.getBranchBase?.(head.name)).catch(() => undefined) : undefined;
  if (known?.name) names.push(known.remote && !known.name.startsWith(`${known.remote}/`) ? `${known.remote}/${known.name}` : known.name);
  names.push('origin/HEAD', 'origin/main', 'origin/master', 'main', 'master');
  for (const name of [...new Set(names)]) {
    if (name === head.name) continue;
    const commit = await repo.getMergeBase(name, 'HEAD').catch(() => undefined);
    if (!commit) continue; // no such ref here
    // The nearest base wins; when HEAD hasn't moved past it there is nothing on the branch.
    return commit === head.commit ? undefined : { commit, name: name === 'origin/HEAD' ? 'the default branch' : name };
  }
}

/** The repository `cwd` is in, with its status read; a string says why there is none. */
export async function repositoryAt(cwd: string): Promise<{ git: GitAPI; repo: Repository } | string> {
  const git = await gitApi();
  if (!git) return 'the built-in Git extension is disabled.';
  const uri = vscode.Uri.file(cwd);
  const repo = git.getRepository(uri) ?? (await git.openRepository?.(uri)) ?? null;
  if (!repo) return `${cwd} is not inside a git repository.`;
  await repo.status();
  return { git, repo };
}

/** What there is to review in the repository at `cwd`; a string says why there's nothing to look at. */
export async function reviewPlan(cwd: string): Promise<ReviewPlan | string> {
  const at = await repositoryAt(cwd);
  if (typeof at === 'string') return at;
  const { git, repo } = at;
  const root = repo.rootUri.fsPath;
  const local = [...repo.state.indexChanges, ...repo.state.workingTreeChanges, ...(repo.state.untrackedChanges ?? [])];
  const scopes: ReviewScope[] = [];
  const uncommitted = unique(local.map((c) => fileOf(git, root, c, 'HEAD')));
  if (uncommitted.length) scopes.push({ id: 'uncommitted', base: 'HEAD', baseName: 'HEAD', files: uncommitted });

  const base = await branchBase(repo).catch(() => undefined);
  if (base && repo.diffWith) {
    // Tracked files against the base (committed or not), plus files git doesn't track yet.
    const tracked = await repo.diffWith(base.commit).catch(() => [] as Change[]);
    const fresh = local.filter((c) => c.status === Status.UNTRACKED);
    const files = unique([...tracked, ...fresh].map((c) => fileOf(git, root, c, base.commit)));
    const commits = await Promise.resolve(repo.log?.({ range: `${base.commit}..HEAD`, maxEntries: 200 })).then((l) => l?.length, () => undefined);
    if (files.length) scopes.push({ id: 'branch', base: base.commit, baseName: base.name, files, commits });
  }
  return { root, branch: repo.state.HEAD?.name, scopes };
}

async function openFile(f: ReviewFile, title: string, preview: boolean) {
  if (f.left && f.right) await vscode.commands.executeCommand('vscode.diff', f.left, f.right, title, { preview });
  else await vscode.commands.executeCommand('vscode.open', f.right ?? f.left, { preview });
}

/** A whole scope in one multi-file diff editor (a tab per file on editors without one). */
export async function openAll(scope: ReviewScope, title: string): Promise<'multi' | 'tabs'> {
  try {
    await vscode.commands.executeCommand('vscode.changes', title, scope.files.map((f) => [f.uri, f.left, f.right]));
    return 'multi';
  } catch {
    for (const f of scope.files.slice(0, 20)) await openFile(f, `${path.basename(f.rel)} (${scope.baseName} ↔ now)`, false);
    return 'tabs';
  }
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The scope's heading in the picker and the multi-file diff's title. */
export function scopeTitle(scope: ReviewScope, plan: ReviewPlan, label: string): string {
  const repo = path.basename(plan.root);
  return scope.id === 'uncommitted'
    ? `Uncommitted changes by ${label} — ${repo}`
    : `${plan.branch ?? 'This branch'} since ${scope.baseName} (${label}) — ${repo}`;
}

/**
 * Review the changes in a space's (or agent's) folder. `onShown` is told what was opened, so comments left on
 * it can go back to the agent (reviewNotes.ts).
 */
export async function reviewChanges(cwd: string | undefined, label: string, onShown?: (plan: ReviewPlan) => void) {
  if (!cwd) return void vscode.window.showWarningMessage(`Herdr: no working directory known for ${label}.`);
  const plan = await reviewPlan(cwd);
  if (typeof plan === 'string') return void vscode.window.showInformationMessage(`Herdr: ${plan}`);
  const repo = path.basename(plan.root);
  if (!plan.scopes.length) return void vscode.window.showInformationMessage(`Herdr: nothing to review in ${repo}: no uncommitted changes, and nothing on ${plan.branch ?? 'this branch'} beyond its base.`);

  type Item = vscode.QuickPickItem & { scope?: ReviewScope; file?: ReviewFile; scm?: boolean };
  const items: Item[] = [];
  for (const scope of plan.scopes) {
    const n = plural(scope.files.length, 'file');
    items.push(
      scope.id === 'uncommitted'
        ? { label: `$(diff-multiple) Uncommitted changes`, description: n, detail: 'Not committed yet: compared with the last commit', scope }
        : {
            label: `$(git-compare) Everything on ${plan.branch ?? 'this branch'}`,
            description: `${n}${scope.commits ? ` · ${plural(scope.commits, 'commit')}` : ''}`,
            detail: `Committed or not: compared with where the branch left ${scope.baseName}`,
            scope,
          },
    );
  }
  items.push({ label: '$(source-control) Open Source Control view', scm: true });
  // The files of the widest scope, each opening against that scope's base.
  const widest = plan.scopes[plan.scopes.length - 1];
  const pending = new Set(plan.scopes.find((s) => s.id === 'uncommitted')?.files.map((f) => f.uri.fsPath));
  items.push({ label: widest.id === 'branch' ? `Files changed since ${widest.baseName}` : 'Files', kind: vscode.QuickPickItemKind.Separator });
  for (const f of widest.files) items.push({ label: f.rel, description: `${f.letter}${widest.id === 'branch' && pending.has(f.uri.fsPath) ? ' · uncommitted' : ''}`, file: f });

  const pick = await vscode.window.showQuickPick(items, { title: `Review ${label} — ${repo}`, matchOnDescription: true, placeHolder: 'Open a set of changes in one diff view, or a single file' });
  if (!pick) return;
  if (pick.scm) return void vscode.commands.executeCommand('workbench.view.scm');
  onShown?.(plan);
  if (pick.scope) return openAll(pick.scope, scopeTitle(pick.scope, plan, label));
  if (pick.file) await openFile(pick.file, `${path.basename(pick.file.rel)} (${widest.baseName} ↔ now)`, true);
}
