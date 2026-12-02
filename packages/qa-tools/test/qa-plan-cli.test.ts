import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { QaPlanSchema } from '../src/qa-plan/plan.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = join(packageRoot, 'src/qa-plan/cli.ts');
const loaderPath = join(packageRoot, '..', 'node_modules', 'tsx', 'dist', 'loader.mjs');
const examplePath = join(packageRoot, 'examples/qa-plan-multiple-sources.json');

/** A minimal plan without structured execution, used for fixture-blocker rendering. */
const minimalPlan = {
  schemaVersion: 2,
  pr: {
    number: 123,
    title: 'Example change',
    branch: 'example/change',
    headSha: '0123456789abcdef0123456789abcdef01234567',
    url: { label: 'PR #123', url: 'https://github.com/example/project/pull/123' },
  },
  sources: [
    {
      id: 'source.diff',
      kind: 'pull-request-diff',
      identity: 'Current pull request diff',
      retrievalStatus: 'complete',
      evidence: 'Read the diff and changed-file list at the recorded head.',
      requirementIds: [],
      links: [],
    },
  ],
  sections: [
    {
      title: 'Example checks',
      checks: [
        {
          id: 'example.first',
          text: 'Open the changed page.',
          links: [],
          criteriaMapping: ['The page is available'],
          state: { kind: 'self-contained', evidence: 'No persisted state is required.' },
        },
        {
          id: 'example.second',
          text: 'Confirm the main action is available.',
          links: [],
          criteriaMapping: ['The main action is available'],
          state: { kind: 'self-contained', evidence: 'No persisted state is required.' },
        },
        {
          id: 'example.third',
          text: 'Confirm invalid input is handled.',
          links: [],
          criteriaMapping: ['Invalid input is handled'],
          state: { kind: 'self-contained', evidence: 'No persisted state is required.' },
        },
        {
          id: 'example.fourth',
          text: 'Reload and confirm the saved state remains.',
          links: [],
          criteriaMapping: ['Saved state remains'],
          state: { kind: 'self-contained', evidence: 'No persisted state is required.' },
        },
      ],
    },
  ],
};

function invoke(args: string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ['--import', loaderPath, cliPath, ...args], { encoding: 'utf8' });
}

await test('CLI validates, renders with distinct generation IDs, and rejects bad input', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-plan-cli-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const planPath = join(directory, 'plan.json');
  const outputOne = join(directory, 'one.html');
  const outputTwo = join(directory, 'two.html');
  await writeFile(planPath, await readFile(examplePath, 'utf8'), 'utf8');

  const valid = invoke(['validate', '--input', planPath]);
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual(JSON.parse(valid.stdout), { valid: true, renderable: true, blockers: [] });

  const renderOne = invoke(['render', '--input', planPath, '--output', outputOne]);
  const renderTwo = invoke(['render', '--input', planPath, '--output', outputTwo]);
  assert.equal(renderOne.status, 0, renderOne.stderr);
  assert.equal(renderTwo.status, 0, renderTwo.stderr);
  const firstResult: unknown = JSON.parse(renderOne.stdout);
  const secondResult: unknown = JSON.parse(renderTwo.stdout);
  assert.notDeepEqual(firstResult, secondResult);
  assert.ok((await readFile(outputOne, 'utf8')).includes('test-plan-pr-123-'));

  const malformed = invoke(['render', '--input', planPath, '--output', outputOne, '--unexpected']);
  assert.equal(malformed.status, 2);
  assert.equal(malformed.stdout, '');
});

await test('CLI reports blocked fixture prerequisites without publishing output', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-plan-blocked-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const source = QaPlanSchema.parse(structuredClone(minimalPlan));
  const firstSection = source.sections[0];
  if (firstSection === undefined) throw new Error('Example plan has no sections.');
  const firstCheck = firstSection.checks[0];
  if (firstCheck === undefined) throw new Error('Example plan has no check.');
  firstCheck.state = {
    kind: 'persisted',
    fixture: { id: 'settings.saved', status: 'verified', evidence: 'Fixture record was verified.' },
  };
  firstCheck.state.fixture.status = 'blocked';
  const planPath = join(directory, 'blocked.json');
  const outputPath = join(directory, 'blocked.html');
  await writeFile(planPath, JSON.stringify(source), 'utf8');

  const validation = invoke(['validate', '--input', planPath]);
  assert.equal(validation.status, 3);
  assert.match(validation.stdout, /"renderable":false/);
  const rendering = invoke(['render', '--input', planPath, '--output', outputPath]);
  assert.equal(rendering.status, 3);
  await assert.rejects(readFile(outputPath, 'utf8'));
});

await test('CLI renders multiple source types and incomplete-source coverage', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-plan-sources-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const inputPath = join(packageRoot, 'examples/qa-plan-multiple-sources.json');
  const outputPath = join(directory, 'plan.html');
  const validation = invoke(['validate', '--input', inputPath]);
  assert.equal(validation.status, 0, validation.stderr);
  const rendering = invoke(['render', '--input', inputPath, '--output', outputPath]);
  assert.equal(rendering.status, 0, rendering.stderr);
  const html = await readFile(outputPath, 'utf8');
  assert.ok(html.includes('Selected behavior record 27'));
  assert.ok(html.includes('"retrievalStatus":"unavailable"'));
  assert.ok(html.includes('"basis":"formal"'));
  assert.ok(html.includes('"basis":"inferred-from-diff"'));
  assert.ok(html.includes('The requested resource could not be resolved in this session.'));
});
