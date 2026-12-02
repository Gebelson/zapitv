import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';

test('the deployed API starts after the scheduled catalog release', async (t) => {
  process.env.VERCEL = '1';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-20T03:00:01Z') });
  const { default: app } = await import('../api/index.mjs');
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/time`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).epoch, Date.now());
});
