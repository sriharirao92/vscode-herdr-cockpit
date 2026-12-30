// A task from start to finish.
//  New task: what to do -> a branch name -> an agent. Herdr makes a worktree space on that branch, the agent
//  starts in it and gets the task as its first prompt.
//  Finish task: push the space's branch, then (if you want) open the pull request page and delete the worktree.
// The push goes through VS Code's built-in git extension, like Review: it runs git, we don't.
import * as vscode from 'vscode';
import { branchSlug, pullRequestUrl } from './agentTalk';
import { AGENT_KINDS, agentTitle } from './herdrActions';
import { branchProblem, closeInHerdr, pickAgent, startAgent, type ManageDeps } from './manage';
import type { Space } from './model';
import { repositoryAt, type Repository } from './review';

export interface TaskDeps extends ManageDeps {
  setting<T>(key: string, fallback: T): T;
  /** Remembers the agent the last task went to. */
  state: vscode.Memento;
  review(space: Space): Thenable<unknown>;
  /** A line for the extension's log. */
  log(line: string): void;
}

const LAST_TASK_AGENT = 'herdr.lastTaskAgent';
const err = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The agent for a task: the one used last time first, then the favourites, then the rest. */
async function pickTaskAgent(deps: TaskDeps, title: string): Promise<string | undefined> {
  type Item = vscode.QuickPickItem & { kind_?: string; more?: boolean };
  const last = deps.state.get<string>(LAST_TASK_AGENT);
  const favorites = deps.agents().filter((k) => k in AGENT_KINDS);
  const order = [...new Set([...(last && last in AGENT_KINDS ? [last] : []), ...favorites])];
  const items: Item[] = [
    ...order.map((k): Item => ({ label: agentTitle(k), description: k === last ? `${k} · used last time` : k, iconPath: deps.agentIcon(k) ?? new vscode.ThemeIcon('hubot'), kind_: k })),
    { label: 'More agents…', iconPath: new vscode.ThemeIcon('ellipsis'), more: true },
  ];
  const pick = await vscode.window.showQuickPick(items, { title, placeHolder: 'Which agent should do it?' });
  if (!pick) return;
  return pick.more ? pickAgent(deps, title, order) : pick.kind_;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** How long a newly started agent gets to reach its prompt before the task is held back. */
const SETTLE_MS = 20_000;

/**
 * Whether the agent is idle at its prompt, waiting up to `ms` for it to get there. Blocked means it's asking
 * something of its own, so there's no use waiting.
 */
async function atPrompt(deps: TaskDeps, paneId: string, ms: number): Promise<{ ready: boolean; gone?: boolean; status?: string }> {
  const until = Date.now() + ms;
  for (;;) {
    const pane = (await deps.findPane(paneId))?.pane;
    if (!pane) return { ready: false, gone: true };
    if (pane.isAgent && pane.status === 'idle') return { ready: true };
    if (pane.status === 'blocked' || Date.now() >= until) return { ready: false, status: pane.isAgent ? pane.status : 'no agent yet' };
    await sleep(400);
  }
}

/**
 * The task goes to the agent only when it's idle at its prompt. A new agent can open on a question of its
 * own (trusting the new folder, signing in), and text typed there could answer it: then the task waits here.
 */
async function sendTask(deps: TaskDeps, paneId: string, kind: string, task: string): Promise<void> {
  const name = agentTitle(kind);
  // Herdr reports an agent that just started as unknown or working for a moment: give it time to reach its prompt.
  let at = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Waiting for ${name} to be ready for the task…` }, () =>
    atPrompt(deps, paneId, SETTLE_MS),
  );
  for (;;) {
    if (at.gone) return;
    if (at.ready) {
      try {
        await deps.actions.promptAgent(paneId, task);
        deps.log(`new task: sent to ${paneId}`);
        return;
      } catch (e) {
        deps.log(`new task: agent.prompt ${paneId}: ${err(e)}`);
      }
    } else deps.log(`new task: ${paneId} isn't at its prompt (${at.status}); the task waits`);
    const pick = await vscode.window.showWarningMessage(
      `Herdr: ${name} isn't ready for the task yet. It may be asking something first: answer it in its tab, then send the task.`,
      'Send Task Now',
      'Copy Task',
    );
    if (pick === 'Copy Task') return void vscode.env.clipboard.writeText(task);
    if (pick !== 'Send Task Now') return;
    at = await atPrompt(deps, paneId, 3000);
  }
}

