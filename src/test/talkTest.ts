// Words for an agent (agentTalk.ts): prompts about a file or selection, a blocked agent's choices, review
// comments, branch names. Screens are shaped like the agents' permission prompts; all contents made up.
import * as assert from 'assert';
import { branchSlug, choices, choicesKey, composePrompt, composeReview, diagnosticAsk, fileRef, pullRequestUrl } from '../agentTalk';

// ---- file references: relative to the agent's folder when the file is inside it
assert.strictEqual(fileRef({ file: '/work/shop/src/upload.ts' }, '/work/shop'), 'src/upload.ts');
assert.strictEqual(fileRef({ file: '/work/shop/src/upload.ts', startLine: 10, endLine: 24 }, '/work/shop'), 'src/upload.ts:10-24');
assert.strictEqual(fileRef({ file: '/work/shop/src/upload.ts', startLine: 10, endLine: 10 }, '/work/shop'), 'src/upload.ts:10');
assert.strictEqual(fileRef({ file: '/work/other/a.ts', startLine: 3 }, '/work/shop'), '/work/other/a.ts:3', 'outside the folder: the whole path');
assert.strictEqual(fileRef({ file: '/work/shop-two/a.ts' }, '/work/shop'), '/work/shop-two/a.ts', 'a folder that only starts the same is outside');
assert.strictEqual(fileRef({ file: '/work/shop/a.ts' }), '/work/shop/a.ts');
console.log('✓ talk: file references');

// ---- the message: where, then what; the lines themselves only when they aren't on disk
assert.strictEqual(composePrompt('  why is this slow?  ', { file: '/work/shop/src/upload.ts', startLine: 10, endLine: 24 }, '/work/shop'), 'src/upload.ts:10-24: why is this slow?');
assert.strictEqual(composePrompt('', { file: '/work/shop/src/upload.ts' }, '/work/shop'), 'src/upload.ts');
assert.strictEqual(composePrompt('just a question'), 'just a question');
assert.strictEqual(
  composePrompt('tidy this', { file: '/work/shop/a.ts', startLine: 1, endLine: 2, text: 'const a = 1;\nconst b = 2;\n' }, '/work/shop'),
  'a.ts:1-2: tidy this\n\n(Not saved yet. The lines as they are in my editor:)\nconst a = 1;\nconst b = 2;',
);
assert.strictEqual(composePrompt('tidy this', { file: '/work/shop/a.ts', startLine: 1, endLine: 900, text: 'x'.repeat(7000) }, '/work/shop'), 'a.ts:1-900: tidy this', 'a long selection is referred to, not pasted');
assert.strictEqual(diagnosticAsk({ message: "Type 'string' is not assignable\n  to type 'number'.", severity: 'error', source: 'ts', code: 2322 }), "fix this error: Type 'string' is not assignable to type 'number'. [ts(2322)]");
assert.strictEqual(diagnosticAsk({ message: 'unused variable x', severity: 'warning' }), 'fix this warning: unused variable x');
assert.strictEqual(diagnosticAsk({ message: 'could be simpler', severity: 'hint', source: 'lint' }), 'look at this: could be simpler [lint]');
console.log('✓ talk: prompts about a file, a selection, a diagnostic');

// ---- a blocked agent's choices: only a clean numbered list at the bottom of its screen
const permission = [
  ' Bash command',
  '',
  '   npm test',
  '   Run the test suite',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  "   2. Yes, and don't ask again for npm test commands in /work/shop",
  '   3. No, and tell Claude what to do differently (esc)',
  '',
];
assert.deepStrictEqual(choices(permission), [
  { key: '1', label: 'Yes' },
  { key: '2', label: "Yes, and don't ask again for npm test commands in /work/shop" },
  { key: '3', label: 'No, and tell Claude what to do differently (esc)' },
]);
assert.deepStrictEqual(choices(['Allow this edit?', '› 1) Yes', '  2) No', '', '  Esc to cancel']).map((c) => c.key), ['1', '2'], 'a hint line below the list');
assert.deepStrictEqual(choices(['Steps so far:', '1. read the file', '2. ran the tests', '', 'What next?', '> ']).map((c) => c.label), ['read the file', 'ran the tests'], 'a numbered list is a numbered list: the caller only asks for blocked agents');
assert.deepStrictEqual(choices(['Allow command?  docker compose up', '  ▸ 1. Yes', '    2. No, and say what to do instead']).map((c) => c.key), ['1', '2'], 'other selection markers');
assert.deepStrictEqual(choices(['2. second', '3. third']), [], "doesn't start at 1");
assert.deepStrictEqual(choices(['1. first', '3. third']), [], 'skips a number');
assert.deepStrictEqual(choices(['1. only one']), [], 'one line is not a choice');
assert.deepStrictEqual(choices(['Allow? [y/n/t]:']), [], 'other kinds of prompt are answered in the tab');
assert.deepStrictEqual(choices([]), []);
assert.deepStrictEqual(choices(['1. a', '2. b', 'in between', '1. Yes', '2. No']).map((c) => c.label), ['Yes', 'No'], 'the list nearest the bottom');
assert.strictEqual(choicesKey(choices(permission)), "1. Yes\n2. Yes, and don't ask again for npm test commands in /work/shop\n3. No, and tell Claude what to do differently (esc)");
assert.strictEqual(choicesKey([]), '');
console.log('✓ talk: choices on a blocked agent\'s screen');

