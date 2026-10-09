import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/ai-mode-search.ts', import.meta.url));

test('CLI rejects unsafe extraction arguments before contacting a browser', async () => {
  for (const limits of [['--context', '-1'], ['--max', '0'], ['--max', 'NaN'],
    ['--max', '1.5'], ['--context', '10000', '--max', '20']]) {
    await assert.rejects(execute(process.execPath, [cli, 'extract', '--url', 'http://127.0.0.1:1',
      '--query', 'needle', '--no-launch', ...limits]), (error: any) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /contextChars|maxMatches|snippet|budget/i);
      assert.doesNotMatch(error.stderr, /Connecting|Launching|Navigating/);
      return true;
    });
  }
});

test('CLI enforces Unicode search byte limits without browser work', async () => {
  await assert.rejects(execute(process.execPath, [cli, 'search', '--query', '😀'.repeat(2049), '--no-launch']),
    (error: any) => {
      assert.match(error.stderr, /8192 UTF-8 bytes/);
      assert.doesNotMatch(error.stderr, /Connecting|Launching|Navigating/);
      return true;
    });
});

test('CLI help states one-shot continuity and extraction budgets', async () => {
  const result = await execute(process.execPath, [cli, '--help']);
  assert.match(result.stdout, /conversations close on exit/);
  assert.match(result.stdout, /50000 chars/);
});
