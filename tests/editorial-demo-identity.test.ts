import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, test } from 'node:test';
import { createDemoIdentity } from '../tools/editorial/demo-identity';

const origin = 'http://127.0.0.1:44209';
const host = '127.0.0.1:44209';
const valid = JSON.stringify({ username: 'admin', password: 'admin' });
const originalEnvironment = process.env.NODE_ENV;
beforeEach(() => { process.env.NODE_ENV = 'development'; });
afterEach(() => {
  if (originalEnvironment === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalEnvironment;
});

type Identity = ReturnType<typeof createDemoIdentity>;
function request(options: { path?: string; method?: string; body?: string; headers?: Record<string, string>; address?: string } = {}) {
  const { path = '/api/session/demo', method = 'POST', body = valid, headers, address = '127.0.0.1' } = options;
  return Object.assign(Readable.from([Buffer.from(body)]), {
    url: path, method, headers: { host, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...headers },
    socket: { remoteAddress: address },
  }) as unknown as IncomingMessage;
}

async function call(identity: Identity, options?: Parameters<typeof request>[0]) {
  let status = 0;
  let body: unknown;
  const headers: Record<string, string> = {};
  const response = {
    setHeader(name: string, value: string) { headers[name] = value; },
    writeHead(code: number, values: Record<string, string>) { status = code; Object.assign(headers, values); },
    end(value: string) { body = JSON.parse(value); },
  } as unknown as ServerResponse;
  const handled = await identity.handle(request(options), response);
  return { handled, status, headers, body, cookie: headers['Set-Cookie']?.split(';')[0] };
}

test('the demo cannot initialize outside development or on a noncanonical loopback origin', async () => {
  const identity = createDemoIdentity({ origin });
  const { cookie } = await call(identity);
  for (const wrong of ['https://127.0.0.1:44209', 'http://localhost:44209', 'http://0.0.0.0:44209', `${origin}/login`, `${origin}/`]) {
    assert.throws(() => createDemoIdentity({ origin: wrong }), /configuration.*invalide/i);
  }
  delete process.env.NODE_ENV;
  assert.throws(() => createDemoIdentity({ origin }), /développement/);
  process.env.NODE_ENV = 'production';
  assert.throws(() => createDemoIdentity({ origin }), /développement/);
  assert.equal((await call(identity)).status, 403);
  assert.equal(await identity.authorize(request({ headers: { cookie } })), null);
});

test('only POST from the exact local origin and address can enter a demo session', async () => {
  const identity = createDemoIdentity({ origin });
  assert.equal((await call(identity, { path: '/api/session/code' })).handled, false);
  const rejectedOptions: NonNullable<Parameters<typeof request>[0]>[] = [
    { method: 'GET' }, { headers: { host: 'localhost:44209' } }, { headers: { origin: 'http://127.0.0.1:5173' } },
    { headers: { 'sec-fetch-site': 'same-site' } }, { headers: { 'sec-fetch-site': 'cross-site' } }, { address: '192.0.2.1' },
  ];
  for (const options of rejectedOptions) {
    const rejected = await call(identity, options);
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers['Set-Cookie'], undefined);
    assert.match(rejected.headers['Cache-Control'], /no-store/);
  }
});

test('demo credentials are checked server-side and only an opaque short-lived cookie is issued', async () => {
  let clock = 10_000;
  const identity = createDemoIdentity({ origin, now: () => clock, ttlMs: 3_000 });
  const invalid = await call(identity, { body: '{"username":"admin","password":"different"}' });
  assert.equal(invalid.status, 401);
  assert.equal(invalid.headers['Set-Cookie'], undefined);
  for (const options of [{ body: '{' }, { body: 'x'.repeat(2_049) }, { headers: { 'content-type': 'text/plain' } },
    { body: '{"username":"admin","password":42}' }]) {
    assert.equal((await call(identity, options)).status, 400);
  }
  const successful = await call(identity);
  assert.equal(successful.status, 200);
  assert.deepEqual(successful.body, { signedIn: true });
  assert.deepEqual(Object.keys(successful.headers).sort(), ['Cache-Control', 'Content-Type', 'Set-Cookie']);
  assert.equal(successful.headers['Cache-Control'], 'no-store');
  assert.match(successful.headers['Set-Cookie'], /^dday-editorial-demo=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=3$/);
  const { cookie } = successful;
  assert.deepEqual(await identity.authorize(request({ headers: { cookie } })), { subject: 'demo', workspace: 'museum', role: 'administrator', expiresAt: 13_000 });
  assert.equal(await identity.authorize(request({ headers: { cookie, host: 'localhost:44209' } })), null);
  assert.equal(await identity.authorize(request({ headers: { cookie: `${cookie}; ${cookie}` } })), null);
  assert.equal(await createDemoIdentity({ origin }).authorize(request({ headers: { cookie } })), null);
  clock += 3_000;
  assert.equal(await identity.authorize(request({ headers: { cookie } })), null);
});

test('sign-in rotates the old cookie and sign-out revokes the latest cookie on the server', async () => {
  const identity = createDemoIdentity({ origin });
  const first = await call(identity);
  const second = await call(identity, { headers: { cookie: first.cookie } });
  assert.notEqual(first.cookie, second.cookie);
  assert.equal(await identity.authorize(request({ headers: { cookie: first.cookie } })), null);
  const options = { path: '/api/session/logout', headers: { cookie: second.cookie } };
  assert.equal((await call(identity, { ...options, headers: { ...options.headers, origin: 'https://example.test' } })).status, 403);
  assert.ok(await identity.authorize(request({ headers: { cookie: second.cookie } })));
  const result = await call(identity, options);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { signedOut: true });
  assert.match(result.headers['Set-Cookie'], /^dday-editorial-demo=; Path=\/; HttpOnly; SameSite=Strict; Max-Age=0$/);
  assert.equal(await identity.authorize(request({ headers: { cookie: second.cookie } })), null);
});

test('an explicit second loopback origin can read a preview with the existing live session', async () => {
  const identity = createDemoIdentity({ origin });
  const { cookie } = await call(identity);
  const previewOrigin = 'http://127.0.0.1:44210';
  const preview = { method: 'GET', headers: { host: '127.0.0.1:44210', cookie } };
  assert.equal(await identity.authorize(request(preview)), null);
  assert.ok(await identity.authorizePreview(request(preview), previewOrigin));
  assert.equal(await identity.authorizePreview(request(preview), 'http://127.0.0.1:44211'), null);
  assert.equal(await identity.authorizePreview(request(preview), 'http://localhost:44210'), null);
  assert.equal(await identity.authorizePreview(request({ ...preview, address: '192.0.2.1' }), previewOrigin), null);
  assert.equal(await identity.authorizePreview(request({ ...preview, method: 'POST' }), previewOrigin), null);
  await call(identity, { path: '/api/session/logout', headers: { cookie } });
  assert.equal(await identity.authorizePreview(request(preview), previewOrigin), null);
});

test('login throttling is bounded and cannot be bypassed by changing the supplied username', async () => {
  let clock = 10_000;
  const identity = createDemoIdentity({ origin, now: () => clock });
  for (let i = 0; i < 8; i++) {
    assert.equal((await call(identity, { body: JSON.stringify({ username: String(i), password: 'invalid' }) })).status, 401);
  }
  const limited = await call(identity);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['Retry-After'], '60');
  assert.equal(limited.headers['Set-Cookie'], undefined);
  clock += 60_000;
  assert.equal((await call(identity)).status, 200);
});
