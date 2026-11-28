import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { editorialPermission } from '../tools/editorial/access';
import { createSupabaseEditorial, EDITORIAL_MEDIA_BUCKET } from '../tools/editorial/supabase';
import { EditorialDraftConflict } from '../tools/editorial/workspace';

const origin = 'https://audioguide-supabase.example.invalid';
const subject = '11111111-2222-3333-4444-555555555555';
const sessionId = '66666666-7777-8888-9999-aaaaaaaaaaaa';
const uploadId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
const workspaceId = 'museum';
const expires = () => Math.floor(Date.now() / 1000) + 3600;
const baseConfig = { url: origin, publishableKey: 'sb_publishable_fixture', secretKey: 'sb_secret_fixture', workspaceId };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jcYsAAAAASUVORK5CYII=', 'base64');
const sha256 = createHash('sha256').update(png).digest('hex');
const signedPath = `/storage/v1/object/upload/sign/${EDITORIAL_MEDIA_BUCKET}/${workspaceId}/incoming/${uploadId}`;

function token(changes: Record<string, unknown> = {}) {
  const claims = { sub: subject, role: 'authenticated', exp: expires(), session_id: sessionId, ...changes };
  return `ZXhhbXBsZQ.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.c2lnbmF0dXJl`;
}

function fixture(handler: (request: { path: string; method: string; headers: Headers; body: RequestInit['body'] }) => Response | Promise<Response>) {
  const paths: string[] = [];
  return {
    paths,
    api: createSupabaseEditorial({ ...baseConfig, async fetch(target, init) {
      const url = new URL(String(target));
      assert.equal(url.origin, origin);
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.cache, 'no-store');
      paths.push(url.pathname);
      const headers = new Headers(init?.headers);
      if (url.pathname !== '/auth/v1/user') {
        assert.equal(headers.get('apikey'), baseConfig.secretKey);
        assert.equal(headers.get('Authorization'), null, 'The modern server key is an apikey, not a user bearer.');
      }
      return handler({ path: url.pathname, method: init?.method ?? 'GET', headers, body: init?.body });
    } }),
  };
}

test('identity is verified by Auth and fresh membership distinguishes editor, administrator and revoked session', async () => {
  const jwt = token({ user_metadata: { role: 'administrator' } });
  let active = true;
  let role: string | null = 'editor';
  const { api, paths } = fixture(({ path, headers, body }) => {
    if (path === '/auth/v1/user') {
      assert.equal(headers.get('apikey'), baseConfig.publishableKey);
      assert.equal(headers.get('Authorization'), `Bearer ${jwt}`);
      return Response.json({ id: subject, user_metadata: { role: 'administrator' } });
    }
    assert.equal(path, '/rest/v1/rpc/dday_editorial_session');
    const payload = JSON.parse(String(body));
    assert.equal(payload.p_workspace, workspaceId);
    assert.equal(payload.p_subject, subject);
    assert.equal(payload.p_session, sessionId);
    assert(Date.parse(payload.p_expires_at) > Date.now());
    return Response.json({ active, role });
  });
  const editor = await api.resolveToken(jwt);
  assert.equal(editor?.role, 'editor');
  assert.equal(editorialPermission(editor, 'activate', workspaceId), 403);
  role = 'administrator';
  assert.equal(editorialPermission(await api.resolveToken(jwt), 'activate', workspaceId), 200);
  role = null;
  const noRole = await api.resolveToken(jwt);
  assert.equal(noRole?.subject, subject);
  assert.equal(editorialPermission(noRole, 'edit', workspaceId), 403);
  active = false;
  assert.equal(await api.resolveToken(jwt), null);
  assert.equal(paths.filter((path) => path === '/auth/v1/user').length, 4);
  assert.equal(paths.filter((path) => path.endsWith('_session')).length, 4);
});

test('expired, structurally invalid, unverified, anonymous and unavailable identity fail closed', async () => {
  let auth = Response.json({ id: subject }, { status: 401 });
  const { api, paths } = fixture(({ path }) => {
    assert.equal(path, '/auth/v1/user');
    return auth;
  });
  assert.equal(await api.resolveToken(token({ exp: 1 })), null);
  assert.equal(await api.resolveToken('not-a-jwt'), null);
  assert.equal(await api.resolveToken(token({ session_id: null })), null);
  assert.equal(paths.length, 0);
  assert.equal(await api.resolveToken(token()), null);
  auth = Response.json({ id: sessionId });
  assert.equal(await api.resolveToken(token()), null);
  auth = Response.json({ id: subject, is_anonymous: true });
  assert.equal(await api.resolveToken(token()), null);
  auth = Response.json({}, { status: 503 });
  await assert.rejects(api.resolveToken(token()), { status: 503 });
  await assert.rejects(api.workspace(token()).readDraft(), { status: 503 });
});

test('draft storage sends the expected revision, preserves database conflicts and reauthenticates reads', async () => {
  const first = { revision: null as string | null, draft: null as Record<string, unknown> | null };
  const revision = 'a'.repeat(64);
  let authenticated = true;
  const { api, paths } = fixture(({ path, body }) => {
    if (path === '/auth/v1/user') return Response.json({ id: subject }, { status: authenticated ? 200 : 401 });
    if (path.endsWith('_read_draft')) return Response.json(first);
    assert(path.endsWith('_save_draft'));
    const payload = JSON.parse(String(body));
    assert.equal(payload.p_subject, subject);
    assert.equal(payload.p_session, sessionId);
    assert.equal(payload.p_workspace, workspaceId);
    if (first.revision !== payload.p_expected) return Response.json({ conflict: true, revision: first.revision });
    first.revision = revision;
    first.draft = payload.p_draft;
    return Response.json({ revision });
  });
  const workspace = api.workspace(token());
  const draft = { version: 1, stations: [] };
  assert.deepEqual(await workspace.readDraft(), { revision: null, draft: null });
  assert.deepEqual(await workspace.saveDraft(draft, null), { revision });
  await assert.rejects(workspace.saveDraft({ version: 1, stations: [{ id: '10' }] }, null), (error: unknown) =>
    error instanceof EditorialDraftConflict && error.currentRevision === revision);
  assert.deepEqual(await api.workspace(token()).readDraft(), { revision, draft });
  authenticated = false;
  await assert.rejects(workspace.readDraft(), { status: 401 });
  assert.equal(paths.at(-1), '/auth/v1/user');
});

