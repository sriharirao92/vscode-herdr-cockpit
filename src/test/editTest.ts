// Editing the input a program reads from outside (termEdit.ts) and the selection on a moving screen
// (termScreen.ts). The "program" here is a prompt box drawn the way agents draw theirs: rules above and below,
// "❯ " in front, word wrap that swallows the space at a row break. All contents made up.
import * as assert from 'assert';
import { erase, walk, type EditPort } from '../termEdit';
import { Screen, type Cell } from '../termScreen';

const COLS = 40;
const ROWS = 16;
const TOP = 4; // the first row of the input

/** `end`: a position at a row break with nothing swallowed shows at the end of that row; `next`: on the next row. */
type Policy = 'next' | 'end';

const wide = (ch: string) => ((ch.codePointAt(0) ?? 0) >= 0x2e80 || ch === '✅' ? 2 : 1);

class Box {
  text = '';
  pos = 0;
  /** Keys the program got, to tell what was sent. */
  keys = 0;
  constructor(
    readonly screen: Screen,
    readonly policy: Policy,
    /** Columns of text per row. */
    readonly width = COLS - 2,
  ) {}

  rows(): [number, number][] {
    const out: [number, number][] = [];
    const t = this.text;
    let i = 0;
    for (;;) {
      const nl = t.indexOf('\n', i);
      const limit = nl < 0 ? t.length : nl;
      if (limit - i <= this.width) {
        out.push([i, limit]);
        if (nl < 0) break;
        i = nl + 1;
        continue;
      }
      const k = t.lastIndexOf(' ', i + this.width);
      if (k <= i) {
        out.push([i, i + this.width]);
        i += this.width;
      } else {
        out.push([i, k]);
        i = k + 1;
      }
    }
    return out;
  }

  /** The cell a text position shows on. */
  cellOf(pos: number): Cell {
    const rows = this.rows();
    let r = 0;
    for (let k = 0; k < rows.length; k++) {
      const [a, b] = rows[k];
      if (pos < a || pos > b) continue;
      r = k;
      if (pos === b && k + 1 < rows.length && rows[k + 1][0] === b && this.policy === 'next') continue;
      break;
    }
    let x = 2;
    for (const ch of this.text.slice(rows[r][0], pos)) x += wide(ch);
    return { x: Math.min(x, COLS - 1), y: TOP + r };
  }
  /** The cell a character of the text is drawn on. */
  charCell(index: number): Cell {
    const rows = this.rows();
    const r = rows.findIndex(([a, b]) => index >= a && index < b);
    let x = 2;
    for (const ch of this.text.slice(rows[r][0], index)) x += wide(ch);
    return { x, y: TOP + r };
  }

  async render() {
    const rows = this.rows();
    let out = '\x1b[H\x1b[2J';
    out += 'an earlier answer: 42\r\n⏺ a second line of the transcript\r\n\r\n';
    out += `${'─'.repeat(COLS)}\r\n`;
    rows.forEach(([a, b], r) => (out += `${r === 0 ? '❯ ' : '  '}${this.text.slice(a, b)}\r\n`));
    out += `${'─'.repeat(COLS)}\r\n  a hint row under the input\r\n`;
    const c = this.cellOf(this.pos);
    await this.screen.write(`${out}\x1b[${c.y + 1};${c.x + 1}H`);
  }

  async type(text: string) {
    this.text = text;
    this.pos = text.length;
    await this.render();
  }

  input(keys: string) {
    for (let i = 0; i < keys.length; ) {
      if (keys.startsWith('\x1b[D', i)) {
        this.pos = Math.max(0, this.pos - 1);
        i += 3;
      } else if (keys.startsWith('\x1b[C', i)) {
        this.pos = Math.min(this.text.length, this.pos + 1);
        i += 3;
      } else if (keys[i] === '\x7f') {
        if (this.pos) {
          this.text = this.text.slice(0, this.pos - 1) + this.text.slice(this.pos);
          this.pos--;
        }
        i++;
      } else {
        this.text = this.text.slice(0, this.pos) + keys[i] + this.text.slice(this.pos);
        this.pos++;
        i++;
      }
      this.keys++;
    }
  }

  port(): EditPort {
    const { screen } = this;
    return {
      cursor: () => screen.cursor(),
      charsBetween: (a, b) => screen.charsBetween(a, b),
      send: (keys) => this.input(keys),
      settled: async (from) => {
        await this.render();
        const c = screen.cursor();
        return c.x !== from.x || c.y !== from.y;
      },
      steady: async (at) => {
        const c = screen.cursor();
        return c.x === at.x && c.y === at.y;
      },
    };
  }
}

