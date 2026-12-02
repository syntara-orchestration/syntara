import { main as loginHandoff } from './browser/login-handoff.js';
import { main as browser } from './browser/session.js';
import { main as serve } from './qa-run/live-server.js';

const usage = [
  'Usage:',
  '  qa-run serve <plan.json> <local-app-url> [--resume <run-dir>]',
  '  qa-run browser <shared-view-origin> <local-app-origin>',
  '  qa-run login-handoff --repo <checkout> --expected-branch <branch> --origin <url>',
  '',
  'serve          Start the shared plan and live-view server.',
  'browser        Start the isolated browser controller; send one JSON command per line.',
  'login-handoff  Prepare or remove a private one-use local login script.',
  'Machine-readable results are written as one JSON object per line to stdout.',
  '',
].join('\n');

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === 'help' || command === '--help' || command === '-h') {
    if (rest.length > 0) {
      process.stderr.write('Help does not accept additional arguments.\n');
      return 2;
    }
    process.stdout.write(usage);
    return 0;
  }
  if (command === 'serve') {
    await serve(rest);
    return 0;
  }
  if (command === 'browser') {
    await browser(rest);
    return 0;
  }
  if (command === 'login-handoff') {
    return loginHandoff(rest);
  }
  process.stderr.write(usage);
  return command === undefined ? 64 : 2;
}

const exitCode = await main(process.argv.slice(2));
process.exitCode = exitCode;
