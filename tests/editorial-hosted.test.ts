import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { hostedEditorialSettings, startEditorialGateway } from '../tools/editorial/hosted';

const hosts = ['atelier.example.test', 'apercu.example.test'];
const renderEnv = {
  NODE_ENV: 'production', RENDER: 'true', IS_PULL_REQUEST: 'false',
  RENDER_GIT_REPO_SLUG: 'brandonbudia/d-day-omaha-beach-audioguide_TESTv1', RENDER_GIT_BRANCH: 'codex/overnight-audio-highlight',
  RENDER_GIT_COMMIT: 'a'.repeat(40), DDAY_EDITORIAL_ORIGIN: `https://${hosts[0]}`,
  DDAY_EDITORIAL_PREVIEW_ORIGIN: `https://${hosts[1]}`, DDAY_EDITORIAL_VISITOR_ORIGIN: 'https://visite.example.test',
};

test('the hosted entrypoint selects just the production TESTv1 checkout and configured HTTPS origins', () => {
  const settings = hostedEditorialSettings(renderEnv);
  assert.deepEqual({ ...settings, codeRevision: undefined }, {
    codeRevision: undefined, hosts, port: 10000, workspaceDirectory: '/var/data/dday-editorial',
  });
  assert.match(settings.codeRevision, /^[a-f0-9]{40}\+[a-f0-9]{64}$/);
  assert.notEqual(hostedEditorialSettings({ ...renderEnv, VITE_EDITORIAL_AUTH_READY: 'true',
    VITE_EDITORIAL_SIGN_IN_URL: `${renderEnv.DDAY_EDITORIAL_ORIGIN}/connexion` }).codeRevision, settings.codeRevision);
  for (const updates of [{ NODE_ENV: 'development' }, { IS_PULL_REQUEST: 'true' }, { RENDER_GIT_BRANCH: 'main' },
    { RENDER_GIT_REPO_SLUG: 'DrDocky/d-day-omaha-beach-audioguide' }, { RENDER_GIT_COMMIT: '' },
    { DDAY_EDITORIAL_PREVIEW_ORIGIN: renderEnv.DDAY_EDITORIAL_ORIGIN }, { DDAY_EDITORIAL_ORIGIN: 'http://localhost:44209' },
    { DDAY_EDITORIAL_VISITOR_ORIGIN: 'https://visite.example.test/connexion' }, { PORT: '44209' },
    { VITE_EDITORIAL_AUTH_READY: 'true', VITE_EDITORIAL_SIGN_IN_URL: 'https://autre.example.test/connexion' },
    { DDAY_EDITORIAL_PUBLICATION_ENABLED: 'true', DDAY_VERCEL_PROJECT_NAME: 'dday' },
    { DDAY_EDITORIAL_PUBLICATION_ENABLED: 'true', DDAY_VERCEL_PROJECT_NAME: 'd-day-omaha-beach-audioguide-testv1', DDAY_VERCEL_PUBLIC_ORIGIN: 'https://autre.example.test' }]) {
    assert.throws(() => hostedEditorialSettings({ ...renderEnv, ...updates }));
  }
});

test('the gateway preserves editorial authorization and cookies, isolates other hosts and never caches private responses', async () => {
  let connections = 0;
  const upstream = createServer((incoming, outgoing) => {
    connections++;
    let body = '';
    incoming.setEncoding('utf8');
    incoming.on('data', (value) => { body += value; });
    incoming.on('end', () => outgoing.writeHead(201, {
      'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60',
      'Set-Cookie': ['__Host-fixture=a; Secure; HttpOnly; Path=/', '__Host-other=b; Secure; Path=/'],
    }).end(JSON.stringify({ host: incoming.headers.host, origin: incoming.headers.origin,
      forwarded: incoming.headers['x-forwarded-host'], cookie: incoming.headers.cookie, body })));
  });
  await new Promise<void>((ready, fail) => upstream.listen(0, '127.0.0.1', ready).once('error', fail));
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  const gateway = await startEditorialGateway({ hosts, upstream: `http://127.0.0.1:${address.port}`, port: 0, bind: '127.0.0.1' });
  try {
    const send = (path: string, host: string, body?: string) => new Promise<{
      status?: number; headers: import('node:http').IncomingHttpHeaders; body: string;
    }>((ready, fail) => {
      const req = request({ hostname: '127.0.0.1', port: gateway.port, path, method: body ? 'POST' : 'GET',
        headers: { Host: host, Origin: `https://${host}`, Cookie: 'fixture=opaque', 'X-Forwarded-Host': hosts[0] } }, (res) => {
        let output = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { output += chunk; });
        res.on('end', () => ready({ status: res.statusCode, headers: res.headers, body: output }));
      });
      req.on('error', fail).end(body);
    });
    const health = await send('/healthz', 'health.example.test');
    assert.equal(health.status, 200);
    assert.equal(health.body, 'ok\n');
    assert.equal((await send('/api/studio', 'other.example.test')).status, 421);
    assert.equal(connections, 0);
    for (const host of hosts) {
      const result = await send('/api/draft', host, 'fixture payload');
      assert.equal(result.status, 201);
      assert.equal(result.headers['cache-control'], 'no-store');
      assert.equal(result.headers['set-cookie']?.length, 2);
      assert.deepEqual(JSON.parse(result.body), { host, origin: `https://${host}`, cookie: 'fixture=opaque', body: 'fixture payload' });
    }
  } finally {
    await gateway.close();
    await new Promise<void>((ready) => upstream.close(() => ready()));
  }
});
