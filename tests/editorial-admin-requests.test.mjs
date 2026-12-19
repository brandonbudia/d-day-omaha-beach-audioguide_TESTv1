import assert from 'node:assert/strict';
import test from 'node:test';
import { createTrackedRequests } from '../tools/editorial/admin-jobs.mjs';
import { stationFacts } from '../tools/editorial/admin-shell.mjs';

function storedRequests() {
  const entries = new Map();
  return {
    getItem: key => entries.get(key),
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key),
  };
}

test('rapid calls coalesce and a lost response after a reload reuses the saved request ID', async () => {
  const storage = storedRequests();
  const submitted = [];
  const transport = async (path, method, body) => {
    if (path.startsWith('jobs?id=')) return { jobs: [{ id: 'first' }] };
    submitted.push(body.requestId);
    await new Promise(resolve => setTimeout(resolve, 20));
    if (submitted.length === 1) throw new TypeError('Network response lost');
    return { id: body.requestId };
  };
  const body = { revision: 'r' };
  const tracker = createTrackedRequests(transport, storage, () => 'first');
  const results = await Promise.allSettled([tracker('prepare', body), tracker('prepare', body), tracker('prepare', body)]);
  assert(results.every(result => result.status === 'rejected'));
  assert.deepEqual(submitted, ['first']);
  const afterReload = createTrackedRequests(transport, storage, () => 'new');
  assert.deepEqual(await afterReload('prepare', body), { id: 'first' });
  assert.deepEqual(submitted, ['first', 'first']);
  assert.deepEqual(await afterReload('prepare', body), { id: 'new' });
});

test('an uncertain response from another tab does not repeat an active or completed job without explicit retry', async () => {
  const storage = storedRequests();
  let status = 'running';
  const sent = [];
  const transport = async (path, method, body) => {
    if (path.startsWith('jobs?id=')) return { jobs: [] };
    if (path === 'jobs') return { jobs: [{ id: 'other-tab', kind: 'build', station: null, revision: 'r', createdAt: Date.now(), status }] };
    sent.push(body.requestId);
    if (sent.length === 1) throw new TypeError('Connection lost');
    return { id: body.requestId };
  };
  const body = { revision: 'r' };
  let retry = false;
  const tracker = createTrackedRequests(transport, storage, () => sent.length ? 'retry' : 'first', () => retry);
  await assert.rejects(tracker('prepare', body), /Connection lost/);
  await assert.rejects(tracker('prepare', body), /en cours/);
  status = 'ready';
  await assert.rejects(tracker('prepare', body), /terminée/);
  assert.deepEqual(sent, ['first']);
  retry = true;
  assert.deepEqual(await tracker('prepare', body), { id: 'retry' });
  assert.deepEqual(sent, ['first', 'retry']);
});

test('a new station without saved French narration is identified as incomplete', () => {
  const facts = stationFacts({ media: [], translations: {}, transcripts: {} });
  assert.equal(facts.textCount, 0);
  assert.equal(facts.byLanguage.find(item => item.language === 'fr').needsText, true);
  assert.equal(facts.complete, false);
});
