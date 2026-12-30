// The agents' latest prompts (agentNotes.ts), against a temporary home shaped like Claude Code's and Codex's
// session logs (record shapes from Claude Code 2.1 and codex-cli 0.157; all contents made up).
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentNotes, isSubstantive, latestPrompt, locate, promptOf, shortTopic, tidy } from '../agentNotes';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-notes-'));
const put = (rel: string, lines: unknown[]) => {
  fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
  fs.writeFileSync(path.join(home, rel), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
};
const add = (rel: string, lines: unknown[]) => fs.appendFileSync(path.join(home, rel), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

const user = (content: unknown, extra: object = {}) => ({ type: 'user', isSidechain: false, message: { role: 'user', content }, ...extra });
const last = (lastPrompt: string) => ({ type: 'last-prompt', lastPrompt, sessionId: 's' });
const toolResult = user([{ type: 'tool_result', tool_use_id: 't', content: 'x'.repeat(2000) }], { toolUseResult: { stdout: 'x' } });

async function main() {
  // ---- which records are prompts
  assert.strictEqual(promptOf(JSON.stringify(last('add retries to the uploader')), 'claude'), 'add retries to the uploader');
  assert.strictEqual(promptOf(JSON.stringify(user('fix the flaky test')), 'claude'), 'fix the flaky test');
  assert.strictEqual(promptOf(JSON.stringify(user([{ type: 'text', text: 'and the docs' }])), 'claude'), 'and the docs');
  for (const notTyped of [
    last(''),
    toolResult,
    user('<command-name>/model</command-name>'),
    user('<local-command-stdout>Set model</local-command-stdout>'),
    user('caveat text', { isMeta: true }),
    user('This session is being continued…', { isCompactSummary: true }),
    user([{ type: 'text', text: '[Request interrupted by user for tool use]' }]),
    user('a subagent prompt', { isSidechain: true }),
    last('/compact'),
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '"type":"user" quoted in a reply' }] } },
  ])
    assert.strictEqual(promptOf(JSON.stringify(notTyped), 'claude'), undefined, JSON.stringify(notTyped).slice(0, 60));
  assert.strictEqual(promptOf('{"type":"user", not json', 'claude'), undefined, 'a line still being written');
  const codexUser = (text: string) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  assert.strictEqual(promptOf(JSON.stringify(codexUser('port the parser')), 'codex'), 'port the parser');
  assert.strictEqual(promptOf(JSON.stringify(codexUser('<environment_context>…</environment_context>')), 'codex'), undefined);
  assert.strictEqual(promptOf(JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '"role":"user"' }] } }), 'codex'), undefined);
  console.log('✓ notes: prompt records of Claude Code and Codex; commands, tool results and summaries are not prompts');

  // ---- the newest prompt that says something
  assert.ok(isSubstantive('yes release it now') && isSubstantive('refactor-the-uploader') && !isSubstantive('yes') && !isSubstantive('do it'));
  const lines = [last('add retries to the uploader'), toolResult, last('yes')].map((l) => JSON.stringify(l));
  assert.deepStrictEqual(latestPrompt(lines, 'claude'), { prompt: 'add retries to the uploader', substantive: true }, '"yes" doesn\'t replace the prompt it answers');
  assert.deepStrictEqual(latestPrompt([JSON.stringify(last('ok'))], 'claude'), { prompt: 'ok', substantive: false });
  assert.strictEqual(latestPrompt([JSON.stringify(toolResult)], 'claude'), undefined);
  assert.strictEqual(tidy('  two\n\nlines\tand   spaces \u0007'), 'two lines and spaces');
  assert.strictEqual(tidy('x'.repeat(400)).length, 300);
  console.log('✓ notes: newest substantive prompt, on one line');

  // ---- a few words for a tab title
  assert.strictEqual(shortTopic('Can you add retries to the uploader? Also bump the timeout.'), 'add retries to the uploader');
  assert.strictEqual(shortTopic('ok now please fix the flaky login test'), 'fix the flaky login test');
  assert.strictEqual(shortTopic('I want you to look through the extension and suggest any fixes'), 'look through the extension…');
  assert.strictEqual(shortTopic('yes'), 'yes');
  assert.strictEqual(shortTopic('supercalifragilisticexpialidociousandmore words', 20), 'supercalifragilistic…');
  assert.strictEqual(shortTopic(undefined), undefined);
  assert.ok((shortTopic('refactor the payment module so that retries are idempotent across regions') ?? '').length <= 31);
  console.log('✓ notes: tab topics drop the pleasantries and stop at a word');

  // ---- finding a session's log by id
  const id = '0a1b2c3d-1111-2222-3333-444455556666';
  const other = '0a1b2c3d-aaaa-bbbb-cccc-ddddeeeeffff';
  const cx = '0a1b2c3d-9999-8888-7777-666655554444';
  put(`.claude/projects/-work-shop/${id}.jsonl`, [last('first topic of the session'), toolResult]);
  put(`.claude/projects/-somewhere-else/${other}.jsonl`, [user('started in another folder, long enough')]);
  put(`.codex/sessions/2026/10/05/rollout-2026-10-05T10-00-00-${cx}.jsonl`, [{ type: 'session_meta', payload: { id: cx } }, codexUser('port the parser to the new grammar')]);
  assert.strictEqual(await locate(home, 'claude', id, '/work/shop'), path.join(home, '.claude/projects/-work-shop', `${id}.jsonl`));
  assert.strictEqual(await locate(home, 'claude', other, '/work/shop'), path.join(home, '.claude/projects/-somewhere-else', `${other}.jsonl`), 'found in another project folder');
  assert.ok((await locate(home, 'codex', cx))?.endsWith(`${cx}.jsonl`));
  assert.strictEqual(await locate(home, 'claude', '0a1b2c3d-0000-0000-0000-000000000000', '/work/shop'), undefined);
  console.log('✓ notes: session logs found by id');

  // ---- following the logs
  const notes = new AgentNotes(home);
  const targets = [
    { paneId: 'w1:p1', kind: 'claude', session: id, cwd: '/work/shop' },
    { paneId: 'w1:p2', kind: 'codex', session: cx, cwd: '/work/shop' },
    { paneId: 'w1:p3', kind: 'kiro', session: id, cwd: '/work/shop' }, // never read
    { paneId: 'w1:p4', kind: 'claude', session: '../../etc/passwd', cwd: '/work/shop' }, // not a session id
    { paneId: 'w1:p5', kind: 'claude', session: undefined, cwd: '/work/shop' },
  ];
  assert.strictEqual(await notes.poll(targets, 1000), true);
  assert.strictEqual(notes.get('w1:p1')?.prompt, 'first topic of the session');
  assert.strictEqual(notes.get('w1:p2')?.prompt, 'port the parser to the new grammar');
  assert.deepStrictEqual([notes.get('w1:p3'), notes.get('w1:p4'), notes.get('w1:p5')], [undefined, undefined, undefined]);
  assert.strictEqual(await notes.poll(targets, 2000), false, 'nothing grew: nothing changed');

  add(`.claude/projects/-work-shop/${id}.jsonl`, [toolResult, last('now add retries to the uploader'), toolResult]);
  assert.strictEqual(await notes.poll(targets, 3000), true);
  assert.strictEqual(notes.get('w1:p1')?.prompt, 'now add retries to the uploader', 'the description follows the work');
  add(`.claude/projects/-work-shop/${id}.jsonl`, [last('yes'), toolResult]);
  assert.strictEqual(await notes.poll(targets, 4000), false);
  assert.strictEqual(notes.get('w1:p1')?.prompt, 'now add retries to the uploader', 'a bare "yes" keeps the prompt before it');
  // A record still being written isn't read until its line is complete.
  fs.appendFileSync(path.join(home, `.claude/projects/-work-shop/${id}.jsonl`), JSON.stringify(last('half written prompt record')).slice(0, 30));
  assert.strictEqual(await notes.poll(targets, 5000), false);
  fs.appendFileSync(path.join(home, `.claude/projects/-work-shop/${id}.jsonl`), JSON.stringify(last('half written prompt record')).slice(30) + '\n');
  assert.strictEqual(await notes.poll(targets, 6000), true);
  assert.strictEqual(notes.get('w1:p1')?.prompt, 'half written prompt record');

  // A prompt far back, behind megabytes of tool output: the first look goes further back until it finds it.
  const big = '0a1b2c3d-5555-5555-5555-555555555555';
  put(`.claude/projects/-work-shop/${big}.jsonl`, [last('the prompt before a lot of output'), ...Array.from({ length: 400 }, () => toolResult)]);
  assert.ok(fs.statSync(path.join(home, `.claude/projects/-work-shop/${big}.jsonl`)).size > 512 * 1024);
  assert.strictEqual(await notes.poll([{ paneId: 'w2:p1', kind: 'claude', session: big, cwd: '/work/shop' }], 7000), true);
  assert.strictEqual(notes.get('w2:p1')?.prompt, 'the prompt before a lot of output');
  assert.strictEqual(notes.get('w1:p1'), undefined, 'panes no longer polled are forgotten');

  // A session whose log appears later is picked up (looked for again after a while, not on every poll).
  const late = '0a1b2c3d-7777-7777-7777-777777777777';
  const lateTarget = [{ paneId: 'w3:p1', kind: 'claude', session: late, cwd: '/work/shop' }];
  assert.strictEqual(await notes.poll(lateTarget, 10_000), true); // w2:p1 went away
  put(`.claude/projects/-work-shop/${late}.jsonl`, [last('a brand new session prompt')]);
  assert.strictEqual(await notes.poll(lateTarget, 11_000), false, 'not looked for again yet');
  assert.strictEqual(await notes.poll(lateTarget, 50_000), true);
  assert.strictEqual(notes.get('w3:p1')?.prompt, 'a brand new session prompt');
  console.log('✓ notes: follows each log as it grows; other agents and odd session values are never read');

  fs.rmSync(home, { recursive: true, force: true });
  console.log('\nnotes tests passed');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
