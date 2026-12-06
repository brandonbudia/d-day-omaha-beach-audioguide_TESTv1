import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../tools/editorial/cloudflare-access-check.mjs';

const origin = 'https://dday-editorial-testv1.example.workers.dev';
const run = (context, path = '/', init) => worker.fetch(new Request(origin + path, init), {}, context);
const authenticated = { access: { getIdentity: async () => ({ email: 'museum@example.invalid' }) } };

test('only platform-verified Access context and a user email can open the test page', async () => {
  const anonymous = await run(undefined);
  assert.equal(anonymous.status, 403);
  assert.equal(anonymous.headers.get('cache-control'), 'private, no-store');
  const clientHeaders = { 'Cf-Access-Authenticated-User-Email': 'museum@example.invalid' };
  assert.equal((await run({}, '/', { headers: clientHeaders })).status, 403);
  assert.equal((await run({ access: { getIdentity: async () => null } })).status, 403);
  assert.equal((await run({ access: { getIdentity: async () => ({ email: ' ' }) } })).status, 403);
});

test('provider failures are closed and do not expose identity or diagnostics', async () => {
  const response = await run({ access: { async getIdentity() { throw new Error('confidential diagnostic'); } } });
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /confidential diagnostic/);
});

test('the only authenticated response is a non-cacheable generic test message', async () => {
  const response = await run(authenticated);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const message = await response.text();
  assert.match(message, /Authentification Cloudflare Access confirmée/);
  assert.doesNotMatch(message, /museum@example\.invalid/);
  assert.equal(await (await run(authenticated, '/', { method: 'HEAD' })).text(), '');
  assert.equal((await run(authenticated, '/', { method: 'POST' })).status, 405);
  assert.equal((await run(authenticated, '/api/studio')).status, 404);
});