/** New task: a worktree space on a new branch of `from`'s repository, an agent in it, and its first prompt. */
export async function newTask(deps: TaskDeps, from?: Space) {
  if (!(await deps.ensureConnected())) return;
  const title = 'New task';
  const repos = deps.spaces().filter((s) => s.cwd && deps.branchOf(s.cwd));
  if (!repos.length) {
    vscode.window.showInformationMessage('Herdr: a new task branches off a space that is a git repository, and none is open (git is only read in trusted windows).');
    return;
  }
  let base = from && repos.includes(from) ? from : repos.length === 1 ? repos[0] : undefined;
  if (!base) {
    const pick = await vscode.window.showQuickPick(
      repos.map((s) => ({ label: s.label, description: `branch off ${deps.branchOf(s.cwd)}`, iconPath: new vscode.ThemeIcon('repo-forked'), s })),
      { title, placeHolder: 'Which repository is the task in?' },
    );
    if (!pick) return;
    base = pick.s;
  }
  const task = await vscode.window.showInputBox({
    title: `${title} in ${base.label}`,
    prompt: 'What should the agent do? It gets this as its first prompt, in a new worktree on its own branch.',
    placeHolder: 'e.g. Add retries to the uploader',
    validateInput: (v) => (v.trim() ? undefined : 'Describe the task'),
  });
  if (!task?.trim()) return;
  const branch = await vscode.window.showInputBox({
    title,
    prompt: `Branch name (created from ${deps.branchOf(base.cwd)})`,
    value: `${deps.setting<string>('taskBranchPrefix', '')}${branchSlug(task)}`,
    validateInput: branchProblem,
  });
  if (!branch?.trim()) return;
  const label = branch.trim();
  const kind = await pickTaskAgent(deps, `${title}: ${label}`);
  if (!kind) return;
  void deps.state.update(LAST_TASK_AGENT, kind);
  await createTask(deps, base, label, kind, task.trim());
}

/** The doing part of a new task: the worktree space, the agent in it, the first prompt. Answers the agent's pane. */
export async function createTask(deps: TaskDeps, base: Space, branch: string, kind: string, task: string): Promise<string | undefined> {
  try {
    const { pane } = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Creating worktree "${branch}"…` }, () =>
      deps.actions.createWorktreeSpace({ workspace_id: base.id, branch, label: branch }),
    );
    const hit = await deps.findPane(pane.pane_id);
    if (!hit) {
      deps.log(`task ${branch}: Herdr made pane ${pane.pane_id}, but it isn't in the snapshot yet`);
      vscode.window.showWarningMessage(`Herdr created the space "${branch}" but it hasn't appeared yet. Refresh, then start the agent from its row.`);
      return;
    }
    await deps.actions.renameTab(hit.pane.tabId, agentTitle(kind)).catch(() => undefined);
    await deps.attach(hit.space, hit.pane, kind);
    if (await startAgent(deps, hit.pane.id, kind, branch)) await sendTask(deps, hit.pane.id, kind, task);
    return hit.pane.id;
  } catch (e) {
    deps.log(`task ${branch}: couldn't set it up: ${err(e)}`);
    vscode.window.showErrorMessage(`Herdr: couldn't set up the task: ${err(e)}`);
  }
}

/** What finishing would push, read from the repository's state. */
export interface PushPlan {
  branch: string;
  remote?: { name: string; url?: string };
  /** The branch has commits its remote doesn't (or isn't there at all). */
  needed: boolean;
  /** First push of the branch: it also starts tracking the remote branch. */
  setUpstream: boolean;
  /** "3 commits" / "the new branch". */
  what: string;
  /** Uncommitted changes, which a push leaves behind. */
  dirty: number;
}