test('signed upload is scoped to a pending private object and only verified bytes become an immutable medium', async () => {
  const expiresAt = new Date(Date.now() + 7_200_000).toISOString();
  const calls: string[] = [];
  const { api } = fixture(({ path, method, headers, body }) => {
    if (path === '/auth/v1/user') return Response.json({ id: subject });
    if (path.endsWith('_issue_upload')) {
      const data = JSON.parse(String(body));
      assert.deepEqual([data.p_subject, data.p_workspace, data.p_kind, data.p_name, data.p_mime, data.p_bytes], [subject, workspaceId, 'image', 'Vitrine.png', 'image/png', png.length]);
      return Response.json({ id: uploadId, expiresAt });
    }
    if (path === signedPath) return Response.json({ url: `${path.replace('/storage/v1', '')}?token=fixture-upload-capability` });
    if (path.endsWith('_read_upload')) return Response.json({ name: 'Vitrine.png', mime: 'image/png', kind: 'image', bytes: png.length, sha256: null });
    if (path.endsWith(`/incoming/${uploadId}`)) {
      assert.equal(method, 'GET');
      calls.push('read temporary bytes');
      return new Response(png);
    }
    if (path === `/storage/v1/object/${EDITORIAL_MEDIA_BUCKET}/${workspaceId}/media/${sha256}.png`) {
      assert.equal(method, 'POST');
      assert.equal(headers.get('x-upsert'), 'false');
      assert.equal(headers.get('Content-Type'), 'image/png');
      assert.deepEqual(Buffer.from(body as ArrayBuffer), png);
      calls.push('save verified bytes');
      return Response.json({});
    }
    if (path.endsWith('_finish_upload')) {
      assert.equal(JSON.parse(String(body)).p_sha256, sha256);
      calls.push('register verified metadata');
      return Response.json({ verified: true });
    }
    if (path.endsWith('_read_media')) return Response.json({ mime: 'image/png', bytes: png.length });
    assert(path.endsWith(`/media/${sha256}.png`));
    assert.equal(headers.get('Range'), 'bytes=0-7');
    return new Response(png.subarray(0, 8), { status: 206 });
  });
  const workspace = api.workspace(token());
  const ticket = await workspace.createMediaUpload({ name: 'Vitrine.png', bytes: png.length, kind: 'image' });
  assert.deepEqual(ticket, { id: uploadId, mime: 'image/png', expiresAt, url: `${origin}${signedPath}?token=fixture-upload-capability` });
  assert.deepEqual(await workspace.finishMediaUpload(uploadId), { name: 'Vitrine.png', mime: 'image/png', bytes: png.length, sha256 });
  assert.deepEqual(calls, ['read temporary bytes', 'save verified bytes', 'register verified metadata']);
  assert.equal(await workspace.readMedia('../draft.json'), null);
  const partial = await workspace.readMedia(sha256, { range: 'bytes=0-7' });
  assert.equal(partial?.status, 206);
  assert.deepEqual(Buffer.from(await partial!.arrayBuffer()), png.subarray(0, 8));
});

test('upload rejects quota violations, unsigned targets outside the project and extra or malformed bytes', async () => {
  let staged = Buffer.concat([png, Buffer.from([0])]);
  let limit = false;
  const { api, paths } = fixture(({ path }) => {
    if (path === '/auth/v1/user') return Response.json({ id: subject });
    if (path.endsWith('_issue_upload')) return Response.json(limit ? { limit: true } : { id: uploadId, expiresAt: new Date().toISOString() });
    if (path === signedPath) return Response.json({ url: `https://outside.example.invalid${signedPath}?token=other-origin` });
    if (path.endsWith('_read_upload')) return Response.json({ name: 'Vitrine.png', mime: 'image/png', kind: 'image', bytes: png.length, sha256: null });
    assert(path.endsWith(`/incoming/${uploadId}`), 'Invalid media must never reach its permanent location.');
    return new Response(staged, { headers: { 'Content-Length': String(png.length) } });
  });
  const workspace = api.workspace(token());
  await assert.rejects(workspace.createMediaUpload({ name: '../Vitrine.png', kind: 'image', bytes: png.length }), { status: 422 });
  await assert.rejects(workspace.createMediaUpload({ name: 'Vitrine.png', kind: 'image', bytes: 10 * 1024 ** 2 + 1 }), { status: 422 });
  assert.equal(paths.length, 0);
  limit = true;
  await assert.rejects(workspace.createMediaUpload({ name: 'Vitrine.png', kind: 'image', bytes: png.length }), { status: 429 });
  limit = false;
  await assert.rejects(workspace.createMediaUpload({ name: 'Vitrine.png', kind: 'image', bytes: png.length }), { status: 503 });
  await assert.rejects(workspace.finishMediaUpload(uploadId), { status: 422 });
  staged = Buffer.alloc(png.length);
  await assert.rejects(workspace.finishMediaUpload(uploadId), { status: 422 });
});
