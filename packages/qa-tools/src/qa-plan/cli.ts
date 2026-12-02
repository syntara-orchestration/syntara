import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { getFixtureBlockers, renderQaPlanFile, validateQaPlan } from './plan.js';

const RenderArgsSchema = z.strictObject({
  command: z.literal('render'),
  input: z.string().min(1),
  output: z.string().min(1),
});
const ValidateArgsSchema = z.strictObject({ command: z.literal('validate'), input: z.string().min(1) });
type Args = z.infer<typeof RenderArgsSchema> | z.infer<typeof ValidateArgsSchema> | { command: 'help' };

function parseArgs(argv: string[]): Args {
  const [command, ...tail] = argv;
  if (command === 'help' || command === '--help' || command === '-h') {
    if (tail.length > 0) throw new Error('Help does not accept additional arguments.');
    return { command: 'help' };
  }
  const values: Record<string, string> = {};
  for (let index = 0; index < tail.length; index += 1) {
    const option = tail[index];
    const value = tail[index + 1];
    if (
      (option !== '--input' && option !== '--output') ||
      value === undefined ||
      value.startsWith('--') ||
      values[option] !== undefined
    ) {
      throw new Error(`Invalid or duplicate option: ${option ?? ''}`);
    }
    values[option] = value;
    index += 1;
  }
  const packet = {
    command,
    input: values['--input'],
    ...(values['--output'] === undefined ? {} : { output: values['--output'] }),
  };
  if (command === 'render') return RenderArgsSchema.parse(packet);
  if (command === 'validate') return ValidateArgsSchema.parse(packet);
  throw new Error(`Unknown command: ${command ?? ''}`);
}

function helpText(): string {
  return [
    'Usage:',
    '  qa-plan validate --input <plan.json>',
    '  qa-plan render --input <plan.json> --output <plan.html>',
    '',
    'Validate a version 2 QA plan or render it into the repository template.',
    'Machine-readable results are written as one JSON object to stdout.',
  ].join('\n');
}

async function main(): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Invalid command input'}\n`);
    return 2;
  }
  if (args.command === 'help') {
    process.stdout.write(`${JSON.stringify({ help: helpText() })}\n`);
    return 0;
  }
  const base = process.env['INIT_CWD'] ?? process.cwd();
  const input = resolve(base, args.input);
  try {
    const raw = await readFile(input, 'utf8');
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch (error) {
      process.stderr.write(`Invalid JSON: ${error instanceof Error ? error.message : 'parse error'}\n`);
      return 2;
    }
    const plan = validateQaPlan(decoded);
    if (args.command === 'validate') {
      const blockers = getFixtureBlockers(plan);
      process.stdout.write(`${JSON.stringify({ valid: true, renderable: blockers.length === 0, blockers })}\n`);
      return blockers.length === 0 ? 0 : 3;
    }
    const result = await renderQaPlanFile(input, resolve(base, args.output));
    process.stdout.write(`${JSON.stringify({ output: result.output, generationId: result.generationId })}\n`);
    return 0;
  } catch (error) {
    if (error instanceof z.ZodError) {
      process.stderr.write(`${JSON.stringify({ error: 'invalid_input', issues: error.issues })}\n`);
      return 2;
    }
    const message = error instanceof Error ? error.message : 'Unknown QA plan operation error';
    process.stderr.write(`${message}\n`);
    return message.startsWith('Required fixture evidence is not verified:') ? 3 : 1;
  }
}

const exitCode = await main();
process.exitCode = exitCode;
