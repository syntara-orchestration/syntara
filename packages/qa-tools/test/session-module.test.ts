import assert from 'node:assert/strict';
import test from 'node:test';
import { isChromiumModule } from '../src/browser/session.js';

await test('the Playwright module guard accepts the callable test export', () => {
  const module = Object.assign(() => undefined, { chromium: { launch: () => undefined } });
  assert.equal(isChromiumModule(module), true);
});

await test('the Playwright module guard rejects objects without a launcher', () => {
  assert.equal(isChromiumModule({}), false);
  assert.equal(isChromiumModule(null), false);
  assert.equal(isChromiumModule({ chromium: { launch: 'nope' } }), false);
});
