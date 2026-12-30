// The screen behind a built-in Herdr terminal tab: a headless xterm fed with Herdr's frames, the mouse
// selection on it, and what to paint to show the selection. No vscode imports.
//
// Herdr's direct attach captures the mouse and drops drags for programs that don't use it, so nothing can be
// selected (see CLAUDE.md). Here the tab reports the mouse to us instead (SGR mode), and we do what the Herdr
// TUI does: drag, double-click (word) or triple-click (line) selects, release copies, the wheel scrolls.
// Beyond the TUI: a drag held on the top or bottom row scrolls Herdr's scrollback and keeps selecting, and
// Backspace / Delete deletes a selection on the line being typed.
import { Terminal } from '@xterm/headless';
import type { IBufferCell, IBufferLine } from '@xterm/headless';
import { Unicode11Addon } from '@xterm/addon-unicode11';

const ESC = '\x1b';

/**
 * Written to the tab (and the model) before Herdr's first frame: the alternate screen (frames repaint the
 * screen, so they'd only litter the editor's scrollback), button-event mouse tracking with SGR coordinates
 * (drags and the wheel come to us), and bracketed paste (pastes arrive marked; shells and agents expect it).
 */
export const PRELUDE = `${ESC}[?1049h${ESC}[?1002h${ESC}[?1006h${ESC}[?2004h`;
/** Undo the prelude when the tab closes. */
export const POSTLUDE = `${ESC}[?2004l${ESC}[?1006l${ESC}[?1002l${ESC}[?1049l`;

// ---------- input: keystrokes and mouse reports ----------

export type InputToken =
  | { kind: 'data'; text: string }
  | { kind: 'mouse'; button: number; x: number; y: number; release: boolean; motion: boolean; wheel?: 'up' | 'down'; shift: boolean; alt: boolean; ctrl: boolean };

// eslint-disable-next-line no-control-regex -- matching terminal escape sequences is the point
const SGR_MOUSE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

/** Split what the tab sends into plain input and SGR mouse reports (cells 0-based). */
export function parseInput(data: string): InputToken[] {
  const out: InputToken[] = [];
  let last = 0;
  for (const m of data.matchAll(SGR_MOUSE)) {
    if (m.index! > last) out.push({ kind: 'data', text: data.slice(last, m.index) });
    const b = Number(m[1]);
    const wheel = b & 64 ? ((b & 1) === 0 ? 'up' : 'down') : undefined;
    out.push({
      kind: 'mouse',
      button: b & 3,
      x: Number(m[2]) - 1,
      y: Number(m[3]) - 1,
      release: m[4] === 'm',
      motion: !!(b & 32),
      ...(wheel && { wheel }),
      shift: !!(b & 4),
      alt: !!(b & 8),
      ctrl: !!(b & 16),
    } as InputToken);
    last = m.index! + m[0].length;
  }
  if (last < data.length) out.push({ kind: 'data', text: data.slice(last) });
  return out;
}

// ---------- the screen ----------

export interface Cell {
  x: number;
  y: number;
}

/**
 * A selection end: a column and a content row. Row `r` shows at `y = r + offset` while the view scrolls back
 * `offset` lines, so a selection stays on its text when Herdr scrolls (dragging past the top or bottom edge).
 */
export interface Pos {
  x: number;
  r: number;
}

