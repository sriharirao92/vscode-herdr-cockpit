// Talking to agents from the editor: send a file or selection with a message, reply from an agent's row in
// the sidebar, answer a blocked agent's numbered question, and "ask an agent to fix" on a diagnostic.
// The words themselves are built in agentTalk.ts; this is the picking, asking and reporting around them.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { answerChoice, composePrompt, diagnosticAsk, fileRef, type PromptContext } from './agentTalk';
import type { HerdrActions } from './herdrActions';
import type { Pane, Space } from './model';

export interface TalkDeps {
  actions: HerdrActions;
  spaces(): Space[];
  paneOf(paneId?: string): { space: Space; pane: Pane } | undefined;
  /** A pane as sentences name it: "3 Claude". */
  labelOf(pane: Pane): string;
  /** What the agent was last asked, to tell two agents of a kind apart. */
  noteOf(paneId: string): string | undefined;
  agentIcon(kind?: string): vscode.QuickPickItem['iconPath'];
  /** Opens the pane's terminal tab, like clicking its row. */
  attach(space: Space, pane: Pane): Promise<void>;
  /** Re-reads Herdr's snapshot. */
  refresh(): Promise<unknown>;
  ensureConnected(): Promise<boolean>;
  setting<T>(key: string, fallback: T): T;
  /** Remembers the agent last sent to. */
  state: vscode.Memento;
  log(msg: string): void;
}

export interface AgentHit {
  space: Space;
  pane: Pane;
}

const LAST_AGENT = 'herdr.lastAgent';
/** Selected text sent along when there's no file an agent could open (an untitled editor). */
const LOOSE_MAX_CHARS = 6000;
const err = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const inside = (dir: string, file: string) => {
  const rel = path.relative(dir, file);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
};
/** A path with its symlinks resolved, so an editor's file and an agent's folder compare (macOS: /var is /private/var). */
export const real = (p: string) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
};
const folderOf = (h: AgentHit) => {
  const dir = h.pane.cwd ?? h.space.cwd;
  return dir && real(dir);
};

/** Agents, the ones working in `file`'s folder first (deepest folder first), then the one last sent to. */
function candidates(deps: TalkDeps, file?: string): (AgentHit & { near: number })[] {
  const last = deps.state.get<string>(LAST_AGENT);
  return deps
    .spaces()
    .flatMap((space) => space.agents.map((pane) => ({ space, pane })))
    .map((h) => {
      const dir = folderOf(h);
      return { ...h, near: file && dir && inside(dir, real(file)) ? dir.length : -1 };
    })
    .sort((a, b) => b.near - a.near || Number(b.pane.id === last) - Number(a.pane.id === last));
}

/**
 * Which agent? The only one working in the file's folder is taken without asking; otherwise a list, each with
 * its number, space, state and what it was last asked.
 */
export async function pickAgent(deps: TalkDeps, title: string, file?: string): Promise<AgentHit | undefined> {
  if (!(await deps.ensureConnected())) return;
  const list = candidates(deps, file);
  if (!list.length) {
    vscode.window.showInformationMessage('Herdr: no agent is running. Start one with "New tab" in the sidebar.');
    return;
  }
  const near = list.filter((c) => c.near >= 0);
  if (near.length === 1) return near[0];
  if (list.length === 1 && !file) return list[0];
  type Item = vscode.QuickPickItem & { hit?: AgentHit };
  const item = (c: AgentHit): Item => ({
    label: deps.labelOf(c.pane),
    description: [c.space.label, c.pane.status].filter(Boolean).join(' · '),
    detail: deps.noteOf(c.pane.id),
    iconPath: deps.agentIcon(c.pane.agentKind) ?? new vscode.ThemeIcon('hubot'),
    hit: c,
  });
  const far = list.filter((c) => c.near < 0);
  const items: Item[] =
    near.length && far.length
      ? [{ label: "In this file's space", kind: vscode.QuickPickItemKind.Separator }, ...near.map(item), { label: 'Other spaces', kind: vscode.QuickPickItemKind.Separator }, ...far.map(item)]
      : list.map(item);
  const pick = await vscode.window.showQuickPick(items, { title, placeHolder: 'Which agent?', matchOnDescription: true, matchOnDetail: true });
  return pick?.hit;
}

