// Memory and CPU by pane (resources.ts): the process table is made up, shaped like `ps -axo` prints it on macOS
// and Linux.
import * as assert from 'assert';
import { childrenOf, formatBytes, parsePs, ResourceWatcher, usageOf, type Proc } from '../resources';

const MAC = `
    1     0  15856   0.0 ??       /sbin/launchd
  400     1  71024   1.5 ??       /Applications/Some Editor.app/Contents/MacOS/Editor Helper (Renderer)
  500     1   4096   0.0 ??       /usr/local/bin/herdr
  600   500    496   0.0 ttys003  -zsh
  610   600 512000  30.5 ttys003  /opt/tools/bin/claude
  611   610 204800   2,0 ttys003  node
  612   610 102400   0.0 ttys003  node
  613     1  51200  12.0 ttys003  /usr/bin/python3
  700   500    448   0.0 ttys004  -zsh
  710   700 1048576  99.9 ttys004  /usr/local/bin/node
  800     1   2048   0.0 ttys009  -zsh
garbage line
`;

const procs = parsePs(MAC);
assert.strictEqual(procs.length, 11);
const byPid = (pid: number) => procs.find((p) => p.pid === pid)!;
assert.deepStrictEqual(byPid(400), { pid: 400, ppid: 1, memory: 71024 * 1024, cpu: 1.5, tty: '', name: 'Editor Helper (Renderer)' }, 'a path with spaces; no terminal');
assert.deepStrictEqual([byPid(600).name, byPid(600).tty], ['zsh', 'ttys003'], 'a login shell');
assert.strictEqual(byPid(611).cpu, 2, 'a decimal comma');
console.log('✓ resources: the process table is read');

// ---- a pane: its shell's tree, plus what else sits on its terminal (its parent has exited)
const pane = usageOf(procs, { shellPid: 600, tty: '/dev/ttys003' })!;
assert.strictEqual(pane.processes, 5);
assert.strictEqual(pane.memory, (496 + 512000 + 204800 + 102400 + 51200) * 1024);
assert.strictEqual(pane.cpu, 44.5);
assert.deepStrictEqual(pane.top.map((t) => [t.name, t.count]), [['claude', 1], ['node', 2], ['python3', 1], ['zsh', 1]]);
assert.strictEqual(pane.top[1].memory, (204800 + 102400) * 1024, 'processes of one name add up');
// Without a terminal name from Herdr, the shell's own terminal is used.
assert.strictEqual(usageOf(procs, { shellPid: 600 })!.processes, 5);
// Only a terminal name.
assert.strictEqual(usageOf(procs, { tty: 'ttys004' })!.memory, (448 + 1048576) * 1024);
// Another pane's processes are not counted, and nothing matches a shell that's gone.
assert.strictEqual(usageOf(procs, { shellPid: 700, tty: 'ttys004' })!.processes, 2);
assert.strictEqual(usageOf(procs, { shellPid: 9999 }), undefined);
assert.strictEqual(usageOf(procs, {}), undefined);
// A process without a terminal isn't swept up by a pane that has none either.
assert.strictEqual(usageOf(procs, { shellPid: 500, tty: null })!.processes, 7, 'the server: its whole tree, and nothing that merely has no terminal');
console.log('✓ resources: a pane is its shell, everything started from it, and its terminal');

// ---- Linux prints the short name and "pts/N"
const linux = parsePs('  900   1  2048  0.0 pts/3    bash\n  901 900 409600  7.5 pts/3    node\n  950   1  1024  0.0 ?        systemd\n');
assert.deepStrictEqual(linux.map((p) => [p.name, p.tty]), [['bash', 'pts/3'], ['node', 'pts/3'], ['systemd', '']]);
assert.strictEqual(usageOf(linux, { shellPid: 900, tty: '/dev/pts/3' })!.memory, (2048 + 409600) * 1024);
console.log('✓ resources: Linux names');

assert.deepStrictEqual([0, 500_000, 5 * 1048576, 999 * 1048576, 1200 * 1048576, 15.4 * 1073741824].map(formatBytes), ['<1 MB', '<1 MB', '5 MB', '999 MB', '1.2 GB', '15 GB']);
assert.deepStrictEqual(childrenOf(procs).get(610), [611, 612]);
console.log('✓ resources: sizes');

// ---- the watcher asks Herdr once per pane, and again only when the pane's shell is gone
async function watcher() {
  const asked: string[] = [];
  let table: Proc[] = procs;
  const shells: Record<string, number> = { 'w1:p1': 600, 'w1:p2': 700 };
  const client = {
    request: async <T>(method: string, params?: unknown): Promise<T> => {
      const id = (params as { pane_id: string }).pane_id;
      assert.strictEqual(method, 'pane.process_info');
      asked.push(id);
      if (!shells[id]) throw new Error('pane_not_found');
      return { type: 'pane_process_info', process_info: { pane_id: id, shell_pid: shells[id], tty: null } } as T;
    },
  };
  const w = new ResourceWatcher(client, async () => table);
  assert.strictEqual(await w.poll(['w1:p1', 'w1:p2', 'w1:gone']), true);
  assert.strictEqual(w.get('w1:p1')!.processes, 5);
  assert.strictEqual(formatBytes(w.get('w1:p2')!.memory), '1.0 GB');
  assert.strictEqual(w.get('w1:gone'), undefined);
  asked.length = 0;
  assert.strictEqual(await w.poll(['w1:p1', 'w1:p2']), false, 'the same numbers: nothing to redraw');
  assert.deepStrictEqual(asked, [], 'known panes are not asked again');
  // The heavy process ended.
  table = procs.filter((p) => p.pid !== 710);
  assert.strictEqual(await w.poll(['w1:p1', 'w1:p2']), true);
  assert.strictEqual(formatBytes(w.get('w1:p2')!.memory), '<1 MB');
  // The pane's shell was replaced: asked again, measured on the poll after.
  table = procs.filter((p) => p.pid !== 600);
  shells['w1:p1'] = 610;
  await w.poll(['w1:p1', 'w1:p2']);
  assert.strictEqual(w.get('w1:p1'), undefined);
  await w.poll(['w1:p1', 'w1:p2']);
  assert.deepStrictEqual(asked, ['w1:p1']);
  assert.strictEqual(w.get('w1:p1')!.processes, 4, 'the tree under the new shell, and the rest of its terminal');
  // No process table (Windows, or ps failed): nothing is shown.
  table = [];
  await w.poll(['w1:p1']);
  assert.strictEqual(w.get('w1:p1'), undefined);
  console.log('✓ resources: one question to Herdr per pane, then only the process table');
}

watcher()
  .then(() => console.log('\nresources tests passed'))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