let clock = 1_000_000;
/** Drag from one cell to another, as the tab reports it. */
function select(screen: Screen, a: Cell, b: Cell): string | undefined {
  clock += 10_000; // never a double-click
  screen.mouse({ x: a.x, y: a.y, release: false, motion: false }, clock);
  screen.mouse({ x: b.x, y: b.y, release: false, motion: true });
  return screen.mouse({ x: b.x, y: b.y, release: true, motion: false }).copy;
}

const WORDS = 'please add retries to the uploader and then make sure the tests cover the timeout path too';

/** Select text[from, to) with the mouse, press Backspace the way the tab does, and check what's left. */
async function deletes(policy: Policy, text: string, from: number, to: number, name: string, place?: (box: Box) => void) {
  const screen = new Screen(COLS, ROWS);
  const box = new Box(screen, policy);
  await box.type(text);
  if (place) {
    place(box);
    await box.render();
  }
  const copied = select(screen, box.charCell(from), box.charCell(to - 1));
  assert.ok(copied, `${name}: the drag selected something`);
  const keys = screen.deleteKeys();
  const far = keys ? undefined : screen.farSelection();
  screen.clearSelection();
  assert.ok(keys || far, `${name}: the selection is in the input`);
  if (keys) box.input(keys);
  else assert.strictEqual(await erase(box.port(), far!), true, `${name}: deleted`);
  assert.strictEqual(box.text, text.slice(0, from) + text.slice(to), `${name} (${policy})`);
  screen.dispose();
}

