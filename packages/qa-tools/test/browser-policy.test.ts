import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classifyScriptPath,
  HANDOFF_STATUSES,
  isAppOrigin,
  isRecoverableNavigationError,
  sanitizeHandoffResult,
} from '../src/browser/policy.js';
import { overlayScriptPath, renderInputOverlay } from '../src/browser/overlay.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const loader = join(packageRoot, '..', 'node_modules', 'tsx', 'dist', 'loader.mjs');
const qaRunCli = join(packageRoot, 'src/qa-run-cli.ts');
const overlayScript = overlayScriptPath();

await test('the controller advertises its one-line JSON command surface', () => {
  const result = spawnSync(process.execPath, ['--import', loader, qaRunCli, 'browser', '--help'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Commands:/);
  for (const command of ['goto', 'snapshot', 'script', 'resume', 'mark', 'capture', 'close']) {
    assert.match(result.stdout, new RegExp(`\\b${command}\\b`));
  }
});

await test('the generated browser overlay matches its TypeScript source', async () => {
  const generated = await readFile(overlayScriptPath(), 'utf8');
  assert.equal(generated, `${renderInputOverlay()}\n`);
});

await test('only the configured app origin and a blank starting page are actionable', () => {
  assert.equal(isAppOrigin('about:blank', 'http://localhost:5173'), true);
  assert.equal(isAppOrigin('http://localhost:5173/workflows/1', 'http://localhost:5173'), true);
  assert.equal(isAppOrigin('http://localhost:5174/', 'http://localhost:5173'), false);
  assert.equal(isAppOrigin('https://example.com/', 'http://localhost:5173'), false);
  assert.equal(isAppOrigin('not a url', 'http://localhost:5173'), false);
});

await test('Chromium error pages are recoverable navigation states', () => {
  assert.equal(isRecoverableNavigationError('chrome-error://chromewebdata/'), true);
  assert.equal(isRecoverableNavigationError('http://localhost:5173/'), false);
  assert.equal(isRecoverableNavigationError('https://example.com/'), false);
});

await test('the bundled overlay is the only non-handoff script source', async () => {
  assert.equal(classifyScriptPath(overlayScript, { overlayScript }), 'overlay');
  const directory = await mkdtemp(join(tmpdir(), 'qa-not-a-handoff-'));
  try {
    assert.throws(
      () => classifyScriptPath(directory, { overlayScript }),
      /private regular file|bundled input overlay/i,
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
  assert.throws(() => classifyScriptPath('', { overlayScript }), /required/i);
});

await test('a private login handoff is accepted and everything else is refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'syn-qa-login-'));
  const script = join(root, 'login_once.js');
  await writeFile(script, '(() => ({}))()', { mode: 0o600 });
  await chmod(root, 0o700);
  try {
    assert.equal(classifyScriptPath(script, { overlayScript }), 'handoff');

    await chmod(script, 0o644);
    assert.throws(() => classifyScriptPath(script, { overlayScript }), /private regular file/i);
    await chmod(script, 0o600);

    const link = join(root, 'link.js');
    await symlink(script, link);
    assert.throws(() => classifyScriptPath(link, { overlayScript }), /private regular file/i);

    const other = join(root, 'other.js');
    await writeFile(other, '(() => ({}))()', { mode: 0o600 });
    assert.throws(() => classifyScriptPath(other, { overlayScript }), /unexpected file name/i);

    await chmod(root, 0o755);
    assert.throws(() => classifyScriptPath(script, { overlayScript }), /directory must be private/i);
    await chmod(root, 0o700);

    const elsewhere = await mkdtemp(join(tmpdir(), 'not-a-handoff-'));
    const stray = join(elsewhere, 'login_once.js');
    await writeFile(stray, '(() => ({}))()', { mode: 0o600 });
    await chmod(elsewhere, 0o700);
    try {
      assert.throws(() => classifyScriptPath(stray, { overlayScript }), /unexpected name|temporary directory/i);
    } finally {
      await rm(elsewhere, { force: true, recursive: true });
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

await test('login results are reduced to a fixed sanitized status', () => {
  for (const status of HANDOFF_STATUSES) {
    assert.deepEqual(sanitizeHandoffResult({ status, password: 'should-not-leak' }), { status });
  }
  assert.deepEqual(sanitizeHandoffResult({ status: 'token=secret' }), { status: 'handoff_failed' });
  assert.deepEqual(sanitizeHandoffResult(null), { status: 'handoff_failed' });
  assert.deepEqual(sanitizeHandoffResult('authenticated'), { status: 'handoff_failed' });
  assert.equal(Object.isFrozen(sanitizeHandoffResult({ status: 'authenticated' })), true);
});
