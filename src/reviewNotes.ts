// Review, note, send back: after "Review changes", the changed files take notes (the + beside a line, like a
// pull request review). The notes of a space go to one of its agents as a single message, in file and line
// order, and are then cleared. Nothing is stored: notes live in this window until sent or discarded.
import * as vscode from 'vscode';
import { composeReview, type ReviewNote } from './agentTalk';
import type { ReviewPlan } from './review';
import { deliver, inside, pickAgent, real, type TalkDeps } from './talk';

class Note implements vscode.Comment {
  mode = vscode.CommentMode.Preview;
  author: vscode.CommentAuthorInformation = { name: 'For the agent' };
  contextValue = 'herdrNote';
  constructor(
    public body: string,
    public thread: vscode.CommentThread,
  ) {}
}

const plural = (n: number) => `${n} note${n === 1 ? '' : 's'}`;

export class ReviewNotes implements vscode.Disposable {
  static readonly id = 'herdr.notes';
  private controller = vscode.comments.createCommentController(ReviewNotes.id, 'Herdr Cockpit: notes for an agent');
  private threads = new Set<vscode.CommentThread>();
  /** Changed files of the reviews opened in this window -> their repository. Notes can be left on these. */
  private files = new Map<string, string>();
  private status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);

  constructor(private deps: TalkDeps) {
    this.controller.options = { prompt: 'Note for the agent', placeHolder: 'What should the agent change here?' };
    this.controller.commentingRangeProvider = {
      provideCommentingRanges: (doc) =>
        doc.uri.scheme === 'file' && this.files.has(doc.uri.fsPath) ? [new vscode.Range(0, 0, Math.max(0, doc.lineCount - 1), 0)] : undefined,
    };
    this.status.command = 'herdr.note.send';
  }

  /** A review was opened: its changed files take notes from now on. */
  reviewing(plan: ReviewPlan) {
    for (const scope of plan.scopes) for (const f of scope.files) if (f.right) this.files.set(f.right.fsPath, plan.root);
  }

  get count(): number {
    return [...this.threads].reduce((n, t) => n + t.comments.length, 0);
  }

  /** A note on some lines, without the editor's comment box (used by the integration test). */
  addAt(uri: vscode.Uri, range: vscode.Range, text: string) {
    this.add({ thread: this.controller.createCommentThread(uri, range, []), text });
  }

  /** The comment box's "Add Note". */
  add(reply: vscode.CommentReply) {
    const text = reply.text.trim();
    if (!text) return;
    const t = reply.thread;
    t.comments = [...t.comments, new Note(text, t)];
    t.label = 'Notes for the agent';
    this.threads.add(t);
    this.refresh();
  }

  delete(note: vscode.Comment) {
    for (const t of this.threads) {
      if (!t.comments.includes(note)) continue;
      t.comments = t.comments.filter((c) => c !== note);
      if (!t.comments.length) this.drop(t);
    }
    this.refresh();
  }

  deleteThread(t: vscode.CommentThread) {
    this.drop(t);
    this.refresh();
  }

  async discardAll() {
    const n = this.count;
    if (!n) return;
    if (!(await vscode.window.showWarningMessage(`Discard ${plural(n)} for agents?`, { modal: true }, 'Discard'))) return;
    for (const t of [...this.threads]) this.drop(t);
    this.refresh();
  }

  /**
   * Send the notes to an agent as one message: those of the space `from` is in (all of them when it's in none).
   * They're cleared once sent.
   */
  async send(from?: vscode.CommentThread) {
    const all = [...this.threads].filter((t) => t.comments.length);
    if (!all.length) {
      vscode.window.showInformationMessage('Herdr: no notes yet. Open "Review changes" for a space, then use the + beside a line of a changed file.');
      return;
    }
    const anchor = (from ?? all[0]).uri.fsPath;
    const root = this.rootOf(anchor);
    const mine = root ? all.filter((t) => this.rootOf(t.uri.fsPath) === root) : all;
    const n = mine.reduce((sum, t) => sum + t.comments.length, 0);
    const hit = await pickAgent(this.deps, `Send ${plural(n)} to an agent`, anchor);
    if (!hit) return;
    const dir = hit.pane.cwd ?? hit.space.cwd;
    const cwd = dir && real(dir);
    const notes: ReviewNote[] = mine.flatMap((t) =>
      t.comments.map((c) => ({
        file: real(t.uri.fsPath),
        startLine: (t.range?.start.line ?? 0) + 1,
        endLine: (t.range?.end.line ?? 0) + 1,
        text: typeof c.body === 'string' ? c.body : c.body.value,
      })),
    );
    if (!(await deliver(this.deps, hit, composeReview(notes, cwd)))) return;
    for (const t of mine) this.drop(t);
    this.refresh();
    vscode.window.setStatusBarMessage(`$(check) Sent ${plural(n)} to ${this.deps.labelOf(hit.pane)}`, 4000);
  }

  /** The repository or space folder a file's notes belong with. */
  private rootOf(file: string): string | undefined {
    const known = this.files.get(file);
    if (known) return known;
    return this.deps
      .spaces()
      .map((s) => s.cwd)
      .filter((d): d is string => !!d && inside(d, file))
      .sort((a, b) => b.length - a.length)[0];
  }

  private drop(t: vscode.CommentThread) {
    this.threads.delete(t);
    t.dispose();
  }

  private refresh() {
    const n = this.count;
    if (!n) return this.status.hide();
    this.status.text = `$(comment) ${plural(n)}`;
    this.status.tooltip = `${plural(n)} for an agent. Click to send ${n === 1 ? 'it' : 'them'}.`;
    this.status.show();
  }

  dispose() {
    for (const t of this.threads) t.dispose();
    this.controller.dispose();
    this.status.dispose();
  }
}