async function main() {
  for (const policy of ['next', 'end'] as const) {
    const probe = new Box(new Screen(COLS, ROWS), policy);
    await probe.type(WORDS);
    const rows = probe.rows();
    assert.ok(rows.length >= 3, 'the prompt runs over three rows');
    const at = (w: string) => WORDS.indexOf(w);

    await deletes(policy, WORDS, at('retries'), at('retries') + 'retries to'.length, 'one row above the cursor');
    await deletes(policy, WORDS, rows[0][0] + 7, rows[0][1], 'to the end of a row');
    await deletes(policy, WORDS, rows[1][0], rows[1][0] + 6, 'from the first cell of a row');
    await deletes(policy, WORDS, rows[0][1] - 5, rows[1][0] + 4, 'across a row break, the swallowed space inside');
    await deletes(policy, WORDS, rows[0][0] + 3, rows[2][0] + 2, 'across two row breaks');
    await deletes(policy, WORDS, 0, 4, 'the first characters of the input');
    await deletes(policy, WORDS, 0, WORDS.lastIndexOf(' '), 'all but the last word');
    // The cursor somewhere else than the end.
    await deletes(policy, WORDS, rows[2][0] + 1, rows[2][0] + 5, 'below the cursor', (b) => (b.pos = 3));
    await deletes(policy, WORDS, rows[1][0] + 2, rows[2][0] + 3, 'across a break below the cursor', (b) => (b.pos = 0));
    await deletes(policy, WORDS, at('add'), at('add') + 3, 'on the cursor row', (b) => (b.pos = 1));

    // A word too long for a row: it breaks with nothing swallowed, and fills the row to the last column.
    const long = `see ${'x'.repeat(COLS + 9)} tail and some more words for another row here`;
    probe.text = long;
    const lr = probe.rows();
    const h = lr.findIndex(([, b], i) => i + 1 < lr.length && lr[i + 1][0] === b);
    assert.ok(h >= 0, 'a row broken inside a word');
    const edge = lr[h][1];
    await deletes(policy, long, edge - 4, edge, 'up to the edge of a full row');
    await deletes(policy, long, edge - 3, edge + 3, 'across the edge');
    await deletes(policy, long, edge - 1, edge + 5, 'from the last column on');
    await deletes(policy, long, edge - 1, edge, 'the last column alone');
    await deletes(policy, long, edge, edge + 4, 'from the first cell after the edge');

    // Wide characters, real spaces in front of a row, an empty row in between.
    const cjk = `wide: 你好世界 and ✅ done go\n${WORDS}`;
    await deletes(policy, cjk, cjk.indexOf('世界'), cjk.indexOf('世界') + 9, 'wide characters');
    const lead = `  two spaces first\n${WORDS}`;
    await deletes(policy, lead, 0, 5, 'a first row that starts with spaces');
    const blank = `${WORDS.slice(0, 30)}\n\n    indented after an empty row\n${WORDS}`;
    await deletes(policy, blank, blank.indexOf('    indented'), blank.indexOf('    indented') + 8, 'spaces in front of a later row');
  }
  console.log('✓ edit: a selection is deleted anywhere in a prompt that runs over several rows');

  // ---- what isn't input is left alone, and a cell that can't be reached changes nothing
  {
    const screen = new Screen(COLS, ROWS);
    const box = new Box(screen, 'next');
    await box.type(WORDS);
    const rowOf = (needle: string) => [...Array(ROWS).keys()].find((y) => screen.rowText(y).text.includes(needle))!;
    select(screen, { x: 3, y: rowOf('hint row') }, { x: 9, y: rowOf('hint row') });
    assert.strictEqual(screen.farSelection(), undefined, 'under the lower rule');
    assert.strictEqual(screen.deleteKeys(), undefined);
    select(screen, { x: 3, y: rowOf('earlier answer') }, { x: 9, y: rowOf('earlier answer') });
    assert.strictEqual(screen.farSelection(), undefined, 'in the transcript');
    screen.clearSelection();
    assert.deepStrictEqual(screen.inputBlock(), { top: TOP, bottom: TOP + box.rows().length - 1, mode: 'box', col: 2 });

    // The prompt mark isn't text: a selection that starts on it starts at the text.
    select(screen, { x: 0, y: TOP }, { x: 7, y: TOP });
    const far = screen.farSelection()!;
    assert.deepStrictEqual(far.start, { x: 2, y: TOP });
    assert.strictEqual(far.chars, 6);
    screen.clearSelection();

    // A program that ignores the arrows (the range isn't its input): nothing is sent after the first try, nothing deleted.
    const deaf: EditPort = { ...box.port(), send: () => box.keys++, settled: async () => false };
    box.keys = 0;
    select(screen, box.charCell(3), box.charCell(8));
    const before = box.text;
    assert.strictEqual(await erase(deaf, screen.farSelection()!), false);
    assert.strictEqual(box.text, before);
    assert.ok(box.keys <= 2, 'gave up at once');
    screen.clearSelection();

    // A count that doesn't check out (a key lost on the way back) deletes nothing.
    let lose = 0;
    const lossy: EditPort = {
      ...box.port(),
      send: (keys) => {
        // The walk forward again arrives one short.
        if (keys.startsWith('\x1b[C') && keys.length > 3 && lose++ === 0) return box.input(keys.slice(3));
        box.input(keys);
      },
    };
    const rows = box.rows();
    select(screen, box.charCell(rows[0][0] + 3), box.charCell(rows[1][0] + 4));
    assert.strictEqual(await erase(lossy, screen.farSelection()!), false, 'the check failed');
    assert.strictEqual(box.text, before, 'nothing deleted');
    assert.deepStrictEqual(screen.cursor(), box.cellOf(before.length), 'the cursor is back where it was');
    screen.dispose();
  }
  console.log('✓ edit: only the input is touched, and a failed check deletes nothing');

  // ---- walking only (Option+click on another row)
  {
    const screen = new Screen(COLS, ROWS);
    const box = new Box(screen, 'end');
    await box.type(WORDS);
    const rows = box.rows();
    const target = box.charCell(rows[0][0] + 5);
    const move = screen.farMove(target.x, target.y)!;
    assert.deepStrictEqual(move.to, target);
    assert.ok((await walk(box.port(), move.to, move.alt)) !== undefined);
    assert.strictEqual(box.pos, 5);
    // Past the end of a row: after its last character.
    const past = screen.farMove(COLS - 1, TOP + 1)!;
    assert.ok((await walk(box.port(), past.to, past.alt)) !== undefined);
    assert.strictEqual(box.pos, rows[1][1]);
    assert.strictEqual(screen.farMove(5, 0), undefined, 'not in the input');
    screen.dispose();
  }
  console.log('✓ edit: the cursor is walked to a cell on another row');

  // ---- a shell line that wrapped at the edge: every cell of the later rows is text
  {
    const screen = new Screen(20, 6);
    const line = `% echo ${'abcdefghij'.repeat(3)} tail`; // 43 characters: rows of 20, 20, 3
    const paint = async (cursor: number) => {
      let out = '\x1b[H\x1b[2Jearlier output\r\n';
      for (let i = 0; i < line.length; i += 20) out += `\x1b[${2 + i / 20};1H${line.slice(i, i + 20)}`;
      await screen.write(`${out}\x1b[${2 + Math.floor(cursor / 20)};${(cursor % 20) + 1}H`);
    };
    await paint(line.length);
    assert.deepStrictEqual(screen.inputBlock(), { top: 1, bottom: 3, mode: 'wrap', col: 0 });
    assert.strictEqual(screen.charsBetween({ x: 5, y: 1 }, { x: 2, y: 3 }), 15 + 20 + 2, 'whole rows count');
    select(screen, { x: 18, y: 1 }, { x: 1, y: 2 });
    const far = screen.farSelection()!;
    assert.deepStrictEqual([far.start, far.after, far.chars], [{ x: 18, y: 1 }, { x: 2, y: 2 }, undefined]);
    select(screen, { x: 15, y: 1 }, { x: 19, y: 1 });
    const edge = screen.farSelection()!;
    // Ending on the last column: from two characters before it, two steps.
    assert.deepStrictEqual([edge.after, edge.afterSteps, edge.chars], [{ x: 18, y: 1 }, 2, 5]);
    screen.dispose();
  }
  console.log('✓ edit: a shell line wrapped at the edge of the terminal');

  // ---- characters are measured like the tab does: an emoji is two cells
  {
    const screen = new Screen(30, 3);
    await screen.write('✅ Task 🚀 done');
    const copied = select(screen, { x: 3, y: 0 }, { x: 6, y: 0 });
    assert.strictEqual(copied, 'Task', 'the cells after an emoji line up with the tab');
    const old = new Screen(30, 3, '6');
    await old.write('✅ Task 🚀 done');
    assert.strictEqual(select(old, { x: 3, y: 0 }, { x: 6, y: 0 }), 'ask', 'with the older tables they are one cell off');
    screen.dispose();
    old.dispose();
  }
  console.log('✓ screen: wide characters are measured like the editor does (Unicode 11)');

  // ---- output that scrolls: a selection stays on its text, or goes when its text does
  {
    const lines = (from: number, n: number) => Array.from({ length: n }, (_, i) => `line ${from + i}`);
    const draw = (ls: string[]) => `\x1b[H\x1b[2J${ls.map((l, y) => `\x1b[${y + 1};1H${l}`).join('')}`;
    const screen = new Screen(20, 6);
    await screen.write(draw(lines(1, 6)));
    assert.strictEqual(select(screen, { x: 0, y: 3 }, { x: 5, y: 3 }), 'line 4');
    // Three more lines were printed: everything moved up three rows.
    const res = await screen.write(draw(lines(4, 6)));
    assert.deepStrictEqual(screen.rowsOf(), [0], 'the selection moved up with its line');
    assert.deepStrictEqual([...(res.repaint ?? [])].sort(), [0, 3]);
    assert.strictEqual(screen.selectionText(), 'line 4');
    // Out of sight: nothing left to show (it was copied when it was made).
    await screen.write(draw(lines(5, 6)));
    assert.strictEqual(screen.hasSelection(), false);

    // A drag still going keeps its start on the text while its end stays under the pointer.
    const drag = new Screen(20, 6);
    await drag.write(draw(lines(1, 6)));
    clock += 10_000;
    drag.mouse({ x: 0, y: 2, release: false, motion: false }, clock);
    drag.mouse({ x: 5, y: 4, release: false, motion: true });
    await drag.write(draw(lines(2, 6)));
    assert.strictEqual(drag.mouse({ x: 5, y: 4, release: true, motion: false }).copy, 'line 3\nline 4\nline 5\nline 6', 'from the line it started on to the row under the pointer');
    drag.dispose();

    // The text under a finished selection is replaced (not moved): the selection is dropped.
    const s2 = new Screen(20, 6);
    await s2.write(draw(lines(1, 6)));
    select(s2, { x: 0, y: 2 }, { x: 5, y: 2 });
    const gone = await s2.write(draw(['one', 'two', 'three', 'four', 'five', 'six']));
    assert.strictEqual(s2.hasSelection(), false);
    assert.deepStrictEqual(gone.repaint, [2]);

    // Other rows changing (an agent's spinner) leaves it alone.
    const s3 = new Screen(20, 6);
    await s3.write(draw(lines(1, 6)));
    select(s3, { x: 0, y: 2 }, { x: 5, y: 2 });
    const still = await s3.write('\x1b[6;1Hspinner ⠋');
    assert.strictEqual(still.repaint, undefined);
    assert.deepStrictEqual(s3.rowsOf(), [2]);

    // A footer that stays while the rows above it move (an agent's input under its transcript).
    const s4 = new Screen(20, 6);
    const withFooter = (from: number) => draw([...lines(from, 4), '──────────', '❯ typing']);
    await s4.write(withFooter(1));
    select(s4, { x: 0, y: 1 }, { x: 5, y: 1 });
    await s4.write(withFooter(2));
    assert.deepStrictEqual(s4.rowsOf(), [0], 'followed the transcript');
    select(s4, { x: 2, y: 5 }, { x: 7, y: 5 });
    await s4.write(withFooter(3));
    assert.deepStrictEqual(s4.rowsOf(), [5], 'a selection in the footer stays');
    for (const s of [screen, s2, s3, s4]) s.dispose();
  }
  console.log('✓ screen: a selection follows its text when the program prints, and goes when the text does');

  console.log('\nedit tests passed');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