// ---- review comments as one message, in file and line order
assert.strictEqual(
  composeReview(
    [
      { file: '/work/shop/src/b.ts', startLine: 40, endLine: 44, text: 'this retry loop never ends\nwhen the server is down' },
      { file: '/work/shop/src/a.ts', startLine: 7, endLine: 7, text: ' rename to uploadAll ' },
      { file: '/work/shop/src/a.ts', startLine: 2, endLine: 3, text: 'unused import' },
      { file: '/work/shop/src/c.ts', startLine: 1, endLine: 1, text: '   ' },
    ],
    '/work/shop',
  ),
  'Review comments on your changes:\n- src/a.ts:2-3: unused import\n- src/a.ts:7: rename to uploadAll\n- src/b.ts:40-44: this retry loop never ends when the server is down',
);
assert.strictEqual(composeReview([], '/work/shop'), '');
console.log('✓ talk: review comments as one message');

// ---- a branch name from a task
assert.strictEqual(branchSlug('Add retries to the uploader, please'), 'add-retries-uploader');
assert.strictEqual(branchSlug('Fix #123: login page 500s on empty password!'), 'fix-123-login-page-500s-empty-password');
assert.strictEqual(branchSlug('feat/Checkout_V2 rework'), 'feat-checkout-v2-rework');
assert.strictEqual(branchSlug('the'), 'the', 'nothing but small words: keep them');
assert.strictEqual(branchSlug('Привет мир'), '', 'nothing usable: the caller asks for a name');
assert.ok(branchSlug('refactor the payment module so that retries are idempotent across every region we deploy to').length <= 40);
assert.ok(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(branchSlug('  --weird--  input__here  ')));
console.log('✓ talk: branch names');

// ---- the page that opens a pull request: GitHub remotes only, and nothing from the URL but owner and repository
assert.strictEqual(pullRequestUrl('git@github.com:acme/shop.git', 'feat/add-retries'), 'https://github.com/acme/shop/compare/feat/add-retries?expand=1');
assert.strictEqual(pullRequestUrl('https://github.com/acme/shop', 'fix-1'), 'https://github.com/acme/shop/compare/fix-1?expand=1');
assert.strictEqual(pullRequestUrl('https://github.com/acme/shop.git/', 'fix-1'), 'https://github.com/acme/shop/compare/fix-1?expand=1');
assert.strictEqual(pullRequestUrl('ssh://git@github.com/acme/shop.git', 'fix-1'), 'https://github.com/acme/shop/compare/fix-1?expand=1');
// Credentials in a remote's URL never reach the page's address: it's rebuilt from owner and repository alone.
for (const withSecret of ['https://someone:secret-token@github.com/acme/shop.git', 'https://secret-token@github.com/acme/shop.git'])
  assert.strictEqual(pullRequestUrl(withSecret, 'fix-1'), 'https://github.com/acme/shop/compare/fix-1?expand=1');
assert.strictEqual(pullRequestUrl('git@github.com:acme/shop.git', 'weird name#1'), 'https://github.com/acme/shop/compare/weird%20name%231?expand=1');
for (const other of ['git@gitlab.com:acme/shop.git', 'https://example.com/acme/shop.git', 'https://github.com.evil.example/acme/shop', 'https://github.com/acme', '/srv/git/shop.git', '', undefined])
  assert.strictEqual(pullRequestUrl(other, 'fix-1'), undefined, String(other));
assert.strictEqual(pullRequestUrl('git@github.com:acme/shop.git', ''), undefined);
console.log('✓ talk: pull request page for GitHub remotes');

console.log('\ntalk tests passed');