/** Types the message into the agent and submits it. False (with a message) when it couldn't be sent. */
export async function deliver(deps: TalkDeps, hit: AgentHit, text: string): Promise<boolean> {
  const name = deps.labelOf(hit.pane);
  const offerTab = async (why: string) => {
    if (await vscode.window.showWarningMessage(`Herdr: ${why}`, 'Open Its Tab')) await deps.attach(hit.space, hit.pane);
    return false;
  };
  // A blocked agent's screen is a question waiting for a key: typed text there could pick an answer.
  if (deps.paneOf(hit.pane.id)?.pane.status === 'blocked') return offerTab(`${name} is waiting for an answer. Answer it first; nothing was sent.`);
  try {
    await deps.actions.promptAgent(hit.pane.id, text);
  } catch (e: any) {
    deps.log(`agent.prompt ${hit.pane.id}: ${err(e)}`);
    return offerTab(
      e?.code === 'agent_blocked'
        ? `${name} is waiting for an answer. Answer it first; nothing was sent.`
        : e?.code === 'agent_not_ready'
          ? `${name} isn't taking input right now (it's starting, or has exited). Nothing was sent.`
          : e?.code === 'agent_not_found'
            ? `${name} is no longer an agent in Herdr. Nothing was sent.`
            : `couldn't send to ${name}: ${err(e)}`,
    );
  }
  void deps.state.update(LAST_AGENT, hit.pane.id);
  vscode.window.setStatusBarMessage(`$(check) Sent to ${name}`, 4000);
  deps.log(`sent a message (${text.length} characters) to ${hit.pane.id}`);
  return true;
}

/** The file and lines the editor is on. `loose`: selected text with no file behind it (an untitled editor). */
function editorContext(ed: vscode.TextEditor): { ctx?: PromptContext; loose?: string } {
  const doc = ed.document;
  const sel = ed.selection;
  const text = sel.isEmpty ? undefined : doc.getText(sel);
  if (doc.uri.scheme !== 'file') return { loose: text };
  if (sel.isEmpty) return { ctx: { file: doc.uri.fsPath } };
  return { ctx: rangeContext(doc, sel) };
}

function rangeContext(doc: vscode.TextDocument, range: vscode.Range): PromptContext {
  // A selection that ends at the start of a line doesn't include that line.
  const end = range.end.character === 0 && range.end.line > range.start.line ? range.end.line - 1 : range.end.line;
  return { file: doc.uri.fsPath, startLine: range.start.line + 1, endLine: end + 1, text: doc.isDirty ? doc.getText(range) : undefined };
}

/** What "Send to Agent" was started on: a file in the Explorer, a diagnostic's quick fix, or nothing (the editor). */
export type SendArg = vscode.Uri | { uri: vscode.Uri; range: vscode.Range; ask?: string } | { paneId?: string; text?: string } | undefined;

/**
 * Send the current file or selection to an agent with a message. With an empty message, only the reference
 * ("src/upload.ts:10-24") is put in the agent's input box and its tab comes to the front, to finish there.
 */
export async function sendToAgent(deps: TalkDeps, arg?: SendArg) {
  let ctx: PromptContext | undefined;
  let loose: string | undefined;
  let ask = '';
  if (arg instanceof vscode.Uri) {
    if (arg.scheme === 'file') ctx = { file: arg.fsPath };
  } else if (arg && 'uri' in arg) {
    const doc = await vscode.workspace.openTextDocument(arg.uri);
    ctx = rangeContext(doc, arg.range);
    ask = arg.ask ?? '';
  } else if (vscode.window.activeTextEditor) {
    ({ ctx, loose } = editorContext(vscode.window.activeTextEditor));
  }
  if (ctx) ctx.file = real(ctx.file);
  const hit = await pickAgent(deps, ctx ? `Send ${path.basename(ctx.file)} to an agent` : 'Message an agent', ctx?.file);
  if (!hit) return;
  const name = deps.labelOf(hit.pane);
  const cwd = folderOf(hit);
  const ref = ctx && fileRef(ctx, cwd);
  const say = await vscode.window.showInputBox({
    title: `Send to ${name}`,
    value: ask,
    placeHolder: ref ? `What should it do with ${ref}?` : 'What should it do?',
    prompt: ref
      ? `About ${ref}${ctx?.text ? ' (not saved yet: the lines go along)' : ''}. Enter sends it. Leave it empty to only put the reference in its input box.`
      : loose
        ? 'The selected text goes along. Enter sends it.'
        : 'Enter sends it.',
  });
  if (say === undefined) return;
  if (!say.trim() && !loose) {
    if (!ref) return;
    // Nothing to say yet: leave the reference in its input box and go there.
    try {
      await deps.actions.typeText(hit.pane.id, `${ref} `);
      await deps.attach(hit.space, hit.pane);
    } catch (e) {
      vscode.window.showWarningMessage(`Herdr: couldn't reach ${name}: ${err(e)}`);
    }
    return;
  }
  const text = loose ? [say.trim(), loose.slice(0, LOOSE_MAX_CHARS).trimEnd()].filter(Boolean).join('\n\n') : composePrompt(say, ctx, cwd);
  await deliver(deps, hit, text);
}