/** Characters that end a word for double-click selection (like most terminals). */
const WORD_BREAK = /[\s()[\]{}<>'"`|│,;]/;

export type ScrollDir = 'up' | 'down';

/** What a frame did to the view: `moved` answers a scroll we sent; `repaint` lists rows whose selection changed. */
export interface FrameResult {
  moved?: number;
  repaint?: number[];
}

/**
 * The rows of the input being typed (see Screen.inputBlock). `box`: an agent's prompt between two rules, its
 * text starting at column `col` on every row (after "❯ " on the first, indented the same on the others).
 * `wrap`: a line that ran over the edge of the terminal (a shell): every cell of the later rows is text.
 */
export interface InputBlock {
  top: number;
  bottom: number;
  mode: 'box' | 'wrap';
  col: number;
}

/** Mostly a horizontal rule: the line an agent draws above and below its input. */
const isRule = (text: string) => {
  const t = text.trim();
  if (t.length < 8) return false;
  let rule = 0;
  for (const ch of t) if ('─━═╌╍┄┅┈┉╭╮╰╯┌┐└┘├┤'.includes(ch)) rule++;
  return rule >= t.length * 0.6;
};

/** Keys that delete the selection when it's on the line being typed. */
export const isDeleteKey = (text: string) => text === '\x7f' || text === '\b' || text === `${ESC}[3~`;

export class Screen {
  readonly term: Terminal;
  private anchor?: Pos;
  private head?: Pos;
  private selecting = false;
  /** The pointer's row while selecting, to keep the head under it when the view scrolls. */
  private headY?: number;
  private lastClick = { at: 0, x: -1, y: -1, count: 0 };
  /** Lines the view scrolled back since the selection started (negative: forward). */
  private offset = 0;
  /** The selected rows' cells by content row, kept while they scroll out of view. */
  private kept = new Map<number, { cells: string[]; wrapped: boolean }>();
  /** A scroll sent to Herdr whose frame hasn't come: the rows before it, to see how far it moved. */
  private pending?: { dir: ScrollDir; lines: number; before: string[] };
  /** The view shows the live screen (not Herdr's scrollback), so the cursor is where the program put it. */
  private live = true;
  /** Find matches on screen (viewport rows), drawn highlighted; `current` is the one the find bar is on. */
  private marks: { y: number; from: number; to: number; current: boolean }[] = [];

  /**
   * `unicode`: how wide characters are measured, the editor's `terminal.integrated.unicodeVersion` ("11" unless
   * the user changed it). It has to match the tab: with the older tables an emoji is one cell here and two in the
   * tab, and everything after it on its row is selected one cell off (seen with agents that print ✅ and 🚀).
   */
  constructor(cols: number, rows: number, unicode: '6' | '11' = '11') {
    this.term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
    if (unicode === '11') {
      this.term.loadAddon(new Unicode11Addon());
      this.term.unicode.activeVersion = '11';
    }
    this.term.write(PRELUDE);
  }

  /**
   * Write a frame. `moved`: how many lines the view moved, when it's the answer to a scroll we sent. `repaint`:
   * rows to draw again because the selection followed its text (the program printed and the rows moved up) or
   * was dropped (its text changed under it).
   */
  write(data: Buffer | string): Promise<FrameResult> {
    const before = !this.pending && this.anchor ? this.visibleText() : undefined;
    const rowsBefore = before ? this.rowsOf() : [];
    return new Promise((r) =>
      this.term.write(data, () => {
        const moved = this.settle();
        const repaint = moved === undefined && before ? this.follow(before, rowsBefore) : undefined;
        this.keep();
        r({ moved, repaint });
      }),
    );
  }

  /**
   * The rows changed while there's a selection and no scroll of ours is on its way: the program printed. When the
   * selected text is found again a few rows up (or down), the selection moves with it; when it isn't, a finished
   * selection is dropped: it's already on the clipboard, and what's highlighted wouldn't be what was selected.
   */
  private follow(before: string[], rowsBefore: number[]): number[] | undefined {
    const now = this.visibleText();
    const n = this.rows;
    // While a drag hasn't moved yet there's only its anchor.
    const ys = rowsBefore.length ? rowsBefore : this.anchor && !this.head ? [this.anchor.r + this.offset].filter((y) => y >= 0 && y < n) : [];
    if (!ys.length || ys.every((y) => now[y] === before[y])) return;
    const inView = (y: number) => y >= 0 && y < n;
    let best: { k: number; own: number; all: number } | undefined;
    for (let k = -(n - 1); k < n; k++) {
      if (!k) continue;
      // Selected rows that are still on screen must be where the shift says; the others scrolled away.
      let own = 0;
      let wrong = false;
      for (const y of ys) {
        if (!before[y].trim() || !inView(y + k)) continue;
        if (now[y + k] === before[y]) own++;
        else wrong = true;
      }
      if (wrong) continue;
      let all = 0;
      for (let y = 0; y < n; y++) if (inView(y + k) && before[y].trim() && now[y + k] === before[y]) all++;
      // Rows that left the screen can't be checked: then most of the screen has to agree.
      if (!own && all < Math.max(3, Math.floor(n / 3))) continue;
      if (!best || own > best.own || (own === best.own && (all > best.all || (all === best.all && Math.abs(k) < Math.abs(best.k))))) best = { k, own, all };
    }
    if (best) {
      this.offset += best.k;
      // The pointer hasn't moved: the end being dragged stays under it.
      if (this.selecting && this.head && this.headY !== undefined) this.head = { x: this.head.x, r: this.headY - this.offset };
      const rows = [...new Set([...rowsBefore, ...this.rowsOf()])];
      // Scrolled out of sight: a finished selection has nothing left to show (it was copied when it was made).
      if (!this.selecting && !this.rowsOf().length) this.clearSelection();
      return rows;
    }
    if (this.selecting) return; // still being dragged: it ends where the pointer is let go
    this.clearSelection();
    return rowsBefore;
  }
  resize(cols: number, rows: number) {
    this.clearSelection();
    this.pending = undefined;
    this.term.resize(Math.max(1, cols), Math.max(1, rows));
  }
  dispose() {
    this.term.dispose();
  }

  get cols() {
    return this.term.cols;
  }
  get rows() {
    return this.term.rows;
  }
  private line(y: number): IBufferLine | undefined {
    const b = this.term.buffer.active;
    return b.getLine(b.viewportY + y);
  }
  private visibleText(): string[] {
    const out: string[] = [];
    for (let y = 0; y < this.rows; y++) out.push(this.line(y)?.translateToString(true) ?? '');
    return out;
  }

  // ----- scrolling (Herdr's scrollback) -----

  /** A scroll is about to be sent to Herdr. The next frame that matches it says how far the view moved. */
  scrollSent(dir: ScrollDir, lines: number) {
    this.pending = { dir, lines, before: this.visibleText() };
  }
  /** No frame came for the scroll: the view didn't move (the top of the scrollback, or the live screen). */
  scrollTimedOut(): number | undefined {
    if (!this.pending) return;
    if (this.pending.dir === 'down') this.live = true;
    this.pending = undefined;
    return 0;
  }
  /** The wheel scrolled Herdr's view (not tracked: it clears the selection). */
  wheel(dir: ScrollDir) {
    if (dir === 'up') this.live = false;
  }
  /** Herdr's view was moved elsewhere (find, Page Up, Top): the cursor row isn't on screen. */
  scrolledAway() {
    this.live = false;
  }

  // ----- find highlights -----

  setMarks(marks: { y: number; from: number; to: number; current: boolean }[]) {
    this.marks = marks.filter((m) => m.y >= 0 && m.y < this.rows);
  }
  private markAt(x: number, y: number): 'match' | 'current' | undefined {
    let hit: 'match' | 'current' | undefined;
    for (const m of this.marks) if (m.y === y && x >= m.from && x < m.to) hit = m.current ? 'current' : (hit ?? 'match');
    return hit;
  }
  /** The text of a row on screen, with the cell column of each UTF-16 index (to place find highlights). */
  rowText(y: number): { text: string; colOf: number[] } {
    const line = this.line(y);
    if (!line) return { text: '', colOf: [] };
    const cell = this.term.buffer.active.getNullCell();
    let text = '';
    const colOf: number[] = [];
    for (let x = 0; x < this.cols; x++) {
      const c = line.getCell(x, cell);
      if (!c || c.getWidth() === 0) continue;
      const ch = c.getChars() || ' ';
      for (let k = 0; k < ch.length; k++) colOf.push(x);
      text += ch;
    }
    return { text, colOf };
  }
  allRows(): number[] {
    return [...Array(this.rows).keys()];
  }
  /**
   * The find bar over the right of the top row (like the editor's find widget). It only paints: repaint row 0 to
   * remove it.
   */
  findBar(query: string, info: string, hint: string, error = false): string {
    const avail = this.cols;
    let body = ` Find: ${query}▏ ${info} `;
    if ([...body].length + [...hint].length + 1 <= Math.min(avail, 90)) body += `${hint} `;
    const label = [...body].slice(-avail).join('');
    const col = Math.max(0, this.cols - [...label].length);
    const color = error ? '0;1;37;41' : '0;30;47';
    return `${ESC}[?2026h${ESC}7${ESC}[1;${col + 1}H${ESC}[${color}m${label}${ESC}[0m${ESC}8${ESC}[?2026l`;
  }
  /** Input went to the program: Herdr shows the live screen again. */
  inputSent() {
    this.live = true;
    this.pending = undefined;
  }

  /**
   * The frame just written: the pending scroll's answer if the rows moved. The shift is the one most non-blank rows
   * agree with, and must beat "didn't move": a full-screen program (less, an agent's own transcript) gets the
   * scroll from Herdr instead of the scrollback, moves by its own step and keeps its header / footer rows fixed.
   * Another frame (a spinner) keeps it waiting.
   */
  private settle(): number | undefined {
    const p = this.pending;
    if (!p) return;
    const now = this.visibleText();
    const n = this.rows;
    const score = (k: number) => {
      let same = 0;
      for (let y = 0; y + k < n; y++) {
        const [a, b] = p.dir === 'up' ? [now[y + k], p.before[y]] : [now[y], p.before[y + k]];
        if (a && a === b) same++;
      }
      return same;
    };
    let best = 0;
    let bestScore = score(0);
    for (let k = 1; k < n; k++) {
      const s = score(k);
      if (s > bestScore || (s === bestScore && best > 0 && Math.abs(k - p.lines) < Math.abs(best - p.lines))) [best, bestScore] = [k, s];
    }
    if (!best) return undefined; // not the scroll's frame: keep waiting
    this.pending = undefined;
    this.offset += p.dir === 'up' ? best : -best;
    if (p.dir === 'up') this.live = false;
    // The pointer is still where it was (on the edge): the selection follows it into the new rows.
    if (this.selecting && this.head && this.headY !== undefined) this.head = { x: this.head.x, r: this.headY - this.offset };
    return best;
  }

  /** Where a drag at the edge should scroll: the pointer on the top / bottom row, coming from another row. */
  edge(): ScrollDir | undefined {
    if (!this.selecting || !this.anchor || !this.head || this.headY === undefined) return;
    const anchorY = this.anchor.r + this.offset;
    if (this.headY === 0 && anchorY !== 0) return 'up';
    if (this.headY === this.rows - 1 && anchorY !== this.rows - 1) return 'down';
  }

  // ----- selection -----

  hasSelection() {
    return !!this.anchor && !!this.head;
  }
  /** Normalized, inclusive: start <= end in reading order. */
  range(): { start: Pos; end: Pos } | undefined {
    if (!this.anchor || !this.head) return;
    const [a, b] = [this.anchor, this.head];
    return a.r < b.r || (a.r === b.r && a.x <= b.x) ? { start: a, end: b } : { start: b, end: a };
  }
  /** Rows on screen the selection covers (to repaint them). */
  rowsOf(): number[] {
    const r = this.range();
    if (!r) return [];
    const ys: number[] = [];
    for (let row = r.start.r; row <= r.end.r; row++) {
      const y = row + this.offset;
      if (y >= 0 && y < this.rows) ys.push(y);
    }
    return ys;
  }
  clearSelection(): number[] {
    const rows = this.rowsOf();
    this.anchor = this.head = this.headY = undefined;
    this.selecting = false;
    this.offset = 0;
    this.kept.clear();
    return rows;
  }
  private clamp(c: Cell): Cell {
    return { x: Math.min(Math.max(0, c.x), this.cols - 1), y: Math.min(Math.max(0, c.y), this.rows - 1) };
  }
  private cellsOf(line: IBufferLine): string[] {
    const cell = this.term.buffer.active.getNullCell();
    const out: string[] = [];
    for (let x = 0; x < this.cols; x++) {
      const c = line.getCell(x, cell);
      out.push(!c ? ' ' : c.getWidth() === 0 ? '' : c.getChars() || ' ');
    }
    return out;
  }
  /**
   * Remember the selected rows on screen, for when they scroll out of view. Once the view has scrolled, a row keeps
   * the text it had when first seen: a full-screen program's fixed footer would otherwise overwrite the rows that
   * slide under it.
   */
  private keep() {
    for (const y of this.rowsOf()) {
      const r = y - this.offset;
      const line = this.line(y);
      if (line && (this.offset === 0 || !this.kept.has(r))) this.kept.set(r, { cells: this.cellsOf(line), wrapped: line.isWrapped });
    }
  }

  /** The selected text: rows joined by newlines (not inside a wrapped line), trailing spaces trimmed. */
  selectionText(): string {
    const r = this.range();
    if (!r) return '';
    this.keep();
    let out = '';
    for (let row = r.start.r; row <= r.end.r; row++) {
      const line = this.kept.get(row);
      if (!line) continue;
      const from = row === r.start.r ? r.start.x : 0;
      const to = row === r.end.r ? r.end.x + 1 : this.cols;
      if (row > r.start.r && !line.wrapped) out += '\n';
      const seg = line.cells.slice(from, to).join('');
      // Trailing spaces are padding, except before the continuation of a wrapped line.
      out += row < r.end.r && this.kept.get(row + 1)?.wrapped ? seg : seg.replace(/[ \t]+$/, '');
    }
    return out;
  }

  /** Where the program's cursor is on screen. */
  cursor(): Cell {
    const b = this.term.buffer.active;
    return { x: b.cursorX, y: b.cursorY };
  }

  /** The first and last cell with text on a row (-1 for a blank row). */
  private textSpan(y: number): { first: number; last: number } {
    const line = this.line(y);
    const cell = this.term.buffer.active.getNullCell();
    let first = -1;
    let last = -1;
    if (line)
      for (let x = 0; x < this.cols; x++)
        if ((line.getCell(x, cell)?.getChars() ?? '').trim()) {
          if (first < 0) first = x;
          last = x;
        }
    return { first, last };
  }
  /** Characters in cells [from, to) of a row (a wide character is one). */
  private charsIn(y: number, from: number, to: number): number {
    const line = this.line(y);
    if (!line) return 0;
    const cell = this.term.buffer.active.getNullCell();
    let n = 0;
    for (let x = Math.max(0, from); x < Math.min(to, this.cols); x++) if ((line.getCell(x, cell)?.getWidth() ?? 1) > 0) n++;
    return n;
  }

  /**
   * The rows of the input being typed, around the cursor: between the rules an agent draws above and below its
   * input (Claude Code), else the rows of a line that wrapped at the edge of the terminal (a shell). Undefined
   * while the view is scrolled back.
   */
  inputBlock(): InputBlock | undefined {
    if (!this.live || this.pending) return;
    const text = this.visibleText();
    const cy = this.term.buffer.active.cursorY;
    if (cy < 0 || cy >= this.rows || isRule(text[cy])) return;
    const MAX = 40;
    let up = -1;
    for (let y = cy - 1; y >= Math.max(0, cy - MAX); y--)
      if (isRule(text[y])) {
        up = y;
        break;
      }
    let down = -1;
    for (let y = cy + 1; y < Math.min(this.rows, cy + MAX); y++)
      if (isRule(text[y])) {
        down = y;
        break;
      }
    if (up >= 0 && down >= 0 && down - up > 1) {
      // Where the text starts: after a one-character prompt mark and a space ("❯ ", "> "), if there is one.
      const top = up + 1;
      const first = this.borderless(top);
      const line = this.line(top);
      const cell = this.term.buffer.active.getNullCell();
      const ch = (x: number) => (x < this.cols ? (line?.getCell(x, cell)?.getChars() ?? '') : '');
      let col = Math.max(0, first.first);
      if (first.first >= 0 && !/[\p{L}\p{N}]/u.test(ch(first.first)) && !ch(first.first + 1).trim() && ch(first.first + 2).trim()) col = first.first + 2;
      return { top, bottom: down - 1, mode: 'box', col };
    }
    // No box: rows joined by wrapping at the last column (which may hold a space). A row of output that happens
    // to be that long is taken in too; walking the cursor (termEdit.ts) then finds it can't go there.
    const full = (y: number) => this.textSpan(y).last >= this.cols - 2;
    let top = cy;
    while (top > 0 && cy - top < MAX && full(top - 1)) top--;
    let bottom = cy;
    while (bottom < this.rows - 1 && bottom - cy < MAX && full(bottom)) bottom++;
    return { top, bottom, mode: 'wrap', col: 0 };
  }

  /** A row's text without a box's side borders. */
  private borderless(y: number): { first: number; last: number } {
    const span = this.textSpan(y);
    const line = this.line(y);
    if (span.first < 0 || !line) return span;
    const cell = this.term.buffer.active.getNullCell();
    const side = (x: number) => '│┃║|'.includes(line.getCell(x, cell)?.getChars() || ' ');
    let { first, last } = span;
    if (side(first) && side(last) && last > first) {
      first++;
      last--;
      while (first <= last && !(line.getCell(first, cell)?.getChars() ?? '').trim()) first++;
      while (last >= first && !(line.getCell(last, cell)?.getChars() ?? '').trim()) last--;
      if (first > last) return { first: -1, last: -1 };
    }
    return { first, last };
  }

  /**
   * The cells of a row of the input that hold its text. Blank cells in front are indentation in a box (up to
   * where the text starts) and text in a wrapped line; blank cells behind can't be told from nothing.
   */
  private inputSpan(y: number, block: InputBlock): { first: number; last: number } {
    if (block.mode === 'wrap') {
      const span = this.textSpan(y);
      return span.first < 0 ? span : { first: y === block.top ? span.first : 0, last: span.last };
    }
    const span = this.borderless(y);
    if (span.first < 0) return span;
    return { first: y === block.top ? Math.max(span.first, Math.min(block.col, span.last)) : Math.min(span.first, block.col), last: span.last };
  }

  /**
   * At least how many characters lie between two cells of the input, in reading order (negative: `to` is before
   * `from`). Exact on one row. Across rows it counts only the text that's certainly there: whether a row break
   * stands for a character (a space, a newline) or for none (the line just wrapped) can't be seen on screen.
   * A lower bound never carries the cursor past where it should go.
   */
  charsBetween(from: Cell, to: Cell): number {
    if (from.y === to.y) return to.x >= from.x ? this.charsIn(from.y, from.x, to.x) : -this.charsIn(from.y, to.x, from.x);
    if (to.y < from.y) return -this.charsBetween(to, from);
    const block = this.inputBlock();
    const span = (y: number) => (block && y >= block.top && y <= block.bottom ? this.inputSpan(y, block) : this.textSpan(y));
    const a = span(from.y);
    let n = a.last >= from.x ? this.charsIn(from.y, from.x, a.last + 1) : 0;
    for (let y = from.y + 1; y < to.y; y++) {
      const s = span(y);
      if (s.first >= 0) n += this.charsIn(y, s.first, s.last + 1);
    }
    const b = span(to.y);
    if (b.first >= 0 && to.x > b.first) n += this.charsIn(to.y, b.first, to.x);
    return n;
  }

  /**
   * A selection in the input being typed that isn't on the cursor's row, or spans rows, as a range the cursor
   * can be walked to (termEdit.ts). Its length is only given when certain (one row).
   *
   * A position at the very edge has no cell of its own: after the last column of a full row the cursor shows on
   * that column or at the start of the next row, like the position before it. So the range then names a cell a
   * character or two to the left that can't be mistaken, and how many characters to step from there.
   */
  farSelection(): { start: Cell; startAlt?: Cell; startBack?: number; after: Cell; afterAlt?: Cell; afterSteps?: number; chars?: number } | undefined {
    const r = this.range();
    const block = this.inputBlock();
    if (!r || !block || this.selecting) return;
    const sy = r.start.r + this.offset;
    const ey = r.end.r + this.offset;
    if (sy < block.top || ey > block.bottom) return;
    const b = this.term.buffer.active;
    if (sy === ey && sy === b.cursorY) return; // the cursor's own row: deleteKeys
    const width = (x: number, y: number) => this.line(y)?.getCell(x, b.getNullCell())?.getWidth() ?? 1;
    /** The cell the character before the one at `x` starts on (-1: none on this row). */
    const charBefore = (x: number, y: number, first: number) => {
      let p = x - 1;
      if (p >= 0 && width(p, y) === 0) p--;
      return p >= first ? p : -1;
    };
    const s = this.inputSpan(sy, block);
    const e = this.inputSpan(ey, block);
    if (s.first < 0 || e.first < 0) return;
    let sx = Math.max(r.start.x, s.first);
    if (sx > 0 && width(sx, sy) === 0) sx--;
    let ex = Math.min(r.end.x, e.last);
    if (ex > 0 && width(ex, ey) === 0) ex--; // half of a wide character: the cell it starts on
    if (sx > s.last || (sy === ey && ex < sx)) return;
    const ax = ex + Math.max(1, width(ex, ey));
    const chars = sy === ey ? this.charsIn(sy, sx, ax) : undefined;

    let after: Cell = { x: ax, y: ey };
    let afterAlt: Cell | undefined;
    let afterSteps: number | undefined;
    if (ax >= this.cols) {
      const one = charBefore(ex, ey, e.first);
      if (one < 0) return;
      after = { x: one, y: ey };
      afterSteps = 2;
    } else if (ex >= e.last) {
      // The end of a row and the start of the next can be one position (a wrapped line), shown in either place.
      const next = ey < block.bottom ? this.inputSpan(ey + 1, block) : undefined;
      if (next && next.first >= 0) afterAlt = { x: next.first, y: ey + 1 };
    }

    let start: Cell = { x: sx, y: sy };
    let startAlt: Cell | undefined;
    let startBack: number | undefined;
    if (sx + Math.max(1, width(sx, sy)) >= this.cols) {
      const one = charBefore(sx, sy, s.first);
      if (one >= 0) {
        start = { x: one, y: sy };
        startBack = 1;
      }
    } else if (sx === s.first && sy > block.top) {
      const prev = this.inputSpan(sy - 1, block);
      if (prev.last >= 0) startAlt = { x: Math.min(prev.last + 1, this.cols - 1), y: sy - 1 };
    }
    return { start, startAlt, startBack, after, afterAlt, afterSteps, chars };
  }

  /**
   * The keys that delete the selection, when it's on the line being typed (the cursor's row, live screen):
   * move the cursor to the selection's end, then one Backspace per character. Shells and agents (Claude Code,
   * Codex) keep the real cursor in their input. Undefined when that can't be done safely.
   */
  deleteKeys(): string | undefined {
    const r = this.range();
    if (!r || this.selecting || !this.live || this.pending || r.start.r !== r.end.r) return;
    const y = r.start.r + this.offset;
    const b = this.term.buffer.active;
    const line = this.line(y);
    if (!line || y !== b.cursorY) return;
    const cell = b.getNullCell();
    const width = (x: number) => (x < this.cols ? (line.getCell(x, cell)?.getWidth() ?? 1) : 1);
    let lastText = -1;
    for (let x = 0; x < this.cols; x++) if ((line.getCell(x, cell)?.getChars() ?? '').trim()) lastText = x;
    const cx = b.cursorX;
    let start = r.start.x;
    if (start > 0 && width(start) === 0) start--; // half of a wide character: all of it
    // Past the end of the input is only padding.
    const end = Math.min(r.end.x, Math.max(lastText, cx - 1));
    if (end < start) return;
    let after = end + 1;
    if (width(after) === 0) after++;
    const chars = (from: number, to: number) => {
      let n = 0;
      for (let x = from; x < to; x++) if (width(x) > 0) n++;
      return n;
    };
    const right = after > cx ? chars(cx, after) : 0;
    const left = after < cx ? chars(after, cx) : 0;
    const back = chars(start, after);
    if (!back) return;
    return `${ESC}[C`.repeat(right) + `${ESC}[D`.repeat(left) + '\x7f'.repeat(back);
  }

  /**
   * The arrow keys that move the cursor to a clicked cell on its own row (Option+click, like the editor's
   * terminal): live screen only, and not past the end of the input.
   */
  moveKeys(x: number, y: number): string | undefined {
    const b = this.term.buffer.active;
    const line = this.line(y);
    if (!this.live || this.pending || !line || y !== b.cursorY) return;
    const cell = b.getNullCell();
    const width = (i: number) => line.getCell(i, cell)?.getWidth() ?? 1;
    let lastText = -1;
    for (let i = 0; i < this.cols; i++) if ((line.getCell(i, cell)?.getChars() ?? '').trim()) lastText = i;
    const cx = b.cursorX;
    let to = Math.min(Math.max(0, x), Math.max(lastText + 1, cx));
    if (to > 0 && to < this.cols && width(to) === 0) to--;
    let n = 0;
    for (let i = Math.min(to, cx); i < Math.max(to, cx); i++) if (width(i) > 0) n++;
    if (!n) return;
    return (to > cx ? `${ESC}[C` : `${ESC}[D`).repeat(n);
  }

  /**
   * Option+click on another row of the input being typed: the cell to walk the cursor to (termEdit.ts), and the
   * same position as it may show at the start of the next row.
   */
  farMove(x: number, y: number): { to: Cell; alt?: Cell } | undefined {
    const block = this.inputBlock();
    if (!block || y < block.top || y > block.bottom || y === this.term.buffer.active.cursorY) return;
    const span = this.inputSpan(y, block);
    if (span.first < 0) return;
    const to = { x: Math.min(Math.max(x, span.first), Math.min(span.last + 1, this.cols - 1)), y };
    const next = y < block.bottom ? this.inputSpan(y + 1, block) : undefined;
    return { to, alt: to.x > span.last && next && next.first >= 0 ? { x: next.first, y: y + 1 } : undefined };
  }

  private wordAt(c: Cell): { start: Pos; end: Pos } {
    const line = this.line(c.y);
    const text = line ? line.translateToString(false) : '';
    const ch = (i: number) => text[i] ?? ' ';
    const r = c.y - this.offset;
    if (WORD_BREAK.test(ch(c.x))) return { start: { x: c.x, r }, end: { x: c.x, r } };
    let s = c.x;
    let e = c.x;
    while (s > 0 && !WORD_BREAK.test(ch(s - 1))) s--;
    while (e < this.cols - 1 && !WORD_BREAK.test(ch(e + 1))) e++;
    return { start: { x: s, r }, end: { x: e, r } };
  }

  /**
   * A left-button mouse event. Returns what changed: rows to repaint, and the text to copy when a selection
   * is finished (release after a drag, or a double/triple click).
   */
  mouse(ev: { x: number; y: number; release: boolean; motion: boolean; shift?: boolean }, now = Date.now()): { repaint: number[]; copy?: string } {
    const c = this.clamp(ev);
    if (!ev.release && !ev.motion && ev.shift && this.anchor && this.head && !this.selecting) {
      // Shift+click: extend the selection to here (and keep dragging it).
      const before = this.rowsOf();
      this.head = { x: c.x, r: c.y - this.offset };
      this.headY = c.y;
      this.selecting = true;
      this.keep();
      return { repaint: [...new Set([...before, ...this.rowsOf()])] };
    }
    if (!ev.release && !ev.motion) {
      // press: click counting for word / line selection
      const same = now - this.lastClick.at < 400 && this.lastClick.x === c.x && this.lastClick.y === c.y;
      this.lastClick = { at: now, x: c.x, y: c.y, count: same ? this.lastClick.count + 1 : 1 };
      const before = this.clearSelection();
      if (this.lastClick.count === 2 || this.lastClick.count >= 3) {
        const w = this.lastClick.count === 2 ? this.wordAt(c) : { start: { x: 0, r: c.y }, end: { x: this.cols - 1, r: c.y } };
        this.anchor = w.start;
        this.head = w.end;
        const text = this.selectionText();
        return { repaint: [...new Set([...before, ...this.rowsOf()])], copy: text || undefined };
      }
      this.anchor = { x: c.x, r: c.y };
      this.head = undefined; // a plain click selects nothing until the mouse moves
      this.selecting = true;
      this.headY = c.y;
      return { repaint: before };
    }
    if (ev.motion && this.selecting && this.anchor) {
      const before = this.rowsOf();
      this.head = { x: c.x, r: c.y - this.offset };
      this.headY = c.y;
      this.keep();
      return { repaint: [...new Set([...before, ...this.rowsOf()])] };
    }
    if (ev.release && this.selecting) {
      this.selecting = false;
      this.headY = undefined;
      if (!this.head) {
        this.anchor = undefined;
        return { repaint: [] };
      }
      const text = this.selectionText();
      return { repaint: [], copy: text || undefined };
    }
    return { repaint: [] };
  }

  // ----- painting -----

  private selected(x: number, y: number): boolean {
    const r = this.range();
    const row = y - this.offset;
    if (!r || row < r.start.r || row > r.end.r) return false;
    if (row === r.start.r && x < r.start.x) return false;
    if (row === r.end.r && x > r.end.x) return false;
    return true;
  }

  /**
   * A short message over the middle of the bottom row, like the Herdr TUI's "copied" toast: green (`ok`), or
   * yellow (`note`, e.g. "Kiro is using this pane"). It only paints: repaint `row` (paint([row])) to remove it.
   */
  toast(text: string, tone: 'ok' | 'note' = 'ok'): { row: number; paint: string } {
    const row = this.rows - 1;
    const label = [...` ${text} `].slice(0, this.cols).join('');
    const col = Math.max(0, Math.floor((this.cols - [...label].length) / 2));
    const color = tone === 'ok' ? '42' : '43';
    return { row, paint: `${ESC}[?2026h${ESC}7${ESC}[${row + 1};${col + 1}H${ESC}[0;1;30;${color}m${label}${ESC}[0m${ESC}8${ESC}[?2026l` };
  }

  /** Repaint rows from the model, with the selection shown inverted; ends with the cursor back in place. */
  paint(rows: number[]): string {
    if (!rows.length) return '';
    let out = `${ESC}[?2026h${ESC}7`;
    const cell = this.term.buffer.active.getNullCell();
    for (const y of rows) {
      const line = this.line(y);
      if (!line || y < 0 || y >= this.rows) continue;
      out += `${ESC}[${y + 1};1H`;
      let sgr = '';
      for (let x = 0; x < this.cols; x++) {
        const c = line.getCell(x, cell);
        if (!c || c.getWidth() === 0) continue;
        const s = sgrOf(c, this.selected(x, y), this.markAt(x, y));
        if (s !== sgr) {
          out += `${ESC}[${s}m`;
          sgr = s;
        }
        out += c.getChars() || ' ';
      }
      out += `${ESC}[0m`;
    }
    return out + `${ESC}8${ESC}[?2026l`;
  }
}

/** SGR parameters for a cell (starting from a reset), inverted when selected, highlighted for a find match. */
export function sgrOf(c: IBufferCell, selected: boolean, mark?: 'match' | 'current'): string {
  if (mark && !selected) return mark === 'current' ? '0;1;30;48;5;208' : '0;30;43';
  const p = ['0'];
  if (c.isBold()) p.push('1');
  if (c.isDim()) p.push('2');
  if (c.isItalic()) p.push('3');
  if (c.isUnderline()) p.push('4');
  if (c.isBlink()) p.push('5');
  if (!!c.isInverse() !== selected) p.push('7');
  if (c.isInvisible()) p.push('8');
  if (c.isStrikethrough()) p.push('9');
  const color = (rgb: boolean, palette: boolean, v: number, base: number, bright: number, ext: number) => {
    if (rgb) p.push(`${ext};2;${(v >> 16) & 255};${(v >> 8) & 255};${v & 255}`);
    else if (palette) p.push(v < 8 ? String(base + v) : v < 16 ? String(bright + v - 8) : `${ext};5;${v}`);
  };
  color(c.isFgRGB(), c.isFgPalette(), c.getFgColor(), 30, 90, 38);
  color(c.isBgRGB(), c.isBgPalette(), c.getBgColor(), 40, 100, 48);
  return p.join(';');
}
