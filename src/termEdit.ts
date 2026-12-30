// Editing the input a program is reading (a shell's command line, an agent's prompt box) from outside: walking
// its cursor with arrow keys to a cell on another row and deleting a range there. No vscode imports.
//
// A terminal only shows where text ended up, not what the program holds: a row break in a long prompt may stand
// for a space, a newline or nothing at all (the line just wrapped). So nothing here trusts a count made from
// the screen across rows. The cursor is walked in steps that can't overshoot, each one checked against where the
// program really put it, and a range is deleted only after walking its length forth and back landed exactly on
// its two ends. When any check fails the cursor goes back to where it was and nothing is deleted.
import type { Cell } from './termScreen';

export interface EditPort {
  /** Where the program's cursor is now. */
  cursor(): Cell;
  /** At least how many characters lie between two cells, negative when `to` comes first (Screen.charsBetween). */
  charsBetween(from: Cell, to: Cell): number;
  /** Keys for the program. */
  send(keys: string): void;
  /** True once the cursor has left `from` and come to rest; false when it never moved. */
  settled(from: Cell): Promise<boolean>;
  /** True when the cursor is still on `at` a moment later: no key sent earlier is still moving it. */
  steady(at: Cell): Promise<boolean>;
}

/** A range of the input: its first cell, the cell after its last, and how many characters it holds if known. */
export interface EditRange {
  start: Cell;
  /** The same position as `start`, as a program may show it at the end of the row above. */
  startAlt?: Cell;
  /** `start` is this many characters before the range's first (which sits at the edge, where a cursor can't be told apart). */
  startBack?: number;
  after: Cell;
  /** The same position as `after`, as a program may show it at the start of the row below. */
  afterAlt?: Cell;
  /** `after` is this many characters before the range's end (which lies past the edge of a full row). */
  afterSteps?: number;
  chars?: number;
}

const LEFT = '\x1b[D';
const RIGHT = '\x1b[C';
const BACKSPACE = '\x7f';
/** Keys per step: few enough for a program to take in one read, so the cursor isn't seen halfway. */
const STEP_MAX = 200;
const same = (a: Cell, b?: Cell) => !!b && a.x === b.x && a.y === b.y;
const precedes = (a: Cell, b: Cell) => a.y < b.y || (a.y === b.y && a.x < b.x);

/**
 * Walk the cursor to `to`. Returns how many characters it moved (right is positive), or undefined when it
 * can't get there (the cell isn't part of the input). `alt` counts as arrived when the cursor keeps going
 * around `to` without ever showing on it: the two are then one position.
 */
export async function walk(port: EditPort, to: Cell, alt?: Cell, maxSteps = 48): Promise<number | undefined> {
  let net = 0;
  const seen = new Map<string, number>();
  for (let i = 0; i < maxSteps; i++) {
    const at = port.cursor();
    if (same(at, to)) return net;
    const cell = `${at.x},${at.y}`;
    const times = (seen.get(cell) ?? 0) + 1;
    seen.set(cell, times);
    if (times > 1 && same(at, alt)) return net;
    if (times > 2) return undefined;
    // At least this far; when the screen can't say, one step.
    let n = port.charsBetween(at, to);
    if (!n) n = precedes(to, at) ? -1 : 1;
    n = Math.max(-STEP_MAX, Math.min(STEP_MAX, n));
    const key = n > 0 ? RIGHT : LEFT;
    port.send(key.repeat(Math.abs(n)));
    if (!(await port.settled(at))) {
      // One step that shows nothing: the end of the input, or the last column of a full row, where the positions
      // before and after its last character show on the same cell. A second step tells them apart.
      if (Math.abs(n) !== 1) return same(at, alt) ? net : undefined;
      port.send(key);
      if (!(await port.settled(at))) return same(at, alt) ? net : undefined;
      n *= 2;
    }
    net += n;
  }
  return undefined;
}

/**
 * Delete a range of the input: cursor to its end, then one Backspace per character. Resolves false, with the
 * cursor back where it was and nothing deleted, when the range can't be reached or measured.
 */
export async function erase(port: EditPort, range: EditRange): Promise<boolean> {
  const origin = port.cursor();
  const giveUp = async () => {
    await walk(port, origin);
    return false;
  };
  if ((await walk(port, range.after, range.afterAlt)) === undefined) return giveUp();
  if (range.afterSteps) {
    // The end lies past the edge: from a cell that can't be mistaken, a known number of characters on.
    const from = port.cursor();
    port.send(RIGHT.repeat(range.afterSteps));
    if (!(await port.settled(from))) return giveUp();
  }
  let n = range.chars;
  if (n === undefined) {
    // Over several rows: its length is how far the cursor travels from its end to its start...
    const end = port.cursor();
    const moved = await walk(port, range.start, range.startAlt);
    if (moved === undefined || moved >= 0) return giveUp();
    n = -moved - (range.startBack ?? 0);
    // ...and the same count forward must land on the end again, or a key was lost at the edge of the input.
    for (let left = -moved; left > 0; left -= STEP_MAX) {
      const from = port.cursor();
      port.send(RIGHT.repeat(Math.min(left, STEP_MAX)));
      if (!(await port.settled(from))) return giveUp();
    }
    if (!same(port.cursor(), end)) return giveUp();
  }
  // Nothing is deleted while the cursor could still be on its way somewhere else.
  if (!n || !(await port.steady(port.cursor()))) return giveUp();
  for (let left = n; left > 0; left -= STEP_MAX) port.send(BACKSPACE.repeat(Math.min(left, STEP_MAX)));
  return true;
}