/** A message for one agent: typed in its row's reply box (sent as is), or asked for here. */
export async function messageAgent(deps: TalkDeps, arg?: { paneId?: string; text?: string }) {
  const hit = deps.paneOf(arg?.paneId) ?? (await pickAgent(deps, 'Message an agent'));
  if (!hit?.pane.isAgent) return;
  const text = arg?.text ?? (await vscode.window.showInputBox({ title: `Message ${deps.labelOf(hit.pane)}`, placeHolder: 'What should it do?', prompt: 'Enter sends it.' }));
  if (!text?.trim()) return;
  return deliver(deps, hit, text.trim());
}

/**
 * Press one of a blocked agent's numbered answers, clicked in the sidebar. The agent must still be blocked and
 * its screen must still end in the list the button was drawn from; otherwise nothing is pressed.
 */
export async function answerAgent(deps: TalkDeps, arg?: { paneId?: string; key?: string; expect?: string }) {
  const hit = deps.paneOf(arg?.paneId);
  if (!hit || !arg?.key || !arg.expect || !deps.setting('answerFromSidebar', true)) return;
  const name = deps.labelOf(hit.pane);
  const open = async (msg: string) => {
    if (await vscode.window.showWarningMessage(`Herdr: ${msg}`, 'Open Its Tab')) await deps.attach(hit.space, hit.pane);
  };
  try {
    const result = await answerChoice(
      {
        status: async () => (await deps.refresh(), deps.paneOf(hit.pane.id)?.pane.status),
        readScreen: () => deps.actions.readScreen(hit.pane.id),
        sendKeys: (keys) => deps.actions.sendKeys(hit.pane.id, keys),
      },
      arg.key,
      arg.expect,
    );
    deps.log(`answer ${arg.key} to ${hit.pane.id}: ${result}`);
    if (result === 'sent') return void vscode.window.setStatusBarMessage(`$(check) Answered ${name}: ${arg.key}`, 4000);
    if (result === 'not-blocked') return void vscode.window.setStatusBarMessage(`${name} is no longer waiting for an answer`, 4000);
    await open(`${name}'s question changed since the sidebar showed it. Nothing was pressed.`);
  } catch (e) {
    deps.log(`answer ${hit.pane.id}: ${err(e)}`);
    await open(`couldn't answer ${name}: ${err(e)}`);
  }
}

const SEVERITY = ['error', 'warning', 'info', 'hint'] as const;

/** "Ask an agent to fix: …" in the quick fixes of a diagnostic, while agents are running. */
export function quickFixProvider(deps: TalkDeps): vscode.CodeActionProvider {
  return {
    provideCodeActions(doc, _range, context) {
      if (!deps.setting('quickFixSendToAgent', true) || !context.diagnostics.length) return;
      if (!deps.spaces().some((s) => s.agents.length)) return;
      return context.diagnostics.slice(0, 3).map((d) => {
        const code = typeof d.code === 'object' ? d.code.value : d.code;
        const ask = diagnosticAsk({ message: d.message, severity: SEVERITY[d.severity] ?? 'info', source: d.source, code });
        const short = d.message.replace(/\s+/g, ' ').trim();
        const action = new vscode.CodeAction(`Ask an agent to fix: ${short.length > 60 ? `${short.slice(0, 59)}…` : short}`, vscode.CodeActionKind.QuickFix);
        action.diagnostics = [d];
        action.command = { command: 'herdr.sendToAgent', title: 'Send to Agent', arguments: [{ uri: doc.uri, range: d.range, ask }] };
        return action;
      });
    },
  };
}