/** A string says why there's nothing to push. */
export function pushPlan(repo: Repository): PushPlan | string {
  const head = repo.state.HEAD;
  if (!head?.name) return "isn't on a branch (detached HEAD), so there's nothing to push";
  const remotes = repo.state.remotes ?? [];
  const remote = remotes.find((r) => r.name === head.upstream?.remote) ?? remotes.find((r) => r.name === 'origin') ?? remotes[0];
  const ahead = head.ahead ?? 0;
  return {
    branch: head.name,
    remote: remote && { name: remote.name, url: remote.pushUrl ?? remote.fetchUrl },
    needed: !!remote && (!head.upstream || ahead > 0),
    setUpstream: !head.upstream,
    what: head.upstream ? `${ahead} commit${ahead === 1 ? '' : 's'}` : 'the new branch',
    dirty: repo.state.indexChanges.length + repo.state.workingTreeChanges.length + (repo.state.untrackedChanges?.length ?? 0),
  };
}

/** Push the branch as planned. Throws what git says when it doesn't go through. */
export async function pushBranch(repo: Repository, plan: PushPlan): Promise<void> {
  if (!plan.remote || !repo.push) throw new Error('no remote to push to');
  await repo.push(plan.remote.name, plan.branch, plan.setUpstream);
}

/** Finish a task: push the space's branch; then the pull request page and deleting the worktree are a click away. */
export async function finishTask(deps: TaskDeps, space: Space) {
  if (!space.cwd) return void vscode.window.showWarningMessage(`Herdr: no folder known for ${space.label}.`);
  const at = await repositoryAt(space.cwd);
  if (typeof at === 'string') return void vscode.window.showInformationMessage(`Herdr: ${at}`);
  const { repo } = at;
  const plan = pushPlan(repo);
  if (typeof plan === 'string') return void vscode.window.showInformationMessage(`Herdr: ${space.label} ${plan}.`);
  const { dirty, branch, remote } = plan;
  if (dirty) {
    const pick = await vscode.window.showWarningMessage(
      `${space.label} has ${dirty} uncommitted change${dirty === 1 ? '' : 's'}.`,
      { modal: true, detail: "Finishing pushes what's committed. Uncommitted work stays in the folder, and is lost if you delete the worktree." },
      'Review Changes',
      "Push What's Committed",
    );
    if (!pick) return;
    if (pick === 'Review Changes') return void deps.review(space);
  }
  let pushed = `${branch} has no remote to push to.`;
  if (remote) {
    if (plan.needed) {
      const ok = await vscode.window.showInformationMessage(`Push ${branch} to ${remote.name}?`, { modal: true, detail: `This sends ${plan.what} to ${remote.url ?? remote.name}.` }, 'Push');
      if (!ok) return;
      try {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Pushing ${branch} to ${remote.name}…` }, () => pushBranch(repo, plan));
        deps.log(`finish task: pushed ${branch} to ${remote.name}`);
      } catch (e) {
        return void vscode.window.showErrorMessage(`Herdr: the push didn't go through: ${err(e)}`);
      }
      pushed = `${branch} is pushed to ${remote.name}.`;
    } else {
      pushed = `${branch} is already on ${remote.name}: nothing to push.`;
    }
  }
  const url = remote && pullRequestUrl(remote.url, branch);
  const worktree = !!space.worktree?.is_linked_worktree;
  const OPEN = 'Open Pull Request Page';
  const CLOSE = worktree ? 'Delete Worktree…' : 'Close Space…';
  const next = await vscode.window.showInformationMessage(`Herdr: ${pushed}`, ...(url ? [OPEN] : []), CLOSE);
  if (next === OPEN && url) {
    await vscode.env.openExternal(vscode.Uri.parse(url));
    // The worktree is still there to come back to; closing it stays one click away.
    if ((await vscode.window.showInformationMessage(`Herdr: done with ${space.label}?`, CLOSE)) === CLOSE) await closeInHerdr(deps, { space });
  } else if (next === CLOSE) {
    await closeInHerdr(deps, { space });
  }
}
